// Slice 8d: the session tree inside herdr's own Agents list. Pure: the session graph and herdr's
// `agent.list` in, one token set per agent pane out (the sessions consumer sends them).
//
// Under each session row, one line per running subagent (newest first; at most MAX_SUBS, then "+N more"), then a
// turn line while the session works, needs the user or has unreviewed turns; `└─` on the last child,
// `├─` on the others. A fork sits right under the session it came from, with `└─ ⑂` (`├─ ⑂` when
// another fork follows); a fork whose parent has no pane in the same workspace keeps a plain ⑂.
//
// The order (snowy_sort, sorted after herdr's workspace order by snowy's agent view):
//   - herdr-radar's head pane first: radar puts the workspace header on the first agent pane of a
//     workspace in herdr's own order (its lib/state.js groupBoundaries, with its view mode off), and
//     bakes the indent into each row's first cell (no indent on that head, which sits under its
//     header). Any other pane first would draw the header over a row indented twice and the head
//     unindented mid-list, so it stays first, with its forks under it.
//   - then the other root sessions in herdr-radar's activity order (its lib/frame.js displayOrder:
//     $tab_key, then $sort_key, newest first, missing last, ties in herdr's order);
//   - each fork right after its parent, recursively, oldest fork first (as `snowy tree` lists them).
// radar's $gap sits on the workspace's last pane in herdr's order; snowy's order moves panes, so
// snowy publishes its own (snowy_gap) on the pane it shows last, where radar put one.
//
// Columns: herdr indents a pane's first row by 1 and its other rows by 3 (src/client/shell/
// agent_sidebar.rs render_agent_row at v0.9.5); radar indents a row by putting a zero-width space
// and spaces in front of its first cell (herdr trims plain spaces). snowy reads that indent off
// radar's tokens and puts its lines 2 columns deeper, the same way.
import type { SessionNode, TreeSnapshot } from '../tree/model.ts';
import { agentGlyph } from '../tree/model.ts';
import { treeOrder } from '../tree/state.ts';
import { isFork } from '../consumers/sessions-graph.ts';
import { TOKEN_NAMES } from '../consumers/herdr-tokens.ts';
import type { Tokens } from '../consumers/herdr-tokens.ts';
import { runningList } from '../slice7/state.ts';

export const MAX_SUBS = 3;
/** keeps an indent through herdr's trim (U+200B is not whitespace), as herdr-radar's INDENT does */
export const ZW = '\u200b';
const NAME_MAX = 24;
const VALUE_MAX = 80;
/** radar's cells that carry its indent, in the order its title row has them (its lib/state.js composeLine) */
const LEAD_CELLS = ['split_mark', 'logo', 'logo_working', 'logo_stale'];
const HEADER_CELLS = ['group', 'group_stale', 'group_parent'];

/** One agent pane from herdr's `agent.list`, in herdr's own order (workspaces, tabs, panes by layout). */
export type AgentEntry = { pane: string; workspace: string; session: string | null; tokens: Record<string, string> };

/** `agent.list`'s {type: "agent_list", agents: AgentInfo[]}; null when it is not that. */
export function parseAgentList(result: any): AgentEntry[] | null {
  if (!Array.isArray(result?.agents)) return null;
  const out: AgentEntry[] = [];
  for (const a of result.agents) {
    // herdr-radar's snapshot skips the same entries (lib/state.js snapshot)
    if (typeof a?.pane_id !== 'string' || typeof a?.agent_status !== 'string') continue;
    const tokens: Record<string, string> = {};
    if (a.tokens && typeof a.tokens === 'object') for (const [k, v] of Object.entries(a.tokens)) if (typeof v === 'string') tokens[k] = v;
    out.push({ pane: a.pane_id, workspace: typeof a.workspace_id === 'string' ? a.workspace_id : '', session: typeof a.agent_session?.value === 'string' ? a.agent_session.value : null, tokens });
  }
  return out;
}

type Node = { pane: string; idx: number; entry: AgentEntry | null; s: SessionNode | null; parent: Node | null; kids: Node[]; last: boolean };

export type SideInput = {
  tree: TreeSnapshot;
  /** herdr's agent list; null when herdr did not answer (then: session panes only, in tree order, forks not nested) */
  agents: AgentEntry[] | null;
  nowMs: number;
  /** a subagent's last event (ms), so a lost stop stops counting after 2 hours */
  lastSeen?: (sessionKey: string, subId: string) => number | undefined;
};

