// Slice 8d: the session tree in herdr's own Agents list. The token values and the drawn list for a
// fixture graph (golden), the order rules (radar's head first, activity order, forks under their
// parents, a pane that moved), the limits herdr sets, the fallback without herdr's list, and the
// sessions consumer against a fake herdr 0.9.5 socket: the view set once, set again after a herdr
// restart, released with the tokens at stop. Invented names; throwaway homes.
// SNOWY_UPDATE_GOLDEN=1 rewrites test/golden/sidebar/tree.txt.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, run, snapshot, tempDir } from './helpers.ts';
import { RADAR_PID, SIDEBAR_CONFIG, sideHome } from './sidebar-helpers.ts';
import { Feed, CL, CL_FORK, CX } from './tree-helpers.ts';
import { FakeHerdrList, T0, drawList, listFixture } from './sidetree-helpers.ts';
import { MAX_SUBS, fmtAge, parseAgentList, sidebarTokens } from '../src/slice8/sidetree.ts';
import { VIEW } from '../src/slice8/sideview.ts';
import { HerdrTokenClient, TOKEN_NAMES } from '../src/consumers/herdr-tokens.ts';
import type { Tokens } from '../src/consumers/herdr-tokens.ts';
import { sessionsConsumer } from '../src/consumers/sessions.ts';
import { recordFork } from '../src/consumers/sessions-backfill.ts';
import { resolvePaths } from '../src/core/paths.ts';
import type { Paths } from '../src/core/paths.ts';

const GOLD = path.join(ROOT, 'test', 'golden', 'sidebar', 'tree.txt');

/** the fixture through sidebarTokens, with radar's tokens merged in (one namespace per pane, as herdr has) */
function fixtureList(): { order: string[]; merged: (pane: string) => Record<string, string>; snowy: Map<string, Tokens> } {
  const f = listFixture();
  const agents = parseAgentList({ agents: f.agents.map((a) => ({ pane_id: a.pane, workspace_id: a.workspace, tab_id: a.tab, agent: a.agent, agent_status: 'idle', agent_session: a.session ? { value: a.session } : null, tokens: f.radar[a.pane] ?? {} })) })!;
  const snowy = sidebarTokens({ tree: f.tree, agents, nowMs: T0 });
  const ws = [...new Set(f.agents.map((a) => a.workspace))];
  const order = [...snowy.keys()].sort((a, b) => ws.indexOf(a.split(':')[0]) - ws.indexOf(b.split(':')[0]) || snowy.get(a)!.snowy_sort!.localeCompare(snowy.get(b)!.snowy_sort!));
  const merged = (pane: string): Record<string, string> => {
    const out: Record<string, string> = { ...(f.radar[pane] ?? {}) };
    for (const [k, v] of Object.entries(snowy.get(pane) ?? {})) if (v !== null) out[k] = v;
    return out;
  };
  return { order, merged, snowy };
}

test('the token values and the drawn Agents list match the golden file', () => {
  const { order, merged, snowy } = fixtureList();
  const lines = order.map((p) => `${p}\t${JSON.stringify(Object.fromEntries(Object.entries(snowy.get(p)!).filter(([, v]) => v !== null))).replace(/\u200b/g, '\\u200b')}`);
  const text = `# snowy's tokens, in the order herdr shows the panes\n${lines.join('\n')}\n\n# the Agents list as herdr draws it (snowy's tree layout around herdr-radar's cells)\n${drawList(order, merged)}`;
  if (process.env.SNOWY_UPDATE_GOLDEN === '1') fs.writeFileSync(GOLD, text);
  assert.equal(text, fs.readFileSync(GOLD, 'utf8'), 'golden sidebar/tree.txt (SNOWY_UPDATE_GOLDEN=1 rewrites it)');
});

