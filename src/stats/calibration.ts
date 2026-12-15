// Routing calibration (docs/07 §Routing, "Calibrate"): assigned versus needed difficulty, from
// the TASKS.md files of snowy plans in the user's repos (.snowy/plans/*/TASKS.md).
//   Assigned: the task header, "### T3 · <title>   wave 2 · difficulty 4 · claude sonnet/xhigh".
//   Needed:   the routing row the task passed at, from its history line
//             "- <date> pass at <model>/<effort> after <n> attempts": the lowest difficulty whose
//             model and effort are at least that high on the ladders in shared/routing.json.
// Repos come from snowy's list of snapshotted repos, the working folders of recent sessions and
// the current folder. Only counts leave this module: no title, path or plan name.
import fs from 'node:fs';
import path from 'node:path';
import type { Agent, Routing } from '../plugin/gen.ts';
import { CODEX_SLUG } from '../plugin/gen.ts';

export type Task = { assigned: number; agent: Agent | null; done: boolean; pass: { date: string; model: string; effort: string; attempts: number; needed: number | null } | null };

export type Calibration = {
  repos: number;
  plans: number;
  tasks: number;
  /** per assigned difficulty, tasks that passed inside the window */
  byDifficulty: { difficulty: number; passed: number; firstTry: number; escalated: number; meanAttempts: number | null; needed: Record<string, number> }[];
  /** "difficulty 3 passed first time 3 times in a row" lines */
  suggestions: string[];
};

const HEAD = /^###\s+T\d+\b.*?\bdifficulty\s+([1-5])\b(?:\s*·\s*(?:(claude|codex)\s+)?([\w.-]+)\/(\w+))?/;
const PASS = /^\s*-\s+(\d{4}-\d{2}-\d{2})\b.*?\bpass(?:ed)? at\s+([\w.-]+)\/(\w+)(?:.*?\bafter\s+(\d+)\s+attempts?)?/i;
const STATUS = /^Status:\s*([\w-]+)/;

/** The agent a model name belongs to: a Claude alias or a Codex family or slug. */
function agentOf(r: Routing, model: string): Agent | null {
  if (r.models.claude.includes(model) || /^claude-/.test(model)) return 'claude';
  if (r.models.codex.includes(model) || CODEX_SLUG.test(model)) return 'codex';
  return null;
}

/** The lowest difficulty whose row is at least `model`/`effort` on the agent's ladders; null when the names are unknown. */
export function neededDifficulty(r: Routing, agent: Agent, model: string, effort: string): number | null {
  const tier = agent === 'codex' ? (CODEX_SLUG.exec(model)?.[2] ?? model) : (/^claude-([a-z]+)-/.exec(model)?.[1] ?? model);
  const mi = r.models[agent].indexOf(tier);
  const ei = r.efforts[agent].indexOf(effort);
  if (mi < 0 || ei < 0) return null;
  const rank = (m: string, e: string): number => r.models[agent].indexOf(m) * 100 + r.efforts[agent].indexOf(e);
  const want = mi * 100 + ei;
  const rows = [...r.levels].sort((a, b) => a.difficulty - b.difficulty);
  return rows.find((l) => rank(l[agent].model, l[agent].effort) >= want)?.difficulty ?? 5;
}

export function parseTasks(text: string, r: Routing): Task[] {
  const out: Task[] = [];
  let cur: Task | null = null;
  for (const line of text.split('\n')) {
    const h = HEAD.exec(line);
    if (h) {
      const agent = (h[2] as Agent | undefined) ?? (h[3] ? agentOf(r, h[3]) : null);
      out.push((cur = { assigned: Number(h[1]), agent, done: false, pass: null }));
      continue;
    }
    if (/^#{1,3}\s/.test(line)) cur = null;
    if (!cur) continue;
    const s = STATUS.exec(line);
    if (s) cur.done = s[1] === 'done';
    const p = PASS.exec(line);
    if (p) {
      const agent = cur.agent ?? agentOf(r, p[2]);
      cur.pass = { date: p[1], model: p[2], effort: p[3], attempts: p[4] ? Number(p[4]) : 1, needed: agent ? neededDifficulty(r, agent, p[2], p[3]) : null };
    }
  }
  return out;
}

/** The git work tree a folder is in (a .git folder or file), found without running git. */
function workTree(dir: string): string | null {
  for (let d = path.resolve(dir); ; d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, '.git'))) return d;
    if (path.dirname(d) === d) return null;
  }
}

export function calibrate(dirs: Iterable<string>, r: Routing, w: { from: number; to: number }): Calibration {
  const trees = new Set<string>();
  for (const d of dirs) {
    const t = workTree(d);
    if (t) trees.add(t);
  }
  let repos = 0;
  let plans = 0;
  const tasks: Task[] = [];
  for (const t of trees) {
    const dir = path.join(t, '.snowy', 'plans');
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    let found = 0;
    for (const n of names) {
      let text: string;
      try {
        text = fs.readFileSync(path.join(dir, n, 'TASKS.md'), 'utf8');
      } catch {
        continue;
      }
      found++;
      tasks.push(...parseTasks(text, r));
    }
    if (found) repos++;
    plans += found;
  }
  const inside = (d: string): boolean => {
    const ms = Date.parse(`${d}T12:00:00Z`);
    return ms >= w.from - 86_400_000 && ms <= w.to + 86_400_000;
  };
  const passed = tasks.filter((t) => t.pass && inside(t.pass.date));
  const byDifficulty: Calibration['byDifficulty'] = [];
  const suggestions: string[] = [];
  for (let d = 5; d >= 1; d--) {
    const list = passed.filter((t) => t.assigned === d).sort((a, b) => (a.pass!.date < b.pass!.date ? -1 : a.pass!.date > b.pass!.date ? 1 : 0));
    if (!list.length) continue;
    // A pass on a former planning-tier model says nothing about today's workers.
    const firstTry = (t: Task): boolean => t.pass!.attempts === 1 && t.pass!.needed !== null && t.pass!.needed <= d;
    const needed: Record<string, number> = {};
    for (const t of list) needed[String(t.pass!.needed ?? '?')] = (needed[String(t.pass!.needed ?? '?')] ?? 0) + 1;
    byDifficulty.push({
      difficulty: d,
      passed: list.length,
      firstTry: list.filter(firstTry).length,
      escalated: list.filter((t) => (t.pass!.needed ?? d) > d).length,
      meanAttempts: Math.round((list.reduce((n, t) => n + t.pass!.attempts, 0) / list.length) * 10) / 10,
      needed,
    });
    let streak = 0;
    for (let i = list.length - 1; i >= 0 && firstTry(list[i]); i--) streak++;
    if (d > 1 && streak >= 3) suggestions.push(`difficulty ${d}: the last ${streak} tasks passed first time; /snowy:tasks can suggest difficulty ${d - 1} for similar tasks`);
  }
  return { repos, plans, tasks: tasks.length, byDifficulty, suggestions };
}
