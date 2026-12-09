// The pipeline part of `snowy doctor`: hooks wired exactly once per event in both agents,
// managed-policy conflicts, the client binary, the daemon's health (drops per consumer,
// unknown native events), Codex hook trust, and hook latency from the event log.
import fs from 'node:fs';
import path from 'node:path';
import type { Paths } from '../core/paths.ts';
import { tilde } from '../core/paths.ts';
import { readJson, readJsonl, readTextOrNull } from '../core/jsonfile.ts';
import { CLAUDE_COMMAND_EVENTS, CLAUDE_HTTP_EVENTS } from '../pipeline/claude.ts';
import { CODEX_EVENTS } from '../pipeline/codex.ts';
import { eventsDir, readPipelineConfig } from '../daemon/config.ts';
import { daemonState } from '../daemon/control.ts';
import type { DaemonState } from '../daemon/control.ts';
import { localDate } from '../consumers/log.ts';
import { latency } from '../core/stats.ts';
import type { Latency } from '../core/stats.ts';
import { URL_PATTERN, isSnowyClaude, isSnowyCodex, managedConflicts } from './install.ts';
import type { PolicyConflict } from './install.ts';
import { homes as codexHomes } from '../slice11/content.ts';
import type { Home } from '../slice11/content.ts';

export type Wiring = { file: string; exists: boolean; error?: string; perEvent: Record<string, number>; missing: string[]; duplicated: string[]; wrongPort: string[] };

export type CodexWiring = Wiring & { trust: { trusted: number; known: boolean }; featureOff: boolean };

export type PipelineStatus = {
  port: number;
  claude: Wiring & { allowedHttpHookUrls: 'present' | 'missing' | 'absent' };
  /** the work home ($CODEX_HOME, default ~/.codex); null when it does not exist */
  codex: CodexWiring | null;
  /** ~/.codex-personal: its folder, and its wiring when it exists (absent when CODEX_HOME is that home) */
  codexPersonal?: { dir: string; wiring: CodexWiring | null };
  managed: PolicyConflict[];
  client: { path: string; exists: boolean; kind: 'c' | 'sh' | 'other' | null };
  daemon: Pick<DaemonState, 'state' | 'pid' | 'lastAlive' | 'reportedCrash'> & { consumers: any[]; unknownEvents: Record<string, number>; unknownFields: Record<string, number>; events: number; rejected: Record<string, number> };
  latency: { days: number; files: number; client: Latency; http: Latency; byAgent: Record<string, Latency> };
};

function wiring(file: string, events: string[], ours: (h: any) => boolean, port: number | null): Wiring {
  const w: Wiring = { file, exists: fs.existsSync(file), perEvent: {}, missing: [], duplicated: [], wrongPort: [] };
  let data: any = {};
  try {
    data = readJson(file).data;
  } catch (e: any) {
    w.error = e.message;
  }
  for (const e of events) {
    let n = 0;
    for (const g of Array.isArray(data?.hooks?.[e]) ? data.hooks[e] : []) {
      for (const h of Array.isArray(g?.hooks) ? g.hooks : []) {
        if (!ours(h)) continue;
        n++;
        if (port !== null && h.type === 'http' && !h.url.startsWith(`http://127.0.0.1:${port}/`)) w.wrongPort.push(e);
      }
    }
    w.perEvent[e] = n;
    if (n === 0) w.missing.push(e);
    if (n > 1) w.duplicated.push(e);
  }
  return w;
}

const LABEL = (e: string): string => e.replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase();

