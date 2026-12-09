// Slice 5 turns consumer, end to end on temp repos: synthetic hook payloads go through the real
// normalizer and bus into the consumer, which snapshots with real git and writes records.
// Every payload, transcript row and id here is invented.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { GIT_ENV, SID, claude, git, harness, makeRepo, repoState, testGit, write } from './turns-helpers.ts';
import { tempDir } from './helpers.ts';
import type { GitExec } from '../src/git/exec.ts';
import { parseSummary, promptSummary } from '../src/turns/summary.ts';
import { writeCapable } from '../src/consumers/turns.ts';
import { relTo } from '../src/turns/attrib.ts';
import { tempDir as td } from './helpers.ts';

const refs = (repo: string): string[] => git(repo, 'for-each-ref', '--format=%(refname)', 'refs/snowy').split('\n').filter(Boolean);
const byPath = (rec: any): Record<string, string[]> => Object.fromEntries(rec.files.map((f: any) => [f.path, f.by]));

/** One Claude turn: prompt, an optional Edit of `edit`, `between` (runs while a Bash call is open when bash=true), Stop. */
async function claudeTurn(h: ReturnType<typeof harness>, repo: string, o: { session?: string; prompt?: string; promptId: string; edit?: Record<string, string>; bash?: () => void; stop?: boolean; bashResponse?: any; transcript?: string }) {
  const s = o.session ?? SID.a;
  await h.send('claude', 'UserPromptSubmit', claude.prompt(s, repo, o.promptId, o.prompt, o.transcript ?? null));
  for (const [rel, body] of Object.entries(o.edit ?? {})) {
    const fp = path.join(repo, rel);
    await h.send('claude', 'PreToolUse', claude.pre(s, repo, 'Write', { file_path: fp, content: body }, `w-${o.promptId}-${rel}`));
    write(repo, { [rel]: body });
    await h.send('claude', 'PostToolUse', claude.post(s, repo, 'Write', { file_path: fp, content: body }, `w-${o.promptId}-${rel}`));
  }
  if (o.bash) {
    await h.send('claude', 'PreToolUse', claude.pre(s, repo, 'Bash', { command: 'npm run fmt' }, `b-${o.promptId}`));
    o.bash();
    await h.send('claude', 'PostToolUse', claude.post(s, repo, 'Bash', { command: 'npm run fmt' }, `b-${o.promptId}`, { tool_response: o.bashResponse ?? { stdout: '', stderr: '' } }));
  }
  if (o.stop !== false) await h.send('claude', 'Stop', claude.stop(s, repo));
}

test('an edit-tool change: one record, refs start and stop, summary and prompt kept short; the user repo state is untouched', async () => {
  const repo = makeRepo();
  const h = harness();
  const before = repoState(repo);
  const long = 'Refactor the demo module so that every constant is exported from one place and the README explains why, in detail';
  await claudeTurn(h, repo, { promptId: 'p-1', prompt: long, edit: { 'src/a.ts': 'export const a = 42;\n' } });
  const [r] = h.records();
  assert.equal(r.v, 1);
  assert.equal(r.agent, 'claude');
  assert.equal(r.session, SID.a);
  assert.equal(r.turn, 1);
  assert.equal(r.end, 'stop');
  assert.equal(r.closed, 'stop');
  assert.equal(r.prompt.summary, long.slice(0, 80));
  assert.equal(r.prompt.uuid, 'p-1');
  assert.deepEqual(r.summary, { changed: 'src/a.ts constant', why: 'demo', check: 'node --test' });
  assert.deepEqual(r.files, [{ path: 'src/a.ts', status: 'M', add: 1, del: 1, by: ['agent'] }]);
  assert.deepEqual(r.stats, { files: 1, add: 1, del: 1, tools: 1 });
  assert.deepEqual(r.flags, []);
  assert.equal(r.level, 'quiet');
  assert.equal(r.reviewed, null);
  assert.deepEqual(refs(repo).sort(), [r.refs.start, r.refs.stop].sort());
  assert.equal(r.refs.start, 'refs/snowy/t/3fcc0a1e/1/start');
  assert.equal(git(repo, 'rev-parse', r.refs.stop), r.stop);
  assert.equal(git(repo, 'diff', '--stat', r.start, r.stop).includes('src/a.ts'), true);
  assert.deepEqual(repoState(repo), before, 'index, HEAD, refs/heads, logs, stash unchanged');
  assert.ok(fs.statSync(path.join(h.paths.stateDir, 'turns', r.repo.key)).isDirectory());
  assert.equal((fs.statSync(path.join(h.paths.stateDir, 'turns', r.repo.key, `${SID.a}-1.json`)).mode & 0o777).toString(8), '600');
  await h.stop();
});

