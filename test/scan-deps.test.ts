import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeHome, run } from './helpers.ts';
import { LOCKS, commit, fakeTools, fixtureHttp, makeRepo, readFix, write } from './scan-helpers.ts';
import { invalidFinding } from '../src/review/finding.ts';
import type { Finding } from '../src/review/finding.ts';
import { bandFor, scoreVuln } from '../src/scan/osv.ts';
import { cvss3Score } from '../src/scan/cvss.ts';

function lock(pkgs: Record<string, { version: string; resolved?: string; dev?: boolean }>): string {
  const packages: Record<string, unknown> = { '': { name: 'app', version: '1.0.0' } };
  for (const [name, p] of Object.entries(pkgs)) {
    packages[`node_modules/${name}`] = { version: p.version, resolved: p.resolved ?? `https://registry.npmjs.org/${name}/-/${name.split('/').pop()}-${p.version}.tgz`, integrity: 'sha512-x', ...(p.dev ? { dev: true } : {}) };
  }
  return JSON.stringify({ name: 'app', version: '1.0.0', lockfileVersion: 3, requires: true, packages }, null, 2) + '\n';
}

const BASE_FILES = {
  'package.json': '{"name":"app","version":"1.0.0"}\n',
  'package-lock.json': lock({ lodash: { version: '4.17.20' }, 'left-pad': { version: '1.3.0', dev: true } }),
};

function workRepo(): string {
  const repo = makeRepo(BASE_FILES);
  write(repo, {
    'package-lock.json': lock({
      lodash: { version: '4.17.20' },
      'left-pad': { version: '1.3.0', dev: true },
      'react-server-dom-webpack': { version: '19.0.0' },
      'private-thing': { version: '2.0.0', resolved: 'https://npm.corp.example/private-thing/-/private-thing-2.0.0.tgz' },
      '@corp/secret-sauce': { version: '1.0.0' },
    }),
    'requirements.txt': 'pyyaml==5.3.1\nrequests==2.31.0\n',
    '.snowy/private-scopes': '@corp\n',
  });
  commit(repo);
  return repo;
}

const byTitle = (list: Finding[], re: RegExp): Finding[] => list.filter((f) => re.test(f.title));

test('CVSS 3.x scores and severity bands', () => {
  assert.equal(cvss3Score('CVSS:3.1/AV:N/AC:L/PR:H/UI:N/S:U/C:H/I:H/A:H'), 7.2);
  assert.equal(cvss3Score('CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:C/C:H/I:H/A:H'), 10);
  assert.equal(cvss3Score('CVSS:3.0/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H'), 9.8);
  assert.equal(cvss3Score('CVSS:3.1/AV:L/AC:H/PR:H/UI:R/S:U/C:H/I:H/A:N'), 5.6);
  assert.equal(cvss3Score('CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:N'), 0);
  assert.equal(cvss3Score('CVSS:4.0/AV:N/AC:L/AT:N/PR:N/UI:N/VC:H/VI:H/VA:H/SC:N/SI:N/SA:N'), null);
  assert.equal(cvss3Score('CVSS:3.1/AV:N/AC:L'), null);
  assert.deepEqual([9, 8.9, 7, 6.9, 4, 3.9, 0].map(bandFor), ['CRITICAL', 'HIGH', 'HIGH', 'MEDIUM', 'MEDIUM', 'LOW', 'LOW']);
  assert.equal(scoreVuln({ id: 'X', modified: '', database_specific: { severity: 'MODERATE' } }).severity, 'MEDIUM');
  assert.match(scoreVuln({ id: 'X', modified: '', severity: [{ type: 'CVSS_V4', score: 'CVSS:4.0/AV:N' }] }).basis, /v4 only/);
  assert.equal(scoreVuln({ id: 'X', modified: '' }).basis, 'no severity published');
});

