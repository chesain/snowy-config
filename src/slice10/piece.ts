// The `work-overlay` piece (`snowy sync`, `snowy switch work-overlay on|off`): makes the
// overlay's entries in ~/.claude/settings.json snowy's. An entry already there with the
// overlay's value is taken over as it is (no byte changes, one journal record, so the
// takeover of today's live config is an empty diff). A missing entry is added. An entry the
// overlay owned and changed is updated; one the overlay dropped is removed. Anything else is
// refused before a write: an entry with another value that snowy doesn't own (it would be an
// edit in place), a key managed policy controls, an entry another switch owns, a secret-looking
// env value. Off: the journal gives back the earlier bytes.
import fs from 'node:fs';
import { tilde } from '../core/paths.ts';
import { clone, render, sha256 } from '../core/jsonfile.ts';
import { appendRecord, newId, saveBackup } from '../core/journal.ts';
import { unifiedDiff } from '../core/diff.ts';
import { redactSettings } from '../core/redact.ts';
import { isSecret } from '../env/dotenv.ts';
import { loadSettings, now, registerUndo, writeEdit } from '../slice1/ops.ts';
import type { Ctx } from '../slice1/ops.ts';
import type { Paths } from '../core/paths.ts';
import { dropCreated, dropEntry, ek, entryLabel, FEATURE, getEntry, loadOverlay, managedReason, managedSources, otherOwners, overlaySettingsFile, ownedEntries, putEntry, same } from './overlay.ts';
import type { Entry, Key, Overlay } from './overlay.ts';

export type Change = { kind: 'add' | 'update' | 'remove' | 'adopt' | 'release'; key: Key; id: string; value: unknown; prev?: unknown; index?: number };
export type Plan = { refusals: string[]; changes: Change[]; owned: Entry[]; data: any; created: string[]; notes: string[] };

export const writes = (p: Plan): boolean => p.changes.some((c) => c.kind === 'add' || c.kind === 'update' || c.kind === 'remove');

export function planOverlay(paths: Paths, data: any, ov: Overlay): Plan {
  const managed = managedSources(paths);
  const others = otherOwners(paths);
  const owned = ownedEntries(paths);
  const was = new Map(owned.map((e) => [ek(e), e]));
  const wanted = new Set(ov.entries.map(ek));
  const p: Plan = { refusals: [], changes: [], owned: [], data: clone(data), created: [], notes: [] };
  for (const e of ov.entries) {
    const label = entryLabel(e);
    const m = managedReason(managed, e);
    if (m) {
      p.refusals.push(`${label}: managed policy controls it (${m}); the overlay never writes a key managed policy controls`);
      continue;
    }
    const other = others.get(ek(e));
    if (other) {
      p.refusals.push(`${label}: \`snowy switch ${other}\` owns it; the overlay can add entries but not edit another layer's`);
      continue;
    }
    if (e.key === 'env' && isSecret(e.id, String(e.value))) {
      p.refusals.push(`${label}: its value in the overlay looks like a secret, and the overlay holds no secret values; remove it there and list the name under keptInPlace.env`);
      continue;
    }
    const live = getEntry(p.data, e);
    const before = was.get(ek(e));
    if (!live.present) {
      putEntry(p.data, e, p.created);
      p.changes.push({ kind: 'add', key: e.key, id: e.id, value: e.value });
    } else if (same(live.value, e.value)) {
      if (!before || !same(before.value, e.value)) p.changes.push({ kind: 'adopt', key: e.key, id: e.id, value: e.value });
    } else if (before && same(live.value, before.value)) {
      putEntry(p.data, e);
      p.changes.push({ kind: 'update', key: e.key, id: e.id, value: e.value, prev: live.value });
    } else {
      p.refusals.push(`${label}: settings.json has another value${before ? ', changed by hand since snowy synced it' : ''}, and the overlay never edits an entry in place. Run \`snowy overlay capture\` to take the live value into the overlay, or set it by hand`);
      continue;
    }
    p.owned.push(e);
  }
  for (const w of owned) {
    if (wanted.has(ek(w))) continue;
    const live = getEntry(p.data, w);
    if (live.present && same(live.value, w.value)) p.changes.push({ kind: 'remove', key: w.key, id: w.id, value: w.value, index: dropEntry(p.data, w) });
    else {
      p.changes.push({ kind: 'release', key: w.key, id: w.id, value: w.value });
      p.notes.push(`${entryLabel(w)}: no longer in the overlay, and ${live.present ? 'changed by hand' : 'already gone'}; left as is`);
    }
  }
  return p;
}

