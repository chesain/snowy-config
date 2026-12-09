// `snowy daemon start|stop|restart|status` through the launcher, and doctor against a running
// daemon. Real daemon processes in trial homes; each is stopped by its test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { run } from './helpers.ts';
import { SNOWY_BIN, deadPid, fixture, killDaemonIn, pipelineHome, startDaemon } from './pipeline-helpers.ts';

const cli = (args: string[], env: NodeJS.ProcessEnv) => spawnSync(SNOWY_BIN, args, { env, encoding: 'utf8', timeout: 20_000 });

test('daemon start detaches; status, restart and stop; a second start is a no-op', () => {
  const h = pipelineHome();
  try {
    const s = cli(['daemon', 'start'], h.env);
    assert.equal(s.status, 0, s.stderr);
    assert.match(s.stdout, /^daemon: started \(pid \d+, 127\.0\.0\.1:\d+, /);
    const pid = Number(fs.readFileSync(path.join(h.rt, 'daemon.pid'), 'utf8'));
    const again = cli(['daemon', 'start', '--json'], h.env);
    assert.deepEqual(JSON.parse(again.stdout).pid, pid);
    const st = JSON.parse(cli(['daemon', 'status', '--json'], h.env).stdout);
    assert.equal(st.state, 'running');
    assert.equal(st.health.consumers.map((c: any) => c.name).join(','), 'log,fixtures,turns,sessions,vscode,paceguard,herdr,notify,envguard');
    // turns (Slice 5) and sessions (Slice 8) are registered but off until switched on
    assert.equal(st.health.consumers.find((c: any) => c.name === 'turns').enabled, false);
    assert.equal(st.health.consumers.find((c: any) => c.name === 'sessions')?.enabled, false);
    // vscode and paceguard (Slice 6) too
    assert.equal(st.health.consumers.find((c: any) => c.name === 'vscode')?.enabled, false);
    assert.equal(st.health.consumers.find((c: any) => c.name === 'paceguard')?.enabled, false);
    const re = cli(['daemon', 'restart', '--quiet'], h.env);
    assert.equal(re.status, 0, re.stderr);
    const pid2 = Number(fs.readFileSync(path.join(h.rt, 'daemon.pid'), 'utf8'));
    assert.notEqual(pid2, pid);
    const stop = cli(['daemon', 'stop'], h.env);
    assert.match(stop.stdout, new RegExp(`daemon: stopped \\(pid ${pid2}\\)`));
    assert.equal(fs.existsSync(path.join(h.rt, 'daemon.pid')), false);
    assert.match(cli(['daemon', 'status'], h.env).stdout, /^daemon: stopped/);
    assert.equal(cli(['daemon', 'bogus'], h.env).status, 2);
    assert.equal(cli(['daemon', 'status', '--dry-run'], h.env).status, 2);
  } finally {
    killDaemonIn(h.rt);
  }
});

test('daemon status reports a crash (pid file, no process); start replaces it', () => {
  const h = pipelineHome();
  try {
    fs.mkdirSync(h.rt, { recursive: true });
    fs.writeFileSync(path.join(h.rt, 'daemon.pid'), `${deadPid()}\n`);
    assert.match(cli(['daemon', 'status'], h.env).stdout, /^daemon: crashed \(pid \d+ is gone; last alive /);
    const s = cli(['daemon', 'start'], h.env);
    assert.match(s.stdout, /is gone .*starting a new one/s);
    assert.match(cli(['daemon', 'status'], h.env).stdout, /^daemon: running/);
  } finally {
    killDaemonIn(h.rt);
  }
});

test('doctor against a running daemon: consumers, rejected requests, unknown events', async () => {
  const d = await startDaemon();
  try {
    await d.post('claude', 'PreToolUse', fixture('claude', 'PreToolUse'), { Origin: 'http://localhost:1' });
    await d.post('claude', 'FutureEvent', JSON.stringify({ session_id: 's', cwd: '/tmp' }));
    const r = await run(d.home, ['doctor'], { env: d.env });
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /daemon: running \(pid \d+\)/);
    assert.match(r.out, /consumer log: on, handled \d+, dropped 0/);
    assert.match(r.out, /rejected requests \(hardening\): origin header x1/);
    assert.match(r.out, /unknown native events \(an agent update\?\): claude:FutureEvent x1/);
  } finally {
    await d.stop();
  }
});
