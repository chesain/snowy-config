// Slice 10, the work overlay: capture, the empty-diff takeover through `snowy sync`, secrets,
// refusals, round trips and the opt-in org-duplicates piece. Every name is invented.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { journalLines, snapshot } from './helpers.ts';
import { makeSlice9Home } from './slice9-helpers.ts';
import { GOLDEN_OVERLAY, MARKERS, SETTINGS, makeOverlay, makeSlice10Home, overlayFile, run10, settingsOf } from './slice10-helpers.ts';

const writeOverlay = (ov: string, doc: any): void => {
  fs.mkdirSync(path.join(ov, 'claude'), { recursive: true });
  fs.writeFileSync(overlayFile(ov), JSON.stringify(doc, null, 2) + '\n');
};
const golden = (): any => JSON.parse(fs.readFileSync(GOLDEN_OVERLAY, 'utf8'));
const overlayRecords = (home: string): any[] => journalLines(home).map((l) => JSON.parse(l)).filter((r) => r.details?.feature === 'work-overlay');
const doctorJson = async (home: string, ov: string): Promise<any> => JSON.parse((await run10(home, ov, ['doctor', '--json'])).out).overlay;

test('slice10 1. capture writes the golden overlay; a second capture is a no-op; --dry-run writes nothing', async () => {
  const home = makeSlice10Home();
  const ov = makeOverlay();
  const dry = await run10(home, ov, ['overlay', 'capture', '--dry-run']);
  assert.equal(dry.code, 0, dry.err);
  assert.equal(fs.existsSync(overlayFile(ov)), false);
  assert.match(dry.out, /dry run; nothing was written/);
  const r = await run10(home, ov, ['overlay', 'capture']);
  assert.equal(r.code, 0, r.err);
  assert.equal(fs.readFileSync(overlayFile(ov), 'utf8'), fs.readFileSync(GOLDEN_OVERLAY, 'utf8'));
  assert.match(r.out, /2 marketplaces, 3 plugins, 3 auto-mode environment rules, 2 env vars, 1 permission rule/);
  assert.match(r.out, /kept in place, by name only: ACME_GUARD_ALLOW, ACME_API_TOKEN/);
  assert.match(r.out, /left out env\.OTEL_EXPORTER_ACME_TAG \(managed policy controls it\)/);
  assert.match(r.out, /\[marketplaces\.acme-codex\]/);
  assert.match(r.out, /acme-warehouse/);
  assert.match(r.out, /org-synced copy: acme-core, acme-cost/);
  assert.equal(settingsOf(home), SETTINGS, 'capture never writes settings.json');
  const again = await run10(home, ov, ['overlay', 'capture']);
  assert.match(again.out, /is already current/);
  assert.equal(fs.readFileSync(overlayFile(ov), 'utf8'), fs.readFileSync(GOLDEN_OVERLAY, 'utf8'));
  assert.equal(journalLines(home).length, 0);
});

