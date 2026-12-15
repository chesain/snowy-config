// `snowy route [claude|codex] [plan|1-5] [--model] [--json]`: today's model and effort for each
// execution difficulty, or the separate planning route in shared/routing.json.
//   Claude: the model is an alias, and Claude Code resolves it to the newest model of its family,
//     so it prints as it is.
//   Codex: there are no aliases, so each family resolves now, at the time of use, to the newest
//     `gpt-<version>-<family>` that `codex debug models` lists. That catalog is about 800 KB and
//     carries prompt templates: only `slug` and `visibility` are read from it, and nothing else is
//     printed or kept. When Codex can't answer, the family's last-known slug from routing.json
//     stands in, with one line on stderr.
// No cache: `codex debug models` answers in well under a second.
import { spawnSync } from 'node:child_process';
import type { Output } from '../core/redact.ts';
import { CODEX_SLUG, loadRouting } from './gen.ts';
import type { Agent, Routing } from './gen.ts';

/** Runs `codex <args>` and returns its exit status and stdout. Injected in tests, so they never run Codex. */
export type CodexRunner = (args: string[]) => { status: number | null; stdout: string; error?: Error };

/** The real runner: `codex` found on env's PATH; its stderr is dropped. */
export function codexRunner(env: NodeJS.ProcessEnv): CodexRunner {
  return (args) => {
    // the catalog is ~800 KB, close to spawnSync's 1 MiB default maxBuffer
    const r = spawnSync('codex', args, { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024, timeout: 30_000 });
    return { status: r.status, stdout: r.stdout ?? '', error: r.error };
  };
}

/** Compares dotted versions numerically: 6.10 > 6.2 > 6. */
export function compareVersions(a: string, b: string): number {
  const x = a.split('.').map(Number);
  const y = b.split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

/** The newest listed slug of each family in `codex debug models` output. Throws when it isn't the catalog. */
export function newestByFamily(catalog: string): Map<string, string> {
  const j = JSON.parse(catalog);
  const models: unknown = Array.isArray(j) ? j : j?.models;
  if (!Array.isArray(models)) throw new Error('no models array');
  const best = new Map<string, { slug: string; version: string }>();
  for (const m of models) {
    const slug = m?.slug;
    if (typeof slug !== 'string' || m?.visibility !== 'list') continue;
    const p = CODEX_SLUG.exec(slug);
    if (!p) continue;
    const cur = best.get(p[2]);
    if (!cur || compareVersions(p[1], cur.version) > 0) best.set(p[2], { slug, version: p[1] });
  }
  return new Map([...best].map(([family, v]) => [family, v.slug]));
}

export type Resolution = { slugs: Record<string, string>; lastKnown: string[]; note: string | null };

/** Today's slug for each of `families`; runs Codex once. `note` is the one stderr line, when a family fell back. */
export function resolveCodex(r: Routing, families: string[], run: CodexRunner): Resolution {
  let found = new Map<string, string>();
  let why: string | null = null;
  const res = run(['debug', 'models']);
  if (res.error) why = (res.error as NodeJS.ErrnoException).code === 'ENOENT' ? 'codex is not on PATH' : `codex debug models failed (${(res.error as NodeJS.ErrnoException).code ?? 'error'})`;
  else if (res.status !== 0) why = `codex debug models exited ${res.status ?? 'on a signal'}`;
  else {
    try {
      found = newestByFamily(res.stdout);
    } catch {
      // never echo the parser's message: it quotes the catalog, which holds prompt templates
      why = "codex debug models printed something that isn't its model catalog";
    }
  }
  const slugs: Record<string, string> = {};
  const lastKnown: string[] = [];
  for (const f of families) {
    const s = why ? undefined : found.get(f);
    if (s) slugs[f] = s;
    else {
      slugs[f] = r.lastKnown[f];
      lastKnown.push(f);
    }
  }
  if (!lastKnown.length) return { slugs, lastKnown, note: null };
  const used = lastKnown.map((f) => r.lastKnown[f]).join(', ');
  const reason = why ?? `Codex lists no ${lastKnown.map((f) => `gpt-<version>-${f}`).join(' or ')} model`;
  return { slugs, lastKnown, note: `snowy route: ${reason}; using the last-known ${used}` };
}

export type RouteRow = { agent: Agent; difficulty: number | null; label: string; tier: string; model: string; effort: string; source: 'alias' | 'codex' | 'last-known' };

const USAGE = 'usage: snowy route [claude|codex] [plan|1-5] [--model] [--json]';

export function routeCommand(o: Output, args: string[], opts: { json: boolean; model: boolean }, deps: { repoDir: string; codex: CodexRunner }): number {
  const usage = (msg: string): number => {
    o.err(`snowy: ${msg}`);
    o.err(USAGE);
    return 2;
  };
  const rest = [...args];
  let agents: Agent[] = ['claude', 'codex'];
  if (rest[0] === 'claude' || rest[0] === 'codex') agents = [rest.shift() as Agent];
  else if (rest[0] !== undefined && rest[0] !== 'plan' && !/^\d+$/.test(rest[0])) return usage(`unknown agent "${rest[0]}" (claude or codex)`);
  const selector = rest.shift();
  if (selector !== undefined && selector !== 'plan' && !/^[1-5]$/.test(selector)) return usage(`difficulty must be 1-5, not "${selector}"`);
  if (rest.length) return usage(`unexpected argument "${rest[0]}"`);
  if (opts.model && (agents.length !== 1 || selector === undefined)) return usage('--model needs an agent and a difficulty or plan, e.g. `snowy route codex 5 --model`');
  if (opts.model && opts.json) return usage('--model and --json do not go together');

  const r = loadRouting(deps.repoDir);
  const levels = selector === 'plan'
    ? [{ ...r.plan, difficulty: null, label: 'plan' }]
    : r.levels.filter((l) => selector === undefined || l.difficulty === Number(selector)).sort((x, y) => y.difficulty - x.difficulty);
  let codex: Resolution | null = null;
  if (agents.includes('codex')) {
    const families = [...new Set(levels.map((l) => l.codex.model))];
    codex = resolveCodex(r, families, deps.codex);
    if (codex.note) o.err(codex.note);
  }
  const rows: RouteRow[] = [];
  for (const a of agents) {
    for (const l of levels) {
      const tier = l[a].model;
      const model = a === 'claude' ? tier : codex!.slugs[tier];
      const source = a === 'claude' ? 'alias' : codex!.lastKnown.includes(tier) ? 'last-known' : 'codex';
      rows.push({ agent: a, difficulty: l.difficulty, label: l.label, tier, model, effort: l[a].effort, source });
    }
  }

  if (opts.model) o.out(rows[0].model);
  else if (opts.json) o.out(JSON.stringify(rows, null, 2));
  else {
    const table = [['agent', 'difficulty', 'model', 'effort', 'tier'], ...rows.map((x) => [x.agent, x.difficulty === null ? x.label : `${x.difficulty} ${x.label}`, x.model, x.effort, x.source === 'last-known' ? `${x.tier} (last known)` : x.tier])];
    const w = table[0].map((_, i) => Math.max(...table.map((row) => row[i].length)));
    for (const row of table) o.out(row.map((c, i) => (i === row.length - 1 ? c : c.padEnd(w[i]))).join('  '));
  }
  return 0;
}
