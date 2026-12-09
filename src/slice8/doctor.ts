// The session-tree part of `snowy doctor` (Slice 8): the sessions consumer's switch and its state
// in the running daemon, live sessions by agent, the herdr plugin link, herdr's config entries and
// the sidebar token reports.
import fs from 'node:fs';
import type { Paths } from '../core/paths.ts';
import { tilde } from '../core/paths.ts';
import { readPipelineConfig } from '../daemon/config.ts';
import { daemonState, sockRequest } from '../daemon/control.ts';
import { loadTree } from '../tree/data.ts';
import { visibleSessions } from '../tree/model.ts';
import { herdrConfigState } from './herdrconf.ts';
import { herdrConfigPath, pluginDir, snowyPluginState } from './install.ts';

export type TreeStatus = {
  consumer: { config: boolean | null; daemon: 'running' | 'stopped' | 'crashed' | 'unresponsive'; enabled: boolean | null; handled: number; dropped: number; errors: number };
  source: 'daemon' | 'state-files';
  live: Record<string, number>;
  needs: number;
  plugin: { state: string; root: string | null; expected: string; enabled: boolean | null };
  config: { file: string; exists: boolean; tabBar: string; key: string };
  health: any | null;
};

export async function treeStatus(paths: Paths, now: Date): Promise<TreeStatus> {
  const cfg = readPipelineConfig(paths);
  const st = await daemonState(paths);
  const c = st.health?.consumers?.find((x: any) => x.name === 'sessions');
  let health: any = null;
  if (c?.enabled) {
    try {
      const r = await sockRequest(paths, 'GET', '/v1/tree/health', undefined, {}, 1500);
      if (r.status === 200) health = JSON.parse(r.body);
    } catch {
      /* not answering */
    }
  }
  const loaded = await loadTree(paths, now);
  const live: Record<string, number> = {};
  let needs = 0;
  for (const s of visibleSessions(loaded.tree)) {
    if (s.status === 'ended') continue;
    live[s.agent] = (live[s.agent] ?? 0) + 1;
    if (s.status === 'needs_input') needs++;
  }
  const pl = snowyPluginState(paths);
  const file = herdrConfigPath(paths);
  let text: string | null = null;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    /* absent */
  }
  const conf = herdrConfigState(text);
  return {
    consumer: { config: cfg.consumers.sessions ?? null, daemon: st.state, enabled: c ? !!c.enabled : null, handled: c?.handled ?? 0, dropped: c?.dropped ?? 0, errors: c?.errors ?? 0 },
    source: loaded.from,
    live,
    needs,
    plugin: { state: pl.state, root: pl.root ?? null, expected: pluginDir(paths), enabled: pl.enabled ?? null },
    config: { file, exists: text !== null, ...conf },
    health,
  };
}

export function formatTree(s: TreeStatus, paths: Paths): string[] {
  const out = ['', 'Session tree (Slice 8)'];
  const sw = s.consumer.config === true ? 'on' : s.consumer.config === false ? 'off' : 'off (default)';
  const inDaemon = s.consumer.daemon !== 'running' ? `daemon ${s.consumer.daemon}` : s.consumer.enabled ? `running: handled ${s.consumer.handled}, dropped ${s.consumer.dropped}, errors ${s.consumer.errors}` : 'not loaded in the running daemon (run `snowy daemon restart`)';
  out.push(`  sessions consumer: ${sw} in pipeline.json; ${inDaemon}`);
  const agents = Object.entries(s.live);
  out.push(`  live sessions (${s.source === 'daemon' ? 'daemon' : 'saved state'}): ${agents.length ? agents.map(([a, n]) => `${a} ${n}`).join(', ') : 'none'}${s.needs ? `; ${s.needs} need you` : ''}`);
  if (s.health) {
    const b = s.health.backfill ?? {};
    out.push(`    backfill: claude agents ${b.claude ?? 0}, codex index ${b.codex ?? 0}, ended by roster ${b.ended ?? 0}${b.error ? `; ${b.error}` : ''}`);
    const h = s.health.herdr;
    if (h && typeof h === 'object') out.push(`    herdr tokens: ${h.ok ?? 0} sent, ${h.failed ?? 0} failed, ${h.unavailable ?? 0} skipped (no socket)${h.lastError ? `; last error: ${h.lastError}` : ''}`);
  }
  const pl = s.plugin;
  const where = pl.root && pl.root !== pl.expected ? ` from ${tilde(pl.root, paths)} (expected ${tilde(pl.expected, paths)})` : '';
  out.push(`  herdr plugin snowy: ${pl.state === 'linked' ? `linked${pl.enabled === false ? ', DISABLED' : ''}${where}` : pl.state}`);
  if (!s.config.exists) out.push(`  herdr config: ${tilde(s.config.file, paths)} not found`);
  else {
    const tab = { snowy: 'snowy tree --summary', 'agent-board': 'still agent-board (run `snowy switch tree on`)', absent: 'no --summary entry (herdr-radar may have rewritten its tab-bar block)' }[s.config.tabBar];
    const key = { snowy: 'snowy tree popup', 'agent-board': 'still the agent-board popup', other: 'bound to something else', absent: 'not bound' }[s.config.key];
    out.push(`  herdr config: tab bar ${tab}; prefix+d ${key}`);
  }
  return out;
}
