import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { FIX, ROOT, SECRET, envFor, journalLines, journalPath, readSettings, run, settingsPath, tempDir, snapshot } from './helpers.ts';
import { HERDR_SKILL, KEPT, REMOVED, S2, S2_CLAUDE_MD, S2_LOCK, S2_REGISTRY, S2_SETTINGS, fakeHerdr, isSnowyData, makeSlice2Home, repoCopy, skillMd } from './slice2-helpers.ts';
import { frontmatter } from '../src/prune/doctor.ts';
import { reinsertLockEntries, removeLockEntries } from '../src/prune/pieces.ts';
import { realHerdrRunner } from '../src/prune/herdr.ts';
import { resolvePaths } from '../src/core/paths.ts';
import { ATTRIBUTION_BLOCK } from '../src/prune/pieces.ts';
import { addBlock, addMarkedBlock } from '../src/safety/envmask.ts';
import { editText } from '../src/safety/ops.ts';
import type { Ctx } from '../src/safety/ops.ts';

const GOLD_SETTINGS = fs.readFileSync(path.join(S2, 'settings.golden.json'), 'utf8');
const GOLD_MD = fs.readFileSync(path.join(S2, 'CLAUDE.golden.md'), 'utf8');
const GOLD_LOCK = fs.readFileSync(path.join(S2, 'skill-lock.golden.json'), 'utf8');

const md = (h: string): string => path.join(h, '.claude', 'CLAUDE.md');
const lock = (h: string): string => path.join(h, '.agents', '.skill-lock.json');
const reg = (h: string): string => path.join(h, '.config', 'herdr', 'plugins.json');
const read = (p: string): string => fs.readFileSync(p, 'utf8');
const has = (p: string): boolean => {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
};

async function apply(home: string, extra: Parameters<typeof run>[2] = {}) {
  return run(home, ['apply', 'slice2'], { herdr: fakeHerdr(home).run, ...extra });
}

test('slice2 1. --dry-run writes nothing, not even the journal or state folders', async () => {
  const home = makeSlice2Home();
  const before = snapshot(home);
  const h = fakeHerdr(home);
  const runs = [['apply', 'slice2', '--dry-run'], ['install', '--dry-run'], ...['skills', 'herdr-skill', 'plugins', 'pr-attribution', 'herdr-rule', 'postman-leftovers', 'herdr-plugin'].flatMap((p) => [['switch', p, 'on', '--dry-run'], ['switch', p, 'off', '--dry-run']])];
  let out = '';
  for (const argv of runs) {
    const r = await run(home, argv, { herdr: h.run });
    assert.equal(r.code, 0, `${argv.join(' ')}: ${r.err}`);
    out += r.out;
  }
  assert.deepEqual(snapshot(home), before);
  assert.equal(has(path.join(home, '.local')), false);
  assert.ok(h.calls.every((c) => c[0] === '--skill'), 'dry-run never unlinks the herdr plugin');
  assert.match(out, /cavecrew: would remove link ~\/\.claude\/skills\/cavecrew -> \.\.\/\.\.\/\.agents\/skills\/cavecrew/);
  assert.match(out, /^-\s+"postman@anthropic-plugin-directory": true,$/m);
  assert.doesNotMatch(out, /snowy:attribution:begin/, 'the attribution rule is in claude/CLAUDE.md now');
  assert.match(out, /^\+When I give you a task inside Herdr \(`HERDR_ENV=1`\), give its long/m);
  assert.match(out, /would move the folder ~\/postman \(.*sha256 [0-9a-f]{12}\)/);
  assert.match(out, /would back up ~\/\.config\/herdr\/plugins\.json/);
  // dry-run undo after a real apply writes nothing either
  await apply(home);
  const after = snapshot(home);
  for (const argv of [['uninstall', '--dry-run'], ['switch', 'skills', 'off', '--dry-run'], ['switch', 'herdr-plugin', 'off', '--dry-run']]) assert.equal((await run(home, argv)).code, 0);
  assert.deepEqual(snapshot(home), after);
});

