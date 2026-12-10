// Slice 7: the `notify` consumer with a fake herdr socket and a recording notifier (osascript never
// runs). One notification per change into needs_input, the rate limit, focus suppression,
// herdr notification.show vs macOS, the dedupe rule against herdr's own popups, text without
// prompt text, the optional long-turn "finished", and the decision log.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { Delivered } from '../src/pipeline/event.ts';
import { HerdrTokenClient } from '../src/consumers/herdr-tokens.ts';
import { notifyConsumer } from '../src/consumers/notify.ts';
import type { NotifyConsumer, NotifyOpts } from '../src/consumers/notify.ts';
import { notifyLogDir, parseToastDelivery, readNotifySettings } from '../src/notify/config.ts';
import { notificationText, placeName } from '../src/notify/state.ts';
import { macNotifier, osascriptArgs } from '../src/notify/notifier.ts';
import { CL, CX, Feed } from './tree-helpers.ts';
import { FakeHerdr, clock, consumerCtx, recorder } from './slice7-helpers.ts';
import type { Clock } from './slice7-helpers.ts';
import { shortRuntime } from './pipeline-helpers.ts';

const PROMPT = 'SYNTHETIC-PROMPT-TEXT-7f3a';

type Rig = { c: NotifyConsumer; k: Clock; fd: Feed; notes: { title: string; body: string }[]; paths: any; send: (list: Promise<Delivered[]>[], dtMs?: number) => Promise<void> };

async function rig(opts: NotifyOpts & { herdrSock?: string | null } = {}): Promise<Rig> {
  const { notes, notifier } = recorder();
  const herdr = opts.herdrSock ? new HerdrTokenClient(opts.herdrSock, { timeoutMs: 2000, retryMs: 0 }) : (opts.herdr ?? null);
  const c = notifyConsumer({ notifier, toastDelivery: () => 'off', settings: { settleMs: 0 }, ...opts, herdr });
  const k = clock();
  const { ctx, paths } = consumerCtx(k);
  await c.start!(ctx);
  const fd = new Feed();
  const send = async (list: Promise<Delivered[]>[], dtMs = 1000): Promise<void> => {
    for (const p of list) {
      k.advance(dtMs);
      for (const d of await p) await c.handle!(d);
    }
    await c.idle();
  };
  return { c, k, fd, notes, paths, send };
}

const start = (fd: Feed, agent: 'claude' | 'codex', id: string, term?: any) => [fd.ev(agent, 'SessionStart', { session_id: id, source: 'startup' }, { term }), fd.ev(agent, 'UserPromptSubmit', { session_id: id, prompt: PROMPT, ...(agent === 'codex' ? { turn_id: 't-1' } : {}) }, { term })];

test('one notification per change into needs_input; the text names agent, repo and why, never prompt text', async () => {
  const { c, fd, notes, paths, send } = await rig();
  await send(start(fd, 'claude', CL));
  await send([fd.ev('claude', 'PermissionRequest', { session_id: CL, tool_name: 'Bash', tool_input: { command: PROMPT } }), fd.ev('claude', 'Notification', { session_id: CL, notification_type: 'permission_prompt', message: PROMPT, title: PROMPT })]);
  assert.deepEqual(notes, [{ title: 'Claude needs you · Atlas (feat/turn-review)', body: 'Permission needed to use Bash' }], 'PermissionRequest and its permission_prompt Notification are one change');
  await send([fd.ev('codex', 'SessionStart', { session_id: CX, source: 'startup' }), fd.ev('codex', 'UserPromptSubmit', { session_id: CX, turn_id: 't', prompt: PROMPT }), fd.ev('codex', 'PermissionRequest', { session_id: CX, turn_id: 't', tool_name: 'shell', tool_input: { command: PROMPT } })]);
  assert.deepEqual(notes[1], { title: 'Codex needs you · Atlas (feat/turn-review)', body: 'Permission needed to use shell' });
  const log = fs.readFileSync(path.join(notifyLogDir(paths), '2026-12-08.jsonl'), 'utf8');
  for (const t of [JSON.stringify(notes), log]) assert.ok(!t.includes(PROMPT), 'no prompt or message text anywhere');
  const lines = log.trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => [l.agent, l.why, l.outcome, l.via]), [['claude', 'permission', 'sent', 'macos'], ['codex', 'permission', 'sent', 'macos']]);
  assert.deepEqual(Object.keys(lines[0]).sort(), ['agent', 'outcome', 'session', 'ts', 'via', 'why']);
  assert.equal(c.stats().sent, 2);
});

