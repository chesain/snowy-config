// The sessions consumer's state files ($XDG_STATE_HOME/snowy/sessions/), shared by the daemon
// (persistence across restarts) and `snowy tree` (fallback when the daemon is down):
//   <agent>-<id>.json   one SessionNode per file
//   repos.json          { v, repos: [{key,name,root}], branches: [BranchMeta] }
// Also: turn-record enrichment and the nested view both UIs draw from.
import fs from 'node:fs';
import path from 'node:path';
import type { SessionNode, TreeSnapshot } from './model.ts';
import { rolledStatus, visibleSessions } from './model.ts';
import type { BranchMeta } from '../consumers/sessions-graph.ts';
import { buildSnapshot, isFork } from '../consumers/sessions-graph.ts';
import type { TurnReader } from './turns.ts';
import { unreviewedOf } from './turns.ts';

export const sessionsDir = (stateDir: string): string => path.join(stateDir, 'sessions');
export const sessionFile = (stateDir: string, s: { agent: string; id: string }): string => path.join(sessionsDir(stateDir), `${s.agent}-${s.id}.json`);
export const reposFile = (stateDir: string): string => path.join(sessionsDir(stateDir), 'repos.json');

const SESSION_FILE = /^([a-z]+)-([A-Za-z0-9_-]{1,80})\.json$/;

export type LoadedState = { sessions: SessionNode[]; repos: { key: string; name: string; root: string }[]; branches: BranchMeta[]; newest: number };

/** Read every persisted session and the repo metadata. Unreadable files are skipped. */
export function loadState(stateDir: string): LoadedState {
  const dir = sessionsDir(stateDir);
  const out: LoadedState = { sessions: [], repos: [], branches: [], newest: 0 };
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return out;
  }
  for (const n of names) {
    const m = SESSION_FILE.exec(n);
    if (!m) continue;
    try {
      const file = path.join(dir, n);
      const s = JSON.parse(fs.readFileSync(file, 'utf8')) as SessionNode;
      if (s?.agent !== m[1] || s.id !== m[2] || typeof s.status !== 'string') continue;
      s.subagents = Array.isArray(s.subagents) ? s.subagents : [];
      s.terminal ??= { herdr_pane: null, tmux_pane: null, tty: null };
      out.sessions.push(s);
      out.newest = Math.max(out.newest, fs.statSync(file).mtimeMs);
    } catch {
      /* skip */
    }
  }
  try {
    const r = JSON.parse(fs.readFileSync(reposFile(stateDir), 'utf8'));
    if (Array.isArray(r?.repos)) out.repos = r.repos;
    if (Array.isArray(r?.branches)) out.branches = r.branches;
  } catch {
    /* none yet */
  }
  return out;
}

/** The tree from the state files alone (daemon down). */
export function snapshotFromState(stateDir: string, now: Date): TreeSnapshot {
  const st = loadState(stateDir);
  const sessions: Record<string, SessionNode> = {};
  for (const s of st.sessions) sessions[s.key] = s;
  return buildSnapshot(sessions, st.repos, st.branches, now, Math.floor(st.newest), 'state-files');
}

/** Attach Slice 5 turn records (newest first) and the unreviewed count to every session. */
export function enrich(t: TreeSnapshot, turns: TurnReader | null): TreeSnapshot {
  for (const s of Object.values(t.sessions)) {
    const list = turns && s.repo ? turns.turns(s.repo.key, s.id) : [];
    s.turn_list = list;
    s.unreviewed = unreviewedOf(list);
    for (const x of list) if (x.n > s.turns) s.turns = x.n;
  }
  return t;
}

// ---------- the nested view ----------

export type SessionView = { s: SessionNode; forks: SessionView[]; depth: number };
export type BranchView = { name: string | null; worktree: string; linked: boolean; ahead: number | null; behind: number | null; base: string | null; dirty: number | null; sessions: SessionView[] };
export type RepoView = { key: string; name: string; root: string; main: BranchView | null; branches: BranchView[] };
export type NestOpts = { filter?: (s: SessionNode) => boolean; query?: string };