test('scan deps: OSV → aliases → KEV from recorded fixtures; severity, base marking, privacy', async () => {
  const repo = workRepo();
  const home = makeHome();
  const http = fixtureHttp();
  const tools = fakeTools({ http });
  const r = await run(home, ['scan', 'deps', '--json', '--base', 'main'], { cwd: repo, scanTools: tools });
  assert.equal(r.code, 0, r.err);
  const list: Finding[] = JSON.parse(r.out);
  for (const f of list) assert.equal(invalidFinding(f), null, `${f.title}: ${invalidFinding(f)}`);

  // React2Shell: in KEV, so CRITICAL from source kev with an exploit note, and new since main
  const rsc = byTitle(list, /CVE-2025-55182/)[0];
  assert.equal(rsc.severity, 'CRITICAL');
  assert.equal(rsc.source, 'kev');
  assert.match(rsc.exploit!, /CISA KEV, added 2025-12-05/);
  assert.match(rsc.evidence, /new since main/);
  assert.match(rsc.evidence, /CVSS 10\.0 \(v3\.1\)/);
  assert.equal(rsc.owasp, 'A03:2025');
  assert.equal(rsc.file, 'package-lock.json');
  assert.match(fs.readFileSync(path.join(repo, 'package-lock.json'), 'utf8').split('\n')[rsc.line! - 1], /"version": "19\.0\.0"/);
  // a CVSS v4-only advisory falls back to its CRITICAL label
  assert.equal(byTitle(list, /CVE-2026-126187/)[0].severity, 'CRITICAL');
  assert.match(byTitle(list, /CVE-2026-126187/)[0].evidence, /advisory severity CRITICAL/);

  // lodash was already at main: reported, but marked pre-existing
  const lodash = byTitle(list, /^lodash@4\.17\.20: .*CVE-2021-23337/)[0];
  assert.equal(lodash.severity, 'HIGH');
  assert.equal(lodash.source, 'osv');
  assert.match(lodash.evidence, /CVSS 7\.2/);
  assert.match(lodash.evidence, /already at main/);
  assert.match(lodash.evidence, /fixed in 4\.17\.21/);
  assert.equal(byTitle(list, /CVE-2020-28500/)[0].severity, 'MEDIUM');

  // PyYAML: GHSA and PYSEC records for one CVE become one CRITICAL finding
  const yaml = byTitle(list, /^pyyaml@5\.3\.1/);
  assert.equal(yaml.length, 1);
  assert.equal(yaml[0].severity, 'CRITICAL');
  assert.match(yaml[0].evidence, /GHSA-8q59-q68h-6hv4/);
  assert.match(yaml[0].evidence, /PYSEC-2021-142/);
  assert.match(yaml[0].evidence, /new since main/);
  assert.equal(byTitle(list, /^requests@2\.31\.0/).length, 3, 'three CVEs, each merged from its GHSA and PYSEC records');
  assert.ok(byTitle(list, /^requests@/).every((f) => f.severity === 'MEDIUM'));

  // only public-registry packages left the machine
  const sent = http.posts.flatMap((b) => b.queries.map((q: any) => q.package.name));
  assert.deepEqual([...new Set(sent)].sort(), ['left-pad', 'lodash', 'pyyaml', 'react-server-dom-webpack', 'requests']);
  assert.ok(!JSON.stringify(http.posts).includes('corp'));
  assert.match(r.err, /never sent \(1 private or non-default registry, 1 scope listed in \.snowy\/private-scopes\)/);
  assert.match(r.err, /note: base main/);

  // ids are stable across runs (waivers depend on it), and the KEV catalog is cached
  const again = JSON.parse((await run(home, ['scan', 'deps', '--json', '--base', 'main'], { cwd: repo, scanTools: fakeTools({ http: fixtureHttp() }) })).out);
  assert.deepEqual(again.map((f: Finding) => f.id), list.map((f) => f.id));
  const kev = JSON.parse(fs.readFileSync(path.join(home, '.cache', 'snowy', 'kev.json'), 'utf8'));
  assert.equal(kev.catalogVersion, '2026.12.08');
  assert.ok(kev.entries['CVE-2025-55182']);

  // offline: no request at all, answers come from the cache
  const offHttp = fixtureHttp();
  const off = await run(home, ['scan', 'deps', '--json', '--base', 'main', '--offline'], { cwd: repo, scanTools: fakeTools({ http: offHttp }) });
  assert.equal(off.code, 0, off.err);
  assert.equal(offHttp.posts.length + offHttp.gets.length, 0);
  assert.deepEqual(JSON.parse(off.out).map((f: Finding) => f.id), list.map((f) => f.id));
});

test('scan deps: a bumped dependency is marked, the human table, and a trial home never fetches', async () => {
  const repo = makeRepo({ 'requirements.txt': 'pyyaml==5.3.1\n' });
  write(repo, { 'requirements.txt': 'pyyaml==5.3.1\nrequests==2.31.0\n' });
  const home = makeHome();
  const r = await run(home, ['scan', 'deps'], { cwd: repo, scanTools: fakeTools({ http: fixtureHttp() }) });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /CRITICAL\s+[0-9a-f]{16}\s+requirements\.txt:1\s+pyyaml@5\.3\.1/);
  assert.match(r.out, /\d+ findings: 1 CRITICAL, 3 MEDIUM/);
  assert.match(r.err, /default base main/);

  write(repo, { 'requirements.txt': 'pyyaml==5.4\n' });
  const bumped = await run(home, ['scan', 'deps', '--json'], { cwd: repo, scanTools: fakeTools({ http: fixtureHttp() }) });
  assert.deepEqual(JSON.parse(bumped.out), [], 'pyyaml 5.4 has no recorded advisories');

  // no injected tools in a trial home: nothing is fetched or run, and that is said
  const trial = await run(makeHome(), ['scan', 'deps', '--json'], { cwd: repo });
  assert.equal(trial.code, 0, trial.err);
  assert.deepEqual(JSON.parse(trial.out), []);
  assert.match(trial.err, /trial home/);
  assert.equal((await run(home, ['scan', 'deps', '--offline', '--yes'], { cwd: repo })).code, 2);
  assert.equal((await run(home, ['scan', 'nope'], { cwd: repo })).code, 2);
  assert.equal((await run(home, ['scan', 'deps'], { cwd: home })).code, 1, 'outside a git repository');
});

