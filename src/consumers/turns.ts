// `turns` consumer (Slice 5, docs/05 §Capture): a snapshot of the worktree when a prompt
// arrives and another when the turn ends; the difference is what the turn changed, Bash and
// subagent edits included. Snapshots run in the daemon on one serial git queue per worktree,
// so parallel sessions never race on git. A PreToolUse barrier holds a write-capable tool
// call only while its session's start snapshot is still running (at most ~2 s, then open).
//
//   turn.start (sync)  → open the turn, queue its `start` snapshot (closes an open previous
//                        turn as interrupted: Claude has no interrupt event)
//   tool.pre  (sync)   → the barrier
//   tool.*, subagent.* → attribution evidence, in memory
//   turn.end | turn.fail | turn.interrupt | session.end | 10 min idle
//                      → `stop` snapshot → git diff-tree → turns/<repoKey>/<session>-<n>.json
//
// Prompt text, tool input and messages stay in memory; the record keeps the first 80
// characters of the prompt and the agent's Changed / Why / Check lines, nothing else.
import fs from 'node:fs';
import path from 'node:path';
import type { ServerResponse } from 'node:http';
import type { Consumer, ConsumerCtx } from '../daemon/bus.ts';
import type { Delivered, EventV1, Repo } from '../pipeline/event.ts';
import { ulid } from '../pipeline/event.ts';
import type { Paths } from '../core/paths.ts';
import { gitExec } from '../git/exec.ts';
import type { GitExec } from '../git/exec.ts';
import { TURN_REF_PREFIX, diffTree, listRefs, session8, snapshot, turnRef, updateRefs } from '../git/snapshot.ts';
import type { RefOp, Snap } from '../git/snapshot.ts';
import { levelFor, readTurnsConfig } from '../turns/config.ts';
import type { TurnsConfig } from '../turns/config.ts';
import { appendSnapLog, maxRecordedTurn, noteRepo, readRecord, recordFile, writeRecord } from '../turns/record.ts';
import type { Closed, End, TurnRecord } from '../turns/record.ts';
import { parseSummary, promptSummary } from '../turns/summary.ts';
import { bashEditDiffFiles, claudeBashFiles, codexFileChanges, fileSize, readRows } from '../turns/transcript.ts';
import { attribute, relTo } from '../turns/attrib.ts';
import type { Evidence, Window } from '../turns/attrib.ts';

/** Shell tools: Claude Bash/PowerShell; Codex reports its shell as `Bash` to hooks (codex-rs/core/src/tools/hook_names.rs). */
export const BASH_TOOLS = new Set(['Bash', 'PowerShell', 'shell', 'exec', 'exec_command', 'local_shell', 'unified_exec', 'write_stdin']);
export const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'apply_patch']);
const MCP_READONLY = /(?:^|[_-])(get|list|read|search|fetch|query|find|view|describe|show|lookup|status|count|resolve)(?:[_-]|$)/i;

/** Tools the barrier holds: edit tools, shells, and MCP tools whose name does not say they only read. */
export function writeCapable(tool: string): boolean {
  if (EDIT_TOOLS.has(tool) || BASH_TOOLS.has(tool)) return true;
  if (tool.startsWith('mcp__')) return !MCP_READONLY.test(tool.split('__').slice(2).join('__'));
  return false;
}

/** Commands that move the worktree to other commits (their turns are kept out of pace levels). */
export const GIT_SYNC = /\bgit\s+(?:-[Cc]\s+\S+\s+)*(?:pull|merge|rebase|checkout|switch|cherry-pick|revert|am|reset\s+--hard|stash\s+(?:pop|apply))\b/;

type Win = { t0: number; t1: number | null; id: string | null };
type Sub = { id: string; type: string; t0: number; t1: number | null; transcript: string | null };
type Act = { session: string; t0: number; t1: number; files: string[]; bash: boolean };

