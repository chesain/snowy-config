import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { FIX, NOW, SECRET, makeHome, run } from './helpers.ts';
import { hookCost } from '../src/safety/doctor.ts';

const PROJECTS = path.join(FIX, 'projects');

test('9. hook cost: counts, median, p90, errors and cancels per event and chain', async () => {
  const hc = await hookCost(PROJECTS, 7, NOW);
  assert.equal(hc.files, 2);
  assert.equal(hc.records, 9, 'old record, additional_context, user text and bad JSON are skipped');
  const row = (event: string, hook: string) => hc.rows.find((r) => r.event === event && r.hook === hook);
  assert.deepEqual(row('PreToolUse', 'ccdeck'), { event: 'PreToolUse', hook: 'ccdeck', count: 4, median: 1400, p90: 3000, errors: 0, cancelled: 1 });
  assert.deepEqual(row('SessionStart', 'herdr'), { event: 'SessionStart', hook: 'herdr', count: 1, median: 50, p90: 50, errors: 0, cancelled: 0 });
  assert.deepEqual(row('SessionStart', 'format-on-save.sh'), { event: 'SessionStart', hook: 'format-on-save.sh', count: 1, median: 20, p90: 20, errors: 1, cancelled: 0 });
  assert.deepEqual(row('PostToolUse', '<none>'), { event: 'PostToolUse', hook: '<none>', count: 1, median: null, p90: null, errors: 0, cancelled: 1 });
  assert.deepEqual(row('Stop (summary)', 'ccdeck'), { event: 'Stop (summary)', hook: 'ccdeck', count: 1, median: 1100, p90: 1100, errors: 1, cancelled: 0 });
  assert.deepEqual(row('Stop (summary)', 'cc-status'), { event: 'Stop (summary)', hook: 'cc-status', count: 1, median: 30, p90: 30, errors: 0, cancelled: 0 });
  assert.deepEqual(row('SubagentStop', 'cc-status')?.count, 1);
  assert.equal(hc.rows.length, 7);
  // a 60-day window picks up the old record too
  const wide = await hookCost(PROJECTS, 60, NOW);
  assert.equal(wide.rows.find((r) => r.event === 'PreToolUse' && r.hook === 'ccdeck')?.count, 5);
});

test('doctor: hook table, deny status, leftovers, managed flags, hook cost; prints no content', async () => {
  const home = makeHome({ leftovers: true });
  fs.cpSync(PROJECTS, path.join(home, '.claude', 'projects'), { recursive: true });
  const managed = path.join(home, 'Library', 'Application Support', 'ClaudeCode', 'managed-settings.json');
  fs.mkdirSync(path.dirname(managed), { recursive: true });
  fs.writeFileSync(managed, JSON.stringify({ allowManagedHooksOnly: true, permissions: { deny: ['Read(//etc/x)', 'Bash(curl:*)', 'WebFetch'] }, env: { ORG_TOKEN: 'org-secret-xyz' } }));
  const r = await run(home, ['doctor', '--json']);
  assert.equal(r.code, 0, r.err);
  const rep = JSON.parse(r.out);
  assert.deepEqual(rep.hooks.totals, { ccdeck: 13, 'cc-status': 10, herdr: 1, other: 1 });
  assert.equal(rep.hooks.legacy, 23);
  assert.deepEqual(rep.hooks.rows.find((x: any) => x.event === 'PostToolUse').other, ['format-on-save.sh']);
  assert.equal(rep.deny.expected, 8);
  assert.equal(rep.deny.present, 1);
  assert.deepEqual(rep.managed, { path: managed, exists: true, readable: true, allowManagedHooksOnly: true, allowManagedPermissionRulesOnly: false, denyCount: 3 });
  assert.equal(rep.leftovers.filter((l: any) => l.exists).length, 6);
  assert.ok(rep.leftovers.every((l: any) => l.exists === (l.bytes > 0)));
  assert.equal(rep.hookCost.records, 9);

  const text = await run(home, ['doctor']);
  assert.match(text.out, /WARN {2}legacy entries \(ccdeck \+ cc-status\): 23/);
  assert.match(text.out, /allowManagedHooksOnly: true/);
  assert.match(text.out, /PreToolUse\s+ccdeck\s+4\s+1400\s+3000\s+0\s+1/);
  for (const bad of [SECRET, 'org-secret-xyz', 'PROMPT-TEXT', 'agent-dag/hook.js', 'deck.db']) {
    assert.ok(!text.out.includes(bad) && !r.out.includes(bad), `printed ${bad}`);
  }

  await run(home, ['apply', 'slice1']);
  const off = JSON.parse((await run(home, ['doctor', '--json'])).out);
  assert.equal(off.deny.addedBySnowy, 0, 'the read denies are opt-in');
  assert.deepEqual(off.envMask.deny, { expected: 7, present: 0 });
  assert.equal(off.journal.active, 8, 'slice1: the dead-hooks edit, the snowy link and 6 trash moves');
  const offText = (await run(home, ['doctor'])).out;
  assert.match(offText, /info {2}off, as in Claude's defaults \(opt-in: `snowy switch cred-deny on`\); you have 1 of its 8 rules yourself/);
  assert.match(offText, /info {2}\.env rules off, as in Claude's defaults \(opt-in: `snowy switch env-mask on`\)/);
  assert.doesNotMatch(offText, /missing: Read/);
  for (const piece of ['cred-deny', 'env-mask']) await run(home, ['switch', piece, 'on']);
  const after = JSON.parse((await run(home, ['doctor', '--json'])).out);
  assert.equal(after.hooks.legacy, 0);
  assert.equal(after.deny.missing.length, 0);
  assert.equal(after.deny.addedBySnowy, 7);
  assert.equal(after.leftovers.filter((l: any) => l.exists).length, 0);
  assert.equal(after.journal.active, 10, "slice1: 3 settings edits, the snowy link and 6 trash moves");
  assert.deepEqual(after.envMask.deny, { expected: 7, present: 7 });
  assert.deepEqual(after.envMask.ask, { expected: 2, present: 2 });
  assert.equal(after.envMask.claudeMd, 'absent', 'env-mask no longer writes CLAUDE.md');
  assert.equal(after.envMask.link.state, 'ours');
  assert.equal(rep.envMask.link.state, 'absent');
  assert.equal(rep.envMask.claudeMd, 'absent');
});

test('doctor is read-only and works with no settings file', async () => {
  const home = makeHome({ settings: null });
  const r = await run(home, ['doctor', '--days', '3']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /file does not exist/);
  assert.match(r.out, /last 3 days/);
  assert.deepEqual(fs.readdirSync(home), ['.claude']);
  assert.equal((await run(home, ['doctor', '--days', 'x'])).code, 2);
});
