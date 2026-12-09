// Who changed each file of a turn (docs/05 §Attribution and flags). The snapshot diff is the
// truth; this only explains it. Direct evidence first (tool events, bashEditDiff, FileChange,
// other sessions' edits), then the file's mtime against the Bash, subagent and other-session
// windows ("changed while a Bash call ran"), else `unknown`: never silently the agent's.
import fs from 'node:fs';
import path from 'node:path';
import type { DiffEntry } from '../git/snapshot.ts';
import type { TurnFile } from './record.ts';

export type Window = { t0: number; t1: number };

export type Evidence = {
  /** worktree-relative path → agent | bash | subagent:<type> */
  direct: Map<string, Set<string>>;
  /** this session's main-thread Bash windows */
  bash: Window[];
  subagents: (Window & { type: string })[];
  /** other sessions active in the same worktree during the turn */
  others: { session: string; files: Set<string>; bash: Window[] }[];
  /** mtime (ms) of a worktree-relative path, null when it is gone */
  mtime: (rel: string) => number | null;
  /** clock slack for the mtime windows */
  slackMs?: number;
};

const RANK = (b: string): number => (b === 'agent' ? 0 : b === 'bash' ? 1 : b.startsWith('subagent:') ? 2 : b.startsWith('session:') ? 3 : b === 'user' ? 4 : 5);

export function attribute(diff: DiffEntry[], ev: Evidence): TurnFile[] {
  const slack = ev.slackMs ?? 1000;
  return diff.map((d) => {
    const by = new Set<string>();
    for (const p of d.from ? [d.path, d.from] : [d.path]) {
      for (const b of ev.direct.get(p) ?? []) by.add(b);
      for (const o of ev.others) if (o.files.has(p)) by.add(`session:${o.session}`);
    }
    if (!by.size) {
      const m = ev.mtime(d.path);
      if (m !== null) {
        const inside = (w: Window): boolean => m >= w.t0 - slack && m <= w.t1 + slack;
        if (ev.bash.some(inside)) by.add('bash');
        for (const s of ev.subagents) if (inside(s)) by.add(`subagent:${s.type}`);
        for (const o of ev.others) if (o.bash.some(inside)) by.add(`session:${o.session}`);
      }
    }
    if (!by.size) by.add('unknown');
    const f: TurnFile = { path: d.path, status: d.status, add: d.add, del: d.del, by: [...by].sort((a, b) => RANK(a) - RANK(b) || (a < b ? -1 : 1)) };
    if (d.from) f.from = d.from;
    if (d.binary) f.binary = true;
    return f;
  });
}

const real = new Map<string, string>();

/** realpath of the deepest existing ancestor plus the rest (/var and /private/var compare equal). */
export function canonPath(p: string): string {
  const abs = path.resolve(p);
  let head = abs;
  const tail: string[] = [];
  for (;;) {
    const hit = real.get(head);
    if (hit) return path.join(hit, ...tail);
    try {
      const r = fs.realpathSync(head);
      if (real.size > 2000) real.clear();
      if (tail.length) real.set(head, r); // cache folders, not the leaf (it may be replaced)
      return path.join(r, ...tail);
    } catch {
      const up = path.dirname(head);
      if (up === head) return abs;
      tail.unshift(path.basename(head));
      head = up;
    }
  }
}

/** A path relative to the worktree with `/` separators, or null when it lies outside. */
export function relTo(worktree: string, p: string): string | null {
  if (!p) return null;
  const ok = (r: string): boolean => !!r && !r.startsWith('..') && !path.isAbsolute(r);
  let r = path.relative(worktree, p);
  if (!ok(r)) r = path.relative(canonPath(worktree), canonPath(p));
  return ok(r) ? r.split(path.sep).join('/') : null;
}
