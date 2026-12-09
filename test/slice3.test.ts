// Slice 3 install pieces against throwaway homes: snowy-plugin-claude (owned settings keys),
// snowy-plugin-codex (a marked config.toml block), snowy-agents-codex (generated agent files).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { FIX, ORIGINAL, ROOT, envFor, journalLines, makeHome, readSettings, run, settingsPath } from './helpers.ts';
import { fakeHerdr, fullSnapshot, isSnowyData, makeSlice2Home } from './slice2-helpers.ts';
import { genCodexAgents } from '../src/slice3/gen.ts';
import { codexPluginBlock } from '../src/slice3/pieces.ts';

const S3 = path.join(FIX, 'slice3');
const CONFIG = fs.readFileSync(path.join(S3, 'config.toml'), 'utf8');
const env3 = (home: string) => envFor(home, { SNOWY_REPO_DIR: ROOT });
const run3 = (home: string, argv: string[]) => run(home, argv, { env: env3(home) });
const cfg = (h: string): string => path.join(h, '.codex', 'config.toml');
const agentsDir = (h: string): string => path.join(h, '.codex', 'agents');
const read = (p: string): string => fs.readFileSync(p, 'utf8');

function withCodex(home: string, config: string | null = CONFIG): string {
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  if (config !== null) fs.writeFileSync(cfg(home), config);
  return home;
}

/** The fixture settings with snowy's two owned keys added, as snowy writes them. */
function expectedSettings(base: string = ORIGINAL): string {
  const data = JSON.parse(base);
  data.extraKnownMarketplaces = { 'snowy-config': { source: { source: 'directory', path: ROOT } } };
  data.enabledPlugins = { ...(data.enabledPlugins ?? {}), 'snowy@snowy-config': true };
  return JSON.stringify(data, null, 2) + '\n';
}

test('slice3 1. --dry-run writes nothing, not even the journal', async () => {
  const home = withCodex(makeHome());
  const before = fullSnapshot(home);
  let out = '';
  for (const argv of [['apply', 'slice3', '--dry-run'], ...['snowy-plugin-claude', 'snowy-plugin-codex', 'snowy-agents-codex'].flatMap((p) => [['switch', p, 'on', '--dry-run'], ['switch', p, 'off', '--dry-run']])]) {
    const r = await run3(home, argv);
    assert.equal(r.code, 0, `${argv.join(' ')}: ${r.err}`);
    out += r.out;
  }
  assert.deepEqual(fullSnapshot(home), before);
  assert.match(out, /^\+\s+"snowy@snowy-config": true$/m);
  assert.match(out, /^\+\s+"path": ".*"$/m);
  assert.match(out, /^\+\[marketplaces\.snowy-config\]$/m);
  assert.match(out, /^\+\[plugins\."snowy@snowy-config"\]$/m);
  assert.match(out, /snowy-agents-codex: would write ~\/\.codex\/agents\/snowy-implementer\.toml/);
});

test('slice3 2. apply: the end state, then a second run journals nothing', async () => {
  const home = withCodex(makeHome());
  const r = await run3(home, ['apply', 'slice3']);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.err, '');
  assert.equal(readSettings(home), expectedSettings());
  assert.equal(read(cfg(home)), CONFIG + '\n' + codexPluginBlock(ROOT).text);
  const files = fs.readdirSync(agentsDir(home)).sort();
  assert.deepEqual(files, ['snowy-implementer.toml', 'snowy-plan-reviewer.toml', 'snowy-security-reviewer.toml', 'snowy-task-reviewer.toml']);
  for (const g of genCodexAgents(ROOT)) {
    assert.equal(read(path.join(agentsDir(home), g.rel)), g.text);
    assert.equal(fs.statSync(path.join(agentsDir(home), g.rel)).mode & 0o777, 0o644);
  }
  // the block is the only change to config.toml: everything before it is byte-identical
  assert.ok(read(cfg(home)).startsWith(CONFIG));
  const n = journalLines(home).length;
  assert.equal(n, 6, 'settings + config.toml + 4 agent files');
  const again = await run3(home, ['apply', 'slice3']);
  assert.equal(again.code, 0, again.err);
  assert.equal(journalLines(home).length, n, 'second run journals nothing');
  assert.match(again.out, /snowy-plugin-claude: nothing to change/);
  assert.match(again.out, /snowy-plugin-codex: nothing to change/);
  assert.match(again.out, /snowy-implementer\.toml is current/);
});

