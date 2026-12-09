// Find a repository's folders without running git: the work tree (where .git is), its
// git dir (a folder, or the target of a `gitdir:` file in a linked worktree or submodule),
// the common dir that holds info/exclude, and the checked-out branch from HEAD.
import fs from 'node:fs';
import path from 'node:path';

export type Repo = { top: string; gitDir: string; commonDir: string };

export function findRepo(start: string): Repo | null {
  let dir = path.resolve(start);
  for (;;) {
    const dotgit = path.join(dir, '.git');
    let st: fs.Stats | null = null;
    try {
      st = fs.statSync(dotgit);
    } catch {
      /* keep climbing */
    }
    if (st?.isDirectory()) return { top: dir, gitDir: dotgit, commonDir: commonDirOf(dotgit) };
    if (st?.isFile()) {
      const m = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(dotgit, 'utf8'));
      if (m) {
        const gitDir = path.resolve(dir, m[1]);
        return { top: dir, gitDir, commonDir: commonDirOf(gitDir) };
      }
    }
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

function commonDirOf(gitDir: string): string {
  try {
    const rel = fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim();
    if (rel) return path.resolve(gitDir, rel);
  } catch {
    /* not a linked worktree */
  }
  return gitDir;
}

/** The checked-out branch name, or null on a detached HEAD. */
export function currentBranch(repo: Repo): string | null {
  let head: string;
  try {
    head = fs.readFileSync(path.join(repo.gitDir, 'HEAD'), 'utf8').trim();
  } catch {
    return null;
  }
  const m = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
  return m ? m[1] : null;
}

/** The line that excludes the .snowy folder, and whether a file's text already has an equivalent line. */
export const EXCLUDE_LINE = '.snowy/';
export function excludes(text: string): boolean {
  return text.split(/\r?\n/).some((l) => ['.snowy', '.snowy/', '/.snowy', '/.snowy/', '.snowy/*', '/.snowy/*'].includes(l.trim()));
}
