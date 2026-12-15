// `snowy stats` on invented transcripts (test/stats-helpers.ts): counts, percentiles, the
// --days window, --json, routing calibration, and that no transcript text is ever printed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { NOW, makeHome, run, snapshot, tempDir } from './helpers.ts';
import { MARK, at, claudeSession, claudeSubagent, codexRollout, codexSubagent, writeJsonl } from './stats-helpers.ts';
import { localDate } from '../src/consumers/log.ts';
import { diffLines, label } from '../src/stats/common.ts';
import { historyCommands, isRealPrompt, scanClaude } from '../src/stats/claude.ts';
import { neededDifficulty, parseTasks } from '../src/stats/calibration.ts';
import { loadRouting } from '../src/plugin/gen.ts';
import { ROOT } from './helpers.ts';

const TASKS = `# Tasks: ${MARK} plan

### T1 · ${MARK} one                       wave 1 · difficulty 3 · claude sonnet/high
Status: done
- 2026-12-01 pass at sonnet/high after 1 attempts
### T2 · two                              wave 1 · difficulty 3 · claude sonnet/high
Status: done
- 2026-12-02 pass at sonnet/high after 1 attempt
### T3 · three                            wave 2 · difficulty 3 · claude sonnet/high
Status: done
- 2026-12-03 pass at sonnet/high after 1 attempts
### T4 · four                             wave 2 · difficulty 2 · claude haiku/medium
Status: done
- 2026-12-03 block: escalated to sonnet/high
- 2026-12-04 pass at sonnet/high after 2 attempts
### T5 · five                             wave 3 · difficulty 4 · codex sol/xhigh
Status: done
- 2026-12-05 pass at gpt-6.2-sol/xhigh after 1 attempts
### T6 · six                              wave 3 · difficulty 2 · claude haiku/medium
Status: todo
`;

/** A home with two Claude sessions (one with a subagent, one copied into a fork), a Codex thread and its subagent, an event log and a plan. */
function statsHome(): { home: string; repo: string } {
  const home = makeHome();
  const repo = tempDir(`repo-`);
  fs.mkdirSync(path.join(repo, '.git'));
  fs.mkdirSync(path.join(repo, '.snowy', 'plans', 'p1'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.snowy', 'plans', 'p1', 'TASKS.md'), TASKS);
  const proj = path.join(home, '.claude', 'projects', `-tmp-${MARK}-proj`);
  const a = 'aaaaaaaa-1111-4111-8111-111111111111';
  const rowsA = claudeSession({
    session: a,
    cwd: repo,
    now: NOW,
    turns: [
      { daysAgo: 1, edits: 3, lines: 6, more: 1 },
      { daysAgo: 1, kind: 'command', agent: 'Explore', skill: 'herdr' },
      { daysAgo: 2, edits: 3, lines: 3, gitPull: true },
      { daysAgo: 2 },
      { daysAgo: 0, reply: false },
    ],
  });
  writeJsonl(path.join(proj, `${a}.jsonl`), rowsA);
  writeJsonl(path.join(proj, a, 'subagents', 'agent-ag1.jsonl'), claudeSubagent({ session: a, agentId: 'ag1', cwd: repo, now: NOW, daysAgo: 1, lines: 2 }));
  // a fork: the first turn's rows copied into another session (same uuids and message ids)
  const fork = 'cccccccc-3333-4333-8333-333333333333';
  writeJsonl(path.join(proj, `${fork}.jsonl`), rowsA.slice(0, 8).map((r) => (r.sessionId ? { ...r, sessionId: fork, forkedFrom: { sessionId: a, messageUuid: 'x' } } : r)));
  const b = 'bbbbbbbb-2222-4222-8222-222222222222';
  const rowsB = claudeSession({ session: b, cwd: `/tmp/${MARK}/b`, now: NOW, turns: [{ daysAgo: 3, kind: 'old' }, { daysAgo: 45, model: 'claude-haiku-5-5' }] });
  // names that are not labels (spaces, slashes) never come out as themselves
  rowsB.push({ type: 'assistant', sessionId: b, cwd: `/tmp/${MARK}/b`, isSidechain: false, uuid: 'odd', timestamp: at(NOW, 3, 1), message: { id: 'msg-odd', role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'tool_use', id: 'tu-odd', name: `weird ${MARK}`, input: {} }, { type: 'tool_use', id: 'tu-odd2', name: 'Skill', input: { skill: `../${MARK} path` } }] } });
  writeJsonl(path.join(proj, `${b}.jsonl`), rowsB);
  const sessions = path.join(home, '.codex', 'sessions', '2026', '12', '07');
  writeJsonl(path.join(sessions, 'rollout-2026-12-07T10-00-00-019a0000-0000-7000-8000-000000000001.jsonl'), codexRollout({ id: '019a0000-0000-7000-8000-000000000001', cwd: `/tmp/${MARK}/cx`, now: NOW, daysAgo: 1 }));
  writeJsonl(path.join(sessions, 'rollout-2026-12-07T10-05-00-019a0000-0000-7000-8000-000000000002.jsonl'), codexSubagent({ id: '019a0000-0000-7000-8000-000000000002', parent: '019a0000-0000-7000-8000-000000000001', now: NOW, daysAgo: 1 }));
  const ev = (o: any): any => ({ v: 1, id: 'e', ts: NOW.toISOString(), seq: 1, agent: 'claude', event: 'tool.pre', native: 'PreToolUse', session: { id: a, source: null, transcript: null }, turn: { n: 1, id: null }, subagent: null, cwd: `/tmp/${MARK}`, repo: null, tool: null, term: {}, detail: {}, text: {}, unknown: [], ...o });
  writeJsonl(path.join(home, '.local', 'state', 'snowy', 'events', `${localDate(NOW)}.jsonl`), [
    ev({ timing: { client_start: new Date(NOW.getTime() - 2).toISOString(), recv: NOW.toISOString(), reply_ms: 1 } }),
    ev({ timing: { client_start: new Date(NOW.getTime() - 3).toISOString(), recv: NOW.toISOString(), reply_ms: 2 } }),
    ev({ agent: 'codex', timing: { client_start: null, recv: NOW.toISOString(), reply_ms: 4 } }),
  ]);
  return { home, repo };
}

