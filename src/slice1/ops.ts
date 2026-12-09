// Slice 1 commands: switch dead-hooks / cred-deny / env-mask, cleanup ccdeck, apply slice1,
// uninstall and backup. Every write is backed up and journaled first; --dry-run
// writes nothing at all.
import fs from 'node:fs';
import path from 'node:path';
import type { Paths } from '../core/paths.ts';
import { tilde } from '../core/paths.ts';
import { atomicWrite, fileSha, readJson, render, roundTrips, sha256 } from '../core/jsonfile.ts';
import type { JsonDoc } from '../core/jsonfile.ts';
import { activeRecords, appendRecord, missingDirs, newId, readJournal, removeCreatedDirs, revertedIds, saveBackup } from '../core/journal.ts';
import type { JournalRecord } from '../core/journal.ts';
import { unifiedDiff } from '../core/diff.ts';
import { collectSecrets, redactSettings } from '../core/redact.ts';
import type { Output } from '../core/redact.ts';
import { DEAD_CHAINS, countChains, reinsertHooks, removeChains } from './hooks.ts';
import type { RemovedHook } from './hooks.ts';
import { addDeny, loadDenyRules, removeDeny } from './deny.ts';
import type { DenyChange } from './deny.ts';
import { defaultTrashMover, dirTrashMover, diskUsage, existingLeftovers, human, moveBack } from './ccdeck.ts';
import { addBlock, addEnvSettings, createLink, envDenyRules, linkState, removeBlock, removeEnvSettings } from './envmask.ts';
import type { BlockChange, EnvSettingsChange } from './envmask.ts';
import type { OsascriptRunner, TrashMover } from './ccdeck.ts';
import type { HerdrRunner } from '../slice2/herdr.ts';

export type Ctx = {
  paths: Paths;
  o: Output;
  /** override the Trash mover (tests) */
  trash?: TrashMover;
  /** override how osascript runs (tests) */
  osascript?: OsascriptRunner;
  /** how herdr runs; null means "never run herdr" (any SNOWY_HOME other than the real home) */
  herdr?: HerdrRunner | null;
  now?: () => Date;
};

export type Feature = 'dead-hooks' | 'cred-deny' | 'env-mask';

export const now = (ctx: Ctx): Date => (ctx.now ? ctx.now() : new Date());

/** Read a settings file and register its env values for scrubbing before anything prints. */
export function loadSettings(ctx: Ctx, file: string = ctx.paths.claudeSettings): JsonDoc {
  const doc = readJson(file);
  collectSecrets(doc.data, ctx.o.secrets);
  return doc;
}

/** Back up the file, check it still has the bytes snowy read, write the new text, journal the edit. */
/** `details.mode` is the file's permission bits, which undo restores: a caller's details can't override it. */
export function writeEdit(ctx: Ctx, file: string, feature: string, read: string | null, after: string, mode: number, details: any): JournalRecord {
  const { paths } = ctx;
  const name = tilde(file, paths);
  const id = newId(now(ctx));
  const b = saveBackup(paths, id, file);
  if (b.sha !== sha256(read)) throw new Error(`${name} changed while snowy was reading it; nothing written`);
  // a new file in folders that don't exist yet (~/.claude on a clean Mac): undo removes them again when empty
  const created = read === null ? missingDirs(path.dirname(file)) : [];
  atomicWrite(file, after, { mode, expectSha: b.sha });
  const rec: JournalRecord = { id, ts: now(ctx).toISOString(), op: 'edit', target: file, backup: b.backup, sha_before: b.sha, sha_after: sha256(after), details: { feature, action: 'on', ...(created.length ? { createdDirs: created } : {}), ...details, mode: b.mode } };
  appendRecord(paths, rec);
  ctx.o.out(`${feature}: wrote ${name} (journal ${id})`);
  return rec;
}

function showDiff(ctx: Ctx, doc: JsonDoc, before: any, after: any): void {
  const name = tilde(doc.file, ctx.paths);
  const a = doc.exists ? render(doc, redactSettings(before)) : '';
  const b = render(doc, redactSettings(after));
  const d = unifiedDiff(a, b, `a/${name}`, `b/${name}`);
  if (d) ctx.o.out(d.trimEnd());
}

