// `vscode` consumer (Slice 6, docs/05 §Review surface): when the turns consumer records a turn
// that changed files and no live VS Code window covers its worktree, snowy runs `code <worktree>`
// (it focuses a window that has the folder, else opens one) and leaves a reveal request, so the
// new window shows the turn. Windows say what they cover with heartbeat files
// ($XDG_STATE_HOME/snowy/vscode/windows/, written by the Snowy Turns extension).
//
// Once per agent session: if a window for the repo was seen during the session and is gone now,
// the user closed it, so snowy does not reopen it; it also opens at most once per session. New
// turns then only raise the unreviewed count, and `snowy turns review` or `r` in `snowy tree`
// open it on request. `"vscode": { "auto_open": false }` in pipeline.json turns opening off.
//
// `code` runs only when SNOWY_HOME is the real home (or a runner is injected: tests).
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { ServerResponse } from 'node:http';
import type { Consumer, ConsumerCtx } from '../daemon/bus.ts';
import type { Paths } from '../core/paths.ts';
import { ulid } from '../pipeline/event.ts';
import { liveWindows, requestsDir } from '../tree/actions.ts';
import { recordListeners } from '../turns/record.ts';
import type { TurnRecord } from '../turns/record.ts';
import { readSlice6Config } from '../slice6/config.ts';

/** Opens VS Code on a folder; throws when it cannot (`code` missing). */
export type CodeOpener = (dir: string) => void;

export function realCodeOpener(paths: Paths, log: (m: string) => void = () => {}): CodeOpener {
  return (dir) => {
    if (!paths.isRealHome) throw new Error('internal: the real `code` used outside the real home');
    const p = spawn('code', [dir], { detached: true, stdio: 'ignore' });
    p.on('error', (e: any) => log(`vscode: \`code ${dir}\` failed: ${e?.code ?? e?.message}`));
    p.unref();
  };
}

/** A live window heartbeat lists this worktree (the extension writes worktree toplevels). */
export function windowCovers(paths: Paths, worktree: string, nowMs: number): boolean {
  return liveWindows(paths, nowMs).some((w) => w.folders.includes(worktree));
}

export type RevealFrom = 'snowy tree' | 'snowy daemon' | 'snowy turns';

/** A reveal request in Slice 8's format (src/tree/actions.ts), written whole with a rename. */
export function writeRevealRequest(paths: Paths, rec: Pick<TurnRecord, 'agent' | 'session' | 'turn' | 'repo'>, record: string | null, from: RevealFrom, now: Date): string {
  const dir = requestsDir(paths);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const req = { v: 1, id: ulid(now.getTime()), ts: now.toISOString(), kind: 'turn', agent: rec.agent, session: rec.session, turn: rec.turn, repo: { key: rec.repo.key, root: rec.repo.root, worktree: rec.repo.worktree }, record, from };
  const file = path.join(dir, `${req.id}.json`);
  const tmp = path.join(dir, `.${req.id}.json.${process.pid}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(req) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
  return file;
}

export type VscodeStatus = { records: number; opened: number; covered: number; closedByUser: number; disabled: number; noRunner: number; errors: number; sessions: number; lastOpen: { at: string; worktree: string } | null };

export type VscodeOpts = {
  /** how VS Code opens; null = never. Default: the real `code` only in the real home */
  code?: CodeOpener | null;
  clock?: () => number;
};

type Sess = { opened: boolean; sawWindow: boolean; at: number };

export class VscodeOpener {
  paths!: Paths;
  code: CodeOpener | null = null;
  log: (m: string) => void = () => {};
  sessions = new Map<string, Sess>();
  private handled = new Set<string>();
  private clock: () => number;
  st: VscodeStatus = { records: 0, opened: 0, covered: 0, closedByUser: 0, disabled: 0, noRunner: 0, errors: 0, sessions: 0, lastOpen: null };
  private listener = (paths: Paths, rec: TurnRecord, file: string): void => {
    if (paths.stateDir === this.paths?.stateDir) this.onRecord(rec, file);
  };

  private opts: VscodeOpts;

  constructor(opts: VscodeOpts = {}) {
    this.opts = opts;
    this.clock = opts.clock ?? Date.now;
  }

  start(ctx: Pick<ConsumerCtx, 'paths' | 'log'>): void {
    this.paths = ctx.paths;
    this.log = ctx.log;
    this.code = this.opts.code !== undefined ? this.opts.code : ctx.paths.isRealHome ? realCodeOpener(ctx.paths, ctx.log) : null;
    recordListeners.add(this.listener);
  }

  stop(): void {
    recordListeners.delete(this.listener);
  }

  status(): VscodeStatus {
    return { ...this.st, sessions: this.sessions.size };
  }

  /** A record was written: maybe open VS Code. Re-closes of a turn keep its id and are ignored. */
  onRecord(rec: TurnRecord, file: string | null): 'open' | 'covered' | 'closed-by-user' | 'already' | 'disabled' | 'no-runner' | 'skip' {
    if (this.handled.has(rec.id)) return 'skip';
    this.handled.add(rec.id);
    if (this.handled.size > 5000) this.handled.delete(this.handled.values().next().value!);
    if (!rec.files.length || rec.reviewed) return 'skip';
    this.st.records++;
    const key = `${rec.agent}:${rec.session}`;
    let s = this.sessions.get(key);
    if (!s) {
      s = { opened: false, sawWindow: false, at: this.clock() };
      this.sessions.set(key, s);
      if (this.sessions.size > 500) this.sessions.delete(this.sessions.keys().next().value!);
    }
    const now = this.clock();
    if (windowCovers(this.paths, rec.repo.worktree, now)) {
      s.sawWindow = true;
      this.st.covered++;
      return 'covered';
    }
    if (s.opened) return 'already';
    if (s.sawWindow) {
      // a window had the repo earlier in this session and is gone: the user closed it
      this.st.closedByUser++;
      return 'closed-by-user';
    }
    // re-read: a reload that switches the consumer off does not stop() it, and auto_open may change
    const cfg = readSlice6Config(this.paths);
    if (!cfg.vscode || !cfg.autoOpen) {
      this.st.disabled++;
      return 'disabled';
    }
    if (!this.code) {
      this.st.noRunner++;
      return 'no-runner';
    }
    s.opened = true;
    try {
      writeRevealRequest(this.paths, rec, file, 'snowy daemon', new Date(now));
      this.code(rec.repo.worktree);
      this.st.opened++;
      this.st.lastOpen = { at: new Date(now).toISOString(), worktree: rec.repo.worktree };
      return 'open';
    } catch (e: any) {
      this.st.errors++;
      this.log(`vscode: could not open ${rec.repo.worktree}: ${e?.message ?? e}`);
      return 'no-runner';
    }
  }

  sessionEnd(agent: string, session: string): void {
    this.sessions.delete(`${agent}:${session}`);
  }
}

/** The consumer; off until `snowy switch vscode on` sets consumers.vscode in pipeline.json. */
export function vscodeConsumer(opts: VscodeOpts = {}): Consumer & { opener: VscodeOpener } {
  const opener = new VscodeOpener(opts);
  return {
    name: 'vscode',
    defaultOn: false,
    events: ['session.end'],
    handle: (d) => {
      if (!d.event.subagent) opener.sessionEnd(d.event.agent, d.event.session.id);
    },
    routes: [
      {
        method: 'GET',
        path: '/v1/vscode',
        handle: (_req, res: ServerResponse) => {
          const body = JSON.stringify(opener.status());
          res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
          res.end(body);
        },
      },
    ],
    start: (ctx) => opener.start(ctx),
    stop: () => opener.stop(),
    opener,
  };
}
