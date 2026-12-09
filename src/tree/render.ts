// Layout for `snowy tree` (docs/04 §Graph view, §Tree view). Pure: a tree snapshot and the view
// state in, rows of styled spans out; paint.ts turns them into ANSI (color, monochrome or plain).
//
// Forks and subagents differ three ways, so they stay distinct without color: glyph (⑂ vs ↳),
// connector (dotted ┄ vs solid ─) and weight (bright vs dim).
import type { SessionNode, SessionStatus, SubagentNode, TreeSnapshot, TurnInfo } from './model.ts';
import { STATUS_GLYPH, STATUS_LABEL, URGENCY, agentGlyph, mostUrgent, needsMe, rolledStatus, running } from './model.ts';
import { isFork } from '../consumers/sessions-graph.ts';
import type { BranchView, RepoView, SessionView } from './state.ts';
import { counts, nest } from './state.ts';
import { clip, width as w } from './text.ts';

export type Role =
  | 'text'
  | 'dim'
  | 'header'
  | 'repo'
  | 'branch'
  | 'claude'
  | 'codex'
  | 'other'
  | 'fork'
  | 'sub'
  | 'working'
  | 'running'
  | 'needs_input'
  | 'done'
  | 'idle'
  | 'error'
  | 'ended'
  | 'key'
  | 'keyOn'
  | 'changed'
  | 'message';

export type Span = { text: string; role: Role };
/** kind `quiet`: a band's fold row of sessions without a lane; `group` marks the rows it unfolds into. */
export type Item = { kind: 'repo' | 'band' | 'session' | 'sub' | 'turn' | 'fold' | 'quiet'; id: string; key?: string; n?: number; group?: string };
export type Row = { spans: Span[]; item?: Item };

export type ViewState = {
  view: 'graph' | 'tree';
  /** `!`: only sessions that need me */
  needs: boolean;
  query: string;
  searching: boolean;
  /** `s`: show subagents */
  subagents: boolean;
  /** rows the user folded (tree view: repo, band, session) */
  collapsed: Set<string>;
  /** rows the user unfolded (graph view: folded bands and turns; tree view: a session's older subagents) */
  expanded: Set<string>;
  /** spinner frame for working sessions (0 = a plain ●) */
  spin: number;
};

/** glyph: the agent mark (marks.ts: herdr-radar's logos, or ◆ ◇ ◈); default ◆ ◇ ◈ */
export type RenderOpts = { width: number; home?: string; glyph?: (agent: string) => string };

export const newView = (view: 'graph' | 'tree' = 'graph'): ViewState => ({ view, needs: false, query: '', searching: false, subagents: true, collapsed: new Set(), expanded: new Set(), spin: 0 });

const SPIN = ['●', '◐', '◓', '◑', '◒'];

// ---------- row composition ----------

type Seg = { text: string; role: Role };

/** A row: left segments from column 0 (clipped before the first right group), right groups at fixed columns. */
function compose(width: number, left: Seg[], right: { col: number; segs: Seg[] }[] = [], item?: Item): Row {
  const groups = right.filter((g) => g.segs.some((s) => s.text)).sort((a, b) => a.col - b.col);
  const spans: Span[] = [];
  let col = 0;
  const put = (segs: Seg[], limit: number): void => {
    for (const s of segs) {
      if (!s.text) continue;
      const room = limit - col;
      if (room <= 0) return;
      const t = w(s.text) <= room ? s.text : clip(s.text, room);
      spans.push({ text: t, role: s.role });
      col += w(t);
    }
  };
  const firstCol = groups.length ? groups[0].col : width;
  put(left, Math.min(width, firstCol > 0 ? firstCol - (left.length ? 1 : 0) : width));
  groups.forEach((g, i) => {
    const start = Math.max(g.col, col + (col > 0 ? 1 : 0));
    if (start >= width) return;
    if (start > col) spans.push({ text: ' '.repeat(start - col), role: 'text' });
    col = start;
    const next = i + 1 < groups.length ? groups[i + 1].col - 1 : width;
    put(g.segs, Math.max(col, Math.min(width, next)));
  });
  return { spans: merge(spans), ...(item ? { item } : {}) };
}

function merge(spans: Span[]): Span[] {
  const out: Span[] = [];
  for (const s of spans) {
    const last = out[out.length - 1];
    if (last && last.role === s.role) last.text += s.text;
    else out.push({ ...s });
  }
  return out;
}