test('stats --json: sessions, turns, tools, skills, commands, subagents, models and tokens for both agents', async () => {
  const { home, repo } = statsHome();
  const r = await run(home, ['stats', '--json'], { cwd: repo });
  assert.equal(r.code, 0, r.err);
  const j = JSON.parse(r.out);
  assert.equal(j.window.days, 30);
  const c = j.agents.claude;
  assert.deepEqual([c.sessions, c.turns, c.toolCalls], [2, 5, 7]);
  assert.deepEqual(c.tools, { Bash: 2, Skill: 2, Agent: 1, Write: 1, '<other>': 1 });
  assert.deepEqual(c.skills, { herdr: 1, '<other>': 1 });
  assert.deepEqual(c.commands, { '/snowy:plan': 1 });
  assert.deepEqual(c.subagents, { Explore: 1 });
  assert.deepEqual(c.models['claude-opus-5-5'], { messages: 10, input: 100, output: 200, cacheRead: 1000, cacheWrite: 50 }, 'once per message id, fork copies not again; a message without usage is not a response');
  assert.equal(c.models['claude-sonnet-5-5'].messages, 1, 'the subagent');
  assert.equal(c.models['claude-haiku-5-5'], undefined, '45 days ago is outside 30 days');
  const x = j.agents.codex;
  assert.deepEqual([x.sessions, x.turns, x.toolCalls], [1, 2, 5]);
  assert.deepEqual(x.tools, { exec_command: 3, apply_patch: 1, spawn_agent: 1 }, 'replayed parent rows in the subagent are skipped');
  assert.deepEqual(x.skills, { 'lean-build': 1 });
  assert.deepEqual(x.subagents, { explorer: 1 });
  assert.deepEqual(x.models['gpt-6.2-astra'], { messages: 2, input: 400, output: 90, cacheRead: 1600, cacheWrite: 0 }, 'a repeated token count is skipped; input is the uncached part');
  assert.deepEqual(x.models['gpt-6.2-sol'], { messages: 1, input: 100, output: 10, cacheRead: 0, cacheWrite: 0 });
  assert.deepEqual(j.cost, { shown: false, why: 'no cost shown: snowy has no price list it can cite with a date, so it reports tokens only' });
});

