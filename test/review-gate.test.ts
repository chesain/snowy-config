import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { NOW, makeHome, run } from './helpers.ts';
import { commit, fakeTools, makeRepo, rnd, write } from './scan-helpers.ts';
import type { Finding } from '../src/review/finding.ts';
import { findingId, invalidFinding } from '../src/review/finding.ts';
import { judge, runGate } from '../src/review/gate.ts';
import type { Waiver } from '../src/review/waivers.ts';

const ROOT = '/repo';
const changed = new Map([['src/app.ts', new Set([10, 11, 12])], ['package-lock.json', new Set([40])]]);

function mk(o: Partial<Finding> = {}): Finding {
  const f: Finding = {
    id: '', stage: 'model', severity: 'HIGH', title: 'SQL injection in search', file: 'src/app.ts', line: 11, cwe: 'CWE-89', owasp: 'A05:2025',
    evidence: 'query built from req.query.q', exploit: 'GET /search?q=x%27%20OR%201=1 reaches db.query unescaped', source: 'codex', refuted: null, ...o,
  };
  f.id ||= findingId(f.stage, f.source, f.file, f.title);
  return f;
}
const why = (f: Finding, waivers: Waiver[] = []): string => {
  const v = judge(f, changed, waivers, NOW, ROOT);
  return `${v.blocks ? 'BLOCKS' : 'ok'}: ${v.why}`;
};

test('gate rules: each blocking condition and each reason not to block', () => {
  assert.match(why(mk()), /^BLOCKS: HIGH at src\/app\.ts:11, a changed line; CWE-89, A05:2025, exploit path given$/);
  assert.match(why(mk({ severity: 'CRITICAL', cwe: null })), /^BLOCKS: .*A05:2025/, 'an OWASP id alone is enough');
  assert.match(why(mk({ severity: 'MEDIUM' })), /^ok: MEDIUM never blocks/);
  assert.match(why(mk({ severity: 'LOW' })), /^ok: LOW never blocks/);
  assert.match(why(mk({ line: null })), /^ok: no file:line/);
  assert.match(why(mk({ file: null })), /^ok: no file:line/);
  assert.match(why(mk({ line: 99 })), /^ok: pre-existing: src\/app\.ts:99 is not a changed line/);
  assert.match(why(mk({ file: 'src/other.ts' })), /^ok: pre-existing/);
  assert.match(why(mk({ cwe: null, owasp: null })), /^ok: model finding without a CWE or OWASP id/);
  assert.match(why(mk({ exploit: null })), /^ok: model finding without an exploit path/);
  assert.match(why(mk({ exploit: '  ' })), /^ok: model finding without an exploit path/);
  assert.match(why(mk({ refuted: { by: 'claude', reason: 'q is validated by schema()', at: NOW.toISOString() } })), /^ok: refuted by claude: q is validated by schema\(\) \(counts as MEDIUM\)/);
  assert.match(why(mk({ file: '/repo/src/app.ts' })), /^BLOCKS/, 'absolute paths inside the repo are matched');
  assert.match(why(mk({ file: './src/app.ts' })), /^BLOCKS/);
  // deps and secrets block on severity and the changed line alone
  assert.match(why(mk({ stage: 'deps', source: 'kev', severity: 'CRITICAL', file: 'package-lock.json', line: 40, cwe: null, owasp: null, exploit: null })), /^BLOCKS: CRITICAL at package-lock\.json:40, a changed line; CISA KEV hit in an added or changed dependency/);
  assert.match(why(mk({ stage: 'deps', source: 'osv', file: 'package-lock.json', line: 7, exploit: null })), /^ok: pre-existing/, 'a vulnerable dependency already at the base never blocks');
  assert.match(why(mk({ stage: 'secrets', source: 'gitleaks-rules', cwe: null, owasp: null, exploit: null })), /^BLOCKS: .*secret in an added line/);
  assert.match(why(mk({ stage: 'sast', source: 'hygiene', exploit: null })), /^BLOCKS: .*sast finding/);
  assert.match(why(mk({ stage: 'hygiene', source: 'hygiene' })), /^ok: hygiene findings are warnings/);
});

