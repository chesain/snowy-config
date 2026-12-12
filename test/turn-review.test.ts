// Slice 6 install pieces with a fake `code`: `snowy switch vscode on|off` (extension install,
// marker, opener switch), `snowy switch paceguard on|gate|off`, `apply slice6`, `install` →
// `uninstall`, the doctor section, and `snowy turns review` with no id (open in VS Code).
// Nothing here runs the real `code`; every home is a throwaway one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { FIX, envFor, journalLines, makeHome, run, snapshot, tempDir } from './helpers.ts';
import { codeBinary, resolvePaths } from '../src/core/paths.ts';
import { writeRecord } from '../src/turns/record.ts';
import { repoLookup } from '../src/pipeline/repo.ts';
import { requestsDir } from '../src/tree/actions.ts';
import * as core from '../vscode/src/core.ts';
import { makeRepo, testRunner } from './turns-helpers.ts';
import { rec } from './turn-review-helpers.ts';

const VSIX = path.join(FIX, 'repo', 'vscode', 'dist', 'snowy-turns-0.1.0.vsix');

type Fake = { calls: string[][]; installed: string | null; code: (args: string[]) => string };
function fakeCode(installed: string | null = null, fail?: NodeJS.ErrnoException): Fake {
  const f: Fake = {
    calls: [],
    installed,
    code: (args) => {
      f.calls.push(args);
      if (fail) throw fail;
      if (args[0] === '--list-extensions') return `ms-python.python@2026.1.0\n${f.installed ? `snowy.snowy-turns@${f.installed}\n` : ''}`;
      if (args[0] === '--install-extension') {
        f.installed = '0.1.0';
        return 'Extension was successfully installed.\n';
      }
      if (args[0] === '--uninstall-extension') {
        f.installed = null;
        return 'Extension was successfully uninstalled!\n';
      }
      throw new Error(`unexpected code ${args.join(' ')}`);
    },
  };
  return f;
}

/** The home without snowy's own data folder (journal and backups stay after an undo). */
const userFiles = (home: string): Record<string, string> => Object.fromEntries(Object.entries(snapshot(home)).filter(([k]) => !k.startsWith('.local/share/snowy') && k !== '.local/share' && k !== '.local'));

const pipelineJson = (home: string): any => JSON.parse(fs.readFileSync(path.join(home, '.config', 'snowy', 'pipeline.json'), 'utf8'));
const marker = (home: string): string => path.join(home, '.local', 'share', 'snowy', 'vscode-extension.json');

test('switch vscode on: installs the .vsix with code, records it, turns the opener on; again: nothing; off: uninstalls and restores', async () => {
  const home = makeHome();
  const before = userFiles(home);
  const f = fakeCode();
  const on = await run(home, ['switch', 'vscode', 'on'], { code: f.code });
  assert.equal(on.code, 0, on.err);
  assert.deepEqual(f.calls, [['--list-extensions', '--show-versions'], ['--install-extension', VSIX, '--force']]);
  assert.match(on.out, /vscode: run `code --install-extension .*snowy-turns-0\.1\.0\.vsix --force`/);
  assert.deepEqual(JSON.parse(fs.readFileSync(marker(home), 'utf8')), { v: 1, id: 'snowy.snowy-turns', version: '0.1.0', vsix: VSIX, installed: '2026-12-08T12:00:00.000Z', prev: null });
  assert.deepEqual(pipelineJson(home), { consumers: { vscode: true } });
  assert.deepEqual(journalLines(home).map((l) => JSON.parse(l).details.part), ['vscode-extension', 'vscode-consumer']);
  // again: nothing new
  f.calls.length = 0;
  const again = await run(home, ['switch', 'vscode', 'on'], { code: f.code });
  assert.equal(again.code, 0);
  assert.match(again.out, /snowy\.snowy-turns 0\.1\.0 is already installed\n/);
  assert.deepEqual(f.calls, [['--list-extensions', '--show-versions']]);
  assert.equal(journalLines(home).length, 2);
  // off
  f.calls.length = 0;
  const off = await run(home, ['switch', 'vscode', 'off'], { code: f.code });
  assert.equal(off.code, 0, off.err);
  assert.deepEqual(f.calls, [['--uninstall-extension', 'snowy.snowy-turns']]);
  assert.match(off.out, /vscode: uninstalled snowy\.snowy-turns/);
  assert.equal(fs.existsSync(marker(home)), false);
  assert.deepEqual(userFiles(home), before, 'pipeline.json and the folders snowy created are gone');
});

