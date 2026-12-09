// Slice 8d: snowy's order for herdr's Agents list, and herdr-radar's own order switched off.
//
// herdr 0.9.5 has one agent-view slot; the last `agent.view.set` wins, nothing is persisted, and
// `agent.view.clear {source}` only clears a view of that source (src/app/api/agent_view.rs). The
// sort compares herdr's `workspace_order` (numbers), then the string token snowy_sort; a missing
// value sorts last and ties keep herdr's order (src/agent_view_eval.rs compare_optional_values;
// src/app/agent_view.rs sorts with a stable sort_by). herdr's client uses the server's order only
// when the view has a label (src/client/shell/agent_sidebar.rs ordered_agent_pane_ids).
//
// herdr-radar re-sets its own view every 15 s unless its order is `off`. That choice is the file
// <XDG_STATE_HOME>/herdr/plugins/hhdebb.herdr-radar/agent-view.on: "grouped", "recent" or "off",
// written without a newline; missing or unknown means its default, grouped (its lib/view.js mode(),
// setMode()). Its daemon reads the file on every frame and on its 15 s timer and watches its folder,
// so a change needs no restart; with `off` it never sets or clears a view (reassert(), the startup
// hook `agent-view.js --reapply`). herdr-radar 1.5.2 at commit 8619655, checked 2026-12-09.
import fs from 'node:fs';
import path from 'node:path';
import type { Paths } from '../core/paths.ts';
import { readTextOrNull } from '../core/jsonfile.ts';
import { findBlock } from '../slice3/toml.ts';
import type { CodexBlock } from '../slice3/toml.ts';
import { herdrConfigPath } from '../slice7/config.ts';
import { RADAR_ID } from '../tree/marks.ts';
import { TOKEN_SOURCE } from '../consumers/herdr-tokens.ts';
import type { HerdrCaller, HerdrReply } from '../consumers/herdr-tokens.ts';

export const SNOWY_BLOCK: CodexBlock = { name: 'snowy sidebar', begin: '# >>> snowy sidebar', end: '# <<< snowy sidebar', text: '' };
/** the cell only the tree layout (Slice 8d) has: with it, snowy's order belongs on the list */
export const TREE_CELL = '$snowy_gap';

/** snowy's view: herdr's workspace order, then snowy's place in the workspace. */
export const VIEW = {
  source: TOKEN_SOURCE,
  label: 'tree',
  sort: [
    { field: 'workspace_order', order: 'asc' },
    { field: { token: 'snowy_sort' }, order: 'asc' },
  ],
};

export type RadarOrder = 'grouped' | 'recent' | 'off';

export const radarStateDir = (paths: Paths): string => path.join(path.dirname(paths.stateDir), 'herdr', 'plugins', RADAR_ID);
export const radarOrderFile = (paths: Paths): string => path.join(radarStateDir(paths), 'agent-view.on');

/** herdr-radar's order as its daemon reads it. */
export function radarOrder(paths: Paths): RadarOrder {
  const v = readTextOrNull(radarOrderFile(paths))?.trim();
  return v === 'off' || v === 'recent' ? v : 'grouped';
}

/** Is snowy's tree layout in herdr's config.toml (snowy's sidebar block, with the tree's cells)? */
export function treeLayoutOn(paths: Paths): boolean {
  const text = readTextOrNull(herdrConfigPath(paths));
  if (text === null) return false;
  const b = findBlock(text, SNOWY_BLOCK);
  return b.state === 'present' && b.text.includes(`"${TREE_CELL}"`);
}

export const setView = (caller: HerdrCaller): Promise<HerdrReply> => caller.call('agent.view.set', VIEW);
export const clearView = (caller: HerdrCaller): Promise<HerdrReply> => caller.call('agent.view.clear', { source: VIEW.source });

/** True when herdr-radar's flag file is there (its state folder exists: it ran here). */
export const radarStateExists = (paths: Paths): boolean => fs.existsSync(radarStateDir(paths));
