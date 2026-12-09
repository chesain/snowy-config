// The Slice 7 part of `snowy doctor`: the herdr and notify consumers' switches and their state
// in the running daemon, the panes snowy reports to herdr (or defers on), herdr's own popup
// setting, and the notifications sent and suppressed (by reason) in the last 24 hours.
import fs from 'node:fs';
import path from 'node:path';
import type { Paths } from '../core/paths.ts';
import { readPipelineConfig } from '../daemon/config.ts';
import { daemonState, sockRequest } from '../daemon/control.ts';
import { readHerdrState } from '../consumers/herdr-state.ts';
import type { Decision } from '../consumers/notify.ts';
import type { NotifySettings, ToastDelivery } from './config.ts';
import { herdrStateFile, herdrToastDelivery, notifyLogDir, readNotifySettings } from './config.ts';

type ConsumerState = { config: boolean | null; daemon: string; enabled: boolean | null; handled: number; dropped: number; errors: number };
type PaneView = { pane: string; agent: string; state: string; mode: string; identity: string | null };

export type Slice7Status = {
  herdr: ConsumerState & { from: 'daemon' | 'state-file'; panes: PaneView[]; live: any | null };
  notify: ConsumerState & { settings: NotifySettings; toast: ToastDelivery; day: { sent: number; via: Record<string, number>; suppressed: Record<string, number> }; live: any | null };
};

async function consumerState(paths: Paths, name: string, st: Awaited<ReturnType<typeof daemonState>>, route: string): Promise<{ c: ConsumerState; live: any | null }> {
  const cfg = readPipelineConfig(paths);
  const c = st.health?.consumers?.find((x: any) => x.name === name);
  let live: any = null;
  if (c?.enabled) {
    try {
      const r = await sockRequest(paths, 'GET', route, undefined, {}, 1500);
      if (r.status === 200) live = JSON.parse(r.body);
    } catch {
      /* not answering */
    }
  }
  return { c: { config: Object.hasOwn(cfg.consumers, name) ? cfg.consumers[name] : null, daemon: st.state, enabled: c ? !!c.enabled : null, handled: c?.handled ?? 0, dropped: c?.dropped ?? 0, errors: c?.errors ?? 0 }, live };
}

/** Notification decisions from the log since `since` (today's and yesterday's files). */
export function readDecisions(paths: Paths, since: Date): Decision[] {
  const dir = notifyLogDir(paths);
  const out: Decision[] = [];
  let files: string[] = [];
  try {
    files = fs.readdirSync(dir).filter((f) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort().slice(-3);
  } catch {
    return out;
  }
  for (const f of files) {
    for (const line of fs.readFileSync(path.join(dir, f), 'utf8').split('\n')) {
      if (!line) continue;
      try {
        const d = JSON.parse(line);
        if (Date.parse(d.ts) >= since.getTime()) out.push(d);
      } catch {
        /* a torn line */
      }
    }
  }
  return out;
}

export async function slice7Status(paths: Paths, now: Date): Promise<Slice7Status> {
  const st = await daemonState(paths);
  const h = await consumerState(paths, 'herdr', st, '/v1/herdr');
  const n = await consumerState(paths, 'notify', st, '/v1/notify');
  const livePanes = Array.isArray(h.live?.panes) ? h.live.panes : null;
  const panes: PaneView[] = (livePanes ?? readHerdrState(herdrStateFile(paths))?.panes ?? []).map((p: any) => ({ pane: p.pane, agent: p.agent, state: p.state, mode: p.mode, identity: p.identity ?? null }));
  const day = { sent: 0, via: {} as Record<string, number>, suppressed: {} as Record<string, number> };
  for (const d of readDecisions(paths, new Date(now.getTime() - 86_400_000))) {
    if (d.outcome === 'sent') {
      day.sent++;
      day.via[d.via ?? '?'] = (day.via[d.via ?? '?'] ?? 0) + 1;
    } else day.suppressed[d.reason ?? '?'] = (day.suppressed[d.reason ?? '?'] ?? 0) + 1;
  }
  return {
    herdr: { ...h.c, from: livePanes ? 'daemon' : 'state-file', panes, live: h.live?.stats ?? null },
    notify: { ...n.c, settings: readNotifySettings(paths), toast: herdrToastDelivery(paths), day, live: n.live?.stats ?? null },
  };
}

const sw = (c: boolean | null): string => (c === true ? 'on' : c === false ? 'off' : 'off (default)');
const running = (c: ConsumerState): string =>
  c.daemon !== 'running' ? `daemon ${c.daemon}` : c.enabled ? `running: handled ${c.handled}, dropped ${c.dropped}, errors ${c.errors}` : c.config ? 'not loaded in the running daemon (run `snowy daemon restart`)' : 'not running';
const counts = (m: Record<string, number>): string =>
  Object.entries(m)
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => `${k} ${v}`)
    .join(', ');

export function formatSlice7(s: Slice7Status): string[] {
  const out = ['', 'herdr state and notifications (Slice 7)'];
  out.push(`  herdr consumer: ${sw(s.herdr.config)} in pipeline.json; ${running(s.herdr)}`);
  const rep = s.herdr.panes.filter((p) => p.mode === 'reported');
  const def = s.herdr.panes.filter((p) => p.mode === 'deferred');
  const from = s.herdr.from === 'daemon' ? '' : ' (saved state)';
  out.push(`    panes reported${from}: ${rep.length ? rep.map((p) => `${p.pane} ${p.agent} ${p.state}`).join(', ') : 'none'}`);
  if (def.length) {
    const by: Record<string, number> = {};
    for (const p of def) by[p.identity ?? '?'] = (by[p.identity ?? '?'] ?? 0) + 1;
    out.push(`    panes deferred to herdr's own identity (herdr 0.9.5 ignores snowy's state there): ${counts(by)}`);
  }
  const l = s.herdr.live;
  if (l) out.push(`    reports ${l.reports ?? 0}, releases ${l.releases ?? 0}, deferrals ${l.deferred ?? 0}, errors ${l.errors ?? 0}${l.lastError ? `; last error: ${l.lastError}` : ''}`);
  const n = s.notify;
  out.push(`  notify consumer: ${sw(n.config)} in pipeline.json; ${running(n)}`);
  out.push(
    `    herdr's own popups ([ui.toast] delivery): ${n.toast}${n.toast === 'off' ? ' → snowy notifies every session' : ' → herdr panes herdr already shows as blocked are left to herdr'}; at most one per session per ${n.settings.rateLimitSec} s; long-turn "finished": ${n.settings.done ? `on (≥ ${n.settings.doneAfterSec} s)` : 'off'}`,
  );
  const sup = Object.values(n.day.suppressed).reduce((a, b) => a + b, 0);
  out.push(`    last 24 h: ${n.day.sent} sent${n.day.sent ? ` (${counts(n.day.via)})` : ''}, ${sup} suppressed${sup ? ` (${counts(n.day.suppressed)})` : ''}`);
  return out;
}