test('a turn that changes nothing keeps no refs and no record', async () => {
  const repo = makeRepo();
  const h = harness();
  await h.send('claude', 'UserPromptSubmit', claude.prompt(SID.a, repo, 'p-1'));
  await h.send('claude', 'PreToolUse', claude.pre(SID.a, repo, 'Read', { file_path: path.join(repo, 'README.md') }, 'r1'));
  await h.send('claude', 'PostToolUse', claude.post(SID.a, repo, 'Read', { file_path: path.join(repo, 'README.md') }, 'r1'));
  await h.send('claude', 'Stop', claude.stop(SID.a, repo, 'Nothing to change.'));
  assert.deepEqual(h.records(), []);
  assert.deepEqual(refs(repo), []);
  assert.equal(h.engine.status().empty, 1);
  await h.stop();
});

test('Bash edits: bashEditDiff in the hook result, in the transcript slice, and "changed while a Bash call ran"', async () => {
  const repo = makeRepo({ 'README.md': '#\n', 'src/a.ts': 'a\n', 'src/b.ts': 'b\n', 'src/c.ts': 'c\n' });
  const transcript = path.join(tempDir('tr-'), 'session.jsonl');
  const row = (promptId: string, file: string) => JSON.stringify({ type: 'user', uuid: `u-${promptId}`, promptId, cwd: repo, timestamp: new Date().toISOString(), toolUseResult: { stdout: '<invented>', bashEditDiff: { changedFiles: [file], files: [{ filePath: file, hunks: [] }], moreFiles: 0 } } });
  fs.writeFileSync(transcript, row('p-old', path.join(repo, 'README.md')) + '\n'); // an earlier turn's row: ignored
  const h = harness();
  await claudeTurn(h, repo, {
    promptId: 'p-1',
    transcript,
    bash: () => {
      write(repo, { 'src/a.ts': 'a via bash (hook result)\n', 'src/b.ts': 'b via bash (transcript)\n', 'src/c.ts': 'c via bash (mtime)\n', 'src/d.ts': 'created\n' });
      fs.utimesSync(path.join(repo, 'src/d.ts'), new Date(0), new Date(0)); // only bashEditDiff explains it
      fs.appendFileSync(transcript, row('p-1', path.join(repo, 'src/b.ts')) + '\n');
    },
    bashResponse: { stdout: '', bashEditDiff: { changedFiles: [path.join(repo, 'src/a.ts')], createdFiles: [path.join(repo, 'src/d.ts')], files: [], moreFiles: 0 } },
  });
  const [r] = h.records();
  assert.deepEqual(byPath(r), { 'src/a.ts': ['bash'], 'src/b.ts': ['bash'], 'src/c.ts': ['bash'], 'src/d.ts': ['bash'] });
  await h.stop();
});

