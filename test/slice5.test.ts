// Slice 5 install piece: `snowy switch turns on|off` (pipeline.json switch and thresholds, the
// instruction block in ~/.claude/CLAUDE.md and ~/.codex/AGENTS.md), dry run, idempotence,
// journal compatibility with Slice 1, 2 and 4 records, user edits surviving `off`, refs left
// alone, and the doctor section.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { journalLines, makeHome, run, snapshot } from './helpers.ts';
import { fakeHerdr, fullSnapshot, isSnowyData, makeSlice2Home } from './slice2-helpers.ts';
import { TURNS_BLOCK } from '../src/slice5/install.ts';
import { DEFAULT_THRESHOLDS } from '../src/turns/config.ts';
import { SID, claude, git, harness, makeRepo, write } from './turns-helpers.ts';

const cfgFile = (home: string): string => path.join(home, '.config', 'snowy', 'pipeline.json');
const agentsMd = (home: string): string => path.join(home, '.codex', 'AGENTS.md');
const claudeMd = (home: string): string => path.join(home, '.claude', 'CLAUDE.md');
const withCodex = (home: string): string => (fs.mkdirSync(path.join(home, '.codex'), { recursive: true }), home);
const text = (f: string): string => fs.readFileSync(f, 'utf8');
const json = (f: string): any => JSON.parse(text(f));

test('turns on: switch and thresholds in pipeline.json, the block in CLAUDE.md, a new snowy-owned AGENTS.md; a second run changes nothing', async () => {
  const home = withCodex(makeHome());
  fs.writeFileSync(claudeMd(home), '# Mine\n');
  const on = await run(home, ['switch', 'turns', 'on']);
  assert.equal(on.code, 0, on.err);
  assert.match(on.err, /event pipeline is not on yet/);
  assert.match(on.out, /turns: create ~\/\.codex\/AGENTS\.md with the turn-size and summary block/);
  assert.deepEqual(json(cfgFile(home)), { consumers: { turns: true }, turns: DEFAULT_THRESHOLDS });
  assert.equal(text(claudeMd(home)), '# Mine\n\n' + TURNS_BLOCK.text + '\n');
  assert.equal(text(agentsMd(home)), TURNS_BLOCK.text + '\n');
  const lines = TURNS_BLOCK.text.split('\n');
  assert.ok(lines.some((l) => l.includes('about 8 files or 400 changed lines')));
  assert.deepEqual(lines.filter((l) => /^ {2}(Changed|Why|Check): /.test(l)).length, 3);
  const recs = journalLines(home).map((l) => JSON.parse(l));
  assert.deepEqual(recs.map((r) => [r.details.feature, r.details.part]), [['turns', 'turns-config'], ['turns', 'claude-md'], ['turns', 'claude-md']]);
  assert.deepEqual(recs.map((r) => r.details.block ?? null), [null, 'turns', 'turns']);
  const n = journalLines(home).length;
  const again = await run(home, ['apply', 'slice5']);
  assert.equal(again.code, 0, again.err);
  assert.equal(journalLines(home).length, n, 'nothing new journaled');
  const owned = json(path.join(home, '.local', 'share', 'snowy', 'owned.json'));
  assert.deepEqual(owned.files[agentsMd(home)].blocks, ['snowy:turns']);
});

test('turns on --dry-run writes nothing and shows each change', async () => {
  const home = withCodex(makeHome());
  const before = snapshot(home);
  const r = await run(home, ['switch', 'turns', 'on', '--dry-run']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^\+ {4}"turns": true$/m);
  assert.match(r.out, /^\+<!-- snowy:turns:begin -->$/m);
  assert.match(r.out, /would ask a running daemon to re-read its switches/);
  assert.deepEqual(snapshot(home), before);
});