type Turn = {
  skey: string;
  agent: 'claude' | 'codex';
  session: string;
  /** the envelope's turn.n; `n` adds the session's offset (records survive a daemon restart) */
  eventN: number;
  n: number;
  id: string;
  repo: Repo;
  worktree: string;
  cwd: string;
  turnId: string | null;
  prompt: string;
  startedAt: number;
  endedAt: number | null;
  lastEvent: number;
  startJob: Promise<Snap | null>;
  startDone: boolean;
  start: Snap | null;
  closing: boolean;
  end: End;
  closedBy: Closed;
  done: Promise<void> | null;
  tools: number;
  /** absolute path → agent | bash | subagent:<type> (from hook events) */
  own: Map<string, Set<string>>;
  bash: Win[];
  inflight: Map<string, number>;
  subagents: Map<string, Sub>;
  transcript: string | null;
  offset: number;
  gitSync: boolean;
  summary: TurnRecord['summary'];
};

type Sess = { skey: string; cur: Turn | null; last: Turn | null; offset: number | null; lastEvent: number; skipN: number | null };
type Wt = { worktree: string; queue: Promise<unknown>; turns: Turn[]; activity: Act[] };

export type TurnsStatus = {
  open: number;
  sessions: number;
  turns: number;
  records: number;
  empty: number;
  skipped: number;
  errors: number;
  lastError: { at: string; message: string } | null;
  barrier: { checks: number; waits: number; waitedMs: number; maxMs: number; timeouts: number };
};

export type TurnsOpts = {
  git?: GitExec;
  /** overrides for snowy's config (tests) */
  config?: Partial<TurnsConfig>;
  /** how often idle turns are closed (default 30 s) */
  tickMs?: number;
  /** clock for idle checks (default Date.now) */
  clock?: () => number;
  tmpDir?: string;
};

const skeyOf = (e: EventV1): string => `${e.agent}:${e.session.id}`;

export class TurnsEngine {
  paths!: Paths;
  cfg!: TurnsConfig;
  git: GitExec;
  log: (msg: string) => void = () => {};
  sessions = new Map<string, Sess>();
  wts = new Map<string, Wt>();
  pending = 0;
  st: TurnsStatus = { open: 0, sessions: 0, turns: 0, records: 0, empty: 0, skipped: 0, errors: 0, lastError: null, barrier: { checks: 0, waits: 0, waitedMs: 0, maxMs: 0, timeouts: 0 } };
  private opts: TurnsOpts;
  private timer: NodeJS.Timeout | null = null;
  private clock: () => number;

  constructor(opts: TurnsOpts = {}) {
    this.opts = opts;
    this.git = opts.git ?? gitExec();
    this.clock = opts.clock ?? Date.now;
  }

  start(ctx: Pick<ConsumerCtx, 'paths' | 'log'>): void {
    this.paths = ctx.paths;
    this.log = ctx.log;
    this.cfg = { ...readTurnsConfig(ctx.paths), ...(this.opts.config ?? {}) };
    if (this.timer) clearInterval(this.timer);
    this.timer = setInterval(() => this.tick(), this.opts.tickMs ?? 30_000);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.idle();
  }

  /** Wait until every queued git job has finished (tests, shutdown). */
  async idle(timeoutMs = 30_000): Promise<void> {
    const until = Date.now() + timeoutMs;
    while (this.pending > 0 && Date.now() < until) await new Promise((r) => setTimeout(r, 5));
  }

  status(): TurnsStatus {
    let open = 0;
    for (const s of this.sessions.values()) if (s.cur) open++;
    return { ...this.st, open, sessions: this.sessions.size, barrier: { ...this.st.barrier } };
  }

  // ---------- events ----------

  async syncReply(d: Delivered): Promise<void> {
    const e = d.event;
    if (e.event === 'turn.start') this.begin(d);
    else if (e.event === 'tool.pre') await this.barrier(e);
  }

