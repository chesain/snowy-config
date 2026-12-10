// Slice 9 content: what `snowy sync` generates from. Reads the repo (content/, snowy.lock)
// and the overlay folder; nothing here touches the home folder.
//   content/instructions/{global,claude,codex}.md            core
//   content/instructions/personal/{global,claude,codex}.md   personal
//   <overlay>/instructions/{global,claude,codex}.md          work overlay (Slice 10 fills it)
//   content/skills/<name>/                                   skills linked into both agents,
//                                                            each listed in snowy.lock
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { Paths } from '../core/paths.ts';
import { readTextOrNull } from '../core/jsonfile.ts';
import { frontmatter } from '../prune/doctor.ts';
import { skillsToRemove } from '../prune/pieces.ts';
import { LAYOUT, repoPath } from '../core/layout.ts';

export type Agent = 'claude' | 'codex';
export const AGENTS: Agent[] = ['claude', 'codex'];
export type Layer = 'core' | 'personal' | 'overlay';

export const LOCK_FILE = 'snowy.lock';

/** SPDX ids whose terms allow passing on a verbatim copy. Anything else is refused (D15). */
export const REDISTRIBUTABLE = new Set(['MIT', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', 'ISC', '0BSD', 'Unlicense', 'CC0-1.0', 'MPL-2.0', 'CC-BY-4.0']);

export type LockEntry = {
  /** "personal" (your own skill), or the upstream repository URL */
  source: string;
  path?: string;
  commit?: string;
  tag?: string;
  /** git tree SHA of the skill folder at that commit */
  tree?: string;
  license?: string;
  licenseFiles?: string[];
  vendoredFrom?: string;
  herdrVersion?: string;
};
export type Lock = { version: number; skills: Record<string, LockEntry> };

export type Skill = { name: string; dir: string; layer: 'personal' | 'third-party'; entry: LockEntry; label: string };

/** Whether this repo has Slice 9 content (a repo from before Slice 9 has nothing for sync to do). */
export const hasSlice9Content = (repoDir: string): boolean => fs.existsSync(path.join(repoDir, LOCK_FILE));

export function loadLock(repoDir: string): Lock {
  const file = path.join(repoDir, LOCK_FILE);
  const text = readTextOrNull(file);
  if (text === null) throw new Error(`${file} is missing`);
  let lock: any;
  try {
    lock = JSON.parse(text);
  } catch (e: any) {
    throw new Error(`${LOCK_FILE} is not valid JSON (${e.message})`);
  }
  if (!lock || lock.version !== 1 || !lock.skills || typeof lock.skills !== 'object' || Array.isArray(lock.skills)) throw new Error(`${LOCK_FILE} needs "version": 1 and a "skills" object`);
  return lock as Lock;
}

/** The git tree SHA-1 of a folder, as `git write-tree` would give it (`.DS_Store` skipped). */
export function gitTree(dir: string): string {
  const sha1 = (kind: string, body: Buffer): Buffer => crypto.createHash('sha1').update(`${kind} ${body.length}\0`).update(body).digest();
  const walk = (d: string): Buffer => {
    const ents: { key: string; bytes: Buffer }[] = [];
    for (const n of fs.readdirSync(d)) {
      if (n === '.DS_Store') continue;
      const p = path.join(d, n);
      const st = fs.lstatSync(p);
      let mode: string;
      let id: Buffer;
      if (st.isSymbolicLink()) [mode, id] = ['120000', sha1('blob', Buffer.from(fs.readlinkSync(p)))];
      else if (st.isDirectory()) [mode, id] = ['40000', walk(p)];
      else [mode, id] = [st.mode & 0o111 ? '100755' : '100644', sha1('blob', fs.readFileSync(p))];
      ents.push({ key: st.isDirectory() ? `${n}/` : n, bytes: Buffer.concat([Buffer.from(`${mode} ${n}\0`), id]) });
    }
    ents.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    return sha1('tree', Buffer.concat(ents.map((e) => e.bytes)));
  };
  return walk(dir).toString('hex');
}

const skillsRoot = (repoDir: string): string => repoPath(repoDir, 'skills');

/** Folders in shared/skills that are linked skills: not snowy's plugin sources (snowy-*), not _partials. */
function skillFolders(repoDir: string): string[] {
  let names: string[];
  try {
    names = fs.readdirSync(skillsRoot(repoDir));
  } catch {
    return [];
  }
  return names.filter((n) => !n.startsWith('snowy-') && !n.startsWith('_') && !n.startsWith('.') && fs.statSync(path.join(skillsRoot(repoDir), n)).isDirectory()).sort();
}

/**
 * Every linked skill, checked: each needs a snowy.lock entry; a third-party one needs its
 * source, commit, a license that allows redistribution, its license files, and a folder
 * that is still the pinned copy (tree SHA). No name may also be in Slice 2's removal list.
 * Problems come back as refusals; nothing is linked while there are any.
 */
export function contentSkills(paths: Paths): { skills: Skill[]; errors: string[] } {
  const repo = paths.repoDir;
  const lock = loadLock(repo);
  const errors: string[] = [];
  const skills: Skill[] = [];
  let removed: string[] = [];
  try {
    removed = skillsToRemove(paths).names;
  } catch {
    /* no removal list in this repo */
  }
  const folders = skillFolders(repo);
  for (const name of Object.keys(lock.skills)) if (!folders.includes(name)) errors.push(`${LOCK_FILE} lists "${name}", but ${LAYOUT.skills}/${name}/ is missing`);
  for (const name of folders) {
    const dir = path.join(skillsRoot(repo), name);
    const rel = `${LAYOUT.skills}/${name}`;
    const md = readTextOrNull(path.join(dir, 'SKILL.md'));
    if (md === null) {
      errors.push(`${rel} has no SKILL.md`);
      continue;
    }
    if (frontmatter(md).name !== name) errors.push(`${rel}/SKILL.md: its frontmatter name must be "${name}"`);
    if (name === 'synced' || removed.includes(name)) errors.push(`${rel}: "${name}" is also in ${LAYOUT.skills}/remove.txt; a skill can't be both kept and removed`);
    const e = lock.skills[name];
    if (!e || typeof e !== 'object') {
      errors.push(`${rel} has no ${LOCK_FILE} entry: add {"source": "personal"} for your own skill, or its source, commit and license for a third-party one`);
      continue;
    }
    if (e.source === 'personal') {
      skills.push({ name, dir, layer: 'personal', entry: e, label: 'personal' });
      continue;
    }
    const why: string[] = [];
    if (typeof e.source !== 'string' || !/^https:\/\//.test(e.source)) why.push('no source repository URL');
    // a skill printed by an installed program is pinned to that program's version instead
    const fromHerdr = e.vendoredFrom === 'herdr --skill';
    if (fromHerdr ? !/^\d+\.\d+\.\d+/.test(e.herdrVersion ?? '') : typeof e.commit !== 'string' || !/^[0-9a-f]{40}$/.test(e.commit)) why.push(fromHerdr ? 'no herdrVersion' : 'no commit (a full 40-character SHA)');
    if (typeof e.license !== 'string' || !e.license) why.push('no license');
    else if (!REDISTRIBUTABLE.has(e.license)) why.push(`its license "${e.license}" is not one snowy knows allows redistribution (${[...REDISTRIBUTABLE].join(', ')})`);
    const files = Array.isArray(e.licenseFiles) ? e.licenseFiles : [];
    if (!files.length) why.push('no licenseFiles (the license text must travel with the copy)');
    for (const f of files) if (!fs.existsSync(path.join(repo, f))) why.push(`its license file ${f} is missing`);
    if (typeof e.tree === 'string' && gitTree(dir) !== e.tree) why.push(`the folder is no longer the pinned copy (tree ${e.tree.slice(0, 12)}); vendored skills stay verbatim, so refresh it from upstream and update the pin`);
    if (why.length) {
      errors.push(`refusing third-party skill ${rel}: ${why.join('; ')}`);
      continue;
    }
    const label = fromHerdr ? `third-party, from \`herdr --skill\` ${e.herdrVersion} (${e.license})` : `third-party, ${e.source.replace(/^https:\/\/github\.com\//, '')}@${e.commit!.slice(0, 7)} (${e.license})`;
    skills.push({ name, dir, layer: 'third-party', entry: e, label });
  }
  return { skills, errors };
}

// ---------- instructions ----------

export type InstrPart = { layer: Layer; file: string; text: string };

const MARKER = /<!--\s*snowy:/;

/** The instruction files for one agent, in layer order: core, personal, overlay; global before agent-specific. */
export function instructionParts(paths: Paths, agent: Agent): InstrPart[] {
  const dirs: [Layer, string][] = [
    ['core', path.join(paths.repoDir, 'content', 'instructions')],
    ['personal', path.join(paths.repoDir, 'content', 'instructions', 'personal')],
    ['overlay', path.join(paths.overlayDir, 'instructions')],
  ];
  const out: InstrPart[] = [];
  for (const [layer, dir] of dirs) {
    for (const name of ['global', agent]) {
      const file = path.join(dir, `${name}.md`);
      const text = readTextOrNull(file);
      if (text === null || !text.trim()) continue;
      if (MARKER.test(text)) throw new Error(`${file} contains a "<!-- snowy:" marker; snowy's block markers can't appear inside instructions`);
      out.push({ layer, file, text });
    }
  }
  return out;
}

/** The generated instructions: each part ending in one newline, parts separated by a blank line; '' when there are none. */
export function renderInstructions(parts: InstrPart[]): string {
  return parts.map((p) => p.text.replace(/\s+$/, '') + '\n').join('\n');
}
