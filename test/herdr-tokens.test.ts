// Slice 8: herdr sidebar tokens. The NDJSON client against a fake herdr socket (never the real
// one): the pane.report_metadata request shape, a monotonic time-based seq, accepted and refused
// reports, one connection per request (as herdr 0.9.5 wants), no socket, a restarted herdr, no reply; TokenSync sends only changes and clears
// panes whose session ended; the sessions consumer drives it from the graph.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import path from 'node:path';
import { tempDir } from './helpers.ts';
import { shortRuntime } from './pipeline-helpers.ts';
import { CL, CL_FORK, CX, Feed } from './tree-helpers.ts';
import { HerdrTokenClient, TOKEN_NAMES, TOKEN_SOURCE, TokenSync, herdrSocketPath, seqClock } from '../src/consumers/herdr-tokens.ts';
import type { TokenSink, Tokens } from '../src/consumers/herdr-tokens.ts';
import { sessionsConsumer } from '../src/consumers/sessions.ts';
import { recordFork } from '../src/consumers/sessions-backfill.ts';
import type { ConsumerCtx } from '../src/daemon/bus.ts';
import type { GitRunner } from '../src/pipeline/repo.ts';
import { resolvePaths } from '../src/core/paths.ts';

type Fake = { sock: string; got: any[]; server: net.Server; conns: Set<net.Socket>; accepted: number; mode: 'ok' | 'error' | 'silent'; close: () => Promise<void> };

/** A fake herdr socket server: NDJSON in, `{id, result}` or `{id, error}` out, then the connection
 * closes, as herdr 0.9.5 does (one request per connection; checked live 2026-12-09). */
async function fakeHerdr(sock = path.join(shortRuntime(), 'h.sock')): Promise<Fake> {
  const f: Fake = { sock, got: [], server: null as any, conns: new Set(), accepted: 0, mode: 'ok', close: async () => {} };
  f.server = net.createServer((c) => {
    f.accepted++;
    f.conns.add(c);
    c.on('close', () => f.conns.delete(c));
    c.setEncoding('utf8');
    let buf = '';
    c.on('data', (d: string) => {
      buf += d;
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) {
        const msg = JSON.parse(buf.slice(0, i));
        buf = buf.slice(i + 1);
        f.got.push(msg);
        if (f.mode === 'silent') continue;
        c.end(JSON.stringify(f.mode === 'ok' ? { id: msg.id, result: { type: 'ok' } } : { id: msg.id, error: { code: 'pane_not_found', message: `no pane ${msg.params.pane_id}` } }) + '\n');
        return;
      }
    });
  });
  await new Promise<void>((r) => f.server.listen(sock, r));
  f.close = () =>
    new Promise<void>((r) => {
      for (const c of f.conns) c.destroy();
      f.server.close(() => r());
    });
  return f;
}

const TOK: Tokens = { snowy_kind: '◆', snowy_unrev: '●2', snowy_sort: '0001' };

test('the request is pane.report_metadata with source snowy, valid token names and a rising seq', () => {
  const c = new HerdrTokenClient('/nonexistent/h.sock');
  const before = Date.now() * 1000;
  const a = c.request('1', 'w2:p1', TOK);
  const b = c.request('2', 'w2:p1', TOK);
  assert.deepEqual(Object.keys(a).sort(), ['id', 'method', 'params']);
  assert.equal(a.method, 'pane.report_metadata');
  assert.deepEqual({ ...a.params, seq: 0 }, { pane_id: 'w2:p1', source: TOKEN_SOURCE, tokens: TOK, seq: 0 });
  assert.equal(TOKEN_SOURCE, 'snowy');
  // herdr: at most 16 tokens, names ^[A-Za-z0-9_-]{1,32}$, seq a u64 that must rise per source
  assert.ok(TOKEN_NAMES.length <= 16 && TOKEN_NAMES.every((n) => /^[A-Za-z0-9_-]{1,32}$/.test(n)));
  assert.ok(Number.isSafeInteger(a.params.seq) && a.params.seq >= before, 'seq is time-based, so a restarted daemon keeps rising');
  assert.ok(b.params.seq > a.params.seq);
  // same millisecond: +1; the clock going backwards never lowers it
  let t = 1000;
  const s = seqClock(() => t);
  const s1 = s();
  const s2 = s();
  t = 900;
  const s3 = s();
  assert.deepEqual([s1, s2, s3], [1_000_000, 1_000_001, 1_000_002]);
});

