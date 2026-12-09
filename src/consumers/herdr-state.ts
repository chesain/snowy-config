// `herdr` consumer (Slice 7): reports each herdr-hosted session's lifecycle state to herdr with
// `pane.report_agent` (source "snowy"), so a session whose subagents still run stays `working`
// after its turn ends, and a permission request or question shows `blocked`.
//
// How herdr 0.9.5 arbitrates (source at tag v0.9.5, checked 2026-12-08; details in build-s7.md):
//   - One hook authority per pane overrides screen detection (a visible blocker on screen still wins).
//   - herdr's own Claude/Codex hooks (source herdr:claude / herdr:codex) report only the session
//     identity (`pane.report_agent_session`); state for those agents comes from screen detection.
//   - A report from another source is IGNORED (the reply is still ok) while the pane's session
//     identity belongs to a different source. A non-herdr source can't carry an identity
//     (agent_resume.rs session_ref_from_report), so snowy can't take such a pane over, and must not:
//     it would break herdr's resume. Before each report snowy reads `pane.get`; a pane whose
//     `agent_session` names another source is "deferred": snowy sends nothing there (and releases a
//     report it made before the identity arrived, which herdr would otherwise keep, frozen).
//   - `pane.release_agent` hands a pane back and keeps a foreign session identity;
//     `pane.clear_agent_authority` would also drop that identity, so snowy never calls it.
//   - seq: herdr keeps the last seq per (pane, source) and drops a report whose seq is not higher.
//     snowy's seq is a µs clock taken in processing order, which is envelope-seq order (one queue);
//     a raw envelope seq restarts at 1 after a daemon restart and for every new session in a pane,
//     and herdr would drop those reports.
// snowy never reports `idle` to a pane it holds nothing on (detection shows idle already), never
// sends agent_session_id, agent_session_path or resume_argv, and touches only panes bound to a
// session it has events for. Off (switch, reload or daemon stop) releases every pane it reported.
import fs from 'node:fs';
import type { Consumer, ConsumerCtx } from '../daemon/bus.ts';
import type { SessionNode } from '../tree/model.ts';
import { sessionKey } from '../tree/model.ts';
import { SessionGraph } from './sessions-graph.ts';
import { readCodexMeta } from './sessions-backfill.ts';
import { HerdrTokenClient, herdrSocketPath, seqClock } from './herdr-tokens.ts';
import type { HerdrCaller } from './herdr-tokens.ts';
import type { HerdrState } from '../slice7/state.ts';
import { SUB_STALE_MS, herdrState } from '../slice7/state.ts';
import { herdrStateFile } from '../slice7/config.ts';
import { writeJsonAtomic } from '../core/jsonfile.ts';

export const SOURCE = 'snowy';
export const TICK_MS = 60_000;

export type PaneRec = {
  pane: string;
  key: string;
  agent: string;
  state: HerdrState;
  message: string | null;
  /** reported: snowy holds this pane's state in herdr; deferred: another source owns its session identity */
  mode: 'reported' | 'deferred';
  /** the identity's source when deferred (e.g. herdr:claude) */
  identity: string | null;
  seq: number;
  at: string;
  /** herdr may have lost this report (its connection dropped): send again */
  stale?: boolean;
};

export type HerdrStateFile = { v: 1; panes: PaneRec[]; owners: [string, string][]; sessions: SessionNode[] };

export type HerdrStateOpts = {
  /** herdr socket client; default: herdr's socket only in the real home; null = never */
  herdr?: HerdrCaller | null;
  env?: NodeJS.ProcessEnv;
  /** the 60 s tick and debounced saves; tests turn them off */
  timers?: boolean;
  seq?: () => number;
  subStaleMs?: number;
};

