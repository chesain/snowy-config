// snowy.event.v1: the one event shape every consumer sees (docs/03 §The event pipeline).
// An envelope holds no prompt, tool input, tool output or message text: only ids, paths,
// tool names, enum values, sha256 prefixes and sizes. That makes it safe to log and stream.
// Consumers that need the native payload get it next to the envelope, in memory only.
import crypto from 'node:crypto';

export type Agent = 'claude' | 'codex';
export const AGENTS: Agent[] = ['claude', 'codex'];

export const EVENTS = [
  'session.start',
  'turn.start',
  'tool.pre',
  'tool.post',
  'tool.fail',
  'permission.request',
  'needs.input',
  'subagent.start',
  'subagent.stop',
  'turn.end',
  'turn.fail',
  'turn.interrupt',
  'compact.pre',
  'compact.post',
  'session.end',
] as const;
/** `native` = a known or unknown native event with no snowy name (kept, never dropped) */
export type EventName = (typeof EVENTS)[number] | 'native';

export type ToolClass = 'edit' | 'bash' | 'read' | 'mcp' | 'agent' | 'other';

export type Repo = { root: string; worktree: string; branch: string | null; key: string };

export type Term = { herdr_pane: string | null; iterm_session: string | null; tmux_pane: string | null; tty: string | null };

export type EventV1 = {
  v: 1;
  /** sortable, unique per daemon (ULID) */
  id: string;
  ts: string;
  /** per session, starts at 1 */
  seq: number;
  agent: Agent;
  agent_version: string | null;
  event: EventName;
  native: string;
  session: { id: string; source: string | null; transcript: string | null };
  turn: { n: number; id: string | null };
  subagent: { id: string; type: string | null; transcript: string | null } | null;
  cwd: string;
  repo: Repo | null;
  tool: { name: string; class: ToolClass; files: string[]; use_id: string | null; mcp_server: string | null } | null;
  term: Term;
  timing: { client_start: string | null; recv: string; reply_ms?: number };
  /** enum-like native values that are safe to keep: source, reason, trigger, notification_type, permission_mode, model, status, … */
  detail: Record<string, string | number | boolean | null>;
  /** sha256 (first 16 hex) and length of each text field; the text itself is never kept */
  text: Record<string, { sha: string; len: number }>;
  /** native field names this snowy version does not know (names only) */
  unknown: string[];
  /** set on events snowy derived itself, e.g. Claude's turn.interrupt */
  inferred?: string;
};

/** What a consumer receives: the envelope plus the native payload (never persisted by the bus). */
export type Delivered = { event: EventV1; raw: Record<string, any> };

// ---------- ids ----------

const B32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
let lastMs = -1;
let lastRand: number[] = [];

/** Monotonic ULID: 48-bit ms time + 80 random bits, incremented within the same ms. */
export function ulid(now: number = Date.now()): string {
  let rand: number[];
  if (now <= lastMs && lastRand.length) {
    now = lastMs;
    rand = lastRand.slice();
    for (let i = rand.length - 1; i >= 0; i--) {
      if (rand[i] < 31) {
        rand[i]++;
        break;
      }
      rand[i] = 0;
    }
  } else {
    const bytes = crypto.randomBytes(16);
    rand = Array.from({ length: 16 }, (_, i) => bytes[i] & 31);
  }
  lastMs = now;
  lastRand = rand;
  let t = '';
  let n = now;
  for (let i = 0; i < 10; i++) {
    t = B32[n % 32] + t;
    n = Math.floor(n / 32);
  }
  return t + rand.map((r) => B32[r]).join('');
}

export function textDigest(s: unknown): { sha: string; len: number } | null {
  if (s === undefined || s === null) return null;
  const str = typeof s === 'string' ? s : JSON.stringify(s);
  return { sha: crypto.createHash('sha256').update(str).digest('hex').slice(0, 16), len: str.length };
}

// ---------- tools ----------

const EDIT = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'apply_patch']);
const BASH = new Set(['Bash', 'PowerShell', 'BashOutput', 'KillShell', 'shell', 'exec_command']);
const READ = new Set(['Read', 'Grep', 'Glob', 'LS', 'NotebookRead', 'WebFetch', 'WebSearch']);
const AGENT = new Set(['Agent', 'Task', 'spawn_agent']);

export function toolClass(name: string): ToolClass {
  if (name.startsWith('mcp__')) return 'mcp';
  if (EDIT.has(name)) return 'edit';
  if (BASH.has(name)) return 'bash';
  if (READ.has(name)) return 'read';
  if (AGENT.has(name)) return 'agent';
  return 'other';
}

/** File paths named by an apply_patch body (`*** Add|Update|Delete File: p`, `*** Move to: p`). */
export function patchFiles(patch: string): string[] {
  const out: string[] = [];
  for (const m of patch.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm)) {
    const p = m[1].trim();
    if (p && !out.includes(p)) out.push(p);
  }
  return out;
}

const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

/** Files a tool call names, absolute (relative paths resolve against cwd). */
export function toolFiles(name: string, input: any, cwd: string): string[] {
  if (!input || typeof input !== 'object') return [];
  const abs = (p: string): string => (p.startsWith('/') ? p : `${cwd.replace(/\/$/, '')}/${p}`);
  const list: string[] = [];
  for (const k of ['file_path', 'notebook_path']) {
    const v = str(input[k]);
    if (v) list.push(v);
  }
  if ((name === 'Grep' || name === 'Glob' || name === 'LS') && str(input.path)) list.push(input.path);
  if (name === 'apply_patch') {
    const body = str(input.command) ?? str(input.patch) ?? str(input.input);
    if (body) list.push(...patchFiles(body));
  }
  return [...new Set(list.map(abs))];
}
