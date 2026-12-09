// Slice 6 settings in snowy's config ($XDG_CONFIG_HOME/snowy/pipeline.json). All optional:
//   { "consumers": { "vscode": true, "paceguard": true },
//     "vscode":    { "auto_open": false },      default true: open VS Code when no window has the repo
//     "paceguard": { "gate": true } }           default false: the opt-in gate (snowy switch paceguard gate)
// The consumer switches turn the VS Code opener and the pace guard on; these keys tune them.
// Read on every use, so an edit applies without a daemon restart.
import fs from 'node:fs';
import type { Paths } from '../core/paths.ts';

export type PaceMode = 'off' | 'on' | 'gate';

export type Slice6Config = { vscode: boolean; autoOpen: boolean; paceguard: boolean; gate: boolean; mode: PaceMode };

export function slice6ConfigFrom(data: any): Slice6Config {
  const c = data && typeof data === 'object' && data.consumers && typeof data.consumers === 'object' ? data.consumers : {};
  const vscode = c.vscode === true;
  const paceguard = c.paceguard === true;
  const autoOpen = data?.vscode?.auto_open !== false;
  const gate = data?.paceguard?.gate === true;
  return { vscode, autoOpen, paceguard, gate, mode: !paceguard ? 'off' : gate ? 'gate' : 'on' };
}

export function readSlice6Config(paths: Paths): Slice6Config {
  try {
    return slice6ConfigFrom(JSON.parse(fs.readFileSync(paths.pipelineConfig, 'utf8')));
  } catch {
    return slice6ConfigFrom(null);
  }
}
