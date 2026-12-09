// The cross-model runner with a fake process runner only: no model CLI ever runs here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeHome, run } from './helpers.ts';
import { commit, fakeTools, makeRepo, rnd, write } from './scan-helpers.ts';
import type { Finding } from '../src/review/finding.ts';
import { invalidFinding } from '../src/review/finding.ts';
import { buildPrompt, commandFor, detectDriver, parseCodexReview, parseJsonFindings, pickReviewer, PROMPT_FILE, reviewerOrder } from '../src/review/cross.ts';
import type { ExecOpts } from '../src/scan/tools.ts';

const has = (...names: string[]) => (cmd: string) => (names.includes(cmd) ? `/bin/${cmd}` : null);

test('driver detection and reviewer choice: the other family, then agy, then the same agent fresh', () => {
  assert.equal(detectDriver(undefined, { CLAUDECODE: '1' }), 'claude');
  assert.equal(detectDriver('codex', { CLAUDECODE: '1' }), 'codex', '--driver wins');
  assert.equal(detectDriver(undefined, {}), 'unknown');
  assert.deepEqual(reviewerOrder('claude'), ['codex', 'agy', 'claude']);
  assert.deepEqual(reviewerOrder('codex'), ['claude', 'agy', 'codex']);
  assert.deepEqual(pickReviewer('claude', has('codex', 'claude', 'agy')), { reviewer: 'codex', fresh: false, why: 'claude drove, so codex reviews' });
  assert.deepEqual(pickReviewer('codex', has('codex', 'claude')), { reviewer: 'claude', fresh: false, why: 'codex drove, so claude reviews' });
  assert.equal(pickReviewer('claude', has('claude', 'agy'))!.reviewer, 'agy');
  assert.match(pickReviewer('claude', has('claude', 'agy'))!.why, /codex not on PATH, so agy reviews/);
  const fresh = pickReviewer('claude', has('claude'))!;
  assert.deepEqual([fresh.reviewer, fresh.fresh], ['claude', true]);
  assert.match(fresh.why, /codex and agy not on PATH, so claude reviews in a fresh context/);
  assert.equal(pickReviewer('unknown', has('claude'))!.reviewer, 'claude');
  assert.equal(pickReviewer('codex', has()), null);
});

test('command lines: codex exec review read-only with the prompt on stdin; claude -p dontAsk with a schema; agy plan mode', () => {
  const o = { schemaJson: '{"type":"object"}', outFile: '/tmp/x/last.txt' };
  assert.deepEqual(commandFor('codex', 'PROMPT', o), { cmd: 'codex', args: ['exec', 'review', '-c', 'sandbox_mode="read-only"', '--ephemeral', '-o', '/tmp/x/last.txt', '-'], input: 'PROMPT' });
  const c = commandFor('claude', 'PROMPT', o);
  assert.equal(c.cmd, 'claude');
  assert.deepEqual(c.args, [
    '-p', '--permission-mode', 'dontAsk', '--output-format', 'json', '--json-schema', '{"type":"object"}', '--no-session-persistence',
    '--setting-sources', 'user', '--settings', '{"disableAllHooks":true}', '--strict-mcp-config', '--tools', 'Read,Grep,Glob',
  ]);
  assert.equal(c.input, 'PROMPT');
  assert.ok(!c.args.includes('--base'), 'codex review cannot take --base together with a prompt');
  assert.deepEqual(commandFor('agy', 'PROMPT', o).args, ['-p', 'PROMPT', '--mode', 'plan', '--sandbox', '--output-format', 'json', '--json-schema', '{"type":"object"}', '--print-timeout', '30m']);
});

