// Slice 8: the sessions consumer. Graph building from event streams for both agents (sessions,
// subagents, a Codex fork, a snowy-launched Claude fork, the transcript fallback, statuses,
// needs-input, ended), terminal binding, persistence across a daemon restart, backfill parsers,
// git enrichment, turn records and the /v1/tree routes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { tempDir } from './helpers.ts';
import { startDaemon } from './pipeline-helpers.ts';
import { CL, CL_FORK, CL_FORK2, CX, CX_FORK, CX_SUB, Feed, ROOT_REPO, WT, WT2, writeForkTranscript, writeRollout } from './tree-helpers.ts';
import { SessionGraph, claudeAgentStatus, cleanTitle } from '../src/consumers/sessions-graph.ts';
import { codexBackfill, forkArgv, parseClaudeAgents, readClaudeFork, readClaudeSubagents, readCodexMeta, readSpawned, recordFork } from '../src/consumers/sessions-backfill.ts';
import { countStatus, sessionsConsumer } from '../src/consumers/sessions.ts';
import { TurnReader, parseTurnRecord } from '../src/tree/turns.ts';
import { enrich, loadState, nest, sessionsDir, snapshotFromState, treeOrder } from '../src/tree/state.ts';
import { rolledStatus } from '../src/tree/model.ts';
import { sockRequest } from '../src/daemon/control.ts';
import { socketPath } from '../src/daemon/config.ts';
import type { ConsumerCtx } from '../src/daemon/bus.ts';
import type { GitRunner } from '../src/pipeline/repo.ts';
import { resolvePaths } from '../src/core/paths.ts';
import { newView, plainText, render } from '../src/tree/render.ts';
import crypto from 'node:crypto';

const graphWith = (stateDir?: string): SessionGraph =>
  new SessionGraph({ codexMeta: (t) => readCodexMeta(t), claudeFork: (t, v) => readClaudeFork(t, v), ...(stateDir ? { spawned: readSpawned(stateDir) } : {}) });

async function play(g: SessionGraph, list: Promise<any[]>[]): Promise<void> {
  for (const p of list) for (const d of await p) g.apply(d);
}

test('claude: session, turns, subagents, permission, needs-input, failure and end', async () => {
  const f = new Feed();
  const g = graphWith();
  const s = (): any => g.sessions.get(`claude:${CL}`);
  for (const d of await f.ev('claude', 'SessionStart', { session_id: CL, source: 'startup', model: 'opus', session_title: 'wire\tthe Stop hook' }, { term: { herdr_pane: 'w2:p1', tty: '/dev/ttys004' } })) g.apply(d);
  assert.equal(s().status, 'idle');
  assert.equal(s().title, 'wire the Stop hook');
  assert.deepEqual(s().terminal, { herdr_pane: 'w2:p1', tmux_pane: null, tty: '/dev/ttys004' });
  assert.equal(s().repo.worktree, WT);
  assert.equal(s().model, 'opus');
  await play(g, [f.ev('claude', 'UserPromptSubmit', { session_id: CL, prompt: 'x' })]);
  assert.equal(s().status, 'working');
  assert.equal(s().turns, 1);
  await play(g, [f.ev('claude', 'SubagentStart', { session_id: CL, agent_id: 'ab12', agent_type: 'Explore' }), f.ev('claude', 'PreToolUse', { session_id: CL, agent_id: 'ab12', agent_type: 'Explore', tool_name: 'Read', tool_input: { file_path: 'a' } })]);
  assert.deepEqual(s().subagents.map((a: any) => [a.id, a.type, a.status, a.parent_turn]), [['ab12', 'Explore', 'running', 1]]);
  await play(g, [f.ev('claude', 'PermissionRequest', { session_id: CL, tool_name: 'Bash', tool_input: { command: 'x' } })]);
  assert.equal(s().status, 'needs_input');
  assert.equal(s().waiting, 'permission');
  await play(g, [f.ev('claude', 'PostToolUse', { session_id: CL, tool_name: 'Bash', tool_input: {}, tool_response: {} })]);
  assert.equal(s().status, 'working', 'the permission was granted: the tool ran');
  await play(g, [f.ev('claude', 'Notification', { session_id: CL, notification_type: 'permission_prompt', message: 'm' })]);
  assert.equal(s().status, 'needs_input');
  await play(g, [f.ev('claude', 'SubagentStop', { session_id: CL, agent_id: 'ab12', agent_type: 'Explore', agent_transcript_path: '/t/a.jsonl' }), f.ev('claude', 'Stop', { session_id: CL })]);
  assert.equal(s().status, 'done');
  assert.equal(s().subagents[0].status, 'done');
  await play(g, [f.ev('claude', 'Notification', { session_id: CL, notification_type: 'idle_prompt', message: 'm' })]);
  assert.equal(s().status, 'done', 'an idle prompt after the turn keeps done (unseen)');
  assert.equal(g.markSeen(`claude:${CL}`), true);
  assert.equal(s().status, 'idle');
  await play(g, [f.ev('claude', 'UserPromptSubmit', { session_id: CL, prompt: 'y' }), f.ev('claude', 'StopFailure', { session_id: CL, error: 'rate_limit' })]);
  assert.equal(s().status, 'error');
  assert.equal(s().turns, 2);
  // a prompt without a Stop in between: the normalizer derives turn.interrupt, then the new turn runs
  await play(g, [f.ev('claude', 'UserPromptSubmit', { session_id: CL, prompt: 'z' }), f.ev('claude', 'UserPromptSubmit', { session_id: CL, prompt: 'w' })]);
  assert.equal(s().status, 'working');
  assert.equal(s().turns, 4);
  await play(g, [f.ev('claude', 'SubagentStart', { session_id: CL, agent_id: 'cd34', agent_type: 'test-runner' })]);
  assert.equal(rolledStatus(s()), 'working');
  await play(g, [f.ev('claude', 'SessionEnd', { session_id: CL, reason: 'exit' })]);
  assert.equal(s().status, 'ended');
  assert.ok(s().subagents.every((a: any) => a.status === 'done'), 'ending a session ends its subagents');
});

