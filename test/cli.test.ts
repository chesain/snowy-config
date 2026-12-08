import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT, SECRET, envFor, makeHome, readSettings } from './helpers.ts';

const BIN = path.join(ROOT, 'bin', 'snowy');
const sh = (bin: string, args: string[], env: NodeJS.ProcessEnv) => spawnSync(bin, args, { env, encoding: 'utf8' });

test('launcher: help, version, usage errors and exit codes', () => {
  const env = envFor(makeHome());
  const help = sh(BIN, ['--help'], env);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /snowy apply slice1/);
  assert.equal(help.stderr, '', 'no experimental warnings');
  assert.equal(sh(BIN, ['--version'], env).stdout.trim(), '0.1.0');
  assert.equal(sh(BIN, [], env).status, 2);
  for (const bad of [['frobnicate'], ['switch', 'dead-hooks'], ['switch', 'x', 'on'], ['doctor', '--dry-run'], ['apply', 'slice1', '--force'], ['backup', 'restore']]) {
    const r = sh(BIN, bad, env);
    assert.equal(r.status, 2, bad.join(' '));
    assert.match(r.stderr, /^snowy: /);
  }
});

test('launcher follows a symlink and runs a full apply/uninstall in a temp home', () => {
  const home = makeHome({ leftovers: true });
  const link = path.join(home, 'bin-link', 'snowy');
  fs.mkdirSync(path.dirname(link));
  fs.symlinkSync(BIN, link);
  const env = envFor(home);
  const before = readSettings(home);
  const a = sh(link, ['apply', 'slice1'], env);
  assert.equal(a.status, 0, a.stderr);
  const c = sh(link, ['cleanup', 'ccdeck'], env);
  assert.equal(c.status, 0);
  const u = sh(link, ['uninstall'], env);
  assert.equal(u.status, 0, u.stderr);
  assert.equal(readSettings(home), before);
  for (const r of [a, c, u]) assert.ok(!(r.stdout + r.stderr).includes(SECRET));
});

test('launcher refuses an old node', () => {
  const dir = fs.mkdtempSync(path.join(makeHome(), 'fake-node-'));
  const fake = path.join(dir, 'node');
  fs.writeFileSync(fake, '#!/bin/sh\necho v22.17.1\n', { mode: 0o755 });
  const r = sh(BIN, ['--help'], { ...envFor(dir), SNOWY_NODE: fake });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /22\.17\.1 is too old/);
});

test('cleanup refusal exits 1 through the launcher', () => {
  const home = makeHome({ leftovers: true });
  const r = sh(BIN, ['cleanup', 'ccdeck'], envFor(home));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /refusing/);
});
