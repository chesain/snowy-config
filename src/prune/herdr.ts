// How snowy runs herdr. The real binary runs only when SNOWY_HOME is the user's real
// home folder (the same rule as osascript); trial and test homes get no runner unless
// one is injected, so they can never touch the user's running herdr.
import { execFileSync } from 'node:child_process';
import type { Paths } from '../core/paths.ts';

/** Runs `herdr <args>` and returns its stdout. Throws on failure; err.code ENOENT when herdr is not installed. */
export type HerdrRunner = (args: string[]) => string;

export function realHerdrRunner(paths: Paths): HerdrRunner {
  return (args) => {
    if (!paths.isRealHome) throw new Error('internal: the real herdr used outside the real home');
    return execFileSync('herdr', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000, maxBuffer: 16 * 1024 * 1024 });
  };
}

/** The runner to use: an injected one, else the real herdr in the real home, else none. */
export function herdrFor(paths: Paths, injected: HerdrRunner | null | undefined): HerdrRunner | null {
  if (injected !== undefined) return injected;
  return paths.isRealHome ? realHerdrRunner(paths) : null;
}

export type HerdrCall = { ok: true; out: string } | { ok: false; why: string; missing: boolean };

/** Run herdr, turning "no runner" and "not installed" into a reason instead of an exception. */
export function callHerdr(run: HerdrRunner | null, args: string[]): HerdrCall {
  if (!run) return { ok: false, why: 'herdr is never run outside the real home (SNOWY_HOME is a trial home)', missing: true };
  try {
    return { ok: true, out: run(args) };
  } catch (e: any) {
    if (e?.code === 'ENOENT') return { ok: false, why: 'herdr is not installed', missing: true };
    const msg = String(e?.stderr || e?.message || e).trim().split('\n')[0];
    return { ok: false, why: `\`herdr ${args.join(' ')}\` failed: ${msg}`, missing: false };
  }
}