test('codex: a fork from session_meta, subagents by hook and by thread, permission, interrupt', async () => {
  const dir = tempDir('codex-');
  const f = new Feed();
  const g = graphWith();
  const parentRollout = writeRollout(dir, CX, {});
  const forkRollout = writeRollout(dir, CX_FORK, { forked_from_id: CX });
  const subRollout = writeRollout(dir, CX_SUB, { source: { subagent: { thread_spawn: { parent_thread_id: CX, depth: 1, agent_path: '/x', agent_nickname: 'n', agent_role: 'worker' } } }, forked_from_id: CX, thread_source: 'subagent' });
  await play(g, [f.ev('codex', 'SessionStart', { session_id: CX, transcript_path: parentRollout, source: 'startup', model: 'gpt-x' }, { term: { tmux_pane: '%3' } }), f.ev('codex', 'UserPromptSubmit', { session_id: CX, turn_id: 't-1', prompt: 'p' })]);
  const p = (): any => g.sessions.get(`codex:${CX}`);
  assert.equal(p().status, 'working');
  assert.equal(p().terminal.tmux_pane, '%3');
  assert.equal(p().forked_from, null);
  // a fork: its rollout says forked_from_id
  await play(g, [f.ev('codex', 'SessionStart', { session_id: CX_FORK, transcript_path: forkRollout, source: 'startup' })]);
  assert.deepEqual(g.sessions.get(`codex:${CX_FORK}`)!.forked_from, { session: `codex:${CX}`, turn: null, message: null, via: 'codex' });
  // a subagent through Codex's Subagent* hooks (session_id = the parent)
  await play(g, [f.ev('codex', 'SubagentStart', { session_id: CX, turn_id: 't-1', agent_id: 'sub-1', agent_type: 'worker' })]);
  assert.deepEqual(p().subagents.map((a: any) => [a.id, a.status]), [['sub-1', 'running']]);
  await play(g, [f.ev('codex', 'SubagentStop', { session_id: CX, turn_id: 't-1', agent_id: 'sub-1', agent_type: 'worker' })]);
  assert.equal(p().subagents[0].status, 'done');
  // a subagent thread that shows up as its own session: attached to the parent instead
  await play(g, [f.ev('codex', 'SessionStart', { session_id: CX_SUB, transcript_path: subRollout, source: 'startup' })]);
  assert.equal(g.sessions.has(`codex:${CX_SUB}`), false);
  const sub = p().subagents.find((a: any) => a.id === CX_SUB);
  assert.deepEqual([sub.type, sub.status, sub.depth], ['worker', 'running', 1]);
  await play(g, [f.ev('codex', 'Stop', { session_id: CX_SUB, turn_id: 'u-1' })]);
  assert.equal(p().subagents.find((a: any) => a.id === CX_SUB).status, 'done');
  // permission and interrupt
  await play(g, [f.ev('codex', 'PermissionRequest', { session_id: CX, turn_id: 't-1', tool_name: 'shell', tool_input: {} })]);
  assert.equal(p().status, 'needs_input');
  await play(g, [f.ev('codex', 'Interrupt', { session_id: CX, turn_id: 't-1' })]);
  assert.equal(p().status, 'idle');
  // the fork nests under its parent in the view
  const t = g.snapshot(new Date());
  const band = nest(t).repos[0].branches[0];
  assert.deepEqual(band.sessions.map((v) => [v.s.key, v.forks.map((x) => x.s.key)]), [[`codex:${CX}`, [`codex:${CX_FORK}`]]]);
});