test('stats: turn sizes with percentiles, git syncs left out; hook latency from the event log', async () => {
  const { home, repo } = statsHome();
  const j = JSON.parse((await run(home, ['stats', '--json'], { cwd: repo })).out);
  assert.deepEqual(j.turnSizes.claude, { turns: 5, zeroFiles: 2, changing: 2, gitSync: 1, files: { p50: 1, p75: 3, p90: 3, p95: 3, max: 3 }, lines: { p50: 2, p75: 4, p90: 4, p95: 4, max: 4 } }, 'the subagent turn: 1 file, 2 lines; the Bash turn: 3 files (moreFiles is not added again), 4 lines');
  assert.deepEqual(j.turnSizes.codex, { turns: 2, zeroFiles: 1, changing: 1, gitSync: 0, files: { p50: 2, p75: 2, p90: 2, p95: 2, max: 2 }, lines: { p50: 4, p75: 4, p90: 4, p95: 4, max: 4 } });
  assert.equal(j.turnSizes.all.turns, 7);
  assert.deepEqual(j.turnSizes.all.files, { p50: 2, p75: 3, p90: 3, p95: 3, max: 3 });
  assert.deepEqual(j.turnSizes.all.lines, { p50: 4, p75: 4, p90: 4, p95: 4, max: 4 });
  assert.equal(j.hooks.files, 1);
  assert.deepEqual(j.hooks.client, { n: 2, p50: 3, p95: 5 });
  assert.deepEqual(j.hooks.http, { n: 1, p50: 4, p95: 4 });
});

test('stats: routing calibration from TASKS.md history lines (assigned vs needed difficulty)', async () => {
  const { home, repo } = statsHome();
  const j = JSON.parse((await run(home, ['stats', '--json'], { cwd: tempDir('elsewhere-') })).out);
  assert.deepEqual(j.routing, {
    repos: 1,
    plans: 1,
    tasks: 6,
    byDifficulty: [
      { difficulty: 4, passed: 1, firstTry: 1, escalated: 0, meanAttempts: 1, needed: { 4: 1 } },
      { difficulty: 3, passed: 3, firstTry: 3, escalated: 0, meanAttempts: 1, needed: { 3: 3 } },
      { difficulty: 2, passed: 1, firstTry: 0, escalated: 1, meanAttempts: 2, needed: { 3: 1 } },
    ],
    suggestions: ['difficulty 3: the last 3 tasks passed first time; /snowy:tasks can suggest difficulty 2 for similar tasks'],
  }, 'the repo is found through a session cwd, not the current folder');
  const r = loadRouting(ROOT);
  assert.equal(neededDifficulty(r, 'claude', 'sonnet', 'max'), 5);
  assert.equal(neededDifficulty(r, 'claude', 'haiku', 'low'), 1);
  assert.equal(neededDifficulty(r, 'codex', 'gpt-6.10-sol', 'xhigh'), 4);
  assert.equal(neededDifficulty(r, 'claude', 'fable', 'max'), null);
  assert.equal(neededDifficulty(r, 'codex', 'gpt-6.2-astra', 'max'), null);
  assert.equal(parseTasks('### T9 · x   wave 1 · difficulty 5 · claude fable/max\n- 2026-12-01 pass at fable/max after 3 attempts\n', r)[0].pass!.attempts, 3);
});

test('stats: legacy planning models do not establish a streak for cheaper workers', async () => {
  const { home, repo } = statsHome();
  fs.writeFileSync(path.join(repo, '.snowy', 'plans', 'p1', 'TASKS.md'), TASKS.replaceAll('sonnet/high', 'opus/xhigh'));
  const j = JSON.parse((await run(home, ['stats', '--json'], { cwd: repo })).out);
  assert.deepEqual(j.routing.byDifficulty.find((d: any) => d.difficulty === 3).needed, { '?': 3 });
  assert.deepEqual(j.routing.suggestions, []);
});

