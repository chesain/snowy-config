// herdr sidebar tokens for the session tree (docs/04 §Surfaces, herdr row). herdr's sidebar can't
// nest, so each agent pane gets display-only tokens through `pane.report_metadata`:
//   snowy_kind   the kind glyph: ◆ Claude, ◇ Codex, ◈ other, ⑂ a fork
//   snowy_unrev  unreviewed turns, e.g. "●3" (cleared when 0)
//   snowy_busy   subagents still running, e.g. "⋯2" (cleared when 0; Slice 8c)
//   snowy_sort   the pane's place in its workspace, for snowy's `agent.view.set` order (Slice 8d)
// Slice 8d, the tree under each session row (src/tree/sidetree.ts): snowy_tree (a fork's └─ ⑂),
// snowy_sub1..3 and snowy_sub_more (running subagents), snowy_turn, snowy_turn_state (the turn
// line; snowy_unrev then reads "●N unreviewed"), snowy_gap (the blank row under a workspace).
// herdr takes at most 16 tokens in one report (src/app/api_helpers.rs MAX_METADATA_TOKEN_KEYS_PER_REQUEST
// at v0.9.5) and keeps at most 32 per pane: TOKEN_NAMES stays at 16 or fewer.
// Transport (herdr 0.9.5, protocol 22): newline-delimited JSON over the unix socket
// ~/.config/herdr/herdr.sock; request {"id","method","params"}, reply {"id","result"} or
// {"id","error":{code,message}}. `source` + `seq`: for one source herdr ignores a report whose seq
// is <= the last accepted one, so seq is time-based and survives a daemon restart.
// Sources (checked 2026-12-08): https://raw.githubusercontent.com/herdrdev/herdr/v0.9.5/docs/next/website/src/content/docs/socket-api.mdx
// (§pane.report_metadata, "Use seq when a hook may send updates out of order") and `herdr api schema --json`
// (PaneReportMetadataParams: pane_id, source required; tokens max 16, names ^[A-Za-z0-9_-]{1,32}$; seq uint64).
import net from 'node:net';
import path from 'node:path';
import fs from 'node:fs';
import type { Paths } from '../core/paths.ts';

export const TOKEN_SOURCE = 'snowy';
export const TOKEN_NAMES = ['snowy_kind', 'snowy_unrev', 'snowy_sort', 'snowy_busy', 'snowy_tree', 'snowy_gap', 'snowy_sub1', 'snowy_sub2', 'snowy_sub3', 'snowy_sub_more', 'snowy_turn', 'snowy_turn_state'] as const;
export type Tokens = Record<(typeof TOKEN_NAMES)[number], string | null>;

/** Sends one report; resolves true when herdr accepted it. Injectable (tests use a fake socket). */
export type TokenSink = {
  report: (pane: string, tokens: Tokens) => Promise<boolean>;
  close?: () => void;
  /** called when herdr restarted: herdr does not keep reported tokens across a server restart */
  onReset?: (fn: () => void) => void;
  /** a cheap look for a restarted herdr before a sync (fires the onReset callbacks) */
  check?: () => void;
};

/** herdr's socket for this snowy home: $HERDR_SOCKET_PATH in the real home, else ~/.config/herdr/herdr.sock. */
export function herdrSocketPath(paths: Paths, env: NodeJS.ProcessEnv = {}): string {
  const fromEnv = env.HERDR_SOCKET_PATH;
  if (paths.isRealHome && fromEnv && path.isAbsolute(fromEnv)) return fromEnv;
  return path.join(paths.home, '.config', 'herdr', 'herdr.sock');
}

/** A monotonically increasing seq that also stays above any seq an earlier daemon sent. */
export function seqClock(now: () => number = Date.now): () => number {
  let last = 0;
  return () => {
    last = Math.max(last + 1, now() * 1000);
    return last;
  };
}

/** One herdr reply: ok with its result, or not ok (no socket, an error reply, no reply in time). */
export type HerdrReply = { ok: boolean; result?: any; error?: string; unavailable?: boolean };

/** Calls any herdr socket method (Slice 7 uses it for report_agent, release_agent, pane.get, notification.show). */
export type HerdrCaller = {
  call: (method: string, params: Record<string, unknown>) => Promise<HerdrReply>;
  close?: () => void;
  onReset?: (fn: () => void) => void;
  /** a cheap look for a restarted herdr (fires the onReset callbacks) */
  check?: () => void;
};

/** Trial homes use only an injected client. An explicit null also disables the real socket. */
export function herdrClientFor<T extends HerdrCaller | TokenSink>(paths: Paths, injected: T | null | undefined, env = process.env, timeoutMs?: number): T | HerdrTokenClient | null {
  if (injected !== undefined) return injected;
  return paths.isRealHome ? new HerdrTokenClient(herdrSocketPath(paths, env), { timeoutMs }) : null;
}

/**
 * A small NDJSON client. herdr 0.9.5 answers one request per connection and then closes it (checked
 * live 2026-12-09: a second request on the same connection gets no reply and a broken pipe), so each
 * call opens its own connection, and calls go one at a time. Fails soft: no socket, no tokens; it
 * retries after retryMs. herdr keeps no reported token across its own restart, so onReset fires when
 * herdr comes back after being unreachable, or when its socket file is a new one (a restarted server).
 */
export class HerdrTokenClient implements TokenSink, HerdrCaller {
  socketPath: string;
  private n = 0;
  private downUntil = 0;
  private wasDown = false;
  private server: string | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private open = new Set<net.Socket>();
  private seq: () => number;
  retryMs: number;
  timeoutMs: number;
  stats = { sent: 0, ok: 0, failed: 0, unavailable: 0 };
  lastError: string | null = null;
  private resets: (() => void)[] = [];

