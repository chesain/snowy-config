// `snowy new <task>`: the slug, the folder layout, the refusals, the herdr pane, the tree's `n` key.
// git: the fake in new-helpers.ts, plus throwaway repos with the real git (one parity test runs the
// same steps through both). herdr: always the fake; no real agent is ever started.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { agentName, newTask, taskSlug, worktreesDir } from '../src/new/new.ts';
import type { NewOpts } from '../src/new/new.ts';
import { resolvePaths } from '../src/core/paths.ts';
import { gitExec } from '../src/git/exec.ts';
import type { GitExec } from '../src/git/exec.ts';
import { TreeApp } from '../src/tree/tui.ts';
import { envFor, run, snapshot, tempDir } from './helpers.ts';
import { fakeGit, fakeHerdr } from './new-helpers.ts';
import { mockupSnapshot } from './tree-helpers.ts';

const real = fs.realpathSync;

/** A throwaway repo with one commit and an uncommitted change (a dirty base is allowed). */
function realRepo(name = 'Atlas', opts: { empty?: boolean } = {}): string {
  const dir = path.join(real(tempDir('repos-')), name);
  fs.mkdirSync(dir);
  const g = (...a: string[]): string => execFileSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', '-c', 'core.hooksPath=/dev/null', ...a], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  g('init', '-q', '-b', 'main');
  if (!opts.empty) {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
    g('add', 'a.txt');
    g('commit', '-q', '-m', 'init');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'one\ntwo (not committed)\n');
  }
  return dir;
}

const branches = (dir: string): string[] => execFileSync('git', ['branch', '--format=%(refname:short)'], { cwd: dir, encoding: 'utf8' }).split('\n').filter(Boolean).sort();

function opts(home: string, cwd: string, over: Partial<NewOpts> = {}): NewOpts {
  const env = { SNOWY_HOME: home };
  return { task: 'Fix the login bug', agent: 'claude', noAgent: false, dryRun: false, cwd, env, paths: resolvePaths(env), git: gitExec({ PATH: process.env.PATH }), herdr: null, ...over };
}

test('new 1. the slug: ASCII words and dashes, accents dropped, at most 48 characters cut at a word', () => {
  assert.equal(taskSlug('Fix the login bug'), 'fix-the-login-bug');
  assert.equal(taskSlug('  Café crème: ÜBER-fast!  '), 'cafe-creme-uber-fast');
  assert.equal(taskSlug('feat/turn review #12'), 'feat-turn-review-12');
  assert.equal(taskSlug('!!! ???'), '');
  const long = taskSlug('make the session tree show every forked conversation with its parent turn');
  assert.ok(long.length <= 48 && !long.endsWith('-'), long);
  assert.equal(long, 'make-the-session-tree-show-every-forked');
  assert.equal(taskSlug('x'.repeat(60)), 'x'.repeat(48));
});

test('new 2. the herdr agent name: starts with a letter, at most 32, the next free one', () => {
  assert.equal(agentName('fix-login', new Set()), 'fix-login');
  assert.equal(agentName('12-days', new Set()), 't-12-days');
  assert.equal(agentName('fix-login', new Set(['fix-login', 'fix-login-2'])), 'fix-login-3');
  const long = agentName('a'.repeat(40), new Set(['a'.repeat(32)]));
  assert.equal(long, 'a'.repeat(30) + '-2');
  for (const n of [long, agentName('make-the-session-tree-show-every-forked', new Set())]) assert.match(n, /^[a-z][a-z0-9_-]{0,31}$/);
});

test("new 3. the folder: herdr's [worktrees] directory, else ~/.herdr/worktrees", () => {
  const home = tempDir('home-');
  const paths = resolvePaths({ SNOWY_HOME: home });
  assert.equal(worktreesDir(paths), path.join(home, '.herdr', 'worktrees'));
  const cfg = path.join(home, '.config', 'herdr', 'config.toml');
  fs.mkdirSync(path.dirname(cfg), { recursive: true });
  fs.writeFileSync(cfg, '[ui]\ndirectory = "/not/this/one"\n\n# [worktrees]\n# directory = "~/commented"\n');
  assert.equal(worktreesDir(paths), path.join(home, '.herdr', 'worktrees'));
  fs.writeFileSync(cfg, '[ui]\nsidebar_width = 26.5\n\n[worktrees]\ndirectory = "~/wt"  # mine\n\n[keys]\nx = "y"\n');
  assert.equal(worktreesDir(paths), path.join(home, 'wt'));
  fs.writeFileSync(cfg, "[worktrees]\ndirectory = '/abs/trees'\n");
  assert.equal(worktreesDir(paths), '/abs/trees');
  fs.writeFileSync(cfg, '[worktrees]\ndirectory = "relative/trees"\n');
  assert.equal(worktreesDir(paths), path.join(home, '.herdr', 'worktrees'));
});

