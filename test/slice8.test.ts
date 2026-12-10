// Slice 8 install piece: `snowy switch tree on|off`, `snowy apply slice8`, install/uninstall.
// The config.toml edit round trip on a realistic synthetic copy (byte-identical after off, other
// blocks untouched, a user edit elsewhere survives, a herdr-radar block rewrite, no prefix+d,
// prefix+d bound elsewhere), the pipeline.json switch, `herdr plugin link` through a fake herdr
// (never the real one), --dry-run, and the doctor section.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, FIX, envFor, journalLines, makeHome, run, snapshot, tempDir } from './helpers.ts';
import { S2_REGISTRY } from './slice2-helpers.ts';
import { FAKE_NODE, HERDR_CONFIG, HERDR_CONFIG_NO_KEY } from './tree-helpers.ts';
import { BLOCK_END, BLOCK_START, applyHerdrConfig, herdrConfigState, planHerdrConfig, revertHerdrConfig, snowyCommand } from '../src/tree/herdrconf.ts';
import type { HerdrRunner } from '../src/prune/herdr.ts';
import { resolvePaths } from '../src/core/paths.ts';

/** A repo dir with the fixture content and the real adapters/herdr-plugin (what `herdr plugin link` gets). */
function repoDir(): string {
  const d = tempDir('repo-');
  for (const p of ['shared', 'claude']) fs.symlinkSync(path.join(FIX, 'repo', p), path.join(d, p));
  fs.cpSync(path.join(ROOT, 'adapters', 'herdr-plugin'), path.join(d, 'adapters', 'herdr-plugin'), { recursive: true });
  return d;
}

const confPath = (home: string): string => path.join(home, '.config', 'herdr', 'config.toml');
const regPath = (home: string): string => path.join(home, '.config', 'herdr', 'plugins.json');
const pipePath = (home: string): string => resolvePaths({ SNOWY_HOME: home }).pipelineConfig;

function treeHome(conf: string | null = HERDR_CONFIG): { home: string; env: NodeJS.ProcessEnv; repo: string } {
  const home = makeHome();
  const repo = repoDir();
  fs.mkdirSync(path.join(home, '.config', 'herdr'), { recursive: true });
  fs.writeFileSync(regPath(home), S2_REGISTRY);
  if (conf !== null) fs.writeFileSync(confPath(home), conf);
  return { home, env: envFor(home, { SNOWY_REPO_DIR: repo }), repo };
}

/** A fake herdr: `plugin link <dir>` reads its manifest id and adds a registry entry; unlink removes it. */
function fakeHerdr(home: string): { run: HerdrRunner; calls: string[][] } {
  const calls: string[][] = [];
  return {
    calls,
    run: (args) => {
      calls.push(args);
      const list = JSON.parse(fs.readFileSync(regPath(home), 'utf8'));
      if (args[0] === 'plugin' && args[1] === 'link') {
        const toml = fs.readFileSync(path.join(args[2], 'herdr-plugin.toml'), 'utf8');
        const id = /^id\s*=\s*"([^"]+)"/m.exec(toml)![1];
        list.push({ plugin_id: id, name: 'snowy', version: '0.1.0', enabled: true, source: { kind: 'local' }, plugin_root: args[2], manifest_path: path.join(args[2], 'herdr-plugin.toml') });
        fs.writeFileSync(regPath(home), JSON.stringify(list, null, 2) + '\n');
        return `linked ${id}\n`;
      }
      if (args[0] === 'plugin' && args[1] === 'unlink') {
        fs.writeFileSync(regPath(home), JSON.stringify(list.filter((x: any) => x.plugin_id !== args[2]), null, 2) + '\n');
        return `unlinked ${args[2]}\n`;
      }
      if (args[0] === 'server' && args[1] === 'reload-config') return 'reloaded\n';
      throw new Error(`fake herdr: unexpected ${args.join(' ')}`);
    },
  };
}

const MAIN = '/r/src/cli/main.ts';
const SUMMARY = snowyCommand(FAKE_NODE, MAIN, ['--summary']);
const POPUP = snowyCommand(FAKE_NODE, MAIN, []);

const diffLines = (a: string, b: string): [string, string][] => {
  const x = a.split('\n');
  const y = b.split('\n');
  assert.equal(x.length, y.length, 'same number of lines');
  return x.map((l, i) => [l, y[i]] as [string, string]).filter(([l, m]) => l !== m);
};

