// Lockfile parsers for `snowy scan deps`. Each returns every resolved package with
// the line of its version (so the gate's changed-line test sees a bump) and whether
// it may be sent to OSV: only packages resolved from the public npm registry or PyPI
// are. The YAML and TOML handling is a line-oriented subset of what these lockfiles
// actually contain; docs/report lists what isn't handled.
import path from 'node:path';

export type Ecosystem = 'npm' | 'PyPI';
export type Dep = {
  ecosystem: Ecosystem;
  name: string;
  version: string;
  /** 1-based line of the version in the lockfile, or null */
  line: number | null;
  /** resolved from the public registry, so its name and version may be sent to OSV */
  public: boolean;
  dev: boolean;
  /** why it isn't public (git, file, link, workspace, private registry, unpinned …) */
  why?: string;
  /** package-lock.json only: the "node_modules/…" key (npm audit reports nodes by it) */
  key?: string;
};

export type LockKind = 'package-lock' | 'pnpm' | 'yarn' | 'uv' | 'poetry' | 'requirements';

export function lockKind(rel: string): LockKind | null {
  const base = path.posix.basename(rel);
  if (rel.split('/').includes('node_modules')) return null;
  if (base === 'package-lock.json' || base === 'npm-shrinkwrap.json') return 'package-lock';
  if (base === 'pnpm-lock.yaml') return 'pnpm';
  if (base === 'yarn.lock') return 'yarn';
  if (base === 'uv.lock') return 'uv';
  if (base === 'poetry.lock') return 'poetry';
  if (/^requirements.*\.(txt|in)$/i.test(base) || (/\.txt$/i.test(base) && path.posix.basename(path.posix.dirname(rel)) === 'requirements')) return 'requirements';
  return null;
}

export function parseLockfile(kind: LockKind, text: string): Dep[] {
  switch (kind) {
    case 'package-lock':
      return parsePackageLock(text);
    case 'pnpm':
      return parsePnpmLock(text);
    case 'yarn':
      return /^__metadata:\s*$/m.test(text) ? parseYarnBerry(text) : parseYarnClassic(text);
    case 'uv':
      return parseUvLock(text);
    case 'poetry':
      return parsePoetryLock(text);
    case 'requirements':
      return parseRequirements(text);
  }
}

const NPM_PUBLIC = /^https:\/\/registry\.(npmjs\.org|yarnpkg\.com)\//;
const SEMVER = /^v?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]*)?$/;