test('new 4. outside herdr (real git): a branch and worktree from a dirty checkout, then the cd and agent command', async () => {
  const home = real(tempDir('home-'));
  const repo = realRepo();
  const before = fs.readFileSync(path.join(repo, 'a.txt'), 'utf8');
  const r = await run(home, ['new', 'Fix', 'the', 'login', 'bug'], { cwd: repo, env: envFor(home, { HERDR_ENV: '0' }), herdr: null });
  assert.equal(r.code, 0, r.err);
  const folder = path.join(home, '.herdr', 'worktrees', 'Atlas', 'fix-the-login-bug');
  assert.ok(fs.existsSync(path.join(folder, 'a.txt')), 'the worktree is checked out');
  assert.equal(fs.readFileSync(path.join(folder, 'a.txt'), 'utf8'), 'one\n', 'from the base commit, without the uncommitted change');
  assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), before, 'the base checkout keeps its change');
  assert.deepEqual(branches(repo), ['fix-the-login-bug', 'main']);
  assert.match(r.out, /new branch fix-the-login-bug from HEAD [0-9a-f]{7}/);
  assert.ok(r.out.includes(`next: cd ${folder} && claude`), r.out);
  assert.ok(!fs.existsSync(path.join(repo, '.gitignore')), 'the repo .gitignore is never touched');
  // codex, --no-agent, and from inside the new worktree: the repo name is still the main checkout's
  const c = await run(home, ['new', 'second task', '--agent', 'codex', '--base', 'main'], { cwd: folder, env: envFor(home), herdr: null });
  assert.equal(c.code, 0, c.err);
  assert.ok(c.out.includes(`next: cd ${path.join(home, '.herdr', 'worktrees', 'Atlas', 'second-task')} && codex`), c.out);
  const n = await run(home, ['new', 'third', '--no-agent'], { cwd: repo, env: envFor(home), herdr: null });
  assert.match(n.out, /next: cd \S+third$/m);
});

test('new 5. refusals: the branch exists, the folder exists, not a git checkout, a bad base, no commits yet', async () => {
  const home = real(tempDir('home-'));
  const repo = realRepo();
  assert.equal((await run(home, ['new', 'fix login'], { cwd: repo, herdr: null })).code, 0);
  const again = await run(home, ['new', 'Fix: login!'], { cwd: repo, herdr: null });
  assert.equal(again.code, 1);
  assert.match(again.err, /the branch fix-login already exists/);
  fs.mkdirSync(path.join(home, '.herdr', 'worktrees', 'Atlas', 'taken'), { recursive: true });
  const folder = await run(home, ['new', 'taken'], { cwd: repo, herdr: null });
  assert.equal(folder.code, 1);
  assert.match(folder.err, /the folder ~\/\.herdr\/worktrees\/Atlas\/taken already exists/);
  assert.ok(!branches(repo).includes('taken'), 'no branch is left behind by a refusal');
  const outside = await run(home, ['new', 'anything'], { cwd: real(tempDir('plain-')), herdr: null });
  assert.equal(outside.code, 1);
  assert.match(outside.err, /is not inside a git checkout \(fatal: not a git repository/);
  const base = await run(home, ['new', 'from nowhere', '--base', 'no-such-ref'], { cwd: repo, herdr: null });
  assert.equal(base.code, 1);
  assert.match(base.err, /the base no-such-ref is not a commit here/);
  const empty = await run(home, ['new', 'first'], { cwd: realRepo('Empty', { empty: true }), herdr: null });
  assert.equal(empty.code, 1);
  assert.match(empty.err, /no commits yet/);
  // usage
  assert.equal((await run(home, ['new'], { cwd: repo })).code, 2);
  assert.equal((await run(home, ['new', '!!!'], { cwd: repo })).code, 2);
  assert.equal((await run(home, ['new', 'x', '--agent', 'gemini'], { cwd: repo })).code, 2);
  assert.equal((await run(home, ['new', 'x', '--json'], { cwd: repo })).code, 2);
});

test('new 6. --dry-run writes nothing: not the repo, not the home, and runs no herdr', async () => {
  const home = real(tempDir('home-'));
  const repo = realRepo();
  const h = fakeHerdr();
  const before = { repo: snapshot(repo), home: snapshot(home) };
  const r = await run(home, ['new', 'try it', '--dry-run'], { cwd: repo, env: envFor(home, { HERDR_ENV: '1' }), herdr: h });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /would run: git -C \S+ worktree add -b try-it ~\/\.herdr\/worktrees\/Atlas\/try-it HEAD/);
  assert.match(r.out, /would run: herdr worktree open/);
  assert.match(r.out, /would run: herdr agent start <try-it, or the next free name> --kind claude/);
  assert.deepEqual(snapshot(repo), before.repo);
  assert.deepEqual(snapshot(home), before.home);
  assert.deepEqual(h.calls, []);
});