test('slice2 2. apply gives the golden files; kept skills and their links untouched', async () => {
  const home = makeSlice2Home();
  const keptBefore = snapshot(home, (rel) => !/^\.(agents|claude)\/skills\//.test(rel) || REMOVED.some((n) => rel.split('/')[2] === n) || rel.startsWith('.claude/skills/herdr'));
  const h = fakeHerdr(home);
  const r = await run(home, ['apply', 'slice2'], { herdr: h.run });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.err, '');
  assert.equal(readSettings(home), GOLD_SETTINGS);
  assert.equal(read(md(home)), GOLD_MD);
  assert.equal(read(lock(home)), GOLD_LOCK);
  for (const n of REMOVED) {
    assert.equal(has(path.join(home, '.agents', 'skills', n)), false, n);
    assert.equal(has(path.join(home, '.claude', 'skills', n)), false, n);
  }
  const keptAfter = snapshot(home, (rel) => !/^\.(agents|claude)\/skills\//.test(rel) || REMOVED.some((n) => rel.split('/')[2] === n) || rel.startsWith('.claude/skills/herdr'));
  assert.deepEqual(keptAfter, keptBefore);
  for (const n of KEPT) assert.equal(fs.readlinkSync(path.join(home, '.claude', 'skills', n)), `../../.agents/skills/${n}`);
  assert.ok(has(path.join(home, '.claude', 'skills', 'synced', 'bucket-1', 'pdf', 'SKILL.md')));
  assert.ok(has(path.join(home, '.claude', 'skills', '.trash', '1796364423918-x', 'SKILL.md')));
  // herdr: the copy became a link like the others
  assert.equal(fs.readlinkSync(path.join(home, '.claude', 'skills', 'herdr')), '../../.agents/skills/herdr');
  assert.equal(read(path.join(home, '.claude', 'skills', 'herdr', 'SKILL.md')), HERDR_SKILL);
  // postman leftovers and the herdr plugin
  assert.equal(has(path.join(home, 'AGENTS.md')), false);
  assert.equal(has(path.join(home, 'postman')), false);
  assert.deepEqual(JSON.parse(read(reg(home))).map((x: any) => x.plugin_id), ['example.radar']);
  assert.deepEqual(h.calls, [['--skill'], ['plugin', 'unlink', 'testy-cool.herdr-sidebar']]);
  // moved things sit in their record's backup folder; the lock record keeps positions
  const recs = journalLines(home).map((l) => JSON.parse(l));
  const moves = recs.filter((x) => x.op === 'move');
  assert.equal(moves.length, REMOVED.length + 1 + 2);
  for (const m of moves) {
    assert.ok(m.details.to.startsWith(path.join(path.dirname(journalPath(home)), 'backups', m.id) + path.sep), m.details.to);
    assert.ok(has(m.details.to));
  }
  const lockRec = recs.find((x) => x.details?.part === 'skill-lock');
  assert.deepEqual(
    lockRec.details.removed.map((x: any) => [x.name, x.index]),
    REMOVED.filter((n) => Object.hasOwn(JSON.parse(S2_LOCK).skills, n)).map((n) => [n, Object.keys(JSON.parse(S2_LOCK).skills).indexOf(n)]),
  );
  assert.equal(recs.filter((x) => x.op === 'unlink').length, REMOVED.length);
  assert.ok(!has(path.join(home, '.Trash')), 'nothing goes to the Trash');
});

test('slice2 3. running it twice journals nothing the second time', async () => {
  const home = makeSlice2Home();
  assert.equal((await apply(home)).code, 0);
  const n = journalLines(home).length;
  const snap = snapshot(home);
  const r = await apply(home);
  assert.equal(r.code, 0, r.err);
  assert.equal(journalLines(home).length, n);
  assert.deepEqual(snapshot(home), snap);
  assert.match(r.out, /already gone: cavecrew/);
  assert.match(r.out, /herdr-rule: .* already has the new wording/);
});

test('slice2 4. uninstall restores every file, folder and symlink (with its relative target)', async () => {
  const home = makeSlice2Home();
  const before = snapshot(home);
  assert.equal((await apply(home)).code, 0);
  const r = await run(home, ['uninstall']);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.err, '');
  assert.match(r.out, /herdr may need a restart/);
  assert.deepEqual(snapshot(home, isSnowyData), before);
  assert.equal(readSettings(home), S2_SETTINGS);
  assert.equal(read(md(home)), S2_CLAUDE_MD);
  assert.equal(read(lock(home)), S2_LOCK);
  assert.equal(read(reg(home)), S2_REGISTRY);
  // nothing left to undo
  const n = journalLines(home).length;
  assert.match((await run(home, ['uninstall'])).out, /nothing to undo/);
  assert.equal(journalLines(home).length, n);
});