function nonRegistryWhy(spec: string): string {
  if (/^(git\+|git:|github:|gitlab:|bitbucket:)|\.git(#|$)|codeload\.github\.com/.test(spec)) return 'git dependency';
  if (/^(file:|\.{0,2}\/)/.test(spec)) return 'local file';
  if (/^link:/.test(spec)) return 'link';
  if (/^(workspace:|portal:)/.test(spec)) return 'workspace';
  if (/^https?:/.test(spec)) return 'tarball URL';
  return 'not from the public registry';
}

// ---------- npm: package-lock.json / npm-shrinkwrap.json (lockfileVersion 2 and 3) ----------

export function parsePackageLock(text: string): Dep[] {
  const j = JSON.parse(text);
  if (!j || typeof j.packages !== 'object') throw new Error(`lockfileVersion ${j?.lockfileVersion ?? '?'} is not supported: only v2 and v3 (with a "packages" map) are`);
  const lines = text.split('\n');
  const keyLine = new Map<string, number>();
  for (let i = 0; i < lines.length; i++) {
    const m = /^ {4}("(?:[^"\\]|\\.)*"): \{/.exec(lines[i]);
    if (m) keyLine.set(JSON.parse(m[1]), i);
  }
  const versionLine = (key: string): number | null => {
    const start = keyLine.get(key);
    if (start === undefined) return null;
    for (let i = start + 1; i < lines.length && !/^ {4}"/.test(lines[i]) && !/^ {2}\}/.test(lines[i]); i++) {
      if (/^ {6}"version": /.test(lines[i])) return i + 1;
    }
    return start + 1;
  };
  const out: Dep[] = [];
  for (const [key, e] of Object.entries<any>(j.packages)) {
    if (key === '' || !e || typeof e !== 'object') continue;
    const at = key.lastIndexOf('node_modules/');
    if (at < 0) continue; // a workspace folder ("packages/foo"): local source, not a dependency
    const name: string = typeof e.name === 'string' ? e.name : key.slice(at + 'node_modules/'.length);
    const dev = !!(e.dev || e.devOptional);
    if (e.link) {
      out.push({ ecosystem: 'npm', name, version: '', line: null, public: false, dev, why: 'link to a local folder' });
      continue;
    }
    if (typeof e.version !== 'string') continue;
    const resolved: string | undefined = typeof e.resolved === 'string' ? e.resolved : undefined;
    let pub = false;
    let why: string | undefined;
    if (resolved === undefined) why = 'no resolved URL, so the registry is unknown';
    else if (NPM_PUBLIC.test(resolved)) pub = true;
    else why = nonRegistryWhy(resolved) === 'tarball URL' ? 'private or non-default registry' : nonRegistryWhy(resolved);
    if (!SEMVER.test(e.version)) {
      pub = false;
      why ??= nonRegistryWhy(e.version);
    }
    out.push({ ecosystem: 'npm', name, version: e.version, line: versionLine(key), public: pub, dev, key, ...(why && !pub ? { why } : {}) });
  }
  return out;
}

// ---------- pnpm-lock.yaml (v5, v6, v9) ----------

function unquoteYaml(s: string): string {
  const t = s.trim();
  if ((t.startsWith("'") && t.endsWith("'")) || (t.startsWith('"') && t.endsWith('"'))) return t.slice(1, -1).replace(/''/g, "'");
  return t;
}

/** "name@version", "/name@version(peer)", "/name/version_peer" → name and the rest. */
export function splitPnpmKey(key: string): { name: string; rest: string } | null {
  // v5: /name/version or /@scope/name/version, peers after "_" (which may contain "@")
  const v5 = /^\/(@[^/@]+\/[^/@]+|[^/@][^/@]*)\/(\d[^/_()]*)(?:_.*)?$/.exec(key);
  if (v5) return { name: v5[1], rest: v5[2] };
  let k = key.startsWith('/') ? key.slice(1) : key;
  const paren = k.indexOf('(');
  if (paren > 0) k = k.slice(0, paren);
  const at = k.indexOf('@', k.startsWith('@') ? 1 : 0);
  if (at > 0) return { name: k.slice(0, at), rest: k.slice(at + 1) };
  return null;
}

export function parsePnpmLock(text: string): Dep[] {
  const lines = text.split('\n');
  const out: Dep[] = [];
  let i = lines.findIndex((l) => /^packages:\s*$/.test(l));
  if (i < 0) return out;
  type Entry = { key: string; line: number; fields: Record<string, string> };
  const entries: Entry[] = [];
  let cur: Entry | null = null;
  for (i++; i < lines.length; i++) {
    const l = lines[i];
    if (/^\S/.test(l)) break;
    const key = /^ {2}(\S.*?):(?:\s+(\{.*\}))?\s*$/.exec(l);
    if (key && !l.startsWith('   ')) {
      cur = { key: unquoteYaml(key[1]), line: i + 1, fields: {} };
      entries.push(cur);
      continue;
    }
    const f = /^ {4}([\w-]+):\s*(.*)$/.exec(l);
    if (f && cur) cur.fields[f[1]] = f[2].trim();
  }
  for (const e of entries) {
    const s = splitPnpmKey(e.key);
    if (!s) continue;
    const res = e.fields.resolution ?? '';
    const dev = e.fields.dev === 'true';
    const rest = unquoteYaml(s.rest);
    if (SEMVER.test(rest)) {
      const tarball = /tarball:\s*([^,}\s]+)/.exec(res)?.[1];
      let pub = !/type:\s*(git|directory)/.test(res);
      let why: string | undefined = pub ? undefined : nonRegistryWhy(res.includes('git') ? 'git+' : 'file:');
      if (pub && tarball && !NPM_PUBLIC.test(tarball)) {
        pub = false;
        why = 'private or non-default registry';
      }
      out.push({ ecosystem: 'npm', name: s.name, version: rest.replace(/^v/, ''), line: e.line, public: pub, dev, ...(why ? { why } : {}) });
    } else {
      const version = unquoteYaml(e.fields.version ?? '');
      out.push({ ecosystem: 'npm', name: s.name, version, line: e.line, public: false, dev, why: nonRegistryWhy(rest) });
    }
  }
  return out;
}