test('a user edit between turns belongs to no turn; one during a turn with no tool is `unknown`', async () => {
  const repo = makeRepo();
  const h = harness();
  await claudeTurn(h, repo, { promptId: 'p-1', edit: { 'src/a.ts': 'one\n' } });
  write(repo, { 'src/b.ts': 'the user typed this between turns\n' });
  await h.send('claude', 'UserPromptSubmit', claude.prompt(SID.a, repo, 'p-2'));
  // a write during the turn that no tool explains (old mtime, so no window matches)
  write(repo, { 'README.md': 'edited in an editor\n' });
  fs.utimesSync(path.join(repo, 'README.md'), new Date(Date.now() - 3_600_000), new Date(Date.now() - 3_600_000));
  await h.send('claude', 'PreToolUse', claude.pre(SID.a, repo, 'Edit', { file_path: path.join(repo, 'src/a.ts') }, 'e2'));
  write(repo, { 'src/a.ts': 'two\n' });
  await h.send('claude', 'PostToolUse', claude.post(SID.a, repo, 'Edit', { file_path: path.join(repo, 'src/a.ts') }, 'e2'));
  await h.send('claude', 'Stop', claude.stop(SID.a, repo));
  const [r1, r2] = h.records();
  assert.deepEqual(Object.keys(byPath(r1)), ['src/a.ts']);
  assert.deepEqual(byPath(r2), { 'README.md': ['unknown'], 'src/a.ts': ['agent'] });
  assert.equal(r2.turn, 2);
  await h.stop();
});

test('subagent edits: tool events with agent_id and the subagent transcript roll into the parent turn', async () => {
  const repo = makeRepo();
  const sub = path.join(tempDir('sub-'), 'agent-ag1.jsonl');
  const h = harness();
  const base = { session_id: SID.a, cwd: repo, agent_id: 'ag1', agent_type: 'Explore' };
  await h.send('claude', 'UserPromptSubmit', claude.prompt(SID.a, repo, 'p-1'));
  await h.send('claude', 'SubagentStart', base);
  const fp = path.join(repo, 'src/a.ts');
  await h.send('claude', 'PreToolUse', { ...base, tool_name: 'Edit', tool_input: { file_path: fp }, tool_use_id: 's1' });
  write(repo, { 'src/a.ts': 'by the subagent\n' });
  await h.send('claude', 'PostToolUse', { ...base, tool_name: 'Edit', tool_input: { file_path: fp }, tool_use_id: 's1', tool_response: {} });
  write(repo, { 'docs/notes.md': 'written by a subagent Bash call\n' });
  fs.utimesSync(path.join(repo, 'docs/notes.md'), new Date(0), new Date(0)); // no window explains it: only the transcript does
  fs.writeFileSync(sub, JSON.stringify({ type: 'user', agentId: 'ag1', isSidechain: true, toolUseResult: { bashEditDiff: { changedFiles: [path.join(repo, 'docs/notes.md')], files: [] } } }) + '\n');
  await h.send('claude', 'SubagentStop', { ...base, agent_transcript_path: sub, stop_hook_active: false, last_assistant_message: 'done' });
  await h.send('claude', 'Stop', claude.stop(SID.a, repo));
  const [r] = h.records();
  assert.deepEqual(byPath(r), { 'docs/notes.md': ['subagent:Explore'], 'src/a.ts': ['subagent:Explore'] });
  assert.deepEqual(r.subagents, [{ id: 'ag1', type: 'Explore', files: 2 }]);
  await h.stop();
});

test('two parallel sessions in one worktree: both turns are `mixed`, each file says who changed it', async () => {
  const repo = makeRepo();
  const h = harness();
  await h.send('claude', 'UserPromptSubmit', claude.prompt(SID.a, repo, 'pa'));
  await h.send('claude', 'UserPromptSubmit', claude.prompt(SID.b, repo, 'pb'));
  const edit = async (s: string, rel: string, id: string) => {
    const fp = path.join(repo, rel);
    await h.send('claude', 'PreToolUse', claude.pre(s, repo, 'Edit', { file_path: fp }, id));
    write(repo, { [rel]: `${s} was here\n` });
    await h.send('claude', 'PostToolUse', claude.post(s, repo, 'Edit', { file_path: fp }, id));
  };
  await edit(SID.a, 'src/a.ts', 'ea');
  await edit(SID.b, 'src/b.ts', 'eb');
  await h.send('claude', 'Stop', claude.stop(SID.a, repo));
  await h.send('claude', 'Stop', claude.stop(SID.b, repo));
  const recs = h.records();
  const ra = recs.find((r) => r.session === SID.a);
  const rb = recs.find((r) => r.session === SID.b);
  assert.deepEqual(byPath(ra), { 'src/a.ts': ['agent'], 'src/b.ts': [`session:${SID.b}`] });
  assert.deepEqual(byPath(rb), { 'src/a.ts': [`session:${SID.a}`], 'src/b.ts': ['agent'] });
  assert.ok(ra.flags.includes('mixed') && rb.flags.includes('mixed'));
  assert.notEqual(ra.refs.start, rb.refs.start);
  await h.stop();
});

