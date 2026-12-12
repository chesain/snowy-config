// Slice 6: the Snowy Turns extension's vscode-free core (vscode/src/core.ts, git.ts) under plain
// Node, and its agreement with the rest of snowy: the same state folder as resolvePaths, the same
// repo key as Slice 5's repoLookup (main checkout and linked worktree), records marked reviewed
// byte for byte as `snowy turns review` does, heartbeats that Slice 8's reader accepts, and
// reveal requests in Slice 8's format. Every id and value is invented.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile, spawnSync } from 'node:child_process';
import * as core from '../vscode/src/core.ts';
import { blobAt, repoOf } from '../vscode/src/git.ts';
import type { GitRun } from '../vscode/src/git.ts';
import { resolvePaths } from '../src/core/paths.ts';
import { repoLookup } from '../src/pipeline/repo.ts';
import { markReviewed as s5MarkReviewed, readRecord, writeRecord } from '../src/turns/record.ts';
import { liveWindows, windowCovers as s8Covers } from '../src/tree/actions.ts';
import { windowCovers } from '../src/consumers/vscode.ts';
import { writeRevealRequest } from '../src/tree/actions.ts';
import { session8 } from '../src/git/snapshot.ts';
import { GIT_ENV, git, makeRepo, testRunner, write } from './turns-helpers.ts';
import { makeHome, tempDir } from './helpers.ts';
import { deadPid } from './pipeline-helpers.ts';
import { rec } from './turn-review-helpers.ts';

const extGit: GitRun = (args, cwd) =>
  new Promise((resolve, reject) => execFile('git', args, { cwd, env: GIT_ENV, encoding: 'buffer' }, (err, out, errOut) => (err ? reject(Object.assign(err, { stderr: String(errOut) })) : resolve(out))));

test('state folder: the same rule as snowy (trial home, XDG inside or outside it, the real home)', () => {
  const home = makeHome();
  const cases: Record<string, string | undefined>[] = [
    { SNOWY_HOME: home },
    { SNOWY_HOME: home, XDG_STATE_HOME: path.join(home, 'st') },
    { SNOWY_HOME: home, XDG_STATE_HOME: '/elsewhere/state' },
    { SNOWY_HOME: home, XDG_STATE_HOME: 'relative/state' },
  ];
  for (const env of cases) assert.equal(core.stateDirFrom(env), resolvePaths(env as NodeJS.ProcessEnv).stateDir, JSON.stringify(env));
  assert.equal(core.stateDirFrom({ SNOWY_HOME: home }), path.join(home, '.local', 'state', 'snowy'));
  assert.equal(core.stateDirFrom({ XDG_STATE_HOME: '/x/state' }, os.homedir()), '/x/state/snowy', 'the real home honours any absolute XDG_STATE_HOME');
  assert.equal(core.stateDirFrom({}, os.homedir()), resolvePaths({}).stateDir);
});

test('repo key: the extension and Slice 5 agree (main checkout, subfolder, linked worktree)', async () => {
  const repo = makeRepo();
  const wt = path.join(fs.realpathSync(tempDir('wt-')), 'feature');
  git(repo, 'worktree', 'add', '-q', '-b', 'feat', wt);
  const s5 = repoLookup(testRunner, 0);
  for (const dir of [repo, path.join(repo, 'src'), wt]) {
    const a = await repoOf(dir, extGit);
    const b = await s5(dir);
    assert.ok(a && b, dir);
    assert.deepEqual(a, b, dir);
  }
  assert.equal((await repoOf(wt, extGit))!.key, (await repoOf(repo, extGit))!.key, 'worktrees share the key');
  assert.equal((await repoOf(wt, extGit))!.worktree, wt);
  assert.equal(await repoOf(tempDir('plain-'), extGit), null);
  assert.equal(core.repoKey(path.join(repo, '.git')), (await s5(repo))!.key);
});