test('the order: radar\'s head first, roots by radar\'s activity, forks under their parents, a moved pane found by its session', () => {
  const { order, snowy } = fixtureList();
  assert.deepEqual(order, ['w1:p1', 'w1:p9', 'w1:p3', 'w1:p6', 'w1:p4', 'w1:p5', 'w2:p1', 'w2:p2', 'w2:p3', 'w3:p1', 'w3:p2']);
  const t = (p: string): Tokens => snowy.get(p)!;
  assert.equal(t('w1:p9').snowy_kind, '◆', 'herdr lists the moved pane under a new id; its agent session id finds the session');
  assert.equal(t('w1:p3').snowy_tree, '\u200b    └─ ⑂', 'a fork under its parent');
  assert.equal(t('w1:p3').snowy_kind, '◆', 'its ⑂ is on the corner, not after the logo');
  assert.equal(t('w1:p6').snowy_tree, '\u200b       └─ ⑂', 'a fork of a fork, one level deeper');
  for (const p of ['w2:p2', 'w2:p3', 'w3:p1']) assert.equal(t(p).snowy_tree, null, `${p}: parent in another workspace, gone, or below radar's head: no corner`);
  for (const p of ['w2:p2', 'w2:p3', 'w3:p1']) assert.equal(t(p).snowy_kind, '⑂', `${p}: keeps ⑂`);
  assert.equal(t('w1:p5').snowy_kind, null, 'a pane snowy has no session for gets only its place');
  assert.equal(t('w1:p5').snowy_sort, '0005');
  assert.equal(t('w1:p5').snowy_gap, '\u200b', 'the gap goes on the pane shown last');
  assert.equal(t('w1:p9').snowy_gap, null, 'not on the pane radar put its gap on');
  assert.ok(!snowy.has('w1:p2') && !snowy.has('w1:p7'), 'no tokens for a pane herdr does not list, nor for an ended session');
});

test('child lines: subagents (at most 3, then +N more), the turn line\'s three states, the 2-hour cutoff, quiet sessions', () => {
  const { snowy } = fixtureList();
  const t = (p: string): Tokens => snowy.get(p)!;
  assert.deepEqual([t('w1:p9').snowy_sub1, t('w1:p9').snowy_sub2, t('w1:p9').snowy_sub3], ['\u200b  ├─ ⋯ web-fetch · 12s', '\u200b  ├─ ⋯ general-purpose · 2m', null], 'newest first; finished ones not shown');
  assert.deepEqual([t('w1:p9').snowy_turn, t('w1:p9').snowy_turn_state, t('w1:p9').snowy_unrev], ['\u200b  ├─ t47', 'working', '●12 unreviewed'], '├─ because a fork follows');
  assert.equal(t('w1:p9').snowy_busy, '⋯2');
  assert.deepEqual([t('w1:p4').snowy_sub1, t('w1:p4').snowy_sub3, t('w1:p4').snowy_sub_more], ['\u200b  ├─ ⋯ worker · 1m', '\u200b  ├─ ⋯ subagent · 3m', `\u200b  ├─ +${5 - MAX_SUBS} more`], 'the oldest two fold into +2 more; no type: "subagent"');
  assert.deepEqual([t('w1:p4').snowy_turn, t('w1:p4').snowy_turn_state], ['\u200b  └─ t3', 'needs you']);
  assert.deepEqual([t('w2:p1').snowy_sub1, t('w2:p1').snowy_turn, t('w2:p1').snowy_turn_state, t('w2:p1').snowy_unrev], [null, '\u200b  └─ t9', null, '●2 unreviewed'], 'a subagent silent for 2 hours is gone; unreviewed turns keep the turn line');
  for (const k of TOKEN_NAMES.filter((n) => n.startsWith('snowy_sub') || n.startsWith('snowy_turn'))) assert.equal(t('w1:p1')[k], null, `a quiet session has no ${k}`);
  assert.equal(t('w1:p6').snowy_turn, '\u200b        └─ t2', 'a last fork\'s lines carry no bar');
  assert.equal(t('w3:p2').snowy_sub1, '\u200b    ├─ ⋯ a-subagent-type-with-a-… · 5s', 'radar indents gamma one level deeper: so do the lines; long names are cut');
});

