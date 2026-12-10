import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { BIN, GOLDEN, ORIGINAL, exists, journalLines, makeHome, readSettings, run, snapshot } from './helpers.ts';
import { ENV_BLOCK } from '../src/safety/envmask.ts';
import { ATTRIBUTION_BLOCK } from '../src/prune/pieces.ts';
import { claudeTransform } from '../src/pipeline/install.ts';
import { TURNS_BLOCK } from '../src/turns/install.ts';

const md = (home: string): string => path.join(home, '.claude', 'CLAUDE.md');
const link = (home: string): string => path.join(home, '.local', 'bin', 'snowy');

/** Snapshot without snowy's own journal folder (and the .local folder that holds it). */
function snap(home: string): Record<string, string> {
  const s = snapshot(home);
  for (const k of Object.keys(s)) if (k === '.local' || k === path.join('.local', 'share') || k.startsWith(path.join('.local', 'share', 'snowy'))) delete s[k];
  return s;
}

for (const [label, initial] of [
  ['absent', null],
  ['with trailing newline', '# My rules\n\nBe brief.\n'],
  ['without trailing newline', '# My rules\nBe brief.'],
  ['empty', ''],
] as const) {
  test(`env-mask round trip, CLAUDE.md ${label}: byte-identical after off and after uninstall`, async () => {
    for (const undo of [['switch', 'env-mask', 'off'], ['uninstall']]) {
      const home = makeHome();
      if (initial !== null) fs.writeFileSync(md(home), initial, { mode: 0o600 });
      const before = snap(home);
      const r = await run(home, ['switch', 'env-mask', 'on']);
      assert.equal(r.code, 0, r.err);
      assert.ok(fs.readFileSync(md(home), 'utf8').includes(ENV_BLOCK + '\n'));
      if (initial) assert.ok(fs.readFileSync(md(home), 'utf8').startsWith(initial), 'existing text kept in front');
      if (initial !== null) assert.equal(fs.statSync(md(home)).mode & 0o777, 0o600);
      assert.equal(fs.readlinkSync(link(home)), BIN);
      const s = JSON.parse(readSettings(home));
      assert.ok(s.permissions.deny.includes('Read(//**/.env)'));
      assert.deepEqual(s.permissions.ask, ['Bash(snowy env --reveal *)', 'Bash(*/snowy env --reveal *)']);
      // idempotent
      const n = journalLines(home).length;
      const again = await run(home, ['switch', 'env-mask', 'on']);
      assert.match(again.out, /already links to snowy/);
      assert.equal(journalLines(home).length, n);
      const u = await run(home, undo);
      assert.equal(u.code, 0, u.err);
      assert.equal(u.err, '');
      assert.deepEqual(snap(home), before, `${undo.join(' ')}`);
      assert.equal(readSettings(home), ORIGINAL);
      assert.equal(exists(home, '.local/bin'), false, 'folder snowy created for the link is gone');
    }
  });
}