test('Claude interrupts: closed by the next prompt (its start is the stop), by SessionEnd, or after 10 min idle', async () => {
  const repo = makeRepo();
  const h = harness();
  await claudeTurn(h, repo, { promptId: 'p-1', edit: { 'src/a.ts': 'interrupted work\n' }, stop: false });
  await claudeTurn(h, repo, { promptId: 'p-2', edit: { 'src/b.ts': 'next turn\n' }, stop: false });
  let recs = h.records();
  assert.equal(recs.length, 1);
  assert.equal(recs[0].end, 'interrupted');
  assert.equal(recs[0].closed, 'next-prompt');
  assert.ok(recs[0].flags.includes('interrupted'));
  assert.deepEqual(Object.keys(byPath(recs[0])), ['src/a.ts']);
  // turn 2 is still open: it closes after 10 minutes without an event
  h.engine.tick(Date.now() + 11 * 60_000);
  await h.settle();
  recs = h.records();
  assert.equal(recs.length, 2);
  assert.equal(recs[1].closed, 'idle');
  assert.equal(recs[1].end, 'interrupted');
  assert.equal(git(repo, 'rev-parse', `${recs[0].stop}^{tree}`), git(repo, 'rev-parse', `${recs[1].start}^{tree}`), 'turn 1 stops where turn 2 starts');
  // a Stop that arrives after the idle close re-closes the same turn (same id, now `stop`)
  await h.send('claude', 'Stop', claude.stop(SID.a, repo));
  const again = h.records()[1];
  assert.equal(again.id, recs[1].id);
  assert.equal(again.end, 'stop');
  // SessionEnd closes an open turn
  await claudeTurn(h, repo, { promptId: 'p-3', edit: { 'README.md': 'third\n' }, stop: false });
  await h.send('claude', 'SessionEnd', { session_id: SID.a, cwd: repo, reason: 'logout' });
  recs = h.records();
  assert.equal(recs.length, 3);
  assert.equal(recs[2].closed, 'session-end');
  assert.equal(h.engine.sessions.size, 0, 'the ended session is forgotten');
  await h.stop();
});