/** Left text plus a right-aligned part (headers). */
function spread(width: number, left: Seg[], right: Seg[]): Row {
  const rw = right.reduce((n, s) => n + w(s.text), 0);
  const lw = left.reduce((n, s) => n + w(s.text), 0);
  if (!rw || lw + 2 + rw > width) return compose(width, left);
  return compose(width, left, [{ col: width - rw, segs: right }]);
}

export const blank = (): Row => ({ spans: [] });

// ---------- shared pieces ----------

const agentRole = (s: SessionNode): Role => (isFork(s) ? 'fork' : s.agent === 'claude' ? 'claude' : s.agent === 'codex' ? 'codex' : 'other');

function statusText(st: SessionStatus, spin: number, loud = false): Seg {
  const g = st === 'working' && spin ? SPIN[spin % SPIN.length] : STATUS_GLYPH[st];
  return { text: `${g} ${loud && st === 'needs_input' ? 'NEEDS YOU' : STATUS_LABEL[st]}`, role: st };
}

function subStatus(a: SubagentNode, spin: number): Seg {
  const g = a.status === 'running' && spin ? SPIN[spin % SPIN.length] : STATUS_GLYPH[a.status];
  return { text: `${g} ${STATUS_LABEL[a.status]}`, role: a.status === 'running' ? 'running' : 'done' };
}

function title(s: SessionNode): string {
  return s.title ?? '';
}

function sessionLabel(s: SessionNode): Seg[] {
  if (isFork(s)) return [{ text: '⑂ fork', role: 'fork' }, ...(title(s) ? [{ text: `  ${title(s)}`, role: 'fork' as Role }] : [])];
  return [{ text: s.agent, role: agentRole(s) }, ...(title(s) ? [{ text: `  ${title(s)}`, role: 'text' as Role }] : [])];
}

/** Subagents a row shows: running ones, plus the latest turn's (all when unfolded). */
function shownSubagents(s: SessionNode, v: ViewState, all: boolean): SubagentNode[] {
  if (!v.subagents) return [];
  return s.subagents.filter((a) => all || a.status === 'running' || a.parent_turn >= s.turns);
}

function aheadBehind(b: BranchView, sep: string): string[] {
  const out: string[] = [];
  if (b.ahead) out.push(`↑${b.ahead}`);
  if (b.behind) out.push(`↓${b.behind}`);
  void sep;
  return out;
}

const bandUnreviewed = (b: BranchView): number => {
  let n = 0;
  const walk = (x: SessionView): void => {
    n += x.s.unreviewed;
    x.forks.forEach(walk);
  };
  b.sessions.forEach(walk);
  return n;
};

const bandSessions = (b: BranchView): SessionNode[] => {
  const out: SessionNode[] = [];
  const walk = (x: SessionView): void => {
    out.push(x.s);
    x.forks.forEach(walk);
  };
  b.sessions.forEach(walk);
  return out;
};

function tildePath(p: string, home?: string): string {
  if (home && (p === home || p.startsWith(home + '/'))) return '~' + p.slice(home.length);
  return p;
}

function headerRow(t: TreeSnapshot, v: ViewState, o: RenderOpts, repos: RepoView[]): Row {
  const c = counts(t);
  const mk = (withPath: boolean): Seg[] => {
    const left: Seg[] = [{ text: 'snowy', role: 'header' }];
    if (withPath) left.push({ text: ` · ${tildePath(repos[0].root, o.home)}`, role: 'text' });
    left.push({ text: ` · ${c.sessions} session${c.sessions === 1 ? '' : 's'}`, role: 'text' });
    if (c.needs) left.push({ text: ` · ${c.needs} needs you`, role: 'needs_input' });
    return left;
  };
  const search: Seg[] = v.searching || v.query ? [{ text: `/${v.query}${v.searching ? '▏' : ''}`, role: 'keyOn' }, { text: ' ', role: 'text' }] : [];
  const bang: Seg = { text: '[!]', role: v.needs ? 'needs_input' : 'key' };
  const rights: Seg[][] =
    v.view === 'graph'
      ? [
          [...search, { text: '[g]raph', role: 'keyOn' }, { text: ' ', role: 'text' }, { text: '[t]ree', role: 'key' }, { text: ' ', role: 'text' }, bang],
          [...search, { text: '[g]', role: 'keyOn' }, { text: '[t]', role: 'key' }, bang],
          [...search, bang],
        ]
      : [[...search, bang, ...(search.length ? [] : [{ text: ' ', role: 'text' as Role }, { text: '[/]', role: 'key' as Role }])], [...search, bang]];
  const lens = (segs: Seg[]): number => segs.reduce((n, x) => n + w(x.text), 0);
  // narrowest: drop the session count but keep the needs count
  const bare: Seg[] = [{ text: 'snowy', role: 'header' }, ...(c.needs ? [{ text: ` · ${c.needs} needs you`, role: 'needs_input' as Role }] : [])];
  const lefts = [...(v.view === 'graph' && repos.length === 1 ? [mk(true)] : []), mk(false), bare];
  for (const left of lefts) for (const right of rights) if (lens(left) + 2 + lens(right) <= o.width) return spread(o.width, left, right);
  return spread(o.width, lefts[lefts.length - 1], rights[rights.length - 1]);
}

