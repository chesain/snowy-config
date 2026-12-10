// The npx installer (bin/snowy-config.mjs): clone or update the repo into a folder that stays,
// then run its bin/snowy install. Every run uses a throwaway SNOWY_HOME and clones this
// checkout (SNOWY_REPO_URL), so no network and no real home.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, tempDir } from './helpers.ts';

const INSTALLER = path.join(ROOT, 'bin', 'snowy-config.mjs');
const GIT_ENV = { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' };

function npx(home: string, args: string[]): { code: number; out: string; err: string } {
  const r = spawnSync(process.execPath, [INSTALLER, ...args], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: process.env.HOME, SNOWY_HOME: home, SNOWY_REPO_URL: ROOT, ...GIT_ENV },
  });
  return { code: r.status ?? -1, out: r.stdout, err: r.stderr };
}

/** Every path under dir (folders end with /), sorted; skips the clone's own contents. */
function listing(dir: string, skip = new Set<string>()): string[] {
  const out: string[] = [];
  const walk = (d: string, rel: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (skip.has(r)) continue;
      out.push(e.isDirectory() ? r + '/' : r);
      if (e.isDirectory() && !e.isSymbolicLink()) walk(path.join(d, e.name), r);
    }
  };
  walk(dir, '');
  return out.sort();
}

test('npx installer: help, bad arguments, and a dry run with no clone writes nothing', () => {
  const home = tempDir('npx-');
  const help = npx(home, ['--help']);
  assert.equal(help.code, 0);
  assert.match(help.out, /npx github:chesain\/snowy-config/);
  assert.equal(npx(home, ['--bogus']).code, 2);
  const dry = npx(home, ['--dry-run']);
  assert.equal(dry.code, 0, dry.err);
  assert.match(dry.out, /would clone .* into ~\/snowy-config, then run bin\/snowy install there/);
  assert.deepEqual(listing(home), [], 'a dry run with no clone writes nothing');
});

test('npx installer: clones into ~/snowy-config, then updates it on the next run', () => {
  const home = tempDir('npx-');
  const first = npx(home, ['--no-install']);
  assert.equal(first.code, 0, first.err);
  assert.match(first.out, /cloning .* into ~\/snowy-config/);
  const dir = path.join(home, 'snowy-config');
  for (const f of ['bin/snowy', 'snowy.lock', '.git']) assert.ok(fs.existsSync(path.join(dir, f)), f);
  assert.deepEqual(fs.readdirSync(home), ['snowy-config'], 'only the clone, no install');
  const again = npx(home, ['--no-install']);
  assert.equal(again.code, 0, again.err);
  assert.match(again.out, /using ~\/snowy-config/);
  assert.match(again.out, /updated to [0-9a-f]{7,}/);
  // a local change: no pull, and it says so
  fs.appendFileSync(path.join(dir, 'README.md'), '\nlocal note\n');
  const dirty = npx(home, ['--no-install']);
  assert.equal(dirty.code, 0, dirty.err);
  assert.match(dirty.out, /uncommitted changes; not updating it/);
});

test('npx installer: finds the installed repo through ~/.local/bin/snowy, and --dir wins', () => {
  const home = tempDir('npx-');
  const other = path.join(home, 'code', 'mine');
  execFileSync('git', ['clone', '--quiet', ROOT, other], { env: { ...process.env, ...GIT_ENV } });
  fs.mkdirSync(path.join(home, '.local', 'bin'), { recursive: true });
  fs.symlinkSync(path.join(other, 'bin', 'snowy'), path.join(home, '.local', 'bin', 'snowy'));
  const r = npx(home, ['--no-install']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /found the installed repo ~\/code\/mine/);
  assert.equal(fs.existsSync(path.join(home, 'snowy-config')), false, 'no second clone');
  const d = npx(home, ['--no-install', '--dir', path.join(home, 'elsewhere')]);
  assert.equal(d.code, 0, d.err);
  assert.match(d.out, /cloning .* into ~\/elsewhere/);
});

test('npx installer: refuses a folder that is not a clone, and previews install from an existing one', () => {
  const home = tempDir('npx-');
  fs.mkdirSync(path.join(home, 'snowy-config'));
  fs.writeFileSync(path.join(home, 'snowy-config', 'notes.txt'), 'mine\n');
  const refused = npx(home, []);
  assert.equal(refused.code, 1);
  assert.match(refused.err, /~\/snowy-config exists and is not a snowy-config clone; pass --dir/);
  assert.deepEqual(listing(home), ['snowy-config/', 'snowy-config/notes.txt'], 'nothing written');

  const home2 = tempDir('npx-');
  assert.equal(npx(home2, ['--no-install']).code, 0);
  const before = listing(home2, new Set(['snowy-config']));
  const dry = npx(home2, ['--dry-run']);
  assert.equal(dry.code, 0, dry.err);
  assert.match(dry.out, /dry run: not updating it/);
  assert.match(dry.out, /running ~\/snowy-config\/bin\/snowy install --dry-run/);
  assert.deepEqual(listing(home2, new Set(['snowy-config'])), before, 'the install dry run writes nothing in the home');
});
