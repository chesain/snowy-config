// `snowy stats [--json] [--days N] [--recalibrate [--apply] [--dry-run]]`: usage across both agents,
// in aggregate only. Reads Claude transcripts (and the first word of slash-command entries in
// ~/.claude/history.jsonl), Codex rollouts, snowy's event log and the TASKS.md of snowy plans; writes nothing, except `--recalibrate --apply`, which changes the pace
// thresholds in pipeline.json through the journal.
// No cost: snowy has no price list it can cite with a date, so it shows tokens only.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { otherCodexHomes } from '../core/paths.ts';
import { percentile } from '../core/stats.ts';
import type { Ctx } from '../safety/ops.ts';
import { logLatency } from '../pipeline/doctor.ts';
import { loadRouting } from '../plugin/gen.ts';
import { readRepos } from '../turns/record.ts';
import { readTurnsConfig } from '../turns/config.ts';
import type { Threshold } from '../turns/config.ts';
import type { AgentStats, Counts, TurnSize, Window } from './common.ts';
import { OTHER } from './common.ts';
import { historyCommands, scanClaude } from './claude.ts';
import { scanCodex } from './codex.ts';
import { calibrate } from './calibration.ts';
import { FEATURE, applyThresholds, propose } from './recalibrate.ts';

const CODE_REPO = fileURLToPath(new URL('../..', import.meta.url));
const DAY = 86_400_000;
export const NO_COST = 'no cost shown: snowy has no price list it can cite with a date, so it reports tokens only';

type P = { p50: number; p75: number; p90: number; p95: number; max: number } | null;
export type Dist = { turns: number; zeroFiles: number; changing: number; gitSync: number; files: P; lines: P };

function dist(turns: TurnSize[]): Dist {
  const used = turns.filter((t) => t.files > 0 && !t.gitSync);
  const p = (xs: number[]): P => {
    const s = [...xs].sort((a, b) => a - b);
    return s.length ? { p50: percentile(s, 0.5)!, p75: percentile(s, 0.75)!, p90: percentile(s, 0.9)!, p95: percentile(s, 0.95)!, max: s[s.length - 1] } : null;
  };
  return { turns: turns.length, zeroFiles: turns.filter((t) => t.files === 0).length, changing: used.length, gitSync: turns.filter((t) => t.files > 0 && t.gitSync).length, files: p(used.map((t) => t.files)), lines: p(used.map((t) => t.lines)) };
}

