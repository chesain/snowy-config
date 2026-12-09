// Slice 8: `snowy tree` rendering and interaction. Golden frames (test/golden/tree/) of the graph
// and tree views at 44 and 66 columns, plain, color and monochrome; folding, the `!` filter,
// search, subagents hidden, with and without turn records; the TreeApp keys (Enter focuses a
// pane or opens a turn's diff, r reviews); and the CLI (--once, --json, --summary, review).
// SNOWY_UPDATE_GOLDEN=1 rewrites the golden files.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { FIX, envFor, run, tempDir } from './helpers.ts';
import { HOME, ROOT_REPO, WT, mockupSnapshot, writeTurnRecords } from './tree-helpers.ts';
import { newView, plainText, render, summaryLine } from '../src/tree/render.ts';
import type { ViewState } from '../src/tree/render.ts';
import { paint, pickMode } from '../src/tree/paint.ts';
import { TreeApp } from '../src/tree/tui.ts';
import type { Runners } from '../src/tree/actions.ts';
import { focusSession, liveWindows, requestsDir, resumeCommand, turnToReview, windowsDir } from '../src/tree/actions.ts';
import { clip, width } from '../src/tree/text.ts';
import { resolvePaths } from '../src/core/paths.ts';
import { sessionFile, reposFile } from '../src/tree/state.ts';
import { paneFromEnv } from '../src/tree/command.ts';
import { LANE_CAP, planLanes } from '../src/tree/render.ts';
import { nest } from '../src/tree/state.ts';
import { ORBIT, ORBIT_WT, capSnapshot, crowdSnapshot } from './tree-helpers.ts';

const GOLD = path.join(FIX, '..', 'golden', 'tree');
const visible = (s: string): string => s.replaceAll('\x1b', '␛');

function golden(name: string, text: string): void {
  const file = path.join(GOLD, name);
  if (process.env.SNOWY_UPDATE_GOLDEN === '1') {
    fs.mkdirSync(GOLD, { recursive: true });
    fs.writeFileSync(file, text);
  }
  assert.equal(text, fs.readFileSync(file, 'utf8'), `golden ${name} (SNOWY_UPDATE_GOLDEN=1 rewrites it)`);
}

const frame = (v: ViewState, w: number, withTurns = true): string => plainText(render(mockupSnapshot(withTurns), v, { width: w, home: HOME })).join('\n') + '\n';
const view = (kind: 'graph' | 'tree', mod: (v: ViewState) => void = () => {}): ViewState => {
  const v = newView(kind);
  mod(v);
  return v;
};

test('graph view at 66 and 44 columns matches the mockup layout (golden)', () => {
  const g66 = frame(view('graph'), 66);
  golden('graph-66.txt', g66);
  golden('graph-44.txt', frame(view('graph'), 44));
  const lines = g66.split('\n');
  // the mockup's shape: header, band, head row with status/turn/±, subagent ticks, fork lane, join, fold
  assert.match(lines[0], /^snowy · ~\/code\/Atlas · 5 sessions · 1 needs you/);
  assert.equal(lines[2], '⎇ feat/turn-review · worktree · ↑3 · 2 to review');
  assert.match(lines[3], /^◆ {9}claude  wire Stop hook {8}● working {4}t7 {3}—$/);
  assert.match(lines[4], /^├╴↳ {7}Explore +✓ done$/);
  assert.match(lines[5], /^├╴↳ {7}test-runner +● running$/);
  assert.ok(lines.some((l) => /^●┄┄┄╯ {5}forked here +t5 {3}\+3 −1$/.test(l)), 'the fork joins its parent at t5 with a dotted connector');
  assert.ok(lines.some((l) => /^│ {3}◆ {5}⑂ fork  try sqlite +○ idle +t2 {3}\+5 −0 +✓$/.test(l)));
  assert.ok(lines.some((l) => /^│ {5}◇ {3}codex  second-opinion review  ▲ needs you  t1 {3}—$/.test(l)));
  assert.ok(lines.some((l) => /^○ +t1–t4 folded ✓$/.test(l)));
  assert.ok(lines.every((l) => width(l) <= 66));
  // folded bands: other worktrees and main, rolled up
  assert.ok(lines.some((l) => /^⎇ fix\/statusline · worktree +▸ 1 session  ✓ done$/.test(l)));
  assert.ok(lines.some((l) => /^⎇ main · ↓2 +▸ 1 session  ○ idle$/.test(l)));
  // 44 columns drop the turn and ± columns
  const g44 = frame(view('graph'), 44).split('\n');
  assert.ok(g44.every((l) => width(l) <= 44));
  assert.ok(!g44.some((l) => /\+42|t7/.test(l)));
});

