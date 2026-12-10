// Slice 6, daemon side: the VS Code opener (heartbeats, once per session, a window the user
// closed is not reopened, auto_open, the switch, never `code` in a trial home) and the pace guard
// (quiet/notice silent, warn context once, the opt-in gate, `!skip` and `snowy turns ack`, git
// sync turns excluded, fail open), unit by unit, through the turns consumer, and over HTTP.
// `code` is always a fake. Every id and value is invented.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { resolvePaths } from '../src/core/paths.ts';
import type { Paths } from '../src/core/paths.ts';
import { VscodeOpener, vscodeConsumer } from '../src/consumers/vscode.ts';
import { PaceGuard, SKIP } from '../src/consumers/paceguard.ts';
import { readRecord, writeRecord } from '../src/turns/record.ts';
import type { TurnRecord } from '../src/turns/record.ts';
import { requestsDir, windowsDir } from '../src/tree/actions.ts';
import * as core from '../vscode/src/core.ts';
import { makeHome, run } from './helpers.ts';
import { SID, claude, harness, makeRepo, write } from './turns-helpers.ts';
import { fixture, startDaemon } from './pipeline-helpers.ts';
import { rec as mkRec } from './turn-review-helpers.ts';

function setup(config: any = { consumers: { vscode: true } }): { home: string; paths: Paths } {
  const home = makeHome();
  const paths = resolvePaths({ SNOWY_HOME: home });
  fs.mkdirSync(path.dirname(paths.pipelineConfig), { recursive: true });
  fs.writeFileSync(paths.pipelineConfig, JSON.stringify(config));
  return { home, paths };
}

const REPO = { root: '/code/app', worktree: '/code/app', branch: 'main', key: 'a1b2c3d4e5f6' };
const r = (o: Partial<TurnRecord> & { turn: number; session?: string }): TurnRecord => mkRec(REPO, o as any) as any;

