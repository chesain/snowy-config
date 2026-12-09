// `snowy scan hygiene` (review stage 4): warnings only (LOW or INFO), never blocking.
// Large files (over 500 kB, the pre-commit check-added-large-files default), merge
// markers, debug leftovers (console.log in non-test code, debugger, breakpoint(),
// pdb.set_trace) and focused tests (.only, fit(, fdescribe) in the added lines.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Finding, Severity } from '../review/finding.ts';
import { findingId, sortFindings } from '../review/finding.ts';
import type { Base, FileChange } from '../review/git.ts';
import { changes } from '../review/git.ts';
import type { ScanResult } from './deps.ts';

export const MAX_KB = 500;
const JS = /\.(?:[cm]?[jt]sx?|vue|svelte)$/i;
const PY = /\.py$/i;
const TEST = /(?:^|\/)(?:test|tests|__tests__|spec|specs|__mocks__|e2e)\/|\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)test_[^/]*\.py$|_test\.py$/i;

type Check = { check: string; severity: Severity; title: string; cwe: string | null; applies: (file: string) => boolean; re: RegExp };

const CHECKS: Check[] = [
  { check: 'console-log', severity: 'INFO', title: 'console.log added in non-test code', cwe: 'CWE-489', applies: (f) => JS.test(f) && !TEST.test(f), re: /\bconsole\.log\s*\(/ },
  { check: 'debugger', severity: 'LOW', title: 'debugger statement added', cwe: 'CWE-489', applies: (f) => JS.test(f), re: /(?:^|[;{}\s])debugger\s*(?:;|$)/ },
  { check: 'breakpoint', severity: 'LOW', title: 'breakpoint() added', cwe: 'CWE-489', applies: (f) => PY.test(f), re: /(?:^|[^\w.])breakpoint\(\s*\)/ },
  { check: 'pdb', severity: 'LOW', title: 'pdb/ipdb set_trace or import added', cwe: 'CWE-489', applies: (f) => PY.test(f), re: /\b(?:i?pdb|pudb)\.set_trace\s*\(|^\s*import\s+(?:i?pdb|pudb)\b/ },
  { check: 'focused-test', severity: 'LOW', title: 'focused test (.only) added', cwe: null, applies: (f) => JS.test(f), re: /\b(?:describe|it|test|context|suite)\.only\s*\(/ },
  { check: 'focused-test-f', severity: 'LOW', title: 'focused test (fit / fdescribe) added', cwe: null, applies: (f) => JS.test(f), re: /(?:^|[^\w.$])(?:fit|fdescribe|fcontext)\s*\(/ },
];

const COMMENT = /^\s*(?:\/\/|#|\*|\/\*)/;
const hash = (s: string): string => crypto.createHash('sha256').update(s.trim()).digest('hex').slice(0, 12);

function finding(file: string, line: number | null, check: string, severity: Severity, title: string, cwe: string | null, evidence: string, key: string): Finding {
  return {
    id: findingId('hygiene', 'hygiene', file, check, key),
    stage: 'hygiene',
    severity,
    title,
    file,
    line,
    cwe,
    owasp: null,
    evidence,
    exploit: null,
    source: 'hygiene',
    refuted: null,
  };
}

export function hygieneFor(root: string, list: FileChange[]): Finding[] {
  const out: Finding[] = [];
  for (const c of list) {
    try {
      const st = fs.statSync(path.join(root, c.file));
      if (st.isFile() && st.size > MAX_KB * 1024) out.push(finding(c.file, null, 'large-file', 'LOW', `file over ${MAX_KB} kB`, null, `${c.file} is ${Math.round(st.size / 1024)} kB (${c.status}); consider Git LFS or keeping it out of the repo`, String(st.size)));
    } catch {
      /* deleted */
    }
    if (c.binary) continue;
    const opens = c.added.some((a) => /^<{7}(?: |$)/.test(a.text));
    for (const a of c.added) {
      if (/^(?:<{7}|>{7})(?: |$)/.test(a.text) || (opens && /^={7}$/.test(a.text))) {
        out.push(finding(c.file, a.line, 'merge-marker', 'LOW', 'merge conflict marker added', null, `line starts with ${a.text.slice(0, 7)}`, `${a.line}`));
        continue;
      }
      if (COMMENT.test(a.text)) continue;
      for (const k of CHECKS) {
        if (!k.applies(c.file)) continue;
        const m = k.re.exec(a.text);
        // only the matched token: the rest of the line could hold anything, secrets included
        if (m) out.push(finding(c.file, a.line, k.check, k.severity, k.title, k.cwe, `added line ${a.line} matches \`${m[0].trim()}\``, hash(a.text)));
      }
    }
  }
  return out;
}

export async function scanHygiene(o: { root: string; base: Base; list?: FileChange[] }): Promise<ScanResult> {
  const list = o.list ?? changes(o.root, o.base);
  const findings = hygieneFor(o.root, list);
  const seen = new Set<string>();
  return { findings: sortFindings(findings.filter((f) => !seen.has(f.id) && seen.add(f.id))), notes: [`hygiene checks over ${list.length} changed files`] };
}
