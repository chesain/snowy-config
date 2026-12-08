// `snowy doctor`, Slice 2 section: what is left to prune, and how big Claude's skill
// listing is. Read-only. Prints names, states, sizes and hashes, never file contents.
import fs from 'node:fs';
import path from 'node:path';
import type { Paths } from '../core/paths.ts';
import { tilde } from '../core/paths.ts';
import { fileSha, sha256 } from '../core/jsonfile.ts';
import { diskUsage, human } from '../slice1/ccdeck.ts';
import { markedBlockState } from '../slice1/envmask.ts';
import { callHerdr } from './herdr.ts';
import type { HerdrRunner } from './herdr.ts';
import { ATTRIBUTION_BLOCK, herdrPluginState, herdrRuleState, HERDR_PLUGIN_ID, pluginsToDisable, skillsToRemove } from './pieces.ts';

export type ListingRow = { source: string; count: number; chars: number; tokens: number };

export type Slice2Status = {
  skills: { listed: number; present: string[]; error?: string };
  herdrSkill: { claude: 'linked' | 'copy' | 'absent' | 'other'; drift: 'same' | 'drifted' | 'unknown'; why?: string };
  plugins: { id: string; value: string }[];
  pluginsError?: string;
  attribution: { value: string; block: 'present' | 'absent' | 'differs' };
  herdrRule: 'old' | 'new' | 'absent';
  postman: { path: string; exists: boolean; size: string }[];
  herdrPlugin: string;
  listing: { rows: ListingRow[]; total: ListingRow; after: ListingRow; target: number };
};

// ---------- frontmatter ----------

/** The top-level scalar keys of a YAML frontmatter block (plain, quoted, folded and literal values). */
export function frontmatter(text: string): Record<string, string> {
  const lines = text.replace(/^﻿/, '').split(/\r?\n/);
  if (lines[0]?.trim() !== '---') return {};
  const end = lines.findIndex((l, i) => i > 0 && /^(---|\.\.\.)\s*$/.test(l));
  if (end < 0) return {};
  const out: Record<string, string> = {};
  for (let i = 1; i < end; i++) {
    const m = /^([A-Za-z_][\w-]*):(?:\s+(.*))?$/.exec(lines[i]);
    if (!m) continue;
    const key = m[1];
    let v = (m[2] ?? '').trim();
    const more: string[] = [];
    while (i + 1 < end && (/^\s+\S/.test(lines[i + 1]) || (lines[i + 1].trim() === '' && /^\s/.test(lines[i + 2] ?? '')))) more.push(lines[++i]);
    if (/^[|>][+-]?$/.test(v)) {
      const body = more.map((l) => l.trim());
      v = v.startsWith('|') ? body.join('\n') : body.join(' ').replace(/\s+/g, ' ');
    } else {
      if (more.length) v = [v, ...more.map((l) => l.trim())].join(' ');
      if (v.startsWith('"') && v.endsWith('"') && v.length >= 2) {
        try {
          v = JSON.parse(v);
        } catch {
          v = v.slice(1, -1);
        }
      } else if (v.startsWith("'") && v.endsWith("'") && v.length >= 2) v = v.slice(1, -1).replace(/''/g, "'");
    }
    out[key] = v.trim();
  }
  return out;
}

/** Characters Claude lists for one skill or command: name + description (+ when_to_use). */
function listedChars(file: string, fallbackName: string): number | null {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  const fm = frontmatter(text);
  return (fm.name || fallbackName).length + (fm.description ?? '').length + (fm.when_to_use ?? '').length;
}

function dirs(d: string): string[] {
  try {
    return fs
      .readdirSync(d)
      .filter((n) => !n.startsWith('.'))
      .sort()
      .filter((n) => {
        try {
          return fs.statSync(path.join(d, n)).isDirectory();
        } catch {
          return false;
        }
      });
  } catch {
    return [];
  }
}

type Item = { source: string; name: string; chars: number; plugin?: string };

function personalSkills(paths: Paths): Item[] {
  const out: Item[] = [];
  for (const n of dirs(paths.claudeSkills)) {
    if (n === 'synced') continue;
    const c = listedChars(path.join(paths.claudeSkills, n, 'SKILL.md'), n);
    if (c !== null) out.push({ source: 'personal ~/.claude/skills', name: n, chars: c });
  }
  for (const bucket of dirs(path.join(paths.claudeSkills, 'synced'))) {
    for (const n of dirs(path.join(paths.claudeSkills, 'synced', bucket))) {
      const c = listedChars(path.join(paths.claudeSkills, 'synced', bucket, n, 'SKILL.md'), n);
      if (c !== null) out.push({ source: 'synced (claude.ai) skills', name: n, chars: c });
    }
  }
  return out;
}

