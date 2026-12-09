// `snowy scan deps` (review stage 1): lockfiles → OSV → CVE aliases → CISA KEV, plus
// `npm audit` and `uv audit` where their lockfile exists and the tool is on PATH.
// Only names and versions of packages resolved from the public npm registry or PyPI
// leave the machine. Severity: KEV hit CRITICAL; CVSS ≥ 9 CRITICAL; ≥ 7 HIGH; else
// MEDIUM/LOW. Each finding's line is the lockfile line of the package's version, so the
// gate sees an added or bumped dependency as a changed line; the evidence also says
// whether it is new, bumped or already at the base.
import fs from 'node:fs';
import path from 'node:path';
import type { Finding, Severity, Source } from '../review/finding.ts';
import { findingId, maxSeverity, normalizeCwe, sortFindings } from '../review/finding.ts';
import type { Base } from '../review/git.ts';
import { listFiles, showAtBase } from '../review/git.ts';
import type { Dep, LockKind } from './lockfiles.ts';
import { lockKind, parseLockfile, pep503 } from './lockfiles.ts';
import type { Kev, OsvVuln, PkgQuery, VulnRef } from './osv.ts';
import { bandFor, fixedVersions, loadKev, queryBatch, scoreVuln, vulnDetails } from './osv.ts';
import type { ScanTools } from './tools.ts';

export type ScanResult = { findings: Finding[]; notes: string[] };
type Lock = { file: string; kind: LockKind; deps: Dep[]; base: Map<string, Set<string>> | null };

const OWASP_SUPPLY_CHAIN = 'A03:2025';
/** dependencies whose names must never leave the machine (git, file and link deps are never audited remotely) */
const PRIVATE_WHY = /private|registry is unknown|private-scopes/;

/** Scopes the user marked private in .snowy/private-scopes (one "@scope" per line); never sent anywhere. */
function privateScopes(root: string): string[] {
  try {
    return fs
      .readFileSync(path.join(root, '.snowy', 'private-scopes'), 'utf8')
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => /^@[\w.-]+$/.test(l));
  } catch {
    return [];
  }
}

function readLocks(root: string, base: Base, notes: string[]): Lock[] {
  const locks: Lock[] = [];
  const scopes = privateScopes(root);
  for (const file of listFiles(root).filter((f) => lockKind(f)).sort()) {
    const kind = lockKind(file)!;
    let deps: Dep[];
    try {
      deps = parseLockfile(kind, fs.readFileSync(path.join(root, file), 'utf8'));
    } catch (e: any) {
      notes.push(`${file}: not parsed (${e?.message ?? e})`);
      continue;
    }
    for (const d of deps) if (d.public && scopes.some((s) => d.name.startsWith(`${s}/`))) Object.assign(d, { public: false, why: 'scope listed in .snowy/private-scopes' });
    let baseMap: Map<string, Set<string>> | null = null;
    const old = showAtBase(root, base, file);
    if (old !== null) {
      baseMap = new Map();
      try {
        for (const d of parseLockfile(kind, old)) baseMap.set(d.name, (baseMap.get(d.name) ?? new Set()).add(d.version));
      } catch {
        baseMap = null;
      }
    } else baseMap = new Map(); // the lockfile is new: every dependency in it is new
    locks.push({ file, kind, deps, base: baseMap });
  }
  return locks;
}

function changeNote(lock: Lock, d: Dep, base: Base): string {
  if (!lock.base) return '';
  const was = lock.base.get(d.name);
  if (!was) return `new since ${base.ref}`;
  if (!was.has(d.version)) return `bumped from ${[...was].filter(Boolean).join(', ') || '?'} since ${base.ref}`;
  return `already at ${base.ref}`;
}

/** Group a package's vulnerability records that are the same issue (shared id or alias). */
function groupVulns(ids: string[], details: Map<string, OsvVuln>): OsvVuln[][] {
  const groups: { keys: Set<string>; vulns: OsvVuln[] }[] = [];
  for (const id of ids) {
    const v = details.get(id);
    if (!v) continue;
    const keys = new Set([v.id, ...(v.aliases ?? [])]);
    const hit = groups.filter((g) => [...keys].some((k) => g.keys.has(k)));
    if (!hit.length) groups.push({ keys, vulns: [v] });
    else {
      const [first, ...rest] = hit;
      for (const k of keys) first.keys.add(k);
      first.vulns.push(v);
      for (const r of rest) {
        for (const k of r.keys) first.keys.add(k);
        first.vulns.push(...r.vulns);
        groups.splice(groups.indexOf(r), 1);
      }
    }
  }
  return groups.map((g) => g.vulns);
}

