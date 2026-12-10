// Slice 2 (prune and tidy): seven pieces, each `snowy switch <piece> on|off`. Every
// change is backed up and journaled with the Slice 1 machinery; moved folders go into
// the record's backup folder (never the Trash); --dry-run writes nothing at all.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { Paths } from '../core/paths.ts';
import { tilde } from '../core/paths.ts';
import { clone, fileSha, render, sha256 } from '../core/jsonfile.ts';
import { appendRecord, newId, saveBackup } from '../core/journal.ts';
import type { JournalRecord } from '../core/journal.ts';
import { diskUsage, human, moveBack } from '../safety/ccdeck.ts';
import { addMarkedBlock, markedBlock, registerBlock } from '../safety/envmask.ts';
import { editSettings, editText, loadSettings, now, registerUndo, switchOff, writeEdit } from '../safety/ops.ts';
import type { Ctx, Transform } from '../safety/ops.ts';
import { callHerdr, herdrFor } from './herdr.ts';
import { repoPath } from '../core/layout.ts';

export const SLICE2_PIECES = ['skills', 'herdr-skill', 'plugins', 'pr-attribution', 'herdr-rule', 'postman-leftovers', 'herdr-plugin'] as const;
export type Piece = (typeof SLICE2_PIECES)[number];

export const HERDR_PLUGIN_ID = 'testy-cool.herdr-sidebar';

const HERDR_RULE_OLD =
  'When I give you a task inside Herdr (`HERDR_ENV=1`) and parts of it can run in parallel, use the `herdr` skill to start Claude Code helpers in their own visible panes:';
const HERDR_RULE_NEW =
  'When I give you a task inside Herdr (`HERDR_ENV=1`), give its long, independent parts to Claude Code helpers in their own visible panes (use the `herdr` skill), and use ordinary subagents for quick lookups:';

export const ATTRIBUTION_BLOCK = registerBlock(
  markedBlock('attribution', [
    '## Attribution',
    'Leave AI attribution (Co-Authored-By lines, "Generated with ..." footers) out of pull request descriptions, PR and issue comments, and other descriptions. Commit trailers are fine.',
  ]),
);

/** Names snowy never removes through the skills list: herdr has its own piece, synced is claude.ai's folder. */
const NEVER_REMOVE = new Set(['herdr', 'synced']);

// ---------- lists in the repo ----------

/** One name per line, `#` comments; the repo's file (required) plus the overlay's copy at <overlay>/<rel> (optional). */
function loadList(paths: Paths, core: string, rel: string): { names: string[]; files: string[] } {
  const overlay = path.join(paths.overlayDir, rel);
  if (!fs.existsSync(core)) throw new Error(`missing ${core}`);
  const files = [core, ...(fs.existsSync(overlay) ? [overlay] : [])];
  const names: string[] = [];
  for (const f of files) {
    for (const raw of fs.readFileSync(f, 'utf8').split('\n')) {
      const line = raw.replace(/#.*/, '').trim();
      if (line && !names.includes(line)) names.push(line);
    }
  }
  return { names, files };
}

export function skillsToRemove(paths: Paths): { names: string[]; files: string[] } {
  const l = loadList(paths, repoPath(paths.repoDir, 'skills', 'remove.txt'), path.join('skills', 'remove.txt'));
  for (const n of l.names) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(n)) throw new Error(`${tilde(l.files[0], paths)}: "${n}" is not a skill folder name`);
    if (NEVER_REMOVE.has(n)) throw new Error(`${tilde(l.files[0], paths)}: snowy never removes "${n}" through this list`);
  }
  return l;
}

export const pluginsToDisable = (paths: Paths): { names: string[]; files: string[] } => loadList(paths, repoPath(paths.repoDir, 'pluginsToDisable'), path.join('plugins', 'disable.txt'));

// ---------- small file helpers ----------

function lstat(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
}

/** Where a symlink points, resolved against its folder; null when p is not a symlink. */
function linkInfo(p: string): { raw: string; resolved: string } | null {
  const st = lstat(p);
  if (!st?.isSymbolicLink()) return null;
  const raw = fs.readlinkSync(p);
  return { raw, resolved: path.resolve(path.dirname(p), raw) };
}

