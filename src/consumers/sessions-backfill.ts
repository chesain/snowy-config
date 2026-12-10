// Backfill and lineage sources for the sessions consumer (docs/04 §Data sources). Every reader
// takes structure only: ids, paths, enum values, numbers. No prompt, message or instruction text
// is read into the graph; the only free text kept is a session title, capped at 80 characters.
//
// Formats, verified 2026-12-08 on Claude Code 2.1.340 and Codex CLI 0.174.0:
// - `claude agents --json`: a JSON array; `cwd`, `kind` (interactive|background), `startedAt`
//   (Unix ms) always; `id`, `state` for background sessions; `pid`, `status` (busy|waiting|idle)
//   while the process lives; `sessionId`, `name` when set.
//   https://code.claude.com/docs/en/agent-view §List sessions as JSON
// - Codex `~/.codex/session_index.jsonl`: `{id, thread_name, updated_at}` per line.
// - Codex rollout `sessions/YYYY/MM/DD/rollout-<ts>-<id>.jsonl`, line 1 `{type:"session_meta",
//   payload:{id, session_id, timestamp, cwd, source, forked_from_id?, parent_thread_id?,
//   agent_role?, …}}`; a subagent thread has `source.subagent.thread_spawn{parent_thread_id,
//   depth, agent_role, …}` (and often `forked_from_id`, because it starts from the parent's history).
// - Claude transcript lines copied into a fork carry `forkedFrom{sessionId, messageUuid}`
//   (undocumented; seen in 2.1.326 transcripts).
// - Claude `<transcript dir>/<session>/subagents/agent-<id>.meta.json`: `agentType`, `finished`,
//   `spawnDepth`, `isFork`, … (undocumented).
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { readJsonl, writeJsonAtomic } from '../core/jsonfile.ts';
import type { Lineage, SessionNode, SessionStatus } from '../tree/model.ts';
import { sessionKey } from '../tree/model.ts';
import type { CodexMeta } from './sessions-graph.ts';
import { claudeAgentStatus, cleanTitle } from './sessions-graph.ts';

/** Runs `claude agents --json`, resolving its stdout. Injectable; null = never. */
export type ClaudeAgentsRunner = () => Promise<string>;

export const realClaudeAgents: ClaudeAgentsRunner = () =>
  new Promise((resolve, reject) => {
    execFile('claude', ['agents', '--json'], { timeout: 10_000, maxBuffer: 8 * 1024 * 1024 }, (err, out) => (err ? reject(err) : resolve(String(out))));
  });

export type BackfillEntry = Partial<SessionNode> & { agent: string; id: string; cwd: string; started: string; status: SessionStatus };

const isId = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{4,80}$/.test(v);
const iso = (v: unknown): string | null => {
  const t = typeof v === 'number' ? v : typeof v === 'string' ? Date.parse(v) : NaN;
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
};

/** `claude agents --json` → sessions. Entries without a session UUID are skipped. */
export function parseClaudeAgents(text: string): BackfillEntry[] {
  const list = JSON.parse(text);
  if (!Array.isArray(list)) throw new Error('claude agents --json did not print a JSON array');
  const out: BackfillEntry[] = [];
  for (const e of list) {
    if (!e || typeof e !== 'object' || !isId(e.sessionId) || typeof e.cwd !== 'string' || !path.isAbsolute(e.cwd)) continue;
    const started = iso(e.startedAt) ?? new Date(0).toISOString();
    const status = claudeAgentStatus(e);
    out.push({ agent: 'claude', id: e.sessionId, cwd: e.cwd, started, updated: started, status, title: cleanTitle(e.name), background: e.kind === 'background', origin: 'claude-agents', waiting: status === 'needs_input' ? 'roster' : null });
  }
  return out;
}

// ---------- Codex ----------

export type CodexIndexEntry = { id: string; title: string | null; updated: string };

/** session_index.jsonl: the latest line per id, updated at or after sinceMs. */
function readCodexIndex(codexDir: string, sinceMs: number): CodexIndexEntry[] {
  const by = new Map<string, CodexIndexEntry>();
  for (const o of readJsonl(path.join(codexDir, 'session_index.jsonl')) ?? []) {
    const updated = iso(o?.updated_at);
    if (!isId(o?.id) || !updated) continue;
    const prev = by.get(o.id);
    if (!prev || prev.updated <= updated) by.set(o.id, { id: o.id, title: cleanTitle(o.thread_name), updated });
  }
  return [...by.values()].filter((e) => Date.parse(e.updated) >= sinceMs);
}

/** The first line of a file, read in at most maxBytes. */
function firstLine(file: string, maxBytes = 256 * 1024): string | null {
  let fd: number;
  try {
    fd = fs.openSync(file, 'r');
  } catch {
    return null;
  }
  try {
    const buf = Buffer.alloc(maxBytes);
    const n = fs.readSync(fd, buf, 0, maxBytes, 0);
    const text = buf.toString('utf8', 0, n);
    const i = text.indexOf('\n');
    return i >= 0 ? text.slice(0, i) : n < maxBytes ? text : null;
  } finally {
    fs.closeSync(fd);
  }
}