function filterOf(v: ViewState): ((s: SessionNode) => boolean) | undefined {
  return v.needs ? (s) => needsMe(rolledStatus(s)) : undefined;
}

function emptyRows(t: TreeSnapshot, v: ViewState, o: RenderOpts): Row[] {
  const msg = Object.keys(t.sessions).length ? (v.needs ? 'nothing needs you' : 'no session matches') : 'no sessions yet: start claude or codex';
  return [compose(o.width, [{ text: `  ${msg}`, role: 'dim' }])];
}

// ---------- tree view (compact) ----------

export function renderTree(t: TreeSnapshot, v: ViewState, o: RenderOpts): Row[] {
  const W = o.width;
  const n = nest(t, { filter: filterOf(v), query: v.query });
  const rows: Row[] = [headerRow(t, v, o, n.repos)];
  const statusCol = Math.max(16, W - 12);

  const sessionRows = (sv: SessionView, prefix: string, last: boolean): void => {
    const s = sv.s;
    const fork = isFork(s) && sv.depth > 0;
    const conn = (last ? '└' : '├') + (isFork(s) ? '┄' : '─');
    const glyph = isFork(s) ? '' : `${(o.glyph ?? agentGlyph)(s.agent)} `;
    const role = agentRole(s);
    const st = rolledStatus(s);
    const run = running(s);
    const left: Seg[] = [
      { text: prefix, role: 'dim' },
      { text: conn, role: isFork(s) ? 'fork' : 'dim' },
      ...(glyph ? [{ text: glyph, role }] : []),
      ...sessionLabel(s),
    ];
    if (fork === false && isFork(s) && s.forked_from?.session) {
      const p = t.sessions[s.forked_from.session];
      left.push({ text: `  from ${p ? (p.title ?? p.agent) : 'another session'}${s.forked_from.turn ? ` t${s.forked_from.turn}` : ''}`, role: 'dim' });
    }
    const turn = s.turns ? ` t${s.turns}` : '';
    const one: Seg[] = [statusText(st, v.spin), { text: turn, role: 'dim' }];
    const leftW = left.reduce((x, g) => x + w(g.text), 0);
    const twoLine = st === 'needs_input' || s.unreviewed > 0 || run > 0 || leftW > statusCol - 1 || w(one.map((g) => g.text).join('')) > W - statusCol;
    const item: Item = { kind: 'session', id: s.key, key: s.key };
    if (!twoLine) rows.push(compose(W, left, [{ col: statusCol, segs: one }], item));
    else {
      rows.push(compose(W, left, [], item));
      const detail: Seg[] = [statusText(st, v.spin, true)];
      if (s.turns) detail.push({ text: ` · t${s.turns}`, role: 'dim' });
      if (s.unreviewed) detail.push({ text: ` · ${s.unreviewed} unreviewed`, role: 'changed' });
      if (run) detail.push({ text: ` · ${run} running`, role: 'running' });
      rows.push(compose(W, [{ text: prefix + (last ? ' ' : '│') + '    ', role: 'dim' }, ...detail], [], item));
    }
    if (v.collapsed.has(s.key)) return;
    const subs = shownSubagents(s, v, v.expanded.has(s.key));
    const kids: ({ fork: SessionView } | { sub: SubagentNode })[] = [...sv.forks.map((f) => ({ fork: f })), ...subs.map((a) => ({ sub: a }))];
    const cprefix = prefix + (last ? '   ' : '│  ');
    kids.forEach((k, i) => {
      const lastKid = i === kids.length - 1;
      if ('fork' in k) return sessionRows(k.fork, cprefix, lastKid);
      const a = k.sub;
      rows.push(
        compose(
          W,
          [
            { text: cprefix, role: 'dim' },
            { text: (lastKid ? '└' : '├') + '─', role: 'dim' },
            { text: `↳ ${a.type ?? 'subagent'}`, role: 'sub' },
          ],
          [{ col: statusCol, segs: [subStatus(a, v.spin)] }],
          { kind: 'sub', id: `${s.key}/${a.id}`, key: s.key },
        ),
      );
    });
  };

  const branchRow = (b: BranchView, prefix: string, last: boolean): void => {
    const u = bandUnreviewed(b);
    const left: Seg[] = [
      { text: prefix + (last ? '└' : '├') + '─', role: 'dim' },
      { text: `⎇ ${b.name ?? '(detached)'}`, role: 'branch' },
      ...(b.linked ? [{ text: ' [wt]', role: 'dim' as Role }] : []),
      ...aheadBehind(b, ' ').map((x) => ({ text: ` ${x}`, role: 'text' as Role })),
      ...(u ? [{ text: ` ●${u}`, role: 'changed' as Role }] : []),
    ];
    const folded = v.collapsed.has(b.worktree);
    if (folded) left.push({ text: ` ▸ ${bandSessions(b).length}`, role: 'dim' });
    rows.push(compose(W, left, [], { kind: 'band', id: b.worktree }));
    if (folded) return;
    const p = prefix + (last ? '   ' : '│  ');
    b.sessions.forEach((sv, i) => sessionRows(sv, p, i === b.sessions.length - 1));
  };

  for (const r of n.repos) {
    const right: Seg[] = [];
    if (r.main) {
      right.push({ text: r.main.name ?? '(detached)', role: 'branch' });
      for (const x of aheadBehind(r.main, ' ')) right.push({ text: ` ${x}`, role: 'text' });
      const u = bandUnreviewed(r.main);
      if (u) right.push({ text: ` ●${u}`, role: 'changed' });
    }
    const folded = v.collapsed.has(r.key);
    rows.push({ ...spread(W, [{ text: r.name, role: 'repo' }, ...(folded ? [{ text: ' ▸', role: 'dim' as Role }] : [])], right), item: { kind: 'repo', id: r.key } });
    if (folded) continue;
    const kids: ({ s: SessionView } | { b: BranchView })[] = [...(r.main?.sessions ?? []).map((s) => ({ s })), ...r.branches.map((b) => ({ b }))];
    kids.forEach((k, i) => {
      const last = i === kids.length - 1;
      if ('s' in k) sessionRows(k.s, '', last);
      else branchRow(k.b, '', last);
    });
  }
  if (n.loose.length) {
    rows.push(compose(W, [{ text: '(no repo)', role: 'dim' }]));
    n.loose.forEach((sv, i) => sessionRows(sv, '', i === n.loose.length - 1));
  }
  if (!n.repos.length && !n.loose.length) rows.push(...emptyRows(t, v, o));
  return rows;
}

