// The daemon: port hardening, routes, async and sync handling, reply merging and deadlines,
// backpressure, the event stream, the redacted log, idle exit. In-process daemons only, each on
// an ephemeral 127.0.0.1 port and a temp socket, each stopped by its test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { Consumer } from '../src/daemon/bus.ts';
import { Bus } from '../src/daemon/bus.ts';
import { mapReply, mergeReplies } from '../src/pipeline/reply.ts';
import { sockRequest } from '../src/daemon/control.ts';
import { Daemon } from '../src/daemon/server.ts';
import { localDate } from '../src/consumers/log.ts';
import { fixture, pipelineHome, startDaemon, waitFor } from './pipeline-helpers.ts';

test('hardening: missing X-Snowy, any Origin, a wrong Host, bad JSON and a bad payload are refused', async () => {
  const d = await startDaemon();
  try {
    const body = fixture('claude', 'PreToolUse');
    const p = `/v1/hook/claude/PreToolUse`;
    const ok = await d.post('claude', 'PreToolUse', body);
    assert.equal(ok.status, 204);
    const noHeader = await d.raw({ method: 'POST', path: p, headers: { 'Content-Type': 'application/json' } }, body);
    assert.equal(noHeader.status, 403);
    assert.match(noHeader.body, /X-Snowy/);
    const origin = await d.post('claude', 'PreToolUse', body, { Origin: 'http://localhost:3000' });
    assert.equal(origin.status, 403);
    const nullOrigin = await d.post('claude', 'PreToolUse', body, { Origin: 'null' });
    assert.equal(nullOrigin.status, 403);
    const host = await d.post('claude', 'PreToolUse', body, { Host: 'evil.example:80' });
    assert.equal(host.status, 403);
    const rebinding = await d.post('claude', 'PreToolUse', body, { Host: `attacker.test:${d.port}` });
    assert.equal(rebinding.status, 403);
    const localhost = await d.post('claude', 'PreToolUse', body, { Host: `localhost:${d.port}` });
    assert.equal(localhost.status, 204);
    assert.equal((await d.post('claude', 'PreToolUse', '{not json')).status, 400);
    assert.equal((await d.post('claude', 'PreToolUse', '[]')).status, 400);
    assert.equal((await d.post('claude', 'PreToolUse', JSON.stringify({ cwd: '/x' }))).status, 400);
    assert.equal((await d.post('claude', 'Stop', body)).status, 400, 'hook_event_name must match the route');
    assert.equal((await d.post('gemini', 'PreToolUse', body)).status, 404);
    assert.equal((await d.raw({ method: 'GET', path: p, headers: { 'X-Snowy': '1' } })).status, 405);
    assert.equal((await d.raw({ method: 'GET', path: '/v1/nope', headers: { 'X-Snowy': '1' } })).status, 404);
    // the server listens on 127.0.0.1 only
    const addr = await new Promise<string>((resolve) => {
      const r = http.request({ host: '127.0.0.1', port: d.port, path: '/v1/health', headers: { 'X-Snowy': '1' } }, (res) => {
        res.resume();
        resolve(String((res.socket as any)?.remoteAddress ?? '127.0.0.1'));
      });
      r.end();
    });
    assert.equal(addr, '127.0.0.1');
    const h = d.daemon.health();
    assert.equal(h.events, 2);
    assert.ok(h.rejected['missing X-Snowy header'] >= 1 && h.rejected['origin header'] === 2 && h.rejected['bad host'] === 2);
    // the unix socket: same checks
    const viaSock = await sockRequest(d.paths, 'GET', '/v1/health');
    assert.equal(viaSock.status, 200);
    assert.equal((await sockRequest(d.paths, 'GET', '/v1/health', undefined, { 'X-Snowy': '0' })).status, 403);
    assert.equal((await sockRequest(d.paths, 'GET', '/v1/health', undefined, { Origin: 'http://x' })).status, 403);
    assert.equal(fs.statSync(d.daemon.socket).mode & 0o777, 0o600);
    assert.equal(fs.statSync(d.paths.runtimeDir).mode & 0o777, 0o700);
  } finally {
    await d.stop();
  }
  assert.equal(fs.existsSync(d.daemon.socket), false, 'socket removed on stop');
});