  handle(d: Delivered): void {
    const e = d.event;
    const at = Date.parse(e.ts);
    const s = this.sessions.get(skeyOf(e));
    if (s) s.lastEvent = this.clock();
    const t = s?.cur ?? null;
    if (t) t.lastEvent = this.clock();
    switch (e.event) {
      case 'turn.start':
        this.begin(d); // normally done already by the sync reply
        return;
      case 'tool.pre':
        if (t && e.tool) this.toolPre(t, d, at);
        return;
      case 'tool.post':
      case 'tool.fail':
        if (e.tool && e.repo) this.toolPost(t, d, at);
        return;
      case 'subagent.start':
      case 'subagent.stop':
        if (t && e.subagent) this.subagent(t, e, at);
        return;
      case 'turn.end':
      case 'turn.fail':
      case 'turn.interrupt': {
        // inferred = Claude's next prompt; begin() already closed that turn with the new start
        if (e.inferred || e.subagent || !s) return;
        const end: End = e.event === 'turn.end' ? 'stop' : e.event === 'turn.fail' ? 'failed' : 'interrupted';
        const by: Closed = e.event === 'turn.end' ? 'stop' : e.event === 'turn.fail' ? 'failure' : 'interrupt';
        const summary = parseSummary(d.raw?.last_assistant_message);
        if (t) {
          if (summary) t.summary = summary;
          this.close(t, end, by, at);
        } else if (s.last && s.last.eventN === e.turn.n && s.last.done) {
          // a second Stop for the same turn (a Stop hook kept it going), or Stop after an idle close
          if (summary) s.last.summary = summary;
          this.reclose(s.last, end, by, at);
        }
        return;
      }
      case 'session.end':
        if (s) {
          if (t) this.close(t, 'interrupted', 'session-end', at);
          const done = s.last?.done ?? Promise.resolve();
          void done.finally(() => {
            if (this.sessions.get(s.skey) === s && !s.cur) this.sessions.delete(s.skey);
          });
        }
        return;
      default:
    }
  }

  private sess(e: EventV1): Sess {
    const k = skeyOf(e);
    let s = this.sessions.get(k);
    if (!s) {
      s = { skey: k, cur: null, last: null, offset: null, lastEvent: this.clock(), skipN: null };
      this.sessions.set(k, s);
    }
    return s;
  }

  private wt(worktree: string): Wt {
    let w = this.wts.get(worktree);
    if (!w) {
      w = { worktree, queue: Promise.resolve(), turns: [], activity: [] };
      this.wts.set(worktree, w);
    }
    return w;
  }

  private enqueue<T>(w: Wt, job: () => Promise<T>): Promise<T> {
    this.pending++;
    const run = w.queue.then(job);
    w.queue = run.then(
      () => undefined,
      () => undefined,
    );
    void w.queue.finally(() => this.pending--);
    return run;
  }

  /** Open a turn (idempotent per session and turn number) and queue its start snapshot. */
  begin(d: Delivered): void {
    const e = d.event;
    if (e.subagent) return;
    const s = this.sess(e);
    if ((s.cur ?? s.last)?.eventN === e.turn.n || s.skipN === e.turn.n) return;
    const at = Date.parse(e.ts);
    const prev = s.cur;
    s.cur = null;
    if (!e.repo) {
      // not a git repo: shadow repos come later (docs/05 §Edge cases)
      this.st.skipped++;
      s.skipN = e.turn.n;
      if (prev) this.close(prev, 'interrupted', 'next-prompt', at);
      return;
    }
    const transcript = e.session.transcript;
    const t: Turn = {
      skey: s.skey,
      agent: e.agent,
      session: e.session.id,
      eventN: e.turn.n,
      n: e.turn.n,
      id: ulid(),
      repo: e.repo,
      worktree: e.repo.worktree,
      cwd: e.cwd,
      turnId: e.turn.id,
      prompt: promptSummary(d.raw?.prompt),
      startedAt: at,
      endedAt: null,
      lastEvent: this.clock(),
      startJob: Promise.resolve(null),
      startDone: false,
      start: null,
      closing: false,
      end: 'stop',
      closedBy: 'stop',
      done: null,
      tools: 0,
      own: new Map(),
      bash: [],
      inflight: new Map(),
      subagents: new Map(),
      transcript,
      offset: fileSize(transcript),
      gitSync: false,
      summary: null,
    };
    const w = this.wt(t.worktree);
    w.turns.push(t);
    this.st.turns++;
    t.startJob = this.enqueue(w, () => this.takeStart(t, s));
    s.cur = t;
    if (prev && !prev.closing) this.close(prev, 'interrupted', 'next-prompt', at, prev.worktree === t.worktree ? t.startJob : undefined);
  }

  private async barrier(e: EventV1): Promise<void> {
    if (!e.tool || !writeCapable(e.tool.name)) return;
    this.st.barrier.checks++;
    const t = this.sessions.get(skeyOf(e))?.cur;
    if (!t || t.startDone) return;
    const t0 = performance.now();
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<'timeout'>((r) => {
      timer = setTimeout(() => r('timeout'), this.cfg.barrierMs);
    });
    const r = await Promise.race([t.startJob, timeout]);
    clearTimeout(timer);
    const ms = performance.now() - t0;
    const b = this.st.barrier;
    b.waits++;
    b.waitedMs += ms;
    b.maxMs = Math.max(b.maxMs, ms);
    if (r === 'timeout') b.timeouts++;
  }

