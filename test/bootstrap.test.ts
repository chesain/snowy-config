// Slice 12c: `snowy install` on a clean Mac. A fresh copy of the repo stands in for a clone and
// three throwaway homes for a new Mac (docs/06 row 12, the throwaway-HOME bootstrap test). For each
// home: --dry-run writes nothing, install exits 0 and says what it skipped and why, doctor has no
// errors and no false warnings, a second install journals nothing, and uninstall leaves the home
// as it was apart from a short list of things it says it can't take back.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { NOW, journalLines, snapshot, tempDir } from './helpers.ts';
import { absent, cleanHome, cloneFiles, cloneMain, fakeHerdr, firstRuns, freshClone, jsonProblems, onPath } from './bootstrap-helpers.ts';
import type { Kind } from './bootstrap-helpers.ts';
import type { MainOpts } from '../src/cli/main.ts';

const files = cloneFiles();
// its real path: macOS's /var is a link to /private/var, and the clone's code knows its folder by the real one
const clone = files ? fs.realpathSync(freshClone(files)) : '';
const main = files ? await cloneMain(clone) : null;
const skip = files ? false : 'needs a git checkout to know which files a clone has';

type Run = { code: number; out: string; err: string };

/** PATH lookup for doctor's review tools: fresh and full have both agents (the native installer's claude, a codex), nothing else */
function whichFor(kind: Kind, home: string): (cmd: string) => string | null {
  const installed: Record<string, string> = kind === 'bare' ? {} : { claude: path.join(home, '.local', 'bin', 'claude'), codex: '/opt/homebrew/bin/codex' };
  return (cmd) => installed[cmd] ?? null;
}

/** The clone's CLI against a clean home, with that home's programs: absent ones throw ENOENT. */
function cliFor(kind: Kind, home: string, calls: string[][]): (argv: string[]) => Promise<Run> {
  // Claude Code's native installer asks you to put ~/.local/bin on PATH; a bare Mac doesn't have it
  const PATH = kind === 'bare' ? '/usr/bin:/bin' : `${path.join(home, '.local', 'bin')}:/usr/bin:/bin`;
  return async (argv) => {
    let out = '';
    let err = '';
    const opts: MainOpts = {
      env: { PATH, SNOWY_HOME: home, SNOWY_REPO_DIR: clone },
      stdout: (s) => (out += s),
      stderr: (s) => (err += s),
      osascript: absent('osascript', calls),
      herdr: kind === 'full' ? fakeHerdr(home, clone, calls) : absent('herdr', calls),
      cc: kind === 'full' ? undefined : absent('cc', calls), // full: the real cc, building into the clone's build/
      code: absent('code', calls),
      tmux: absent('tmux', calls),
      git: null,
      herdrCaller: null, // no herdr server is running
      scanTools: { which: whichFor(kind, home), exec: async (cmd) => absent(cmd, calls)([]), http: null },
      codexModels: null,
      evalRunner: null,
      sidebar: { check: null, alive: () => false },
      now: () => NOW,
    };
    const code = await main!(argv, opts);
    return { code, out, err };
  };
}

const lines = (s: string): string[] => s.split('\n').filter(Boolean);
const warns = (doctorOut: string): string[] => lines(doctorOut).filter((l) => /^\s+WARN\s/.test(l)).map((l) => l.trim());
const changed = (a: Record<string, string>, b: Record<string, string>): string[] => [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => a[k] !== b[k]).sort();
/** snowy's own journal and backups: the one folder uninstall keeps, and says so */
const notData = (rel: string): boolean => rel === '.local/share/snowy' || rel.startsWith('.local/share/snowy/');
const DATA_LINE = /^uninstall: snowy's journal and backups stay in ~\/\.local\/share\/snowy; delete that folder once you no longer need them$/m;
const FALLBACK = 'warning: pipeline: using the sh + curl fallback client (cc is not installed); hooks cost ~15 ms instead of ~3 ms';
const CODEXP = 'warning: codexp: ~/.codex-personal does not exist yet; codexp says so until it does';
const NOTE_CLAUDE = /^note: ~\/\.claude does not exist yet; a real install creates it in Slice 1 \(settings\.json\), so the later Claude steps above that skip it \("Claude Code not set up"\) run as well$/m;
const NOTE_PIPELINE = /^note: a real install turns on the event pipeline and turn snapshots before the steps that need them, so the warnings above that they are not on yet do not apply$/m;

type Expect = {
  /** the whole of install's stderr: each line names what it skipped or kept and why */
  installErr: string[];
  /** lines install must print: what it skipped and why */
  skips: RegExp[];
  /** doctor's WARN lines after install: each one true on that machine */
  doctorWarns: string[];
  /** what uninstall can't take back (beyond ~/.local/share/snowy) */
  leftovers: string[];
  /** programs install, doctor and uninstall may call */
  programs: string[];
};

