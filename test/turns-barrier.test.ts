// The PreToolUse barrier through the real daemon (HTTP, like Claude's http hook): it waits only
// while the session's start snapshot runs, never longer than ~2 s, only for write-capable
// tools, and adds ≈0 ms once the snapshot is done.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { pipelineHome } from './pipeline-helpers.ts';
import { SID, claude, makeRepo, testGit, testRunner, write } from './turns-helpers.ts';
import { Daemon } from '../src/daemon/server.ts';
import { turnsConsumer } from '../src/consumers/turns.ts';
import type { GitExec } from '../src/git/exec.ts';

type D = { daemon: Daemon; post: (event: string, body: any) => Promise<{ status: number; ms: number }>; stop: () => Promise<void>; consumer: ReturnType<typeof turnsConsumer> };

async function start(on: boolean, delay: { ms: number }): Promise<D> {
  const h = pipelineHome();
  fs.mkdirSync(path.dirname(h.paths.pipelineConfig), { recursive: true });
  fs.writeFileSync(h.paths.pipelineConfig, JSON.stringify({ consumers: { turns: on } }));
  // the start snapshot's `git add` takes `delay.ms` longer than it would
  const slow: GitExec = async (args, o) => {
    if (args.includes('add') && delay.ms) await new Promise((r) => setTimeout(r, delay.ms));
    return testGit(args, o);
  };
  const consumer = turnsConsumer({ git: slow, tickMs: 3_600_000 });
  const daemon = new Daemon({ paths: h.paths, env: h.env, port: 0, consumers: [consumer], git: testRunner, versions: () => null });
  await daemon.start();
  const post = (event: string, body: any): Promise<{ status: number; ms: number }> =>
    new Promise((resolve, reject) => {
      const t0 = performance.now();
      const req = http.request({ host: '127.0.0.1', port: daemon.port, method: 'POST', path: `/v1/hook/claude/${event}`, agent: false, headers: { 'X-Snowy': '1', 'Content-Type': 'application/json' } }, (res) => {
        res.resume();
        res.on('end', () => resolve({ status: res.statusCode ?? 0, ms: performance.now() - t0 }));
      });
      req.on('error', reject);
      req.end(JSON.stringify({ hook_event_name: event, ...body }));
    });
  return { daemon, post, consumer, stop: () => daemon.stop('test') };
}

const median = (xs: number[]): number => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

/** The daemon answers a hook before it emits the event: wait until queues are idle and `done()` holds. */
async function settle(d: D, done: () => boolean = () => true): Promise<void> {
  const until = Date.now() + 15_000;
  do {
    await new Promise((r) => setTimeout(r, 30));
    await d.daemon.bus.idle();
    await d.consumer.engine.idle();
  } while (!done() && Date.now() < until);
}

test('barrier: ≈0 ms once the start snapshot is done (compared with the consumer off)', async (t) => {
  const repo = makeRepo();
  const edit = (i: number) => claude.pre(SID.a, repo, 'Edit', { file_path: path.join(repo, 'src/a.ts') }, `e${i}`);
  const measure = async (d: D): Promise<number[]> => {
    await d.post('UserPromptSubmit', claude.prompt(SID.a, repo, 'p-1'));
    await settle(d);
    const ms: number[] = [];
    for (let i = 0; i < 5; i++) await d.post('PreToolUse', edit(i)); // warm up
    for (let i = 0; i < 40; i++) ms.push((await d.post('PreToolUse', edit(100 + i))).ms);
    return ms;
  };
  const off = await start(false, { ms: 0 });
  t.after(() => off.stop());
  const base = await measure(off);
  await off.stop();
  const on = await start(true, { ms: 0 });
  t.after(() => on.stop());
  const withBarrier = await measure(on);
  const st = on.consumer.engine.status();
  await on.stop();
  const line = `barrier after the snapshot: p50 ${median(withBarrier).toFixed(2)} ms with the turns consumer vs ${median(base).toFixed(2)} ms without (40 PreToolUse each; ${st.barrier.waits} waits)`;
  t.diagnostic(line);
  if (process.env.SNOWY_TIMING_DIR) fs.writeFileSync(path.join(process.env.SNOWY_TIMING_DIR, 'timing-barrier-done.txt'), line + '\n');
  assert.equal(st.barrier.waits, 0, 'no PreToolUse waited');
  assert.equal(st.barrier.checks, 45);
  assert.ok(median(withBarrier) - median(base) < 5, line);
});