export type CodexMetaFull = CodexMeta & { cwd: string | null; started: string | null };

/** A rollout's session_meta (structure only). */
export function readCodexMeta(rollout: string): CodexMetaFull | null {
  const line = firstLine(rollout);
  if (!line) return null;
  let o: any;
  try {
    o = JSON.parse(line);
  } catch {
    return null;
  }
  if (o?.type !== 'session_meta' || !o.payload || typeof o.payload !== 'object') return null;
  const p = o.payload;
  const spawn = p.source && typeof p.source === 'object' ? p.source.subagent : undefined;
  const ts = spawn && typeof spawn === 'object' ? spawn.thread_spawn : undefined;
  const parent = isId(ts?.parent_thread_id) ? ts.parent_thread_id : isId(p.parent_thread_id) ? p.parent_thread_id : null;
  const role = typeof ts?.agent_role === 'string' ? ts.agent_role : typeof p.agent_role === 'string' ? p.agent_role : null;
  return {
    id: isId(p.id) ? p.id : null,
    forkedFrom: isId(p.forked_from_id) ? p.forked_from_id : null,
    parentThread: parent,
    role: role && /^[A-Za-z0-9_.:-]{1,40}$/.test(role) ? role : null,
    depth: Number.isInteger(ts?.depth) ? ts.depth : null,
    subagent: spawn !== undefined && spawn !== null,
    cwd: typeof p.cwd === 'string' && path.isAbsolute(p.cwd) ? p.cwd : null,
    started: iso(p.timestamp),
  };
}