  private toolPre(t: Turn, d: Delivered, at: number): void {
    const e = d.event;
    const id = e.tool!.use_id ?? `seq:${e.seq}`;
    t.inflight.set(id, at);
    if (!BASH_TOOLS.has(e.tool!.name)) return;
    if (!e.subagent) t.bash.push({ t0: at, t1: null, id });
    const cmd = d.raw?.tool_input?.command;
    const text = typeof cmd === 'string' ? cmd : Array.isArray(cmd) ? cmd.join(' ') : '';
    if (GIT_SYNC.test(text)) t.gitSync = true;
  }

  private toolPost(t: Turn | null, d: Delivered, at: number): void {
    const e = d.event;
    const tool = e.tool!;
    const id = tool.use_id ?? null;
    const pre = id && t ? t.inflight.get(id) : undefined;
    const dur = typeof e.detail.duration_ms === 'number' ? e.detail.duration_ms : 0;
    const t0 = pre ?? at - dur;
    const isBash = BASH_TOOLS.has(tool.name);
    const isEdit = EDIT_TOOLS.has(tool.name);
    // every session's tool activity, for `mixed` and `session:<id>` in other sessions' turns
    if (isBash || isEdit) {
      const w = this.wt(e.repo!.worktree);
      w.activity.push({ session: e.session.id, t0, t1: at, files: isEdit ? tool.files : [], bash: isBash });
      if (w.activity.length > 5000) w.activity.splice(0, w.activity.length - 5000);
    }
    if (!t || t.worktree !== e.repo!.worktree) return;
    t.tools++;
    if (id) t.inflight.delete(id);
    const by = e.subagent ? `subagent:${e.subagent.type ?? 'agent'}` : 'agent';
    if (isEdit) for (const f of tool.files) this.own(t, f, by);
    if (isBash) {
      if (!e.subagent) {
        const w = t.bash.find((b) => b.id === id && b.t1 === null) ?? (t.bash.push({ t0, t1: null, id }), t.bash[t.bash.length - 1]);
        w.t1 = at;
      }
      // Claude's Bash result may carry bashEditDiff, as its transcript row does
      const bed = d.raw?.tool_response?.bashEditDiff;
      if (bed && typeof bed === 'object') for (const f of bashEditDiffFiles(bed, e.cwd)) this.own(t, f, e.subagent ? by : 'bash');
    }
  }

  private own(t: Turn, file: string, by: string): void {
    let s = t.own.get(file);
    if (!s) t.own.set(file, (s = new Set()));
    s.add(by);
  }

  private subagent(t: Turn, e: EventV1, at: number): void {
    const sub = e.subagent!;
    let s = t.subagents.get(sub.id);
    if (!s) {
      s = { id: sub.id, type: sub.type ?? 'agent', t0: at, t1: null, transcript: null };
      t.subagents.set(sub.id, s);
    }
    if (sub.type) s.type = sub.type;
    if (sub.transcript) s.transcript = sub.transcript;
    if (e.event === 'subagent.stop') s.t1 = at;
  }

  /** Close idle turns: Claude reports no interrupt; a turn with no event for 10 min was one. */
  tick(nowMs: number = this.clock()): void {
    const idle = this.cfg.idleMinutes * 60_000;
    for (const s of [...this.sessions.values()]) {
      const t = s.cur;
      if (t && !t.closing) {
        const quiet = nowMs - t.lastEvent;
        // a long Bash call sends nothing while it runs: wait for it, up to 6× the idle time
        if ((quiet > idle && t.inflight.size === 0) || quiet > idle * 6) this.close(t, 'interrupted', 'idle', t.lastEvent);
      } else if (!t && nowMs - s.lastEvent > 6 * 3_600_000) this.sessions.delete(s.skey);
    }
    for (const w of [...this.wts.values()]) {
      const open = w.turns.filter((x) => !x.done);
      const keepFrom = Math.min(nowMs - 10 * 60_000, ...open.map((x) => x.startedAt));
      w.turns = w.turns.filter((x) => !x.done || (x.endedAt ?? nowMs) >= keepFrom);
      w.activity = w.activity.filter((a) => a.t1 >= keepFrom);
      if (!w.turns.length && !w.activity.length && this.pending === 0) this.wts.delete(w.worktree);
    }
  }