test('slice2 5. user edits after apply survive uninstall (settings.json, CLAUDE.md, lock)', async () => {
  const home = makeSlice2Home();
  assert.equal((await apply(home)).code, 0);
  const s = JSON.parse(readSettings(home));
  s.model = 'sonnet';
  s.enabledPlugins['new@example-marketplace'] = true;
  s.attribution.commit = 'Assisted-by: AI';
  fs.writeFileSync(settingsPath(home), JSON.stringify(s, null, 2) + '\n');
  fs.writeFileSync(md(home), read(md(home)).replace('# Personal preferences\n', '# Personal preferences\n\nPrefer short answers.\n'));
  const l = JSON.parse(read(lock(home)));
  l.lastSelectedAgents.push('zed');
  fs.writeFileSync(lock(home), JSON.stringify(l, null, 2));
  const r = await run(home, ['uninstall']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /settings\.json changed since snowy's pr-attribution edit/);
  assert.match(r.err, /CLAUDE\.md changed since snowy's herdr-rule edit .*put the old line back/);
  assert.match(r.err, /skill-lock\.json changed since snowy's skills edit .*re-inserted 14 lock entries/);
  const want = JSON.parse(S2_SETTINGS);
  want.model = 'sonnet';
  want.enabledPlugins['new@example-marketplace'] = true;
  want.attribution = { commit: 'Assisted-by: AI' };
  assert.equal(readSettings(home), JSON.stringify(want, null, 2) + '\n');
  assert.equal(read(md(home)), S2_CLAUDE_MD.replace('# Personal preferences\n', '# Personal preferences\n\nPrefer short answers.\n'));
  const wantLock = JSON.parse(S2_LOCK);
  wantLock.lastSelectedAgents.push('zed');
  assert.equal(read(lock(home)), JSON.stringify(wantLock, null, 2));
  for (const n of REMOVED) assert.equal(fs.readlinkSync(path.join(home, '.claude', 'skills', n)), `../../.agents/skills/${n}`);
});

test('slice2 6a. refuses when the Claude herdr copy differs or holds other files; nothing changed', async () => {
  for (const variant of ['differs', 'extra'] as const) {
    const home = makeSlice2Home({ herdrCopy: variant === 'differs' ? HERDR_SKILL + '\nlocal edit\n' : HERDR_SKILL });
    if (variant === 'extra') fs.writeFileSync(path.join(home, '.claude', 'skills', 'herdr', 'notes.md'), 'x');
    const before = snapshot(home);
    const h = fakeHerdr(home, HERDR_SKILL + 'newer\n');
    const r = await run(home, ['switch', 'herdr-skill', 'on'], { herdr: h.run });
    assert.equal(r.code, 1);
    assert.match(r.err, variant === 'differs' ? /refusing to replace ~\/\.claude\/skills\/herdr: its SKILL\.md differs/ : /refusing .* "notes\.md" besides SKILL\.md/);
    assert.deepEqual(snapshot(home), before);
    // apply stops at that piece: skills ran before it, plugins did not run
    const a = await run(home, ['apply', 'slice2'], { herdr: h.run });
    assert.equal(a.code, 1);
    assert.equal(has(path.join(home, '.agents', 'skills', 'cavecrew')), false);
    assert.equal(readSettings(home), S2_SETTINGS);
  }
});

test('slice2 6b. drift: herdr --skill output differs, so ~/.agents/skills/herdr/SKILL.md is rewritten and restored', async () => {
  const home = makeSlice2Home();
  const newer = HERDR_SKILL + '\nNew section from herdr 0.9.5.\n';
  const r = await run(home, ['switch', 'herdr-skill', 'on'], { herdr: fakeHerdr(home, newer).run });
  assert.equal(r.code, 0, r.err);
  assert.equal(read(path.join(home, '.agents', 'skills', 'herdr', 'SKILL.md')), newer);
  assert.equal(read(path.join(home, '.claude', 'skills', 'herdr', 'SKILL.md')), newer, 'read through the new link');
  const d = await run(home, ['doctor', '--json'], { herdr: fakeHerdr(home, newer).run });
  assert.equal(JSON.parse(d.out).slice2.herdrSkill.claude, 'linked');
  assert.equal(JSON.parse(d.out).slice2.herdrSkill.drift, 'same');
  await run(home, ['switch', 'herdr-skill', 'off']);
  assert.equal(read(path.join(home, '.agents', 'skills', 'herdr', 'SKILL.md')), HERDR_SKILL);
  assert.ok(fs.lstatSync(path.join(home, '.claude', 'skills', 'herdr')).isDirectory());
});

test('slice2 6c. a skill link pointing elsewhere is left alone; a missing herdr paragraph warns and exits 0', async () => {
  const home = makeSlice2Home({ claudeMd: '# Mine\n\nNo herdr rule here.\n' });
  const link = path.join(home, '.claude', 'skills', 'caveman-help');
  fs.unlinkSync(link);
  fs.symlinkSync('../../my-skills/caveman-help', link);
  const r = await apply(home);
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /warning: skills: ~\/\.claude\/skills\/caveman-help is a symlink to \.\.\/\.\.\/my-skills\/caveman-help, not the link to .*; left alone/);
  assert.match(r.err, /warning: herdr-rule: the herdr paragraph was not found verbatim in ~\/\.claude\/CLAUDE\.md; skipped/);
  assert.equal(fs.readlinkSync(link), '../../my-skills/caveman-help');
  assert.equal(has(path.join(home, '.agents', 'skills', 'caveman-help')), false, 'the folder still moves');
  assert.equal(read(md(home)), '# Mine\n\nNo herdr rule here.\n', 'no attribution block is added any more');
  await run(home, ['uninstall']);
  assert.equal(read(md(home)), '# Mine\n\nNo herdr rule here.\n');
  assert.equal(fs.readlinkSync(link), '../../my-skills/caveman-help');
  assert.ok(has(path.join(home, '.agents', 'skills', 'caveman-help', 'SKILL.md')));
});

test('slice2 6d. herdr-rule off puts the old line back only while the new one is there verbatim', async () => {
  const home = makeSlice2Home();
  await run(home, ['switch', 'herdr-rule', 'on']);
  fs.writeFileSync(md(home), read(md(home)).replace('ordinary subagents', 'plain subagents') + 'tail\n');
  const r = await run(home, ['switch', 'herdr-rule', 'off']);
  assert.equal(r.code, 0);
  assert.match(r.err, /no longer there verbatim; left as is/);
  assert.match(read(md(home)), /plain subagents/);
});

test('slice2 7. adding a kept skill (lean-build) to remove.txt and re-running removes it; uninstall brings it back', async () => {
  const home = makeSlice2Home();
  const before = snapshot(home);
  const repo = repoCopy();
  const env = envFor(home, { SNOWY_REPO_DIR: repo });
  assert.equal((await run(home, ['switch', 'skills', 'on'], { env })).code, 0);
  assert.ok(has(path.join(home, '.agents', 'skills', 'lean-build')));
  fs.appendFileSync(path.join(repo, 'shared', 'skills', 'remove.txt'), 'lean-build\n');
  const r = await run(home, ['switch', 'skills', 'on'], { env });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, new RegExp(`1 of ${REMOVED.length + 1} skills`));
  assert.equal(has(path.join(home, '.agents', 'skills', 'lean-build')), false);
  assert.equal(has(path.join(home, '.claude', 'skills', 'lean-build')), false);
  assert.equal(JSON.parse(read(lock(home))).skills['lean-build'], undefined, 'its lock entry went too');
  assert.equal(JSON.parse(read(lock(home))).dismissed.findSkillsPrompt, true);
  assert.equal((await run(home, ['uninstall'], { env })).code, 0);
  assert.deepEqual(snapshot(home, isSnowyData), before);
  // names that must never go through the list are refused before any change
  fs.appendFileSync(path.join(repo, 'shared', 'skills', 'remove.txt'), 'synced\n');
  const bad = await run(home, ['switch', 'skills', 'on'], { env });
  assert.equal(bad.code, 1);
  assert.match(bad.err, /never removes "synced"/);
  assert.deepEqual(snapshot(home, isSnowyData), before);
});

test('slice2 8. no output contains the fixture secret', async () => {
  const home = makeSlice2Home();
  const h = fakeHerdr(home);
  let all = '';
  for (const argv of [['doctor'], ['doctor', '--json'], ['apply', 'slice2', '--dry-run'], ['install', '--dry-run'], ['apply', 'slice2'], ['doctor'], ['backup', 'list'], ['backup', 'list', '--json'], ['uninstall', '--dry-run']]) {
    const r = await run(home, argv, { herdr: h.run });
    all += r.out + r.err;
  }
  fs.writeFileSync(settingsPath(home), readSettings(home).replace('"opus"', '"haiku"'));
  for (const argv of [['uninstall', '--dry-run'], ['uninstall'], ['install']]) {
    const r = await run(home, argv, { herdr: h.run });
    all += r.out + r.err;
  }
  assert.ok(readSettings(home).includes(SECRET), 'the fixture does hold the secret');
  assert.ok(all.length > 5000);
  assert.ok(!all.includes(SECRET), 'secret leaked');
  assert.ok(!all.includes('Synthetic Postman bootstrap note'), 'file contents printed');
});

test('slice2 9. with SNOWY_HOME != the real home, neither the real herdr nor osascript runs', async () => {
  const home = makeSlice2Home();
  // a fake herdr on PATH that leaves a mark if anything runs it
  const bin = tempDir('bin-');
  const mark = path.join(bin, 'ran');
  fs.writeFileSync(path.join(bin, 'herdr'), `#!/bin/sh\ntouch '${mark}'\n`, { mode: 0o755 });
  const env = envFor(home, { PATH: `${bin}:${process.env.PATH}` });
  const paths = resolvePaths(env);
  assert.equal(paths.isRealHome, false);
  assert.throws(() => realHerdrRunner(paths)(['--version']), /outside the real home/);
  let osa = 0;
  const opts = { env, osascript: (): string => (osa++, '') };
  for (const argv of [['doctor'], ['install'], ['apply', 'slice2'], ['switch', 'herdr-plugin', 'on'], ['doctor'], ['uninstall']]) {
    const r = await run(home, argv, opts);
    assert.equal(r.code, 0, `${argv.join(' ')}: ${r.err}`);
    if (argv[0] === 'apply') {
      assert.match(r.out, /herdr-skill: drift check skipped: herdr is never run outside the real home/);
      assert.match(r.out, /herdr-plugin: skipped: herdr is never run outside the real home/);
    }
  }
  assert.equal(has(mark), false, 'the herdr on PATH ran');
  assert.equal(osa, 0);
  assert.equal(read(reg(home)), S2_REGISTRY);
});

test('slice2 10. a journal with Slice 1 records then Slice 2 records uninstalls fully', async () => {
  // a home before Slice 1: CLAUDE.md without the env block, ccdeck leftovers present
  const before0 = S2_CLAUDE_MD.slice(0, S2_CLAUDE_MD.indexOf('<!-- snowy:env:begin -->')).replace(/\n$/, '');
  const home = makeSlice2Home({ claudeMd: before0 });
  const before = snapshot(home);
  assert.equal((await run(home, ['apply', 'slice1'])).code, 0);
  const s1 = journalLines(home).length;
  assert.equal((await apply(home)).code, 0);
  const recs = journalLines(home).map((l) => JSON.parse(l));
  assert.ok(recs.length > s1 + 30);
  assert.deepEqual([...new Set(recs.slice(s1).map((x) => x.details.feature))], ['skills', 'herdr-skill', 'plugins', 'pr-attribution', 'herdr-rule', 'postman-leftovers', 'herdr-plugin']);
  const owned = JSON.parse(read(path.join(path.dirname(journalPath(home)), 'owned.json')));
  assert.deepEqual(owned.files?.[md(home)]?.blocks ?? [], [], 'no switch adds a CLAUDE.md block now');
  assert.equal(owned.moved.length, REMOVED.length + 3);
  assert.equal(owned.unlinked.length, REMOVED.length);
  const r = await run(home, ['uninstall']);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.err, '');
  // ~/.Trash stays (empty) from Slice 1's Trash moves; everything else is as before
  assert.deepEqual(fs.readdirSync(path.join(home, '.Trash')), []);
  assert.deepEqual(snapshot(home, (rel) => isSnowyData(rel) || rel === '.Trash'), before);
});

