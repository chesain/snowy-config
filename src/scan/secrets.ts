// `snowy scan secrets` (review stage 2): the added lines of the diff and new untracked
// files against ~30 provider-prefixed rules vendored from gitleaks
// (content/review/secret-rules.json, MIT), plus gitleaks or betterleaks when on PATH.
// A tracked .env file is HIGH. A match is never printed or stored whole: findings carry
// the rule, file:line and a masked preview (src/env masking), and every matched value
// goes into the output scrubber.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Finding, Severity, Source } from '../review/finding.ts';
import { findingId, sortFindings } from '../review/finding.ts';
import type { Base, FileChange } from '../review/git.ts';
import { EMPTY_TREE, changes, trackedFiles } from '../review/git.ts';
import { entropy, mask } from '../env/dotenv.ts';
import type { ScanTools } from './tools.ts';
import type { ScanResult } from './deps.ts';

export const RULES_FILE = fileURLToPath(new URL('../../content/review/secret-rules.json', import.meta.url));

export type SecretRule = { id: string; description: string; re: RegExp; entropy?: number; keywords: string[]; allow: RegExp[]; severity: Severity };

export function loadRules(file = RULES_FILE): { rules: SecretRule[]; commit: string } {
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  const rules = (doc.rules as any[]).map((r) => ({
    id: String(r.id),
    description: String(r.description ?? ''),
    re: new RegExp(r.regex, `${r.flags ?? ''}g`),
    ...(typeof r.entropy === 'number' ? { entropy: r.entropy } : {}),
    keywords: (r.keywords ?? []).map((k: string) => k.toLowerCase()),
    allow: (r.allow ?? []).map((a: string) => new RegExp(a)),
    severity: (r.severity ?? 'HIGH') as Severity,
  }));
  return { rules, commit: String(doc.source?.commit ?? '') };
}

// A reduced form of gitleaks' global path allowlist: generated lockfiles, binaries,
// images, fonts and vendored folders, plus snowy's own rule file.
const SKIP_PATH = [
  /(?:^|\/)(?:deno\.lock|npm-shrinkwrap\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|poetry\.lock|Pipfile\.lock|uv\.lock|go\.sum|Cargo\.lock|composer\.lock|Gemfile\.lock)$/,
  /(?:^|\/)(?:node_modules|vendor|bower_components|\.git)(?:\/|$)/,
  /\.(?:bmp|gif|jpe?g|png|svg|tiff?|ico|webp|eot|[ot]tf|woff2?|pdf|zip|gz|tgz|jar|exe|dll|so|dylib|bin|wasm)$/i,
  /(?:^|\/)secret-rules\.json$/,
];

const ENV_FILE = /^\.env(\..+)?$/;
const ENV_EXAMPLE = /\.(example|sample|template|dist)$/;

/** Consecutive added lines, joined, so multi-line rules (private keys) can match. */
function segments(c: FileChange): { start: number; text: string }[] {
  const out: { start: number; text: string }[] = [];
  let cur: { start: number; lines: string[]; last: number } | null = null;
  for (const a of c.added) {
    if (cur && a.line === cur.last + 1) {
      cur.lines.push(a.text);
      cur.last = a.line;
    } else {
      if (cur) out.push({ start: cur.start, text: cur.lines.join('\n') });
      cur = { start: a.line, lines: [a.text], last: a.line };
    }
  }
  if (cur) out.push({ start: cur.start, text: cur.lines.join('\n') });
  return out;
}

const hash = (s: string): string => crypto.createHash('sha256').update(s).digest('hex').slice(0, 12);

function cweFor(ruleId: string): { cwe: string; owasp: string } {
  return ruleId === 'private-key' || ruleId === 'age-secret-key' ? { cwe: 'CWE-321', owasp: 'A04:2025' } : { cwe: 'CWE-798', owasp: 'A07:2025' };
}

/** Matches of the vendored rules in one file's added lines. */
export function matchRules(rules: SecretRule[], file: string, c: FileChange, commit: string, secrets: Set<string>): Finding[] {
  const out: Finding[] = [];
  for (const seg of segments(c)) {
    const lower = seg.text.toLowerCase();
    for (const rule of rules) {
      if (rule.keywords.length && !rule.keywords.some((k) => lower.includes(k))) continue;
      rule.re.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = rule.re.exec(seg.text))) {
        if (m[0] === '') {
          rule.re.lastIndex++;
          continue;
        }
        const secret = m.slice(1).find((g) => g) ?? m[0];
        if (rule.entropy !== undefined && entropy(secret) < rule.entropy) continue;
        if (rule.allow.some((a) => a.test(secret))) continue;
        const before = seg.text.slice(0, m.index);
        const line = seg.start + (before.match(/\n/g)?.length ?? 0);
        const lineText = seg.text.split('\n')[line - seg.start] ?? '';
        if (lineText.includes('gitleaks:allow')) continue;
        secrets.add(secret);
        const { cwe, owasp } = cweFor(rule.id);
        out.push({
          id: findingId('secrets', 'gitleaks-rules', file, rule.id, hash(secret)),
          stage: 'secrets',
          severity: rule.severity,
          title: `Possible secret (${rule.id}) in an added line`,
          file,
          line,
          cwe,
          owasp,
          evidence: `rule ${rule.id} (vendored from gitleaks ${commit.slice(0, 7)}); match ${mask(secret)}`,
          exploit: null,
          source: 'gitleaks-rules',
          refuted: null,
        });
      }
    }
  }
  return out;
}