test('herdr\'s limits: 16 names a report, values of 80 characters or fewer, 32 tokens a pane with radar\'s', () => {
  assert.ok(TOKEN_NAMES.length <= 16);
  const { snowy, merged } = fixtureList();
  for (const [p, t] of snowy) {
    for (const v of Object.values(t)) if (v !== null) assert.ok(Array.from(v).length <= 80, `${p}: ${v}`);
    assert.ok(Object.keys(merged(p)).length <= 24, `${p}: ${Object.keys(merged(p)).length} tokens`);
  }
});

test('without herdr\'s list: the session panes alone, in tree order, forks not nested and keeping ⑂', () => {
  const f = listFixture();
  const m = sidebarTokens({ tree: f.tree, agents: null, nowMs: T0 });
  assert.ok(m.has('w1:p2') && !m.has('w1:p9'), 'the panes the hooks gave');
  for (const t of m.values()) assert.equal(t.snowy_tree, null);
  assert.equal(m.get('w1:p3')!.snowy_kind, '⑂');
  assert.ok([...m.values()].every((t) => t.snowy_gap === null));
  assert.equal(new Set([...m.values()].map((t) => t.snowy_sort)).size, m.size);
});

test('fmtAge and parseAgentList', () => {
  assert.deepEqual([0, 12_000, 59_999, 60_000, 125_000, 3599_000, 3600_000, 7300_000, -5].map(fmtAge), ['0s', '12s', '59s', '1m', '2m', '59m', '1h', '2h', '0s']);
  assert.equal(parseAgentList({ type: 'pane_list', panes: [] }), null);
  assert.deepEqual(parseAgentList({ agents: [{ pane_id: 'w1:p1', agent_status: 'idle', workspace_id: 'w1', tokens: { a: 'x', b: 3 } }, { pane_id: 'w1:p2' }, null] }), [{ pane: 'w1:p1', workspace: 'w1', session: null, tokens: { a: 'x' } }]);
});

// ---------- the consumer against a fake herdr ----------

const TREE_BLOCK = '# >>> snowy sidebar\n[ui.sidebar.agents]\nrows = [["$snowy_gap"]]\n# <<< snowy sidebar\n';

function homeWith(layout: string | null): Paths {
  const paths = resolvePaths({ SNOWY_HOME: tempDir('home-') });
  if (layout !== null) {
    const f = path.join(paths.home, '.config', 'herdr', 'config.toml');
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, `onboarding = false\n\n${layout}`);
  }
  return paths;
}

const AGENTS = [
  { pane: 'w2:p1', workspace: 'w2', tab: 'w2:t1', agent: 'claude' },
  { pane: 'w2:p3', workspace: 'w2', tab: 'w2:t2', agent: 'codex' },
  { pane: 'w2:p4', workspace: 'w2', tab: 'w2:t3', agent: 'claude' },
];