test('claude forks: one snowy launched (recorded at spawn) and the transcript fallback (version-gated)', async () => {
  const state = tempDir('state-');
  const f = new Feed();
  const g = graphWith(state);
  await play(g, [f.ev('claude', 'SessionStart', { session_id: CL, source: 'startup' }), f.ev('claude', 'UserPromptSubmit', { session_id: CL, prompt: 'p' })]);
  // snowy launches `claude --resume CL --fork-session --session-id CL_FORK` and records it first
  assert.deepEqual(forkArgv('claude', CL, CL_FORK), ['claude', '--resume', CL, '--fork-session', '--session-id', CL_FORK]);
  recordFork(state, { agent: 'claude', child: CL_FORK, parent: CL, turn: 1, ts: '2026-12-08T10:00:00.000Z' });
  await play(g, [f.ev('claude', 'SessionStart', { session_id: CL_FORK, source: 'fork' })]);
  assert.deepEqual(g.sessions.get(`claude:${CL_FORK}`)!.forked_from, { session: `claude:${CL}`, turn: 1, message: null, via: 'snowy' });
  // a fork snowy did not launch: SessionStart source=fork marks it; the transcript names the parent
  const tr = path.join(state, 'projects', 'p', `${CL_FORK2}.jsonl`);
  writeForkTranscript(tr, CL, CL_FORK2);
  await play(g, [f.ev('claude', 'SessionStart', { session_id: CL_FORK2, source: 'fork', transcript_path: tr })]);
  const fk = (): any => g.sessions.get(`claude:${CL_FORK2}`);
  assert.equal(fk().forked_from.via, 'transcript');
  assert.equal(fk().forked_from.session, `claude:${CL}`);
  assert.equal(fk().forked_from.message, 'bbbbbbbb-0000-4000-8000-000000000002', 'the fork point is the last copied message');
  // version gate: an unknown major version is not read
  assert.equal(readClaudeFork(tr, '3.0.0'), null);
  assert.deepEqual(readClaudeFork(tr, '2.1.326'), { session: CL, message: 'bbbbbbbb-0000-4000-8000-000000000002' });
  // a normal transcript has no forkedFrom
  const plain = path.join(state, 'plain.jsonl');
  fs.writeFileSync(plain, JSON.stringify({ type: 'user', sessionId: CL }) + '\n');
  assert.equal(readClaudeFork(plain, '2.1.339'), null);
  // Claude 2.1.341 writes no forkedFrom: copied lines get the fork's sessionId but keep the
  // session_id (a reply also requestSessionId) of the session that wrote them
  const GP = 'cccccccc-0000-4000-8000-00000000000a';
  const u = (n: number): string => `dddddddd-0000-4000-8000-00000000000${n}`;
  const layout341 = (file: string, child: string, sources: (string | null)[]): void =>
    fs.writeFileSync(file, [{ type: 'ai-title', sessionId: child }, ...sources.map((s, i) => ({ type: i % 2 ? 'assistant' : 'attachment', sessionId: child, uuid: u(i), ...(s ? { session_id: s } : {}), ...(s && i % 2 ? { requestSessionId: s } : {}) }))].map((o) => JSON.stringify(o)).join('\n') + '\n');
  const t341 = path.join(state, 'fork-341.jsonl');
  layout341(t341, CL_FORK2, [CL, null, CL, CL, CL_FORK2, CL_FORK2]);
  assert.deepEqual(readClaudeFork(t341, '2.1.341'), { session: CL, message: u(3) }, 'the parent and fork point from the last copied line');
  // a fork of a fork names its direct parent: the copied lines end with the parent's own
  layout341(t341, CL_FORK2, [GP, GP, CL, CL, CL_FORK2]);
  assert.deepEqual(readClaudeFork(t341, '2.1.341'), { session: CL, message: u(3) });
  // a plain 2.1.341 transcript: every session_id is its own, so no parent
  layout341(t341, CL, [CL, CL, CL]);
  assert.equal(readClaudeFork(t341, '2.1.341'), null);
  // both forks nest under the parent, with a dotted connector in the tree
  const band = nest(g.snapshot(new Date())).repos[0].branches[0];
  assert.deepEqual(band.sessions[0].forks.map((x) => x.s.id).sort(), [CL_FORK, CL_FORK2].sort());
});

test('backfill parsers: claude agents --json, Codex index and session_meta, subagent meta', () => {
  const json = JSON.stringify([
    { pid: 1, cwd: WT, kind: 'interactive', startedAt: 1796382000000, sessionId: CL, name: 'wire Stop hook', status: 'busy' },
    { pid: 2, cwd: WT, kind: 'interactive', startedAt: 1796382000000, sessionId: CL_FORK, name: 'x', status: 'waiting', waitingFor: 'permission prompt' },
    { id: 'abcd1234', cwd: WT2, kind: 'background', startedAt: 1796382000000, sessionId: CL_FORK2, name: 'bg', state: 'failed' },
    { id: 'abcd9999', cwd: WT2, kind: 'background', startedAt: 1796382000000, state: 'working' },
    { cwd: 'relative', kind: 'interactive', startedAt: 1, sessionId: '00000000-0000-4000-8000-000000000009' },
  ]);
  const list = parseClaudeAgents(json);
  assert.deepEqual(list.map((e) => [e.id, e.status, e.background]), [[CL, 'working', false], [CL_FORK, 'needs_input', false], [CL_FORK2, 'error', true]]);
  assert.equal(list[0].title, 'wire Stop hook');
  assert.equal(list[0].started, new Date(1796382000000).toISOString());
  assert.throws(() => parseClaudeAgents('{}'), /JSON array/);
  for (const [e, want] of [[{ kind: 'background', state: 'blocked' }, 'needs_input'], [{ kind: 'background', state: 'done' }, 'done'], [{ kind: 'background', state: 'stopped' }, 'ended'], [{ kind: 'interactive', status: 'idle' }, 'idle'], [{ kind: 'interactive' }, 'idle']] as const) assert.equal(claudeAgentStatus(e), want);

  const codex = tempDir('codexhome-');
  const sessions = path.join(codex, 'sessions');
  writeRollout(sessions, CX, { cwd: WT });
  writeRollout(sessions, CX_FORK, { cwd: WT, forked_from_id: CX });
  writeRollout(sessions, CX_SUB, { source: { subagent: { thread_spawn: { parent_thread_id: CX, depth: 1, agent_role: 'explorer' } } } });
  const idx = [
    { id: CX, thread_name: 'old name', updated_at: '2026-12-08T09:00:00.000000Z' },
    { id: CX, thread_name: 'review the parser', updated_at: '2026-12-08T10:00:00.000000Z' },
    { id: CX_FORK, thread_name: 'fork', updated_at: '2026-12-08T10:00:00.000000Z' },
    { id: CX_SUB, thread_name: 'sub', updated_at: '2026-12-08T10:00:00.000000Z' },
    { id: '019a0b1c-0000-7d2e-8f3a-00000000dead', thread_name: 'stale', updated_at: '2026-11-01T10:00:00.000000Z' },
  ];
  fs.writeFileSync(path.join(codex, 'session_index.jsonl'), idx.map((x) => JSON.stringify(x)).join('\n') + '\nnot json\n');
  const now = new Date('2026-12-08T12:00:00.000Z');
  const cx = codexBackfill(codex, now, now.getTime() - 12 * 3600_000);
  assert.deepEqual(cx.sessions.map((s) => [s.id, s.title, s.forked_from?.session ?? null]), [[CX, 'review the parser', null], [CX_FORK, 'fork', `codex:${CX}`]]);
  assert.deepEqual(cx.subagents, [{ parent: CX, id: CX_SUB, role: 'explorer', depth: 1 }]);

  const tr = path.join(tempDir('cl-'), `${CL}.jsonl`);
  fs.writeFileSync(tr, '');
  const sub = path.join(tr.replace(/\.jsonl$/, ''), 'subagents');
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(path.join(sub, 'agent-a1b2c3d4e5f6a7b8c.meta.json'), JSON.stringify({ agentType: 'Explore', description: '<synthetic>', spawnDepth: 1, isFork: false, finished: true }));
  fs.writeFileSync(path.join(sub, 'agent-a1b2c3d4e5f6a7b8d.meta.json'), JSON.stringify({ agentType: 'general-purpose', spawnDepth: 1, finished: false }));
  fs.writeFileSync(path.join(sub, 'agent-a1b2c3d4e5f6a7b8d.jsonl'), '');
  assert.deepEqual(readClaudeSubagents(tr).sort((a, b) => a.id.localeCompare(b.id)), [
    { id: 'a1b2c3d4e5f6a7b8c', type: 'Explore', finished: true, depth: 1, isFork: false },
    { id: 'a1b2c3d4e5f6a7b8d', type: 'general-purpose', finished: false, depth: 1, isFork: false },
  ]);
  assert.equal(cleanTitle('a‮b\nc'), 'a b c');
  assert.equal(cleanTitle('x'.repeat(100))!.length, 80);
});

