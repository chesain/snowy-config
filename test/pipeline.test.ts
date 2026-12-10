// Slice 4 install piece: golden settings.json and hooks.json fragments, idempotence, dry run,
// uninstall byte for byte after Slice 1 and 2 records, user edits surviving, managed-policy
// conflicts, the port setting, the sh fallback, and doctor's wiring report.
// Regenerate golden files with SNOWY_UPDATE_GOLDEN=1 after a deliberate change.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { FIX, ROOT, journalLines, makeHome, readSettings, run, settingsPath, snapshot, tempDir } from './helpers.ts';
import { fakeHerdr, isSnowyData, makeSlice2Home } from './prune-helpers.ts';
import { claudeTransform, codexHandler, isSnowyClaude, isSnowyCodex, wildcardMatch } from '../src/pipeline/install.ts';
import { CLAUDE_COMMAND_EVENTS, CLAUDE_HTTP_EVENTS } from '../src/pipeline/claude.ts';
import { CODEX_EVENTS } from '../src/pipeline/codex.ts';
import { buildClient } from '../src/pipeline/build.ts';
import { resolvePaths } from '../src/core/paths.ts';

const S4 = path.join(FIX, 'pipeline');
const HOOKS_IN = fs.readFileSync(path.join(S4, 'codex-hooks.json'), 'utf8');
const UPDATE = process.env.SNOWY_UPDATE_GOLDEN === '1';
const codexHooks = (home: string): string => path.join(home, '.codex', 'hooks.json');
const hookBin = (home: string): string => path.join(home, '.local', 'bin', 'snowy-hook');

function withCodex(home: string, text: string = HOOKS_IN): string {
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  fs.writeFileSync(codexHooks(home), text);
  return home;
}

function golden(name: string, actual: string, home: string): void {
  const file = path.join(S4, name);
  const text = actual.replaceAll(home, '/HOME');
  if (UPDATE) fs.writeFileSync(file, text);
  assert.equal(text, fs.readFileSync(file, 'utf8'), `${name} differs from its golden file`);
}

test('pipeline on: golden settings.json and hooks.json, the client installed, the trust step printed', async () => {
  const home = withCodex(makeHome());
  const r = await run(home, ['switch', 'pipeline', 'on']);
  assert.equal(r.code, 0, r.err);
  golden('settings.golden.json', readSettings(home), home);
  golden('codex-hooks.golden.json', fs.readFileSync(codexHooks(home), 'utf8'), home);
  assert.match(r.out, /pipeline: Claude hooks in settings\.json: 14 added, 0 updated/);
  assert.match(r.out, /pipeline: allowedHttpHookUrls \+= "http:\/\/127\.0\.0\.1:\*" \(new key\)/);
  assert.match(r.out, /pipeline: Codex hooks\.json: 12 added/);
  assert.match(r.out, /open Codex, run \/hooks, review the snowy-hook entries and trust them/);
  const st = fs.statSync(hookBin(home));
  assert.equal(st.mode & 0o777, 0o755);
  assert.notEqual(fs.readFileSync(hookBin(home)).subarray(0, 2).toString(), '#!', 'the C client, not the sh fallback');
  // herdr's Codex entry keeps group index 0, so its trust key is unchanged
  const hooks = JSON.parse(fs.readFileSync(codexHooks(home), 'utf8')).hooks;
  assert.match(hooks.SessionStart[0].hooks[0].command, /herdr-agent-state\.sh/);
  assert.equal(hooks.SessionStart[1].hooks[0].command, `${hookBin(home)} codex SessionStart`);
  // the second run changes nothing and journals nothing
  const n = journalLines(home).length;
  assert.equal(n, 3);
  const again = await run(home, ['switch', 'pipeline', 'on']);
  assert.equal(again.code, 0);
  assert.equal(journalLines(home).length, n);
  assert.match(again.out, /is up to date/);
  assert.doesNotMatch(again.out, /run \/hooks/);
  // apply slice4 is the same piece
  assert.equal((await run(home, ['apply', 'slice4'])).code, 0);
  assert.equal(journalLines(home).length, n);
});