test('a user edit to CLAUDE.md outside the block survives off; a created file with user text is kept', async () => {
  let home = makeHome();
  fs.writeFileSync(md(home), '# Mine\nKeep this.\n');
  await run(home, ['switch', 'env-mask', 'on']);
  const withBlock = fs.readFileSync(md(home), 'utf8');
  fs.writeFileSync(md(home), 'Top line I added.\n' + withBlock + 'Bottom line I added.\n');
  let r = await run(home, ['switch', 'env-mask', 'off']);
  assert.equal(r.code, 0);
  assert.match(r.err, /CLAUDE\.md changed since snowy's env-mask edit/);
  assert.equal(fs.readFileSync(md(home), 'utf8'), 'Top line I added.\n# Mine\nKeep this.\nBottom line I added.\n');

  home = makeHome();
  await run(home, ['switch', 'env-mask', 'on']);
  fs.appendFileSync(md(home), '\nMy own note.\n');
  r = await run(home, ['uninstall']);
  assert.equal(fs.readFileSync(md(home), 'utf8'), '\nMy own note.\n', 'snowy-created file kept because the user wrote in it');

  home = makeHome();
  await run(home, ['switch', 'env-mask', 'on']);
  fs.writeFileSync(md(home), fs.readFileSync(md(home), 'utf8') + '\n'); // whitespace-only edit
  await run(home, ['uninstall']);
  assert.equal(exists(home, '.claude/CLAUDE.md'), false, 'snowy-created file deleted when nothing else is in it');
});

test('link collision is refused; the other parts still apply; apply stops before cleanup', async () => {
  for (const make of [
    (p: string) => fs.writeFileSync(p, '#!/bin/sh\necho mine\n', { mode: 0o755 }),
    (p: string) => fs.symlinkSync('/usr/local/bin/other-snowy', p),
  ]) {
    const home = makeHome({ leftovers: true });
    fs.mkdirSync(path.dirname(link(home)), { recursive: true });
    make(link(home));
    const before = fs.lstatSync(link(home)).isSymbolicLink() ? fs.readlinkSync(link(home)) : fs.readFileSync(link(home), 'utf8');
    const r = await run(home, ['apply', 'slice1']);
    assert.equal(r.code, 1);
    assert.match(r.err, /refusing to replace ~\/\.local\/bin\/snowy: it is (a file|a symlink to \/usr\/local\/bin\/other-snowy)/);
    const after = fs.lstatSync(link(home)).isSymbolicLink() ? fs.readlinkSync(link(home)) : fs.readFileSync(link(home), 'utf8');
    assert.equal(after, before, 'not touched');
    assert.equal(readSettings(home), GOLDEN, 'settings parts applied');
    assert.ok(exists(home, '.agents-deck'), 'cleanup did not run');
    const doc = await run(home, ['doctor']);
    assert.match(doc.out, /WARN {2}~\/\.local\/bin\/snowy: taken by/);
    const u = await run(home, ['uninstall']);
    assert.equal(u.code, 0, u.err);
    assert.equal(readSettings(home), ORIGINAL);
    assert.ok(fs.lstatSync(link(home)), 'the user\'s file or link is still there');
    const kept = fs.lstatSync(link(home)).isSymbolicLink() ? fs.readlinkSync(link(home)) : fs.readFileSync(link(home), 'utf8');
    assert.equal(kept, before);
  }
});

test('env-mask --dry-run writes nothing and shows the plan', async () => {
  const home = makeHome();
  fs.writeFileSync(md(home), '# Mine\n');
  const before = snapshot(home);
  const r = await run(home, ['switch', 'env-mask', 'on', '--dry-run']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^\+ {6}"Read\(\/\/\*\*\/\.env\)",?$/m);
  assert.match(r.out, /^\+<!-- snowy:env:begin -->$/m);
  assert.match(r.out, /would link ~\/\.local\/bin\/snowy -> /);
  assert.deepEqual(snapshot(home), before);
});

test('install is apply slice1, slice2, slice4, slice5, slice6, slice7, then slice8: same files, same dry-run output', async () => {
  const a = makeHome({ leftovers: true });
  const b = makeHome({ leftovers: true });
  const da = (await run(a, ['apply', 'slice1', '--dry-run'])).out + (await run(a, ['apply', 'slice2', '--dry-run'])).out + (await run(a, ['apply', 'slice4', '--dry-run'])).out + (await run(a, ['apply', 'slice5', '--dry-run'])).out + (await run(a, ['apply', 'slice6', '--dry-run'])).out + (await run(a, ['apply', 'slice7', '--dry-run'])).out + (await run(a, ['apply', 'slice8', '--dry-run'])).out;
  const db = await run(b, ['install', '--dry-run']);
  assert.equal(db.out.replaceAll(b, '~H'), da.replaceAll(a, '~H'));
  assert.equal((await run(b, ['install'])).code, 0);
  const golden = JSON.parse(GOLDEN);
  golden.attribution = { pr: '' };
  // Slice 4 adds its hooks and allowedHttpHookUrls on top (its own golden file is in slice4.test.ts)
  const withPipeline = claudeTransform(47615, path.join(b, '.local', 'bin', 'snowy-hook'))(golden).data;
  assert.equal(readSettings(b), JSON.stringify(withPipeline, null, 2) + '\n');
  assert.equal(fs.readFileSync(md(b), 'utf8'), ENV_BLOCK + '\n\n' + ATTRIBUTION_BLOCK.text + '\n\n' + TURNS_BLOCK.text + '\n');
  assert.equal(fs.readlinkSync(link(b)), BIN);
  assert.equal(exists(b, '.agents-deck'), false);
  const order = journalLines(b).map((l) => JSON.parse(l)).map((x) => x.details.feature ?? x.op);
  assert.deepEqual(order, ['dead-hooks', 'cred-deny', 'env-mask', 'env-mask', 'env-mask', ...Array(6).fill('trash'), 'pr-attribution', 'pr-attribution', 'pipeline', 'pipeline', 'turns', 'turns', 'paceguard', 'herdr', 'notify', 'tree']);
  const help = await run(b, ['--help']);
  assert.match(help.out, /snowy install \[--dry-run\] +apply every implemented slice, in order/);
  // second install: nothing new
  const n = journalLines(b).length;
  assert.equal((await run(b, ['install'])).code, 0);
  assert.equal(journalLines(b).length, n);
});