test('slice10 2. the empty-diff property: capture, then sync, on a home shaped like the real one changes 0 bytes', async () => {
  const home = makeSlice10Home({ home: makeSlice9Home({ llmArtifactSame: true }) });
  const ov = makeOverlay();
  assert.equal((await run10(home, ov, ['overlay', 'capture'])).code, 0);
  const before = doctorJson(home, ov);
  assert.equal((await before).drift, 11, 'before sync every overlay entry waits to be taken over');
  const r = await run10(home, ov, ['sync']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /work-overlay: take over 11 entries already in ~\/\.claude\/settings\.json, unchanged/);
  assert.match(r.out, /stays byte for byte as it is/);
  assert.equal(settingsOf(home), SETTINGS);
  const recs = overlayRecords(home);
  assert.equal(recs.length, 1);
  assert.equal(recs[0].sha_before, recs[0].sha_after);
  assert.equal(recs[0].details.owned.length, 11);
  const d = await doctorJson(home, ov);
  assert.equal(d.drift, 0);
  assert.equal(d.workOutside, 0);
  assert.ok(d.entries.some((e: any) => e.entry === 'enabledPlugins["acme-core@acme-claude"]' && e.layer === 'overlay'));
  assert.ok(d.entries.some((e: any) => e.entry === 'enabledPlugins["snowy@snowy-config"]' && e.layer === 'core'));
  assert.ok(d.entries.some((e: any) => e.entry === 'enabledPlugins["slack@anthropic-plugin-directory"]' && e.layer === 'personal'));
  assert.ok(d.files.some((f: any) => f.file === 'herdr/sidebar-rules.toml' && /3 workspace colour rules/.test(f.what)));
  const n = journalLines(home).length;
  const second = await run10(home, ov, ['sync']);
  assert.equal(second.code, 0, second.err);
  assert.match(second.out, /work-overlay: nothing to change/);
  assert.equal(journalLines(home).length, n, 'a second sync journals nothing');
  const off = await run10(home, ov, ['switch', 'work-overlay', 'off']);
  assert.equal(off.code, 0, off.err);
  assert.equal(settingsOf(home), SETTINGS);
});

test('slice10 3. secrets: a secret-looking value never reaches the overlay, output, the journal or owned.json', async () => {
  const home = makeSlice10Home();
  const ov = makeOverlay();
  let all = '';
  const go = async (argv: string[]): Promise<number> => {
    const r = await run10(home, ov, argv);
    all += r.out + r.err;
    return r.code;
  };
  for (const argv of [['overlay', 'capture', '--dry-run'], ['overlay', 'capture'], ['sync', '--dry-run'], ['switch', 'work-overlay', 'on', '--dry-run'], ['switch', 'work-overlay', 'on'], ['doctor'], ['doctor', '--json'], ['switch', 'org-duplicates', 'on', '--dry-run'], ['switch', 'work-overlay', 'off']]) await go(argv);
  const captured = fs.readFileSync(overlayFile(ov), 'utf8');
  assert.match(captured, /"ACME_GUARD_ALLOW"/, 'the secret-looking entry is listed by name');
  // an overlay hand-edited to carry a secret is refused without echoing it
  const doc = golden();
  doc.settings.env.ACME_DEPLOY_KEY = MARKERS[0];
  writeOverlay(ov, doc);
  assert.equal(await go(['switch', 'work-overlay', 'on']), 1);
  assert.match(all, /env\.ACME_DEPLOY_KEY: its value in the overlay looks like a secret/);
  // every overlay file but the one hand-edited above, the overlay file as capture wrote it, the journal and owned.json
  const files = Object.keys(snapshot(ov)).map((p) => path.join(ov, p)).filter((p) => fs.statSync(p).isFile() && p !== overlayFile(ov));
  files.push(path.join(home, '.local', 'share', 'snowy', 'journal.jsonl'), path.join(home, '.local', 'share', 'snowy', 'owned.json'));
  const stored = [captured, ...files.map((f) => fs.readFileSync(f, 'utf8'))].join('\n');
  for (const m of MARKERS) {
    assert.equal(all.includes(m), false, `output holds ${m}`);
    assert.equal(stored.includes(m), false, `a stored file holds ${m}`);
  }
  assert.ok(stored.includes('ACME_REGION'), 'non-secret work values do go in the record');
});

