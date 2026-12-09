// `snowy plans init|list|current`: the hidden plan folders the /snowy:* skills use
// (docs/07 §Where plans live). Everything here stays inside the user's repository:
// .snowy/plans/ and one line in .git/info/exclude, never a tracked file.
import fs from 'node:fs';
import path from 'node:path';
import type { Output } from '../core/redact.ts';
import { currentBranch, EXCLUDE_LINE, excludes, findRepo } from './git.ts';
import type { Repo } from './git.ts';

export type PlanStatus = 'draft' | 'approved' | 'in-progress' | 'done';
export type PlanState = {
  version: 1;
  slug: string;
  title: string;
  status: PlanStatus;
  branch: string | null;
  base: string | null;
  phase: string;
  created: string;
  updated: string;
  tasks: { total: number; done: number };
  review: { gate: 'pass' | 'blocked' | null; at: string | null };
  uat: { pass: number; fail: number; skip: number; at: string | null };
  pr: string | null;
};

export type PlanRow = { slug: string; title: string; status: string; branch: string | null; updated: string | null; dir: string; source: 'state.json' | 'INDEX.md' };

type Ctx = { o: Output; cwd: string; now: Date; json: boolean; dryRun: boolean };

export const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;
const STATUSES = ['draft', 'approved', 'in-progress', 'done'];

function repoOrFail(ctx: Ctx): Repo | null {
  const repo = findRepo(ctx.cwd);
  if (!repo) ctx.o.err(`snowy: ${ctx.cwd} is not inside a git repository; plans live in <repo>/.snowy/plans`);
  return repo;
}

const plansDir = (repo: Repo): string => path.join(repo.top, '.snowy', 'plans');

/** The default branch named by refs/remotes/origin/HEAD, if git recorded one. */
function defaultBranch(repo: Repo): string | null {
  try {
    const m = /^ref:\s*refs\/remotes\/origin\/(.+)$/.exec(fs.readFileSync(path.join(repo.commonDir, 'refs', 'remotes', 'origin', 'HEAD'), 'utf8').trim());
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

export function newState(slug: string, title: string, branch: string | null, base: string | null, now: Date): PlanState {
  const t = now.toISOString();
  return { version: 1, slug, title, status: 'draft', branch, base, phase: 'plan', created: t, updated: t, tasks: { total: 0, done: 0 }, review: { gate: null, at: null }, uat: { pass: 0, fail: 0, skip: 0, at: null }, pr: null };
}

// ---------- reading ----------

function readStates(dir: string, warn: (s: string) => void): PlanRow[] {
  let names: string[];
  try {
    names = fs.readdirSync(dir).sort();
  } catch {
    return [];
  }
  const rows: PlanRow[] = [];
  for (const n of names) {
    const file = path.join(dir, n, 'state.json');
    if (!fs.existsSync(file)) continue;
    try {
      const s = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!s || typeof s !== 'object' || Array.isArray(s)) throw new Error('not an object');
      rows.push({
        slug: typeof s.slug === 'string' ? s.slug : n,
        title: typeof s.title === 'string' ? s.title : n,
        status: STATUSES.includes(s.status) ? s.status : String(s.status ?? 'unknown'),
        branch: typeof s.branch === 'string' ? s.branch : null,
        updated: typeof s.updated === 'string' ? s.updated : null,
        dir: path.join(dir, n),
        source: 'state.json',
      });
    } catch (e: any) {
      warn(`warning: ${path.join('.snowy', 'plans', n, 'state.json')} is not valid JSON (${e.message}); skipped`);
    }
  }
  return rows;
}

const INDEX_ROW = /^\|\s*\[([^\]]+)\]\(([^)]+)\/PLAN\.md\)\s*\|(.*)\|\s*$/;