/** Trusted snowy entries per Codex's [hooks.state."<file>:<event>:<group>:<handler>"] tables (key format from codex-rs/hooks/src/lib.rs). */
function codexTrust(home: Home, hooks: any): { trusted: number; known: boolean } {
  let toml = '';
  try {
    toml = fs.readFileSync(home.config, 'utf8');
  } catch {
    return { trusted: 0, known: false };
  }
  const trusted = new Set<string>();
  let cur: string | null = null;
  for (const line of toml.split('\n')) {
    const h = /^\s*\[hooks\.state\."(.+)"\]\s*$/.exec(line);
    if (h) cur = h[1];
    else if (/^\s*\[/.test(line)) cur = null;
    else if (cur && /^\s*trusted_hash\s*=/.test(line)) trusted.add(cur);
  }
  let n = 0;
  let any = false;
  for (const e of CODEX_EVENTS) {
    (Array.isArray(hooks?.[e]) ? hooks[e] : []).forEach((g: any, gi: number) =>
      (Array.isArray(g?.hooks) ? g.hooks : []).forEach((h: any, hi: number) => {
        if (!isSnowyCodex(h)) return;
        const key = `${home.hooks}:${LABEL(e)}:${gi}:${hi}`;
        if ([...trusted].some((k) => k.startsWith(home.hooks + ':'))) any = true;
        if (trusted.has(key)) n++;
      }),
    );
  }
  return { trusted: n, known: any };
}

/** Daemon-side latency from the event log: client events from the client's start stamp to the reply, http events receive to reply. */
export function logLatency(paths: Paths, days: number, today: Date): PipelineStatus['latency'] {
  const client: number[] = [];
  const http: number[] = [];
  const by: Record<string, number[]> = {};
  let files = 0;
  for (let i = 0; i < days; i++) {
    const f = path.join(eventsDir(paths), `${localDate(new Date(today.getTime() - i * 86_400_000))}.jsonl`);
    const events = readJsonl(f);
    if (!events) continue;
    files++;
    for (const e of events) {
      const r = e?.timing?.reply_ms;
      if (typeof r !== 'number') continue;
      let ms = r;
      if (e.timing.client_start) {
        ms = Date.parse(e.timing.recv) - Date.parse(e.timing.client_start) + r;
        if (!Number.isFinite(ms) || ms < 0 || ms > 60_000) continue;
        client.push(ms);
      } else http.push(ms);
      (by[e.agent] ??= []).push(ms);
    }
  }
  return { days, files, client: latency(client), http: latency(http), byAgent: Object.fromEntries(Object.entries(by).map(([k, v]) => [k, latency(v)])) };
}

export async function pipelineStatus(paths: Paths, opts: { days?: number; now?: Date } = {}): Promise<PipelineStatus> {
  const cfg = readPipelineConfig(paths);
  const claudeW = wiring(paths.claudeSettings, [...CLAUDE_COMMAND_EVENTS, ...CLAUDE_HTTP_EVENTS], isSnowyClaude, cfg.port);
  let allowed: 'present' | 'missing' | 'absent' = 'absent';
  try {
    const list = readJson(paths.claudeSettings).data?.allowedHttpHookUrls;
    allowed = Array.isArray(list) ? (list.includes(URL_PATTERN) ? 'present' : 'missing') : 'absent';
  } catch {
    /* reported by wiring */
  }
  const codexWiring = (h: Home): CodexWiring | null => {
    if (!fs.existsSync(h.dir)) return null;
    const w = wiring(h.hooks, CODEX_EVENTS, isSnowyCodex, null);
    let hooks: any = {};
    try {
      hooks = readJson(h.hooks).data?.hooks;
    } catch {
      /* in w.error */
    }
    const toml = readTextOrNull(h.config) ?? '';
    const featureOff = /^\s*\[features\][^[]*^\s*hooks\s*=\s*false/ms.test(toml);
    return { ...w, trust: codexTrust(h, hooks), featureOff };
  };
  const [work, personal] = codexHomes(paths);
  const codex = codexWiring(work);
  const codexPersonal = personal ? { dir: personal.dir, wiring: codexWiring(personal) } : undefined;
  let kind: PipelineStatus['client']['kind'] = null;
  try {
    const head = Buffer.alloc(4);
    const fd = fs.openSync(paths.hookBinPath, 'r');
    fs.readSync(fd, head, 0, 4, 0);
    fs.closeSync(fd);
    kind = head.toString('latin1', 0, 2) === '#!' ? 'sh' : [0xfeedfacf, 0xcffaedfe, 0x7f454c46].includes(head.readUInt32BE(0)) ? 'c' : 'other';
  } catch {
    /* absent */
  }
  const st = await daemonState(paths);
  const h = st.health;
  return {
    port: cfg.port,
    claude: { ...claudeW, allowedHttpHookUrls: allowed },
    codex,
    ...(codexPersonal ? { codexPersonal } : {}),
    managed: managedConflicts(paths, cfg.port),
    client: { path: paths.hookBinPath, exists: kind !== null, kind },
    daemon: { state: st.state, pid: st.pid, lastAlive: st.lastAlive, reportedCrash: st.reportedCrash, consumers: h?.consumers ?? [], unknownEvents: h?.unknown_events ?? {}, unknownFields: h?.unknown_fields ?? {}, events: h?.events ?? 0, rejected: h?.rejected ?? {} },
    latency: logLatency(paths, opts.days ?? 7, opts.now ?? new Date()),
  };
}

const fmtL = (l: Latency): string => (l.n ? `p50 ${l.p50} ms, p95 ${l.p95} ms (${l.n} events)` : 'no events');

export function formatPipeline(s: PipelineStatus, paths: Paths): string[] {
  const out = ['', 'Event pipeline (Slice 4, shadow)'];
  const wl = (label: string, w: Wiring, total: number): void => {
    const wired = total - w.missing.length;
    out.push(`  ${label}: ${w.error ? `unreadable (${w.error})` : `${wired}/${total} events wired`}${w.duplicated.length ? `; DUPLICATED: ${w.duplicated.join(', ')}` : ''}${w.wrongPort.length ? `; wrong port on ${w.wrongPort.join(', ')} (expected ${s.port})` : ''}`);
    if (wired && w.missing.length) out.push(`    missing: ${w.missing.join(', ')}`);
  };
  wl(`Claude ${tilde(s.claude.file, paths)}`, s.claude, CLAUDE_COMMAND_EVENTS.length + CLAUDE_HTTP_EVENTS.length);
  if (s.claude.perEvent.PreToolUse) out.push(`    allowedHttpHookUrls "${URL_PATTERN}": ${s.claude.allowedHttpHookUrls}`);
  const codexHome = (label: string, c: CodexWiring, open: string): void => {
    wl(`${label} ${tilde(c.file, paths)}`, c, CODEX_EVENTS.length);
    const wired = CODEX_EVENTS.length - c.missing.length;
    if (wired) out.push(`    trust: ${c.trust.known ? `${c.trust.trusted}/${wired} snowy entries trusted in config.toml [hooks.state]` : `not readable from config.toml; check /hooks in ${open}`}${c.trust.trusted < wired ? ` (approve them once in ${open}: /hooks)` : ''}`);
    if (c.featureOff) out.push('    WARNING: [features] hooks = false in config.toml; Codex runs no hooks');
  };
  if (s.codex) codexHome('Codex', s.codex, 'Codex');
  else out.push('  Codex: ~/.codex not found; skipped');
  if (s.codexPersonal?.wiring) codexHome('Codex (personal)', s.codexPersonal.wiring, `\`codexp\``);
  else if (s.codexPersonal) out.push(`  Codex (personal): ${tilde(s.codexPersonal.dir, paths)} not found; skipped`);
  if (s.codex && s.codexPersonal?.wiring) out.push('    (each Codex home trusts its own hooks: /hooks in each)');
  for (const c of s.managed) out.push(`  MANAGED POLICY ${c.key}: ${c.problem}`);
  out.push(`  client ${tilde(s.client.path, paths)}: ${s.client.exists ? (s.client.kind === 'c' ? 'C client' : s.client.kind === 'sh' ? 'sh + curl fallback' : 'unknown file') : 'not installed'}`);
  const d = s.daemon;
  out.push(`  daemon: ${d.state}${d.pid ? ` (pid ${d.pid})` : ''}${d.state === 'crashed' ? `, last alive ${d.lastAlive}` : ''}${d.reportedCrash ? `; last reported crash ${d.reportedCrash}` : ''}; port ${s.port}`);
  for (const c of d.consumers) out.push(`    consumer ${c.name}: ${c.enabled ? 'on' : 'off'}, handled ${c.handled}, dropped ${c.dropped}, errors ${c.errors}, late replies ${c.late}`);
  const rej = Object.entries(d.rejected);
  if (rej.length) out.push(`    rejected requests (hardening): ${rej.map(([k, v]) => `${k} x${v}`).join(', ')}`);
  const unk = Object.entries(d.unknownEvents);
  if (unk.length) out.push(`    unknown native events (an agent update?): ${unk.map(([k, v]) => `${k} x${v}`).join(', ')}`);
  const unf = Object.entries(d.unknownFields);
  if (unf.length) out.push(`    unknown native fields: ${unf.slice(0, 12).map(([k, v]) => `${k} x${v}`).join(', ')}${unf.length > 12 ? ` (+${unf.length - 12})` : ''}`);
  out.push(`  hook latency, daemon side, last ${s.latency.days} days (${s.latency.files} log files): client ${fmtL(s.latency.client)}; http ${fmtL(s.latency.http)}`);
  out.push('    (excludes process spawn and exit; `snowy doctor --bench` measures what the agent sees)');
  return out;
}