/** Find a rollout by thread id in the date folders around `around` (newest first, 8 days). */
function findRollout(codexDir: string, id: string, around: Date): string | null {
  const suffix = `-${id}.jsonl`;
  for (let i = -1; i < 8; i++) {
    const d = new Date(around.getTime() - i * 86_400_000);
    const dir = path.join(codexDir, 'sessions', String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'));
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    const hit = names.find((n) => n.startsWith('rollout-') && n.endsWith(suffix));
    if (hit) return path.join(dir, hit);
  }
  return null;
}

/** Codex sessions active since sinceMs: top-level threads only (subagent threads attach to their parent). */
export function codexBackfill(codexDir: string, now: Date, sinceMs: number): { sessions: BackfillEntry[]; subagents: { parent: string; id: string; role: string | null; depth: number | null }[] } {
  const sessions: BackfillEntry[] = [];
  const subagents: { parent: string; id: string; role: string | null; depth: number | null }[] = [];
  for (const e of readCodexIndex(codexDir, sinceMs)) {
    const file = findRollout(codexDir, e.id, new Date(e.updated));
    const m = file ? readCodexMeta(file) : null;
    if (!m || !m.cwd) continue;
    if (m.subagent && m.parentThread) {
      subagents.push({ parent: m.parentThread, id: e.id, role: m.role, depth: m.depth });
      continue;
    }
    const forked: Lineage | null = m.forkedFrom ? { session: sessionKey('codex', m.forkedFrom), turn: null, message: null, via: 'codex' } : null;
    sessions.push({ agent: 'codex', id: e.id, cwd: m.cwd, started: m.started ?? e.updated, updated: e.updated, status: 'idle', title: e.title, origin: 'codex-index', transcript: file, forked_from: forked });
  }
  void now;
  return { sessions, subagents };
}

// ---------- Claude ----------

/** Versions whose transcripts were checked for `forkedFrom` (2.1.x). Other versions are not read. */
function forkFieldVersionOk(version: string | null): boolean {
  if (!version) return true;
  const m = /^(\d+)\.(\d+)\./.exec(version);
  return !!m && Number(m[1]) === 2 && Number(m[2]) === 1;
}

/**
 * A Claude fork's parent (best effort), from the lines the fork copied from its parent.
 * - Older 2.1.x: those lines carry `forkedFrom{sessionId, messageUuid}`.
 * - 2.1.341 (checked 2026-12-09): no `forkedFrom`; every copied line gets the fork's `sessionId`,
 *   but keeps the `session_id` (and a reply its `requestSessionId`) of the session that wrote it.
 *   The parent is that id on the last copied line before the fork's own lines (so a fork of a
 *   fork names its direct parent), and the fork point that line's uuid.
 * Reads at most maxBytes from the start and keeps only those ids.
 */
export function readClaudeFork(transcript: string, version: string | null, maxBytes = 4 * 1024 * 1024): { session: string; message: string | null } | null {
  if (!forkFieldVersionOk(version)) return null;
  let fd: number;
  try {
    fd = fs.openSync(transcript, 'r');
  } catch {
    return null;
  }
  let parent: string | null = null;
  let message: string | null = null;
  let own: string | null = null;
  let copied: string | null = null;
  let copiedMsg: string | null = null;
  const msgId = (v: unknown): string | null => (typeof v === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(v) ? v : null);
  try {
    const chunk = Buffer.alloc(256 * 1024);
    let pos = 0;
    let rest = '';
    let seen = 0;
    outer: while (pos < maxBytes) {
      const n = fs.readSync(fd, chunk, 0, chunk.length, pos);
      if (n <= 0) break;
      pos += n;
      const lines = (rest + chunk.toString('utf8', 0, n)).split('\n');
      rest = lines.pop() ?? '';
      for (const line of lines) {
        seen++;
        const hasFork = line.includes('"forkedFrom"');
        const hasSource = !parent && (line.includes('"session_id"') || line.includes('"requestSessionId"'));
        if (!hasFork && !hasSource) {
          if (parent && seen > 2) break outer;
          continue;
        }
        let o: any;
        try {
          o = JSON.parse(line);
        } catch {
          continue;
        }
        if (!hasFork) {
          // the 2.1.341 layout: stop at the fork's own lines
          own ??= isId(o?.sessionId) ? o.sessionId : null;
          const src = isId(o?.session_id) ? o.session_id : isId(o?.requestSessionId) ? o.requestSessionId : null;
          if (!src || !own) continue;
          if (src === own) break outer;
          copied = src;
          copiedMsg = msgId(o?.uuid) ?? copiedMsg;
          continue;
        }
        const f = o?.forkedFrom;
        if (!f || !isId(f.sessionId)) continue;
        if (parent && f.sessionId !== parent) break outer;
        parent = f.sessionId;
        if (typeof f.messageUuid === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(f.messageUuid)) message = f.messageUuid;
      }
    }
  } finally {
    fs.closeSync(fd);
  }
  if (parent) return { session: parent, message };
  return copied ? { session: copied, message: copiedMsg } : null;
}

export type ClaudeSubMeta = { id: string; type: string | null; finished: boolean; depth: number | null; isFork: boolean };

/** `<transcript without .jsonl>/subagents/agent-<id>.meta.json` for one Claude session. */
export function readClaudeSubagents(transcript: string): ClaudeSubMeta[] {
  const dir = path.join(transcript.replace(/\.jsonl$/, ''), 'subagents');
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const out: ClaudeSubMeta[] = [];
  for (const n of names) {
    const m = /^agent-([A-Za-z0-9_-]{1,80})\.meta\.json$/.exec(n);
    if (!m) continue;
    try {
      const o = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8'));
      const type = typeof o?.agentType === 'string' && /^[A-Za-z0-9_.:@/-]{1,64}$/.test(o.agentType) ? o.agentType : null;
      out.push({ id: m[1], type, finished: o?.finished === true, depth: Number.isInteger(o?.spawnDepth) ? o.spawnDepth : null, isFork: o?.isFork === true });
    } catch {
      /* unreadable meta: skip */
    }
  }
  return out;
}

// ---------- forks snowy launches ----------

const forksDir = (stateDir: string): string => path.join(stateDir, 'sessions', 'forks');

export type ForkRecord = { v: 1; agent: string; child: string; parent: string; turn: number | null; ts: string };

/** Record a fork snowy is about to launch, so its lineage never depends on a transcript. */
export function recordFork(stateDir: string, rec: Omit<ForkRecord, 'v'>): string {
  if (!/^[a-z]+$/.test(rec.agent) || !isId(rec.child) || !isId(rec.parent)) throw new Error('recordFork: bad agent or session id');
  const file = path.join(forksDir(stateDir), `${rec.agent}-${rec.child}.json`);
  writeJsonAtomic(file, { v: 1, ...rec });
  return file;
}

export function readSpawned(stateDir: string): (agent: string, id: string) => Lineage | null {
  return (agent, id) => {
    if (!/^[a-z]+$/.test(agent) || !isId(id)) return null;
    try {
      const r = JSON.parse(fs.readFileSync(path.join(forksDir(stateDir), `${agent}-${id}.json`), 'utf8')) as ForkRecord;
      if (!isId(r.parent)) return null;
      return { session: sessionKey(agent, r.parent), turn: Number.isInteger(r.turn) ? r.turn : null, message: null, via: 'snowy' };
    } catch {
      return null;
    }
  };
}

/**
 * The command that launches a fork snowy can record. Claude: a pre-chosen session id
 * (`--session-id`) with `--resume <parent> --fork-session` (flags from `claude --help`, 2.1.340).
 * Codex records `forked_from_id` itself, so `codex fork <parent>` needs no record.
 */
export function forkArgv(agent: string, parent: string, child: string): string[] {
  if (agent === 'claude') return ['claude', '--resume', parent, '--fork-session', '--session-id', child];
  if (agent === 'codex') return ['codex', 'fork', parent];
  throw new Error(`snowy cannot fork ${agent} sessions`);
}

export function resumeArgv(agent: string, id: string): string[] {
  if (agent === 'codex') return ['codex', 'resume', id];
  return ['claude', '--resume', id];
}
