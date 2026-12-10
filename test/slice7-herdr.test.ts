// Slice 7: the `herdr` consumer against a fake herdr socket (never the real one), through the real
// normalizer and socket client. Working while subagents run, blocked on a permission request,
// release on session end, seq ordering, deferring to herdr's own session identity, herdr and
// daemon restarts, panes snowy has no session for, and the daemon switch.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { Delivered } from '../src/pipeline/event.ts';
import type { Consumer } from '../src/daemon/bus.ts';
import { HerdrTokenClient } from '../src/consumers/herdr-tokens.ts';
import { SOURCE, herdrStateConsumer, readHerdrState } from '../src/consumers/herdr-state.ts';
import { Bus } from '../src/daemon/bus.ts';
import type { HerdrStateConsumer } from '../src/consumers/herdr-state.ts';
import { herdrStateFile } from '../src/notify/config.ts';
import { resolvePaths } from '../src/core/paths.ts';
import { herdrState } from '../src/notify/state.ts';
import { CL, CX, Feed } from './tree-helpers.ts';
import { FakeHerdr, clock, consumerCtx } from './slice7-helpers.ts';
import type { Clock } from './slice7-helpers.ts';
import { startDaemon } from './pipeline-helpers.ts';
import { notifyConsumer } from '../src/consumers/notify.ts';

async function feed(c: Consumer, list: Promise<Delivered[]>[]): Promise<void> {
  for (const p of list) for (const d of await p) await c.handle!(d);
}

type Rig = { f: FakeHerdr; c: HerdrStateConsumer; k: Clock; fd: Feed; home: string; client: HerdrTokenClient; stop: () => Promise<void> };

async function rig(opts: { home?: string; f?: FakeHerdr } = {}): Promise<Rig> {
  const f = opts.f ?? (await FakeHerdr.start());
  const client = new HerdrTokenClient(f.sock, { timeoutMs: 2000, retryMs: 0 });
  const c = herdrStateConsumer({ herdr: client, timers: false });
  const k = clock();
  const { ctx, home } = consumerCtx(k, opts.home);
  await c.start!(ctx);
  await c.resync();
  const fd = new Feed();
  return { f, c, k, fd, home, client, stop: async () => void (await c.stop!(), client.close()) };
}

const state = (f: FakeHerdr, pane: string): string | undefined => f.authority.get(pane)?.state;

test('the bus never treats the herdr consumer as a hook-reply consumer (regression, 2026-12-09)', () => {
  // a `sync` method on the consumer read as reply settings made every hook event wait for a failing reply
  const c = herdrStateConsumer({ herdr: null, timers: false });
  assert.equal((c as any).sync, undefined);
  const bus = new Bus();
  bus.add(c, true);
  assert.equal(bus.wantsSync({ v: 1, agent: 'claude', event: 'turn.start', native: 'UserPromptSubmit' } as any), false);
});

test('claude: working → a subagent outlives the turn → still working until it stops; nothing at session start', async () => {
  const { f, c, fd, stop } = await rig();
  const P = { term: { herdr_pane: 'w1:p1' } };
  try {
    await feed(c, [fd.ev('claude', 'SessionStart', { session_id: CL, source: 'startup' }, P)]);
    assert.equal(f.got.length, 0, 'idle at start: herdr detection shows that; no report races herdr\'s own SessionStart hook');
    await feed(c, [fd.ev('claude', 'UserPromptSubmit', { session_id: CL, prompt: 'synthetic' }, P)]);
    assert.deepEqual(f.authority.get('w1:p1'), { source: SOURCE, agent: 'claude', state: 'working', message: null });
    const r = f.calls('pane.report_agent')[0];
    assert.deepEqual(Object.keys(r).sort(), ['agent', 'pane_id', 'seq', 'source', 'state'], 'no agent_session_id, agent_session_path or resume_argv: herdr\'s identity is never touched');
    assert.deepEqual(f.got.map((m) => m.method), ['pane.get', 'pane.report_agent'], 'the identity is checked before reporting');
    await feed(c, [fd.ev('claude', 'SubagentStart', { session_id: CL, agent_id: 'ab12', agent_type: 'Explore' }, P), fd.ev('claude', 'PreToolUse', { session_id: CL, agent_id: 'ab12', agent_type: 'Explore', tool_name: 'Read', tool_input: { file_path: 'a' } }, P)]);
    const n = f.calls('pane.report_agent').length;
    assert.equal(n, 1, 'no change, no report');
    await feed(c, [fd.ev('claude', 'Stop', { session_id: CL }, P)]);
    assert.deepEqual(f.authority.get('w1:p1'), { source: SOURCE, agent: 'claude', state: 'working', message: '1 subagent running' }, 'the turn ended but its subagent runs: still working');
    await feed(c, [fd.ev('claude', 'Notification', { session_id: CL, notification_type: 'idle_prompt', message: 'synthetic' }, P)]);
    assert.equal(state(f, 'w1:p1'), 'working', 'the idle prompt does not end a running subagent');
    await feed(c, [fd.ev('claude', 'SubagentStop', { session_id: CL, agent_id: 'ab12', agent_type: 'Explore' }, P)]);
    assert.deepEqual(f.authority.get('w1:p1'), { source: SOURCE, agent: 'claude', state: 'idle', message: null });
    assert.equal(f.calls('pane.clear_agent_authority').length, 0);
  } finally {
    await stop();
    await f.close();
  }
});

