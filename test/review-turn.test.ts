// `snowy review cross --turn <session>:<n>`: the reviewer gets exactly that turn's diff (from its
// snapshots, not the working tree), and every reviewer runs at the difficulty-5 tier of
// content/routing.json. Fake runners only: no model or Codex CLI runs here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { run } from './helpers.ts';
import { claude, harness, makeRepo, SID, write } from './turns-helpers.ts';
import { fakeTools } from './scan-helpers.ts';
import { buildPrompt, commandFor, reviewerModel } from '../src/review/cross.ts';
import type { CodexRunner } from '../src/slice3/route.ts';

/** A home with two recorded turns of one Claude session in one repo, then an edit after them. */
async function turnsHome() {
  const repo = makeRepo();
  const h = harness();
  const turn = async (id: string, files: Record<string, string>): Promise<void> => {
    await h.send('claude', 'UserPromptSubmit', claude.prompt(SID.a, repo, id));
    for (const [rel, body] of Object.entries(files)) {
      await h.send('claude', 'PreToolUse', claude.pre(SID.a, repo, 'Write', { file_path: path.join(repo, rel) }, `${id}-${rel}`));
      write(repo, { [rel]: body });
      await h.send('claude', 'PostToolUse', claude.post(SID.a, repo, 'Write', { file_path: path.join(repo, rel) }, `${id}-${rel}`));
    }
    await h.send('claude', 'Stop', claude.stop(SID.a, repo));
  };
  await turn('p1', { 'src/a.ts': 'export const a = "turn one";\n' });
  await turn('p2', { 'src/b.ts': 'export const b = "turn two";\nexport const c = 3;\n' });
  await h.stop();
  write(repo, { 'src/a.ts': 'export const a = "edited after the turns";\n' });
  return { home: h.home, repo, recs: h.records() };
}

const catalog = (slugs: string[]): string => JSON.stringify({ models: slugs.map((slug) => ({ slug, visibility: 'list', base_instructions: 'not read' })) });