const NO_CODEX_PERSONAL = /^codex-perms: ~\/\.codex-personal does not exist \(no personal Codex home\); skipped$/m;
const COMMON: RegExp[] = [
  /^vscode: skipped: vscode\/dist\/snowy-turns-[\d.]+\.vsix is not built yet; build it with `npm --prefix vscode ci && npm --prefix vscode run package` in /m,
  /^work-overlay: no overlay file local\/overlay\/claude\/settings\.json \(`snowy overlay capture` writes it\); nothing to do$/m,
  /^herdr-rule: ~\/\.claude\/CLAUDE\.md has no herdr paragraph; nothing to reword$/m,
  NO_CODEX_PERSONAL,
];
const NO_HERDR: RegExp[] = [/^tree: herdr plugin: skipped: herdr is not installed$/m, /^tree: ~\/\.config\/herdr\/config\.toml does not exist \(herdr not set up\); config entries skipped$/m];

const EXPECT: Record<Kind, Expect> = {
  bare: {
    installErr: [FALLBACK, CODEXP],
    skips: [
      ...COMMON,
      ...NO_HERDR,
      /^snowy-plugin-codex: ~\/\.codex does not exist \(Codex not set up\); skipped$/m,
      /^snowy-agents-codex: ~\/\.codex does not exist \(Codex not set up\); skipped$/m,
      /^pipeline: ~\/\.codex does not exist \(Codex not set up\); Codex hooks skipped$/m,
      /^turns: ~\/\.codex does not exist \(Codex not set up\); AGENTS\.md skipped$/m,
      /^codex-perms: ~\/\.codex does not exist \(no work Codex home\); skipped$/m,
      /^instructions: ~\/\.codex does not exist \(Codex not set up\); skipped$/m,
    ],
    // both true on a bare Mac: the snowy link in ~/.local/bin isn't reachable as `snowy` until PATH
    // has it, and with neither agent installed there is no one to ask for a second opinion
    doctorWarns: ['WARN  ~/.local/bin on PATH: no', 'WARN  cross-model reviewers: none; absent: codex, claude, agy (a cross-family review needs both codex and claude)'],
    // ~/.local and ~/.local/share hold snowy's data folder, which stays
    leftovers: ['.local', '.local/share'],
    programs: ['cc', 'herdr'],
  },
  fresh: {
    installErr: [FALLBACK, CODEXP],
    skips: [...COMMON, ...NO_HERDR, /^pipeline: install ~\/\.local\/bin\/snowy-hook \(sh \+ curl fallback: cc is not installed\)$/m],
    doctorWarns: [],
    leftovers: [],
    programs: ['cc', 'herdr'],
  },
  full: {
    installErr: [CODEXP],
    skips: [
      ...COMMON,
      /^pipeline: install ~\/\.local\/bin\/snowy-hook \(C client, built with cc into build\/snowy-hook-[0-9a-f]{12}\)$/m,
      /^tree: linked herdr plugin snowy \(journal /m,
      /^tree: ~\/\.config\/herdr\/config\.toml: add a prefix\+d → snowy tree popup key \(marked block\)$/m,
    ],
    doctorWarns: [],
    // herdr's own folders: `herdr plugin link` makes them and `herdr plugin unlink` leaves them (plugins.mdx)
    leftovers: ['.config/herdr/plugins', '.config/herdr/plugins/config', '.config/herdr/plugins/config/snowy', '.local/state', '.local/state/herdr', '.local/state/herdr/plugins', '.local/state/herdr/plugins/snowy'],
    programs: ['herdr'],
  },
};

test('bootstrap: the fresh clone has what a clone has and nothing a build or the work overlay leaves', { skip }, () => {
  for (const rel of ['bin/snowy', 'src/cli/main.ts', 'shared', 'claude', 'codex', 'herdr', 'plugins/claude-plugin', 'plugins/codex-plugin', '.claude-plugin/marketplace.json', 'adapters/herdr-plugin/herdr-plugin.toml', 'shim/snowy-hook.c', 'shim/snowy-hook.sh', 'vscode/package.json', 'snowy.lock'])
    assert.ok(fs.existsSync(path.join(clone, rel)), `${rel} is in the clone`);
  for (const rel of ['.git', 'local', 'node_modules', 'build', 'vscode/node_modules', 'vscode/dist', 'vscode/out']) assert.equal(fs.existsSync(path.join(clone, rel)), false, `${rel} is not in a fresh clone`);
  assert.ok(fs.statSync(path.join(clone, 'bin', 'snowy')).mode & 0o111, 'the launcher stays executable');
});

for (const kind of ['bare', 'fresh', 'full'] as Kind[]) {
  const needsCc = kind === 'full' && !onPath('cc') ? 'the full-tools home needs cc on PATH' : false;
  test(`bootstrap ${kind}: dry run, install, doctor, second install, uninstall`, { skip: skip || needsCc }, async () => {
    const want = EXPECT[kind];
    const home = cleanHome(kind);
    const calls: string[][] = [];
    const cli = cliFor(kind, home, calls);
    const home0 = snapshot(home);
    const clone0 = snapshot(clone);

    // doctor before anything: runs, no errors (its WARN lines say what isn't set up yet)
    const d0 = await cli(['doctor']);
    assert.equal(d0.code, 0, d0.err);
    assert.equal(d0.err, '');
    const j0 = await cli(['doctor', '--json']);
    assert.equal(j0.code, 0, j0.err);
    assert.deepEqual(jsonProblems(JSON.parse(j0.out)), []);

    // --dry-run writes nothing, in the home or the clone, and says which preview lines a real install makes moot
    const dry = await cli(['install', '--dry-run']);
    assert.equal(dry.code, 0, dry.err);
    assert.deepEqual(changed(home0, snapshot(home)), [], 'the dry run wrote nothing in the home');
    assert.deepEqual(changed(clone0, snapshot(clone)), [], 'the dry run wrote nothing in the clone');
    assert.match(dry.err, NOTE_PIPELINE);
    if (kind === 'bare') assert.match(dry.err, NOTE_CLAUDE);
    else assert.doesNotMatch(dry.err, /^note: ~\/\.claude/m);

    // install: exit 0; stderr holds only the expected warnings, and each skip names its reason
    const i1 = await cli(['install']);
    assert.equal(i1.code, 0, i1.err);
    assert.deepEqual(lines(i1.err), want.installErr);
    for (const re of want.skips) assert.match(i1.out, re);
    for (const l of lines(i1.out).filter((x) => /\bskipped\b/.test(x))) assert.match(l, /^[a-z][a-z0-9-]*: .*\S.*\bskipped\b|^[a-z][a-z0-9-]*: .*skipped: \S/, `a skip says why: ${l}`);
    assert.doesNotMatch(i1.out + i1.err, /\bundefined\b|\bNaN\b|\[object Object\]/);
    assert.equal(fs.readlinkSync(path.join(home, '.local', 'bin', 'snowy')), path.join(clone, 'bin', 'snowy'), '`snowy` is the clone\'s launcher');
    assert.ok(fs.statSync(path.join(home, '.local', 'bin', 'snowy-hook')).mode & 0o100, 'the hook client is executable');

    // doctor after install: no errors, and every WARN line is true on this machine
    const d1 = await cli(['doctor']);
    assert.equal(d1.code, 0, d1.err);
    assert.equal(d1.err, '');
    assert.deepEqual(warns(d1.out), want.doctorWarns);
    const j1 = await cli(['doctor', '--json']);
    assert.equal(j1.code, 0, j1.err);
    const doc = JSON.parse(j1.out);
    assert.deepEqual(jsonProblems(doc), []);
    assert.deepEqual(doc.overlay.entries.filter((e: any) => e.warn || e.layer === 'personal'), [], 'every settings entry is snowy\'s on a clean home');
    assert.equal(doc.pipeline.client.kind, kind === 'full' ? 'c' : 'sh');

    // a second install changes nothing and journals nothing
    const n = journalLines(home).length;
    const home1 = snapshot(home);
    const i2 = await cli(['install']);
    assert.equal(i2.code, 0, i2.err);
    assert.equal(journalLines(home).length, n, 'the second install journals nothing');
    assert.deepEqual(changed(home1, snapshot(home)), [], 'the second install writes nothing');
    assert.deepEqual(lines(i2.err), want.installErr);
    // README: `snowy sync` re-applies the repo; right after install it has nothing to do
    const sy = await cli(['sync']);
    assert.equal(sy.code, 0, sy.err);
    assert.equal(journalLines(home).length, n, 'sync journals nothing');
    assert.deepEqual(changed(home1, snapshot(home)), [], 'sync writes nothing');

    // uninstall: the home is as it was, but for what uninstall says it keeps and herdr's own folders
    const u = await cli(['uninstall']);
    assert.equal(u.code, 0, u.err);
    assert.equal(u.err, '');
    assert.match(u.out, DATA_LINE);
    const before = Object.fromEntries(Object.entries(home0).filter(([k]) => !notData(k)));
    const after = snapshot(home, notData);
    assert.deepEqual(changed(before, after), want.leftovers);
    // each is a folder with the mode any other tool would have given it (snowy's own data folder is the private one)
    const usual = tempDir('mode-');
    fs.mkdirSync(path.join(usual, 'd'));
    for (const k of want.leftovers) assert.equal(after[k], `dir ${fs.statSync(path.join(usual, 'd')).mode & 0o7777}`, k);
    assert.equal(fs.statSync(path.join(home, '.local', 'share', 'snowy')).mode & 0o777, 0o700);
    assert.deepEqual(fs.readdirSync(path.join(home, '.local', 'share', 'snowy')).sort(), ['backups', 'journal.jsonl', 'owned.json']);
    // the clone: only the hook client the real cc built (build/ is gitignored)
    const cloneChanges = changed(clone0, snapshot(clone));
    if (kind === 'full') assert.deepEqual(cloneChanges.map((k) => k.replace(/[0-9a-f]{12}$/, '<hash>')), ['build', 'build/snowy-hook-<hash>']);
    else assert.deepEqual(cloneChanges, []);
    assert.deepEqual([...new Set(calls.map((c) => c[0]))].sort(), want.programs, JSON.stringify(calls));
    if (kind === 'full') assert.deepEqual(calls.filter((c) => c[1] !== '--skill' && c[1] !== '--version').map((c) => c.slice(0, 3).join(' ')), ['herdr plugin link', 'herdr server reload-config']);
  });
}

test('bootstrap: snowy first, the agents later: install again takes them in, and uninstall leaves what they wrote', { skip }, async () => {
  const home = cleanHome('bare');
  const calls: string[][] = [];
  const cli = cliFor('fresh', home, calls); // ~/.local/bin on PATH, no herdr, no cc
  assert.equal((await cli(['install'])).code, 0);
  // Claude Code and Codex run for the first time; Claude keeps the settings.json snowy wrote
  firstRuns(home);
  const i = await cli(['install']);
  assert.equal(i.code, 0, i.err);
  assert.match(i.out, /^snowy-plugin-codex: wrote ~\/\.codex\/config\.toml \(journal /m);
  assert.match(i.out, /^pipeline: Codex hooks\.json: 12 added, 0 updated/m);
  assert.match(i.out, /^codex-perms: wrote ~\/\.codex\/config\.toml \(journal /m);
  assert.doesNotMatch(i.out, /^cred-deny: wrote/m, 'the Claude side was done the first time');
  const d = await cli(['doctor']);
  assert.equal(d.code, 0, d.err);
  assert.deepEqual(warns(d.out), []);
  assert.equal((await cli(['uninstall'])).code, 0);
  // the same as a home where the agents ran and snowy never did
  const ref = tempDir('ref-');
  firstRuns(ref);
  assert.deepEqual(changed(snapshot(ref), snapshot(home, notData)), []);
});

test('bootstrap: the clone\'s own launcher, with no SNOWY_REPO_DIR: --version, a dry run that writes nothing, gen --check, doctor --json', { skip }, () => {
  const home = cleanHome('bare');
  // HOME is another throwaway folder, so nothing here can take the trial home for the real one
  const env = { PATH: process.env.PATH, HOME: tempDir('realhome-'), SNOWY_HOME: home };
  const bin = path.join(clone, 'bin', 'snowy');
  const sh = (args: string[]) => spawnSync(bin, args, { env, encoding: 'utf8', timeout: 60_000 });
  const v = sh(['--version']);
  assert.equal(v.status, 0, v.stderr);
  assert.match(v.stdout, /^\d+\.\d+\.\d+\n$/);
  const before = snapshot(home);
  const clone0 = snapshot(clone);
  const dry = sh(['install', '--dry-run']);
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, new RegExp(`^env-mask: would link ~/\\.local/bin/snowy -> ${clone.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/bin/snowy$`, 'm'));
  assert.match(dry.stdout, /^pipeline: would install ~\/\.local\/bin\/snowy-hook /m);
  assert.deepEqual(changed(before, snapshot(home)), []);
  assert.deepEqual(changed(clone0, snapshot(clone)), []);
  const gen = sh(['gen', '--check']);
  assert.equal(gen.status, 0, gen.stdout + gen.stderr);
  assert.match(gen.stdout, /^gen: generated files match their sources$/m);
  const doc = sh(['doctor', '--json']);
  assert.equal(doc.status, 0, doc.stderr);
  assert.deepEqual(jsonProblems(JSON.parse(doc.stdout)), []);
  assert.deepEqual(changed(before, snapshot(home)), [], 'doctor writes nothing either');
});
