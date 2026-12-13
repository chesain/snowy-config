// Slice 11: Codex parity and the personal home, in throwaway homes. Golden configs for both homes
// (SNOWY_UPDATE_GOLDEN=1 rewrites them), dry runs, on → off round trips, refusals, the codexp
// wrapper with a fake codex, doctor, and (when codex is installed) Codex's own config loader and
// rules checker on what snowy generates. Codex is never run with a model or interactively.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { assertGolden, envFor, journalLines, journalPath, makeHome, ROOT, run, snapshot, tempDir, write } from './helpers.ts';
import { SLICE11_PIECES } from '../src/codex/pieces.ts';

const FIX11 = path.join(ROOT, 'test', 'fixtures', 'codex-homes');
const GOLD = path.join(ROOT, 'test', 'golden', 'codex-homes');
const WORK = fs.readFileSync(path.join(FIX11, 'config.toml'), 'utf8');
const PERSONAL = fs.readFileSync(path.join(FIX11, 'personal.toml'), 'utf8');
const env11 = (home: string): NodeJS.ProcessEnv => envFor(home, { SNOWY_REPO_DIR: ROOT });
const run11 = (home: string, argv: string[]) => run(home, argv, { env: env11(home) });
const fill = (t: string, home: string): string => t.replaceAll('@HOME@', home);
const work = (home: string): string => path.join(home, '.codex', 'config.toml');
const personal = (home: string): string => path.join(home, '.codex-personal', 'config.toml');
const read = (f: string): string => fs.readFileSync(f, 'utf8');
/** the journal and backups live in ~/.local/share; everything else must come back */
const skipJournal = (rel: string): boolean => rel === '.local' || rel.startsWith('.local/share');

function home11(opts: { personal?: boolean; work?: string } = {}): string {
  const home = makeHome();
  write(home, {
    '.codex/config.toml': fill(opts.work ?? WORK, home),
    '.codex/plugins/cache/example-market/kept/1.0.0/hooks/hooks.json': '{}\n',
    'code/alpha/.codex/hooks.json': '{}\n',
    // the other trusted folders exist too (codex-trust drops entries whose folder is gone)
    'code/beta/README.md': 'beta\n',
    'code/gamma/README.md': 'gamma\n',
  });
  if (opts.personal !== false) write(home, { '.codex-personal/config.toml': fill(PERSONAL, home) });
  return home;
}

function golden(name: string, text: string, home: string): void {
  assertGolden(path.join(GOLD, name), text.replaceAll(home, '@HOME@'));
}

async function allOff(home: string): Promise<void> {
  for (const p of [...SLICE11_PIECES].reverse()) {
    const r = await run11(home, ['switch', p, 'off']);
    assert.equal(r.code, 0, `${p} off: ${r.err}`);
  }
}

test('apply slice11 writes the golden configs for both homes and codexp; codex-env (opt-in) adds the rules files', async () => {
  const home = home11();
  const r = await run11(home, ['apply', 'slice11']);
  assert.equal(r.code, 0, r.err);
  golden('work.config.toml', read(work(home)), home);
  golden('personal.config.toml', read(personal(home)), home);
  golden('codexp', read(path.join(home, '.local', 'bin', 'codexp')), home);
  assert.equal(fs.statSync(path.join(home, '.local', 'bin', 'codexp')).mode & 0o777, 0o755);
  for (const cfg of [work(home), personal(home)]) assert.doesNotMatch(read(cfg), /= "deny"/, 'reads are as in Codex\'s defaults');
  for (const h of ['.codex', '.codex-personal']) assert.equal(fs.existsSync(path.join(home, h, 'rules', 'snowy.rules')), false, 'codex-env is opt-in');
  assert.match(r.out, /codex-trust: remove from ~\/.codex\/config.toml: \[projects\."~"\], \[projects\."~\/code"\]/, 'paths are shown with ~');
  const again = await run11(home, ['apply', 'slice11']);
  assert.equal(again.code, 0, again.err);
  assert.doesNotMatch(again.out, /wrote/, 'a second apply changes nothing');
  const env = await run11(home, ['switch', 'codex-env', 'on']);
  assert.equal(env.code, 0, env.err);
  const rules = read(path.join(ROOT, 'codex', 'snowy.rules'));
  for (const h of ['.codex', '.codex-personal']) assert.equal(read(path.join(home, h, 'rules', 'snowy.rules')), rules);
  assert.deepEqual(JSON.parse(read(path.join(home, '.config', 'snowy', 'pipeline.json'))), { consumers: { envguard: true } });
  assert.match(env.out, /personal home; its rules file does/);
});

