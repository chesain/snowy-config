// When Finder is blocked (macOS Automation denied, -1743) or times out, cleanup falls back to a
// plain move into the Trash folder, journals it, and `uninstall` can still bring everything back.
// A fake "real home" whose paths all sit in a temp folder: nothing outside it is touched.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeHome, envFor, NOW } from './helpers.ts';
import { resolvePaths } from '../src/core/paths.ts';
import { cleanupCcdeck } from '../src/slice1/ops.ts';
import { readJournal } from '../src/core/journal.ts';

test('Finder denied: the rest move straight into the Trash folder, journaled', () => {
  const home = makeHome({ settings: '{}\n', leftovers: true });
  const real = resolvePaths(envFor(home));
  const paths = { ...real, isRealHome: true };
  const out: string[] = [];
  const err: string[] = [];
  let calls = 0;
  const osascript = (): string => {
    calls++;
    throw Object.assign(new Error('Command failed'), { stderr: 'execution error: Not authorized to send Apple events to Finder. (-1743)' });
  };
  const o = { out: (s: string) => out.push(s), raw: (s: string) => out.push(s), err: (s: string) => err.push(s), secrets: new Set<string>() };

  const code = cleanupCcdeck({ paths, o, osascript, now: () => NOW }, false);

  assert.equal(code, 0);
  assert.equal(calls, 1, 'Finder is tried once, then the fallback handles every item');
  assert.match(err.join('\n'), /Finder unavailable/);
  for (const rel of ['Library/Application Support/ccdeck', 'Library/Logs/ccdeck', '.agents-deck', '.claude/agent-dag']) {
    assert.equal(fs.existsSync(path.join(home, rel)), false, `${rel} moved`);
  }
  assert.ok(fs.existsSync(path.join(home, 'Library/Logs/other-app')), 'unrelated folders stay');
  const trash = readJournal(paths).filter((r) => r.op === 'trash');
  assert.equal(trash.length, 6);
  for (const r of trash) {
    assert.equal(r.details.method, 'move');
    assert.ok(r.details.to && r.details.to.startsWith(path.join(home, '.Trash')), 'lands in the temp Trash');
    assert.ok(fs.existsSync(r.details.to));
  }
});