/** Content hash of a file or folder tree (names, link targets and file bytes; nothing is printed). */
function treeHash(p: string): string {
  const h = crypto.createHash('sha256');
  const walk = (abs: string, rel: string): void => {
    const st = fs.lstatSync(abs);
    if (st.isSymbolicLink()) h.update(`L ${rel} ${fs.readlinkSync(abs)}\n`);
    else if (st.isDirectory()) {
      h.update(`D ${rel}\n`);
      for (const n of fs.readdirSync(abs).sort()) walk(path.join(abs, n), rel ? `${rel}/${n}` : n);
    } else h.update(`F ${rel} ${sha256(fs.readFileSync(abs))}\n`);
  };
  walk(p, '');
  return h.digest('hex');
}

/** Move a path into backups/<id>/ and journal it as a `move`. */
function moveToBackup(ctx: Ctx, feature: Piece, p: string, extra: any = {}): JournalRecord {
  const { paths } = ctx;
  const id = newId(now(ctx));
  const dir = path.join(paths.backupsDir, id);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const to = path.join(dir, path.basename(p));
  const bytes = diskUsage(p);
  moveBack(p, to);
  const rec: JournalRecord = { id, ts: now(ctx).toISOString(), op: 'move', target: p, backup: null, sha_before: null, sha_after: null, details: { feature, action: 'on', to, bytes, ...extra } };
  appendRecord(paths, rec);
  return rec;
}

function journalUnlink(ctx: Ctx, feature: Piece, p: string, raw: string, extra: any = {}): void {
  fs.unlinkSync(p);
  appendRecord(ctx.paths, { id: newId(now(ctx)), ts: now(ctx).toISOString(), op: 'unlink', target: p, backup: null, sha_before: null, sha_after: null, details: { feature, action: 'on', linkTo: raw, ...extra } });
}

// ---------- skills ----------

type SkillPlan = { name: string; folder: string | null; link: { path: string; raw: string } | null; otherLink: string | null; lock: boolean };

function lockSkills(data: any): Record<string, any> | null {
  const s = data?.skills;
  return s && typeof s === 'object' && !Array.isArray(s) ? s : null;
}

export type LockRemoved = { name: string; index: number; entry: any };

export function removeLockEntries(input: any, names: string[]): { data: any; removed: LockRemoved[] } {
  const data = clone(input);
  const skills = lockSkills(data);
  if (!skills) return { data, removed: [] };
  const keys = Object.keys(skills);
  const removed: LockRemoved[] = [];
  keys.forEach((k, index) => {
    if (names.includes(k)) removed.push({ name: k, index, entry: skills[k] });
  });
  if (!removed.length) return { data, removed };
  const next: Record<string, any> = {};
  for (const k of keys) if (!names.includes(k)) next[k] = skills[k];
  data.skills = next;
  return { data, removed };
}

/** Put removed entries back at their old positions; names present again are skipped. */
export function reinsertLockEntries(input: any, removed: LockRemoved[]): { data: any; inserted: number; skipped: number } {
  const data = clone(input);
  if (data.skills === undefined) data.skills = {};
  const skills = lockSkills(data);
  if (!skills) return { data, inserted: 0, skipped: removed.length };
  const entries = Object.entries(skills);
  let inserted = 0;
  let skipped = 0;
  for (const r of [...removed].sort((a, b) => a.index - b.index)) {
    if (entries.some(([k]) => k === r.name)) {
      skipped++;
      continue;
    }
    entries.splice(Math.min(r.index, entries.length), 0, [r.name, r.entry]);
    inserted++;
  }
  data.skills = Object.fromEntries(entries);
  return { data, inserted, skipped };
}

