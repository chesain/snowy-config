// `sessions` consumer (Feature A, docs/04): builds the session graph from every hook event and
// serves it.
//   GET  /v1/tree          the tree (snowy.tree.v1, JSON), turn records attached
//   GET  /v1/tree/stream   NDJSON: the tree now, then the tree again after every change
//   POST /v1/tree/seen     {"key":"<agent>:<id>"}: the user looked at it (done → idle)
//   GET  /v1/tree/health   counters: events, backfill, git runs, herdr token reports
// State persists to $XDG_STATE_HOME/snowy/sessions/ so a daemon restart keeps the graph. On
// start it backfills from `claude agents --json` and Codex's session index (structure only).
// Branch ahead/behind and dirty counts come from git with GIT_OPTIONAL_LOCKS=0, cached, refreshed
// on turn.end and at most every 30 s. herdr panes get sidebar tokens (herdr-tokens.ts): since
// Slice 8d the tree under each session row and the list's order (src/slice8/sidetree.ts), from
// herdr's `agent.list`; with snowy's tree layout in herdr's config, snowy's agent view is set on
// start and after a herdr restart, and released (with the tokens) when the consumer stops.
// Off by default: `snowy switch tree on` turns it on in pipeline.json.
import fs from 'node:fs';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { writeJsonAtomic } from '../core/jsonfile.ts';
import type { Consumer, ConsumerCtx } from '../daemon/bus.ts';
import { sendJson } from '../daemon/bus.ts';
import type { GitRunner } from '../pipeline/repo.ts';
import { realGit, repoLookup } from '../pipeline/repo.ts';
import type { SessionNode, TreeSnapshot } from '../tree/model.ts';
import { sessionKey } from '../tree/model.ts';
import { TurnReader } from '../tree/turns.ts';
import { enrich, loadState, reposFile, sessionFile } from '../tree/state.ts';
import { STALE_MS, SessionGraph } from './sessions-graph.ts';
import type { BranchMeta } from './sessions-graph.ts';
import { codexBackfill, readClaudeFork, readClaudeSubagents, readCodexMeta, readSpawned, parseClaudeAgents, realClaudeAgents } from './sessions-backfill.ts';
import type { ClaudeAgentsRunner } from './sessions-backfill.ts';
import { HerdrTokenClient, TokenSync, herdrSocketPath } from './herdr-tokens.ts';
import type { HerdrCaller, TokenSink, Tokens } from './herdr-tokens.ts';
import { parseAgentList, sidebarTokens } from '../slice8/sidetree.ts';
import type { AgentEntry } from '../slice8/sidetree.ts';
import { clearView, setView, treeLayoutOn } from '../slice8/sideview.ts';
import { runningSubagents } from '../slice7/state.ts';

const GIT_REFRESH_MS = 30_000;
/** Codex sessions from the index are backfilled when updated this recently */
const CODEX_BACKFILL_MS = 12 * 3600_000;
/** Before a stale Claude session is pruned, `claude agents --json` is asked again, at most this often */
const ROSTER_RECHECK_MS = 10 * 60_000;

export type SessionsOpts = {
  /** git for ahead/behind/dirty (default: real git with GIT_OPTIONAL_LOCKS=0) */
  git?: GitRunner;
  /** `claude agents --json`; default: the real CLI only in the real home; null = never */
  claudeAgents?: ClaudeAgentsRunner | null;
  /** herdr token sink; default: herdr's socket only in the real home; null = no tokens */
  herdr?: TokenSink | null;
  env?: NodeJS.ProcessEnv;
  /** background timers (git refresh, turn-record rescan); tests turn them off */
  timers?: boolean;
  /** persistence debounce */
  flushMs?: number;
};

export type SessionsConsumer = Consumer & {
  graph: SessionGraph;
  tree: () => TreeSnapshot;
  flush: () => void;
  backfill: () => Promise<void>;
  /** prune, after asking the Claude roster about sessions that would go as stale (the 30 s timer runs it) */
  prune: () => Promise<void>;
  refreshGit: (worktree: string, force?: boolean) => Promise<void>;
  syncTokens: () => Promise<number>;
  stats: () => any;
};

