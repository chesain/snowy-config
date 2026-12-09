// The turns settings in snowy's config ($XDG_CONFIG_HOME/snowy/pipeline.json, key "turns").
// Every key is optional; the defaults are docs/05's pace-guard thresholds (from 382 real turns).
//   { "consumers": { "turns": true },
//     "turns": { "notice": { "files": 8, "lines": 400 }, "warn": { "files": 15, "lines": 1000 },
//                "gate": { "files": 25, "lines": 2500 } } }
// Also read (not written by `snowy switch turns on`): idle_minutes, budget_ms, barrier_ms,
// max_untracked_mb, retention_days, reviewed_retention_days.
import fs from 'node:fs';
import type { Paths } from '../core/paths.ts';

export type Level = 'quiet' | 'notice' | 'warn' | 'gate';
export type Threshold = { files: number; lines: number };
export type Thresholds = { notice: Threshold; warn: Threshold; gate: Threshold };

export type TurnsConfig = {
  thresholds: Thresholds;
  /** Claude has no interrupt event: an open turn with no event for this long closes as interrupted */
  idleMinutes: number;
  /** snapshot time budget; over it the turn is `partial` */
  budgetMs: number;
  /** longest a PreToolUse waits for its session's start snapshot */
  barrierMs: number;
  maxUntrackedBytes: number;
  retentionDays: number;
  reviewedRetentionDays: number;
};

export const DEFAULT_THRESHOLDS: Thresholds = {
  notice: { files: 8, lines: 400 },
  warn: { files: 15, lines: 1000 },
  gate: { files: 25, lines: 2500 },
};

export const DEFAULT_TURNS: TurnsConfig = {
  thresholds: DEFAULT_THRESHOLDS,
  idleMinutes: 10,
  budgetMs: 2000,
  barrierMs: 1900,
  maxUntrackedBytes: 10 * 1024 * 1024,
  retentionDays: 30,
  reviewedRetentionDays: 7,
};

const num = (v: unknown, min: number, max: number): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max ? v : null);

function threshold(v: any, d: Threshold): Threshold {
  return { files: num(v?.files, 1, 1e6) ?? d.files, lines: num(v?.lines, 1, 1e9) ?? d.lines };
}

/** The "turns" object in pipeline.json, merged over the defaults. Never throws. */
export function turnsConfigFrom(t: any): TurnsConfig {
  const d = DEFAULT_TURNS;
  if (!t || typeof t !== 'object') return { ...d, thresholds: { ...d.thresholds } };
  return {
    thresholds: { notice: threshold(t.notice, d.thresholds.notice), warn: threshold(t.warn, d.thresholds.warn), gate: threshold(t.gate, d.thresholds.gate) },
    idleMinutes: num(t.idle_minutes, 1, 24 * 60) ?? d.idleMinutes,
    budgetMs: num(t.budget_ms, 100, 60_000) ?? d.budgetMs,
    barrierMs: Math.min(num(t.barrier_ms, 0, 1900) ?? d.barrierMs, 1900),
    maxUntrackedBytes: (num(t.max_untracked_mb, 0, 1e6) ?? d.maxUntrackedBytes / 1048576) * 1048576,
    retentionDays: num(t.retention_days, 1, 3650) ?? d.retentionDays,
    reviewedRetentionDays: num(t.reviewed_retention_days, 0, 3650) ?? d.reviewedRetentionDays,
  };
}

export function readTurnsConfig(paths: Paths): TurnsConfig {
  try {
    return turnsConfigFrom(JSON.parse(fs.readFileSync(paths.pipelineConfig, 'utf8'))?.turns);
  } catch {
    return turnsConfigFrom(null);
  }
}

/** Pace level of a turn: files *or* changed lines (docs/05 §Pace guard). */
export function levelFor(files: number, lines: number, t: Thresholds): Level {
  const over = (x: Threshold): boolean => files >= x.files || lines >= x.lines;
  if (over(t.gate)) return 'gate';
  if (over(t.warn)) return 'warn';
  if (over(t.notice)) return 'notice';
  return 'quiet';
}
