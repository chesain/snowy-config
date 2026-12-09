// `snowy turns last --session <id>`: what the Claude "this turn" pane (/snowy:turn) reads.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { turnLast, formatTurnLast } from '../src/turnpane/last.ts';
import { writeRecord } from '../src/turns/record.ts';
import type { TurnRecord } from '../src/turns/record.ts';
import { pipelineHome, startDaemon } from './pipeline-helpers.ts';
import { run } from './helpers.ts';

const S1 = '5f1c2d3e-0000-4a6b-9c8d-00000000aaaa';
const S2 = '5f1c2d3e-0000-4a6b-9c8d-00000000bbbb';

function rec(session: string, turn: number, started: string, extra: Partial<TurnRecord> = {}): TurnRecord {
  return {
    v: 1,
    id: `01JZTEST${session.slice(-4)}${turn}`,
    agent: 'claude',
    session,
    turn,
    repo: { root: '/Users/dev/code/Atlas', worktree: '/Users/dev/code/Atlas', branch: 'main', key: 'a1b2c3d4e5f6' },
    prompt: { summary: 'invented prompt', uuid: null },
    started,
    ended: new Date(Date.parse(started) + 20_000).toISOString(),
    end: 'stop',
    start: 'a'.repeat(40),
    stop: 'b'.repeat(40),
    files: [
      { path: 'src/a.ts', status: 'M', add: 10, del: 3, by: ['agent'] },
      { path: 'img/logo.png', status: 'A', add: 0, del: 0, by: ['bash'], binary: true },
    ],
    subagents: [],
    stats: { files: 2, add: 10, del: 3, tools: 3 },
    flags: [],
    summary: { changed: 'a.ts parses dates', why: 'the report showed UTC', check: 'node --test' },
    reviewed: null,
    level: 'quiet',
    refs: { start: 'refs/snowy/x/1/start', stop: 'refs/snowy/x/1/stop' },
    closed: 'stop',
    timing: { start_ms: 5, stop_ms: 7 },
    acked: null,
    ...extra,
  };
}

test('turnpane 1. off: the turns switch, then the daemon; the newest record of the session is still given', async () => {
  const h = pipelineHome();
  writeRecord(h.paths, rec(S1, 1, '2026-12-09T10:00:00.000Z'));
  writeRecord(h.paths, rec(S1, 2, '2026-12-09T10:05:00.000Z'));
  writeRecord(h.paths, rec(S2, 7, '2026-12-09T10:09:00.000Z'));
  const off = await turnLast(h.paths, S1);
  assert.equal(off.state, 'off');
  assert.match(off.why!, /snowy turns are off \(`snowy switch turns on`\)/);
  assert.equal(off.turn?.turn, 2, "the session's newest, not another session's");
  fs.mkdirSync(path.dirname(h.paths.pipelineConfig), { recursive: true });
  fs.writeFileSync(h.paths.pipelineConfig, JSON.stringify({ consumers: { turns: true } }));
  const down = await turnLast(h.paths, S1);
  assert.equal(down.state, 'off');
  assert.equal(down.daemon, 'stopped');
  assert.match(down.why!, /the snowy daemon is stopped/);
  assert.equal((await turnLast(h.paths, 'no-such-session')).turn, null);
});

test('turnpane 2. on: a running daemon with its turns consumer on', async () => {
  const d = await startDaemon({ config: { consumers: { turns: true } } });
  try {
    writeRecord(d.paths, rec(S1, 3, '2026-12-09T11:00:00.000Z', { reviewed: { at: '2026-12-09T11:30:00.000Z' } }));
    const t = await turnLast(d.paths, S1);
    assert.equal(t.state, 'on', t.why ?? '');
    assert.equal(t.daemon, 'running');
    assert.equal(t.turn?.turn, 3);
    // the CLI, as the pane runs it
    const r = await run(d.home, ['turns', 'last', '--session', S1, '--json'], { env: d.env });
    assert.equal(r.code, 0, r.err);
    const j = JSON.parse(r.out);
    assert.deepEqual([j.v, j.state, j.session, j.turn.turn, j.turn.files.length], [1, 'on', S1, 3, 2]);
    const text = await run(d.home, ['turns', 'last', '--session', S1], { env: d.env });
    assert.match(text.out, /^turn 3 of claude 5f1c2d3e · ended \S+ · 2 files \+10 -3 · reviewed$/m);
    assert.match(text.out, /^ {2}M {2}src\/a\.ts {2}\+10 -3$/m);
    assert.match(text.out, /^ {2}A {2}img\/logo\.png {2}binary$/m);
    assert.match(text.out, /^Changed: a\.ts parses dates$/m);
    assert.doesNotMatch(text.out, /invented prompt/);
  } finally {
    await d.stop();
  }
});

test('turnpane 3. text without a record, and usage', async () => {
  const lines = formatTurnLast({ v: 1, state: 'off', why: 'snowy turns are off', daemon: 'stopped', session: S2, turn: null });
  assert.deepEqual(lines, ['off: snowy turns are off', 'no turn of session 5f1c2d3e changed files yet']);
  const home = pipelineHome().home;
  assert.equal((await run(home, ['turns', 'last'])).code, 2);
  assert.equal((await run(home, ['turns', 'last', 'extra', '--session', S1])).code, 2);
  assert.equal((await run(home, ['turns', 'last', '--session', S1, '--all'])).code, 2);
});