/** Rows of INDEX.md, for plans whose folder has no state.json. */
function readIndex(dir: string): PlanRow[] {
  let text: string;
  try {
    text = fs.readFileSync(path.join(dir, 'INDEX.md'), 'utf8');
  } catch {
    return [];
  }
  const rows: PlanRow[] = [];
  for (const line of text.split('\n')) {
    const m = INDEX_ROW.exec(line);
    if (!m) continue;
    const cells = m[3].split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
    const [title, status, branch, updated] = cells;
    rows.push({ slug: m[1], title: title ?? m[1], status: status ?? 'unknown', branch: branch && branch !== '-' ? branch : null, updated: updated && updated !== '-' ? updated : null, dir: path.join(dir, m[2]), source: 'INDEX.md' });
  }
  return rows;
}

export function listPlans(repo: Repo, warn: (s: string) => void = () => {}): PlanRow[] {
  const dir = plansDir(repo);
  const rows = readStates(dir, warn);
  const have = new Set(rows.map((r) => r.slug));
  for (const r of readIndex(dir)) if (!have.has(r.slug)) rows.push(r);
  return rows.sort((a, b) => (b.updated ?? '').localeCompare(a.updated ?? '') || a.slug.localeCompare(b.slug));
}

export function renderIndex(rows: PlanRow[]): string {
  const cell = (s: string | null): string => (s ? s.replace(/\|/g, '\\|').replace(/\n/g, ' ') : '-');
  const lines = [
    '# snowy plans',
    '',
    '<!-- Written by `snowy plans init` from each plan\'s state.json; edit state.json, then run it again. -->',
    '',
    '| Plan | Title | Status | Branch | Updated |',
    '|---|---|---|---|---|',
    ...rows.filter((r) => r.source === 'state.json').map((r) => `| [${r.slug}](${r.slug}/PLAN.md) | ${cell(r.title)} | ${cell(r.status)} | ${cell(r.branch)} | ${cell(r.updated ? r.updated.slice(0, 10) : null)} |`),
  ];
  return lines.join('\n') + '\n';
}

// ---------- commands ----------

export function plansInit(ctx: Ctx, slug: string | undefined, title: string | undefined): number {
  const { o } = ctx;
  if (slug !== undefined && !SLUG.test(slug)) {
    o.err(`snowy: plan slug "${slug}" must be lowercase letters, digits and dashes (at most 64), starting with a letter or digit`);
    return 2;
  }
  const repo = repoOrFail(ctx);
  if (!repo) return 1;
  const dir = plansDir(repo);
  const rel = (p: string): string => path.relative(repo.top, p) || '.';
  const actions: string[] = [];
  const would = ctx.dryRun ? 'would ' : '';

  if (fs.existsSync(dir)) actions.push(`${rel(dir)}/ exists`);
  else {
    actions.push(`${would}create ${rel(dir)}/`);
    if (!ctx.dryRun) fs.mkdirSync(dir, { recursive: true });
  }

  const exclude = path.join(repo.commonDir, 'info', 'exclude');
  let text = '';
  try {
    text = fs.readFileSync(exclude, 'utf8');
  } catch (e: any) {
    if (e.code !== 'ENOENT') throw e;
  }
  const exName = path.relative(repo.top, exclude).startsWith('..') ? exclude : rel(exclude);
  if (excludes(text)) actions.push(`${exName} already excludes .snowy/`);
  else {
    actions.push(`${would}add "${EXCLUDE_LINE}" to ${exName}`);
    if (!ctx.dryRun) {
      fs.mkdirSync(path.dirname(exclude), { recursive: true });
      fs.writeFileSync(exclude, text + (text && !text.endsWith('\n') ? '\n' : '') + EXCLUDE_LINE + '\n');
    }
  }

  let state: PlanState | null = null;
  if (slug !== undefined) {
    const file = path.join(dir, slug, 'state.json');
    if (fs.existsSync(file)) actions.push(`plan ${slug} exists (${rel(file)} left as is)`);
    else {
      state = newState(slug, title ?? slug, currentBranch(repo), defaultBranch(repo), ctx.now);
      actions.push(`${would}create ${rel(file)} (draft, branch ${state.branch ?? 'detached HEAD'})`);
      if (!ctx.dryRun) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify(state, null, 2) + '\n');
      }
    }
  }

  const index = path.join(dir, 'INDEX.md');
  const rows = listPlans(repo, (s) => o.err(s));
  if (state && ctx.dryRun) rows.push({ slug: state.slug, title: state.title, status: state.status, branch: state.branch, updated: state.updated, dir: path.join(dir, state.slug), source: 'state.json' });
  const next = renderIndex(rows);
  let cur: string | null = null;
  try {
    cur = fs.readFileSync(index, 'utf8');
  } catch {
    /* new */
  }
  if (cur === next) actions.push(`${rel(index)} is current`);
  else {
    actions.push(`${would}${cur === null ? 'write' : 'refresh'} ${rel(index)} (${rows.filter((r) => r.source === 'state.json').length} plans)`);
    if (!ctx.dryRun) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(index, next);
    }
  }

  if (ctx.json) o.out(JSON.stringify({ repo: repo.top, plans: dir, exclude, dryRun: ctx.dryRun, actions, plan: state }, null, 2));
  else for (const a of actions) o.out(`plans: ${a}`);
  return 0;
}

