// `snowy review cross --turn <session>:<n>`: the diff of one agent turn, from Slice 5's turn
// record and its hidden refs (refs/snowy/t/…), for the cross-model reviewer. Read-only git only.
import fs from 'node:fs';
import type { Paths } from '../core/paths.ts';
import { session8 } from '../git/snapshot.ts';
import { listRecords } from '../turns/record.ts';
import type { TurnRecord } from '../turns/record.ts';
import type { Base } from './git.ts';
import { git } from './git.ts';
import type { TurnTarget } from './cross.ts';

export const TURN_USAGE = '--turn needs <session>:<n>: a session id (or its first characters, or the 8 that `snowy turns list` shows) and a turn number';

/** The record of session `s` (full id, prefix, or session8) turn `n`. Throws when none or several match. */
export function findTurn(paths: Paths, spec: string): TurnRecord {
  const m = /^([^:\s]+):(\d+)$/.exec(spec);
  if (!m) throw Object.assign(new Error(TURN_USAGE), { usage: true });
  const [, s, n] = m;
  const hits = listRecords(paths).filter((f) => f.rec.turn === Number(n) && (f.rec.session === s || f.rec.session.startsWith(s) || session8(f.rec.session) === s));
  if (!hits.length) throw new Error(`no turn record for ${spec}: snowy keeps records only for turns that changed files (see \`snowy turns list\`)`);
  if (hits.length > 1) throw new Error(`${spec} matches ${hits.length} turns; give more of the session id`);
  return hits[0].rec;
}

/** The turn's repo, a Base for the notes and the prompt (ref = the turn, commit = its start snapshot), and its diff. */
export function turnTarget(rec: TurnRecord): { dir: string; base: Base; target: TurnTarget; label: string } {
  const dir = [rec.repo.worktree, rec.repo.root].find((d) => fs.existsSync(d));
  if (!dir) throw new Error(`the repo of this turn is gone (${rec.repo.worktree})`);
  for (const c of [rec.start, rec.stop]) {
    if (git(dir, ['cat-file', '-e', `${c}^{commit}`], { allowFail: true }) === null) throw new Error(`the turn's snapshot ${c.slice(0, 7)} is gone (removed by \`snowy gc\`?)`);
  }
  const diff = git(dir, ['diff', '--no-color', '--no-ext-diff', '--find-renames', rec.start, rec.stop, '--']) ?? '';
  let lines = 0;
  for (const l of (git(dir, ['diff', '--numstat', '--find-renames', rec.start, rec.stop, '--']) ?? '').split('\n')) {
    const m = /^(\d+|-)\t(\d+|-)\t/.exec(l);
    if (m) lines += (m[1] === '-' ? 0 : Number(m[1])) + (m[2] === '-' ? 0 : Number(m[2]));
  }
  const label = `${rec.agent} ${session8(rec.session)}#${rec.turn}`;
  return { dir, base: { ref: `turn ${label}`, commit: rec.start, how: "the turn's start snapshot" }, target: { diff, lines }, label };
}