test('records: listed, and marked reviewed byte for byte as `snowy turns review` marks them', () => {
  const home = makeHome();
  const paths = resolvePaths({ SNOWY_HOME: home });
  const state = core.stateDirFrom({ SNOWY_HOME: home });
  const repo = { root: '/r', worktree: '/r', branch: 'main', key: 'abcdef012345' };
  const file = writeRecord(paths, rec(repo, { turn: 3 }) as any);
  writeRecord(paths, rec(repo, { turn: 4, id: '01TESTFOUR'.padEnd(26, 'X') }) as any);
  fs.writeFileSync(path.join(path.dirname(file), '.tmp.json.snowy-1-ab'), '{');
  fs.writeFileSync(path.join(path.dirname(file), 'broken.json'), '{');
  const list = core.listRecords(core.turnsDir(state, repo.key));
  assert.deepEqual(list.map((f) => f.rec.turn).sort(), [3, 4]);
  const twin = file.replace('-3.json', '-twin.json');
  fs.copyFileSync(file, twin);
  const at = '2026-12-08T12:00:00.000Z';
  assert.equal(core.markReviewed(file, at), true);
  assert.equal(s5MarkReviewed(twin, at), true);
  assert.equal(fs.readFileSync(file, 'utf8'), fs.readFileSync(twin, 'utf8'));
  assert.deepEqual(readRecord(file)!.reviewed, { at });
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((n) => n.includes('snowy-vscode')), [], 'no temp file left');
  const before = fs.readFileSync(file, 'utf8');
  assert.equal(core.markReviewed(file, '2026-12-09T00:00:00.000Z'), true, 'already reviewed: kept');
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.equal(core.markReviewed(path.join(path.dirname(file), 'gone.json'), at), false);
});

test('labels: turn, badge (level and flags), file, session', () => {
  const repo = { root: '/r', worktree: '/r', branch: 'main', key: 'k' };
  const r = rec(repo, { turn: 7, summary: { changed: 'a.ts   constant\nand more', why: 'w', check: 'c' }, files: [{ path: 'src/a.ts', status: 'M', add: 12, del: 3, by: ['agent'] }, { path: 'img.png', status: 'R', from: 'old.png', add: 0, del: 0, binary: true, by: ['bash', 'subagent:Explore'] }] });
  assert.equal(core.turnLabel(r), 't7  a.ts constant and more');
  assert.equal(core.turnLabel(rec(repo, { turn: 2 })), 't2  Please tidy the demo module');
  assert.equal(core.turnBadge(r), '2 files +12 −3');
  assert.equal(core.turnBadge({ ...r, level: 'warn', flags: ['oversized', 'mixed', 'interrupted'] }), '2 files +12 −3 · warn · mixed, interrupted');
  assert.equal(core.turnBadge({ ...r, level: undefined, flags: ['oversized'] }), '2 files +12 −3 · notice', 'older records: oversized means notice');
  assert.equal(core.turnBadge({ ...r, reviewed: { at: 'x' } }), '2 files +12 −3 · reviewed');
  assert.equal(core.fileDescription(r.files[0]), 'src · M +12 −3 · agent');
  assert.equal(core.fileDescription(r.files[1]), 'R from old.png binary · bash, subagent:Explore');
  const g = core.groupSessions([{ file: 'a', rec: r }])[0];
  assert.equal(core.sessionLabel(g), 'claude 3fcc0a1e');
  assert.equal(core.sessionDescription(g), '1 to review · Please tidy the demo module');
  assert.ok(core.turnTooltip(r).includes('Changed: a.ts constant and more'));
  for (const id of ['3fcc0a1e-1b2c-4d3e-8f40-5a6b7c8d9e0f', '0199f3a2-7b10-7c22-8d33-4e44f55a6b77', 'not-a-uuid']) assert.equal(core.session8(id), session8(id));
});

test('sessions newest first, turns newest first; oldest unreviewed', () => {
  const repo = { root: '/r', worktree: '/r', branch: 'main', key: 'k' };
  const a1 = { file: 'a1', rec: rec(repo, { turn: 1, ended: '2026-12-08T10:00:00Z', reviewed: { at: 'x' } }) };
  const a2 = { file: 'a2', rec: rec(repo, { turn: 2, ended: '2026-12-08T10:10:00Z' }) };
  const b1 = { file: 'b1', rec: rec(repo, { turn: 1, session: 'b-session', agent: 'codex', ended: '2026-12-08T10:20:00Z' }) };
  const g = core.groupSessions([a1, b1, a2]);
  assert.deepEqual(g.map((x) => x.session), ['b-session', a1.rec.session]);
  assert.deepEqual(g[1].turns.map((t) => t.rec.turn), [2, 1]);
  assert.equal(g[1].unreviewed, 1);
  assert.equal(core.oldestUnreviewed([a1, a2, b1])!.file, 'a2');
  assert.equal(core.oldestUnreviewed([a1]), null);
});

