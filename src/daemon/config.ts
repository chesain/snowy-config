// pipeline.json ($XDG_CONFIG_HOME/snowy/pipeline.json): the daemon's fixed port and one
// on/off switch per consumer. Optional; every key has a default.
//   { "port": 47615, "consumers": { "log": true, "fixtures": false } }
import fs from 'node:fs';
import type { Paths } from '../core/paths.ts';

/**
 * Claude Code `http` hooks expand env vars only in headers, never in the URL
 * (https://code.claude.com/docs/en/hooks §HTTP hook fields, checked 2026-12-08), so the
 * port is fixed: written into settings.json at install and read by the daemon at start.
 */
export const DEFAULT_PORT = 47615;

export type PipelineConfig = { port: number; consumers: Record<string, boolean>; error?: string };

export function readPipelineConfig(paths: Paths, env: NodeJS.ProcessEnv = {}): PipelineConfig {
  const cfg: PipelineConfig = { port: DEFAULT_PORT, consumers: {} };
  try {
    const data = JSON.parse(fs.readFileSync(paths.pipelineConfig, 'utf8'));
    if (Number.isInteger(data?.port) && data.port > 0 && data.port < 65536) cfg.port = data.port;
    if (data?.consumers && typeof data.consumers === 'object') {
      for (const [k, v] of Object.entries(data.consumers)) if (typeof v === 'boolean') cfg.consumers[k] = v;
    }
  } catch (e: any) {
    if (e.code !== 'ENOENT') cfg.error = `${paths.pipelineConfig}: ${e.message}`;
  }
  // SNOWY_PORT overrides the file (0 = any free port; tests and the bench use it)
  const p = env.SNOWY_PORT;
  if (p !== undefined && /^\d+$/.test(p) && Number(p) < 65536) cfg.port = Number(p);
  return cfg;
}

export const socketPath = (paths: Paths): string => `${paths.runtimeDir}/snowy.sock`;
export const pidPath = (paths: Paths): string => `${paths.runtimeDir}/daemon.pid`;
export const portPath = (paths: Paths): string => `${paths.runtimeDir}/port`;
export const crashedPath = (paths: Paths): string => `${paths.runtimeDir}/daemon.crashed`;
export const logPath = (paths: Paths): string => `${paths.stateDir}/daemon.log`;
export const eventsDir = (paths: Paths): string => `${paths.stateDir}/events`;