test('new 7. inside herdr: worktree open in the new folder, a free agent name, the agent started in its pane', async () => {
  const home = real(tempDir('home-'));
  const repo = realRepo();
  const h = fakeHerdr({ live: ['fix-login'] });
  const r = await run(home, ['new', 'fix login'], { cwd: repo, env: envFor(home, { HERDR_ENV: '1' }), herdr: h });
  assert.equal(r.code, 0, r.err);
  const folder = path.join(home, '.herdr', 'worktrees', 'Atlas', 'fix-login');
  assert.deepEqual(h.calls, [
    ['worktree', 'open', '--cwd', repo, '--path', folder, '--label', 'fix login', '--no-focus'],
    ['agent', 'list'],
    ['agent', 'start', 'fix-login-2', '--kind', 'claude', '--pane', 'w2:p1', '--timeout', '20000'],
  ]);
  assert.match(r.out, /herdr: workspace fix login \(w2\), pane w2:p1/);
  assert.match(r.out, /claude started in pane w2:p1 as fix-login-2; focus it with: herdr agent focus fix-login-2/);
  // --no-agent: the pane only; --agent codex: kind codex
  const h2 = fakeHerdr();
  assert.equal((await run(home, ['new', 'pane only', '--no-agent'], { cwd: repo, env: envFor(home, { HERDR_ENV: '1' }), herdr: h2 })).code, 0);
  assert.deepEqual(h2.calls.map((c) => c.slice(0, 2).join(' ')), ['worktree open']);
  const h3 = fakeHerdr();
  assert.equal((await run(home, ['new', 'codex task', '--agent', 'codex'], { cwd: repo, env: envFor(home, { HERDR_ENV: '1' }), herdr: h3 })).code, 0);
  assert.deepEqual(h3.calls[2].slice(0, 5), ['agent', 'start', 'codex-task', '--kind', 'codex']);
});

test("new 8. inside herdr, when herdr can't: a blocked start is fine; a failed open or start keeps the worktree and says what to run", async () => {
  const home = real(tempDir('home-'));
  const repo = realRepo();
  const env = envFor(home, { HERDR_ENV: '1' });
  const blocked = await run(home, ['new', 'trust me'], { cwd: repo, env, herdr: fakeHerdr({ startError: 'agent_not_ready' }) });
  assert.equal(blocked.code, 0, blocked.err);
  assert.match(blocked.out, /is waiting for you \(likely its folder-trust question\): herdr agent focus trust-me/);
  const open = await run(home, ['new', 'no pane'], { cwd: repo, env, herdr: fakeHerdr({ openError: 'workspace_group_unavailable' }) });
  assert.equal(open.code, 1);
  assert.match(open.out, /worktree ~\/\.herdr\/worktrees\/Atlas\/no-pane/);
  assert.match(open.err, /herdr could not open a pane there \(workspace_group_unavailable: .*\); the worktree stays\. Next: cd \S+no-pane && claude/);
  assert.ok(fs.existsSync(path.join(home, '.herdr', 'worktrees', 'Atlas', 'no-pane')));
  const start = await run(home, ['new', 'no agent'], { cwd: repo, env, herdr: fakeHerdr({ startError: 'agent_start_input_failed' }) });
  assert.equal(start.code, 1);
  assert.match(start.err, /herdr could not start claude in pane w2:p1 \(agent_start_input_failed: .*\); type `claude` in that pane/);
  // HERDR_ENV=1 in a trial home without a runner: herdr is never run, the commands are printed
  const trial = await run(home, ['new', 'trial'], { cwd: repo, env, herdr: null });
  assert.equal(trial.code, 0);
  assert.match(trial.out, /herdr is never run outside the real home .*next: cd \S+trial && claude/);
});

