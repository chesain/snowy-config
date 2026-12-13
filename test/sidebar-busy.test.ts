// Slice 8c: the ⋯N token (snowy_busy) and the tree's agent marks. runningSubagents and its 2-hour
// cutoff; the sessions consumer counting Claude and Codex subagents per herdr pane and clearing the
// token when the session ends; marks from herdr-radar's `variant` (font → logos, else ◆ ◇ ◈), forks
// keeping ⑂, and the snowy_kind token never carrying a logo. Throwaway homes, invented names.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { envFor, run, tempDir } from './helpers.ts';
import { CL, CX, CX_SUB, Feed, HOME, mockupSnapshot, writeRollout } from './tree-helpers.ts';
import type { TokenSink, Tokens } from '../src/consumers/herdr-tokens.ts';
import { TOKEN_NAMES } from '../src/consumers/herdr-tokens.ts';
import { sessionsConsumer } from '../src/consumers/sessions.ts';
import { SUB_STALE_MS, herdrState, runningSubagents } from '../src/notify/state.ts';
import { LOGOS, radarSettingsFile, treeMarks } from '../src/tree/marks.ts';
import { newView, plainText, render } from '../src/tree/render.ts';
import { reposFile, sessionFile } from '../src/tree/state.ts';
import { resolvePaths } from '../src/core/paths.ts';
import type { Paths } from '../src/core/paths.ts';

test('runningSubagents: started, not stopped, and seen within 2 hours', () => {
  const s = structuredClone(mockupSnapshot().sessions['claude:c1']);
  const started = Date.parse(s.subagents.find((a) => a.id === 'a2')!.started);
  assert.equal(runningSubagents(s, started + 60_000), 1);
  assert.equal(runningSubagents(s, started + SUB_STALE_MS + 1), 0, 'no event for 2 hours: a lost SubagentStop');
  assert.equal(runningSubagents(s, started + SUB_STALE_MS + 1, (id) => (id === 'a2' ? started + 3600_000 : undefined)), 1, 'a later event keeps it');
  s.status = 'done';
  assert.deepEqual(herdrState(s, started + 60_000), { state: 'working', message: '1 subagent running' }, 'herdrState counts the same way');
});

type Sink = TokenSink & { calls: [string, Tokens][]; last: (pane: string) => Tokens | undefined };
const sink = (): Sink => {
  const calls: [string, Tokens][] = [];
  return { calls, report: async (pane, t) => (calls.push([pane, t]), true), last: (pane) => calls.filter((c) => c[0] === pane).at(-1)?.[1] };
};

test('a Claude subagent with no SubagentStop (a web-fetch stand-in) is settled from its finished meta file (regression, 2026-12-09)', async () => {
  const home = tempDir('home-');
  const paths = resolvePaths({ SNOWY_HOME: home });
  const k = sink();
  const c = sessionsConsumer({ timers: false, herdr: k, claudeAgents: null, git: async () => '' });
  await c.start!({ paths, now: () => new Date('2026-12-08T10:30:00.000Z'), log: () => {} });
  try {
    const f = new Feed();
    const feed = async (...xs: Parameters<Feed['ev']>[]): Promise<void> => {
      for (const x of xs) for (const d of await f.ev(...x)) await c.handle(d);
      await c.syncTokens();
    };
    const tr = path.join(tempDir('cl-'), `${CL}.jsonl`);
    fs.writeFileSync(tr, '');
    const subDir = path.join(tr.replace(/\.jsonl$/, ''), 'subagents');
    fs.mkdirSync(subDir, { recursive: true });
    const meta = (finished: boolean): void => fs.writeFileSync(path.join(subDir, 'agent-cc03.meta.json'), JSON.stringify({ agentType: 'web-fetch', spawnDepth: 1, finished }));
    await feed(['claude', 'SessionStart', { session_id: CL, source: 'startup', transcript_path: tr }, { term: { herdr_pane: 'w9:p3' } }], ['claude', 'UserPromptSubmit', { session_id: CL, prompt: 'p', transcript_path: tr }]);
    // only tool events: no SubagentStart, no SubagentStop
    meta(false);
    await feed(['claude', 'PreToolUse', { session_id: CL, agent_id: 'cc03', agent_type: 'web-fetch', tool_name: 'WebFetch', tool_input: {}, transcript_path: tr }]);
    assert.equal(k.last('w9:p3')!.snowy_busy, '⋯1');
    await feed(['claude', 'Stop', { session_id: CL, transcript_path: tr }]);
    assert.equal(k.last('w9:p3')!.snowy_busy, '⋯1', 'its meta file says it is not finished: still running');
    meta(true);
    await feed(['claude', 'UserPromptSubmit', { session_id: CL, prompt: 'p', transcript_path: tr }], ['claude', 'Stop', { session_id: CL, transcript_path: tr }]);
    assert.equal(k.last('w9:p3')!.snowy_busy, null, 'settled at the turn end');
    assert.equal(c.tree().sessions[`claude:${CL}`].subagents[0].status, 'done');
  } finally {
    await c.stop!();
  }
});

