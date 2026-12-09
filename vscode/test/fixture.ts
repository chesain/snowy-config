// Builds the world the electron tests run in: a throwaway home with snowy's state folder, two
// temp git repos (A is opened in the test window, B is not) and turn records in Slice 5's format
// whose start/stop commits really exist, so the diff commands show real content. Every value is
// invented. Runs under plain Node (imported by run.ts).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { REV_PARSE_ARGS, parseRevParse, turnsDir, writeAtomic } from '../src/core.ts';
import type { TurnRecord } from '../src/core.ts';

export const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
  GIT_OPTIONAL_LOCKS: '0',
};

export function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

function write(dir: string, files: Record<string, string | null>): void {
  for (const [rel, body] of Object.entries(files)) {
    const p = path.join(dir, rel);
    if (body === null) fs.rmSync(p, { force: true });
    else {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, body);
    }
  }
}

function commit(dir: string, files: Record<string, string | null>, msg: string): string {
  write(dir, files);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '--allow-empty', '-m', msg);
  return git(dir, 'rev-parse', 'HEAD');
}

export const SESSIONS = {
  s1: '3fcc0a1e-1b2c-4d3e-8f40-5a6b7c8d9e0f',
  s2: '0199f3a2-7b10-7c22-8d33-4e44f55a6b77',
  s3: '7d1e2f30-4a5b-4c6d-9e7f-8091a2b3c4d5',
};

type RecOpts = { agent?: string; session: string; turn: number; start: string; stop: string; files: TurnRecord['files']; reviewed?: string | null; level?: TurnRecord['level']; minutes: number; changed?: string };

export function record(repo: { root: string; worktree: string; branch: string | null; key: string }, o: RecOpts): TurnRecord {
  const ended = new Date(Date.UTC(2026, 11, 8, 10, o.minutes)).toISOString();
  const add = o.files.reduce((n, f) => n + f.add, 0);
  const del = o.files.reduce((n, f) => n + f.del, 0);
  const level = o.level ?? 'quiet';
  return {
    v: 1,
    id: `01TEST${String(o.turn).padStart(2, '0')}${o.session.slice(0, 4).toUpperCase()}${String(o.minutes).padStart(4, '0')}XXXXXXXX`.slice(0, 26),
    agent: o.agent ?? 'claude',
    session: o.session,
    turn: o.turn,
    repo,
    prompt: { summary: `Please change the demo module (turn ${o.turn})`, uuid: null },
    started: new Date(Date.parse(ended) - 60_000).toISOString(),
    ended,
    end: 'stop',
    start: o.start,
    stop: o.stop,
    files: o.files,
    subagents: [],
    stats: { files: o.files.length, add, del, tools: 3 },
    flags: level === 'quiet' ? [] : ['oversized'],
    summary: o.changed ? { changed: o.changed, why: 'demo', check: 'node --test' } : null,
    reviewed: o.reviewed ? { at: o.reviewed } : null,
    level,
    refs: { start: `refs/snowy/t/x/${o.turn}/start`, stop: `refs/snowy/t/x/${o.turn}/stop` },
    closed: 'stop',
    timing: { start_ms: 50, stop_ms: 60 },
    acked: null,
  } as TurnRecord;
}

export function writeRecord(state: string, rec: TurnRecord): string {
  const dir = turnsDir(state, rec.repo.key);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${rec.session}-${rec.turn}.json`);
  writeAtomic(file, JSON.stringify(rec, null, 2) + '\n');
  return file;
}

export type Fixture = {
  root: string;
  home: string;
  stateHome: string;
  state: string;
  repoA: { root: string; worktree: string; branch: string | null; key: string };
  repoB: { root: string; worktree: string; branch: string | null; key: string };
  commits: Record<string, string>;
  files: Record<string, string>;
};

function repoInfo(dir: string): Fixture['repoA'] {
  const r = parseRevParse(git(dir, ...REV_PARSE_ARGS) + '\n');
  if (!r) throw new Error(`not a repo: ${dir}`);
  return r;
}

export function buildFixture(base: string = os.tmpdir()): Fixture {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(base, 'snowy-vsc-')));
  const home = path.join(root, 'home');
  const stateHome = path.join(home, '.local', 'state');
  const state = path.join(stateHome, 'snowy');
  fs.mkdirSync(state, { recursive: true, mode: 0o700 });

  const a = path.join(root, 'repoA');
  fs.mkdirSync(a);
  git(a, 'init', '-q', '-b', 'main');
  const c0 = commit(a, { 'README.md': '# demo\n', 'src/a.ts': 'export const a = 1;\n', 'src/b.ts': 'export const b = 2;\n', 'src/old.ts': 'export const old = 3;\n' }, 'c0');
  const c1 = commit(a, { 'src/a.ts': 'export const a = 10;\nexport const a2 = 11;\n', 'src/new.ts': 'export const fresh = true;\n', 'src/b.ts': null }, 'c1');
  const c2 = commit(a, { 'README.md': '# demo\n\nmore\n' }, 'c2');
  const c3 = commit(a, { 'src/a.ts': 'export const a = 100;\n' }, 'c3');
  const b = path.join(root, 'repoB');
  fs.mkdirSync(b);
  git(b, 'init', '-q', '-b', 'main');
  const b0 = commit(b, { 'x.txt': 'one\n' }, 'b0');
  const b1 = commit(b, { 'x.txt': 'two\n' }, 'b1');
  const repoA = repoInfo(a);
  const repoB = repoInfo(b);
  const files: Record<string, string> = {};
  // A: session 1 turn 1 reviewed, turn 2 unreviewed (M, A, D); codex session 2 turn 1 unreviewed, notice level
  files.s1t1 = writeRecord(state, record(repoA, { session: SESSIONS.s1, turn: 1, start: c1, stop: c2, files: [{ path: 'README.md', status: 'M', add: 2, del: 0, by: ['agent'] }], reviewed: '2026-12-08T10:30:00.000Z', minutes: 5 }));
  files.s1t2 = writeRecord(
    state,
    record(repoA, {
      session: SESSIONS.s1,
      turn: 2,
      start: c0,
      stop: c1,
      changed: 'a.ts constants, new.ts added, b.ts removed',
      files: [
        { path: 'src/a.ts', status: 'M', add: 2, del: 1, by: ['agent'] },
        { path: 'src/new.ts', status: 'A', add: 1, del: 0, by: ['bash'] },
        { path: 'src/b.ts', status: 'D', add: 0, del: 1, by: ['agent'] },
      ],
      minutes: 10,
    }),
  );
  files.s2t1 = writeRecord(state, record(repoA, { agent: 'codex', session: SESSIONS.s2, turn: 1, start: c2, stop: c3, files: [{ path: 'src/a.ts', status: 'M', add: 1, del: 2, by: ['agent'] }], level: 'notice', minutes: 20 }));
  // B: never shown in the window on A
  files.s3t1 = writeRecord(state, record(repoB, { session: SESSIONS.s3, turn: 1, start: b0, stop: b1, files: [{ path: 'x.txt', status: 'M', add: 1, del: 1, by: ['agent'] }], minutes: 15 }));
  return { root, home, stateHome, state, repoA, repoB, commits: { c0, c1, c2, c3, b0, b1 }, files };
}