const int = (n: number): string => Math.round(n).toLocaleString('en-US');
const tok = (n: number): string => (n >= 1e9 ? `${(n / 1e9).toFixed(1)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e4 ? `${Math.round(n / 1e3)}k` : int(n));
const day = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const top = (c: Counts, n = 10): string => {
  const e = Object.entries(c).sort((a, b) => b[1] - a[1] || Number(a[0] === OTHER) - Number(b[0] === OTHER) || a[0].localeCompare(b[0]));
  return e.length ? e.slice(0, n).map(([k, v]) => `${k} ${int(v)}`).join(' · ') + (e.length > n ? ` · ${e.length - n} more` : '') : 'none';
};
const pl = (p: P, unit: string): string => (p ? `${unit} p50 ${int(p.p50)} · p75 ${int(p.p75)} · p90 ${int(p.p90)} · p95 ${int(p.p95)} · max ${int(p.max)}` : `${unit}: none`);
const th = (t: Threshold): string => `${t.files} files or ${int(t.lines)} lines`;

function distLine(name: string, d: Dist): string {
  if (!d.turns) return `  ${name}: no turns`;
  const zero = Math.round((d.zeroFiles / d.turns) * 100);
  return `  ${name}: ${int(d.turns)} turns, ${zero}% changed no files, ${int(d.gitSync)} git syncs left out; ${int(d.changing)} changing turns: ${pl(d.files, 'files')}; ${pl(d.lines, 'lines')}`;
}

export type StatsArgs = { json: boolean; days: number | undefined; recalibrate: boolean; apply: boolean; dryRun: boolean; cwd: string; now: Date };

export async function statsCommand(ctx: Ctx, a: StatsArgs): Promise<number> {
  const { paths, o } = ctx;
  const days = a.days ?? (a.recalibrate ? 90 : 30);
  const w: Window = { from: a.now.getTime() - days * DAY, to: a.now.getTime() };
  const claude = scanClaude(paths.claudeProjects, w);
  const typed = historyCommands(path.join(paths.claudeDir, 'history.jsonl'), w);
  if (typed) claude.stats.commands = typed;
  const commandsFrom = typed ? 'history.jsonl' : 'transcripts';
  const codex = scanCodex([paths.codexDir, ...otherCodexHomes(paths)].map((d) => path.join(d, 'sessions')), w);
  const window = { days, from: new Date(w.from).toISOString(), to: new Date(w.to).toISOString() };

  if (a.recalibrate) {
    const p = propose([...claude.turns, ...codex.turns], readTurnsConfig(paths).thresholds);
    let applied: string | null = null;
    if (!a.json) {
      o.out(`snowy stats --recalibrate: last ${days} days (${day(w.from)} → ${day(w.to)}), ${int(p.changing)} turns that changed files (${int(p.gitSync)} git syncs left out)`);
      if (p.files && p.lines) {
        o.out(`  files per turn: p80 ${int(p.files.p80)} · p90 ${int(p.files.p90)} · p95 ${int(p.files.p95)} · max ${int(p.files.max)}`);
        o.out(`  lines per turn: p80 ${int(p.lines.p80)} · p90 ${int(p.lines.p90)} · p95 ${int(p.lines.p95)} · max ${int(p.lines.max)}`);
      }
      for (const k of ['notice', 'warn', 'gate'] as const) o.out(`  ${k.padEnd(6)} now ${p.proposed ? `${th(p.current[k]).padEnd(28)} proposed ${th(p.proposed[k])}` : th(p.current[k])}`);
      if (p.why) o.out(`  no proposal: ${p.why}`);
    }
    if (a.apply) {
      if (!p.proposed) {
        o.err(`snowy: nothing to apply: ${p.why}`);
        return 1;
      }
      applied = applyThresholds({ ...ctx, o: a.json ? { ...o, out: (s) => o.err(s) } : o }, p.proposed, a.dryRun);
      if (applied && !a.json) o.out(`${FEATURE}: undo with \`snowy backup restore ${applied}\``);
    } else if (p.proposed && !a.json) o.out('  nothing written; add --apply to write these to pipeline.json (journaled)');
    if (a.json) o.out(JSON.stringify({ v: 1, window, ...p, applied, dryRun: a.apply && a.dryRun }, null, 2));
    return 0;
  }

  const dirs = new Set<string>([a.cwd, ...claude.cwds, ...codex.cwds]);
  for (const r of Object.values(readRepos(paths))) for (const d of [r.root, ...r.worktrees]) dirs.add(d);
  const routing = calibrate(dirs, loadRouting(CODE_REPO), w);
  const hookDays = Math.min(days, 30); // the event log keeps 30 days
  const hooks = logLatency(paths, hookDays, a.now);
  const sizes = { claude: dist(claude.turns), codex: dist(codex.turns), all: dist([...claude.turns, ...codex.turns]) };
  const agents: Record<'claude' | 'codex', AgentStats> = { claude: claude.stats, codex: codex.stats };
  if (a.json) {
    o.out(JSON.stringify({ v: 1, window, agents, commandsFrom, turnSizes: sizes, hooks, routing, cost: { shown: false, why: NO_COST } }, null, 2));
    return 0;
  }
  o.out(`snowy stats: last ${days} days (${day(w.from)} → ${day(w.to)}), aggregate counts only`);
  const rows: [string, (s: AgentStats) => number][] = [['sessions', (s) => s.sessions], ['turns', (s) => s.turns], ['tool calls', (s) => s.toolCalls], ['transcripts read', (s) => s.files]];
  o.out(`  ${''.padEnd(18)}${'claude'.padStart(10)}${'codex'.padStart(10)}`);
  for (const [n, f] of rows) o.out(`  ${n.padEnd(18)}${int(f(agents.claude)).padStart(10)}${int(f(agents.codex)).padStart(10)}`);
  o.out(`Models and tokens (${NO_COST})`);
  const models = (['claude', 'codex'] as const).flatMap((ag) => Object.entries(agents[ag].models).map(([m, u]) => ({ ag, m, u })));
  if (!models.length) o.out('  none');
  for (const { ag, m, u } of models.sort((x, y) => y.u.messages - x.u.messages)) {
    o.out(`  ${ag.padEnd(7)} ${m.padEnd(26)} ${int(u.messages).padStart(7)} responses  in ${tok(u.input)} · out ${tok(u.output)} · cache read ${tok(u.cacheRead)} · cache write ${tok(u.cacheWrite)}`);
  }
  for (const ag of ['claude', 'codex'] as const) {
    const s = agents[ag];
    o.out(`${ag}: tools ${top(s.tools)}`);
    o.out(`${ag}: skills ${top(s.skills)}${ag === 'claude' ? ` | slash commands (${commandsFrom}) ${top(s.commands)}` : ''}`);
    o.out(`${ag}: subagents ${top(s.subagents)}`);
  }
  o.out('Turn sizes (files and lines each turn changed; git pulls and merges left out of the percentiles)');
  o.out(distLine('claude', sizes.claude));
  o.out(distLine('codex', sizes.codex));
  o.out(distLine('both', sizes.all));
  const lat = (l: { n: number; p50: number | null; p95: number | null }): string => (l.n ? `p50 ${l.p50} ms · p95 ${l.p95} ms (n=${int(l.n)})` : 'no events');
  o.out(`Hook latency (snowy's event log, last ${hookDays} days, ${hooks.files} log files): client ${lat(hooks.client)}; http ${lat(hooks.http)}`);
  o.out(`Routing calibration (${routing.plans} plans with TASKS.md in ${routing.repos} repos, ${routing.tasks} tasks)`);
  if (!routing.byDifficulty.length) o.out('  no task passed inside the window');
  for (const d of routing.byDifficulty) {
    const needed = Object.entries(d.needed).map(([k, v]) => `${k}: ${v}`).join(', ');
    o.out(`  assigned ${d.difficulty}: ${d.passed} passed, ${d.firstTry} first time, ${d.escalated} needed more, mean ${d.meanAttempts} attempts; needed difficulty ${needed}`);
  }
  for (const s of routing.suggestions) o.out(`  suggestion: ${s}`);
  return 0;
}