test('async: observe-only hooks get 204 at once; consumers run afterwards, in order', async () => {
  const seen: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const slow: Consumer = {
    name: 'slow',
    handle: async (e) => {
      await gate;
      seen.push(e.event.native);
    },
  };
  const d = await startDaemon({ consumers: [slow] });
  try {
    const t = performance.now();
    for (const ev of ['PreToolUse', 'PostToolUse', 'Stop']) assert.equal((await d.post('claude', ev, fixture('claude', ev))).status, 204);
    assert.ok(performance.now() - t < 1000, 'replies do not wait for consumers');
    assert.deepEqual(seen, []);
    release();
    await d.daemon.bus.idle();
    assert.deepEqual(seen, ['PreToolUse', 'PostToolUse', 'Stop']);
  } finally {
    await d.stop();
  }
});

test('backpressure: a stuck consumer drops and counts; the hook and other consumers are unaffected', async () => {
  let n = 0;
  const stuck: Consumer = { name: 'stuck', queue: 3, handle: () => new Promise(() => {}) };
  const fine: Consumer = { name: 'fine', handle: () => void n++ };
  const d = await startDaemon({ consumers: [stuck, fine], builtins: false });
  try {
    for (let i = 0; i < 10; i++) assert.equal((await d.post('codex', 'PostToolUse', fixture('codex', 'PostToolUse'))).status, 204);
    await waitFor(() => n === 10);
    const st = Object.fromEntries(d.daemon.bus.stats().map((s) => [s.name, s]));
    assert.equal(n, 10);
    assert.equal(st.stuck.dropped, 6, 'one in flight, three queued, the rest dropped');
    assert.equal(st.stuck.queued, 3);
    assert.equal(st.fine.dropped, 0);
  } finally {
    // stop() waits at most 2 s for queues; the stuck consumer never finishes
    await d.stop();
  }
});

test('sync: replies merge (contexts join, any block wins) and map to each agent format', async () => {
  const a: Consumer = { name: 'a', sync: { events: ['turn.start'], reply: () => ({ context: 'from a' }) } };
  const b: Consumer = { name: 'b', sync: { events: ['turn.start', 'tool.pre'], reply: async () => ({ context: 'from b', systemMessage: 'note' }) } };
  const c: Consumer = { name: 'c', sync: { events: ['codex:tool.pre', 'claude:tool.pre'], reply: () => ({ block: { reason: 'no .env reads' } }) } };
  const d = await startDaemon({ consumers: [a, b, c] });
  try {
    const ups = await d.post('claude', 'UserPromptSubmit', fixture('claude', 'UserPromptSubmit'));
    assert.equal(ups.status, 200);
    assert.deepEqual(JSON.parse(ups.body), { systemMessage: 'note', hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: 'from a\n\nfrom b' } });
    const pre = await d.post('claude', 'PreToolUse', fixture('claude', 'PreToolUse'));
    assert.deepEqual(JSON.parse(pre.body), {
      systemMessage: 'note',
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'no .env reads', additionalContext: 'from b' },
    });
    // the client protocol: X-Snowy-Exit tells snowy-hook how to exit
    const cx = await d.post('codex', 'PreToolUse', fixture('codex', 'PreToolUse'), { 'X-Snowy-Client': 'c1' });
    assert.equal(cx.headers['x-snowy-exit'], '0');
    assert.equal(JSON.parse(cx.body).hookSpecificOutput.permissionDecision, 'deny');
    // events with no sync consumer are answered at once with 204
    assert.equal((await d.post('claude', 'PostToolUse', fixture('claude', 'PostToolUse'))).status, 204);
    // a notice from the client (crash restart) becomes a systemMessage even with no consumer
    const n = await d.post('codex', 'Stop', fixture('codex', 'Stop'), { 'X-Snowy-Notice': 'snowy: restarted' });
    assert.deepEqual(JSON.parse(n.body), { systemMessage: 'snowy: restarted' });
  } finally {
    await d.stop();
  }
});

