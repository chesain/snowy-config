// cwd → repo { root, worktree, branch, key }, with one `git rev-parse` per cwd and a cache.
// GIT_OPTIONAL_LOCKS=0 so git never takes the index lock while an agent works.
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';
import type { Repo } from './event.ts';

/** Runs `git <args>` in cwd; resolves stdout, rejects on a non-zero exit. Injectable for tests. */
export type GitRunner = (args: string[], cwd: string) => Promise<string>;

export const realGit: GitRunner = (args, cwd) =>
  new Promise((resolve, reject) => {
    execFile('git', args, { cwd, timeout: 2000, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' } }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });

export type RepoLookup = ((cwd: string) => Promise<Repo | null>) & { size: () => number };

/** Cached lookup; entries live ttlMs (branches change), at most 500 cwds. */
export function repoLookup(git: GitRunner = realGit, ttlMs = 30_000, now: () => number = Date.now): RepoLookup {
  const cache = new Map<string, { at: number; p: Promise<Repo | null> }>();
  const fn = (cwd: string): Promise<Repo | null> => {
    if (!cwd || !path.isAbsolute(cwd)) return Promise.resolve(null);
    const hit = cache.get(cwd);
    if (hit && now() - hit.at < ttlMs) return hit.p;
    const p = git(['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir', '--abbrev-ref', 'HEAD'], cwd).then(
      (out) => {
        const [top, common, branch] = out.split('\n').map((s) => s.trim());
        if (!top || !common) return null;
        const root = path.basename(common) === '.git' ? path.dirname(common) : common;
        const key = crypto.createHash('sha256').update(common).digest('hex').slice(0, 12);
        return { root, worktree: top, branch: branch && branch !== 'HEAD' ? branch : null, key };
      },
      () => null,
    );
    if (cache.size >= 500) cache.delete(cache.keys().next().value!);
    cache.set(cwd, { at: now(), p });
    return p;
  };
  return Object.assign(fn, { size: () => cache.size });
}
