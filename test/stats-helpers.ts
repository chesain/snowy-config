// Invented Claude transcripts and Codex rollouts for `snowy stats`. They copy only the real
// files' structure (row types, field names, nesting); every value is made up. MARK sits in
// every text field (prompts, replies, titles, commands, paths, tool output), so a test can
// assert that no transcript text reaches the output.
import fs from 'node:fs';
import path from 'node:path';

export const MARK = 'ZQXMARKERQZX';
const DAY = 86_400_000;
export const at = (now: Date, daysAgo: number, min = 0): string => new Date(now.getTime() - daysAgo * DAY + min * 60_000).toISOString();

export function writeJsonl(file: string, rows: any[]): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
}

const usage = { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 100, cache_creation_input_tokens: 5, service_tier: 'standard' };

/** Claude rows for one session. `turns` describe each prompt; ids are unique per (session, i). */
export function claudeSession(o: { session: string; cwd: string; now: Date; turns: { daysAgo: number; kind?: 'plain' | 'command' | 'old'; edits?: number; lines?: number; /** of the edits, how many only changedFiles lists (files[] omits them; moreFiles counts them) */ more?: number; gitPull?: boolean; reply?: boolean; model?: string; skill?: string; agent?: string }[] }): any[] {
  const base = { sessionId: o.session, cwd: o.cwd, version: '2.1.340', gitBranch: 'main', userType: 'external', entrypoint: 'cli', isSidechain: false };
  const rows: any[] = [{ type: 'custom-title', customTitle: `${MARK} title`, sessionId: o.session }, { type: 'ai-title', aiTitle: `${MARK} ai title`, sessionId: o.session }];
  o.turns.forEach((t, i) => {
    const id = `${o.session.slice(0, 8)}-${i}`;
    const ts = (m: number): string => at(o.now, t.daysAgo, m);
    const content =
      t.kind === 'command'
        ? `<command-message>snowy:plan</command-message>\n<command-name>/snowy:plan</command-name>\n<command-args>${MARK} goal</command-args>`
        : `please ${MARK} fix it`;
    rows.push({ ...base, type: 'user', uuid: `u-${id}`, parentUuid: null, timestamp: ts(0), promptId: `p-${id}`, ...(t.kind === 'old' ? {} : { promptSource: 'typed' }), message: { role: 'user', content } });
    if (t.reply === false) return;
    const tools: any[] = [];
    const results: any[] = [];
    if (t.edits) {
      const files = Array.from({ length: t.edits }, (_, k) => `${o.cwd}/${MARK}-${i}-${k}.ts`);
      const per = Math.max(1, Math.floor((t.lines ?? t.edits) / t.edits));
      tools.push({ type: 'tool_use', id: `tu-${id}-bash`, name: 'Bash', input: { command: t.gitPull ? `git pull origin main # ${MARK}` : `sed -i s/a/${MARK}/ x`, description: MARK } });
      const listed = files.slice(0, files.length - (t.more ?? 0));
      const diff = { files: listed.map((f) => ({ filePath: f, created: false, deleted: false, hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: per, lines: Array.from({ length: per }, () => `+${MARK}`) }] })), changedFiles: files, ...(t.more ? { moreFiles: t.more } : {}) };
      results.push({ tool_use_id: `tu-${id}-bash`, toolUseResult: { stdout: MARK, stderr: '', interrupted: false, isImage: false, noOutputExpected: false, bashEditDiff: diff } });
    }
    if (t.skill) tools.push({ type: 'tool_use', id: `tu-${id}-skill`, name: 'Skill', input: { skill: t.skill, args: MARK } });
    if (t.agent) {
      tools.push({ type: 'tool_use', id: `tu-${id}-agent`, name: 'Agent', input: { description: MARK, prompt: MARK, subagent_type: t.agent } });
      results.push({ tool_use_id: `tu-${id}-agent`, toolUseResult: { agentId: `ag${i}`, status: 'completed', prompt: MARK, description: MARK } });
    }
    const msg = { id: `msg-${id}`, role: 'assistant', model: t.model ?? 'claude-opus-5-5', usage, stop_reason: 'tool_use' };
    // one row per content block, the message id and usage repeated (as Claude Code writes them)
    rows.push({ ...base, type: 'assistant', uuid: `a-${id}-0`, timestamp: ts(1), requestId: `req-${id}`, message: { ...msg, content: [{ type: 'thinking', thinking: MARK }] } });
    for (const [k, b] of tools.entries()) rows.push({ ...base, type: 'assistant', uuid: `a-${id}-t${k}`, timestamp: ts(1), requestId: `req-${id}`, message: { ...msg, content: [b] } });
    for (const [k, r] of results.entries()) rows.push({ ...base, type: 'user', uuid: `r-${id}-${k}`, timestamp: ts(2), toolUseResult: r.toolUseResult, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: r.tool_use_id, content: MARK }] } });
    rows.push({ ...base, type: 'assistant', uuid: `a-${id}-end`, timestamp: ts(3), message: { id: `msg-${id}-end`, role: 'assistant', model: t.model ?? 'claude-opus-5-5', usage, content: [{ type: 'text', text: `${MARK} done` }] } });
    rows.push({ ...base, type: 'system', subtype: 'turn_duration', durationMs: 1000, timestamp: ts(3), isMeta: false });
  });
  // rows that are not prompts: a task notification, a meta (skill) row, `!` bash mode, a prompt with no reply
  rows.push({ ...base, type: 'user', uuid: `n-${o.session}`, timestamp: at(o.now, 0, -30), promptSource: 'system', message: { role: 'user', content: `<task-notification>${MARK}</task-notification>` } });
  rows.push({ ...base, type: 'user', uuid: `m-${o.session}`, timestamp: at(o.now, 0, -29), isMeta: true, message: { role: 'user', content: [{ type: 'text', text: MARK }] } });
  rows.push({ ...base, type: 'user', uuid: `b-${o.session}`, timestamp: at(o.now, 0, -28), promptSource: 'typed', message: { role: 'user', content: `<bash-input>${MARK}</bash-input>` } });
  rows.push({ type: 'last-prompt', lastPrompt: MARK, sessionId: o.session });
  return rows;
}

