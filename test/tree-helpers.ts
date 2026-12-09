// Fixtures for the Slice 8 tests: native hook payloads run through the real normalizer, a
// mockup-shaped tree snapshot (docs/04), turn records, and a synthetic herdr config.toml shaped
// like a real hand-tuned one (radar-style managed blocks, a palette, an agent-board popup key and
// tab-bar poller). Every value is invented.
import fs from 'node:fs';
import path from 'node:path';
import type { Agent, Delivered, Term } from '../src/pipeline/event.ts';
import { Normalizer } from '../src/pipeline/normalize.ts';
import type { Repo } from '../src/pipeline/event.ts';
import type { SessionNode, TreeSnapshot, TurnInfo } from '../src/tree/model.ts';
import { buildSnapshot } from '../src/consumers/sessions-graph.ts';
import type { BranchMeta } from '../src/consumers/sessions-graph.ts';

export const ROOT_REPO = '/Users/dev/code/Atlas';
export const WT = '/Users/dev/code/Atlas-wt/turn-review';
export const WT2 = '/Users/dev/code/Atlas-wt/statusline';
export const HOME = '/Users/dev';

/** cwd → repo, like `git rev-parse` would answer for the fixture paths. */
export async function fixtureRepo(cwd: string): Promise<Repo | null> {
  const tree = [WT, WT2, ROOT_REPO].find((w) => cwd === w || cwd.startsWith(w + '/'));
  if (!tree) return null;
  const branch = tree === WT ? 'feat/turn-review' : tree === WT2 ? 'fix/statusline' : 'main';
  return { root: ROOT_REPO, worktree: tree, branch, key: 'a1b2c3d4e5f6' };
}

/** Feeds native payloads through the real normalizer; returns the envelopes a consumer would get. */
export class Feed {
  n = new Normalizer(fixtureRepo);
  t = Date.parse('2026-12-08T10:00:00.000Z');
  term: Term = { herdr_pane: null, iterm_session: null, tmux_pane: null, tty: null };
  versions: Record<string, string> = { claude: '2.1.339', codex: '0.174.0' };

  async ev(agent: Agent, native: string, raw: Record<string, any>, opts: { term?: Partial<Term>; dt?: number } = {}): Promise<Delivered[]> {
    this.t += opts.dt ?? 1000;
    const payload = { hook_event_name: native, cwd: WT, ...raw };
    return this.n.normalize(agent, native, payload, { term: { ...this.term, ...(opts.term ?? {}) }, clientStart: null, recv: new Date(this.t), agentVersion: this.versions[agent] ?? null });
  }
}

export const CL = '5f1c2d3e-0000-4a6b-9c8d-000000000001';
export const CL_FORK = '5f1c2d3e-0000-4a6b-9c8d-000000000002';
export const CL_FORK2 = '5f1c2d3e-0000-4a6b-9c8d-000000000003';
export const CX = '019a0b1c-0000-7d2e-8f3a-000000000001';
export const CX_FORK = '019a0b1c-0000-7d2e-8f3a-000000000002';
export const CX_SUB = '019a0b1c-0000-7d2e-8f3a-000000000003';