// ---------- yarn.lock: classic (v1) ----------

function splitSpecs(header: string): string[] {
  const out: string[] = [];
  const re = /\s*("(?:[^"\\]|\\.)*"|[^,]+)\s*(?:,|$)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(header)) && m[0] !== '') out.push(unquoteYaml(m[1]));
  return out;
}

/** "name@range", "@scope/name@range", "alias@npm:real@range" → package name. */
export function nameFromSpec(spec: string): string {
  const alias = spec.indexOf('@npm:');
  const s = alias > 0 ? spec.slice(alias + 5) : spec;
  const at = s.lastIndexOf('@');
  return at > 0 ? s.slice(0, at) : s;
}

export function parseYarnClassic(text: string): Dep[] {
  const lines = text.split('\n');
  const out: Dep[] = [];
  let cur: { name: string; version?: string; vline?: number; resolved?: string } | null = null;
  const flush = (): void => {
    if (cur?.version !== undefined) {
      const pub = !!cur.resolved && NPM_PUBLIC.test(cur.resolved);
      out.push({ ecosystem: 'npm', name: cur.name, version: cur.version, line: cur.vline ?? null, public: pub, dev: false, ...(pub ? {} : { why: cur.resolved ? nonRegistryWhy(cur.resolved) : 'no resolved URL' }) });
    }
    cur = null;
  };
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (!l.trim() || l.startsWith('#')) continue;
    if (/^\S.*:\s*$/.test(l)) {
      flush();
      const specs = splitSpecs(l.replace(/:\s*$/, ''));
      cur = { name: nameFromSpec(specs[0] ?? '') };
      continue;
    }
    if (!cur) continue;
    const v = /^ {2}version\s+"?([^"\s]+)"?\s*$/.exec(l);
    if (v) {
      cur.version = v[1];
      cur.vline = i + 1;
      continue;
    }
    const r = /^ {2}resolved\s+"?([^"\s]+)"?\s*$/.exec(l);
    if (r) cur.resolved = r[1];
  }
  flush();
  return out;
}

// ---------- yarn.lock: berry (v2+, YAML) ----------