export type Transform = (data: any) => { data: any; details: any; changed: boolean; summary: string[] };

/** Apply a transform to a JSON file (default settings.json) with backup + journal. Returns the new record or null. */
export function editSettings(ctx: Ctx, feature: string, transform: Transform, dryRun: boolean, file: string = ctx.paths.claudeSettings): JournalRecord | null {
  const { paths, o } = ctx;
  const doc = loadSettings(ctx, file);
  const res = transform(doc.data);
  const name = tilde(file, paths);
  if (!res.changed) {
    o.out(`${feature}: nothing to change in ${name}`);
    return null;
  }
  if (!roundTrips(doc)) o.err(`warning: ${name} is not in standard JSON layout; its formatting will be normalized (the backup keeps the original bytes)`);
  for (const s of res.summary) o.out(s);
  if (dryRun) {
    showDiff(ctx, doc, doc.data, res.data);
    return null;
  }
  return writeEdit(ctx, file, feature, doc.exists ? doc.text : null, render(doc, res.data), doc.mode ?? 0o600, res.details);
}

function deadHooksTransform(data: any): ReturnType<Transform> {
  const { data: next, removed } = removeChains(data, DEAD_CHAINS);
  const by = (c: string): RemovedHook[] => removed.filter((r) => r.chain === c);
  const events = (rs: RemovedHook[]): string => [...new Set(rs.map((r) => r.event))].join(', ');
  const summary = removed.length
    ? [
        `dead-hooks: remove ${removed.length} hook entries`,
        ...DEAD_CHAINS.filter((c) => by(c).length).map((c) => `  ${c} x${by(c).length}: ${events(by(c))}`),
      ]
    : [];
  return { data: next, details: { removed }, changed: removed.length > 0, summary };
}

function credDenyTransform(ctx: Ctx): Transform {
  const { rules, sources } = loadDenyRules(ctx.paths);
  return (data) => {
    const { data: next, change } = addDeny(data, rules);
    const summary = change.added.length
      ? [`cred-deny: add ${change.added.length} rules to permissions.deny (from ${sources.map((s) => tilde(s.file, ctx.paths)).join(' + ')})`, ...change.added.map((r) => `  + ${r}`)]
      : [];
    return { data: next, details: change, changed: change.added.length > 0, summary };
  };
}

export function switchOn(ctx: Ctx, feature: Feature, dryRun: boolean): number {
  if (feature === 'env-mask') return envMaskOn(ctx, dryRun);
  if (feature === 'dead-hooks') editSettings(ctx, feature, deadHooksTransform, dryRun);
  else editSettings(ctx, feature, credDenyTransform(ctx), dryRun);
  return 0;
}

function envMaskSettingsTransform(ctx: Ctx): Transform {
  const { rules, file } = envDenyRules(ctx.paths);
  return (data) => {
    const { data: next, change } = addEnvSettings(data, rules);
    const added = [...change.deny.added, ...change.ask.added];
    const summary = added.length
      ? [
          `env-mask: add ${change.deny.added.length} rules to permissions.deny (from ${tilde(file, ctx.paths)}) and ${change.ask.added.length} to permissions.ask`,
          ...change.deny.added.map((r) => `  + deny ${r}`),
          ...change.ask.added.map((r) => `  + ask  ${r}`),
        ]
      : [];
    return { data: next, details: change, changed: added.length > 0, summary };
  };
}

/** Apply a text transform to a plain file (CLAUDE.md) with backup + journal. */
export function editText(ctx: Ctx, file: string, feature: string, fn: (text: string | null) => { text: string; details: any; summary: string[] } | null, dryRun: boolean): JournalRecord | null {
  const { paths, o } = ctx;
  const name = tilde(file, paths);
  let text: string | null = null;
  let mode: number | null = null;
  try {
    text = fs.readFileSync(file, 'utf8');
    mode = fs.statSync(file).mode & 0o7777;
  } catch (e: any) {
    if (e.code !== 'ENOENT') throw e;
  }
  const res = fn(text);
  if (!res) {
    o.out(`${feature}: nothing to change in ${name}`);
    return null;
  }
  for (const s of res.summary) o.out(s);
  if (dryRun) {
    const d = unifiedDiff(text ?? '', res.text, `a/${name}`, `b/${name}`);
    if (d) o.out(d.trimEnd());
    return null;
  }
  return writeEdit(ctx, file, feature, text, res.text, mode ?? 0o644, res.details);
}