// ---------- graph view (default) ----------

export type Lane = { sv: SessionView; s: SessionNode; col: number; parentLane: Lane | null };
type GItem = { lane: Lane; time: number; order: number; kind: 'head' | 'turn' | 'tick' | 'fold'; turn?: TurnInfo; sub?: SubagentNode; folded?: TurnInfo[]; joins?: Lane[] };

const t = (iso: string | null | undefined): number => (iso ? Date.parse(iso) || 0 : 0);

/** Turn nodes of a lane: every turn below the head, from records; missing turn numbers had no changes. */
function laneTurns(s: SessionNode): TurnInfo[] {
  const recs = s.turn_list ?? [];
  if (!recs.length) return [];
  const by = new Map(recs.map((r) => [r.n, r]));
  const out: TurnInfo[] = [];
  for (let n = s.turns; n >= 1; n--) out.push(by.get(n) ?? { n, started: null, ended: null, files: 0, add: 0, del: 0, reviewed: false, flags: [], record: null });
  return out;
}

const changedUnreviewed = (x: TurnInfo): boolean => x.files > 0 && !x.reviewed;

/** ± lines, right-aligned in 6 cells; "—" (no changes) sits where the + would. */
function pm(x: TurnInfo | undefined): string {
  if (!x || x.files === 0) return ' —';
  return `+${x.add} −${x.del}`.padStart(6);
}