function primaryId(keys: string[]): string {
  return keys.filter((k) => k.startsWith('CVE-')).sort()[0] ?? keys.filter((k) => k.startsWith('GHSA-')).sort()[0] ?? [...keys].sort()[0];
}

type Built = { finding: Finding; keys: Set<string>; pkg: string };

function depFinding(o: {
  source: Source;
  lock: Lock;
  dep: Dep;
  base: Base;
  keys: string[];
  severity: Severity;
  basis: string;
  summary: string;
  cwe: string | null;
  fixed: string[];
  kev: Kev | null;
  extra?: string;
}): Built {
  const { lock, dep, keys } = o;
  const cves = keys.filter((k) => k.startsWith('CVE-')).sort();
  const kevHit = o.kev ? cves.map((c) => [c, o.kev!.entries.get(c)] as const).find(([, e]) => e) : undefined;
  const severity: Severity = kevHit ? 'CRITICAL' : o.severity;
  const source: Source = kevHit ? 'kev' : o.source;
  const pid = primaryId(keys);
  const change = changeNote(lock, dep, o.base);
  const evidence = [
    [...keys].sort().join(', '),
    kevHit ? `CISA KEV lists ${kevHit[0]}` : null,
    o.basis,
    o.fixed.length ? `fixed in ${o.fixed.join(', ')}` : 'no fixed version listed',
    dep.dev ? 'dev dependency' : null,
    change || null,
    o.extra ?? null,
  ]
    .filter(Boolean)
    .join('; ');
  const finding: Finding = {
    id: findingId('deps', source, lock.file, pid, `${dep.name}@${dep.version}`),
    stage: 'deps',
    severity,
    title: `${dep.name}@${dep.version}: ${o.summary || pid} (${pid})`,
    file: lock.file,
    line: dep.line,
    cwe: o.cwe,
    owasp: OWASP_SUPPLY_CHAIN,
    evidence,
    exploit: kevHit
      ? `Known exploited in the wild (CISA KEV, added ${kevHit[1]!.dateAdded}${kevHit[1]!.knownRansomwareCampaignUse === 'Known' ? ', used in ransomware campaigns' : ''}): ${kevHit[1]!.vulnerabilityName}`
      : null,
    source,
    refuted: null,
  };
  return { finding, keys: new Set(keys), pkg: `${dep.ecosystem}|${dep.name}|${dep.version}|${lock.file}` };
}

const NPM_SEV: Record<string, Severity> = { critical: 'CRITICAL', high: 'HIGH', moderate: 'MEDIUM', low: 'LOW', info: 'INFO' };

async function npmAudit(tools: ScanTools, root: string, lock: Lock, base: Base, kev: Kev | null, built: Built[], notes: string[]): Promise<void> {
  const dir = path.join(root, path.dirname(lock.file));
  if (!fs.existsSync(path.join(dir, 'package.json'))) return;
  let res;
  try {
    res = await tools.exec('npm', ['audit', '--json', '--package-lock-only'], {
      cwd: dir,
      env: { ...process.env, npm_config_update_notifier: 'false', npm_config_fund: 'false' },
      timeoutMs: 120_000,
    });
  } catch (e: any) {
    notes.push(`npm audit (${lock.file}): not run (${e?.message ?? e})`);
    return;
  }
  let j: any;
  try {
    j = JSON.parse(res.stdout);
  } catch {
    notes.push(`npm audit (${lock.file}): exit ${res.code} without JSON output`);
    return;
  }
  if (j?.error) {
    notes.push(`npm audit (${lock.file}): ${j.error.summary ?? j.error.code ?? 'error'}`);
    return;
  }
  let reported = 0;
  let added = 0;
  const byKey = new Map(lock.deps.filter((d) => d.key).map((d) => [d.key!, d]));
  for (const v of Object.values<any>(j?.vulnerabilities ?? {})) {
    const nodes: string[] = Array.isArray(v?.nodes) ? v.nodes : [];
    for (const via of v?.via ?? []) {
      if (!via || typeof via !== 'object') continue; // a string means "via another package"
      reported++;
      const ghsa = /GHSA-[\w-]+/.exec(String(via.url ?? ''))?.[0] ?? `npm-advisory-${via.source}`;
      const deps = nodes.map((n) => byKey.get(n)).filter((d): d is Dep => !!d && d.name === via.name);
      for (const dep of deps) {
        const pkg = `npm|${dep.name}|${dep.version}|${lock.file}`;
        const known = built.find((b) => b.pkg === pkg && b.keys.has(ghsa));
        const cwe = Array.isArray(via.cwe) ? normalizeCwe(via.cwe[0]) : null;
        if (known) {
          if (!known.finding.cwe && cwe) known.finding.cwe = cwe;
          continue;
        }
        const score = typeof via.cvss?.score === 'number' && via.cvss.score > 0 ? via.cvss.score : null;
        const sev = score !== null ? bandFor(score) : (NPM_SEV[String(via.severity)] ?? 'MEDIUM');
        built.push(depFinding({ source: 'npm-audit', lock, dep, base, keys: [ghsa], severity: sev, basis: score !== null ? `CVSS ${score.toFixed(1)} (npm audit)` : `npm audit severity ${via.severity}`, summary: String(via.title ?? ''), cwe, fixed: [], kev, extra: 'reported by npm audit only' }));
        added++;
      }
    }
  }
  notes.push(`npm audit (${lock.file}): ${reported} advisories, ${added} not already found through OSV`);
}

