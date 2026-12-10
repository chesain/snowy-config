// The `skill-links` piece: every skill in shared/skills (listed in snowy.lock) is linked
//   ~/.agents/skills/<name> -> <repo>/shared/skills/<name>   (Codex reads this root)
//   ~/.claude/skills/<name> -> ../../.agents/skills/<name>     (Claude; the same relative link
//                                                               the skills CLI and Slice 2 use)
// Both agents follow symlinked skill folders: Claude (https://code.claude.com/docs/en/skills)
// and Codex for user skills (codex-rs/ext/skills/src/loader/host.rs at rust-v0.174.0).
// A folder already in a link's place is moved into the journal's backup folder, but only
// when it holds exactly the files in shared/skills (git tree SHA); anything else is a conflict
// that stops the whole piece before it writes, unless the skill is named in --replace.
// The skills CLI's lock (~/.agents/.skill-lock.json) stops listing the linked skills, so
// only snowy owns them (D15). Every change is journaled; `snowy switch skill-links off` puts
// back the folders, links and lock entries.
import fs from 'node:fs';
import path from 'node:path';
import type { Paths } from '../core/paths.ts';
import { tilde } from '../core/paths.ts';
import { OLD_SKILLS } from '../core/layout.ts';
import { render } from '../core/jsonfile.ts';
import { appendRecord, missingDirs, newId } from '../core/journal.ts';
import { diskUsage, moveBack } from '../safety/ccdeck.ts';
import { loadSettings, now, writeEdit } from '../safety/ops.ts';
import type { Ctx } from '../safety/ops.ts';
import { removeLockEntries } from '../prune/pieces.ts';
import { contentSkills, gitTree } from './content.ts';
import type { Skill } from './content.ts';

export const SKILL_LINKS = 'skill-links';

export type Spot = {
  skill: string;
  root: 'agents' | 'claude';
  path: string;
  /** the link snowy wants there (raw text) and what it resolves to */
  raw: string;
  to: string;
  state: 'ok' | 'absent' | 'same-folder' | 'other-folder' | 'other-link' | 'old-link' | 'file';
  what?: string;
};

function lstat(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
}

/** Where a symlink points, resolved against its folder. */
const resolveLink = (p: string): { raw: string; resolved: string } => {
  const raw = fs.readlinkSync(p);
  return { raw, resolved: path.resolve(path.dirname(p), raw) };
};

/** Files that differ between two folders (names only; no contents are printed). */
function folderDiff(a: string, b: string): string[] {
  const list = (d: string): Map<string, string> => {
    const m = new Map<string, string>();
    const walk = (x: string, rel: string): void => {
      for (const n of fs.readdirSync(x).sort()) {
        if (n === '.DS_Store') continue;
        const p = path.join(x, n);
        const r = rel ? `${rel}/${n}` : n;
        const st = fs.lstatSync(p);
        if (st.isDirectory()) walk(p, r);
        else m.set(r, st.isSymbolicLink() ? `link ${fs.readlinkSync(p)}` : fs.readFileSync(p).toString('base64'));
      }
    };
    walk(d, '');
    return m;
  };
  const x = list(a);
  const y = list(b);
  const out: string[] = [];
  for (const [k, v] of x) if (!y.has(k)) out.push(`${k} (only here)`);
  else if (y.get(k) !== v) out.push(`${k} (differs)`);
  for (const k of y.keys()) if (!x.has(k)) out.push(`${k} (missing here)`);
  return out;
}

function spotState(p: string, wants: string[], source: string, old: string): Pick<Spot, 'state' | 'what'> {
  const st = lstat(p);
  if (!st) return { state: 'absent' };
  if (st.isSymbolicLink()) {
    const li = resolveLink(p);
    if (wants.includes(li.resolved)) return { state: 'ok' };
    if (li.resolved === old) return { state: 'old-link', what: `snowy's link from before the repo moved its skills (${li.raw})` };
    return { state: 'other-link', what: `a symlink to ${li.raw}` };
  }
  if (st.isDirectory()) {
    if (gitTree(p) === gitTree(source)) return { state: 'same-folder' };
    return { state: 'other-folder', what: `a folder that differs from the repo (${folderDiff(p, source).join(', ') || 'file modes'})` };
  }
  return { state: 'file', what: 'a file' };
}

/** Where each skill's two links go and what is there now. Claude's spots only when ~/.claude exists. */
export function planSpots(paths: Paths, skills: Skill[]): Spot[] {
  const out: Spot[] = [];
  const claude = fs.existsSync(paths.claudeDir);
  for (const s of skills) {
    const agents = path.join(paths.agentsSkills, s.name);
    const old = path.join(paths.repoDir, OLD_SKILLS, s.name);
    out.push({ skill: s.name, root: 'agents', path: agents, raw: s.dir, to: s.dir, ...spotState(agents, [s.dir], s.dir, old) });
    if (!claude) continue;
    const c = path.join(paths.claudeSkills, s.name);
    out.push({ skill: s.name, root: 'claude', path: c, raw: path.relative(paths.claudeSkills, agents), to: agents, ...spotState(c, [agents, s.dir], s.dir, old) });
  }
  return out;
}