test('config.toml plan: three single-line edits, everything else byte for byte', () => {
  const ch = planHerdrConfig(HERDR_CONFIG, SUMMARY, POPUP);
  assert.deepEqual(ch.notes, []);
  assert.equal(ch.appended, null);
  assert.deepEqual(ch.edits.map((e) => e.what), ['tab-bar', 'key-command', 'key-description']);
  const out = applyHerdrConfig(HERDR_CONFIG, ch);
  const d = diffLines(HERDR_CONFIG, out);
  assert.equal(d.length, 3);
  // the tab-bar line keeps its indentation, interval, timeout and trailing comma
  assert.equal(d[0][1], `  { type = "command", command = "exec '/opt/node/bin/node' --disable-warning=ExperimentalWarning '/r/src/cli/main.ts' tree --summary", interval_seconds = 10, timeout_seconds = 4 },`);
  assert.equal(d[1][1], `command = "exec '/opt/node/bin/node' --disable-warning=ExperimentalWarning '/r/src/cli/main.ts' tree"`);
  assert.equal(d[2][1], 'description = "snowy tree"');
  // the popup size, the radar blocks, the theme and the other tab-bar entries are untouched
  assert.ok(out.includes('width = "96%"\nheight = "86%"\n# <<< agent board shortcut'));
  assert.ok(out.includes('{ type = "zoom" },') && out.includes('example.radar/tabbar'));
  assert.deepEqual(herdrConfigState(out), { tabBar: 'snowy', key: 'snowy' });
  assert.deepEqual(herdrConfigState(HERDR_CONFIG), { tabBar: 'agent-board', key: 'agent-board' });
  // already applied: nothing to do
  const again = planHerdrConfig(out, SUMMARY, POPUP);
  assert.deepEqual([again.edits, again.appended], [[], null]);
  // revert in a changed file
  assert.equal(revertHerdrConfig(out, ch).text, HERDR_CONFIG);
  assert.throws(() => snowyCommand("/o'brien/node", MAIN, []), /quote or backslash/);
});