test('Codex: apply_patch is the agent, a FileChange that came through exec is bash, and the Interrupt event closes the turn', async () => {
  const repo = makeRepo();
  const rollout = path.join(tempDir('rollout-'), 'rollout-2026-12-08T10-00-00-0199f3a2-7b10-7c22-8d33-4e44f55a6b77.jsonl');
  fs.writeFileSync(rollout, '');
  const h = harness();
  const base = (turn: string) => ({ session_id: SID.codex, cwd: repo, transcript_path: rollout, model: 'gpt-x', turn_id: turn, permission_mode: 'default' });
  await h.send('codex', 'UserPromptSubmit', { ...base('t-1'), prompt: 'add a helper' });
  const patch = `*** Begin Patch\n*** Update File: src/a.ts\n@@\n-export const a = 1;\n+export const a = 2;\n*** End Patch\n`;
  await h.send('codex', 'PreToolUse', { ...base('t-1'), tool_name: 'apply_patch', tool_input: { command: patch }, tool_use_id: 'c1' });
  write(repo, { 'src/a.ts': 'export const a = 2;\n' });
  await h.send('codex', 'PostToolUse', { ...base('t-1'), tool_name: 'apply_patch', tool_input: { command: patch }, tool_use_id: 'c1', tool_response: 'ok' });
  await h.send('codex', 'PreToolUse', { ...base('t-1'), tool_name: 'Bash', tool_input: { command: 'apply_patch <<EOF' }, tool_use_id: 'c2' });
  write(repo, { 'src/b.ts': 'via exec\n' });
  fs.utimesSync(path.join(repo, 'src/b.ts'), new Date(0), new Date(0));
  const fc = (turn: string, file: string) => JSON.stringify({ timestamp: new Date().toISOString(), type: 'event_msg', payload: { type: 'item_completed', thread_id: 'th', turn_id: turn, item: { type: 'FileChange', id: 'i', status: 'completed', changes: { [file]: { type: 'update', move_path: null, unified_diff: '<invented>' } } } } });
  fs.appendFileSync(rollout, fc('t-0', path.join(repo, 'README.md')) + '\n' + fc('t-1', path.join(repo, 'src/b.ts')) + '\n');
  await h.send('codex', 'PostToolUse', { ...base('t-1'), tool_name: 'Bash', tool_input: { command: 'apply_patch <<EOF' }, tool_use_id: 'c2', tool_response: 'ok' });
  await h.send('codex', 'Interrupt', base('t-1'));
  const [r] = h.records();
  assert.equal(r.agent, 'codex');
  assert.equal(r.end, 'interrupted');
  assert.equal(r.closed, 'interrupt');
  assert.equal(r.prompt.uuid, 't-1');
  assert.deepEqual(byPath(r), { 'src/a.ts': ['agent'], 'src/b.ts': ['bash'] });
  assert.equal(r.refs.start, 'refs/snowy/t/f55a6b77/1/start', 'UUIDv7 session ids use their random tail');
  // a Codex Stop closes the next turn normally and keeps its Changed/Why/Check
  await h.send('codex', 'UserPromptSubmit', { ...base('t-2'), prompt: 'more' });
  write(repo, { 'README.md': 'codex turn 2\n' });
  await h.send('codex', 'Stop', { ...base('t-2'), stop_hook_active: false, last_assistant_message: '**Changed:** README\n**Why:** docs\n**Check:** read it' });
  const r2 = h.records()[1];
  assert.equal(r2.end, 'stop');
  assert.deepEqual(r2.summary, { changed: 'README', why: 'docs', check: 'read it' });
  await h.stop();
});

test('a failed turn (StopFailure) is recorded as failed', async () => {
  const repo = makeRepo();
  const h = harness();
  await claudeTurn(h, repo, { promptId: 'p-1', edit: { 'src/a.ts': 'half done\n' }, stop: false });
  await h.send('claude', 'StopFailure', { session_id: SID.a, cwd: repo, error: 'rate_limit', error_details: 'invented' });
  const [r] = h.records();
  assert.equal(r.end, 'failed');
  assert.equal(r.closed, 'failure');
  assert.ok(r.flags.includes('failed'));
  await h.stop();
});

test('a big untracked file and an LFS path written in a turn stay out of it', async () => {
  const repo = makeRepo({ 'README.md': '#\n', '.gitattributes': '*.psd filter=lfs diff=lfs merge=lfs -text\n' });
  const h = harness();
  await claudeTurn(h, repo, {
    promptId: 'p-1',
    bash: () => write(repo, { 'data/dump.sql': Buffer.alloc(10 * 1024 * 1024 + 10, 1), 'art/logo.psd': 'pointer\n', 'src/ok.ts': 'ok\n' }),
  });
  const [r] = h.records();
  assert.deepEqual(Object.keys(byPath(r)), ['src/ok.ts']);
  await h.stop();
});

