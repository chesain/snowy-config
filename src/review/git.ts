// Read-only git helpers for the scanners and the gate: the repo root, the review
// base, the changed-line map, the added lines with their text, and files at the base.
// Every command here only reads; GIT_OPTIONAL_LOCKS=0 keeps even `status`-like
// calls from taking the index lock.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { commandErrorLine } from '../core/redact.ts';

export const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

export function git(cwd: string, args: string[], opts: { allowFail?: boolean; maxBuffer?: number } = {}): string | null {
  try {
    return execFileSync('git', ['-c', 'core.quotePath=false', ...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
      maxBuffer: opts.maxBuffer ?? 256 * 1024 * 1024,
    });
  } catch (e: any) {
    if (opts.allowFail) return null;
    const msg = commandErrorLine(e);
    throw new Error(`git ${args[0]} failed: ${msg}`);
  }
}

export function repoRoot(cwd: string): string {
  const out = git(cwd, ['rev-parse', '--show-toplevel'], { allowFail: true });
  if (!out) throw new Error(`not inside a git repository: ${cwd}`);
  return out.trim();
}

export type Base = {
  /** what the user asked for, or what was picked */
  ref: string;
  /** the commit the diff is taken against (merge base with HEAD), or the empty tree */
  commit: string;
  /** how the base was chosen, for notes */
  how: string;
};

/** --base, else origin/HEAD, else main or master, else HEAD; then the merge base with HEAD. */
export function resolveBase(root: string, asked?: string): Base {
  const hasHead = git(root, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], { allowFail: true }) !== null;
  if (!hasHead) return { ref: asked ?? '(no commits)', commit: EMPTY_TREE, how: 'the repository has no commits yet, so every file is new' };
  const verify = (r: string): string | null => git(root, ['rev-parse', '--verify', '--quiet', `${r}^{commit}`], { allowFail: true })?.trim() || null;
  let ref: string | undefined = asked;
  let how = '--base';
  if (ref !== undefined) {
    if (!verify(ref)) throw new Error(`--base ${ref} is not a commit, branch or tag in this repository`);
  } else {
    const originHead = git(root, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], { allowFail: true })?.trim();
    const candidates = [originHead, 'main', 'master'].filter((x): x is string => !!x);
    ref = candidates.find((c) => verify(c)) ?? 'HEAD';
    how = ref === 'HEAD' ? 'no origin/HEAD, main or master, so only uncommitted changes count' : `default base ${ref}`;
  }
  const mb = git(root, ['merge-base', ref, 'HEAD'], { allowFail: true })?.trim();
  return { ref, commit: mb || verify(ref)!, how };
}

type AddedLine = { line: number; text: string };
export type FileChange = {
  file: string;
  /** lines that are new or changed in the working tree compared with the base */
  added: AddedLine[];
  status: 'added' | 'modified' | 'untracked';
  binary: boolean;
};

function unquote(p: string): string {
  if (!p.startsWith('"')) return p;
  try {
    return JSON.parse(p);
  } catch {
    return p.slice(1, -1);
  }
}

