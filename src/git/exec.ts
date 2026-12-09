// Runs git for the turn snapshots. One injectable function (tests can wrap or fake it), a
// time budget per call, and an environment that never takes optional locks, never prompts
// and never pages: GIT_OPTIONAL_LOCKS=0 keeps any status-like read from rewriting the
// user's index (https://git-scm.com/docs/git#Documentation/git.txt-GITOPTIONALLOCKS).
import { spawn } from 'node:child_process';

export type GitResult = { code: number; stdout: Buffer; stderr: string; ms: number; timedOut: boolean };
export type GitOpts = { cwd: string; env?: Record<string, string>; input?: string | Buffer; timeoutMs?: number };
/** Runs `git <args>`; resolves on any exit (check `code`), rejects only when git cannot start. */
export type GitExec = (args: string[], opts: GitOpts) => Promise<GitResult>;

export const SAFE_ENV: Record<string, string> = {
  GIT_OPTIONAL_LOCKS: '0',
  GIT_TERMINAL_PROMPT: '0',
  GIT_PAGER: 'cat',
  PAGER: 'cat',
  GIT_EDITOR: 'true',
};

/**
 * `-c` options for every snapshot command: no repository hooks (update-ref would run a
 * reference-transaction hook), no auto gc or maintenance, no embedded-repo advice.
 */
export const SAFE_CONFIG = ['-c', 'core.hooksPath=/dev/null', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', '-c', 'advice.addEmbeddedRepo=false'];

export function gitExec(base: NodeJS.ProcessEnv = process.env, bin = 'git'): GitExec {
  return (args, opts) =>
    new Promise((resolve, reject) => {
      const t0 = performance.now();
      const env: NodeJS.ProcessEnv = { ...base, ...SAFE_ENV, ...(opts.env ?? {}) };
      // GIT_INDEX_FILE only when the caller sets it: an inherited one would point at someone else's index
      if (!opts.env?.GIT_INDEX_FILE) delete env.GIT_INDEX_FILE;
      const p = spawn(bin, args, { cwd: opts.cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
      const out: Buffer[] = [];
      let err = '';
      let timedOut = false;
      const timer = opts.timeoutMs
        ? setTimeout(() => {
            timedOut = true;
            p.kill('SIGKILL');
          }, Math.max(1, opts.timeoutMs))
        : null;
      p.stdout.on('data', (c: Buffer) => out.push(c));
      p.stderr.on('data', (c: Buffer) => {
        if (err.length < 4000) err += c.toString('utf8');
      });
      p.on('error', (e) => {
        if (timer) clearTimeout(timer);
        reject(e);
      });
      p.on('close', (code) => {
        if (timer) clearTimeout(timer);
        resolve({ code: code ?? -1, stdout: Buffer.concat(out), stderr: err.trim(), ms: performance.now() - t0, timedOut });
      });
      p.stdin.on('error', () => {});
      p.stdin.end(opts.input ?? '');
    });
}

/** Run and require exit 0; returns trimmed stdout. */
export async function gitOk(git: GitExec, args: string[], opts: GitOpts): Promise<string> {
  const r = await git(args, opts);
  if (r.timedOut) throw new Error(`git ${args.find((a) => !a.startsWith('-') && !a.includes('=')) ?? ''} timed out`);
  if (r.code !== 0) throw new Error(`git ${args.filter((a) => a !== '-c' && !a.includes('=')).slice(0, 2).join(' ')} failed: ${r.stderr.split('\n')[0] || `exit ${r.code}`}`);
  return r.stdout.toString('utf8').trim();
}