test('a submodule changed during a turn flags the turn submodule-dirty', async () => {
  const subRepo = makeRepo({ 'lib.txt': 'v1\n' });
  const repo = makeRepo();
  const r0 = spawnSync('git', ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', subRepo, 'vendor/lib'], { cwd: repo, env: GIT_ENV, encoding: 'utf8' });
  assert.equal(r0.status, 0, r0.stderr);
  git(repo, 'commit', '-q', '-m', 'sub');
  const h = harness();
  await claudeTurn(h, repo, { promptId: 'p-1', edit: { 'README.md': 'updated\n' }, bash: () => write(path.join(repo, 'vendor/lib'), { 'lib.txt': 'v2\n' }) });
  const [r] = h.records();
  assert.ok(r.flags.includes('submodule-dirty'));
  // the agent commits inside the submodule: the gitlink itself changes
  await claudeTurn(h, repo, { promptId: 'p-2', bash: () => git(path.join(repo, 'vendor/lib'), 'commit', '-qam', 'bump') });
  const r2 = h.records()[1];
  assert.deepEqual(r2.files.map((f: any) => f.path), ['vendor/lib']);
  assert.ok(r2.flags.includes('submodule-dirty'));
  await h.stop();
});

test('pace levels from the config thresholds; git sync turns stay quiet', async () => {
  const repo = makeRepo();
  const h = harness({ config: { thresholds: { notice: { files: 2, lines: 400 }, warn: { files: 3, lines: 1000 }, gate: { files: 4, lines: 2500 } } } });
  await claudeTurn(h, repo, { promptId: 'p-1', edit: { 'x1.txt': '1\n', 'x2.txt': '2\n' } });
  await claudeTurn(h, repo, { promptId: 'p-2', edit: { 'y1.txt': '1\n', 'y2.txt': '2\n', 'y3.txt': '3\n', 'y4.txt': '4\n' } });
  // a merge brings in many files: recognized as git sync, kept out of the pace levels
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'turns 1 and 2');
  git(repo, 'checkout', '-q', '-b', 'feature');
  write(repo, { 'f1.txt': '1\n', 'f2.txt': '2\n', 'f3.txt': '3\n', 'f4.txt': '4\n', 'f5.txt': '5\n' });
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'feature');
  git(repo, 'checkout', '-q', 'main');
  await h.send('claude', 'UserPromptSubmit', claude.prompt(SID.a, repo, 'p-3'));
  await h.send('claude', 'PreToolUse', claude.pre(SID.a, repo, 'Bash', { command: 'git merge feature' }, 'm1'));
  git(repo, 'merge', '-q', 'feature');
  await h.send('claude', 'PostToolUse', claude.post(SID.a, repo, 'Bash', { command: 'git merge feature' }, 'm1'));
  await h.send('claude', 'Stop', claude.stop(SID.a, repo));
  const [r1, r2, r3] = h.records();
  assert.equal(r1.level, 'notice');
  assert.ok(r1.flags.includes('oversized'));
  assert.equal(r2.level, 'gate');
  assert.equal(r3.stats.files, 5);
  assert.equal(r3.level, 'quiet');
  assert.deepEqual(r3.flags, ['git-sync']);
  // a checkout outside any Bash call (say, from another terminal) is recognized by HEAD moving away
  await h.send('claude', 'UserPromptSubmit', claude.prompt(SID.a, repo, 'p-4'));
  git(repo, 'checkout', '-q', '-b', 'side', 'HEAD~2');
  await h.send('claude', 'Stop', claude.stop(SID.a, repo));
  const r4 = h.records()[3];
  assert.ok(r4.stats.files >= 5);
  assert.equal(r4.level, 'quiet');
  assert.deepEqual(r4.flags, ['git-sync']);
  await h.stop();
});

test('a folder that is not a git repo is skipped', async () => {
  const dir = fs.realpathSync(tempDir('plain-'));
  const h = harness();
  await claudeTurn(h, dir, { promptId: 'p-1', edit: { 'notes.txt': 'x\n' } });
  assert.deepEqual(h.records(), []);
  assert.equal(h.engine.status().skipped, 1);
  await h.stop();
});

test('after a daemon restart, turn numbers continue after the ones on disk', async () => {
  const repo = makeRepo();
  const h1 = harness();
  await claudeTurn(h1, repo, { promptId: 'p-1', edit: { 'src/a.ts': '1\n' } });
  await claudeTurn(h1, repo, { promptId: 'p-2', edit: { 'src/a.ts': '2\n' } });
  await h1.stop();
  const h2 = harness({ home: h1.home }); // a new engine and normalizer: turn.n starts at 1 again
  await claudeTurn(h2, repo, { promptId: 'p-3', edit: { 'src/a.ts': '3\n' } });
  assert.deepEqual(h2.records().map((r) => r.turn), [1, 2, 3]);
  assert.equal(new Set(refs(repo)).size, 6);
  await h2.stop();
});