test('the consumer: ⋯N per herdr pane for Claude and Codex subagents, the 2-hour cutoff, cleared at session end', async () => {
  const home = tempDir('home-');
  const paths = resolvePaths({ SNOWY_HOME: home });
  const k = sink();
  let nowMs = Date.parse('2026-12-08T10:01:00.000Z');
  const c = sessionsConsumer({ timers: false, herdr: k, claudeAgents: null, git: async () => '' });
  await c.start!({ paths, now: () => new Date(nowMs), log: () => {} });
  try {
    const f = new Feed();
    const feed = async (...xs: Parameters<Feed['ev']>[]): Promise<void> => {
      for (const x of xs) for (const d of await f.ev(...x)) await c.handle(d);
      await c.syncTokens();
    };
    const dir = tempDir('codex-');
    const parent = writeRollout(dir, CX, {});
    const subRollout = writeRollout(dir, CX_SUB, { source: { subagent: { thread_spawn: { parent_thread_id: CX, depth: 1, agent_role: 'worker' } } }, forked_from_id: CX, thread_source: 'subagent' });
    await feed(['claude', 'SessionStart', { session_id: CL, source: 'startup' }, { term: { herdr_pane: 'w9:p1' } }], ['codex', 'SessionStart', { session_id: CX, transcript_path: parent, source: 'startup' }, { term: { herdr_pane: 'w9:p2' } }]);
    assert.equal(k.last('w9:p1')!.snowy_busy, null);
    await feed(['claude', 'SubagentStart', { session_id: CL, agent_id: 'aa01', agent_type: 'Explore' }], ['claude', 'SubagentStart', { session_id: CL, agent_id: 'bb02', agent_type: 'Plan' }]);
    assert.equal(k.last('w9:p1')!.snowy_busy, '⋯2');
    await feed(['claude', 'SubagentStop', { session_id: CL, agent_id: 'aa01', agent_type: 'Explore' }]);
    assert.equal(k.last('w9:p1')!.snowy_busy, '⋯1');
    // Codex: a subagent by hook and a subagent thread (its own session, attached to the parent)
    await feed(['codex', 'SubagentStart', { session_id: CX, turn_id: 't-1', agent_id: 'sub-1', agent_type: 'worker' }], ['codex', 'SessionStart', { session_id: CX_SUB, transcript_path: subRollout, source: 'startup' }]);
    assert.equal(k.last('w9:p2')!.snowy_busy, '⋯2');
    await feed(['codex', 'Stop', { session_id: CX_SUB, turn_id: 'u-1' }]);
    assert.equal(k.last('w9:p2')!.snowy_busy, '⋯1');
    // a later event of bb02 keeps it counted past 2 hours from its start; then silence drops it
    await feed(['claude', 'PreToolUse', { session_id: CL, agent_id: 'bb02', agent_type: 'Plan', tool_name: 'Read', tool_input: { file_path: 'a' } }, { dt: 3600_000 }]);
    nowMs = f.t + SUB_STALE_MS - 60_000;
    await c.syncTokens();
    assert.equal(k.last('w9:p1')!.snowy_busy, '⋯1', 'seen an hour after its start');
    nowMs = f.t + SUB_STALE_MS + 1;
    await c.syncTokens();
    assert.equal(k.last('w9:p1')!.snowy_busy, null, 'no event for 2 hours');
    assert.equal(k.last('w9:p2')!.snowy_busy, null);
    // the kind token keeps the plain marks
    assert.equal(k.last('w9:p1')!.snowy_kind, '◆');
    assert.equal(k.last('w9:p2')!.snowy_kind, '◇');
    await feed(['claude', 'SessionEnd', { session_id: CL, reason: 'exit' }]);
    assert.deepEqual(k.last('w9:p1'), Object.fromEntries(TOKEN_NAMES.map((n) => [n, null])), 'session end clears every token');
  } finally {
    await c.stop!();
  }
});

const withVariant = (v: string | null | 'dir'): Paths => {
  const paths = resolvePaths({ SNOWY_HOME: tempDir('home-') });
  const f = radarSettingsFile(paths);
  if (v === 'dir') fs.mkdirSync(f, { recursive: true });
  else if (v !== null) {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, v);
  }
  return paths;
};

