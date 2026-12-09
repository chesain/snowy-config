// `snowy daemon start|stop|status|restart`: manage the daemon from the CLI, and a small HTTP
// client over the unix socket for the CLI, doctor and tests.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { Paths } from '../core/paths.ts';
import { tilde } from '../core/paths.ts';
import type { Output } from '../core/redact.ts';
import { crashedPath, logPath, pidPath, readPipelineConfig, socketPath } from './config.ts';

export const MAIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'cli', 'main.ts');

export type SockReply = { status: number; headers: http.IncomingHttpHeaders; body: string };

/** One request to the daemon over its unix socket. Rejects when it does not answer in time. */
export function sockRequest(paths: Paths, method: string, p: string, body?: string, headers: Record<string, string> = {}, timeoutMs = 2000): Promise<SockReply> {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: socketPath(paths), method, path: p, headers: { 'X-Snowy': '1', Host: 'snowy', ...(body !== undefined ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : {}), ...headers }, timeout: timeoutMs }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: data }));
    });
    req.on('timeout', () => req.destroy(new Error('the daemon did not answer in time')));
    req.on('error', reject);
    req.end(body);
  });
}

export type DaemonState = {
  state: 'running' | 'stopped' | 'crashed' | 'unresponsive';
  pid: number | null;
  /** pid file mtime: the last heartbeat */
  lastAlive: string | null;
  health: any | null;
  /** a crash the hook client already reported (daemon.crashed) */
  reportedCrash: string | null;
};

/** kill(pid, 0): the process exists (EPERM: it does, but is someone else's). */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e.code === 'EPERM';
  }
}

export function readPid(paths: Paths): { pid: number | null; mtime: Date | null } {
  try {
    const pid = Number(fs.readFileSync(pidPath(paths), 'utf8').trim());
    return { pid: Number.isInteger(pid) && pid > 0 ? pid : null, mtime: fs.statSync(pidPath(paths)).mtime };
  } catch {
    return { pid: null, mtime: null };
  }
}

export async function daemonState(paths: Paths): Promise<DaemonState> {
  const { pid, mtime } = readPid(paths);
  let reportedCrash: string | null = null;
  try {
    reportedCrash = fs.statSync(crashedPath(paths)).mtime.toISOString();
  } catch {
    /* none */
  }
  const health = (await getJson(paths, '/v1/health')) ?? null;
  const base = { pid: health?.pid ?? pid, lastAlive: mtime?.toISOString() ?? null, health, reportedCrash };
  if (health) return { state: 'running', ...base };
  if (pid === null) return { state: 'stopped', ...base };
  return { state: pidAlive(pid) ? 'unresponsive' : 'crashed', ...base };
}

/** GET a daemon route (1.5 s): its JSON on a 200, else undefined. */
async function getJson(paths: Paths, route: string): Promise<any> {
  try {
    const r = await sockRequest(paths, 'GET', route, undefined, {}, 1500);
    if (r.status === 200) return JSON.parse(r.body);
  } catch {
    /* not answering */
  }
  return undefined;
}

/** Ask a running daemon (one that answers on this home's socket) to re-read its switches (SIGHUP starts consumers switched on since). */
export async function reloadDaemon(paths: Paths, o: Output, label: string): Promise<void> {
  const st = await daemonState(paths);
  if (st.state !== 'running' || !st.pid) return;
  try {
    process.kill(st.pid, 'SIGHUP');
    o.out(`${label}: the running daemon (pid ${st.pid}) re-read its switches`);
  } catch (e: any) {
    o.err(`warning: could not signal the daemon (${e.code ?? e.message}); run \`snowy daemon restart\``);
  }
}

/** For doctor: a consumer as the running daemon reports it, and its route's JSON (`live`) when it is on and answers. */
export async function probeConsumer(paths: Paths, st: DaemonState, name: string, route: string): Promise<{ c: any; live?: any }> {
  const c = st.health?.consumers?.find((x: any) => x.name === name);
  return { c, live: c?.enabled ? await getJson(paths, route) : undefined };
}

export type ConsumerState = { config: boolean | null; daemon: string; enabled: boolean | null; handled: number; dropped: number; errors: number };

/** probeConsumer plus the consumer's switch in pipeline.json, in the shape doctor prints. */
export async function consumerState(paths: Paths, name: string, st: DaemonState, route: string): Promise<{ c: ConsumerState; live: any | null }> {
  const cfg = readPipelineConfig(paths);
  const { c, live } = await probeConsumer(paths, st, name, route);
  return { c: { config: Object.hasOwn(cfg.consumers, name) ? cfg.consumers[name] : null, daemon: st.state, enabled: c ? !!c.enabled : null, handled: c?.handled ?? 0, dropped: c?.dropped ?? 0, errors: c?.errors ?? 0 }, live: live ?? null };
}

/** A consumer's switch in pipeline.json, as doctor prints it. */
export const switchText = (c: boolean | null): string => (c === true ? 'on' : c === false ? 'off' : 'off (default)');

