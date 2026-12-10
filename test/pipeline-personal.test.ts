// Slice 4's pipeline piece in the personal Codex home (~/.codex-personal, run by codexp): the same
// snowy-hook entries as ~/.codex/hooks.json when that home exists, a skip line when it doesn't,
// off and uninstall take both back, and doctor shows each home's wiring and trust. Throwaway homes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { FIX, ROOT, envFor, journalLines, makeHome, run, snapshot, write } from './helpers.ts';
import { codexHandler } from '../src/pipeline/install.ts';
import { CODEX_EVENTS } from '../src/pipeline/codex.ts';

const HOOKS_IN = fs.readFileSync(path.join(FIX, 'pipeline', 'codex-hooks.json'), 'utf8');
const MINE = JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'my-own-stop-hook' }] }] } }, null, 2) + '\n';
const workHooks = (home: string): string => path.join(home, '.codex', 'hooks.json');
const personalHooks = (home: string): string => path.join(home, '.codex-personal', 'hooks.json');
const hookBin = (home: string): string => path.join(home, '.local', 'bin', 'snowy-hook');
const read = (f: string): string => fs.readFileSync(f, 'utf8');
/** the journal, backups and the built client live under ~/.local; everything else must come back */
const skipSnowy = (rel: string): boolean => rel === '.local' || rel.startsWith('.local/');

function homeP(opts: { personal?: string | null } = {}): string {
  const home = makeHome();
  write(home, { '.codex/hooks.json': HOOKS_IN, '.codex/config.toml': 'model = "gpt-test"\n' });
  if (opts.personal !== null) {
    write(home, { '.codex-personal/config.toml': 'model = "gpt-test"\n' });
    if (opts.personal !== undefined) write(home, { '.codex-personal/hooks.json': opts.personal });
  }
  return home;
}

/** Each Codex event has exactly one snowy handler, the same one in both homes. */
function snowyHandlers(file: string, home: string): Record<string, any[]> {
  const hooks = JSON.parse(read(file)).hooks;
  const out: Record<string, any[]> = {};
  for (const e of CODEX_EVENTS) out[e] = hooks[e].flatMap((g: any) => g.hooks).filter((h: any) => h.command?.includes('snowy-hook'));
  for (const e of CODEX_EVENTS) assert.deepEqual(out[e], [codexHandler(e, hookBin(home))], `${file} ${e}`);
  return out;
}

test('pipeline on writes the same Codex entries into ~/.codex-personal/hooks.json; off takes both back', async () => {
  const home = homeP();
  const before = snapshot(home, skipSnowy);
  const r = await run(home, ['switch', 'pipeline', 'on']);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(snowyHandlers(personalHooks(home), home), snowyHandlers(workHooks(home), home));
  assert.equal((r.out.match(/pipeline: Codex hooks\.json: 12 added/g) ?? []).length, 2, 'one summary per home');
  assert.match(r.out, /open Codex, run \/hooks, review the snowy-hook entries and trust them/);
  assert.match(r.out, /for ~\/\.codex-personal, run `codexp`, then \/hooks there too/);
  const n = journalLines(home).length;
  assert.equal(n, 4, 'client, Claude settings, and one hooks.json per Codex home');
  const again = await run(home, ['switch', 'pipeline', 'on']);
  assert.equal(journalLines(home).length, n, 'a second run changes nothing');
  assert.doesNotMatch(again.out, /run \/hooks/);
  // the .env guard now runs in the personal home, so codex-env says nothing about it
  const env = await run(home, ['switch', 'codex-env', 'on', '--dry-run'], { env: envFor(home, { SNOWY_REPO_DIR: ROOT }) });
  assert.doesNotMatch(env.out, /does not run in the personal home/);
  // off: the personal hooks.json snowy created goes again; the work file is back byte for byte
  const off = await run(home, ['switch', 'pipeline', 'off']);
  assert.equal(off.code, 0, off.err);
  assert.equal(fs.existsSync(personalHooks(home)), false);
  assert.equal(read(workHooks(home)), HOOKS_IN);
  assert.deepEqual(snapshot(home, skipSnowy), before);
});