test('tree marks: logos only when herdr-radar draws with its font', () => {
  const font = treeMarks(withVariant('variant = "font"\n'));
  assert.equal(font.kind, 'logos');
  assert.deepEqual(['claude', 'codex', 'gemini'].map(font.glyph), [LOGOS.claude, LOGOS.codex, '◈']);
  assert.deepEqual([LOGOS.claude, LOGOS.codex], ['', '']);
  for (const [v, why] of [['variant = "text"\n', 'herdr-radar variant = "text"'], ['done_hold = "until_seen"\n', 'herdr-radar variant = "auto"'], ['[colors]\nvariant = "font"\n', 'herdr-radar variant = "auto"'], [null, 'no herdr-radar settings'], ['dir', "herdr-radar's settings are unreadable"]] as const) {
    const m = treeMarks(withVariant(v));
    assert.equal(m.kind, 'glyphs', String(v));
    assert.equal(m.why, why);
    assert.deepEqual(['claude', 'codex', 'kimi'].map(m.glyph), ['◆', '◇', '◈']);
  }
});

test('render with logos: Claude and Codex rows carry them, forks keep ⑂', () => {
  const glyph = treeMarks(withVariant("variant = 'font'\n")).glyph;
  for (const kind of ['graph', 'tree'] as const) {
    const lines = plainText(render(mockupSnapshot(), newView(kind), { width: 80, home: HOME, glyph }));
    const text = lines.join('\n');
    assert.ok(text.includes(LOGOS.claude) && text.includes(LOGOS.codex), `${kind}: logos drawn`);
    assert.ok(!/[◆◇]/.test(text), `${kind}: no plain marks left`);
    assert.ok(lines.some((l) => l.includes('⑂')), `${kind}: the fork keeps ⑂`);
    const plain = plainText(render(mockupSnapshot(), newView(kind), { width: 80, home: HOME })).join('\n');
    assert.equal(plain.replaceAll('◆', LOGOS.claude).replaceAll('◇', LOGOS.codex), text, `${kind}: only the marks change, the layout stays`);
  }
});

test('snowy tree --once uses the logos when herdr-radar says font', async () => {
  const home = tempDir('home-');
  const env = envFor(home);
  const paths = resolvePaths(env);
  const t = mockupSnapshot(false);
  for (const s of Object.values(t.sessions)) {
    const { turn_list: _x, ...keep } = s;
    fs.mkdirSync(path.dirname(sessionFile(paths.stateDir, s)), { recursive: true });
    fs.writeFileSync(sessionFile(paths.stateDir, s), JSON.stringify(keep));
  }
  fs.writeFileSync(reposFile(paths.stateDir), JSON.stringify({ v: 1, repos: [], branches: [] }));
  const before = await run(home, ['tree', '--once', '--width', '70'], { env });
  assert.match(before.out, /◆/);
  fs.mkdirSync(path.dirname(radarSettingsFile(paths)), { recursive: true });
  fs.writeFileSync(radarSettingsFile(paths), 'variant = "font"\n');
  const after = await run(home, ['tree', '--once', '--width', '70'], { env });
  assert.ok(after.out.includes(LOGOS.claude) && !after.out.includes('◆'), after.out);
});

test('doctor, with logos: the herdr font in ~/Library/Fonts, and iTerm2 using it', async () => {
  const home = tempDir('home-');
  const env = envFor(home);
  const paths = resolvePaths(env);
  const doctor = async (iterm: { normal: string; nonAscii: string | null } | null) => (await run(home, ['doctor'], { env, sidebar: { check: null, alive: () => false, iterm: () => iterm } })).out;
  assert.doesNotMatch(await doctor({ normal: 'Monaco 12', nonAscii: null }), /logo font|empty boxes/, 'no check without logos');
  fs.mkdirSync(path.dirname(radarSettingsFile(paths)), { recursive: true });
  fs.writeFileSync(radarSettingsFile(paths), 'variant = "font"\n');
  let out = await doctor(null);
  assert.match(out, /logo font: NOT INSTALLED in ~\/Library\/Fonts\n/);
  assert.match(out, /warning: herdr-radar draws logos with its font, but no herdr font is in ~\/Library\/Fonts/);
  fs.mkdirSync(path.join(home, 'Library', 'Fonts'), { recursive: true });
  fs.writeFileSync(path.join(home, 'Library', 'Fonts', 'JetBrainsMonoHerdr-Regular.ttf'), '');
  out = await doctor({ normal: 'Monaco 12', nonAscii: null });
  assert.match(out, /logo font: JetBrainsMonoHerdr-Regular\.ttf in ~\/Library\/Fonts; iTerm2's default profile: Monaco 12\n/);
  assert.match(out, /warning: iTerm2's default profile font is Monaco 12: herdr's Claude and Codex logos show as empty boxes there; set Settings → Profiles → Text → Font to JetBrains Mono Herdr/);
  for (const ok of [{ normal: 'JetBrainsMonoHerdr-Regular 13', nonAscii: null }, { normal: 'Monaco 12', nonAscii: 'HerdrAgentIconsMax 12' }, null]) assert.doesNotMatch(await doctor(ok), /empty boxes/, JSON.stringify(ok));
});
