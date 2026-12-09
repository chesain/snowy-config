// `snowy stats --recalibrate`: a proposal from 90 days of turns; nothing written without --apply;
// --apply changes turns.notice/warn/gate in pipeline.json through the journal, and undo puts back
// what was there (byte for byte, or only snowy's part when the file changed since).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { NOW, journalLines, makeHome, run, snapshot } from './helpers.ts';
import { MARK, at, writeJsonl } from './stats-helpers.ts';
import { propose } from '../src/stats/recalibrate.ts';
import { DEFAULT_THRESHOLDS } from '../src/turns/config.ts';
import type { TurnSize } from '../src/stats/common.ts';

/** 40 Claude turns: turn i (1-40) changes i files and 10·i lines; plus 5 git pulls of 200 files and 5 turns that change nothing. */
function turnsHome(): string {
  const home = makeHome();
  const rows: any[] = [];
  const s = 'dddddddd-4444-4444-8444-444444444444';
  const base = { sessionId: s, cwd: `/tmp/${MARK}`, isSidechain: false };
  const turn = (i: number, files: number, lines: number, pull: boolean): void => {
    const ts = at(NOW, 1 + (i % 80), i);
    rows.push({ ...base, type: 'user', uuid: `u${i}`, promptSource: 'typed', timestamp: ts, message: { role: 'user', content: MARK } });
    const paths = Array.from({ length: files }, (_, k) => `/tmp/${MARK}/${i}-${k}`);
    rows.push({ ...base, type: 'assistant', uuid: `a${i}`, timestamp: ts, message: { id: `m${i}`, role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'tool_use', id: `t${i}`, name: 'Bash', input: { command: pull ? 'git pull' : MARK } }] } });
    if (files) rows.push({ ...base, type: 'user', uuid: `r${i}`, timestamp: ts, toolUseResult: { stdout: MARK, bashEditDiff: { files: paths.map((f, k) => ({ filePath: f, hunks: [{ lines: Array.from({ length: k === 0 ? lines - (files - 1) : 1 }, () => `+${MARK}`) }] })) } }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `t${i}`, content: MARK }] } });
  };
  for (let i = 1; i <= 40; i++) turn(i, i, 10 * i, false);
  for (let i = 41; i <= 45; i++) turn(i, 200, 5000, true);
  for (let i = 46; i <= 50; i++) turn(i, 0, 0, false);
  writeJsonl(path.join(home, '.claude', 'projects', '-tmp-x', `${s}.jsonl`), rows);
  return home;
}

const pipeline = (home: string): string => path.join(home, '.config', 'snowy', 'pipeline.json');

