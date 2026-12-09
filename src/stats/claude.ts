// Claude Code usage from ~/.claude/projects/**/*.jsonl (main transcripts, then
// <session>/subagents/agent-<id>.jsonl), read by structure only (see common.ts).
//   Turn: from one real prompt to the next, kept when an assistant message follows (the method
//     behind docs/05's numbers). A real prompt is a non-sidechain, non-meta user row with
//     promptSource typed/queued/suggestion_accepted/sdk; older rows without promptSource count
//     when they are plain text or a slash command.
//   Changed files and lines: Edit/Write results (filePath, structuredPatch, or a created file's
//     content) and Bash results' bashEditDiff (changedFiles; files[] with hunks for the lines). A subagent's
//     edits count for the turn that started it (its Agent result names the agentId).
//   Tokens: message.usage, once per message.id (a message's rows repeat it per content block).
//   Slash commands: from ~/.claude/history.jsonl when it exists (it also has the commands that
//     never reach a transcript, such as /resume and /exit), else the transcripts' <command-name>.
// Rows copied into a fork are counted once: prompts by uuid, messages by id, tool calls by id.
import fs from 'node:fs';
import path from 'node:path';
import type { Counts, Scan, TurnSize, Window } from './common.ts';
import { GIT_SYNC, OTHER, addUsage, bump, commandLabel, diffLines, emptyStats, inWindow, jsonlFiles, label, num, rows, textLines } from './common.ts';

const SOURCES = new Set(['typed', 'queued', 'suggestion_accepted', 'sdk']);
/** Lead tags of user rows that are not prompts: tool and command output, notifications, reminders, `!` bash mode. */
const NOT_PROMPT = new Set(['bash-input', 'bash-stdout', 'bash-stderr', 'local-command-stdout', 'local-command-stderr', 'local-command-caveat', 'task-notification', 'system-reminder']);
const AGENT_TOOLS = new Set(['Agent', 'Task']);

function leadTag(content: unknown): string | null {
  const text = typeof content === 'string' ? content : Array.isArray(content) ? (content.find((x: any) => x?.type === 'text')?.text ?? '') : '';
  return /^\s*<([a-z][\w-]*)>/.exec(typeof text === 'string' ? text : '')?.[1] ?? null;
}

export function isRealPrompt(r: any): boolean {
  if (r?.type !== 'user' || r.isSidechain || r.isMeta || r.isCompactSummary || r.toolUseResult !== undefined) return false;
  const c = r.message?.content;
  if (Array.isArray(c) && (c.some((x: any) => x?.type === 'tool_result') || !c.some((x: any) => x?.type === 'text' || x?.type === 'image'))) return false;
  if (typeof c !== 'string' && !Array.isArray(c)) return false;
  const lead = leadTag(c);
  if (lead && NOT_PROMPT.has(lead)) return false;
  if (typeof r.promptSource === 'string') return SOURCES.has(r.promptSource);
  return !lead || lead === 'command-name' || lead === 'command-message';
}

/** The slash command a user row ran, as "/name" (arguments are never read), or null. */
function slashCommand(r: any): string | null {
  const c = r?.message?.content;
  const text = typeof c === 'string' ? c : Array.isArray(c) ? c.map((x: any) => (x?.type === 'text' ? x.text : '')).join('') : '';
  const m = /<command-name>\s*\/?([^<\s]{1,80})\s*<\/command-name>/.exec(text);
  return m ? commandLabel(`/${m[1]}`) : null;
}

type Acc = { start: number; counted: boolean; assistant: boolean; files: Set<string>; extra: number; lines: number; gitSync: boolean; session: string };

/** Files and lines an Edit/Write or Bash result changed, added to the turn (paths stay in memory). */
function edits(t: any, acc: Acc): void {
  if (!t || typeof t !== 'object' || Array.isArray(t)) return;
  if (typeof t.filePath === 'string' && (Array.isArray(t.structuredPatch) || t.type === 'create')) {
    acc.files.add(t.filePath);
    acc.lines += Array.isArray(t.structuredPatch) && t.structuredPatch.length ? t.structuredPatch.reduce((n: number, h: any) => n + diffLines(h?.lines), 0) : textLines(t.content);
  }
  const d = t.bashEditDiff;
  if (d && typeof d === 'object') {
    for (const f of Array.isArray(d.files) ? d.files : []) {
      if (typeof f?.filePath === 'string') acc.files.add(f.filePath);
      for (const h of Array.isArray(f?.hunks) ? f.hunks : []) acc.lines += diffLines(h?.lines);
    }
    // changedFiles lists every changed file; files[] only the first ones, with hunks, and moreFiles
    // counts the rest. So moreFiles adds files only when changedFiles is missing.
    if (Array.isArray(d.changedFiles)) {
      for (const p of d.changedFiles) if (typeof p === 'string') acc.files.add(p);
    } else acc.extra += num(d.moreFiles);
  }
}

