// Native hook payload → snowy.event.v1. Keeps per-session state (seq, turn counter, source),
// counts unknown events and fields, and derives Claude's turn.interrupt (Claude has no event
// for it: a new prompt while the previous turn never ended means it was interrupted).
import type { Agent, Delivered, EventName, EventV1, Repo, Term } from './event.ts';
import { textDigest, toolClass, toolFiles, ulid } from './event.ts';
import { CLAUDE } from './claude.ts';
import type { AgentSpec } from './claude.ts';
import { CODEX } from './codex.ts';

export const SPECS: Record<Agent, AgentSpec> = { claude: CLAUDE, codex: CODEX };

/** Text fields: only a digest is kept. Everything not listed here or in DETAIL is dropped. */
const TEXT = new Set([
  'prompt',
  'tool_input',
  'tool_response',
  'error',
  'error_details',
  'message',
  'title',
  'last_assistant_message',
  'custom_instructions',
  'compact_summary',
  'session_title',
  'permission_suggestions',
  'background_tasks',
  'session_crons',
  'token_usage',
]);
/** Enum-like or numeric fields kept as they are (strings capped at 80 chars). */
const DETAIL = new Set([
  'source',
  'model',
  'permission_mode',
  'reason',
  'trigger',
  'notification_type',
  'stop_hook_active',
  'is_interrupt',
  'duration_ms',
  'seconds_since_last_response',
  'context_tokens',
  'prompt_cache_likely_expired',
  'status',
  'kind',
  'attempt_number',
]);
const ENUMISH = /^[A-Za-z0-9_.:-]{1,80}$/;

export type Meta = { term: Term; clientStart: string | null; recv: Date; cwd?: string | null; agentVersion: string | null };

type Session = { seq: number; turnN: number; turnId: string | null; turnOpen: boolean; source: string | null; transcript: string | null; lastSeen: number; open: boolean };

/** Check a payload against the agent's schema. Returns an error message, or null when it is acceptable. */
export function validate(agent: Agent, native: string, raw: unknown): string | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'payload is not a JSON object';
  const r = raw as Record<string, unknown>;
  if (typeof r.session_id !== 'string' || !r.session_id) return 'session_id is missing';
  if (r.hook_event_name !== undefined && r.hook_event_name !== native) return `hook_event_name ${JSON.stringify(r.hook_event_name)} does not match the route (${native})`;
  if (r.cwd !== undefined && typeof r.cwd !== 'string') return 'cwd is not a string';
  if (!/^[A-Za-z][A-Za-z0-9]{0,63}$/.test(native)) return 'bad event name';
  void agent;
  return null;
}

export class Normalizer {
  sessions = new Map<string, Session>();
  unknownEvents = new Map<string, number>();
  unknownFields = new Map<string, number>();
  repo: (cwd: string) => Promise<Repo | null>;

  constructor(repo: (cwd: string) => Promise<Repo | null>) {
    this.repo = repo;
  }

  /** Open sessions (started or seen, no session.end) active within maxIdleMs. */
  liveSessions(nowMs: number, maxIdleMs: number): number {
    let n = 0;
    for (const s of this.sessions.values()) if (s.open && nowMs - s.lastSeen < maxIdleMs) n++;
    return n;
  }

  /** Forget sessions idle for longer than maxIdleMs (keeps memory bounded). */
  prune(nowMs: number, maxIdleMs: number): void {
    for (const [k, s] of this.sessions) if (nowMs - s.lastSeen > maxIdleMs) this.sessions.delete(k);
  }

