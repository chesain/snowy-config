// `snowy turns list|show|diff|review|ack` and `snowy gc`: the --json shapes, ids, filters,
// review marks with atomic writes, retention and --all. No daemon runs: the CLI reads files.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { NOW, run, snapshot } from './helpers.ts';
import { claude, git, GIT_ENV, harness, makeRepo, refs, SID, write } from './turns-helpers.ts';
import { turnRef } from '../src/git/snapshot.ts';

const DAY = 86_400_000;

/** A home with three turn records: two in repo A (sessions a, b), one in repo B. */
async function seeded() {
  const repoA = makeRepo();
  const repoB = makeRepo();
  const h = harness();
  const turn = async (s: string, repo: string, id: string, files: Record<string, string>) => {
    await h.send('claude', 'UserPromptSubmit', claude.prompt(s, repo, id, `prompt ${id}`));
    for (const [rel, body] of Object.entries(files)) {
      await h.send('claude', 'PreToolUse', claude.pre(s, repo, 'Write', { file_path: path.join(repo, rel) }, `${id}-${rel}`));
      write(repo, { [rel]: body });
      await h.send('claude', 'PostToolUse', claude.post(s, repo, 'Write', { file_path: path.join(repo, rel) }, `${id}-${rel}`));
    }
    await h.send('claude', 'Stop', claude.stop(s, repo));
  };
  await turn(SID.a, repoA, 'pa1', { 'src/a.ts': 'one\n', 'src/b.ts': 'two\n' });
  await turn(SID.b, repoA, 'pb1', { 'README.md': 'b was here\n' });
  await turn(SID.a, repoB, 'pa2', { 'notes.md': 'repo b\n' });
  await h.stop();
  const recs = h.records();
  const file = (r: any): string => path.join(h.paths.stateDir, 'turns', r.repo.key, `${r.session}-${r.turn}.json`);
  return { home: h.home, repoA, repoB, recs, file, paths: h.paths };
}

const rewrite = (file: string, fn: (r: any) => void): void => {
  const r = JSON.parse(fs.readFileSync(file, 'utf8'));
  fn(r);
  fs.writeFileSync(file, JSON.stringify(r, null, 2) + '\n');
};

