// `notify` consumer (Slice 7): one "needs you" notification per session state change into
// needs_input (and, when switched on in pipeline.json, one when a long turn finishes).
//   - at most one per session per `rateLimitSec` (default 30)
//   - skipped while you are on that session's herdr pane (session.snapshot focused_pane_id)
//   - dedupe with herdr's own popups: herdr toasts a pane itself when its state turns blocked
//     (or a turn finishes) outside the active tab, if `[ui.toast] delivery` is not "off". Then a
//     herdr session whose pane herdr already shows as blocked (or done) is left to herdr. With
//     delivery "off" (herdr's default) snowy is the only popup and notifies every session.
//   - delivery: herdr `notification.show` for a session in a herdr pane while herdr answers;
//     when herdr does not show it (disabled, no_foreground_client, busy, rate_limited) or for any
//     other session: macOS (osascript), never in a trial home
// The text names the agent, the repo or folder and why; prompt text never reaches it. Every
// decision goes to $XDG_STATE_HOME/snowy/notify/<date>.jsonl (ids and enums only, kept 7 days).
import fs from 'node:fs';
import path from 'node:path';
import type { Consumer, ConsumerCtx } from '../daemon/bus.ts';
import type { SessionStatus } from '../tree/model.ts';
import { sessionKey } from '../tree/model.ts';
import { localDate } from './log.ts';
import { SessionGraph } from './sessions-graph.ts';
import { readCodexMeta } from './sessions-backfill.ts';
import { HerdrTokenClient, herdrSocketPath } from './herdr-tokens.ts';
import type { HerdrCaller } from './herdr-tokens.ts';
import type { Why } from '../slice7/state.ts';
import { notificationText, notifyWhy } from '../slice7/state.ts';
import type { NotifySettings, ToastDelivery } from '../slice7/config.ts';
import { NOTIFY_DEFAULTS, herdrToastDelivery, notifyLogDir, readNotifySettings } from '../slice7/config.ts';
import type { Notifier } from '../slice7/notifier.ts';
import { defaultNotifier } from '../slice7/notifier.ts';

export const NOTIFY_KEEP_DAYS = 7;

export type Decision = {
  ts: string;
  agent: string;
  session: string;
  why: Why;
  outcome: 'sent' | 'suppressed';
  via?: 'herdr' | 'macos';
  /** suppressed: focused, rate_limited, herdr (herdr shows it itself), no_notifier, failed */
  reason?: string;
  /** what herdr's notification.show answered when it did not show it */
  herdr?: string;
};

export type NotifyOpts = {
  herdr?: HerdrCaller | null;
  /** default: osascript in the real home on macOS, else none */
  notifier?: Notifier | null;
  env?: NodeJS.ProcessEnv;
  /** overrides pipeline.json "notify" */
  settings?: Partial<NotifySettings>;
  /** herdr's [ui.toast] delivery; default: read from herdr's config.toml at most once a minute */
  toastDelivery?: () => ToastDelivery;
  sleep?: (ms: number) => Promise<void>;
};

export type NotifyConsumer = Consumer & {
  graph: SessionGraph;
  decisions: () => Decision[];
  stats: () => any;
  /** wait for notifications still in flight (they run beside the queue, so a later event can resolve one) */
  idle: () => Promise<void>;
};

type Track = { status: SessionStatus; turnStart: number | null; sentAt: number };

