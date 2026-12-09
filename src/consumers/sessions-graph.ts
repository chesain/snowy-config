// The session graph reducer: snowy.event.v1 envelopes in, sessions with status, subagents,
// terminal binding, repo/worktree grouping and fork lineage out (docs/04 §Data model).
// Pure apart from the injected lineage readers, so fixture event streams test it directly.
import path from 'node:path';
import type { Delivered, EventV1 } from '../pipeline/event.ts';
import type { BranchNode, Lineage, RepoNode, SessionNode, SessionStatus, SubagentNode, TreeSnapshot } from '../tree/model.ts';
import { sessionKey } from '../tree/model.ts';
import { CODEX_ASYNC_EVENTS } from '../pipeline/codex.ts';

/** Codex rollout session_meta, structure only (docs/04 §Data sources). */
export type CodexMeta = { id: string | null; forkedFrom: string | null; parentThread: string | null; role: string | null; depth: number | null; subagent: boolean };

export type LineageReaders = {
  /** first line of a Codex rollout (transcript_path) */
  codexMeta?: (transcript: string) => CodexMeta | null;
  /** Claude transcript `forkedFrom{sessionId, messageUuid}` (undocumented, best effort) */
  claudeFork?: (transcript: string, version: string | null) => { session: string; message: string | null } | null;
  /** a fork snowy launched and recorded at spawn */
  spawned?: (agent: string, id: string) => Lineage | null;
};

export type BranchMeta = Omit<BranchNode, 'sessions'> & { repoKey: string; refreshed: number };

const TITLE_MAX = 80;
const MAX_SUBAGENTS = 50;
/** ended sessions stay this long (longer while they have unreviewed turns) */
export const ENDED_KEEP_MS = 24 * 3600_000;
export const UNREVIEWED_KEEP_MS = 7 * 24 * 3600_000;
/**
 * a session with no event for this long is presumed gone (no SessionEnd arrives after a crash).
 * A Claude session the live roster (`claude agents --json`) lists counts as seen (rosterSeen).
 */
export const STALE_MS = 72 * 3600_000;

const NEEDS_TYPES = new Set(['permission_prompt', 'elicitation_dialog', 'elicitation_url_dialog', 'agent_needs_input']);

