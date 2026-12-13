// `snowy scan sast` (review stage 3): opengrep over the changed JS/TS, Python and shell files,
// when it is on PATH, with snowy's own rules (shared/review/sast-rules/) plus the security rules
// of opengrep's community set (shared/review/opengrep-rules.json pins one commit). Only findings
// on added lines are reported, and the matched code is never stored or printed.
// The community rules are fetched once into the cache as rule files only (a git partial clone
// with a sparse checkout of *.yaml): the repo keeps example attack code beside its rules, which
// endpoint security software flags. opengrep itself runs offline on local rule files.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Finding, Severity, Source } from '../review/finding.ts';
import { findingId, sortFindings } from '../review/finding.ts';
import type { Base, FileChange } from '../review/git.ts';
import { changes } from '../review/git.ts';
import type { ScanTools } from './tools.ts';
import type { ScanResult } from './deps.ts';

export const SAST_RULES = fileURLToPath(new URL('../../shared/review/sast-rules/snowy.yaml', import.meta.url));
export const COMMUNITY_PIN = fileURLToPath(new URL('../../shared/review/opengrep-rules.json', import.meta.url));

/** Which community folders apply to a changed file. */
const LANGS: [RegExp, string[]][] = [
  [/\.[cm]?jsx?$/i, ['javascript']],
  [/\.[cm]?tsx?$/i, ['typescript', 'javascript']],
  [/\.py$/i, ['python']],
  [/\.(?:sh|bash)$/i, ['bash']],
];
const SKIP_PATH = /(?:^|\/)(?:node_modules|vendor|\.git|fixtures|__fixtures__)(?:\/|$)/;

type Pin = { repo: string; commit: string; dirs: string[] };

const OWN: Record<string, Severity> = { ERROR: 'HIGH', WARNING: 'MEDIUM', INFO: 'LOW' };

/** Community rules are noisier: HIGH only with high confidence; non-security rules are dropped. */
function communitySeverity(sev: string, confidence: unknown): Severity {
  if (sev === 'ERROR') return confidence === 'HIGH' ? 'HIGH' : 'MEDIUM';
  return sev === 'WARNING' ? 'LOW' : 'INFO';
}

const list = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : typeof v === 'string' ? [v] : []);
const cweOf = (v: unknown): string | null => list(v).map((s) => /CWE-\d+/.exec(s)?.[0]).find(Boolean) ?? null;
/** The newest OWASP Top 10 id named (A03:2025 over A03:2021). */
const owaspOf = (v: unknown): string | null =>
  list(v)
    .map((s) => /A\d{2}:\d{4}/.exec(s)?.[0])
    .filter((s): s is string => !!s)
    .sort((a, b) => b.slice(4).localeCompare(a.slice(4)))[0] ?? null;

/** The pinned community rules in the cache, fetched (rule files only) the first time; null when unavailable. */
async function communityDir(tools: ScanTools, cacheDir: string, pin: Pin, offline: boolean, notes: string[]): Promise<string | null> {
  const dir = path.join(cacheDir, 'opengrep-rules', pin.commit);
  if (fs.existsSync(path.join(dir, '.snowy-complete'))) return dir;
  if (offline) {
    notes.push('opengrep community rules: not fetched (offline); only snowy\'s rules ran');
    return null;
  }
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  const tmp = fs.mkdtempSync(path.join(path.dirname(dir), 'fetch-'));
  const git = (args: string[]) => tools.exec('git', args, { cwd: tmp, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, timeoutMs: 300_000 });
  const patterns = pin.dirs.flatMap((d) => [`/${d}/**/*.yaml`, `/${d}/**/*.yml`]);
  try {
    for (const args of [['clone', '-q', '--filter=blob:none', '--no-checkout', pin.repo, '.'], ['sparse-checkout', 'set', '--no-cone', ...patterns], ['checkout', '-q', pin.commit]]) {
      const r = await git(args);
      if (r.code !== 0) throw new Error(`git ${args[0]}: ${r.stderr.trim().split('\n').pop() ?? `exit ${r.code}`}`);
    }
    fs.writeFileSync(path.join(tmp, '.snowy-complete'), `${pin.repo}@${pin.commit}\n`);
    fs.renameSync(tmp, dir);
    notes.push(`opengrep community rules: fetched ${pin.commit.slice(0, 7)} (rule files only) into ${dir}`);
    return dir;
  } catch (e: any) {
    fs.rmSync(tmp, { recursive: true, force: true });
    notes.push(`opengrep community rules: not fetched (${e?.message ?? e}); only snowy's rules ran`);
    return null;
  }
}