test('barrier: a write waits while the start snapshot runs, a read does not, and nothing waits past ~2 s', async (t) => {
  const repo = makeRepo();
  const delay = { ms: 700 };
  const d = await start(true, delay);
  t.after(() => d.stop());
  await d.post('UserPromptSubmit', claude.prompt(SID.a, repo, 'p-1'));
  const [read, writeCall] = await Promise.all([
    d.post('PreToolUse', claude.pre(SID.a, repo, 'Read', { file_path: path.join(repo, 'README.md') }, 'r1')),
    d.post('PreToolUse', claude.pre(SID.a, repo, 'Bash', { command: 'make' }, 'b1')),
  ]);
  assert.ok(read.ms < 300, `a read did not wait (${read.ms.toFixed(0)} ms)`);
  assert.ok(writeCall.ms >= 400 && writeCall.ms < 1900, `the write waited for the snapshot (${writeCall.ms.toFixed(0)} ms)`);
  assert.equal(writeCall.status, 204, 'no reply body: the tool runs');
  await settle(d);
  await d.post('Stop', claude.stop(SID.a, repo));
  await settle(d, () => d.consumer.engine.status().empty === 1);
  // a snapshot that takes 4 s: the barrier gives up at ~1.9 s and fails open
  delay.ms = 4000;
  await d.post('UserPromptSubmit', claude.prompt(SID.a, repo, 'p-2'));
  const capped = await d.post('PreToolUse', claude.pre(SID.a, repo, 'Write', { file_path: path.join(repo, 'x.txt') }, 'w1'));
  delay.ms = 0;
  assert.ok(capped.ms >= 1800 && capped.ms < 2300, `capped at ~1.9 s (${capped.ms.toFixed(0)} ms)`);
  assert.equal(capped.status, 204);
  const st = d.consumer.engine.status();
  assert.equal(st.barrier.timeouts, 1);
  const slot = d.daemon.bus.stats().find((s) => s.name === 'turns')!;
  assert.equal(slot.late, 0, 'the barrier answers before the bus deadline');
  const line = `barrier while snapshotting: write waited ${writeCall.ms.toFixed(0)} ms (snapshot ~700 ms), read ${read.ms.toFixed(0)} ms; 4 s snapshot capped at ${capped.ms.toFixed(0)} ms`;
  t.diagnostic(line);
  if (process.env.SNOWY_TIMING_DIR) fs.writeFileSync(path.join(process.env.SNOWY_TIMING_DIR, 'timing-barrier-wait.txt'), line + '\n');
  // (a write made while a >2 s snapshot still runs can land in the baseline: the cost of failing open)
  await settle(d);
  write(repo, { 'x.txt': 'x\n' });
  await d.post('Stop', claude.stop(SID.a, repo));
  await settle(d, () => d.consumer.engine.status().records === 1);
  const dir = path.join(d.daemon.paths.stateDir, 'turns');
  const recs = fs.readdirSync(dir).flatMap((k) => fs.readdirSync(path.join(dir, k)).map((f) => JSON.parse(fs.readFileSync(path.join(dir, k, f), 'utf8'))));
  assert.deepEqual(recs.map((r) => [r.turn, r.files.map((f: any) => f.path)]), [[2, ['x.txt']]], 'the daemon wrote the record over HTTP');
  await d.stop();
});

test('switching the consumer on with a reload (SIGHUP) starts it without a daemon restart', async (t) => {
  const repo = makeRepo();
  const d = await start(false, { ms: 0 });
  t.after(() => d.stop());
  fs.writeFileSync(d.daemon.paths.pipelineConfig, JSON.stringify({ consumers: { turns: true } }));
  d.daemon.reload();
  await new Promise((r) => setTimeout(r, 20));
  await d.post('UserPromptSubmit', claude.prompt(SID.a, repo, 'p-1'));
  await settle(d); // the start snapshot (a real agent's PreToolUse would wait for it)
  write(repo, { 'src/a.ts': 'after reload\n' });
  await d.post('Stop', claude.stop(SID.a, repo));
  await settle(d, () => d.consumer.engine.status().records === 1);
  assert.equal(d.consumer.engine.status().records, 1);
  const route = await new Promise<string>((resolve) => {
    http.get({ host: '127.0.0.1', port: d.daemon.port, path: '/v1/turns', headers: { 'X-Snowy': '1' } }, (res) => {
      let b = '';
      res.on('data', (c) => (b += c));
      res.on('end', () => resolve(b));
    });
  });
  assert.equal(JSON.parse(route).records, 1);
  await d.stop();
});