export function cleanTitle(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const t = v
    .replace(/[\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!t) return null;
  const chars = Array.from(t);
  return chars.length > TITLE_MAX ? chars.slice(0, TITLE_MAX - 1).join('') + '…' : t;
}

export class SessionGraph {
  sessions = new Map<string, SessionNode>();
  repos = new Map<string, { key: string; name: string; root: string }>();
  branches = new Map<string, BranchMeta>();
  /** Codex subagent threads seen as sessions → their parent and subagent id */
  aliases = new Map<string, { parent: string; sub: string }>();
  rev = 0;
  readers: LineageReaders;

  constructor(readers: LineageReaders = {}) {
    this.readers = readers;
  }

  private touch(): void {
    this.rev++;
  }

  /** Repo and branch bookkeeping from an event's repo. */
  private noteRepo(repo: NonNullable<EventV1['repo']>): void {
    if (!this.repos.has(repo.key)) this.repos.set(repo.key, { key: repo.key, name: path.basename(repo.root) || repo.root, root: repo.root });
    const b = this.branches.get(repo.worktree);
    if (!b) this.branches.set(repo.worktree, { worktree: repo.worktree, repoKey: repo.key, name: repo.branch, linked: repo.worktree !== repo.root, ahead: null, behind: null, base: null, dirty: null, refreshed: 0 });
    else if (b.name !== repo.branch) {
      b.name = repo.branch;
      b.refreshed = 0;
    }
  }

  private create(e: EventV1): SessionNode {
    const s: SessionNode = {
      key: sessionKey(e.agent, e.session.id),
      agent: e.agent,
      id: e.session.id,
      title: null,
      status: 'idle',
      waiting: null,
      model: null,
      cwd: e.cwd,
      started: e.ts,
      updated: e.ts,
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
    };
    this.sessions.set(s.key, s);
    return s;
  }

  private subagent(s: SessionNode, id: string, type: string | null, e: EventV1): SubagentNode {
    let a = s.subagents.find((x) => x.id === id);
    if (!a) {
      a = { id, type, status: 'running', parent_turn: e.turn.n || s.turns, started: e.ts, ended: null, depth: null };
      s.subagents.push(a);
      if (s.subagents.length > MAX_SUBAGENTS) {
        const i = s.subagents.findIndex((x) => x.status === 'done');
        s.subagents.splice(i >= 0 ? i : 0, 1);
      }
    } else if (type && !a.type) a.type = type;
    return a;
  }

  /** Codex: a session_start whose rollout says it is a subagent thread becomes a subagent of its parent. */
  private codexLineage(s: SessionNode, e: EventV1): boolean {
    if (!s.transcript || !this.readers.codexMeta) return false;
    const m = this.readers.codexMeta(s.transcript);
    if (!m) return false;
    if (m.subagent && m.parentThread) {
      const parentKey = sessionKey('codex', m.parentThread);
      this.aliases.set(s.key, { parent: parentKey, sub: s.id });
      this.sessions.delete(s.key);
      const p = this.sessions.get(parentKey);
      if (p) {
        const a = this.subagent(p, s.id, m.role, e);
        a.depth = m.depth;
      }
      return true;
    }
    if (m.forkedFrom && !s.forked_from) s.forked_from = { session: sessionKey('codex', m.forkedFrom), turn: null, message: null, via: 'codex' };
    return false;
  }

  private claudeLineage(s: SessionNode): void {
    if (s.forked_from && s.forked_from.via !== 'claude-source') return;
    const spawned = this.readers.spawned?.(s.agent, s.id);
    if (spawned) {
      s.forked_from = spawned;
      return;
    }
    if (s.source !== 'fork' || !s.transcript || !this.readers.claudeFork) return;
    const f = this.readers.claudeFork(s.transcript, s.agent_version);
    if (f && f.session !== s.id) s.forked_from = { session: sessionKey('claude', f.session), turn: s.forked_from?.turn ?? null, message: f.message, via: 'transcript' };
  }

  /** Apply one envelope (raw is the native payload, in memory only). Returns true when the graph changed. */
  apply(d: Delivered): boolean {
    const e = d.event;
    if (!e.session?.id) return false;
    let key = sessionKey(e.agent, e.session.id);
    const alias = this.aliases.get(key);
    if (alias) {
      // an event of a Codex subagent thread: it only moves its subagent row
      const p = this.sessions.get(alias.parent);
      if (!p) return false;
      const a = this.subagent(p, alias.sub, null, e);
      if (e.event === 'session.end' || e.event === 'turn.end') {
        a.status = 'done';
        a.ended ??= e.ts;
      }
      p.updated = e.ts;
      this.touch();
      return true;
    }
    let s = this.sessions.get(key);
    if (!s) {
      if (e.event === 'session.end') return false;
      s = this.create(e);
    }
    s.updated = e.ts;
    if (e.cwd) s.cwd = e.cwd;
    if (e.repo) {
      this.noteRepo(e.repo);
      s.repo = { key: e.repo.key, root: e.repo.root, worktree: e.repo.worktree, branch: e.repo.branch };
    }
    for (const k of ['herdr_pane', 'tmux_pane', 'tty'] as const) if (e.term?.[k]) s.terminal[k] = e.term[k];
    if (e.session.transcript) s.transcript = e.session.transcript;
    if (e.agent_version) s.agent_version = e.agent_version;
    if (typeof e.detail?.model === 'string') s.model = e.detail.model;
    const title = cleanTitle(d.raw?.session_title);
    if (title) s.title = title;
    if (s.origin !== 'hooks') s.origin = 'hooks';

    const sub = e.subagent;
    switch (e.event) {
      case 'session.start': {
        s.source = e.session.source ?? (typeof e.detail.source === 'string' ? e.detail.source : null);
        if (s.status === 'ended' || s.status === 'error') s.status = 'idle';
        s.waiting = null;
        if (e.agent === 'codex' && this.codexLineage(s, e)) break;
        if (e.agent === 'claude') {
          if (s.source === 'fork' && !s.forked_from) s.forked_from = { session: '', turn: null, message: null, via: 'claude-source' };
          this.claudeLineage(s);
        }
        break;
      }
      case 'turn.start':
        if (sub) break;
        s.status = 'working';
        s.waiting = null;
        s.turn_open = true;
        s.turns = Math.max(s.turns, e.turn.n);
        break;
      case 'tool.pre':
      case 'tool.post':
      case 'tool.fail':
        if (sub) {
          this.subagent(s, sub.id, sub.type, e);
          break;
        }
        if (e.turn.n > s.turns) s.turns = e.turn.n;
        // Codex runs PostToolUse async (CODEX_ASYNC_EVENTS): one can land after the turn's Stop and must not reopen it
        if (!s.turn_open && e.agent === 'codex' && CODEX_ASYNC_EVENTS.includes(e.native)) break;
        if (s.status === 'needs_input' || s.status === 'idle' || s.status === 'done') {
          // a tool ran: the permission was granted, or snowy missed the turn's start
          s.status = 'working';
          s.waiting = null;
          s.turn_open = true;
        }
        break;
      case 'permission.request':
        s.status = 'needs_input';
        s.waiting = 'permission';
        break;
      case 'needs.input': {
        const t = typeof e.detail.notification_type === 'string' ? e.detail.notification_type : '';
        if (NEEDS_TYPES.has(t)) {
          s.status = 'needs_input';
          s.waiting = t;
        } else if (t === 'idle_prompt' && s.status === 'working') {
          // waiting for the next prompt: the turn is over even if its Stop never arrived
          s.status = 'done';
          s.turn_open = false;
        }
        break;
      }
      case 'subagent.start':
        if (sub) {
          const a = this.subagent(s, sub.id, sub.type, e);
          a.status = 'running';
          a.parent_turn = e.turn.n || s.turns;
        }
        break;
      case 'subagent.stop':
        if (sub) {
          const a = this.subagent(s, sub.id, sub.type, e);
          a.status = 'done';
          a.ended = e.ts;
        }
        break;
      case 'turn.end':
        if (sub) break;
        s.status = 'done';
        s.waiting = null;
        s.turn_open = false;
        if (e.agent === 'claude') this.claudeLineage(s);
        break;
      case 'turn.fail':
        if (sub) break;
        s.status = 'error';
        s.waiting = null;
        s.turn_open = false;
        break;
      case 'turn.interrupt':
        if (sub) break;
        s.status = 'idle';
        s.waiting = null;
        s.turn_open = false;
        break;
      case 'session.end':
        s.status = 'ended';
        s.waiting = null;
        s.turn_open = false;
        for (const a of s.subagents) if (a.status === 'running') (a.status = 'done'), (a.ended = e.ts);
        break;
      default:
        break;
    }
    this.touch();
    return true;
  }

  /** The user looked at it (focused its pane from the tree): done → idle. */
  markSeen(key: string): boolean {
    const s = this.sessions.get(key);
    if (!s || s.status !== 'done') return false;
    s.status = 'idle';
    this.touch();
    return true;
  }

  /** Insert or update a session from a backfill source; hook data always wins over backfill. */
  upsertBackfill(n: Partial<SessionNode> & { agent: string; id: string; cwd: string; started: string }, repo: SessionNode['repo']): SessionNode | null {
    const key = sessionKey(n.agent, n.id);
    if (this.aliases.has(key)) return null;
    let s = this.sessions.get(key);
    if (s && s.origin === 'hooks') {
      // hooks know better; only fill gaps
      if (!s.repo && repo) {
        s.repo = repo;
        this.noteRepo({ ...repo });
      }
      if (!s.title && n.title) s.title = n.title;
      if (n.background) s.background = true;
      if (!s.forked_from && n.forked_from) s.forked_from = n.forked_from;
      this.touch();
      return s;
    }
    if (!s) {
      s = this.create({ agent: n.agent, session: { id: n.id, source: null, transcript: null }, cwd: n.cwd, ts: n.started } as EventV1);
    }
    Object.assign(s, { ...n, key, subagents: n.subagents ?? s.subagents, terminal: { ...s.terminal, ...(n.terminal ?? {}) } });
    if (repo) {
      s.repo = repo;
      this.noteRepo({ ...repo });
    }
    this.touch();
    return s;
  }

  /** Give a session without a repo the one its cwd resolves to (a repo hooks set is never replaced). */
  fillRepo(key: string, repo: NonNullable<SessionNode['repo']>): boolean {
    const s = this.sessions.get(key);
    if (!s || s.repo) return false;
    s.repo = repo;
    this.noteRepo({ ...repo });
    this.touch();
    return true;
  }

  /**
   * A live roster listed these sessions just now: their `updated` becomes that time (never earlier
   * than it was), so a session that is still open is not pruned as stale. Returns the keys moved.
   */
  rosterSeen(agent: string, liveIds: Set<string>, now: string): string[] {
    const out: string[] = [];
    for (const s of this.sessions.values()) {
      if (s.agent !== agent || s.status === 'ended' || !liveIds.has(s.id) || s.updated >= now) continue;
      s.updated = now;
      out.push(s.key);
    }
    if (out.length) this.touch();
    return out;
  }

  /** Mark sessions of an agent that a live roster no longer lists as ended. */
  reconcile(agent: string, liveIds: Set<string>, now: string): number {
    let n = 0;
    for (const s of this.sessions.values()) {
      if (s.agent !== agent || s.status === 'ended' || liveIds.has(s.id)) continue;
      s.status = 'ended';
      s.turn_open = false;
      s.updated = now;
      for (const a of s.subagents) if (a.status === 'running') (a.status = 'done'), (a.ended = now);
      n++;
    }
    if (n) this.touch();
    return n;
  }

  /** Drop old ended sessions and sessions with no event for STALE_MS. Returns the removed keys. */
  prune(nowMs: number): string[] {
    const gone: string[] = [];
    for (const s of this.sessions.values()) {
      const age = nowMs - Date.parse(s.updated);
      const keep = s.status === 'ended' ? (s.unreviewed > 0 ? UNREVIEWED_KEEP_MS : ENDED_KEEP_MS) : STALE_MS;
      if (age > keep) gone.push(s.key);
    }
    for (const k of gone) this.sessions.delete(k);
    const usedTrees = new Set([...this.sessions.values()].map((s) => s.repo?.worktree).filter(Boolean));
    for (const w of [...this.branches.keys()]) if (!usedTrees.has(w)) this.branches.delete(w);
    const usedRepos = new Set([...this.branches.values()].map((b) => b.repoKey));
    for (const k of [...this.repos.keys()]) if (!usedRepos.has(k)) this.repos.delete(k);
    if (gone.length) this.touch();
    return gone;
  }

  /** The served shape: repos → branches (main checkout first) → session keys (oldest first). */
  snapshot(now: Date, source: TreeSnapshot['source'] = 'daemon'): TreeSnapshot {
    const sessions: Record<string, SessionNode> = {};
    for (const s of this.sessions.values()) sessions[s.key] = structuredClone(s);
    return buildSnapshot(sessions, [...this.repos.values()], [...this.branches.values()], now, this.rev, source);
  }
}

/** Group sessions into repos and branches. Shared by the daemon and the state-file fallback. */
export function buildSnapshot(
  sessions: Record<string, SessionNode>,
  repos: { key: string; name: string; root: string }[],
  branches: BranchMeta[],
  now: Date,
  rev: number,
  source: TreeSnapshot['source'],
): TreeSnapshot {
  const byTree = new Map<string, string[]>();
  const loose: string[] = [];
  const order = Object.values(sessions).sort((a, b) => a.started.localeCompare(b.started) || a.key.localeCompare(b.key));
  for (const s of order) {
    if (!s.repo) loose.push(s.key);
    else (byTree.get(s.repo.worktree) ?? byTree.set(s.repo.worktree, []).get(s.repo.worktree)!).push(s.key);
  }
  const outRepos: RepoNode[] = [];
  const known = new Map(repos.map((r) => [r.key, r]));
  const bmeta = new Map(branches.map((b) => [b.worktree, b]));
  const repoKeys = new Set<string>();
  for (const s of order) if (s.repo) repoKeys.add(s.repo.key);
  for (const key of repoKeys) {
    const first = order.find((s) => s.repo?.key === key)!.repo!;
    const r = known.get(key) ?? { key, name: path.basename(first.root) || first.root, root: first.root };
    const trees = [...new Set(order.filter((s) => s.repo?.key === key).map((s) => s.repo!.worktree))];
    const bs: BranchNode[] = trees.map((w) => {
      const m = bmeta.get(w);
      const any = order.find((s) => s.repo?.worktree === w)!.repo!;
      return {
        worktree: w,
        name: m?.name ?? any.branch,
        linked: w !== r.root,
        ahead: m?.ahead ?? null,
        behind: m?.behind ?? null,
        base: m?.base ?? null,
        dirty: m?.dirty ?? null,
        sessions: byTree.get(w) ?? [],
      };
    });
    bs.sort((a, b) => Number(a.linked) - Number(b.linked) || (a.name ?? '').localeCompare(b.name ?? '') || a.worktree.localeCompare(b.worktree));
    outRepos.push({ key, name: r.name, root: r.root, branches: bs });
  }
  outRepos.sort((a, b) => a.name.localeCompare(b.name) || a.root.localeCompare(b.root));
  return { v: 1, schema: 'snowy.tree.v1', generated: now.toISOString(), rev, source, repos: outRepos, sessions, loose };
}

export const isFork = (s: SessionNode): boolean => !!s.forked_from || s.source === 'fork';

/** Status for a fresh `claude agents --json` entry (https://code.claude.com/docs/en/agent-view §List sessions as JSON). */
export function claudeAgentStatus(e: { kind?: string; state?: string; status?: string }): SessionStatus {
  if (e.kind === 'background') {
    return ({ working: 'working', blocked: 'needs_input', done: 'done', failed: 'error', stopped: 'ended' } as Record<string, SessionStatus>)[e.state ?? ''] ?? 'idle';
  }
  return ({ busy: 'working', waiting: 'needs_input', idle: 'idle' } as Record<string, SessionStatus>)[e.status ?? ''] ?? 'idle';
}