test('slice10 4. refusals: managed policy, another switch, an edit in place, a bad overlay file, no work names', async () => {
  const home = makeSlice10Home();
  const ov = makeOverlay();
  const refuse = async (doc: any, re: RegExp): Promise<void> => {
    writeOverlay(ov, doc);
    const r = await run10(home, ov, ['switch', 'work-overlay', 'on']);
    assert.equal(r.code, 1, r.out);
    assert.match(r.err, re);
    assert.equal(settingsOf(home), SETTINGS);
    assert.equal(journalLines(home).length, 0);
  };
  const add = (f: (d: any) => void): any => {
    const d = golden();
    f(d);
    return d;
  };
  await refuse(add((d) => (d.settings.env.OTEL_LOGS_EXPORTER = 'none')), /env\.OTEL_LOGS_EXPORTER: managed policy controls it \(~\/\.claude\/remote-settings\.json sets env\.OTEL_LOGS_EXPORTER\)/);
  await refuse(add((d) => (d.settings.enabledPlugins['snowy@snowy-config'] = false)), /`snowy switch snowy-plugin-claude` owns it/);
  await refuse(add((d) => (d.settings.env.ACME_REGION = 'eu-west-1')), /env\.ACME_REGION: settings\.json has another value, and the overlay never edits an entry in place/);
  await refuse(add((d) => (d.settings.permissions.deny = ['Read(~/x)'])), /settings\.permissions\.deny is not a key the overlay holds \(work deny rules go in permissions\/deny-read\.txt/);
  await refuse(add((d) => (d.settings.hooks = {})), /settings\.hooks is not a key the overlay holds/);
  await refuse(add((d) => (d.keptInPlace.env.push('ACME_REGION'))), /env\.ACME_REGION is both an entry and kept in place/);
  // a managed settings file controls permission rules wholesale
  fs.rmSync(overlayFile(ov));
  const sys = path.join(home, 'Library', 'Application Support', 'ClaudeCode', 'managed-settings.json');
  fs.mkdirSync(path.dirname(sys), { recursive: true });
  fs.writeFileSync(sys, JSON.stringify({ allowManagedPermissionRulesOnly: true }));
  await refuse(golden(), /permissions\.allow: "mcp__plugin_acme-core_warehouse__query": managed policy controls it \(.*sets allowManagedPermissionRulesOnly\)/);
  fs.rmSync(sys);
  // capture needs the names
  fs.rmSync(path.join(ov, 'work-names.txt'));
  const c = await run10(home, ov, ['overlay', 'capture']);
  assert.equal(c.code, 1);
  assert.match(c.err, /overlay capture needs .*work-names\.txt/);
  // a hand edit to an entry snowy owns is refused; capture takes the live value and sync accepts it
  fs.writeFileSync(path.join(ov, 'work-names.txt'), 'acme\n');
  writeOverlay(ov, golden());
  assert.equal((await run10(home, ov, ['switch', 'work-overlay', 'on'])).code, 0);
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), SETTINGS.replace('"us-east-2"', '"us-west-1"'));
  const r = await run10(home, ov, ['sync']);
  assert.equal(r.code, 1);
  assert.match(r.err, /env\.ACME_REGION: settings\.json has another value, changed by hand since snowy synced it/);
  assert.match((await run10(home, ov, ['overlay', 'capture'])).out, /env\.ACME_REGION: took the live value/);
  const ok = await run10(home, ov, ['switch', 'work-overlay', 'on']);
  assert.equal(ok.code, 0, ok.err);
  assert.match(ok.out, /take over 1 entries/);
});