test('the prompt: attribution stripped, OWASP Top 10:2025 by id and name, diff and scanner results in, one output section', () => {
  const ctx: Finding[] = [{ id: 'abcdefabcdefabcd', stage: 'secrets', severity: 'HIGH', title: 'Possible secret (github-pat)', file: 'a.ts', line: 2, cwe: 'CWE-798', owasp: 'A07:2025', evidence: 'match ghp_…wxyz (40 chars)', exploit: null, source: 'gitleaks-rules', refuted: null }];
  const p = buildPrompt({ reviewer: 'claude', baseRef: 'main', mergeBase: 'f00ba4', diff: '+const q = "{{DIFF}} {{BASE_REF}}";', context: ctx });
  assert.ok(!p.includes('<!--') && !p.includes('Copyright (c) 2025 Anthropic'), 'the attribution comment stays in the file');
  assert.match(fs.readFileSync(PROMPT_FILE, 'utf8'), /MIT License, Copyright \(c\) 2025 Anthropic/);
  for (const [id, name] of [
    ['A01:2025', 'Broken Access Control'], ['A02:2025', 'Security Misconfiguration'], ['A03:2025', 'Software Supply Chain Failures'], ['A04:2025', 'Cryptographic Failures'], ['A05:2025', 'Injection'],
    ['A06:2025', 'Insecure Design'], ['A07:2025', 'Authentication Failures'], ['A08:2025', 'Software or Data Integrity Failures'], ['A09:2025', 'Security Logging and Alerting Failures'], ['A10:2025', 'Mishandling of Exceptional Conditions'],
  ]) assert.ok(p.includes(`${id} ${name}`), `${id} ${name}`);
  for (const w of ['XSS', 'deserialization', 'Authentication', 'logic errors', 'exploit path']) assert.ok(p.includes(w), w);
  assert.match(p, /compared with main \(merge base f00ba4\)/);
  assert.ok(p.includes('+const q = "{{DIFF}} {{BASE_REF}}";'), 'placeholders inside the diff are not expanded');
  assert.match(p, /- id abcdefabcdefabcd \[HIGH\] secrets\/gitleaks-rules a\.ts:2: Possible secret/);
  assert.match(p, /Return only the JSON object the schema requires/);
  assert.doesNotMatch(p, /Tag the title with \[P0\]/);
  const cx = buildPrompt({ reviewer: 'codex', baseRef: 'main', mergeBase: 'f00ba4', diff: '', context: [] });
  assert.match(cx, /Tag the title with \[P0\] only for CRITICAL/);
  assert.match(cx, /\(no findings\)/);
  assert.doesNotMatch(cx, /Return only the JSON object/);
});

const CODEX_TEXT = (root: string): string => `The patch adds a command injection.

Full review comments:

- [P1] Shell command built from request input — ${root}/src/app.ts:3-3
  CWE: CWE-78; OWASP: A05:2025
  Exploit: POST /run with name=";id" reaches child_process.exec unescaped
  Confidence: 0.92
  The handler concatenates \`req.body.name\` into exec().

- [P0] Unchecked admin route — ${root}/src/app.ts:4-5
  CWE: none; OWASP: A01:2025
  Exploit: none
  Confidence: 0.9
  The route has no authorization.

- [P1] Possible weak hash — ${root}/src/app.ts:4-4
  CWE: CWE-328; OWASP: A04:2025
  Exploit: offline cracking of leaked hashes
  Confidence: 0.6
  md5 is used for passwords.
`;

test('parse codex rendered review: priorities, CWE/OWASP/exploit/confidence, paths made relative; JSON fallback', () => {
  const { findings, explanation } = parseCodexReview(CODEX_TEXT('/abs/repo'), '/abs/repo');
  assert.equal(explanation, 'The patch adds a command injection.');
  assert.deepEqual(
    findings.map((f) => [f.severity, f.title, f.file, f.line, f.cwe, f.owasp, f.exploit]),
    [
      ['HIGH', 'Shell command built from request input', 'src/app.ts', 3, 'CWE-78', 'A05:2025', 'POST /run with name=";id" reaches child_process.exec unescaped'],
      ['CRITICAL', 'Unchecked admin route', 'src/app.ts', 4, null, 'A01:2025', null],
      ['MEDIUM', 'Possible weak hash', 'src/app.ts', 4, 'CWE-328', 'A04:2025', 'offline cracking of leaked hashes'],
    ],
  );
  assert.match(findings[2].evidence, /confidence 0\.6: below 0\.8, so HIGH is lowered to MEDIUM/);
  for (const f of findings) assert.equal(invalidFinding(f), null);
  assert.equal(findings[0].source, 'codex');
  // the rubric JSON, when Codex couldn't parse it itself and passed the raw text on
  const raw = JSON.stringify({ findings: [{ title: '[P1] SQL injection', body: 'CWE: CWE-89; OWASP: A05:2025\nExploit: q param\nConfidence: 0.9', confidence_score: 0.9, priority: 1, code_location: { absolute_file_path: '/abs/repo/db.ts', line_range: { start: 7, end: 8 } } }], overall_correctness: 'patch is incorrect', overall_explanation: 'bad' });
  const fb = parseCodexReview(raw, '/abs/repo');
  assert.deepEqual(fb.findings.map((f) => [f.severity, f.file, f.line, f.cwe]), [['HIGH', 'db.ts', 7, 'CWE-89']]);
  assert.deepEqual(parseCodexReview('Looks good to me.', '/abs/repo'), { findings: [], explanation: 'Looks good to me.' });
});