test('slice2: CLAUDE.md blocks written by an older snowy (env, attribution) still revert on uninstall', async () => {
  const home = makeSlice2Home({ claudeMd: '# Mine\n' });
  // what env-mask and pr-attribution wrote before the rules moved into claude/CLAUDE.md
  const ctx = { paths: resolvePaths({ ...process.env, SNOWY_HOME: home }), o: { out: () => {}, err: () => {} } } as unknown as Ctx;
  editText(ctx, ctx.paths.claudeMd, 'env-mask', (t) => { const r = addBlock(t); return r && { text: r.text, details: r.change, summary: [] }; }, false);
  editText(ctx, ctx.paths.claudeMd, 'pr-attribution', (t) => { const r = addMarkedBlock(t, ATTRIBUTION_BLOCK); return r && { text: r.text, details: { ...r.change, what: 'CLAUDE.md attribution block added' }, summary: [] }; }, false);
  const rec = journalLines(home).map((l) => JSON.parse(l)).find((x) => x.details.part === 'claude-md');
  assert.equal('block' in rec.details, false, 'env records keep their Slice 1 shape');
  assert.match(read(md(home)), /snowy:attribution:begin/);
  fs.appendFileSync(md(home), 'user line\n');
  const r = await run(home, ['uninstall']);
  assert.equal(r.code, 0, r.err);
  assert.equal(read(md(home)), '# Mine\nuser line\n');
});