test('file badges: two characters at most, the newest unreviewed turn wins', () => {
  assert.equal(core.badgeFor(7), 'T7');
  assert.equal(core.badgeFor(12), '12');
  assert.equal(core.badgeFor(123), 'T');
  for (const n of [1, 9, 10, 99, 100, 5000]) assert.ok(core.badgeFor(n).length <= 2);
  const repo = { root: '/r', worktree: '/w', branch: 'main', key: 'k' };
  const m = core.touchedFiles([
    { file: '1', rec: rec(repo, { turn: 1, ended: '2026-12-08T10:00:00Z' }) },
    { file: '2', rec: rec(repo, { turn: 2, ended: '2026-12-08T10:05:00Z' }) },
    { file: '3', rec: rec(repo, { turn: 3, ended: '2026-12-08T10:09:00Z', reviewed: { at: 'x' } }) },
  ]);
  assert.deepEqual({ ...m.get('/w/src/a.ts'), session: undefined }, { turn: 2, count: 2, session: undefined, ended: '2026-12-08T10:05:00Z' });
});

test('reveal setting: oversized always opens; off is off', () => {
  const repo = { root: '/r', worktree: '/r', branch: 'main', key: 'k' };
  const quiet = rec(repo, { turn: 1 });
  const big = rec(repo, { turn: 2, level: 'notice', flags: ['oversized'] });
  assert.deepEqual(['off', 'badge', 'reveal', 'open'].map((s) => core.revealFor(s as core.RevealSetting, quiet)), ['none', 'none', 'reveal', 'open']);
  assert.deepEqual(['off', 'badge', 'reveal', 'open'].map((s) => core.revealFor(s as core.RevealSetting, big)), ['none', 'open', 'open', 'open']);
  assert.equal(core.revealFor('open', { ...quiet, reviewed: { at: 'x' } }), 'none');
  assert.equal(core.revealSetting('bogus'), 'reveal');
});

test('diff entries and snowy-git addresses', () => {
  const repo = { root: '/r', worktree: '/r', branch: 'main', key: 'k' };
  const r = rec(repo, {
    turn: 1,
    files: [
      { path: 'm.ts', status: 'M', add: 1, del: 1, by: [] },
      { path: 'a.ts', status: 'A', add: 1, del: 0, by: [] },
      { path: 'd.ts', status: 'D', add: 0, del: 1, by: [] },
      { path: 'new.ts', status: 'R', from: 'old.ts', add: 0, del: 0, by: [] },
    ],
  });
  const [m, a, d, rn] = core.diffEntries(r);
  assert.deepEqual(m, { rel: 'm.ts', status: 'M', left: { commit: r.start, path: 'm.ts' }, right: { commit: r.stop, path: 'm.ts' } });
  assert.equal(a.left, null);
  assert.equal(d.right, null);
  assert.deepEqual(rn.left, { commit: r.start, path: 'old.ts' });
  const q = core.gitUriQuery('/repo dir', 'abc1234');
  assert.deepEqual(core.parseGitUriQuery(q), { commit: 'abc1234', repo: '/repo dir' });
  assert.equal(core.parseGitUriQuery(core.gitUriQuery('relative', 'abc1234')), null);
  assert.equal(core.parseGitUriQuery(core.gitUriQuery('/r', 'HEAD;rm')), null);
  assert.equal(core.blobText(Buffer.from('hi\n')), 'hi\n');
  assert.match(core.blobText(Buffer.from([1, 0, 2])), /^\(binary file, 3 bytes/);
});

test('git: a blob at a snapshot; a path missing there is empty', async () => {
  const repo = makeRepo();
  const c0 = git(repo, 'rev-parse', 'HEAD');
  write(repo, { 'src/a.ts': 'export const a = 2;\n', 'src/new.ts': 'x\n' });
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'c1');
  const c1 = git(repo, 'rev-parse', 'HEAD');
  assert.equal((await blobAt(repo, c0, 'src/a.ts', extGit)).toString(), 'export const a = 1;\n');
  assert.equal((await blobAt(repo, c1, 'src/a.ts', extGit)).toString(), 'export const a = 2;\n');
  assert.equal((await blobAt(repo, c0, 'src/new.ts', extGit)).length, 0);
  await assert.rejects(blobAt(repo, '0'.repeat(40), 'src/a.ts', extGit).then((b) => (b.length ? b : Promise.reject(new Error('empty')))));
});

