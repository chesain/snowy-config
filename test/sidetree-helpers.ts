// Slice 8d fixtures: a fake herdr 0.9.5 socket for the Agents list, and a fixture graph with
// herdr-radar's tokens (invented workspaces, titles and glyphs).
//
// The fake follows herdr 0.9.5 as read in its source at tag v0.9.5 (checked 2026-12-09):
//   - one request per connection: it answers, then closes (as Slice 7's fake and the real server)
//   - agent.list: agents in herdr's own order (workspaces, tabs, panes by layout), each with its
//     pane's tokens (one namespace for every source) (src/app/agents.rs collect_agent_infos)
//   - pane.report_metadata: at most 16 tokens a report, names ^[A-Za-z0-9_-]{1,32}$, values trimmed
//     and cut to 80 characters, an empty value clears, at most 32 tokens a pane
//     (src/app/api_helpers.rs normalize_metadata_tokens)
//   - agent.view.set / agent.view.clear: one slot, the last set wins; clear with a source clears only
//     a view of that source (src/app/api/agent_view.rs); `order()` sorts as herdr does: fields in
//     turn, a missing value last, a stable sort (src/agent_view_eval.rs, src/app/agent_view.rs)
//   - server.reload_config: applied
//   - restart(): a new socket file, every token and the view forgotten (herdr keeps neither)
import net from 'node:net';
import path from 'node:path';
import { shortRuntime } from './pipeline-helpers.ts';
import type { SessionNode, TreeSnapshot } from '../src/tree/model.ts';

export type FakeAgent = { pane: string; workspace: string; tab: string; agent: string; session?: string };

export class FakeHerdrList {
  sock: string;
  got: any[] = [];
  agents: FakeAgent[];
  tokens = new Map<string, Map<string, string>>();
  view: { source: string; label: string | null; sort: any[] } | null = null;
  rejected: any[] = [];
  private server: net.Server;
  private conns = new Set<net.Socket>();

  constructor(sock: string, agents: FakeAgent[]) {
    this.sock = sock;
    this.agents = agents;
    this.server = net.createServer(this.onConn);
  }

  static async start(agents: FakeAgent[], sock = path.join(shortRuntime(), 'h.sock')): Promise<FakeHerdrList> {
    const f = new FakeHerdrList(sock, agents);
    await new Promise<void>((r) => f.server.listen(f.sock, r));
    return f;
  }

  private onConn = (c: net.Socket): void => {
    this.conns.add(c);
    c.on('close', () => this.conns.delete(c));
    c.setEncoding('utf8');
    let buf = '';
    c.on('data', (d: string) => {
      buf += d;
      const i = buf.indexOf('\n');
      if (i < 0) return;
      const msg = JSON.parse(buf.slice(0, i));
      buf = '';
      this.got.push(msg);
      c.end(JSON.stringify(this.answer(msg)) + '\n');
    });
  };

  calls(method: string): any[] {
    return this.got.filter((m) => m.method === method).map((m) => m.params);
  }

  /** a pane's tokens as a plain object */
  tok(pane: string): Record<string, string> {
    return Object.fromEntries(this.tokens.get(pane) ?? []);
  }

  /** set tokens as another source would (herdr-radar) */
  put(pane: string, t: Record<string, string | null>): void {
    const m = this.tokens.get(pane) ?? this.tokens.set(pane, new Map()).get(pane)!;
    for (const [k, v] of Object.entries(t)) if (v === null) m.delete(k);
    else m.set(k, v);
  }

  private err(msg: any, code: string, message: string): any {
    this.rejected.push({ method: msg.method, code, message });
    return { id: msg.id, error: { code, message } };
  }