registerUndo(FEATURE, {
  json: (input, rec) => {
    const data = clone(input);
    let n = 0;
    for (const c of [...(rec.details.changes as Change[])].reverse()) {
      const live = getEntry(data, c);
      if (c.kind === 'add' && live.present && same(live.value, c.value)) n += (dropEntry(data, c), 1);
      else if (c.kind === 'update' && live.present && same(live.value, c.value)) n += (putEntry(data, { ...c, value: c.prev }), 1);
      else if (c.kind === 'remove' && !live.present) n += (putEntry(data, c, [], c.index), 1);
    }
    dropCreated(data, rec.details.created ?? []);
    return { data, note: `put back ${n} overlay entr${n === 1 ? 'y' : 'ies'}; entries changed since were left as they are` };
  },
});

/** `snowy switch work-overlay on`, and the overlay step of `snowy sync`. */
export function workOverlayOn(ctx: Ctx, dryRun: boolean): number {
  const { paths, o } = ctx;
  const t = (f: string): string => tilde(f, paths);
  let ov: Overlay | null;
  try {
    ov = loadOverlay(paths);
  } catch (e: any) {
    o.err(`snowy: ${FEATURE}: ${e.message}; nothing was changed`);
    return 1;
  }
  if (!ov) {
    const n = ownedEntries(paths).length;
    o.out(`${FEATURE}: no overlay file ${t(overlaySettingsFile(paths))}${n ? `; the ${n} entries snowy owns stay as they are (\`snowy switch ${FEATURE} off\` gives them back)` : ' (`snowy overlay capture` writes it)'}; nothing to do`);
    return 0;
  }
  if (!fs.existsSync(paths.claudeDir)) {
    o.out(`${FEATURE}: ${t(paths.claudeDir)} does not exist (Claude Code not set up); skipped`);
    return 0;
  }
  const doc = loadSettings(ctx);
  const name = t(paths.claudeSettings);
  const plan = planOverlay(paths, doc.data, ov);
  if (plan.refusals.length) {
    for (const r of plan.refusals) o.err(`snowy: ${FEATURE}: ${r}`);
    o.err(`${FEATURE}: refused; nothing was changed in ${name}`);
    return 1;
  }
  for (const n of plan.notes) o.err(`warning: ${FEATURE}: ${n}`);
  if (!plan.changes.length) {
    o.out(`${FEATURE}: nothing to change in ${name} (${plan.owned.length} overlay entries, all snowy's)`);
    return 0;
  }
  const count = (k: Change['kind']): number => plan.changes.filter((c) => c.kind === k).length;
  if (count('adopt')) o.out(`${FEATURE}: take over ${count('adopt')} entries already in ${name}, unchanged`);
  for (const c of plan.changes) if (c.kind === 'add' || c.kind === 'update' || c.kind === 'remove') o.out(`${FEATURE}: ${c.kind} ${entryLabel(c)}`);
  const details = { part: FEATURE, what: `${plan.owned.length} overlay entries owned`, changes: plan.changes, owned: plan.owned, created: plan.created };
  if (writes(plan)) {
    const after = render(doc, plan.data);
    if (dryRun) {
      const d = unifiedDiff(doc.exists ? render(doc, redactSettings(doc.data)) : '', render(doc, redactSettings(plan.data)), `a/${name}`, `b/${name}`);
      if (d) o.out(d.trimEnd());
      return 0;
    }
    writeEdit(ctx, paths.claudeSettings, FEATURE, doc.exists ? doc.text : null, after, doc.mode ?? 0o600, details);
    return 0;
  }
  o.out(`${FEATURE}: ${name} stays byte for byte as it is${dryRun ? ' (dry run: no journal record either)' : ''}`);
  if (dryRun) return 0;
  // the takeover: a journal record and a backup, no write
  const id = newId(now(ctx));
  const b = saveBackup(paths, id, paths.claudeSettings);
  if (b.sha !== sha256(doc.text)) throw new Error(`${name} changed while snowy was reading it; nothing recorded`);
  appendRecord(paths, { id, ts: now(ctx).toISOString(), op: 'edit', target: paths.claudeSettings, backup: b.backup, sha_before: b.sha, sha_after: b.sha, details: { feature: FEATURE, action: 'on', ...details, mode: b.mode } });
  o.out(`${FEATURE}: recorded ${name} (journal ${id})`);
  return 0;
}
