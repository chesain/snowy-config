// `snowy turns review` with no id (docs/05 §Review surface): open the oldest unreviewed turn of
// this worktree in VS Code, on request. It writes a reveal request for the Snowy Turns
// extension and runs `code <worktree>` only when no live window covers the worktree (the same
// rule as `r` in `snowy tree`). Marking reviewed stays `snowy turns review <id>|--all`.
import path from 'node:path';
import type { Paths } from '../core/paths.ts';
import { tilde } from '../core/paths.ts';
import type { Output } from '../core/redact.ts';
import { repoLookup } from '../pipeline/repo.ts';
import type { GitRunner } from '../pipeline/repo.ts';
import { realGit } from '../pipeline/repo.ts';
import { listRecords } from '../turns/record.ts';
import type { Runner } from '../tree/actions.ts';
import { writeRevealRequest } from '../tree/actions.ts';
import { windowCovers } from '../consumers/vscode.ts';

export async function reviewOpen(o: Output, paths: Paths, opts: { repo?: string; cwd: string; now: Date; code: Runner | null; git?: GitRunner }): Promise<number> {
  const dir = path.resolve(opts.cwd, opts.repo ?? '.');
  const repo = await repoLookup(opts.git ?? realGit, 0)(dir);
  if (!repo) {
    o.err(`snowy: ${opts.repo ?? 'this folder'} is not inside a git repository`);
    return 1;
  }
  const all = listRecords(paths, repo.key).filter((f) => !f.rec.reviewed && f.rec.files.length > 0);
  const here = all.filter((f) => f.rec.repo.worktree === repo.worktree);
  const pick = (here.length ? here : all).sort((a, b) => (a.rec.ended < b.rec.ended ? -1 : a.rec.ended > b.rec.ended ? 1 : a.rec.turn - b.rec.turn))[0];
  if (!pick) {
    o.out('turns: nothing awaiting review in this repo');
    return 0;
  }
  const r = pick.rec;
  writeRevealRequest(paths, r, pick.file, 'snowy turns', opts.now);
  const left = all.length - 1;
  const what = `t${r.turn} (${r.agent}, ${r.stats.files} file${r.stats.files === 1 ? '' : 's'})${left ? `; ${left} more after it` : ''}`;
  if (windowCovers(paths, r.repo.worktree, opts.now.getTime())) {
    o.out(`turns: asked VS Code to open ${what}`);
    return 0;
  }
  if (!opts.code) {
    o.out(`turns: no VS Code window has ${tilde(r.repo.worktree, paths)}; open it with \`code ${r.repo.worktree}\` and it shows ${what}`);
    return 0;
  }
  try {
    opts.code([r.repo.worktree]);
  } catch (e: any) {
    o.err(`snowy: \`code\` failed: ${String(e?.message ?? e).split('\n')[0]}`);
    return 1;
  }
  o.out(`turns: opening VS Code on ${tilde(r.repo.worktree, paths)} for ${what}`);
  return 0;
}
