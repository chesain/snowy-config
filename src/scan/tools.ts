// The outside world for the scanners and the cross-model reviewer, in one injectable
// object: finding programs on PATH, running them, and HTTP. The real implementations
// are used only when SNOWY_HOME is the real home (the herdr rule); a trial or test home
// gets a disabled set unless one is injected, so tests can never reach the network,
// run a model CLI or spend money.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Paths } from '../core/paths.ts';

export type ExecResult = { code: number; stdout: string; stderr: string };
export type ExecOpts = { cwd: string; input?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number };
/** Runs a program without a shell. Rejects with code ENOENT when it isn't installed. */
export type ExecRunner = (cmd: string, args: string[], opts: ExecOpts) => Promise<ExecResult>;

export type Http = {
  getJson: (url: string) => Promise<any>;
  postJson: (url: string, body: unknown) => Promise<any>;
};

export type ScanTools = {
  /** absolute path of a program on PATH, or null */
  which: (cmd: string) => string | null;
  exec: ExecRunner;
  /** null = no network (trial home or --offline) */
  http: Http | null;
  /** why the tools are limited, for notes */
  limited?: string;
};

export function whichOnPath(envPath: string | undefined): (cmd: string) => string | null {
  return (cmd) => {
    for (const dir of (envPath ?? '').split(path.delimiter)) {
      if (!dir) continue;
      const p = path.join(dir, cmd);
      try {
        fs.accessSync(p, fs.constants.X_OK);
        if (fs.statSync(p).isFile()) return p;
      } catch {
        /* not here */
      }
    }
    return null;
  };
}

export const realExec: ExecRunner = (cmd, args, opts) =>
  new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env ?? process.env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let killed = false;
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          killed = true;
          child.kill('SIGTERM');
        }, opts.timeoutMs)
      : null;
    child.stdout.setEncoding('utf8').on('data', (d) => (stdout += d));
    child.stderr.setEncoding('utf8').on('data', (d) => (stderr += d));
    child.on('error', (e) => {
      if (timer) clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      if (killed) reject(Object.assign(new Error(`${cmd} timed out after ${Math.round((opts.timeoutMs ?? 0) / 1000)} s`), { code: 'ETIMEDOUT' }));
      else resolve({ code: code ?? 1, stdout, stderr });
    });
    child.stdin.on('error', () => {
      /* the program may exit before reading stdin */
    });
    child.stdin.end(opts.input ?? '');
  });

async function fetchJson(url: string, init: RequestInit): Promise<any> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(60_000), headers: { 'User-Agent': 'snowy-scan', Accept: 'application/json', ...(init.headers ?? {}) } });
  if (!res.ok) throw new Error(`${init.method ?? 'GET'} ${url} returned HTTP ${res.status}`);
  return res.json();
}

export const realHttp: Http = {
  getJson: (url) => fetchJson(url, { method: 'GET' }),
  postJson: (url, body) => fetchJson(url, { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }),
};

const disabledExec: ExecRunner = async (cmd) => {
  throw Object.assign(new Error(`${cmd} is never run outside the real home (SNOWY_HOME is a trial home)`), { code: 'ENOENT' });
};

/** The tools to use: injected ones, else the real ones in the real home, else none. */
export function toolsFor(paths: Paths, envPath: string | undefined, injected?: ScanTools | null): ScanTools {
  if (injected) return injected;
  if (paths.isRealHome) return { which: whichOnPath(envPath), exec: realExec, http: realHttp };
  return { which: () => null, exec: disabledExec, http: null, limited: 'SNOWY_HOME is a trial home, so no program is run and nothing is fetched' };
}