test('tree view at 44 and 66 columns (golden): glyphs, connectors, fork vs subagent', () => {
  const t44 = frame(view('tree'), 44);
  golden('tree-44.txt', t44);
  golden('tree-66.txt', frame(view('tree'), 66));
  const lines = t44.split('\n');
  assert.match(lines[0], /^snowy · 5 sessions · 1 needs you +\[!\] \[\/\]$/);
  assert.match(lines[1], /^Atlas +main ↓2$/);
  assert.ok(lines.includes('├─⎇ feat/turn-review [wt] ↑3 ●2'));
  assert.ok(lines.includes('│  ├─◆ claude  wire Stop hook'));
  assert.ok(lines.some((l) => /^│  │    ● working · t7 · 2 unreviewed/.test(l)));
  // a fork: ⑂, dotted connector; a subagent: ↳, solid connector, one level deeper
  assert.ok(lines.some((l) => /^│  │  ├┄⑂ fork  try sqlite +○ idle t2$/.test(l)));
  assert.ok(lines.some((l) => /^│  │  ├─↳ Explore +✓ done$/.test(l)));
  assert.ok(lines.some((l) => /^│  │  └─↳ test-runner +● running$/.test(l)));
  assert.ok(!lines.some((l) => /Plan/.test(l)), 'an older turn\'s finished subagent is folded');
  assert.ok(lines.includes('│  └─◇ codex  second-opinion review'));
  assert.ok(lines.includes('│       ▲ NEEDS YOU · t1'));
  assert.ok(lines.some((l) => /^   └─◆ claude +✓ done t4$/.test(l)));
  // the status column is fixed: col 32 at 44 columns
  for (const l of lines.filter((x) => /[✓○●] (done|idle|running)( t\d)?$/.test(x) && !x.includes('·'))) assert.equal(width(l.slice(0, l.search(/[✓○●] (done|idle|running)/))), 32, l);
});