test('scan deps: npm audit and uv audit run where their lockfile is, and only add what OSV missed', async () => {
  const repo = makeRepo({ 'README.md': '#\n' });
  write(repo, { ...BASE_FILES, 'py/pyproject.toml': '[project]\nname = "x"\n', 'py/uv.lock': fs.readFileSync(path.join(LOCKS, 'uv.lock'), 'utf8').replace(/\[\[package\]\]\nname = "corp-utils"[^[]*/, '') });
  const npmOut = JSON.parse(readFix('npm-audit.json'));
  // one advisory OSV doesn't have, to prove npm-only results are kept
  npmOut.vulnerabilities.lodash.via.push({ source: 1, name: 'lodash', dependency: 'lodash', title: 'Made-up issue', url: 'https://github.com/advisories/GHSA-zzzz-zzzz-zzzz', severity: 'high', cwe: ['CWE-1321'], cvss: { score: 0, vectorString: null }, range: '<5' });
  const uvOut = JSON.parse(readFix('uv-audit.json'));
  uvOut.vulnerabilities.push({ dependency: { name: 'requests', version: '2.31.0' }, id: 'PYSEC-0000-0001', display_id: 'PYSEC-0000-0001', aliases: ['CVE-2021-44228'], summary: 'made-up record', fix_versions: ['9.9.9'] });
  const tools = fakeTools({
    onPath: ['npm', 'uv'],
    http: fixtureHttp(),
    exec: (cmd, args, opts) => {
      if (cmd === 'npm') {
        assert.deepEqual(args, ['audit', '--json', '--package-lock-only']);
        assert.equal(fs.realpathSync(opts.cwd), fs.realpathSync(repo));
        return { code: 1, stdout: JSON.stringify(npmOut), stderr: '' };
      }
      if (cmd === 'uv') {
        assert.deepEqual(args, ['audit', '--frozen', '--output-format', 'json']);
        assert.equal(fs.realpathSync(opts.cwd), fs.realpathSync(path.join(repo, 'py')));
        return { code: 1, stdout: JSON.stringify(uvOut), stderr: '' };
      }
      throw new Error(cmd);
    },
  });
  const r = await run(makeHome(), ['scan', 'deps', '--json'], { cwd: repo, scanTools: tools });
  assert.equal(r.code, 0, r.err);
  const list: Finding[] = JSON.parse(r.out);
  assert.deepEqual(tools.calls.map((c) => c.cmd).sort(), ['npm', 'uv']);
  const npmOnly = list.filter((f) => f.source === 'npm-audit');
  assert.equal(npmOnly.length, 1);
  assert.equal(npmOnly[0].severity, 'HIGH');
  assert.equal(npmOnly[0].cwe, 'CWE-1321');
  const uvOnly = list.find((f) => /made-up record/.test(f.title))!;
  assert.equal(uvOnly.severity, 'CRITICAL', 'a KEV alias escalates a uv audit record');
  assert.equal(uvOnly.source, 'kev');
  assert.match(uvOnly.evidence, /reported by uv audit only/);
  assert.match(r.err, /npm audit \(package-lock\.json\): 5 advisories, 1 not already found through OSV/);
  assert.match(r.err, /uv audit \(py\/uv\.lock\): 9 records \(schema preview\), 1 not already found/);
  // offline skips both
  const off = fakeTools({ onPath: ['npm', 'uv'], http: fixtureHttp() });
  await run(makeHome(), ['scan', 'deps', '--offline'], { cwd: repo, scanTools: off });
  assert.equal(off.calls.length, 0);
  // a lockfile with a private-registry package is never handed to its auditor
  write(repo, { 'package-lock.json': lock({ lodash: { version: '4.17.20' }, 'private-thing': { version: '2.0.0', resolved: 'https://npm.corp.example/p/-/p-2.0.0.tgz' } }) });
  const priv = fakeTools({ onPath: ['npm'], http: fixtureHttp(), exec: () => ({ code: 0, stdout: '{}', stderr: '' }) });
  const pr = await run(makeHome(), ['scan', 'deps'], { cwd: repo, scanTools: priv });
  assert.equal(priv.calls.length, 0);
  assert.match(pr.err, /npm audit \(package-lock\.json\): skipped, because it would send the names of 1 package not from the public registry/);
});
