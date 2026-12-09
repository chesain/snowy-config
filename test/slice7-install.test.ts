// Slice 7 install pieces and doctor: `snowy switch herdr|notify on|off` journal round trips in
// pipeline.json (fresh and with user content), --dry-run, `apply slice7`, the place of slice7 in
// `install` (after slice5, before slice8) and `uninstall`, `herdr off` releasing the panes in
// snowy's state file through an injected herdr (a trial home never calls herdr), and the doctor
// section (consumer state, panes, notifications sent and suppressed by reason in the last day).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { NOW, envFor, journalLines, makeHome, run, snapshot } from './helpers.ts';
import { fullSnapshot, isSnowyData } from './slice2-helpers.ts';
import { resolvePaths } from '../src/core/paths.ts';
import type { HerdrCaller } from '../src/consumers/herdr-tokens.ts';
import { herdrStateFile, notifyLogDir } from '../src/slice7/config.ts';
import { readHerdrState } from '../src/consumers/herdr-state.ts';
import type { PaneRec } from '../src/consumers/herdr-state.ts';

const pipe = (home: string): string => resolvePaths({ SNOWY_HOME: home }).pipelineConfig;
const json = (f: string): any => JSON.parse(fs.readFileSync(f, 'utf8'));

function fakeCaller(): { caller: HerdrCaller; calls: [string, any][] } {
  const calls: [string, any][] = [];
  return { calls, caller: { call: async (method, params) => (calls.push([method, params]), { ok: true, result: { type: 'ok' } }) } };
}

const rec = (pane: string, mode: PaneRec['mode'], o: Partial<PaneRec> = {}): PaneRec => ({ pane, key: `claude:${pane}`, agent: 'claude', state: 'working', message: null, mode, identity: mode === 'deferred' ? 'herdr:claude' : null, seq: 1, at: NOW.toISOString(), ...o });

test('switch herdr / notify on: one journaled key each; again: nothing; off: byte for byte', async () => {
  const home = makeHome();
  const original = fullSnapshot(home, isSnowyData);
  const on = await run(home, ['switch', 'herdr', 'on']);
  assert.equal(on.code, 0, on.err);
  assert.match(on.err, /event pipeline is not on yet/);
  assert.match(on.out, /herdr: turn on the herdr consumer \(herdr state reporting\) in pipeline\.json/);
  assert.match(on.out, /herdr 0\.9\.5 keeps screen detection for panes whose session identity herdr's own Claude\/Codex hook reported/);
  assert.equal((await run(home, ['switch', 'notify', 'on'])).code, 0);
  assert.deepEqual(json(pipe(home)), { consumers: { herdr: true, notify: true } });
  const recs = journalLines(home).map((l) => JSON.parse(l));
  assert.deepEqual(recs.map((r) => [r.details.feature, r.details.part]), [['herdr', 'pipeline-herdr'], ['notify', 'pipeline-notify']]);
  const n = journalLines(home).length;
  assert.equal((await run(home, ['apply', 'slice7'])).code, 0);
  assert.equal(journalLines(home).length, n, 'nothing new');
  assert.equal((await run(home, ['switch', 'notify', 'off'])).code, 0);
  assert.deepEqual(json(pipe(home)), { consumers: { herdr: true } });
  const off = await run(home, ['switch', 'herdr', 'off']);
  assert.equal(off.code, 0, off.err);
  assert.deepEqual(fullSnapshot(home, isSnowyData), original, 'pipeline.json (and its folder) gone again');
  assert.match((await run(home, ['switch', 'herdr', 'off'])).out, /nothing to undo/);
});

test("user content in pipeline.json survives; a switch the user had set to false comes back as false", async () => {
  const home = makeHome();
  fs.mkdirSync(path.dirname(pipe(home)), { recursive: true });
  const mine = JSON.stringify({ port: 47999, consumers: { turns: true, notify: false }, notify: { rateLimitSec: 60 } }, null, 2) + '\n';
  fs.writeFileSync(pipe(home), mine);
  assert.equal((await run(home, ['apply', 'slice7'])).code, 0);
  assert.deepEqual(json(pipe(home)), { port: 47999, consumers: { turns: true, notify: true, herdr: true }, notify: { rateLimitSec: 60 } });
  // an edit after on: the user turns on fixtures; off undoes only snowy's keys
  const d = json(pipe(home));
  d.consumers.fixtures = true;
  fs.writeFileSync(pipe(home), JSON.stringify(d, null, 2) + '\n');
  assert.equal((await run(home, ['switch', 'notify', 'off'])).code, 0);
  assert.equal((await run(home, ['switch', 'herdr', 'off'])).code, 0);
  assert.deepEqual(json(pipe(home)), { port: 47999, consumers: { turns: true, notify: false, fixtures: true }, notify: { rateLimitSec: 60 } });
  fs.writeFileSync(pipe(home), '[1]');
  const bad = await run(home, ['switch', 'herdr', 'on']);
  assert.equal(bad.code, 1);
  assert.match(bad.err, /not a JSON object/);
});

test('--dry-run writes nothing, for on and for off with panes to release', async () => {
  const home = makeHome();
  const before = snapshot(home);
  const r = await run(home, ['apply', 'slice7', '--dry-run']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^\+ {4}"herdr": true/m);
  assert.match(r.out, /notify: would ask a running daemon to re-read its switches/);
  assert.deepEqual(snapshot(home), before);
  assert.equal((await run(home, ['switch', 'herdr', 'on'])).code, 0);
  const file = herdrStateFile(resolvePaths({ SNOWY_HOME: home }));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ v: 1, panes: [rec('w1:p1', 'reported')], owners: [], sessions: [] }));
  const mid = snapshot(home);
  const { caller, calls } = fakeCaller();
  const d = await run(home, ['switch', 'herdr', 'off', '--dry-run'], { herdrCaller: caller });
  assert.equal(d.code, 0, d.err);
  assert.match(d.out, /herdr: would release 1 pane snowy reported: w1:p1 \(claude working\)/);
  assert.equal(calls.length, 0);
  assert.deepEqual(snapshot(home), mid);
});