test('color and monochrome: palette, weights, forks bright, subagents dim italic (golden)', () => {
  const rows = render(mockupSnapshot(), newView('tree'), { width: 44, home: HOME });
  const color = paint(rows, 'color');
  const mono = paint(rows, 'mono');
  golden('tree-44.color.txt', visible(color.join('\n')) + '\n');
  golden('tree-44.mono.txt', visible(mono.join('\n')) + '\n');
  golden('graph-66.color.txt', visible(paint(render(mockupSnapshot(), newView('graph'), { width: 66, home: HOME }), 'color').join('\n')) + '\n');
  const line = (arr: string[], re: RegExp): string => arr[rows.findIndex((r) => re.test(r.spans.map((s) => s.text).join('')))];
  // fork: magenta and bold in color, bold in mono (same weight as a session)
  assert.match(line(color, /⑂ fork/), /\x1b\[0;1;38;2;255;143;216m├┄⑂ fork/);
  assert.match(line(mono, /⑂ fork/), /\x1b\[0;1m├┄⑂ fork/);
  // subagent: dim + italic in both
  assert.match(line(color, /↳ Explore/), /\x1b\[0;2;3;38;2;\d+;\d+;\d+m↳ Explore/);
  assert.match(line(mono, /↳ Explore/), /\x1b\[0;2;3m↳ Explore/);
  // needs you: red bold / bold; Claude orange; Codex teal
  assert.match(line(color, /NEEDS YOU/), /\x1b\[0;1;38;2;255;165;169m▲ NEEDS YOU/);
  assert.match(line(color, /◆ claude  wire/), /\x1b\[0;1;38;2;255;182;139m◆ /);
  assert.match(line(color, /◇ codex/), /\x1b\[0;1;38;2;119;227;202m◇ /);
  assert.ok(mono.every((l) => !/38;2;/.test(l)), 'mono has no colors');
  // plain is the text only; mode selection
  assert.deepEqual(paint(rows, 'plain'), plainText(rows));
  assert.equal(pickMode({}, true, {}), 'color');
  assert.equal(pickMode({ NO_COLOR: '1' }, true, {}), 'mono');
  assert.equal(pickMode({ TERM: 'dumb' }, true, {}), 'mono');
  assert.equal(pickMode({}, false, {}), 'plain');
  assert.equal(pickMode({}, false, { color: true }), 'color');
  assert.equal(pickMode({}, true, { noColor: true }), 'mono');
});

test('the ! filter, search, folding, subagents hidden, and no turn records (golden)', () => {
  const needs = frame(view('tree', (v) => (v.needs = true)), 44);
  golden('tree-44.needs.txt', needs);
  assert.ok(needs.includes('NEEDS YOU'));
  assert.ok(!needs.includes('try sqlite'), 'idle sessions are filtered out');
  assert.ok(needs.includes('✓ done t4'), 'done (unseen) counts as needs-me');
  assert.match(needs.split('\n')[0], /\[!\]/);
  const g = frame(view('graph', (v) => (v.needs = true)), 66);
  assert.ok(g.includes('▲ needs you') && !g.includes('○ idle'));
  // search keeps matching sessions and their parents
  const q = frame(view('tree', (v) => (v.query = 'sqlite')), 44);
  assert.ok(q.includes('try sqlite') && q.includes('wire Stop hook') && !q.includes('codex'));
  assert.match(q.split('\n')[0], /\/sqlite/);
  // folding
  const folded = frame(view('tree', (v) => v.collapsed.add(WT)), 44);
  assert.ok(folded.includes('├─⎇ feat/turn-review [wt] ↑3 ●2 ▸ 3') && !folded.includes('wire Stop hook'));
  const unfolded = frame(view('graph', (v) => v.expanded.add('claude:c1#turns')), 66);
  golden('graph-66.unfolded.txt', unfolded);
  assert.ok(!unfolded.includes('folded') && /t4 {3}\+1 −1 +✓/.test(unfolded));
  assert.ok(unfolded.includes('Plan'), 'unfolding shows older turns with their subagents');
  const bandOpen = frame(view('graph', (v) => v.expanded.add(ROOT_REPO)), 66);
  assert.ok(/⎇ main · ↓2\n◆ +claude +○ idle +t3/.test(bandOpen));
  // s hides subagents
  const noSubs = frame(view('tree', (v) => (v.subagents = false)), 44);
  assert.ok(!noSubs.includes('↳'));
  // without Slice 5: no turn nodes, no ± column, lanes still show sessions, status and subagents
  const bare = frame(view('graph'), 66, false);
  golden('graph-66.no-turns.txt', bare);
  assert.ok(!/[●○] {20,}t\d/.test(bare) && !bare.includes('folded') && !bare.includes('—'));
  assert.ok(bare.includes('● working') && bare.includes('↳') && bare.includes('┄╯'));
  golden('tree-44.no-turns.txt', frame(view('tree'), 44, false));
  // empty
  assert.match(plainText(render({ ...mockupSnapshot(), sessions: {}, repos: [], loose: [] }, newView('tree'), { width: 44 })).join('\n'), /no sessions yet/);
  assert.equal(summaryLine(mockupSnapshot()), '1 needs you · 1 working · 1 done · 2 to review');
  assert.equal(clip('wide 漢字 title', 9), 'wide 漢…');
});

// ---------- interaction ----------

function app(kind: 'graph' | 'tree', runners: Partial<Runners> = {}, env: NodeJS.ProcessEnv = {}): { a: TreeApp; home: string; calls: string[][] } {
  const home = tempDir('home-');
  const paths = resolvePaths({ SNOWY_HOME: home });
  const calls: string[][] = [];
  const rec = (name: string) => (args: string[]): string => {
    calls.push([name, ...args]);
    return '';
  };
  const a = new TreeApp(kind, { paths, runners: { herdr: rec('herdr'), tmux: rec('tmux'), code: rec('code'), ...runners }, env, now: () => new Date('2026-12-08T12:00:00.000Z'), home: HOME });
  a.setTree(mockupSnapshot(), 'daemon', null);
  a.rows(66);
  return { a, home, calls };
}

const selText = (a: TreeApp, w = 66): string => {
  const rows = a.rows(w);
  return rows[a.selectedIndex()].spans.map((s) => s.text).join('');
};

test('keys: move, g/t, !, /, s, fold with ← →, q', () => {
  const { a } = app('graph');
  assert.match(selText(a), /^⎇ feat\/turn-review/);
  a.key('down', undefined);
  assert.match(selText(a), /claude  wire Stop hook/);
  a.key('t', 't');
  assert.equal(a.v.view, 'tree');
  a.rows(44);
  a.key(undefined, '!');
  assert.equal(a.v.needs, true);
  a.key(undefined, '!');
  a.key(undefined, '/');
  for (const ch of 'sql') a.key(ch, ch);
  assert.equal(a.v.query, 'sql');
  a.key('backspace', undefined);
  assert.equal(a.v.query, 'sq');
  a.key('return', '\r');
  assert.equal(a.v.searching, false);
  a.key('escape', undefined);
  assert.equal(a.v.query, '');
  a.key('s', 's');
  assert.equal(a.v.subagents, false);
  a.key('s', 's');
  // fold the selected band in the tree view, then unfold it
  a.sel = WT;
  a.rows(44);
  a.key('left', undefined);
  assert.ok(a.v.collapsed.has(WT));
  a.key('right', undefined);
  assert.ok(!a.v.collapsed.has(WT));
  // graph: → on a session unfolds its older turns
  a.key('g', 'g');
  a.sel = 'claude:c1';
  a.rows(66);
  a.key('right', undefined);
  assert.ok(a.v.expanded.has('claude:c1#turns'));
  assert.equal(a.key('q', 'q'), 'quit');
  assert.equal(a.key('c', 'c', { ctrl: true }), 'quit');
  // the frame keeps the header, scrolls to the selection, and ends with the key hints
  const f = a.frame(66, 8, 'plain');
  assert.equal(f.length, 8);
  assert.match(f[0], /^snowy/);
  assert.match(f[7], /q quit/);
  assert.ok(f.slice(1, 7).some((l) => l.startsWith('> ')), 'the selected row is visible');
});

test('Enter on a session focuses its herdr pane (and leaves the popup); tmux; else the resume command', () => {
  const { a, calls } = app('tree');
  a.rows(44);
  a.sel = 'claude:c1';
  a.rows(44);
  assert.equal(a.key('return', '\r'), 'quit');
  assert.deepEqual(calls, [['herdr', 'agent', 'focus', 'w2:p1']]);
  // in the herdr side pane it stays open
  const side = app('tree');
  side.a.opts.exitOnFocus = false;
  side.a.sel = 'codex:x1';
  side.a.rows(44);
  assert.equal(side.a.key('return', '\r'), undefined);
  assert.deepEqual(side.calls, [['herdr', 'agent', 'focus', 'w2:p3']]);
  assert.match(side.a.message, /focused herdr pane w2:p3/);
  // tmux, when there is no herdr pane
  const s = { ...mockupSnapshot().sessions['claude:c2'], terminal: { herdr_pane: null, tmux_pane: '%7', tty: null } };
  const tm: string[][] = [];
  assert.equal(focusSession(s, { herdr: null, tmux: (x) => (tm.push(x), ''), code: null }).ok, true);
  assert.deepEqual(tm, [['select-window', '-t', '%7'], ['select-pane', '-t', '%7']]);
  // nowhere to go: print how to resume
  const r = focusSession({ ...s, terminal: { herdr_pane: null, tmux_pane: null, tty: null } }, { herdr: null, tmux: null, code: null });
  assert.equal(r.ok, false);
  assert.equal(resumeCommand(s), `cd ${WT.replace('turn-review', 'statusline')} && claude --resume c2`);
  assert.match(r.message, /resume with: cd .* && claude --resume c2/);
  assert.match(resumeCommand({ ...s, agent: 'codex' }), /codex resume c2$/);
  // herdr fails: fall back to the resume command
  const bad = focusSession(mockupSnapshot().sessions['claude:c1'], { herdr: () => { throw Object.assign(new Error('x'), { stderr: 'no such pane' }); }, tmux: null, code: null });
  assert.match(bad.message, /herdr could not focus w2:p1 \(no such pane\)/);
});

test('Enter on a turn and r write a VS Code reveal request; `code` runs only when no live window covers the repo', () => {
  const { a, home, calls } = app('graph');
  const paths = resolvePaths({ SNOWY_HOME: home });
  a.sel = 'claude:c1#6';
  a.rows(66);
  assert.match(selText(a), /t6/);
  a.key('return', '\r');
  const reqs = (): any[] => (fs.existsSync(requestsDir(paths)) ? fs.readdirSync(requestsDir(paths)).map((f) => JSON.parse(fs.readFileSync(path.join(requestsDir(paths), f), 'utf8'))) : []);
  assert.equal(reqs().length, 1);
  const r0 = reqs()[0];
  assert.deepEqual({ v: r0.v, kind: r0.kind, agent: r0.agent, session: r0.session, turn: r0.turn, repo: r0.repo, from: r0.from }, { v: 1, kind: 'turn', agent: 'claude', session: 'c1', turn: 6, repo: { key: 'a1b2c3d4e5f6', root: ROOT_REPO, worktree: WT }, from: 'snowy tree' });
  assert.match(r0.record, /x-6\.json$/);
  assert.deepEqual(calls, [['code', WT]]);
  // a live window on the main checkout does not cover the linked worktree: `code` runs
  fs.mkdirSync(windowsDir(paths), { recursive: true });
  fs.writeFileSync(path.join(windowsDir(paths), 'w1.json'), JSON.stringify({ v: 1, pid: process.pid, repos: [ROOT_REPO], ts: new Date().toISOString() }));
  assert.equal(liveWindows(paths, Date.now()).length, 1);
  a.sel = 'claude:c1';
  a.rows(66);
  a.key('r', 'r');
  assert.deepEqual(calls, [['code', WT], ['code', WT]], 'a main-checkout window does not take a linked worktree');
  // a live window heartbeat with the worktree itself: no `code`
  fs.writeFileSync(path.join(windowsDir(paths), 'w1.json'), JSON.stringify({ v: 1, pid: process.pid, repos: [WT], ts: new Date().toISOString() }));
  a.key('r', 'r');
  assert.equal(calls.length, 2, 'VS Code already has the worktree');
  assert.equal(reqs().length, 3);
  assert.ok(reqs().some((x) => x.turn === 6), 'r picks the newest unreviewed changed turn');
  assert.match(a.message, /asked VS Code to open t6/);
  // a stale heartbeat does not count
  const old = new Date(Date.now() - 5 * 60_000);
  fs.writeFileSync(path.join(windowsDir(paths), 'w1.json'), JSON.stringify({ repos: [WT] }));
  fs.utimesSync(path.join(windowsDir(paths), 'w1.json'), old, old);
  assert.equal(liveWindows(paths, Date.now()).length, 0);
  assert.deepEqual(turnToReview({ ...mockupSnapshot().sessions['claude:c2'] }), { n: 4, record: null });
});

// ---------- the CLI ----------

function stateHome(): { home: string; env: NodeJS.ProcessEnv } {
  const home = tempDir('home-');
  const env = envFor(home);
  const paths = resolvePaths(env);
  const t = mockupSnapshot();
  writeTurnRecords(paths.stateDir, t);
  for (const s of Object.values(t.sessions)) {
    const { turn_list: _x, ...keep } = s;
    fs.mkdirSync(path.dirname(sessionFile(paths.stateDir, s)), { recursive: true });
    fs.writeFileSync(sessionFile(paths.stateDir, s), JSON.stringify({ ...keep, unreviewed: 0 }));
  }
  fs.writeFileSync(reposFile(paths.stateDir), JSON.stringify({ v: 1, repos: [{ key: 'a1b2c3d4e5f6', name: 'Atlas', root: ROOT_REPO }], branches: [{ worktree: WT, repoKey: 'a1b2c3d4e5f6', name: 'feat/turn-review', linked: true, ahead: 3, behind: 0, base: 'main', dirty: 0, refreshed: 0 }, { worktree: ROOT_REPO, repoKey: 'a1b2c3d4e5f6', name: 'main', linked: false, ahead: 0, behind: 2, base: 'origin/main', dirty: 0, refreshed: 0 }] }));
  return { home, env };
}

test('CLI: tree --once, --compact, --width, --json, --summary from the state files (daemon down)', async () => {
  const { home, env } = stateHome();
  const once = await run(home, ['tree', '--once', '--compact', '--width', '44'], { env });
  assert.equal(once.code, 0, once.err);
  const want = frame(view('tree'), 44).replace(/\/Users\/dev/g, home);
  assert.equal(once.out, want.replace(/Atlas +main ↓2/, (m) => m));
  const g = await run(home, ['tree', '--once', '--width', '66'], { env });
  assert.match(g.out, /◆ {9}claude  wire Stop hook {8}● working {4}t7/);
  assert.match(g.out, /t1–t4 folded ✓/, 'turn records come from the state folder');
  const color = await run(home, ['tree', '--once', '--compact', '--width', '44', '--color'], { env });
  assert.match(color.out, /\x1b\[0;1;38;2;255;143;216m/);
  const j = await run(home, ['tree', '--json'], { env });
  const t = JSON.parse(j.out);
  assert.equal(t.source, 'state-files');
  assert.equal(t.sessions['claude:c1'].unreviewed, 2);
  const sum = await run(home, ['tree', '--summary'], { env });
  assert.equal(sum.out, '1 needs you · 1 working · 1 done · 2 to review\n');
  assert.equal((await run(home, ['tree', '--width', '5', '--once'], { env })).code, 2);
  assert.equal((await run(home, ['tree', 'nope'], { env })).code, 2);
  assert.equal((await run(home, ['tree', '--dry-run'], { env })).code, 2);
});

test('CLI: tree review opens the latest turn of a herdr pane\'s session', async () => {
  const { home, env } = stateHome();
  const calls: string[][] = [];
  const r = await run(home, ['tree', 'review', '--pane', 'w2:p1'], { env, code: (a) => (calls.push(a), '') });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /opening VS Code on turn-review for t6/);
  assert.deepEqual(calls, [[WT]]);
  const viaCtx = await run(home, ['tree', 'review'], { env: { ...env, HERDR_PLUGIN_CONTEXT_JSON: JSON.stringify({ focused_pane_id: 'w9:p9' }) }, code: () => '' });
  assert.equal(viaCtx.code, 1);
  assert.match(viaCtx.err, /no live session is bound to herdr pane w9:p9/);
  assert.equal((await run(home, ['tree', 'review'], { env })).code, 2);
  assert.equal(paneFromEnv({ HERDR_PANE_ID: 'w1:p1' }), 'w1:p1');
  assert.equal(paneFromEnv({ HERDR_PANE_ID: 'w1:p1', HERDR_PLUGIN_CONTEXT_JSON: '{"focused_pane_id":"w3:p2"}' }), 'w3:p2');
  // in a trial home without an injected runner, `code` never runs: the request is still written
  const r2 = await run(home, ['tree', 'review', '--pane', 'w2:p1'], { env });
  assert.match(r2.out, /reveal request written for t6; no VS Code window has this repo/);
});

// ---------- crowded bands: fold rows and the lane cap ----------

const crowdFrame = (snap: () => any, v: ViewState, w: number): string => plainText(render(snap(), v, { width: w, home: HOME })).join('\n') + '\n';
/** Column of the first agent glyph in a row (where a session's lane sits), or -1. */
const glyphCol = (l: string): number => {
  const i = l.search(/[◆◇◈]/);
  return i < 0 ? -1 : width(l.slice(0, i));
};

test('graph: a band with many idle sessions draws one fold row, not a lane each (golden)', () => {
  const g66 = crowdFrame(crowdSnapshot, view('graph'), 66);
  golden('graph-66.crowd.txt', g66);
  golden('graph-44.crowd.txt', crowdFrame(crowdSnapshot, view('graph'), 44));
  const lines = g66.split('\n');
  assert.match(lines[0], /^snowy · ~\/code\/Orbit · 19 sessions · 2 needs you/, 'the header still counts every session');
  assert.deepEqual(lines.slice(2, 5), ['⎇ main · ↑9', '◆         claude  tune the cache        ● working    t4', '▸ 13 idle sessions']);
  // (no repo) is a band like any other: lanes for the blocked background sessions, the idle ones folded
  const loose = lines.indexOf('(no repo)');
  assert.ok(loose > 0);
  assert.deepEqual(lines.slice(loose + 1, loose + 4).map((l) => l.trim().replace(/ +/g, ' ')), ['◆ claude weekly digest ▲ needs you', '◆ claude nightly report ▲ needs you', '▸ 3 idle sessions']);
  // no staircase: every head row sits within the lane cap's columns
  const heads = lines.filter((l) => glyphCol(l) >= 0);
  assert.ok(heads.every((l) => glyphCol(l) <= 2 + 2 * (LANE_CAP - 1)), heads.join('\n'));
  assert.ok(lines.every((l) => width(l) <= 66));
  // ! hides the idle fold rows
  const needs = crowdFrame(crowdSnapshot, view('graph', (v) => (v.needs = true)), 66);
  assert.ok(!needs.includes('▸') && !needs.includes('idle') && needs.includes('nightly report'));
  // the tree view is unchanged: every session on its own row
  const tree = crowdFrame(crowdSnapshot, view('tree'), 44);
  golden('tree-44.crowd.txt', tree);
  for (let i = 1; i <= 13; i++) assert.ok(tree.includes(`scratch ${String(i).padStart(2, '0')}`));
});

test('graph: → unfolds the fold row into sessions stacked at column 0; ← folds it back', () => {
  const id = `quiet:${ORBIT}`;
  const open = crowdFrame(crowdSnapshot, view('graph', (v) => v.expanded.add(id)), 66);
  golden('graph-66.crowd.unfolded.txt', open);
  const lines = open.split('\n');
  const at = lines.indexOf('▾ 13 idle sessions');
  assert.ok(at > 0);
  const listed = lines.slice(at + 1, at + 14);
  assert.ok(listed.every((l) => glyphCol(l) === 0 && /^[◆◇] {9}(claude|codex)  scratch \d\d/.test(l)), listed.join('\n'));
  // keys: Enter and → unfold, ← on an unfolded row folds back to the fold row, Enter on it focuses
  const home = tempDir('home-');
  const a = new TreeApp('graph', { paths: resolvePaths({ SNOWY_HOME: home }), runners: { herdr: null, tmux: null, code: null }, now: () => new Date('2026-12-08T12:00:00.000Z'), home: HOME });
  a.setTree(crowdSnapshot(), 'daemon', null);
  a.rows(66);
  a.sel = id;
  a.rows(66);
  assert.equal(selText(a), '▸ 13 idle sessions');
  a.key('return', '\r');
  assert.ok(a.v.expanded.has(id));
  a.key('return', '\r');
  assert.ok(!a.v.expanded.has(id), 'Enter toggles');
  a.key('right', undefined);
  assert.ok(a.v.expanded.has(id));
  a.rows(66);
  a.key('down', undefined);
  assert.match(selText(a), /scratch 01/);
  a.key('return', '\r');
  assert.match(a.message, /resume with: cd \/Users\/dev\/code\/Orbit && claude --resume i1/);
  a.key('left', undefined);
  assert.ok(!a.v.expanded.has(id));
  assert.equal(a.sel, id, 'the fold row is selected again');
});

test('graph: the lane cap keeps the most urgent sessions as lanes and folds the rest (golden)', () => {
  const g66 = crowdFrame(capSnapshot, view('graph'), 66);
  golden('graph-66.lane-cap.txt', g66);
  golden('graph-66.lane-cap.unfolded.txt', crowdFrame(capSnapshot, view('graph', (v) => v.expanded.add(`quiet:${ORBIT_WT}`)), 66));
  const lines = g66.split('\n');
  const heads = lines.filter((l) => glyphCol(l) >= 0);
  assert.equal(heads.length, LANE_CAP);
  // needs you, error and the two working sessions; the fork stands alone (its idle parent folded)
  assert.deepEqual(heads.map((l) => l.match(/(needs you|error|working)/)?.[1]).sort(), ['error', 'needs you', 'working', 'working']);
  assert.ok(heads.some((l) => /⑂ fork  spike, take two/.test(l)) && !g66.includes('forked here'));
  assert.deepEqual(heads.map(glyphCol).sort((x, y) => x - y), [0, 4, 6, 8]);
  assert.ok(lines.some((l) => /^▸ 5 more sessions +✓ done$/.test(l)), 'the fold row shows the most urgent folded status');
  // with room, a fork's idle parent gets a lane so the fork can join it; two idle sessions fold
  const t = capSnapshot();
  for (const k of ['claude:n1', 'codex:e1', 'claude:w1', 'claude:d1', 'claude:r1']) delete t.sessions[k];
  t.repos[0].branches[0].sessions = t.repos[0].branches[0].sessions.filter((k) => t.sessions[k]);
  const plan = planLanes(nest(t).repos[0].branches[0].sessions);
  assert.deepEqual(plan.lanes.map((l) => [l.s.id, l.col, l.parentLane?.s.id ?? null]), [['p1', 0, null], ['pf', 4, 'p1']]);
  assert.deepEqual(plan.folded.map((s) => s.id), ['q1', 'q2']);
  const small = plainText(render(t, newView('graph'), { width: 66 })).join('\n');
  assert.ok(small.includes('forked here') && small.includes('▸ 2 idle sessions'));
  // a lone idle session keeps its lane: a fold row would save nothing
  assert.equal(planLanes(nest(mockupSnapshot()).repos[0].main!.sessions).folded.length, 0);
});

test('graph: with ! on and only (no repo) sessions matching, one blank row separates the header', () => {
  const v = newView('graph');
  v.needs = true;
  const rows = plainText(render(crowdSnapshot(), v, { width: 66, home: HOME }));
  assert.equal(rows[1].trim(), '');
  assert.equal(rows[2].trim(), '(no repo)');
});