test('slice10 5. round trips: add, update and remove are journaled; off and uninstall give back the exact bytes', async () => {
  const home = makeSlice10Home();
  const ov = makeOverlay();
  const doc = golden();
  doc.settings.env.ACME_PROFILE = 'dev';
  doc.settings.enabledPlugins['notes@acme-claude'] = true;
  doc.settings.permissions.ask = ['Bash(acme-deploy:*)'];
  writeOverlay(ov, doc);
  const r = await run10(home, ov, ['switch', 'work-overlay', 'on']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /add env\.ACME_PROFILE/);
  const s1 = JSON.parse(settingsOf(home));
  assert.equal(s1.env.ACME_PROFILE, 'dev');
  assert.equal(s1.enabledPlugins['notes@acme-claude'], true);
  assert.deepEqual(s1.permissions.ask, ['Bash(git push:*)', 'Bash(acme-deploy:*)']);
  // the overlay changes one value and drops one entry
  doc.settings.env.ACME_PROFILE = 'prod';
  delete doc.settings.enabledPlugins['acme-cost@acme-claude'];
  writeOverlay(ov, doc);
  const u = await run10(home, ov, ['sync']);
  assert.equal(u.code, 0, u.err);
  assert.match(u.out, /update env\.ACME_PROFILE/);
  assert.match(u.out, /remove enabledPlugins\["acme-cost@acme-claude"\]/);
  const s2 = JSON.parse(settingsOf(home));
  assert.equal(s2.env.ACME_PROFILE, 'prod');
  assert.equal(Object.hasOwn(s2.enabledPlugins, 'acme-cost@acme-claude'), false);
  assert.equal(overlayRecords(home).length, 2);
  const off = await run10(home, ov, ['switch', 'work-overlay', 'off']);
  assert.equal(off.code, 0, off.err);
  assert.equal(settingsOf(home), SETTINGS, 'off restores byte for byte');
  assert.equal((await run10(home, ov, ['switch', 'work-overlay', 'on'])).code, 0);
  const un = await run10(home, ov, ['uninstall']);
  assert.equal(un.code, 0, un.err);
  assert.equal(settingsOf(home), SETTINGS, 'uninstall restores byte for byte');
});

test('slice10 6. off after a user edit undoes only the overlay part, and containers it made go again', async () => {
  const home = makeSlice10Home({ settings: '{\n  "theme": "dark"\n}\n' });
  const ov = makeOverlay();
  writeOverlay(ov, golden());
  const r = await run10(home, ov, ['switch', 'work-overlay', 'on']);
  assert.equal(r.code, 0, r.err);
  const s = JSON.parse(settingsOf(home));
  assert.deepEqual(s.autoMode.environment.length, 3);
  s.theme = 'light';
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify(s, null, 2) + '\n');
  const off = await run10(home, ov, ['switch', 'work-overlay', 'off']);
  assert.equal(off.code, 0, off.err);
  assert.match(off.err, /undoing only snowy's part: put back 11 overlay entries/);
  assert.equal(settingsOf(home), '{\n  "theme": "light"\n}\n');
});

