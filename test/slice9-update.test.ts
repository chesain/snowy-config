// Slice 9: snowy.lock refusals, `snowy update` with a fake git (never the network),
// `snowy vendor herdr` and doctor's herdr comparison with a fake herdr, and Slice 2's
// herdr-skill piece leaving snowy's link alone. Tests that could write into a repo use a
// copy of the parts of this checkout that sync reads.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, envFor, journalLines, run, snapshot, tempDir } from './helpers.ts';
import { CLAUDE_MD, makeSlice9Home, skillMd, skillRepo } from './slice9-helpers.ts';
import type { GitExec, GitResult } from '../src/git/exec.ts';
import type { HerdrRunner } from '../src/slice2/herdr.ts';
import { gitTree } from '../src/slice9/content.ts';

/** The parts of this checkout that sync, gen and vendor read, copied into a temp folder. */
function repoCopy(): string {
  const dir = tempDir('repo-');
  for (const rel of ['content', 'plugins', '.claude-plugin', '.agents', 'snowy.lock']) fs.cpSync(path.join(ROOT, rel), path.join(dir, rel), { recursive: true });
  return dir;
}
const envR = (home: string, repo: string): NodeJS.ProcessEnv => envFor(home, { SNOWY_REPO_DIR: repo, SNOWY_OVERLAY_DIR: path.join(home, 'no-overlay') });
const claudeMd = (h: string): string => fs.readFileSync(path.join(h, '.claude', 'CLAUDE.md'), 'utf8');

const LICENSE = { 'licenses/x/LICENSE': 'MIT License\n' };
const good = { source: 'https://github.com/example/skills', commit: 'a'.repeat(40), license: 'MIT', licenseFiles: ['licenses/x/LICENSE'] };

test('slice9 update 1. snowy.lock refusals: nothing is linked while any skill fails its check', async () => {
  const cases: { why: RegExp; skills?: Record<string, Record<string, string>>; lock: any }[] = [
    { why: /refusing third-party skill content\/skills\/alpha: no license; no licenseFiles/, lock: { alpha: { source: good.source, commit: good.commit } } },
    { why: /refusing third-party skill content\/skills\/alpha: no commit \(a full 40-character SHA\)/, lock: { alpha: { ...good, commit: undefined } } },
    { why: /its license "LicenseRef-NoRedistribution" is not one snowy knows allows redistribution/, lock: { alpha: { ...good, license: 'LicenseRef-NoRedistribution' } } },
    { why: /its license file licenses\/x\/MISSING is missing/, lock: { alpha: { ...good, licenseFiles: ['licenses/x/MISSING'] } } },
    { why: /the folder is no longer the pinned copy \(tree 000000000000\)/, lock: { alpha: { ...good, tree: '0'.repeat(40) } } },
    { why: /content\/skills\/alpha has no snowy\.lock entry: add \{"source": "personal"\}/, lock: {} },
    { why: /snowy\.lock lists "ghost", but content\/skills\/ghost\/ is missing/, lock: { alpha: { source: 'personal' }, ghost: { source: 'personal' } } },
    { why: /"old-skill" is also in content\/skills\/remove\.txt/, skills: { 'old-skill': { 'SKILL.md': skillMd('old-skill') } }, lock: { 'old-skill': { source: 'personal' } } },
    { why: /content\/skills\/alpha\/SKILL\.md: its frontmatter name must be "alpha"/, skills: { alpha: { 'SKILL.md': skillMd('beta') } }, lock: { alpha: { source: 'personal' } } },
  ];
  for (const c of cases) {
    const repo = skillRepo(c.skills ?? { alpha: { 'SKILL.md': skillMd('alpha') } }, c.lock, LICENSE);
    const home = makeSlice9Home();
    const before = snapshot(home);
    const r = await run(home, ['switch', 'skill-links', 'on'], { env: envR(home, repo), herdr: null });
    assert.equal(r.code, 1, `${c.why}: ${r.out}`);
    assert.match(r.err, c.why);
    assert.match(r.err, /skill-links: nothing was linked/);
    assert.deepEqual(snapshot(home), before);
  }
  // the same repo with a complete entry links
  const repo = skillRepo({ alpha: { 'SKILL.md': skillMd('alpha') } }, {}, LICENSE);
  const lock = { alpha: { ...good, tree: gitTree(path.join(repo, 'content', 'skills', 'alpha')) } };
  fs.writeFileSync(path.join(repo, 'snowy.lock'), JSON.stringify({ version: 1, skills: lock }) + '\n');
  const home = makeSlice9Home();
  const r = await run(home, ['switch', 'skill-links', 'on'], { env: envR(home, repo), herdr: null });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /alpha \(third-party, example\/skills@aaaaaaa \(MIT\)\): to link/);
});

