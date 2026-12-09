// Turn records: $XDG_STATE_HOME/snowy/turns/<repoKey>/<session>-<n>.json (docs/05 §Turn record).
// One JSON file per turn that changed files, always written whole with a temp file + rename,
// so a watcher (the VS Code extension, the session tree) never sees half a record. The temp
// name starts with a dot and does not end in .json. `reviewed` is null or { at }.
import fs from 'node:fs';
import path from 'node:path';
import type { Paths } from '../core/paths.ts';
import { atomicWrite } from '../core/jsonfile.ts';
import type { Level } from './config.ts';

export type By = string; // agent | bash | user | unknown | subagent:<type> | session:<id>

export type TurnFile = { path: string; status: string; add: number; del: number; by: By[]; from?: string; binary?: true };

export type End = 'stop' | 'interrupted' | 'failed' | 'timeout';
export type Closed = 'stop' | 'failure' | 'interrupt' | 'next-prompt' | 'session-end' | 'idle';

export type TurnRecord = {
  v: 1;
  id: string;
  agent: 'claude' | 'codex';
  session: string;
  turn: number;
  repo: { root: string; worktree: string; branch: string | null; key: string };
  prompt: { summary: string; uuid: string | null };
  started: string;
  ended: string;
  end: End;
  start: string;
  stop: string;
  files: TurnFile[];
  subagents: { id: string; type: string; files: number }[];
  stats: { files: number; add: number; del: number; tools: number };
  flags: string[];
  summary: { changed: string; why: string; check: string } | null;
  reviewed: { at: string } | null;
  // additions to docs/05 (documented in the build report)
  /** pace level from the thresholds in snowy's config; `quiet` for git sync turns */
  level: Level;
  /** the refs holding start and stop */
  refs: { start: string; stop: string };
  /** what closed the turn */
  closed: Closed;
  timing: { start_ms: number; stop_ms: number };
  /** `snowy turns ack`: let the next prompt through the pace gate without a review */
  acked: { at: string } | null;
};

export const turnsDir = (paths: Paths): string => path.join(paths.stateDir, 'turns');
export const repoTurnsDir = (paths: Paths, key: string): string => path.join(turnsDir(paths), safeName(key));
/** Repos snowy has snapshotted (gc --all and doctor visit them even when no record is left). */
export const reposFile = (paths: Paths): string => path.join(paths.stateDir, 'turns-repos.json');
/** One line per snapshot: timing, partial, errors (doctor's p50/p95 and last error). */
export const snapLogFile = (paths: Paths): string => path.join(paths.stateDir, 'turns-snapshots.jsonl');

export const safeName = (s: string): string => s.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120) || '_';

export function recordFile(paths: Paths, key: string, session: string, n: number): string {
  return path.join(repoTurnsDir(paths, key), `${safeName(session)}-${n}.json`);
}

/**
 * Called after every record writeRecord writes (in the daemon: the turns consumer). Slice 6's
 * VS Code opener listens here. A listener that throws is ignored; filter on `paths.stateDir`
 * when several daemons share one process (tests).
 */
export const recordListeners = new Set<(paths: Paths, rec: TurnRecord, file: string) => void>();

export function writeRecord(paths: Paths, rec: TurnRecord): string {
  const file = recordFile(paths, rec.repo.key, rec.session, rec.turn);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  atomicWrite(file, JSON.stringify(rec, null, 2) + '\n', { mode: 0o600 });
  for (const fn of recordListeners) {
    try {
      fn(paths, rec, file);
    } catch {
      /* a listener never breaks recording */
    }
  }
  return file;
}

export function readRecord(file: string): TurnRecord | null {
  try {
    const r = JSON.parse(fs.readFileSync(file, 'utf8'));
    return r && r.v === 1 && typeof r.id === 'string' ? r : null;
  } catch {
    return null;
  }
}

export type Found = { file: string; rec: TurnRecord };

/** Every record, newest first; only repo `key` when given. */
export function listRecords(paths: Paths, key?: string): Found[] {
  const out: Found[] = [];
  let keys: string[];
  try {
    keys = key ? [safeName(key)] : fs.readdirSync(turnsDir(paths));
  } catch {
    return [];
  }
  for (const k of keys) {
    let names: string[];
    try {
      names = fs.readdirSync(path.join(turnsDir(paths), k));
    } catch {
      continue;
    }
    for (const n of names) {
      if (!n.endsWith('.json') || n.startsWith('.')) continue;
      const file = path.join(turnsDir(paths), k, n);
      const rec = readRecord(file);
      if (rec) out.push({ file, rec });
    }
  }
  return out.sort((a, b) => (a.rec.started < b.rec.started ? 1 : a.rec.started > b.rec.started ? -1 : a.rec.turn < b.rec.turn ? 1 : -1));
}