function skillsOn(ctx: Ctx, dryRun: boolean): number {
  const { paths, o } = ctx;
  const { names, files } = skillsToRemove(paths);
  const lockDoc = loadSettings(ctx, paths.skillLock); // fails here, before any change, when the lock is not JSON
  const lock = lockSkills(lockDoc.data);
  const plans: SkillPlan[] = names.map((name) => {
    const folder = path.join(paths.agentsSkills, name);
    const claude = path.join(paths.claudeSkills, name);
    const li = linkInfo(claude);
    const ours = li && li.resolved === folder;
    const st = lstat(claude);
    return {
      name,
      folder: lstat(folder) ? folder : null,
      link: ours ? { path: claude, raw: li.raw } : null,
      otherLink: st && !ours ? (li ? `a symlink to ${li.raw}` : st.isDirectory() ? 'a folder' : 'a file') : null,
      lock: !!lock && Object.hasOwn(lock, name),
    };
  });
  const todo = plans.filter((p) => p.folder || p.link || p.lock);
  const gone = plans.filter((p) => !p.folder && !p.link && !p.lock).map((p) => p.name);
  o.out(`skills: ${todo.length} of ${names.length} skills in ${files.map((f) => tilde(f, paths)).join(' + ')} to remove${gone.length ? ` (already gone: ${gone.join(', ')})` : ''}`);
  for (const p of plans) {
    if (p.otherLink) o.err(`warning: skills: ${tilde(path.join(paths.claudeSkills, p.name), paths)} is ${p.otherLink}, not the link to ${tilde(path.join(paths.agentsSkills, p.name), paths)}; left alone`);
  }
  for (const p of todo) {
    const parts = [p.link && `remove link ${tilde(p.link.path, paths)} -> ${p.link.raw}`, p.folder && `move ${tilde(p.folder, paths)} into the backup folder`, p.lock && 'drop its lock entry'].filter(Boolean);
    o.out(`  ${p.name}: ${dryRun ? 'would ' : ''}${parts.join('; ')}`);
  }
  if (dryRun || !todo.length) return 0;
  for (const p of todo) {
    if (p.link) journalUnlink(ctx, 'skills', p.link.path, p.link.raw, { skill: p.name, what: `link ${p.name} removed` });
    if (p.folder) moveToBackup(ctx, 'skills', p.folder, { skill: p.name });
  }
  const res = removeLockEntries(lockDoc.data, names);
  if (res.removed.length) {
    writeEdit(ctx, paths.skillLock, 'skills', lockDoc.text, render(lockDoc, res.data), lockDoc.mode ?? 0o644, {
      part: 'skill-lock',
      removed: res.removed,
      what: `${res.removed.length} lock entries removed`,
    });
  }
  return 0;
}

registerUndo('skill-lock', {
  json: (data, rec) => {
    const r = reinsertLockEntries(data, rec.details.removed as LockRemoved[]);
    return { data: r.data, note: `re-inserted ${r.inserted} lock entries${r.skipped ? `, ${r.skipped} already present` : ''}` };
  },
});

// ---------- herdr-skill ----------

