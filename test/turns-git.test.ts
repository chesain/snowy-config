// Slice 5 snapshot layer (src/git/): the recipe from docs/05 §Capture against real temp repos.
// The user's index, HEAD, branch, reflog and stash stay byte-identical; untracked files over
// 10 MB and LFS paths stay out; ignored files never go in; signing config is never used;
// the time budget yields `partial`; and a timing run on a generated ~30k-file repo.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { diffTree, listRefs, parseDiffTree, session8, snapshot, snowyDiskUsage, turnRef, updateRefs } from '../src/git/snapshot.ts';
import type { GitExec } from '../src/git/exec.ts';
import { GIT_ENV, git, makeRepo, repoState, testGit, write } from './turns-helpers.ts';
import { tempDir } from './helpers.ts';

const BUDGET = { budgetMs: 2000, maxUntrackedBytes: 10 * 1024 * 1024 };

async function snap(repo: string, parent: string | null = 'HEAD', extra: any = {}) {
  return snapshot(testGit, { worktree: repo, parent, message: 'snowy test', ...BUDGET, ...extra });
}

const files = (out: string): string[] => out.split('\n').filter(Boolean).sort();

test('a snapshot captures tracked, staged and untracked changes; ignored files never; the user state is untouched', async () => {
  const repo = makeRepo({ 'README.md': '# demo\n', '.gitignore': '.env\nbuild/\n', 'src/a.ts': 'a\n' });
  // a staged change, an unstaged change, an untracked file, ignored files, a stash entry and a reflog
  write(repo, { 'src/a.ts': 'a2\n', 'stash-me.txt': 'x\n' });
  git(repo, 'add', 'stash-me.txt');
  git(repo, 'stash', 'push', '-q', '-m', 'mine');
  write(repo, { 'src/a.ts': 'a3\n', 'src/new.ts': 'new\n', '.env': 'TOKEN=not-real\n', 'build/out.js': '//\n', 'staged.txt': 's\n' });
  git(repo, 'add', 'staged.txt');
  const before = repoState(repo);
  const status = git(repo, 'status', '--porcelain');
  const s = await snap(repo);
  assert.equal(s.partial, false);
  const tree = files(git(repo, 'ls-tree', '-r', '--name-only', s.commit));
  assert.deepEqual(tree, ['.gitignore', 'README.md', 'src/a.ts', 'src/new.ts', 'staged.txt']);
  assert.equal(git(repo, 'show', `${s.commit}:src/a.ts`), 'a3');
  assert.equal(git(repo, 'rev-parse', `${s.commit}^`), git(repo, 'rev-parse', 'HEAD'), 'the start snapshot hangs off HEAD');
  assert.equal(git(repo, 'log', '-1', '--format=%an <%ae>', s.commit), 'snowy <snowy@localhost>');
  await updateRefs(testGit, repo, [{ ref: turnRef('3fcc0a1e-0000-4000-8000-000000000000', 1, 'start'), commit: s.commit }]);
  assert.deepEqual(repoState(repo), before, '.git/index, HEAD, refs/heads, logs and the stash are byte-identical');
  assert.equal(git(repo, 'status', '--porcelain'), status);
  assert.equal(git(repo, 'stash', 'list').split('\n').length, 1);
  assert.equal(fs.existsSync(path.join(repo, '.git', 'logs', 'refs', 'snowy')), false, 'refs/snowy/* get no reflog');
  assert.equal(git(repo, 'branch', '--list').trim(), '* main', 'no branch appears');
  assert.doesNotMatch(git(repo, 'log', '--branches', '--tags', '--remotes', '--format=%s'), /snowy/, 'git log (branches, tags, remotes) does not show snapshots');
  // `git log --all` does: it lists every ref under refs/ (reported as a doc correction)
  assert.match(git(repo, 'log', '--all', '--format=%s'), /^snowy test$/m);
});