test('slice3 3. uninstall restores byte for byte, with the Slice 1 and 2 records before it', async () => {
  const home = withCodex(makeSlice2Home());
  const before = fullSnapshot(home);
  const h = fakeHerdr(home);
  assert.equal((await run(home, ['apply', 'slice1'])).code, 0);
  assert.equal((await run(home, ['apply', 'slice2'], { herdr: h.run })).code, 0);
  const r3 = await run(home, ['apply', 'slice3'], { env: env3(home), herdr: h.run });
  assert.equal(r3.code, 0, r3.err);
  const ops = journalLines(home).map((l) => JSON.parse(l).details?.feature);
  assert.ok(ops.includes('dead-hooks') && ops.includes('skills') && ops.includes('snowy-agents-codex'));
  // the Slice 1 + 2 settings edits and the Slice 3 keys sit in one settings.json
  const s = JSON.parse(readSettings(home));
  assert.equal(s.enabledPlugins['snowy@snowy-config'], true);
  assert.equal(s.enabledPlugins['postman@anthropic-plugin-directory'], false);
  const u = await run(home, ['uninstall'], { herdr: h.run });
  assert.equal(u.code, 0, u.err);
  // Slice 1 leaves the (now empty) Trash folder it moved ccdeck leftovers through; that is Slice 1's behaviour
  assert.deepEqual(fullSnapshot(home, (rel) => isSnowyData(rel) || rel === '.Trash'), before);
  assert.equal(fs.existsSync(agentsDir(home)), false, 'the agents folder snowy created is gone');
});

test('slice3 4. a config.toml or agents folder that did not exist comes back as absent', async () => {
  const home = withCodex(makeHome(), null);
  const before = fullSnapshot(home);
  assert.equal((await run3(home, ['apply', 'slice3'])).code, 0);
  assert.equal(read(cfg(home)), codexPluginBlock(ROOT).text);
  assert.equal((await run3(home, ['uninstall'])).code, 0);
  assert.deepEqual(fullSnapshot(home, isSnowyData), before);
});