test('sync: a consumer past its deadline or throwing is ignored (fail open) and counted', async () => {
  const late: Consumer = { name: 'late', sync: { events: ['turn.start'], deadlineMs: 50, reply: () => new Promise((r) => setTimeout(() => r({ block: { reason: 'too late' } }), 500)) } };
  const boom: Consumer = { name: 'boom', sync: { events: ['turn.start'], reply: () => { throw new Error('boom'); } } };
  const ok: Consumer = { name: 'ok', sync: { events: ['turn.start'], reply: () => ({ context: 'kept' }) } };
  const d = await startDaemon({ consumers: [late, boom, ok] });
  try {
    const t = performance.now();
    const r = await d.post('codex', 'UserPromptSubmit', fixture('codex', 'UserPromptSubmit'));
    const ms = performance.now() - t;
    assert.ok(ms < 400, `deadline respected (${ms.toFixed(0)} ms)`);
    assert.deepEqual(JSON.parse(r.body), { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: 'kept' } });
    const st = Object.fromEntries(d.daemon.bus.stats().map((s) => [s.name, s]));
    assert.equal(st.late.late, 1);
    assert.equal(st.boom.errors, 1);
    assert.equal(st.ok.replies, 1);
  } finally {
    await d.stop();
  }
});

test('reply mapping: what each agent and event can carry', () => {
  const m = mergeReplies([{ context: ' a ' }, null, { block: { reason: 'x' } }, { block: { reason: 'y' }, systemMessage: 's' }]);
  assert.deepEqual(m, { context: 'a', block: { reason: 'x\ny' }, systemMessage: 's' });
  assert.deepEqual(mapReply('claude', 'SessionStart', { context: 'c', block: { reason: 'r' } }), { body: JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: 'c' } }), dropped: ['block'] });
  assert.deepEqual(JSON.parse(mapReply('codex', 'UserPromptSubmit', { block: { reason: 'r' } }).body!), { decision: 'block', reason: 'r' });
  assert.deepEqual(JSON.parse(mapReply('codex', 'PermissionRequest', { block: { reason: 'r' } }).body!), { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny', message: 'r' } } });
  assert.deepEqual(mapReply('codex', 'Stop', { context: 'c' }), { body: null, dropped: ['context'] });
  assert.deepEqual(JSON.parse(mapReply('claude', 'Stop', { block: { reason: 'keep going' } }).body!), { decision: 'block', reason: 'keep going' });
  assert.deepEqual(mapReply('codex', 'SessionEnd', { systemMessage: 'm' }), { body: null, dropped: ['systemMessage'] });
  assert.deepEqual(mapReply('claude', 'PreToolUse', {}), { body: null, dropped: [] });
});