test('new 9. the fake git answers like the real git: same exit codes and messages for the same steps', async () => {
  const steps: { task: string; base?: string; folderFirst?: boolean }[] = [
    { task: 'one' },
    { task: 'one' }, // the branch exists
    { task: 'two', folderFirst: true }, // the folder exists
    { task: 'three', base: 'nope' },
    { task: 'four', base: 'main' },
  ];
  const runAll = async (git: GitExec, repo: string): Promise<{ code: number; lines: string[] }[]> => {
    const h = real(tempDir('home-'));
    const out: { code: number; lines: string[] }[] = [];
    for (const s of steps) {
      if (s.folderFirst) fs.mkdirSync(path.join(h, '.herdr', 'worktrees', 'Atlas', s.task), { recursive: true });
      const r = await newTask({ ...opts(h, repo), task: s.task, base: s.base, git });
      out.push({ code: r.code, lines: r.lines.map((l) => l.split(h).join('HOME').split(repo).join('REPO').replace(/ [0-9a-f]{7}\)/, ' SHA)')) });
    }
    return out;
  };
  const realOut = await runAll(gitExec({ PATH: process.env.PATH }), realRepo());
  const fakeDir = path.join(real(tempDir('repos-')), 'Atlas');
  fs.mkdirSync(fakeDir);
  assert.deepEqual(await runAll(fakeGit(fakeDir), fakeDir), realOut);
  assert.deepEqual(realOut.map((o) => o.code), [0, 1, 1, 1, 0]);
  // git missing
  const home = real(tempDir('home-'));
  const gone = await newTask({ ...opts(home, fakeDir), git: async () => Promise.reject(Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' })) });
  assert.equal(gone.code, 1);
  assert.match(gone.lines[0], /git could not run \(not installed\)/);
  // git refusing the add after the checks passed (another process took the branch meanwhile): said as git said it
  const racy = fakeGit(fakeDir);
  const git: GitExec = async (a, o) => {
    if (a[0] === 'worktree') racy.repo.branches.set('racy', 'x');
    return racy(a, o);
  };
  const r = await newTask({ ...opts(home, fakeDir), task: 'racy', git });
  assert.equal(r.code, 1);
  assert.match(r.lines[0], /git worktree add failed: fatal: a branch named 'racy' already exists/);
});

test('new 10. the tree key n: asks for a task, runs it in the selected session\'s checkout, shows the result', async () => {
  const home = tempDir('home-');
  const calls: [string, string][] = [];
  let finish: (s: string) => void = () => {};
  const a = new TreeApp('tree', {
    paths: resolvePaths({ SNOWY_HOME: home }),
    runners: { herdr: null, tmux: null, code: null },
    cwd: '/somewhere/else',
    newTask: (task, dir) => {
      calls.push([task, dir]);
      return new Promise((r) => (finish = r));
    },
  });
  a.setTree(mockupSnapshot(), 'daemon', null);
  a.rows(66);
  a.sel = 'claude:c1';
  a.rows(66);
  let redraws = 0;
  a.onChange = () => redraws++;
  a.key('n', 'n');
  assert.equal(a.asking, '');
  for (const ch of 'fix it!') a.key(ch === ' ' ? 'space' : ch, ch);
  a.key('backspace', undefined);
  // keys go to the prompt, not to the tree (q does not quit)
  assert.equal(a.key('q', 'q'), undefined);
  assert.equal(a.asking, 'fix itq');
  const f = a.frame(66, 6, 'plain');
  assert.match(f[5], /new task in turn-review: fix itq▏  ⏎ make  esc cancel/);
  a.key('return', '\r');
  assert.equal(a.asking, null);
  assert.deepEqual(calls, [['fix itq', '/Users/dev/code/Atlas-wt/turn-review']]);
  assert.match(a.message, /making a worktree for "fix itq"/);
  finish('next: cd /x/fix-itq && claude');
  await new Promise((r) => setImmediate(r));
  assert.equal(a.message, 'next: cd /x/fix-itq && claude');
  assert.equal(redraws, 1);
  // escape cancels; an empty task does nothing
  a.key('n', 'n');
  a.key('escape', undefined);
  assert.equal(a.asking, null);
  a.key('n', 'n');
  a.key('return', '\r');
  assert.equal(calls.length, 1);
  // without a session selected (the header): cwd
  a.sel = null;
  a.v.view = 'tree';
  const b = new TreeApp('tree', { paths: resolvePaths({ SNOWY_HOME: home }), runners: { herdr: null, tmux: null, code: null } });
  b.key('n', 'n');
  b.key('x', 'x');
  b.key('return', '\r');
  assert.equal(b.message, 'snowy new is not available here');
});