test('codex: subagents by hook keep it working after Stop; a late async PostToolUse does not reopen the turn', async () => {
  const { f, c, fd, stop } = await rig();
  const P = { term: { herdr_pane: 'w2:p1' } };
  try {
    await feed(c, [fd.ev('codex', 'SessionStart', { session_id: CX, source: 'startup' }, P), fd.ev('codex', 'UserPromptSubmit', { session_id: CX, turn_id: 't-1', prompt: 'p' }, P)]);
    assert.deepEqual(f.authority.get('w2:p1'), { source: SOURCE, agent: 'codex', state: 'working', message: null });
    await feed(c, [fd.ev('codex', 'SubagentStart', { session_id: CX, turn_id: 't-1', agent_id: 'sub-1', agent_type: 'worker' }, P), fd.ev('codex', 'Stop', { session_id: CX, turn_id: 't-1' }, P)]);
    assert.equal(state(f, 'w2:p1'), 'working');
    await feed(c, [fd.ev('codex', 'SubagentStop', { session_id: CX, turn_id: 't-1', agent_id: 'sub-1', agent_type: 'worker' }, P)]);
    assert.equal(state(f, 'w2:p1'), 'idle');
    // Codex runs PostToolUse with async: true: one can arrive after Stop
    await feed(c, [fd.ev('codex', 'PostToolUse', { session_id: CX, turn_id: 't-1', tool_name: 'shell', tool_input: {}, tool_response: {} }, P)]);
    assert.equal(state(f, 'w2:p1'), 'idle');
    assert.equal(c.graph.sessions.get(`codex:${CX}`)!.status, 'done');
    // a synchronous PreToolUse after Stop (a Stop hook made it continue) does mean working
    await feed(c, [fd.ev('codex', 'PreToolUse', { session_id: CX, turn_id: 't-1', tool_name: 'shell', tool_input: {} }, P)]);
    assert.equal(state(f, 'w2:p1'), 'working');
  } finally {
    await stop();
    await f.close();
  }
});

test('permission request → blocked with a short message → the tool runs → working (both agents)', async () => {
  const { f, c, fd, stop } = await rig();
  const A = { term: { herdr_pane: 'w1:p1' } };
  const B = { term: { herdr_pane: 'w1:p2' } };
  try {
    await feed(c, [fd.ev('claude', 'SessionStart', { session_id: CL, source: 'startup' }, A), fd.ev('claude', 'UserPromptSubmit', { session_id: CL, prompt: 'p' }, A), fd.ev('claude', 'PreToolUse', { session_id: CL, tool_name: 'Bash', tool_input: { command: 'x' } }, A)]);
    await feed(c, [fd.ev('claude', 'PermissionRequest', { session_id: CL, tool_name: 'Bash', tool_input: { command: 'x' } }, A)]);
    assert.deepEqual(f.authority.get('w1:p1'), { source: SOURCE, agent: 'claude', state: 'blocked', message: 'permission request' });
    await feed(c, [fd.ev('claude', 'PostToolUse', { session_id: CL, tool_name: 'Bash', tool_input: {}, tool_response: {} }, A)]);
    assert.equal(state(f, 'w1:p1'), 'working');
    await feed(c, [fd.ev('claude', 'Notification', { session_id: CL, notification_type: 'elicitation_dialog', message: 'synthetic' }, A)]);
    assert.deepEqual(f.authority.get('w1:p1'), { source: SOURCE, agent: 'claude', state: 'blocked', message: 'question' });
    await feed(c, [fd.ev('codex', 'SessionStart', { session_id: CX, source: 'startup' }, B), fd.ev('codex', 'UserPromptSubmit', { session_id: CX, turn_id: 't-1', prompt: 'p' }, B), fd.ev('codex', 'PermissionRequest', { session_id: CX, turn_id: 't-1', tool_name: 'shell', tool_input: {} }, B)]);
    assert.deepEqual(f.authority.get('w1:p2'), { source: SOURCE, agent: 'codex', state: 'blocked', message: 'permission request' });
    await feed(c, [fd.ev('codex', 'PostToolUse', { session_id: CX, turn_id: 't-1', tool_name: 'shell', tool_input: {}, tool_response: {} }, B)]);
    assert.equal(state(f, 'w1:p2'), 'working', 'the permission was granted while the turn was open');
    assert.equal(state(f, 'w1:p1'), 'blocked', 'panes are independent');
  } finally {
    await stop();
    await f.close();
  }
});