/** Parallel session lanes a band draws at most; more fold into the band's fold row. */
export const LANE_CAP = 4;
/** Sessions with nothing to show fold into one row from this many on; a lone one keeps its lane (same height). */
export const FOLD_MIN = 2;

/** Worth a lane of its own: working, needs input, done (unseen), error, or unreviewed turns. */
export function showsLane(s: SessionNode): boolean {
  const st = rolledStatus(s);
  return st === 'working' || st === 'needs_input' || st === 'done' || st === 'error' || s.unreviewed > 0;
}

/**
 * Which of a band's sessions get a lane (docs/04 §Graph view): those with something to show, at
 * most LANE_CAP, most urgent first (then unreviewed turns, then the most recent). A fork's parent
 * gets a lane too when there is room, so the fork can join it. The rest fold into one row.
 */
export function planLanes(sessions: SessionView[]): { lanes: Lane[]; folded: SessionNode[] } {
  type N = { sv: SessionView; parent: N | null };
  const all: N[] = [];
  const walk = (sv: SessionView, parent: N | null): void => {
    const n: N = { sv, parent };
    all.push(n);
    sv.forks.forEach((f) => walk(f, n));
  };
  sessions.forEach((sv) => walk(sv, null));
  const quiet = all.filter((n) => !showsLane(n.sv.s)).length;
  const want = all.filter((n) => showsLane(n.sv.s) || quiet < FOLD_MIN);
  const rank = (n: N): [number, number, number] => [URGENCY[rolledStatus(n.sv.s)], n.sv.s.unreviewed > 0 ? 0 : 1, -(Date.parse(n.sv.s.updated) || 0)];
  want.sort((a, b) => {
    const x = rank(a);
    const y = rank(b);
    return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
  });
  const chosen = new Set(want.slice(0, LANE_CAP));
  for (const n of want) {
    if (!chosen.has(n)) continue;
    const chain: N[] = [];
    for (let p = n.parent; p && !chosen.has(p); p = p.parent) chain.push(p);
    if (chain.length && chosen.size + chain.length <= LANE_CAP) chain.forEach((p) => chosen.add(p));
  }
  // lanes in tree order (a session, then its forks); a fork whose parent has no lane stands alone
  const lanes: Lane[] = [];
  const laneOf = new Map<N, Lane>();
  for (const n of all) {
    if (!chosen.has(n)) continue;
    const i = lanes.length;
    const lane: Lane = { sv: n.sv, s: n.sv.s, col: i === 0 ? 0 : 2 + 2 * i, parentLane: (n.parent && laneOf.get(n.parent)) || null };
    laneOf.set(n, lane);
    lanes.push(lane);
  }
  return { lanes, folded: all.filter((n) => !chosen.has(n)).map((n) => n.sv.s) };
}