async function uvAudit(tools: ScanTools, root: string, lock: Lock, base: Base, kev: Kev | null, built: Built[], details: Map<string, OsvVuln>, notes: string[]): Promise<void> {
  const dir = path.join(root, path.dirname(lock.file));
  let res;
  try {
    res = await tools.exec('uv', ['audit', '--frozen', '--output-format', 'json'], { cwd: dir, timeoutMs: 180_000 });
  } catch (e: any) {
    notes.push(`uv audit (${lock.file}): not run (${e?.message ?? e})`);
    return;
  }
  let j: any;
  try {
    j = JSON.parse(res.stdout);
  } catch {
    notes.push(`uv audit (${lock.file}): exit ${res.code} without JSON output`);
    return;
  }
  let added = 0;
  const list: any[] = Array.isArray(j?.vulnerabilities) ? j.vulnerabilities : [];
  for (const v of list) {
    const name = pep503(String(v?.dependency?.name ?? ''));
    const version = String(v?.dependency?.version ?? '');
    const dep = lock.deps.find((d) => d.name === name && d.version === version);
    if (!dep || typeof v?.id !== 'string') continue;
    const keys = [v.id, ...(Array.isArray(v.aliases) ? v.aliases : [])];
    const pkg = `PyPI|${name}|${version}|${lock.file}`;
    if (built.some((b) => b.pkg === pkg && keys.some((k) => b.keys.has(k)))) continue;
    const known = keys.map((k) => details.get(k)).find(Boolean);
    const scored = known ? scoreVuln(known) : { severity: 'MEDIUM' as Severity, basis: 'uv audit gives no severity' };
    built.push(depFinding({ source: 'uv-audit', lock, dep, base, keys, severity: scored.severity, basis: scored.basis, summary: String(v.summary ?? ''), cwe: null, fixed: Array.isArray(v.fix_versions) ? v.fix_versions.map(String) : [], kev, extra: 'reported by uv audit only' }));
    added++;
  }
  notes.push(`uv audit (${lock.file}): ${list.length} records (schema ${j?.schema?.version ?? '?'}), ${added} not already found through OSV`);
}