test('parse JSON findings (Claude, Antigravity): severities, ids, low-confidence cap', () => {
  const list = parseJsonFindings({ findings: [
    { title: 'XSS via innerHTML', severity: 'HIGH', file: 'web/page.ts', line: 12, cwe: 'CWE-79', owasp: 'A05:2025', exploit: 'a crafted ?q= renders script', evidence: 'innerHTML = q', confidence: 0.95, recommendation: 'use textContent' },
    { title: 'Maybe IDOR', severity: 'CRITICAL', file: 'api.ts', line: 3, cwe: null, owasp: 'A01', exploit: 'none', evidence: 'id from path', confidence: 0.7, recommendation: '' },
    { title: 'odd', severity: 'SEVERE', file: '', line: 0, cwe: 'cwe_22', owasp: null, exploit: null, evidence: '', confidence: 0.9, recommendation: '' },
  ] }, '/repo', 'claude');
  assert.deepEqual(list.map((f) => [f.severity, f.file, f.line, f.cwe, f.owasp, f.exploit]), [
    ['HIGH', 'web/page.ts', 12, 'CWE-79', 'A05:2025', 'a crafted ?q= renders script'],
    ['MEDIUM', 'api.ts', 3, null, null, null],
    ['MEDIUM', null, null, 'CWE-22', null, null],
  ]);
  assert.match(list[0].evidence, /Fix: use textContent/);
  assert.equal(new Set(list.map((f) => f.id)).size, 3);
  // ids are stable for the same finding across runs
  assert.equal(parseJsonFindings({ findings: [{ title: 'XSS via innerHTML ', severity: 'HIGH', file: './web/page.ts', line: 40, cwe: 'CWE-79' }] }, '/repo', 'claude')[0].id, list[0].id);
});

function crossRepo(lines = 2): string {
  const repo = makeRepo({ 'src/app.ts': 'const a = 1;\n' });
  write(repo, { 'src/app.ts': ['const a = 1;', ...Array.from({ length: lines }, (_, i) => `exec("run " + req.body.name${i});`)].join('\n') + '\n' });
  commit(repo);
  return repo;
}

test('review cross: Claude drove → codex exec review; prompt on stdin with diff and scan context; findings JSON', async () => {
  const repo = crossRepo(4);
  const token = ['gh', 'p_', rnd('cross', 36)].join('');
  write(repo, { 'cfg.ts': `export const t = "${token}";\n` });
  const seen: { args: string[]; opts: ExecOpts }[] = [];
  const tools = fakeTools({
    onPath: ['codex', 'claude'],
    exec: (cmd, args, opts) => {
      assert.equal(cmd, 'codex');
      seen.push({ args, opts });
      fs.writeFileSync(args[args.indexOf('-o') + 1], CODEX_TEXT(fs.realpathSync(repo)));
      return { code: 0, stdout: '', stderr: '' };
    },
  });
  const r = await run(makeHome(), ['review', 'cross', '--json'], { cwd: repo, scanTools: tools, env: { PATH: process.env.PATH, SNOWY_HOME: makeHome(), CLAUDECODE: '1' } });
  assert.equal(r.code, 0, r.err);
  assert.equal(seen.length, 1);
  const prompt = seen[0].opts.input!;
  assert.match(prompt, /\+exec\("run " \+ req\.body\.name0\);/);
  assert.match(prompt, /\+\+\+ b\/cfg\.ts/, 'untracked files are in the diff');
  assert.match(prompt, /secrets\/gitleaks-rules cfg\.ts:1: Possible secret \(github-pat\)/, 'stage 1–4 results are context');
  assert.ok(!r.out.includes(token) && !r.err.includes(token));
  assert.equal(fs.realpathSync(seen[0].opts.cwd), fs.realpathSync(repo));
  const list: Finding[] = JSON.parse(r.out);
  assert.equal(list.length, 3);
  for (const f of list) assert.equal(invalidFinding(f), null);
  assert.deepEqual(list.map((f) => f.severity), ['CRITICAL', 'HIGH', 'MEDIUM']);
  assert.match(r.err, /reviewer: codex \(claude drove, so codex reviews\); \d+ changed lines against main/);
  assert.match(r.err, /codex: The patch adds a command injection\./);
  // the codex finding on a changed line with CWE and exploit blocks at the gate
  const ff = path.join(repo, '..', `cross-${path.basename(repo)}.json`);
  fs.writeFileSync(ff, r.out);
  const gate = await run(makeHome(), ['review', 'gate', '--findings', ff], { cwd: repo, scanTools: tools });
  assert.equal(gate.code, 1);
  assert.match(gate.out, /1 blocking/);
  assert.match(gate.out, /Unchecked admin route .*model finding without an exploit path/);
});