  private answer(msg: any): any {
    const p = msg.params ?? {};
    switch (msg.method) {
      case 'agent.list':
        return { id: msg.id, result: { type: 'agent_list', agents: this.agents.map((a) => ({ pane_id: a.pane, workspace_id: a.workspace, tab_id: a.tab, agent: a.agent, agent_status: 'idle', agent_session: a.session ? { source: 'snowy', agent: a.agent, kind: 'id', value: a.session } : null, tokens: this.tok(a.pane) })) } };
      case 'pane.report_metadata': {
        if (!this.agents.some((a) => a.pane === p.pane_id)) return this.err(msg, 'pane_not_found', `pane ${p.pane_id} not found`);
        const entries = Object.entries(p.tokens ?? {});
        if (!entries.length) return this.err(msg, 'invalid_metadata_token', 'missing token to set or clear');
        if (entries.length > 16) return this.err(msg, 'invalid_metadata_token', 'a metadata report may update at most 16 tokens');
        const next = new Map(this.tokens.get(p.pane_id) ?? []);
        for (const [k, v] of entries) {
          if (!/^[A-Za-z0-9_-]{1,32}$/.test(k)) return this.err(msg, 'invalid_metadata_token', `invalid metadata token key: ${k}`);
          const val = typeof v === 'string' ? Array.from(v.trim().replace(/[\u0000-\u001f\u007f-\u009f]/g, '')).slice(0, 80).join('').trim() : '';
          if (val) next.set(k, val);
          else next.delete(k);
        }
        if (next.size > 32) return this.err(msg, 'invalid_metadata_token', 'a pane may carry at most 32 tokens');
        this.tokens.set(p.pane_id, next);
        return { id: msg.id, result: { type: 'ok' } };
      }
      case 'agent.view.set': {
        const source = String(p.source ?? '').trim();
        if (!source || !/^[A-Za-z0-9:._-]{1,120}$/.test(source)) return this.err(msg, 'invalid_agent_view', 'bad source');
        if (p.label !== undefined && p.label !== null && (!String(p.label).trim() || Array.from(String(p.label).trim()).length > 32)) return this.err(msg, 'invalid_agent_view', 'bad label');
        if ((p.sort ?? []).length > 8) return this.err(msg, 'invalid_agent_view', 'agent view sort may contain at most 8 fields');
        this.view = { source, label: p.label ?? null, sort: p.sort ?? [] };
        return { id: msg.id, result: { type: 'agent_view', active: true, source, label: this.view.label } };
      }
      case 'agent.view.clear': {
        if (p.source === undefined || p.source === null || this.view?.source === p.source) this.view = null;
        return { id: msg.id, result: { type: 'agent_view', active: !!this.view, source: this.view?.source ?? null, label: this.view?.label ?? null } };
      }
      case 'server.reload_config':
        return { id: msg.id, result: { type: 'config_reload', status: 'applied', diagnostics: [] } };
      default:
        return this.err(msg, 'unknown_method', msg.method);
    }
  }

  /** The panes in the order herdr's Agents list shows them (the view's sort, when it has a label; else herdr's order). */
  order(): string[] {
    const list = this.agents.map((a, i) => ({ a, i }));
    if (!this.view?.label || !this.view.sort.length) return list.map((x) => x.a.pane);
    const wsOrder = [...new Set(this.agents.map((a) => a.workspace))];
    const value = (x: { a: FakeAgent }, field: any): string | number | undefined => (field === 'workspace_order' ? wsOrder.indexOf(x.a.workspace) : typeof field?.token === 'string' ? this.tokens.get(x.a.pane)?.get(field.token) : undefined);
    return list
      .sort((l, r) => {
        for (const s of this.view!.sort) {
          const a = value(l, s.field);
          const b = value(r, s.field);
          if (a === b) continue;
          if (a === undefined) return 1;
          if (b === undefined) return -1;
          const c = a < b ? -1 : 1;
          return s.order === 'desc' ? -c : c;
        }
        return 0;
      })
      .map((x) => x.a.pane);
  }

  async restart(): Promise<void> {
    await this.close();
    this.tokens.clear();
    this.view = null;
    this.server = net.createServer(this.onConn);
    await new Promise<void>((r) => this.server.listen(this.sock, r));
  }

  close(): Promise<void> {
    for (const c of this.conns) c.destroy();
    return new Promise((r) => this.server.close(() => r()));
  }
}

// ---------- a fixture graph ----------

export const T0 = Date.parse('2026-12-09T12:00:00.000Z');
const iso = (msAgo: number): string => new Date(T0 - msAgo).toISOString();
const ZW = '\u200b';
/** herdr-radar's indent for a member row (its INDENT with group_indent = 2) */
export const RADAR_INDENT = `${ZW}  `;