test('routes: consumers add routes; /v1/events streams envelopes with since=', async () => {
  const tree: Consumer = { name: 'tree', routes: [{ method: 'GET', path: '/v1/tree', handle: (_req, res) => res.end(JSON.stringify({ nodes: 2 })) }] };
  const off: Consumer = { name: 'off', defaultOn: false, routes: [{ method: 'GET', path: '/v1/off', handle: (_req, res) => res.end('x') }] };
  const d = await startDaemon({ consumers: [tree, off] });
  try {
    const t = await d.raw({ method: 'GET', path: '/v1/tree', headers: { 'X-Snowy': '1' } });
    assert.deepEqual(JSON.parse(t.body), { nodes: 2 });
    assert.equal((await d.raw({ method: 'GET', path: '/v1/tree' })).status, 403, 'routes get the same hardening');
    assert.equal((await d.raw({ method: 'GET', path: '/v1/off', headers: { 'X-Snowy': '1' } })).status, 404, 'a switched-off consumer has no routes');
    await d.post('claude', 'SessionStart', fixture('claude', 'SessionStart'));
    await d.post('claude', 'UserPromptSubmit', fixture('claude', 'UserPromptSubmit'));
    // replay from the start, then a live event
    const lines: any[] = [];
    await new Promise<void>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: d.port, path: '/v1/events?since=0', headers: { 'X-Snowy': '1' } }, (res) => {
        assert.equal(res.headers['content-type'], 'application/x-ndjson');
        let buf = '';
        res.setEncoding('utf8');
        res.on('data', (c) => {
          buf += c;
          let i: number;
          while ((i = buf.indexOf('\n')) >= 0) {
            lines.push(JSON.parse(buf.slice(0, i)));
            buf = buf.slice(i + 1);
            if (lines.length === 2) void d.post('claude', 'Stop', fixture('claude', 'Stop'));
            if (lines.length === 3) {
              req.destroy();
              resolve();
            }
          }
        });
      });
      req.on('error', (e: any) => (e.code === 'ECONNRESET' ? resolve() : reject(e)));
      req.end();
    });
    assert.deepEqual(lines.map((l) => l.event), ['session.start', 'turn.start', 'turn.end']);
    assert.ok(!JSON.stringify(lines).includes('SECRET'));
    const since = await new Promise<string>((resolve) => {
      const req = http.request({ host: '127.0.0.1', port: d.port, path: `/v1/events?since=${lines[1].id}`, headers: { 'X-Snowy': '1' } }, (res) => {
        res.setEncoding('utf8');
        res.once('data', (c) => {
          req.destroy();
          resolve(String(c));
        });
      });
      req.on('error', () => {});
      req.end();
    });
    assert.equal(JSON.parse(since.split('\n')[0]).event, 'turn.end');
  } finally {
    await d.stop();
  }
});

