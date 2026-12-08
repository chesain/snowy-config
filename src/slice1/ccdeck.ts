// ccdeck leftovers: find them, size them (metadata only, never contents), move them to
// the Trash and back.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { Paths } from '../core/paths.ts';

export function fixedLeftovers(paths: Paths): string[] {
  const h = paths.home;
  return [
    path.join(h, 'Library', 'Application Support', 'ccdeck'),
    path.join(h, 'Library', 'Logs', 'ccdeck'),
    path.join(h, '.agents-deck'),
    path.join(h, '.claude', 'agent-dag'),
  ];
}

/** ~/.npm/_npx/<hash> folders that hold node_modules/ccdeck. Checks names only. */
export function npxCcdeckDirs(paths: Paths): string[] {
  const root = path.join(paths.home, '.npm', '_npx');
  let names: string[];
  try {
    names = fs.readdirSync(root);
  } catch {
    return [];
  }
  return names
    .sort()
    .map((n) => path.join(root, n))
    .filter((d) => {
      try {
        return fs.lstatSync(d).isDirectory() && fs.lstatSync(path.join(d, 'node_modules', 'ccdeck')).isDirectory();
      } catch {
        return false;
      }
    });
}

export function existingLeftovers(paths: Paths): string[] {
  return [...fixedLeftovers(paths), ...npxCcdeckDirs(paths)].filter((p) => {
    try {
      fs.lstatSync(p);
      return true;
    } catch {
      return false;
    }
  });
}

/** Disk usage like `du`: allocated blocks, symlinks not followed, contents never read. */
export function diskUsage(p: string): number {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(p);
  } catch {
    return 0;
  }
  let total = (st.blocks ?? 0) * 512;
  if (st.isDirectory()) {
    let names: string[] = [];
    try {
      names = fs.readdirSync(p);
    } catch {
      /* unreadable folder: count what we can */
    }
    for (const n of names) total += diskUsage(path.join(p, n));
  }
  return total;
}

export function human(bytes: number): string {
  const units = ['B', 'K', 'M', 'G', 'T'];
  let v = bytes;
  let u = 0;
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024;
    u++;
  }
  return u === 0 ? `${v}B` : `${v < 10 ? v.toFixed(1) : Math.round(v)}${units[u]}`;
}

/** Moves a path to the Trash and returns where it ended up. */
export type TrashMover = (p: string) => string;
export type OsascriptRunner = (args: string[]) => string;

function uniqueDest(dir: string, name: string): string {
  let dest = path.join(dir, name);
  for (let i = 2; fs.existsSync(dest); i++) dest = path.join(dir, `${name} ${i}`);
  return dest;
}

function moveAcross(from: string, to: string): void {
  try {
    fs.renameSync(from, to);
  } catch (e: any) {
    if (e.code !== 'EXDEV') throw e;
    fs.cpSync(from, to, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
    fs.rmSync(from, { recursive: true, force: true });
  }
}

/** Plain move into a trash folder. Used whenever SNOWY_HOME is not the real home. */
export function dirTrashMover(trashDir: string): TrashMover {
  return (p) => {
    fs.mkdirSync(trashDir, { recursive: true, mode: 0o700 });
    const dest = uniqueDest(trashDir, path.basename(p));
    moveAcross(p, dest);
    return dest;
  };
}

export const runOsascript: OsascriptRunner = (args) => execFileSync('/usr/bin/osascript', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

const FINDER_DELETE = [
  'on run argv',
  'set a to (POSIX file (item 1 of argv)) as alias',
  'with timeout of 20 seconds',
  'tell application "Finder" to set t to delete a',
  'end timeout',
  'return POSIX path of (t as alias)',
  'end run',
];

/** Finder's delete, so "Put Back" works. Refuses unless SNOWY_HOME is the real home. */
export function finderTrashMover(paths: Paths, run: OsascriptRunner = runOsascript): TrashMover {
  return (p) => {
    if (!paths.isRealHome) throw new Error('internal: Finder trash used outside the real home');
    const args = FINDER_DELETE.flatMap((l) => ['-e', l]);
    let res: string;
    try {
      res = run([...args, p]).trim().replace(/\/$/, '');
    } catch (e: any) {
      const msg = String(e?.stderr || e?.message || e);
      if (msg.includes('-1743')) {
        throw new Error('macOS blocked control of Finder. Allow your terminal app under System Settings > Privacy & Security > Automation > Finder, then run the command again');
      }
      throw new Error(`Finder could not move it to the Trash: ${msg.trim().split('\n')[0]}`);
    }
    if (!res || !fs.existsSync(res)) throw new Error(`Finder did not report where ${path.basename(p)} went in the Trash`);
    return res;
  };
}

export function defaultTrashMover(paths: Paths, run?: OsascriptRunner): TrashMover {
  return paths.isRealHome ? finderTrashMover(paths, run) : dirTrashMover(paths.trashDir);
}

/** Move an item back out of the Trash. */
export function moveBack(trashPath: string, original: string): void {
  fs.mkdirSync(path.dirname(original), { recursive: true });
  moveAcross(trashPath, original);
}
