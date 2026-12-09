// `snowy overlay capture [--dry-run]`: copies today's work entries from ~/.claude/settings.json
// into <overlay>/claude/settings.json, so that `snowy sync` can own them with an empty diff.
// An entry is work when it names one of <overlay>/work-names.txt (a plugin also when its
// marketplace is a work one). A secret-looking env value is never read into the overlay: its
// name goes under keptInPlace and the value stays where it is, unowned. Entries managed policy
// or another switch controls are left out. It also lists what it does not move: work-looking
// Codex marketplaces, plugins and MCP servers, MCP servers in ~/.claude.json, and org-synced
// duplicates of plugins (`snowy switch org-duplicates`). Writes the overlay folder only.
import fs from 'node:fs';
import path from 'node:path';
import type { Paths } from '../core/paths.ts';
import { tilde } from '../core/paths.ts';
import { atomicWrite, readTextOrNull } from '../core/jsonfile.ts';
import { unifiedDiff } from '../core/diff.ts';
import { isSecret } from '../env/dotenv.ts';
import { loadSettings } from '../slice1/ops.ts';
import type { Ctx } from '../slice1/ops.ts';
import { ek, entryLabel, getEntry, isObj, liveEntries, loadNames, loadOverlay, managedReason, managedSources, namesFile, otherOwners, overlaySettingsFile, renderOverlay, same, workMatcher } from './overlay.ts';
import type { Entry, Key, Overlay } from './overlay.ts';
import { findDuplicates } from './duplicates.ts';

export type Picked = { entries: Entry[]; kept: string[]; skipped: string[] };

/** The ids (ek) of every work-looking entry: it names a work name; a plugin also when its marketplace is a work one. Secret-looking env values are matched by name only. */
export function workIds(data: any, match: (s: string) => boolean): Set<string> {
  const all = liveEntries(data);
  const mkts = new Set(all.filter((e) => e.key === 'extraKnownMarketplaces' && (match(e.id) || match(JSON.stringify(e.value)))).map((e) => e.id));
  const out = new Set<string>();
  for (const e of all) {
    const work =
      e.key === 'extraKnownMarketplaces' ? mkts.has(e.id)
      : e.key === 'enabledPlugins' ? match(e.id) || mkts.has(e.id.slice(e.id.lastIndexOf('@') + 1))
      : e.key === 'env' ? match(e.id) || (!isSecret(e.id, String(e.value)) && match(String(e.value)))
      : e.id !== '$defaults' && match(e.id);
    if (work) out.add(ek(e));
  }
  return out;
}

/** The work entries to capture: managed or switch-owned ones left out, secret-looking env values kept in place. */
export function pickWork(paths: Paths, data: any, match: (s: string) => boolean): Picked {
  const managed = managedSources(paths);
  const others = otherOwners(paths);
  const work = workIds(data, match);
  const out: Picked = { entries: [], kept: [], skipped: [] };
  for (const e of liveEntries(data)) {
    if (!work.has(ek(e))) continue;
    const why = managedReason(managed, e) ? 'managed policy controls it' : others.has(ek(e)) ? `\`snowy switch ${others.get(ek(e))}\` owns it` : null;
    if (why) out.skipped.push(`${entryLabel(e)} (${why})`);
    else if (e.key === 'env' && isSecret(e.id, String(e.value))) out.kept.push(e.id);
    else out.entries.push(e);
  }
  return out;
}

/** The new overlay: the old one's entries (live values win), then the live work entries it lacks. */
export function mergeCapture(old: Overlay | null, picked: Picked, data: any): { entries: Entry[]; kept: string[]; notes: string[] } {
  const notes: string[] = [];
  const entries: Entry[] = [];
  const seen = new Set<string>();
  for (const e of old?.entries ?? []) {
    const live = getEntry(data, e);
    if (!live.present) notes.push(`${entryLabel(e)}: kept; it is not in settings.json, so \`snowy sync\` adds it`);
    else if (!same(live.value, e.value)) {
      if (e.key === 'env' && isSecret(e.id, String(live.value))) {
        notes.push(`${entryLabel(e)}: its live value looks like a secret; moved to keptInPlace`);
        seen.add(ek(e));
        picked.kept.push(e.id);
        continue;
      }
      notes.push(`${entryLabel(e)}: took the live value`);
    }
    entries.push(live.present ? { ...e, value: live.value } : e);
    seen.add(ek(e));
  }
  for (const e of picked.entries) if (!seen.has(ek(e))) entries.push(e), seen.add(ek(e));
  const kept = [...new Set([...(old?.kept ?? []), ...picked.kept])].filter((n) => !entries.some((e) => e.key === 'env' && e.id === n));
  return { entries, kept, notes };
}