export function plansList(ctx: Ctx): number {
  const repo = repoOrFail(ctx);
  if (!repo) return 1;
  const rows = listPlans(repo, (s) => ctx.o.err(s));
  if (ctx.json) {
    ctx.o.out(JSON.stringify(rows, null, 2));
    return 0;
  }
  if (!rows.length) {
    ctx.o.out(`no plans in ${path.join(repo.top, '.snowy', 'plans')}`);
    return 0;
  }
  const w = Math.max(...rows.map((r) => r.slug.length));
  for (const r of rows) ctx.o.out(`${r.slug.padEnd(w)}  ${r.status.padEnd(11)}  ${(r.branch ?? '-').padEnd(20)}  ${r.updated ? r.updated.slice(0, 10) : '-'}  ${r.title}`);
  return 0;
}

export function plansCurrent(ctx: Ctx): number {
  const repo = repoOrFail(ctx);
  if (!repo) return 1;
  const branch = currentBranch(repo);
  if (!branch) {
    ctx.o.err('snowy: HEAD is detached; a plan belongs to a branch');
    return 1;
  }
  const match = listPlans(repo, (s) => ctx.o.err(s)).filter((r) => r.branch === branch);
  if (!match.length) {
    ctx.o.err(`snowy: no plan for branch ${branch} (see \`snowy plans list\`)`);
    return 1;
  }
  const r = match[0];
  if (match.length > 1) ctx.o.err(`warning: ${match.length} plans name branch ${branch}; using the most recently updated, ${r.slug}`);
  if (ctx.json) {
    let state: unknown = null;
    try {
      state = JSON.parse(fs.readFileSync(path.join(r.dir, 'state.json'), 'utf8'));
    } catch {
      /* INDEX.md row only */
    }
    ctx.o.out(JSON.stringify({ ...r, state }, null, 2));
  } else ctx.o.out(`${r.slug}  ${r.status}  ${path.relative(ctx.cwd, r.dir) || '.'}  ${r.title}`);
  return 0;
}

export function plansCommand(o: Output, argv: { sub: string | undefined; rest: string[]; json: boolean; dryRun: boolean; title?: string }, cwd: string, now: Date): number {
  const ctx: Ctx = { o, cwd, now, json: argv.json, dryRun: argv.dryRun };
  if (argv.sub === 'init' && argv.rest.length <= 1) return plansInit(ctx, argv.rest[0], argv.title);
  if (argv.title !== undefined || argv.dryRun) {
    o.err('snowy: --title and --dry-run go with `snowy plans init`');
    return 2;
  }
  if (argv.sub === 'list' && !argv.rest.length) return plansList(ctx);
  if (argv.sub === 'current' && !argv.rest.length) return plansCurrent(ctx);
  o.err('snowy: usage: snowy plans init [<slug>] [--title T] [--dry-run] [--json] | snowy plans list [--json] | snowy plans current [--json]');
  return 2;
}