test('session end → pane.release_agent (source snowy); a session that never reported is not released', async () => {
  const { f, c, fd, home, stop } = await rig();
  const A = { term: { herdr_pane: 'w1:p1' } };
  const B = { term: { herdr_pane: 'w1:p2' } };
  try {
    await feed(c, [fd.ev('claude', 'SessionStart', { session_id: CL, source: 'startup' }, A), fd.ev('claude', 'UserPromptSubmit', { session_id: CL, prompt: 'p' }, A)]);
    await feed(c, [fd.ev('codex', 'SessionStart', { session_id: CX, source: 'startup' }, B)]);
    assert.deepEqual(readHerdrState(herdrStateFile(resolvePaths({ SNOWY_HOME: home })))!.panes.map((p) => [p.pane, p.mode, p.state]), [['w1:p1', 'reported', 'working']], 'saved for doctor and `snowy switch herdr off`');
    await feed(c, [fd.ev('claude', 'SessionEnd', { session_id: CL, reason: 'exit' }, A), fd.ev('codex', 'SessionEnd', { session_id: CX, reason: 'exit' }, B)]);
    assert.deepEqual(f.calls('pane.release_agent').map((p) => [p.pane_id, p.source, p.agent]), [['w1:p1', SOURCE, 'claude']]);
    assert.equal(f.authority.size, 0, 'herdr is back on screen detection');
    assert.equal(c.panes().length, 0);
  } finally {
    await stop();
    await f.close();
  }
});

test('seq: rises with every write and across a daemon restart; herdr drops a stale write', async () => {
  const f = await FakeHerdr.start();
  const r1 = await rig({ f });
  const A = { term: { herdr_pane: 'w1:p1' } };
  await feed(r1.c, [r1.fd.ev('claude', 'SessionStart', { session_id: CL, source: 'startup' }, A), r1.fd.ev('claude', 'UserPromptSubmit', { session_id: CL, prompt: 'p' }, A), r1.fd.ev('claude', 'PermissionRequest', { session_id: CL, tool_name: 'Bash', tool_input: {} }, A), r1.fd.ev('claude', 'PostToolUse', { session_id: CL, tool_name: 'Bash', tool_input: {}, tool_response: {} }, A)]);
  const seqs = f.calls('pane.report_agent').map((p) => p.seq);
  assert.equal(seqs.length, 3);
  assert.ok(seqs.every((s, i) => i === 0 || s > seqs[i - 1]), 'herdr seq follows the event order');
  assert.ok(Number.isSafeInteger(seqs[2]) && seqs[0] >= Date.parse('2026-01-01') * 1000, 'a µs clock, not the envelope seq (which restarts at 1)');
  // a delayed duplicate of an old write: herdr drops it, the state stays
  const sock = new HerdrTokenClient(f.sock, { timeoutMs: 2000 });
  await sock.call('pane.report_agent', { pane_id: 'w1:p1', source: SOURCE, agent: 'claude', state: 'blocked', seq: seqs[1] });
  sock.close();
  assert.equal(f.stale.length, 1);
  assert.equal(state(f, 'w1:p1'), 'working');
  // daemon restart: stop releases, a new consumer re-reports the saved state with a higher seq
  await r1.stop();
  assert.equal(f.authority.size, 0, 'a stopped daemon leaves no frozen state behind');
  const r2 = await rig({ f, home: r1.home });
  try {
    assert.equal(state(f, 'w1:p1'), 'working', 're-reported at start');
    const again = f.calls('pane.report_agent').at(-1);
    assert.ok(again.seq > seqs[2]);
    // a new session in the same pane: its envelope seq starts again at 1, herdr still accepts snowy's writes
    const fd = r2.fd;
    await feed(r2.c, [fd.ev('claude', 'SessionEnd', { session_id: CL, reason: 'clear' }, A), fd.ev('claude', 'SessionStart', { session_id: 'aaaaaaaa-0000-4000-8000-00000000000a', source: 'clear' }, A), fd.ev('claude', 'UserPromptSubmit', { session_id: 'aaaaaaaa-0000-4000-8000-00000000000a', prompt: 'p' }, A)]);
    assert.equal(state(f, 'w1:p1'), 'working');
    assert.equal(f.stale.length, 1, 'no write of snowy\'s own was dropped');
  } finally {
    await r2.stop();
    await f.close();
  }
});

