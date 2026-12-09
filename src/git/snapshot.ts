// Turn snapshots inside the repo's own .git (docs/05 §Capture). A snapshot is a commit of the
// whole worktree, built in a temp copy of the user's index, so the user's index, HEAD, branch,
// reflog and stash never change:
//   cp <index> T; GIT_INDEX_FILE=T git add -A -- . ':(exclude…)'; write-tree; commit-tree; update-ref
// Untracked files over the size cap and LFS paths are left out; ignored files never go in.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { GitExec } from './exec.ts';
import { SAFE_CONFIG, gitOk } from './exec.ts';

/** Who the snapshot commits are by (commit-tree needs an identity; the user's is not used). */
export const IDENTITY: Record<string, string> = {
  GIT_AUTHOR_NAME: 'snowy',
  GIT_AUTHOR_EMAIL: 'snowy@localhost',
  GIT_COMMITTER_NAME: 'snowy',
  GIT_COMMITTER_EMAIL: 'snowy@localhost',
};

export const REF_PREFIX = 'refs/snowy/';
export const TURN_REF_PREFIX = 'refs/snowy/t/';

export type SnapOpts = {
  worktree: string;
  /** parent commit: 'HEAD' (resolved here) for a start snapshot, the start commit for a stop snapshot */
  parent: string | null;
  message: string;
  /** time budget for the whole snapshot (docs/05: 2 s, then `partial`) */
  budgetMs: number;
  /** untracked files above this size stay out (docs/05: 10 MB) */
  maxUntrackedBytes: number;
  /** partial mode: start from baseTree and add only these worktree-relative paths */
  only?: { baseTree: string; paths: string[] };
  /** when the full `git add` runs out of budget, fall back to this instead of the index as it is */
  fallback?: { baseTree: string; paths: string[] };
  /** also report submodules with uncommitted content (stop snapshots) */
  submodules?: boolean;
  tmpDir?: string;
};

export type Snap = {
  commit: string;
  tree: string;
  /** HEAD when the snapshot ran (null on an unborn branch) */
  head: string | null;
  ms: number;
  partial: boolean;
  /** untracked files left out for size */
  excluded: number;
  submoduleDirty: boolean;
  /** git add reported files it could not read */
  warning?: string;
};

const indexCache = new Map<string, string>();

/** Absolute path of the worktree's index (`git rev-parse --git-path index`), cached. */
async function indexPath(git: GitExec, worktree: string): Promise<string> {
  const hit = indexCache.get(worktree);
  if (hit) return hit;
  const p = await gitOk(git, ['rev-parse', '--path-format=absolute', '--git-path', 'index'], { cwd: worktree, timeoutMs: 2000 });
  if (indexCache.size > 200) indexCache.clear();
  indexCache.set(worktree, p);
  return p;
}

export async function headCommit(git: GitExec, worktree: string): Promise<string | null> {
  const r = await git(['rev-parse', '-q', '--verify', 'HEAD^{commit}'], { cwd: worktree, timeoutMs: 2000 });
  return r.code === 0 ? r.stdout.toString('utf8').trim() || null : null;
}

function rmTemp(t: string): void {
  for (const f of [t, `${t}.lock`]) fs.rmSync(f, { force: true });
}

/** Paths of submodules (from .gitmodules) whose worktree has changes; [] when there are none. */
async function dirtySubmodules(git: GitExec, worktree: string, env: Record<string, string>, timeoutMs: number): Promise<string[]> {
  if (!fs.existsSync(path.join(worktree, '.gitmodules'))) return [];
  const cfg = await git(['config', '-f', '.gitmodules', '--get-regexp', '^submodule\\..*\\.path$'], { cwd: worktree, timeoutMs });
  const paths = cfg.stdout
    .toString('utf8')
    .split('\n')
    .map((l) => l.slice(l.indexOf(' ') + 1).trim())
    .filter((l) => l && !l.startsWith('submodule.'));
  if (!paths.length) return [];
  const r = await git([...SAFE_CONFIG, 'diff-files', '--name-only', '-z', '--ignore-submodules=none', '--', ...paths.map((p) => `:(literal)${p}`)], { cwd: worktree, env, timeoutMs });
  return r.code === 0 ? r.stdout.toString('utf8').split('\0').filter(Boolean) : [];
}