  constructor(socketPath: string, opts: { retryMs?: number; timeoutMs?: number; seq?: () => number } = {}) {
    this.socketPath = socketPath;
    this.retryMs = opts.retryMs ?? 30_000;
    this.timeoutMs = opts.timeoutMs ?? 1500;
    this.seq = opts.seq ?? seqClock();
  }

  /** The request a report sends (exported shape for tests). */
  request(id: string, pane: string, tokens: Tokens): any {
    return { id, method: 'pane.report_metadata', params: { pane_id: pane, source: TOKEN_SOURCE, tokens, seq: this.seq() } };
  }

  async report(pane: string, tokens: Tokens): Promise<boolean> {
    const r = await this.call('pane.report_metadata', this.request('', pane, tokens).params);
    return r.ok;
  }

  /** Any method: one request on its own connection, after the calls before it. Fails soft like report(). */
  call(method: string, params: Record<string, unknown>): Promise<HerdrReply> {
    const run = this.queue.then(() => this.once(method, params));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private down(why: string): HerdrReply {
    this.lastError = why;
    this.downUntil = Date.now() + this.retryMs;
    this.wasDown = true;
    this.stats.unavailable++;
    return { ok: false, unavailable: true, error: why };
  }

  /** herdr's server, told apart by its socket file; null when there is none. */
  private serverId(): string | null {
    try {
      const st = fs.statSync(this.socketPath);
      return `${st.dev}:${st.ino}:${st.birthtimeMs}`;
    } catch {
      return null;
    }
  }

  private async once(method: string, params: Record<string, unknown>): Promise<HerdrReply> {
    if (Date.now() < this.downUntil) {
      this.stats.unavailable++;
      return { ok: false, unavailable: true, error: this.lastError ?? 'no herdr socket' };
    }
    const server = this.serverId();
    if (server === null) return this.down('no herdr socket');
    const id = `snowy-${process.pid}-${++this.n}`;
    const r = await new Promise<{ msg: any; connected: boolean; why: string }>((resolve) => {
      const s = net.connect(this.socketPath);
      this.open.add(s);
      let connected = false;
      let done = false;
      let buf = '';
      const finish = (msg: any, why: string): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.open.delete(s);
        s.destroy();
        resolve({ msg, connected, why });
      };
      const timer = setTimeout(() => finish(null, connected ? 'no reply' : 'connect timeout'), this.timeoutMs);
      s.setEncoding('utf8');
      s.unref();
      s.once('connect', () => {
        connected = true;
        s.write(JSON.stringify({ id, method, params }) + '\n');
      });
      s.on('data', (c: string) => {
        buf += c;
        let i: number;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 1);
          let m: any;
          try {
            m = JSON.parse(line);
          } catch {
            continue;
          }
          if (String(m?.id) === id) return finish(m, '');
        }
      });
      s.on('error', (e: any) => finish(null, e?.code ?? String(e?.message ?? e)));
      s.on('close', () => finish(null, connected ? 'closed without a reply' : 'connect failed'));
    });
    if (!r.connected) return this.down(r.why);
    // herdr is up: after an outage, or with a new socket file (herdr restarted), it holds none of our reports
    const restarted = this.wasDown || (this.server !== null && this.server !== server);
    this.server = server;
    this.wasDown = false;
    if (restarted) for (const fn of this.resets) fn();
    this.stats.sent++;
    const msg = r.msg;
    const ok = !!msg && !msg.error && msg.result !== undefined;
    if (ok) this.stats.ok++;
    else this.stats.failed++;
    if (!msg) {
      this.lastError = r.why;
      return { ok: false, error: r.why };
    }
    if (msg.error) {
      this.lastError = `${msg.error.code ?? 'error'}: ${msg.error.message ?? ''}`.trim();
      return { ok: false, error: this.lastError };
    }
    return { ok, result: msg.result };
  }

  onReset(fn: () => void): void {
    this.resets.push(fn);
  }

  /** A new socket file means a restarted herdr: fire the resets now, so the next sync sends everything. */
  check(): void {
    const id = this.serverId();
    if (id === null || this.server === null || id === this.server) return;
    this.server = id;
    for (const fn of this.resets) fn();
  }

  close(): void {
    for (const s of this.open) s.destroy();
    this.open.clear();
  }
}

/** Remembers what each pane last got, so only changes are sent; clears panes whose session ended. */
export class TokenSync {
  sink: TokenSink;
  private last = new Map<string, string>();

  constructor(sink: TokenSink) {
    this.sink = sink;
    // a new herdr connection may be a restarted herdr with no tokens: send everything again
    sink.onReset?.(() => this.last.clear());
  }

  /** desired: pane → tokens. Panes that had tokens and are no longer desired get every token cleared. */
  async sync(desired: Map<string, Tokens>): Promise<number> {
    this.sink.check?.();
    let sent = 0;
    const jobs: Promise<void>[] = [];
    for (const [pane, tokens] of desired) {
      const sig = JSON.stringify(tokens);
      if (this.last.get(pane) === sig) continue;
      this.last.set(pane, sig);
      jobs.push(
        this.sink.report(pane, tokens).then((ok) => {
          if (ok) sent++;
          else this.last.delete(pane); // retry next time
        }),
      );
    }
    for (const pane of [...this.last.keys()]) {
      if (desired.has(pane)) continue;
      this.last.delete(pane);
      jobs.push(
        this.sink.report(pane, Object.fromEntries(TOKEN_NAMES.map((n) => [n, null])) as Tokens).then((ok) => {
          if (ok) sent++;
        }),
      );
    }
    await Promise.all(jobs);
    return sent;
  }
}