test('stats --days: the window moves; text output; nothing from the transcripts is printed or written', async () => {
  const { home, repo } = statsHome();
  const before = snapshot(home);
  const d90 = JSON.parse((await run(home, ['stats', '--json', '--days', '90'], { cwd: repo })).out);
  assert.equal(d90.agents.claude.turns, 6);
  assert.equal(d90.agents.claude.models['claude-haiku-5-5'].messages, 2);
  const d1 = JSON.parse((await run(home, ['stats', '--json', '--days', '1'], { cwd: repo })).out);
  assert.deepEqual([d1.agents.claude.turns, d1.agents.codex.turns, d1.agents.claude.sessions], [2, 2, 1], 'the window starts exactly 1 day back');
  const text = await run(home, ['stats'], { cwd: repo });
  assert.equal(text.code, 0, text.err);
  assert.match(text.out, /^snowy stats: last 30 days \(2026-11-08 → 2026-12-08\), aggregate counts only/);
  assert.match(text.out, /  turns\s+5\s+2\n/);
  assert.match(text.out, /claude\s+claude-opus-5-5\s+10 responses {2}in 100 · out 200 · cache read 1,000 · cache write 50/);
  assert.match(text.out, /claude: skills herdr 1 · <other> 1 \| slash commands \(transcripts\) \/snowy:plan 1/);
  assert.match(text.out, /claude: 5 turns, 40% changed no files, 1 git syncs left out; 2 changing turns: files p50 1 · p75 3/);
  assert.match(text.out, /Hook latency \(snowy's event log, last 30 days, 1 log files\): client p50 3 ms · p95 5 ms \(n=2\); http p50 4 ms/);
  assert.match(text.out, /assigned 2: 1 passed, 0 first time, 1 needed more, mean 2 attempts; needed difficulty 3: 1/);
  assert.match(text.out, /suggestion: difficulty 3: the last 3 tasks passed first time/);
  for (const out of [JSON.stringify(d90), JSON.stringify(d1), text.out, text.err]) {
    assert.ok(!out.includes(MARK), 'no prompt, reply, title, command or path text');
    assert.ok(!out.includes(repo) && !out.includes('/tmp/'), 'no paths');
  }
  assert.deepEqual(snapshot(home), before, 'stats writes nothing');
});

test('stats: slash commands from history.jsonl, first word only; root folders are <other>', async () => {
  const { home, repo } = statsHome();
  const h = (daysAgo: number, display: string): any => ({ display, pastedContents: {}, timestamp: NOW.getTime() - daysAgo * 86_400_000, project: `/tmp/${MARK}`, sessionId: 's' });
  writeJsonl(path.join(home, '.claude', 'history.jsonl'), [h(1, '/resume'), h(1, `/resume ${MARK}`), h(2, '/exit'), h(2, `/snowy:review ${MARK} main`), h(3, `/tmp/${MARK} is full`), h(3, '/tmp is full'), h(3, `${MARK} plain prompt`), h(40, '/old')]);
  const j = JSON.parse((await run(home, ['stats', '--json'], { cwd: repo })).out);
  assert.equal(j.commandsFrom, 'history.jsonl');
  assert.deepEqual(j.agents.claude.commands, { '/resume': 2, '/exit': 1, '/snowy:review': 1, '<other>': 2 });
  assert.ok(!JSON.stringify(j).includes(MARK) && !JSON.stringify(j).includes('/tmp'));
  assert.deepEqual(historyCommands('/no/such/file', { from: 0, to: 1 }), null);
});

test('stats: what counts as a prompt, labels, diff lines; usage errors', async () => {
  assert.equal(isRealPrompt({ type: 'user', promptSource: 'typed', message: { content: 'x' } }), true);
  assert.equal(isRealPrompt({ type: 'user', message: { content: '<command-name>/x</command-name>' } }), true, 'older rows: a slash command');
  assert.equal(isRealPrompt({ type: 'user', message: { content: '<local-command-stdout>x</local-command-stdout>' } }), false);
  assert.equal(isRealPrompt({ type: 'user', promptSource: 'system', message: { content: 'x' } }), false);
  assert.equal(isRealPrompt({ type: 'user', promptSource: 'typed', isSidechain: true, message: { content: 'x' } }), false);
  assert.equal(isRealPrompt({ type: 'user', message: { content: [{ type: 'tool_result', content: 'x' }] } }), false);
  assert.equal(label('mcp__plugin_x_y__query'), 'mcp__plugin_x_y__query');
  for (const bad of ['two words', '/abs/path', 'a\nb', '', 7, null, 'x'.repeat(101)]) assert.equal(label(bad), '<other>');
  assert.equal(diffLines(['+a', '-b', ' c', '+++d']), 3, 'hunk lines have no headers');
  assert.equal(diffLines('--- a/x\n+++ b/x\n@@ -1 +1 @@\n-old\n+new\n--- removed dashes\n'), 3);
  // a bashEditDiff without changedFiles: files[] plus moreFiles
  const dir = tempDir('proj-');
  const t = '2026-12-08T10:00:00.000Z';
  writeJsonl(path.join(dir, 'p', 's.jsonl'), [
    { type: 'user', uuid: 'u', sessionId: 's', promptSource: 'typed', timestamp: t, message: { content: MARK } },
    { type: 'assistant', uuid: 'a', sessionId: 's', timestamp: t, message: { id: 'm', content: [] } },
    { type: 'user', uuid: 'r', sessionId: 's', timestamp: t, toolUseResult: { bashEditDiff: { files: [{ filePath: '/x', hunks: [{ lines: ['+a'] }] }], moreFiles: 2 } }, message: { content: [{ type: 'tool_result' }] } },
  ]);
  assert.deepEqual(scanClaude(dir, { from: 0, to: NOW.getTime() }).turns.map((x) => [x.files, x.lines]), [[3, 1]]);
  const home = makeHome();
  for (const bad of [['stats', 'extra'], ['stats', '--apply'], ['stats', '--recalibrate', '--dry-run'], ['stats', '--yes']]) assert.equal((await run(home, bad)).code, 2, bad.join(' '));
});