/** Count entries in `git status --porcelain=v1 -z` output (a rename or copy carries a second path). */
export function countStatus(z: string): number {
  const parts = z.split('\0').filter((p) => p.length);
  let n = 0;
  for (let i = 0; i < parts.length; i++) {
    n++;
    const xy = parts[i].slice(0, 2);
    if (/[RC]/.test(xy)) i++;
  }
  return n;
}

export function sessionsConsumer(opts: SessionsOpts = {}): SessionsConsumer {
  let ctx: ConsumerCtx | null = null;
  let stateDir = '';
  let turns: TurnReader | null = null;
  const graph = new SessionGraph();
  const git = opts.git ?? realGit;
  const dirty = new Set<string>();
  let removed: string[] = [];
  let flushTimer: NodeJS.Timeout | null = null;
  let streamTimer: NodeJS.Timeout | null = null;
  let tokenTimer: NodeJS.Timeout | null = null;
  const timers: NodeJS.Timeout[] = [];
  const subscribers = new Set<ServerResponse>();
  const gitBusy = new Map<string, Promise<void>>();
  let tokens: TokenSync | null = null;
  let sink: TokenSink | null = null;
  let lastServedRev = -1;
  /** session key → subagent id → its last event (ms): a subagent with no event for 2 hours stops counting as running */
  const subSeen = new Map<string, Map<string, number>>();
  const st = { events: 0, backfill: { claude: 0, codex: 0, ended: 0, repos: 0, no_repo: 0, error: null as string | null }, roster: { checks: 0, seen: 0, error: null as string | null }, git: { runs: 0, errors: 0 }, tokens: 0, flushes: 0, agentList: null as string | null, view: { set: 0, at: null as string | null, error: null as string | null } };
  /** snowy's agent view: to be set (start, herdr restart), and whether it was (so stop releases it) */
  let viewWanted = true;
  let viewSet = false;
  let rosterChecked = 0;
  /** cwd → repo for backfilled sessions: the lookup hook events use (git rev-parse, GIT_OPTIONAL_LOCKS=0), cached */
  const findRepo = repoLookup(git);
  const lookupRepo = async (cwd: string): Promise<SessionNode['repo']> => {
    const r = await findRepo(cwd);
    return r ? { key: r.key, root: r.root, worktree: r.worktree, branch: r.branch } : null;
  };

  const now = (): Date => (ctx ? ctx.now() : new Date());

  const tree = (): TreeSnapshot => enrich(graph.snapshot(now()), turns);

  /** Copy the unreviewed counts into the graph (pruning keeps sessions with unreviewed turns longer). */
  const prune = (): void => {
    const t = tree();
    for (const s of graph.sessions.values()) s.unreviewed = t.sessions[s.key]?.unreviewed ?? 0;
    const gone = graph.prune(now().getTime());
    for (const k of subSeen.keys()) if (!graph.sessions.has(k)) subSeen.delete(k);
    if (gone.length) {
      removed.push(...gone);
      changed([]);
    }
  };

  /** `claude agents --json`: the injected runner, else the real CLI only in the real home */
  const rosterRunner = (): ClaudeAgentsRunner | null => (opts.claudeAgents === undefined ? (ctx?.paths.isRealHome ? realClaudeAgents : null) : opts.claudeAgents);

  /** The roster listed these sessions now: they are live, so their `updated` moves to now (never pruned as stale while listed). */
  const seenByRoster = (ids: Set<string>, at: Date): string[] => {
    rosterChecked = at.getTime();
    const keys = graph.rosterSeen('claude', ids, at.toISOString());
    st.roster.seen += keys.length;
    return keys;
  };

  /** prune(), but a live Claude session that would go as stale is first checked against the roster. */
  const pruneChecked = async (): Promise<void> => {
    const runner = rosterRunner();
    const at = now();
    const stale = [...graph.sessions.values()].some((s) => s.agent === 'claude' && s.status !== 'ended' && at.getTime() - Date.parse(s.updated) > STALE_MS);
    if (runner && stale && at.getTime() - rosterChecked >= ROSTER_RECHECK_MS) {
      // set before the call, so an overlapping pass does not ask again
      rosterChecked = at.getTime();
      st.roster.checks++;
      try {
        changed(seenByRoster(new Set(parseClaudeAgents(await runner()).map((e) => e.id)), at));
        st.roster.error = null;
      } catch (e: any) {
        // the roster could not answer: stale sessions go, as before
        st.roster.error = `claude agents --json: ${String(e?.message ?? e).split('\n')[0]}`;
        ctx?.log(`sessions: roster check ${st.roster.error}`);
      }
    }
    prune();
  };

  const flush = (): void => {
    if (flushTimer) clearTimeout(flushTimer);
    flushTimer = null;
    if (!stateDir) return;
    for (const k of dirty) {
      const s = graph.sessions.get(k);
      if (!s) continue;
      const { turn_list: _drop, ...keep } = s;
      writeJsonAtomic(sessionFile(stateDir, s), keep);
    }
    dirty.clear();
    for (const k of removed) {
      const [agent, ...rest] = k.split(':');
      fs.rmSync(sessionFile(stateDir, { agent, id: rest.join(':') }), { force: true });
    }
    removed = [];
    writeJsonAtomic(reposFile(stateDir), { v: 1, repos: [...graph.repos.values()], branches: [...graph.branches.values()] });
    st.flushes++;
  };

  const sendStream = (): void => {
    streamTimer = null;
    if (!subscribers.size || graph.rev === lastServedRev) return;
    lastServedRev = graph.rev;
    const line = JSON.stringify(tree()) + '\n';
    for (const r of subscribers) {
      if (r.writableLength > 1024 * 1024) {
        r.destroy();
        subscribers.delete(r);
      } else r.write(line);
    }
  };

  /**
   * Claude subagents that finished without a SubagentStop: a web-fetch stand-in sends no SubagentStart or
   * SubagentStop, only tool events, so its row stays running (seen live 2026-12-09). Its meta file says
   * `finished`, so a running row is settled from it: at the parent's turn end, on the 30 s sweep, at backfill.
   */
  const settleClaudeSubagents = (s: SessionNode, at: string): boolean => {
    if (s.agent !== 'claude' || s.status === 'ended' || !s.transcript || !s.subagents.some((a) => a.status === 'running')) return false;
    let n = false;
    for (const m of readClaudeSubagents(s.transcript)) {
      if (!m.finished) continue;
      const a = s.subagents.find((x) => x.status === 'running' && (x.id === m.id || x.id === `agent-${m.id}`));
      if (!a) continue;
      a.status = 'done';
      a.ended ??= at;
      n = true;
    }
    return n;
  };

  const desiredTokens = (agents: AgentEntry[] | null): Map<string, Tokens> => sidebarTokens({ tree: tree(), agents, nowMs: now().getTime(), lastSeen: (k, id) => subSeen.get(k)?.get(id) });

  /** herdr's socket for agent.list and the view (the real client, or a test's fake with `call`) */
  const caller = (): HerdrCaller | null => (sink && typeof (sink as Partial<HerdrCaller>).call === 'function' ? (sink as unknown as HerdrCaller) : null);

  /** snowy's order on herdr's list, only while snowy's tree layout is in herdr's config; retried on the next sync until herdr takes it */
  const setOrder = async (h: HerdrCaller): Promise<void> => {
    if (!ctx || !treeLayoutOn(ctx.paths)) {
      viewWanted = false;
      return;
    }
    const r = await setView(h);
    st.view.error = r.ok ? null : (r.error ?? 'no answer');
    if (!r.ok) return;
    viewWanted = false;
    viewSet = true;
    st.view.set++;
    st.view.at = now().toISOString();
  };

  const syncTokens = async (): Promise<number> => {
    tokenTimer = null;
    if (!tokens) return 0;
    const h = caller();
    let agents: AgentEntry[] | null = null;
    if (h) {
      const r = await h.call('agent.list', {});
      agents = r.ok ? parseAgentList(r.result) : null;
      st.agentList = r.ok ? (agents ? null : 'not an agent list') : (r.error ?? 'no answer');
    }
    const n = await tokens.sync(desiredTokens(agents));
    st.tokens += n;
    if (h && viewWanted) await setOrder(h);
    return n;
  };

  const changed = (keys: string[]): void => {
    for (const k of keys) dirty.add(k);
    if (!flushTimer) {
      flushTimer = setTimeout(flush, opts.flushMs ?? 200);
      flushTimer.unref?.();
    }
    if (subscribers.size && !streamTimer) {
      streamTimer = setTimeout(sendStream, 100);
      streamTimer.unref?.();
    }
    if (tokens && !tokenTimer) {
      tokenTimer = setTimeout(() => void syncTokens().catch((e) => ctx?.log(`sessions: tokens: ${e?.message ?? e}`)), 300);
      tokenTimer.unref?.();
    }
  };

  const refreshGit = (worktree: string, force = false): Promise<void> => {
    const b = graph.branches.get(worktree);
    if (!b) return Promise.resolve();
    const nowMs = now().getTime();
    if (!force && nowMs - b.refreshed < GIT_REFRESH_MS) return Promise.resolve();
    const busy = gitBusy.get(worktree);
    if (busy) return busy;
    const job = (async () => {
      b.refreshed = nowMs;
      st.git.runs++;
      const next: Partial<BranchMeta> = {};
      try {
        next.dirty = countStatus(await git(['status', '--porcelain=v1', '-z', '--untracked-files=normal', '--ignore-submodules=dirty'], worktree));
      } catch {
        st.git.errors++;
        next.dirty = null;
      }
      let base: string | null = null;
      try {
        base = (await git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'], worktree)).trim() || null;
      } catch {
        for (const cand of ['main', 'master']) {
          if (cand === b.name) break;
          try {
            await git(['rev-parse', '--verify', '--quiet', `refs/heads/${cand}`], worktree);
            base = cand;
            break;
          } catch {
            /* next */
          }
        }
      }
      next.base = base;
      next.ahead = next.behind = null;
      if (base) {
        try {
          const [behind, ahead] = (await git(['rev-list', '--left-right', '--count', `${base}...HEAD`], worktree)).trim().split(/\s+/).map(Number);
          if (Number.isFinite(ahead) && Number.isFinite(behind)) Object.assign(next, { ahead, behind });
        } catch {
          st.git.errors++;
        }
      }
      const cur = graph.branches.get(worktree);
      if (cur && (cur.dirty !== next.dirty || cur.ahead !== next.ahead || cur.behind !== next.behind || cur.base !== next.base)) {
        Object.assign(cur, next);
        graph.rev++;
        changed([]);
      }
    })().finally(() => gitBusy.delete(worktree));
    gitBusy.set(worktree, job);
    return job;
  };

  const backfill = async (): Promise<void> => {
    if (!ctx) return;
    const { paths } = ctx;
    const nowD = now();
    const runner = rosterRunner();
    const touched: string[] = [];
    let repos = 0;
    const lookup = async (cwd: string): Promise<SessionNode['repo']> => {
      const r = await lookupRepo(cwd);
      if (r) repos++;
      return r;
    };
    if (runner) {
      try {
        const list = parseClaudeAgents(await runner());
        for (const e of list) {
          const s = graph.upsertBackfill(e, await lookup(e.cwd));
          if (s) touched.push(s.key);
        }
        const live = new Set(list.map((e) => e.id));
        st.backfill.ended += graph.reconcile('claude', live, nowD.toISOString());
        touched.push(...seenByRoster(live, nowD));
        st.backfill.claude = list.length;
      } catch (e: any) {
        st.backfill.error = `claude agents --json: ${String(e?.message ?? e).split('\n')[0]}`;
        ctx.log(`sessions: backfill ${st.backfill.error}`);
      }
    }
    // both Codex homes, $CODEX_HOME (~/.codex) and ~/.codex-personal (codexp): each keeps its own
    // session_index.jsonl and rollouts; thread ids are unique across them, so the graph needs no home
    let codexSessions = 0;
    for (const codexDir of [...new Set([paths.codexDir, paths.codexPersonalDir].map((d) => path.resolve(d)))]) {
      try {
        const cx = codexBackfill(codexDir, nowD, nowD.getTime() - CODEX_BACKFILL_MS);
        for (const e of cx.sessions) {
          const s = graph.upsertBackfill(e, await lookup(e.cwd));
          if (s) touched.push(s.key);
        }
        for (const a of cx.subagents) {
          const p = graph.sessions.get(sessionKey('codex', a.parent));
          if (p && !p.subagents.some((x) => x.id === a.id)) {
            p.subagents.push({ id: a.id, type: a.role, status: 'done', parent_turn: p.turns, started: p.started, ended: null, depth: a.depth });
            touched.push(p.key);
          }
          graph.aliases.set(sessionKey('codex', a.id), { parent: sessionKey('codex', a.parent), sub: a.id });
        }
        codexSessions += cx.sessions.length;
      } catch (e: any) {
        ctx.log(`sessions: codex backfill (${codexDir}): ${e?.message ?? e}`);
      }
    }
    st.backfill.codex = codexSessions;
    // sessions still without a repo (saved state, or a hook event whose lookup failed): resolve their cwd
    for (const s of [...graph.sessions.values()]) {
      if (s.repo || s.status === 'ended' || !s.cwd) continue;
      const r = await lookup(s.cwd);
      if (r && graph.fillRepo(s.key, r)) touched.push(s.key);
    }
    st.backfill.repos = repos;
    // what stays in "(no repo)": live sessions whose cwd is not inside a git repo
    st.backfill.no_repo = [...graph.sessions.values()].filter((s) => !s.repo && s.status !== 'ended').length;
    // Claude subagents from their meta files, for live sessions snowy knows the transcript of
    for (const s of graph.sessions.values()) {
      if (s.agent !== 'claude' || s.status === 'ended' || !s.transcript) continue;
      if (settleClaudeSubagents(s, now().toISOString())) touched.push(s.key);
      for (const m of readClaudeSubagents(s.transcript)) {
        if (s.subagents.some((a) => a.id === m.id || a.id === `agent-${m.id}`)) continue;
        s.subagents.push({ id: m.id, type: m.type, status: m.finished ? 'done' : 'running', parent_turn: s.turns, started: s.started, ended: null, depth: m.depth });
        touched.push(s.key);
      }
    }
    graph.rev++;
    changed(touched);
    // now that the roster has vouched for its live sessions: old ended ones and stale ones go
    prune();
  };

  const readBody = (req: IncomingMessage): Promise<string> =>
    new Promise((resolve, reject) => {
      let d = '';
      req.setEncoding('utf8');
      req.on('data', (c) => {
        d += c;
        if (d.length > 4096) req.destroy();
      });
      req.on('end', () => resolve(d));
      req.on('error', reject);
    });

  const consumer: SessionsConsumer = {
    name: 'sessions',
    defaultOn: false,
    queue: 5000,
    graph,
    tree,
    flush,
    backfill,
    prune: pruneChecked,
    refreshGit,
    syncTokens,
    stats: () => ({ ...st, sessions: graph.sessions.size, subscribers: subscribers.size, herdr: sink instanceof HerdrTokenClient ? { socket: sink.socketPath, ...sink.stats, lastError: sink.lastError } : sink ? 'injected' : null }),
    async start(c) {
      ctx = c;
      stateDir = c.paths.stateDir;
      turns = new TurnReader(stateDir);
      graph.readers = {
        codexMeta: (t) => readCodexMeta(t),
        claudeFork: (t, v) => readClaudeFork(t, v),
        spawned: readSpawned(stateDir),
      };
      const saved = loadState(stateDir);
      for (const s of saved.sessions) graph.sessions.set(s.key, s);
      for (const r of saved.repos) graph.repos.set(r.key, r);
      for (const b of saved.branches) graph.branches.set(b.worktree, { ...b, refreshed: 0 });
      // with a Claude roster, the backfill prunes once the roster has said which saved sessions still live
      if (!rosterRunner()) prune();
      sink = opts.herdr === undefined ? (c.paths.isRealHome ? new HerdrTokenClient(herdrSocketPath(c.paths, opts.env ?? process.env)) : null) : opts.herdr;
      tokens = sink ? new TokenSync(sink) : null;
      // a restarted herdr holds no view: set it again
      sink?.onReset?.(() => (viewWanted = true));
      if (opts.timers !== false) {
        // backfill after the daemon is up; the hook that started it is answered first
        const t0 = setTimeout(() => void backfill().catch((e) => c.log(`sessions: backfill: ${e?.message ?? e}`)), 50);
        const t1 = setInterval(() => {
          for (const s of graph.sessions.values()) if (s.repo && s.status !== 'ended') void refreshGit(s.repo.worktree);
          const settled = [...graph.sessions.values()].filter((s) => settleClaudeSubagents(s, now().toISOString())).map((s) => s.key);
          if (settled.length) (graph.rev++, changed(settled));
          void pruneChecked().catch((e) => c.log(`sessions: prune: ${e?.message ?? e}`));
          // resends tokens herdr lost in a restart (TokenSync only sends what it has not sent)
          if (tokens) void syncTokens().catch((e) => c.log(`sessions: tokens: ${e?.message ?? e}`));
        }, GIT_REFRESH_MS);
        // turn records arrive from Slice 5 on their own schedule: rescan for count changes
        let lastUnrev = '';
        let ticks = 0;
        const t2 = setInterval(() => {
          if (!subscribers.size && !tokens) return;
          // the sidebar: subagent ages tick; herdr-radar's activity order, its gap and new panes move with no snowy event
          const ages = (): boolean => [...graph.sessions.values()].some((s) => s.status !== 'ended' && runningSubagents(s, now().getTime(), (id) => subSeen.get(s.key)?.get(id)) > 0);
          if (tokens && (++ticks % 3 === 0 || ages())) void syncTokens().catch((e) => c.log(`sessions: tokens: ${e?.message ?? e}`));
          const sig = JSON.stringify(Object.values(tree().sessions).map((s) => [s.key, s.unreviewed, s.turns]));
          if (sig !== lastUnrev) {
            lastUnrev = sig;
            graph.rev++;
            changed([]);
          }
        }, 5000);
        for (const t of [t0, t1, t2]) t.unref?.();
        timers.push(t0, t1, t2);
      }
    },
    async stop() {
      for (const t of timers) clearTimeout(t);
      if (streamTimer) clearTimeout(streamTimer);
      if (tokenTimer) clearTimeout(tokenTimer);
      for (const r of subscribers) r.end();
      subscribers.clear();
      await Promise.all([...gitBusy.values()]);
      flush();
      // release herdr's list: snowy's tokens and its order (bounded: a stuck herdr must not hold the daemon)
      const h = caller();
      const release = async (): Promise<void> => {
        if (tokens) await tokens.sync(new Map());
        if (h && viewSet) {
          await clearView(h);
          viewSet = false;
        }
      };
      await Promise.race([release().catch(() => undefined), new Promise((r) => setTimeout(r, 3000).unref?.())]);
      sink?.close?.();
    },
    handle(d) {
      st.events++;
      const before = graph.rev;
      graph.apply(d);
      if (d.event.session?.id) {
        // a subagent's event (Claude: event.subagent; Codex: its own thread, an alias of the parent) keeps it counted as running
        const sk = sessionKey(d.event.agent, d.event.session.id);
        const al = graph.aliases.get(sk);
        const sub = d.event.subagent?.id ?? al?.sub;
        const owner = al ? al.parent : sk;
        if (sub) (subSeen.get(owner) ?? subSeen.set(owner, new Map()).get(owner)!).set(sub, Date.parse(d.event.ts) || now().getTime());
      }
      if (d.event.agent === 'claude' && d.event.event === 'turn.end' && !d.event.subagent?.id) {
        const s = graph.sessions.get(sessionKey('claude', d.event.session.id));
        if (s && settleClaudeSubagents(s, d.event.ts)) graph.rev++;
      }
      if (graph.rev === before) return;
      const k = sessionKey(d.event.agent, d.event.session.id);
      const alias = graph.aliases.get(k);
      changed([alias ? alias.parent : k]);
      if (!graph.sessions.has(k) && !alias) removed.push(k);
      const wt = d.event.repo?.worktree;
      if (wt && (d.event.event === 'turn.end' || d.event.event === 'session.start')) return refreshGit(wt, d.event.event === 'turn.end');
      if (wt) void refreshGit(wt);
    },
    routes: [
      { method: 'GET', path: '/v1/tree', handle: (_req, res) => sendJson(res, tree()) },
      { method: 'GET', path: '/v1/tree/health', handle: (_req, res) => sendJson(res, consumer.stats()) },
      {
        method: 'GET',
        path: '/v1/tree/stream',
        handle: (_req, res) => {
          res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store' });
          res.write(JSON.stringify(tree()) + '\n');
          subscribers.add(res);
          res.on('close', () => subscribers.delete(res));
        },
      },
      {
        method: 'POST',
        path: '/v1/tree/seen',
        handle: async (req, res) => {
          let key = '';
          try {
            key = String(JSON.parse(await readBody(req))?.key ?? '');
          } catch {
            return sendJson(res, { error: 'body must be {"key":"<agent>:<id>"}' }, 400);
          }
          const ok = graph.markSeen(key);
          if (ok) changed([key]);
          sendJson(res, { ok, key });
        },
      },
    ],
  };
  return consumer;
}
