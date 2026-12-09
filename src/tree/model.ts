// The session graph (docs/04 §Data model): repo → branch/worktree → session → fork | subagent.
// One shape for the daemon's `GET /v1/tree`, the persisted state files and the TUI.
// Sessions are flat (keyed `<agent>:<id>`); repos and branches list their sessions' keys.

export type SessionStatus = 'working' | 'needs_input' | 'done' | 'idle' | 'error' | 'ended';
export type SubStatus = 'running' | 'done';

export type Terminal = { herdr_pane: string | null; tmux_pane: string | null; tty: string | null };

export type Lineage = {
  session: string;
  /** the parent's turn the fork was taken from, when known */
  turn: number | null;
  /** Claude transcript message uuid of the fork point (transcript fallback only) */
  message: string | null;
  /** how snowy learned it: Codex session_meta, a fork snowy launched, Claude's transcript, or SessionStart source=fork alone */
  via: 'codex' | 'snowy' | 'transcript' | 'claude-source';
};

export type SubagentNode = {
  id: string;
  type: string | null;
  status: SubStatus;
  parent_turn: number;
  started: string;
  ended: string | null;
  depth: number | null;
};

export type TurnInfo = {
  n: number;
  started: string | null;
  ended: string | null;
  /** files changed, lines added and removed (from the turn record) */
  files: number;
  add: number;
  del: number;
  reviewed: boolean;
  flags: string[];
  /** path of the Slice 5 turn record */
  record: string | null;
};

export type SessionNode = {
  key: string;
  agent: string;
  id: string;
  title: string | null;
  status: SessionStatus;
  /** what made it needs_input (notification type or permission) */
  waiting: string | null;
  model: string | null;
  cwd: string;
  started: string;
  /** last event or backfill time; for Claude, also the last time the live roster listed it */
  updated: string;
  /** highest turn number seen; 0 before the first prompt */
  turns: number;
  turn_open: boolean;
  unreviewed: number;
  terminal: Terminal;
  background: boolean;
  source: string | null;
  forked_from: Lineage | null;
  subagents: SubagentNode[];
  repo: { key: string; root: string; worktree: string; branch: string | null } | null;
  transcript: string | null;
  agent_version: string | null;
  /** where the session came from: hook events, or a start-up backfill */
  origin: 'hooks' | 'claude-agents' | 'codex-index';
  /** turn records (Slice 5), newest first; filled in when the tree is served */
  turn_list?: TurnInfo[];
};

export type BranchNode = {
  /** worktree path: the key of the band */
  worktree: string;
  name: string | null;
  linked: boolean;
  ahead: number | null;
  behind: number | null;
  /** ahead/behind against: the upstream, or the default branch when there is no upstream */
  base: string | null;
  dirty: number | null;
  sessions: string[];
};

export type RepoNode = { key: string; name: string; root: string; branches: BranchNode[] };

export type TreeSnapshot = {
  v: 1;
  schema: 'snowy.tree.v1';
  generated: string;
  /** increases with every change the daemon serves */
  rev: number;
  source: 'daemon' | 'state-files';
  repos: RepoNode[];
  sessions: Record<string, SessionNode>;
  /** sessions outside any git repo */
  loose: string[];
};

// ---------- status ----------

/** Lower is more urgent. */
export const URGENCY: Record<SessionStatus, number> = { needs_input: 0, error: 1, working: 2, done: 3, idle: 4, ended: 5 };

export function mostUrgent(list: SessionStatus[]): SessionStatus {
  let best: SessionStatus = 'ended';
  for (const s of list) if (URGENCY[s] < URGENCY[best]) best = s;
  return best;
}

/** A session's shown status: its own, or its most urgent child's (a running subagent counts as working). */
export function rolledStatus(s: SessionNode): SessionStatus {
  if (s.status === 'ended') return 'ended';
  return mostUrgent([s.status, ...(s.subagents.some((a) => a.status === 'running') ? (['working'] as SessionStatus[]) : [])]);
}

export const running = (s: SessionNode): number => s.subagents.filter((a) => a.status === 'running').length;

/** "needs me": needs_input, done (unseen) and error (docs/04 §Interaction `!`). */
export const needsMe = (st: SessionStatus): boolean => st === 'needs_input' || st === 'done' || st === 'error';

export const sessionKey = (agent: string, id: string): string => `${agent}:${id}`;

/** Agent glyphs: ◆ Claude · ◇ Codex · ◈ other. */
export function agentGlyph(agent: string): string {
  return agent === 'claude' ? '◆' : agent === 'codex' ? '◇' : '◈';
}

export const STATUS_GLYPH: Record<SessionStatus | SubStatus, string> = {
  working: '●',
  running: '●',
  needs_input: '▲',
  done: '✓',
  idle: '○',
  error: '✗',
  ended: '·',
};

export const STATUS_LABEL: Record<SessionStatus | SubStatus, string> = {
  working: 'working',
  running: 'running',
  needs_input: 'needs you',
  done: 'done',
  idle: 'idle',
  error: 'error',
  ended: 'ended',
};

export function emptySnapshot(source: TreeSnapshot['source'] = 'daemon'): TreeSnapshot {
  return { v: 1, schema: 'snowy.tree.v1', generated: new Date(0).toISOString(), rev: 0, source, repos: [], sessions: {}, loose: [] };
}

/** Sessions the views show: everything but ended sessions with nothing left to review. */
export function visibleSessions(t: TreeSnapshot): SessionNode[] {
  return Object.values(t.sessions).filter((s) => s.status !== 'ended' || s.unreviewed > 0);
}