type GitCall = string[];
function fakeGit(heads: string[], pull: { code: number; stderr?: string }): { git: GitExec; calls: GitCall[] } {
  const calls: GitCall[] = [];
  let i = 0;
  const res = (code: number, stdout = '', stderr = ''): GitResult => ({ code, stdout: Buffer.from(stdout), stderr, ms: 1, timedOut: false });
  return {
    calls,
    git: async (args) => {
      calls.push(args);
      if (args[0] === 'rev-parse') return heads.length ? res(0, `${heads[Math.min(i++, heads.length - 1)]}\n`) : res(128, '', 'fatal: not a git repository');
      if (args[0] === 'pull') return res(pull.code, '', pull.stderr ?? '');
      throw new Error(`fake git: unexpected ${args.join(' ')}`);
    },
  };
}

test('slice9 update 2. snowy update with a fake git: up to date, new commits, a failed pull, no git', async () => {
  const A = 'a'.repeat(40);
  const B = 'b'.repeat(40);
  // up to date: sync --rebuild runs here
  {
    const repo = repoCopy();
    const home = makeSlice9Home({ llmArtifactSame: true });
    const f = fakeGit([A, A], { code: 0 });
    const r = await run(home, ['update'], { env: envR(home, repo), herdr: null, git: f.git, relaunch: async () => assert.fail('no relaunch when nothing was pulled') });
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(f.calls, [['rev-parse', 'HEAD'], ['pull', '--ff-only'], ['rev-parse', 'HEAD']]);
    assert.match(r.out, /update: already up to date/);
    assert.match(r.out, /gen: generated files match content\//);
    assert.match(claudeMd(home), /^<!-- snowy:instructions:begin -->/);
  }
  // new commits: the pulled code runs `sync --rebuild`
  {
    const repo = repoCopy();
    const home = makeSlice9Home({ llmArtifactSame: true });
    const f = fakeGit([A, B], { code: 0 });
    const relaunched: string[][] = [];
    const r = await run(home, ['update'], {
      env: envR(home, repo),
      herdr: null,
      git: f.git,
      relaunch: async (args) => {
        relaunched.push(args);
        return (await run(home, args, { env: envR(home, repo), herdr: null })).code;
      },
    });
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(relaunched, [['sync', '--rebuild']]);
    assert.match(r.out, /update: aaaaaaa\.\.bbbbbbb; syncing with the new code/);
    assert.match(claudeMd(home), /^<!-- snowy:instructions:begin -->/);
  }
  // a pull that can't fast-forward: nothing is synced
  {
    const repo = repoCopy();
    const home = makeSlice9Home({ llmArtifactSame: true });
    const f = fakeGit([A, B], { code: 128, stderr: 'fatal: Not possible to fast-forward, aborting.' });
    const r = await run(home, ['update'], { env: envR(home, repo), herdr: null, git: f.git, relaunch: async () => assert.fail('no relaunch after a failed pull') });
    assert.equal(r.code, 1);
    assert.match(r.err, /`git pull --ff-only` failed: fatal: Not possible to fast-forward, aborting\.\. Nothing was synced\./);
    assert.equal(claudeMd(home), CLAUDE_MD);
    assert.equal(journalLines(home).length, 0);
  }
  // not a checkout, and a trial home with no git injected
  {
    const home = makeSlice9Home();
    const r = await run(home, ['update'], { env: envR(home, repoCopy()), herdr: null, git: fakeGit([], { code: 0 }).git });
    assert.equal(r.code, 1);
    assert.match(r.err, /is not a git checkout; nothing was changed/);
    const r2 = await run(home, ['update'], { env: envR(home, repoCopy()), herdr: null });
    assert.equal(r2.code, 1);
    assert.match(r2.err, /git is never run outside the real home/);
  }
});

function fakeHerdr(version: string, skill: string): { run: HerdrRunner; calls: string[][] } {
  const calls: string[][] = [];
  return {
    calls,
    run: (args) => {
      calls.push(args);
      if (args[0] === '--version') return `herdr ${version}\n`;
      if (args[0] === '--skill') return skill;
      throw new Error(`fake herdr: unexpected ${args.join(' ')}`);
    },
  };
}

test('slice9 update 3. snowy vendor herdr refreshes the vendored skill and its pin; doctor compares it', async () => {
  const repo = repoCopy();
  const home = makeSlice9Home({ llmArtifactSame: true });
  const md = path.join(repo, 'content', 'skills', 'herdr', 'SKILL.md');
  const vendored = fs.readFileSync(md, 'utf8');
  assert.equal((await run(home, ['switch', 'skill-links', 'on'], { env: envR(home, repo), herdr: null })).code, 0);
  // doctor: same as `herdr --skill`, then a newer herdr that prints another skill
  const same = await run(home, ['doctor'], { env: envR(home, repo), herdr: fakeHerdr('0.9.5', vendored).run });
  assert.match(same.out, /ok {4}herdr skill: vendored from herdr 0\.9\.5, installed herdr 0\.9\.5: same as `herdr --skill`/);
  const next = `---\nname: herdr\ndescription: "A newer synthetic herdr skill."\n---\n\n# Herdr\n`;
  const h = fakeHerdr('0.9.6', next);
  const drift = await run(home, ['doctor'], { env: envR(home, repo), herdr: h.run });
  assert.match(drift.out, /WARN {2}herdr skill: vendored from herdr 0\.9\.5, installed herdr 0\.9\.6: differs from `herdr --skill`; run `snowy vendor herdr`/);
  const before = snapshot(repo);
  const dry = await run(home, ['vendor', 'herdr', '--dry-run'], { env: envR(home, repo), herdr: h.run });
  assert.equal(dry.code, 0, dry.err);
  assert.match(dry.out, /would write content\/skills\/herdr\/SKILL\.md from `herdr --skill` and pin herdr 0\.9\.6 in snowy\.lock \(was 0\.9\.5\)/);
  assert.deepEqual(snapshot(repo), before);
  assert.equal((await run(home, ['vendor', 'herdr'], { env: envR(home, repo), herdr: h.run })).code, 0);
  assert.equal(fs.readFileSync(md, 'utf8'), next);
  const e = JSON.parse(fs.readFileSync(path.join(repo, 'snowy.lock'), 'utf8')).skills.herdr;
  assert.equal(e.herdrVersion, '0.9.6');
  assert.equal(e.tag, 'v0.9.6');
  assert.equal(e.commit, undefined, 'the old commit pinned only 0.9.5');
  assert.equal(e.tree, gitTree(path.dirname(md)));
  assert.match((await run(home, ['vendor', 'herdr'], { env: envR(home, repo), herdr: h.run })).out, /content\/skills\/herdr is current \(herdr 0\.9\.6\)/);
  // the refreshed pin passes the lock checks, and the links already deliver it
  const r = await run(home, ['switch', 'skill-links', 'on'], { env: envR(home, repo), herdr: null });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /herdr \(third-party, from `herdr --skill` 0\.9\.6 \(Apache-2\.0\)\): linked/);
  assert.match(r.out, /skill-links: nothing to change/);
  assert.equal(fs.readFileSync(path.join(home, '.claude', 'skills', 'herdr', 'SKILL.md'), 'utf8'), next);
  // no herdr: refused, nothing written
  const none = await run(home, ['vendor', 'herdr'], { env: envR(home, repo), herdr: null });
  assert.equal(none.code, 1);
  assert.match(none.err, /herdr is never run outside the real home/);
});

test("slice9 update 4. Slice 2's herdr-skill piece never writes through snowy's link into the repo", async () => {
  const repo = repoCopy();
  const home = makeSlice9Home({ llmArtifactSame: true });
  assert.equal((await run(home, ['switch', 'skill-links', 'on'], { env: envR(home, repo), herdr: null })).code, 0);
  const before = snapshot(repo);
  const h = fakeHerdr('0.9.6', '---\nname: herdr\ndescription: other\n---\n');
  const r = await run(home, ['switch', 'herdr-skill', 'on'], { env: envR(home, repo), herdr: h.run });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /herdr-skill: ~\/\.agents\/skills\/herdr is snowy sync's link \(content\/skills\/herdr\); `snowy vendor herdr` refreshes it/);
  assert.deepEqual(h.calls, [], 'herdr was not asked for its skill');
  assert.deepEqual(snapshot(repo), before);
});
