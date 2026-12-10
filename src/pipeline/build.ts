// Build the hook client: `cc` compiles shim/snowy-hook.c into the gitignored build/ folder,
// named by a hash of its source and build settings (so concurrent builds never collide and
// an unchanged client is never rebuilt). Without cc, the sh + curl fallback is used.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { commandErrorLine } from '../core/redact.ts';
import type { Paths } from '../core/paths.ts';
import { sha256 } from '../core/jsonfile.ts';
import { missingDirs, removeCreatedDirs } from '../core/journal.ts';

/** Runs `cc <args>`; throws (err.code ENOENT when cc is missing). Injectable for tests. */
export type CcRunner = (args: string[]) => void;

const realCc: CcRunner = (args) => {
  execFileSync('cc', args, { stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 });
};

export type Built = { kind: 'c' | 'sh'; file: string; sha: string; note?: string };

const shimDir = (paths: Paths): string => path.join(path.dirname(paths.buildDir), 'shim');

/**
 * The client to install. The binary knows the snowy launcher and the node it was built with,
 * so it can start the daemon even where PATH has no node; the hook command strings never
 * change when it is rebuilt (Codex trust is keyed on them).
 */
export function buildClient(paths: Paths, cc: CcRunner | null = realCc, node: string = process.execPath, opts: { plan?: boolean } = {}): Built {
  const src = path.join(shimDir(paths), 'snowy-hook.c');
  const sh = path.join(shimDir(paths), 'snowy-hook.sh');
  const defines = [`-DSNOWY_BIN_DEFAULT="${paths.linkTarget}"`, `-DSNOWY_NODE_DEFAULT="${node}"`];
  const fallback = (note: string): Built => ({ kind: 'sh', file: sh, sha: sha256(fs.readFileSync(sh))!, note });
  if (!cc) return fallback('no C compiler allowed here');
  if (/["\\\n]/.test(paths.linkTarget + node)) return fallback('a path has characters a C string cannot hold');
  const hash = crypto.createHash('sha256').update(fs.readFileSync(src)).update(defines.join('\0')).digest('hex').slice(0, 12);
  const out = path.join(paths.buildDir, `snowy-hook-${hash}`);
  // plan (dry run): report what a build would give without writing anything; sha '' = not built yet
  if (opts.plan && !fs.existsSync(out)) return { kind: 'c', file: out, sha: '' };
  if (!fs.existsSync(out)) {
    const made = missingDirs(paths.buildDir);
    fs.mkdirSync(paths.buildDir, { recursive: true });
    const tmp = `${out}.tmp-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
    try {
      cc(['-O2', '-o', tmp, ...defines, src]);
      fs.renameSync(tmp, out);
    } catch (e: any) {
      fs.rmSync(tmp, { force: true });
      removeCreatedDirs(made); // no cc on a fresh clone: leave no empty build/ behind
      if (e?.code === 'ENOENT') return fallback('cc is not installed');
      return fallback(`cc failed: ${commandErrorLine(e)}`);
    }
  }
  return { kind: 'c', file: out, sha: sha256(fs.readFileSync(out))! };
}