export function notifyConsumer(opts: NotifyOpts = {}): NotifyConsumer {
  let ctx: ConsumerCtx | null = null;
  let graph = new SessionGraph({ codexMeta: (t) => readCodexMeta(t) });
  let caller: HerdrCaller | null = null;
  let notifier: Notifier | null = null;
  let settings: NotifySettings = { ...NOTIFY_DEFAULTS };
  const inflight = new Set<Promise<void>>();
  let dir = '';
  let pruned = '';
  const track = new Map<string, Track>();
  let lastPrune = 0;
  const recent: Decision[] = [];
  const st = { events: 0, sent: 0, suppressed: {} as Record<string, number>, via: { herdr: 0, macos: 0 } };
  let delivery: { v: ToastDelivery; at: number } | null = null;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  const now = (): Date => (ctx ? ctx.now() : new Date());

  const toast = (): ToastDelivery => {
    if (opts.toastDelivery) return opts.toastDelivery();
    const t = now().getTime();
    if (!delivery || t - delivery.at > 60_000) delivery = { v: ctx ? herdrToastDelivery(ctx.paths) : 'off', at: t };
    return delivery.v;
  };

  const record = (d: Decision): void => {
    recent.push(d);
    if (recent.length > 200) recent.shift();
    if (d.outcome === 'sent') {
      st.sent++;
      st.via[d.via!]++;
    } else st.suppressed[d.reason!] = (st.suppressed[d.reason!] ?? 0) + 1;
    if (!dir) return;
    const day = localDate(now());
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      if (pruned !== day) {
        pruned = day;
        const cutoff = localDate(new Date(now().getTime() - NOTIFY_KEEP_DAYS * 86_400_000));
        for (const f of fs.readdirSync(dir)) {
          const m = /^(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(f);
          if (m && m[1] < cutoff) fs.rmSync(path.join(dir, f), { force: true });
        }
      }
      fs.appendFileSync(path.join(dir, `${day}.jsonl`), JSON.stringify(d) + '\n', { mode: 0o600 });
    } catch (e: any) {
      ctx?.log(`notify: log: ${e?.message ?? e}`);
    }
  };

  const notify = async (key: string, why: Why, t: Track, extra: { tool: string | null; turnMs: number | null }): Promise<void> => {
    const s = graph.sessions.get(key)!;
    const base = { ts: now().toISOString(), agent: s.agent, session: s.id, why };
    const nowMs = now().getTime();
    if (nowMs - t.sentAt < settings.rateLimitSec * 1000) return record({ ...base, outcome: 'suppressed', reason: 'rate_limited' });
    // hold the slot while this one is decided; a suppressed one gives it back
    const held = t.sentAt;
    t.sentAt = nowMs;
    const skip = (reason: string, herdr?: string): void => {
      t.sentAt = held;
      record({ ...base, outcome: 'suppressed', reason, ...(herdr ? { herdr } : {}) });
    };
    const pane = s.terminal.herdr_pane;
    let herdrUp = false;
    if (pane && caller) {
      const own = toast() !== 'off';
      // give herdr's detection a moment to see the prompt before asking what it shows
      if (own && settings.settleMs > 0) await sleep(settings.settleMs);
      const snap = await caller.call('session.snapshot', {});
      if (snap.ok) {
        herdrUp = true;
        const sn = snap.result?.snapshot ?? {};
        if (sn.focused_pane_id === pane) return skip('focused');
        const status = (sn.agents ?? []).find((a: any) => a?.pane_id === pane)?.agent_status;
        if (own && (why === 'done' ? status === 'done' : status === 'blocked')) return skip('herdr');
      }
    }
    // the session may have moved on while snowy waited (permission granted, next prompt typed)
    const cur = graph.sessions.get(key);
    if (!cur || (why === 'done' ? cur.status !== 'done' && cur.status !== 'idle' : cur.status !== 'needs_input')) return skip('resolved');
    const text = notificationText(s, why, extra);
    let herdrAnswer: string | undefined;
    if (pane && caller && herdrUp) {
      const r = await caller.call('notification.show', { title: text.title, body: text.body, sound: 'none' });
      if (r.ok && r.result?.shown === true) return record({ ...base, outcome: 'sent', via: 'herdr' });
      herdrAnswer = r.ok ? String(r.result?.reason ?? 'not shown') : 'error';
    }
    if (!notifier) return skip('no_notifier', herdrAnswer);
    try {
      await notifier(text);
      record({ ...base, outcome: 'sent', via: 'macos', ...(herdrAnswer ? { herdr: herdrAnswer } : {}) });
    } catch (e: any) {
      ctx?.log(`notify: osascript: ${e?.message ?? e}`);
      skip('failed', herdrAnswer);
    }
  };

  const consumer: NotifyConsumer = {
    name: 'notify',
    defaultOn: false,
    queue: 2000,
    get graph() {
      return graph;
    },
    decisions: () => [...recent],
    idle: async () => {
      while (inflight.size) await Promise.all([...inflight]);
    },
    stats: () => ({ ...st, settings, toast: ctx ? toast() : null, herdr: caller instanceof HerdrTokenClient ? { socket: caller.socketPath, lastError: caller.lastError } : caller ? 'injected' : null, notifier: notifier ? 'yes' : null }),
    start(c) {
      ctx = c;
      dir = notifyLogDir(c.paths);
      graph = new SessionGraph({ codexMeta: (t) => readCodexMeta(t) });
      track.clear();
      delivery = null;
      settings = { ...readNotifySettings(c.paths), ...(opts.settings ?? {}) };
      if (!caller) caller = opts.herdr === undefined ? (c.paths.isRealHome ? new HerdrTokenClient(herdrSocketPath(c.paths, opts.env ?? process.env)) : null) : opts.herdr;
      notifier = opts.notifier === undefined ? defaultNotifier(c.paths) : opts.notifier;
    },
    async stop() {
      await consumer.idle();
      caller?.close?.();
      caller = opts.herdr === undefined ? null : opts.herdr;
    },
    async handle(d) {
      st.events++;
      const e = d.event;
      if (!e.session?.id) return;
      graph.apply(d);
      if (now().getTime() - lastPrune > 600_000) {
        // old ended and stale sessions go (sessions-graph.ts keeps the same limits as the tree)
        lastPrune = now().getTime();
        graph.prune(lastPrune);
        for (const k of track.keys()) if (!graph.sessions.has(k)) track.delete(k);
      }
      const k = sessionKey(e.agent, e.session.id);
      const key = graph.aliases.get(k)?.parent ?? k;
      const s = graph.sessions.get(key);
      if (!s) return;
      const t = track.get(key) ?? { status: 'idle', turnStart: null, sentAt: -Infinity };
      track.set(key, t);
      const at = Date.parse(e.ts) || now().getTime();
      if (e.event === 'turn.start' && !e.subagent && key === k) t.turnStart = at;
      const prev = t.status;
      t.status = s.status;
      if (s.status === 'ended') {
        track.delete(key);
        return;
      }
      const turnMs = t.turnStart === null ? null : at - t.turnStart;
      const why = notifyWhy(prev, s, turnMs, settings);
      if (!why) return;
      const job = notify(key, why, t, { tool: e.event === 'permission.request' ? (e.tool?.name ?? null) : null, turnMs }).catch((err: any) => ctx?.log(`notify: ${err?.message ?? err}`));
      inflight.add(job);
      void job.finally(() => inflight.delete(job));
    },
    routes: [
      {
        method: 'GET',
        path: '/v1/notify',
        handle: (_req, res) => {
          const body = JSON.stringify({ stats: consumer.stats(), recent: recent.slice(-50) });
          res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
          res.end(body);
        },
      },
    ],
  };
  return consumer;
}
