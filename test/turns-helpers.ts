// Helpers for the Slice 5 tests: throwaway git repos (no user or system git config), a
// harness that drives the turns consumer through the real normalizer and bus (exactly what
// the daemon does, minus HTTP), synthetic hook payloads and transcripts with invented values.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile, spawnSync } from 'node:child_process';
import { makeHome, tempDir, write } from './helpers.ts';
import { resolvePaths } from '../src/core/paths.ts';
import type { Paths } from '../src/core/paths.ts';
import { Normalizer, SPECS } from '../src/pipeline/normalize.ts';
import { repoLookup } from '../src/pipeline/repo.ts';
import type { GitRunner } from '../src/pipeline/repo.ts';
import { Bus } from '../src/daemon/bus.ts';
import { turnsConsumer } from '../src/consumers/turns.ts';
import type { TurnsEngine, TurnsOpts } from '../src/consumers/turns.ts';
import { gitExec } from '../src/git/exec.ts';
import type { GitExec } from '../src/git/exec.ts';

/** git with no user/system config (deterministic, never the user's settings) */
export const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
  // no background auto-gc or maintenance after a commit (it would repack refs under the test),
  // and no index refresh from the tests' own `git status`
  GIT_OPTIONAL_LOCKS: '0',
  GIT_CONFIG_COUNT: '2',
  GIT_CONFIG_KEY_0: 'gc.auto',
  GIT_CONFIG_VALUE_0: '0',
  GIT_CONFIG_KEY_1: 'maintenance.auto',
  GIT_CONFIG_VALUE_1: 'false',
};
export const testGit = gitExec(GIT_ENV);
export const testRunner: GitRunner = (args, cwd) =>
  new Promise((resolve, reject) => execFile('git', args, { cwd, env: GIT_ENV }, (err, stdout) => (err ? reject(err) : resolve(stdout))));

export function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

