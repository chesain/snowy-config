import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tempDir } from './helpers.ts';
import { commit, makeRepo, sh, write } from './scan-helpers.ts';
import { EMPTY_TREE, changedLineCount, changedLineMap, changes, parseUnifiedDiff, resolveBase } from '../src/review/git.ts';
import { KEV_URL, loadKev, queryBatch } from '../src/scan/osv.ts';

test('parseUnifiedDiff: hunks, new files, deletions, renames, binaries, quoted paths', () => {
  const diff = [
    'diff --git a/src/a.ts b/src/a.ts',
    'index 1..2 100644',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -3,0 +4,2 @@ ctx',
    '+four',
    '+five',
    '@@ -10 +12 @@',
    '-old',
    '+twelve',
    'diff --git a/gone.ts b/gone.ts',
    'deleted file mode 100644',
    '--- a/gone.ts',
    '+++ /dev/null',
    '@@ -1 +0,0 @@',
    '-bye',
    'diff --git a/img.png b/img.png',
    'new file mode 100644',
    'Binary files /dev/null and b/img.png differ',
    'diff --git "a/sp ace.txt" "b/sp ace.txt"',
    'new file mode 100644',
    '--- /dev/null',
    '+++ "b/sp ace.txt"',
    '@@ -0,0 +1 @@',
    '+hi',
    '\\ No newline at end of file',
  ].join('\n');
  const files = parseUnifiedDiff(diff);
  assert.deepEqual(files.map((f) => [f.file, f.status, f.binary, f.added.map((a) => `${a.line}:${a.text}`)]), [
    ['src/a.ts', 'modified', false, ['4:four', '5:five', '12:twelve']],
    ['img.png', 'added', true, []],
    ['sp ace.txt', 'added', false, ['1:hi']],
  ]);
  assert.deepEqual([...changedLineMap(files).get('src/a.ts')!], [4, 5, 12]);
});

test('resolveBase: --base, default main, origin/HEAD first, HEAD when alone, empty tree without commits', () => {
  const repo = makeRepo({ 'a.txt': '1\n' });
  write(repo, { 'a.txt': '1\n2\n' });
  commit(repo);
  const mainSha = sh(repo, 'rev-parse', 'main').trim();
  assert.deepEqual(resolveBase(repo, undefined), { ref: 'main', commit: mainSha, how: 'default base main' });
  assert.equal(resolveBase(repo, 'main').how, '--base');
  assert.throws(() => resolveBase(repo, 'nope'), /--base nope is not a commit/);
  // on main itself, the merge base is HEAD: only uncommitted changes count
  sh(repo, 'checkout', '-q', 'main');
  write(repo, { 'b.txt': 'new\n' });
  assert.deepEqual(changes(repo, resolveBase(repo)).map((c) => [c.file, c.status]), [['b.txt', 'untracked']]);
  // origin/HEAD wins over main
  sh(repo, 'update-ref', 'refs/remotes/origin/trunk', mainSha);
  sh(repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk');
  assert.equal(resolveBase(repo).ref, 'origin/trunk');
  // a branch without main/master/origin falls back to HEAD
  const solo = makeRepo({ 'x.txt': 'x\n' }, { branch: '' });
  sh(solo, 'branch', '-m', 'main', 'trunk');
  assert.equal(resolveBase(solo).ref, 'HEAD');
  // no commits: everything is new
  const empty = tempDir('empty-');
  sh(empty, 'init', '-q');
  fs.writeFileSync(path.join(empty, 'n.txt'), 'a\nb\n');
  const b = resolveBase(empty);
  assert.equal(b.commit, EMPTY_TREE);
  assert.deepEqual(changes(empty, b).map((c) => [c.file, c.added.length]), [['n.txt', 2]]);
  assert.equal(changedLineCount(empty, b), 2);
});

test('KEV cache: fresh for a day, refreshed after, stale copy used when the download fails', async () => {
  const dir = tempDir('cache-');
  let gets = 0;
  let fail = false;
  const http = {
    postJson: async () => ({}),
    getJson: async (url: string) => {
      assert.equal(url, KEV_URL);
      gets++;
      if (fail) throw new Error('HTTP 503');
      return { catalogVersion: `v${gets}`, vulnerabilities: [{ cveID: 'CVE-2021-44228', dateAdded: '2021-12-10', vulnerabilityName: 'Log4Shell', knownRansomwareCampaignUse: 'Known' }] };
    },
  };
  const t0 = new Date('2026-12-08T00:00:00Z');
  assert.equal((await loadKev(http, dir, t0))!.catalogVersion, 'v1');
  assert.equal((await loadKev(http, dir, new Date(t0.getTime() + 23 * 3_600_000)))!.catalogVersion, 'v1', 'cached within a day');
  assert.equal(gets, 1);
  assert.equal((await loadKev(http, dir, new Date(t0.getTime() + 25 * 3_600_000)))!.catalogVersion, 'v2');
  fail = true;
  const stale = (await loadKev(http, dir, new Date(t0.getTime() + 50 * 3_600_000)))!;
  assert.equal(stale.catalogVersion, 'v2');
  assert.match(stale.note!, /KEV download failed \(HTTP 503\); using the cached catalog/);
  assert.equal((await loadKev(null, dir, new Date(t0.getTime() + 900 * 3_600_000)))!.catalogVersion, 'v2', 'offline uses any age');
  assert.equal(await loadKev(null, tempDir('nocache-'), t0), null);
  assert.equal(stale.entries.get('CVE-2021-44228')!.knownRansomwareCampaignUse, 'Known');
});

test('OSV querybatch: input order, next_page_token followed per query, answers cached for offline', async () => {
  const dir = tempDir('osv-');
  const bodies: any[] = [];
  const http = {
    getJson: async () => ({}),
    postJson: async (_url: string, body: any) => {
      bodies.push(body);
      return {
        results: body.queries.map((q: any) =>
          q.package.name === 'big' && !q.page_token ? { vulns: [{ id: 'A-1', modified: 'm' }], next_page_token: 'tok' } : q.package.name === 'big' ? { vulns: [{ id: 'A-2', modified: 'm' }] } : {},
        ),
      };
    },
  };
  const qs = [
    { ecosystem: 'npm' as const, name: 'small', version: '1.0.0' },
    { ecosystem: 'npm' as const, name: 'big', version: '2.0.0' },
  ];
  const out = await queryBatch(http, dir, qs, new Date());
  assert.deepEqual(out.map((r) => r!.map((v) => v.id)), [[], ['A-1', 'A-2']]);
  assert.equal(bodies.length, 2);
  assert.deepEqual(bodies[1].queries, [{ package: { ecosystem: 'npm', name: 'big' }, version: '2.0.0', page_token: 'tok' }]);
  const off = await queryBatch(null, dir, [...qs, { ecosystem: 'PyPI', name: 'never', version: '1' }], new Date());
  assert.deepEqual(off.map((r) => r?.map((v) => v.id) ?? null), [[], ['A-1', 'A-2'], null]);
});
