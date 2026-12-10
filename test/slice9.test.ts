// Slice 9 in throwaway homes: snowy sync (instructions, skill-links, the folded Slice 3
// pieces), its undo, user edits, and its refusals.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, journalLines, snapshot, tempDir } from './helpers.ts';
import { AGENTS_MD, CLAUDE_MD, KEPT, PERSONAL, PERSONAL_SKILL, SAMPLE_OVERLAY, THIRD_PARTY, lockFor, makeSlice9Home, personalRepo, run9, TEST_REPO } from './slice9-helpers.ts';
import { genCodexAgents } from '../src/plugin/gen.ts';

const claudeMd = (h: string): string => fs.readFileSync(path.join(h, '.claude', 'CLAUDE.md'), 'utf8');
const agentsMd = (h: string): string => fs.readFileSync(path.join(h, '.codex', 'AGENTS.md'), 'utf8');
const lock = (h: string): any => JSON.parse(fs.readFileSync(path.join(h, '.agents', '.skill-lock.json'), 'utf8'));
const linkOf = (p: string): string | null => (fs.lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink() ? fs.readlinkSync(p) : null);
/** the home minus snowy's own data (journal, backups, owned.json) */
const homeState = (h: string): Record<string, string> => snapshot(h, (rel) => rel === '.local' || rel.startsWith('.local/'));

test('slice9 1. --dry-run writes nothing, not even the journal', async () => {
  const repo = personalRepo();
  const home = makeSlice9Home({ repo });
  const before = snapshot(home);
  let out = '';
  for (const argv of [['sync', '--dry-run'], ['sync', '--dry-run', '--replace', PERSONAL_SKILL], ['apply', 'slice9', '--dry-run'], ['switch', 'instructions', 'on', '--dry-run'], ['switch', 'skill-links', 'on', '--dry-run', '--replace', PERSONAL_SKILL], ['switch', 'instructions', 'off', '--dry-run'], ['switch', 'skill-links', 'off', '--dry-run']]) {
    const r = await run9(home, argv, { repo });
    out += r.out + r.err;
  }
  assert.deepEqual(snapshot(home), before);
  assert.match(out, /instructions: ~\/\.claude\/CLAUDE\.md: wrap the instructions already there in snowy:instructions markers/);
  assert.match(out, /^\+<!-- snowy:instructions:begin -->$/m);
  assert.match(out, /~\/\.agents\/skills\/caveman: would move the identical folder into the backup folder, then link -> shared\/skills\/caveman/);
});

test('slice9 2. first sync on a home like the real one: markers only, links, a refusal for the differing copy', async () => {
  const repo = personalRepo();
  const home = makeSlice9Home({ repo });
  const refused = await run9(home, ['sync'], { repo });
  assert.equal(refused.code, 1);
  assert.match(refused.err, new RegExp(`~/\\.agents/skills/${PERSONAL_SKILL} is a folder that differs from the repo \\(SKILL\\.md \\(differs\\)\\)`));
  assert.match(refused.err, new RegExp(`--replace ${PERSONAL_SKILL}`));
  // the instructions piece still ran; the skills were left exactly as they were
  assert.equal(claudeMd(home), `<!-- snowy:instructions:begin -->\n${PERSONAL}<!-- snowy:instructions:end -->\n${CLAUDE_MD.slice(PERSONAL.length)}`);
  assert.equal(agentsMd(home), `<!-- snowy:instructions:begin -->\n${PERSONAL}<!-- snowy:instructions:end -->\n\n${AGENTS_MD}`, 'Codex gets the same rules, at the top');
  for (const n of [...KEPT, PERSONAL_SKILL]) assert.equal(linkOf(path.join(home, '.agents', 'skills', n)), null);
  const ok = await run9(home, ['sync', '--replace', PERSONAL_SKILL], { repo });
  assert.equal(ok.code, 0, ok.err);
  for (const n of [...KEPT, PERSONAL_SKILL]) {
    assert.equal(linkOf(path.join(home, '.agents', 'skills', n)), path.join(repo, 'shared', 'skills', n));
    assert.equal(linkOf(path.join(home, '.claude', 'skills', n)), `../../.agents/skills/${n}`, 'the existing Claude links stay');
    assert.ok(fs.existsSync(path.join(home, '.claude', 'skills', n, 'SKILL.md')), `${n} resolves through both links`);
  }
  assert.deepEqual(lock(home).skills, {}, "the skills CLI's lock no longer lists them");
  assert.deepEqual(lock(home).dismissed, { findSkillsPrompt: true });
  assert.ok(fs.existsSync(path.join(home, '.claude', 'skills', 'synced', 'bucket-1', 'pdf', 'SKILL.md')), 'synced/ untouched');
});

