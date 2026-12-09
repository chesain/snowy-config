// The Slice 6 part of `snowy doctor`: the Snowy Turns extension (installed version, read from
// VS Code's extensions.json, against the built .vsix), live window heartbeats, waiting reveal
// requests, the VS Code opener and the pace guard mode, and the daemon's counters for both.
// Read-only; it never runs `code`.
import fs from 'node:fs';
import path from 'node:path';
import type { Paths } from '../core/paths.ts';
import { tilde } from '../core/paths.ts';
import { daemonState, sockRequest } from '../daemon/control.ts';
import { liveWindows, requestsDir, windowsDir } from '../tree/actions.ts';
import { listRecords } from '../turns/record.ts';
import { readSlice6Config } from './config.ts';
import type { PaceMode } from './config.ts';
import { EXTENSION_ID, markerFile, vsixInfo } from './install.ts';

type Consumer = { enabled: boolean | null; live?: any };

export type Slice6Report = {
  extension: { installed: string | null; bySnowy: boolean; vsix: string | null; vsixVersion: string | null; vsixBuilt: boolean };
  windows: { live: number; stale: number; folders: string[] };
  requests: number;
  opener: { on: boolean; autoOpen: boolean; daemon: Consumer };
  paceguard: { mode: PaceMode; daemon: Consumer; holding: number };
  daemon: string;
};

/** The installed version of Snowy Turns from ~/.vscode/extensions/extensions.json (null when absent). */
export function installedFromManifest(paths: Paths): string | null {
  try {
    const list = JSON.parse(fs.readFileSync(path.join(paths.home, '.vscode', 'extensions', 'extensions.json'), 'utf8'));
    const e = Array.isArray(list) ? list.find((x: any) => String(x?.identifier?.id ?? '').toLowerCase() === EXTENSION_ID) : null;
    return typeof e?.version === 'string' ? e.version : null;
  } catch {
    return null;
  }
}

function countJson(dir: string): number {
  try {
    return fs.readdirSync(dir).filter((n) => n.endsWith('.json') && !n.startsWith('.')).length;
  } catch {
    return 0;
  }
}

export async function slice6Status(paths: Paths, now: Date): Promise<Slice6Report> {
  const cfg = readSlice6Config(paths);
  const v = vsixInfo(paths);
  const live = liveWindows(paths, now.getTime());
  const st = await daemonState(paths);
  const consumer = async (name: string, route: string): Promise<Consumer> => {
    const c = st.health?.consumers?.find((x: any) => x.name === name);
    const out: Consumer = { enabled: c ? !!c.enabled : null };
    if (c?.enabled) {
      try {
        const r = await sockRequest(paths, 'GET', route, undefined, {}, 1500);
        if (r.status === 200) out.live = JSON.parse(r.body);
      } catch {
        /* not answering */
      }
    }
    return out;
  };
  return {
    extension: { installed: installedFromManifest(paths), bySnowy: fs.existsSync(markerFile(paths)), vsix: v.file, vsixVersion: v.version, vsixBuilt: !!v.file && fs.existsSync(v.file) },
    windows: { live: live.length, stale: countJson(windowsDir(paths)) - live.length, folders: [...new Set(live.flatMap((w) => w.folders))] },
    requests: countJson(requestsDir(paths)),
    opener: { on: cfg.vscode, autoOpen: cfg.autoOpen, daemon: await consumer('vscode', '/v1/vscode') },
    paceguard: { mode: cfg.mode, daemon: await consumer('paceguard', '/v1/paceguard'), holding: cfg.gate ? listRecords(paths).filter((f) => f.rec.level === 'gate' && !f.rec.reviewed && !f.rec.acked && !f.rec.flags.includes('git-sync')).length : 0 },
    daemon: st.state,
  };
}

const MODE: Record<PaceMode, string> = { off: 'off', on: 'on (notice + warn)', gate: 'gate (notice + warn + gate)' };

export function formatSlice6(s: Slice6Report, paths: Paths): string[] {
  const out = ['', 'VS Code review and pace guard (slice 6)'];
  const e = s.extension;
  const built = e.vsixBuilt ? `vsix ${e.vsixVersion} built` : `vsix not built (npm --prefix vscode ci && npm --prefix vscode run package)`;
  out.push(`  extension: ${e.installed ? `${EXTENSION_ID} ${e.installed} installed${e.bySnowy ? ' by snowy' : ''}` : 'not installed'}; ${built}`);
  if (e.installed && e.vsixVersion && e.installed !== e.vsixVersion) out.push(`  ! installed ${e.installed} differs from the built ${e.vsixVersion}; run \`snowy switch vscode on\` again`);
  out.push(`  windows: ${s.windows.live} live${s.windows.folders.length ? ` (${s.windows.folders.map((f) => tilde(f, paths)).join(', ')})` : ''}${s.windows.stale > 0 ? `, ${s.windows.stale} stale heartbeat${s.windows.stale === 1 ? '' : 's'}` : ''}`);
  if (s.requests) out.push(`  reveal requests waiting: ${s.requests} (a window takes them when it has the repo; stale ones go after 2 min)`);
  const d = (c: Consumer): string => (c.enabled === null ? `daemon ${s.daemon}` : `daemon ${s.daemon}, consumer ${c.enabled ? 'loaded' : 'not loaded'}`);
  const ol = s.opener.daemon.live;
  out.push(`  VS Code opener: ${s.opener.on ? 'on' : 'off'}${s.opener.on && !s.opener.autoOpen ? ' (auto_open false)' : ''}; ${d(s.opener.daemon)}${ol ? `; opened ${ol.opened}, covered ${ol.covered}, not reopened ${ol.closedByUser}` : ''}`);
  const pl = s.paceguard.daemon.live;
  out.push(`  pace guard: ${MODE[s.paceguard.mode]}; ${d(s.paceguard.daemon)}${pl ? `; ${pl.prompts} prompts, ${pl.warned} warned, ${pl.blocked} held, ${pl.skipped} skipped` : ''}`);
  if (s.paceguard.holding) out.push(`  pace gate: ${s.paceguard.holding} turn${s.paceguard.holding === 1 ? '' : 's'} holding the next prompt (review them, \`snowy turns ack\`, or start the prompt with !skip)`);
  if ((s.opener.on && s.opener.daemon.enabled === false) || (s.paceguard.mode !== 'off' && s.paceguard.daemon.enabled === false)) out.push('  ! the running daemon has not loaded a switched-on consumer; run `snowy daemon restart`');
  return out;
}