test('backfill on start: claude roster and Codex index fill the graph; a session the roster dropped ends', async () => {
  const d = await startDaemon({ builtins: false, consumers: [], config: { consumers: { sessions: true } } });
  await d.stop();
  const paths = d.paths;
  const codexDir = paths.codexDir;
  writeRollout(path.join(codexDir, 'sessions'), CX, { cwd: WT });
  fs.writeFileSync(path.join(codexDir, 'session_index.jsonl'), JSON.stringify({ id: CX, thread_name: 'from codex', updated_at: '2026-12-08T11:00:00.000000Z' }) + '\n');
  // the personal Codex home (codexp) keeps its own index and rollouts, with the same layout
  writeRollout(path.join(paths.codexPersonalDir, 'sessions'), CX_FORK, { cwd: WT });
  fs.writeFileSync(path.join(paths.codexPersonalDir, 'session_index.jsonl'), JSON.stringify({ id: CX_FORK, thread_name: 'from codexp', updated_at: '2026-12-08T11:00:00.000000Z' }) + '\n');
  // a persisted Claude session the roster no longer lists
  fs.mkdirSync(sessionsDir(paths.stateDir), { recursive: true });
  const gone = { key: `claude:${CL_FORK2}`, agent: 'claude', id: CL_FORK2, title: null, status: 'idle', waiting: null, model: null, cwd: WT, started: '2026-12-08T09:00:00.000Z', updated: '2026-12-08T11:00:00.000Z', turns: 1, turn_open: false, unreviewed: 0, terminal: { herdr_pane: null, tmux_pane: null, tty: null }, background: false, source: null, forked_from: null, subagents: [], repo: null, transcript: null, agent_version: null, origin: 'hooks' };
  fs.writeFileSync(path.join(sessionsDir(paths.stateDir), `claude-${CL_FORK2}.json`), JSON.stringify(gone));
  const git: GitRunner = async (args, cwd) => {
    if (args[0] === 'rev-parse' && args.includes('--show-toplevel')) {
      if (cwd === WT) return `${WT}\n${ROOT_REPO}/.git\nfeat/turn-review\n`;
      throw new Error('not a repo');
    }
    throw new Error('no');
  };
  const c = sessionsConsumer({ timers: false, herdr: null, git, claudeAgents: async () => JSON.stringify([{ pid: 1, cwd: WT, kind: 'interactive', startedAt: 1796382000000, sessionId: CL, name: 'from roster', status: 'waiting' }]) });
  const ctx: ConsumerCtx = { paths, now: () => new Date('2026-12-08T12:00:00.000Z'), log: () => {} };
  await c.start!(ctx);
  await c.backfill();
  const t = c.tree();
  assert.equal(t.sessions[`claude:${CL}`].status, 'needs_input');
  assert.equal(t.sessions[`claude:${CL}`].title, 'from roster');
  assert.equal(t.sessions[`claude:${CL}`].origin, 'claude-agents');
  assert.equal(t.sessions[`claude:${CL}`].repo!.worktree, WT);
  assert.equal(t.sessions[`codex:${CX}`].title, 'from codex');
  assert.equal(t.sessions[`codex:${CX_FORK}`].title, 'from codexp', 'the personal home is backfilled too');
  assert.equal(c.stats().backfill.codex, 2);
  assert.equal(t.sessions[`claude:${CL_FORK2}`].status, 'ended', 'not in the live roster any more');
  assert.equal(c.stats().backfill.claude, 1);
  await c.stop!();
});