test('herdr off releases the panes snowy reported (never the deferred ones); a trial home without a herdr calls nothing', async () => {
  const home = makeHome();
  assert.equal((await run(home, ['switch', 'herdr', 'on'])).code, 0);
  const file = herdrStateFile(resolvePaths({ SNOWY_HOME: home }));
  const saved = { v: 1, panes: [rec('w1:p1', 'reported'), rec('w1:p2', 'reported', { agent: 'codex', state: 'blocked' }), rec('w2:p1', 'deferred')], owners: [['w1:p1', 'claude:w1:p1']], sessions: [] };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(saved));
  const none = await run(home, ['switch', 'herdr', 'off'], { herdrCaller: null });
  assert.equal(none.code, 0, none.err);
  assert.match(none.out, /2 panes left as reported .*herdr is never called outside the real home/);
  assert.equal((await run(home, ['switch', 'herdr', 'on'])).code, 0);
  const { caller, calls } = fakeCaller();
  const off = await run(home, ['switch', 'herdr', 'off'], { herdrCaller: caller });
  assert.equal(off.code, 0, off.err);
  assert.deepEqual(calls.map(([m, p]) => [m, p.pane_id, p.source, p.agent]), [['pane.release_agent', 'w1:p1', 'snowy', 'claude'], ['pane.release_agent', 'w1:p2', 'snowy', 'codex']]);
  assert.ok(calls.every(([, p]) => Number.isSafeInteger(p.seq) && p.seq > Date.parse('2026-01-01') * 1000));
  assert.match(off.out, /herdr: released 2 of 2 panes snowy reported/);
  assert.deepEqual(readHerdrState(file)!.panes.map((p) => [p.pane, p.mode]), [['w2:p1', 'deferred']], 'the state file says snowy holds nothing now');
});