test('client: accepted and refused reports, stats, one connection per report', async () => {
  const f = await fakeHerdr();
  const c = new HerdrTokenClient(f.sock, { timeoutMs: 2000 });
  try {
    assert.equal(await c.report('w2:p1', TOK), true);
    assert.equal(await c.report('w2:p3', { snowy_kind: '◇', snowy_unrev: null, snowy_sort: '0002' }), true);
    assert.equal(f.got.length, 2);
    assert.equal(f.accepted, 2, 'one connection per report: herdr 0.9.5 closes after each reply');
    assert.equal(f.got[0].method, 'pane.report_metadata');
    assert.deepEqual(f.got[1].params.tokens, { snowy_kind: '◇', snowy_unrev: null, snowy_sort: '0002' });
    assert.ok(f.got[1].params.seq > f.got[0].params.seq);
    assert.notEqual(f.got[0].id, f.got[1].id);
    f.mode = 'error';
    assert.equal(await c.report('w9:p9', TOK), false);
    assert.equal(c.lastError, 'pane_not_found: no pane w9:p9');
    assert.deepEqual(c.stats, { sent: 3, ok: 2, failed: 1, unavailable: 0 });
  } finally {
    c.close();
    await f.close();
  }
});

test('client: no socket fails soft, retries later; a dropped connection reconnects; no reply times out', async () => {
  const sock = path.join(shortRuntime(), 'h.sock');
  const c = new HerdrTokenClient(sock, { retryMs: 0, timeoutMs: 150 });
  let f: Fake | null = null;
  try {
    assert.equal(await c.report('w2:p1', TOK), false);
    assert.equal(c.stats.unavailable, 1);
    assert.equal(c.lastError, 'no herdr socket');
    f = await fakeHerdr(sock);
    assert.equal(await c.report('w2:p1', TOK), true, 'herdr came up: the next report connects');
    for (const conn of f.conns) conn.destroy();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(await c.report('w2:p1', TOK), true, 'reconnects after herdr dropped the connection');
    f.mode = 'silent';
    assert.equal(await c.report('w2:p1', TOK), false);
    assert.equal(c.lastError, 'no reply');
    // a long retry window: no reconnect attempts while herdr is down
    const quiet = new HerdrTokenClient(path.join(shortRuntime(), 'none.sock'), { retryMs: 60_000 });
    await quiet.report('w1:p1', TOK);
    await quiet.report('w1:p1', TOK);
    assert.deepEqual(quiet.stats, { sent: 0, ok: 0, failed: 0, unavailable: 2 });
  } finally {
    c.close();
    await f?.close();
  }
});

test('TokenSync over the real client: herdr closing each connection is normal; a restarted herdr gets every pane again', async () => {
  let f = await fakeHerdr();
  const c = new HerdrTokenClient(f.sock, { retryMs: 0, timeoutMs: 2000 });
  const ts = new TokenSync(c);
  const want = new Map<string, Tokens>([['w2:p1', TOK]]);
  try {
    assert.equal(await ts.sync(want), 1);
    assert.equal(await ts.sync(want), 0, 'the closed connection is not a restart: nothing is sent again');
    await f.close(); // herdr restarted: a new server on a new socket file, with no tokens
    f = await fakeHerdr(f.sock);
    assert.equal(await ts.sync(want), 1);
    assert.equal(f.got.length, 1);
    assert.deepEqual(f.got[0].params.tokens, TOK);
    assert.equal(await ts.sync(want), 0);
  } finally {
    c.close();
    await f.close();
  }
});

