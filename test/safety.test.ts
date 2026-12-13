import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { FIX, GOLDEN, ORIGINAL, SECRET, envFor, tempDir, exists, journalLines, journalPath, makeHome, readSettings, run, settingsPath, snapshot } from './helpers.ts';
import { resolvePaths } from '../src/core/paths.ts';
import { finderTrashMover, defaultTrashMover } from '../src/safety/ccdeck.ts';
const ENV_DENY = ['Read(//**/.env)', 'Read(//**/.env.local)', 'Read(//**/.env.*.local)', 'Read(//**/.env.development)', 'Read(//**/.env.production)', 'Read(//**/.env.staging)', 'Read(//**/.env.test)'];
const ASK = ['Bash(snowy env --reveal *)', 'Bash(*/snowy env --reveal *)'];
const SNOWY_RULES = [
  'Read(~/.ssh/**)',
  'Read(~/.config/gh/hosts.yml)',
  'Read(~/.npmrc)',
  'Read(~/.docker/config.json)',
  'Read(~/.codex/auth.json)',
  'Read(~/.codex-personal/auth.json)',
  'Read(~/notes/*.rtf)',
];

/** apply slice1, then the opt-in read denies (cred-deny, env-mask's .env rules): the settings GOLDEN holds */
async function applyWithDenies(home: string): Promise<void> {
  assert.equal((await run(home, ['apply', 'slice1'])).code, 0);
  for (const piece of ['cred-deny', 'env-mask']) assert.equal((await run(home, ['switch', piece, 'on'])).code, 0);
}

