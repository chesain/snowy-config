// The one finding shape every scanner, the cross-model reviewer and the gate share.
// It is the contract with the `review` skill (s3a): keep fields and values stable.
import crypto from 'node:crypto';

export const SEVERITIES = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW', 'INFO'] as const;
export type Severity = (typeof SEVERITIES)[number];
const STAGES = ['deps', 'secrets', 'sast', 'hygiene', 'model'] as const;
export type Stage = (typeof STAGES)[number];
export type Source =
  | 'osv'
  | 'kev'
  | 'npm-audit'
  | 'uv-audit'
  | 'gitleaks-rules'
  | 'gitleaks'
  | 'betterleaks'
  | 'hygiene'
  | 'snowy-sast'
  | 'opengrep-rules'
  | 'codex'
  | 'claude'
  | 'agy';

export type Refutation = { by: string; reason: string; at: string };

export type Finding = {
  /** stable hash of stage + source + file + rule/title (+ package@version for deps), so waivers survive re-runs */
  id: string;
  stage: Stage;
  severity: Severity;
  title: string;
  file: string | null;
  line: number | null;
  cwe: string | null;
  owasp: string | null;
  evidence: string;
  exploit: string | null;
  source: Source;
  refuted: Refutation | null;
};

/** 16 hex characters of sha256 over the parts. */
export function findingId(...parts: (string | number | null | undefined)[]): string {
  return crypto
    .createHash('sha256')
    .update(parts.map((p) => (p === null || p === undefined ? '' : String(p))).join('\0'))
    .digest('hex')
    .slice(0, 16);
}

export function rank(s: Severity): number {
  return SEVERITIES.indexOf(s);
}

export function maxSeverity(a: Severity, b: Severity): Severity {
  return rank(a) <= rank(b) ? a : b;
}

/** Most severe first, then file, then line. */
export function sortFindings(list: Finding[]): Finding[] {
  return [...list].sort(
    (a, b) => rank(a.severity) - rank(b.severity) || (a.file ?? '').localeCompare(b.file ?? '') || (a.line ?? 0) - (b.line ?? 0) || a.id.localeCompare(b.id),
  );
}

const CWE = /^CWE-\d{1,5}$/;
const OWASP = /^A(0[1-9]|10):20\d\d$/;

export function normalizeCwe(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const m = /CWE[-_ ]?(\d{1,5})/i.exec(v);
  return m ? `CWE-${m[1]}` : null;
}

export function normalizeOwasp(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const m = /\bA(0[1-9]|10)[:_ -]?(20\d\d)\b/i.exec(v);
  return m ? `A${m[1]}:${m[2]}` : null;
}

/**
 * Check a finding read from a file (the gate's --findings input). Returns the problem
 * or null. Unknown extra fields are allowed; missing optional ones must be null.
 */
export function invalidFinding(f: any): string | null {
  if (!f || typeof f !== 'object' || Array.isArray(f)) return 'not an object';
  if (typeof f.id !== 'string' || !f.id) return 'id must be a non-empty string';
  if (!(STAGES as readonly string[]).includes(f.stage)) return `stage must be one of ${STAGES.join('|')}`;
  if (!(SEVERITIES as readonly string[]).includes(f.severity)) return `severity must be one of ${SEVERITIES.join('|')}`;
  if (typeof f.title !== 'string') return 'title must be a string';
  if (f.file !== null && typeof f.file !== 'string') return 'file must be a string or null';
  if (f.line !== null && !(Number.isInteger(f.line) && f.line > 0)) return 'line must be a positive integer or null';
  if (f.cwe !== null && !(typeof f.cwe === 'string' && CWE.test(f.cwe))) return 'cwe must look like CWE-79 or be null';
  if (f.owasp !== null && !(typeof f.owasp === 'string' && OWASP.test(f.owasp))) return 'owasp must look like A03:2025 or be null';
  if (f.exploit !== null && typeof f.exploit !== 'string') return 'exploit must be a string or null';
  if (f.refuted !== null && !(f.refuted && typeof f.refuted === 'object')) return 'refuted must be null or { by, reason, at }';
  return null;
}

/** Fill absent optional fields with null, so hand-written or older files still load. */
export function withDefaults(f: any): any {
  if (!f || typeof f !== 'object') return f;
  const out = { ...f };
  for (const k of ['file', 'line', 'cwe', 'owasp', 'exploit', 'refuted']) if (out[k] === undefined) out[k] = null;
  if (out.evidence === undefined) out.evidence = '';
  return out;
}

/** Human table: severity, id, location, title. */
export function formatFindings(list: Finding[]): string[] {
  if (!list.length) return ['no findings'];
  const rows = sortFindings(list).map((f) => [f.severity, f.id, f.file ? `${f.file}${f.line ? `:${f.line}` : ''}` : '-', f.title]);
  const w = [0, 1, 2].map((i) => Math.max(...rows.map((r) => r[i].length)));
  const out = rows.map((r) => `${r[0].padEnd(w[0])}  ${r[1].padEnd(w[1])}  ${r[2].padEnd(w[2])}  ${r[3]}`);
  const counts = SEVERITIES.map((s) => [s, list.filter((f) => f.severity === s).length] as const).filter(([, n]) => n > 0);
  out.push('', `${list.length} finding${list.length === 1 ? '' : 's'}: ${counts.map(([s, n]) => `${n} ${s}`).join(', ')}`);
  return out;
}