test('slice2: switch plugins off restores the previous values; ids not present are skipped', async () => {
  const home = makeSlice2Home();
  const s = JSON.parse(S2_SETTINGS);
  delete s.enabledPlugins['github@anthropic-plugin-directory'];
  fs.writeFileSync(settingsPath(home), JSON.stringify(s, null, 2) + '\n');
  const r = await run(home, ['switch', 'plugins', 'on']);
  assert.match(r.out, /github@anthropic-plugin-directory is not in enabledPlugins; skipped/);
  const after = JSON.parse(readSettings(home)).enabledPlugins;
  assert.equal(after['postman@anthropic-plugin-directory'], false);
  assert.equal(after['postman@claude-plugins-official'], false);
  assert.equal('github@anthropic-plugin-directory' in after, false, 'never adds keys');
  await run(home, ['switch', 'plugins', 'off']);
  assert.equal(readSettings(home), JSON.stringify(s, null, 2) + '\n');
});

test('slice2: pr-attribution keeps an existing commit value and restores an existing pr value', async () => {
  const home = makeSlice2Home();
  const s = JSON.parse(S2_SETTINGS);
  s.attribution = { commit: 'Co-Authored-By: X <x@example.com>', pr: 'Made with help' };
  const text = JSON.stringify(s, null, 2) + '\n';
  fs.writeFileSync(settingsPath(home), text);
  await run(home, ['switch', 'pr-attribution', 'on']);
  assert.deepEqual(JSON.parse(readSettings(home)).attribution, { commit: 'Co-Authored-By: X <x@example.com>', pr: '' });
  fs.writeFileSync(settingsPath(home), readSettings(home).replace('"opus"', '"haiku"'));
  await run(home, ['switch', 'pr-attribution', 'off']);
  assert.equal(readSettings(home), text.replace('"opus"', '"haiku"'));
  // attribution: false already turns everything off
  s.attribution = false;
  fs.writeFileSync(settingsPath(home), JSON.stringify(s, null, 2) + '\n');
  const r = await run(home, ['switch', 'pr-attribution', 'on']);
  assert.match(r.out, /attribution is false/);
  assert.equal(JSON.parse(readSettings(home)).attribution, false);
});