function herdrSkillOn(ctx: Ctx, dryRun: boolean): number {
  const { paths, o } = ctx;
  const copy = path.join(paths.claudeSkills, 'herdr');
  const agentsDir = path.join(paths.agentsSkills, 'herdr');
  const agentsMd = path.join(agentsDir, 'SKILL.md');
  const raw = path.relative(paths.claudeSkills, agentsDir);
  const st = lstat(copy);
  const name = tilde(copy, paths);
  if (!st) {
    o.out(`herdr-skill: ${name} is absent; nothing to link`);
    return 0;
  }
  let isCopy = false;
  if (st.isSymbolicLink()) {
    const li = linkInfo(copy)!;
    if (li.resolved !== agentsDir) {
      o.err(`warning: herdr-skill: ${name} is a symlink to ${li.raw}, not to ${tilde(agentsDir, paths)}; left as is`);
      return 0;
    }
    o.out(`herdr-skill: ${name} already links to ${li.raw}`);
  } else if (st.isDirectory()) {
    const entries = fs.readdirSync(copy).sort();
    if (entries.length !== 1 || entries[0] !== 'SKILL.md') {
      o.err(`snowy: refusing to replace ${name}: it holds ${entries.length === 0 ? 'no files' : entries.filter((e) => e !== 'SKILL.md').map((e) => `"${e}"`).join(', ') || 'no SKILL.md'}${entries.length ? ' besides SKILL.md' : ''}. Move the extra files away and run \`snowy switch herdr-skill on\` again; nothing was changed.`);
      return 1;
    }
    const mine = fileSha(path.join(copy, 'SKILL.md'));
    const theirs = fileSha(agentsMd);
    if (theirs === null) {
      o.err(`snowy: refusing to replace ${name}: ${tilde(agentsMd, paths)} does not exist, so there is nothing to link to; nothing was changed.`);
      return 1;
    }
    if (mine !== theirs) {
      o.err(`snowy: refusing to replace ${name}: its SKILL.md differs from ${tilde(agentsMd, paths)}. Keep the copy you want in ${tilde(agentsDir, paths)}, delete the other, and run \`snowy switch herdr-skill on\` again; nothing was changed.`);
      return 1;
    }
    isCopy = true;
  } else {
    o.err(`snowy: refusing to replace ${name}: it is a file, not a skill folder; nothing was changed.`);
    return 1;
  }

  // keep ~/.agents/skills/herdr/SKILL.md equal to what the installed herdr prints
  // once snowy sync links ~/.agents/skills/herdr to shared/skills/herdr, that copy is the
  // sync's (pinned in snowy.lock, refreshed by `snowy vendor herdr`), so it isn't written here
  const synced = lstat(agentsDir)?.isSymbolicLink() ?? false;
  const h = synced ? null : callHerdr(herdrFor(paths, ctx.herdr), ['--skill']);
  if (!h) o.out(`herdr-skill: ${tilde(agentsDir, paths)} is snowy sync's link (shared/skills/herdr); \`snowy vendor herdr\` refreshes it`);
  else if (!h.ok) o.out(`herdr-skill: drift check skipped: ${h.why}`);
  else if (fs.existsSync(agentsMd)) {
    const cur = fs.readFileSync(agentsMd);
    if (!cur.equals(Buffer.from(h.out, 'utf8'))) {
      o.out(`herdr-skill: ${tilde(agentsMd, paths)} differs from \`herdr --skill\`; ${dryRun ? 'would rewrite' : 'rewriting'} it`);
      if (!dryRun) writeEdit(ctx, agentsMd, 'herdr-skill', cur.toString('utf8'), h.out, fs.statSync(agentsMd).mode & 0o7777, { part: 'skill-md', what: 'SKILL.md refreshed from herdr --skill' });
    } else o.out('herdr-skill: SKILL.md matches `herdr --skill`');
  }

  if (!isCopy) return 0;
  o.out(`herdr-skill: ${dryRun ? 'would move' : 'move'} the copy ${name} into the backup folder and link it -> ${raw}`);
  if (dryRun) return 0;
  moveToBackup(ctx, 'herdr-skill', copy);
  fs.symlinkSync(raw, copy);
  appendRecord(paths, { id: newId(now(ctx)), ts: now(ctx).toISOString(), op: 'link', target: copy, backup: null, sha_before: null, sha_after: null, details: { feature: 'herdr-skill', action: 'on', to: agentsDir, raw, createdDirs: [] } });
  return 0;
}

registerUndo('skill-md', { leaveNote: 'it was edited after snowy refreshed it from `herdr --skill`' });

// ---------- plugins ----------

export type PluginChange = { id: string; value: unknown };

function pluginsTransform(ctx: Ctx): Transform {
  const { names, files } = pluginsToDisable(ctx.paths);
  return (input) => {
    const data = clone(input);
    const ep = data.enabledPlugins;
    const changed: PluginChange[] = [];
    const skipped: string[] = [];
    const already: string[] = [];
    if (ep && typeof ep === 'object' && !Array.isArray(ep)) {
      for (const id of names) {
        if (!Object.hasOwn(ep, id)) skipped.push(id);
        else if (ep[id] === false) already.push(id);
        else {
          changed.push({ id, value: ep[id] });
          ep[id] = false;
        }
      }
    } else skipped.push(...names);
    const from = files.map((f) => tilde(f, ctx.paths)).join(' + ');
    const summary = changed.length ? [`plugins: disable ${changed.length} plugins in enabledPlugins (from ${from})`, ...changed.map((c) => `  ${c.id}: ${JSON.stringify(c.value)} -> false`)] : [];
    for (const id of skipped) ctx.o.out(`plugins: ${id} is not in enabledPlugins; skipped`);
    for (const id of already) ctx.o.out(`plugins: ${id} is already disabled`);
    return { data, changed: changed.length > 0, summary, details: { part: 'plugins', changed, what: `${changed.length} plugins disabled` } };
  };
}

