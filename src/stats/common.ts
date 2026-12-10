// Shared pieces of `snowy stats`: the per-agent tallies, the turn-size rows, and the guards
// that keep transcript text out of the output.
// Privacy rule: transcripts are read for their structure only. Prompt, message, title,
// command and path text is looked at in memory (to find turn boundaries, count changed
// files and lines, spot git pulls) and then dropped. The only strings that leave these
// modules are names that pass `label()`: tool, skill, command, subagent and model names.
import { readJsonl } from '../core/jsonfile.ts';

export type Counts = Record<string, number>;
export type Usage = { messages: number; input: number; output: number; cacheRead: number; cacheWrite: number };

/** One turn: when it started, how many files and changed lines it touched, and whether it was a git pull, merge or similar. */
export type TurnSize = { agent: 'claude' | 'codex'; start: number; files: number; lines: number; gitSync: boolean };

export type AgentStats = {
  /** transcript files read (changed inside the window) */
  files: number;
  sessions: number;
  turns: number;
  toolCalls: number;
  tools: Counts;
  skills: Counts;
  /** slash commands typed (Claude only; Codex records none) */
  commands: Counts;
  subagents: Counts;
  models: Record<string, Usage>;
};

export type Scan = { stats: AgentStats; turns: TurnSize[]; /** working folders seen, for finding plans; never printed */ cwds: Set<string> };

export const emptyStats = (): AgentStats => ({ files: 0, sessions: 0, turns: 0, toolCalls: 0, tools: {}, skills: {}, commands: {}, subagents: {}, models: {} });

const NAME = /^[A-Za-z0-9_][\w.:@+-]{0,99}$/;
const COMMAND = /^\/[A-Za-z0-9][\w.:-]{0,79}$/;
/** Names bigger than a label (spaces, slashes, quotes, newlines) are never kept: they could be prompt or path text. */
export const OTHER = '<other>';

export function label(v: unknown): string {
  return typeof v === 'string' && NAME.test(v) ? v : OTHER;
}

export function commandLabel(v: unknown): string {
  return typeof v === 'string' && COMMAND.test(v) ? v : OTHER;
}

export function bump(c: Counts, k: string, n = 1): void {
  c[k] = (c[k] ?? 0) + n;
}

export function addUsage(models: Record<string, Usage>, model: string, u: Omit<Usage, 'messages'>, messages = 1): void {
  const m = (models[model] ??= { messages: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  m.messages += messages;
  m.input += u.input;
  m.output += u.output;
  m.cacheRead += u.cacheRead;
  m.cacheWrite += u.cacheWrite;
}

export const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);

/** A pull, merge or other HEAD-moving git command: such turns are `git-sync` and stay out of the thresholds (docs/05). */
export const GIT_SYNC = /\bgit\s+(?:-C\s+\S+\s+)?(?:pull|merge|rebase|checkout|switch|cherry-pick|reset\s+--hard|stash\s+(?:pop|apply))\b/;

/** Added plus removed lines: hunk lines ("+x", "-y") as an array, or unified diff text, whose ---/+++ headers before a hunk are not lines. */
export function diffLines(lines: unknown): number {
  if (Array.isArray(lines)) return lines.filter((l) => typeof l === 'string' && (l[0] === '+' || l[0] === '-')).length;
  if (typeof lines !== 'string') return 0;
  let n = 0;
  let inHunk = false;
  for (const l of lines.split('\n')) {
    if (l.startsWith('@@')) inHunk = true;
    else if (l.startsWith('diff ')) inHunk = false;
    else if ((l[0] === '+' || l[0] === '-') && (inHunk || !/^(\+\+\+|---) /.test(l))) n++;
  }
  return n;
}

export const textLines = (s: unknown): number => (typeof s === 'string' && s.length ? s.split('\n').length - (s.endsWith('\n') ? 1 : 0) : 0);

/** Every .jsonl file under a folder changed inside the window (older files can't hold rows in it). */
export { listJsonl as jsonlFiles } from '../safety/doctor.ts';

/** Parsed rows of a JSONL file (torn lines skipped), objects only. */
export const rows = (file: string): any[] => (readJsonl(file) ?? []).filter((r) => r && typeof r === 'object');

export type Window = { from: number; to: number };
export const inWindow = (ms: number, w: Window): boolean => Number.isFinite(ms) && ms >= w.from && ms <= w.to;
