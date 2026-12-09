// `snowy install --dry-run` previews each step against today's files, so it cannot see what an
// earlier step would create or switch on. On a clean home that makes a few lines of the preview
// wrong; these notes say which, and why, at the end of the preview (on stderr, beside the warnings).
import fs from 'node:fs';
import type { Paths } from '../core/paths.ts';
import { tilde } from '../core/paths.ts';
import { featureOn } from '../core/journal.ts';

export type DryState = { claude: boolean; pipeline: boolean; turns: boolean };

/** What the preview cannot assume yet: read before the dry run starts. */
export const dryState = (paths: Paths): DryState => ({ claude: fs.existsSync(paths.claudeDir), pipeline: featureOn(paths, 'pipeline'), turns: featureOn(paths, 'turns') });

export function dryRunNotes(paths: Paths, s: DryState): string[] {
  const out: string[] = [];
  if (!s.claude) out.push(`note: ${tilde(paths.claudeDir, paths)} does not exist yet; a real install creates it in Slice 1 (settings.json), so the later Claude steps above that skip it ("Claude Code not set up") run as well`);
  if (!s.pipeline || !s.turns) out.push('note: a real install turns on the event pipeline and turn snapshots before the steps that need them, so the warnings above that they are not on yet do not apply');
  return out;
}