test('switch vscode on --dry-run writes nothing and installs nothing', async () => {
  const home = makeHome();
  const before = snapshot(home);
  const f = fakeCode();
  const r = await run(home, ['switch', 'vscode', 'on', '--dry-run'], { code: f.code });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(f.calls, [['--list-extensions', '--show-versions']], 'only the read-only listing');
  assert.match(r.out, /would run `code --install-extension/);
  assert.match(r.out, /\+  "consumers": \{\n\+    "vscode": true/);
  assert.deepEqual(snapshot(home), before);
});

test('switch vscode on refuses without a built .vsix or a working `code`; apply slice6 skips the extension and still sets the pace guard', async () => {
  const home = makeHome();
  const before = snapshot(home);
  const repo = tempDir('repo-');
  fs.mkdirSync(path.join(repo, 'vscode'));
  fs.copyFileSync(path.join(FIX, 'repo', 'vscode', 'package.json'), path.join(repo, 'vscode', 'package.json'));
  const f = fakeCode();
  const r = await run(home, ['switch', 'vscode', 'on'], { code: f.code, env: envFor(home, { SNOWY_REPO_DIR: repo }) });
  assert.equal(r.code, 1);
  assert.match(r.err, /snowy-turns-0\.1\.0\.vsix is not built yet; build it with `npm --prefix vscode ci && npm --prefix vscode run package`/);
  assert.deepEqual(f.calls, [['--list-extensions', '--show-versions']], 'a trial home never runs the real npm');
  const enoent = Object.assign(new Error('spawn code ENOENT'), { code: 'ENOENT' });
  const r2 = await run(home, ['switch', 'vscode', 'on'], { code: fakeCode(null, enoent).code });
  assert.equal(r2.code, 1);
  assert.match(r2.err, /`code` is not installed or not on PATH/);
  const r3 = await run(home, ['switch', 'vscode', 'on']);
  assert.equal(r3.code, 1, 'a trial home never runs the real code');
  assert.match(r3.err, /`code` is never run outside the real home/);
  assert.deepEqual(snapshot(home), before);
  const a = await run(home, ['apply', 'slice6']);
  assert.equal(a.code, 0, a.err);
  assert.match(a.out, /vscode: skipped: `code` is never run outside the real home/);
  assert.match(a.out, /the VS Code opener stays off until the extension is installed/);
  assert.deepEqual(pipelineJson(home), { consumers: { paceguard: true } });
});

test('switch vscode on builds a missing .vsix with npm, then installs it; a failed build is reported', async () => {
  const repo = tempRepoWithoutVsix();
  const vsix = path.join(repo, 'vscode', 'dist', 'snowy-turns-0.1.0.vsix');
  const npmCalls: string[][] = [];
  const npm = (args: string[]): string => {
    npmCalls.push(args);
    if (args.includes('package')) {
      fs.mkdirSync(path.dirname(vsix), { recursive: true });
      fs.copyFileSync(VSIX, vsix);
    }
    return '';
  };
  const home = makeHome();
  const env = envFor(home, { SNOWY_REPO_DIR: repo });
  const dry = await run(home, ['switch', 'vscode', 'on', '--dry-run'], { code: fakeCode().code, npm, env });
  assert.equal(dry.code, 0, dry.err);
  assert.match(dry.out, /vscode: would build vscode\/dist\/snowy-turns-0\.1\.0\.vsix/);
  assert.deepEqual(npmCalls, [], 'a dry run builds nothing');
  const f = fakeCode();
  const r = await run(home, ['switch', 'vscode', 'on'], { code: f.code, npm, env });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(npmCalls, [['--prefix', path.join(repo, 'vscode'), 'ci'], ['--prefix', path.join(repo, 'vscode'), 'run', 'package']]);
  assert.deepEqual(f.calls.at(-1), ['--install-extension', vsix, '--force']);
  const broken = await run(makeHome(), ['switch', 'vscode', 'on'], {
    code: fakeCode().code,
    npm: () => {
      throw Object.assign(new Error('spawn npm ENOENT'), { code: 'ENOENT' });
    },
    env: envFor(home, { SNOWY_REPO_DIR: tempRepoWithoutVsix() }),
  });
  assert.equal(broken.code, 1);
  assert.match(broken.err, /building the extension failed: npm is not installed or not on PATH; .*is not built yet/);
});

function tempRepoWithoutVsix(): string {
  const repo = tempDir('repo-');
  fs.mkdirSync(path.join(repo, 'vscode'));
  fs.copyFileSync(path.join(FIX, 'repo', 'vscode', 'package.json'), path.join(repo, 'vscode', 'package.json'));
  return repo;
}

test('codeBinary: code on PATH, else the copy inside VS Code.app, else plain code', () => {
  const app = '/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code';
  const userApp = '/Users/x/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code';
  const has = (...files: string[]) => (p: string) => files.includes(p);
  assert.equal(codeBinary('/Users/x', '/usr/bin:/usr/local/bin', has('/usr/local/bin/code', app)), 'code');
  assert.equal(codeBinary('/Users/x', '/usr/bin', has(app)), app);
  assert.equal(codeBinary('/Users/x', '/usr/bin', has(userApp)), userApp);
  assert.equal(codeBinary('/Users/x', '/usr/bin', has()), 'code');
});

test('an extension installed by hand is left alone (no marker, off does not uninstall it)', async () => {
  const home = makeHome();
  const f = fakeCode('0.1.0');
  const on = await run(home, ['switch', 'vscode', 'on'], { code: f.code });
  assert.equal(on.code, 0, on.err);
  assert.match(on.out, /already installed \(not by snowy; left as is\)/);
  assert.equal(fs.existsSync(marker(home)), false);
  assert.deepEqual(pipelineJson(home), { consumers: { vscode: true } });
  f.calls.length = 0;
  assert.equal((await run(home, ['switch', 'vscode', 'off'], { code: f.code })).code, 0);
  assert.deepEqual(f.calls, []);
  assert.equal(f.installed, '0.1.0');
});

test('switch paceguard on → gate → on → off; user content and later edits survive', async () => {
  const home = makeHome();
  const cfg = path.join(home, '.config', 'snowy', 'pipeline.json');
  fs.mkdirSync(path.dirname(cfg), { recursive: true });
  const original = JSON.stringify({ port: 47615, consumers: { turns: true }, turns: { notice: { files: 8, lines: 400 } } }, null, 2) + '\n';
  fs.writeFileSync(cfg, original);
  assert.equal((await run(home, ['switch', 'paceguard', 'on'])).code, 0);
  assert.deepEqual(pipelineJson(home).consumers, { turns: true, paceguard: true });
  assert.equal(pipelineJson(home).paceguard, undefined);
  const g = await run(home, ['switch', 'paceguard', 'gate']);
  assert.equal(g.code, 0, g.err);
  assert.match(g.out, /switch the opt-in gate on/);
  assert.deepEqual(pipelineJson(home).paceguard, { gate: true });
  const back = await run(home, ['switch', 'paceguard', 'on']);
  assert.match(back.out, /switch the gate off \(notice and warn stay on\)/);
  assert.equal(pipelineJson(home).paceguard, undefined);
  assert.equal((await run(home, ['switch', 'paceguard', 'on'])).out.trim(), 'paceguard: nothing to change in ~/.config/snowy/pipeline.json');
  assert.equal((await run(home, ['switch', 'paceguard', 'off'])).code, 0);
  assert.equal(fs.readFileSync(cfg, 'utf8'), original, 'byte for byte');
  // a user edit after on: off undoes only snowy's part
  await run(home, ['switch', 'paceguard', 'gate']);
  const edited = { ...pipelineJson(home), port: 4000 };
  fs.writeFileSync(cfg, JSON.stringify(edited, null, 2) + '\n');
  const off = await run(home, ['switch', 'paceguard', 'off']);
  assert.match(off.err, /undoing only snowy's part/);
  assert.deepEqual(pipelineJson(home), { port: 4000, consumers: { turns: true }, turns: { notice: { files: 8, lines: 400 } } });
  assert.equal((await run(home, ['switch', 'paceguard', 'sometimes'])).code, 2);
});

test('install → uninstall with a fake code: the extension comes and goes, the home is as before', async () => {
  const home = makeHome({ leftovers: true });
  const before = userFiles(home);
  const f = fakeCode();
  const i = await run(home, ['install'], { code: f.code });
  assert.equal(i.code, 0, i.err);
  assert.equal(f.installed, '0.1.0');
  assert.deepEqual(pipelineJson(home).consumers, { turns: true, vscode: true, paceguard: true, herdr: true, notify: true, sessions: true });
  const parts = journalLines(home).map((l) => JSON.parse(l).details.feature ?? JSON.parse(l).op);
  assert.deepEqual(parts.slice(parts.indexOf('turns')), ['turns', 'vscode', 'vscode', 'paceguard', 'herdr', 'notify', 'tree']);
  const u = await run(home, ['uninstall'], { code: f.code });
  assert.equal(u.code, 0, u.err);
  assert.equal(f.installed, null);
  // Slice 1's cleanup leaves the (now empty) Trash folder of the trial home; everything else is back
  const after = userFiles(home);
  delete after['.Trash'];
  assert.deepEqual(after, before);
});

test('doctor: extension, windows, requests, opener and pace guard', async () => {
  const home = makeHome();
  const paths = resolvePaths(envFor(home));
  const extJson = path.join(home, '.vscode', 'extensions', 'extensions.json');
  fs.mkdirSync(path.dirname(extJson), { recursive: true });
  fs.writeFileSync(extJson, JSON.stringify([{ identifier: { id: 'ms-python.python' }, version: '1.0.0' }, { identifier: { id: 'snowy.snowy-turns' }, version: '0.0.9' }]));
  fs.mkdirSync(path.dirname(paths.pipelineConfig), { recursive: true });
  fs.writeFileSync(paths.pipelineConfig, JSON.stringify({ consumers: { vscode: true, paceguard: true }, vscode: { auto_open: false }, paceguard: { gate: true } }));
  const hb = core.heartbeatFile(paths.stateDir, 'w1');
  fs.mkdirSync(path.dirname(hb), { recursive: true });
  core.writeAtomic(hb, JSON.stringify(core.heartbeat('w1', 'Code', '0.1.0', [{ key: 'k', root: path.join(home, 'code', 'app'), worktree: path.join(home, 'code', 'app'), branch: 'main' }], new Date())));
  fs.writeFileSync(path.join(path.dirname(hb), 'old.json'), '{}');
  fs.utimesSync(path.join(path.dirname(hb), 'old.json'), new Date(0), new Date(0));
  fs.mkdirSync(requestsDir(paths), { recursive: true });
  fs.writeFileSync(path.join(requestsDir(paths), '01X.json'), '{}');
  writeRecord(paths, rec({ root: '/r', worktree: '/r', branch: 'main', key: 'k' }, { turn: 1, level: 'gate' }) as any);
  const j = await run(home, ['doctor', '--json']);
  assert.equal(j.code, 0, j.err);
  const s = JSON.parse(j.out).slice6;
  assert.deepEqual(s.extension, { installed: '0.0.9', bySnowy: false, vsix: VSIX, vsixVersion: '0.1.0', vsixBuilt: true });
  assert.deepEqual(s.windows, { live: 1, stale: 1, folders: [path.join(home, 'code', 'app')] });
  assert.equal(s.requests, 1);
  assert.deepEqual(s.opener, { on: true, autoOpen: false, daemon: { enabled: null } });
  assert.deepEqual(s.paceguard, { mode: 'gate', daemon: { enabled: null }, holding: 1 });
  const t = await run(home, ['doctor']);
  const section = t.out.slice(t.out.indexOf('VS Code review and pace guard (slice 6)'));
  assert.match(section, /extension: snowy\.snowy-turns 0\.0\.9 installed; vsix 0\.1\.0 built\n {2}! installed 0\.0\.9 differs from the built 0\.1\.0/);
  assert.match(section, /windows: 1 live \(~\/code\/app\), 1 stale heartbeat\n/);
  assert.match(section, /VS Code opener: on \(auto_open false\); daemon stopped/);
  assert.match(section, /pace guard: gate \(notice \+ warn \+ gate\); daemon stopped/);
  assert.match(section, /pace gate: 1 turn holding the next prompt/);
});

test('snowy turns review (no id) opens the oldest unreviewed turn in VS Code, or asks the open window', async () => {
  const home = makeHome();
  const paths = resolvePaths(envFor(home));
  const repo = makeRepo();
  const info = (await repoLookup(testRunner, 0)(repo))!;
  const calls: string[][] = [];
  const code = (args: string[]): string => {
    calls.push(args);
    return '';
  };
  const none = await run(home, ['turns', 'review'], { cwd: repo, code });
  assert.equal(none.code, 0);
  assert.equal(none.out.trim(), 'turns: nothing awaiting review in this repo');
  const repoInfo = { root: info.root, worktree: info.worktree, branch: info.branch, key: info.key };
  writeRecord(paths, rec(repoInfo, { turn: 2, ended: '2026-12-08T10:10:00Z', id: 'TWO'.padEnd(26, 'X') }) as any);
  const f1 = writeRecord(paths, rec(repoInfo, { turn: 1, ended: '2026-12-08T10:00:00Z' }) as any);
  const r = await run(home, ['turns', 'review'], { cwd: path.join(repo, 'src'), code });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^turns: opening VS Code on .* for t1 \(claude, 1 file\); 1 more after it/);
  assert.deepEqual(calls, [[info.worktree]]);
  const reqs = fs.readdirSync(requestsDir(paths)).map((n) => JSON.parse(fs.readFileSync(path.join(requestsDir(paths), n), 'utf8')));
  assert.deepEqual([reqs[0].turn, reqs[0].record, reqs[0].from], [1, f1, 'snowy turns']);
  // a live window covers the worktree: only the request
  const hb = core.heartbeatFile(paths.stateDir, 'w1');
  fs.mkdirSync(path.dirname(hb), { recursive: true });
  core.writeAtomic(hb, JSON.stringify(core.heartbeat('w1', 'Code', '0.1.0', [repoInfo], new Date())));
  const r2 = await run(home, ['turns', 'review', '--repo', repo], { code });
  assert.match(r2.out, /^turns: asked VS Code to open t1/);
  assert.equal(calls.length, 1);
  assert.equal((await run(home, ['turns', 'review', '--json'], { cwd: repo, code })).code, 2);
  assert.equal((await run(home, ['turns', 'review'], { cwd: tempDir('plain-'), code })).code, 1);
});
