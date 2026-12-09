// Fakes for `snowy new`. Each answers like the real program, as checked read-only on 2026-12-09:
//   git 2.50.1, in a scratch repo: `rev-parse --show-toplevel` outside a repo exits 128 ("fatal: not a
//   git repository …"); `rev-parse --verify --quiet X^{commit}` exits 1 with no output for a missing
//   ref or an unborn HEAD; `show-ref --verify --quiet refs/heads/B` exits 0 or 1; `worktree add -b B P
//   BASE` prints "Preparing worktree (new branch 'B')" on stderr, makes P and its parents, works with a
//   dirty checkout, exits 255 "fatal: a branch named 'B' already exists" and 128 "fatal: 'P' already
//   exists". The parity test in new.test.ts runs one scenario through this fake and the real git.
//   herdr 0.9.5 (src/cli.rs print_response, src/app/agents.rs, `herdr api schema --json`): a command
//   prints {"id","result"} on stdout and exits 0, or {"id","error":{code,message}} on stderr and exits
//   1; worktree open answers result.type worktree_opened with root_pane.pane_id; agent start checks
//   the name ([a-z][a-z0-9_-]{0,31}, agent_name_taken when live), the pane (agent_pane_not_found).
import fs from 'node:fs';
import path from 'node:path';
import type { GitExec, GitResult } from '../src/git/exec.ts';
import type { HerdrRunner } from '../src/slice2/herdr.ts';

type Repo = { top: string; branches: Map<string, string>; worktrees: Map<string, string> };

/** An in-memory git: one repo at `top` with one commit on main (none when `empty`). */
export function fakeGit(top: string, opts: { empty?: boolean } = {}): GitExec & { calls: string[][]; repo: Repo } {
  const sha = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
  const repo: Repo = { top, branches: new Map(opts.empty ? [] : [['main', sha]]), worktrees: new Map([[top, 'main']]) };
  const calls: string[][] = [];
  const res = (code: number, stdout = '', stderr = ''): GitResult => ({ code, stdout: Buffer.from(stdout), stderr, ms: 1, timedOut: false });
  const inside = (cwd: string): string | null => [...repo.worktrees.keys()].find((w) => cwd === w || cwd.startsWith(w + '/')) ?? null;
  const resolve = (ref: string): string | null => {
    const r = ref.replace(/\^\{commit\}$/, '');
    if (r === 'HEAD') return repo.branches.get('main') ?? null;
    if (repo.branches.has(r)) return repo.branches.get(r)!;
    if (/^[0-9a-f]{7,40}$/.test(r) && sha.startsWith(r) && !opts.empty) return sha;
    return null;
  };
  const fn = (async (args: string[], o: { cwd: string }) => {
    calls.push(args);
    const wt = inside(o.cwd);
    if (!wt) return res(128, '', 'fatal: not a git repository (or any of the parent directories): .git');
    const [cmd, ...rest] = args;
    if (cmd === 'rev-parse' && rest.includes('--show-toplevel')) {
      const out = rest.filter((a) => a.startsWith('--show-toplevel') || a === '--git-common-dir').map((a) => (a === '--git-common-dir' ? path.join(top, '.git') : wt));
      return res(0, out.join('\n') + '\n');
    }
    if (cmd === 'rev-parse' && rest[0] === '--verify') {
      const r = resolve(rest[rest.length - 1]);
      return r ? res(0, r + '\n') : res(1);
    }
    if (cmd === 'show-ref') return res(repo.branches.has(rest[rest.length - 1].replace('refs/heads/', '')) ? 0 : 1);
    if (cmd === 'worktree' && rest[0] === 'add' && rest[1] === '-b') {
      const [, , branch, p, base] = rest;
      const start = resolve(base);
      if (!start) return res(128, '', `fatal: invalid reference: ${base}`);
      if (repo.branches.has(branch)) return res(255, '', `Preparing worktree (new branch '${branch}')\nfatal: a branch named '${branch}' already exists`);
      if (fs.existsSync(p)) return res(128, '', `Preparing worktree (new branch '${branch}')\nfatal: '${p}' already exists`);
      fs.mkdirSync(p, { recursive: true });
      fs.writeFileSync(path.join(p, '.git'), `gitdir: ${path.join(top, '.git', 'worktrees', path.basename(p))}\n`);
      repo.branches.set(branch, start);
      repo.worktrees.set(p, branch);
      return res(0, `HEAD is now at ${start.slice(0, 7)} init\n`, `Preparing worktree (new branch '${branch}')`);
    }
    return res(129, '', `fake git: unsupported ${args.join(' ')}`);
  }) as GitExec & { calls: string[][]; repo: Repo };
  fn.calls = calls;
  fn.repo = repo;
  return fn;
}