/** Highest turn number with a record for this session in repo `key` (0 when none). */
export function maxRecordedTurn(paths: Paths, key: string, session: string): number {
  let max = 0;
  const pre = `${safeName(session)}-`;
  try {
    for (const n of fs.readdirSync(repoTurnsDir(paths, key))) {
      if (!n.startsWith(pre) || !n.endsWith('.json')) continue;
      const v = Number(n.slice(pre.length, -5));
      if (Number.isInteger(v) && v > max) max = v;
    }
  } catch {
    /* no records yet */
  }
  return max;
}

/** A record by its id, `<session>-<n>`, or a unique prefix of either. */
export function findRecord(paths: Paths, id: string): Found | { error: string } {
  const all = listRecords(paths);
  const exact = all.filter((f) => f.rec.id === id || `${f.rec.session}-${f.rec.turn}` === id);
  if (exact.length === 1) return exact[0];
  const pre = all.filter((f) => f.rec.id.startsWith(id) || `${f.rec.session}-${f.rec.turn}`.startsWith(id));
  if (pre.length === 1) return pre[0];
  if (!pre.length) return { error: `no turn record matches ${id}` };
  return { error: `${id} matches ${pre.length} turns; give more of the id` };
}

/** Read-modify-write one record with an atomic rename. Returns false when it is gone. */
export function updateRecord(file: string, fn: (r: TurnRecord) => TurnRecord | null): boolean {
  const rec = readRecord(file);
  if (!rec) return false;
  const next = fn(rec);
  if (!next) return true;
  atomicWrite(file, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
  return true;
}

export function markReviewed(file: string, at: string | null): boolean {
  return updateRecord(file, (r) => ({ ...r, reviewed: at ? { at } : null }));
}

// ---------- known repos ----------

export type RepoEntry = { key: string; root: string; worktrees: string[]; first: string; last: string };

export function readRepos(paths: Paths): Record<string, RepoEntry> {
  try {
    const d = JSON.parse(fs.readFileSync(reposFile(paths), 'utf8'));
    return d && typeof d.repos === 'object' ? d.repos : {};
  } catch {
    return {};
  }
}

/** Remember a repo and worktree; writes only when something is new (rare). */
export function noteRepo(paths: Paths, repo: { key: string; root: string; worktree: string }, at: string): void {
  const all = readRepos(paths);
  const e = all[repo.key];
  if (e && e.worktrees.includes(repo.worktree) && e.last.slice(0, 10) === at.slice(0, 10)) return;
  all[repo.key] = { key: repo.key, root: repo.root, worktrees: [...new Set([...(e?.worktrees ?? []), repo.worktree])], first: e?.first ?? at, last: at };
  fs.mkdirSync(paths.stateDir, { recursive: true, mode: 0o700 });
  atomicWrite(reposFile(paths), JSON.stringify({ v: 1, repos: all }, null, 2) + '\n', { mode: 0o600 });
}

// ---------- snapshot log ----------

export type SnapLog = { ts: string; key: string; kind: 'start' | 'stop'; ms: number; partial: boolean; excluded?: number; error?: string; files?: number };

const SNAP_LOG_MAX = 512 * 1024;

export function appendSnapLog(paths: Paths, e: SnapLog): void {
  const file = snapLogFile(paths);
  fs.mkdirSync(paths.stateDir, { recursive: true, mode: 0o700 });
  try {
    if (fs.statSync(file).size > SNAP_LOG_MAX) {
      const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
      atomicWrite(file, lines.slice(-Math.floor(lines.length / 2)).join('\n') + '\n', { mode: 0o600 });
    }
  } catch {
    /* new file */
  }
  fs.appendFileSync(file, JSON.stringify(e) + '\n', { mode: 0o600 });
}

export function readSnapLog(paths: Paths): SnapLog[] {
  try {
    return fs
      .readFileSync(snapLogFile(paths), 'utf8')
      .split('\n')
      .filter(Boolean)
      .flatMap((l) => {
        try {
          return [JSON.parse(l)];
        } catch {
          return [];
        }
      });
  } catch {
    return [];
  }
}