export function renderGraph(t0: TreeSnapshot, v: ViewState, o: RenderOpts): Row[] {
  const W = o.width;
  const wide = W >= 60;
  const n = nest(t0, { filter: filterOf(v), query: v.query });
  const rows: Row[] = [headerRow(t0, v, o, n.repos), blank()];
  const statusCol = wide ? W - 26 : Math.max(16, W - 12);
  const turnCol = W - 13;
  const pmCol = W - 9;
  const markCol = W - 1;
  // Slice 5 records exist somewhere: a head turn without one changed nothing (or is still running)
  const hasRecords = Object.values(t0.sessions).some((s) => s.turn_list?.length);

  const bandRollup = (b: BranchView): SessionStatus => {
    let best: SessionStatus = 'ended';
    for (const s of bandSessions(b)) {
      const st = rolledStatus(s);
      if (['needs_input', 'error', 'working', 'done', 'idle', 'ended'].indexOf(st) < ['needs_input', 'error', 'working', 'done', 'idle', 'ended'].indexOf(best)) best = st;
    }
    return best;
  };

  const drawBand = (b: BranchView, first: boolean): void => {
    const u = bandUnreviewed(b);
    const rollup = bandRollup(b);
    const auto = first || rollup === 'needs_input' || rollup === 'error' || rollup === 'working';
    const open = v.expanded.has(b.worktree) || (auto && !v.collapsed.has(b.worktree));
    const info: Seg[] = [{ text: `⎇ ${b.name ?? '(detached)'}`, role: 'branch' }];
    if (b.linked) info.push({ text: wide ? ' · worktree' : ' · wt', role: 'branch' });
    for (const x of aheadBehind(b, ' · ')) info.push({ text: ` · ${x}`, role: 'branch' });
    if (b.dirty) info.push({ text: ` · ${b.dirty} uncommitted`, role: 'dim' });
    if (u) info.push({ text: ` · ${u} to review`, role: 'changed' });
    const item: Item = { kind: 'band', id: b.worktree };
    if (!open) {
      const ns = bandSessions(b).length;
      const right = [{ col: statusCol, segs: [{ text: `▸ ${ns} session${ns === 1 ? '' : 's'}`, role: 'dim' as Role }] }];
      if (wide) right.push({ col: turnCol, segs: [statusText(rollup, v.spin)] });
      rows.push(compose(W, info, right, item));
      return;
    }
    rows.push(compose(W, info, [], item));
    drawLanes(b, `quiet:${b.worktree}`);
  };

  /** A band's sessions: lanes for those with something to show, the rest in one fold row (→ unfolds). */
  const drawLanes = (b: BranchView, foldId: string): void => {
    const { lanes, folded } = planLanes(b.sessions);
    const labelCol = lanes.length ? drawLaneSet(lanes, 10) : 10;
    if (!folded.length) return;
    const open = v.expanded.has(foldId);
    const n = folded.length;
    const idle = folded.every((s) => rolledStatus(s) === 'idle');
    const text = `${open ? '▾' : '▸'} ${n} ${idle ? 'idle ' : lanes.length ? 'more ' : ''}session${n === 1 ? '' : 's'}`;
    rows.push(compose(W, [{ text, role: 'dim' }], idle ? [] : [{ col: statusCol, segs: [statusText(mostUrgent(folded.map(rolledStatus)), v.spin)] }], { kind: 'quiet', id: foldId }));
    // unfolded: one session after another, each a lane of its own at column 0 (no staircase)
    if (open) for (const s of folded) drawLaneSet([{ sv: { s, forks: [], depth: 0 }, s, col: 0, parentLane: null }], labelCol, foldId);
  };

  /** Draws parallel lanes; returns the label column used. */
  const drawLaneSet = (lanes: Lane[], minLabel: number, group?: string): number => {
    const labelCol = Math.max(minLabel, lanes[lanes.length - 1].col + 4);

    // items per lane, newest first
    const items: GItem[] = [];
    let order = 0;
    for (const lane of lanes) {
      const s = lane.s;
      const turns = laneTurns(s);
      const head = turns.find((x) => x.n === s.turns);
      const below = turns.filter((x) => x.n < s.turns);
      const unfold = v.expanded.has(`${s.key}#turns`);
      const forkPoints = new Set(lanes.filter((l) => l.parentLane === lane && l.s.forked_from?.turn).map((l) => l.s.forked_from!.turn!));
      const keep = (x: TurnInfo, i: number): boolean => unfold || i < 2 || changedUnreviewed(x) || forkPoints.has(x.n);
      // shown turns are a prefix up to the oldest turn worth keeping; older ones fold
      let lastKeep = -1;
      below.forEach((x, i) => {
        if (keep(x, i)) lastKeep = i;
      });
      const shown = below.slice(0, lastKeep + 1);
      const folded = below.slice(lastKeep + 1);
      const headTime = t(s.updated);
      items.push({ lane, time: headTime, order: order++, kind: 'head', turn: head });
      const subs = shownSubagents(s, v, unfold);
      const ticks = (n: number, time: number): void => {
        for (const a of subs.filter((x) => (n === s.turns ? x.parent_turn >= n : x.parent_turn === n))) items.push({ lane, time, order: order++, kind: 'tick', sub: a });
      };
      ticks(s.turns, headTime);
      let prev = headTime;
      for (const x of shown) {
        const time = Math.min(prev, t(x.ended) || t(x.started) || prev) - 0.001;
        prev = time;
        items.push({ lane, time, order: order++, kind: 'turn', turn: x });
        ticks(x.n, time);
      }
      if (folded.length) items.push({ lane, time: Math.min(prev, t(s.started)) - 0.002, order: order++, kind: 'fold', folded });
    }
    // a fork joins its parent at the parent's fork-point node, or below the parent's last row
    for (const lane of lanes) {
      if (!lane.parentLane) continue;
      const fp = lane.s.forked_from?.turn ?? null;
      const own = items.filter((x) => x.lane === lane);
      const oldest = Math.min(...own.map((x) => x.time));
      const target = items.find((x) => x.lane === lane.parentLane && (x.kind === 'turn' || x.kind === 'head') && x.turn?.n === fp && fp !== null);
      if (target && target.time < oldest) (target.joins ??= []).push(lane);
      else items.push({ lane: lane.parentLane, time: oldest - 0.0005, order: order++, kind: 'turn', joins: [lane] });
    }
    items.sort((a, b) => b.time - a.time || a.order - b.order);

    // lane extents: from its first row to its last (a fork ends at its join row)
    const first = new Map<Lane, number>();
    const last = new Map<Lane, number>();
    items.forEach((it, i) => {
      if (!first.has(it.lane)) first.set(it.lane, i);
      last.set(it.lane, i);
      for (const j of it.joins ?? []) last.set(j, i);
    });
    const laneRole = (l: Lane): Role => agentRole(l.s);

    items.forEach((it, i) => {
      const cells: { ch: string; role: Role }[] = Array.from({ length: labelCol }, () => ({ ch: ' ', role: 'text' as Role }));
      const set = (c: number, ch: string, role: Role): void => {
        if (c >= 0 && c < labelCol) cells[c] = { ch, role };
      };
      for (const l of lanes) if (l !== it.lane && first.get(l)! < i && last.get(l)! > i) set(l.col, '│', laneRole(l));
      const L = it.lane;
      const s = L.s;
      const role = laneRole(L);
      let label: Seg[] = [];
      const right: { col: number; segs: Seg[] }[] = [];
      let item: Item | undefined;
      let narrow: Seg[] = [];
      const turnRight = (x: TurnInfo | undefined, n: number): void => {
        if (!wide) {
          // no room for the turn columns: turn rows carry the turn in the label column instead
          narrow = [{ text: `t${n}`, role: 'dim' }, { text: `  ${pm(x).trim()}`, role: x?.files ? 'text' : 'dim' }, ...(x && x.files > 0 && x.reviewed ? [{ text: ' ✓', role: 'done' as Role }] : [])];
          return;
        }
        right.push({ col: turnCol, segs: [{ text: `t${n}`, role: 'dim' }] });
        if (x) right.push({ col: pmCol, segs: [{ text: pm(x), role: x.files ? 'text' : 'dim' }] });
        if (x && x.files > 0 && x.reviewed) right.push({ col: markCol, segs: [{ text: '✓', role: 'done' }] });
      };
      if (it.kind === 'head') {
        set(L.col, (o.glyph ?? agentGlyph)(s.agent), role);
        label = sessionLabel(s);
        right.push({ col: statusCol, segs: [statusText(rolledStatus(s), v.spin)] });
        if (s.turns && it.turn) turnRight(it.turn, s.turns);
        else if (s.turns && wide) {
          // no record for the newest turn: still running, or it changed nothing
          right.push({ col: turnCol, segs: [{ text: `t${s.turns}`, role: 'dim' }] });
          if (hasRecords) right.push({ col: pmCol, segs: [{ text: pm(undefined), role: 'dim' }] });
        }
        item = { kind: 'session', id: s.key, key: s.key, ...(group ? { group } : {}) };
      } else if (it.kind === 'tick') {
        set(L.col, '├', role);
        set(L.col + 1, '╴', role);
        let c = L.col + 2;
        while (c < labelCol - 1 && lanes.some((l) => l.col === c && first.get(l)! < i && last.get(l)! > i)) c += 2;
        set(c, '↳', 'sub');
        label = [{ text: it.sub!.type ?? 'subagent', role: 'sub' }];
        right.push({ col: statusCol, segs: [subStatus(it.sub!, v.spin)] });
        item = { kind: 'sub', id: `${s.key}/${it.sub!.id}`, key: s.key };
      } else if (it.kind === 'turn') {
        const x = it.turn;
        if (x) {
          set(L.col, changedUnreviewed(x) ? '●' : '○', role);
          turnRight(x, x.n);
          item = { kind: 'turn', id: `${s.key}#${x.n}`, key: s.key, n: x.n };
        } else set(L.col, '├', role);
        if (narrow.length) label = narrow;
        for (const j of it.joins ?? []) {
          for (let c = L.col + 1; c < j.col; c++) set(c, '┄', 'fork');
          set(j.col, '╯', 'fork');
          label = [{ text: 'forked here', role: 'fork' }, ...(narrow.length ? [{ text: ' · ', role: 'dim' as Role }, ...narrow] : [])];
          if (!x && j.s.forked_from?.turn && wide) right.push({ col: turnCol, segs: [{ text: `t${j.s.forked_from.turn}`, role: 'dim' }] });
        }
      } else {
        const f = it.folded!;
        set(L.col, f.some(changedUnreviewed) ? '●' : '○', role);
        const range = f.length === 1 ? `t${f[0].n}` : `t${f[f.length - 1].n}–t${f[0].n}`;
        const allReviewed = f.every((x) => !changedUnreviewed(x));
        const text = `${range} folded`;
        if (wide) right.push({ col: Math.min(turnCol, W - w(text) - (allReviewed ? 2 : 0)), segs: [{ text, role: 'dim' }, ...(allReviewed ? [{ text: ' ✓', role: 'done' as Role }] : [])] });
        else label = [{ text: `${range} folded${allReviewed ? ' ✓' : ''}`, role: 'dim' }];
        item = { kind: 'fold', id: `${s.key}#turns`, key: s.key };
      }
      const graph: Seg[] = merge(cells.map((c) => ({ text: c.ch, role: c.role })));
      rows.push(compose(W, [...graph, ...label], right.filter((g) => g.segs.some((x) => x.text)), item));
    });
    return labelCol;
  };

  const multi = n.repos.length > 1;
  n.repos.forEach((r, ri) => {
    if (multi) rows.push(compose(W, [{ text: r.name, role: 'repo' }, { text: `  ${tildePath(r.root, o.home)}`, role: 'dim' }], [], { kind: 'repo', id: r.key }));
    const rank = ['needs_input', 'error', 'working', 'done', 'idle', 'ended'];
    const recent = (b: BranchView): number => Math.max(...bandSessions(b).map((s) => Date.parse(s.updated) || 0));
    const bands = [...(r.main ? [r.main] : []), ...r.branches].sort((a, b) => rank.indexOf(bandRollup(a)) - rank.indexOf(bandRollup(b)) || recent(b) - recent(a));
    bands.forEach((b, bi) => {
      drawBand(b, ri === 0 && bi === 0);
      const open = rows[rows.length - 1].item?.kind !== 'band' || rows[rows.length - 1].item?.id !== b.worktree;
      if (open && bi < bands.length - 1) rows.push(blank());
    });
    if (ri < n.repos.length - 1) rows.push(blank());
  });
  if (n.loose.length) {
    // the header already ends with a blank row; repos above need one more
    if (n.repos.length) rows.push(blank());
    rows.push(compose(W, [{ text: '(no repo)', role: 'dim' }]));
    drawLanes({ name: null, worktree: '', linked: false, ahead: null, behind: null, base: null, dirty: null, sessions: n.loose }, 'quiet:(no repo)');
  }
  if (!n.repos.length && !n.loose.length) rows.push(...emptyRows(t0, v, o));
  return rows;
}

export function render(t: TreeSnapshot, v: ViewState, o: RenderOpts): Row[] {
  return v.view === 'graph' ? renderGraph(t, v, o) : renderTree(t, v, o);
}

/** One short line for herdr's tab bar: `snowy tree --summary`. */
export function summaryLine(t: TreeSnapshot): string {
  const c = counts(t);
  const parts: string[] = [];
  if (c.needs) parts.push(`${c.needs} needs you`);
  if (c.error) parts.push(`${c.error} failed`);
  if (c.working) parts.push(`${c.working} working`);
  if (c.done) parts.push(`${c.done} done`);
  if (!parts.length && c.idle) parts.push(`${c.idle} idle`);
  if (c.unreviewed) parts.push(`${c.unreviewed} to review`);
  return parts.length ? parts.join(' · ') : 'no sessions';
}

export const plainText = (rows: Row[]): string[] => rows.map((r) => r.spans.map((s) => s.text).join('').replace(/\s+$/, ''));
