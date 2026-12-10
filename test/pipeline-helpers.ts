// Helpers for the Slice 4 tests: in-process daemons in throwaway homes, short runtime dirs
// (a unix socket path must fit in 104 bytes), fixtures, the built client, and cleanup of every
// daemon process a test starts.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { FIX, ROOT, makeHome } from './helpers.ts';
import { resolvePaths } from '../src/core/paths.ts';
import type { Paths } from '../src/core/paths.ts';
import { Daemon } from '../src/daemon/server.ts';
import type { Consumer } from '../src/daemon/bus.ts';
import type { GitRunner } from '../src/pipeline/repo.ts';
import { builtinConsumers } from '../src/consumers/index.ts';
import { buildClient } from '../src/pipeline/build.ts';

export const CLAUDE_FIX = path.join(FIX, 'claude-2.1.339');
export const CODEX_FIX = path.join(FIX, 'codex-0.174.0');
export const SNOWY_BIN = path.join(ROOT, 'bin', 'snowy');
export const SH_CLIENT = path.join(ROOT, 'shim', 'snowy-hook.sh');

// Unix sockets need short paths, so these folders skip helpers.ts's TMP_ROOT; they still follow
// SNOWY_TEST_TMP (Codex sessions in this repo set it: see .codex/config.toml).
const SHORT_TMP = process.env.SNOWY_TEST_TMP || os.tmpdir();
fs.mkdirSync(SHORT_TMP, { recursive: true });
const SHORT_BASE = fs.mkdtempSync(path.join(SHORT_TMP, 'snw-'));
const pidsToKill = new Set<number>();
process.on('exit', () => {
  for (const pid of pidsToKill) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* gone */
    }
  }
  if (process.env.SNOWY_TEST_KEEP !== '1') fs.rmSync(SHORT_BASE, { recursive: true, force: true });
});

/** A short runtime dir for one test (socket paths must stay under 104 bytes). */
export function shortRuntime(): string {
  return fs.mkdtempSync(path.join(SHORT_BASE, 'r'));
}

export function fixture(agent: 'claude' | 'codex', event: string): string {
  return fs.readFileSync(path.join(agent === 'claude' ? CLAUDE_FIX : CODEX_FIX, `${event}.json`), 'utf8');
}

export const fakeGit: GitRunner = async (_args, cwd) => {
  if (cwd.startsWith('/Users/dev/proj')) return '/Users/dev/proj\n/Users/dev/proj/.git\nmain\n';
  throw new Error('not a git repository');
};

export type Env = NodeJS.ProcessEnv;

/** A trial home + short runtime dir; env for the CLI, the daemon and the client. */
export function pipelineHome(opts: { settings?: string | null } = {}): { home: string; rt: string; env: Env; paths: Paths } {
  const home = makeHome({ settings: opts.settings });
  const rt = shortRuntime();
  const env: Env = {
    PATH: process.env.PATH,
    HOME: home,
    SNOWY_HOME: home,
    SNOWY_RUNTIME_DIR: rt,
    SNOWY_REPO_DIR: path.join(FIX, 'repo'),
    SNOWY_OVERLAY_DIR: path.join(FIX, 'overlay'),
    SNOWY_AGENT_VERSIONS: 'claude=2.1.339,codex=0.174.0',
    SNOWY_PORT: '0',
  };
  return { home, rt, env, paths: resolvePaths(env) };
}

export type TestDaemon = {
  daemon: Daemon;
  paths: Paths;
  home: string;
  env: Env;
  port: number;
  /** POST over TCP the way Claude's http hook does */
  post: (agent: string, event: string, body: string, headers?: Record<string, string>) => Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }>;
  raw: (opts: http.RequestOptions, body?: string) => Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }>;
  stop: () => Promise<void>;
};

export async function startDaemon(opts: { consumers?: Consumer[]; builtins?: boolean; config?: any } = {}): Promise<TestDaemon> {
  const h = pipelineHome();
  if (opts.config) {
    fs.mkdirSync(path.dirname(h.paths.pipelineConfig), { recursive: true });
    fs.writeFileSync(h.paths.pipelineConfig, JSON.stringify(opts.config));
  }
  const daemon = new Daemon({
    paths: h.paths,
    env: h.env,
    port: 0,
    consumers: [...(opts.builtins === false ? [] : builtinConsumers()), ...(opts.consumers ?? [])],
    git: fakeGit,
    versions: (a) => (a === 'claude' ? '2.1.339' : '0.174.0'),
  });
  await daemon.start();
  const raw = (o: http.RequestOptions, body?: string): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> =>
    new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: daemon.port, agent: false, ...o }, (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (data += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: data, headers: res.headers }));
      });
      req.on('error', reject);
      req.end(body);
    });
  const post = (agent: string, event: string, body: string, headers: Record<string, string> = {}) =>
    raw({ method: 'POST', path: `/v1/hook/${agent}/${event}`, headers: { 'X-Snowy': '1', 'Content-Type': 'application/json', ...headers } }, body);
  return { daemon, paths: h.paths, home: h.home, env: h.env, port: daemon.port, post, raw, stop: () => daemon.stop('test') };
}

let built: string | null = null;
/** The C client, built once per test process with the real cc into build/. */
export function clientBin(): string {
  if (!built) {
    const b = buildClient(resolvePaths({ SNOWY_HOME: makeHome() }));
    if (b.kind !== 'c') throw new Error(`cc build failed: ${b.note}`);
    built = b.file;
  }
  return built;
}

export type ClientRun = { code: number; stdout: string; stderr: string; ms: number };

/** Run the hook client (C binary or the sh fallback) with a payload on stdin. */
export function runClient(bin: string, args: string[], body: string, env: Env, timeoutMs = 15_000): Promise<ClientRun> {
  return new Promise((resolve) => {
    const t = performance.now();
    const [cmd, pre] = bin.endsWith('.sh') ? ['/bin/sh', [bin]] : [bin, []];
    const p = spawn(cmd, [...pre, ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    p.stdout.on('data', (c) => (stdout += c));
    p.stderr.on('data', (c) => (stderr += c));
    const timer = setTimeout(() => p.kill('SIGKILL'), timeoutMs);
    p.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout, stderr, ms: performance.now() - t });
    });
    p.stdin.on('error', () => {});
    p.stdin.end(body);
  });
}

/** Stop a daemon process started through the CLI or the client in this runtime dir; remember it for exit cleanup. */
export function killDaemonIn(rt: string): void {
  try {
    const pid = Number(fs.readFileSync(path.join(rt, 'daemon.pid'), 'utf8'));
    if (pid > 0) {
      pidsToKill.add(pid);
      process.kill(pid, 'SIGTERM');
      for (let i = 0; i < 100; i++) {
        try {
          process.kill(pid, 0);
        } catch {
          break;
        }
        spawnSync('sleep', ['0.03']);
      }
    }
  } catch {
    /* none */
  }
}

/** pid of a process that has already exited */
export function deadPid(): number {
  const r = spawnSync('/bin/sh', ['-c', 'echo $$']);
  return Number(String(r.stdout).trim());
}

export async function waitFor(fn: () => boolean, ms = 3000): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return fn();
}
