// Retention for turn snapshots (docs/05 §Capture): a turn's refs and record go 30 days after
// the turn, or 7 days after it was marked reviewed. Refs with no record (a turn still open, or
// one whose daemon died) go when their commit is older than the 30 days. `--all` deletes every
// refs/snowy/* in every known repo and every record.
import fs from 'node:fs';
import path from 'node:path';
import type { Paths } from '../core/paths.ts';
import type { GitExec } from '../git/exec.ts';
import { REF_PREFIX, TURN_REF_PREFIX, listRefs, turnRef, updateRefs } from '../git/snapshot.ts';
import type { TurnsConfig } from './config.ts';
import { listRecords, readRepos, turnsDir } from './record.ts';
import type { TurnRecord } from './record.ts';

const DAY = 86_400_000;

export type GcRepo = { key: string; dir: string | null; refs: number; deleteRefs: string[]; note?: string };
export type GcPlan = { all: boolean; repos: GcRepo[]; records: string[]; keptRecords: number };

export function expired(r: TurnRecord, now: number, cfg: Pick<TurnsConfig, 'retentionDays' | 'reviewedRetentionDays'>): boolean {
  if (r.reviewed?.at && now - Date.parse(r.reviewed.at) > cfg.reviewedRetentionDays * DAY) return true;
  return now - Date.parse(r.ended) > cfg.retentionDays * DAY;
}

const refsOf = (r: TurnRecord): string[] => [r.refs?.start ?? turnRef(r.session, r.turn, 'start'), r.refs?.stop ?? turnRef(r.session, r.turn, 'stop')];

async function gitDirOk(git: GitExec, dir: string): Promise<boolean> {
  if (!fs.existsSync(dir)) return false;
  const r = await git(['rev-parse', '--git-dir'], { cwd: dir, timeoutMs: 5000 });
  return r.code === 0;
}

export async function planGc(paths: Paths, git: GitExec, now: number, cfg: Pick<TurnsConfig, 'retentionDays' | 'reviewedRetentionDays'>, all: boolean): Promise<GcPlan> {
  const recs = listRecords(paths);
  const known = new Map<string, Set<string>>();
  for (const [k, e] of Object.entries(readRepos(paths))) known.set(k, new Set([...e.worktrees, e.root]));
  for (const { rec } of recs) {
    const s = known.get(rec.repo.key) ?? new Set<string>();
    s.add(rec.repo.worktree);
    s.add(rec.repo.root);
    known.set(rec.repo.key, s);
  }
  const plan: GcPlan = { all, repos: [], records: [], keptRecords: 0 };
  for (const f of recs) {
    if (all || expired(f.rec, now, cfg)) plan.records.push(f.file);
    else plan.keptRecords++;
  }
  const going = new Set(plan.records);
  for (const [key, dirs] of known) {
    let dir: string | null = null;
    for (const d of dirs) if (await gitDirOk(git, d)) {
      dir = d;
      break;
    }
    if (!dir) {
      plan.repos.push({ key, dir: null, refs: 0, deleteRefs: [], note: 'repo not found; its records can still go' });
      continue;
    }
    const refs = await listRefs(git, dir, REF_PREFIX);
    const mine = recs.filter((f) => f.rec.repo.key === key);
    const live = new Set(mine.filter((f) => !going.has(f.file)).flatMap((f) => refsOf(f.rec)));
    const dead = new Set(mine.filter((f) => going.has(f.file)).flatMap((f) => refsOf(f.rec)));
    const del = refs
      .filter((r) => all || dead.has(r.ref) || (r.ref.startsWith(TURN_REF_PREFIX) && !live.has(r.ref) && now - r.time > cfg.retentionDays * DAY))
      .map((r) => r.ref);
    plan.repos.push({ key, dir, refs: refs.length, deleteRefs: del });
  }
  return plan;
}

export async function applyGc(paths: Paths, git: GitExec, plan: GcPlan): Promise<void> {
  for (const r of plan.repos) {
    if (!r.dir || !r.deleteRefs.length) continue;
    for (let i = 0; i < r.deleteRefs.length; i += 500) await updateRefs(git, r.dir, r.deleteRefs.slice(i, i + 500).map((ref) => ({ ref, delete: true as const })));
  }
  for (const f of plan.records) fs.rmSync(f, { force: true });
  // drop repo folders the records left empty
  try {
    for (const k of fs.readdirSync(turnsDir(paths))) {
      const d = path.join(turnsDir(paths), k);
      try {
        if (fs.statSync(d).isDirectory() && fs.readdirSync(d).length === 0) fs.rmdirSync(d);
      } catch {
        /* busy */
      }
    }
  } catch {
    /* no turns folder */
  }
}