test('slice9 3. a second sync changes nothing; on → off is byte-identical (switches, then uninstall)', async () => {
  const repo = personalRepo();
  const home = makeSlice9Home({ repo });
  const before = homeState(home);
  assert.equal((await run9(home, ['sync', '--replace', PERSONAL_SKILL], { repo })).code, 0);
  const n = journalLines(home).length;
  const again = await run9(home, ['sync'], { repo });
  assert.equal(again.code, 0, again.err);
  assert.equal(journalLines(home).length, n, 'second sync journals nothing');
  assert.match(again.out, /instructions: ~\/\.claude\/CLAUDE\.md is current/);
  assert.match(again.out, /skill-links: nothing to change/);
  for (const piece of ['skill-links', 'instructions']) assert.equal((await run9(home, ['switch', piece, 'off'], { repo })).code, 0);
  assert.deepEqual(homeState(home), before);
  // and once more through uninstall
  assert.equal((await run9(home, ['sync', '--replace', PERSONAL_SKILL], { repo })).code, 0);
  assert.notDeepEqual(homeState(home), before);
  assert.equal((await run9(home, ['uninstall'], { repo })).code, 0);
  assert.deepEqual(homeState(home), before);
});

test('slice9 4. a fresh home: CLAUDE.md is made, folders made for the links go again on undo', async () => {
  const home = makeSlice9Home({ claudeMd: null, agentsMd: null });
  fs.rmSync(path.join(home, '.agents'), { recursive: true });
  fs.rmSync(path.join(home, '.claude', 'skills'), { recursive: true });
  const before = homeState(home);
  const r = await run9(home, ['sync'], { overlay: SAMPLE_OVERLAY });
  assert.equal(r.code, 0, r.err);
  assert.ok(claudeMd(home).startsWith('<!-- snowy:instructions:begin -->\n# Personal preferences'));
  assert.match(agentsMd(home), /^<!-- snowy:instructions:begin -->\n# Personal preferences\n[\s\S]*\n## Work notes \(sample overlay\)/);
  assert.equal(linkOf(path.join(home, '.agents', 'skills', 'herdr')), path.join(TEST_REPO(), 'shared', 'skills', 'herdr'));
  assert.equal((await run9(home, ['uninstall'])).code, 0);
  assert.deepEqual(homeState(home), before);
  assert.ok(!fs.existsSync(path.join(home, '.agents')));
});

test('slice9 5. a user edit since the sync is kept', async () => {
  const home = makeSlice9Home();
  assert.equal((await run9(home, ['sync'])).code, 0);
  // an edit outside the block: a content change still updates the block, and the edit stays
  fs.appendFileSync(path.join(home, '.claude', 'CLAUDE.md'), '\nMy own line.\n');
  const up = await run9(home, ['sync'], { overlay: SAMPLE_OVERLAY });
  assert.equal(up.code, 0, up.err);
  assert.match(up.out, /instructions: ~\/\.claude\/CLAUDE\.md: update the instructions block/);
  assert.match(claudeMd(home), /## Work notes \(sample overlay\)/);
  assert.ok(claudeMd(home).endsWith('\nMy own line.\n'));
  // off with the edit present: only snowy's part goes, the edit and the other blocks stay
  const off = await run9(home, ['switch', 'instructions', 'off']);
  assert.equal(off.code, 0);
  assert.equal(claudeMd(home), CLAUDE_MD + '\nMy own line.\n');
  assert.match(off.err, /undoing only snowy's part/);
  // an edit inside the block: sync refuses that file and leaves it alone
  assert.equal((await run9(home, ['sync'])).code, 0);
  const edited = claudeMd(home).replace('Hand long, independent parts', 'Hand long, separate parts');
  fs.writeFileSync(path.join(home, '.claude', 'CLAUDE.md'), edited);
  const r = await run9(home, ['sync'], { overlay: SAMPLE_OVERLAY });
  assert.equal(r.code, 1);
  assert.match(r.err, /refusing to sync ~\/\.claude\/CLAUDE\.md: its snowy:instructions block was edited since snowy wrote it/);
  assert.equal(claudeMd(home), edited);
  const doc = await run9(home, ['doctor', '--json']);
  const t = JSON.parse(doc.out).slice9.targets.find((x: any) => x.target === '~/.claude/CLAUDE.md');
  assert.equal(t.drift, 1);
  assert.equal(t.note, 'block edited by hand (sync refuses it)');
});

test('slice9 6. refusals: an unowned file, folder or link in a link spot stops skill-links before it writes', async () => {
  const cases: { what: RegExp; make: (spot: string) => void }[] = [
    { what: /a file/, make: (spot) => (fs.rmSync(spot, { recursive: true }), fs.writeFileSync(spot, 'not a skill\n')) },
    { what: /a symlink to \/nowhere\/else/, make: (spot) => (fs.rmSync(spot, { recursive: true }), fs.symlinkSync('/nowhere/else', spot)) },
    { what: /a folder that differs from the repo \(extra\.md \(only here\)\)/, make: (spot) => fs.writeFileSync(path.join(spot, 'extra.md'), 'mine\n') },
  ];
  for (const c of cases) {
    const home = makeSlice9Home();
    const spot = path.join(home, '.agents', 'skills', 'caveman');
    c.make(spot);
    const before = snapshot(home);
    const r = await run9(home, ['switch', 'skill-links', 'on']);
    assert.equal(r.code, 1);
    assert.match(r.err, new RegExp(`skill-links: ~/\\.agents/skills/caveman is ${c.what.source}, not snowy's link`));
    assert.match(r.err, /refusing; nothing was changed/);
    assert.deepEqual(snapshot(home), before, 'nothing written, not even the journal');
    // --replace moves it into the backup folder, and off puts it back exactly
    assert.equal((await run9(home, ['switch', 'skill-links', 'on', '--replace', 'caveman'])).code, 0);
    assert.equal(linkOf(spot), path.join(TEST_REPO(), 'shared', 'skills', 'caveman'));
    assert.equal((await run9(home, ['switch', 'skill-links', 'off'])).code, 0);
    const after = snapshot(home, (rel) => rel === '.local' || rel.startsWith('.local/'));
    const want = Object.fromEntries(Object.entries(before).filter(([rel]) => !(rel === '.local' || rel.startsWith('.local/'))));
    assert.deepEqual(after, want);
  }
});

test('slice9 7. sync refreshes the Slice 3 pieces that are on and leaves switched-off ones off', async () => {
  const home = makeSlice9Home();
  assert.equal((await run9(home, ['apply', 'slice3'])).code, 0);
  const dir = path.join(home, '.codex', 'agents');
  const [first] = genCodexAgents(ROOT);
  fs.rmSync(path.join(dir, first.rel));
  const r = await run9(home, ['sync']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /snowy-agents-codex: write ~\/\.codex\/agents\/snowy-implementer\.toml/);
  assert.equal(fs.readFileSync(path.join(dir, first.rel), 'utf8'), first.text);
  assert.match(r.out, /snowy-plugin-claude: nothing to change/);
  assert.equal((await run9(home, ['switch', 'snowy-agents-codex', 'off'])).code, 0);
  const r2 = await run9(home, ['sync']);
  assert.match(r2.out, /snowy-agents-codex: off, so not synced/);
  assert.ok(!fs.existsSync(path.join(dir, first.rel)));
});

test('slice9 8. doctor: drift per target before and after, with layers', async () => {
  const repo = personalRepo();
  const home = makeSlice9Home({ repo, personalSame: true });
  const pre = JSON.parse((await run9(home, ['doctor', '--json'], { repo })).out).slice9;
  assert.equal(pre.available, true);
  const by = (s: any, t: string) => s.targets.find((x: any) => x.target === t);
  assert.equal(by(pre, '~/.claude/CLAUDE.md').drift, 1);
  assert.equal(by(pre, '~/.codex/AGENTS.md').drift, 1, 'Codex gets the same rules, not there yet');
  assert.equal(by(pre, '~/.agents/skills').drift, KEPT.length + 1);
  assert.equal(by(pre, '~/.claude/skills').drift, 0, 'the relative Claude links already resolve through ~/.agents/skills');
  assert.ok(pre.total > 0);
  assert.equal((await run9(home, ['sync'], { repo })).code, 0);
  const text = (await run9(home, ['doctor'], { repo })).out;
  assert.match(text, /^Source of truth \(Slice 9\)/m);
  assert.match(text, /ok {4}~\/\.claude\/CLAUDE\.md: drift 0 \(block current\)/);
  assert.match(text, /claude\/CLAUDE\.md {2}\[personal\] {2}in the block/);
  assert.match(text, /snowy:turns block {2}\[core\] {2}owned by `snowy switch turns`/);
  assert.match(text, /caveman {2}\[third-party, JuliusBrussee\/caveman@4c7c112 \(Apache-2\.0\)\] {2}linked/);
  assert.match(text, new RegExp(`${PERSONAL_SKILL} {2}\\[personal\\] {2}linked`));
  assert.match(text, /ok {4}total drift 0/);
});

test('slice9 9. the skills CLI lock keeps entries snowy does not link; off puts its entries back in place', async () => {
  const home = makeSlice9Home();
  const text = lockFor(['other-skill', ...THIRD_PARTY]);
  fs.writeFileSync(path.join(home, '.agents', '.skill-lock.json'), text);
  assert.equal((await run9(home, ['switch', 'skill-links', 'on'])).code, 0);
  assert.deepEqual(Object.keys(lock(home).skills), ['other-skill']);
  assert.equal((await run9(home, ['switch', 'skill-links', 'off'])).code, 0);
  assert.equal(fs.readFileSync(path.join(home, '.agents', '.skill-lock.json'), 'utf8'), text);
});

test('slice9 10. snowy gen --check stays clean with the Slice 9 content in the repo', async () => {
  const r = await run9(tempDir('home-'), ['gen', '--check']);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /gen: generated files match their sources/);
});