/** env-mask on: settings rules, the CLAUDE.md block, the ~/.local/bin/snowy link. Exit 1 if the link spot is taken. */
function envMaskOn(ctx: Ctx, dryRun: boolean, opts: { skipSettings?: boolean } = {}): number {
  const { paths, o } = ctx;
  if (!opts.skipSettings) editSettings(ctx, 'env-mask', envMaskSettingsTransform(ctx), dryRun);
  editText(
    ctx,
    paths.claudeMd,
    'env-mask',
    (text) => {
      const r = addBlock(text);
      return r && { text: r.text, details: r.change, summary: [`env-mask: ${r.change.created ? 'create' : 'add a marked block to'} ${tilde(paths.claudeMd, paths)}${r.change.created ? ' with a marked block' : ''}`] };
    },
    dryRun,
  );
  const link = tilde(paths.linkPath, paths);
  const ls = linkState(paths);
  if (ls.state === 'ours') {
    o.out(`env-mask: ${link} already links to snowy`);
    return 0;
  }
  if (ls.state === 'other') {
    o.err(`snowy: refusing to replace ${link}: it is ${ls.what}, not snowy's link. Move it away and run \`snowy switch env-mask on\` again; nothing else was changed there.`);
    return 1;
  }
  o.out(`env-mask: ${dryRun ? 'would link' : 'link'} ${link} -> ${paths.linkTarget}`);
  if (dryRun) return 0;
  const id = newId(now(ctx));
  const createdDirs = createLink(paths);
  appendRecord(paths, { id, ts: now(ctx).toISOString(), op: 'link', target: paths.linkPath, backup: null, sha_before: null, sha_after: null, details: { feature: 'env-mask', part: 'link', to: paths.linkTarget, createdDirs } });
  return 0;
}

export function switchOff(ctx: Ctx, feature: string, dryRun: boolean): number {
  const recs = activeRecords(readJournal(ctx.paths)).filter((r) => ['edit', 'link', 'move', 'unlink'].includes(r.op) && r.details?.feature === feature);
  if (!recs.length) {
    ctx.o.out(`${feature}: nothing to undo (no change of this kind is in effect)`);
    return 0;
  }
  for (const r of recs.reverse()) revertRecord(ctx, r, dryRun);
  return 0;
}

/**
 * Undo hooks for edits added after Slice 1, keyed by details.part. When the file changed
 * since snowy wrote it: `json` undoes only snowy's part of a JSON file, `text` of a text
 * file; with neither, the file is left as it is and a warning printed. `afterRestore`
 * runs after a byte-for-byte restore.
 */
export type UndoHooks = {
  json?: (data: any, rec: JournalRecord) => { data: any; note: string };
  text?: (text: string, rec: JournalRecord) => { text: string | null; note: string };
  afterRestore?: (ctx: Ctx, rec: JournalRecord, dryRun: boolean) => void;
  /** said when the file changed and there is no inverse */
  leaveNote?: string;
};
const UNDO = new Map<string, UndoHooks>();
export function registerUndo(part: string, hooks: UndoHooks): void {
  UNDO.set(part, hooks);
}

function claudeMdInverse(text: string, rec: JournalRecord): { text: string | null; note: string } {
  const r = removeBlock(text, rec.details as BlockChange);
  return { text: r.text, note: `${r.removed ? 'removed the snowy block' : 'the snowy block is already gone'}${r.text === null ? ' and the file snowy created' : ''}` };
}