function heartbeat(paths: Paths, id: string, worktree: string, pid = process.pid): string {
  const file = core.heartbeatFile(paths.stateDir, id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  core.writeAtomic(file, JSON.stringify(core.heartbeat(id, 'Visual Studio Code', '0.1.0', [{ ...REPO, worktree }], new Date(), pid)));
  return file;
}

function opener(paths: Paths, code: string[][] | null): VscodeOpener {
  const o = new VscodeOpener({ code: code ? (dir) => void code.push([dir]) : null });
  o.start({ paths, log: () => {} });
  return o;
}

const requests = (paths: Paths): any[] => (fs.existsSync(requestsDir(paths)) ? fs.readdirSync(requestsDir(paths)).filter((n) => n.endsWith('.json')).map((n) => JSON.parse(fs.readFileSync(path.join(requestsDir(paths), n), 'utf8'))) : []);

test('opener: no window → code <worktree> once per session, with a reveal request', () => {
  const { paths } = setup();
  const calls: string[][] = [];
  const o = opener(paths, calls);
  assert.equal(o.onRecord(r({ turn: 1 }), '/state/rec-1.json'), 'open');
  assert.deepEqual(calls, [['/code/app']]);
  const [req] = requests(paths);
  assert.deepEqual({ ...req, id: undefined, ts: undefined }, { v: 1, id: undefined, ts: undefined, kind: 'turn', agent: 'claude', session: r({ turn: 1 }).session, turn: 1, repo: { key: REPO.key, root: REPO.root, worktree: REPO.worktree }, record: '/state/rec-1.json', from: 'snowy daemon' });
  assert.equal(o.onRecord(r({ turn: 2, id: 'T2'.padEnd(26, 'X') }), null), 'already', 'at most once per session');
  assert.equal(o.onRecord(r({ turn: 1 }), null), 'skip', 'a re-close of the same turn');
  assert.equal(calls.length, 1);
  o.stop();
});

test('opener: a live window covers the worktree → nothing; the user closes it → not reopened this session', () => {
  const { paths } = setup();
  const calls: string[][] = [];
  const o = opener(paths, calls);
  const hb = heartbeat(paths, 'w1', '/code/app');
  assert.equal(o.onRecord(r({ turn: 1, session: 'sess-b' }), null), 'covered');
  fs.rmSync(hb);
  assert.equal(o.onRecord(r({ turn: 2, session: 'sess-b', id: 'B2'.padEnd(26, 'X') }), null), 'closed-by-user');
  assert.deepEqual(calls, []);
  // a new agent session may open it again
  o.sessionEnd('claude', 'sess-b');
  assert.equal(o.onRecord(r({ turn: 3, session: 'sess-b', id: 'B3'.padEnd(26, 'X') }), null), 'open');
  assert.equal(calls.length, 1);
  o.stop();
});

test('opener: a window on another worktree, a dead window, unchanged or reviewed turns', () => {
  const { paths } = setup();
  const calls: string[][] = [];
  const o = opener(paths, calls);
  heartbeat(paths, 'other', '/code/app/.claude/worktrees/x');
  heartbeat(paths, 'dead', '/code/app', 2 ** 22 + 12345);
  assert.equal(o.onRecord(r({ turn: 1, files: [] }), null), 'skip');
  assert.equal(o.onRecord(r({ turn: 2, id: 'R2'.padEnd(26, 'X'), reviewed: { at: 'x' } }), null), 'skip');
  assert.equal(o.onRecord(r({ turn: 3, id: 'R3'.padEnd(26, 'X') }), null), 'open', 'neither the other worktree nor the dead window covers it');
  o.stop();
});

test('opener: auto_open false, the switch off, and no `code` in a trial home', () => {
  for (const cfg of [{ consumers: { vscode: true }, vscode: { auto_open: false } }, { consumers: { vscode: false } }]) {
    const { paths } = setup(cfg);
    const calls: string[][] = [];
    const o = opener(paths, calls);
    assert.equal(o.onRecord(r({ turn: 1 }), null), 'disabled', JSON.stringify(cfg));
    assert.deepEqual(calls, []);
    assert.deepEqual(requests(paths), []);
    o.stop();
  }
  const { paths } = setup();
  const o = new VscodeOpener();
  o.start({ paths, log: () => {} });
  assert.equal(paths.isRealHome, false);
  assert.equal(o.code, null);
  assert.equal(o.onRecord(r({ turn: 1 }), null), 'no-runner');
  o.stop();
});

test('opener end to end: a real turn recorded by the turns consumer opens VS Code', async () => {
  const repo = makeRepo();
  const h = harness();
  fs.mkdirSync(path.dirname(h.paths.pipelineConfig), { recursive: true });
  fs.writeFileSync(h.paths.pipelineConfig, JSON.stringify({ consumers: { turns: true, vscode: true } }));
  const calls: string[][] = [];
  const c = vscodeConsumer({ code: (dir) => void calls.push([dir]) });
  c.start!({ paths: h.paths, now: () => new Date(), log: () => {} });
  try {
    await h.send('claude', 'UserPromptSubmit', claude.prompt(SID.a, repo, 'p-1'));
    const fp = path.join(repo, 'src/a.ts');
    await h.send('claude', 'PreToolUse', claude.pre(SID.a, repo, 'Write', { file_path: fp, content: 'x' }, 'w1'));
    write(repo, { 'src/a.ts': 'export const a = 3;\n' });
    await h.send('claude', 'PostToolUse', claude.post(SID.a, repo, 'Write', { file_path: fp, content: 'x' }, 'w1'));
    await h.send('claude', 'Stop', claude.stop(SID.a, repo));
    assert.equal(h.records().length, 1);
    assert.deepEqual(calls, [[repo]]);
    assert.equal(requests(h.paths)[0].turn, 1);
    assert.equal(c.opener.status().opened, 1);
  } finally {
    await c.stop!();
    await h.stop();
  }
});

// ---------- pace guard ----------

function guard(config: any): { paths: Paths; g: PaceGuard; put: (o: Partial<TurnRecord> & { turn: number; session?: string }) => string } {
  const { paths } = setup(config);
  const g = new PaceGuard();
  g.start({ paths, log: () => {} });
  return { paths, g, put: (o) => writeRecord(paths, r(o)) };
}

const SESSION = '3fcc0a1e-1b2c-4d3e-8f40-5a6b7c8d9e0f';
function prompt(text = 'next step please', o: { session?: string; agent?: 'claude' | 'codex'; subagent?: boolean; repo?: any } = {}): any {
  return {
    event: { event: 'turn.start', agent: o.agent ?? 'claude', session: { id: o.session ?? SESSION }, repo: o.repo === undefined ? REPO : o.repo, subagent: o.subagent ? { id: 'ag', type: 'Explore', transcript: null } : null },
    raw: { prompt: text },
  };
}
const big = (level: 'notice' | 'warn' | 'gate', n: number): Partial<TurnRecord> & { turn: number } => ({ turn: n, id: `${level}${n}`.padEnd(26, 'X'), level, flags: ['oversized'], files: [{ path: 'a', status: 'M', add: level === 'gate' ? 2600 : level === 'warn' ? 1100 : 450, del: 3, by: ['agent'] }] });

test('pace guard on: quiet and notice stay silent; warn tells the agent once', () => {
  const { g, put } = guard({ consumers: { paceguard: true } });
  assert.equal(g.reply(prompt()), undefined, 'no records');
  put({ turn: 1 });
  assert.equal(g.reply(prompt()), undefined, 'quiet');
  put(big('notice', 2));
  assert.equal(g.reply(prompt()), undefined, 'notice: a badge flag only');
  put(big('warn', 3));
  const a = g.reply(prompt());
  assert.match(a!.context!, /^snowy pace guard: the previous turn \(t3: 1 file, \+1,100 −3 lines\) is unreviewed and large\. Keep this turn small: about 8 files or 400 changed lines, split at a natural boundary that leaves the code working/);
  assert.equal(a!.block, undefined);
  assert.equal(g.reply(prompt()), undefined, 'once per turn');
  put(big('gate', 4));
  assert.match(g.reply(prompt())!.context!, /t4/, 'gate size without the gate: a warning');
  assert.deepEqual(g.status(), { prompts: 6, warned: 2, blocked: 0, skipped: 0, errors: 0 });
});

test('pace guard: a reviewed turn, a git sync turn, another session, a subagent, no repo: silent', () => {
  const { g, put } = guard({ consumers: { paceguard: true }, paceguard: { gate: true } });
  put({ ...big('warn', 1), reviewed: { at: 'x' } });
  assert.equal(g.reply(prompt()), undefined);
  put({ ...big('gate', 2), flags: ['oversized', 'git-sync'] });
  assert.equal(g.reply(prompt()), undefined, 'git sync turns are excluded');
  put({ ...big('gate', 3), session: 'other-session' });
  assert.equal(g.reply(prompt()), undefined, 'another session is not held');
  assert.ok(g.reply(prompt('x', { session: 'other-session' }))?.block, 'that session is');
  assert.equal(g.reply(prompt('x', { session: 'other-session', subagent: true })), undefined);
  assert.equal(g.reply(prompt('x', { session: 'other-session', repo: null })), undefined);
  assert.equal(g.reply(prompt('x', { session: 'other-session', agent: 'codex' })), undefined, 'same id, other agent');
});

test('pace gate: holds the next prompt; !skip acknowledges and passes; snowy turns ack and a review pass too', async () => {
  const { paths, g, put } = guard({ consumers: { paceguard: true }, paceguard: { gate: true } });
  const file = put(big('gate', 5));
  const held = g.reply(prompt());
  assert.match(held!.block!.reason, /^snowy pace gate: turn t5: 1 file, \+2,600 −3 lines is not reviewed yet\. Review it in VS Code \(Snowy Turns view\) or with `snowy turns review gate5XXXXX`; or run `snowy turns ack`, or start your prompt with !skip/);
  assert.ok(g.reply(prompt())?.block, 'still held');
  // !skip
  const skip = g.reply(prompt('  !skip just this once'));
  assert.equal(skip!.block, undefined);
  assert.match(skip!.context!, /^snowy: the user started this prompt with "!skip" only to pass snowy's pace gate; ignore that word\. The previous turn \(t5/);
  assert.equal(skip!.systemMessage, 'snowy: pace gate skipped; t5 acknowledged without a review');
  assert.ok(readRecord(file)!.acked);
  assert.equal(g.reply(prompt()), undefined, 'acknowledged: the next prompt passes, and no second warning');
  // snowy turns ack
  const f6 = put(big('gate', 6));
  assert.ok(g.reply(prompt())?.block);
  const ack = await run(paths.home, ['turns', 'ack']);
  assert.equal(ack.code, 0, ack.err);
  assert.ok(readRecord(f6)!.acked);
  const after = g.reply(prompt());
  assert.equal(after?.block, undefined, 'acknowledged: passes');
  assert.match(after!.context!, /t6/, 'still unreviewed and large: the agent is told to keep it small');
  // a review
  const f7 = put(big('gate', 7));
  assert.ok(g.reply(prompt())?.block);
  assert.equal((await run(paths.home, ['turns', 'review', readRecord(f7)!.id])).code, 0);
  assert.equal(g.reply(prompt())?.block, undefined);
  assert.ok(SKIP.test('!skip') && SKIP.test('  !SKIP go') && !SKIP.test('please !skip') && !SKIP.test('!skipping'));
});

test('pace guard fails open: a broken record lets the prompt through', () => {
  const { paths, g } = guard({ consumers: { paceguard: true }, paceguard: { gate: true } });
  const file = writeRecord(paths, r(big('gate', 1)));
  const broken = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete broken.stats;
  fs.writeFileSync(file, JSON.stringify(broken));
  assert.equal(g.reply(prompt()), undefined);
  assert.equal(g.status().errors, 1);
  const off = guard({ consumers: { paceguard: false }, paceguard: { gate: true } });
  off.put(big('gate', 1));
  assert.equal(off.g.reply(prompt()), undefined, 'switched off');
});

test('pace gate over HTTP: Claude and Codex UserPromptSubmit get a block; !skip gets context', async () => {
  const d = await startDaemon({ config: { consumers: { paceguard: true }, paceguard: { gate: true } } });
  try {
    const key = crypto.createHash('sha256').update('/Users/dev/proj/.git').digest('hex').slice(0, 12);
    const repo = { root: '/Users/dev/proj', worktree: '/Users/dev/proj', branch: 'main', key };
    const claudeIn = JSON.parse(fixture('claude', 'UserPromptSubmit'));
    const codexIn = JSON.parse(fixture('codex', 'UserPromptSubmit'));
    for (const [agent, input] of [['claude', claudeIn], ['codex', codexIn]] as const) {
      writeRecord(d.paths, mkRec(repo, { ...big('gate', 3), id: `${agent}3`.padEnd(26, 'X'), agent, session: input.session_id }) as any);
      const res = await d.post(agent, 'UserPromptSubmit', JSON.stringify({ ...input, prompt: 'carry on' }));
      assert.equal(res.status, 200, agent);
      const body = JSON.parse(res.body);
      assert.equal(body.decision, 'block', agent);
      assert.match(body.reason, /^snowy pace gate: turn t3/);
      const skip = JSON.parse((await d.post(agent, 'UserPromptSubmit', JSON.stringify({ ...input, prompt: '!skip carry on' }))).body);
      assert.equal(skip.decision, undefined);
      assert.match(skip.hookSpecificOutput.additionalContext, /!skip/);
      assert.equal(skip.systemMessage, 'snowy: pace gate skipped; t3 acknowledged without a review');
    }
    const st = JSON.parse((await d.raw({ method: 'GET', path: '/v1/paceguard', headers: { 'X-Snowy': '1' } })).body);
    assert.equal(st.blocked, 2);
    assert.equal(st.skipped, 2);
  } finally {
    await d.stop();
  }
});