test('herdr answers one request per connection: one sync reaches every pane (regression, 2026-12-09)', async () => {
  const f = await fakeHerdr();
  const c = new HerdrTokenClient(f.sock, { retryMs: 0, timeoutMs: 2000 });
  const ts = new TokenSync(c);
  const want = new Map<string, Tokens>(['w1:p1', 'w1:p2', 'w2:p1', 'w2:p5', 'w3:p1'].map((p) => [p, { ...TOK, snowy_busy: p === 'w2:p5' ? '⋯1' : null }]));
  try {
    assert.equal(await ts.sync(want), 5, 'every pane, not only the first on a shared connection');
    assert.deepEqual(f.got.map((m) => m.params.pane_id).sort(), [...want.keys()].sort());
    assert.deepEqual(c.stats, { sent: 5, ok: 5, failed: 0, unavailable: 0 });
    assert.equal(await ts.sync(want), 0);
    // herdr down, then back on the same socket file: everything is sent again
    await f.close();
    await new Promise((r) => setTimeout(r, 10));
    const g = await fakeHerdr(f.sock);
    try {
      assert.equal(await ts.sync(want), 5);
    } finally {
      await g.close();
    }
  } finally {
    c.close();
  }
});

test('the socket path: HERDR_SOCKET_PATH only in the real home', () => {
  const home = tempDir('home-');
  const paths = resolvePaths({ SNOWY_HOME: home });
  assert.equal(paths.isRealHome, false);
  assert.equal(herdrSocketPath(paths, { HERDR_SOCKET_PATH: '/elsewhere/herdr.sock' }), path.join(home, '.config', 'herdr', 'herdr.sock'));
  const real = { ...paths, isRealHome: true };
  assert.equal(herdrSocketPath(real, { HERDR_SOCKET_PATH: '/elsewhere/herdr.sock' }), '/elsewhere/herdr.sock');
  assert.equal(herdrSocketPath(real, { HERDR_SOCKET_PATH: 'relative.sock' }), path.join(home, '.config', 'herdr', 'herdr.sock'));
});

function recordingSink(fail = new Set<string>()): TokenSink & { calls: [string, Tokens][] } {
  const calls: [string, Tokens][] = [];
  return { calls, report: async (pane, tokens) => (calls.push([pane, tokens]), !fail.has(pane)) };
}

test('TokenSync: only changes are sent, ended panes are cleared, failures are retried', async () => {
  const fail = new Set<string>(['w2:p3']);
  const sink = recordingSink(fail);
  const ts = new TokenSync(sink);
  const want = new Map<string, Tokens>([
    ['w2:p1', TOK],
    ['w2:p3', { snowy_kind: '◇', snowy_unrev: null, snowy_sort: '0002' }],
  ]);
  assert.equal(await ts.sync(want), 1);
  assert.equal(sink.calls.length, 2);
  fail.clear();
  assert.equal(await ts.sync(want), 1, 'the failed pane is sent again, the other is unchanged');
  assert.equal(sink.calls.length, 3);
  assert.equal(await ts.sync(want), 0);
  want.set('w2:p1', { ...TOK, snowy_unrev: '●3' });
  await ts.sync(want);
  assert.deepEqual(sink.calls.at(-1), ['w2:p1', { ...TOK, snowy_unrev: '●3' }]);
  want.delete('w2:p3');
  await ts.sync(want);
  assert.deepEqual(sink.calls.at(-1), ['w2:p3', { snowy_kind: null, snowy_unrev: null, snowy_sort: null, snowy_busy: null }], 'null clears every token');
  const n = sink.calls.length;
  await ts.sync(want);
  assert.equal(sink.calls.length, n, 'cleared once');
});