test('turns off restores every file byte for byte and leaves snapshots and records alone', async () => {
  const home = withCodex(makeHome());
  fs.writeFileSync(claudeMd(home), '# Mine\n');
  const original = fullSnapshot(home, isSnowyData);
  assert.equal((await run(home, ['switch', 'turns', 'on'])).code, 0);
  // a turn recorded while on
  const repo = makeRepo();
  const h = harness({ home });
  await h.send('claude', 'UserPromptSubmit', claude.prompt(SID.a, repo, 'p-1'));
  write(repo, { 'src/a.ts': 'x\n' });
  await h.send('claude', 'Stop', claude.stop(SID.a, repo));
  await h.stop();
  const refsOn = git(repo, 'for-each-ref', '--format=%(refname)', 'refs/snowy');
  const off = await run(home, ['switch', 'turns', 'off']);
  assert.equal(off.code, 0, off.err);
  assert.match(off.out, /snapshots \(refs\/snowy\/\*\) and turn records stay; `snowy gc --all` removes them/);
  assert.deepEqual(fullSnapshot(home, isSnowyData), original, 'CLAUDE.md, AGENTS.md (gone), pipeline.json (gone) and its folder (gone)');
  assert.equal(git(repo, 'for-each-ref', '--format=%(refname)', 'refs/snowy'), refsOn);
  assert.equal(JSON.parse((await run(home, ['turns', 'list', '--json'])).out).turns.length, 1);
  assert.match((await run(home, ['switch', 'turns', 'off'])).out, /nothing to undo/);
});

test('user content survives: an existing AGENTS.md and pipeline.json, edits after on, tuned thresholds', async () => {
  const home = withCodex(makeHome());
  fs.writeFileSync(agentsMd(home), '# Codex rules\n\nBe brief.\n');
  fs.mkdirSync(path.dirname(cfgFile(home)), { recursive: true });
  fs.writeFileSync(cfgFile(home), JSON.stringify({ port: 47999, consumers: { log: true, fixtures: false } }, null, 2) + '\n');
  assert.equal((await run(home, ['switch', 'turns', 'on'])).code, 0);
  assert.equal(text(agentsMd(home)), '# Codex rules\n\nBe brief.\n\n' + TURNS_BLOCK.text + '\n');
  assert.deepEqual(json(cfgFile(home)), { port: 47999, consumers: { log: true, fixtures: false, turns: true }, turns: DEFAULT_THRESHOLDS });
  // the user edits both files after `on`
  fs.appendFileSync(agentsMd(home), '\nAlso: run tests.\n');
  const cfg = json(cfgFile(home));
  cfg.turns.notice.files = 6;
  cfg.consumers.log = false;
  fs.writeFileSync(cfgFile(home), JSON.stringify(cfg, null, 2) + '\n');
  const off = await run(home, ['switch', 'turns', 'off']);
  assert.equal(off.code, 0, off.err);
  assert.equal(text(agentsMd(home)), '# Codex rules\n\nBe brief.\n\nAlso: run tests.\n');
  const after = json(cfgFile(home));
  assert.deepEqual(after.consumers, { log: false, fixtures: false });
  assert.equal(after.turns.notice.files, 6, 'tuned thresholds stay');
  assert.match(off.err, /kept your edited thresholds/);
});

test('Codex reads AGENTS.override.md first: the block goes there, with a warning; no Codex: skipped; bad config: refused', async () => {
  const home = withCodex(makeHome());
  fs.writeFileSync(path.join(home, '.codex', 'AGENTS.override.md'), '# override\n');
  const r = await run(home, ['switch', 'turns', 'on']);
  assert.match(r.err, /Codex reads ~\/\.codex\/AGENTS\.override\.md instead of AGENTS\.md/);
  assert.match(text(path.join(home, '.codex', 'AGENTS.override.md')), /snowy:turns:begin/);
  assert.equal(fs.existsSync(agentsMd(home)), false);
  const bare = makeHome();
  const b = await run(bare, ['switch', 'turns', 'on']);
  assert.match(b.out, /~\/\.codex does not exist \(Codex not set up\); AGENTS\.md skipped/);
  const bad = makeHome();
  fs.mkdirSync(path.dirname(cfgFile(bad)), { recursive: true });
  fs.writeFileSync(cfgFile(bad), '{ not json');
  const refused = await run(bad, ['switch', 'turns', 'on']);
  assert.equal(refused.code, 1);
  assert.equal(journalLines(bad).length, 0);
});

