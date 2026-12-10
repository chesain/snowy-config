// Where this repo keeps what snowy installs, in one place: shared/ for both agents, claude/ and
// codex/ for one, herdr/ for herdr. The private overlay (local/overlay/) keeps its own paths.
import path from 'node:path';

export const LAYOUT = {
  skills: 'shared/skills',
  agents: 'shared/agents',
  evals: 'shared/evals',
  licenses: 'shared/licenses',
  review: 'shared/review',
  permissions: 'shared/permissions',
  routing: 'shared/routing.json',
  /** your global rules: written into ~/.claude/CLAUDE.md and, as codex/AGENTS.md (generated from it), every Codex home's AGENTS.md */
  claudeRules: 'claude/CLAUDE.md',
  codexRules: 'codex/AGENTS.md',
  pluginsToDisable: 'claude/disable-plugins.txt',
  codex: 'codex',
  herdr: 'herdr',
} as const;

/** Where skills lived until 2026-12-10: a link snowy made into it is snowy's own, from before the move. */
export const OLD_SKILLS = 'content/skills';

/** An absolute path inside one of the repo's source folders. */
export function repoPath(repoDir: string, part: keyof typeof LAYOUT, ...rest: string[]): string {
  return path.join(repoDir, LAYOUT[part], ...rest);
}