export async function scanDeps(o: { root: string; base: Base; tools: ScanTools; cacheDir: string; now: Date; offline: boolean }): Promise<ScanResult> {
  const notes: string[] = [];
  const http = o.offline ? null : o.tools.http;
  if (!o.offline && !http && o.tools.limited) notes.push(`no network: ${o.tools.limited}; using cached OSV and KEV data only`);
  const locks = readLocks(o.root, o.base, notes);
  if (!locks.length) {
    notes.push('no lockfiles found (package-lock.json, npm-shrinkwrap.json, pnpm-lock.yaml, yarn.lock, uv.lock, poetry.lock, requirements*.txt)');
    return { findings: [], notes };
  }
  const all = locks.flatMap((l) => l.deps.map((d) => ({ lock: l, dep: d })));
  const pub = all.filter((x) => x.dep.public && x.dep.version);
  const notPublic = all.filter((x) => !x.dep.public);
  const whyCount = new Map<string, number>();
  for (const x of notPublic) whyCount.set(x.dep.why ?? 'not public', (whyCount.get(x.dep.why ?? 'not public') ?? 0) + 1);
  notes.push(
    `${locks.length} lockfile${locks.length === 1 ? '' : 's'} (${locks.map((l) => l.file).join(', ')}): ${all.length} packages, ${pub.length} checked against OSV` +
      (notPublic.length ? `, ${notPublic.length} never sent (${[...whyCount].map(([w, n]) => `${n} ${w}`).join(', ')})` : ''),
  );
  const queries: PkgQuery[] = [];
  const qindex = new Map<string, number>();
  for (const x of pub) {
    const k = `${x.dep.ecosystem}|${x.dep.name}|${x.dep.version}`;
    if (!qindex.has(k)) {
      qindex.set(k, queries.length);
      queries.push({ ecosystem: x.dep.ecosystem, name: x.dep.name, version: x.dep.version });
    }
  }
  let refs: (VulnRef[] | null)[] = queries.map(() => null);
  let kev: Kev | null = null;
  try {
    refs = await queryBatch(http, o.cacheDir, queries, o.now);
  } catch (e: any) {
    notes.push(`OSV query failed: ${e?.message ?? e}`);
  }
  const unchecked = refs.filter((r) => r === null).length;
  if (unchecked) notes.push(`${unchecked} package versions not checked: ${http ? 'OSV did not answer' : 'offline and not in the cache'}`);
  const { vulns: details, missing } = await vulnDetails(http, o.cacheDir, refs.flatMap((r) => r ?? [])).catch((e: any) => {
    notes.push(`OSV details failed: ${e?.message ?? e}`);
    return { vulns: new Map<string, OsvVuln>(), missing: [] as string[] };
  });
  if (missing.length) notes.push(`${missing.length} vulnerability records not in the cache (offline): ${missing.slice(0, 5).join(', ')}${missing.length > 5 ? ', …' : ''}`);
  try {
    kev = await loadKev(http, o.cacheDir, o.now);
    if (!kev) notes.push('KEV catalog not available (offline with no cache): KEV escalation skipped');
    else if (kev.note) notes.push(kev.note);
  } catch (e: any) {
    notes.push(`KEV download failed (${e?.message ?? e}): KEV escalation skipped`);
  }

  const built: Built[] = [];
  for (const x of pub) {
    const r = refs[qindex.get(`${x.dep.ecosystem}|${x.dep.name}|${x.dep.version}`)!];
    if (!r?.length) continue;
    for (const group of groupVulns(r.map((v) => v.id), details)) {
      const keys = [...new Set(group.flatMap((v) => [v.id, ...(v.aliases ?? [])]))];
      // the most severe of the records that publish a severity; the highest CVSS score explains it
      const all = group.map(scoreVuln);
      const rated = all.filter((s) => s.basis !== 'no severity published');
      const scored = rated.length ? rated : all;
      const sev = scored.map((s) => s.severity).reduce(maxSeverity);
      const basis = (scored.filter((s) => s.score !== null).sort((a, b) => b.score! - a.score!)[0] ?? scored.find((s) => s.severity === sev)!).basis;
      const norm = x.dep.ecosystem === 'PyPI' ? pep503 : (s: string) => s;
      const fixed = [...new Set(group.flatMap((v) => fixedVersions(v, x.dep.ecosystem, x.dep.name, norm)))];
      const cwe = normalizeCwe(group.flatMap((v) => v.database_specific?.cwe_ids ?? [])[0]);
      const summary = group.map((v) => v.summary).find((s) => s) ?? '';
      built.push(depFinding({ source: 'osv', lock: x.lock, dep: x.dep, base: o.base, keys, severity: sev, basis, summary, cwe, fixed, kev }));
    }
  }

  if (!http) {
    if (locks.some((l) => l.kind === 'package-lock' || l.kind === 'uv')) notes.push('npm audit and uv audit skipped (no network)');
  } else {
    for (const lock of locks) {
      const tool = lock.kind === 'package-lock' ? 'npm' : lock.kind === 'uv' ? 'uv' : null;
      if (!tool || !o.tools.which(tool)) continue;
      // the auditors send every registry package in the lockfile, so a private one keeps them from running
      const priv = lock.deps.filter((d) => PRIVATE_WHY.test(d.why ?? ''));
      if (priv.length) {
        notes.push(`${tool} audit (${lock.file}): skipped, because it would send the names of ${priv.length} package${priv.length === 1 ? '' : 's'} not from the public registry`);
        continue;
      }
      if (tool === 'npm') await npmAudit(o.tools, o.root, lock, o.base, kev, built, notes);
      else await uvAudit(o.tools, o.root, lock, o.base, kev, built, details, notes);
    }
  }
  // the same package can appear in several lockfiles; ids differ by file, so keep each
  const seen = new Set<string>();
  const findings = built.map((b) => b.finding).filter((f) => !seen.has(f.id) && seen.add(f.id));
  return { findings: sortFindings(findings), notes };
}