test('review cross --turn: the turn diff from its snapshots goes to the reviewer, with the difficulty-5 model', async () => {
  const { home, repo, recs } = await turnsHome();
  assert.equal(recs.length, 2);
  const seen: { cmd: string; args: string[]; input: string; cwd: string }[] = [];
  const tools = fakeTools({
    onPath: ['codex', 'claude'],
    exec: (cmd, args, opts) => {
      seen.push({ cmd, args, input: opts.input ?? '', cwd: opts.cwd });
      fs.writeFileSync(args[args.indexOf('-o') + 1], 'No issues found.');
      return { code: 0, stdout: '', stderr: '' };
    },
  });
  const asked: string[][] = [];
  const codexModels: CodexRunner = (args) => {
    asked.push(args);
    return { status: 0, stdout: catalog(['gpt-6.2-astra', 'gpt-6.10-astra', 'gpt-6.10-sol']) };
  };
  const r = await run(home, ['review', 'cross', '--turn', `${SID.a.slice(0, 8)}:2`, '--json', '--driver', 'claude'], { cwd: '/', scanTools: tools, codexModels });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(JSON.parse(r.out), []);
  assert.deepEqual(asked, [['debug', 'models']]);
  assert.equal(seen.length, 1);
  const c = seen[0];
  assert.equal(c.cmd, 'codex');
  assert.deepEqual(c.args.slice(0, 6), ['exec', 'review', '-m', 'gpt-6.10-astra', '-c', 'model_reasoning_effort="max"'], 'the newest astra (6.10 beats 6.2) at max');
  assert.ok(c.args.includes('sandbox_mode="read-only"'));
  assert.equal(fs.realpathSync(c.cwd), fs.realpathSync(repo));
  assert.match(c.input, /\+export const b = "turn two";/, 'turn 2 changed src/b.ts');
  assert.doesNotMatch(c.input, /turn one|edited after the turns/, "turn 1 and later edits aren't part of it");
  assert.match(c.input, /The changes are what one agent turn changed \(turn claude 3fcc0a1e#2\): its stop snapshot compared with its start snapshot [0-9a-f]{40}\./);
  assert.doesNotMatch(c.input, /working tree compared with/);
  assert.match(r.err, /reviewer: codex \(claude drove, so codex reviews\); 3 changed lines against turn claude 3fcc0a1e#2/);
  assert.match(r.err, /model: gpt-6\.10-astra at effort max \(the difficulty-5 tier\)/);
  assert.match(r.err, /context: no scanner results/);

  // Codex drove: claude reviews with --model fable --effort max, before the variadic --tools
  const cl = fakeTools({
    onPath: ['codex', 'claude'],
    exec: (cmd, args) => {
      seen.push({ cmd, args, input: '', cwd: '' });
      return { code: 0, stdout: JSON.stringify({ type: 'result', subtype: 'success', is_error: false, structured_output: { summary: 'ok', findings: [] } }), stderr: '' };
    },
  });
  const r2 = await run(home, ['review', 'cross', '--turn', `${SID.a}:1`, '--driver', 'codex', '--json'], { scanTools: cl, codexModels });
  assert.equal(r2.code, 0, r2.err);
  const args = seen[1].args;
  assert.equal(seen[1].cmd, 'claude');
  assert.deepEqual(args.slice(args.indexOf('--model'), args.indexOf('--model') + 4), ['--model', 'fable', '--effort', 'max']);
  assert.equal(args.at(-2), '--tools', '--tools stays last: it takes several values');
  assert.match(r2.err, /model: fable at effort max/);
  assert.equal(asked.length, 1, 'codex debug models runs only when codex reviews');
});

test('review cross --turn: cost guard, unknown turns, missing snapshots, bad arguments', async () => {
  const { home, recs } = await turnsHome();
  const tools = fakeTools({ onPath: ['codex'], exec: () => ({ code: 0, stdout: '', stderr: '' }) });
  const big = await run(home, ['review', 'cross', '--turn', `${SID.a}:2`, '--max-lines', '1', '--driver', 'claude'], { scanTools: tools });
  assert.equal(big.code, 1);
  assert.match(big.err, /3 changed lines is over --max-lines 1\. The cross-model review costs money; rerun with --yes to run it anyway\.$/m);
  assert.equal(tools.calls.length, 0);
  const none = await run(home, ['review', 'cross', '--turn', `${SID.a}:9`], { scanTools: tools });
  assert.equal(none.code, 1);
  assert.match(none.err, /no turn record for 3fcc0a1e-1b2c-4d3e-8f40-5a6b7c8d9e0f:9: snowy keeps records only for turns that changed files/);
  for (const bad of [['--turn', 'nocolon'], ['--turn', `${SID.a}:1`, '--base', 'main'], ['--turn', ':3']]) {
    assert.equal((await run(home, ['review', 'cross', ...bad], { scanTools: tools })).code, 2, bad.join(' '));
  }
  // a snapshot that no longer exists: a clear error, no reviewer run
  const dir = path.join(home, '.local', 'state', 'snowy', 'turns', recs[0].repo.key);
  const file = path.join(dir, `${SID.a}-1.json`);
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), start: 'f'.repeat(40) }));
  const gone = await run(home, ['review', 'cross', '--turn', `${SID.a.slice(0, 8)}:1`], { scanTools: tools });
  assert.equal(gone.code, 1);
  assert.match(gone.err, /the turn's snapshot fffffff is gone \(removed by `snowy gc`\?\)/);
  // after gc --all there is no record at all
  assert.equal((await run(home, ['gc', '--all'])).code, 0);
  assert.match((await run(home, ['review', 'cross', '--turn', `${SID.a}:2`], { scanTools: tools })).err, /no turn record/);
  assert.equal(tools.calls.length, 0);
});

test('reviewer model: claude alias, codex newest slug or last-known, none for agy; prompt scope; command flags', () => {
  assert.deepEqual(reviewerModel('claude', null), { model: 'fable', effort: 'max', note: null });
  const known = reviewerModel('codex', null)!;
  assert.deepEqual([known.model, known.effort], ['gpt-6.2-astra', 'max']);
  assert.match(known.note!, /last-known gpt-6\.2-astra stands in/);
  const missing = reviewerModel('codex', () => ({ status: null, stdout: '', error: Object.assign(new Error('x'), { code: 'ENOENT' }) }))!;
  assert.match(missing.note!, /codex is not on PATH; using the last-known gpt-6\.2-astra/);
  assert.equal(reviewerModel('agy', null), null);
  const o = { schemaJson: '{}', outFile: '/tmp/o.txt', model: { model: 'gpt-6.2-astra', effort: 'max' } };
  assert.deepEqual(commandFor('codex', 'P', o).args, ['exec', 'review', '-m', 'gpt-6.2-astra', '-c', 'model_reasoning_effort="max"', '-c', 'sandbox_mode="read-only"', '--ephemeral', '-o', '/tmp/o.txt', '-']);
  assert.ok(!commandFor('agy', 'P', o).args.includes('-m'));
  const branch = buildPrompt({ reviewer: 'claude', baseRef: 'main', mergeBase: 'abc', diff: '', context: [] });
  assert.match(branch, /working tree compared with main \(merge base abc\)/);
});
