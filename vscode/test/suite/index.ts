// Electron tests: they run inside the extension host of a real VS Code window opened on repo A
// (see ../run.ts and ../fixture.ts). A tiny runner, no test framework: each test runs in order,
// failures are collected, and run() throws when any failed (VS Code then exits non-zero).
import * as vscode from 'vscode';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as core from '../../src/core.ts';
import type { Api, Node } from '../../src/extension.ts';
import { SESSIONS, record, writeRecord } from '../fixture.ts';
import type { Fixture } from '../fixture.ts';

type T = { name: string; fn: () => Promise<void> | void };
const tests: T[] = [];
const test = (name: string, fn: T['fn']): void => void tests.push({ name, fn });

let api: Api;
let fx: Fixture;

async function waitFor<X>(what: string, fn: () => X | undefined | null | false, ms = 8000): Promise<X> {
  const until = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const events = (kind: string, id?: string) => api.events.filter((e) => e.kind === kind && (id === undefined || e.id === id));
const tabLabels = (): string[] => vscode.window.tabGroups.all.flatMap((g) => g.tabs.map((t) => t.label));
const recOf = (file: string): core.TurnRecord => JSON.parse(fs.readFileSync(file, 'utf8'));
const idOf = (file: string): string => recOf(file).id;

async function children(n?: Node): Promise<Node[]> {
  return api.tree.getChildren(n);
}

test('activates in the trial home, never the real one', async () => {
  const ext = vscode.extensions.getExtension('snowy.snowy-turns');
  assert.ok(ext, 'extension is loaded');
  api = (await ext.activate()) as Api;
  await api.ready;
  fx = JSON.parse(fs.readFileSync(process.env.SNOWY_TEST_FIXTURE!, 'utf8'));
  assert.equal(api.stateDir, fx.state);
  assert.ok(api.stateDir.startsWith(fx.home + path.sep));
  assert.deepEqual(api.model.repos.map((r) => r.key), [fx.repoA.key], 'the window covers repo A only');
});

test('repo key matches Slice 5 (sha256 of the git common dir)', () => {
  assert.equal(api.model.repos[0].key, fx.repoA.key);
  assert.equal(api.model.repos[0].worktree, fx.repoA.worktree);
  assert.equal(api.model.repos[0].branch, 'main');
});

test('heartbeat: this window, its pid, the worktree it covers', () => {
  const hb = JSON.parse(fs.readFileSync(api.heartbeatFile, 'utf8')) as core.Heartbeat;
  assert.equal(path.dirname(api.heartbeatFile), core.windowsDir(fx.state));
  assert.equal(hb.pid, process.pid);
  assert.deepEqual(hb.folders, [fx.repoA.worktree]);
  assert.equal(hb.repos[0].key, fx.repoA.key);
  assert.equal(hb.repos[0].root, fx.repoA.worktree);
  assert.ok(Date.now() - Date.parse(hb.ts) < 60_000);
});

test('tree: sessions → turns → files, only repo A', async () => {
  const sessions = await children();
  const labels = sessions.map((s) => api.tree.getTreeItem(s).label);
  assert.deepEqual(labels, [`codex ${core.session8(SESSIONS.s2)}`, `claude ${core.session8(SESSIONS.s1)}`], 'newest session first; repo B absent');
  const turns = await children(sessions[1]);
  const items = turns.map((t) => api.tree.getTreeItem(t));
  assert.equal(items[0].label, 't2  a.ts constants, new.ts added, b.ts removed');
  assert.equal(items[0].description, '3 files +3 −2');
  assert.equal(items[0].contextValue, 'turn.unreviewed');
  assert.equal(items[1].label, 't1  Please change the demo module (turn 1)');
  assert.equal(items[1].description, '1 file +2 −0 · reviewed');
  assert.equal(items[1].contextValue, 'turn.reviewed');
  const codexTurn = api.tree.getTreeItem((await children(sessions[0]))[0]);
  assert.equal(codexTurn.description, '1 file +1 −2 · notice', 'the pace level shows as a badge flag');
  const files = (await children(turns[0])).map((f) => api.tree.getTreeItem(f));
  assert.deepEqual(
    files.map((f) => [path.basename((f.resourceUri as vscode.Uri).fsPath), f.description]),
    [
      ['a.ts', 'src · M +2 −1 · agent'],
      ['new.ts', 'src · A +1 −0 · bash'],
      ['b.ts', 'src · D +0 −1 · agent'],
    ],
  );
});

test('status bar: unreviewed count', () => {
  assert.equal(api.statusText(), '$(git-compare) 2 unreviewed');
});

test('file badges on files changed by unreviewed turns', () => {
  assert.equal(api.badge(path.join(fx.repoA.worktree, 'src/a.ts')), 'T1', 'newest unreviewed turn touching a.ts is codex t1');
  assert.equal(api.badge(path.join(fx.repoA.worktree, 'src/new.ts')), 'T2');
  assert.equal(api.badge(path.join(fx.repoA.worktree, 'README.md')), undefined, 'only reviewed turns changed it');
});

test('content provider: git cat-file blob at a snapshot', async () => {
  const q = (c: string): string => core.gitUriQuery(fx.repoA.worktree, c);
  const doc = async (p: string, c: string): Promise<string> => (await vscode.workspace.openTextDocument(vscode.Uri.from({ scheme: 'snowy-git', path: '/' + p, query: q(c) }))).getText();
  assert.equal(await doc('src/a.ts', fx.commits.c0), 'export const a = 1;\n');
  assert.equal(await doc('src/a.ts', fx.commits.c1), 'export const a = 10;\nexport const a2 = 11;\n');
  assert.equal(await doc('src/new.ts', fx.commits.c0), '', 'missing at start: empty');
  const d = await vscode.workspace.openTextDocument(vscode.Uri.from({ scheme: 'snowy-git', path: '/src/a.ts', query: q(fx.commits.c1) }));
  assert.equal(d.languageId, 'typescript', 'language from the path');
});

test('one file: vscode.diff over snowy-git', async () => {
  const s1 = (await children())[1];
  const t2 = (await children(s1))[0];
  const f0 = (await children(t2))[0];
  await vscode.commands.executeCommand('snowy.turns.openFile', f0);
  assert.equal(events('diff', idOf(fx.files.s1t2)).length, 1);
  await waitFor('the diff tab', () => tabLabels().includes('a.ts (t2 · M)'));
  const tab = vscode.window.tabGroups.all.flatMap((g) => g.tabs).find((t) => t.label === 'a.ts (t2 · M)')!;
  assert.ok(tab.input instanceof vscode.TabInputTextDiff);
  const input = tab.input as vscode.TabInputTextDiff;
  assert.equal(input.original.scheme, 'snowy-git');
  assert.equal(input.modified.scheme, 'snowy-git');
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
});

test('whole turn: vscode.changes (multi-file diff editor)', async () => {
  const s1 = (await children())[1];
  const t2 = (await children(s1))[0];
  await vscode.commands.executeCommand('snowy.turns.openTurn', t2);
  assert.equal(events('changes', idOf(fx.files.s1t2)).length, 1, 'vscode.changes worked (no per-file fallback)');
  const title = `t2 · claude ${core.session8(SESSIONS.s1)}: a.ts constants, new.ts added, b.ts removed`;
  // the multi-diff editor appends the file count to the title
  await waitFor('the multi-diff tab', () => tabLabels().includes(`${title} (3 files)`)).catch((e) => {
    throw new Error(`${e.message}; tabs now ${JSON.stringify(tabLabels())}`);
  });
  const tab = vscode.window.tabGroups.all.flatMap((g) => g.tabs).find((t) => t.label.startsWith(title))!;
  assert.ok(!(tab.input instanceof vscode.TabInputTextDiff), 'one multi-file editor, not a per-file diff');
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
});

test('mark reviewed: the record changes by rename, the count drops', async () => {
  const s1 = (await children())[1];
  const t2 = (await children(s1))[0];
  await vscode.commands.executeCommand('snowy.turns.markReviewed', t2);
  const rec = recOf(fx.files.s1t2);
  assert.ok(rec.reviewed && Date.now() - Date.parse(rec.reviewed.at) < 60_000);
  assert.deepEqual(Object.keys(rec), Object.keys(recOf(fx.files.s1t1)), 'key order kept');
  assert.deepEqual(fs.readdirSync(path.dirname(fx.files.s1t2)).filter((n) => n.startsWith('.')), [], 'no temp file left');
  assert.equal(api.statusText(), '$(git-compare) 1 unreviewed');
  assert.equal(api.badge(path.join(fx.repoA.worktree, 'src/new.ts')), undefined);
  assert.equal(api.tree.getTreeItem((await children(s1))[0]).contextValue, 'turn.reviewed');
});

test('watcher: a new record appears, the count rises, a quiet turn is revealed', async () => {
  await vscode.workspace.getConfiguration('snowy.turns').update('reveal', 'reveal', vscode.ConfigurationTarget.Global);
  const rec = record(fx.repoA, { session: SESSIONS.s1, turn: 3, start: fx.commits.c2, stop: fx.commits.c3, files: [{ path: 'src/a.ts', status: 'M', add: 1, del: 2, by: ['agent'] }], minutes: 30, changed: 'a.ts back to one constant' });
  writeRecord(fx.state, rec);
  await waitFor('the new record in the model', () => api.model.byId(rec.id));
  await waitFor('status 2 unreviewed', () => api.statusText() === '$(git-compare) 2 unreviewed');
  await waitFor('reveal event', () => events('reveal', rec.id).length === 1);
  assert.equal(events('changes', rec.id).length, 0, 'a quiet turn is revealed, not opened');
});

test('watcher: an oversized turn always opens', async () => {
  const rec = record(fx.repoA, { session: SESSIONS.s1, turn: 4, start: fx.commits.c0, stop: fx.commits.c3, files: [{ path: 'src/a.ts', status: 'M', add: 900, del: 2, by: ['agent'] }], level: 'warn', minutes: 40 });
  writeRecord(fx.state, rec);
  await waitFor('open event', () => events('changes', rec.id).length === 1);
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
});

test('the right window: a record in repo B never shows here', async () => {
  const rec = record(fx.repoB, { session: SESSIONS.s3, turn: 2, start: fx.commits.b0, stop: fx.commits.b1, files: [{ path: 'x.txt', status: 'M', add: 1, del: 1, by: ['agent'] }], minutes: 45 });
  writeRecord(fx.state, rec);
  await sleep(1000);
  api.model.rescan(true);
  assert.equal(api.model.byId(rec.id), undefined);
  assert.equal(api.statusText(), '$(git-compare) 3 unreviewed');
});

test('reveal request from snowy tree: claimed, opened, removed', async () => {
  const dir = core.requestsDir(fx.state);
  const id = '01TESTREQUEST0000000000001';
  const s2 = idOf(fx.files.s2t1);
  const req: core.RevealRequest = { v: 1, id, ts: new Date().toISOString(), kind: 'turn', agent: 'codex', session: SESSIONS.s2, turn: 1, repo: { key: fx.repoA.key, root: fx.repoA.root, worktree: fx.repoA.worktree }, record: fx.files.s2t1, from: 'snowy tree' };
  core.writeAtomic(path.join(dir, `${id}.json`), JSON.stringify(req) + '\n');
  await waitFor('request handled', () => events('request', s2).length === 1);
  await waitFor('turn opened', () => events('changes', s2).length >= 1);
  assert.equal(fs.existsSync(path.join(dir, `${id}.json`)), false);
  assert.deepEqual(fs.readdirSync(dir).filter((n) => n.includes(id)), [], 'claimed file removed');
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
});

test('reveal request for another window\'s worktree stays for that window', async () => {
  const dir = core.requestsDir(fx.state);
  const id = '01TESTREQUEST0000000000002';
  const req: core.RevealRequest = { v: 1, id, ts: new Date().toISOString(), kind: 'turn', agent: 'claude', session: SESSIONS.s3, turn: 1, repo: { key: fx.repoB.key, root: fx.repoB.root, worktree: fx.repoB.worktree }, record: fx.files.s3t1, from: 'snowy tree' };
  const file = path.join(dir, `${id}.json`);
  core.writeAtomic(file, JSON.stringify(req) + '\n');
  await sleep(1000);
  api.processRequests();
  assert.ok(fs.existsSync(file), 'not claimed by the window on repo A');
  fs.rmSync(file);
});

test('stale reveal requests are dropped', async () => {
  const dir = core.requestsDir(fx.state);
  const id = '01TESTREQUEST0000000000003';
  const old = new Date(Date.now() - 10 * 60_000).toISOString();
  const req: core.RevealRequest = { v: 1, id, ts: old, kind: 'turn', agent: 'codex', session: SESSIONS.s2, turn: 1, repo: { key: fx.repoA.key, root: fx.repoA.root, worktree: fx.repoA.worktree }, record: null, from: 'snowy tree' };
  core.writeAtomic(path.join(dir, `${id}.json`), JSON.stringify(req) + '\n');
  const before = events('request').length;
  await waitFor('stale request removed', () => !fs.existsSync(path.join(dir, `${id}.json`)) || (api.processRequests(), false));
  assert.equal(events('request').length, before);
});

test('status bar click opens the oldest unreviewed turn', async () => {
  const oldest = idOf(fx.files.s2t1);
  const before = events('changes', oldest).length;
  await vscode.commands.executeCommand('snowy.turns.openOldest');
  assert.equal(events('changes', oldest).length, before + 1);
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
});

test('mark all reviewed empties the count and the badges', async () => {
  await vscode.commands.executeCommand('snowy.turns.markAllReviewed');
  await waitFor('status hidden', () => api.statusText() === undefined);
  assert.equal(api.badge(path.join(fx.repoA.worktree, 'src/a.ts')), undefined);
  for (const f of [fx.files.s1t2, fx.files.s2t1]) assert.ok(recOf(f).reviewed);
  assert.equal(recOf(fx.files.s3t1).reviewed, null, 'repo B untouched');
});

test('reveal = off: a new turn neither reveals nor badges', async () => {
  await vscode.workspace.getConfiguration('snowy.turns').update('reveal', 'off', vscode.ConfigurationTarget.Global);
  const rec = record(fx.repoA, { session: SESSIONS.s1, turn: 5, start: fx.commits.c2, stop: fx.commits.c3, files: [{ path: 'src/a.ts', status: 'M', add: 1, del: 2, by: ['agent'] }], level: 'gate', minutes: 50 });
  writeRecord(fx.state, rec);
  await waitFor('the new record', () => api.model.byId(rec.id));
  await sleep(300);
  assert.equal(events('reveal', rec.id).length + events('changes', rec.id).length, 0);
  assert.equal(api.badge(path.join(fx.repoA.worktree, 'src/a.ts')), undefined);
  assert.equal(api.statusText(), '$(git-compare) 1 unreviewed', 'the count still shows');
  await vscode.workspace.getConfiguration('snowy.turns').update('reveal', undefined, vscode.ConfigurationTarget.Global);
});

test('snowy gc removed the folder: the next tick watches it again', async () => {
  const dir = core.turnsDir(fx.state, fx.repoA.key);
  const aside = `${dir}.aside`;
  fs.renameSync(dir, aside);
  api.tick();
  assert.ok(fs.existsSync(dir), 'folder re-created');
  const rec = record(fx.repoA, { session: SESSIONS.s1, turn: 6, start: fx.commits.c2, stop: fx.commits.c3, files: [{ path: 'src/a.ts', status: 'M', add: 1, del: 2, by: ['agent'] }], minutes: 55 });
  writeRecord(fx.state, rec);
  await waitFor('the record through the new watcher', () => api.model.byId(rec.id));
  fs.rmSync(dir, { recursive: true });
  fs.renameSync(aside, dir);
  api.tick();
});

export async function run(): Promise<void> {
  const failed: string[] = [];
  const only = Number(process.env.SNOWY_ELECTRON_ONLY) || tests.length;
  for (const t of tests.slice(0, only)) {
    try {
      await t.fn();
      console.log(`ok - ${t.name}`);
    } catch (e: any) {
      failed.push(t.name);
      console.log(`not ok - ${t.name}\n  ${String(e?.stack ?? e).split('\n').join('\n  ')}`);
      if (!api) break; // nothing else can run
    }
  }
  console.log(`# electron: ${Math.min(only, tests.length) - failed.length} pass, ${failed.length} fail`);
  if (failed.length) throw new Error(`${failed.length} electron test(s) failed: ${failed.join('; ')}`);
}