  // ---------- closing ----------

  private close(t: Turn, end: End, by: Closed, at: number, stopFrom?: Promise<Snap | null>): void {
    if (t.closing) return;
    t.closing = true;
    t.end = end;
    t.closedBy = by;
    t.endedAt = Math.max(at, t.startedAt);
    const s = this.sessions.get(t.skey);
    if (s) {
      if (s.cur === t) s.cur = null;
      s.last = t;
    }
    t.done = this.enqueue(this.wt(t.worktree), () => this.finish(t, stopFrom));
  }

  private reclose(t: Turn, end: End, by: Closed, at: number): void {
    t.end = end;
    t.closedBy = by;
    t.endedAt = Math.max(at, t.startedAt);
    t.done = this.enqueue(this.wt(t.worktree), () => this.finish(t));
  }

  private fail(where: string, e: any): void {
    const message = `${where}: ${e?.message ?? e}`;
    this.st.errors++;
    this.st.lastError = { at: new Date().toISOString(), message };
    this.log(`turns: ${message}`);
  }

  private async takeStart(t: Turn, s: Sess): Promise<Snap | null> {
    const t0 = performance.now();
    try {
      if (s.offset === null) {
        // a daemon restart resets turn numbers: continue after the highest one on disk
        let max = maxRecordedTurn(this.paths, t.repo.key, t.session);
        try {
          for (const r of await listRefs(this.git, t.worktree, `${TURN_REF_PREFIX}${session8(t.session)}/`)) max = Math.max(max, Number(r.ref.split('/')[4]) || 0);
        } catch {
          /* no refs */
        }
        s.offset = max >= t.eventN ? max - t.eventN + 1 : 0;
      }
      t.n = t.eventN + s.offset;
      const snap = await snapshot(this.git, {
        worktree: t.worktree,
        parent: 'HEAD',
        message: `snowy ${t.agent} ${t.session} turn ${t.n} start`,
        budgetMs: this.cfg.budgetMs,
        maxUntrackedBytes: this.cfg.maxUntrackedBytes,
        tmpDir: this.opts.tmpDir,
      });
      await updateRefs(this.git, t.worktree, [{ ref: turnRef(t.session, t.n, 'start'), commit: snap.commit }]);
      t.start = snap;
      this.snapLog(t, 'start', snap.ms, snap.partial, snap.excluded);
      return snap;
    } catch (e: any) {
      this.fail(`start snapshot in ${t.worktree}`, e);
      this.snapLog(t, 'start', Math.round(performance.now() - t0), false, 0, e?.message ?? String(e));
      return null;
    } finally {
      t.startDone = true;
    }
  }

  private snapLog(t: Turn, kind: 'start' | 'stop', ms: number, partial: boolean, excluded: number, error?: string, files?: number): void {
    try {
      appendSnapLog(this.paths, { ts: new Date().toISOString(), key: t.repo.key, kind, ms, partial, ...(excluded ? { excluded } : {}), ...(error ? { error: error.slice(0, 300) } : {}), ...(files !== undefined ? { files } : {}) });
    } catch {
      /* the log is best effort */
    }
  }

  /** Direct evidence, worktree-relative: hook events plus the transcript slice of this turn. */
  private evidence(t: Turn): Map<string, Set<string>> {
    const direct = new Map<string, Set<string>>();
    const add = (file: string, by: string): void => {
      const r = relTo(t.worktree, file);
      if (!r) return;
      let s = direct.get(r);
      if (!s) direct.set(r, (s = new Set()));
      s.add(by);
    };
    for (const [f, bys] of t.own) for (const b of bys) add(f, b);
    try {
      const rows = readRows(t.transcript, t.offset);
      if (t.agent === 'claude') {
        for (const f of claudeBashFiles(rows, t.turnId)) add(f, 'bash');
        for (const sub of t.subagents.values()) if (sub.transcript) for (const f of claudeBashFiles(readRows(sub.transcript), null)) add(f, `subagent:${sub.type}`);
      } else {
        // FileChange items the apply_patch hook events did not report came through exec
        const viaShell = t.bash.length > 0;
        for (const f of codexFileChanges(rows, t.turnId, t.cwd)) {
          const r = relTo(t.worktree, f);
          if (r && !direct.has(r)) add(f, viaShell ? 'bash' : 'agent');
        }
        for (const sub of t.subagents.values()) if (sub.transcript) for (const f of codexFileChanges(readRows(sub.transcript), null, t.cwd)) add(f, `subagent:${sub.type}`);
      }
    } catch (e: any) {
      this.log(`turns: transcript read failed (${e?.code ?? 'error'}); attribution from hook events only`);
    }
    return direct;
  }

