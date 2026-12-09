// Normalizer golden tests: every fixture payload (synthetic, built from the documented schemas
// of Claude Code 2.1.339 and Codex 0.174.0) against its golden snowy.event.v1 output.
// Regenerate the golden files with SNOWY_UPDATE_GOLDEN=1 after a deliberate change.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Normalizer, validate } from '../src/pipeline/normalize.ts';
import { patchFiles, toolClass, ulid } from '../src/pipeline/event.ts';
import { repoLookup } from '../src/pipeline/repo.ts';
import { redactPayload } from '../src/consumers/fixtures.ts';
import { CLAUDE_FIX, CODEX_FIX, fakeGit } from './pipeline-helpers.ts';

const RECV = new Date('2026-12-08T12:00:00.000Z');
const TERM = { herdr_pane: 'w1:p2', iterm_session: null, tmux_pane: null, tty: null };
const meta = (agent: string) => ({ term: TERM, clientStart: '2026-12-08T11:59:59.995Z', recv: RECV, cwd: null, agentVersion: agent === 'claude' ? '2.1.339' : '0.174.0' });
const UPDATE = process.env.SNOWY_UPDATE_GOLDEN === '1';

for (const [agent, dir] of [['claude', CLAUDE_FIX], ['codex', CODEX_FIX]] as const) {
  const events = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)).sort();
  test(`${agent}: every fixture normalizes to its golden envelope (${events.length} events)`, async () => {
    for (const ev of events) {
      const raw = JSON.parse(fs.readFileSync(path.join(dir, `${ev}.json`), 'utf8'));
      assert.equal(validate(agent, ev, raw), null, ev);
      const n = new Normalizer(repoLookup(fakeGit));
      const out = (await n.normalize(agent, ev, raw, meta(agent))).map((d) => ({ ...d.event, id: '<ulid>' }));
      const goldenFile = path.join(dir, 'golden', `${ev}.json`);
      const text = JSON.stringify(out, null, 2) + '\n';
      if (UPDATE) {
        fs.mkdirSync(path.dirname(goldenFile), { recursive: true });
        fs.writeFileSync(goldenFile, text);
      }
      assert.equal(text, fs.readFileSync(goldenFile, 'utf8'), `${agent} ${ev} differs from its golden file`);
      // no text from the payload survives: every fixture plants SECRET-… markers in prompts, tool input and output
      assert.ok(!text.includes('SECRET'), `${agent} ${ev} leaks text`);
      assert.deepEqual(n.counts().unknownEvents, {}, `${ev} is a known event`);
      assert.deepEqual(n.counts().unknownFields, {}, `${ev} has only known fields`);
    }
  });
}

test('normalizer: names, tool classes, files, repo, seq per session', async () => {
  const n = new Normalizer(repoLookup(fakeGit));
  const read = (a: 'claude' | 'codex', e: string) => JSON.parse(fs.readFileSync(path.join(a === 'claude' ? CLAUDE_FIX : CODEX_FIX, `${e}.json`), 'utf8'));
  const [start] = await n.normalize('claude', 'SessionStart', read('claude', 'SessionStart'), meta('claude'));
  assert.equal(start.event.event, 'session.start');
  assert.equal(start.event.session.source, 'startup');
  assert.equal(start.event.seq, 1);
  assert.deepEqual(start.event.repo, { root: '/Users/dev/proj', worktree: '/Users/dev/proj', branch: 'main', key: start.event.repo!.key });
  const [prompt] = await n.normalize('claude', 'UserPromptSubmit', read('claude', 'UserPromptSubmit'), meta('claude'));
  assert.equal(prompt.event.seq, 2);
  assert.equal(prompt.event.turn.n, 1);
  assert.equal(prompt.event.session.source, 'startup', 'source carries over within a session');
  assert.equal(prompt.event.text.prompt.len, read('claude', 'UserPromptSubmit').prompt.length);
  const [post] = await n.normalize('claude', 'PostToolUse', read('claude', 'PostToolUse'), meta('claude'));
  assert.deepEqual(post.event.tool, { name: 'Edit', class: 'edit', files: ['/Users/dev/proj/src/parser.ts'], use_id: 'toolu_01FIXTUREPOST', mcp_server: null });
  // a second prompt with no Stop in between: Claude's turn was interrupted
  const second = await n.normalize('claude', 'UserPromptSubmit', read('claude', 'UserPromptSubmit'), meta('claude'));
  assert.deepEqual(second.map((d) => d.event.event), ['turn.interrupt', 'turn.start']);
  assert.equal(second[0].event.inferred, 'next-prompt');
  assert.equal(second[0].event.turn.n, 1);
  assert.equal(second[1].event.turn.n, 2);
  const [stop] = await n.normalize('claude', 'Stop', read('claude', 'Stop'), meta('claude'));
  assert.equal(stop.event.event, 'turn.end');
  const third = await n.normalize('claude', 'UserPromptSubmit', read('claude', 'UserPromptSubmit'), meta('claude'));
  assert.equal(third.length, 1, 'no interrupt after a Stop');
  // Codex apply_patch files, Notification types, PostModelRequest failure
  const [cx] = await n.normalize('codex', 'PostToolUse', read('codex', 'PostToolUse'), meta('codex'));
  assert.deepEqual(cx.event.tool!.files, ['/Users/dev/proj/src/parser.ts', '/Users/dev/proj/src/new.ts']);
  assert.equal(cx.event.turn.id, read('codex', 'PostToolUse').turn_id);
  const [fail] = await n.normalize('codex', 'PostModelRequest', read('codex', 'PostModelRequest'), meta('codex'));
  assert.equal(fail.event.event, 'turn.fail');
  const idle = { ...read('claude', 'Notification'), notification_type: 'auth_success' };
  assert.equal((await n.normalize('claude', 'Notification', idle, meta('claude')))[0].event.event, 'native');
  // sessions are per agent and session id
  assert.equal(n.liveSessions(RECV.getTime(), 1000), 2);
  await n.normalize('claude', 'SessionEnd', read('claude', 'SessionEnd'), meta('claude'));
  assert.equal(n.liveSessions(RECV.getTime(), 1000), 1);
});

