// `snowy scan sast` (review stage 3) with a fake opengrep and git: arguments, severity for
// snowy's and the community rules, added lines only, no code in findings, the one-time
// rule-files-only fetch, offline, failures as notes; plus one run of the real opengrep.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { makeHome, run } from './helpers.ts';
import { fakeTools, makeRepo, write } from './scan-helpers.ts';
import type { ExecOpts } from '../src/scan/tools.ts';
import { realExec } from '../src/scan/tools.ts';
import { SAST_RULES } from '../src/scan/sast.ts';
import type { Finding } from '../src/review/finding.ts';

const CODE = 'const x = run("ls " + userInput); // marker-code-text';
const hit = (rule: string, file: string, line: number, severity: string, metadata: object) => ({ check_id: rule, path: file, start: { line }, end: { line }, extra: { severity, message: `msg ${rule}`, metadata, lines: CODE } });

/** git that "clones" by writing one rule file per folder, and opengrep that answers `results`. */
function fakes(results: object[], o: { gitFails?: boolean; opengrepCode?: number } = {}) {
  return fakeTools({
    onPath: ['opengrep'],
    exec: (cmd: string, args: string[], opts: ExecOpts) => {
      if (cmd === 'git') {
        if (o.gitFails) return { code: 128, stdout: '', stderr: 'fatal: unable to access' };
        if (args[0] === 'checkout') for (const d of ['javascript', 'python']) write(opts.cwd, { [`${d}/r.yaml`]: 'rules: []\n' });
        return { code: 0, stdout: '', stderr: '' };
      }
      return { code: o.opengrepCode ?? 0, stdout: JSON.stringify({ results, errors: [] }), stderr: o.opengrepCode ? 'fatal: bad rule' : '' };
    },
  });
}

function repoWithChange(): string {
  const repo = makeRepo({ 'README.md': '# x\n', 'src/old.py': 'a = 1\nb = 2\n' });
  write(repo, { 'src/app.js': 'line1\nline2\nline3\n', 'src/old.py': 'a = 1\nb = 2\nc = 3\n', 'test/fixtures/bad.js': 'x\n' });
  return repo;
}

test('scan sast: snowy\'s rules and the community security rules on added lines, deduplicated, no code stored', async () => {
  const repo = repoWithChange();
  const home = makeHome();
  const tools = fakes([
    hit('snowy.js.shell-command-from-string', 'src/app.js', 2, 'ERROR', { cwe: 'CWE-78', owasp: 'A05:2025' }),
    hit('detect-child-process', 'src/app.js', 2, 'ERROR', { category: 'security', confidence: 'LOW', cwe: ['CWE-78: OS Command Injection'], owasp: ['A01:2017 - Injection', 'A03:2021 - Injection'] }),
    hit('express-xss', 'src/app.js', 3, 'ERROR', { category: 'security', confidence: 'HIGH', cwe: ['CWE-79: XSS'], owasp: ['A07:2017 - XSS', 'A03:2021 - Injection'] }),
    hit('weak-random', 'src/app.js', 1, 'WARNING', { category: 'security', confidence: 'MEDIUM', cwe: 'CWE-330' }),
    hit('unchecked-call', 'src/app.js', 1, 'WARNING', { category: 'correctness' }),
    hit('avoid-pickle', 'src/old.py', 1, 'WARNING', { category: 'security', cwe: ['CWE-502'] }),
    hit('snowy.py.flask-debug', 'src/old.py', 3, 'WARNING', { cwe: 'CWE-489', owasp: 'A02:2025' }),
  ]);
  const r = await run(home, ['scan', 'sast', '--json', '--base', 'HEAD'], { cwd: repo, scanTools: tools });
  assert.equal(r.code, 0, r.err);
  const got = JSON.parse(r.out) as Finding[];
  assert.deepEqual(
    got.map((f) => [f.source, f.severity, f.file, f.line, f.cwe, f.owasp]),
    [
      ['snowy-sast', 'HIGH', 'src/app.js', 2, 'CWE-78', 'A05:2025'],
      ['opengrep-rules', 'HIGH', 'src/app.js', 3, 'CWE-79', 'A03:2021'],
      ['snowy-sast', 'MEDIUM', 'src/old.py', 3, 'CWE-489', 'A02:2025'],
      ['opengrep-rules', 'LOW', 'src/app.js', 1, 'CWE-330', null],
    ],
    'community CWE-78 on line 2 repeats snowy\'s rule; correctness rules and the untouched old.py:1 are left out',
  );
  assert.ok(got.every((f) => f.stage === 'sast' && f.exploit === null));
  assert.doesNotMatch(r.out + r.err, /marker-code-text/, 'the matched code is never printed');
  assert.match(r.err, /fetched f1d2b56 \(rule files only\)/);
  assert.match(r.err, /1 findings on lines this change did not touch are left out/);
  // the calls: a partial clone with a yaml-only sparse checkout, then opengrep on local rules
  const git = tools.calls.filter((c) => c.cmd === 'git').map((c) => c.args);
  assert.deepEqual(git[0].slice(0, 4), ['clone', '-q', '--filter=blob:none', '--no-checkout']);
  assert.ok(git[1].slice(3).every((p) => /\*\.ya?ml$/.test(p)), 'only rule files are checked out');
  assert.deepEqual(git[2], ['checkout', '-q', 'f1d2b562b414783763fd02a6ed2736eaed622efa']);
  const og = tools.calls.find((c) => c.cmd === 'opengrep')!.args;
  assert.ok(og.includes('--no-rewrite-rule-ids'));
  assert.equal(og[og.indexOf('--config') + 1], SAST_RULES);
  assert.deepEqual(og.slice(og.indexOf('--') + 1).sort(), ['src/app.js', 'src/old.py'], 'fixtures and non-code files are not scanned');
  assert.deepEqual(og.filter((a) => a.includes('opengrep-rules')).map((a) => path.basename(a)).sort(), ['javascript', 'python']);
  // the second run uses the cache: no git
  const again = fakes([]);
  assert.equal((await run(home, ['scan', 'sast', '--base', 'HEAD'], { cwd: repo, scanTools: again })).code, 0);
  assert.equal(again.calls.filter((c) => c.cmd === 'git').length, 0);
});