/** A repo with one commit: README.md, src/a.ts, src/b.ts (realpath, so git and the tests agree). */
export function makeRepo(files: Record<string, string> = { 'README.md': '# demo\n', 'src/a.ts': 'export const a = 1;\n', 'src/b.ts': 'export const b = 2;\n' }): string {
  const dir = fs.realpathSync(tempDir('repo-'));
  git(dir, 'init', '-q', '-b', 'main');
  write(dir, files);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

export { write };

/** snowy's refs in a repo */
export const refs = (repo: string): string[] => git(repo, 'for-each-ref', '--format=%(refname)', 'refs/snowy').split('\n').filter(Boolean);

/** testGit, except the full `git add` of a snapshot (its pathspecs start with `.`) runs out of time */
export const slowGit: GitExec = (args, o) => testGit(args, args.includes('add') && String(o.input ?? '').startsWith('.\0') ? { ...o, timeoutMs: 1 } : o);

/** Add `sub` as a submodule at vendor/lib and commit it. */
export function addSubmodule(repo: string, sub: string): void {
  const r = spawnSync('git', ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'vendor/lib'], { cwd: repo, env: GIT_ENV, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git submodule add: ${r.stderr}`);
  git(repo, 'commit', '-q', '-m', 'add submodule');
}

/** Bytes of what must never change in the user's repo: index, HEAD, refs/heads, logs, stash, packed-refs. */
export function repoState(dir: string): Record<string, string> {
  const gd = path.join(dir, '.git');
  const out: Record<string, string> = {};
  const add = (rel: string): void => {
    const p = path.join(gd, rel);
    try {
      const st = fs.statSync(p);
      if (st.isDirectory()) for (const n of fs.readdirSync(p)) add(path.join(rel, n));
      else out[rel] = crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex') + ` ${st.mtimeMs}`;
    } catch {
      out[rel] = 'absent';
    }
  };
  for (const r of ['index', 'HEAD', 'ORIG_HEAD', 'FETCH_HEAD', 'refs/heads', 'refs/stash', 'logs', 'packed-refs']) add(r);
  return out;
}

export type Harness = {
  paths: Paths;
  home: string;
  engine: TurnsEngine;
  bus: Bus;
  /** deliver one native payload the way the daemon does; returns once the bus and git queues are idle */
  send: (agent: 'claude' | 'codex', native: string, raw: Record<string, any>, opts?: { at?: Date; wait?: boolean }) => Promise<void>;
  settle: () => Promise<void>;
  records: () => any[];
  stop: () => Promise<void>;
};

export function harness(opts: TurnsOpts & { home?: string } = {}): Harness {
  const home = opts.home ?? makeHome();
  const paths = resolvePaths({ SNOWY_HOME: home, PATH: process.env.PATH });
  const logs: string[] = [];
  const c = turnsConsumer({ git: testGit, tickMs: 3_600_000, ...opts });
  const bus = new Bus((m) => logs.push(m));
  bus.add(c, true);
  c.start!({ paths, now: () => new Date(), log: (m) => logs.push(m) });
  const norm = new Normalizer(repoLookup(testRunner, 0));
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 3; i++) {
      await bus.idle(30_000);
      await c.engine.idle();
    }
  };
  const send: Harness['send'] = async (agent, native, raw, o = {}) => {
    const recv = o.at ?? new Date();
    const ds = await norm.normalize(agent, native, { hook_event_name: native, ...raw }, { term: { herdr_pane: null, iterm_session: null, tmux_pane: null, tty: null }, clientStart: null, recv, agentVersion: null });
    const last = ds[ds.length - 1];
    if (SPECS[agent].syncCapable.includes(native) && bus.wantsSync(last.event)) await bus.collect(last);
    for (const d of ds) bus.publish(d);
    if (o.wait !== false) await settle();
  };
  const records = (): any[] => {
    const dir = path.join(paths.stateDir, 'turns');
    const out: any[] = [];
    if (!fs.existsSync(dir)) return out;
    for (const k of fs.readdirSync(dir)) for (const f of fs.readdirSync(path.join(dir, k))) if (f.endsWith('.json') && !f.startsWith('.')) out.push(JSON.parse(fs.readFileSync(path.join(dir, k, f), 'utf8')));
    return out.sort((a, b) => (a.started < b.started ? -1 : a.started > b.started ? 1 : a.turn - b.turn));
  };
  return { paths, home, engine: c.engine, bus, send, settle, records, stop: () => c.engine.stop() };
}

export const SID = {
  a: '3fcc0a1e-1b2c-4d3e-8f40-5a6b7c8d9e0f',
  b: '7d1e2f30-4a5b-4c6d-9e7f-8091a2b3c4d5',
  codex: '0199f3a2-7b10-7c22-8d33-4e44f55a6b77',
};

/** Synthetic Claude payloads (invented values only). */
export const claude = {
  prompt: (session: string, cwd: string, promptId: string, prompt = 'Please tidy the demo module', transcript: string | null = null) => ({
    session_id: session,
    cwd,
    prompt_id: promptId,
    prompt,
    transcript_path: transcript ?? path.join(cwd, '..', `${session}.jsonl`),
    permission_mode: 'default',
  }),
  pre: (session: string, cwd: string, tool: string, input: any, useId: string, extra: any = {}) => ({ session_id: session, cwd, tool_name: tool, tool_input: input, tool_use_id: useId, ...extra }),
  post: (session: string, cwd: string, tool: string, input: any, useId: string, extra: any = {}) => ({ session_id: session, cwd, tool_name: tool, tool_input: input, tool_use_id: useId, tool_response: {}, duration_ms: 5, ...extra }),
  stop: (session: string, cwd: string, msg = 'Done.\n\nChanged: src/a.ts constant\nWhy: demo\nCheck: node --test') => ({ session_id: session, cwd, stop_hook_active: false, last_assistant_message: msg }),
};
