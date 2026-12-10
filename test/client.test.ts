// The hook client (shim/snowy-hook.c, built with the real cc, and the sh fallback): delivery,
// printing sync replies, fail-open, starting the daemon on demand, crash detection with a fake
// notifier, and never calling osascript from a trial home. Every daemon a test starts is stopped.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import type { Consumer } from '../src/daemon/bus.ts';
import type { EventV1 } from '../src/pipeline/event.ts';
import { localDate } from '../src/consumers/log.ts';
import { SH_CLIENT, SNOWY_BIN, clientBin, deadPid, fixture, killDaemonIn, pipelineHome, runClient, startDaemon, waitFor } from './pipeline-helpers.ts';
import { tempDir } from './helpers.ts';

const CLIENTS: [string, () => string][] = [
  ['C client', clientBin],
  ['sh fallback', () => SH_CLIENT],
];

function fakeNotifier(): { cmd: string; log: string; called: () => boolean } {
  const dir = tempDir('notify-');
  const log = path.join(dir, 'calls.log');
  const cmd = path.join(dir, 'notify');
  fs.writeFileSync(cmd, `#!/bin/sh\nprintf '%s|' "$@" >> '${log}'\necho >> '${log}'\n`, { mode: 0o755 });
  // run it once: macOS checks a freshly written executable at its first exec, which can take seconds under load
  spawnSync(cmd, ['warm-up']);
  fs.rmSync(log, { force: true });
  return { cmd, log, called: () => fs.existsSync(log) && fs.readFileSync(log, 'utf8').endsWith('\n') };
}

for (const [label, bin] of CLIENTS) {
  test(`${label}: delivers the event with terminal ids and its start stamp; prints sync replies`, async () => {
    const seen: EventV1[] = [];
    const tap: Consumer = { name: 'tap', handle: (d) => void seen.push(d.event) };
    const gate: Consumer = { name: 'gate', sync: { events: ['claude:turn.start'], reply: () => ({ context: 'snowy says hi' }) } };
    const d = await startDaemon({ consumers: [tap, gate] });
    try {
      const env = { ...d.env, HERDR_PANE_ID: 'w9:p3', TMUX_PANE: '%7' };
      const obs = await runClient(bin(), ['codex', 'PostToolUse'], fixture('codex', 'PostToolUse'), env);
      assert.deepEqual([obs.code, obs.stdout, obs.stderr], [0, '', '']);
      const sync = await runClient(bin(), ['claude', 'UserPromptSubmit'], fixture('claude', 'UserPromptSubmit'), env);
      assert.equal(sync.code, 0);
      assert.deepEqual(JSON.parse(sync.stdout), { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: 'snowy says hi' } });
      await d.daemon.bus.idle();
      assert.deepEqual(seen.map((e) => e.native), ['PostToolUse', 'UserPromptSubmit']);
      assert.equal(seen[0].term.herdr_pane, 'w9:p3');
      assert.equal(seen[0].term.tmux_pane, '%7');
      assert.ok(seen[0].timing.client_start && Date.parse(seen[0].timing.client_start) <= Date.parse(seen[0].timing.recv) + 1000);
    } finally {
      await d.stop();
    }
  });

  test(`${label}: fail-open: no daemon and nothing to start means exit 0 at once, no output`, async () => {
    const h = pipelineHome();
    const env = { ...h.env, SNOWY_BIN: '/nonexistent/snowy' };
    for (const [agent, ev] of [['codex', 'PreToolUse'], ['claude', 'SessionStart'], ['claude', 'UserPromptSubmit'], ['codex', 'Stop']] as const) {
      const r = await runClient(bin(), [agent, ev], fixture(agent, ev), env);
      assert.deepEqual([r.code, r.stdout, r.stderr], [0, '', ''], `${agent} ${ev}`);
      assert.ok(r.ms < 1500, `${agent} ${ev} took ${r.ms.toFixed(0)} ms`);
    }
    for (const bad of [['gemini', 'Stop'], ['codex', 'Bad-Name'], ['codex'], []]) {
      const r = await runClient(bin(), bad, '{}', env);
      assert.deepEqual([r.code, r.stdout], [0, ''], bad.join(' '));
    }
  });

  test(`${label}: a pid file with no live process is a crash: one notice, a notification, reported once`, async () => {
    const h = pipelineHome();
    const n = fakeNotifier();
    fs.mkdirSync(h.rt, { recursive: true });
    fs.writeFileSync(path.join(h.rt, 'daemon.pid'), `${deadPid()}\n`);
    const env = { ...h.env, SNOWY_BIN: '/nonexistent/snowy', SNOWY_NOTIFY_CMD: n.cmd };
    const r = await runClient(bin(), ['codex', 'UserPromptSubmit'], fixture('codex', 'UserPromptSubmit'), env);
    assert.equal(r.code, 0);
    const msg = JSON.parse(r.stdout).systemMessage;
    assert.match(msg, /^snowy: the event daemon stopped unexpectedly \(last alive (\d\d:\d\d|\?)\); restart failed, run `snowy daemon start`$/);
    // the first exec of a freshly written script can take seconds on macOS under load (first-launch checks)
    assert.ok(await waitFor(n.called, 10_000), 'notifier called');
    assert.match(fs.readFileSync(n.log, 'utf8'), /^snowy\|snowy: the event daemon stopped unexpectedly/);
    assert.equal(fs.existsSync(path.join(h.rt, 'daemon.pid')), false);
    assert.equal(fs.existsSync(path.join(h.rt, 'daemon.crashed')), true);
    const again = await runClient(bin(), ['codex', 'Stop'], fixture('codex', 'Stop'), env);
    assert.deepEqual([again.code, again.stdout], [0, ''], 'the same crash is reported once');
    // a Claude observe-only event never starts the daemon; it only reports
    fs.writeFileSync(path.join(h.rt, 'daemon.pid'), `${deadPid()}\n`);
    const pre = await runClient(bin(), ['claude', 'PreToolUse'], fixture('claude', 'PreToolUse'), env);
    assert.match(JSON.parse(pre.stdout).systemMessage, /restarts with your next prompt/);
  });
}