/** Install folder of each enabled plugin, from installed_plugins.json (user scope first). */
function pluginDirs(paths: Paths, settings: any): { id: string; dir: string }[] {
  let installed: any;
  try {
    installed = JSON.parse(fs.readFileSync(paths.installedPlugins, 'utf8'));
  } catch {
    return [];
  }
  const ep = settings?.enabledPlugins;
  if (!ep || typeof ep !== 'object') return [];
  const out: { id: string; dir: string }[] = [];
  for (const [id, on] of Object.entries(ep)) {
    if (on !== true) continue;
    const list = installed?.plugins?.[id];
    if (!Array.isArray(list) || !list.length) continue;
    const pick = list.find((x: any) => x?.scope === 'user') ?? list[0];
    if (typeof pick?.installPath === 'string') out.push({ id, dir: pick.installPath });
  }
  return out;
}

/** Paths a plugin manifest gives for `key` (a string or a list), else the default folder. */
function manifestPaths(dir: string, key: 'skills' | 'commands'): string[] {
  let v: unknown;
  try {
    v = JSON.parse(fs.readFileSync(path.join(dir, '.claude-plugin', 'plugin.json'), 'utf8'))?.[key];
  } catch {
    /* no manifest */
  }
  const list = typeof v === 'string' ? [v] : Array.isArray(v) ? v.filter((x) => typeof x === 'string') : [];
  return [...new Set([path.join(dir, key), ...list.map((x) => path.resolve(dir, x))])];
}

function commandFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    let ents: fs.Dirent[];
    try {
      ents = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents.sort((x, y) => x.name.localeCompare(y.name))) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.md')) out.push(p);
    }
  };
  walk(root);
  return out;
}

function pluginItems(paths: Paths, settings: any): Item[] {
  const out: Item[] = [];
  for (const { id, dir } of pluginDirs(paths, settings)) {
    const seen = new Set<string>();
    for (const root of manifestPaths(dir, 'skills')) {
      // a skills path is either one skill folder or a folder of skill folders
      const own = path.join(root, 'SKILL.md');
      const files = fs.existsSync(own) ? [own] : dirs(root).map((n) => path.join(root, n, 'SKILL.md'));
      for (const f of files) {
        if (seen.has(f)) continue;
        seen.add(f);
        const c = listedChars(f, path.basename(path.dirname(f)));
        if (c !== null) out.push({ source: 'plugin skills', name: path.basename(path.dirname(f)), chars: c, plugin: id });
      }
    }
    for (const root of manifestPaths(dir, 'commands')) {
      for (const f of commandFiles(root)) {
        if (seen.has(f)) continue;
        seen.add(f);
        const name = path.relative(root, f).slice(0, -3).split(path.sep).join(':');
        const c = listedChars(f, name);
        if (c !== null) out.push({ source: 'plugin commands', name, chars: c, plugin: id });
      }
    }
  }
  return out;
}

function sum(source: string, items: Item[]): ListingRow {
  const chars = items.reduce((n, i) => n + i.chars, 0);
  return { source, count: items.length, chars, tokens: Math.round(chars / 4) };
}

export function skillListing(paths: Paths, settings: any): Slice2Status['listing'] {
  const items = [...personalSkills(paths), ...pluginItems(paths, settings)];
  const sources = [...new Set(items.map((i) => i.source))];
  const rows = sources.map((s) => sum(s, items.filter((i) => i.source === s)));
  let remove = new Set<string>();
  let disable = new Set<string>();
  try {
    remove = new Set(skillsToRemove(paths).names);
  } catch {
    /* reported in the skills row */
  }
  try {
    disable = new Set(pluginsToDisable(paths).names);
  } catch {
    /* reported in the plugins row */
  }
  const kept = items.filter((i) => !(i.source.startsWith('personal') && remove.has(i.name)) && !(i.plugin && disable.has(i.plugin)));
  return { rows, total: sum('total', items), after: sum('after slice2', kept), target: 6000 };
}

// ---------- status ----------

function lstat(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
}