test('--dry-run writes nothing, for apply and for every switch', async () => {
  const home = home11();
  const before = snapshot(home);
  for (const argv of [['apply', 'slice11', '--dry-run'], ...SLICE11_PIECES.flatMap((p) => [['switch', p, 'on', '--dry-run'], ['switch', p, 'off', '--dry-run']])]) {
    const r = await run11(home, argv);
    assert.equal(r.code, 0, `${argv.join(' ')}: ${r.err}`);
  }
  assert.deepEqual(snapshot(home), before);
  const r = await run11(home, ['apply', 'slice11', '--dry-run']);
  assert.match(r.out, /would write ~\/.local\/bin\/codexp/);
  assert.match(r.out, /\+default_permissions = "snowy"/);
});

test('on → off is byte-identical in both homes (and the folders snowy made go again)', async () => {
  const home = home11();
  const before = snapshot(home, skipJournal);
  assert.equal((await run11(home, ['apply', 'slice11'])).code, 0);
  await allOff(home);
  assert.deepEqual(snapshot(home, skipJournal), before);
});

test("off keeps the user's edits made elsewhere in config.toml", async () => {
  const home = home11();
  assert.equal((await run11(home, ['apply', 'slice11'])).code, 0);
  const edit = (t: string): string => t.replace('model = "gpt-6.2-sol"', 'model = "gpt-6.3-sol"') + `\n[projects."${home}/code/delta"]\ntrust_level = "trusted"\n`;
  fs.writeFileSync(work(home), edit(read(work(home))));
  await allOff(home);
  assert.equal(read(work(home)), edit(fill(WORK, home)));
  assert.equal(read(personal(home)), fill(PERSONAL, home));
});

test('a line Codex wrote inside snowy\'s block is kept on off, and on refuses to overwrite it', async () => {
  const home = home11();
  assert.equal((await run11(home, ['switch', 'codex-perms', 'on'])).code, 0);
  fs.writeFileSync(work(home), read(work(home)).replace('default_permissions = "snowy"\n', 'default_permissions = "snowy"\nplan_mode_reasoning_effort = "high"\n'));
  const on = await run11(home, ['switch', 'codex-perms', 'on']);
  assert.equal(on.code, 1);
  assert.match(on.err, /lines snowy did not write.*plan_mode_reasoning_effort/);
  const off = await run11(home, ['switch', 'codex-perms', 'off']);
  assert.equal(off.code, 0, off.err);
  const t = read(work(home));
  assert.doesNotMatch(t, /snowy:begin|default_permissions|permissions\.snowy/);
  assert.match(t, /^plan_mode_reasoning_effort = "high"$/m);
  assert.equal(read(personal(home)), fill(PERSONAL, home));
});

test('refusals: sandbox_mode or a status line of your own, and a rules file snowy did not write', async () => {
  const home = home11({ work: WORK.replace('approvals_reviewer', 'sandbox_mode = "workspace-write"\napprovals_reviewer').replace('[tui]\n', '[tui]\nstatus_line = ["model"]\n') });
  const w = read(work(home));
  const perms = await run11(home, ['switch', 'codex-perms', 'on']);
  assert.equal(perms.code, 1);
  assert.match(perms.err, /sandbox_mode/);
  const ui = await run11(home, ['switch', 'codex-ui', 'on']);
  assert.equal(ui.code, 1);
  assert.match(ui.err, /status_line/);
  assert.equal(read(work(home)), w, 'the work home is untouched');
  write(home, { '.codex/rules/snowy.rules': 'prefix_rule(pattern = ["mine"])\n' });
  const env = await run11(home, ['switch', 'codex-env', 'on']);
  assert.equal(env.code, 1);
  assert.match(env.err, /refusing to replace ~\/.codex\/rules\/snowy.rules/);
  assert.equal(read(path.join(home, '.codex', 'rules', 'snowy.rules')), 'prefix_rule(pattern = ["mine"])\n');
});

