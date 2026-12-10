// The repo's own .codex/config.toml (Codex sessions in this repo): it must load in any Codex
// home, with or without snowy's `snowy` profile, and deny what that profile denies.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT, tempDir } from './helpers.ts';

const CONFIG = fs.readFileSync(path.join(ROOT, '.codex', 'config.toml'), 'utf8');
const lines = (text: string) => text.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));

test('it denies the same paths as the snowy profile (codex/deny.txt)', () => {
  const want = lines(fs.readFileSync(path.join(ROOT, 'codex', 'deny.txt'), 'utf8')).map((p) => `"${p}" = "deny"`);
  assert.deepEqual(lines(CONFIG).filter((l) => l.endsWith('= "deny"')), want);
});

const codexThere = spawnSync('codex', ['--version'], { encoding: 'utf8' }).status === 0;

test('Codex loads it in a home without snowy and in one with the snowy profile', { skip: !codexThere && 'codex is not installed' }, () => {
  for (const withSnowy of [false, true]) {
    const home = tempDir('codex-proj-');
    const profile = withSnowy ? 'default_permissions = "snowy"\n\n[permissions.snowy]\nextends = ":workspace"\n\n' : '';
    fs.writeFileSync(path.join(home, 'config.toml'), `${profile}[projects."${ROOT}"]\ntrust_level = "trusted"\n`);
    const r = spawnSync('codex', ['features', 'list'], { cwd: ROOT, env: { ...process.env, CODEX_HOME: home }, encoding: 'utf8' });
    assert.equal(r.status, 0, `${withSnowy ? 'with' : 'without'} snowy: ${r.stderr}`);
    assert.match(r.stdout, /^network_proxy\s+\S+\s+true$/m, 'the repo config is the one loaded');
  }
});