const session = (key: string, pane: string, o: Partial<SessionNode> = {}): SessionNode => {
  const [agent, id] = key.split(':');
  return {
    key, agent, id, title: null, status: 'idle', waiting: null, model: null, cwd: '/Users/dev/code/Atlas',
    started: iso(3600_000), updated: iso(60_000), turns: 0, turn_open: false, unreviewed: 0,
    terminal: { herdr_pane: pane, tmux_pane: null, tty: null }, background: false, source: null, forked_from: null,
    subagents: [], repo: null, transcript: null, agent_version: null, origin: 'hooks', ...o,
  };
};
const sub = (id: string, type: string | null, msAgo: number) => ({ id, type, status: 'running' as const, parent_turn: 1, started: iso(msAgo), ended: null, depth: 1 });
const fork = (parent: string) => ({ forked_from: { session: parent, turn: null, message: null, via: 'snowy' as const }, source: 'fork' });

/**
 * Three workspaces (invented): alpha (the head quiet, a working session with 2 subagents and a fork
 * that has its own fork, a session waiting for the user with 5 subagents, a pane snowy doesn't know),
 * beta (unreviewed turns and a stale subagent; a fork whose parent is in alpha; a fork with no parent
 * pane), gamma (a nested worktree: radar indents one level deeper; its head is a fork of the session
 * below it).
 */
export function listFixture(): { tree: TreeSnapshot; agents: FakeAgent[]; radar: Record<string, Record<string, string>> } {
  const s: SessionNode[] = [
    session('claude:a-quiet', 'w1:p1', { started: iso(7200_000) }),
    session('claude:b-busy', 'w1:p2', { status: 'working', turns: 47, unreviewed: 12, subagents: [sub('s1', 'web-fetch', 12_000), sub('s2', 'general-purpose', 125_000), { ...sub('s0', 'Explore', 600_000), status: 'done' as const }] }),
    session('claude:f-try', 'w1:p3', { ...fork('claude:b-busy'), started: iso(1800_000) }),
    session('claude:f-again', 'w1:p6', { ...fork('claude:f-try'), started: iso(900_000), status: 'working', turns: 2 }),
    session('codex:c-asks', 'w1:p4', { status: 'needs_input', turns: 3, subagents: ['worker', 'explorer', null, 'worker', 'default'].map((t, i) => sub(`x${i}`, t, (i + 1) * 61_000)) }),
    session('claude:d-review', 'w2:p1', { status: 'done', turns: 9, unreviewed: 2, subagents: [sub('old', 'Plan', 3 * 3600_000)] }),
    session('claude:g-elsewhere', 'w2:p2', fork('claude:b-busy')),
    session('claude:h-orphan', 'w2:p3', fork('claude:gone')),
    session('claude:k-root', 'w3:p2', { status: 'working', turns: 5, subagents: [sub('k1', 'a-subagent-type-with-a-name-far-too-long-for-the-sidebar', 5_000)] }),
    session('claude:j-head', 'w3:p1', fork('claude:k-root')),
    session('claude:z-ended', 'w1:p7', { status: 'ended' }),
  ];
  const tree: TreeSnapshot = { v: 1, schema: 'snowy.tree.v1', generated: new Date(T0).toISOString(), rev: 1, source: 'daemon', repos: [], sessions: Object.fromEntries(s.map((x) => [x.key, x])), loose: s.map((x) => x.key) };
  const agents: FakeAgent[] = [
    { pane: 'w1:p1', workspace: 'w1', tab: 'w1:t1', agent: 'claude' },
    { pane: 'w1:p3', workspace: 'w1', tab: 'w1:t1', agent: 'claude' },
    { pane: 'w1:p4', workspace: 'w1', tab: 'w1:t2', agent: 'codex' },
    { pane: 'w1:p5', workspace: 'w1', tab: 'w1:t3', agent: 'gemini' },
    { pane: 'w1:p6', workspace: 'w1', tab: 'w1:t4', agent: 'claude' },
    // a pane that moved: herdr lists a new id, snowy's hooks knew the old one (w1:p2); the agent session id matches
    { pane: 'w1:p9', workspace: 'w1', tab: 'w1:t5', agent: 'claude', session: 'b-busy' },
    { pane: 'w2:p1', workspace: 'w2', tab: 'w2:t1', agent: 'claude' },
    { pane: 'w2:p2', workspace: 'w2', tab: 'w2:t2', agent: 'claude' },
    { pane: 'w2:p3', workspace: 'w2', tab: 'w2:t3', agent: 'claude' },
    { pane: 'w3:p1', workspace: 'w3', tab: 'w3:t1', agent: 'claude' },
    { pane: 'w3:p2', workspace: 'w3', tab: 'w3:t2', agent: 'claude' },
  ];
  // herdr-radar's tokens: header on each workspace's first pane in herdr's order, gap on its last,
  // indent on members' logos, activity keys (newer = larger)
  const logo = (head: boolean, nested = false): string => `${head ? (nested ? RADAR_INDENT : '') : nested ? `${ZW}    ` : RADAR_INDENT}✳`;
  const radar: Record<string, Record<string, string>> = {
    'w1:p1': { group: 'alpha', logo: logo(true), title_idle: 'quiet one', tab_key: '000000000100-w1:t1-1-000000000100', sort_key: '000000000100' },
    'w1:p3': { logo: logo(false), title_idle: 'try other approach', tab_key: '000000000100-w1:t1-0-000000000090', sort_key: '000000000090' },
    'w1:p4': { logo: logo(false), title_blocked: 'asks a question', tab_key: '000000000300-w1:t2-1-000000000300', sort_key: '000000000300' },
    'w1:p5': { logo: logo(false), title_idle: 'some other agent', tab_key: '000000000050-w1:t3-1-000000000050', sort_key: '000000000050' },
    'w1:p6': { logo: logo(false), title_working: 'again', tab_key: '000000000200-w1:t4-1-000000000200', sort_key: '000000000200' },
    'w1:p9': { logo: logo(false), title_working: 'busy session', tab_key: '000000000400-w1:t5-1-000000000400', sort_key: '000000000400', gap: ZW },
    'w2:p1': { group: 'beta', logo: logo(true), title_done: 'review me' },
    'w2:p2': { logo: logo(false), title_idle: 'forked elsewhere' },
    'w2:p3': { logo: logo(false), title_idle: 'orphan fork', gap: ZW },
    'w3:p1': { group: '└─ gamma', logo: logo(true, true), title_idle: 'head fork' },
    'w3:p2': { logo: logo(false, true), title_working: 'root below', gap: ZW },
  };
  return { tree, agents, radar };
}