test("herdr's own identity: snowy defers (no report), and releases a report made before the identity arrived", async () => {
  const { f, c, fd, stop } = await rig();
  const A = { term: { herdr_pane: 'w1:p1' } };
  const B = { term: { herdr_pane: 'w1:p2' } };
  try {
    // herdr's Claude hook reported the session at SessionStart: herdr would ignore snowy here
    f.identity.set('w1:p2', { source: 'herdr:claude', agent: 'claude', kind: 'id', value: CL });
    await feed(c, [fd.ev('claude', 'SessionStart', { session_id: CL, source: 'startup' }, B), fd.ev('claude', 'UserPromptSubmit', { session_id: CL, prompt: 'p' }, B), fd.ev('claude', 'PermissionRequest', { session_id: CL, tool_name: 'Bash', tool_input: {} }, B)]);
    assert.equal(f.calls('pane.report_agent').length, 0);
    assert.deepEqual(c.panes().map((p) => [p.pane, p.mode, p.identity, p.state]), [['w1:p2', 'deferred', 'herdr:claude', 'blocked']]);
    // a pane without an identity gets reports; then herdr's identity lands (a late hook, a resume)
    await feed(c, [fd.ev('codex', 'SessionStart', { session_id: CX, source: 'startup' }, A), fd.ev('codex', 'UserPromptSubmit', { session_id: CX, turn_id: 't', prompt: 'p' }, A)]);
    assert.equal(state(f, 'w1:p1'), 'working');
    f.identity.set('w1:p1', { source: 'herdr:codex', agent: 'codex', kind: 'id', value: CX });
    await feed(c, [fd.ev('codex', 'PermissionRequest', { session_id: CX, turn_id: 't', tool_name: 'shell', tool_input: {} }, A)]);
    assert.equal(f.authority.has('w1:p1'), false, 'released: a held report would stay frozen once herdr ignores snowy');
    assert.equal(f.ignored.length, 0, 'snowy never sent a report herdr would ignore');
    assert.deepEqual(f.identity.get('w1:p1'), { source: 'herdr:codex', agent: 'codex', kind: 'id', value: CX }, "herdr's identity is untouched (no clear_agent_authority)");
    assert.equal(f.calls('pane.clear_agent_authority').length, 0);
    assert.equal(c.stats().deferred, 2);
  } finally {
    await stop();
    await f.close();
  }
});

test('herdr restart: held panes are sent again; daemon stop releases; panes without a session are never touched', async () => {
  const { f, c, fd, stop } = await rig();
  const A = { term: { herdr_pane: 'w1:p1' } };
  try {
    // events without a herdr pane: nothing at all goes to herdr
    await feed(c, [fd.ev('claude', 'SessionStart', { session_id: 'bbbbbbbb-0000-4000-8000-00000000000b', source: 'startup' }), fd.ev('claude', 'UserPromptSubmit', { session_id: 'bbbbbbbb-0000-4000-8000-00000000000b', prompt: 'p' })]);
    assert.equal(f.got.length, 0);
    await feed(c, [fd.ev('claude', 'SessionStart', { session_id: CL, source: 'startup' }, A), fd.ev('claude', 'UserPromptSubmit', { session_id: CL, prompt: 'p' }, A)]);
    assert.equal(state(f, 'w1:p1'), 'working');
    await f.restart();
    assert.equal(f.authority.size, 0, 'herdr forgot the report');
    await c.resync();
    assert.equal(state(f, 'w1:p1'), 'working', 'sent again after the reconnect');
    // a pane that is gone answers pane_not_found: dropped, no retries
    f.panes.delete('w1:p1');
    const before = f.got.length;
    await feed(c, [fd.ev('claude', 'PermissionRequest', { session_id: CL, tool_name: 'Bash', tool_input: {} }, A)]);
    assert.deepEqual(f.got.slice(before).map((m) => m.method), ['pane.get']);
    assert.equal(c.panes().length, 0);
    await feed(c, [fd.ev('claude', 'PostToolUse', { session_id: CL, tool_name: 'Bash', tool_input: {}, tool_response: {} }, A)]);
    assert.deepEqual(f.got.slice(before).map((m) => m.method), ['pane.get', 'pane.get']);
    assert.ok(f.got.every((m) => ['pane.get', 'pane.report_agent', 'pane.release_agent'].includes(m.method)));
  } finally {
    await stop();
    await f.close();
  }
});

