// A throwaway home shaped like the real one after Slices 1–8, for Slice 9: CLAUDE.md with the
// personal section and the env, attribution and turns blocks; AGENTS.md with the turns block;
// the kept skills as real folders in ~/.agents/skills, relative links in ~/.claude/skills,
// claude.ai's synced/ folder, and the skills CLI's lock. Values are synthetic; the repo is this
// checkout, or personalRepo(): a copy with an invented personal skill (shared/skills has no
// personal skill of its own any more), whose copy in the home differs in one line.
import fs from 'node:fs';
import path from 'node:path';
import { FIX, ROOT, envFor, makeHome, run, tempDir } from './helpers.ts';
import type { RunResult } from './helpers.ts';
import type { MainOpts } from '../src/cli/main.ts';
import { ENV_BLOCK } from '../src/safety/envmask.ts';
import { ATTRIBUTION_BLOCK } from '../src/prune/pieces.ts';
import { TURNS_BLOCK } from '../src/turns/install.ts';

export const S9 = path.join(FIX, 'slice9');
export const SAMPLE_OVERLAY = path.join(S9, 'overlay');
/** The tests' own personal instructions (claude.md only), so editing yours in content/ breaks nothing. */
export const PERSONAL = '# Personal preferences\n\n## Parallel work\nHand long, independent parts to helpers in their own panes, and collect their results here.\n';
const SYNC_PARTS = ['content', 'shared', 'claude', 'codex', 'herdr', 'plugins', '.claude-plugin', '.agents', 'snowy.lock'];

/** A copy of the parts of this checkout that sync reads, with PERSONAL as its only instructions. */
function syncCopy(prefix: string): string {
  const dir = tempDir(prefix);
  for (const rel of SYNC_PARTS) fs.cpSync(path.join(ROOT, rel), path.join(dir, rel), { recursive: true });
  const personal = path.join(dir, 'content', 'instructions', 'personal');
  fs.rmSync(personal, { recursive: true, force: true });
  write(path.join(personal, 'claude.md'), PERSONAL);
  return dir;
}
let testRepo: string | null = null;
/** syncCopy() made once per test file: the repo every Slice 9 test syncs from unless it passes another. */
export const TEST_REPO = (): string => (testRepo ??= syncCopy('repo9t-'));
export const KEPT = fs.readdirSync(path.join(ROOT, 'shared', 'skills')).filter((n) => !n.startsWith('snowy-') && !n.startsWith('_') && fs.statSync(path.join(ROOT, 'shared', 'skills', n)).isDirectory()).sort();
const LOCK = JSON.parse(fs.readFileSync(path.join(ROOT, 'snowy.lock'), 'utf8'));
export const THIRD_PARTY = KEPT.filter((n) => LOCK.skills[n]?.source !== 'personal');

/** An invented personal skill, for the personal layer and --replace. */
export const PERSONAL_SKILL = 'notes-to-self';
const PERSONAL_SKILL_MD = `---\nname: ${PERSONAL_SKILL}\ndescription: Synthetic personal skill for snowy tests.\n---\n\n# ${PERSONAL_SKILL}\n\nSave the note under \`~/notes/\`.\n`;

/** The parts of this checkout that sync reads, copied, plus PERSONAL_SKILL in shared/skills and snowy.lock. */
export function personalRepo(): string {
  const dir = syncCopy('repo9p-');
  write(path.join(dir, 'shared', 'skills', PERSONAL_SKILL, 'SKILL.md'), PERSONAL_SKILL_MD);
  const lock = JSON.parse(fs.readFileSync(path.join(dir, 'snowy.lock'), 'utf8'));
  lock.skills[PERSONAL_SKILL] = { source: 'personal' };
  write(path.join(dir, 'snowy.lock'), JSON.stringify(lock, null, 2) + '\n');
  return dir;
}

/** Today's ~/.claude/CLAUDE.md: the personal section, then the three feature blocks. */
export const CLAUDE_MD = `${PERSONAL}\n${ENV_BLOCK}\n\n${ATTRIBUTION_BLOCK.text}\n\n${TURNS_BLOCK.text}\n`;
export const AGENTS_MD = `${TURNS_BLOCK.text}\n`;

const write = (file: string, text: string): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};

