// `snowy plans init|list|current` in throwaway repositories. The .git folders are built
// by hand (HEAD, info/, a linked worktree's gitdir file), so no git command runs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeHome, run, tempDir } from './helpers.ts';
import { fullSnapshot } from './slice2-helpers.ts';
import { renderIndex } from '../src/plans/plans.ts';

const write = (f: string, s: string): void => {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, s);
};

/** A repo whose HEAD is on `branch`, with one tracked-looking file and an existing exclude file. */
function makeRepo(branch = 'feat/tokens', exclude: string | null = '# git ls-files --others --exclude-from=.git/info/exclude\n*.log\n'): string {
  const repo = tempDir('repo-');
  write(path.join(repo, '.git', 'HEAD'), `ref: refs/heads/${branch}\n`);
  write(path.join(repo, '.git', 'refs', 'remotes', 'origin', 'HEAD'), 'ref: refs/remotes/origin/main\n');
  if (exclude !== null) write(path.join(repo, '.git', 'info', 'exclude'), exclude);
  write(path.join(repo, 'src', 'app.ts'), 'export {};\n');
  return repo;
}

const plans = (repo: string, args: string[], cwd = repo) => run(makeHome(), ['plans', ...args], { cwd });
const read = (f: string): string => fs.readFileSync(f, 'utf8');