test('slice3 5. user edits made after apply survive uninstall; only snowy\'s parts go', async () => {
  const home = withCodex(makeHome());
  assert.equal((await run3(home, ['apply', 'slice3'])).code, 0);
  // the user (or Claude / Codex) changes each file afterwards
  const s = JSON.parse(readSettings(home));
  s.theme = 'light';
  s.enabledPlugins['mine@somewhere'] = true;
  fs.writeFileSync(settingsPath(home), JSON.stringify(s, null, 2) + '\n');
  fs.appendFileSync(cfg(home), '\n[mcp_servers.mine]\nurl = "https://example.com/mine"\n');
  const edited = path.join(agentsDir(home), 'snowy-implementer.toml');
  fs.appendFileSync(edited, '# my note\n');
  const u = await run3(home, ['uninstall']);
  assert.equal(u.code, 0, u.err);
  assert.match(u.err, /settings\.json changed since snowy's snowy-plugin-claude edit/);
  assert.match(u.err, /snowy-implementer\.toml changed since .* left as is \(it was edited after snowy wrote it\)/);
  const after = JSON.parse(readSettings(home));
  assert.equal(after.theme, 'light');
  assert.equal(after.enabledPlugins['mine@somewhere'], true);
  assert.equal(after.enabledPlugins['snowy@snowy-config'], undefined);
  assert.equal(after.extraKnownMarketplaces, undefined, 'the key snowy created, now empty, is removed');
  assert.deepEqual(after.enabledPlugins, { ...JSON.parse(ORIGINAL).enabledPlugins, 'mine@somewhere': true });
  assert.equal(read(cfg(home)), CONFIG + '\n[mcp_servers.mine]\nurl = "https://example.com/mine"\n');
  assert.ok(fs.existsSync(edited), 'an agent file the user edited stays');
  assert.deepEqual(fs.readdirSync(agentsDir(home)), ['snowy-implementer.toml']);
});

test('slice3 6. switch off removes one piece; switch on again restores it', async () => {
  const home = withCodex(makeHome());
  assert.equal((await run3(home, ['apply', 'slice3'])).code, 0);
  const off = await run3(home, ['switch', 'snowy-agents-codex', 'off']);
  assert.equal(off.code, 0, off.err);
  assert.equal(fs.existsSync(agentsDir(home)), false);
  assert.equal(readSettings(home), expectedSettings(), 'other pieces untouched');
  const off2 = await run3(home, ['switch', 'snowy-plugin-codex', 'off']);
  assert.equal(off2.code, 0);
  assert.equal(read(cfg(home)), CONFIG);
  const on = await run3(home, ['switch', 'snowy-plugin-codex', 'on']);
  assert.equal(on.code, 0);
  assert.equal(read(cfg(home)), CONFIG + '\n' + codexPluginBlock(ROOT).text);
});

test('slice3 7. refusals: the plugin configured by hand, a foreign agent file, a damaged block', async () => {
  const hand = withCodex(makeHome(), CONFIG + '\n[marketplaces.snowy-config]\nsource_type = "local"\nsource = "/elsewhere"\n');
  const before = read(cfg(hand));
  const r = await run3(hand, ['switch', 'snowy-plugin-codex', 'on']);
  assert.equal(r.code, 1);
  assert.match(r.err, /outside snowy's block \(line \d+: \[marketplaces\.snowy-config\]; line \d+: source_type = …/);
  assert.equal(read(cfg(hand)), before);
  assert.equal(journalLines(hand).length, 0);
  // inline tables and dotted keys count too
  for (const extra of ['\nplugins = { "x@y" = { enabled = true } }\n', '\n[plugins]\n"snowy@snowy-config".enabled = false\n']) {
    const h = withCodex(makeHome(), extra + CONFIG.replace('[plugins."helper@other-market"]\nenabled = true\n', ''));
    const rr = await run3(h, ['switch', 'snowy-plugin-codex', 'on']);
    assert.equal(rr.code, 1, extra);
  }
  // a header inside a multi-line string is not a table (the fixture has one): no refusal there
  const ok = withCodex(makeHome());
  assert.equal((await run3(ok, ['switch', 'snowy-plugin-codex', 'on'])).code, 0);

  const foreign = withCodex(makeHome());
  fs.mkdirSync(agentsDir(foreign));
  fs.writeFileSync(path.join(agentsDir(foreign), 'snowy-implementer.toml'), 'name = "snowy-implementer"\ndescription = "mine"\ndeveloper_instructions = "mine"\n');
  const f = await run3(foreign, ['switch', 'snowy-agents-codex', 'on']);
  assert.equal(f.code, 1);
  assert.match(f.err, /refusing to replace ~\/\.codex\/agents\/snowy-implementer\.toml/);
  assert.equal(read(path.join(agentsDir(foreign), 'snowy-implementer.toml')), 'name = "snowy-implementer"\ndescription = "mine"\ndeveloper_instructions = "mine"\n');
  assert.equal(fs.readdirSync(agentsDir(foreign)).length, 4, 'the other three are written');

  const damaged = withCodex(makeHome(), CONFIG + '\n# snowy:begin snowy-plugin-codex\n[marketplaces.snowy-config]\n');
  const d = await run3(damaged, ['switch', 'snowy-plugin-codex', 'on']);
  assert.equal(d.code, 1);
  assert.match(d.err, /damaged/);
});

test('slice3 8. no ~/.codex: the Codex pieces are skipped; a stale block or agent is updated with a backup', async () => {
  const home = makeHome();
  const r = await run3(home, ['apply', 'slice3']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /snowy-plugin-codex: ~\/\.codex does not exist \(Codex not set up\); skipped/);
  assert.match(r.out, /snowy-agents-codex: ~\/\.codex does not exist/);
  assert.equal(fs.existsSync(path.join(home, '.codex')), false);
  assert.equal(readSettings(home), expectedSettings());

  // an older snowy block (another repo path) and an older generated agent are updated, and undo puts them back
  const old = withCodex(makeHome(), CONFIG + '\n' + codexPluginBlock('/old/repo').text);
  fs.mkdirSync(agentsDir(old));
  const oldAgent = '# snowy:generated from content/agents/implementer.md (older)\nname = "snowy-implementer"\n';
  fs.writeFileSync(path.join(agentsDir(old), 'snowy-implementer.toml'), oldAgent);
  const before = fullSnapshot(old);
  const u = await run3(old, ['apply', 'slice3']);
  assert.equal(u.code, 0, u.err);
  assert.match(u.out, /update snowy's block/);
  assert.equal(read(cfg(old)), CONFIG + '\n' + codexPluginBlock(ROOT).text);
  assert.match(u.out, /update ~\/\.codex\/agents\/snowy-implementer\.toml/);
  assert.equal((await run3(old, ['uninstall'])).code, 0);
  assert.deepEqual(fullSnapshot(old, isSnowyData), before);
});

test('slice3 9. a marketplace entry that pointed elsewhere is repointed, and undo restores it', async () => {
  const base = JSON.parse(ORIGINAL);
  base.extraKnownMarketplaces = { 'snowy-config': { source: { source: 'github', repo: 'someone/snowy-config' } }, other: { source: { source: 'github', repo: 'a/b' } } };
  base.enabledPlugins['snowy@snowy-config'] = false;
  const text = JSON.stringify(base, null, 2) + '\n';
  const home = makeHome({ settings: text });
  const r = await run3(home, ['switch', 'snowy-plugin-claude', 'on']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /repoint extraKnownMarketplaces\["snowy-config"\]/);
  const s = JSON.parse(readSettings(home));
  assert.deepEqual(s.extraKnownMarketplaces['snowy-config'], { source: { source: 'directory', path: ROOT } });
  assert.deepEqual(s.extraKnownMarketplaces.other, { source: { source: 'github', repo: 'a/b' } });
  assert.equal(s.enabledPlugins['snowy@snowy-config'], true);
  // an unrelated edit forces the key-level undo
  s.verbose = false;
  fs.writeFileSync(settingsPath(home), JSON.stringify(s, null, 2) + '\n');
  assert.equal((await run3(home, ['switch', 'snowy-plugin-claude', 'off'])).code, 0);
  const back = JSON.parse(readSettings(home));
  assert.deepEqual(back.extraKnownMarketplaces, base.extraKnownMarketplaces);
  assert.equal(back.enabledPlugins['snowy@snowy-config'], false);
  assert.equal(back.verbose, false);
});

test('slice3 10. missing marketplace files in the repo: refused before any change', async () => {
  const home = withCodex(makeHome());
  const r = await run(home, ['apply', 'slice3'], { env: envFor(home) }); // the fixture repo has no plugins
  assert.equal(r.code, 1);
  assert.match(r.err, /marketplace\.json is missing; run `snowy gen`/);
  assert.equal(readSettings(home), ORIGINAL);
  assert.equal(read(cfg(home)), CONFIG);
});

test('slice3 11. doctor reports Slice 3 before and after; install runs slice1, slice2 and slice3', async () => {
  const home = withCodex(makeHome());
  const pre = await run3(home, ['doctor']);
  assert.equal(pre.code, 0, pre.err);
  assert.match(pre.out, /^8\. Workflow commands \(slice3\)$/m);
  assert.match(pre.out, /ok +generated plugin files in .*: match content\//);
  assert.match(pre.out, /ok +Claude plugin skills: 7 \(7 run only when typed\)/);
  assert.match(pre.out, /ok +Codex plugin skills: 7 \(7 with implicit invocation off\)/);
  assert.match(pre.out, /WARN +Claude extraKnownMarketplaces\["snowy-config"\]: absent/);
  assert.match(pre.out, /WARN +Codex marketplace snowy-config .*: not configured/);
  assert.match(pre.out, /WARN +~\/\.codex\/agents\/snowy-implementer\.toml: missing/);
  const dry = await run3(home, ['install', '--dry-run']);
  assert.equal(dry.code, 0, dry.err);
  assert.match(dry.out, /dead-hooks: remove/);
  assert.match(dry.out, /snowy-plugin-claude: add extraKnownMarketplaces/);
  assert.match(dry.out, /snowy-agents-codex: would write/);
  assert.equal((await run3(home, ['apply', 'slice3'])).code, 0);
  const post = await run3(home, ['doctor', '--json']);
  const r = JSON.parse(post.out).slice3;
  assert.equal(r.claude.marketplace, 'ours');
  assert.equal(r.claude.enabled, 'true');
  assert.equal(r.codex.config, 'block');
  assert.deepEqual(r.agents.files.map((f: any) => f.state), ['current', 'current', 'current', 'current']);
  // drift: an agent file edited by hand
  fs.appendFileSync(path.join(agentsDir(home), 'snowy-task-reviewer.toml'), '# edit\n');
  const drift = await run3(home, ['doctor']);
  assert.match(drift.out, /WARN +~\/\.codex\/agents\/snowy-task-reviewer\.toml: drifted/);
});
