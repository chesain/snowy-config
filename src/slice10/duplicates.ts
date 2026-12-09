// `snowy switch org-duplicates on|off` (opt-in, never part of sync or install): D12 keeps the
// marketplace copy of each org plugin and drops its org-synced duplicate. Claude Code loads a
// plugin synced from claude.ai as `<name>@synced`, and `"<name>@synced": false` in the user's
// enabledPlugins turns that copy off (what `claude plugin disable <name>@synced` saves). A copy
// the organization marks as required can't be turned off, so it is left alone. Nothing is
// deleted: the synced folder stays as Claude Code keeps it. Off puts the earlier values back.
import fs from 'node:fs';
import path from 'node:path';
import type { Paths } from '../core/paths.ts';
import { clone, readTextOrNull } from '../core/jsonfile.ts';
import { editSettings, registerUndo } from '../slice1/ops.ts';
import type { Ctx, Transform } from '../slice1/ops.ts';
import { isObj } from './overlay.ts';

export const DUPES = 'org-duplicates';
export type Dupe = { name: string; synced: string; kept: string[]; required: boolean; off: boolean };

const syncedRoot = (paths: Paths): string => path.join(paths.claudeDir, 'plugins', 'synced');

/** Plugins synced from claude.ai (from each account folder's manifest.json; names only). */
export function syncedPlugins(paths: Paths): { name: string; required: boolean }[] {
  const out = new Map<string, boolean>();
  let dirs: string[] = [];
  try {
    dirs = fs.readdirSync(syncedRoot(paths));
  } catch {
    return [];
  }
  for (const d of dirs) {
    try {
      const m = JSON.parse(readTextOrNull(path.join(syncedRoot(paths), d, 'manifest.json')) ?? 'null');
      for (const p of Array.isArray(m?.plugins) ? m.plugins : []) if (typeof p?.name === 'string') out.set(p.name, (out.get(p.name) ?? false) || p.installationPreference === 'required');
    } catch {
      /* not a manifest we can read */
    }
  }
  return [...out].map(([name, required]) => ({ name, required }));
}

/** Synced plugins that are also enabled from a marketplace under the same name. */
export function findDuplicates(paths: Paths, data: any): { dupes: Dupe[] } {
  const ep = isObj(data?.enabledPlugins) ? data.enabledPlugins : {};
  const dupes: Dupe[] = [];
  for (const s of syncedPlugins(paths)) {
    const kept = Object.keys(ep).filter((id) => ep[id] === true && id.startsWith(`${s.name}@`) && !id.endsWith('@synced'));
    if (kept.length) dupes.push({ name: s.name, synced: `${s.name}@synced`, kept, required: s.required, off: ep[`${s.name}@synced`] === false });
  }
  return { dupes };
}

type DupeChange = { part: typeof DUPES; set: { id: string; created: boolean; prev?: unknown }[]; createdKeys: string[] };

function transform(ctx: Ctx): Transform {
  return (input) => {
    const data = clone(input);
    const { dupes } = findDuplicates(ctx.paths, data);
    const summary: string[] = [];
    const change: DupeChange = { part: DUPES, set: [], createdKeys: [] };
    for (const d of dupes) {
      if (d.required) summary.push(`${DUPES}: ${d.synced} is required by your organization and can't be turned off; left on`);
      else if (!d.off) {
        if (!isObj(data.enabledPlugins)) throw new Error('settings.json "enabledPlugins" is not an object; snowy will not touch it');
        const ep = data.enabledPlugins;
        change.set.push(Object.hasOwn(ep, d.synced) ? { id: d.synced, created: false, prev: ep[d.synced] } : { id: d.synced, created: true });
        ep[d.synced] = false;
        summary.push(`${DUPES}: set enabledPlugins["${d.synced}"] = false (the marketplace copy ${d.kept.join(', ')} stays)`);
      }
    }
    if (!dupes.length) summary.push(`${DUPES}: no org plugin is installed twice`);
    return { data, changed: change.set.length > 0, summary: change.set.length ? summary : [], details: { ...change, what: `${change.set.length} org-synced duplicates turned off` } };
  };
}

registerUndo(DUPES, {
  json: (input, rec) => {
    const data = clone(input);
    let n = 0;
    for (const s of (rec.details as DupeChange).set) {
      if (!isObj(data.enabledPlugins) || data.enabledPlugins[s.id] !== false) continue;
      if (s.created) delete data.enabledPlugins[s.id];
      else data.enabledPlugins[s.id] = s.prev;
      n++;
    }
    return { data, note: `put back ${n} enabledPlugins value${n === 1 ? '' : 's'}` };
  },
});

export function duplicatesOn(ctx: Ctx, dryRun: boolean): number {
  if (!fs.existsSync(ctx.paths.claudeSettings)) {
    ctx.o.out(`${DUPES}: no ~/.claude/settings.json; nothing to do`);
    return 0;
  }
  editSettings(ctx, DUPES, transform(ctx), dryRun);
  return 0;
}