/** Work-looking names snowy reports but does not move (no key there is snowy's). */
export function proposals(paths: Paths, match: (s: string) => boolean): { codex: string[]; mcp: string[] } {
  const codex = new Set<string>();
  for (const m of (readTextOrNull(paths.codexConfig) ?? '').matchAll(/^\s*\[\s*(marketplaces|plugins|mcp_servers)\.("[^"]*"|[^.\]\s]+)/gm)) {
    const id = m[2].replace(/^"|"$/g, '');
    if (match(id)) codex.add(`[${m[1]}.${m[2]}]`);
  }
  const mcp = new Set<string>();
  try {
    const d = JSON.parse(readTextOrNull(path.join(paths.home, '.claude.json')) ?? '{}');
    const names = [...Object.keys(isObj(d?.mcpServers) ? d.mcpServers : {}), ...Object.values<any>(isObj(d?.projects) ? d.projects : {}).flatMap((p) => Object.keys(isObj(p?.mcpServers) ? p.mcpServers : {}))];
    for (const n of names) if (match(n)) mcp.add(n);
  } catch {
    /* not there or not JSON: nothing to propose */
  }
  return { codex: [...codex], mcp: [...mcp] };
}

export function capture(ctx: Ctx, dryRun: boolean): number {
  const { paths, o } = ctx;
  const t = (f: string): string => tilde(f, paths);
  const match = workMatcher(loadNames(paths));
  if (!match) {
    o.err(`snowy: overlay capture needs ${t(namesFile(paths))}: one name per line (your employer, its marketplaces, its plugin prefixes) that marks an entry as work. Nothing was written.`);
    return 1;
  }
  let old: Overlay | null;
  try {
    old = loadOverlay(paths);
  } catch (e: any) {
    o.err(`snowy: ${e.message}; fix or move it, then capture again. Nothing was written.`);
    return 1;
  }
  const doc = loadSettings(ctx);
  const picked = pickWork(paths, doc.data, match);
  const merged = mergeCapture(old, picked, doc.data);
  const by = (k: Key): number => merged.entries.filter((e) => e.key === k).length;
  const pl = (n: number, w: string): string => `${n} ${w}${n === 1 ? '' : 's'}`;
  o.out(`overlay capture: from ${t(paths.claudeSettings)}: ${pl(by('extraKnownMarketplaces'), 'marketplace')}, ${pl(by('enabledPlugins'), 'plugin')}, ${pl(by('autoMode.environment'), 'auto-mode environment rule')}, ${pl(by('env'), 'env var')}, ${pl(by('permissions.allow') + by('permissions.ask'), 'permission rule')}`);
  if (merged.kept.length) o.out(`overlay capture: ${merged.kept.length} env var${merged.kept.length === 1 ? '' : 's'} with a secret-looking value kept in place, by name only: ${merged.kept.join(', ')}`);
  for (const s of picked.skipped) o.out(`overlay capture: left out ${s}`);
  for (const n of merged.notes) o.out(`overlay capture: ${n}`);
  const pr = proposals(paths, match);
  if (pr.codex.length) o.out(`overlay capture: not moved: ${pr.codex.length} work-looking table(s) in ${t(paths.codexConfig)}: ${pr.codex.join(', ')} (propose moving them by hand)`);
  if (pr.mcp.length) o.out(`overlay capture: not moved: ${pr.mcp.length} work-looking MCP server(s) in ~/.claude.json: ${pr.mcp.join(', ')} (snowy owns no keys there)`);
  const dup = findDuplicates(paths, doc.data);
  if (dup.dupes.length) o.out(`overlay capture: ${dup.dupes.length} org plugin(s) also arrive as an org-synced copy: ${dup.dupes.map((d) => d.name).join(', ')}; \`snowy switch org-duplicates on\` turns the synced copies off (opt-in)`);
  const file = overlaySettingsFile(paths);
  const before = readTextOrNull(file);
  const after = renderOverlay(merged.entries, merged.kept);
  if (before === after) {
    o.out(`overlay capture: ${t(file)} is already current`);
    return 0;
  }
  if (dryRun) {
    const d = unifiedDiff(before ?? '', after, `a/${t(file)}`, `b/${t(file)}`);
    if (d) o.out(d.trimEnd());
    o.out('overlay capture: dry run; nothing was written');
    return 0;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  atomicWrite(file, after, { mode: 0o600 });
  o.out(`overlay capture: wrote ${t(file)}; \`snowy sync\` now owns these entries`);
  return 0;
}