test('rate limit: at most one per session per 30 s; other sessions are not held back', async () => {
  const { fd, notes, c, send } = await rig();
  await send(start(fd, 'claude', CL));
  const ask = () => fd.ev('claude', 'PermissionRequest', { session_id: CL, tool_name: 'Bash', tool_input: {} });
  const ran = () => fd.ev('claude', 'PostToolUse', { session_id: CL, tool_name: 'Bash', tool_input: {}, tool_response: {} });
  await send([ask()]);
  await send([ran(), ask()], 5000);
  assert.equal(notes.length, 1);
  await send(start(fd, 'codex', CX));
  await send([fd.ev('codex', 'PermissionRequest', { session_id: CX, turn_id: 't-1', tool_name: 'shell', tool_input: {} })]);
  assert.equal(notes.length, 2, 'a different session');
  await send([ran(), ask()], 31_000);
  assert.equal(notes.length, 3, 'after 30 s');
  assert.deepEqual(c.stats().suppressed, { rate_limited: 1 });
});

test('questions and input waits; Claude idle_prompt alone is no needs-input', async () => {
  const { fd, notes, send } = await rig();
  await send(start(fd, 'claude', CL));
  await send([fd.ev('claude', 'Notification', { session_id: CL, notification_type: 'elicitation_dialog', message: PROMPT })]);
  await send([fd.ev('claude', 'Stop', { session_id: CL }), fd.ev('claude', 'Notification', { session_id: CL, notification_type: 'idle_prompt', message: PROMPT })], 40_000);
  await send([fd.ev('claude', 'UserPromptSubmit', { session_id: CL, prompt: PROMPT }), fd.ev('claude', 'Notification', { session_id: CL, notification_type: 'agent_needs_input', message: PROMPT })], 40_000);
  assert.deepEqual(notes.map((n) => n.body), ['Has a question for you', 'Waiting for your input']);
});

test('focus: no notification while you are on that pane; herdr notification.show when herdr shows it, else macOS', async () => {
  const f = await FakeHerdr.start();
  try {
    const { fd, notes, c, send } = await rig({ herdrSock: f.sock });
    const A = { herdr_pane: 'w1:p1' };
    await send(start(fd, 'claude', CL, A));
    f.focused = 'w1:p1';
    await send([fd.ev('claude', 'PermissionRequest', { session_id: CL, tool_name: 'Bash', tool_input: {} }, { term: A })]);
    assert.equal(notes.length, 0);
    assert.equal(f.calls('notification.show').length, 0);
    assert.deepEqual(c.decisions().map((d) => d.reason), ['focused']);
    // focused elsewhere: herdr shows it (herdr toasts on)
    f.focused = 'w2:p1';
    await send([fd.ev('claude', 'PostToolUse', { session_id: CL, tool_name: 'Bash', tool_input: {}, tool_response: {} }, { term: A }), fd.ev('claude', 'PermissionRequest', { session_id: CL, tool_name: 'Edit', tool_input: {} }, { term: A })]);
    assert.deepEqual(f.calls('notification.show'), [{ title: 'Claude needs you · Atlas (feat/turn-review)', body: 'Permission needed to use Edit', sound: 'none' }]);
    assert.equal(notes.length, 0, 'herdr showed it: no macOS duplicate');
    // herdr answers "disabled" ([ui.toast] delivery = "off"): macOS
    f.show = 'disabled';
    await send([fd.ev('claude', 'PostToolUse', { session_id: CL, tool_name: 'Edit', tool_input: {}, tool_response: {} }, { term: A }), fd.ev('claude', 'PermissionRequest', { session_id: CL, tool_name: 'Write', tool_input: {} }, { term: A })], 31_000);
    assert.deepEqual(notes.map((n) => n.body), ['Permission needed to use Write']);
    assert.deepEqual(c.decisions().at(-1), { ts: c.decisions().at(-1)!.ts, agent: 'claude', session: CL, why: 'permission', outcome: 'sent', via: 'macos', herdr: 'disabled' });
    // a session outside herdr: macOS, no herdr call, no focus check
    const calls = f.got.length;
    await send(start(fd, 'codex', CX));
    await send([fd.ev('codex', 'PermissionRequest', { session_id: CX, turn_id: 't-1', tool_name: 'shell', tool_input: {} })]);
    assert.equal(notes.length, 2);
    assert.equal(f.got.length, calls);
  } finally {
    await f.close();
  }
});