function moveToBackup(ctx: Ctx, p: string, extra: any): void {
  const { paths } = ctx;
  const id = newId(now(ctx));
  const dir = path.join(paths.backupsDir, id);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const to = path.join(dir, path.basename(p));
  const bytes = diskUsage(p);
  moveBack(p, to);
  appendRecord(paths, { id, ts: now(ctx).toISOString(), op: 'move', target: p, backup: null, sha_before: null, sha_after: null, details: { feature: SKILL_LINKS, action: 'on', to, bytes, ...extra } });
}

function link(ctx: Ctx, s: Spot): void {
  const createdDirs = missingDirs(path.dirname(s.path));
  for (const d of createdDirs) fs.mkdirSync(d, { mode: 0o755 });
  fs.symlinkSync(s.raw, s.path);
  appendRecord(ctx.paths, { id: newId(now(ctx)), ts: now(ctx).toISOString(), op: 'link', target: s.path, backup: null, sha_before: null, sha_after: null, details: { feature: SKILL_LINKS, action: 'on', to: s.to, raw: s.raw, skill: s.skill, createdDirs } });
}

/** `snowy switch skill-links on`. `replace` names skills whose conflicting folder, file or link may go into the backup. */
export function skillLinksOn(ctx: Ctx, dryRun: boolean, replace: string[] = []): number {
  const { paths, o } = ctx;
  const t = (p: string): string => tilde(p, paths);
  const { skills, errors } = contentSkills(paths);
  if (errors.length) {
    for (const e of errors) o.err(`snowy: ${e}`);
    o.err(`snowy: skill-links: nothing was linked; fix shared/skills or ${'snowy.lock'} first`);
    return 1;
  }
  const names = new Set(skills.map((s) => s.name));
  for (const r of replace) if (!names.has(r)) o.err(`warning: skill-links: --replace ${r}: there is no such skill in shared/skills`);
  const spots = planSpots(paths, skills);
  const conflicts = spots.filter((s) => ['other-folder', 'other-link', 'file'].includes(s.state) && !replace.includes(s.skill));
  if (conflicts.length) {
    for (const c of conflicts) o.err(`snowy: skill-links: ${t(c.path)} is ${c.what}, not snowy's link to ${t(c.to)}`);
    o.err(`snowy: skill-links: refusing; nothing was changed. Move ${conflicts.length === 1 ? 'it' : 'them'} away, or run again with --replace ${[...new Set(conflicts.map((c) => c.skill))].join(',')} to move ${conflicts.length === 1 ? 'it' : 'them'} into snowy's backup folder (\`snowy switch skill-links off\` puts ${conflicts.length === 1 ? 'it' : 'them'} back)`);
    return 1;
  }
  const todo = spots.filter((s) => s.state !== 'ok');
  for (const s of skills) o.out(`skill-links: ${s.name} (${s.label}): ${todo.some((x) => x.skill === s.name) ? 'to link' : 'linked'}`);
  for (const s of todo) {
    const why = { absent: '', 'same-folder': 'move the identical folder into the backup folder, then ', 'other-folder': 'move the folder (--replace) into the backup folder, then ', 'other-link': 'remove the old link (--replace), then ', 'old-link': "remove snowy's link from before the move, then ", file: 'move the file (--replace) into the backup folder, then ', ok: '' }[s.state];
    o.out(`  ${t(s.path)}: ${dryRun ? 'would ' : ''}${why}link -> ${s.root === 'agents' ? t(s.raw) : s.raw}`);
  }
  const lockDoc = loadSettings(ctx, paths.skillLock);
  const lock = removeLockEntries(lockDoc.data, [...names]);
  if (lock.removed.length) o.out(`  ${t(paths.skillLock)}: ${dryRun ? 'would drop' : 'drop'} the skills CLI's entries for ${lock.removed.map((r) => r.name).join(', ')} (snowy.lock pins them now)`);
  if (!todo.length && !lock.removed.length) {
    o.out('skill-links: nothing to change');
    return 0;
  }
  if (dryRun) return 0;
  for (const s of todo) {
    if (s.state === 'same-folder' || s.state === 'other-folder' || s.state === 'file') moveToBackup(ctx, s.path, { skill: s.skill, kind: s.state, what: `${s.skill} ${s.root} copy moved into backup` });
    if (s.state === 'other-link' || s.state === 'old-link') {
      const raw = fs.readlinkSync(s.path);
      fs.unlinkSync(s.path);
      appendRecord(paths, { id: newId(now(ctx)), ts: now(ctx).toISOString(), op: 'unlink', target: s.path, backup: null, sha_before: null, sha_after: null, details: { feature: SKILL_LINKS, action: 'on', linkTo: raw, skill: s.skill, what: `old link ${s.skill} removed` } });
    }
    link(ctx, s);
  }
  if (lock.removed.length) writeEdit(ctx, paths.skillLock, SKILL_LINKS, lockDoc.text, render(lockDoc, lock.data), lockDoc.mode ?? 0o644, { part: 'skill-lock', removed: lock.removed, what: `${lock.removed.length} lock entries removed` });
  o.out(`skill-links: ${todo.length} links made${lock.removed.length ? `, ${lock.removed.length} lock entries dropped` : ''}`);
  return 0;
}
