// The snowy daemon: HTTP on 127.0.0.1:<port> (Claude `http` hooks) and on a unix socket
// (the snowy-hook client, CLI, UIs). Same routes and hardening on both:
//   POST /v1/hook/<agent>/<NativeEvent>   hook payload in, hook reply (or 204) out
//   GET  /v1/health                       JSON: consumers, drops, unknown events, sessions
//   GET  /v1/events?since=<id>            NDJSON stream of snowy.event.v1 envelopes
//   + routes added by consumers (e.g. GET /v1/tree)
// Hardening (docs/03 §Language and runtime): 127.0.0.1 only, `X-Snowy: 1` required, any
// `Origin` rejected, `Host` checked, payload parsed against the agent's schema.
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Paths } from '../core/paths.ts';
import type { Agent, Delivered, EventV1, Term } from '../pipeline/event.ts';
import { AGENTS } from '../pipeline/event.ts';
import { Normalizer, SPECS, validate } from '../pipeline/normalize.ts';
import { repoLookup } from '../pipeline/repo.ts';
import type { GitRunner } from '../pipeline/repo.ts';
import { mapReply, mergeReplies } from '../pipeline/reply.ts';
import type { Reply } from '../pipeline/reply.ts';
import { Bus, matches } from './bus.ts';
import type { Consumer, Route } from './bus.ts';
import { pidPath, portPath, readPipelineConfig, socketPath } from './config.ts';

export const API_VERSION = 1;
export const MAX_BODY = 4 * 1024 * 1024;
export const IDLE_MS = 2 * 60 * 60 * 1000;
/** a session with no event for this long no longer keeps the daemon alive */
export const SESSION_STALE_MS = 12 * 60 * 60 * 1000;
const RING = 2000;
/** macOS sun_path holds 104 bytes including the NUL */
export const MAX_SOCKET_PATH = 103;

export type VersionFn = (agent: Agent) => string | null;

export type DaemonOpts = {
  paths: Paths;
  env?: NodeJS.ProcessEnv;
  /** TCP port; default from pipeline.json / SNOWY_PORT; 0 = any free port */
  port?: number;
  consumers?: Consumer[];
  now?: () => Date;
  git?: GitRunner;
  versions?: VersionFn;
  log?: (msg: string) => void;
  idleMs?: number;
  /** how often the idle check and pid-file heartbeat run */
  tickMs?: number;
  /** write daemon.pid (the CLI-started daemon does; in-process test daemons may not) */
  pidFile?: boolean;
  onStop?: (reason: string) => void;
};

type Stats = { received: number; rejected: Record<string, number>; byNative: Record<string, number> };

export class Daemon {
  paths: Paths;
  bus: Bus;
  normalizer: Normalizer;
  port = 0;
  socket: string;
  started = new Date();
  stats: Stats = { received: 0, rejected: {}, byNative: {} };
  lastActivity = Date.now();
  private opts: DaemonOpts;
  private tcp: http.Server | null = null;
  private unix: http.Server | null = null;
  private ring: EventV1[] = [];
  private subscribers = new Set<ServerResponse>();
  private timer: NodeJS.Timeout | null = null;
  private stopping: Promise<void> | null = null;
  private now: () => Date;
  log: (msg: string) => void;

  constructor(opts: DaemonOpts) {
    this.opts = opts;
    this.paths = opts.paths;
    this.now = opts.now ?? (() => new Date());
    this.log = opts.log ?? (() => {});
    this.socket = socketPath(opts.paths);
    this.bus = new Bus(this.log);
    this.normalizer = new Normalizer(repoLookup(opts.git));
    const cfg = readPipelineConfig(opts.paths, opts.env ?? {});
    if (cfg.error) this.log(`config: ${cfg.error}; using defaults`);
    for (const c of opts.consumers ?? []) this.bus.add(c, cfg.consumers[c.name] ?? c.defaultOn ?? true);
  }

