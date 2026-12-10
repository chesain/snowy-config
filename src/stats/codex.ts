// Codex usage from <each Codex home>/sessions/**/rollout-*.jsonl, read by structure only (see common.ts).
//   Thread: one rollout (session_meta.id). Subagent threads (source {subagent: …}, or
//     thread_source subagent / guardian_review) count as subagents by agent_role; their rows
//     before subagent_history_start_ordinal are the parent's history, replayed, and skipped.
//   Turn: a turn_id with a UserMessage item in a user thread (rollouts older than item events:
//     every task_started / turn_context turn_id).
//   Changed files and lines: FileChange items of the turn (update: unified_diff; add and
//     delete: content), else the turn's apply_patch inputs.
//   Tokens: each token_count's last_token_usage, skipped when total_token_usage didn't move
//     (the same count re-sent), on the model of the latest turn_context. Codex's input_tokens
//     includes cached_input_tokens, so input here is the uncached part.
//   Skills: a thread that read <name>/SKILL.md used skill <name>, once per thread.
import path from 'node:path';
import type { Scan, TurnSize, Window } from './common.ts';
import { GIT_SYNC, OTHER, addUsage, bump, diffLines, emptyStats, inWindow, jsonlFiles, label, num, rows, textLines } from './common.ts';

const CALLS = new Set(['function_call', 'custom_tool_call', 'local_shell_call']);
const SKILL_MD = /([A-Za-z0-9][\w.-]{0,63})\/SKILL\.md\b/g;

type T = { start: number; user: boolean; fileChange: boolean; files: Set<string>; lines: number; patchFiles: Set<string>; patchLines: number; gitSync: boolean };

/** Files and +/- lines of an apply_patch input (Codex's patch envelope). */
function patchStats(text: string, t: T): void {
  for (const l of text.split('\n')) {
    const m = /^\*\*\* (?:(?:Update|Add|Delete) File|Move to): (.+)$/.exec(l);
    if (m) t.patchFiles.add(m[1].trim());
    else if ((l[0] === '+' || l[0] === '-') && !l.startsWith('***')) t.patchLines++;
  }
}

export function scanCodex(sessionsDirs: string[], w: Window): Scan {
  const stats = emptyStats();
  const cwds = new Set<string>();
  const sizes: TurnSize[] = [];
  const seenThread = new Set<string>();
  const seenCall = new Set<string>();
  const sessions = new Set<string>();
  for (const f of sessionsDirs.flatMap((d) => jsonlFiles(d, w.from)).filter((x) => path.basename(x).startsWith('rollout-'))) {
    const all = rows(f);
    const meta = all.find((r) => r.type === 'session_meta')?.payload ?? {};
    const id = typeof meta.id === 'string' ? meta.id : f;
    if (seenThread.has(id)) continue;
    seenThread.add(id);
    stats.files++;
    const src = meta.source;
    const sub = (src && typeof src === 'object' && 'subagent' in src) || meta.thread_source === 'subagent' || meta.thread_source === 'guardian_review';
    const from = typeof meta.subagent_history_start_ordinal === 'number' ? meta.subagent_history_start_ordinal : null;
    if (typeof meta.cwd === 'string') cwds.add(meta.cwd);
    const turns = new Map<string, T>();
    const turn = (tid: string, ts: number): T => {
      let t = turns.get(tid);
      if (!t) turns.set(tid, (t = { start: ts, user: false, fileChange: false, files: new Set(), lines: 0, patchFiles: new Set(), patchLines: 0, gitSync: false }));
      return t;
    };
    let model = OTHER;
    let cur: string | null = null;
    let prevTotal = '';
    let items = false;
    let active = false;
    const skills = new Set<string>();
    for (const r of all) {
      if (from !== null && typeof r.ordinal === 'number' && r.ordinal < from) continue;
      const ts = Date.parse(r.timestamp);
      if (inWindow(ts, w)) active = true;
      const p = r.payload ?? {};
      if (r.type === 'turn_context') {
        if (typeof p.model === 'string') model = label(p.model);
        if (typeof p.cwd === 'string') cwds.add(p.cwd);
        if (typeof p.turn_id === 'string') turn((cur = p.turn_id), ts);
      } else if (r.type === 'event_msg' && p.type === 'task_started' && typeof p.turn_id === 'string') {
        turn((cur = p.turn_id), ts);
      } else if (r.type === 'event_msg' && p.type === 'token_count' && p.info) {
        const total = JSON.stringify(p.info.total_token_usage ?? null);
        if (total === prevTotal) continue;
        prevTotal = total;
        const u = p.info.last_token_usage;
        if (!u || !inWindow(ts, w)) continue;
        const cached = num(u.cached_input_tokens);
        addUsage(stats.models, model, { input: Math.max(0, num(u.input_tokens) - cached), cacheRead: cached, cacheWrite: num(u.cache_write_input_tokens), output: num(u.output_tokens) });
      } else if (r.type === 'event_msg' && p.type === 'item_completed') {
        items = true;
        const it = p.item;
        const tid = typeof p.turn_id === 'string' ? p.turn_id : cur;
        if (!tid) continue;
        if (it?.type === 'UserMessage') turn(tid, ts).user = true;
        if (it?.type === 'FileChange' && it.changes && typeof it.changes === 'object') {
          const t = turn(tid, ts);
          t.fileChange = true;
          for (const [k, v] of Object.entries<any>(it.changes)) {
            t.files.add(k);
            if (typeof v?.move_path === 'string') t.files.add(v.move_path);
            t.lines += v?.type === 'update' ? diffLines(v.unified_diff) : textLines(v?.content);
          }
        }
      } else if (r.type === 'response_item' && CALLS.has(p.type)) {
        const call = typeof p.call_id === 'string' ? p.call_id : null;
        if (call && seenCall.has(call)) continue;
        if (call) seenCall.add(call);
        const name = p.type === 'local_shell_call' ? 'local_shell' : label(p.name);
        const text = p.type === 'custom_tool_call' ? p.input : p.type === 'function_call' ? p.arguments : JSON.stringify(p.action ?? null);
        if (typeof text === 'string') {
          if (cur && GIT_SYNC.test(text)) turn(cur, ts).gitSync = true;
          if (cur && p.name === 'apply_patch') patchStats(text, turn(cur, ts));
          for (const m of text.matchAll(SKILL_MD)) skills.add(label(m[1]));
        }
        if (!inWindow(ts, w)) continue;
        stats.toolCalls++;
        bump(stats.tools, name);
      }
    }
    if (active) for (const s of skills) bump(stats.skills, s);
    if (sub) {
      if (active) bump(stats.subagents, meta.agent_role !== undefined ? label(meta.agent_role) : meta.thread_source === 'guardian_review' ? 'guardian-review' : 'default');
      continue;
    }
    for (const t of turns.values()) {
      if ((items && !t.user) || !inWindow(t.start, w)) continue;
      stats.turns++;
      sessions.add(id);
      sizes.push({ agent: 'codex', start: t.start, files: t.fileChange ? t.files.size : t.patchFiles.size, lines: t.fileChange ? t.lines : t.patchLines, gitSync: t.gitSync });
    }
  }
  stats.sessions = sessions.size;
  return { stats, turns: sizes, cwds };
}