test('normalizer: unknown events and fields are kept as native and counted', async () => {
  const n = new Normalizer(repoLookup(fakeGit));
  const raw = { session_id: 's1', cwd: '/tmp', hook_event_name: 'BrandNewEvent', shiny: 1 };
  const [d] = await n.normalize('claude', 'BrandNewEvent', raw, meta('claude'));
  assert.equal(d.event.event, 'native');
  assert.equal(d.event.native, 'BrandNewEvent');
  assert.deepEqual(d.event.unknown, ['shiny']);
  await n.normalize('codex', 'PreToolUse', { session_id: 's2', cwd: '/tmp', tool_name: 'Bash', tool_input: {}, new_field: true }, meta('codex'));
  assert.deepEqual(n.counts(), { unknownEvents: { 'claude:BrandNewEvent': 1 }, unknownFields: { 'codex:PreToolUse.new_field': 1 } });
});

test('validate: the payload must parse against the agent schema', () => {
  assert.match(validate('claude', 'Stop', [])!, /not a JSON object/);
  assert.match(validate('claude', 'Stop', { cwd: '/x' })!, /session_id/);
  assert.match(validate('claude', 'Stop', { session_id: 's', hook_event_name: 'PreToolUse' })!, /does not match/);
  assert.match(validate('codex', 'Stop', { session_id: 's', cwd: 3 })!, /cwd/);
  assert.equal(validate('codex', 'Stop', { session_id: 's', cwd: '/x' }), null);
});

test('helpers: tool classes, apply_patch paths, monotonic ulids, git lookup cache', async () => {
  assert.deepEqual(['Edit', 'Bash', 'Read', 'mcp__gh__x', 'Agent', 'spawn_agent', 'apply_patch', 'Skill'].map(toolClass), ['edit', 'bash', 'read', 'mcp', 'agent', 'agent', 'edit', 'other']);
  assert.deepEqual(patchFiles('*** Begin Patch\n*** Update File: a.ts\n*** Move to: b.ts\n*** Delete File: c.ts\n*** End Patch'), ['a.ts', 'b.ts', 'c.ts']);
  const ids = Array.from({ length: 50 }, () => ulid(1_800_000_000_000));
  assert.deepEqual([...ids].sort(), ids);
  assert.equal(new Set(ids).size, 50);
  let calls = 0;
  const lookup = repoLookup(async (args, cwd) => {
    calls++;
    assert.ok(args.includes('--show-toplevel'));
    return fakeGit(args, cwd);
  });
  await lookup('/Users/dev/proj');
  await lookup('/Users/dev/proj');
  assert.equal(calls, 1);
  assert.equal(await lookup('/elsewhere'), null);
  assert.equal(await lookup('relative/path'), null);
});

test('fixture recorder redaction keeps shape and enums, drops every text value', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(CLAUDE_FIX, 'PostToolUse.json'), 'utf8'));
  const r: any = redactPayload(raw);
  assert.equal(r.hook_event_name, 'PostToolUse');
  assert.equal(r.tool_name, 'Edit');
  assert.equal(r.permission_mode, 'default');
  assert.equal(r.session_id, 'session_id-1');
  assert.equal(r.transcript_path, '/redacted/p1.jsonl');
  assert.equal(r.cwd, '/redacted/p2');
  assert.equal(r.tool_input.file_path, '/redacted/p4.ts');
  assert.equal(r.tool_response.filePath, r.tool_input.file_path, 'the same path maps to the same placeholder');
  assert.match(r.tool_input.old_string, /^<redacted:\d+>$/);
  assert.equal(r.duration_ms, 12);
  assert.ok(!JSON.stringify(r).includes('SECRET'));
  assert.ok(!JSON.stringify(r).includes('/Users/dev'));
  assert.deepEqual(Object.keys(r), Object.keys(raw));
});