test('herdrState: blocked beats working; a subagent with no event for 2 h stops counting; ended is idle', () => {
  const base: any = { status: 'done', waiting: null, subagents: [{ id: 'a', status: 'running', started: '2026-12-08T10:00:00.000Z' }] };
  const t = Date.parse('2026-12-08T10:30:00.000Z');
  assert.deepEqual(herdrState(base, t), { state: 'working', message: '1 subagent running' });
  assert.deepEqual(herdrState({ ...base, status: 'needs_input', waiting: 'permission' }, t), { state: 'blocked', message: 'permission request' });
  assert.deepEqual(herdrState({ ...base, status: 'needs_input', waiting: 'agent_needs_input' }, t), { state: 'blocked', message: 'waiting for input' });
  assert.deepEqual(herdrState(base, t + 2 * 3600_000), { state: 'idle', message: null });
  assert.deepEqual(herdrState(base, t + 2 * 3600_000, () => t + 3600_000), { state: 'working', message: '1 subagent running' }, 'a recent subagent event keeps it');
  assert.deepEqual(herdrState({ ...base, status: 'error', subagents: [] }, t), { state: 'idle', message: null });
});

test('the daemon switch: off sends nothing; a reload on reports; a reload off hands every pane back', async () => {
  const f = await FakeHerdr.start();
  const client = new HerdrTokenClient(f.sock, { timeoutMs: 2000 });
  const notes: any[] = [];
  const herdr = herdrStateConsumer({ herdr: client, timers: false });
  const notify = notifyConsumer({ herdr: client, notifier: async (n) => void notes.push(n), toastDelivery: () => 'off' });
  const d = await startDaemon({ builtins: false, consumers: [herdr, notify], config: { consumers: { herdr: false, notify: false } } });
  const hdr = { 'X-Snowy-Herdr-Pane': 'w1:p1' };
  const body = (o: any): string => JSON.stringify({ session_id: CL, cwd: '/Users/dev/proj', transcript_path: '/t/x.jsonl', permission_mode: 'default', ...o });
  try {
    await d.post('claude', 'SessionStart', body({ hook_event_name: 'SessionStart', source: 'startup' }), hdr);
    await d.post('claude', 'UserPromptSubmit', body({ hook_event_name: 'UserPromptSubmit', prompt: 'synthetic' }), hdr);
    await d.post('claude', 'PermissionRequest', body({ hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'x' } }), hdr);
    await d.daemon.bus.idle();
    await notify.idle();
    assert.equal(f.got.length, 0, 'switched off: no herdr call');
    assert.equal(notes.length, 0, 'switched off: no notification');
    fs.writeFileSync(d.paths.pipelineConfig, JSON.stringify({ consumers: { herdr: true, notify: true } }));
    d.daemon.reload();
    await herdr.resync();
    await d.post('claude', 'PostToolUse', body({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: {}, tool_response: {} }), hdr);
    await d.post('claude', 'PermissionRequest', body({ hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'y' } }), hdr);
    await d.daemon.bus.idle();
    await notify.idle();
    assert.equal(state(f, 'w1:p1'), 'blocked');
    assert.equal(notes.length, 0, 'herdr answered notification.show: shown in herdr');
    assert.equal(f.calls('notification.show').length, 1);
    fs.writeFileSync(d.paths.pipelineConfig, JSON.stringify({ consumers: { herdr: false, notify: false } }));
    d.daemon.reload();
    await new Promise((r) => setTimeout(r, 50));
    await herdr.resync();
    assert.equal(f.authority.size, 0, 'off released the pane');
    const n = f.got.length;
    await d.post('claude', 'PostToolUse', body({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: {}, tool_response: {} }), hdr);
    await d.daemon.bus.idle();
    assert.equal(f.got.length, n, 'nothing after off');
  } finally {
    await d.stop();
    client.close();
    await f.close();
  }
});