  private async finish(t: Turn, stopFrom?: Promise<Snap | null>): Promise<void> {
    const start = await t.startJob;
    if (!start) return;
    const direct = this.evidence(t);
    let stop: Snap | null;
    const t0 = performance.now();
    try {
      if (stopFrom) stop = await stopFrom;
      else {
        const fallback = { baseTree: start.tree, paths: [...direct.keys()] };
        stop = await snapshot(this.git, {
          worktree: t.worktree,
          parent: start.commit,
          message: `snowy ${t.agent} ${t.session} turn ${t.n} stop`,
          budgetMs: this.cfg.budgetMs,
          maxUntrackedBytes: this.cfg.maxUntrackedBytes,
          submodules: true,
          only: start.partial ? fallback : undefined,
          fallback,
          tmpDir: this.opts.tmpDir,
        });
      }
      if (!stop) throw new Error('no stop snapshot (the next turn could not take its start)');
      await this.write(t, start, stop, direct);
    } catch (e: any) {
      this.fail(`stop snapshot in ${t.worktree}`, e);
      this.snapLog(t, 'stop', Math.round(performance.now() - t0), false, 0, e?.message ?? String(e));
    }
  }

  private async write(t: Turn, start: Snap, stop: Snap, direct: Map<string, Set<string>>): Promise<void> {
    const file = recordFile(this.paths, t.repo.key, t.session, t.n);
    const prior = readRecord(file);
    const refs = { start: turnRef(t.session, t.n, 'start'), stop: turnRef(t.session, t.n, 'stop') };
    if (start.tree === stop.tree) {
      // nothing changed: keep no refs and no record
      const ops: RefOp[] = [{ ref: refs.start, delete: true }];
      if (prior) ops.push({ ref: refs.stop, delete: true });
      await updateRefs(this.git, t.worktree, ops);
      if (prior) fs.rmSync(file, { force: true });
      this.st.empty++;
      this.snapLog(t, 'stop', stop.ms, stop.partial, stop.excluded, undefined, 0);
      return;
    }
    await updateRefs(this.git, t.worktree, [
      { ref: refs.start, commit: start.commit },
      { ref: refs.stop, commit: stop.commit },
    ]);
    const diff = await diffTree(this.git, t.worktree, start.commit, stop.commit);
    const end = t.endedAt ?? Date.now();
    const others = this.wt(t.worktree).turns.filter((o) => o.session !== t.session && o.startedAt < end && (o.endedAt ?? Infinity) > t.startedAt);
    const close = (w: Win): Window => ({ t0: w.t0, t1: w.t1 ?? end });
    const inWindow = (a: Act): boolean => a.session !== t.session && a.t0 <= end && a.t1 >= t.startedAt;
    const otherActs = new Map<string, { session: string; files: Set<string>; bash: Window[] }>();
    for (const a of this.wt(t.worktree).activity.filter(inWindow)) {
      let o = otherActs.get(a.session);
      if (!o) otherActs.set(a.session, (o = { session: a.session, files: new Set(), bash: [] }));
      for (const f of a.files) {
        const r = relTo(t.worktree, f);
        if (r) o.files.add(r);
      }
      if (a.bash) o.bash.push({ t0: a.t0, t1: a.t1 });
    }
    const ev: Evidence = {
      direct,
      bash: t.bash.map(close),
      subagents: [...t.subagents.values()].map((s) => ({ type: s.type, t0: s.t0, t1: s.t1 ?? end })),
      others: [...otherActs.values()],
      mtime: (rel) => {
        try {
          return fs.lstatSync(path.join(t.worktree, rel)).mtimeMs;
        } catch {
          return null;
        }
      },
    };
    let files = attribute(diff, ev);
    const partial = start.partial || stop.partial;
    if (partial) files = files.filter((f) => !f.by.includes('unknown')); // budget hit: only tool-attributed files
    const add = files.reduce((n, f) => n + f.add, 0);
    const del = files.reduce((n, f) => n + f.del, 0);
    // HEAD moved somewhere that does not descend from where it was (checkout, rebase, reset): git sync
    if (!t.gitSync && start.head && stop.head && start.head !== stop.head) {
      const r = await this.git(['merge-base', '--is-ancestor', start.head, stop.head], { cwd: t.worktree, timeoutMs: 5000 });
      if (r.code === 1) t.gitSync = true;
    }
    // thresholds are re-read per record, so a change in snowy's config applies without a restart
    const thresholds = this.opts.config?.thresholds ?? readTurnsConfig(this.paths).thresholds;
    const level = t.gitSync ? 'quiet' : levelFor(files.length, add + del, thresholds);
    const flags: string[] = [];
    if (others.length || otherActs.size) flags.push('mixed');
    if (t.end === 'interrupted') flags.push('interrupted');
    if (t.end === 'failed') flags.push('failed');
    if (level !== 'quiet') flags.push('oversized');
    if (partial) flags.push('partial');
    if (stop.submoduleDirty || diff.some((d) => d.gitlink)) flags.push('submodule-dirty');
    if (t.gitSync) flags.push('git-sync');
    let reviewed: TurnRecord['reviewed'] = null;
    let acked: TurnRecord['acked'] = null;
    if (prior && prior.reviewed) {
      // a re-close keeps the review only when the result is the same tree
      const r = await this.git(['rev-parse', `${prior.stop}^{tree}`], { cwd: t.worktree, timeoutMs: 2000 });
      if (r.code === 0 && r.stdout.toString('utf8').trim() === stop.tree) ({ reviewed, acked } = prior);
    }
    const rec: TurnRecord = {
      v: 1,
      id: prior?.id ?? t.id,
      agent: t.agent,
      session: t.session,
      turn: t.n,
      repo: { root: t.repo.root, worktree: t.repo.worktree, branch: t.repo.branch, key: t.repo.key },
      prompt: { summary: t.prompt, uuid: t.turnId },
      started: new Date(t.startedAt).toISOString(),
      ended: new Date(end).toISOString(),
      end: t.end,
      start: start.commit,
      stop: stop.commit,
      files,
      subagents: [...t.subagents.values()].map((s) => ({ id: s.id, type: s.type, files: files.filter((f) => f.by.includes(`subagent:${s.type}`)).length })),
      stats: { files: files.length, add, del, tools: t.tools },
      flags,
      summary: t.summary,
      reviewed,
      level,
      refs,
      closed: t.closedBy,
      timing: { start_ms: start.ms, stop_ms: stop.ms },
      acked,
    };
    writeRecord(this.paths, rec);
    try {
      noteRepo(this.paths, t.repo, rec.ended);
    } catch {
      /* the index is a convenience */
    }
    this.st.records++;
    this.snapLog(t, 'stop', stop.ms, stop.partial, stop.excluded, undefined, files.length);
  }
}

/** The consumer; off until `snowy switch turns on` sets consumers.turns in pipeline.json. */
export function turnsConsumer(opts: TurnsOpts = {}): Consumer & { engine: TurnsEngine } {
  const engine = new TurnsEngine(opts);
  return {
    name: 'turns',
    defaultOn: false,
    events: ['turn.start', 'tool.pre', 'tool.post', 'tool.fail', 'subagent.start', 'subagent.stop', 'turn.end', 'turn.fail', 'turn.interrupt', 'session.end'],
    queue: 5000,
    sync: { events: ['turn.start', 'tool.pre'], deadlineMs: 2000, reply: (d) => engine.syncReply(d) },
    handle: (d) => engine.handle(d),
    routes: [
      {
        method: 'GET',
        path: '/v1/turns',
        handle: (_req, res: ServerResponse) => {
          const body = JSON.stringify(engine.status());
          res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
          res.end(body);
        },
      },
    ],
    start: (ctx) => engine.start(ctx),
    stop: () => engine.stop(),
    engine,
  };
}