// list and show only read this fixture. Each command that writes records or refs gets its own.
let readOnly: ReturnType<typeof seeded>;
test('turns list: --json shape, newest first, --unreviewed and --repo filters; text output', async () => {
  const s = await (readOnly ??= seeded());
  const all = await run(s.home, ['turns', 'list', '--json']);
  assert.equal(all.code, 0, all.err);
  const j = JSON.parse(all.out);
  assert.equal(j.v, 1);
  assert.equal(j.turns.length, 3);
  assert.deepEqual(Object.keys(j.turns[0]), ['v', 'id', 'agent', 'session', 'turn', 'repo', 'prompt', 'started', 'ended', 'end', 'start', 'stop', 'files', 'subagents', 'stats', 'flags', 'summary', 'reviewed', 'level', 'refs', 'closed', 'timing', 'acked']);
  assert.ok(j.turns[0].started >= j.turns[1].started && j.turns[1].started >= j.turns[2].started);
  const onlyA = JSON.parse((await run(s.home, ['turns', 'list', '--repo', s.repoA, '--json'])).out);
  assert.deepEqual(onlyA.turns.map((r: any) => r.prompt.uuid).sort(), ['pa1', 'pb1']);
  const sub = await run(s.home, ['turns', 'list', '--repo', path.join(s.repoA, 'src')], { cwd: '/' });
  assert.match(sub.out, /2 turns, 2 awaiting review/);
  const text = await run(s.home, ['turns', 'list']);
  assert.match(text.out, /claude 3fcc0a1e#1 +2 files \+2 -2 +open +quiet +src\/a\.ts constant/);
  const notRepo = await run(s.home, ['turns', 'list', '--repo', '/']);
  assert.equal(notRepo.code, 1);
  assert.equal((await run(s.home, ['turns', 'list', 'extra'])).code, 2);
  assert.equal((await run(s.home, ['turns', 'show', 'x', '--', 'p'])).code, 2, '`--` only for diff');
});

test('turns show: by id, by <session>-<n>, by prefix; --json is the record; ambiguity and misses exit 1', async () => {
  const s = await (readOnly ??= seeded());
  const r = s.recs.find((x) => x.prompt.uuid === 'pa1');
  for (const id of [r.id, `${r.session}-${r.turn}`, r.id.slice(0, 12)]) {
    const out = await run(s.home, ['turns', 'show', id, '--json']);
    assert.equal(out.code, 0, out.err);
    assert.deepEqual(JSON.parse(out.out), r);
  }
  const text = await run(s.home, ['turns', 'show', r.id]);
  assert.match(text.out, /^ {2}M src\/a\.ts +\+1 -1 {2}agent$/m);
  assert.match(text.out, /^Changed src\/a\.ts constant$/m);
  assert.match(text.out, /^prompt {2}prompt pa1$/m);
  const amb = await run(s.home, ['turns', 'show', SID.a.slice(0, 4)]);
  assert.equal(amb.code, 1);
  assert.match(amb.err, /matches 2 turns/);
  const miss = await run(s.home, ['turns', 'show', 'nope']);
  assert.equal(miss.code, 1);
  assert.match(miss.err, /no turn record matches nope/);
});

test('turns diff: the plain git diff of start and stop, optionally limited to paths', async () => {
  const s = await seeded();
  const r = s.recs.find((x) => x.prompt.uuid === 'pa1');
  const d = await run(s.home, ['turns', 'diff', r.id]);
  assert.equal(d.code, 0, d.err);
  assert.match(d.out, /^diff --git a\/src\/a\.ts b\/src\/a\.ts$/m);
  assert.match(d.out, /^\+one$/m);
  assert.match(d.out, /^diff --git a\/src\/b\.ts/m);
  const one = await run(s.home, ['turns', 'diff', r.id, '--', 'src/b.ts']);
  assert.doesNotMatch(one.out, /src\/a\.ts/);
  assert.match(one.out, /^\+two$/m);
  // the snapshots are gone (gc --all): a clear error
  await run(s.home, ['gc', '--all']);
  fs.mkdirSync(path.dirname(s.file(r)), { recursive: true });
  fs.writeFileSync(s.file(r), JSON.stringify({ ...r, start: '1'.repeat(40), stop: '2'.repeat(40) }));
  const gone = await run(s.home, ['turns', 'diff', r.id]);
  assert.equal(gone.code, 1);
  assert.match(gone.err, /git diff failed/);
});

test('turns review <id> | --all and ack: atomic rewrites, timestamps, a gate-level turn acknowledged', async () => {
  const s = await seeded();
  const [r1, r2, r3] = s.recs;
  const one = await run(s.home, ['turns', 'review', r1.id]);
  assert.equal(one.code, 0, one.err);
  assert.match(one.out, /marked 1 turn reviewed/);
  assert.deepEqual(JSON.parse(fs.readFileSync(s.file(r1), 'utf8')).reviewed, { at: NOW.toISOString() });
  assert.match((await run(s.home, ['turns', 'review', r1.id])).out, /already reviewed/);
  const left = JSON.parse((await run(s.home, ['turns', 'list', '--unreviewed', '--json'])).out).turns;
  assert.equal(left.length, 2);
  // no temp files are left next to the records (watchers see only whole records)
  assert.deepEqual(fs.readdirSync(path.dirname(s.file(r1))).filter((n) => !n.endsWith('.json')), []);
  // the pace gate: a gate-level turn neither reviewed nor acknowledged
  rewrite(s.file(r2), (r) => (r.level = 'gate'));
  const ack = await run(s.home, ['turns', 'ack']);
  assert.match(ack.out, /acknowledged 1 turn/);
  assert.deepEqual(JSON.parse(fs.readFileSync(s.file(r2), 'utf8')).acked, { at: NOW.toISOString() });
  assert.match((await run(s.home, ['turns', 'ack'])).out, /no pending pace gate/);
  const all = await run(s.home, ['turns', 'review', '--all', '--repo', s.repoB]);
  assert.match(all.out, /marked 1 turn reviewed/);
  assert.notEqual(JSON.parse(fs.readFileSync(s.file(r3), 'utf8')).reviewed, null);
  assert.equal(JSON.parse(fs.readFileSync(s.file(r2), 'utf8')).reviewed, null);
  assert.match((await run(s.home, ['turns', 'review', '--all'])).out, /marked 1 turn reviewed/);
  assert.match((await run(s.home, ['turns', 'review', '--all'])).out, /nothing awaiting review/);
});

test('gc: 30 days after the turn, 7 after review, old orphan refs; --dry-run writes nothing; --json', async () => {
  const s = await seeded();
  const [r1, r2, r3] = s.recs;
  const iso = (ms: number): string => new Date(ms).toISOString();
  rewrite(s.file(r1), (r) => (r.ended = iso(NOW.getTime() - 31 * DAY))); // expired by age
  rewrite(s.file(r2), (r) => ((r.ended = iso(NOW.getTime() - 10 * DAY)), (r.reviewed = { at: iso(NOW.getTime() - 8 * DAY) }))); // expired after review
  rewrite(s.file(r3), (r) => ((r.ended = iso(NOW.getTime() - 10 * DAY)), (r.reviewed = { at: iso(NOW.getTime() - 3 * DAY) }))); // kept
  // an orphan start ref of a turn that never closed, 40 days old, and a fresh one
  const old = spawnSync('git', ['commit-tree', git(s.repoA, 'rev-parse', 'HEAD^{tree}'), '-m', 'snowy orphan'], { cwd: s.repoA, env: { ...GIT_ENV, GIT_COMMITTER_DATE: iso(NOW.getTime() - 40 * DAY) }, encoding: 'utf8' }).stdout.trim();
  git(s.repoA, 'update-ref', 'refs/snowy/t/deadbeef/1/start', old);
  git(s.repoA, 'update-ref', 'refs/snowy/t/deadbeef/2/start', git(s.repoA, 'rev-parse', 'HEAD'));
  const before = snapshot(s.home);
  const refsBefore = [...refs(s.repoA), ...refs(s.repoB)];
  const dry = await run(s.home, ['gc', '--dry-run', '--json']);
  assert.equal(dry.code, 0, dry.err);
  const plan = JSON.parse(dry.out);
  assert.deepEqual({ refs: plan.refs, records: plan.records, kept: plan.kept, dryRun: plan.dryRun }, { refs: 5, records: 2, kept: 1, dryRun: true });
  assert.deepEqual(Object.keys(plan.repos[0]), ['key', 'dir', 'refs', 'deleted']);
  assert.deepEqual(snapshot(s.home), before, 'dry run writes nothing');
  assert.deepEqual([...refs(s.repoA), ...refs(s.repoB)], refsBefore);
  const real = await run(s.home, ['gc']);
  assert.equal(real.code, 0, real.err);
  assert.match(real.out, /deleted 5 refs and 2 turn records; kept 1/);
  assert.deepEqual(refs(s.repoA), ['refs/snowy/t/deadbeef/2/start'], 'the fresh orphan stays');
  assert.deepEqual(refs(s.repoB).sort(), [r3.refs.start, r3.refs.stop].sort());
  assert.equal(fs.existsSync(s.file(r1)), false);
  assert.equal(fs.existsSync(s.file(r3)), true);
  // --all: every refs/snowy/* (not only turns) and every record
  git(s.repoB, 'update-ref', 'refs/snowy/other/x', git(s.repoB, 'rev-parse', 'HEAD'));
  const all = await run(s.home, ['gc', '--all']);
  assert.match(all.out, /deleted 4 refs and 1 turn records/);
  assert.deepEqual([...refs(s.repoA), ...refs(s.repoB)], []);
  assert.deepEqual(JSON.parse((await run(s.home, ['turns', 'list', '--json'])).out).turns, []);
  assert.equal(turnRef(SID.a, 1, 'stop'), 'refs/snowy/t/3fcc0a1e/1/stop');
});

test('gc with a repo that no longer exists drops its records and says so', async () => {
  const s = await seeded();
  fs.rmSync(s.repoB, { recursive: true, force: true });
  const r = await run(s.home, ['gc', '--all']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /repo not found; its records can still go/);
  assert.match(r.out, /3 turn records/);
});