test('a missing personal home is skipped; codexp then says so instead of starting codex', async () => {
  const home = home11({ personal: false });
  const r = await run11(home, ['apply', 'slice11']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /~\/.codex-personal does not exist \(no personal Codex home\); skipped/);
  assert.match(r.err, /codexp: ~\/.codex-personal does not exist yet/);
  const bin = fakeCodex();
  const c = spawnSync(path.join(home, '.local', 'bin', 'codexp'), [], { env: { PATH: `${bin}:/usr/bin:/bin` }, encoding: 'utf8' });
  assert.equal(c.status, 1);
  assert.match(c.stderr, /does not exist/);
  assert.equal(c.stdout, '', 'codex did not run');
});

function fakeCodex(): string {
  const bin = tempDir('bin-');
  fs.writeFileSync(path.join(bin, 'codex'), '#!/bin/sh\necho "CODEX_HOME=$CODEX_HOME"\necho "ARGS=$*"\n', { mode: 0o755 });
  return bin;
}

test('codexp runs codex with CODEX_HOME set to the personal home and passes the arguments through', async () => {
  const home = home11();
  assert.equal((await run11(home, ['switch', 'codexp', 'on'])).code, 0);
  const c = spawnSync(path.join(home, '.local', 'bin', 'codexp'), ['resume', '--last', 'two words'], { env: { PATH: `${fakeCodex()}:/usr/bin:/bin`, CODEX_HOME: '/somewhere/else' }, encoding: 'utf8' });
  assert.equal(c.status, 0, c.stderr);
  assert.equal(c.stdout, `CODEX_HOME=${path.join(home, '.codex-personal')}\nARGS=resume --last two words\n`);
  fs.writeFileSync(path.join(home, '.local', 'bin', 'codexp'), '#!/bin/sh\necho mine\n');
  const off = await run11(home, ['switch', 'codexp', 'off']);
  assert.equal(off.code, 0);
  assert.match(off.err, /changed since snowy's codexp edit/);
  assert.equal(read(path.join(home, '.local', 'bin', 'codexp')), '#!/bin/sh\necho mine\n', 'an edited wrapper is left alone');
});

test('doctor shows each piece per home, before and after', async () => {
  const home = home11();
  const before = JSON.parse((await run11(home, ['doctor', '--json'])).out).slice11;
  const [w, p] = before.homes;
  assert.equal(w.perms, 'off');
  assert.deepEqual(w.trust.drop, ['~', '~/code']);
  assert.deepEqual(w.trust.keep, ['~/code/alpha', '~/code/beta']);
  assert.deepEqual(w.stale, ['features.js_repl', 'features.multi_agent', 'hooks.state "~/code/gone/.codex/hooks.json:stop:0:0"', 'hooks.state "helper@example-market:hooks/codex-hooks.json:session_start:0:0"']);
  assert.deepEqual(p.trust.drop, ['~']);
  assert.equal(before.codexp, 'missing');
  assert.equal((await run11(home, ['apply', 'slice11'])).code, 0);
  const after = JSON.parse((await run11(home, ['doctor', '--json'])).out).slice11;
  for (const h of after.homes) {
    assert.equal(h.perms, 'on');
    assert.equal(h.ui, 'on');
    assert.equal(h.rules, 'missing', 'codex-env is opt-in');
    assert.deepEqual(h.trust.drop, []);
    assert.deepEqual(h.stale, []);
    assert.equal(h.preToolHook, false);
  }
  assert.equal(after.codexp, 'current');
  assert.notEqual(after.envguard.config, true);
  assert.deepEqual(Object.keys(after.journal).filter((k) => !after.journal[k]), ['codex-env']);
  let text = (await run11(home, ['doctor'])).out;
  assert.match(text, /Slice 11, Codex parity and the personal home:/);
  assert.match(text, /permission profile: on \(default_permissions = "snowy": the workspace sandbox with the internet\)/);
  assert.match(text, /\.env: rules\/snowy\.rules missing \(opt-in: `snowy switch codex-env on`\)/);
  assert.equal((await run11(home, ['switch', 'codex-env', 'on'])).code, 0);
  assert.equal(JSON.parse((await run11(home, ['doctor', '--json'])).out).slice11.envguard.config, true);
  text = (await run11(home, ['doctor'])).out;
  assert.match(text, /\.env: rules\/snowy\.rules current \(forbids `snowy env --reveal`\)/);
  // a checkout without codex/ (the fixture repo) still gets a doctor report
  const plain = await run(home, ['doctor']);
  assert.equal(plain.code, 0);
  assert.match(plain.out, /Slice 11[^\n]*\n  not available: missing/);
});

test('codex-trust: entries whose folder is gone go in both homes; the overlay list applies to both; off puts them back', async () => {
  const home = home11();
  fs.rmSync(path.join(home, 'code', 'beta'), { recursive: true });
  fs.rmSync(path.join(home, 'code', 'gamma'), { recursive: true });
  const overlay = tempDir('overlay11-');
  write(overlay, { 'codex/untrust.txt': '# synthetic\n~/code/alpha\n', 'codex/deny.txt': '~/notes/work/**\n' });
  const env = envFor(home, { SNOWY_REPO_DIR: ROOT, SNOWY_OVERLAY_DIR: overlay });
  const w0 = read(work(home));
  const p0 = read(personal(home));
  const doc = JSON.parse((await run(home, ['doctor', '--json'], { env })).out).slice11;
  assert.deepEqual(doc.homes[0].trust, { drop: ['~/code/alpha', '~', '~/code', '~/code/beta'], keep: [], gone: ['~/code/beta'] });
  assert.deepEqual(doc.homes[1].trust, { drop: ['~', '~/code/gamma'], keep: [], gone: ['~/code/gamma'] });
  assert.match((await run(home, ['doctor'], { env })).out, /to drop: ~\/code\/alpha, ~, ~\/code, ~\/code\/beta \(folder gone\)/);
  const dry = await run(home, ['switch', 'codex-trust', 'on', '--dry-run'], { env });
  assert.equal(read(work(home)), w0);
  assert.match(dry.out, /\(folder gone: ~\/code\/beta\)/);
  assert.match(dry.out, /\(folder gone: ~\/code\/gamma\)/);
  const r = await run(home, ['switch', 'codex-trust', 'on'], { env });
  assert.equal(r.code, 0, r.err);
  assert.doesNotMatch(read(work(home)), /^\[projects\./m, 'the work home keeps no trust entry here');
  assert.doesNotMatch(read(personal(home)), /^\[projects\./m, "the personal home's ~ and gone gamma go");
  assert.doesNotMatch(read(personal(home)), /notes\/work/, "the overlay's deny list stays work-only");
  const recs = journalLines(home).map((l) => JSON.parse(l)).filter((x) => x.details.feature === 'codex-trust');
  assert.deepEqual(recs.map((x) => x.details.home), ['work', 'personal']);
  // a second run finds nothing; off puts every entry back where it was
  const n = journalLines(home).length;
  assert.equal((await run(home, ['switch', 'codex-trust', 'on'], { env })).code, 0);
  assert.equal(journalLines(home).length, n);
  assert.equal((await run(home, ['switch', 'codex-trust', 'off'], { env })).code, 0);
  assert.equal(read(work(home)), w0);
  assert.equal(read(personal(home)), p0);
});

// ---------- Codex itself (read-only calls; skipped when codex is not installed) ----------

const codexThere = spawnSync('codex', ['--version'], { encoding: 'utf8' }).status === 0;

test('Codex loads both generated configs, and refuses a profile it cannot compile', { skip: !codexThere && 'codex is not installed' }, async () => {
  const home = home11();
  assert.equal((await run11(home, ['apply', 'slice11'])).code, 0);
  const load = (dir: string) => spawnSync('codex', ['features', 'list'], { env: { ...process.env, CODEX_HOME: dir }, encoding: 'utf8' });
  for (const dir of ['.codex', '.codex-personal']) {
    const r = load(path.join(home, dir));
    assert.equal(r.status, 0, `${dir}: ${r.stderr}`);
    assert.match(r.stdout, /^js_repl\s+removed/m);
  }
  const neg = tempDir('codex-neg-');
  fs.writeFileSync(path.join(neg, 'config.toml'), `${read(work(home))}\n[permissions.snowy.filesystem]\n"relative/auth.json" = "deny"\n`);
  const bad = load(neg);
  assert.notEqual(bad.status, 0, 'the check is real: a bad filesystem path fails to load');
  assert.match(bad.stderr + bad.stdout, /must be absolute/);
});

test('Codex rules: snowy.rules forbids revealing a full value and leaves plain snowy env alone', { skip: !codexThere && 'codex is not installed' }, () => {
  const rules = path.join(ROOT, 'codex', 'snowy.rules');
  const check = (argv: string[]) => {
    const r = spawnSync('codex', ['execpolicy', 'check', '--resolve-host-executables', '--rules', rules, '--', ...argv], { env: { ...process.env, CODEX_HOME: tempDir('codex-rules-') }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  const reveal = ['snowy', 'env', '--reveal', 'API_KEY'];
  // the file loads, so its match / not_match examples held (Codex validates them at load time)
  assert.equal(check(reveal).decision, 'forbidden');
  assert.equal(check(['/opt/tools/snowy', ...reveal.slice(1), '--file', '.env.local']).decision, 'forbidden');
  assert.match(JSON.stringify(check(reveal)), /run it in their own shell/, 'the justification says where to run it');
  assert.equal(check(['snowy', 'env']).decision, undefined);
  assert.equal(check(['snowy', 'env', '.env.local']).decision, undefined);
  // the example check is real: a match example the pattern misses stops the file from loading
  const broken = path.join(tempDir('codex-rules-bad-'), 'snowy.rules');
  fs.writeFileSync(broken, read(rules).replace('match = ["snowy env --reveal API_KEY"', 'match = ["snowy env API_KEY"'));
  const bad = spawnSync('codex', ['execpolicy', 'check', '--rules', broken, '--', 'snowy', 'env'], { env: { ...process.env, CODEX_HOME: tempDir('codex-rules-') }, encoding: 'utf8' });
  assert.notEqual(bad.status, 0, 'a wrong match example fails to load');
});

test('codex-perms on updates a block an older snowy wrote (its old lines are snowy\'s, not foreign); lines you added still stop it', async () => {
  const home = home11();
  assert.equal((await run11(home, ['apply', 'slice11'])).code, 0);
  // make it look like an older snowy wrote the block: an older line in the file and in the journal
  const now = read(work(home));
  const oldLine = 'description = "Workspace sandbox (an older snowy)"';
  const current = /^description = .*$/m.exec(now)![0];
  fs.writeFileSync(work(home), now.replace(current, oldLine));
  const older = (rec: any) => {
    if (rec.details?.piece !== 'codex-perms' || rec.target !== work(home)) return rec;
    for (const k of ['block', 'inserted']) rec.details[k] = rec.details[k].replace(current, oldLine);
    return rec;
  };
  fs.writeFileSync(journalPath(home), journalLines(home).map((l) => JSON.stringify(older(JSON.parse(l)))).join('\n') + '\n');
  const up = await run11(home, ['switch', 'codex-perms', 'on']);
  assert.equal(up.code, 0, up.err);
  assert.match(up.out, /codex-perms: update snowy's block in ~\/\.codex\/config\.toml/);
  assert.equal(read(work(home)), now);
  // a line you put inside the block is not snowy's: the update stops there
  fs.writeFileSync(work(home), now.replace(current, `${oldLine}\nmine = 1`));
  const stop = await run11(home, ['switch', 'codex-perms', 'on']);
  assert.notEqual(stop.code, 0);
  assert.match(stop.err, /its block holds lines snowy did not write \("mine = 1"\)/);
});
