// `snowy sync [--dry-run] [--rebuild] [--replace a,b]` and `snowy update`.
// sync makes the home match content/: the Slice 9 pieces (instructions, skill-links) are
// switched on, and the generated pieces from Slice 3 (the Claude plugin keys, the Codex
// config.toml block, the Codex agent files) are refreshed through their own switches when
// they are on. Pieces that were switched off stay off. Every write is journaled by the
// piece that makes it; each piece runs even when another refused, and the exit code is 1
// when any did.
// update: `git pull --ff-only` in the repo, then `snowy sync --rebuild` run by the code it
// just pulled (a new process), which regenerates the repo's plugin files and the hook
// client before syncing.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { tilde } from '../core/paths.ts';
import { featureOn } from '../core/journal.ts';
import type { GitExec } from '../git/exec.ts';
import type { Ctx } from '../safety/ops.ts';
import { checkRepo, driftCount, writeRepo } from '../plugin/gen.ts';
import { slice3Switch, SLICE3_PIECES } from '../plugin/pieces.ts';
import { pipelineSwitch } from '../pipeline/install.ts';
import type { CcRunner } from '../pipeline/build.ts';
import { instructionsOn, INSTRUCTIONS } from './instructions.ts';
import { skillLinksOn, SKILL_LINKS } from './skills.ts';
import { hasSlice9Content } from './content.ts';
import { workOverlayOn } from '../overlay/piece.ts';

export const SLICE9_PIECES = [INSTRUCTIONS, SKILL_LINKS] as const;
export type Slice9Piece = (typeof SLICE9_PIECES)[number];
export const isSlice9Piece = (s: string): s is Slice9Piece => (SLICE9_PIECES as readonly string[]).includes(s);

export type Slice9Ctx = Ctx & {
  /** skills whose conflicting copy may go into the backup (--replace) */
  replace?: string[];
  env?: NodeJS.ProcessEnv;
  cc?: CcRunner | null;
  /** runs git for `snowy update`; null = never */
  git?: GitExec | null;
  /** runs `snowy <args>` from the freshly pulled code; default: a child process of bin/snowy */
  relaunch?: (args: string[]) => Promise<number>;
};

export function slice9On(ctx: Slice9Ctx, piece: Slice9Piece, dryRun: boolean): number {
  return piece === INSTRUCTIONS ? instructionsOn(ctx, dryRun) : skillLinksOn(ctx, dryRun, ctx.replace ?? []);
}

export async function sync(ctx: Slice9Ctx, dryRun: boolean, opts: { rebuild?: boolean } = {}): Promise<number> {
  const { paths, o } = ctx;
  if (!hasSlice9Content(paths.repoDir)) {
    o.err(`snowy: ${tilde(paths.repoDir, paths)} has no snowy.lock, so there is no Slice 9 content to sync`);
    return 1;
  }
  let code = 0;
  if (opts.rebuild) {
    const r = writeRepo(paths.repoDir, dryRun);
    for (const f of r.written) o.out(`gen: ${dryRun ? 'would write' : 'wrote'} ${f}`);
    for (const f of r.removed) o.out(`gen: ${dryRun ? 'would remove' : 'removed'} ${f}`);
    if (!r.written.length && !r.removed.length) o.out('gen: generated files match their sources');
    if (featureOn(paths, 'pipeline')) code = Math.max(code, await pipelineSwitch({ ...ctx, cc: ctx.cc, env: ctx.env }, true, dryRun));
  } else {
    const d = checkRepo(paths.repoDir);
    if (driftCount(d)) o.err(`warning: the generated plugin files in ${tilde(paths.repoDir, paths)} differ from their sources (${driftCount(d)} files); run \`snowy gen\` there (or \`snowy sync --rebuild\`)`);
  }
  for (const p of SLICE9_PIECES) code = Math.max(code, slice9On(ctx, p, dryRun));
  // Slice 10: the work overlay's entries in ~/.claude/settings.json
  code = Math.max(code, workOverlayOn(ctx, dryRun));
  for (const p of SLICE3_PIECES) {
    if (!featureOn(paths, p)) {
      o.out(`${p}: off, so not synced (\`snowy switch ${p} on\` turns it on)`);
      continue;
    }
    code = Math.max(code, slice3Switch(ctx, p, true, dryRun));
  }
  o.out(code ? 'sync: done, with refusals above (exit 1)' : dryRun ? 'sync: dry run; nothing was written' : 'sync: done');
  return code;
}

/** `snowy apply slice9` = `snowy sync`. */
export const applySlice9 = (ctx: Slice9Ctx, dryRun: boolean): Promise<number> => sync(ctx, dryRun);

function defaultRelaunch(repoDir: string, env: NodeJS.ProcessEnv): (args: string[]) => Promise<number> {
  return (args) =>
    new Promise((resolve) => {
      const p = spawn(path.join(repoDir, 'bin', 'snowy'), args, { stdio: 'inherit', env });
      p.on('error', () => resolve(1));
      p.on('close', (c) => resolve(c ?? 1));
    });
}

export async function update(ctx: Slice9Ctx): Promise<number> {
  const { paths, o } = ctx;
  const repo = paths.repoDir;
  if (!ctx.git) {
    o.err('snowy: update: git is never run outside the real home (SNOWY_HOME is a trial home); nothing was changed');
    return 1;
  }
  const git = ctx.git;
  const head = async (): Promise<string | null> => {
    const r = await git(['rev-parse', 'HEAD'], { cwd: repo, timeoutMs: 10_000 });
    return r.code === 0 ? r.stdout.toString('utf8').trim() : null;
  };
  const before = await head();
  if (!before) {
    o.err(`snowy: update: ${tilde(repo, paths)} is not a git checkout; nothing was changed`);
    return 1;
  }
  o.out(`update: git pull --ff-only in ${tilde(repo, paths)}`);
  const pull = await git(['pull', '--ff-only'], { cwd: repo, timeoutMs: 120_000 });
  if (pull.code !== 0 || pull.timedOut) {
    o.err(`snowy: update: \`git pull --ff-only\` ${pull.timedOut ? 'timed out' : 'failed'}${pull.stderr ? `: ${pull.stderr.split('\n')[0]}` : ''}. Nothing was synced.`);
    return 1;
  }
  const after = await head();
  if (after && after !== before) {
    o.out(`update: ${before.slice(0, 7)}..${after.slice(0, 7)}; syncing with the new code`);
    return (ctx.relaunch ?? defaultRelaunch(repo, ctx.env ?? process.env))(['sync', '--rebuild']);
  }
  o.out('update: already up to date');
  return sync(ctx, false, { rebuild: true });
}