test('persistence: a daemon restart keeps the graph; /v1/tree, /v1/tree/stream and /v1/tree/seen', async () => {
  const git: GitRunner = async (args, cwd) => {
    if (args[0] === 'rev-parse' && args.includes('--show-toplevel')) return `${cwd}\n${ROOT_REPO}/.git\nmain\n`;
    if (args[0] === 'status') return ' M a.ts\0?? b.ts\0R  c.ts\0old.ts\0';
    if (args[0] === 'rev-parse' && args.includes('@{upstream}')) return 'origin/main\n';
    if (args[0] === 'rev-list') return '2\t5\n';
    throw new Error(`unexpected git ${args.join(' ')}`);
  };
  const mk = () => sessionsConsumer({ timers: false, herdr: null, claudeAgents: null, git });
  const c1 = mk();
  const d = await startDaemon({ builtins: false, consumers: [c1], config: { consumers: { sessions: true } } });
  // the test daemon's repo lookup (fakeGit in pipeline-helpers) knows /Users/dev/proj
  const post = (agent: string, ev: string, body: any, headers: Record<string, string> = {}) => d.post(agent, ev, JSON.stringify({ hook_event_name: ev, cwd: '/Users/dev/proj', ...body }), headers);
  // a stream subscriber sees the tree, then each change
  const seen: any[] = [];
  const req = http.request({ socketPath: socketPath(d.paths), path: '/v1/tree/stream', headers: { 'X-Snowy': '1', Host: 'snowy' } }, (res) => {
    res.setEncoding('utf8');
    let buf = '';
    res.on('data', (c: string) => {
      buf += c;
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) {
        seen.push(JSON.parse(buf.slice(0, i)));
        buf = buf.slice(i + 1);
      }
    });
  });
  req.end();
  try {
  await post('claude', 'SessionStart', { session_id: CL, source: 'startup' }, { 'X-Snowy-Herdr-Pane': 'w1:p2', 'X-Snowy-Tty': '/dev/ttys009' });
  await post('claude', 'UserPromptSubmit', { session_id: CL, prompt: 'hello' });
  await post('claude', 'Stop', { session_id: CL });
  await d.daemon.bus.idle();
  const r = await sockRequest(d.paths, 'GET', '/v1/tree');
  assert.equal(r.status, 200);
  const t = JSON.parse(r.body);
  assert.equal(t.schema, 'snowy.tree.v1');
  const s = t.sessions[`claude:${CL}`];
  assert.equal(s.status, 'done');
  assert.equal(s.terminal.herdr_pane, 'w1:p2');
  assert.equal(s.terminal.tty, '/dev/ttys009');
  assert.deepEqual(t.repos[0].branches.map((b: any) => [b.name, b.ahead, b.behind, b.dirty, b.base]), [['main', 5, 2, 3, 'origin/main']]);
  assert.ok(!JSON.stringify(t).includes('hello'), 'no prompt text in the tree');
  for (let i = 0; i < 50 && !seen.some((x) => x.sessions?.[`claude:${CL}`]?.status === 'done'); i++) await new Promise((res) => setTimeout(res, 20));
  assert.ok(seen.length >= 2 && seen.some((x) => x.sessions?.[`claude:${CL}`]?.status === 'done'), 'the stream sent updates');
  const m = await sockRequest(d.paths, 'POST', '/v1/tree/seen', JSON.stringify({ key: `claude:${CL}` }));
  assert.deepEqual(JSON.parse(m.body), { ok: true, key: `claude:${CL}` });
  assert.equal(JSON.parse((await sockRequest(d.paths, 'GET', '/v1/tree')).body).sessions[`claude:${CL}`].status, 'idle');
  assert.equal((await sockRequest(d.paths, 'POST', '/v1/tree/seen', 'nope')).status, 400);
  const h = JSON.parse((await sockRequest(d.paths, 'GET', '/v1/tree/health')).body);
  assert.ok(h.events >= 3);
  } finally {
    req.destroy();
    await d.stop();
  }
  // the state files hold the graph, never the prompt
  const files = fs.readdirSync(sessionsDir(d.paths.stateDir)).sort();
  assert.deepEqual(files, [`claude-${CL}.json`, 'repos.json']);
  assert.ok(!fs.readFileSync(path.join(sessionsDir(d.paths.stateDir), `claude-${CL}.json`), 'utf8').includes('hello'));
  assert.equal((fs.statSync(path.join(sessionsDir(d.paths.stateDir), `claude-${CL}.json`)).mode & 0o777).toString(8), '600');
  // a new consumer in the same home starts from them
  const c2 = mk();
  await c2.start!({ paths: d.paths, now: () => new Date(), log: () => {} });
  assert.equal(c2.tree().sessions[`claude:${CL}`].status, 'idle');
  assert.equal(c2.tree().repos[0].branches[0].dirty, 3);
  await c2.stop!();
  // the TUI fallback reads the same files
  assert.equal(snapshotFromState(d.paths.stateDir, new Date()).sessions[`claude:${CL}`].terminal.herdr_pane, 'w1:p2');
  assert.equal(loadState(d.paths.stateDir).sessions.length, 1);
});