test('plans 1. init creates .snowy/plans, excludes .snowy/ once, and is idempotent', async () => {
  const repo = makeRepo();
  const r1 = await plans(repo, ['init']);
  assert.equal(r1.code, 0, r1.err);
  assert.match(r1.out, /plans: create \.snowy\/plans\//);
  assert.match(r1.out, /plans: add "\.snowy\/" to \.git\/info\/exclude/);
  assert.equal(read(path.join(repo, '.git', 'info', 'exclude')), '# git ls-files --others --exclude-from=.git/info/exclude\n*.log\n.snowy/\n');
  assert.ok(fs.existsSync(path.join(repo, '.snowy', 'plans', 'INDEX.md')));
  const after = fullSnapshot(repo);
  const r2 = await plans(repo, ['init']);
  assert.equal(r2.code, 0);
  assert.match(r2.out, /already excludes \.snowy\//);
  assert.match(r2.out, /INDEX\.md is current/);
  assert.deepEqual(fullSnapshot(repo), after, 'a second init changes nothing');
  // the repo's own files are untouched
  assert.equal(read(path.join(repo, 'src', 'app.ts')), 'export {};\n');
  assert.equal(fs.existsSync(path.join(repo, '.gitignore')), false);
});

test('plans 2. an exclude file without a final newline, or none at all; an equivalent line is respected', async () => {
  const a = makeRepo('main', '*.log');
  assert.equal((await plans(a, ['init'])).code, 0);
  assert.equal(read(path.join(a, '.git', 'info', 'exclude')), '*.log\n.snowy/\n');
  const b = makeRepo('main', null);
  assert.equal((await plans(b, ['init'])).code, 0);
  assert.equal(read(path.join(b, '.git', 'info', 'exclude')), '.snowy/\n');
  const c = makeRepo('main', '/.snowy\n');
  const r = await plans(c, ['init']);
  assert.match(r.out, /already excludes/);
  assert.equal(read(path.join(c, '.git', 'info', 'exclude')), '/.snowy\n');
});

test('plans 3. --dry-run writes nothing', async () => {
  const repo = makeRepo();
  const before = fullSnapshot(repo);
  const r = await plans(repo, ['init', 'reject-expired', '--title', 'Reject expired tokens', '--dry-run']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /would create \.snowy\/plans\//);
  assert.match(r.out, /would add "\.snowy\/"/);
  assert.match(r.out, /would create \.snowy\/plans\/reject-expired\/state\.json \(draft, branch feat\/tokens\)/);
  assert.deepEqual(fullSnapshot(repo), before);
});

test('plans 4. a new plan: state.json in the documented shape, INDEX.md, list and current', async () => {
  const repo = makeRepo();
  const r = await plans(repo, ['init', 'reject-expired', '--title', 'Reject expired | tokens', '--json']);
  assert.equal(r.code, 0, r.err);
  const out = JSON.parse(r.out);
  assert.equal(out.plan.slug, 'reject-expired');
  const state = JSON.parse(read(path.join(repo, '.snowy', 'plans', 'reject-expired', 'state.json')));
  assert.deepEqual(Object.keys(state), ['version', 'slug', 'title', 'status', 'branch', 'base', 'phase', 'created', 'updated', 'tasks', 'review', 'uat', 'pr']);
  assert.equal(state.status, 'draft');
  assert.equal(state.branch, 'feat/tokens');
  assert.equal(state.base, 'main');
  assert.equal(state.created, '2026-12-08T12:00:00.000Z');
  assert.match(read(path.join(repo, '.snowy', 'plans', 'INDEX.md')), /^\| \[reject-expired\]\(reject-expired\/PLAN\.md\) \| Reject expired \\\| tokens \| draft \| feat\/tokens \| 2026-12-08 \|$/m);
  // the slug exists: state.json is left as the skill edited it, INDEX.md follows it
  state.status = 'approved';
  state.updated = '2026-12-09T08:00:00.000Z';
  fs.writeFileSync(path.join(repo, '.snowy', 'plans', 'reject-expired', 'state.json'), JSON.stringify(state, null, 2));
  const again = await plans(repo, ['init', 'reject-expired']);
  assert.match(again.out, /plan reject-expired exists/);
  assert.match(again.out, /refresh \.snowy\/plans\/INDEX\.md/);
  assert.match(read(path.join(repo, '.snowy', 'plans', 'INDEX.md')), /\| approved \| feat\/tokens \| 2026-12-09 \|/);
  // list and current, from a subfolder
  const sub = path.join(repo, 'src');
  const list = await plans(repo, ['list', '--json'], sub);
  assert.equal(list.code, 0);
  assert.deepEqual(JSON.parse(list.out).map((p: any) => [p.slug, p.status, p.branch, p.source]), [['reject-expired', 'approved', 'feat/tokens', 'state.json']]);
  const cur = await plans(repo, ['current', '--json'], sub);
  assert.equal(cur.code, 0, cur.err);
  assert.equal(JSON.parse(cur.out).state.status, 'approved');
  const text = await plans(repo, ['current'], sub);
  assert.match(text.out, /^reject-expired  approved  \.\.\/\.snowy\/plans\/reject-expired  Reject expired \| tokens$/m);
});

test('plans 5. current: none for this branch, detached HEAD, several plans', async () => {
  const repo = makeRepo('feat/other');
  await plans(repo, ['init', 'a-plan']);
  write(path.join(repo, '.git', 'HEAD'), 'ref: refs/heads/feat/new\n');
  const none = await plans(repo, ['current']);
  assert.equal(none.code, 1);
  assert.match(none.err, /no plan for branch feat\/new/);
  write(path.join(repo, '.git', 'HEAD'), '0123456789abcdef0123456789abcdef01234567\n');
  const det = await plans(repo, ['current']);
  assert.equal(det.code, 1);
  assert.match(det.err, /detached/);
  write(path.join(repo, '.git', 'HEAD'), 'ref: refs/heads/feat/other\n');
  const s = JSON.parse(read(path.join(repo, '.snowy', 'plans', 'a-plan', 'state.json')));
  write(path.join(repo, '.snowy', 'plans', 'b-plan', 'state.json'), JSON.stringify({ ...s, slug: 'b-plan', title: 'B', updated: '2026-12-10T00:00:00.000Z' }));
  const two = await plans(repo, ['current', '--json']);
  assert.equal(two.code, 0);
  assert.equal(JSON.parse(two.out).slug, 'b-plan');
  assert.match(two.err, /2 plans name branch feat\/other/);
});

test('plans 6. a linked worktree: the exclude goes to the common git dir, HEAD is the worktree\'s', async () => {
  const main = makeRepo('main');
  const wt = tempDir('wt-');
  const gitdir = path.join(main, '.git', 'worktrees', 'wt');
  write(path.join(gitdir, 'HEAD'), 'ref: refs/heads/feat/wt\n');
  write(path.join(gitdir, 'commondir'), '../..\n');
  write(path.join(wt, '.git'), `gitdir: ${gitdir}\n`);
  const r = await plans(wt, ['init', 'wt-plan']);
  assert.equal(r.code, 0, r.err);
  assert.match(read(path.join(main, '.git', 'info', 'exclude')), /^\.snowy\/$/m);
  assert.equal(fs.existsSync(path.join(gitdir, 'info')), false);
  assert.equal(JSON.parse(read(path.join(wt, '.snowy', 'plans', 'wt-plan', 'state.json'))).branch, 'feat/wt');
});

test('plans 7. errors: outside a repo, bad slug, bad state.json, unknown subcommand', async () => {
  const dir = tempDir('norepo-');
  const out = await plans(dir, ['init']);
  assert.equal(out.code, 1);
  assert.match(out.err, /not inside a git repository/);
  const repo = makeRepo();
  assert.equal((await plans(repo, ['init', 'Bad Slug'])).code, 2);
  assert.equal((await plans(repo, ['init', '../escape'])).code, 2);
  assert.equal((await plans(repo, ['frob'])).code, 2);
  assert.equal((await plans(repo, ['list', '--title', 'x'])).code, 2);
  write(path.join(repo, '.snowy', 'plans', 'broken', 'state.json'), '{not json');
  const list = await plans(repo, ['list']);
  assert.equal(list.code, 0);
  assert.match(list.err, /broken\/state\.json is not valid JSON/);
  // a plan known only from INDEX.md (its state.json is gone) still lists
  write(path.join(repo, '.snowy', 'plans', 'INDEX.md'), renderIndex([{ slug: 'old', title: 'Old one', status: 'done', branch: 'feat/old', updated: '2026-11-01T00:00:00.000Z', dir: '', source: 'state.json' }]));
  const l2 = await plans(repo, ['list', '--json']);
  assert.deepEqual(JSON.parse(l2.out).map((p: any) => [p.slug, p.status, p.source]), [['old', 'done', 'INDEX.md']]);
});