test('the sessions consumer reports tokens per herdr pane: kind glyph, unreviewed, sort key; clears on end', async () => {
  const home = tempDir('home-');
  const paths = resolvePaths({ SNOWY_HOME: home });
  const git: GitRunner = async () => {
    throw new Error('no git in this test');
  };
  const sink = recordingSink();
  const c = sessionsConsumer({ timers: false, herdr: sink, claudeAgents: null, git });
  const ctx: ConsumerCtx = { paths, now: () => new Date('2026-12-08T12:00:00.000Z'), log: () => {} };
  await c.start!(ctx);
  try {
    const f = new Feed();
    recordFork(paths.stateDir, { agent: 'claude', child: CL_FORK, parent: CL, turn: 1, ts: '2026-12-08T10:00:00.000Z' });
    const feed = async (...xs: Parameters<Feed['ev']>[]): Promise<void> => {
      for (const x of xs) for (const d of await f.ev(...x)) await c.handle(d);
    };
    await feed(
      ['claude', 'SessionStart', { session_id: CL, source: 'startup' }, { term: { herdr_pane: 'w2:p1' } }],
      ['claude', 'UserPromptSubmit', { session_id: CL, prompt: 'x' }],
      ['codex', 'SessionStart', { session_id: CX, source: 'startup' }, { term: { herdr_pane: 'w2:p3' } }],
      ['claude', 'SessionStart', { session_id: CL_FORK, source: 'fork' }, { term: { herdr_pane: 'w2:p4' } }],
      ['claude', 'SessionStart', { session_id: 'no-pane-0000', source: 'startup' }],
    );
    assert.equal(await c.syncTokens(), 3);
    const by = new Map(sink.calls);
    assert.equal(by.get('w2:p1')!.snowy_kind, '◆');
    assert.equal(by.get('w2:p3')!.snowy_kind, '◇');
    assert.equal(by.get('w2:p4')!.snowy_kind, '⑂', 'a fork shows the fork glyph');
    assert.equal(by.get('w2:p1')!.snowy_unrev, null, 'no turn records: nothing to review');
    const sorts = [...by.values()].map((t) => t.snowy_sort!);
    assert.ok(sorts.every((s) => /^\d{4}$/.test(s)) && new Set(sorts).size === 3, 'sort keys follow the tree order');
    assert.ok(Number(by.get('w2:p1')!.snowy_sort) < Number(by.get('w2:p4')!.snowy_sort), 'a fork sorts after its parent');
    assert.equal(await c.syncTokens(), 0, 'nothing changed');
    await feed(['claude', 'SessionEnd', { session_id: CL, reason: 'exit' }]);
    await c.syncTokens();
    assert.deepEqual(sink.calls.at(-1), ['w2:p1', { snowy_kind: null, snowy_unrev: null, snowy_sort: null, snowy_busy: null }]);
  } finally {
    await c.stop!();
  }
});

test('end to end: the consumer with the real client against a fake herdr socket', async () => {
  const f = await fakeHerdr();
  const home = tempDir('home-');
  const paths = resolvePaths({ SNOWY_HOME: home });
  const client = new HerdrTokenClient(f.sock, { timeoutMs: 2000 });
  const c = sessionsConsumer({ timers: false, herdr: client, claudeAgents: null, git: async () => '' });
  await c.start!({ paths, now: () => new Date('2026-12-08T12:00:00.000Z'), log: () => {} });
  try {
    const feed = new Feed();
    for (const d of await feed.ev('claude', 'SessionStart', { session_id: CL, source: 'startup' }, { term: { herdr_pane: 'w2:p1' } })) await c.handle(d);
    assert.equal(await c.syncTokens(), 1);
    assert.equal(f.got.length, 1);
    assert.deepEqual(f.got[0].params, { pane_id: 'w2:p1', source: 'snowy', tokens: { snowy_kind: '◆', snowy_unrev: null, snowy_sort: '0000', snowy_busy: null }, seq: f.got[0].params.seq });
    const h = (c as any).stats();
    assert.equal(h.herdr.socket, f.sock);
    assert.equal(h.herdr.ok, 1);
  } finally {
    await c.stop!();
    await f.close();
  }
});