test('pipeline on --dry-run writes nothing and shows the diff', async () => {
  const home = withCodex(makeHome());
  const before = snapshot(home);
  const r = await run(home, ['switch', 'pipeline', 'on', '--dry-run']);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(snapshot(home), before);
  assert.match(r.out, /would install ~\/\.local\/bin\/snowy-hook/);
  assert.match(r.out, /^\+ {2}"allowedHttpHookUrls": \[$/m);
  assert.match(r.out, /^\+ +"url": "http:\/\/127\.0\.0\.1:47615\/v1\/hook\/claude\/PreToolUse",$/m);
  assert.match(r.out, /run \/hooks/);
  assert.match(r.out, /^\+ +"command": "[^"]+\/\.local\/bin\/snowy-hook codex Stop",$/m);
});

test('slice 1 + 2 + 4 then uninstall: every file back byte for byte; pipeline off alone undoes only slice 4', async () => {
  const home = withCodex(makeSlice2Home());
  const herdr = fakeHerdr(home);
  const skip = (rel: string): boolean => isSnowyData(rel) || rel === '.Trash' || rel.startsWith('.Trash/');
  const original = snapshot(home, skip);
  assert.equal((await run(home, ['apply', 'slice1'], { herdr: herdr.run })).code, 0);
  assert.equal((await run(home, ['apply', 'slice2'], { herdr: herdr.run })).code, 0);
  const afterSlice2 = snapshot(home, skip);
  const settings2 = readSettings(home);
  const on = await run(home, ['switch', 'pipeline', 'on'], { herdr: herdr.run });
  assert.equal(on.code, 0, on.err);
  assert.notEqual(readSettings(home), settings2);
  const off = await run(home, ['switch', 'pipeline', 'off'], { herdr: herdr.run });
  assert.equal(off.code, 0, off.err);
  assert.deepEqual(snapshot(home, skip), afterSlice2, 'pipeline off restores the Slice 2 state');
  assert.equal(fs.existsSync(hookBin(home)), false);
  assert.equal(fs.readFileSync(codexHooks(home), 'utf8'), HOOKS_IN);
  // on again, then a full uninstall walks back through slices 4, 2 and 1
  assert.equal((await run(home, ['switch', 'pipeline', 'on'], { herdr: herdr.run })).code, 0);
  const u = await run(home, ['uninstall'], { herdr: herdr.run });
  assert.equal(u.code, 0, u.err);
  assert.deepEqual(snapshot(home, skip), original);
  assert.equal(fs.existsSync(hookBin(home)), false);
});

test('user edits made after install survive pipeline off; only snowy entries go', async () => {
  const home = withCodex(makeHome());
  assert.equal((await run(home, ['switch', 'pipeline', 'on'])).code, 0);
  const s = JSON.parse(readSettings(home));
  s.model = 'sonnet';
  s.allowedHttpHookUrls.push('https://hooks.example.com/*');
  s.hooks.Stop.push({ hooks: [{ type: 'command', command: 'say done' }] });
  fs.writeFileSync(settingsPath(home), JSON.stringify(s, null, 2) + '\n');
  const h = JSON.parse(fs.readFileSync(codexHooks(home), 'utf8'));
  h.hooks.Stop.unshift({ hooks: [{ type: 'command', command: 'my-own-stop-hook' }] });
  fs.writeFileSync(codexHooks(home), JSON.stringify(h, null, 2) + '\n');
  const r = await run(home, ['switch', 'pipeline', 'off']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /changed since snowy's pipeline edit .* undoing only snowy's part: removed 14 snowy hook entries and the allowedHttpHookUrls entry/);
  const after = JSON.parse(readSettings(home));
  assert.equal(after.model, 'sonnet');
  assert.deepEqual(after.allowedHttpHookUrls, ['https://hooks.example.com/*']);
  const orig0 = JSON.parse(fs.readFileSync(path.join(FIX, 'settings.json'), 'utf8'));
  assert.deepEqual(after.hooks.Stop, [...orig0.hooks.Stop, { hooks: [{ type: 'command', command: 'say done' }] }]);
  assert.equal(JSON.stringify(after).includes('snowy-hook') || JSON.stringify(after).includes('/v1/hook/'), false);
  // the original legacy hooks are all still there
  const orig = JSON.parse(fs.readFileSync(path.join(FIX, 'settings.json'), 'utf8'));
  for (const ev of Object.keys(orig.hooks)) assert.deepEqual(after.hooks[ev].slice(0, orig.hooks[ev].length), orig.hooks[ev], ev);
  const hooks = JSON.parse(fs.readFileSync(codexHooks(home), 'utf8')).hooks;
  assert.deepEqual(hooks.Stop, [{ hooks: [{ type: 'command', command: 'my-own-stop-hook' }] }]);
  assert.match(hooks.SessionStart[0].hooks[0].command, /herdr-agent-state/);
  assert.equal(JSON.stringify(hooks).includes('snowy-hook'), false);
});

test('managed policy conflicts are reported, never worked around', async () => {
  const home = withCodex(makeHome());
  const managed = path.join(home, 'Library', 'Application Support', 'ClaudeCode', 'managed-settings.json');
  fs.mkdirSync(path.dirname(managed), { recursive: true });
  fs.writeFileSync(managed, JSON.stringify({ allowManagedHooksOnly: true, allowedHttpHookUrls: ['https://corp.example/*'], httpHookAllowedEnvVars: ['TMUX_PANE'] }));
  const r = await run(home, ['switch', 'pipeline', 'on']);
  assert.equal(r.code, 0);
  assert.match(r.err, /warning: managed policy allowManagedHooksOnly: only managed hooks run/);
  assert.match(r.err, /warning: managed policy allowedHttpHookUrls: the managed list does not allow http:\/\/127\.0\.0\.1:47615/);
  assert.match(r.err, /warning: managed policy httpHookAllowedEnvVars: HERDR_PANE_ID, ITERM_SESSION_ID not allowed/);
  assert.equal(fs.readFileSync(managed, 'utf8').includes('127.0.0.1'), false, 'managed settings untouched');
  const d = await run(home, ['doctor']);
  assert.match(d.out, /MANAGED POLICY allowManagedHooksOnly/);
});

test('the port comes from pipeline.json; changing it updates the URLs in place and uninstall still restores', async () => {
  const home = withCodex(makeHome());
  const cfg = path.join(home, '.config', 'snowy', 'pipeline.json');
  fs.mkdirSync(path.dirname(cfg), { recursive: true });
  fs.writeFileSync(cfg, '{"port": 50123}\n');
  const original = readSettings(home);
  assert.equal((await run(home, ['switch', 'pipeline', 'on'])).code, 0);
  assert.match(readSettings(home), /127\.0\.0\.1:50123\/v1\/hook\/claude\/Stop/);
  fs.writeFileSync(cfg, '{"port": 50124}\n');
  const r = await run(home, ['switch', 'pipeline', 'on']);
  assert.match(r.out, /0 added, 12 updated/);
  assert.doesNotMatch(readSettings(home), /50123/);
  const d = await run(home, ['doctor', '--json']);
  const p = JSON.parse(d.out).pipeline;
  assert.equal(p.port, 50124);
  assert.deepEqual([p.claude.missing, p.claude.duplicated, p.claude.wrongPort], [[], [], []]);
  assert.equal((await run(home, ['uninstall'])).code, 0);
  assert.equal(readSettings(home), original);
  // an unreadable Codex hooks.json stops the switch before anything is written
  const broken = withCodex(makeHome(), '{"hooks": ');
  const settingsBefore = readSettings(broken);
  const stop = await run(broken, ['switch', 'pipeline', 'on']);
  assert.equal(stop.code, 1);
  assert.match(stop.err, /hooks\.json is not valid JSON/);
  assert.equal(readSettings(broken), settingsBefore);
  assert.equal(fs.existsSync(hookBin(broken)), false);
  assert.equal(journalLines(broken).length, 0);
  fs.writeFileSync(cfg, '{"port": ');
  const bad = await run(home, ['switch', 'pipeline', 'on']);
  assert.equal(bad.code, 1);
  assert.match(bad.err, /pipeline\.json/);
});

test('without cc the sh fallback is installed; a foreign snowy-hook is never replaced', async () => {
  const home = makeHome();
  // cc missing: the unit (a fresh hash, so nothing cached), then the CLI with no compiler at all
  const noCc = (): void => {
    throw Object.assign(new Error('spawn cc ENOENT'), { code: 'ENOENT' });
  };
  const b = buildClient(resolvePaths({ SNOWY_HOME: home }), noCc, `/no/such/node-${process.pid}-${Date.now()}`);
  assert.deepEqual([b.kind, b.note], ['sh', 'cc is not installed']);
  const r = await run(home, ['switch', 'pipeline', 'on'], { cc: null });
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /using the sh \+ curl fallback client \(no C compiler allowed here\)/);
  assert.match(r.out, /Codex not set up\); Codex hooks skipped/);
  assert.equal(fs.readFileSync(hookBin(home), 'utf8'), fs.readFileSync(path.join(path.dirname(FIX), '..', 'shim', 'snowy-hook.sh'), 'utf8'));
  // later, cc is available: the journaled fallback is replaced by the C client
  const r2 = await run(home, ['switch', 'pipeline', 'on']);
  assert.match(r2.out, /install ~\/\.local\/bin\/snowy-hook \(C client/);
  const other = makeHome();
  fs.mkdirSync(path.dirname(hookBin(other)), { recursive: true });
  fs.writeFileSync(hookBin(other), '#!/bin/sh\necho mine\n', { mode: 0o755 });
  const before = readSettings(other);
  const refused = await run(other, ['switch', 'pipeline', 'on']);
  assert.equal(refused.code, 1);
  assert.match(refused.err, /refusing to replace ~\/\.local\/bin\/snowy-hook/);
  assert.equal(readSettings(other), before, 'nothing else changed');
});