export function slice2Status(paths: Paths, settings: any, herdr: HerdrRunner | null): Slice2Status {
  const skills: Slice2Status['skills'] = { listed: 0, present: [] };
  try {
    const { names } = skillsToRemove(paths);
    skills.listed = names.length;
    let lock: any = {};
    try {
      lock = JSON.parse(fs.readFileSync(paths.skillLock, 'utf8'))?.skills ?? {};
    } catch {
      /* no lock */
    }
    skills.present = names.filter((n) => lstat(path.join(paths.agentsSkills, n)) || lstat(path.join(paths.claudeSkills, n)) || Object.hasOwn(lock, n));
  } catch (e: any) {
    skills.error = e.message;
  }

  const copy = path.join(paths.claudeSkills, 'herdr');
  const agentsDir = path.join(paths.agentsSkills, 'herdr');
  const st = lstat(copy);
  let claude: Slice2Status['herdrSkill']['claude'] = 'absent';
  if (st?.isSymbolicLink()) claude = path.resolve(path.dirname(copy), fs.readlinkSync(copy)) === agentsDir ? 'linked' : 'other';
  else if (st?.isDirectory()) claude = 'copy';
  else if (st) claude = 'other';
  const herdrSkill: Slice2Status['herdrSkill'] = { claude, drift: 'unknown' };
  const h = callHerdr(herdr, ['--skill']);
  const agentsSha = fileSha(path.join(agentsDir, 'SKILL.md'));
  if (!h.ok) herdrSkill.why = h.why;
  else if (agentsSha === null) herdrSkill.why = `no ${tilde(path.join(agentsDir, 'SKILL.md'), paths)}`;
  else herdrSkill.drift = agentsSha === sha256(Buffer.from(h.out, 'utf8')) ? 'same' : 'drifted';

  const plugins: Slice2Status['plugins'] = [];
  let pluginsError: string | undefined;
  try {
    for (const id of pluginsToDisable(paths).names) {
      const ep = settings?.enabledPlugins;
      plugins.push({ id, value: ep && Object.hasOwn(ep, id) ? JSON.stringify(ep[id]) : 'absent' });
    }
  } catch (e: any) {
    pluginsError = e.message;
  }

  let claudeMd: string | null = null;
  try {
    claudeMd = fs.readFileSync(paths.claudeMd, 'utf8');
  } catch {
    /* absent */
  }
  const attr = settings?.attribution;
  const hp = herdrPluginState(paths);
  return {
    skills,
    herdrSkill,
    plugins,
    pluginsError,
    attribution: { value: attr === undefined ? 'unset' : JSON.stringify(attr), block: markedBlockState(claudeMd, ATTRIBUTION_BLOCK) },
    herdrRule: herdrRuleState(claudeMd),
    postman: paths.postmanLeftovers.map((p) => {
      const exists = !!lstat(p);
      return { path: p, exists, size: exists ? human(diskUsage(p)) : '-' };
    }),
    herdrPlugin: hp.state === 'linked' ? `linked (${hp.enabled ? 'enabled' : 'disabled'}${hp.source ? `, ${hp.source}` : ''})` : hp.state,
    listing: skillListing(paths, settings),
  };
}

export function formatSlice2(r: Slice2Status, paths: Paths): string[] {
  const t = (p: string): string => tilde(p, paths);
  const ok = (b: boolean): string => (b ? 'ok  ' : 'WARN');
  const out: string[] = ['7. Prune and tidy (slice2)'];
  if (r.skills.error) out.push(`   WARN  skills list: ${r.skills.error}`);
  else out.push(`   ${ok(!r.skills.present.length)}  listed skills still present: ${r.skills.present.length} of ${r.skills.listed}${r.skills.present.length ? ` (${r.skills.present.join(', ')})` : ''}`);
  const hs = r.herdrSkill;
  const drift = hs.drift === 'unknown' ? `drift unknown: ${hs.why}` : hs.drift === 'same' ? 'matches `herdr --skill`' : 'drifted from `herdr --skill`';
  const hsState = hs.drift === 'drifted' ? `drifted (${hs.claude}; ~/.agents/skills/herdr/SKILL.md differs from \`herdr --skill\`)` : `${hs.claude} (${drift})`;
  out.push(`   ${ok(hs.claude === 'linked' && hs.drift !== 'drifted')}  ${t(path.join(paths.claudeSkills, 'herdr'))}: ${hsState}`);
  if (r.pluginsError) out.push(`   WARN  plugins list: ${r.pluginsError}`);
  for (const p of r.plugins) out.push(`   ${ok(p.value === 'false' || p.value === 'absent')}  enabledPlugins ${p.id}: ${p.value}`);
  out.push(`   ${ok(r.attribution.block === 'present')}  attribution: ${r.attribution.value}; ${t(paths.claudeMd)} attribution block: ${r.attribution.block}`);
  out.push(`   ${ok(r.herdrRule !== 'old')}  herdr paragraph in ${t(paths.claudeMd)}: ${r.herdrRule}`);
  for (const p of r.postman) out.push(`   ${ok(!p.exists)}  ${t(p.path)}: ${p.exists ? `present (${p.size})` : 'absent'}`);
  out.push(`   ${ok(!r.herdrPlugin.startsWith('linked'))}  herdr plugin ${HERDR_PLUGIN_ID}: ${r.herdrPlugin}`);
  const L = r.listing;
  out.push(`   skill listing (name + description + when_to_use; tokens = chars / 4):`);
  for (const x of [...L.rows, L.total, L.after]) out.push(`     ${x.source.padEnd(28)} ${String(x.count).padStart(4)} items ${String(x.chars).padStart(7)} chars  ~${x.tokens} tokens`);
  out.push(`   ${ok(L.total.tokens < L.target)}  listing ~${L.total.tokens} tokens now, ~${L.after.tokens} once slice2 is applied (target < ${L.target}); built-in commands not counted`);
  return out;
}