export function lockFor(names: string[]): string {
  const skills: Record<string, any> = {};
  for (const n of names) skills[n] = { source: 'example/skills', sourceType: 'github', sourceUrl: 'https://example.invalid/skills.git', skillPath: `skills/${n}/SKILL.md`, skillFolderHash: '0'.repeat(40), installedAt: '2026-09-30T16:53:49.890Z', updatedAt: '2026-09-30T16:53:49.890Z' };
  return JSON.stringify({ version: 3, skills, dismissed: { findSkillsPrompt: true }, lastSelectedAgents: ['claude-code', 'codex'] }, null, 2) + '\n';
}

/** `repo`: a personalRepo() whose personal skill the home also has (differing unless `personalSame`). */
export type S9Opts = { claudeMd?: string | null; agentsMd?: string | null; codex?: boolean; repo?: string; personalSame?: boolean };

export function makeSlice9Home(opts: S9Opts = {}): string {
  const home = makeHome();
  if (opts.claudeMd !== null) write(path.join(home, '.claude', 'CLAUDE.md'), opts.claudeMd ?? CLAUDE_MD);
  if (opts.codex !== false) {
    write(path.join(home, '.codex', 'config.toml'), 'model = "gpt-test"\n');
    if (opts.agentsMd !== null) write(path.join(home, '.codex', 'AGENTS.md'), opts.agentsMd ?? AGENTS_MD);
  }
  const agents = path.join(home, '.agents', 'skills');
  const claude = path.join(home, '.claude', 'skills');
  fs.mkdirSync(claude, { recursive: true });
  for (const n of KEPT) {
    fs.cpSync(path.join(ROOT, 'shared', 'skills', n), path.join(agents, n), { recursive: true });
    fs.symlinkSync(`../../.agents/skills/${n}`, path.join(claude, n));
  }
  if (opts.repo) {
    fs.cpSync(path.join(opts.repo, 'shared', 'skills', PERSONAL_SKILL), path.join(agents, PERSONAL_SKILL), { recursive: true });
    fs.symlinkSync(`../../.agents/skills/${PERSONAL_SKILL}`, path.join(claude, PERSONAL_SKILL));
    const md = path.join(agents, PERSONAL_SKILL, 'SKILL.md');
    if (!opts.personalSame) fs.writeFileSync(md, fs.readFileSync(md, 'utf8').replace('`~/notes/`', '`/Users/someone/notes/`'));
  }
  write(path.join(claude, 'synced', 'bucket-1', 'pdf', 'SKILL.md'), '---\nname: pdf\ndescription: synthetic\n---\n');
  write(path.join(home, '.agents', '.skill-lock.json'), lockFor(THIRD_PARTY));
  return home;
}

/** Environment with TEST_REPO (or the given repo) as the repo and no overlay (or the given one). */
export const env9 = (home: string, overlay: string = path.join(home, 'no-overlay'), repo: string = TEST_REPO()): NodeJS.ProcessEnv => envFor(home, { SNOWY_REPO_DIR: repo, SNOWY_OVERLAY_DIR: overlay });

export const run9 = (home: string, argv: string[], opts: Partial<MainOpts> & { overlay?: string; repo?: string } = {}): Promise<RunResult> => run(home, argv, { env: env9(home, opts.overlay, opts.repo), herdr: null, ...opts });

/** A minimal repo with linked skills only, for refusal tests (no plugin sources, no routing). */
export function skillRepo(skills: Record<string, Record<string, string>>, lock: any, extra: Record<string, string> = {}): string {
  const dir = tempDir('repo9-');
  write(path.join(dir, 'shared', 'skills', 'remove.txt'), '# none\nold-skill\n');
  for (const [name, files] of Object.entries(skills)) for (const [rel, text] of Object.entries(files)) write(path.join(dir, 'shared', 'skills', name, rel), text);
  for (const [rel, text] of Object.entries(extra)) write(path.join(dir, rel), text);
  write(path.join(dir, 'snowy.lock'), JSON.stringify({ version: 1, skills: lock }, null, 2) + '\n');
  return dir;
}

export const skillMd = (name: string): string => `---\nname: ${name}\ndescription: Synthetic ${name} skill.\n---\n\n# ${name}\n`;