const blank = (): Tokens => Object.fromEntries(TOKEN_NAMES.map((n) => [n, null])) as Tokens;
const chars = (t: string): string[] => Array.from(t);
const clip = (t: string, n: number): string => (chars(t).length > n ? chars(t).slice(0, n - 1).join('') + '…' : t);

export function fmtAge(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  return `${Math.floor(s / 3600)}h`;
}

const subName = (type: string | null): string => clip((type ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim() || 'subagent', NAME_MAX);

/** radar's activity order for roots: $tab_key, then $sort_key, newest first; missing last; then herdr's order. */
function radarOrder(a: Node, b: Node): number {
  for (const k of ['tab_key', 'sort_key']) {
    const x = a.entry?.tokens[k];
    const y = b.entry?.tokens[k];
    if (x === y) continue;
    if (x === undefined) return 1;
    if (y === undefined) return -1;
    return x > y ? -1 : 1;
  }
  return a.idx - b.idx;
}

/** The column radar's rows start at in this workspace (its logo's): its indent read off the first pane that has one; 3 by default. */
function rowColumn(nodes: Node[]): number {
  for (const n of nodes) {
    const t = n.entry?.tokens;
    if (!t) continue;
    const first = [...LEAD_CELLS, ...Object.keys(t).filter((k) => k.startsWith('title_')).sort()].find((k) => t[k] !== undefined);
    if (!first) continue;
    // a pane under radar's header draws its title row as a continuation row (indent 3), others as a first row (1)
    const base = HEADER_CELLS.some((k) => t[k] !== undefined) ? 3 : 1;
    return base + (/^\u200b?( *)/.exec(t[first])?.[1].length ?? 0);
  }
  return 3;
}

/** Forks under their parents; roots ordered; the head (if pinned) first. Returns the display order. */
function arrange(nodes: Node[], opts: { pinHead: boolean; nest: boolean; rootOrder: (a: Node, b: Node) => number }): Node[] {
  if (opts.nest) {
    const byKey = new Map<string, Node>();
    for (const n of nodes) if (n.s) byKey.set(n.s.key, n);
    for (const n of nodes) {
      const pk = n.s && isFork(n.s) ? n.s.forked_from?.session : undefined;
      const p = pk ? byKey.get(pk) : undefined;
      if (!p || p === n) continue;
      // no cycles: the parent must not descend from n
      let up: Node | null = p;
      while (up && up !== n) up = up.parent;
      if (!up) n.parent = p;
    }
  }
  const head = opts.pinHead ? nodes[0] : undefined;
  if (head) head.parent = null;
  for (const n of nodes) if (n.parent) n.parent.kids.push(n);
  const started = (n: Node): string => n.s?.started ?? '';
  for (const n of nodes) {
    n.kids.sort((a, b) => started(a).localeCompare(started(b)) || a.idx - b.idx);
    n.kids.forEach((k, i) => (k.last = i === n.kids.length - 1));
  }
  const roots = nodes.filter((n) => !n.parent && n !== head).sort(opts.rootOrder);
  const out: Node[] = [];
  const walk = (n: Node): void => {
    out.push(n);
    n.kids.forEach(walk);
  };
  if (head) walk(head);
  roots.forEach(walk);
  return out;
}

/** `│  ` or three spaces for each fork level from depth 1 down to n (n's own level too, when `self`). */
function bars(n: Node, self: boolean): string {
  const path: Node[] = [];
  for (let m: Node | null = self ? n : n.parent; m && m.parent; m = m.parent) path.unshift(m);
  return path.map((m) => (m.last ? '   ' : '│  ')).join('');
}

/** The token set of one pane, at place `i` in its workspace. */
function paneTokens(n: Node, i: number, col: number, inp: SideInput): Tokens {
  const tok = blank();
  tok.snowy_sort = String(i).padStart(4, '0');
  const s = n.s;
  if (!s) return tok;
  tok.snowy_kind = isFork(s) && !n.parent ? '⑂' : agentGlyph(s.agent);
  // a fork's title row is its pane's first row (herdr indent 1); its corner sits with its parent's child lines
  if (n.parent) tok.snowy_tree = `${ZW}${' '.repeat(col + 1)}${bars(n, false)}${n.last ? '└─' : '├─'} ⑂`;
  const subs = runningList(s, inp.nowMs, (id) => inp.lastSeen?.(s.key, id)).sort((a, b) => b.started.localeCompare(a.started) || a.id.localeCompare(b.id));
  tok.snowy_busy = subs.length ? `⋯${subs.length}` : null;
  tok.snowy_unrev = s.unreviewed > 0 ? `●${s.unreviewed} unreviewed` : null;
  const lines: { key: 'snowy_sub1' | 'snowy_sub2' | 'snowy_sub3' | 'snowy_sub_more' | 'snowy_turn'; text: string }[] = [];
  subs.slice(0, MAX_SUBS).forEach((a, k) => lines.push({ key: (['snowy_sub1', 'snowy_sub2', 'snowy_sub3'] as const)[k], text: `⋯ ${subName(a.type)} · ${fmtAge(inp.nowMs - (Date.parse(a.started) || inp.nowMs))}` }));
  if (subs.length > MAX_SUBS) lines.push({ key: 'snowy_sub_more', text: `+${subs.length - MAX_SUBS} more` });
  if (s.status === 'working' || s.status === 'needs_input' || s.unreviewed > 0) {
    lines.push({ key: 'snowy_turn', text: s.turns > 0 ? `t${s.turns}` : 'turn' });
    tok.snowy_turn_state = s.status === 'working' ? 'working' : s.status === 'needs_input' ? 'needs you' : null;
  }
  // child lines are the pane's later rows (herdr indent 3), two columns in from its row, below its fork levels
  const prefix = `${ZW}${' '.repeat(Math.max(0, col - 1))}${bars(n, true)}`;
  lines.forEach((l, k) => (tok[l.key] = clip(`${prefix}${k === lines.length - 1 && !n.kids.length ? '└─' : '├─'} ${l.text}`, VALUE_MAX)));
  if (tok.snowy_tree) tok.snowy_tree = clip(tok.snowy_tree, VALUE_MAX);
  return tok;
}

/** pane → its tokens, for every agent pane herdr lists (and, without the list, every session pane). */
export function sidebarTokens(inp: SideInput): Map<string, Tokens> {
  const live = Object.values(inp.tree.sessions).filter((s) => s.status !== 'ended');
  const out = new Map<string, Tokens>();
  const emit = (nodes: Node[], opts: { pinHead: boolean; nest: boolean; rootOrder: (a: Node, b: Node) => number; gap: boolean }): void => {
    const order = arrange(nodes, opts);
    const col = rowColumn(nodes);
    order.forEach((n, i) => {
      const t = paneTokens(n, i, col, inp);
      if (opts.gap && i === order.length - 1) t.snowy_gap = ZW;
      out.set(n.pane, t);
    });
  };
  const newest = (cur: SessionNode | undefined, s: SessionNode): boolean => !cur || cur.updated < s.updated;
  if (!inp.agents) {
    const owner = new Map<string, SessionNode>();
    for (const s of live) if (s.terminal.herdr_pane && newest(owner.get(s.terminal.herdr_pane), s)) owner.set(s.terminal.herdr_pane, s);
    const rank = new Map(treeOrder(inp.tree).map((k, i) => [k, i]));
    const nodes = [...owner].map(([pane, s], idx): Node => ({ pane, idx, entry: null, s, parent: null, kids: [], last: false }));
    const at = (n: Node): number => rank.get(n.s!.key) ?? 1e6;
    emit(nodes, { pinHead: false, nest: false, rootOrder: (a, b) => at(a) - at(b) || a.idx - b.idx, gap: false });
    return out;
  }
  // a session's pane: herdr's pane id from its hooks, else herdr's agent session id (a pane moved to another workspace gets a new id)
  const byPane = new Map(inp.agents.map((e) => [e.pane, e]));
  const bySession = new Map(inp.agents.filter((e) => e.session).map((e) => [e.session!, e]));
  const owner = new Map<string, SessionNode>();
  for (const s of live) {
    const e = (s.terminal.herdr_pane ? byPane.get(s.terminal.herdr_pane) : undefined) ?? bySession.get(s.id);
    if (e && newest(owner.get(e.pane), s)) owner.set(e.pane, s);
  }
  const groups = new Map<string, Node[]>();
  inp.agents.forEach((e, idx) => {
    (groups.get(e.workspace) ?? groups.set(e.workspace, []).get(e.workspace)!).push({ pane: e.pane, idx, entry: e, s: owner.get(e.pane) ?? null, parent: null, kids: [], last: false });
  });
  for (const [ws, nodes] of groups) emit(nodes, { pinHead: ws !== '', nest: true, rootOrder: radarOrder, gap: nodes.some((n) => n.entry?.tokens.gap !== undefined) });
  return out;
}