/** Take one snapshot. Throws when no commit could be made (the caller records the error). */
export async function snapshot(git: GitExec, o: SnapOpts): Promise<Snap> {
  const t0 = performance.now();
  const left = (): number => Math.max(50, o.budgetMs - (performance.now() - t0));
  const tmp = path.join(o.tmpDir ?? os.tmpdir(), `snowy-index-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  const env = { GIT_INDEX_FILE: tmp };
  const cwd = o.worktree;
  let partial = false;
  let excluded = 0;
  let warning: string | undefined;
  let submoduleDirty = false;
  try {
    const head = await headCommit(git, cwd);
    const parent = o.parent === 'HEAD' ? head : o.parent;
    const addOnly = async (only: { baseTree: string; paths: string[] }): Promise<void> => {
      partial = true;
      await gitOk(git, [...SAFE_CONFIG, 'read-tree', only.baseTree], { cwd, env, timeoutMs: Math.max(left(), 1000) });
      if (only.paths.length) {
        const r = await git([...SAFE_CONFIG, 'add', '-A', '--ignore-errors', '--pathspec-from-file=-', '--pathspec-file-nul'], {
          cwd,
          env,
          input: only.paths.map((p) => `:(literal)${p}`).join('\0'),
          timeoutMs: Math.max(left(), 1000),
        });
        if (r.code !== 0) warning = r.stderr.split('\n')[0] || `git add exit ${r.code}`;
      }
    };
    if (o.only) await addOnly(o.only);
    else {
      const idx = await indexPath(git, cwd);
      // inherit the stat cache, untracked cache and fsmonitor state: a cold index costs 40-82 s on 30k files
      const copy = (): void => {
        try {
          // Keep the index's own mtime on the copy. Git re-reads "racily clean" entries (changed
          // in the same second the index was written) only when they are not older than the
          // index file; a copy with a fresh mtime would hide same-size edits made in that
          // second. Stat first and go 1 ms earlier: an older stamp only re-reads a few more files.
          const st = fs.statSync(idx);
          fs.copyFileSync(idx, tmp);
          const t = (st.mtimeMs - 1) / 1000;
          fs.utimesSync(tmp, t, t);
        } catch (e: any) {
          if (e.code !== 'ENOENT') throw e; // a fresh repo has no index yet
        }
      };
      copy();
      const big: string[] = [];
      const ls = await git([...SAFE_CONFIG, 'ls-files', '-o', '--exclude-standard', '-z'], { cwd, env, timeoutMs: left() });
      if (ls.timedOut) {
        partial = true;
        if (o.fallback) await addOnly(o.fallback);
      }
      else if (ls.code === 0) {
        for (const p of ls.stdout.toString('utf8').split('\0')) {
          if (!p) continue;
          try {
            const st = fs.lstatSync(path.join(cwd, p));
            if (st.isFile() && st.size > o.maxUntrackedBytes) big.push(p);
          } catch {
            /* gone already */
          }
        }
      }
      if (!partial) {
        const specs = ['.', ':(exclude,attr:filter=lfs)', ...big.map((p) => `:(exclude,literal)${p}`)];
        const add = await git([...SAFE_CONFIG, 'add', '-A', '--ignore-errors', '--pathspec-from-file=-', '--pathspec-file-nul'], { cwd, env, input: specs.join('\0'), timeoutMs: left() });
        if (add.timedOut) {
          // killed before it renamed its lock into place: the temp index is still the copy
          partial = true;
          rmTemp(tmp);
          if (o.fallback) await addOnly(o.fallback);
          else copy();
        } else if (add.code !== 0) warning = add.stderr.split('\n')[0] || `git add exit ${add.code}`;
      }
      excluded = big.length;
    }
    if (o.submodules && !partial) submoduleDirty = (await dirtySubmodules(git, cwd, env, left())).length > 0;
    const tree = await gitOk(git, [...SAFE_CONFIG, 'write-tree'], { cwd, env, timeoutMs: Math.max(left(), 1000) });
    const commit = await gitOk(git, [...SAFE_CONFIG, 'commit-tree', tree, ...(parent ? ['-p', parent] : []), '--no-gpg-sign', '-m', o.message], {
      cwd,
      env: { ...env, ...IDENTITY },
      timeoutMs: Math.max(left(), 1000),
    });
    return { commit, tree, head, ms: Math.round(performance.now() - t0), partial, excluded, submoduleDirty, ...(warning ? { warning } : {}) };
  } finally {
    rmTemp(tmp);
  }
}

// ---------- refs ----------

export type RefOp = { ref: string; commit: string } | { ref: string; delete: true };

/** Apply ref updates and deletes in one `git update-ref --stdin` (no hooks, no reflog outside refs/heads). */
export async function updateRefs(git: GitExec, worktree: string, ops: RefOp[]): Promise<void> {
  if (!ops.length) return;
  const input = ops.map((o) => ('delete' in o ? `delete ${o.ref}\n` : `update ${o.ref} ${o.commit}\n`)).join('');
  await gitOk(git, [...SAFE_CONFIG, 'update-ref', '--stdin'], { cwd: worktree, input, timeoutMs: 10_000 });
}

export type RefInfo = { ref: string; commit: string; time: number };

export async function listRefs(git: GitExec, worktree: string, prefix = REF_PREFIX): Promise<RefInfo[]> {
  const out = await gitOk(git, ['for-each-ref', '--format=%(refname)%00%(objectname)%00%(committerdate:unix)', prefix], { cwd: worktree, timeoutMs: 10_000 });
  return out
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      const [ref, commit, t] = l.split('\0');
      return { ref, commit, time: Number(t) * 1000 };
    });
}

/** Bytes of objects reachable only from refs/snowy/* (git rev-list --disk-usage, git ≥ 2.31). */
export async function snowyDiskUsage(git: GitExec, worktree: string, timeoutMs = 5000): Promise<number | null> {
  const r = await git(['rev-list', '--objects', '--disk-usage', '--glob=refs/snowy/*', '--not', '--branches', '--tags', '--remotes'], { cwd: worktree, timeoutMs });
  return r.code === 0 ? Number(r.stdout.toString('utf8').trim()) || 0 : null;
}

// ---------- diff ----------

export type DiffEntry = { path: string; from?: string; status: string; add: number; del: number; binary: boolean; gitlink: boolean };

/** `git diff-tree -r -M -z --raw --numstat <a> <b>`, parsed. */
export async function diffTree(git: GitExec, worktree: string, a: string, b: string): Promise<DiffEntry[]> {
  const r = await git(['diff-tree', '-r', '-M', '-z', '--raw', '--numstat', a, b], { cwd: worktree, timeoutMs: 10_000 });
  if (r.code !== 0) throw new Error(`git diff-tree failed: ${r.stderr.split('\n')[0]}`);
  return parseDiffTree(r.stdout.toString('utf8'));
}

export function parseDiffTree(out: string): DiffEntry[] {
  const t = out.split('\0');
  const entries: DiffEntry[] = [];
  const byPath = new Map<string, DiffEntry>();
  let i = 0;
  while (i < t.length && t[i].startsWith(':')) {
    const meta = t[i].slice(1).split(' ');
    const status = meta[4] ?? 'M';
    const renamed = status[0] === 'R' || status[0] === 'C';
    const src = t[i + 1];
    const dst = renamed ? t[i + 2] : src;
    i += renamed ? 3 : 2;
    const e: DiffEntry = { path: dst, status: status[0], add: 0, del: 0, binary: false, gitlink: meta[0] === '160000' || meta[1] === '160000' };
    if (renamed) e.from = src;
    entries.push(e);
    byPath.set(dst, e);
  }
  while (i < t.length) {
    const tok = t[i];
    if (!tok) {
      i++;
      continue;
    }
    const [a, d, p] = tok.split('\t');
    let dst = p;
    if (p === '') {
      dst = t[i + 2];
      i += 3;
    } else i += 1;
    const e = byPath.get(dst);
    if (!e) continue;
    if (a === '-' || d === '-') e.binary = true;
    else {
      e.add = Number(a) || 0;
      e.del = Number(d) || 0;
    }
  }
  return entries;
}

// ---------- names ----------

/**
 * The 8 characters that name a session in refs/snowy/t/<session8>/…: the first 8 hex digits of
 * a random (v4) UUID. Codex session ids are UUIDv7, whose first 8 digits are a timestamp shared
 * by every session started within the same ~65 s, so for v7 the last 8 (random) digits are used.
 * Anything that is not a UUID gets 8 hex digits of its sha256.
 */
export function session8(id: string): string {
  const hex = id.toLowerCase().replace(/-/g, '');
  if (/^[0-9a-f]{32}$/.test(hex)) return hex[12] === '7' ? hex.slice(-8) : hex.slice(0, 8);
  return crypto.createHash('sha256').update(id).digest('hex').slice(0, 8);
}

export const turnRef = (session: string, n: number, kind: 'start' | 'stop'): string => `${TURN_REF_PREFIX}${session8(session)}/${n}/${kind}`;
