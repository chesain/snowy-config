// The two git calls Snowy Turns makes: `rev-parse` (which repo a folder is) and `cat-file blob`
// (a file's bytes at a snapshot). Neither runs anything the repository configures (no hooks,
// filters, pager or fsmonitor), so both are safe in Restricted Mode.
import { execFile } from 'node:child_process';
import { REV_PARSE_ARGS, parseRevParse } from './core.ts';
import type { RepoInfo } from './core.ts';

const ENV = { GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat' };
const SAFE = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null'];

export type GitRun = (args: string[], cwd: string, maxBuffer?: number) => Promise<Buffer>;

export const runGit: GitRun = (args, cwd, maxBuffer = 64 * 1024 * 1024) =>
  new Promise((resolve, reject) => {
    execFile('git', [...SAFE, ...args], { cwd, env: { ...process.env, ...ENV }, encoding: 'buffer', maxBuffer, timeout: 15_000 }, (err, stdout, stderr) => {
      if (err) reject(Object.assign(err, { stderr: String(stderr ?? '') }));
      else resolve(stdout);
    });
  });

/** The repo a folder belongs to, keyed exactly as snowy's daemon keys it; null outside git. */
export async function repoOf(folder: string, git: GitRun = runGit): Promise<RepoInfo | null> {
  try {
    return parseRevParse((await git(REV_PARSE_ARGS, folder, 1024 * 1024)).toString('utf8'));
  } catch {
    return null;
  }
}

/** A file's bytes at a commit; empty when the path is not in that commit (added or deleted files). */
export async function blobAt(repo: string, commit: string, rel: string, git: GitRun = runGit): Promise<Buffer> {
  try {
    return await git(['cat-file', 'blob', `${commit}:${rel}`], repo);
  } catch (e: any) {
    const msg = String(e?.stderr ?? '');
    if (/does not exist|exists on disk, but not in|not a valid object name|bad revision|Not a valid object/i.test(msg)) return Buffer.alloc(0);
    throw new Error(`git cat-file ${commit.slice(0, 10)}:${rel} failed: ${msg.split('\n')[0] || e?.message}`);
  }
}