export function parseYarnBerry(text: string): Dep[] {
  const lines = text.split('\n');
  const out: Dep[] = [];
  let cur: { header: string; version?: string; vline?: number; resolution?: string } | null = null;
  const flush = (): void => {
    if (cur && cur.header !== '__metadata' && cur.resolution) {
      const res = cur.resolution;
      const npm = /^(@?[^@]+)@npm:([^#]+)$/.exec(res);
      const patch = /^(@?[^@]+)@patch:(@?[^@]+)@npm%3A([^#]+)#/.exec(res);
      if (npm && SEMVER.test(npm[2])) out.push({ ecosystem: 'npm', name: npm[1], version: npm[2], line: cur.vline ?? null, public: true, dev: false });
      else if (patch && SEMVER.test(decodeURIComponent(patch[3]))) out.push({ ecosystem: 'npm', name: patch[2], version: decodeURIComponent(patch[3]), line: cur.vline ?? null, public: true, dev: false });
      else {
        const at = res.indexOf('@', res.startsWith('@') ? 1 : 0);
        out.push({ ecosystem: 'npm', name: at > 0 ? res.slice(0, at) : res, version: cur.version ?? '', line: cur.vline ?? null, public: false, dev: false, why: nonRegistryWhy(at > 0 ? res.slice(at + 1) : '') });
      }
    }
    cur = null;
  };
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (!l.trim() || l.startsWith('#')) continue;
    if (/^\S.*:\s*$/.test(l)) {
      flush();
      cur = { header: unquoteYaml(l.replace(/:\s*$/, '')) };
      continue;
    }
    if (!cur) continue;
    const v = /^ {2}version:\s*(.+)$/.exec(l);
    if (v) {
      cur.version = unquoteYaml(v[1]);
      cur.vline = i + 1;
      continue;
    }
    const r = /^ {2}resolution:\s*(.+)$/.exec(l);
    if (r) cur.resolution = unquoteYaml(r[1]);
  }
  flush();
  return out;
}

// ---------- Python ----------

/** PEP 503 normalized name. */
export function pep503(name: string): string {
  return name.toLowerCase().replace(/[-_.]+/g, '-');
}

const PYPI_PUBLIC = /^https:\/\/(pypi\.org|files\.pythonhosted\.org)(\/|$)/;

function tomlString(v: string): string | null {
  const m = /^"((?:[^"\\]|\\.)*)"|^'([^']*)'/.exec(v.trim());
  if (!m) return null;
  return m[1] !== undefined ? JSON.parse(`"${m[1]}"`) : m[2];
}

type TomlPackage = { line: number; fields: Record<string, string>; fieldLines: Record<string, number>; sub: Record<string, Record<string, string>> };

/** The [[package]] tables of uv.lock / poetry.lock: top-level keys and one level of sub-tables. */
function tomlPackages(text: string): TomlPackage[] {
  const out: TomlPackage[] = [];
  let cur: TomlPackage | null = null;
  let table: string | null = null;
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (/^\[\[package\]\]\s*$/.test(l)) {
      cur = { line: i + 1, fields: {}, fieldLines: {}, sub: {} };
      out.push(cur);
      table = null;
      continue;
    }
    const t = /^\[([^\]]+)\]\s*$/.exec(l);
    if (t) {
      if (cur && t[1].startsWith('package.')) {
        table = t[1].slice('package.'.length);
        cur.sub[table] ??= {};
      } else cur = null;
      continue;
    }
    if (/^\[\[/.test(l)) {
      cur = null;
      continue;
    }
    const kv = /^([A-Za-z0-9_-]+)\s*=\s*(.*)$/.exec(l);
    if (!kv || !cur) continue;
    if (table) cur.sub[table][kv[1]] = kv[2];
    else {
      cur.fields[kv[1]] = kv[2];
      cur.fieldLines[kv[1]] = i + 1;
    }
  }
  return out;
}

export function parseUvLock(text: string): Dep[] {
  const out: Dep[] = [];
  for (const p of tomlPackages(text)) {
    const name = tomlString(p.fields.name ?? '');
    const version = tomlString(p.fields.version ?? '');
    if (!name) continue;
    const source = p.fields.source ?? '';
    const registry = /registry\s*=\s*"([^"]+)"/.exec(source)?.[1];
    let pub = false;
    let why: string | undefined;
    if (registry) {
      pub = PYPI_PUBLIC.test(registry);
      if (!pub) why = 'private or non-default index';
    } else if (/\b(git)\s*=/.test(source)) why = 'git dependency';
    else if (/\b(path|directory|editable)\s*=/.test(source)) why = 'local file';
    else if (/\bvirtual\s*=/.test(source)) why = 'the project itself';
    else if (/\burl\s*=/.test(source)) why = 'tarball URL';
    else why = 'unknown source';
    if (!version) {
      out.push({ ecosystem: 'PyPI', name: pep503(name), version: '', line: null, public: false, dev: false, why: why ?? 'no version' });
      continue;
    }
    out.push({ ecosystem: 'PyPI', name: pep503(name), version, line: p.fieldLines.version ?? p.line, public: pub, dev: false, ...(pub ? {} : { why }) });
  }
  return out;
}