test('heartbeats: Slice 8 reads them; a dead pid or an old one is no window; coverage is per worktree', () => {
  const home = makeHome();
  const paths = resolvePaths({ SNOWY_HOME: home });
  const state = core.stateDirFrom({ SNOWY_HOME: home });
  const main = { key: 'k1', root: '/code/app', worktree: '/code/app', branch: 'main' };
  const nested = { key: 'k1', root: '/code/app', worktree: '/code/app/.claude/worktrees/x', branch: 'x' };
  const now = new Date();
  const file = core.heartbeatFile(state, 'win-1');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  core.writeAtomic(file, JSON.stringify(core.heartbeat('win-1', 'Visual Studio Code', '0.1.0', [main], now)));
  const live = liveWindows(paths, now.getTime());
  assert.equal(live.length, 1);
  assert.deepEqual([...new Set(live[0].folders)], ['/code/app']);
  assert.equal(s8Covers(live[0].folders, main), true);
  assert.equal(s8Covers(live[0].folders, nested), false, 'snowy tree: a window on the main checkout does not cover a linked worktree');
  assert.equal(windowCovers(paths, '/code/app', now.getTime()), true);
  assert.equal(windowCovers(paths, nested.worktree, now.getTime()), false, 'a window on the main checkout does not cover a linked worktree');
  // a dead extension host
  core.writeAtomic(file, JSON.stringify(core.heartbeat('win-1', 'Code', '0.1.0', [main], now, deadPid())));
  assert.equal(windowCovers(paths, '/code/app', now.getTime()), false);
  // a stale one
  core.writeAtomic(file, JSON.stringify(core.heartbeat('win-1', 'Code', '0.1.0', [main], new Date(now.getTime() - 5 * 60_000))));
  const old = new Date(now.getTime() - 5 * 60_000);
  fs.utimesSync(file, old, old);
  assert.equal(windowCovers(paths, '/code/app', now.getTime()), false);
});

test('reveal requests: Slice 8 format parsed, one claim wins, the record found', () => {
  const home = makeHome();
  const paths = resolvePaths({ SNOWY_HOME: home });
  const repo = { root: '/code/app', worktree: '/code/app', branch: 'main', key: 'k1' };
  const r = rec(repo, { turn: 6 });
  const file = writeRevealRequest(paths, r, '/state/turns/k1/s-6.json', 'snowy daemon', new Date());
  const req = core.parseRequest(fs.readFileSync(file, 'utf8'))!;
  assert.equal(req.turn, 6);
  assert.equal(req.from, 'snowy daemon');
  assert.equal(path.dirname(file), core.requestsDir(core.stateDirFrom({ SNOWY_HOME: home })));
  // the exact shape snowy tree writes (src/tree/actions.ts revealTurn)
  const s8 = { v: 1, id: '01TESTS8', ts: new Date().toISOString(), kind: 'turn', agent: 'claude', session: r.session, turn: 6, repo: { key: 'k1', root: '/code/app', worktree: '/code/app' }, record: null, from: 'snowy tree' };
  assert.deepEqual(core.parseRequest(JSON.stringify(s8)), s8);
  assert.equal(core.parseRequest('{"v":1,"kind":"other"}'), null);
  assert.equal(core.findRequested(core.parseRequest(JSON.stringify(s8))!, [{ file: 'f', rec: r }])!.file, 'f');
  const a = core.claimRequest(file);
  const b = core.claimRequest(file);
  assert.ok(a && fs.existsSync(a));
  assert.equal(b, null);
  assert.ok(!path.basename(a).endsWith('.json'), 'a claimed request no longer matches *.json');
});

test('vsix manifest: limited trust, activation, the view and the reveal setting', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '..', 'vscode', 'package.json'), 'utf8'));
  assert.equal(`${pkg.publisher}.${pkg.name}`, 'snowy.snowy-turns');
  assert.equal(pkg.capabilities.untrustedWorkspaces.supported, 'limited');
  assert.deepEqual(pkg.activationEvents, ['onStartupFinished']);
  assert.deepEqual(pkg.contributes.viewsContainers.activitybar.map((c: any) => c.id), ['snowy']);
  assert.equal(pkg.contributes.views.snowy[0].id, 'snowy.turns');
  const reveal = pkg.contributes.configuration.properties['snowy.turns.reveal'];
  assert.deepEqual(reveal.enum, ['off', 'badge', 'reveal', 'open']);
  assert.equal(reveal.default, 'reveal');
  assert.equal(spawnSync('git', ['check-ignore', '-q', 'vscode/dist/x.vsix'], { cwd: path.join(import.meta.dirname, '..') }).status, 0, 'dist/ is ignored');
});