test('git enrichment: cached for 30 s, refreshed on turn.end; no upstream compares with main', async () => {
  const calls: string[] = [];
  const git: GitRunner = async (args) => {
    calls.push(args[0] + (args.includes('@{upstream}') ? ' upstream' : ''));
    if (args[0] === 'status') return '';
    if (args.includes('@{upstream}')) throw new Error('no upstream');
    if (args[0] === 'rev-parse') return '';
    if (args[0] === 'rev-list') return '0\t3\n';
    throw new Error('x');
  };
  let nowMs = Date.parse('2026-12-08T12:00:00.000Z');
  const paths = resolvePaths({ SNOWY_HOME: tempDir('home-') });
  const c = sessionsConsumer({ timers: false, herdr: null, claudeAgents: null, git });
  await c.start!({ paths, now: () => new Date(nowMs), log: () => {} });
  const f = new Feed();
  for (const d of await f.ev('claude', 'SessionStart', { session_id: CL, source: 'startup' })) await c.handle!(d);
  const b = (): any => c.tree().repos[0].branches[0];
  assert.deepEqual([b().name, b().ahead, b().behind, b().base, b().dirty], ['feat/turn-review', 3, 0, 'main', 0]);
  const n = calls.length;
  for (const d of await f.ev('claude', 'UserPromptSubmit', { session_id: CL, prompt: 'p' })) await c.handle!(d);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(calls.length, n, 'no git within 30 s');
  for (const d of await f.ev('claude', 'Stop', { session_id: CL })) await c.handle!(d);
  assert.ok(calls.length > n, 'turn.end refreshes');
  const m = calls.length;
  nowMs += 31_000;
  await c.refreshGit(WT);
  assert.ok(calls.length > m, 'after 30 s a refresh runs again');
  assert.equal(countStatus(' M a\0R  new\0old\0?? c\0'), 3);
  await c.stop!();
});

test('turn records: unreviewed counts and turn nodes; malformed records are skipped; none at all works', () => {
  const state = tempDir('state-');
  const dir = path.join(state, 'turns', 'k1');
  fs.mkdirSync(dir, { recursive: true });
  const rec = (n: number, files: number, reviewed: boolean) => ({ v: 1, turn: n, session: CL, stats: { files, add: 2 * n, del: n, tools: 1 }, files: [], flags: ['mixed', 'BAD FLAG'], reviewed: reviewed ? { at: 'x' } : null, prompt: { summary: 'never read' } });
  fs.writeFileSync(path.join(dir, `${CL}-1.json`), JSON.stringify(rec(1, 2, true)));
  fs.writeFileSync(path.join(dir, `${CL}-2.json`), JSON.stringify(rec(2, 1, false)));
  fs.writeFileSync(path.join(dir, `${CL}-3.json`), JSON.stringify(rec(3, 0, false)));
  fs.writeFileSync(path.join(dir, `${CL}-4.json`), '{"half":');
  fs.writeFileSync(path.join(dir, `${CL_FORK}-1.json`), JSON.stringify(rec(1, 5, false)));
  const tr = new TurnReader(state);
  const list = tr.turns('k1', CL);
  assert.deepEqual(list.map((x) => [x.n, x.files, x.add, x.del, x.reviewed]), [[3, 0, 6, 3, false], [2, 1, 4, 2, false], [1, 2, 2, 1, true]]);
  assert.deepEqual(list[0].flags, ['mixed']);
  assert.equal(parseTurnRecord({ turn: 0 }, null), null);
  const g = new SessionGraph();
  g.sessions.set(`claude:${CL}`, { key: `claude:${CL}`, agent: 'claude', id: CL, title: null, status: 'idle', waiting: null, model: null, cwd: '/r', started: 'a', updated: 'a', turns: 1, turn_open: false, unreviewed: 0, terminal: { herdr_pane: null, tmux_pane: null, tty: null }, background: false, source: null, forked_from: null, subagents: [], repo: { key: 'k1', root: '/r', worktree: '/r', branch: 'main' }, transcript: null, agent_version: null, origin: 'hooks' });
  const t = enrich(g.snapshot(new Date()), tr);
  assert.equal(t.sessions[`claude:${CL}`].unreviewed, 1);
  assert.equal(t.sessions[`claude:${CL}`].turns, 3, 'turn records raise the turn count');
  assert.equal(enrich(g.snapshot(new Date()), new TurnReader(tempDir('empty-'))).sessions[`claude:${CL}`].unreviewed, 0);
  assert.deepEqual(treeOrder(t), [`claude:${CL}`]);
});

test('prune: ended sessions leave after a day, with unreviewed turns after a week; stale ones after 3 days', async () => {
  const g = new SessionGraph();
  const f = new Feed();
  for (const id of [CL, CL_FORK, CL_FORK2]) for (const d of await f.ev('claude', 'SessionStart', { session_id: id, source: 'startup', cwd: WT2 })) g.apply(d);
  for (const d of await f.ev('claude', 'SessionEnd', { session_id: CL, reason: 'exit', cwd: WT2 })) g.apply(d);
  for (const d of await f.ev('claude', 'SessionEnd', { session_id: CL_FORK, reason: 'exit', cwd: WT2 })) g.apply(d);
  g.sessions.get(`claude:${CL_FORK}`)!.unreviewed = 2;
  const t0 = f.t;
  assert.deepEqual(g.prune(t0 + 23 * 3600_000), []);
  assert.deepEqual(g.prune(t0 + 25 * 3600_000), [`claude:${CL}`]);
  assert.deepEqual(g.prune(t0 + 73 * 3600_000), [`claude:${CL_FORK2}`]);
  assert.deepEqual(g.prune(t0 + 8 * 24 * 3600_000), [`claude:${CL_FORK}`]);
  assert.equal(g.branches.size, 0, 'branches without sessions go too');
});

