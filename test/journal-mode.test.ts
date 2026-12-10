// A transform's details can't clobber the journal's `mode` (the file's permission bits that undo
// restores): a detail key named `mode` once made the restore fail.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { resolvePaths } from '../src/core/paths.ts';
import { editSettings, switchOff } from '../src/safety/ops.ts';
import { envFor, journalLines, makeHome, readSettings, settingsPath } from './helpers.ts';

test("a transform's details.mode never replaces the file mode; undo restores bytes and permissions", () => {
  const home = makeHome();
  fs.chmodSync(settingsPath(home), 0o640);
  const before = readSettings(home);
  const out: string[] = [];
  const ctx = { paths: resolvePaths(envFor(home)), o: { out: (l: string) => void out.push(l), err: (l: string) => void out.push(l) } } as any;
  const rec = editSettings(ctx, 'mode-test', (d) => ({ data: { ...d, x: 1 }, details: { part: 'mode-test', mode: 'on' }, changed: true, summary: [] }), false);
  assert.ok(rec);
  assert.equal(JSON.parse(journalLines(home).at(-1)!).details.mode, 0o640);
  assert.equal(switchOff(ctx, 'mode-test', false), 0);
  assert.equal(readSettings(home), before);
  assert.equal(fs.statSync(settingsPath(home)).mode & 0o777, 0o640);
});
