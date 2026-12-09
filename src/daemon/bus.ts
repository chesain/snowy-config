// The bus: fans each event out to consumers. Every consumer has its own switch, its own
// bounded queue and its own counters. A full queue drops the event for that consumer and
// counts it; a slow or failing consumer never delays a hook or another consumer.
// Sync replies are collected separately, each under its consumer's deadline.
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Delivered, EventV1 } from '../pipeline/event.ts';
import type { Reply } from '../pipeline/reply.ts';
import { mergeReplies } from '../pipeline/reply.ts';
import type { Paths } from '../core/paths.ts';

/** Matches normalized names (`tool.pre`), native names (`native:PreToolUse`), agent-scoped (`codex:tool.pre`) or `*`. */
export type EventFilter = string[] | '*';

/** A JSON reply with its length, for routes. */
export function sendJson(res: ServerResponse, data: unknown, status = 200): void {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

export type Route = {
  method: 'GET' | 'POST';
  /** exact path, e.g. `/v1/tree` */
  path: string;
  handle: (req: IncomingMessage, res: ServerResponse, url: URL) => void | Promise<void>;
};

export type ConsumerCtx = {
  paths: Paths;
  now: () => Date;
  log: (msg: string) => void;
};

export type Consumer = {
  /** also the switch name in pipeline.json `consumers` */
  name: string;
  /** used when pipeline.json says nothing about this consumer (default true) */
  defaultOn?: boolean;
  /** events delivered to handle() (default '*') */
  events?: EventFilter;
  /** bounded queue length (default 1000) */
  queue?: number;
  /** async work, after the hook already has its reply; called one event at a time, in order */
  handle?: (d: Delivered) => void | Promise<void>;
  /** sync replies: called before the daemon replies to the hook, for these events only */
  sync?: { events: EventFilter; deadlineMs?: number; reply: (d: Delivered) => Reply | void | Promise<Reply | void> };
  /** extra HTTP routes on the daemon (same hardening as every other route) */
  routes?: Route[];
  start?: (ctx: ConsumerCtx) => void | Promise<void>;
  stop?: () => void | Promise<void>;
  /** called when a reload (SIGHUP) switches a running consumer off; start() runs again if it comes back on */
  off?: () => void | Promise<void>;
};

export type ConsumerStats = { name: string; enabled: boolean; queued: number; handled: number; dropped: number; errors: number; late: number; replies: number };

export const DEFAULT_QUEUE = 1000;
export const MAX_DEADLINE_MS = 2000;
export const DEFAULT_DEADLINE_MS = 1000;

export function matches(filter: EventFilter | undefined, e: EventV1): boolean {
  if (!filter || filter === '*') return true;
  return filter.some((f) => f === '*' || f === e.event || f === `native:${e.native}` || f === `${e.agent}:${e.event}` || f === `${e.agent}:native:${e.native}`);
}

type Slot = { c: Consumer; enabled: boolean; q: Delivered[]; busy: boolean; s: ConsumerStats };

export class Bus {
  slots: Slot[] = [];
  log: (msg: string) => void;

  constructor(log: (msg: string) => void = () => {}) {
    this.log = log;
  }

  add(c: Consumer, enabled: boolean): void {
    if (this.slots.some((s) => s.c.name === c.name)) throw new Error(`consumer ${c.name} is registered twice`);
    this.slots.push({ c, enabled, q: [], busy: false, s: { name: c.name, enabled, queued: 0, handled: 0, dropped: 0, errors: 0, late: 0, replies: 0 } });
  }

  setEnabled(name: string, on: boolean): void {
    const s = this.slots.find((x) => x.c.name === name);
    if (s) s.enabled = s.s.enabled = on;
  }

  consumers(): Consumer[] {
    return this.slots.filter((s) => s.enabled).map((s) => s.c);
  }

  /** true when an enabled consumer wants to reply to this event */
  wantsSync(e: EventV1): boolean {
    return this.slots.some((s) => s.enabled && s.c.sync && matches(s.c.sync.events, e));
  }

  /** Enqueue for every enabled consumer; never waits. */
  publish(d: Delivered): void {
    for (const slot of this.slots) {
      if (!slot.enabled || !slot.c.handle || !matches(slot.c.events, d.event)) continue;
      if (slot.q.length >= (slot.c.queue ?? DEFAULT_QUEUE)) {
        slot.s.dropped++;
        continue;
      }
      slot.q.push(d);
      slot.s.queued = slot.q.length;
      if (!slot.busy) setImmediate(() => void this.drain(slot));
    }
  }

  private async drain(slot: Slot): Promise<void> {
    if (slot.busy) return;
    slot.busy = true;
    try {
      while (slot.q.length) {
        const d = slot.q.shift()!;
        slot.s.queued = slot.q.length;
        try {
          await slot.c.handle!(d);
          slot.s.handled++;
        } catch (e: any) {
          slot.s.errors++;
          this.log(`consumer ${slot.c.name}: ${e?.message ?? e}`);
        }
      }
    } finally {
      slot.busy = false;
    }
  }

  /** Ask sync consumers for replies, each under its deadline; merge what arrives in time. */
  async collect(d: Delivered): Promise<Reply> {
    const slots = this.slots.filter((s) => s.enabled && s.c.sync && matches(s.c.sync.events, d.event));
    if (!slots.length) return {};
    const replies = await Promise.all(
      slots.map(async (slot) => {
        const ms = Math.min(slot.c.sync!.deadlineMs ?? DEFAULT_DEADLINE_MS, MAX_DEADLINE_MS);
        let timer: NodeJS.Timeout | undefined;
        const late = new Promise<'late'>((resolve) => {
          timer = setTimeout(() => resolve('late'), ms);
        });
        try {
          const r = await Promise.race([Promise.resolve().then(() => slot.c.sync!.reply(d)), late]);
          if (r === 'late') {
            slot.s.late++;
            this.log(`consumer ${slot.c.name}: no reply within ${ms} ms for ${d.event.native}; failing open`);
            return undefined;
          }
          if (r) slot.s.replies++;
          return r ?? undefined;
        } catch (e: any) {
          slot.s.errors++;
          this.log(`consumer ${slot.c.name}: reply failed: ${e?.message ?? e}`);
          return undefined;
        } finally {
          clearTimeout(timer);
        }
      }),
    );
    return mergeReplies(replies);
  }

  stats(): ConsumerStats[] {
    return this.slots.map((s) => ({ ...s.s, queued: s.q.length }));
  }

  routes(): Route[] {
    return this.slots.filter((s) => s.enabled).flatMap((s) => s.c.routes ?? []);
  }

  /** Wait until every queue is empty (tests, shutdown). */
  async idle(timeoutMs = 5000): Promise<void> {
    const until = Date.now() + timeoutMs;
    while (this.slots.some((s) => s.q.length || s.busy)) {
      if (Date.now() > until) return;
      await new Promise((r) => setTimeout(r, 5));
    }
  }
}