test('herdr not reachable: macOS without a focus check; no notifier (trial home): nothing is shown, the reason is logged', async () => {
  const { fd, notes, send } = await rig({ herdrSock: path.join(shortRuntime(), 'nobody.sock') });
  await send(start(fd, 'claude', CL, { herdr_pane: 'w1:p1' }));
  await send([fd.ev('claude', 'PermissionRequest', { session_id: CL, tool_name: 'Bash', tool_input: {} }, { term: { herdr_pane: 'w1:p1' } })]);
  assert.equal(notes.length, 1);
  const none = await rig({ notifier: null });
  await none.send(start(none.fd, 'claude', CL));
  await none.send([none.fd.ev('claude', 'PermissionRequest', { session_id: CL, tool_name: 'Bash', tool_input: {} })]);
  assert.deepEqual(none.c.decisions().map((d) => [d.outcome, d.reason]), [['suppressed', 'no_notifier']]);
  // the default notifier in a trial home is none: osascript never runs outside the real home
  const dflt = notifyConsumer({ herdr: null });
  const k = clock();
  await dflt.start!(consumerCtx(k).ctx);
  assert.equal(dflt.stats().notifier, null);
});

test('dedupe: with herdr popups on, a pane herdr already shows as blocked is left to herdr; with them off, snowy notifies', async () => {
  const f = await FakeHerdr.start();
  try {
    const A = { herdr_pane: 'w1:p1' };
    const slept: number[] = [];
    const on = await rig({ herdrSock: f.sock, toastDelivery: () => 'herdr', settings: { settleMs: 1500 }, sleep: async (ms) => void slept.push(ms) });
    await on.send(start(on.fd, 'claude', CL, A));
    f.status.set('w1:p1', 'blocked');
    await on.send([on.fd.ev('claude', 'PermissionRequest', { session_id: CL, tool_name: 'Bash', tool_input: {} }, { term: A })]);
    assert.deepEqual(slept, [1500], 'waits for herdr detection first');
    assert.deepEqual(on.c.decisions().map((d) => d.reason), ['herdr']);
    assert.equal(f.calls('notification.show').length, 0);
    // herdr's detection missed it (not blocked): snowy notifies through herdr
    f.status.set('w1:p1', 'working');
    await on.send([on.fd.ev('claude', 'PostToolUse', { session_id: CL, tool_name: 'Bash', tool_input: {}, tool_response: {} }, { term: A }), on.fd.ev('claude', 'Notification', { session_id: CL, notification_type: 'elicitation_dialog', message: PROMPT }, { term: A })]);
    assert.equal(f.calls('notification.show').length, 1);
    // popups off (the default, and this user's config): blocked or not, snowy notifies, no wait
    f.status.set('w1:p1', 'blocked');
    f.show = 'disabled';
    const waits = slept.length;
    const off = await rig({ herdrSock: f.sock, toastDelivery: () => 'off', settings: { settleMs: 1500 }, sleep: async (ms) => void slept.push(ms) });
    await off.send(start(off.fd, 'claude', CL, A));
    await off.send([off.fd.ev('claude', 'PermissionRequest', { session_id: CL, tool_name: 'Bash', tool_input: {} }, { term: A })]);
    assert.equal(off.notes.length, 1);
    assert.equal(slept.length, waits, 'no wait when herdr pops up nothing');
  } finally {
    await f.close();
  }
});

test('answered while snowy waited for herdr: suppressed as resolved (notifications run beside the queue)', async () => {
  const f = await FakeHerdr.start();
  try {
    const A = { herdr_pane: 'w1:p1' };
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const r = await rig({ herdrSock: f.sock, toastDelivery: () => 'system', settings: { settleMs: 1500 }, sleep: () => gate });
    await r.send(start(r.fd, 'claude', CL, A));
    for (const d of await r.fd.ev('claude', 'PermissionRequest', { session_id: CL, tool_name: 'Bash', tool_input: {} }, { term: A })) await r.c.handle!(d);
    for (const d of await r.fd.ev('claude', 'PostToolUse', { session_id: CL, tool_name: 'Bash', tool_input: {}, tool_response: {} }, { term: A })) await r.c.handle!(d);
    release();
    await r.c.idle();
    assert.equal(r.notes.length, 0);
    assert.deepEqual(r.c.decisions().map((d) => d.reason), ['resolved']);
    // the slot was given back: the next request is not rate-limited
    await r.send([r.fd.ev('claude', 'PermissionRequest', { session_id: CL, tool_name: 'Bash', tool_input: {} }, { term: A })]);
    assert.deepEqual(r.c.decisions().map((d) => d.outcome), ['suppressed', 'sent']);
  } finally {
    await f.close();
  }
});