test('a same-size edit made in the second of the last index write is still seen (racy-git entries)', async () => {
  // git re-reads entries changed in the same second its index was written only if they are not
  // older than the index file: the temp copy must keep the index's mtime, or this edit is lost
  for (let i = 0; i < 2; i++) {
    const repo = makeRepo({ 'a.txt': 'export const a = 1;\n' });
    write(repo, { 'a.txt': 'export const a = 2;\n' });
    await new Promise((r) => setTimeout(r, 1100));
    const s = await snap(repo);
    assert.notEqual(s.tree, git(repo, 'rev-parse', 'HEAD^{tree}'), 'the edit is in the snapshot');
  }
});

test('untracked files over 10 MB and LFS paths stay out; tracked big files and normal files go in', async () => {
  const repo = makeRepo({ 'README.md': '#\n', '.gitattributes': '*.bin filter=lfs diff=lfs merge=lfs -text\n' });
  const big = Buffer.alloc(10 * 1024 * 1024 + 1, 7);
  write(repo, { 'huge.dat': big, 'model.bin': 'lfs pointer stand-in\n', 'small.dat': 'ok\n', 'dir/also-huge.log': big });
  const before = repoState(repo);
  const s = await snap(repo);
  assert.equal(s.excluded, 2);
  assert.deepEqual(files(git(repo, 'ls-tree', '-r', '--name-only', s.commit)), ['.gitattributes', 'README.md', 'small.dat']);
  assert.deepEqual(repoState(repo), before);
  // a 10 MB file that git already tracks is the user's choice: it stays in
  git(repo, 'add', 'huge.dat');
  git(repo, 'commit', '-q', '-m', 'track huge');
  const s2 = await snap(repo);
  assert.ok(files(git(repo, 'ls-tree', '-r', '--name-only', s2.commit)).includes('huge.dat'));
});