export type HerdrStateConsumer = Consumer & {
  graph: SessionGraph;
  panes: () => PaneRec[];
  /**
   * compare every pane with what herdr was told and send the differences; force re-sends held panes.
   * Not called `sync`: the bus reads a consumer's `sync` as its hook-reply settings, and a function there
   * made every hook event wait for a reply that failed ("slot.c.sync.reply is not a function").
   */
  resync: (force?: boolean) => Promise<void>;
  releaseAll: () => Promise<number>;
  save: () => void;
  stats: () => any;
};

export function readHerdrState(file: string): HerdrStateFile | null {
  try {
    const d = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (d?.v !== 1 || !Array.isArray(d.panes)) return null;
    return { v: 1, panes: d.panes, owners: Array.isArray(d.owners) ? d.owners : [], sessions: Array.isArray(d.sessions) ? d.sessions : [] };
  } catch {
    return null;
  }
}

/** Release a list of panes snowy reported (also used by `snowy switch herdr off` without a daemon). */
export async function releasePanes(caller: HerdrCaller, panes: PaneRec[], seq: () => number): Promise<number> {
  const held = panes.filter((p) => p.mode === 'reported');
  const done = await Promise.all(held.map((p) => caller.call('pane.release_agent', { pane_id: p.pane, source: SOURCE, agent: p.agent, seq: seq() })));
  return done.filter((r) => r.ok).length;
}