/** A subagent transcript: one Write that creates a file of `lines` lines. */
export function claudeSubagent(o: { session: string; agentId: string; cwd: string; now: Date; daysAgo: number; lines: number }): any[] {
  const base = { sessionId: o.session, agentId: o.agentId, cwd: o.cwd, isSidechain: true, version: '2.1.340' };
  const content = Array.from({ length: o.lines }, () => MARK).join('\n') + '\n';
  return [
    { ...base, type: 'user', uuid: `s-${o.agentId}-0`, timestamp: at(o.now, o.daysAgo, 1), message: { role: 'user', content: MARK } },
    { ...base, type: 'assistant', uuid: `s-${o.agentId}-1`, timestamp: at(o.now, o.daysAgo, 1), message: { id: `msg-sub-${o.agentId}`, role: 'assistant', model: 'claude-sonnet-5-5', usage, content: [{ type: 'tool_use', id: `tu-sub-${o.agentId}`, name: 'Write', input: { file_path: `${o.cwd}/${MARK}.ts`, content } }] } },
    { ...base, type: 'user', uuid: `s-${o.agentId}-2`, timestamp: at(o.now, o.daysAgo, 2), toolUseResult: { type: 'create', filePath: `${o.cwd}/${MARK}-new.ts`, content, structuredPatch: [], originalFile: null }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `tu-sub-${o.agentId}`, content: MARK }] } },
  ];
}