test('log consumer: daily NDJSON with hashes, paths, tool names and counts; never prompt or tool text', async () => {
  const d = await startDaemon();
  try {
    for (const [agent, events] of [
      ['claude', ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PermissionRequest', 'PostToolUse', 'PostToolUseFailure', 'Notification', 'SubagentStop', 'Stop', 'StopFailure', 'PreCompact', 'PostCompact', 'SessionEnd']],
      ['codex', ['UserPromptSubmit', 'PreToolUse', 'PermissionRequest', 'PostToolUse', 'SubagentStop', 'Stop', 'PostModelRequest']],
    ] as const) {
      for (const ev of events) assert.ok([200, 204].includes((await d.post(agent, ev, fixture(agent, ev))).status), ev);
    }
    await d.daemon.bus.idle();
    const file = path.join(d.paths.stateDir, 'events', `${localDate(new Date())}.jsonl`);
    const text = fs.readFileSync(file, 'utf8');
    const lines = text.trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(lines.length, 20);
    assert.ok(!text.includes('SECRET'), 'no prompt, tool input, tool output or message text in the log');
    assert.ok(!text.includes('please refactor'));
    assert.ok(!text.includes('npm test'));
    const edit = lines.find((l) => l.native === 'PostToolUse' && l.agent === 'claude');
    assert.deepEqual(edit.tool.files, ['/Users/dev/proj/src/parser.ts']);
    assert.equal(edit.text.tool_input.len > 0, true);
    assert.equal(typeof edit.timing.reply_ms, 'number');
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    // the fixture recorder is off by default
    assert.equal(fs.existsSync(path.join(d.paths.stateDir, 'fixtures')), false);
  } finally {
    await d.stop();
  }
});

test('fixture recorder: opt-in through pipeline.json; redacts before writing', async () => {
  const d = await startDaemon({ config: { consumers: { fixtures: true } } });
  try {
    await d.post('claude', 'PostToolUse', fixture('claude', 'PostToolUse'));
    await d.post('codex', 'UserPromptSubmit', fixture('codex', 'UserPromptSubmit'));
    await d.daemon.bus.idle();
    const dir = path.join(d.paths.stateDir, 'fixtures');
    assert.deepEqual(fs.readdirSync(dir).sort(), ['claude-2.1.339', 'codex-0.174.0']);
    const rec = fs.readFileSync(path.join(dir, 'claude-2.1.339', 'PostToolUse.json'), 'utf8');
    assert.ok(!rec.includes('SECRET') && !rec.includes('/Users/dev'));
    assert.equal(JSON.parse(rec).tool_name, 'Edit');
    assert.ok(!fs.readFileSync(path.join(dir, 'codex-0.174.0', 'UserPromptSubmit.json'), 'utf8').includes('refactor'));
  } finally {
    await d.stop();
  }
});

test('health: consumers, sessions, unknown events; idle exit with no live session', async () => {
  const h = pipelineHome();
  let stopped = '';
  const daemon = new Daemon({ paths: h.paths, env: h.env, port: 0, consumers: [], idleMs: 150, tickMs: 50, pidFile: true, onStop: (r) => (stopped = r) });
  await daemon.start();
  try {
    assert.equal(fs.readFileSync(path.join(h.rt, 'daemon.pid'), 'utf8').trim(), String(process.pid));
    assert.equal(Number(fs.readFileSync(path.join(h.rt, 'port'), 'utf8')), daemon.port);
    // a live session keeps it up
    const r = await sockRequest(h.paths, 'POST', '/v1/hook/codex/SessionStart', fixture('codex', 'SessionStart'));
    assert.equal(r.status, 204);
    await sockRequest(h.paths, 'POST', '/v1/hook/claude/WeirdNewEvent', JSON.stringify({ session_id: 'x', cwd: '/tmp' }));
    const health = JSON.parse((await sockRequest(h.paths, 'GET', '/v1/health')).body);
    assert.equal(health.sessions.live, 2);
    assert.deepEqual(health.unknown_events, { 'claude:WeirdNewEvent': 1 });
    await new Promise((res) => setTimeout(res, 400));
    assert.equal(stopped, '', 'live sessions keep the daemon up');
    await sockRequest(h.paths, 'POST', '/v1/hook/codex/SessionEnd', fixture('codex', 'SessionEnd'));
    await sockRequest(h.paths, 'POST', '/v1/hook/claude/SessionEnd', JSON.stringify({ session_id: 'x', cwd: '/tmp', hook_event_name: 'SessionEnd', reason: 'other' }));
    assert.ok(await waitFor(() => stopped === 'idle', 2000), 'exits when idle with no live sessions');
    assert.equal(fs.existsSync(path.join(h.rt, 'daemon.pid')), false);
    assert.equal(fs.existsSync(path.join(h.rt, 'snowy.sock')), false);
  } finally {
    await daemon.stop();
  }
});

test('a second daemon on the same socket refuses to start; a too-long socket path is a clear error', async () => {
  const d = await startDaemon();
  try {
    const twin = new Daemon({ paths: d.paths, env: d.env, port: 0, consumers: [] });
    await assert.rejects(twin.start(), /already answers/);
  } finally {
    await d.stop();
  }
  const h = pipelineHome();
  const long = { ...h.paths, runtimeDir: path.join(h.rt, 'x'.repeat(120)) };
  await assert.rejects(new Daemon({ paths: long, port: 0 }).start(), /too long/);
});

test('bus: filters by snowy name, native name and agent', () => {
  const bus = new Bus();
  const got: string[] = [];
  bus.add({ name: 'a', events: ['native:Notification', 'codex:tool.pre'], handle: (d) => void got.push(d.event.native) }, true);
  const ev = (agent: string, event: string, native: string): any => ({ event: { agent, event, native }, raw: {} });
  bus.publish(ev('claude', 'needs.input', 'Notification'));
  bus.publish(ev('claude', 'tool.pre', 'PreToolUse'));
  bus.publish(ev('codex', 'tool.pre', 'PreToolUse'));
  return bus.idle().then(() => assert.deepEqual(got, ['Notification', 'PreToolUse']));
});