test('1. --dry-run changes nothing on disk (no journal or state dirs either)', async () => {
  const home = makeHome({ leftovers: true });
  const before = snapshot(home);
  for (const argv of [
    ['apply', 'slice1', '--dry-run'],
    ['switch', 'dead-hooks', 'on', '--dry-run'],
    ['switch', 'cred-deny', 'on', '--dry-run'],
    ['switch', 'dead-hooks', 'off', '--dry-run'],
    ['uninstall', '--dry-run'],
  ]) {
    const r = await run(home, argv);
    assert.equal(r.code, 0, `${argv.join(' ')}: ${r.err}`);
  }
  const r = await run(home, ['apply', 'slice1', '--dry-run']);
  assert.match(r.out, /^--- a\/~\/.claude\/settings.json$/m);
  assert.match(r.out, /^-\s+"command": ".*agent-dag\/hook.js/m);
  assert.doesNotMatch(r.out, /Read\(~\/.ssh/, 'the read denies are opt-in');
  assert.match((await run(home, ['switch', 'cred-deny', 'on', '--dry-run'])).out, /^\+\s+"Read\(~\/.ssh\/\*\*\)",?$/m);
  assert.match(r.out, /would move 6 items/);
  assert.deepEqual(snapshot(home), before);
  assert.equal(fs.existsSync(path.join(home, '.local')), false);
  // dry-run of undo after a real apply also writes nothing
  await run(home, ['apply', 'slice1']);
  const after = snapshot(home);
  assert.equal((await run(home, ['uninstall', '--dry-run'])).code, 0);
  assert.equal((await run(home, ['backup', 'restore', JSON.parse(journalLines(home)[0]).id, '--dry-run'])).code, 0);
  assert.deepEqual(snapshot(home), after);
});

test('2. apply slice1 gives the golden file; mode kept; backups and journal written', async () => {
  const home = makeHome({ leftovers: true });
  const r = await run(home, ['apply', 'slice1']);
  assert.equal(r.code, 0, r.err);
  assert.ok(!readSettings(home).includes('Read(~/.ssh/**)'), 'apply adds no read denies');
  for (const piece of ['cred-deny', 'env-mask']) assert.equal((await run(home, ['switch', piece, 'on'])).code, 0);
  assert.equal(readSettings(home), GOLDEN);
  assert.equal(fs.statSync(settingsPath(home)).mode & 0o7777, 0o640);
  const data = JSON.parse(readSettings(home));
  for (const rule of SNOWY_RULES) assert.equal(data.permissions.deny.filter((x: string) => x === rule).length, 1);
  assert.equal(data.permissions.deny.filter((x: string) => x === 'Read(~/.netrc)').length, 1, 'existing rule not duplicated');
  const recs = journalLines(home).map((l) => JSON.parse(l));
  assert.deepEqual(recs.map((x) => x.op), ['edit', 'link', ...Array(6).fill('trash'), 'edit', 'edit'], 'no CLAUDE.md edit: snowy sync writes that file');
  const edits = recs.filter((x) => x.op === 'edit');
  assert.equal(edits[0].details.removed.length, 23);
  assert.deepEqual(edits[1].details.added, SNOWY_RULES);
  assert.deepEqual(edits[2].details.deny.added, ENV_DENY);
  assert.deepEqual(edits[2].details.ask.added, ASK);
  for (const rec of edits) {
    assert.ok(rec.id && rec.ts && rec.sha_before && rec.sha_after);
    assert.equal(fs.statSync(rec.backup).mode & 0o777, 0o600);
  }
  assert.equal(fs.readFileSync(recs[0].backup, 'utf8'), ORIGINAL);
  const owned = JSON.parse(fs.readFileSync(path.join(path.dirname(journalPath(home)), 'owned.json'), 'utf8'));
  assert.deepEqual(owned.files[settingsPath(home)].rules, [...SNOWY_RULES, ...ENV_DENY, ...ASK]);
  assert.equal(owned.links.length, 1);
  assert.equal(owned.trash.length, 6);
  assert.deepEqual([...recs.map((x) => x.id)].sort(), recs.map((x) => x.id), 'ids sort in journal order');
});

test('3. running apply twice is idempotent: the second run journals nothing', async () => {
  const home = makeHome({ leftovers: true });
  assert.equal((await run(home, ['apply', 'slice1'])).code, 0);
  const n = journalLines(home).length;
  const snap = snapshot(home);
  const r = await run(home, ['apply', 'slice1']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /dead-hooks: nothing to change/);
  assert.doesNotMatch(r.out, /cred-deny/, 'cred-deny is opt-in');
  assert.match(r.out, /nothing to move/);
  assert.equal(journalLines(home).length, n);
  assert.deepEqual(snapshot(home), snap);
});

test('4. uninstall after apply restores settings.json byte for byte and moves trashed dirs back', async () => {
  const home = makeHome({ leftovers: true });
  const before = snapshot(home);
  assert.equal((await run(home, ['apply', 'slice1'])).code, 0);
  assert.equal(exists(home, '.agents-deck'), false);
  assert.ok(exists(home, '.Trash/.agents-deck'));
  const r = await run(home, ['uninstall']);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.err, '');
  assert.equal(readSettings(home), ORIGINAL);
  const after = snapshot(home);
  for (const [k, v] of Object.entries(before)) assert.equal(after[k], v, k);
  assert.deepEqual(fs.readdirSync(path.join(home, '.Trash')), []);
  // a second uninstall has nothing left to do
  const n = journalLines(home).length;
  assert.match((await run(home, ['uninstall'])).out, /nothing to undo/);
  assert.equal(journalLines(home).length, n);
});

function userEdit(text: string): string {
  const d = JSON.parse(text);
  d.permissions.allow.push('Bash(make:*)');
  d.permissions.deny.push('Read(~/private/**)');
  d.outputStyle = 'concise';
  return JSON.stringify(d, null, 2) + '\n';
}

test('5. a user edit after apply survives uninstall: hooks back, only snowy rules gone', async () => {
  const home = makeHome({ leftovers: true });
  await applyWithDenies(home);
  fs.writeFileSync(settingsPath(home), userEdit(readSettings(home)));
  const r = await run(home, ['uninstall']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /changed since snowy's cred-deny edit/);
  assert.match(r.err, /changed since snowy's dead-hooks edit/);
  // expected: the original file plus exactly the user's edit
  assert.equal(readSettings(home), userEdit(ORIGINAL));
  // the undo itself was backed up
  const undo = journalLines(home).map((l) => JSON.parse(l)).filter((x) => x.op === 'revert' && x.details.method === 'inverse');
  assert.equal(undo.length, 3, 'env-mask, cred-deny and dead-hooks settings edits');
  for (const u of undo) assert.ok(fs.existsSync(u.backup));
});

test('switch off one piece at a time (restore path and inverse path)', async () => {
  // cred-deny off first: it is the newest edit, so its backup is restored
  let home = makeHome();
  await run(home, ['switch', 'dead-hooks', 'on']);
  const deadOnly = readSettings(home);
  await run(home, ['switch', 'cred-deny', 'on']);
  let r = await run(home, ['switch', 'cred-deny', 'off']);
  assert.equal(r.code, 0);
  assert.equal(readSettings(home), deadOnly);
  r = await run(home, ['switch', 'dead-hooks', 'off']);
  assert.equal(readSettings(home), ORIGINAL);
  assert.match((await run(home, ['switch', 'dead-hooks', 'off'])).out, /nothing to undo/);

  // dead-hooks off while cred-deny stays: hooks re-inserted at their positions
  home = makeHome();
  await applyWithDenies(home);
  r = await run(home, ['switch', 'dead-hooks', 'off']);
  assert.equal(r.code, 0, r.err);
  const expected = JSON.parse(ORIGINAL);
  expected.permissions.deny.push(...SNOWY_RULES, ...ENV_DENY);
  expected.permissions.ask = ASK;
  assert.equal(readSettings(home), JSON.stringify(expected, null, 2) + '\n');
  r = await run(home, ['switch', 'cred-deny', 'off']);
  r = await run(home, ['switch', 'env-mask', 'off']);
  assert.equal(readSettings(home), ORIGINAL);
});

test('cred-deny creates permissions/deny when missing and removes them again', async () => {
  const src = JSON.parse(ORIGINAL);
  delete src.permissions;
  const text = JSON.stringify(src, null, 4);
  const home = makeHome({ settings: text });
  await run(home, ['switch', 'cred-deny', 'on']);
  const d = JSON.parse(readSettings(home));
  assert.deepEqual(Object.keys(d).at(-1), 'permissions');
  assert.deepEqual(d.permissions, {
    deny: ['Read(~/.ssh/**)', 'Read(~/.config/gh/hosts.yml)', 'Read(~/.netrc)', 'Read(~/.npmrc)', 'Read(~/.docker/config.json)', 'Read(~/.codex/auth.json)', 'Read(~/.codex-personal/auth.json)', 'Read(~/notes/*.rtf)'],
  });
  assert.match(readSettings(home), /^ {4}"env"/m, 'indentation kept');
  assert.ok(!readSettings(home).endsWith('\n'), 'no trailing newline added');
  // user edit forces the inverse path, which must drop the keys snowy created
  fs.writeFileSync(settingsPath(home), readSettings(home).replace('"opus"', '"sonnet"'));
  await run(home, ['switch', 'cred-deny', 'off']);
  assert.equal(readSettings(home), text.replace('"opus"', '"sonnet"'));
});

test('6. cleanup moves only the listed paths, finds ccdeck npx dirs, refuses while ccdeck hooks remain', async () => {
  const home = makeHome({ leftovers: true });
  const before = snapshot(home);
  const refused = await run(home, ['cleanup', 'ccdeck']);
  assert.equal(refused.code, 1);
  assert.match(refused.err, /refusing.*13 ccdeck hook entries/);
  assert.deepEqual(snapshot(home), before);
  assert.equal(fs.existsSync(journalPath(home)), false);

  await run(home, ['switch', 'dead-hooks', 'on']);
  const r = await run(home, ['cleanup', 'ccdeck']);
  assert.equal(r.code, 0, r.err);
  const moved = journalLines(home).map((l) => JSON.parse(l)).filter((x) => x.op === 'trash').map((x) => path.relative(home, x.target));
  assert.deepEqual(moved, [
    'Library/Application Support/ccdeck',
    'Library/Logs/ccdeck',
    '.agents-deck',
    '.claude/agent-dag',
    '.npm/_npx/aaa111',
    '.npm/_npx/bbb222',
  ]);
  assert.deepEqual(fs.readdirSync(path.join(home, '.Trash')).sort(), ['.agents-deck', 'aaa111', 'agent-dag', 'bbb222', 'ccdeck', 'ccdeck 2']);
  for (const keep of ['.npm/_npx/ccc333', '.npm/_npx/ddd444', 'Library/Logs/other-app/keep.log', '.claude/settings.json']) assert.ok(exists(home, keep), keep);
  assert.equal(r.osascriptCalls.length, 0);
});

test('7. no command prints the dummy secret', async () => {
  const home = makeHome({ leftovers: true });
  // a layout where env sits right next to the edited lines, so diff context would show it
  const tight = JSON.parse(ORIGINAL);
  delete tight.permissions;
  const env = { CLAUDE_CODE_ENABLE_TELEMETRY: '1', EXAMPLE_API_TOKEN: SECRET };
  const home2 = makeHome({ settings: JSON.stringify({ env, hooks: tight.hooks, model: 'opus' }, null, 2) + '\n' });
  fs.mkdirSync(path.join(home, '.claude', 'projects', 'p'), { recursive: true });
  fs.copyFileSync(path.join(FIX, 'projects', '-Users-dev-proj', 'sess-1.jsonl'), path.join(home, '.claude', 'projects', 'p', 's.jsonl'));
  let all = '';
  for (const h of [home, home2]) {
    for (const argv of [
      ['doctor'],
      ['doctor', '--json'],
      ['apply', 'slice1', '--dry-run'],
      ['switch', 'cred-deny', 'on', '--dry-run'],
      ['apply', 'slice1'],
      ['doctor'],
      ['backup', 'list'],
      ['backup', 'list', '--json'],
      ['uninstall', '--dry-run'],
      ['uninstall'],
    ]) {
      const r = await run(h, argv);
      all += r.out + r.err;
    }
    await run(h, ['apply', 'slice1']);
    fs.writeFileSync(settingsPath(h), readSettings(h).replace('"opus"', '"haiku"'));
    for (const argv of [['uninstall', '--dry-run'], ['uninstall']]) {
      const r = await run(h, argv);
      all += r.out + r.err;
    }
  }
  assert.ok(all.length > 2000);
  assert.ok(all.includes('"EXAMPLE_API_TOKEN": "<redacted>"'), 'diff context reached the env value');
  assert.ok(!all.includes(SECRET), 'secret leaked');
  assert.ok(!all.includes('PROMPT-TEXT'), 'transcript text leaked');
});

test('8. with SNOWY_HOME != real home, osascript is never invoked', async () => {
  const home = makeHome({ leftovers: true });
  const paths = resolvePaths(envFor(home));
  assert.equal(paths.isRealHome, false);
  let called = 0;
  const spy = (): string => {
    called++;
    return '';
  };
  // the default mover picks the folder mover, and the Finder mover refuses to run
  defaultTrashMover(paths, spy)(path.join(home, '.agents-deck'));
  assert.throws(() => finderTrashMover(paths, spy)(path.join(home, 'Library/Logs/ccdeck')), /outside the real home/);
  const r = await run(home, ['apply', 'slice1'], { osascript: (a) => (spy(), a.join(' ')) });
  assert.equal(r.code, 0, r.err);
  await run(home, ['uninstall'], { osascript: (a) => (spy(), a.join(' ')) });
  assert.equal(called, 0);
});

test('XDG variables outside a sandboxed SNOWY_HOME are ignored', async () => {
  const home = makeHome();
  const outside = tempDir('xdg-');
  const p = resolvePaths(envFor(home, { XDG_DATA_HOME: outside, XDG_CONFIG_HOME: path.join(home, 'cfg') }));
  assert.equal(p.dataDir, path.join(home, '.local', 'share', 'snowy'));
  assert.equal(p.configDir, path.join(home, 'cfg', 'snowy'));
  await run(home, ['switch', 'cred-deny', 'on'], { env: envFor(home, { XDG_DATA_HOME: outside }) });
  assert.deepEqual(fs.readdirSync(outside), []);
});

test('backup list and backup restore <id>', async () => {
  const home = makeHome({ leftovers: true });
  await applyWithDenies(home);
  const recs = journalLines(home).map((l) => JSON.parse(l));
  const list = await run(home, ['backup', 'list']);
  assert.equal(list.out.trim().split('\n').length, recs.length);
  assert.match(list.out, /dead-hooks on: 23 hooks removed/);
  // restoring the older dead-hooks entry while cred-deny is newer uses the inverse path
  const r = await run(home, ['backup', 'restore', recs[0].id]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /undoing only snowy's part: re-inserted 23 hook entries/);
  assert.equal(JSON.parse(readSettings(home)).hooks.PreToolUse.length, 2);
  assert.match((await run(home, ['backup', 'restore', recs[0].id])).out, /already undone/);
  assert.equal((await run(home, ['backup', 'restore', 'nope'])).code, 1);
  // a trash entry
  const t = recs.find((x) => x.op === 'trash' && x.target.endsWith('.agents-deck'));
  assert.equal((await run(home, ['backup', 'restore', t.id])).code, 0);
  assert.ok(exists(home, '.agents-deck/state.json'));
});

test('uninstall warns when a trashed item is gone and when Put Back was used', async () => {
  const home = makeHome({ leftovers: true });
  await run(home, ['apply', 'slice1']);
  fs.rmSync(path.join(home, '.Trash', 'aaa111'), { recursive: true });
  fs.renameSync(path.join(home, '.Trash', 'bbb222'), path.join(home, '.npm', '_npx', 'bbb222'));
  const r = await run(home, ['uninstall']);
  assert.equal(r.code, 0);
  assert.match(r.err, /aaa111 is no longer in the Trash/);
  assert.match(r.out, /already back in place: ~\/.npm\/_npx\/bbb222/);
  assert.equal(readSettings(home), ORIGINAL);
});

test('a symlinked settings.json stays a symlink', async () => {
  const home = makeHome();
  const real = path.join(home, 'dotfiles', 'claude-settings.json');
  fs.mkdirSync(path.dirname(real));
  fs.renameSync(settingsPath(home), real);
  fs.symlinkSync(real, settingsPath(home));
  await applyWithDenies(home);
  assert.ok(fs.lstatSync(settingsPath(home)).isSymbolicLink());
  assert.equal(fs.readFileSync(real, 'utf8'), GOLDEN);
  await run(home, ['uninstall']);
  assert.ok(fs.lstatSync(settingsPath(home)).isSymbolicLink());
  assert.equal(fs.readFileSync(real, 'utf8'), ORIGINAL);
});

test('invalid settings.json is refused, nothing written', async () => {
  const home = makeHome({ settings: '{ "hooks": ' });
  const r = await run(home, ['apply', 'slice1']);
  assert.equal(r.code, 1);
  assert.match(r.err, /not valid JSON/);
  assert.equal(readSettings(home), '{ "hooks": ');
  assert.equal(fs.existsSync(journalPath(home)), false);
});

test('a file snowy creates in a folder that did not exist: undo removes the folder again, unless something else is in it now', async () => {
  // a clean Mac before Claude Code's first session: no ~/.claude at all
  const home = tempDir('home-');
  assert.equal((await run(home, ['switch', 'cred-deny', 'on'])).code, 0);
  const rec = JSON.parse(journalLines(home)[0]);
  assert.deepEqual(rec.details.createdDirs, [path.join(home, '.claude')]);
  assert.equal((await run(home, ['switch', 'cred-deny', 'off'])).code, 0);
  assert.deepEqual(fs.readdirSync(home), ['.local'], 'only snowy\'s data folder stays');
  // Claude Code started meanwhile and put its own files there: the folder stays
  assert.equal((await run(home, ['switch', 'cred-deny', 'on'])).code, 0);
  fs.mkdirSync(path.join(home, '.claude', 'projects'));
  assert.equal((await run(home, ['uninstall'])).code, 0);
  assert.deepEqual(fs.readdirSync(path.join(home, '.claude')), ['projects']);
  // an existing folder is never recorded
  const h2 = makeHome();
  await run(h2, ['switch', 'cred-deny', 'on']);
  assert.equal(JSON.parse(journalLines(h2)[0]).details.createdDirs, undefined);
});