export async function scanSast(o: { root: string; base: Base; tools: ScanTools; cacheDir: string; offline?: boolean; list?: FileChange[] }): Promise<ScanResult> {
  const notes: string[] = [];
  if (!o.tools.which('opengrep')) {
    notes.push('opengrep is not on PATH; code analysis skipped (install: see the README)');
    return { findings: [], notes };
  }
  const changed = (o.list ?? changes(o.root, o.base)).filter((c) => !c.binary && !SKIP_PATH.test(c.file) && LANGS.some(([re]) => re.test(c.file)) && fs.existsSync(path.join(o.root, c.file)));
  if (!changed.length) {
    notes.push('opengrep: no changed JS/TS, Python or shell files');
    return { findings: [], notes };
  }
  const pin: Pin = JSON.parse(fs.readFileSync(COMMUNITY_PIN, 'utf8'));
  const community = await communityDir(o.tools, o.cacheDir, pin, !!o.offline, notes);
  const dirs = community ? [...new Set(changed.flatMap((c) => LANGS.find(([re]) => re.test(c.file))![1]))].map((d) => path.join(community, d)).filter((d) => fs.existsSync(d)) : [];
  const args = ['scan', '--json', '--quiet', '--no-rewrite-rule-ids', '--skip-invalid-configs', '--config', SAST_RULES, ...dirs.flatMap((d) => ['--config', d]), '--', ...changed.map((c) => c.file)];
  const res = await o.tools.exec('opengrep', args, { cwd: o.root, timeoutMs: 600_000 });
  let out: any;
  try {
    if (res.code !== 0 && res.code !== 1) throw new Error(`exit ${res.code} (${res.stderr.trim().split('\n').pop() ?? ''})`);
    out = JSON.parse(res.stdout);
  } catch (e: any) {
    notes.push(`opengrep: ${e?.message ?? e}; its results are skipped`);
    return { findings: [], notes };
  }
  const added = new Map(changed.map((c) => [c.file, new Set(c.added.map((a) => a.line))]));
  const own: Finding[] = [];
  const others: Finding[] = [];
  let older = 0;
  for (const r of Array.isArray(out?.results) ? out.results : []) {
    const file = String(r.path);
    const start = Number(r.start?.line);
    const end = Number(r.end?.line ?? start);
    const lines = added.get(file);
    if (!lines || !Number.isInteger(start)) continue;
    let hit = false;
    for (let l = start; l <= end && !hit; l++) hit = lines.has(l);
    if (!hit) {
      older++;
      continue;
    }
    const m = r.extra?.metadata ?? {};
    const rule = String(r.check_id);
    const mine = rule.startsWith('snowy.');
    if (!mine && m.category !== 'security') continue;
    const source: Source = mine ? 'snowy-sast' : 'opengrep-rules';
    const sev = String(r.extra?.severity ?? 'INFO');
    const code = crypto.createHash('sha256').update(String(r.extra?.lines ?? '').trim()).digest('hex').slice(0, 12);
    (mine ? own : others).push({
      id: findingId('sast', source, file, rule, code),
      stage: 'sast',
      severity: mine ? (OWN[sev] ?? 'LOW') : communitySeverity(sev, m.confidence),
      title: String(r.extra?.message ?? rule).replace(/\s+/g, ' ').trim().slice(0, 200),
      file,
      line: start,
      cwe: cweOf(m.cwe),
      owasp: owaspOf(m.owasp),
      evidence: `opengrep rule ${rule} (${mine ? "snowy's rules" : `community rules ${pin.commit.slice(0, 7)}`})`,
      exploit: null,
      source,
      refuted: null,
    });
  }
  // a community rule on a line where snowy's rule already names the same weakness adds nothing
  const named = new Set(own.map((f) => `${f.file}:${f.line}:${f.cwe}`));
  const findings = [...own, ...others.filter((f) => !named.has(`${f.file}:${f.line}:${f.cwe}`))];
  notes.push(`opengrep: snowy's rules${dirs.length ? ` + community rules (${dirs.map((d) => path.basename(d)).join(', ')}, ${pin.commit.slice(0, 7)})` : ''} over ${changed.length} changed files${older ? `; ${older} findings on lines this change did not touch are left out` : ''}`);
  const seen = new Set<string>();
  return { findings: sortFindings(findings.filter((f) => !seen.has(f.id) && seen.add(f.id))), notes };
}