test('review cross: Codex drove → claude -p structured output; agy fallback; failures are errors', async () => {
  const repo = crossRepo();
  const claudeOut = { type: 'result', subtype: 'success', is_error: false, total_cost_usd: 0.4213, result: '', structured_output: { summary: 'one issue', findings: [{ title: 'Command injection', severity: 'HIGH', file: 'src/app.ts', line: 2, cwe: 'CWE-78', owasp: 'A05:2025', exploit: 'req.body.name0 reaches exec', evidence: 'string concatenation', confidence: 0.9, recommendation: 'use execFile' }] } };
  const tools = fakeTools({ onPath: ['codex', 'claude'], exec: (cmd, args) => {
    assert.equal(cmd, 'claude');
    assert.ok(args.includes('dontAsk'));
    JSON.parse(args[args.indexOf('--json-schema') + 1]);
    return { code: 0, stdout: JSON.stringify(claudeOut), stderr: '' };
  } });
  const r = await run(makeHome(), ['review', 'cross', '--json', '--driver', 'codex'], { cwd: repo, scanTools: tools });
  assert.equal(r.code, 0, r.err);
  const list: Finding[] = JSON.parse(r.out);
  assert.deepEqual(list.map((f) => [f.source, f.severity, f.file, f.line]), [['claude', 'HIGH', 'src/app.ts', 2]]);
  assert.match(r.err, /claude: estimated cost \$0\.42/);

  const agy = fakeTools({ onPath: ['agy', 'claude'], exec: (cmd, args) => {
    assert.equal(cmd, 'agy');
    assert.ok(args.includes('--sandbox') && args.includes('plan'));
    return { code: 0, stdout: JSON.stringify({ status: 'SUCCESS', response: '```json\n' + JSON.stringify(claudeOut.structured_output) + '\n```' }), stderr: '' };
  } });
  const a = await run(makeHome(), ['review', 'cross', '--json', '--driver', 'claude'], { cwd: repo, scanTools: agy });
  assert.equal(a.code, 0, a.err);
  assert.equal(JSON.parse(a.out)[0].source, 'agy');
  assert.match(a.err, /codex not on PATH, so agy reviews/);

  const failing = fakeTools({ onPath: ['codex'], exec: () => ({ code: 3, stdout: '', stderr: 'auth required\n' }) });
  const f = await run(makeHome(), ['review', 'cross', '--driver', 'claude'], { cwd: repo, scanTools: failing });
  assert.equal(f.code, 1);
  assert.match(f.err, /codex exited 3: auth required/);
  const noStruct = fakeTools({ onPath: ['claude'], exec: () => ({ code: 0, stdout: JSON.stringify({ type: 'result', subtype: 'error_max_turns', is_error: false, result: 'I could not finish' }), stderr: '' }) });
  const ns = await run(makeHome(), ['review', 'cross', '--driver', 'codex'], { cwd: repo, scanTools: noStruct });
  assert.equal(ns.code, 1);
  assert.match(ns.err, /no JSON object in the output/);
});