test('long-turn "finished": off by default; on, only for turns of at least doneAfterSec', async () => {
  const dflt = await rig();
  await dflt.send(start(dflt.fd, 'claude', CL));
  await dflt.send([dflt.fd.ev('claude', 'Stop', { session_id: CL }, { dt: 600_000 })]);
  assert.equal(dflt.notes.length, 0);
  const r = await rig({ settings: { done: true, doneAfterSec: 300, settleMs: 0 } });
  await r.send(start(r.fd, 'claude', CL));
  await r.send([r.fd.ev('claude', 'Stop', { session_id: CL }, { dt: 60_000 })]);
  assert.equal(r.notes.length, 0, 'a 1 min turn');
  await r.send([r.fd.ev('claude', 'UserPromptSubmit', { session_id: CL, prompt: PROMPT }, { dt: 40_000 }), r.fd.ev('claude', 'Stop', { session_id: CL }, { dt: 720_000 })], 40_000);
  assert.deepEqual(r.notes, [{ title: 'Claude finished · Atlas (feat/turn-review)', body: 'Finished a 12 min turn; waiting for your next prompt' }]);
});

test('settings, herdr popup setting, text and the osascript argv', () => {
  const home = consumerCtx(clock()).paths;
  assert.deepEqual(readNotifySettings(home), { rateLimitSec: 30, done: false, doneAfterSec: 300, settleMs: 1500 });
  fs.mkdirSync(path.dirname(home.pipelineConfig), { recursive: true });
  fs.writeFileSync(home.pipelineConfig, JSON.stringify({ notify: { rateLimitSec: 10, done: true, doneAfterSec: -1, settleMs: 'x' } }));
  assert.deepEqual(readNotifySettings(home), { rateLimitSec: 10, done: true, doneAfterSec: 300, settleMs: 1500 });
  assert.equal(parseToastDelivery(null), 'off');
  assert.equal(parseToastDelivery('[ui]\nsidebar_width = 36\n\n[ui.toast]\ndelivery = "herdr" # in-app\ndelay_seconds = 1\n'), 'herdr');
  assert.equal(parseToastDelivery('[ui]\ntoast = { delivery = "system" }\n'), 'system');
  assert.equal(parseToastDelivery('[ui]\ntoast.delivery = "terminal"\n[keys]\ndelivery = "herdr"\n'), 'terminal');
  assert.equal(parseToastDelivery('[ui.toast]\n# delivery = "herdr"\n'), 'off');
  assert.equal(parseToastDelivery('[ui.toast]\ndelivery = "loud"\n'), 'off');
  assert.equal(placeName({ repo: null, cwd: '/Users/dev/scratch' }), 'scratch');
  assert.equal(placeName({ repo: { key: 'k', root: '/r/Atlas', worktree: '/r/Atlas', branch: 'main' }, cwd: '/r/Atlas/src' }), 'Atlas');
  assert.equal(notificationText({ agent: 'claude', repo: null, cwd: '/x/y' }, 'permission', { tool: 'rm -rf /; echo' }).body, 'Permission needed', 'only a tool name, never free text');
  const args = osascriptArgs({ title: 'Claude needs you · "x"', body: 'b\\c' });
  assert.deepEqual(args, ['-e', 'on run argv', '-e', 'display notification (item 2 of argv) with title (item 1 of argv)', '-e', 'end run', '--', 'Claude needs you · "x"', 'b\\c'], 'text travels as arguments, never inside the script');
  const ran: [string, string[]][] = [];
  void macNotifier(async (file, a) => void ran.push([file, a]))({ title: 't', body: 'b' });
  assert.deepEqual(ran, [['/usr/bin/osascript', osascriptArgs({ title: 't', body: 'b' })]]);
});