test('the consumer: tokens from herdr\'s list, the view set once, again after a herdr restart, released with the tokens at stop', async () => {
  const f = await FakeHerdrList.start(AGENTS);
  f.put('w2:p1', { group: 'alpha', logo: '✳' });
  f.put('w2:p4', { gap: '\u200b' });
  const paths = homeWith(TREE_BLOCK);
  const client = new HerdrTokenClient(f.sock, { timeoutMs: 2000, retryMs: 0 });
  const c = sessionsConsumer({ timers: false, herdr: client, claudeAgents: null, git: async () => '' });
  let nowMs = T0;
  await c.start!({ paths, now: () => new Date(nowMs), log: () => {} });
  try {
    const feed = new Feed();
    recordFork(paths.stateDir, { agent: 'claude', child: CL_FORK, parent: CL, turn: 1, ts: '2026-12-09T11:00:00.000Z' });
    for (const x of [
      ['claude', 'SessionStart', { session_id: CL, source: 'startup' }, { term: { herdr_pane: 'w2:p1' } }],
      ['claude', 'UserPromptSubmit', { session_id: CL, prompt: 'x' }],
      ['claude', 'SubagentStart', { session_id: CL, agent_id: 'aa01', agent_type: 'Explore' }],
      ['codex', 'SessionStart', { session_id: CX, source: 'startup' }, { term: { herdr_pane: 'w2:p3' } }],
      ['claude', 'SessionStart', { session_id: CL_FORK, source: 'fork' }, { term: { herdr_pane: 'w2:p4' } }],
    ] as Parameters<Feed['ev']>[]) for (const d of await feed.ev(...x)) await c.handle(d);
    nowMs = feed.t + 7_000;
    await c.syncTokens();
    assert.deepEqual(f.calls('agent.view.set'), [VIEW], 'set once, with a label (herdr uses the server order only with one)');
    assert.deepEqual(f.order(), ['w2:p1', 'w2:p4', 'w2:p3'], 'the fork right after its parent');
    assert.equal(f.tok('w2:p4').snowy_tree, '\u200b    └─ ⑂');
    assert.match(f.tok('w2:p1').snowy_sub1, /^\u200b  ├─ ⋯ Explore · [0-9]+s$/);
    assert.equal(f.tok('w2:p3').snowy_gap, '\u200b');
    assert.deepEqual(f.rejected, [], 'herdr took every report');
    await c.syncTokens();
    assert.equal(f.calls('agent.view.set').length, 1, 'not set again while herdr keeps it');
    // herdr restarts: tokens and the view are gone
    await f.restart();
    await c.syncTokens();
    assert.equal(f.calls('agent.view.set').length, 2, 'set again after a herdr restart');
    assert.deepEqual(f.order(), ['w2:p1', 'w2:p4', 'w2:p3']);
    assert.equal(f.tok('w2:p4').snowy_tree, '\u200b    └─ ⑂', 'tokens sent again too');
    await c.stop!();
    assert.equal(f.view, null, 'released at stop');
    assert.deepEqual(f.calls('agent.view.clear'), [{ source: 'snowy' }]);
    assert.deepEqual([...f.tokens.values()].flatMap((m) => [...m.keys()].filter((k) => k.startsWith('snowy_'))), [], 'snowy\'s tokens cleared');
  } finally {
    await c.stop!();
    await f.close();
  }
});

test('the consumer sets no view without snowy\'s tree layout, and its release leaves another source\'s view alone', async () => {
  const f = await FakeHerdrList.start(AGENTS);
  const client = new HerdrTokenClient(f.sock, { timeoutMs: 2000 });
  const c = sessionsConsumer({ timers: false, herdr: client, claudeAgents: null, git: async () => '' });
  await c.start!({ paths: homeWith('# >>> snowy sidebar\n[ui.sidebar.agents]\nrows = [["$snowy_kind"]]\n# <<< snowy sidebar\n'), now: () => new Date(T0), log: () => {} });
  try {
    const feed = new Feed();
    for (const d of await feed.ev('claude', 'SessionStart', { session_id: CL, source: 'startup' }, { term: { herdr_pane: 'w2:p1' } })) await c.handle(d);
    await c.syncTokens();
    assert.deepEqual(f.calls('agent.view.set'), [], 'a Slice 8c layout (no tree rows): radar keeps the order');
    assert.equal(f.tok('w2:p1').snowy_sort, '0000', 'the tokens still go');
    f.view = { source: 'plugin:hhdebb.herdr-radar', label: 'active', sort: [] };
    await c.stop!();
    assert.equal(f.view?.source, 'plugin:hhdebb.herdr-radar');
    assert.deepEqual(f.calls('agent.view.clear'), [], 'nothing to release');
  } finally {
    await c.stop!();
    await f.close();
  }
});

