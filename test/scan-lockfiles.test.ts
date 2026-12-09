import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { Dep, LockKind } from '../src/scan/lockfiles.ts';
import { lockKind, parseLockfile, parsePackageLock, pep503, splitPnpmKey } from '../src/scan/lockfiles.ts';
import { LOCKS } from './scan-helpers.ts';

const parse = (file: string, kind: LockKind): Dep[] => parseLockfile(kind, fs.readFileSync(path.join(LOCKS, file), 'utf8'));
const brief = (d: Dep[]): string[] => d.map((x) => `${x.name}@${x.version}${x.public ? '' : ` (${x.why})`}${x.dev ? ' dev' : ''}`);
const lineOf = (file: string, n: number | null): string => (n ? fs.readFileSync(path.join(LOCKS, file), 'utf8').split('\n')[n - 1] : '');

test('lockKind picks lockfiles by name and skips node_modules', () => {
  assert.equal(lockKind('package-lock.json'), 'package-lock');
  assert.equal(lockKind('app/npm-shrinkwrap.json'), 'package-lock');
  assert.equal(lockKind('pnpm-lock.yaml'), 'pnpm');
  assert.equal(lockKind('yarn.lock'), 'yarn');
  assert.equal(lockKind('svc/uv.lock'), 'uv');
  assert.equal(lockKind('poetry.lock'), 'poetry');
  assert.equal(lockKind('requirements-dev.txt'), 'requirements');
  assert.equal(lockKind('requirements/base.txt'), 'requirements');
  assert.equal(lockKind('node_modules/x/package-lock.json'), null);
  assert.equal(lockKind('notes.txt'), null);
});

test('package-lock v3: workspaces, links, aliases, git, private registry, nested, dev; version lines', () => {
  const d = parse('package-lock.json', 'package-lock');
  assert.deepEqual(brief(d), [
    '@example/ui@ (link to a local folder)',
    '@types/node@22.10.1 dev',
    'left-pad@1.3.0 dev',
    'local-lib@ (link to a local folder)',
    'lodash@4.17.20',
    'my-git-dep@1.0.0 (git dependency)',
    'private-thing@2.0.0 (private or non-default registry)',
    'string-width@4.2.3', // the alias string-width-cjs resolves to the real name
    'string-width@5.1.2', // nested node_modules
  ]);
  for (const x of d.filter((x) => x.version)) assert.match(lineOf('package-lock.json', x.line), new RegExp(`"version": "${x.version}"`));
  assert.ok(!d.some((x) => x.name === 'fixture-app'), 'the root and workspace folders are not dependencies');
  assert.throws(() => parsePackageLock('{"lockfileVersion":1,"dependencies":{}}'), /only v2 and v3/);
  // no resolved URL: the registry is unknown, so it is never sent
  const bare = parsePackageLock(JSON.stringify({ lockfileVersion: 3, packages: { '': {}, 'node_modules/x': { version: '1.0.0', integrity: 'sha512-x' } } }, null, 2));
  assert.equal(bare[0].public, false);
  assert.match(bare[0].why!, /no resolved URL/);
});