type External = { tool: 'gitleaks' | 'betterleaks'; path: string };

async function runExternal(tools: ScanTools, ext: External, root: string, base: Base, notes: string[]): Promise<Finding[]> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'snowy-leaks-'));
  const report = path.join(dir, 'report.json');
  try {
    // gitleaks flags per its README at the vendored commit; betterleaks is run with the
    // same gitleaks-compatible flags and with validation forced off, so no secret is
    // ever sent to a provider.
    const args = ['git', `--log-opts=${base.commit}..HEAD`, '--redact', '--report-format', 'json', '--report-path', report, '--exit-code', '0', '--no-banner', root];
    const env = { ...process.env, BETTERLEAKS_VALIDATE: 'false', BETTERLEAKS_ANALYZE: 'false' };
    const res = await tools.exec(ext.tool, args, { cwd: root, env, timeoutMs: 300_000 });
    if (res.code !== 0) {
      notes.push(`${ext.tool}: exit ${res.code} (${res.stderr.trim().split('\n').pop() ?? ''}); its results are skipped`);
      return [];
    }
    const list = JSON.parse(fs.readFileSync(report, 'utf8'));
    const out: Finding[] = [];
    for (const r of Array.isArray(list) ? list : []) {
      const rule = String(r.RuleID ?? 'unknown');
      const file = String(r.File ?? '');
      const line = Number.isInteger(r.StartLine) && r.StartLine > 0 ? r.StartLine : null;
      const { cwe, owasp } = cweFor(rule);
      out.push({
        id: findingId('secrets', ext.tool, file, rule, String(r.Fingerprint ?? '').split(':').slice(1).join(':')),
        stage: 'secrets',
        severity: rule.startsWith('generic') ? 'MEDIUM' : 'HIGH',
        title: `Possible secret (${rule}) in a commit since the base`,
        file: file || null,
        line,
        cwe,
        owasp,
        evidence: `${ext.tool} rule ${rule}${r.Commit ? ` in commit ${String(r.Commit).slice(0, 7)}` : ''} (value redacted by ${ext.tool})`,
        exploit: null,
        source: ext.tool as Source,
        refuted: null,
      });
    }
    notes.push(`${ext.tool}: ${out.length} findings in commits ${base.commit.slice(0, 7)}..HEAD`);
    return out;
  } catch (e: any) {
    notes.push(`${ext.tool}: not run (${e?.message ?? e})`);
    return [];
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export async function scanSecrets(o: { root: string; base: Base; tools: ScanTools; secrets: Set<string>; list?: FileChange[] }): Promise<ScanResult> {
  const notes: string[] = [];
  const { rules, commit } = loadRules();
  const list = o.list ?? changes(o.root, o.base);
  let findings: Finding[] = [];
  let scanned = 0;
  for (const c of list) {
    if (c.binary || SKIP_PATH.some((re) => re.test(c.file))) continue;
    scanned++;
    findings.push(...matchRules(rules, c.file, c, commit, o.secrets));
  }
  for (const file of trackedFiles(o.root)) {
    const base = path.posix.basename(file);
    if (!ENV_FILE.test(base) || ENV_EXAMPLE.test(base)) continue;
    const ch = list.find((c) => c.file === file);
    findings.push({
      id: findingId('secrets', 'gitleaks-rules', file, 'tracked-env'),
      stage: 'secrets',
      severity: 'HIGH',
      title: 'A .env file is tracked by git',
      file,
      line: ch?.added[0]?.line ?? 1,
      cwe: 'CWE-798',
      owasp: 'A07:2025',
      evidence: `${file} is in the git index${ch ? ` and changed since ${o.base.ref}` : ` (already tracked at ${o.base.ref})`}; .env files usually hold credentials and belong in .gitignore`,
      exploit: null,
      source: 'gitleaks-rules',
      refuted: null,
    });
  }
  notes.push(`${rules.length} vendored gitleaks rules (commit ${commit.slice(0, 7)}) over the added lines of ${scanned} files`);
  const ext: External | null = o.tools.which('gitleaks') ? { tool: 'gitleaks', path: o.tools.which('gitleaks')! } : o.tools.which('betterleaks') ? { tool: 'betterleaks', path: o.tools.which('betterleaks')! } : null;
  if (ext && o.base.commit !== EMPTY_TREE) {
    const more = await runExternal(o.tools, ext, o.root, o.base, notes);
    const have = new Set(findings.map((f) => `${f.file}:${f.line}`));
    findings.push(...more.filter((f) => !have.has(`${f.file}:${f.line}`)));
  } else if (!ext) notes.push('gitleaks and betterleaks are not on PATH; only the vendored rules ran');
  const seen = new Set<string>();
  findings = findings.filter((f) => !seen.has(f.id) && seen.add(f.id));
  return { findings: sortFindings(findings), notes };
}