/** Parse `git diff -U0` output into the added lines of each file (deleted files are skipped). */
export function parseUnifiedDiff(diff: string): FileChange[] {
  const files: FileChange[] = [];
  let cur: FileChange | null = null;
  let next = 0;
  let isNew = false;
  for (const raw of diff.split('\n')) {
    if (raw.startsWith('diff --git ')) {
      cur = null;
      isNew = false;
      continue;
    }
    if (raw.startsWith('new file mode')) {
      isNew = true;
      continue;
    }
    if (raw.startsWith('Binary files ') && raw.endsWith(' differ')) {
      const m = / and (?:b\/)?(.*) differ$/.exec(raw);
      const p = m ? unquote(m[1]) : '';
      if (p && p !== '/dev/null') files.push({ file: p.replace(/^b\//, ''), added: [], status: isNew ? 'added' : 'modified', binary: true });
      continue;
    }
    if (raw.startsWith('+++ ')) {
      const p = unquote(raw.slice(4));
      if (p === '/dev/null') cur = null;
      else {
        cur = { file: p.replace(/^b\//, ''), added: [], status: isNew ? 'added' : 'modified', binary: false };
        files.push(cur);
      }
      continue;
    }
    if (raw.startsWith('@@')) {
      const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(raw);
      next = m ? Number(m[1]) : 0;
      continue;
    }
    if (!cur) continue;
    if (raw.startsWith('+')) cur.added.push({ line: next++, text: raw.slice(1) });
    // '-' lines and '\ No newline' markers don't advance the new side
  }
  return files;
}

/** Files larger than this, or with a NUL byte near the start, are binary: not scanned, not shown. */
export const MAX_TEXT = 2 * 1024 * 1024;

export function isBinary(buf: Buffer): boolean {
  return buf.subarray(0, 8000).includes(0);
}

/** Untracked, not ignored files, relative to the root. */
export function untrackedFiles(root: string): string[] {
  const out = git(root, ['ls-files', '--others', '--exclude-standard', '-z']) ?? '';
  return out.split('\0').filter(Boolean);
}

/**
 * Every changed file in the working tree against the base: tracked changes from
 * `git diff -U0 <base>` (committed on the branch, staged or not) plus untracked files,
 * whose every line counts as added.
 */
export function changes(root: string, base: Base): FileChange[] {
  const diff = git(root, ['diff', '-U0', '--no-color', '--no-ext-diff', '--find-renames', base.commit, '--']) ?? '';
  const out = parseUnifiedDiff(diff);
  for (const rel of untrackedFiles(root)) {
    const abs = path.join(root, rel);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(abs);
    } catch {
      continue;
    }
    if (!st.isFile()) continue;
    if (st.size > MAX_TEXT) {
      out.push({ file: rel, added: [], status: 'untracked', binary: true });
      continue;
    }
    const buf = fs.readFileSync(abs);
    if (isBinary(buf)) {
      out.push({ file: rel, added: [], status: 'untracked', binary: true });
      continue;
    }
    const lines = buf.toString('utf8').split('\n');
    if (lines.length && lines[lines.length - 1] === '') lines.pop();
    out.push({ file: rel, added: lines.map((text, i) => ({ line: i + 1, text })), status: 'untracked', binary: false });
  }
  return out;
}

/** file → set of changed line numbers (the gate's "in changed lines" test). */
export function changedLineMap(list: FileChange[]): Map<string, Set<number>> {
  const m = new Map<string, Set<number>>();
  for (const c of list) {
    const s = m.get(c.file) ?? new Set<number>();
    for (const a of c.added) s.add(a.line);
    m.set(c.file, s);
  }
  return m;
}

/** A file's content at the base commit, or null when it didn't exist there. */
export function showAtBase(root: string, base: Base, rel: string): string | null {
  if (base.commit === EMPTY_TREE) return null;
  return git(root, ['show', `${base.commit}:${rel}`], { allowFail: true });
}

/** Tracked and untracked (not ignored) files, relative to the root. */
export function listFiles(root: string): string[] {
  const out = git(root, ['ls-files', '--cached', '--others', '--exclude-standard', '-z']) ?? '';
  return [...new Set(out.split('\0').filter(Boolean))].filter((f) => fs.existsSync(path.join(root, f)));
}

export function trackedFiles(root: string): string[] {
  return (git(root, ['ls-files', '-z']) ?? '').split('\0').filter(Boolean);
}

/** Added + deleted lines against the base, untracked files counted whole (the cross stage's cost guard). */
export function changedLineCount(root: string, base: Base): number {
  const numstat = git(root, ['diff', '--numstat', '--no-color', '--find-renames', base.commit, '--']) ?? '';
  let n = 0;
  for (const l of numstat.split('\n')) {
    const m = /^(\d+|-)\t(\d+|-)\t/.exec(l);
    if (m) n += (m[1] === '-' ? 0 : Number(m[1])) + (m[2] === '-' ? 0 : Number(m[2]));
  }
  for (const c of changes(root, base)) if (c.status === 'untracked') n += c.added.length;
  return n;
}