test('recalibrate: proposes thresholds just above p80/p90/p95 and writes nothing without --apply', async () => {
  const home = turnsHome();
  const before = snapshot(home);
  const r = await run(home, ['stats', '--recalibrate']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /last 90 days \(2026-09-09 → 2026-12-08\), 40 turns that changed files \(5 git syncs left out\)/);
  assert.match(r.out, /files per turn: p80 32 · p90 36 · p95 38 · max 40/);
  assert.match(r.out, /notice now 8 files or 400 lines\s+proposed 33 files or 350 lines/);
  assert.match(r.out, /warn {3}now 15 files or 1,000 lines\s+proposed 37 files or 400 lines/);
  assert.match(r.out, /gate {3}now 25 files or 2,500 lines\s+proposed 39 files or 450 lines/);
  assert.match(r.out, /nothing written; add --apply/);
  const j = JSON.parse((await run(home, ['stats', '--recalibrate', '--json'])).out);
  assert.deepEqual(j.proposed, { notice: { files: 33, lines: 350 }, warn: { files: 37, lines: 400 }, gate: { files: 39, lines: 450 } });
  assert.deepEqual([j.changing, j.gitSync, j.applied], [40, 5, null]);
  const dry = await run(home, ['stats', '--recalibrate', '--apply', '--dry-run']);
  assert.equal(dry.code, 0, dry.err);
  assert.match(dry.out, /stats-recalibrate: turns\.notice = 33 files or 350 changed lines/);
  assert.match(dry.out, /\+ {4}"notice": \{/, 'the dry run shows the diff');
  assert.deepEqual(snapshot(home), before, 'no --apply (or --dry-run): nothing written');
  for (const out of [r.out, r.err, JSON.stringify(j), dry.out]) assert.ok(!out.includes(MARK));
  // --days narrows the window: too few turns, so no proposal, and --apply refuses
  const few = await run(home, ['stats', '--recalibrate', '--apply', '--days', '10']);
  assert.equal(few.code, 1);
  assert.match(few.err, /nothing to apply: only \d+ turns changed files in the window \(git syncs left out\); recalibrating needs at least 30/);
  assert.deepEqual(snapshot(home), before);
});

test('recalibrate --apply: journaled; undo restores the bytes, or only snowy part after an edit', async () => {
  const home = turnsHome();
  fs.mkdirSync(path.dirname(pipeline(home)), { recursive: true });
  const original = JSON.stringify({ port: 47615, consumers: { turns: true }, turns: { ...DEFAULT_THRESHOLDS, idle_minutes: 12 } }, null, 2) + '\n';
  fs.writeFileSync(pipeline(home), original);
  const r = await run(home, ['stats', '--recalibrate', '--apply']);
  assert.equal(r.code, 0, r.err);
  const id = /undo with `snowy backup restore (\S+)`/.exec(r.out)![1];
  const after = JSON.parse(fs.readFileSync(pipeline(home), 'utf8'));
  assert.deepEqual(after.turns, { notice: { files: 33, lines: 350 }, warn: { files: 37, lines: 400 }, gate: { files: 39, lines: 450 }, idle_minutes: 12 }, 'other turns keys stay');
  const rec = JSON.parse(journalLines(home).at(-1)!);
  assert.deepEqual([rec.id, rec.details.feature, rec.details.part, rec.target], [id, 'stats-recalibrate', 'turns-thresholds', pipeline(home)]);
  assert.match((await run(home, ['backup', 'list'])).out, /stats-recalibrate on: pace thresholds recalibrated/);
  // applying again changes nothing
  const again = await run(home, ['stats', '--recalibrate', '--apply']);
  assert.match(again.out, /stats-recalibrate: nothing to change/);
  assert.equal(journalLines(home).length, 1);
  // unchanged since: byte-for-byte restore
  assert.equal((await run(home, ['backup', 'restore', id])).code, 0);
  assert.equal(fs.readFileSync(pipeline(home), 'utf8'), original);

  // changed since (another key, and one threshold edited by hand): only snowy's untouched part goes back
  await run(home, ['stats', '--recalibrate', '--apply']);
  const id2 = JSON.parse(journalLines(home).at(-1)!).id;
  const edited = JSON.parse(fs.readFileSync(pipeline(home), 'utf8'));
  edited.consumers.vscode = true;
  edited.turns.gate = { files: 50, lines: 5000 };
  fs.writeFileSync(pipeline(home), JSON.stringify(edited, null, 2) + '\n');
  const undo = await run(home, ['backup', 'restore', id2]);
  assert.equal(undo.code, 0, undo.err);
  assert.match(undo.err, /undoing only snowy's part: restored 2 earlier thresholds, kept 1 you changed since/);
  const now = JSON.parse(fs.readFileSync(pipeline(home), 'utf8'));
  assert.deepEqual(now.turns, { notice: DEFAULT_THRESHOLDS.notice, warn: DEFAULT_THRESHOLDS.warn, gate: { files: 50, lines: 5000 }, idle_minutes: 12 });
  assert.equal(now.consumers.vscode, true);
});

test('recalibrate --apply with no pipeline.json: creates it and its folders; uninstall removes both', async () => {
  const home = turnsHome();
  const before = snapshot(home);
  const r = await run(home, ['stats', '--recalibrate', '--apply', '--json']);
  assert.equal(r.code, 0, r.err);
  const j = JSON.parse(r.out);
  assert.ok(j.applied, 'the journal id');
  assert.match(r.err, /stats-recalibrate: wrote ~\/\.config\/snowy\/pipeline\.json/, 'with --json the write notes go to stderr');
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(pipeline(home), 'utf8'))), ['turns']);
  assert.equal((await run(home, ['uninstall'])).code, 0);
  assert.ok(!fs.existsSync(path.join(home, '.config')), 'the file and the folders it made are gone');
  assert.deepEqual(snapshot(home, (rel) => rel === '.local' || rel.startsWith(`.local${path.sep}`)), before, 'only the journal and backups stay');
});

test('propose: needs 30 changing turns; levels strictly increase even when percentiles tie', () => {
  const t = (files: number, lines: number, gitSync = false): TurnSize => ({ agent: 'codex', start: 0, files, lines, gitSync });
  const few = propose([...Array.from({ length: 29 }, () => t(3, 30)), ...Array.from({ length: 10 }, () => t(0, 0)), t(9, 9, true)], DEFAULT_THRESHOLDS);
  assert.equal(few.proposed, null);
  assert.equal(few.changing, 29);
  const flat = propose(Array.from({ length: 30 }, () => t(2, 100)), DEFAULT_THRESHOLDS);
  assert.deepEqual(flat.proposed, { notice: { files: 3, lines: 150 }, warn: { files: 4, lines: 200 }, gate: { files: 5, lines: 250 } });
});