export function parsePoetryLock(text: string): Dep[] {
  const out: Dep[] = [];
  for (const p of tomlPackages(text)) {
    const name = tomlString(p.fields.name ?? '');
    const version = tomlString(p.fields.version ?? '');
    if (!name || !version) continue;
    const src = p.sub.source;
    let pub = true;
    let why: string | undefined;
    if (src) {
      const type = tomlString(src.type ?? '') ?? '';
      const url = tomlString(src.url ?? '') ?? '';
      if (type === 'legacy' || type === 'explicit' || type === 'primary' || type === 'supplemental') {
        pub = PYPI_PUBLIC.test(url);
        if (!pub) why = 'private or non-default index';
      } else {
        pub = false;
        why = type === 'git' ? 'git dependency' : type === 'directory' || type === 'file' ? 'local file' : type === 'url' ? 'tarball URL' : `source type ${type || 'unknown'}`;
      }
    }
    const dev = tomlString(p.fields.category ?? '') === 'dev';
    out.push({ ecosystem: 'PyPI', name: pep503(name), version, line: p.fieldLines.version ?? p.line, public: pub, dev, ...(pub ? {} : { why }) });
  }
  return out;
}

/**
 * Pinned requirements: `name==1.2.3` / `name[extra]===1.2.3`, with markers, hashes and
 * continuation lines. Anything else (ranges, -e, URLs, `name @ url`) is listed as not
 * queryable. A file that sets a non-PyPI `--index-url` or any `--extra-index-url` is
 * never sent, because its packages may come from a private index.
 */
export function parseRequirements(text: string): Dep[] {
  const raw = text.split('\n');
  const logical: { text: string; line: number }[] = [];
  for (let i = 0; i < raw.length; i++) {
    const start = i;
    let l = raw[i];
    while (/\\\s*$/.test(l) && i + 1 < raw.length) l = l.replace(/\\\s*$/, ' ') + raw[++i];
    logical.push({ text: l, line: start + 1 });
  }
  let privateIndex: string | null = null;
  const out: Dep[] = [];
  for (const { text: l0, line } of logical) {
    const l = l0.replace(/(^|\s)#.*$/, '').trim();
    if (!l) continue;
    const idx = /^(?:-i|--index-url)(?:\s+|=)(\S+)/.exec(l);
    if (idx) {
      if (!PYPI_PUBLIC.test(idx[1])) privateIndex = 'a non-PyPI --index-url';
      continue;
    }
    if (/^--extra-index-url\b/.test(l)) {
      privateIndex = 'an --extra-index-url';
      continue;
    }
    if (l.startsWith('-')) continue; // -r, -c, -e, --hash-only lines and other options
    const m = /^([A-Za-z0-9][A-Za-z0-9._-]*)\s*(?:\[[^\]]*\])?\s*(===?)\s*([^\s;,]+)\s*(?:;.*)?(?:\s--hash.*)?$/.exec(l.replace(/\s--hash[=\s]\S+/g, ''));
    if (m && !m[3].includes('*')) {
      out.push({ ecosystem: 'PyPI', name: pep503(m[1]), version: m[3], line, public: true, dev: false });
      continue;
    }
    const name = /^([A-Za-z0-9][A-Za-z0-9._-]*)/.exec(l)?.[1];
    if (name && !/:\/\//.test(name)) out.push({ ecosystem: 'PyPI', name: pep503(name), version: '', line, public: false, dev: false, why: / @ |:\/\//.test(l) ? 'direct URL' : 'not pinned with ==' });
  }
  if (privateIndex) for (const d of out) if (d.public) Object.assign(d, { public: false, why: `the file sets ${privateIndex}` });
  return out;
}