  /** Re-read the consumer switches (SIGHUP). */
  reload(): void {
    const cfg = readPipelineConfig(this.paths, this.opts.env ?? {});
    for (const s of this.bus.slots) {
      const on = cfg.consumers[s.c.name] ?? s.c.defaultOn ?? true;
      // a consumer switched on after the daemon started has not had start() yet
      if (on && !s.enabled && this.tcp) void Promise.resolve(s.c.start?.({ paths: this.paths, now: this.now, log: this.log })).catch((e: any) => this.log(`consumer ${s.c.name}: start failed: ${e?.message ?? e}`));
      if (!on && s.enabled && this.tcp) void Promise.resolve(s.c.off?.()).catch((e: any) => this.log(`consumer ${s.c.name}: off failed: ${e?.message ?? e}`));
      this.bus.setEnabled(s.c.name, on);
    }
    this.log('config reloaded');
  }

  async start(): Promise<void> {
    const { paths } = this;
    if (Buffer.byteLength(this.socket) > MAX_SOCKET_PATH) throw new Error(`socket path is too long for a unix socket (${Buffer.byteLength(this.socket)} > ${MAX_SOCKET_PATH} bytes): ${this.socket}`);
    fs.mkdirSync(paths.runtimeDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(paths.runtimeDir, 0o700);
    if (fs.existsSync(this.socket)) {
      if (await socketAlive(this.socket)) throw new Error(`a snowy daemon already answers on ${this.socket}`);
      fs.rmSync(this.socket, { force: true });
    }
    const port = this.opts.port ?? readPipelineConfig(paths, this.opts.env ?? {}).port;
    const consumerCtx = { paths, now: this.now, log: this.log };
    for (const c of this.bus.consumers()) await c.start?.(consumerCtx);

    this.tcp = http.createServer((req, res) => void this.handle(req, res, 'tcp'));
    this.unix = http.createServer((req, res) => void this.handle(req, res, 'unix'));
    for (const s of [this.tcp, this.unix]) {
      s.keepAliveTimeout = 5000;
      s.headersTimeout = 10_000;
      s.requestTimeout = 30_000;
    }
    await new Promise<void>((resolve, reject) => {
      this.tcp!.once('error', (e: any) => reject(e.code === 'EADDRINUSE' ? new Error(`127.0.0.1:${port} is already in use (set another port in ${paths.pipelineConfig}, then run \`snowy switch pipeline on\` again)`) : e));
      this.tcp!.listen({ host: '127.0.0.1', port, exclusive: true }, () => resolve());
    });
    this.port = (this.tcp.address() as net.AddressInfo).port;
    const old = process.umask(0o177);
    try {
      await new Promise<void>((resolve, reject) => {
        this.unix!.once('error', reject);
        this.unix!.listen(this.socket, () => resolve());
      });
    } catch (e) {
      this.tcp.close();
      throw e;
    } finally {
      process.umask(old);
    }
    fs.writeFileSync(portPath(paths), `${this.port}\n`, { mode: 0o600 });
    if (this.opts.pidFile) fs.writeFileSync(pidPath(paths), `${process.pid}\n`, { mode: 0o600 });
    this.started = this.now();
    this.lastActivity = Date.now();
    this.timer = setInterval(() => this.tick(), this.opts.tickMs ?? 60_000);
    this.timer.unref();
    this.log(`listening on 127.0.0.1:${this.port} and ${this.socket} (pid ${process.pid})`);
  }

  /** Idle exit and the pid-file heartbeat (its mtime says when the daemon was last alive). */
  tick(): void {
    const nowMs = Date.now();
    this.normalizer.prune(nowMs, 24 * 60 * 60 * 1000);
    if (this.opts.pidFile) {
      try {
        const t = new Date();
        fs.utimesSync(pidPath(this.paths), t, t);
      } catch {
        /* removed under us: stop() handles it */
      }
    }
    const idle = nowMs - this.lastActivity >= (this.opts.idleMs ?? IDLE_MS);
    if (idle && this.normalizer.liveSessions(nowMs, SESSION_STALE_MS) === 0 && this.subscribers.size === 0) void this.stop('idle');
  }

  stop(reason = 'stop'): Promise<void> {
    if (this.stopping) return this.stopping;
    this.stopping = (async () => {
      this.log(`stopping (${reason})`);
      if (this.timer) clearInterval(this.timer);
      for (const r of this.subscribers) r.end();
      this.subscribers.clear();
      const close = (s: http.Server | null): Promise<void> =>
        new Promise((resolve) => {
          if (!s) return resolve();
          s.close(() => resolve());
          s.closeAllConnections();
        });
      await Promise.all([close(this.tcp), close(this.unix)]);
      await this.bus.idle(2000);
      for (const c of this.bus.consumers()) {
        try {
          await c.stop?.();
        } catch (e: any) {
          this.log(`consumer ${c.name}: stop failed: ${e?.message ?? e}`);
        }
      }
      for (const f of [this.socket, portPath(this.paths), ...(this.opts.pidFile ? [pidPath(this.paths)] : [])]) {
        // only remove the pid file if it is still ours
        if (f === pidPath(this.paths)) {
          try {
            if (fs.readFileSync(f, 'utf8').trim() !== String(process.pid)) continue;
          } catch {
            continue;
          }
        }
        fs.rmSync(f, { force: true });
      }
      this.opts.onStop?.(reason);
    })();
    return this.stopping;
  }

  private reject(res: ServerResponse, status: number, why: string): void {
    this.stats.rejected[why] = (this.stats.rejected[why] ?? 0) + 1;
    res.writeHead(status, { 'Content-Type': 'text/plain', Connection: 'close' });
    res.end(`${why}\n`);
  }

  /** The hardening checks; returns the reason to refuse, or null. */
  private refuse(req: IncomingMessage, via: 'tcp' | 'unix'): string | null {
    if (via === 'tcp') {
      const ra = req.socket.remoteAddress ?? '';
      if (ra !== '127.0.0.1' && ra !== '::ffff:127.0.0.1') return 'not loopback';
    }
    if (req.headers.origin !== undefined) return 'origin header';
    if (req.headers['x-snowy'] !== '1') return 'missing X-Snowy header';
    const host = (req.headers.host ?? '').toLowerCase();
    const ok =
      via === 'tcp'
        ? host === `127.0.0.1:${this.port}` || host === `localhost:${this.port}`
        : /^(snowy|localhost|127\.0\.0\.1)(:\d+)?$/.test(host);
    if (!ok) return 'bad host';
    return null;
  }

  private async handle(req: IncomingMessage, res: ServerResponse, via: 'tcp' | 'unix'): Promise<void> {
    try {
      const why = this.refuse(req, via);
      if (why) return this.reject(res, 403, why);
      const url = new URL(req.url ?? '/', 'http://snowy');
      const m = /^\/v1\/hook\/([a-z]+)\/([A-Za-z0-9]+)$/.exec(url.pathname);
      if (m) {
        if (req.method !== 'POST') return this.reject(res, 405, 'method');
        if (!(AGENTS as string[]).includes(m[1])) return this.reject(res, 404, 'unknown agent');
        return await this.hook(req, res, m[1] as Agent, m[2]);
      }
      if (url.pathname === '/v1/health' && req.method === 'GET') return this.json(res, this.health());
      if (url.pathname === '/v1/events' && req.method === 'GET') return this.stream(res, url.searchParams.get('since'));
      const route = this.bus.routes().find((r: Route) => r.path === url.pathname && r.method === req.method);
      if (route) return await route.handle(req, res, url);
      return this.reject(res, 404, 'not found');
    } catch (e: any) {
      this.log(`request failed: ${e?.stack ?? e}`);
      if (!res.headersSent) this.reject(res, 500, 'internal error');
      else res.destroy();
    }
  }

  private json(res: ServerResponse, data: unknown): void {
    const body = JSON.stringify(data);
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
  }

  private async hook(req: IncomingMessage, res: ServerResponse, agent: Agent, native: string): Promise<void> {
    const recv = this.now();
    const body = await readBody(req, MAX_BODY);
    if (body === null) return this.reject(res, 413, 'payload too large');
    let raw: any;
    try {
      raw = JSON.parse(body.toString('utf8'));
    } catch {
      return this.reject(res, 400, 'bad json');
    }
    const bad = validate(agent, native, raw);
    if (bad) return this.reject(res, 400, `bad payload: ${bad}`);
    this.stats.received++;
    this.stats.byNative[`${agent}:${native}`] = (this.stats.byNative[`${agent}:${native}`] ?? 0) + 1;
    this.lastActivity = Date.now();

    const h = (n: string): string | null => {
      const v = req.headers[n];
      return typeof v === 'string' && v.trim() ? v.trim().slice(0, 200) : null;
    };
    const client = h('x-snowy-client') !== null;
    const t0 = h('x-snowy-t0');
    const term: Term = { herdr_pane: h('x-snowy-herdr-pane'), iterm_session: h('x-snowy-iterm'), tmux_pane: h('x-snowy-tmux-pane'), tty: h('x-snowy-tty') };
    const meta = { term, clientStart: t0 && /^\d{10,19}$/.test(t0) ? new Date(Number(t0.slice(0, 13).padEnd(13, '0'))).toISOString() : null, recv, cwd: h('x-snowy-cwd'), agentVersion: this.opts.versions?.(agent) ?? null };
    const notice = h('x-snowy-notice');

    // Can anyone reply? Decide from the event name alone, so observe-only hooks get their
    // 204 before any normalization work (git lookup) happens.
    const es = SPECS[agent].events[native];
    const probe = { agent, native, event: !es ? 'native' : typeof es.name === 'function' ? es.name(raw) : es.name } as EventV1;
    const sync = SPECS[agent].syncCapable.includes(native) && this.bus.wantsSync(probe);

    let reply: Reply = {};
    let ds: Delivered[] | null = null;
    if (sync) {
      ds = await this.normalizer.normalize(agent, native, raw, meta);
      reply = await this.bus.collect(ds[ds.length - 1]);
    }
    if (notice) reply = mergeReplies([reply, { systemMessage: notice }]);
    const mapped = mapReply(agent, native, reply);
    if (mapped.dropped.length) this.log(`${agent} ${native} cannot carry ${mapped.dropped.join(', ')}; dropped`);
    if (mapped.body === null) {
      res.writeHead(204);
      res.end();
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(mapped.body), ...(client ? { 'X-Snowy-Exit': '0' } : {}) });
      res.end(mapped.body);
    }
    const replyMs = this.now().getTime() - recv.getTime();
    if (!ds) ds = await this.normalizer.normalize(agent, native, raw, meta);
    ds[ds.length - 1].event.timing.reply_ms = replyMs;
    for (const d of ds) this.emit(d);
  }

  /** Ring buffer, NDJSON subscribers, then the consumer queues. */
  emit(d: Delivered): void {
    this.ring.push(d.event);
    if (this.ring.length > RING) this.ring.splice(0, this.ring.length - RING);
    if (this.subscribers.size) {
      const line = JSON.stringify(d.event) + '\n';
      for (const r of this.subscribers) {
        // a UI that does not read is cut off rather than buffered without bound
        if (r.writableLength > 1024 * 1024) {
          r.destroy();
          this.subscribers.delete(r);
        } else r.write(line);
      }
    }
    this.bus.publish(d);
  }

  private stream(res: ServerResponse, since: string | null): void {
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store' });
    if (since !== null) for (const e of this.ring) if (since === '' || since === '0' || e.id > since) res.write(JSON.stringify(e) + '\n');
    this.subscribers.add(res);
    res.on('close', () => this.subscribers.delete(res));
  }

  health(): any {
    const nowMs = Date.now();
    const counts = this.normalizer.counts();
    return {
      ok: true,
      api: API_VERSION,
      pid: process.pid,
      started: this.started.toISOString(),
      uptime_s: Math.round((nowMs - this.started.getTime()) / 1000),
      port: this.port,
      socket: this.socket,
      events: this.stats.received,
      by_native: this.stats.byNative,
      rejected: this.stats.rejected,
      sessions: { live: this.normalizer.liveSessions(nowMs, SESSION_STALE_MS), known: this.normalizer.sessions.size },
      idle_s: Math.round((nowMs - this.lastActivity) / 1000),
      consumers: this.bus.stats(),
      unknown_events: counts.unknownEvents,
      unknown_fields: counts.unknownFields,
      subscribers: this.subscribers.size,
    };
  }
}

/** Read a request body up to max bytes; null when it is larger. */
function readBody(req: IncomingMessage, max: number): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let n = 0;
    let over = false;
    req.on('data', (c: Buffer) => {
      n += c.length;
      if (n > max) over = true;
      else chunks.push(c);
    });
    req.on('end', () => resolve(over ? null : Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/** true when something accepts connections on the socket */
export function socketAlive(file: string, timeoutMs = 300): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect(file);
    const done = (v: boolean): void => {
      s.destroy();
      resolve(v);
    };
    s.setTimeout(timeoutMs, () => done(false));
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });
}

export { matches };