test('install runs slice7 after slice5 and before slice8; uninstall reverts it', async () => {
  const home = makeHome();
  const i = await run(home, ['install'], { env: envFor(home), herdr: null, cc: null });
  assert.equal(i.code, 0, i.err);
  const feats = journalLines(home).map((l) => JSON.parse(l).details?.feature);
  const at = (f: string): number => feats.indexOf(f);
  assert.ok(at('turns') < at('herdr') && at('herdr') < at('notify') && at('notify') < at('tree'), feats.join(' '));
  assert.equal(json(pipe(home)).consumers.herdr, true);
  const u = await run(home, ['uninstall'], { env: envFor(home), herdr: null });
  assert.equal(u.code, 0, u.err);
  assert.equal(fs.existsSync(pipe(home)), false);
});

test('doctor: switches, panes reported and deferred, herdr popups, notifications in the last day by reason', async () => {
  const home = makeHome();
  const paths = resolvePaths({ SNOWY_HOME: home });
  const quiet = await run(home, ['doctor']);
  assert.equal(quiet.code, 0, quiet.err);
  assert.match(quiet.out, /herdr state and notifications \(Slice 7\)\n {2}herdr consumer: off \(default\) in pipeline\.json; daemon stopped\n {4}panes reported \(saved state\): none\n {2}notify consumer: off \(default\)/);
  assert.equal((await run(home, ['apply', 'slice7'])).code, 0);
  fs.mkdirSync(path.dirname(herdrStateFile(paths)), { recursive: true });
  fs.writeFileSync(herdrStateFile(paths), JSON.stringify({ v: 1, panes: [rec('w1:p1', 'reported', { state: 'blocked' }), rec('w2:p1', 'deferred'), rec('w2:p2', 'deferred')], owners: [], sessions: [] }));
  fs.mkdirSync(path.join(home, '.config', 'herdr'), { recursive: true });
  fs.writeFileSync(path.join(home, '.config', 'herdr', 'config.toml'), '[ui]\nsidebar_width = 36\n');
  const log = notifyLogDir(paths);
  fs.mkdirSync(log, { recursive: true });
  const line = (ts: string, o: any): string => JSON.stringify({ ts, agent: 'claude', session: 's', why: 'permission', ...o });
  fs.writeFileSync(path.join(log, '2026-12-07.jsonl'), [line('2026-12-07T08:00:00.000Z', { outcome: 'sent', via: 'macos' }), line('2026-12-07T13:00:00.000Z', { outcome: 'sent', via: 'macos' })].join('\n') + '\n');
  fs.writeFileSync(path.join(log, '2026-12-08.jsonl'), [line('2026-12-08T09:00:00.000Z', { outcome: 'sent', via: 'herdr' }), line('2026-12-08T09:01:00.000Z', { outcome: 'suppressed', reason: 'focused' }), line('2026-12-08T09:02:00.000Z', { outcome: 'suppressed', reason: 'focused' }), line('2026-12-08T09:03:00.000Z', { outcome: 'suppressed', reason: 'rate_limited' })].join('\n') + '\n');
  const r = await run(home, ['doctor']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /herdr consumer: on in pipeline\.json; daemon stopped/);
  assert.match(r.out, /panes reported \(saved state\): w1:p1 claude blocked/);
  assert.match(r.out, /panes deferred to herdr's own identity \(herdr 0\.9\.5 ignores snowy's state there\): herdr:claude 2/);
  assert.match(r.out, /herdr's own popups \(\[ui\.toast\] delivery\): off → snowy notifies every session; at most one per session per 30 s; long-turn "finished": off/);
  assert.match(r.out, /last 24 h: 2 sent \((macos 1, herdr 1|herdr 1, macos 1)\), 3 suppressed \(focused 2, rate_limited 1\)/, 'the 08:00 line of the day before is older than 24 h');
  const j = JSON.parse((await run(home, ['doctor', '--json'])).out);
  assert.deepEqual(j.slice7.notify.day, { sent: 2, via: { macos: 1, herdr: 1 }, suppressed: { focused: 2, rate_limited: 1 } });
  assert.deepEqual(j.slice7.herdr.panes.map((p: any) => p.mode), ['reported', 'deferred', 'deferred']);
});