test('scan sast: no opengrep, offline, a failed fetch and a failed opengrep are notes, never errors', async () => {
  const repo = repoWithChange();
  const none = await run(makeHome(), ['scan', 'sast', '--base', 'HEAD'], { cwd: repo, scanTools: fakeTools() });
  assert.equal(none.code, 0);
  assert.match(none.err, /opengrep is not on PATH; code analysis skipped/);
  const off = fakes([]);
  const o = await run(makeHome(), ['scan', 'sast', '--offline', '--base', 'HEAD'], { cwd: repo, scanTools: off });
  assert.equal(o.code, 0, o.err);
  assert.match(o.err, /not fetched \(offline\); only snowy's rules ran/);
  assert.equal(off.calls.filter((c) => c.cmd === 'git').length, 0);
  const failing = fakes([], { gitFails: true });
  const f = await run(makeHome(), ['scan', 'sast', '--base', 'HEAD'], { cwd: repo, scanTools: failing });
  assert.match(f.err, /not fetched \(git clone: fatal: unable to access\); only snowy's rules ran/);
  assert.equal(failing.calls.find((c) => c.cmd === 'opengrep')!.args.filter((a) => a === '--config').length, 1);
  const broken = await run(makeHome(), ['scan', 'sast', '--offline', '--base', 'HEAD'], { cwd: repo, scanTools: fakes([], { opengrepCode: 2 }) });
  assert.equal(broken.code, 0);
  assert.match(broken.err, /opengrep: exit 2 \(fatal: bad rule\); its results are skipped/);
});

const opengrep = spawnSync('opengrep', ['--version'], { encoding: 'utf8' }).status === 0;

test('scan sast with the real opengrep (snowy\'s rules, offline)', { skip: !opengrep && 'opengrep is not installed' }, async () => {
  const repo = makeRepo({ 'README.md': '# x\n' });
  write(repo, { 'src/a.js': 'const cp = require("child_process");\nfunction f(u) {\n  cp.exec("ls " + u);\n  cp.execFile("ls", [u]);\n}\n' });
  const tools = { which: (c: string) => (c === 'opengrep' ? 'opengrep' : null), exec: realExec, http: null };
  const r = await run(makeHome(), ['scan', 'sast', '--json', '--offline', '--base', 'HEAD'], { cwd: repo, scanTools: tools });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(JSON.parse(r.out).map((f: Finding) => [f.title.slice(0, 30), f.severity, f.line]), [['A shell command is built from ', 'HIGH', 3]]);
});