/** One Codex user thread: turn t1 changes 2 files (4 lines), t2 runs `git pull`, t3 has no user message. */
export function codexRollout(o: { id: string; cwd: string; now: Date; daysAgo: number }): any[] {
  let ord = 0;
  const row = (type: string, payload: any, m: number): any => ({ timestamp: at(o.now, o.daysAgo, m), ordinal: ord++, type, payload });
  const tokens = (total: number[], last: number[], m: number): any => row('event_msg', { type: 'token_count', info: { total_token_usage: { input_tokens: total[0], cached_input_tokens: total[1], output_tokens: total[2], reasoning_output_tokens: 0, total_tokens: total[0] + total[2], cache_write_input_tokens: 0 }, last_token_usage: { input_tokens: last[0], cached_input_tokens: last[1], output_tokens: last[2], reasoning_output_tokens: 0, total_tokens: last[0] + last[2], cache_write_input_tokens: 0 }, model_context_window: 100000 }, rate_limits: null }, m);
  return [
    row('session_meta', { id: o.id, session_id: o.id, timestamp: at(o.now, o.daysAgo), cwd: o.cwd, originator: 'codex-tui', cli_version: '0.175.0', source: 'cli', thread_source: 'user', model_provider: 'openai', base_instructions: { text: MARK } }, 0),
    row('turn_context', { turn_id: 't1', cwd: o.cwd, model: 'gpt-6.2-astra', effort: 'xhigh', approval_policy: 'on-request', summary: 'auto' }, 0),
    row('event_msg', { type: 'task_started', turn_id: 't1', started_at: 1, model_context_window: 100000, collaboration_mode_kind: 'default' }, 0),
    row('event_msg', { type: 'item_completed', turn_id: 't1', thread_id: o.id, item: { type: 'UserMessage', id: 'i1', content: [{ type: 'text', text: `${MARK} please` }] } }, 0),
    row('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: MARK }] }, 0),
    row('response_item', { type: 'function_call', name: 'exec_command', call_id: 'c1', arguments: JSON.stringify({ cmd: `cat ~/.codex/skills/lean-build/SKILL.md ${MARK}` }) }, 1),
    row('response_item', { type: 'custom_tool_call', name: 'apply_patch', call_id: 'c2', status: 'completed', input: `*** Begin Patch\n*** Update File: ${MARK}/a.py\n@@\n-old\n+new ${MARK}\n*** End Patch` }, 1),
    row('event_msg', { type: 'item_completed', turn_id: 't1', thread_id: o.id, item: { type: 'FileChange', id: 'i2', status: 'completed', changes: { [`${o.cwd}/${MARK}/a.py`]: { type: 'update', unified_diff: `--- a/a.py\n+++ b/a.py\n@@ -1 +1 @@\n-old\n+new ${MARK}\n`, move_path: null }, [`${o.cwd}/${MARK}/b.py`]: { type: 'add', content: `${MARK}\ny\n` } } } }, 1),
    tokens([1000, 800, 50], [1000, 800, 50], 2),
    tokens([1000, 800, 50], [1000, 800, 50], 2), // the same count sent twice
    row('event_msg', { type: 'task_complete', turn_id: 't1', last_agent_message: MARK, duration_ms: 1000 }, 2),
    row('turn_context', { turn_id: 't2', cwd: o.cwd, model: 'gpt-6.2-astra', effort: 'xhigh' }, 3),
    row('event_msg', { type: 'task_started', turn_id: 't2', started_at: 2 }, 3),
    row('event_msg', { type: 'item_completed', turn_id: 't2', thread_id: o.id, item: { type: 'UserMessage', id: 'i3', content: [{ type: 'text', text: MARK }] } }, 3),
    row('response_item', { type: 'function_call', name: 'exec_command', call_id: 'c3', arguments: JSON.stringify({ cmd: `git pull # ${MARK}` }) }, 3),
    row('response_item', { type: 'function_call', name: 'spawn_agent', call_id: 'c4', arguments: JSON.stringify({ agent_type: 'explorer', message: MARK, task_name: MARK }) }, 3),
    tokens([2000, 1600, 90], [1000, 800, 40], 4),
    row('turn_context', { turn_id: 't3', cwd: o.cwd, model: 'gpt-6.2-astra', effort: 'xhigh' }, 5),
    row('event_msg', { type: 'task_started', turn_id: 't3', started_at: 3 }, 5),
    row('inter_agent_communication_metadata', { trigger_turn: true }, 5),
  ];
}

/** A subagent thread whose first rows replay the parent's history (below subagent_history_start_ordinal). */
export function codexSubagent(o: { id: string; parent: string; now: Date; daysAgo: number }): any[] {
  const r = (ordinal: number, type: string, payload: any): any => ({ timestamp: at(o.now, o.daysAgo, 6), ordinal, type, payload });
  return [
    r(0, 'session_meta', { id: o.id, session_id: o.id, cwd: `/tmp/${MARK}`, source: { subagent: { thread_spawn: { parent_thread_id: o.parent, depth: 1 } } }, thread_source: 'subagent', agent_role: 'explorer', parent_thread_id: o.parent, subagent_history_start_ordinal: 3, base_instructions: { text: MARK } }),
    r(1, 'response_item', { type: 'function_call', name: 'exec_command', call_id: 'replayed-1', arguments: JSON.stringify({ cmd: MARK }) }),
    r(2, 'event_msg', { type: 'token_count', info: { total_token_usage: { input_tokens: 9999, cached_input_tokens: 0, output_tokens: 9999 }, last_token_usage: { input_tokens: 9999, cached_input_tokens: 0, output_tokens: 9999 } } }),
    r(3, 'turn_context', { turn_id: 's1', cwd: `/tmp/${MARK}`, model: 'gpt-6.2-sol', effort: 'xhigh' }),
    r(4, 'response_item', { type: 'function_call', name: 'exec_command', call_id: 'c5', arguments: JSON.stringify({ cmd: MARK }) }),
    r(5, 'event_msg', { type: 'token_count', info: { total_token_usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 10 }, last_token_usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 10 } } }),
  ];
}