test('slice2: herdr-plugin off when herdr rewrote its registry since: left as is with a warning', async () => {
  const home = makeSlice2Home();
  await run(home, ['switch', 'herdr-plugin', 'on'], { herdr: fakeHerdr(home).run });
  fs.writeFileSync(reg(home), '[]\n');
  const r = await run(home, ['switch', 'herdr-plugin', 'off']);
  assert.equal(r.code, 0);
  assert.match(r.err, /plugins\.json changed since snowy's herdr-plugin edit .*left as is/);
  assert.equal(read(reg(home)), '[]\n');
  // not linked → skip; herdr not installed → skip
  const h2 = makeSlice2Home();
  fs.writeFileSync(reg(h2), '[]\n');
  assert.match((await run(h2, ['switch', 'herdr-plugin', 'on'], { herdr: fakeHerdr(h2).run })).out, /is not linked/);
  const h3 = makeSlice2Home();
  const missing = (): string => {
    throw Object.assign(new Error('spawn herdr ENOENT'), { code: 'ENOENT' });
  };
  const r3 = await run(h3, ['switch', 'herdr-plugin', 'on'], { herdr: missing });
  assert.equal(r3.code, 0);
  assert.match(r3.out, /skipped: herdr is not installed/);
  assert.equal(has(path.join(h3, '.local', 'share', 'snowy', 'journal.jsonl')), false);
});

test('slice2: on a clean home every piece is a no-op except the settings and CLAUDE.md additions', async () => {
  const home = tempDir('clean-');
  const r = await run(home, ['apply', 'slice2'], { herdr: fakeHerdr(home).run });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(JSON.parse(readSettings(home)), { attribution: { pr: '' } });
  // no CLAUDE.md mentions herdr on a clean home, so there is nothing to reword and nothing to warn about
  assert.match(r.out, /^herdr-rule: ~\/\.claude\/CLAUDE\.md has no herdr paragraph; nothing to reword$/m);
  assert.doesNotMatch(r.err, /herdr paragraph was not found/);
  await run(home, ['uninstall']);
  // ~/.claude was made for settings.json, so undo takes it away again (only snowy's data folder stays)
  assert.deepEqual(fs.readdirSync(home), ['.local']);
});

test('slice2: herdr-rule still warns when CLAUDE.md mentions herdr but not in the paragraph it rewords', async () => {
  const home = tempDir('clean-');
  fs.mkdirSync(path.join(home, '.claude'));
  fs.writeFileSync(path.join(home, '.claude', 'CLAUDE.md'), '# Mine\n\nUse Herdr panes for helpers.\n');
  const r = await run(home, ['switch', 'herdr-rule', 'on']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /^warning: herdr-rule: the herdr paragraph was not found verbatim in ~\/\.claude\/CLAUDE\.md; skipped/m);
});

test('slice2 doctor: listed skills, herdr states, plugins, attribution, paragraph, leftovers, listing size', async () => {
  const home = makeSlice2Home();
  const h = fakeHerdr(home);
  let rep = JSON.parse((await run(home, ['doctor', '--json'], { herdr: h.run })).out).slice2;
  assert.equal(rep.skills.present.length, REMOVED.length);
  assert.deepEqual(rep.herdrSkill, { claude: 'copy', drift: 'same' });
  assert.deepEqual(rep.plugins, [
    { id: 'postman@anthropic-plugin-directory', value: 'true' },
    { id: 'postman@claude-plugins-official', value: 'true' },
    { id: 'github@anthropic-plugin-directory', value: 'true' },
    { id: 'read-aloud@local-plugins', value: 'true' },
  ]);
  assert.deepEqual(rep.attribution, { value: 'unset', block: 'absent' });
  assert.equal(rep.herdrRule, 'old');
  assert.deepEqual(rep.postman.map((p: any) => p.exists), [true, true]);
  assert.equal(rep.herdrPlugin, 'linked (disabled, local)');
  const per = (n: string): number => n.length + `Synthetic ${n} skill for snowy tests; folded over two lines.`.length;
  const personal = [...REMOVED, ...KEPT, 'herdr'].reduce((s, n) => s + (n === 'herdr' ? 'herdr'.length + 'Control Herdr, a terminal multiplexer for coding agents. Use only when the user mentions Herdr.'.length : per(n)), 0);
  assert.deepEqual(rep.listing.rows[0], { source: 'personal ~/.claude/skills', count: 23, chars: personal, tokens: Math.round(personal / 4) });
  assert.equal(rep.listing.rows.find((x: any) => x.source === 'plugin skills').count, 2 + 2 + 2, 'both postman plugins, slack and its manifest folder');
  assert.equal(rep.listing.rows.find((x: any) => x.source === 'plugin commands').count, 2, 'nested commands count');
  assert.equal(rep.listing.after.count, rep.listing.total.count - REMOVED.length - 2 - 2, 'the removed skills and both postman plugins');
  const text = (await run(home, ['doctor'], { herdr: h.run })).out;
  assert.match(text, /7\. Prune and tidy \(slice2\)/);
  assert.match(text, /~\/\.claude\/skills\/herdr: copy \(matches `herdr --skill`\)/);
  assert.match(text, /skill listing \(name \+ description \+ when_to_use; tokens = chars \/ 4\)/);
  await apply(home);
  rep = JSON.parse((await run(home, ['doctor', '--json'], { herdr: h.run })).out).slice2;
  assert.deepEqual(rep.skills.present, []);
  assert.equal(rep.herdrSkill.claude, 'linked');
  assert.equal(rep.herdrRule, 'new');
  assert.deepEqual(rep.attribution, { value: '{"pr":""}', block: 'absent' });
  assert.equal(rep.herdrPlugin, 'not linked');
  assert.equal(rep.listing.total.tokens, rep.listing.after.tokens);
  // without a herdr runner the drift is unknown, never guessed
  rep = JSON.parse((await run(home, ['doctor', '--json'])).out).slice2;
  assert.equal(rep.herdrSkill.drift, 'unknown');
});

test('frontmatter: plain, quoted, folded and literal values', () => {
  assert.deepEqual(frontmatter(skillMd('x')), { name: 'x', description: 'Synthetic x skill for snowy tests; folded over two lines.' });
  assert.deepEqual(frontmatter('---\nname: "a: b"\ndescription: \'it\'\'s\'\nwhen_to_use: |\n  one\n  two\nmetadata:\n  type: x\n---\nbody'), { name: 'a: b', description: "it's", when_to_use: 'one\ntwo', metadata: 'type: x' });
  assert.deepEqual(frontmatter('---\ndescription: plain text\n  continued here\n---\n'), { description: 'plain text continued here' });
  assert.deepEqual(frontmatter('no frontmatter'), {});
});

test('lock entries: remove, then re-insert at the old positions after other edits', () => {
  const data = JSON.parse(S2_LOCK);
  const keys = Object.keys(data.skills);
  const r = removeLockEntries(data, ['cavecrew', 'caveman-help', 'verify-and-stop']);
  assert.deepEqual(r.removed.map((x) => x.index), [0, 7, keys.length - 1]);
  const edited = JSON.parse(JSON.stringify(r.data));
  edited.skills['zz-new'] = { source: 'x' };
  const back = reinsertLockEntries(edited, r.removed);
  assert.deepEqual(Object.keys(back.data.skills), [...keys, 'zz-new']);
  assert.equal(back.inserted, 3);
  assert.deepEqual(reinsertLockEntries(data, r.removed).skipped, 3);
});

test('repo lists: the fixture repo carries the same lists as this repo', () => {
  for (const rel of ['shared/skills/remove.txt', 'claude/disable-plugins.txt']) assert.equal(read(path.join(FIX, 'repo', rel)), read(path.join(ROOT, rel)), rel);
  const names = read(path.join(ROOT, 'shared', 'skills', 'remove.txt')).split('\n').filter((l) => l && !l.startsWith('#'));
  assert.deepEqual(names, REMOVED);
  assert.ok(names.includes('find-skills') && names.includes('llm-artifact') && !names.includes('caveman'));
  const ids = read(path.join(ROOT, 'claude', 'disable-plugins.txt')).split('\n').filter((l) => l && !l.startsWith('#'));
  assert.ok(ids.includes('read-aloud@local-plugins'), 'the read-aloud mod is disabled, not moved into the repo');
  assert.ok(!fs.existsSync(path.join(ROOT, 'shared', 'skills', 'llm-artifact')), 'a removed skill is not also kept in shared/skills');
});

test('help lists the slice2 pieces', async () => {
  const r = await run(tempDir('h-'), ['--help']);
  for (const p of ['skills', 'herdr-skill', 'plugins', 'pr-attribution', 'herdr-rule', 'postman-leftovers', 'herdr-plugin']) assert.match(r.out, new RegExp(`^  ${p} `, 'm'));
  assert.match(r.out, /snowy apply slice2 \[--dry-run\]/);
  assert.match(r.out, /snowy install \[--dry-run\] +apply every implemented slice, in order/);
  const bad = await run(tempDir('h-'), ['switch', 'nope', 'on']);
  assert.equal(bad.code, 2);
  assert.match(bad.err, /herdr-plugin/);
});