test('pnpm v9, v6 and v5: keys, peer suffixes, tarball, directory and git resolutions, dev', () => {
  assert.deepEqual(brief(parse('pnpm-lock.v9.yaml', 'pnpm')), [
    '@types/prop-types@15.7.13',
    '@types/react@18.3.12',
    'lodash@4.17.20',
    'local-lib@ (local file)',
    'my-git-dep@1.0.0 (git dependency)',
    'private-thing@2.0.0 (private or non-default registry)',
    'string-width@4.2.3',
  ]);
  assert.deepEqual(brief(parse('pnpm-lock.v6.yaml', 'pnpm')), ['lodash@4.17.20', 'react-dom@18.2.0 dev', '@babel/core@7.24.0 dev']);
  assert.deepEqual(brief(parse('pnpm-lock.v5.yaml', 'pnpm')), ['lodash@4.17.20', '@babel/core@7.24.0 dev']);
  const v9 = parse('pnpm-lock.v9.yaml', 'pnpm');
  assert.match(lineOf('pnpm-lock.v9.yaml', v9.find((x) => x.name === 'lodash')!.line), /^ {2}lodash@4\.17\.20:/);
  assert.deepEqual(splitPnpmKey('/@babel/core/7.24.0_supports-color@8.1.1'), { name: '@babel/core', rest: '7.24.0' });
  assert.deepEqual(splitPnpmKey('/react-dom@18.2.0(react@18.2.0)'), { name: 'react-dom', rest: '18.2.0' });
  assert.deepEqual(splitPnpmKey('@types/react@18.3.12'), { name: '@types/react', rest: '18.3.12' });
  assert.equal(parseLockfile('pnpm', "lockfileVersion: '9.0'\n").length, 0, 'no packages section');
});

test('yarn classic: multi-spec headers, scoped names, npm: aliases, git and file deps', () => {
  const d = parse('yarn.classic.lock', 'yarn');
  assert.deepEqual(brief(d), ['@babel/code-frame@7.24.2', 'lodash@4.17.20', 'string-width@4.2.3', 'my-git-dep@1.0.0 (git dependency)', 'local-lib@0.0.1 (no resolved URL)']);
  assert.match(lineOf('yarn.classic.lock', d[1].line), /^ {2}version "4\.17\.20"/);
});

test('yarn berry: npm: and patch: resolutions, workspaces, git; __metadata skipped', () => {
  const d = parse('yarn.berry.lock', 'yarn');
  assert.deepEqual(brief(d), ['@babel/code-frame@7.24.2', 'fixture-app@0.0.0-use.local (workspace)', 'lodash@4.17.20', 'lodash@4.17.20', 'my-git-dep@1.0.0 (git dependency)', 'string-width@4.2.3']);
  assert.match(lineOf('yarn.berry.lock', d[2].line), /^ {2}version: 4\.17\.20/);
});

test('uv.lock: registry, private index, git, editable and virtual sources; PEP 503 names', () => {
  const d = parse('uv.lock', 'uv');
  assert.deepEqual(brief(d), ['fixture-py@0.1.0 (the project itself)', 'pyyaml@5.3.1', 'requests@2.31.0', 'corp-utils@3.1.0 (private or non-default index)', 'mylib@0.2.0 (git dependency)', 'tools@0.0.1 (local file)']);
  assert.match(lineOf('uv.lock', d[1].line), /^version = "5\.3\.1"/);
  assert.equal(pep503('Foo_Bar.baz'), 'foo-bar-baz');
});

test('poetry.lock: default PyPI, legacy private index, git source, dev category', () => {
  assert.deepEqual(brief(parse('poetry.lock', 'poetry')), ['pyyaml@5.3.1', 'pytest@8.3.3 dev', 'internal-sdk@1.4.0 (private or non-default index)', 'forked-lib@0.9.0 (git dependency)']);
});

test('requirements: == and === pins with extras, markers, hashes and continuations; the rest not queryable', () => {
  const d = parse('requirements.txt', 'requirements');
  assert.deepEqual(brief(d), ['django@4.2.0', 'requests@2.31.0', 'pyyaml@5.3.1', 'flask@ (not pinned with ==)', 'mylib@ (direct URL)', 'numpy@ (not pinned with ==)']);
  assert.equal(d[0].line, 2, 'a continued requirement keeps its first line');
  // an extra index makes every package in the file private
  assert.deepEqual(brief(parse('requirements-extra.txt', 'requirements')), ['requests@2.31.0 (the file sets an --extra-index-url)']);
  assert.equal(parseLockfile('requirements', '-i https://pypi.corp.example/simple\nx==1.0\n')[0].public, false);
  assert.equal(parseLockfile('requirements', '-i https://pypi.org/simple\nx==1.0\n')[0].public, true);
});