/** snowy's tree layout, row by row, as content/herdr/sidebar.toml puts it around radar's cells */
const ROWS = [['group_parent'], ['group', 'group_stale'], ['snowy_tree', 'split_mark', 'logo', 'logo_working', 'logo_stale', 'snowy_kind', 'title_working', 'title_done', 'title_blocked', 'title_idle'], ['snowy_sub1'], ['snowy_sub2'], ['snowy_sub3'], ['snowy_sub_more'], ['snowy_turn', 'snowy_turn_state', 'snowy_unrev'], ['snowy_gap']];

/**
 * The Agents list as herdr would draw it (text only): each pane's non-empty rows, the first indented
 * by 1 and the others by 3, values joined by " · ", ◆ ◇ ◈ hidden by snowy_kind's rules, U+200B
 * shown as nothing (src/client/shell/agent_sidebar.rs render_agent_row; src/ui/sidebar/tokens.rs separator).
 */
export function drawList(order: string[], tokens: (pane: string) => Record<string, string>): string {
  const out: string[] = [];
  for (const pane of order) {
    const t = tokens(pane);
    const rows = ROWS.map((r) => r.map((k) => (k === 'snowy_kind' && ['◆', '◇', '◈'].includes(t[k]) ? undefined : t[k])).filter((v): v is string => v !== undefined)).filter((r) => r.length);
    rows.forEach((r, i) => out.push(`${' '.repeat(i === 0 ? 1 : 3)}${r.join(' · ')}`.replace(/\u200b/g, '').replace(/\s+$/, '') || ' '));
  }
  return out.join('\n') + '\n';
}