test('C client: starts the daemon on demand (detached, own session) and delivers the same event', async () => {
  const h = pipelineHome();
  const env = { ...h.env, SNOWY_BIN };
  try {
    const r = await runClient(clientBin(), ['claude', 'SessionStart'], fixture('claude', 'SessionStart'), env);
    assert.deepEqual([r.code, r.stdout, r.stderr], [0, '', '']);
    const pid = Number(fs.readFileSync(path.join(h.rt, 'daemon.pid'), 'utf8'));
    assert.ok(pid > 0 && pid !== process.pid);
    const log = path.join(h.paths.stateDir, 'events', `${localDate(new Date())}.jsonl`);
    assert.ok(await waitFor(() => fs.existsSync(log) && fs.readFileSync(log, 'utf8').includes('"session.start"')), 'the triggering event was delivered');
    // the next event goes straight to the running daemon
    const r2 = await runClient(clientBin(), ['codex', 'PreToolUse'], fixture('codex', 'PreToolUse'), env);
    assert.equal(r2.code, 0);
    assert.ok(r2.ms < 1000);
  } finally {
    killDaemonIn(h.rt);
  }
});

test('C client: after a crash it restarts the daemon and the agent sees one line saying so', async () => {
  const h = pipelineHome();
  const n = fakeNotifier();
  fs.mkdirSync(h.rt, { recursive: true });
  fs.writeFileSync(path.join(h.rt, 'daemon.pid'), `${deadPid()}\n`);
  try {
    const r = await runClient(clientBin(), ['claude', 'UserPromptSubmit'], fixture('claude', 'UserPromptSubmit'), { ...h.env, SNOWY_BIN, SNOWY_NOTIFY_CMD: n.cmd });
    assert.equal(r.code, 0);
    assert.match(JSON.parse(r.stdout).systemMessage, /stopped unexpectedly \(last alive .+\); restarted it$/);
    assert.ok(await waitFor(() => fs.existsSync(n.log) && fs.readFileSync(n.log, 'utf8').includes('restarted it')));
    assert.ok(fs.existsSync(path.join(h.rt, 'daemon.pid')), 'a new daemon runs');
  } finally {
    killDaemonIn(h.rt);
  }
});

test('sh fallback: starts the daemon through `snowy daemon start`', async () => {
  const h = pipelineHome();
  try {
    const r = await runClient(SH_CLIENT, ['codex', 'SessionStart'], fixture('codex', 'SessionStart'), { ...h.env, SNOWY_BIN });
    assert.deepEqual([r.code, r.stdout], [0, '']);
    assert.ok(fs.existsSync(path.join(h.rt, 'daemon.pid')));
  } finally {
    killDaemonIn(h.rt);
  }
});

for (const [label, bin] of CLIENTS) {
  test(`${label}: osascript is never run from a trial home; it is when SNOWY_HOME is the home`, async () => {
    const n = fakeNotifier();
    const run = async (extra: NodeJS.ProcessEnv): Promise<boolean> => {
      const h = pipelineHome();
      fs.mkdirSync(h.rt, { recursive: true });
      fs.writeFileSync(path.join(h.rt, 'daemon.pid'), `${deadPid()}\n`);
      fs.rmSync(n.log, { force: true });
      const env: NodeJS.ProcessEnv = { ...h.env, SNOWY_BIN: '/nonexistent/snowy', SNOWY_OSASCRIPT: n.cmd, ...extra };
      delete env.SNOWY_NOTIFY_CMD;
      const r = await runClient(bin(), ['codex', 'Stop'], fixture('codex', 'Stop'), env);
      assert.equal(r.code, 0);
      return extra.HOME ? waitFor(() => fs.existsSync(n.log), 1500) : waitFor(n.called, 10_000);
    };
    assert.equal(await run({ HOME: '/Users/someone-else' }), false, 'SNOWY_HOME differs from HOME: no osascript');
    assert.equal(await run({}), true, 'SNOWY_HOME equals HOME: osascript (here a fake) runs');
    assert.match(fs.readFileSync(n.log, 'utf8'), /^-e\|display notification "snowy: the event daemon stopped unexpectedly/);
  });
}
