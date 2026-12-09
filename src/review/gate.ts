// `snowy review gate` (review stage 7). A finding blocks only if all hold:
//   1. it is CRITICAL or HIGH, and not refuted (a refuted finding counts as MEDIUM);
//   2. it has file:line, and that line is a changed line (pre-existing never blocks);
//   3. model findings: a CWE or OWASP id, and an exploit path. Dependency, secret and
//      SAST findings block on severity and the changed lockfile or code line alone;
//      hygiene findings are warnings and never block;
//   4. no active waiver names it.
import path from 'node:path';
import type { Finding } from './finding.ts';
import { sortFindings } from './finding.ts';
import type { Waiver } from './waivers.ts';
import { isActive } from './waivers.ts';

export type Verdict = { finding: Finding; blocks: boolean; why: string };
export type GateResult = { blocked: boolean; verdicts: Verdict[]; activeWaivers: Waiver[]; expiredWaivers: Waiver[] };

function rel(file: string, root: string): string {
  let f = file;
  if (path.isAbsolute(f)) {
    const r = path.relative(root, f);
    if (!r.startsWith('..')) f = r;
  }
  return f.replace(/^\.\//, '').split(path.sep).join('/');
}

export function judge(f: Finding, changed: Map<string, Set<number>>, waivers: Waiver[], now: Date, root: string): Verdict {
  const no = (why: string): Verdict => ({ finding: f, blocks: false, why });
  if (f.refuted) return no(`refuted by ${f.refuted.by}${f.refuted.reason ? `: ${f.refuted.reason}` : ''} (counts as MEDIUM)`);
  if (f.severity !== 'CRITICAL' && f.severity !== 'HIGH') return no(`${f.severity} never blocks`);
  if (f.stage === 'hygiene') return no('hygiene findings are warnings');
  if (!f.file || !f.line) return no('no file:line');
  const file = rel(f.file, root);
  if (!changed.get(file)?.has(f.line)) return no(`pre-existing: ${file}:${f.line} is not a changed line`);
  if (f.stage === 'model') {
    if (!f.cwe && !f.owasp) return no('model finding without a CWE or OWASP id');
    if (!f.exploit?.trim()) return no('model finding without an exploit path');
  }
  const mine = waivers.filter((w) => w.id === f.id);
  const active = mine.find((w) => isActive(w, now));
  if (active) return no(`waived until ${active.expires.slice(0, 10)} by ${active.author}: ${active.reason}`);
  const expired = mine.length ? ` (its waiver expired ${mine.map((w) => w.expires.slice(0, 10)).sort().pop()})` : '';
  const what =
    f.stage === 'model'
      ? `${[f.cwe, f.owasp].filter(Boolean).join(', ')}, exploit path given`
      : f.stage === 'deps'
        ? `${f.source === 'kev' ? 'CISA KEV hit' : 'known vulnerability'} in an added or changed dependency`
        : f.stage === 'secrets'
          ? 'secret in an added line'
          : `${f.stage} finding`;
  return { finding: f, blocks: true, why: `${f.severity} at ${file}:${f.line}, a changed line; ${what}${expired}` };
}

export function runGate(findings: Finding[], changed: Map<string, Set<number>>, waivers: Waiver[], now: Date, root: string): GateResult {
  const verdicts = sortFindings(findings).map((f) => judge(f, changed, waivers, now, root));
  return {
    blocked: verdicts.some((v) => v.blocks),
    verdicts,
    activeWaivers: waivers.filter((w) => isActive(w, now)),
    expiredWaivers: waivers.filter((w) => !isActive(w, now)),
  };
}

export function formatGate(r: GateResult, baseLabel: string): string[] {
  const block = r.verdicts.filter((v) => v.blocks);
  const pass = r.verdicts.filter((v) => !v.blocks);
  const loc = (f: Finding): string => (f.file ? `${f.file}${f.line ? `:${f.line}` : ''}` : '-');
  const out = [`review gate: ${r.blocked ? 'BLOCKED' : 'pass'} (${block.length} blocking, ${pass.length} not blocking; base ${baseLabel})`];
  if (block.length) {
    out.push('', 'Blocking:');
    for (const v of block) out.push(`  ${v.finding.severity}  ${v.finding.id}  ${loc(v.finding)}  ${v.finding.title}`, `      why: ${v.why}`);
  }
  if (pass.length) {
    out.push('', 'Not blocking:');
    for (const v of pass) out.push(`  ${v.finding.severity}  ${v.finding.id}  ${loc(v.finding)}  ${v.finding.title}  (${v.why})`);
  }
  out.push('', `waivers: ${r.activeWaivers.length} active, ${r.expiredWaivers.length} expired`);
  if (r.blocked) out.push('To waive one: snowy review waive <id> --reason "<why>" [--days 30]');
  return out;
}