test('doctor: wiring once per event, duplicates and the client; daemon stopped; latency from the log', async () => {
  const home = withCodex(makeHome());
  let d = await run(home, ['doctor']);
  assert.match(d.out, /Event pipeline \(Slice 4, shadow\)/);
  assert.match(d.out, /Claude ~\/\.claude\/settings\.json: 0\/14 events wired/);
  assert.match(d.out, /Codex ~\/\.codex\/hooks\.json: 0\/12 events wired/);
  assert.match(d.out, /daemon: stopped/);
  await run(home, ['switch', 'pipeline', 'on']);
  // a duplicate made by hand is reported, and the next `on` removes it
  const s = JSON.parse(readSettings(home));
  s.hooks.Stop.push({ hooks: [s.hooks.Stop.at(-1).hooks[0]] });
  fs.writeFileSync(settingsPath(home), JSON.stringify(s, null, 2) + '\n');
  // a day of events in the log
  const log = path.join(home, '.local', 'state', 'snowy', 'events');
  fs.mkdirSync(log, { recursive: true });
  const lines = [10, 20, 30, 40].map((ms) => JSON.stringify({ agent: 'codex', timing: { client_start: '2026-12-08T11:59:59.990Z', recv: '2026-12-08T12:00:00.000Z', reply_ms: ms } }));
  lines.push(JSON.stringify({ agent: 'claude', timing: { client_start: null, recv: '2026-12-08T12:00:00.000Z', reply_ms: 1 } }));
  fs.writeFileSync(path.join(log, '2026-12-08.jsonl'), lines.join('\n') + '\n');
  d = await run(home, ['doctor']);
  assert.match(d.out, /14\/14 events wired; DUPLICATED: Stop/);
  assert.match(d.out, /Codex ~\/\.codex\/hooks\.json: 12\/12 events wired/);
  assert.match(d.out, /trust: not readable from config\.toml/);
  assert.match(d.out, /client ~\/\.local\/bin\/snowy-hook: C client/);
  assert.match(d.out, /client p50 30 ms, p95 50 ms \(4 events\); http p50 1 ms, p95 1 ms \(1 events\)/);
  const fix = await run(home, ['switch', 'pipeline', 'on']);
  assert.match(fix.out, /1 duplicates removed/);
  assert.doesNotMatch((await run(home, ['doctor'])).out, /DUPLICATED/);
});