export function writeRollout(dir: string, id: string, payload: Record<string, any>): string {
  const file = path.join(dir, '2026', '12', '08', `rollout-2026-12-08T10-00-00-${id}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const meta = { timestamp: '2026-12-08T10:00:00.000Z', ordinal: 0, type: 'session_meta', payload: { id, session_id: id, timestamp: '2026-12-08T10:00:00.000Z', cwd: WT, originator: 'codex_cli_rs', cli_version: '0.174.0', source: 'cli', base_instructions: { text: '<synthetic>' }, ...payload } };
  fs.writeFileSync(file, JSON.stringify(meta) + '\n' + JSON.stringify({ type: 'event_msg', payload: { type: 'token_count' } }) + '\n');
  return file;
}

/** A Claude fork transcript: owner line, lines copied from the parent with forkedFrom, then its own. */
export function writeForkTranscript(file: string, parent: string, child: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lines = [
    { type: 'session-owner', sessionId: child },
    { type: 'user', uuid: 'aaaaaaaa-0000-4000-8000-000000000001', sessionId: child, forkedFrom: { sessionId: parent, messageUuid: 'bbbbbbbb-0000-4000-8000-000000000001' }, message: { content: '<synthetic>' } },
    { type: 'assistant', uuid: 'aaaaaaaa-0000-4000-8000-000000000002', sessionId: child, forkedFrom: { sessionId: parent, messageUuid: 'bbbbbbbb-0000-4000-8000-000000000002' }, message: { content: '<synthetic>' } },
    { type: 'user', uuid: 'aaaaaaaa-0000-4000-8000-000000000003', sessionId: child, message: { content: '<synthetic>' } },
  ];
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
}

// ---------- a mockup-shaped snapshot ----------

const base = (o: Partial<SessionNode> & { agent: string; id: string }): SessionNode => ({
  key: `${o.agent}:${o.id}`,
  title: null,
  status: 'idle',
  waiting: null,
  model: null,
  cwd: WT,
  started: '2026-12-08T01:00:00.000Z',
  updated: '2026-12-08T01:00:00.000Z',
  turns: 0,
  turn_open: false,
  unreviewed: 0,
  terminal: { herdr_pane: null, tmux_pane: null, tty: null },
  background: false,
  source: null,
  forked_from: null,
  subagents: [],
  repo: null,
  transcript: null,
  agent_version: null,
  origin: 'hooks',
  ...o,
});

const at = (w: string, b: string) => ({ key: 'a1b2c3d4e5f6', root: ROOT_REPO, worktree: w, branch: b });
const T = (n: number, files: number, add: number, del: number, reviewed: boolean, h: number): TurnInfo => ({ n, started: `2026-12-08T${String(h).padStart(2, '0')}:00:00.000Z`, ended: `2026-12-08T${String(h).padStart(2, '0')}:30:00.000Z`, files, add, del, reviewed, flags: [], record: `/state/turns/a1b2c3d4e5f6/x-${n}.json` });

/** The docs/04 mockup as data. withTurns=false drops the turn records (Slice 5 not installed). */
export function mockupSnapshot(withTurns = true): TreeSnapshot {
  const sessions: Record<string, SessionNode> = {};
  const add = (s: SessionNode): void => {
    if (!withTurns) s.turn_list = [];
    s.unreviewed = (s.turn_list ?? []).filter((x) => x.files > 0 && !x.reviewed).length;
    sessions[s.key] = s;
  };
  add(
    base({
      agent: 'claude',
      id: 'c1',
      title: 'wire Stop hook',
      status: 'working',
      turn_open: true,
      turns: 7,
      started: '2026-12-08T01:00:00.000Z',
      updated: '2026-12-08T11:50:00.000Z',
      repo: at(WT, 'feat/turn-review'),
      terminal: { herdr_pane: 'w2:p1', tmux_pane: null, tty: '/dev/ttys004' },
      subagents: [
        { id: 'a1', type: 'Explore', status: 'done', parent_turn: 7, started: '2026-12-08T11:40:00.000Z', ended: '2026-12-08T11:45:00.000Z', depth: 1 },
        { id: 'a2', type: 'test-runner', status: 'running', parent_turn: 7, started: '2026-12-08T11:46:00.000Z', ended: null, depth: 1 },
        { id: 'a0', type: 'Plan', status: 'done', parent_turn: 3, started: '2026-12-08T03:10:00.000Z', ended: '2026-12-08T03:20:00.000Z', depth: 1 },
      ],
      turn_list: [T(6, 2, 12, 3, false, 10), T(5, 1, 3, 1, false, 8), T(4, 1, 1, 1, true, 4), T(3, 0, 0, 0, true, 3), T(2, 1, 2, 0, true, 2), T(1, 1, 5, 0, true, 1)],
    }),
  );
  add(
    base({
      agent: 'claude',
      id: 'f1',
      title: 'try sqlite',
      status: 'idle',
      turns: 2,
      source: 'fork',
      forked_from: { session: 'claude:c1', turn: 5, message: null, via: 'snowy' },
      started: '2026-12-08T08:40:00.000Z',
      updated: '2026-12-08T09:40:00.000Z',
      repo: at(WT, 'feat/turn-review'),
      turn_list: [T(2, 1, 5, 0, true, 9)],
    }),
  );
  add(base({ agent: 'codex', id: 'x1', title: 'second-opinion review', status: 'needs_input', waiting: 'permission', turns: 1, turn_open: true, started: '2026-12-08T07:00:00.000Z', updated: '2026-12-08T07:50:00.000Z', repo: at(WT, 'feat/turn-review'), terminal: { herdr_pane: 'w2:p3', tmux_pane: null, tty: null }, turn_list: [] }));
  add(base({ agent: 'claude', id: 'c2', status: 'done', turns: 4, started: '2026-12-08T03:00:00.000Z', updated: '2026-12-08T06:00:00.000Z', cwd: WT2, repo: at(WT2, 'fix/statusline'), turn_list: [] }));
  add(base({ agent: 'claude', id: 'c3', status: 'idle', turns: 3, started: '2026-12-08T02:00:00.000Z', updated: '2026-12-08T05:00:00.000Z', cwd: ROOT_REPO, repo: at(ROOT_REPO, 'main'), turn_list: [] }));
  const branches: BranchMeta[] = [
    { worktree: WT, repoKey: 'a1b2c3d4e5f6', name: 'feat/turn-review', linked: true, ahead: 3, behind: 0, base: 'main', dirty: 0, refreshed: 0 },
    { worktree: WT2, repoKey: 'a1b2c3d4e5f6', name: 'fix/statusline', linked: true, ahead: 0, behind: 0, base: 'main', dirty: 0, refreshed: 0 },
    { worktree: ROOT_REPO, repoKey: 'a1b2c3d4e5f6', name: 'main', linked: false, ahead: 0, behind: 2, base: 'origin/main', dirty: 0, refreshed: 0 },
  ];
  return buildSnapshot(sessions, [{ key: 'a1b2c3d4e5f6', name: 'Atlas', root: ROOT_REPO }], branches, new Date('2026-12-08T12:00:00.000Z'), 7, 'daemon');
}

// ---------- crowded bands (fold rows and the lane cap) ----------

export const ORBIT = '/Users/dev/code/Orbit';
export const ORBIT_WT = '/Users/dev/code/Orbit-wt/lanes';
const orbit = (w: string, b: string) => ({ key: 'b2c3d4e5f6a1', root: ORBIT, worktree: w, branch: b });
const minutes = (m: number): string => new Date(Date.parse('2026-12-08T00:00:00.000Z') + m * 60_000).toISOString();

/**
 * The staircase case: one band with a working session and 13 idle ones (backfilled from the
 * Claude roster and the Codex index), plus a (no repo) band with two blocked background sessions
 * and three idle ones.
 */
export function crowdSnapshot(): TreeSnapshot {
  const sessions: Record<string, SessionNode> = {};
  const add = (s: SessionNode): void => {
    s.turn_list ??= [];
    sessions[s.key] = s;
  };
  add(base({ agent: 'claude', id: 'w1', title: 'tune the cache', status: 'working', turn_open: true, turns: 4, cwd: ORBIT, started: minutes(600), updated: minutes(715), repo: orbit(ORBIT, 'main') }));
  for (let i = 1; i <= 13; i++) {
    const agent = i % 5 === 0 ? 'codex' : 'claude';
    add(base({ agent, id: `i${i}`, title: `scratch ${String(i).padStart(2, '0')}`, turns: i % 3, cwd: ORBIT, started: minutes(i * 20), updated: minutes(i * 20), repo: orbit(ORBIT, 'main'), origin: agent === 'codex' ? 'codex-index' : 'claude-agents' }));
  }
  for (const [id, title, m] of [['bg1', 'nightly report', 30], ['bg2', 'weekly digest', 40]] as const) {
    add(base({ agent: 'claude', id, title, status: 'needs_input', waiting: 'roster', background: true, cwd: '/Users/dev/notes', started: minutes(m), updated: minutes(m), origin: 'claude-agents' }));
  }
  for (let i = 1; i <= 3; i++) add(base({ agent: 'claude', id: `h${i}`, title: `loose ${i}`, cwd: HOME, started: minutes(50 + i), updated: minutes(50 + i), origin: 'claude-agents' }));
  const branches: BranchMeta[] = [{ worktree: ORBIT, repoKey: 'b2c3d4e5f6a1', name: 'main', linked: false, ahead: 9, behind: 0, base: 'origin/main', dirty: 0, refreshed: 0 }];
  return buildSnapshot(sessions, [{ key: 'b2c3d4e5f6a1', name: 'Orbit', root: ORBIT }], branches, new Date('2026-12-08T12:00:00.000Z'), 3, 'daemon');
}

/**
 * More active sessions than the lane cap in one worktree band: needs-input, error, two working
 * (one a fork of an idle parent), done-unseen, idle with an unreviewed turn, and two idle.
 */
export function capSnapshot(): TreeSnapshot {
  const sessions: Record<string, SessionNode> = {};
  const add = (s: SessionNode): void => {
    s.turn_list ??= [];
    s.unreviewed = s.turn_list.filter((x) => x.files > 0 && !x.reviewed).length;
    sessions[s.key] = s;
  };
  const r = orbit(ORBIT_WT, 'feat/lanes');
  add(base({ agent: 'claude', id: 'n1', title: 'answer the prompt', status: 'needs_input', waiting: 'permission', turns: 2, cwd: ORBIT_WT, started: minutes(10), updated: minutes(700), repo: r }));
  add(base({ agent: 'codex', id: 'e1', title: 'flaky build', status: 'error', turns: 1, cwd: ORBIT_WT, started: minutes(20), updated: minutes(690), repo: r }));
  add(base({ agent: 'claude', id: 'p1', title: 'spike', turns: 3, cwd: ORBIT_WT, started: minutes(30), updated: minutes(300), repo: r }));
  add(base({ agent: 'claude', id: 'pf', title: 'spike, take two', status: 'working', turn_open: true, turns: 1, source: 'fork', forked_from: { session: 'claude:p1', turn: 2, message: null, via: 'snowy' }, cwd: ORBIT_WT, started: minutes(40), updated: minutes(710), repo: r }));
  add(base({ agent: 'claude', id: 'w1', title: 'refactor parser', status: 'working', turn_open: true, turns: 5, cwd: ORBIT_WT, started: minutes(50), updated: minutes(705), repo: r }));
  add(base({ agent: 'claude', id: 'd1', title: 'write docs', status: 'done', turns: 2, cwd: ORBIT_WT, started: minutes(60), updated: minutes(650), repo: r }));
  add(base({ agent: 'claude', id: 'r1', title: 'old change', turns: 2, cwd: ORBIT_WT, started: minutes(70), updated: minutes(400), repo: r, turn_list: [T(2, 1, 4, 1, false, 6), T(1, 1, 2, 0, true, 5)] }));
  add(base({ agent: 'claude', id: 'q1', title: 'idle a', cwd: ORBIT_WT, started: minutes(80), updated: minutes(200), repo: r }));
  add(base({ agent: 'claude', id: 'q2', title: 'idle b', cwd: ORBIT_WT, started: minutes(90), updated: minutes(210), repo: r }));
  const branches: BranchMeta[] = [{ worktree: ORBIT_WT, repoKey: 'b2c3d4e5f6a1', name: 'feat/lanes', linked: true, ahead: 2, behind: 0, base: 'main', dirty: 0, refreshed: 0 }];
  return buildSnapshot(sessions, [{ key: 'b2c3d4e5f6a1', name: 'Orbit', root: ORBIT }], branches, new Date('2026-12-08T12:00:00.000Z'), 4, 'daemon');
}

/** Write the snapshot's turns as Slice 5 turn records under stateDir. */
export function writeTurnRecords(stateDir: string, t: TreeSnapshot): void {
  for (const s of Object.values(t.sessions)) {
    if (!s.repo) continue;
    for (const x of s.turn_list ?? []) {
      const dir = path.join(stateDir, 'turns', s.repo.key);
      fs.mkdirSync(dir, { recursive: true });
      const rec = {
        v: 1,
        id: `01JF${s.id}${x.n}`,
        agent: s.agent,
        session: s.id,
        turn: x.n,
        repo: s.repo,
        prompt: { summary: '<synthetic summary>', uuid: null },
        started: x.started,
        ended: x.ended,
        end: 'stop',
        start: 'a'.repeat(40),
        stop: 'b'.repeat(40),
        files: x.files ? [{ path: 'src/x.ts', status: 'M', add: x.add, del: x.del, by: ['agent'] }] : [],
        subagents: [],
        stats: { files: x.files, add: x.add, del: x.del, tools: 3 },
        flags: [],
        summary: null,
        reviewed: x.reviewed ? { at: '2026-12-08T11:00:00.000Z' } : null,
      };
      fs.writeFileSync(path.join(dir, `${s.id}-${x.n}.json`), JSON.stringify(rec, null, 2));
    }
  }
}

// ---------- herdr config.toml ----------

const ROW = '[{ token = "$group", fg = "#F5EAF0", bold = true, dim = false, rules = [{ contains = "alpha project", ignore_case = true, fg = "#77E3CA" }] }], [{ token = "$logo", fg = "#e9e9f0" }, { token = "$title_working", fg = "#FFCA80", bold = true }], ["$gap"]';

export const HERDR_CONFIG = `onboarding = false

[theme]
name = "catppuccin"
auto_switch = false

# >>> herdr-radar theme block
[theme.custom]
sidebar_bg = "#201A2B"
panel_bg = "#171421"
accent = "#FFCA80"
# <<< herdr-radar theme block

# >>> agent board palette
# Extended palette for menus, dividers and pane chrome.
surface0 = "#352C42"
text = "#F8EFF5"
peach = "#FFB68B"
# <<< agent board palette

[ui]
sidebar_max_width = 44
tab_bar_position = "bottom"
sidebar_width = 36
window_title = "{workspace} · {tab}"


# >>> herdr-radar tab-bar block
tab_bar_right_separator = " · "
tab_bar_right = [
  { type = "zoom" },
  { type = "command", command = "exec '/Users/dev/.nvm/versions/node/v26.10.0/bin/node' '/Users/dev/.config/herdr/agent-board.cjs' --summary", interval_seconds = 10, timeout_seconds = 4 },
  { type = 'command', command = 'cat "\${XDG_STATE_HOME:-$HOME/.local/state}/herdr/plugins/example.radar/tabbar\${HERDR_SESSION:+-$HERDR_SESSION}.txt"', interval_seconds = 6, timeout_seconds = 2 },
]
# <<< herdr-radar tab-bar block

# >>> herdr-radar sidebar block
[ui.sidebar.agents]
# logo glyphs: font
rows = [${ROW}]

[ui.sidebar.agents.rows_by_agent]
claude = [${ROW}]
gemini = [${ROW}]
# <<< herdr-radar sidebar block

[keys]
# Return to the last focused pane, including one in a different workspace.
last_pane = "prefix+backtick"

# >>> agent board shortcut
[[keys.command]]
key = "prefix+d"
type = "popup"
command = "exec '/Users/dev/.nvm/versions/node/v26.10.0/bin/node' '/Users/dev/.config/herdr/agent-board.cjs'"
description = "Agent board"
width = "96%"
height = "86%"
# <<< agent board shortcut
`;

/** The same file with no prefix+d binding (a fresh machine). */
export const HERDR_CONFIG_NO_KEY = HERDR_CONFIG.slice(0, HERDR_CONFIG.indexOf('# >>> agent board shortcut'));

export const FAKE_NODE = '/opt/node/bin/node';