function matchesQuery(s: SessionNode, words: string[], repo: string, branch: string | null): boolean {
  if (!words.length) return true;
  const hay = [s.agent, s.title ?? '', s.id, repo, branch ?? '', ...s.subagents.map((a) => a.type ?? '')].join(' ').toLowerCase();
  return words.every((w) => hay.includes(w));
}

/**
 * repo → main checkout + linked worktrees → sessions, with each fork under its parent when both
 * are in the same worktree (otherwise the fork is a top-level row of its own worktree).
 * A filtered-out parent still shows when one of its forks matches.
 */
export function nest(t: TreeSnapshot, opts: NestOpts = {}): { repos: RepoView[]; loose: SessionView[]; shown: number } {
  const words = (opts.query ?? '').toLowerCase().trim().split(/\s+/).filter(Boolean);
  const visible = new Set(visibleSessions(t).map((s) => s.key));
  let shown = 0;
  const keep = (s: SessionNode, repo: string, branch: string | null): boolean => visible.has(s.key) && (!opts.filter || opts.filter(s)) && matchesQuery(s, words, repo, branch);
  const build = (keys: string[], repo: string, branch: string | null): SessionView[] => {
    const here = keys.map((k) => t.sessions[k]).filter(Boolean);
    const inHere = new Set(here.map((s) => s.key));
    const children = new Map<string, SessionNode[]>();
    const tops: SessionNode[] = [];
    for (const s of here) {
      const parent = s.forked_from?.session;
      if (isFork(s) && parent && inHere.has(parent) && parent !== s.key) (children.get(parent) ?? children.set(parent, []).get(parent)!).push(s);
      else tops.push(s);
    }
    const view = (s: SessionNode, depth: number, seen: Set<string>): SessionView | null => {
      if (seen.has(s.key)) return null;
      seen.add(s.key);
      const forks = (children.get(s.key) ?? []).map((c) => view(c, depth + 1, seen)).filter((x): x is SessionView => !!x);
      if (!keep(s, repo, branch) && !forks.length) return null;
      shown++;
      return { s, forks, depth };
    };
    const seen = new Set<string>();
    return tops.map((s) => view(s, 0, seen)).filter((x): x is SessionView => !!x);
  };
  const repos: RepoView[] = [];
  for (const r of t.repos) {
    let main: BranchView | null = null;
    const branches: BranchView[] = [];
    for (const b of r.branches) {
      const sessions = build(b.sessions, r.name, b.name);
      if (!sessions.length) continue;
      const bv: BranchView = { name: b.name, worktree: b.worktree, linked: b.linked, ahead: b.ahead, behind: b.behind, base: b.base, dirty: b.dirty, sessions };
      if (!b.linked && !main) main = bv;
      else branches.push(bv);
    }
    if (main || branches.length) repos.push({ key: r.key, name: r.name, root: r.root, main, branches });
  }
  const loose = build(t.loose, '', null);
  return { repos, loose, shown };
}

/** Every session in tree order (the herdr sort key). */
export function treeOrder(t: TreeSnapshot): string[] {
  const out: string[] = [];
  const walk = (v: SessionView): void => {
    out.push(v.s.key);
    v.forks.forEach(walk);
  };
  const n = nest(t);
  for (const r of n.repos) for (const b of [...(r.main ? [r.main] : []), ...r.branches]) b.sessions.forEach(walk);
  n.loose.forEach(walk);
  return out;
}

/** Counts for headers and the tab-bar summary. */
export function counts(t: TreeSnapshot): { sessions: number; needs: number; working: number; done: number; error: number; idle: number; unreviewed: number } {
  const c = { sessions: 0, needs: 0, working: 0, done: 0, error: 0, idle: 0, unreviewed: 0 };
  for (const s of visibleSessions(t)) {
    c.unreviewed += s.unreviewed;
    if (s.status === 'ended') continue;
    c.sessions++;
    const st = rolledStatus(s);
    if (st === 'needs_input') c.needs++;
    else if (st === 'working') c.working++;
    else if (st === 'done') c.done++;
    else if (st === 'error') c.error++;
    else c.idle++;
  }
  return c;
}