test('backfill: a cwd inside a git repo groups under its repo band; (no repo) only outside git; hook data wins', async () => {
  const d = await startDaemon({ builtins: false, consumers: [], config: { consumers: { sessions: true } } });
  await d.stop();
  const paths = d.paths;
  const NOTES = '/Users/dev/notes';
  writeRollout(path.join(paths.codexDir, 'sessions'), CX, { cwd: WT2 });
  fs.writeFileSync(path.join(paths.codexDir, 'session_index.jsonl'), JSON.stringify({ id: CX, thread_name: 'codex in a worktree', updated_at: '2026-12-08T11:00:00.000000Z' }) + '\n');
  // saved state: a hook session that already has its repo, and one whose lookup had failed
  const saved = (agent: string, id: string, cwd: string, repo: any) => ({ key: `${agent}:${id}`, agent, id, title: null, status: 'idle', waiting: null, model: null, cwd, started: '2026-12-08T09:00:00.000Z', updated: '2026-12-08T11:00:00.000Z', turns: 1, turn_open: false, unreviewed: 0, terminal: { herdr_pane: null, tmux_pane: null, tty: null }, background: false, source: null, forked_from: null, subagents: [], repo, transcript: null, agent_version: null, origin: 'hooks' });
  fs.mkdirSync(sessionsDir(paths.stateDir), { recursive: true });
  fs.writeFileSync(path.join(sessionsDir(paths.stateDir), `claude-${CL_FORK2}.json`), JSON.stringify(saved('claude', CL_FORK2, WT, { key: crypto.createHash('sha256').update(`${ROOT_REPO}/.git`).digest('hex').slice(0, 12), root: ROOT_REPO, worktree: WT, branch: 'feat/turn-review' })));
  fs.writeFileSync(path.join(sessionsDir(paths.stateDir), `codex-${CX_FORK}.json`), JSON.stringify(saved('codex', CX_FORK, `${ROOT_REPO}/pkg`, null)));
  // git as `git rev-parse` answers: the main checkout and two linked worktrees share one common dir
  const runs: string[] = [];
  const git: GitRunner = async (args, cwd) => {
    runs.push(`${args[0]} ${cwd}`);
    if (args[0] === 'rev-parse' && args.includes('--show-toplevel')) {
      for (const [top, branch] of [[WT, 'feat/turn-review'], [WT2, 'fix/statusline'], [ROOT_REPO, 'main']]) if (cwd === top || cwd.startsWith(top + '/')) return `${top}\n${ROOT_REPO}/.git\n${branch}\n`;
      throw new Error('fatal: not a git repository');
    }
    throw new Error('no');
  };
  const roster = [
    { pid: 1, cwd: `${WT}/src/deep`, kind: 'interactive', startedAt: 1796382000000, sessionId: CL, name: 'deep in a worktree', status: 'busy' },
    { pid: 2, cwd: NOTES, kind: 'interactive', startedAt: 1796382060000, sessionId: CL_FORK, name: 'outside git', status: 'idle' },
    { pid: 3, cwd: ROOT_REPO, kind: 'interactive', startedAt: 1796382120000, sessionId: CL_FORK2, name: 'hooks know best', status: 'idle' },
  ];
  const c = sessionsConsumer({ timers: false, herdr: null, git, claudeAgents: async () => JSON.stringify(roster) });
  await c.start!({ paths, now: () => new Date('2026-12-08T12:00:00.000Z'), log: () => {} });
  await c.backfill();
  const t = c.tree();
  const bands = Object.fromEntries(t.repos.flatMap((r) => r.branches.map((b) => [b.name, b.sessions])));
  assert.equal(t.repos.length, 1, 'one repo: the worktrees share its git common dir');
  assert.deepEqual(bands, { main: [`codex:${CX_FORK}`], 'feat/turn-review': [`claude:${CL}`, `claude:${CL_FORK2}`], 'fix/statusline': [`codex:${CX}`] });
  assert.deepEqual(t.loose, [`claude:${CL_FORK}`], '(no repo) only for the cwd outside git');
  assert.equal(t.sessions[`claude:${CL}`].repo!.worktree, WT, 'a subfolder resolves to its worktree');
  assert.equal(t.sessions[`claude:${CL_FORK2}`].repo!.worktree, WT, 'a repo from hook events is not replaced by the backfill (the roster says the main checkout)');
  assert.equal(t.sessions[`codex:${CX_FORK}`].repo!.branch, 'main', 'a saved session without a repo gets one');
  assert.equal(c.stats().backfill.no_repo, 1);
  assert.equal(runs.filter((r) => r.endsWith(NOTES)).length, 1, 'lookups are cached');
  const lines = plainText(render(t, newView('graph'), { width: 66 }));
  const at = (re: RegExp): number => lines.findIndex((l) => re.test(l));
  assert.ok(at(/^⎇ feat\/turn-review/) < at(/deep in a worktree/) && at(/deep in a worktree/) < at(/^\(no repo\)$/), lines.join('\n'));
  assert.ok(at(/outside git/) > at(/^\(no repo\)$/));
  assert.equal(lines.filter((l) => l === '(no repo)').length, 1);
  // hook data still wins when it arrives: an event from the main checkout moves the session there
  const f = new Feed();
  for (const ev of await f.ev('claude', 'SessionStart', { session_id: CL, cwd: ROOT_REPO, source: 'resume' })) c.handle!(ev);
  assert.equal(c.graph.sessions.get(`claude:${CL}`)!.repo!.worktree, ROOT_REPO);
  await c.backfill();
  assert.equal(c.graph.sessions.get(`claude:${CL}`)!.repo!.worktree, ROOT_REPO, 'a later backfill keeps the hook repo');
  await c.stop!();
});

