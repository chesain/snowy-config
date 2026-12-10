// Pure Slice 7 logic: what herdr should show for a session, and what a notification says.
// Both consumers keep their own SessionGraph (src/consumers/sessions-graph.ts) and read it here.
import path from 'node:path';
import type { SessionNode, SessionStatus } from '../tree/model.ts';

/** herdr's PaneAgentState for writes (herdr 0.9.5 `herdr api schema --json`; `unknown` is never sent). */
export type HerdrState = 'idle' | 'working' | 'blocked';

/** A running subagent with no event for this long no longer keeps its session `working` (a lost SubagentStop). */
export const SUB_STALE_MS = 2 * 3600_000;

export type Why = 'permission' | 'question' | 'input' | 'done';

/** Why a needs_input session waits, from the graph's `waiting` (a permission request or a Claude notification type). */
function whyWaiting(waiting: string | null): Exclude<Why, 'done'> {
  if (waiting === 'permission' || waiting === 'permission_prompt') return 'permission';
  if (waiting === 'elicitation_dialog' || waiting === 'elicitation_url_dialog') return 'question';
  return 'input';
}

const BLOCKED_MESSAGE: Record<Exclude<Why, 'done'>, string> = { permission: 'permission request', question: 'question', input: 'waiting for input' };

/**
 * The state herdr should show:
 *   needs_input                          → blocked (message: why)
 *   working, or any subagent still running (even after the turn ended) → working
 *   done, idle, error                    → idle
 * `lastSeen` gives a subagent's last event time (ms) when snowy saw one after its start.
 */
export function herdrState(s: SessionNode, nowMs: number, lastSeen: (subId: string) => number | undefined = () => undefined, staleMs = SUB_STALE_MS): { state: HerdrState; message: string | null } {
  if (s.status === 'needs_input') return { state: 'blocked', message: BLOCKED_MESSAGE[whyWaiting(s.waiting)] };
  if (s.status === 'working') return { state: 'working', message: null };
  const running = runningSubagents(s, nowMs, lastSeen, staleMs);
  if (running && s.status !== 'ended') return { state: 'working', message: `${running} subagent${running === 1 ? '' : 's'} running` };
  return { state: 'idle', message: null };
}

/**
 * Subagents still running: started, not stopped, and seen (started or any event) within staleMs, so a
 * lost SubagentStop stops counting. herdrState and the sidebar's ⋯N (Slice 8c) count the same way.
 */
export function runningSubagents(s: SessionNode, nowMs: number, lastSeen: (subId: string) => number | undefined = () => undefined, staleMs = SUB_STALE_MS): number {
  return runningList(s, nowMs, lastSeen, staleMs).length;
}

/** The running subagents themselves (runningSubagents' rule), for the sidebar's subagent lines (Slice 8d). */
export function runningList(s: SessionNode, nowMs: number, lastSeen: (subId: string) => number | undefined = () => undefined, staleMs = SUB_STALE_MS): SessionNode['subagents'] {
  return s.subagents.filter((a) => a.status === 'running' && nowMs - Math.max(Date.parse(a.started) || 0, lastSeen(a.id) ?? 0) < staleMs);
}

/** Status transitions that call for a notification (`done` only when switched on and the turn was long). */
export function notifyWhy(prev: SessionStatus, s: SessionNode, turnMs: number | null, opts: { done: boolean; doneAfterSec: number }): Why | null {
  if (s.status === 'needs_input' && prev !== 'needs_input') return whyWaiting(s.waiting);
  if (opts.done && s.status === 'done' && prev === 'working' && turnMs !== null && turnMs >= opts.doneAfterSec * 1000) return 'done';
  return null;
}

const AGENT_NAME: Record<string, string> = { claude: 'Claude', codex: 'Codex' };

/** The repo (and branch of a linked worktree) or the folder: names only, never a full path. */
export function placeName(s: Pick<SessionNode, 'repo' | 'cwd'>): string {
  const r = s.repo;
  if (r) {
    const name = path.basename(r.root) || r.root;
    return r.worktree !== r.root && r.branch ? `${name} (${r.branch})` : name;
  }
  return path.basename(s.cwd) || s.cwd || 'unknown folder';
}

const clip = (t: string, n: number): string => (Array.from(t).length > n ? Array.from(t).slice(0, n - 1).join('') + '…' : t);

/** Title and body: the agent, the repo or folder, and why. Prompt and message text never appear. */
export function notificationText(s: Pick<SessionNode, 'agent' | 'repo' | 'cwd'>, why: Why, opts: { tool?: string | null; turnMs?: number | null } = {}): { title: string; body: string } {
  const agent = AGENT_NAME[s.agent] ?? s.agent;
  const place = clip(placeName(s), 48);
  const tool = opts.tool && /^[A-Za-z0-9_.:-]{1,64}$/.test(opts.tool) ? clip(opts.tool, 40) : null;
  const body = {
    permission: tool ? `Permission needed to use ${tool}` : 'Permission needed',
    question: 'Has a question for you',
    input: 'Waiting for your input',
    done: `Finished a ${Math.max(1, Math.round((opts.turnMs ?? 0) / 60_000))} min turn; waiting for your next prompt`,
  }[why];
  return { title: `${agent} ${why === 'done' ? 'finished' : 'needs you'} · ${place}`, body };
}