/** An Error shaped like execFileSync's when herdr exits 1 with its error JSON on stderr. */
function herdrError(id: string, code: string, message: string): Error {
  const e: any = new Error(`Command failed: herdr`);
  e.status = 1;
  e.stderr = JSON.stringify({ id, error: { code, message } }) + '\n';
  return e;
}

export type FakeHerdr = HerdrRunner & { calls: string[][]; agents: { name: string; pane_id: string }[] };

/** herdr's CLI for worktree open, agent list and agent start. `startError` makes agent start fail with that code. */
export function fakeHerdr(opts: { live?: string[]; startError?: string; openError?: string } = {}): FakeHerdr {
  const calls: string[][] = [];
  const agents = (opts.live ?? []).map((name, i) => ({ name, pane_id: `w1:p${i + 2}` }));
  const panes = new Set<string>();
  let nextWs = 2;
  const ok = (id: string, result: unknown): string => JSON.stringify({ id, result }) + '\n';
  const fn = ((args: string[]) => {
    calls.push(args);
    const val = (flag: string): string | undefined => {
      const i = args.indexOf(flag);
      return i >= 0 ? args[i + 1] : undefined;
    };
    if (args[0] === 'worktree' && args[1] === 'open') {
      if (opts.openError) throw herdrError('cli:worktree:open', opts.openError, 'the fake herdr refused');
      const p = val('--path');
      if (!p || !fs.statSync(p, { throwIfNoEntry: false })?.isDirectory()) throw herdrError('cli:worktree:open', 'invalid_request', `checkout ${p} does not exist`);
      const ws = `w${nextWs++}`;
      const pane = `${ws}:p1`;
      panes.add(pane);
      const label = val('--label') ?? path.basename(p);
      return ok('cli:worktree:open', {
        type: 'worktree_opened',
        already_open: false,
        workspace: { workspace_id: ws, number: nextWs - 1, label, focused: args.includes('--focus'), pane_count: 1, tab_count: 1, active_tab_id: `${ws}:t1`, agent_status: 'none' },
        tab: { tab_id: `${ws}:t1`, workspace_id: ws },
        root_pane: { pane_id: pane, tab_id: `${ws}:t1`, workspace_id: ws, terminal_id: `term-${ws}`, cwd: p, focused: false, agent_status: 'none', revision: 1 },
        worktree: { path: p, label, branch: null, is_bare: false, is_detached: false, is_prunable: false, is_linked_worktree: true },
      });
    }
    if (args[0] === 'agent' && args[1] === 'list') return ok('cli:agent:list', { type: 'agent_list', agents: agents.map((a) => ({ ...a, agent_status: 'idle' })) });
    if (args[0] === 'agent' && args[1] === 'start') {
      const name = args[2];
      const pane = val('--pane')!;
      if (!/^[a-z][a-z0-9_-]{0,31}$/.test(name)) throw herdrError('cli:agent:start', 'invalid_agent_name', 'agent names must match [a-z][a-z0-9_-]{0,31}');
      if (agents.some((a) => a.name === name)) throw herdrError('cli:agent:start', 'agent_name_taken', `agent name ${name} is already used`);
      if (!panes.has(pane)) throw herdrError('cli:agent:start', 'agent_pane_not_found', `agent target pane ${pane} not found`);
      if (opts.startError) throw herdrError('cli:agent:start', opts.startError, 'the fake herdr says so');
      agents.push({ name, pane_id: pane });
      return ok('cli:agent:start', { type: 'agent_started', agent: { name, pane_id: pane, agent: val('--kind'), agent_status: 'idle' }, argv: [val('--kind')!] });
    }
    throw herdrError('cli:request', 'unknown_method', `fake herdr: ${args.join(' ')}`);
  }) as FakeHerdr;
  fn.calls = calls;
  fn.agents = agents;
  return fn;
}