test('slice 1 + 2 + 4 + 5: turns off returns to the Slice 4 state; uninstall returns to the original, byte for byte', async () => {
  const home = withCodex(makeSlice2Home());
  fs.writeFileSync(path.join(home, '.codex', 'hooks.json'), '{\n  "hooks": {}\n}\n');
  const herdr = fakeHerdr(home);
  const skip = (rel: string): boolean => isSnowyData(rel) || rel === '.Trash' || rel.startsWith('.Trash/');
  const original = fullSnapshot(home, skip);
  for (const s of ['slice1', 'slice2', 'slice4']) assert.equal((await run(home, ['apply', s], { herdr: herdr.run })).code, 0, s);
  const afterSlice4 = fullSnapshot(home, skip);
  const on = await run(home, ['apply', 'slice5'], { herdr: herdr.run });
  assert.equal(on.code, 0, on.err);
  assert.doesNotMatch(on.err, /pipeline is not on/);
  assert.notDeepEqual(fullSnapshot(home, skip), afterSlice4);
  assert.equal((await run(home, ['switch', 'turns', 'off'], { herdr: herdr.run })).code, 0);
  assert.deepEqual(fullSnapshot(home, skip), afterSlice4, 'turns off restores the Slice 4 state');
  assert.equal((await run(home, ['switch', 'turns', 'on'], { herdr: herdr.run })).code, 0);
  const u = await run(home, ['uninstall'], { herdr: herdr.run });
  assert.equal(u.code, 0, u.err);
  assert.deepEqual(fullSnapshot(home, skip), original);
});

test('doctor: switch, blocks, snapshot p50/p95 and last error, refs per repo, records awaiting review', async () => {
  const home = withCodex(makeHome());
  assert.equal((await run(home, ['switch', 'turns', 'on'])).code, 0);
  const repo = makeRepo();
  const h = harness({ home });
  for (const id of ['p-1', 'p-2']) {
    await h.send('claude', 'UserPromptSubmit', claude.prompt(SID.a, repo, id));
    write(repo, { [`${id}.txt`]: id });
    await h.send('claude', 'Stop', claude.stop(SID.a, repo));
  }
  await h.stop();
  fs.appendFileSync(path.join(h.paths.stateDir, 'turns-snapshots.jsonl'), JSON.stringify({ ts: new Date().toISOString(), key: 'k', kind: 'start', ms: 5, partial: false, error: 'git add failed: invented' }) + '\n');
  const j = await run(home, ['doctor', '--json'], { now: () => new Date() });
  assert.equal(j.code, 0, j.err);
  const t = JSON.parse(j.out).turns;
  assert.equal(t.switch, true);
  assert.equal(t.daemon.state, 'stopped');
  assert.deepEqual(t.blocks, { claude: 'present', codex: { file: agentsMd(home), state: 'present', override: false } });
  assert.equal(t.snapshots.n, 4);
  assert.ok(t.snapshots.p50 > 0 && t.snapshots.p95 >= t.snapshots.p50);
  assert.equal(t.snapshots.errors, 1);
  assert.match(t.snapshots.lastError.error, /invented/);
  assert.equal(t.repos.length, 1);
  assert.equal(t.repos[0].refs, 4);
  assert.ok(t.repos[0].bytes > 0);
  assert.equal(t.records, 2);
  assert.equal(t.awaiting, 2);
  const out = await run(home, ['doctor'], { now: () => new Date() });
  assert.match(out.out, /^Turn snapshots \(slice 5\)$/m);
  assert.match(out.out, /consumer: on; daemon stopped/);
  assert.match(out.out, /snapshots \(7 d\): 4, p50 \d+ ms, p95 \d+ ms, 0 partial, 1 errors/);
  assert.match(out.out, /records: 2, 2 awaiting review/);
});