test('slice10 7. org-duplicates is opt-in: sync leaves the synced copies alone; on turns off the non-required one; off restores', async () => {
  const home = makeSlice10Home();
  const ov = makeOverlay();
  writeOverlay(ov, golden());
  assert.equal((await run10(home, ov, ['switch', 'work-overlay', 'on'])).code, 0);
  const mid = settingsOf(home);
  assert.equal(JSON.parse(mid).enabledPlugins['acme-core@synced'], undefined);
  const on = await run10(home, ov, ['switch', 'org-duplicates', 'on']);
  assert.equal(on.code, 0, on.err);
  assert.match(on.out, /acme-cost@synced is required by your organization and can't be turned off; left on/);
  const ep = JSON.parse(settingsOf(home)).enabledPlugins;
  assert.equal(ep['acme-core@synced'], false);
  assert.equal(Object.hasOwn(ep, 'acme-cost@synced'), false);
  assert.equal(Object.hasOwn(ep, 'helper-kit@synced'), false, 'a synced plugin with no marketplace copy is no duplicate');
  const d = await doctorJson(home, ov);
  assert.ok(d.duplicates.some((x: any) => x.name === 'acme-core' && x.off));
  assert.ok(d.entries.some((e: any) => e.entry === 'enabledPlugins["acme-core@synced"]' && e.layer === 'overlay' && !e.warn));
  assert.match((await run10(home, ov, ['sync'])).out, /work-overlay: nothing to change/);
  const off = await run10(home, ov, ['switch', 'org-duplicates', 'off']);
  assert.equal(off.code, 0, off.err);
  assert.equal(settingsOf(home), mid);
});

test('slice10 8. dry runs write nothing, journal included', async () => {
  const home = makeSlice10Home({ home: makeSlice9Home({ llmArtifactSame: true }) });
  const ov = makeOverlay();
  const doc = golden();
  doc.settings.env.ACME_PROFILE = 'dev';
  writeOverlay(ov, doc);
  fs.rmSync(path.join(ov, 'work-names.txt'));
  fs.writeFileSync(path.join(ov, 'work-names.txt'), 'acme\nwidget\n');
  const before = { home: snapshot(home), ov: snapshot(ov) };
  for (const argv of [['overlay', 'capture', '--dry-run'], ['switch', 'work-overlay', 'on', '--dry-run'], ['sync', '--dry-run'], ['switch', 'org-duplicates', 'on', '--dry-run'], ['switch', 'work-overlay', 'off', '--dry-run']]) {
    const r = await run10(home, ov, argv);
    assert.equal(r.code, 0, `${argv.join(' ')}: ${r.err}`);
  }
  assert.deepEqual(snapshot(home), before.home);
  assert.deepEqual(snapshot(ov), before.ov);
});

test('slice10 9. without an overlay file, sync owns nothing and leaves owned entries as they are', async () => {
  const home = makeSlice10Home();
  const none = path.join(home, 'no-overlay');
  const r = await run10(home, none, ['switch', 'work-overlay', 'on']);
  assert.equal(r.code, 0);
  assert.match(r.out, /no overlay file .*`snowy overlay capture` writes it/);
  const d = await doctorJson(home, none);
  assert.equal(d.exists, false);
  assert.equal(d.workOutside, 0, 'without work-names.txt nothing is called work');
  const ov = makeOverlay();
  writeOverlay(ov, golden());
  assert.equal((await run10(home, ov, ['switch', 'work-overlay', 'on'])).code, 0);
  fs.rmSync(overlayFile(ov));
  const again = await run10(home, ov, ['switch', 'work-overlay', 'on']);
  assert.match(again.out, /the 11 entries snowy owns stay as they are/);
  assert.equal(settingsOf(home), SETTINGS);
});

test('slice10 10. doctor warns about work-looking entries outside the overlay and work names in published content', async () => {
  const home = makeSlice10Home();
  const ov = makeOverlay();
  let d = await doctorJson(home, ov);
  assert.equal(d.workOutside, 13, 'before capture every work entry sits outside the overlay, the two secret-looking ones included');
  assert.ok(d.entries.find((e: any) => e.entry === 'enabledPlugins["wiki@corp-plugins"]').warn, 'a plugin from a work marketplace is work');
  assert.ok(d.entries.find((e: any) => e.entry === 'env.ACME_REGION').warn);
  assert.equal(d.entries.find((e: any) => e.entry === 'env.OTEL_EXPORTER_ACME_TAG').warn, false, 'managed policy sets it: nothing to move');
  assert.equal(d.content.length, 0);
  // a name that does appear in content/instructions (here: a word of the personal section) is reported by file
  fs.appendFileSync(path.join(ov, 'work-names.txt'), 'herdr\n');
  d = await doctorJson(home, ov);
  assert.ok(d.content.some((c: string) => c.startsWith('content/instructions/personal/claude.md: ')));
  const text = (await run10(home, ov, ['doctor'])).out;
  assert.match(text, /Work overlay \(Slice 10\)/);
  assert.match(text, /WARN {2}content\/instructions\/personal\/claude\.md: \d+ line\(s\) name work; published content must not/);
  for (const m of MARKERS) assert.equal(text.includes(m), false);
});

test('slice10 doctor: the .env deny rules env-mask added are core, not "yours"', async () => {
  const home = makeSlice10Home();
  const ov = makeOverlay();
  assert.equal((await run10(home, ov, ['switch', 'env-mask', 'on'])).code, 0);
  const env = (await doctorJson(home, ov)).entries.filter((e: any) => /^permissions\.(deny|ask): ".*\.env|reveal/.test(e.entry));
  assert.equal(env.length, 9, JSON.stringify(env));
  for (const e of env) assert.deepEqual([e.layer, e.state], ['core', '`snowy switch env-mask`'], e.entry);
});