async function waitFor(fn: () => Promise<boolean> | boolean, ms: number): Promise<boolean> {
  const until = Date.now() + ms;
  for (;;) {
    if (await fn()) return true;
    if (Date.now() > until) return false;
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** Start `snowy daemon run` detached (its own session, output to the daemon log); wait until it answers. */
export async function daemonStart(paths: Paths, env: NodeJS.ProcessEnv, o: Output, opts: { quiet?: boolean; json?: boolean } = {}): Promise<number> {
  const say = (s: string): void => {
    if (!opts.quiet && !opts.json) o.out(s);
  };
  const st = await daemonState(paths);
  if (st.state === 'running') {
    say(`daemon: already running (pid ${st.pid}, 127.0.0.1:${st.health.port})`);
    if (opts.json) o.out(JSON.stringify({ state: 'running', pid: st.pid, port: st.health.port }));
    return 0;
  }
  if (st.state === 'unresponsive') {
    o.err(`snowy: daemon pid ${st.pid} is alive but does not answer on ${tilde(socketPath(paths), paths)}; run \`snowy daemon restart\``);
    return 1;
  }
  if (st.state === 'crashed') {
    say(`daemon: pid ${st.pid} is gone (last alive ${st.lastAlive}); starting a new one`);
    fs.rmSync(pidPath(paths), { force: true });
  }
  fs.mkdirSync(paths.stateDir, { recursive: true, mode: 0o700 });
  const log = fs.openSync(logPath(paths), 'a', 0o600);
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', MAIN, 'daemon', 'run'], { detached: true, stdio: ['ignore', log, log], env });
  fs.closeSync(log);
  let exited: number | null = null;
  child.on('exit', (c) => (exited = c ?? 1));
  child.unref();
  const up = await waitFor(async () => exited !== null || (await daemonState(paths)).state === 'running', 5000);
  const now = await daemonState(paths);
  if (!up || now.state !== 'running') {
    o.err(`snowy: the daemon did not start${exited !== null ? ` (exit ${exited})` : ''}; see ${tilde(logPath(paths), paths)}`);
    return 1;
  }
  say(`daemon: started (pid ${now.pid}, 127.0.0.1:${now.health.port}, ${tilde(socketPath(paths), paths)})`);
  if (opts.json) o.out(JSON.stringify({ state: 'running', pid: now.pid, port: now.health.port }));
  return 0;
}

export async function daemonStop(paths: Paths, o: Output, opts: { quiet?: boolean; json?: boolean } = {}): Promise<number> {
  const say = (s: string): void => {
    if (!opts.quiet && !opts.json) o.out(s);
  };
  const st = await daemonState(paths);
  const pid = st.pid;
  if (st.state === 'stopped' || st.state === 'crashed' || !pid) {
    if (st.state === 'crashed') fs.rmSync(pidPath(paths), { force: true });
    say(`daemon: not running${st.state === 'crashed' ? ' (removed the stale pid file)' : ''}`);
    if (opts.json) o.out(JSON.stringify({ state: 'stopped' }));
    return 0;
  }
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    /* already gone */
  }
  let gone = await waitFor(() => !pidAlive(pid), 3000);
  if (!gone) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* gone */
    }
    gone = await waitFor(() => !pidAlive(pid), 1000);
    fs.rmSync(pidPath(paths), { force: true });
    fs.rmSync(socketPath(paths), { force: true });
  }
  say(gone ? `daemon: stopped (pid ${pid})` : `daemon: pid ${pid} did not stop`);
  if (opts.json) o.out(JSON.stringify({ state: gone ? 'stopped' : 'running', pid }));
  return gone ? 0 : 1;
}

export async function daemonStatus(paths: Paths, o: Output, json: boolean): Promise<number> {
  const st = await daemonState(paths);
  if (json) {
    o.out(JSON.stringify(st, null, 2));
    return 0;
  }
  if (st.state === 'running') {
    const h = st.health;
    o.out(`daemon: running, pid ${h.pid}, up ${h.uptime_s} s, 127.0.0.1:${h.port}, ${tilde(h.socket, paths)}`);
    o.out(`  events ${h.events}, live sessions ${h.sessions.live}, idle ${h.idle_s} s`);
    for (const c of h.consumers) o.out(`  consumer ${c.name.padEnd(10)} ${c.enabled ? 'on ' : 'off'}  handled ${c.handled}  queued ${c.queued}  dropped ${c.dropped}  errors ${c.errors}  late ${c.late}`);
    const rej = Object.entries(h.rejected ?? {});
    if (rej.length) o.out(`  rejected requests: ${rej.map(([k, v]) => `${k} x${v}`).join(', ')}`);
    const unk = Object.entries(h.unknown_events ?? {});
    if (unk.length) o.out(`  unknown native events: ${unk.map(([k, v]) => `${k} x${v}`).join(', ')}`);
  } else if (st.state === 'crashed') o.out(`daemon: crashed (pid ${st.pid} is gone; last alive ${st.lastAlive}); the next prompt restarts it, or run \`snowy daemon start\``);
  else if (st.state === 'unresponsive') o.out(`daemon: pid ${st.pid} is alive but does not answer; run \`snowy daemon restart\``);
  else o.out(`daemon: stopped${st.reportedCrash ? ` (last crash reported ${st.reportedCrash})` : ''}`);
  return 0;
}