export function scanClaude(projectsDir: string, w: Window): Scan {
  const stats = emptyStats();
  const cwds = new Set<string>();
  const files = jsonlFiles(projectsDir, w.from);
  const isSub = (f: string): boolean => path.basename(path.dirname(f)) === 'subagents';
  const seenPrompt = new Set<string>();
  const seenMsg = new Set<string>();
  const seenTool = new Set<string>();
  const turns: Acc[] = [];
  const byAgentId = new Map<string, Acc>();
  const sessions = new Set<string>();
  const ghost = (): Acc => ({ start: NaN, counted: false, assistant: false, files: new Set(), extra: 0, lines: 0, gitSync: false, session: '' });

  const assistant = (r: any, acc: Acc | null): void => {
    const ts = Date.parse(r.timestamp);
    const m = r.message ?? {};
    if (acc) acc.assistant = true;
    if (typeof m.id === 'string' && !seenMsg.has(m.id)) {
      seenMsg.add(m.id);
      const u = m.usage;
      if (inWindow(ts, w) && u && typeof m.model === 'string' && m.model !== '<synthetic>') {
        addUsage(stats.models, label(m.model), { input: num(u.input_tokens), output: num(u.output_tokens), cacheRead: num(u.cache_read_input_tokens), cacheWrite: num(u.cache_creation_input_tokens) });
      }
    }
    for (const b of Array.isArray(m.content) ? m.content : []) {
      if (b?.type !== 'tool_use') continue;
      if (b.name === 'Bash' && acc && typeof b.input?.command === 'string' && GIT_SYNC.test(b.input.command)) acc.gitSync = true;
      if (typeof b.id === 'string') {
        if (seenTool.has(b.id)) continue;
        seenTool.add(b.id);
      }
      if (!inWindow(ts, w)) continue;
      const name = label(b.name);
      stats.toolCalls++;
      bump(stats.tools, name);
      if (b.name === 'Skill') bump(stats.skills, label(b.input?.skill));
      if (AGENT_TOOLS.has(b.name)) bump(stats.subagents, b.input?.subagent_type === undefined ? 'general-purpose' : label(b.input.subagent_type));
    }
  };

  for (const f of files.filter((x) => !isSub(x))) {
    stats.files++;
    let cur: Acc | null = null;
    for (const r of rows(f)) {
      if (typeof r.cwd === 'string') cwds.add(r.cwd);
      if (r.type === 'assistant') assistant(r, r.isSidechain ? null : cur);
      if (r.type !== 'user' || r.isSidechain) continue;
      if (isRealPrompt(r)) {
        const ts = Date.parse(r.timestamp);
        const key = typeof r.uuid === 'string' ? r.uuid : null;
        if (key && seenPrompt.has(key)) cur = ghost();
        else {
          if (key) seenPrompt.add(key);
          cur = { start: ts, counted: inWindow(ts, w), assistant: false, files: new Set(), extra: 0, lines: 0, gitSync: false, session: typeof r.sessionId === 'string' ? r.sessionId : f };
          turns.push(cur);
          const cmd = slashCommand(r);
          if (cmd && cur.counted) bump(stats.commands, cmd);
        }
      }
      if (cur && r.toolUseResult !== undefined) {
        edits(r.toolUseResult, cur);
        const id = r.toolUseResult?.agentId;
        if (typeof id === 'string') byAgentId.set(id, cur);
      }
    }
  }

  for (const f of files.filter(isSub)) {
    stats.files++;
    const fromName = /^agent-(.+)\.jsonl$/.exec(path.basename(f))?.[1];
    let parent: Acc | null = null;
    for (const r of rows(f)) {
      parent ??= byAgentId.get(typeof r.agentId === 'string' ? r.agentId : (fromName ?? '')) ?? null;
      if (r.type === 'assistant') assistant(r, parent);
      if (r.type === 'user' && parent && r.toolUseResult !== undefined) edits(r.toolUseResult, parent);
    }
  }

  const sizes: TurnSize[] = [];
  for (const t of turns) {
    if (!t.counted || !t.assistant) continue;
    stats.turns++;
    sessions.add(t.session);
    sizes.push({ agent: 'claude', start: t.start, files: t.files.size + t.extra, lines: t.lines, gitSync: t.gitSync });
  }
  stats.sessions = sessions.size;
  return { stats, turns: sizes, cwds };
}

/**
 * Slash commands typed in the window, from history.jsonl: only the first word of an entry that
 * starts with "/", and only when it looks like a command; a word that names a folder at the root
 * of the disk (/tmp, /Users) is a path someone typed, so it counts as <other>. Null when there is
 * no history file.
 */
export function historyCommands(file: string, w: Window, isRootDir: (name: string) => boolean = (n) => fs.existsSync(`/${n}`)): Counts | null {
  if (!fs.existsSync(file)) return null;
  const out: Counts = {};
  for (const r of rows(file)) {
    if (typeof r.display !== 'string' || r.display[0] !== '/' || !inWindow(Number(r.timestamp), w)) continue;
    const word = /^\/(\S{1,80})/.exec(r.display)?.[1] ?? '';
    const name = commandLabel(`/${word}`);
    bump(out, name !== OTHER && isRootDir(word) ? OTHER : name);
  }
  return out;
}