/** The inverse of an owned change, for a file that changed since snowy wrote it. */
function inverse(rec: JournalRecord, data: any): { data: any; note: string } {
  const hooks = UNDO.get(rec.details?.part);
  if (hooks?.json) return hooks.json(data, rec);
  if (rec.details?.feature === 'dead-hooks') {
    const r = reinsertHooks(data, rec.details.removed as RemovedHook[]);
    return { data: r.data, note: `re-inserted ${r.inserted} hook entries${r.skipped ? `, ${r.skipped} already present` : ''}` };
  }
  if (rec.details?.feature === 'cred-deny') {
    const r = removeDeny(data, rec.details as DenyChange);
    return { data: r.data, note: `removed ${r.removed.length} snowy deny rules` };
  }
  if (rec.details?.feature === 'env-mask' && rec.details.part === 'settings') {
    const r = removeEnvSettings(data, rec.details as EnvSettingsChange);
    return { data: r.data, note: `removed ${r.removed} snowy env-mask rules` };
  }
  throw new Error(`journal ${rec.id}: unknown edit feature`);
}

/** true when something (even a dangling symlink) is at p */
function present(p: string): boolean {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

function writeRevert(ctx: Ctx, rec: JournalRecord, method: string, write: (() => { after: Buffer | string | null }) | null, extra: any = {}): void {
  const { paths } = ctx;
  const id = newId(now(ctx));
  let backup: string | null = null;
  let before: string | null = null;
  let after: string | null = null;
  if (write) {
    const b = saveBackup(paths, id, rec.target);
    backup = b.backup;
    before = b.sha;
    const res = write();
    after = res.after === null ? null : sha256(res.after);
  }
  appendRecord(paths, { id, ts: now(ctx).toISOString(), op: 'revert', target: rec.target, backup, sha_before: before, sha_after: after, details: { reverts: rec.id, method, ...extra } });
}

/** Undo one journal record. Restores the backup byte for byte when the file is still exactly as snowy left it. */
function revertRecord(ctx: Ctx, rec: JournalRecord, dryRun: boolean): void {
  const { paths, o } = ctx;
  const name = tilde(rec.target, paths);
  if (rec.op === 'trash' || rec.op === 'move') {
    const to: string = rec.details?.to;
    const inTrash = !!to && present(to);
    const back = present(rec.target);
    const where = rec.op === 'trash' ? 'the Trash' : `backup ${rec.id}`;
    const label = rec.op === 'move' ? `${rec.details?.feature}: ` : '';
    if (inTrash && !back) {
      o.out(`${label}${dryRun ? 'would move' : 'moving'} back from ${where}: ${name}`);
      if (!dryRun) {
        moveBack(to, rec.target);
        writeRevert(ctx, rec, 'move-back', null, { from: to });
      }
    } else if (back) {
      o.out(`${label}already back in place: ${name}`);
      if (!dryRun) writeRevert(ctx, rec, 'already-back', null);
    } else {
      o.err(rec.op === 'trash' ? `warning: ${name} is no longer in the Trash (emptied?); cannot move it back` : `warning: ${name}: its backup ${tilde(to, paths)} is gone; cannot move it back`);
      if (!dryRun) writeRevert(ctx, rec, 'missing', null);
    }
    return;
  }
  if (rec.op === 'unlink') {
    const raw: string = rec.details?.linkTo;
    let cur: string | null = null;
    let there = true;
    try {
      cur = fs.lstatSync(rec.target).isSymbolicLink() ? fs.readlinkSync(rec.target) : null;
    } catch {
      there = false;
    }
    const f = rec.details?.feature;
    if (!there) {
      o.out(`${f}: ${dryRun ? 'would recreate' : 'recreating'} the link ${name} -> ${raw}`);
      if (dryRun) return;
      fs.mkdirSync(path.dirname(rec.target), { recursive: true });
      fs.symlinkSync(raw, rec.target);
      writeRevert(ctx, rec, 'relink', null);
    } else if (cur === raw) {
      o.out(`${f}: the link ${name} is already back`);
      if (!dryRun) writeRevert(ctx, rec, 'already-back', null);
    } else {
      o.err(`warning: ${name} exists again and is not the link snowy removed; left as is`);
      if (!dryRun) writeRevert(ctx, rec, 'skipped-other', null);
    }
    return;
  }
  if (rec.op === 'link') {
    let isOurs = false;
    let present = true;
    try {
      const st = fs.lstatSync(rec.target);
      isOurs = st.isSymbolicLink() && path.resolve(path.dirname(rec.target), fs.readlinkSync(rec.target)) === rec.details?.to;
    } catch {
      present = false;
    }
    const lf = rec.details?.feature ?? 'env-mask';
    if (isOurs) {
      o.out(`${lf}: ${dryRun ? 'would remove' : 'removing'} the link ${name}`);
      if (dryRun) return;
      fs.unlinkSync(rec.target);
      removeCreatedDirs(rec.details?.createdDirs);
      writeRevert(ctx, rec, 'unlink', null);
    } else if (!present) {
      o.out(`${lf}: the link ${name} is already gone`);
      if (!dryRun) writeRevert(ctx, rec, 'missing', null);
    } else {
      o.err(`warning: ${name} is no longer snowy's link; left as is`);
      if (!dryRun) writeRevert(ctx, rec, 'skipped-other', null);
    }
    return;
  }
  if (rec.op !== 'edit') throw new Error(`journal ${rec.id} is not a change that can be undone`);
  const cur = fileSha(rec.target);
  const feature = rec.details?.feature;
  const backupOk = rec.backup === null || fs.existsSync(rec.backup);
  if (cur === rec.sha_after && backupOk) {
    o.out(`${feature}: ${dryRun ? 'would restore' : 'restoring'} ${name} from backup ${rec.id} (unchanged since snowy's edit)`);
    if (dryRun) {
      UNDO.get(rec.details?.part)?.afterRestore?.(ctx, rec, true);
      return;
    }
    writeRevert(ctx, rec, 'restore', () => {
      if (rec.backup === null) {
        fs.rmSync(rec.target, { force: true });
        removeCreatedDirs(rec.details?.createdDirs);
        return { after: null };
      }
      const bytes = fs.readFileSync(rec.backup);
      atomicWrite(rec.target, bytes, { mode: rec.details?.mode ?? null, expectSha: cur });
      return { after: bytes };
    });
    UNDO.get(rec.details?.part)?.afterRestore?.(ctx, rec, false);
    return;
  }
  if (cur === null) {
    o.err(`warning: ${name} no longer exists; nothing to undo for ${feature} (${rec.id})`);
    if (!dryRun) writeRevert(ctx, rec, 'missing', null);
    return;
  }
  if (!backupOk) o.err(`warning: backup for ${rec.id} is missing`);
  const hooks = UNDO.get(rec.details?.part);
  if (hooks && !hooks.json && !hooks.text) {
    o.err(`warning: ${name} changed since snowy's ${feature} edit (${rec.id}); left as is${hooks.leaveNote ? ` (${hooks.leaveNote})` : ''}`);
    if (!dryRun) writeRevert(ctx, rec, 'skipped-changed', null);
    return;
  }
  const textInverse = rec.details?.part === 'claude-md' ? claudeMdInverse : hooks?.text;
  if (textInverse) {
    const text = fs.readFileSync(rec.target, 'utf8');
    const r = textInverse(text, rec);
    o.err(`warning: ${name} changed since snowy's ${feature} edit (${rec.id}); undoing only snowy's part: ${r.note}`);
    if (dryRun) {
      const d = unifiedDiff(text, r.text ?? '', `a/${name}`, `b/${name}`);
      if (d) o.out(d.trimEnd());
      return;
    }
    if (r.text === text) {
      writeRevert(ctx, rec, 'inverse-noop', null);
      return;
    }
    writeRevert(ctx, rec, 'inverse', () => {
      if (r.text === null) {
        fs.rmSync(rec.target, { force: true });
        removeCreatedDirs(rec.details?.createdDirs);
        return { after: null };
      }
      atomicWrite(rec.target, r.text, { expectSha: cur });
      return { after: r.text };
    });
    return;
  }
  const doc = loadSettings(ctx, rec.target);
  const inv = inverse(rec, doc.data);
  const changed = JSON.stringify(inv.data) !== JSON.stringify(doc.data);
  o.err(`warning: ${name} changed since snowy's ${feature} edit (${rec.id}); undoing only snowy's part: ${inv.note}`);
  if (dryRun) {
    if (changed) showDiff(ctx, doc, doc.data, inv.data);
    return;
  }
  if (!changed) {
    writeRevert(ctx, rec, 'inverse-noop', null);
    return;
  }
  writeRevert(ctx, rec, 'inverse', () => {
    const after = render(doc, inv.data);
    atomicWrite(rec.target, after, { mode: doc.mode, expectSha: cur });
    return { after };
  });
}

export function cleanupCcdeck(ctx: Ctx, dryRun: boolean, plannedSettings?: any): number {
  const { paths, o } = ctx;
  const data = plannedSettings ?? loadSettings(ctx).data;
  const n = countChains(data, ['ccdeck']);
  if (n > 0) {
    o.err(`snowy: refusing to clean up ccdeck: ${n} ccdeck hook entries are still configured in ${tilde(paths.claudeSettings, paths)}. Run \`snowy switch dead-hooks on\` first.`);
    return 1;
  }
  const items = existingLeftovers(paths);
  if (!items.length) {
    o.out('cleanup ccdeck: nothing to move');
    return 0;
  }
  const where = paths.isRealHome ? 'the Trash (Finder, so "Put Back" works)' : tilde(paths.trashDir, paths);
  o.out(`cleanup ccdeck: ${dryRun ? 'would move' : 'moving'} ${items.length} items to ${where}`);
  const sizes = items.map((p) => diskUsage(p));
  items.forEach((p, i) => o.out(`  ${human(sizes[i]).padStart(6)}  ${tilde(p, paths)}`));
  if (dryRun) return 0;
  let trash = ctx.trash ?? defaultTrashMover(paths, ctx.osascript);
  let method = !ctx.trash && paths.isRealHome ? 'finder' : 'move';
  for (const [i, p] of items.entries()) {
    const id = newId(now(ctx));
    let to: string | null = null;
    try {
      to = trash(p);
    } catch (e: any) {
      if (method !== 'finder') {
        o.err(`snowy: could not move ${tilde(p, paths)} to the Trash: ${e.message}`);
        return 1;
      }
      // Finder is blocked or timed out: move the rest straight into ~/.Trash. They stay journaled,
      // so `snowy uninstall` restores them; only Finder's "Put Back" won't know them.
      o.err(`snowy: Finder unavailable (${e.message}). Moving the rest straight into ${tilde(paths.trashDir, paths)}; \`snowy uninstall\` still restores them.`);
      trash = dirTrashMover(paths.trashDir);
      method = 'move';
      if (!fs.existsSync(p)) {
        o.err(`snowy: ${tilde(p, paths)} already left its folder (Finder moved it without reporting where); use Finder's "Put Back" for it.`);
      } else {
        try {
          to = trash(p);
        } catch (e2: any) {
          o.err(`snowy: could not move ${tilde(p, paths)} to the Trash: ${e2.message}`);
          return 1;
        }
      }
    }
    appendRecord(paths, { id, ts: now(ctx).toISOString(), op: 'trash', target: p, backup: null, sha_before: null, sha_after: null, details: { to, method, bytes: sizes[i] } });
  }
  o.out(`cleanup ccdeck: moved ${items.length} items (undo: snowy uninstall, or Finder's "Put Back")`);
  return 0;
}

/** dead-hooks on → cred-deny on → env-mask on → cleanup ccdeck; stops at the first failure. */
export function applySlice1(ctx: Ctx, dryRun: boolean): number {
  if (dryRun) {
    const doc = loadSettings(ctx);
    const a = deadHooksTransform(doc.data);
    const b = credDenyTransform(ctx)(a.data);
    const c = envMaskSettingsTransform(ctx)(b.data);
    for (const s of [...a.summary, ...b.summary, ...c.summary]) ctx.o.out(s);
    if (!a.changed && !b.changed && !c.changed) ctx.o.out(`settings: nothing to change in ${tilde(ctx.paths.claudeSettings, ctx.paths)}`);
    else showDiff(ctx, doc, doc.data, c.data);
    const code = envMaskOn(ctx, true, { skipSettings: true });
    if (code) return code;
    return cleanupCcdeck(ctx, true, c.data);
  }
  switchOn(ctx, 'dead-hooks', false);
  switchOn(ctx, 'cred-deny', false);
  const code = switchOn(ctx, 'env-mask', false);
  if (code) return code;
  return cleanupCcdeck(ctx, false);
}

export function uninstall(ctx: Ctx, dryRun: boolean): number {
  const recs = activeRecords(readJournal(ctx.paths));
  if (!recs.length) {
    ctx.o.out('uninstall: nothing to undo');
    return 0;
  }
  ctx.o.out(`uninstall: ${dryRun ? 'would undo' : 'undoing'} ${recs.length} changes, newest first`);
  for (const r of [...recs].reverse()) revertRecord(ctx, r, dryRun);
  // the one thing uninstall leaves: its own record of what it undid
  ctx.o.out(`uninstall: snowy's journal and backups ${dryRun ? 'would stay' : 'stay'} in ${tilde(ctx.paths.dataDir, ctx.paths)}; delete that folder once you no longer need them`);
  return 0;
}

function describe(r: JournalRecord): string {
  if (r.op === 'edit') {
    const d = r.details ?? {};
    let n: string;
    if (d.what) n = d.what;
    else if (d.feature === 'dead-hooks') n = `${(d.removed ?? []).length} hooks removed`;
    else if (d.part === 'settings') n = `${(d.deny?.added ?? []).length} deny + ${(d.ask?.added ?? []).length} ask rules added`;
    else if (d.part === 'claude-md') n = d.created ? 'CLAUDE.md created with block' : 'CLAUDE.md block added';
    else n = `${(d.added ?? []).length} deny rules added`;
    return `${d.feature} on: ${n}`;
  }
  if (r.op === 'link') return r.details?.feature === 'env-mask' ? 'env-mask on: link to the snowy launcher' : `${r.details?.feature} on: link -> ${r.details?.raw ?? r.details?.to}`;
  if (r.op === 'trash') return `to Trash (${human(r.details?.bytes ?? 0)})`;
  if (r.op === 'move') return `${r.details?.feature} on: moved into backup (${human(r.details?.bytes ?? 0)})`;
  if (r.op === 'unlink') return `${r.details?.feature} on: link removed (was -> ${r.details?.linkTo})`;
  return `undo of ${r.details?.reverts} (${r.details?.method})`;
}

export function backupList(ctx: Ctx, json: boolean): number {
  const records = readJournal(ctx.paths);
  const gone = revertedIds(records);
  if (json) {
    ctx.o.out(JSON.stringify(records.map((r) => ({ id: r.id, ts: r.ts, op: r.op, target: tilde(r.target, ctx.paths), state: r.op === 'revert' ? 'undo' : gone.has(r.id) ? 'undone' : 'in effect', what: describe(r) })), null, 2));
    return 0;
  }
  if (!records.length) {
    ctx.o.out('no journal entries');
    return 0;
  }
  for (const r of records) {
    const state = r.op === 'revert' ? 'undo     ' : gone.has(r.id) ? 'undone   ' : 'in effect';
    ctx.o.out(`${r.id}  ${state}  ${describe(r)}  ${tilde(r.target, ctx.paths)}`);
  }
  return 0;
}

export function backupRestore(ctx: Ctx, id: string, dryRun: boolean): number {
  const records = readJournal(ctx.paths);
  const rec = records.find((r) => r.id === id);
  if (!rec) {
    ctx.o.err(`snowy: no journal entry ${id} (see \`snowy backup list\`)`);
    return 1;
  }
  if (rec.op === 'revert') {
    ctx.o.err(`snowy: ${id} is itself an undo; nothing to restore`);
    return 1;
  }
  if (revertedIds(records).has(id)) {
    ctx.o.out(`${id} is already undone`);
    return 0;
  }
  revertRecord(ctx, rec, dryRun);
  return 0;
}