test('review cross: refuses over --max-lines unless --yes; nothing to review; never runs a model in a trial home', async () => {
  const repo = crossRepo(30);
  const tools = fakeTools({ onPath: ['codex'], exec: (_c, args) => {
    fs.writeFileSync(args[args.indexOf('-o') + 1], 'No issues found.');
    return { code: 0, stdout: '', stderr: '' };
  } });
  const refused = await run(makeHome(), ['review', 'cross', '--max-lines', '10', '--driver', 'claude'], { cwd: repo, scanTools: tools });
  assert.equal(refused.code, 1);
  assert.match(refused.err, /30 changed lines is over --max-lines 10\. The cross-model review costs money; rerun with --yes/);
  assert.equal(tools.calls.length, 0);
  const yes = await run(makeHome(), ['review', 'cross', '--max-lines', '10', '--yes', '--json', '--driver', 'claude'], { cwd: repo, scanTools: tools });
  assert.equal(yes.code, 0, yes.err);
  assert.deepEqual(JSON.parse(yes.out), []);
  assert.equal(tools.calls.length, 1);

  // with --findings the given results are the context and no scan runs
  const ctxFile = path.join(repo, '..', `ctx-${path.basename(repo)}.json`);
  fs.writeFileSync(ctxFile, JSON.stringify([{ id: '0123456789abcdef', stage: 'deps', severity: 'CRITICAL', title: 'lodash@4.17.20: made up', file: 'package-lock.json', line: 4, cwe: null, owasp: 'A03:2025', evidence: 'x', exploit: null, source: 'osv', refuted: null }]));
  await run(makeHome(), ['review', 'cross', '--yes', '--driver', 'claude', '--findings', ctxFile], { cwd: repo, scanTools: tools });
  assert.match(tools.calls[1].opts.input!, /- id 0123456789abcdef \[CRITICAL\] deps\/osv package-lock\.json:4: lodash@4\.17\.20: made up/);

  const clean = makeRepo();
  const none = await run(makeHome(), ['review', 'cross', '--json', '--driver', 'claude'], { cwd: clean, scanTools: tools });
  assert.equal(none.code, 0);
  assert.deepEqual(JSON.parse(none.out), []);
  assert.match(none.err, /nothing to review/);
  assert.equal(tools.calls.length, 2);

  // no injected tools: a trial home has no reviewer, so nothing runs
  const trial = await run(makeHome(), ['review', 'cross'], { cwd: repo });
  assert.equal(trial.code, 1);
  assert.match(trial.err, /no reviewer available: none of codex, claude, agy is on PATH \(SNOWY_HOME is a trial home/);
  for (const bad of [['review', 'cross', '--driver', 'gemini'], ['review', 'cross', '--max-lines', '0'], ['review', 'cross', 'extra']]) {
    assert.equal((await run(makeHome(), bad, { cwd: repo, scanTools: tools })).code, 2, bad.join(' '));
  }
});

test('doctor: review tools section (scanners, uv audit, KEV cache age, reviewers) and a trial home', async () => {
  const home = makeHome();
  const tools = fakeTools({ onPath: ['npm', 'uv', 'codex', 'claude'], exec: (cmd, args) => {
    assert.deepEqual([cmd, ...args], ['uv', 'audit', '--help']);
    return { code: 0, stdout: 'Audit the project', stderr: '' };
  } });
  fs.mkdirSync(path.join(home, '.cache', 'snowy'), { recursive: true });
  fs.writeFileSync(path.join(home, '.cache', 'snowy', 'kev.json'), JSON.stringify({ catalogVersion: '2026.12.08', fetchedAt: '2026-12-08T09:00:00.000Z', entries: {} }));
  const r = await run(home, ['doctor'], { scanTools: tools });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /Review tools \(snowy scan, snowy review\)/);
  assert.match(r.out, /optional scanners on PATH: npm, uv \(uv audit available\); absent: gitleaks, betterleaks, opengrep/);
  assert.match(r.out, /ok {4}CISA KEV cache: 3 h old, catalog 2026\.12\.08/);
  assert.match(r.out, /ok {4}cross-model reviewers: codex, claude; absent: agy/);
  const j = JSON.parse((await run(home, ['doctor', '--json'], { scanTools: tools })).out);
  assert.equal(j.reviewTools.kev.ageHours, 3);
  const one = await run(home, ['doctor'], { scanTools: fakeTools({ onPath: ['claude'] }) });
  assert.match(one.out, /WARN {2}cross-model reviewers: claude; absent: codex, agy \(a cross-family review needs both codex and claude\)/);
  const trial = await run(makeHome({ settings: null }), ['doctor']);
  assert.match(trial.out, /trial home.*tools not looked up/);
  assert.match(trial.out, /CISA KEV cache: none yet/);
});