registerUndo('plugins', {
  json: (input, rec) => {
    const data = clone(input);
    let n = 0;
    for (const c of rec.details.changed as PluginChange[]) {
      if (data.enabledPlugins && data.enabledPlugins[c.id] === false) {
        data.enabledPlugins[c.id] = c.value;
        n++;
      }
    }
    return { data, note: `restored ${n} enabledPlugins values` };
  },
});

// ---------- pr-attribution ----------

export type AttributionChange = { part: 'attribution'; created: boolean; hadPr: boolean; prev?: unknown };

function attributionTransform(ctx: Ctx): Transform {
  return (input) => {
    const data = clone(input);
    const a = data.attribution;
    const none = { data, changed: false, summary: [], details: {} };
    if (a === false) {
      ctx.o.out('pr-attribution: attribution is false, so all attribution is already off; commits included');
      return none;
    }
    let change: AttributionChange;
    if (a === undefined) {
      data.attribution = { pr: '' };
      change = { part: 'attribution', created: true, hadPr: false };
    } else if (a && typeof a === 'object' && !Array.isArray(a)) {
      if (a.pr === '') return none;
      change = Object.hasOwn(a, 'pr') ? { part: 'attribution', created: false, hadPr: true, prev: a.pr } : { part: 'attribution', created: false, hadPr: false };
      a.pr = '';
    } else throw new Error('settings.json "attribution" is neither an object nor false; snowy will not touch it');
    return { data, changed: true, summary: ['pr-attribution: set attribution.pr to "" (hides the PR footer; commit attribution unchanged)'], details: { ...change, what: 'attribution.pr hidden' } };
  };
}

registerUndo('attribution', {
  json: (input, rec) => {
    const data = clone(input);
    const c = rec.details as AttributionChange;
    const a = data.attribution;
    if (!a || typeof a !== 'object' || a.pr !== '') return { data, note: 'attribution.pr was changed since; left as is' };
    if (c.hadPr) a.pr = c.prev;
    else delete a.pr;
    if (c.created && Object.keys(a).length === 0) delete data.attribution;
    return { data, note: 'restored attribution.pr' };
  },
});

function prAttributionOn(ctx: Ctx, dryRun: boolean): number {
  const { paths } = ctx;
  editSettings(ctx, 'pr-attribution', attributionTransform(ctx), dryRun);
  editText(
    ctx,
    paths.claudeMd,
    'pr-attribution',
    (text) => {
      const r = addMarkedBlock(text, ATTRIBUTION_BLOCK);
      return r && { text: r.text, details: { ...r.change, what: 'CLAUDE.md attribution block added' }, summary: [`pr-attribution: add the attribution block to ${tilde(paths.claudeMd, paths)}`] };
    },
    dryRun,
  );
  return 0;
}

// ---------- herdr-rule ----------

export function herdrRuleState(text: string | null): 'old' | 'new' | 'absent' {
  if (text === null) return 'absent';
  if (text.includes(HERDR_RULE_NEW)) return 'new';
  return text.includes(HERDR_RULE_OLD) ? 'old' : 'absent';
}