test('the time budget: a partial turn lists only tool-attributed files', async () => {
  const repo = makeRepo();
  const slow: GitExec = (args, o) => testGit(args, args.includes('add') && String(o.input ?? '').startsWith('.\0') ? { ...o, timeoutMs: 1 } : o);
  const h = harness({ git: slow });
  await h.send('claude', 'UserPromptSubmit', claude.prompt(SID.a, repo, 'p-1'));
  write(repo, { 'README.md': 'not explained by any tool\n' });
  fs.utimesSync(path.join(repo, 'README.md'), new Date(0), new Date(0));
  await h.send('claude', 'PreToolUse', claude.pre(SID.a, repo, 'Edit', { file_path: path.join(repo, 'src/a.ts') }, 'e1'));
  write(repo, { 'src/a.ts': 'tool edit\n' });
  await h.send('claude', 'PostToolUse', claude.post(SID.a, repo, 'Edit', { file_path: path.join(repo, 'src/a.ts') }, 'e1'));
  await h.send('claude', 'Stop', claude.stop(SID.a, repo));
  const [r] = h.records();
  assert.ok(r.flags.includes('partial'));
  assert.deepEqual(byPath(r), { 'src/a.ts': ['agent'] });
  await h.stop();
});

test('summary parsing, prompt summary and write-capable tools', () => {
  assert.deepEqual(parseSummary('Did it.\n\n- Changed: the parser\n- Why: bug 12\n- Check: npm test'), { changed: 'the parser', why: 'bug 12', check: 'npm test' });
  assert.deepEqual(parseSummary('Changed — two files\nWhy: x'), { changed: 'two files', why: 'x', check: '' });
  assert.deepEqual(parseSummary('Changed: old\n...\nChanged: new\nCheck: run'), { changed: 'new', why: '', check: 'run' });
  assert.equal(parseSummary('No summary here.'), null);
  assert.equal(parseSummary(null), null);
  assert.equal(promptSummary('  a\n\n b  '), 'a b');
  assert.equal([...promptSummary('é'.repeat(100))].length, 80);
  for (const t of ['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Bash', 'apply_patch', 'mcp__fs__write_file', 'mcp__db__run_migration']) assert.equal(writeCapable(t), true, t);
  for (const t of ['Read', 'Grep', 'Glob', 'WebFetch', 'mcp__fs__read_file', 'mcp__jira__get_issue', 'mcp__db__list_tables']) assert.equal(writeCapable(t), false, t);
});

test('paths through a symlinked temp folder (/var vs /private/var) still attribute to the agent', async () => {
  const repo = makeRepo();
  const viaLink = path.join(td('link-'), 'repo');
  fs.symlinkSync(repo, viaLink);
  assert.equal(relTo(repo, path.join(viaLink, 'src/a.ts')), 'src/a.ts');
  assert.equal(relTo(repo, path.join(viaLink, 'gone/never.ts')), 'gone/never.ts');
  assert.equal(relTo(repo, '/elsewhere/x.ts'), null);
  const h = harness();
  await h.send('claude', 'UserPromptSubmit', claude.prompt(SID.a, viaLink, 'p-1'));
  const fp = path.join(viaLink, 'src/b.ts');
  await h.send('claude', 'PreToolUse', claude.pre(SID.a, viaLink, 'Edit', { file_path: fp }, 'e1'));
  write(repo, { 'src/b.ts': 'through the link\n' });
  fs.utimesSync(path.join(repo, 'src/b.ts'), new Date(0), new Date(0));
  await h.send('claude', 'PostToolUse', claude.post(SID.a, viaLink, 'Edit', { file_path: fp }, 'e1'));
  await h.send('claude', 'Stop', claude.stop(SID.a, viaLink));
  assert.deepEqual(byPath(h.records()[0]), { 'src/b.ts': ['agent'] });
  await h.stop();
});