test('gate waivers: active ones stop a blocker, expired ones do not (and are named)', () => {
  const f = mk();
  const active: Waiver = { id: f.id, reason: 'input is an enum', author: 'Test Author', created: '2026-12-01T00:00:00.000Z', expires: '2026-12-31T00:00:00.000Z' };
  const expired: Waiver = { ...active, expires: '2026-12-01T00:00:00.000Z' };
  assert.match(why(f, [active]), /^ok: waived until 2026-12-31 by Test Author: input is an enum/);
  assert.match(why(f, [expired]), /^BLOCKS: .*\(its waiver expired 2026-12-01\)/);
  assert.match(why(f, [{ ...active, id: 'ffffffffffffffff' }]), /^BLOCKS/, 'a waiver for another id does nothing');
  const r = runGate([f, mk({ severity: 'LOW', title: 'other' })], changed, [active, expired], NOW, ROOT);
  assert.equal(r.blocked, false);
  assert.equal(r.activeWaivers.length, 1);
  assert.equal(r.expiredWaivers.length, 1);
});

test('review gate CLI: --findings, exit codes, why lines, --json shape; waive and waivers end to end', async () => {
  const repo = makeRepo({ 'src/app.ts': 'line1\nline2\n' });
  write(repo, { 'src/app.ts': 'line1\nline2\nnew3\nnew4\n' });
  commit(repo);
  const blocker = mk({ file: 'src/app.ts', line: 3, title: 'Command injection' });
  const old = mk({ file: 'src/app.ts', line: 1, title: 'Old problem', severity: 'CRITICAL' });
  const file = path.join(repo, '..', `findings-${path.basename(repo)}.json`);
  fs.writeFileSync(file, JSON.stringify([blocker, old]));
  const home = makeHome();
  const tools = fakeTools();

  const r = await run(home, ['review', 'gate', '--findings', file], { cwd: repo, scanTools: tools });
  assert.equal(r.code, 1, r.err);
  assert.match(r.out, /^review gate: BLOCKED \(1 blocking, 1 not blocking; base main [0-9a-f]{7}\)/);
  assert.match(r.out, new RegExp(`HIGH  ${blocker.id}  src/app\\.ts:3  Command injection\\n      why: HIGH at src/app\\.ts:3, a changed line; CWE-89`));
  assert.match(r.out, /Old problem  \(pre-existing: src\/app\.ts:1 is not a changed line\)/);
  assert.match(r.out, /snowy review waive <id>/);

  const j = await run(home, ['review', 'gate', '--json', '--findings', file], { cwd: repo, scanTools: tools });
  assert.equal(j.code, 1);
  const out = JSON.parse(j.out);
  assert.equal(out.result, 'blocked');
  assert.match(out.base.commit, /^[0-9a-f]{40}$/);
  assert.equal(out.blocking[0].id, blocker.id);
  assert.equal(invalidFinding(out.blocking[0]), null);
  assert.match(out.blocking[0].why, /a changed line/);
  assert.deepEqual(Object.keys(out.notBlocking[0]).sort(), ['file', 'id', 'line', 'severity', 'stage', 'title', 'why']);

  // waive it: .snowy/waivers.json is written and .snowy/ excluded from git, once
  const w = await run(home, ['review', 'waive', blocker.id, '--reason', 'only admins reach this path'], { cwd: repo });
  assert.equal(w.code, 0, w.err);
  assert.match(w.out, new RegExp(`waived ${blocker.id} until 2027-01-07 \\(30 days\\) by Test Author: only admins reach this path`));
  assert.match(w.out, /added \.snowy\/ to \.git\/info\/exclude/);
  const exclude = fs.readFileSync(path.join(repo, '.git', 'info', 'exclude'), 'utf8');
  assert.equal(exclude.split('\n').filter((l) => l === '.snowy/').length, 1);
  const w2 = await run(home, ['review', 'waive', blocker.id, '--reason', 'renewed', '--days', '7'], { cwd: repo });
  assert.match(w2.out, /renewed .* until 2026-12-15 \(7 days\)/);
  assert.doesNotMatch(w2.out, /info\/exclude/);
  assert.equal(fs.readFileSync(path.join(repo, '.git', 'info', 'exclude'), 'utf8'), exclude);
  assert.equal(JSON.parse(fs.readFileSync(path.join(repo, '.snowy', 'waivers.json'), 'utf8')).waivers.length, 1);
  assert.equal(execGit(repo, 'status', '--porcelain'), '', '.snowy/ is excluded, so the repo stays clean');

  const pass = await run(home, ['review', 'gate', '--findings', file], { cwd: repo, scanTools: tools });
  assert.equal(pass.code, 0, pass.out);
  assert.match(pass.out, /review gate: pass/);
  assert.match(pass.out, /waived until 2026-12-15 by Test Author: renewed/);

  // ten days later the waiver has expired: blocked again, and listed as expired
  const later = new Date(NOW.getTime() + 10 * 86_400_000);
  const again = await run(home, ['review', 'gate', '--findings', file], { cwd: repo, scanTools: tools, now: () => later });
  assert.equal(again.code, 1);
  assert.match(again.out, /its waiver expired 2026-12-15/);
  const list = await run(home, ['review', 'waivers', '--json'], { cwd: repo, now: () => later });
  assert.deepEqual(JSON.parse(list.out).map((x: any) => [x.id, x.status, x.author]), [[blocker.id, 'expired', 'Test Author']]);
  assert.match((await run(home, ['review', 'waivers'], { cwd: repo })).out, new RegExp(`^active   ${blocker.id}  until 2026-12-15`));

  // usage errors and a findings file that can't be read (the gate fails closed)
  for (const bad of [['review', 'waive', 'nothex', '--reason', 'x'], ['review', 'waive', blocker.id], ['review', 'waive', blocker.id, '--reason', 'x', '--days', '400'], ['review', 'gate', '--yes'], ['review', 'nope']]) {
    assert.equal((await run(home, bad, { cwd: repo, scanTools: tools })).code, 2, bad.join(' '));
  }
  fs.writeFileSync(file, JSON.stringify([{ ...blocker, severity: 'SEVERE' }]));
  const invalid = await run(home, ['review', 'gate', '--findings', file], { cwd: repo, scanTools: tools });
  assert.equal(invalid.code, 1);
  assert.match(invalid.err, /finding 1 \([0-9a-f]{16}\): severity must be one of/);
  assert.equal((await run(home, ['review', 'gate', '--findings', 'missing.json'], { cwd: repo, scanTools: tools })).code, 1);
  // the "findings" object form and absent optional fields are accepted
  const partial: Partial<Finding> = { ...blocker };
  delete partial.cwe;
  delete partial.owasp;
  delete partial.refuted;
  fs.writeFileSync(file, JSON.stringify({ findings: [partial] }));
  const obj = await run(home, ['review', 'gate', '--json', '--findings', file], { cwd: repo, scanTools: tools, now: () => later });
  assert.equal(JSON.parse(obj.out).notBlocking[0].why, 'model finding without a CWE or OWASP id');
});

test('review gate without --findings gates the deterministic scans: a new secret blocks, an old one does not', async () => {
  const token = ['gh', 'p_', rnd('gate', 36)].join('');
  const repo = makeRepo({ 'old.ts': `const t = "${token}";\n` });
  const home = makeHome();
  const clean = await run(home, ['review', 'gate'], { cwd: repo, scanTools: fakeTools() });
  assert.equal(clean.code, 0, clean.out + clean.err);
  write(repo, { 'new.ts': `export const t = "${token}";\n` });
  const r = await run(home, ['review', 'gate'], { cwd: repo, scanTools: fakeTools() });
  assert.equal(r.code, 1);
  assert.match(r.out, /HIGH  [0-9a-f]{16}  new\.ts:1  Possible secret \(github-pat\)/);
  assert.match(r.err, /no --findings: gating the deterministic scans/);
  assert.ok(!r.out.includes(token) && !r.err.includes(token));
});

function execGit(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}