function readText(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (e: any) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

function herdrRuleOn(ctx: Ctx, dryRun: boolean): number {
  const { paths, o } = ctx;
  const name = tilde(paths.claudeMd, paths);
  const text = readText(paths.claudeMd);
  const state = herdrRuleState(text);
  if (state === 'new') {
    o.out(`herdr-rule: ${name} already has the new wording`);
    return 0;
  }
  // a clean home: nothing about herdr to reword, so nothing to warn about
  if (state === 'absent' && !/herdr/i.test(text ?? '')) {
    o.out(`herdr-rule: ${name} has no herdr paragraph; nothing to reword`);
    return 0;
  }
  if (state === 'absent' || text!.split(HERDR_RULE_OLD).length !== 2) {
    o.err(`warning: herdr-rule: the herdr paragraph was not found verbatim ${state === 'absent' ? '' : 'exactly once '}in ${name}; skipped (reword it by hand if you still want to)`);
    return 0;
  }
  editText(
    ctx,
    paths.claudeMd,
    'herdr-rule',
    (t) => ({
      text: t!.replace(HERDR_RULE_OLD, () => HERDR_RULE_NEW),
      details: { part: 'claude-md-replace', old: HERDR_RULE_OLD, new: HERDR_RULE_NEW, what: 'herdr paragraph reworded' },
      summary: [`herdr-rule: reword the herdr paragraph in ${name}`],
    }),
    dryRun,
  );
  return 0;
}

registerUndo('claude-md-replace', {
  text: (text, rec) => {
    const { old: before, new: after } = rec.details;
    if (!text.includes(after)) return { text, note: 'the new wording is no longer there verbatim; left as is' };
    return { text: text.replace(after, () => before), note: 'put the old line back' };
  },
});

// ---------- postman-leftovers ----------

function postmanOn(ctx: Ctx, dryRun: boolean): number {
  const { paths, o } = ctx;
  let found = 0;
  for (const p of paths.postmanLeftovers) {
    const st = lstat(p);
    if (!st) {
      o.out(`postman-leftovers: ${tilde(p, paths)} is absent; skipped`);
      continue;
    }
    found++;
    const kind = st.isSymbolicLink() ? 'link' : st.isDirectory() ? 'folder' : 'file';
    const hash = treeHash(p);
    const bytes = diskUsage(p);
    o.out(`postman-leftovers: ${dryRun ? 'would move' : 'move'} the ${kind} ${tilde(p, paths)} (${human(bytes)}, sha256 ${hash.slice(0, 12)}) into the backup folder`);
    if (!dryRun) moveToBackup(ctx, 'postman-leftovers', p, { kind, sha: hash, what: `${path.basename(p)} moved into backup` });
  }
  if (!found) o.out('postman-leftovers: nothing to move');
  return 0;
}

// ---------- herdr-plugin ----------

export function herdrPluginState(paths: Paths): { state: 'linked' | 'not linked' | 'no registry' | 'unreadable'; enabled?: boolean; source?: string } {
  let list: any;
  try {
    list = JSON.parse(fs.readFileSync(paths.herdrPlugins, 'utf8'));
  } catch (e: any) {
    return { state: e.code === 'ENOENT' ? 'no registry' : 'unreadable' };
  }
  if (!Array.isArray(list)) return { state: 'unreadable' };
  const e = list.find((x: any) => x?.plugin_id === HERDR_PLUGIN_ID);
  if (!e) return { state: 'not linked' };
  return { state: 'linked', enabled: e.enabled === true, source: typeof e.source?.kind === 'string' ? e.source.kind : undefined };
}

function herdrPluginOn(ctx: Ctx, dryRun: boolean): number {
  const { paths, o } = ctx;
  const reg = tilde(paths.herdrPlugins, paths);
  const st = herdrPluginState(paths);
  if (st.state === 'unreadable') {
    o.err(`snowy: ${reg} is not a JSON list; not touching herdr plugins`);
    return 1;
  }
  if (st.state !== 'linked') {
    o.out(`herdr-plugin: ${HERDR_PLUGIN_ID} is not linked (${st.state === 'no registry' ? `no ${reg}` : `not in ${reg}`}); skipped`);
    return 0;
  }
  const run = herdrFor(paths, ctx.herdr);
  if (!run) {
    o.out(`herdr-plugin: skipped: herdr is never run outside the real home (SNOWY_HOME is a trial home)`);
    return 0;
  }
  const cfg = path.join(paths.herdrPluginConfigDir, HERDR_PLUGIN_ID);
  o.out(`herdr-plugin: ${dryRun ? 'would back up' : 'back up'} ${reg}${fs.existsSync(cfg) ? ` and ${tilde(cfg, paths)}` : ''}, then run \`herdr plugin unlink ${HERDR_PLUGIN_ID}\``);
  if (dryRun) return 0;
  const id = newId(now(ctx));
  const b = saveBackup(paths, id, paths.herdrPlugins);
  let configBackup: string | null = null;
  if (fs.existsSync(cfg)) {
    configBackup = path.join(paths.backupsDir, id, `config-${HERDR_PLUGIN_ID}`);
    fs.cpSync(cfg, configBackup, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
  }
  const r = callHerdr(run, ['plugin', 'unlink', HERDR_PLUGIN_ID]);
  if (!r.ok) {
    fs.rmSync(path.join(paths.backupsDir, id), { recursive: true, force: true });
    if (r.missing) {
      o.out(`herdr-plugin: skipped: ${r.why}`);
      return 0;
    }
    o.err(`snowy: ${r.why}`);
    return 1;
  }
  const after = fileSha(paths.herdrPlugins);
  const still = herdrPluginState(paths).state === 'linked';
  appendRecord(paths, {
    id,
    ts: now(ctx).toISOString(),
    op: 'edit',
    target: paths.herdrPlugins,
    backup: b.backup,
    sha_before: b.sha,
    sha_after: after,
    details: { feature: 'herdr-plugin', action: 'on', part: 'herdr-registry', mode: b.mode, plugin: HERDR_PLUGIN_ID, configDir: cfg, configBackup, what: `${HERDR_PLUGIN_ID} unlinked` },
  });
  if (still) {
    o.err(`snowy: \`herdr plugin unlink ${HERDR_PLUGIN_ID}\` ran, but ${reg} still lists it (journal ${id})`);
    return 1;
  }
  o.out(`herdr-plugin: unlinked ${HERDR_PLUGIN_ID} (journal ${id})`);
  return 0;
}

registerUndo('herdr-registry', {
  leaveNote: 'herdr changed its plugin registry since; link the plugin again with `herdr plugin link <folder> --disabled` if you still want it',
  afterRestore: (ctx, rec, dryRun) => {
    const cfg: string | undefined = rec.details?.configDir;
    const bak: string | null = rec.details?.configBackup ?? null;
    if (cfg && bak && !fs.existsSync(cfg) && fs.existsSync(bak)) {
      ctx.o.out(`herdr-plugin: ${dryRun ? 'would restore' : 'restoring'} ${tilde(cfg, ctx.paths)} from backup ${rec.id}`);
      if (!dryRun) fs.cpSync(bak, cfg, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
    }
    ctx.o.out('herdr-plugin: herdr may need a restart to notice the restored plugin registry');
  },
});

// ---------- dispatch ----------

const ON: Record<Piece, (ctx: Ctx, dryRun: boolean) => number> = {
  skills: skillsOn,
  'herdr-skill': herdrSkillOn,
  plugins: (ctx, dryRun) => {
    editSettings(ctx, 'plugins', pluginsTransform(ctx), dryRun);
    return 0;
  },
  'pr-attribution': prAttributionOn,
  'herdr-rule': herdrRuleOn,
  'postman-leftovers': postmanOn,
  'herdr-plugin': herdrPluginOn,
};

export function isPiece(s: string): s is Piece {
  return (SLICE2_PIECES as readonly string[]).includes(s);
}

export function slice2Switch(ctx: Ctx, piece: Piece, on: boolean, dryRun: boolean): number {
  return on ? ON[piece](ctx, dryRun) : switchOff(ctx, piece, dryRun);
}

/** Every piece in order; stops at the first failure. */
export function applySlice2(ctx: Ctx, dryRun: boolean): number {
  for (const p of SLICE2_PIECES) {
    const code = ON[p](ctx, dryRun);
    if (code) return code;
  }
  return 0;
}