test('config.toml plan: no prefix+d appends a marked block; prefix+d bound elsewhere is left alone', () => {
  const ch = planHerdrConfig(HERDR_CONFIG_NO_KEY, SUMMARY, POPUP);
  assert.equal(ch.edits.length, 1);
  assert.ok(ch.appended!.startsWith(BLOCK_START) && ch.appended!.endsWith(BLOCK_END));
  const out = applyHerdrConfig(HERDR_CONFIG_NO_KEY, ch);
  assert.ok(out.startsWith(HERDR_CONFIG_NO_KEY.replace(/agent-board\.cjs' --summary"/, '').slice(0, 200)));
  assert.match(out, /\n\n# >>> snowy tree shortcut\n\[\[keys\.command\]\]\nkey = "prefix\+d"\ntype = "popup"\ncommand = "exec .* tree"\ndescription = "snowy tree"\nwidth = "96%"\nheight = "86%"\n# <<< snowy tree shortcut\n$/);
  assert.equal(revertHerdrConfig(out, ch).text, HERDR_CONFIG_NO_KEY);
  const other = HERDR_CONFIG.replace(`command = "exec '/Users/dev/.nvm/versions/node/v26.10.0/bin/node' '/Users/dev/.config/herdr/agent-board.cjs'"`, 'command = "lazygit"');
  const o = planHerdrConfig(other, SUMMARY, POPUP);
  assert.deepEqual(o.edits.map((e) => e.what), ['tab-bar']);
  assert.deepEqual(o.notes, ['prefix+d is bound to something other than the agent-board popup; left as is']);
  const noTab = planHerdrConfig(HERDR_CONFIG.replace(/^ {2}\{ type = "command", command = "exec .*agent-board\.cjs' --summary".*\n/m, ''), SUMMARY, POPUP);
  assert.deepEqual(noTab.notes, ['no agent-board entry in tab_bar_right; tab bar left as is']);
});

test('switch tree on/off: pipeline.json, herdr plugin link through a fake herdr, config.toml; off restores all byte for byte', async () => {
  const { home, env } = treeHome();
  fs.mkdirSync(path.dirname(pipePath(home)), { recursive: true });
  const pipeBefore = '{\n  "consumers": {\n    "log": true\n  }\n}\n';
  fs.writeFileSync(pipePath(home), pipeBefore);
  const h = fakeHerdr(home);
  const before = snapshot(home);
  const regBefore = fs.readFileSync(regPath(home), 'utf8');
  const on = await run(home, ['switch', 'tree', 'on'], { env, herdr: h.run, node: FAKE_NODE });
  assert.equal(on.code, 0, on.err);
  assert.match(on.out, /tree: turn on the sessions consumer in pipeline\.json/);
  assert.match(on.out, /tree: linked herdr plugin snowy \(journal /);
  assert.match(on.out, /tab_bar_right agent-board --summary entry → snowy tree --summary/);
  assert.match(on.out, /prefix\+d agent-board popup → snowy tree/);
  assert.deepEqual(JSON.parse(fs.readFileSync(pipePath(home), 'utf8')).consumers, { log: true, sessions: true });
  const reg = JSON.parse(fs.readFileSync(regPath(home), 'utf8'));
  assert.equal(reg.at(-1).plugin_id, 'snowy');
  assert.equal(reg.at(-1).plugin_root, path.join(env.SNOWY_REPO_DIR!, 'adapters', 'herdr-plugin'));
  const conf = fs.readFileSync(confPath(home), 'utf8');
  assert.equal(diffLines(HERDR_CONFIG, conf).length, 3);
  assert.ok(conf.includes(`'${path.join(env.SNOWY_REPO_DIR!, 'src', 'cli', 'main.ts')}' tree --summary`));
  assert.deepEqual(h.calls, [['plugin', 'link', path.join(env.SNOWY_REPO_DIR!, 'adapters', 'herdr-plugin')], ['server', 'reload-config']]);
  const parts = journalLines(home).map((l) => JSON.parse(l)).filter((x) => x.details?.feature === 'tree').map((x) => x.details.part);
  assert.deepEqual(parts, ['pipeline-sessions', 'herdr-link', 'herdr-config']);
  // a second on changes nothing
  const n = journalLines(home).length;
  const again = await run(home, ['switch', 'tree', 'on'], { env, herdr: h.run, node: FAKE_NODE });
  assert.equal(again.code, 0, again.err);
  assert.match(again.out, /herdr plugin snowy is already linked/);
  assert.equal(journalLines(home).length, n);
  // doctor sees it all
  const doc = await run(home, ['doctor'], { env, herdr: h.run });
  assert.match(doc.out, /Session tree \(Slice 8\)/);
  assert.match(doc.out, /sessions consumer: on in pipeline\.json; daemon stopped/);
  assert.match(doc.out, /herdr plugin snowy: linked/);
  const dj = JSON.parse((await run(home, ['doctor', '--json'], { env, herdr: h.run })).out);
  assert.deepEqual([dj.tree.consumer.config, dj.tree.plugin.state, dj.tree.config.tabBar, dj.tree.config.key], [true, 'linked', 'snowy', 'snowy']);
  // off: unlink, then the journal puts every file back
  h.calls.length = 0;
  const off = await run(home, ['switch', 'tree', 'off'], { env, herdr: h.run, node: FAKE_NODE });
  assert.equal(off.code, 0, off.err);
  assert.deepEqual(h.calls, [['plugin', 'unlink', 'snowy'], ['server', 'reload-config']]);
  assert.equal(fs.readFileSync(confPath(home), 'utf8'), HERDR_CONFIG, 'config.toml byte-identical after off');
  assert.equal(fs.readFileSync(pipePath(home), 'utf8'), pipeBefore);
  assert.deepEqual(JSON.parse(fs.readFileSync(regPath(home), 'utf8')), JSON.parse(regBefore));
  const after = snapshot(home);
  for (const k of Object.keys(before)) if (!k.startsWith('.local/share/snowy') && !k.startsWith('.local/state/snowy')) assert.equal(after[k], before[k], k);
});

test('switch tree off keeps a user edit made elsewhere in config.toml, and copes with a radar tab-bar rewrite', async () => {
  const { home, env } = treeHome();
  const h = fakeHerdr(home);
  assert.equal((await run(home, ['switch', 'tree', 'on'], { env, herdr: h.run, node: FAKE_NODE })).code, 0);
  // the user edits another part of the file, and herdr-radar rewrites its tab-bar block
  let conf = fs.readFileSync(confPath(home), 'utf8');
  conf = conf.replace('sidebar_width = 36', 'sidebar_width = 40');
  conf = conf.replace(/^ {2}\{ type = "command", command = "exec .* tree --summary".*\n/m, '');
  fs.writeFileSync(confPath(home), conf);
  const off = await run(home, ['switch', 'tree', 'off'], { env, herdr: h.run, node: FAKE_NODE });
  assert.equal(off.code, 0, off.err);
  assert.match(off.err, /config\.toml changed since snowy's tree edit .*; undoing only snowy's part: 2 entries restored; 1 no longer found as snowy wrote it \(left as is\)/);
  const back = fs.readFileSync(confPath(home), 'utf8');
  assert.ok(back.includes('sidebar_width = 40'), 'the user edit survives');
  assert.equal(back, HERDR_CONFIG.replace('sidebar_width = 36', 'sidebar_width = 40').replace(/^ {2}\{ type = "command", command = "exec .*agent-board\.cjs' --summary".*\n/m, ''));
  assert.deepEqual(herdrConfigState(back), { tabBar: 'absent', key: 'agent-board' });
});

test('switch tree with no prefix+d binding appends a block; off removes it byte for byte', async () => {
  const { home, env } = treeHome(HERDR_CONFIG_NO_KEY);
  const h = fakeHerdr(home);
  assert.equal((await run(home, ['switch', 'tree', 'on'], { env, herdr: h.run, node: FAKE_NODE })).code, 0);
  const conf = fs.readFileSync(confPath(home), 'utf8');
  assert.ok(conf.includes(BLOCK_START) && conf.endsWith(BLOCK_END + '\n'));
  // the user appends their own key after snowy's block
  fs.appendFileSync(confPath(home), '\n[[keys.command]]\nkey = "prefix+g"\ntype = "popup"\ncommand = "lazygit"\n');
  assert.equal((await run(home, ['switch', 'tree', 'off'], { env, herdr: h.run })).code, 0);
  assert.equal(fs.readFileSync(confPath(home), 'utf8'), HERDR_CONFIG_NO_KEY + '\n[[keys.command]]\nkey = "prefix+g"\ntype = "popup"\ncommand = "lazygit"\n');
});

test('--dry-run writes nothing; a trial home without an injected herdr never links; no herdr config is skipped', async () => {
  const { home, env } = treeHome();
  const h = fakeHerdr(home);
  const before = snapshot(home);
  const dry = await run(home, ['switch', 'tree', 'on', '--dry-run'], { env, herdr: h.run, node: FAKE_NODE });
  assert.equal(dry.code, 0, dry.err);
  assert.match(dry.out, /would back up ~\/\.config\/herdr\/plugins\.json, then run `herdr plugin link /);
  assert.match(dry.out, /^\+.*tree --summary/m);
  assert.deepEqual(snapshot(home), before);
  assert.deepEqual(h.calls, []);
  // no runner injected: herdr is never run in a trial home
  const r = await run(home, ['switch', 'tree', 'on'], { env, node: FAKE_NODE });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /herdr plugin: skipped: herdr is never run outside the real home/);
  assert.ok(!fs.readFileSync(regPath(home), 'utf8').includes('"snowy"'));
  assert.equal(diffLines(HERDR_CONFIG, fs.readFileSync(confPath(home), 'utf8')).length, 3);
  assert.equal((await run(home, ['switch', 'tree', 'off'], { env })).code, 0);
  assert.equal(fs.readFileSync(confPath(home), 'utf8'), HERDR_CONFIG);
  // herdr not set up at all
  const bare = treeHome(null);
  const b = await run(bare.home, ['switch', 'tree', 'on'], { env: bare.env, herdr: fakeHerdr(bare.home).run, node: FAKE_NODE });
  assert.match(b.out, /config\.toml does not exist \(herdr not set up\); config entries skipped/);
  assert.equal(fs.existsSync(confPath(bare.home)), false);
  assert.equal((await run(home, ['switch', 'tree', 'sideways'], { env })).code, 2);
});

test('apply slice8 and install → uninstall: slice8 runs last and everything reverts', async () => {
  const { home, env } = treeHome();
  const h = fakeHerdr(home);
  const confBefore = fs.readFileSync(confPath(home), 'utf8');
  const regBefore = fs.readFileSync(regPath(home), 'utf8');
  const a = await run(home, ['apply', 'slice8', '--dry-run'], { env, herdr: h.run, node: FAKE_NODE });
  assert.equal(a.code, 0, a.err);
  const i = await run(home, ['install'], { env, herdr: h.run, node: FAKE_NODE });
  assert.equal(i.code, 0, i.err);
  const feats = journalLines(home).map((l) => JSON.parse(l)).map((x) => x.details?.feature ?? x.op);
  assert.equal(feats.at(-1), 'tree');
  assert.deepEqual(feats.slice(-3), ['tree', 'tree', 'tree']);
  assert.equal(diffLines(confBefore, fs.readFileSync(confPath(home), 'utf8')).length, 3);
  const u = await run(home, ['uninstall'], { env, herdr: h.run });
  assert.equal(u.code, 0, u.err);
  assert.equal(fs.readFileSync(confPath(home), 'utf8'), confBefore);
  assert.deepEqual(JSON.parse(fs.readFileSync(regPath(home), 'utf8')), JSON.parse(regBefore));
  assert.ok(!fs.existsSync(pipePath(home)) || !JSON.parse(fs.readFileSync(pipePath(home), 'utf8')).consumers?.sessions);
});
