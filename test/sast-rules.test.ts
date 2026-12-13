// snowy's own opengrep rules (shared/review/sast-rules/) against their examples in
// test/fixtures/sast/: every `ruleid:` line must match and no `ok:` line may.
// Runs the real opengrep; skipped where it is not installed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT } from './helpers.ts';

const opengrep = spawnSync('opengrep', ['--version'], { encoding: 'utf8' }).status === 0;

test('snowy\'s SAST rules match their examples (opengrep test)', { skip: !opengrep && 'opengrep is not installed' }, () => {
  const r = spawnSync('opengrep', ['test', '--config', path.join(ROOT, 'shared', 'review', 'sast-rules'), path.join(ROOT, 'test', 'fixtures', 'sast')], { encoding: 'utf8', timeout: 120_000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout + r.stderr, /(\d+)\/\1: ✓ All tests passed/);
});