test('owned-key helpers: identification, wildcard patterns, a warning for other http hooks', () => {
  assert.ok(isSnowyClaude({ type: 'http', url: 'http://127.0.0.1:47615/v1/hook/claude/Stop' }));
  assert.ok(!isSnowyClaude({ type: 'http', url: 'https://hooks.example.com/v1/hook/claude/Stop' }));
  assert.ok(isSnowyClaude({ type: 'command', command: '/h/.local/bin/snowy-hook', args: ['claude', 'SessionStart'] }));
  assert.ok(isSnowyCodex(codexHandler('Stop', '/h/.local/bin/snowy-hook')));
  assert.ok(isSnowyCodex(codexHandler('Stop', '/h h/.local/bin/snowy-hook')));
  assert.equal(codexHandler('Stop', '/h h/.local/bin/snowy-hook').command, `'/h h/.local/bin/snowy-hook' codex Stop`);
  assert.deepEqual(codexHandler('PostToolUse', '/b'), { type: 'command', command: '/b codex PostToolUse', timeout: 10, async: true });
  assert.deepEqual(codexHandler('SessionEnd', '/b'), { type: 'command', command: '/b codex SessionEnd', timeout: 3 });
  assert.ok(wildcardMatch('http://127.0.0.1:*', 'http://127.0.0.1:47615/v1/hook/claude/Stop'));
  assert.ok(wildcardMatch('HTTP://localhost:*', 'http://localhost:1/x'));
  assert.ok(!wildcardMatch('https://corp.example/*', 'http://127.0.0.1:1/x'));
  const warnings: string[] = [];
  const r = claudeTransform(47615, '/b', (s) => warnings.push(s))({ hooks: { Stop: [{ hooks: [{ type: 'http', url: 'https://other.example/hook' }] }] } });
  assert.equal(r.changed, true);
  assert.match(warnings[0], /1 other http hook URL\(s\) in settings\.json would stop running/);
  assert.equal(CLAUDE_COMMAND_EVENTS.length + CLAUDE_HTTP_EVENTS.length, 14);
  assert.equal(CODEX_EVENTS.length, 12);
});

test('a build without cc (a fresh clone) falls back to sh and leaves no empty build/ behind', () => {
  const repo = tempDir('repo-');
  fs.mkdirSync(path.join(repo, 'shim'));
  for (const f of ['snowy-hook.c', 'snowy-hook.sh']) fs.copyFileSync(path.join(ROOT, 'shim', f), path.join(repo, 'shim', f));
  const paths = { ...resolvePaths({ SNOWY_HOME: makeHome() }), buildDir: path.join(repo, 'build') };
  const noCc = (): never => {
    throw Object.assign(new Error('spawn cc ENOENT'), { code: 'ENOENT' });
  };
  const b = buildClient(paths, noCc);
  assert.deepEqual([b.kind, b.note], ['sh', 'cc is not installed']);
  assert.deepEqual(fs.readdirSync(repo), ['shim'], 'build/ was made for the compile and taken away again');
  // a build/ that was already there stays
  fs.mkdirSync(paths.buildDir);
  buildClient(paths, noCc);
  assert.deepEqual(fs.readdirSync(paths.buildDir), []);
});