test('commit signing and repository hooks in the user config are never triggered', async () => {
  const repo = makeRepo();
  const marker = path.join(repo, '..', `hook-ran-${path.basename(repo)}`);
  git(repo, 'config', 'commit.gpgsign', 'true');
  git(repo, 'config', 'gpg.program', '/nonexistent/gpg-must-not-run');
  fs.writeFileSync(path.join(repo, '.git', 'hooks', 'reference-transaction'), `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
  write(repo, { 'src/a.ts': 'changed\n' });
  const s = await snap(repo);
  await updateRefs(testGit, repo, [{ ref: 'refs/snowy/t/abcd1234/1/start', commit: s.commit }]);
  assert.equal(fs.existsSync(marker), false, 'the reference-transaction hook did not run');
  assert.equal(git(repo, 'cat-file', '-p', s.commit).includes('gpgsig'), false);
});

test('an unborn repo and an empty worktree still snapshot; a fresh repo has no index yet', async () => {
  const dir = fs.realpathSync(tempDir('unborn-'));
  git(dir, 'init', '-q', '-b', 'main');
  const s0 = await snap(dir);
  write(dir, { 'first.txt': '1\n' });
  const s1 = await snap(dir, s0.commit);
  assert.equal(s0.head, null);
  const d = await diffTree(testGit, dir, s0.commit, s1.commit);
  assert.deepEqual(d.map((e) => [e.status, e.path, e.add]), [['A', 'first.txt', 1]]);
  assert.equal(fs.existsSync(path.join(dir, '.git', 'index')), false, 'no index was created for the user');
});

test('diff-tree parsing: modify, delete, rename with edit, binary, add', async () => {
  const repo = makeRepo({ 'a.txt': Array.from({ length: 50 }, (_, i) => `${i}\n`).join(''), 'del.txt': 'x\n', 'b.bin': Buffer.from([0, 1, 2]) });
  const s0 = await snap(repo);
  git(repo, 'mv', 'a.txt', 'moved.txt');
  fs.appendFileSync(path.join(repo, 'moved.txt'), '51\n');
  fs.rmSync(path.join(repo, 'del.txt'));
  write(repo, { 'new.txt': 'n\n', 'b.bin': Buffer.from([0, 9, 9]) });
  const s1 = await snap(repo, s0.commit);
  const d = await diffTree(testGit, repo, s0.commit, s1.commit);
  const by = Object.fromEntries(d.map((e) => [e.path, e]));
  assert.equal(by['moved.txt'].status, 'R');
  assert.equal(by['moved.txt'].from, 'a.txt');
  assert.equal(by['moved.txt'].add, 1);
  assert.equal(by['del.txt'].status, 'D');
  assert.equal(by['del.txt'].del, 1);
  assert.equal(by['b.bin'].binary, true);
  assert.equal(by['new.txt'].status, 'A');
  assert.deepEqual(parseDiffTree(''), []);
});

test('a submodule: only the gitlink is recorded and a dirty submodule is reported', async () => {
  const sub = makeRepo({ 'lib.txt': 'v1\n' });
  const repo = makeRepo();
  const r = spawnSync('git', ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'vendor/lib'], { cwd: repo, env: GIT_ENV, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  git(repo, 'commit', '-q', '-m', 'add submodule');
  const s0 = await snap(repo);
  assert.equal(s0.submoduleDirty, false);
  write(path.join(repo, 'vendor/lib'), { 'lib.txt': 'v2 (uncommitted inside the submodule)\n' });
  const s1 = await snap(repo, s0.commit, { submodules: true });
  assert.equal(s1.submoduleDirty, true);
  assert.equal(s1.tree, s0.tree, 'the superproject snapshot does not see inside the submodule');
});

test('the time budget: a slow git add gives a partial snapshot of the index, or of the listed paths', async () => {
  const repo = makeRepo();
  write(repo, { 'src/a.ts': 'edited by a tool\n', 'src/b.ts': 'edited by someone\n' });
  // the full `git add` (its pathspecs start with `.`) runs out of time; everything else runs normally
  const slow: GitExec = (args, o) => testGit(args, args.includes('add') && String(o.input ?? '').startsWith('.\0') ? { ...o, timeoutMs: 1 } : o);
  const start = await snapshot(slow, { worktree: repo, parent: 'HEAD', message: 'm', ...BUDGET });
  assert.equal(start.partial, true);
  assert.equal(start.tree, git(repo, 'rev-parse', 'HEAD^{tree}'), 'a partial start is the index as it is');
  const stop = await snapshot(slow, { worktree: repo, parent: start.commit, message: 'm', ...BUDGET, fallback: { baseTree: start.tree, paths: ['src/a.ts'] } });
  assert.equal(stop.partial, true);
  const d = await diffTree(testGit, repo, start.commit, stop.commit);
  assert.deepEqual(d.map((e) => e.path), ['src/a.ts'], 'only the tool-attributed path');
});

test('refs: list, disk usage, delete; session8 avoids the shared timestamp prefix of UUIDv7', async () => {
  const repo = makeRepo();
  write(repo, { 'x.txt': 'x\n' });
  const s = await snap(repo);
  await updateRefs(testGit, repo, [
    { ref: 'refs/snowy/t/aaaa0000/1/start', commit: s.commit },
    { ref: 'refs/snowy/t/aaaa0000/1/stop', commit: s.commit },
  ]);
  const refs = await listRefs(testGit, repo);
  assert.equal(refs.length, 2);
  assert.ok(Math.abs(refs[0].time - Date.now()) < 60_000);
  assert.ok(((await snowyDiskUsage(testGit, repo)) ?? 0) > 0);
  await updateRefs(testGit, repo, [{ ref: 'refs/snowy/t/aaaa0000/1/start', delete: true }, { ref: 'refs/snowy/t/aaaa0000/1/stop', delete: true }]);
  assert.equal((await listRefs(testGit, repo)).length, 0);
  await updateRefs(testGit, repo, [{ ref: 'refs/snowy/t/aaaa0000/9/start', delete: true }]); // deleting a missing ref is fine
  assert.equal(session8('3fcc0a1e-1b2c-4d3e-8f40-5a6b7c8d9e0f'), '3fcc0a1e');
  // two Codex sessions (UUIDv7) started in the same minute share their first 8 digits
  assert.equal(session8('0199f3a2-7b10-7c22-8d33-4e44f55a6b77'), 'f55a6b77');
  assert.notEqual(session8('0199f3a2-7b10-7c22-8d33-4e44f55a6b77'), session8('0199f3a2-7b11-7d00-9000-000011112222'));
  assert.match(session8('not-a-uuid'), /^[0-9a-f]{8}$/);
});

test('timing on a generated ~30k-file repo (copied index vs the 2 s budget)', { timeout: 300_000 }, async (t) => {
  if (process.env.SNOWY_SKIP_30K === '1') return t.skip('SNOWY_SKIP_30K=1');
  const repo = fs.realpathSync(tempDir('big-'));
  git(repo, 'init', '-q', '-b', 'main');
  const t0 = Date.now();
  for (let d = 0; d < 300; d++) {
    const dir = path.join(repo, `pkg${d}`, 'src');
    fs.mkdirSync(dir, { recursive: true });
    for (let f = 0; f < 100; f++) fs.writeFileSync(path.join(dir, `m${f}.ts`), `export const v${d}_${f} = ${d * 100 + f};\n`);
  }
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');
  const genMs = Date.now() - t0;
  if (genMs > 120_000) return t.skip(`generating the repo took ${genMs} ms`);
  const before = repoState(repo);
  const starts: number[] = [];
  const stops: number[] = [];
  let parent = 'HEAD';
  for (let i = 0; i < 3; i++) {
    const s = await snap(repo, parent);
    starts.push(s.ms);
    for (let k = 0; k < 5; k++) write(repo, { [`pkg${i * 7 + k}/src/m${k}.ts`]: `export const edited${i}${k} = true;\n`, [`pkg${i}/new${k}.ts`]: `// new ${i} ${k}\n` });
    const e = await snap(repo, s.commit, { submodules: true });
    stops.push(e.ms);
    const d = await diffTree(testGit, repo, s.commit, e.commit);
    assert.equal(d.length, 10);
    assert.equal(e.partial, false);
    parent = 'HEAD';
  }
  // the cold path docs/05 rules out (an index rebuilt from scratch) takes minutes: only on request
  const cold = process.env.SNOWY_TIMING_COLD !== '1' ? null : await (async () => {
    const tmp = path.join(tempDir('cold-'), 'index');
    const t1 = performance.now();
    spawnSync('git', ['read-tree', 'HEAD'], { cwd: repo, env: { ...GIT_ENV, GIT_INDEX_FILE: tmp } });
    spawnSync('git', ['add', '-A'], { cwd: repo, env: { ...GIT_ENV, GIT_INDEX_FILE: tmp } });
    return Math.round(performance.now() - t1);
  })();
  const n = Number(git(repo, 'ls-files').split('\n').length);
  assert.deepEqual(repoState(repo), before);
  const line = `30k timing: ${n} tracked files (generated in ${genMs} ms); start ${starts.join('/')} ms, stop ${stops.join('/')} ms; cold index rebuild ${cold === null ? 'not measured (SNOWY_TIMING_COLD=1)' : `${cold} ms`}`;
  t.diagnostic(line);
  if (process.env.SNOWY_TIMING_DIR) fs.writeFileSync(path.join(process.env.SNOWY_TIMING_DIR, 'timing-30k.txt'), line + '\n');
  for (const ms of [...starts, ...stops]) assert.ok(ms < 2000, `a snapshot took ${ms} ms (budget 2000)`);
});