test('herdr-radar stopped or restarting (its group, gap and logo tokens gone): the same order, no gap, lines follow its titles', () => {
  const f = listFixture();
  const strip = (t: Record<string, string>): Record<string, string> => Object.fromEntries(Object.entries(t).filter(([k]) => !['group', 'group_stale', 'gap', 'logo'].includes(k)));
  const agents = parseAgentList({ agents: f.agents.map((a) => ({ pane_id: a.pane, workspace_id: a.workspace, agent_status: 'idle', agent_session: a.session ? { value: a.session } : null, tokens: strip(f.radar[a.pane] ?? {}) })) })!;
  const m = sidebarTokens({ tree: f.tree, agents, nowMs: T0 });
  const { snowy } = fixtureList();
  for (const [p, t] of snowy) assert.equal(m.get(p)!.snowy_sort, t.snowy_sort, `${p}: the same place`);
  assert.ok([...m.values()].every((t) => t.snowy_gap === null), 'no gap where herdr-radar draws none');
  assert.equal(m.get('w3:p2')!.snowy_sub1, '\u200b├─ ⋯ a-subagent-type-with-a-… · 5s', 'no logo: radar\'s titles sit at the margin, and the lines two columns in from them');
  const bare = sidebarTokens({ tree: f.tree, agents: agents.map((a) => ({ ...a, tokens: {} })), nowMs: T0 });
  assert.equal(bare.get('w3:p2')!.snowy_sub1, '\u200b  ├─ ⋯ a-subagent-type-with-a-… · 5s', 'no radar tokens at all: the default column');
});

test('switch sidebar on, then off, through the real client against the fake herdr socket: the view set, then released; another source\'s view left alone', async () => {
  const f = await FakeHerdrList.start(AGENTS);
  try {
    const h = sideHome();
    const opts = (): any => ({ env: h.env, herdrCaller: new HerdrTokenClient(f.sock, { timeoutMs: 2000 }), sidebar: { check: () => ({ ok: true, out: 'config: ok' }), alive: (pid: number) => pid === RADAR_PID } });
    f.view = { source: 'plugin:hhdebb.herdr-radar', label: 'active', sort: [] };
    const on = await run(h.home, ['switch', 'sidebar', 'on'], opts());
    assert.equal(on.code, 0, on.err);
    assert.deepEqual(f.view, { source: 'snowy', label: 'tree', sort: VIEW.sort }, 'snowy\'s view replaces herdr-radar\'s (the last set wins)');
    assert.deepEqual(f.got.map((m) => m.method), ['server.reload_config', 'agent.view.set']);
    const before = snapshot(h.home);
    const dry = await run(h.home, ['switch', 'sidebar', 'off', '--dry-run'], opts());
    assert.equal(dry.code, 0, dry.err);
    assert.match(dry.out, /would release snowy's order/);
    assert.deepEqual(snapshot(h.home), before, 'off --dry-run writes nothing');
    assert.equal(f.got.length, 2, 'and asks herdr nothing');
    const off = await run(h.home, ['switch', 'sidebar', 'off'], opts());
    assert.equal(off.code, 0, off.err);
    assert.equal(f.view, null, 'released on off');
    assert.equal(fs.readFileSync(h.conf, 'utf8'), SIDEBAR_CONFIG);
    assert.equal(fs.existsSync(h.flag), false);
    // herdr-radar set its order again in the meantime: a second release leaves it
    f.view = { source: 'plugin:hhdebb.herdr-radar', label: 'active', sort: [] };
    const u = await run(h.home, ['uninstall'], opts());
    assert.equal(u.code, 0, u.err);
    assert.equal(f.view?.source, 'plugin:hhdebb.herdr-radar');
  } finally {
    await f.close();
  }
});