test('roster: a Claude session the roster still lists is never pruned as stale; updated is the roster\'s last-seen time', async () => {
  const d = await startDaemon({ builtins: false, consumers: [], config: { consumers: { sessions: true } } });
  await d.stop();
  const paths = d.paths;
  const H = 3600_000;
  const T = Date.parse('2026-12-08T12:00:00.000Z');
  const iso = (ms: number): string => new Date(ms).toISOString();
  const [A, B, C, D] = ['a1', 'b1', 'c1', 'd1'].map((x) => `5f1c2d3e-0000-4a6b-9c8d-0000000000${x}`);
  // saved state: a roster session stored with updated = startedAt (30 days ago), and two hook
  // sessions with no event for 4 days (one bound to a herdr pane); D is only in the roster
  const saved = (id: string, started: number, updated: number, origin: string, pane: string | null) => ({ key: `claude:${id}`, agent: 'claude', id, title: null, status: 'idle', waiting: null, model: null, cwd: '/Users/dev/notes', started: iso(started), updated: iso(updated), turns: 2, turn_open: false, unreviewed: 0, terminal: { herdr_pane: pane, tmux_pane: null, tty: null }, background: false, source: null, forked_from: null, subagents: [], repo: null, transcript: null, agent_version: null, origin });
  fs.mkdirSync(sessionsDir(paths.stateDir), { recursive: true });
  for (const s of [saved(A, T - 720 * H, T - 720 * H, 'claude-agents', null), saved(B, T - 200 * H, T - 96 * H, 'hooks', 'w3:p1'), saved(C, T - 200 * H, T - 96 * H, 'hooks', null)]) fs.writeFileSync(path.join(sessionsDir(paths.stateDir), `claude-${s.id}.json`), JSON.stringify(s));
  const entry = (id: string, started: number) => ({ pid: 7, cwd: '/Users/dev/notes', kind: 'interactive', startedAt: started, sessionId: id, name: null, status: 'idle' });
  let roster: any[] | Error = [entry(A, T - 720 * H), entry(B, T - 200 * H), entry(D, T - 240 * H)];
  let calls = 0;
  const claudeAgents = async (): Promise<string> => {
    calls++;
    if (roster instanceof Error) throw roster;
    return JSON.stringify(roster);
  };
  let clock = T;
  const git: GitRunner = async () => {
    throw new Error('not a repo');
  };
  const c = sessionsConsumer({ timers: false, herdr: null, git, claudeAgents });
  await c.start!({ paths, now: () => new Date(clock), log: () => {} });
  const keys = (): string[] => [...c.graph.sessions.keys()].sort();
  assert.equal(c.graph.sessions.size, 3, 'with a roster, start-up does not prune before the roster has answered');
  await c.backfill();
  assert.deepEqual(keys(), [A, B, C, D].map((x) => `claude:${x}`).sort());
  for (const x of [A, B, D]) assert.equal(c.graph.sessions.get(`claude:${x}`)!.updated, iso(T), 'updated = the roster\'s last-seen time');
  assert.equal(c.graph.sessions.get(`claude:${D}`)!.started, iso(T - 240 * H), 'started stays the roster\'s startedAt');
  assert.equal(c.graph.sessions.get(`claude:${B}`)!.terminal.herdr_pane, 'w3:p1', 'a listed hook session keeps what hooks told');
  assert.equal(c.graph.sessions.get(`claude:${C}`)!.status, 'ended', 'not listed: ended by the roster, as before');
  c.flush();
  assert.equal(JSON.parse(fs.readFileSync(path.join(sessionsDir(paths.stateDir), `claude-${D}.json`), 'utf8')).updated, iso(T), 'the last-seen time is saved');
  // the 30 s prune pass: nothing is stale, so the roster is not asked again
  clock = T + 60_000;
  await c.prune();
  assert.deepEqual(keys(), [A, B, C, D].map((x) => `claude:${x}`).sort());
  assert.equal(calls, 1);
  // 73 h later: before pruning stale sessions it asks the roster; listed ones stay, the rest go
  clock = T + 73 * H;
  roster = [entry(A, T - 720 * H), entry(D, T - 240 * H)];
  await c.prune();
  assert.equal(calls, 2);
  assert.deepEqual(keys(), [A, D].map((x) => `claude:${x}`).sort(), 'B is no longer listed (stale), C ended over a day ago');
  assert.equal(c.graph.sessions.get(`claude:${A}`)!.updated, iso(clock));
  assert.equal(c.stats().roster.checks, 1);
  clock += 60_000;
  await c.prune();
  assert.equal(calls, 2, 'no stale session: no roster call');
  // the roster cannot answer: stale sessions go, as before the fix
  clock += 73 * H;
  roster = new Error('claude: command not found');
  await c.prune();
  assert.equal(calls, 3);
  assert.deepEqual(keys(), []);
  assert.match(c.stats().roster.error, /claude agents --json: claude: command not found/);
  await c.stop!();
  // the graph rule: only live sessions of that agent, and never backwards in time
  const g = new SessionGraph();
  g.sessions.set('claude:x1', { ...saved('x1', T, T + H, 'hooks', null), status: 'idle' } as any);
  g.sessions.set('claude:x2', { ...saved('x2', T, T, 'hooks', null), status: 'ended' } as any);
  assert.deepEqual(g.rosterSeen('claude', new Set(['x1', 'x2']), iso(T + 30 * 60_000)), []);
  assert.deepEqual(g.rosterSeen('codex', new Set(['x1']), iso(T + 2 * H)), []);
  assert.deepEqual(g.rosterSeen('claude', new Set(['x1', 'x2']), iso(T + 2 * H)), ['claude:x1']);
});