export function herdrStateConsumer(opts: HerdrStateOpts = {}): HerdrStateConsumer {
  let ctx: ConsumerCtx | null = null;
  let file = '';
  let caller: HerdrCaller | null = null;
  let graph = new SessionGraph({ codexMeta: (t) => readCodexMeta(t) });
  let off = false;
  const recs = new Map<string, PaneRec>();
  const owners = new Map<string, string>();
  /** `<sessionKey>/<subagentId>` → last event ms */
  const subSeen = new Map<string, number>();
  const seq = opts.seq ?? seqClock();
  const staleMs = opts.subStaleMs ?? SUB_STALE_MS;
  let chain: Promise<void> = Promise.resolve();
  let saveTimer: NodeJS.Timeout | null = null;
  let tick: NodeJS.Timeout | null = null;
  const st = { events: 0, reports: 0, releases: 0, deferred: 0, gone: 0, errors: 0, lastError: null as string | null, syncs: 0 };

  const now = (): Date => (ctx ? ctx.now() : new Date());

  const save = (): void => {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = null;
    if (!file) return;
    const sessions = [...graph.sessions.values()].filter((s) => s.terminal.herdr_pane && s.status !== 'ended').map(({ turn_list: _t, ...s }) => s as SessionNode);
    try {
      writeJsonAtomic(file, { v: 1, panes: [...recs.values()].map(({ stale: _s, ...r }) => r), owners: [...owners], sessions } satisfies HerdrStateFile);
    } catch (e: any) {
      ctx?.log(`herdr: save: ${e?.message ?? e}`);
    }
  };
  const saveSoon = (): void => {
    if (opts.timers === false) return save();
    if (saveTimer) return;
    saveTimer = setTimeout(save, 500);
    saveTimer.unref?.();
  };

  /** pane → the state herdr should show (no entry: nothing live there, release what snowy holds). */
  const desired = (nowMs: number): Map<string, { key: string; agent: string; state: HerdrState; message: string | null }> => {
    const out = new Map<string, { key: string; agent: string; state: HerdrState; message: string | null }>();
    const byPane = new Map<string, SessionNode[]>();
    for (const s of graph.sessions.values()) {
      const p = s.terminal.herdr_pane;
      if (p) (byPane.get(p) ?? byPane.set(p, []).get(p)!).push(s);
    }
    for (const [pane, list] of byPane) {
      const ownerKey = owners.get(pane);
      // the session that last started in the pane owns it; with no start seen, the latest live one
      let s = ownerKey ? graph.sessions.get(ownerKey) : undefined;
      if (s && s.terminal.herdr_pane !== pane) s = undefined;
      if (!s && !(ownerKey && graph.sessions.has(ownerKey))) s = list.filter((x) => x.status !== 'ended').sort((a, b) => b.updated.localeCompare(a.updated))[0];
      if (!s || s.status === 'ended' || (s.agent !== 'claude' && s.agent !== 'codex')) continue;
      out.set(pane, { key: s.key, agent: s.agent, ...herdrState(s, nowMs, (id) => subSeen.get(`${s!.key}/${id}`), staleMs) });
    }
    return out;
  };

  const release = async (r: PaneRec): Promise<void> => {
    const res = await caller!.call('pane.release_agent', { pane_id: r.pane, source: SOURCE, agent: r.agent, seq: seq() });
    if (res.ok) st.releases++;
    else {
      st.errors++;
      st.lastError = res.error ?? null;
    }
  };

  const doSync = async (force: boolean): Promise<void> => {
    if (!caller || off) return;
    st.syncs++;
    const at = now();
    const want = desired(at.getTime());
    let changed = false;
    for (const pane of new Set([...want.keys(), ...recs.keys()])) {
      const w = want.get(pane);
      const r = recs.get(pane);
      if (!w) {
        if (r?.mode === 'reported') await release(r);
        if (r) {
          recs.delete(pane);
          changed = true;
        }
        continue;
      }
      const same = r && r.key === w.key && r.state === w.state && r.message === w.message && !r.stale;
      if (same && !(force && r!.mode === 'reported')) continue;
      // never take a pane just to say idle: herdr's detection shows that already
      if (r?.mode !== 'reported' && w.state === 'idle') {
        if (r) {
          // deferred: keep the record (doctor lists it); a new session in the pane is checked again
          Object.assign(r, { key: w.key, agent: w.agent, state: w.state, message: w.message, at: at.toISOString() });
          changed = true;
        }
        continue;
      }
      // who owns the pane's session identity? (herdr ignores snowy's report when it is someone else)
      const g = await caller.call('pane.get', { pane_id: pane });
      if (!g.ok) {
        if (/pane_not_found/.test(g.error ?? '')) {
          st.gone++;
          recs.delete(pane);
          changed = true;
        } else {
          st.errors++;
          st.lastError = g.error ?? null;
          if (r) r.stale = true;
        }
        continue;
      }
      const ident = g.result?.pane?.agent_session;
      if (ident && typeof ident.source === 'string' && ident.source !== SOURCE) {
        if (r?.mode === 'reported') await release(r);
        if (r?.mode !== 'deferred' || r.identity !== ident.source || r.key !== w.key) st.deferred++;
        recs.set(pane, { pane, key: w.key, agent: w.agent, state: w.state, message: w.message, mode: 'deferred', identity: ident.source, seq: r?.seq ?? 0, at: at.toISOString() });
        changed = true;
        continue;
      }
      const n = seq();
      const res = await caller.call('pane.report_agent', { pane_id: pane, source: SOURCE, agent: w.agent, state: w.state, ...(w.message ? { message: w.message } : {}), seq: n });
      if (res.ok) {
        st.reports++;
        recs.set(pane, { pane, key: w.key, agent: w.agent, state: w.state, message: w.message, mode: 'reported', identity: null, seq: n, at: at.toISOString() });
        changed = true;
      } else {
        st.errors++;
        st.lastError = res.error ?? null;
        if (r) r.stale = true;
      }
    }
    if (changed) saveSoon();
  };

  /** Syncs run one at a time, in order. */
  const sync = (force = false): Promise<void> => {
    // a restarted herdr (a new socket file) holds no report: mark every pane stale before deciding what to send
    const next = chain.then(() => (caller?.check?.(), doSync(force))).catch((e: any) => {
      st.errors++;
      st.lastError = String(e?.message ?? e);
      ctx?.log(`herdr: sync: ${st.lastError}`);
    });
    chain = next;
    return next;
  };

  const releaseAll = async (): Promise<number> => {
    await chain;
    const list = [...recs.values()];
    recs.clear();
    const n = caller ? await releasePanes(caller, list, seq) : 0;
    st.releases += n;
    save();
    return n;
  };

  const consumer: HerdrStateConsumer = {
    name: 'herdr',
    defaultOn: false,
    queue: 2000,
    get graph() {
      return graph;
    },
    panes: () => [...recs.values()],
    resync: sync,
    releaseAll,
    save,
    stats: () => ({ ...st, panes: recs.size, reported: [...recs.values()].filter((r) => r.mode === 'reported').length, herdr: caller instanceof HerdrTokenClient ? { socket: caller.socketPath, ...caller.stats, lastError: caller.lastError } : caller ? 'injected' : null }),
    start(c) {
      ctx = c;
      off = false;
      file = herdrStateFile(c.paths);
      graph = new SessionGraph({ codexMeta: (t) => readCodexMeta(t) });
      recs.clear();
      owners.clear();
      const saved = readHerdrState(file);
      if (saved) {
        for (const s of saved.sessions) graph.sessions.set(s.key, s);
        for (const [p, k] of saved.owners) owners.set(p, k);
        for (const r of saved.panes) recs.set(r.pane, r);
      }
      if (!caller) caller = opts.herdr === undefined ? (c.paths.isRealHome ? new HerdrTokenClient(herdrSocketPath(c.paths, opts.env ?? process.env)) : null) : opts.herdr;
      // herdr keeps no report across its own restart: after a reconnect, send every held pane again
      caller?.onReset?.(() => {
        for (const r of recs.values()) r.stale = true;
      });
      // a restarted daemon re-reports what it knew (herdr may have restarted too)
      void sync(true);
      if (opts.timers !== false) {
        tick = setInterval(() => {
          const gone = graph.prune(now().getTime());
          for (const k of gone) for (const [p, o] of owners) if (o === k) owners.delete(p);
          for (const k of subSeen.keys()) if (!graph.sessions.has(k.slice(0, k.lastIndexOf('/')))) subSeen.delete(k);
          void sync(false);
          saveSoon();
        }, TICK_MS);
        tick.unref?.();
      }
    },
    async off() {
      // first stop reporting (a queued event finds the consumer off), then hand every pane back
      off = true;
      if (tick) clearInterval(tick);
      tick = null;
      await releaseAll();
    },
    async stop() {
      if (tick) clearInterval(tick);
      tick = null;
      // hand every pane back: a stopped daemon must not leave herdr showing a frozen state
      const wasOn = !off;
      off = true;
      if (wasOn) await releaseAll();
      save();
      caller?.close?.();
      caller = opts.herdr === undefined ? null : opts.herdr;
    },
    async handle(d) {
      st.events++;
      if (off) return;
      const e = d.event;
      if (!e.session?.id) return;
      graph.apply(d);
      const k = sessionKey(e.agent, e.session.id);
      const alias = graph.aliases.get(k);
      const key = alias ? alias.parent : k;
      const subId = e.subagent?.id ?? alias?.sub;
      if (subId) subSeen.set(`${key}/${subId}`, Date.parse(e.ts) || now().getTime());
      const s = graph.sessions.get(key);
      const pane = s?.terminal.herdr_pane;
      if (e.event === 'session.start' && !e.subagent && !alias && s && pane) owners.set(pane, key);
      if (!pane && !recs.size) return;
      saveSoon();
      await sync(false);
    },
    routes: [
      {
        method: 'GET',
        path: '/v1/herdr',
        handle: (_req, res) => {
          const body = JSON.stringify({ panes: [...recs.values()].map(({ pane, key, agent, state, mode, identity, at }) => ({ pane, key, agent, state, mode, identity, at })), stats: consumer.stats() });
          res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
          res.end(body);
        },
      },
    ],
  };
  return consumer;
}
