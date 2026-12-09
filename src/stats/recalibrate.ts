// `snowy stats --recalibrate [--apply]`: new pace-guard thresholds (docs/05 §Pace guard) from
// the turn sizes of the window (default 90 days). Only turns that changed files count, and git
// pulls, merges and other HEAD moves stay out, as in docs/05. Per measure (files, lines):
//   notice: just above p80 · warn: just above p90 · gate: just above p95
// "Just above" is the next whole file, or the next round line count (steps of 10, 50, 100, 500),
// so a level flags at most that share of turns. Without --apply nothing is written; with it,
// turns.notice/warn/gate in pipeline.json change through the journal (backup first; undo with
// `snowy backup restore <id>` or `snowy uninstall`). The turns consumer re-reads the thresholds
// for every record, so no daemon restart is needed.
import fs from 'node:fs';
import path from 'node:path';
import { percentile } from '../core/stats.ts';
import { clone } from '../core/jsonfile.ts';
import { missingDirs, removeCreatedDirs } from '../core/journal.ts';
import { editSettings, registerUndo } from '../slice1/ops.ts';
import type { Ctx, Transform } from '../slice1/ops.ts';
import { readPipelineConfig } from '../daemon/config.ts';
import type { Threshold, Thresholds } from '../turns/config.ts';
import type { TurnSize } from './common.ts';

export const FEATURE = 'stats-recalibrate';
const PART = 'turns-thresholds';
/** Fewer changing turns than this give percentiles too noisy to act on. */
export const MIN_TURNS = 30;
const LEVELS = ['notice', 'warn', 'gate'] as const;
const AT = { notice: 0.8, warn: 0.9, gate: 0.95 } as const;

export type Pct = { p80: number; p90: number; p95: number; max: number };
export type Proposal = { changing: number; gitSync: number; files: Pct | null; lines: Pct | null; current: Thresholds; proposed: Thresholds | null; why: string | null };

const step = (v: number): number => (v < 100 ? 10 : v < 1000 ? 50 : v < 5000 ? 100 : 500);
/** The smallest round line count above v. */
const linesAbove = (v: number): number => {
  const s = step(v);
  const n = Math.ceil(v / s) * s;
  return n > v ? n : n + s;
};

function pct(sorted: number[]): Pct {
  return { p80: percentile(sorted, 0.8)!, p90: percentile(sorted, 0.9)!, p95: percentile(sorted, 0.95)!, max: sorted[sorted.length - 1] };
}

export function propose(turns: TurnSize[], current: Thresholds): Proposal {
  const gitSync = turns.filter((t) => t.files > 0 && t.gitSync).length;
  const used = turns.filter((t) => t.files > 0 && !t.gitSync);
  const base = { changing: used.length, gitSync, current };
  if (used.length < MIN_TURNS) return { ...base, files: null, lines: null, proposed: null, why: `only ${used.length} turns changed files in the window (git syncs left out); recalibrating needs at least ${MIN_TURNS}` };
  const files = used.map((t) => t.files).sort((a, b) => a - b);
  const lines = used.map((t) => t.lines).sort((a, b) => a - b);
  const out = {} as Thresholds;
  let prev: Threshold = { files: 1, lines: 40 };
  for (const k of LEVELS) {
    const f = Math.max(prev.files + 1, Math.floor(percentile(files, AT[k])!) + 1);
    const l = Math.max(linesAbove(prev.lines), linesAbove(percentile(lines, AT[k])!));
    out[k] = prev = { files: f, lines: l };
  }
  return { ...base, files: pct(files), lines: pct(lines), proposed: out, why: null };
}

type Prev = Partial<Record<(typeof LEVELS)[number], { value: unknown } | null>>;
type Change = { part: typeof PART; what: string; prev: Prev; wrote: Partial<Thresholds>; createdTurns: boolean; createdDirs?: string[] };

function transform(want: Thresholds, createdDirs: string[]): Transform {
  return (input) => {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('pipeline.json is not a JSON object; snowy will not touch it');
    const data = clone(input);
    let createdTurns = false;
    if (data.turns === undefined) {
      data.turns = {};
      createdTurns = true;
    } else if (!data.turns || typeof data.turns !== 'object' || Array.isArray(data.turns)) throw new Error('pipeline.json "turns" is not an object; snowy will not touch it');
    const prev: Prev = {};
    const wrote: Partial<Thresholds> = {};
    const summary: string[] = [];
    for (const k of LEVELS) {
      if (JSON.stringify(data.turns[k]) === JSON.stringify(want[k])) continue;
      prev[k] = Object.hasOwn(data.turns, k) ? { value: data.turns[k] } : null;
      data.turns[k] = wrote[k] = { ...want[k] };
      summary.push(`${FEATURE}: turns.${k} = ${want[k].files} files or ${want[k].lines} changed lines`);
    }
    if (!summary.length) return { data, changed: false, summary, details: {} };
    const c: Change = { part: PART, what: 'pace thresholds recalibrated', prev, wrote, createdTurns, ...(createdDirs.length ? { createdDirs } : {}) };
    return { data, changed: true, summary, details: c };
  };
}

registerUndo(PART, {
  json: (input, rec) => {
    const data = clone(input);
    const c = rec.details as Change;
    let restored = 0;
    let kept = 0;
    for (const k of LEVELS) {
      if (!c.wrote?.[k]) continue;
      if (data?.turns && JSON.stringify(data.turns[k]) === JSON.stringify(c.wrote[k])) {
        const p = c.prev?.[k];
        if (p) data.turns[k] = p.value;
        else delete data.turns[k];
        restored++;
      } else kept++;
    }
    if (c.createdTurns && data?.turns && !Object.keys(data.turns).length) delete data.turns;
    return { data, note: `restored ${restored} earlier thresholds${kept ? `, kept ${kept} you changed since` : ''}` };
  },
  afterRestore: (_ctx, rec, dryRun) => {
    if (!dryRun) removeCreatedDirs((rec.details as Change).createdDirs);
  },
});

/** Write the proposal into pipeline.json, journaled. Returns the journal id, or null when nothing changed (or a dry run). */
export function applyThresholds(ctx: Ctx, want: Thresholds, dryRun: boolean): string | null {
  const { paths } = ctx;
  const cfg = readPipelineConfig(paths);
  if (cfg.error) throw new Error(`${cfg.error}; fix it first`);
  const createdDirs = fs.existsSync(paths.pipelineConfig) ? [] : missingDirs(path.dirname(paths.pipelineConfig));
  return editSettings(ctx, FEATURE, transform(want, createdDirs), dryRun, paths.pipelineConfig)?.id ?? null;
}