test("a personal hooks.json of your own keeps its entries; uninstall restores it byte for byte", async () => {
  const home = homeP({ personal: MINE });
  const before = snapshot(home, skipSnowy);
  assert.equal((await run(home, ['switch', 'pipeline', 'on'])).code, 0);
  const hooks = JSON.parse(read(personalHooks(home))).hooks;
  assert.deepEqual(hooks.Stop[0], { hooks: [{ type: 'command', command: 'my-own-stop-hook' }] }, 'yours stays first; snowy appends its own group');
  assert.equal(hooks.Stop[1].hooks[0].command, `${hookBin(home)} codex Stop`);
  const u = await run(home, ['uninstall']);
  assert.equal(u.code, 0, u.err);
  assert.equal(read(personalHooks(home)), MINE);
  assert.deepEqual(snapshot(home, skipSnowy), before);
});

test('--dry-run writes nothing in either home; a missing personal home is skipped with a line', async () => {
  const home = homeP();
  const before = snapshot(home);
  const dry = await run(home, ['switch', 'pipeline', 'on', '--dry-run']);
  assert.equal(dry.code, 0, dry.err);
  assert.deepEqual(snapshot(home), before);
  assert.match(dry.out, /for ~\/\.codex-personal, run `codexp`/);
  const none = homeP({ personal: null });
  const r = await run(none, ['switch', 'pipeline', 'on']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /pipeline: ~\/\.codex-personal does not exist \(no personal Codex home\); its hooks skipped/);
  assert.doesNotMatch(r.out, /codexp/);
  assert.equal(fs.existsSync(path.join(none, '.codex-personal')), false, 'the home is not created');
  assert.equal(journalLines(none).length, 3);
});

test("doctor shows both homes' hook entries and their trust, with /hooks in each", async () => {
  const home = homeP();
  let d = (await run(home, ['doctor'])).out;
  assert.match(d, /Codex ~\/\.codex\/hooks\.json: 0\/12 events wired/);
  assert.match(d, /Codex \(personal\) ~\/\.codex-personal\/hooks\.json: 0\/12 events wired/);
  assert.equal((await run(home, ['switch', 'pipeline', 'on'])).code, 0);
  // the personal home trusted one entry (Codex keys trust by hooks file, event, group, handler)
  fs.appendFileSync(path.join(home, '.codex-personal', 'config.toml'), `\n[hooks.state."${personalHooks(home)}:stop:0:0"]\ntrusted_hash = "sha256:${'5'.repeat(64)}"\n`);
  d = (await run(home, ['doctor'])).out;
  assert.match(d, /Codex ~\/\.codex\/hooks\.json: 12\/12 events wired\n {4}trust: not readable from config\.toml; check \/hooks in Codex \(approve them once in Codex: \/hooks\)/);
  assert.match(d, /Codex \(personal\) ~\/\.codex-personal\/hooks\.json: 12\/12 events wired\n {4}trust: 1\/12 snowy entries trusted in config\.toml \[hooks\.state\] \(approve them once in `codexp`: \/hooks\)/);
  assert.match(d, /each Codex home trusts its own hooks: \/hooks in each/);
  const j = JSON.parse((await run(home, ['doctor', '--json'])).out).pipeline;
  assert.equal(j.codexPersonal.wiring.missing.length, 0);
  assert.deepEqual(j.codexPersonal.wiring.trust, { trusted: 1, known: true });
  // Slice 11's doctor sees snowy's PreToolUse entry in both homes now
  const s11 = JSON.parse((await run(home, ['doctor', '--json'], { env: envFor(home, { SNOWY_REPO_DIR: ROOT }) })).out).slice11;
  assert.deepEqual(s11.homes.map((h: any) => h.preToolHook), [true, true]);
  const none = homeP({ personal: null });
  assert.match((await run(none, ['doctor'])).out, /Codex \(personal\): ~\/\.codex-personal not found; skipped/);
});