  async normalize(agent: Agent, native: string, raw: Record<string, any>, meta: Meta): Promise<Delivered[]> {
    const spec = SPECS[agent];
    const es = spec.events[native];
    if (!es) this.unknownEvents.set(`${agent}:${native}`, (this.unknownEvents.get(`${agent}:${native}`) ?? 0) + 1);
    const name: EventName = !es ? 'native' : typeof es.name === 'function' ? es.name(raw) : es.name;

    const known = new Set([...spec.common, ...(es?.fields ?? [])]);
    const unknown = Object.keys(raw).filter((k) => !known.has(k));
    if (es) for (const k of unknown) this.unknownFields.set(`${agent}:${native}.${k}`, (this.unknownFields.get(`${agent}:${native}.${k}`) ?? 0) + 1);

    const key = `${agent}:${raw.session_id}`;
    const nowMs = meta.recv.getTime();
    let s = this.sessions.get(key);
    if (!s) {
      s = { seq: 0, turnN: 0, turnId: null, turnOpen: false, source: null, transcript: null, lastSeen: nowMs, open: true };
      this.sessions.set(key, s);
    }
    s.lastSeen = nowMs;
    if (typeof raw.transcript_path === 'string') s.transcript = raw.transcript_path;
    const cwd: string = typeof raw.cwd === 'string' && raw.cwd ? raw.cwd : (meta.cwd ?? '');
    const repo = await this.repo(cwd);

    const out: Delivered[] = [];
    const make = (event: EventName, nativeName: string, inferred?: string): EventV1 => {
      s!.seq++;
      const sub = typeof raw.agent_id === 'string' && raw.agent_id ? { id: raw.agent_id, type: typeof raw.agent_type === 'string' ? raw.agent_type : null, transcript: typeof raw.agent_transcript_path === 'string' ? raw.agent_transcript_path : null } : null;
      const tool =
        typeof raw.tool_name === 'string' && raw.tool_name
          ? {
              name: raw.tool_name,
              class: toolClass(raw.tool_name),
              files: toolFiles(raw.tool_name, raw.tool_input, cwd),
              use_id: typeof raw.tool_use_id === 'string' ? raw.tool_use_id : null,
              mcp_server: typeof raw.mcp_server?.name === 'string' ? raw.mcp_server.name : raw.tool_name.startsWith('mcp__') ? raw.tool_name.split('__')[1] || null : null,
            }
          : null;
      const detail: EventV1['detail'] = {};
      const text: EventV1['text'] = {};
      for (const [k, v] of Object.entries(raw)) {
        if (DETAIL.has(k)) {
          if (typeof v === 'number' || typeof v === 'boolean' || v === null) detail[k] = v;
          else if (typeof v === 'string' && ENUMISH.test(v)) detail[k] = v;
        }
        if (TEXT.has(k)) {
          const d = textDigest(v);
          if (d) text[k] = d;
          // StopFailure / PostModelRequest carry an error type; keep it when it is a plain word
          if (k === 'error' && typeof v === 'string' && /^[a-z_]{1,40}$/.test(v)) detail.error_type = v;
        }
      }
      if (raw.effort && typeof raw.effort.level === 'string' && ENUMISH.test(raw.effort.level)) detail.effort = raw.effort.level;
      return {
        v: 1,
        id: ulid(nowMs),
        ts: meta.recv.toISOString(),
        seq: s!.seq,
        agent,
        agent_version: meta.agentVersion,
        event,
        native: nativeName,
        session: { id: raw.session_id, source: s!.source, transcript: s!.transcript },
        turn: { n: s!.turnN, id: s!.turnId },
        subagent: sub,
        cwd,
        repo,
        tool,
        term: meta.term,
        timing: { client_start: meta.clientStart, recv: meta.recv.toISOString() },
        detail,
        text,
        unknown,
        ...(inferred ? { inferred } : {}),
      };
    };

    if (name === 'session.start') {
      s.open = true;
      s.source = typeof raw.source === 'string' ? raw.source : null;
    }
    if (name === 'turn.start') {
      if (agent === 'claude' && s.turnOpen) {
        // the previous turn never reached Stop/StopFailure: it was interrupted
        out.push({ event: { ...make('turn.interrupt', native, 'next-prompt'), detail: {}, text: {}, unknown: [], tool: null }, raw: {} });
      }
      s.turnN++;
      s.turnOpen = true;
      s.turnId = agent === 'codex' ? (typeof raw.turn_id === 'string' ? raw.turn_id : null) : typeof raw.prompt_id === 'string' ? raw.prompt_id : null;
    } else if (agent === 'codex' && typeof raw.turn_id === 'string' && raw.turn_id !== s.turnId && name !== 'native') {
      // a turn snowy did not see start (daemon started mid-turn)
      s.turnN++;
      s.turnId = raw.turn_id;
      s.turnOpen = true;
    }
    const ev = make(name, native);
    if (name === 'turn.end' || name === 'turn.fail' || name === 'turn.interrupt') s.turnOpen = false;
    if (name === 'session.end') {
      s.open = false;
      s.turnOpen = false;
    }
    out.push({ event: ev, raw });
    return out;
  }

  counts(): { unknownEvents: Record<string, number>; unknownFields: Record<string, number> } {
    return { unknownEvents: Object.fromEntries(this.unknownEvents), unknownFields: Object.fromEntries(this.unknownFields) };
  }
}
