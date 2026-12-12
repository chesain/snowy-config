// What `Enter` and `r` do in `snowy tree` (docs/04 §Interaction):
//   on a session: focus its pane (herdr `agent focus <pane>`, else tmux `select-pane`), else
//                 print the resume command
//   on a turn, or `r` on a session: ask VS Code to open that turn's diff. snowy writes a reveal
//                 request for the snowy VS Code extension (Slice 6) and runs `code <worktree>` when
//                 no window heartbeat covers the repo.
// Every external program goes through an injectable runner; the real ones run only when
// SNOWY_HOME is the real home (the same rule as herdr and osascript in Slices 1–2).
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { commandErrorLine } from '../core/redact.ts';
import type { Paths } from '../core/paths.ts';
import { codeBinary } from '../core/paths.ts';
import { pidAlive } from '../daemon/control.ts';
import type { HerdrRunner } from '../prune/herdr.ts';
import { herdrFor } from '../prune/herdr.ts';
import { ulid } from '../pipeline/event.ts';
import type { SessionNode, TurnInfo } from './model.ts';
import { resumeArgv } from '../consumers/sessions-backfill.ts';

export type Runner = (args: string[]) => string;
export type Runners = { herdr: HerdrRunner | null; tmux: Runner | null; code: Runner | null };

export function realRunners(paths: Paths, injected: Partial<Runners> = {}): Runners {
  const real = paths.isRealHome;
  return {
    herdr: herdrFor(paths, injected.herdr),
    tmux: injected.tmux !== undefined ? injected.tmux : real ? (args) => execFileSync('tmux', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000 }) : null,
    code:
      injected.code !== undefined
        ? injected.code
        : real
          ? (args) => {
              const p = spawn(codeBinary(paths.home), args, { detached: true, stdio: 'ignore' });
              p.on('error', () => {});
              p.unref();
              return '';
            }
          : null,
  };
}

export type ActionResult = { ok: boolean; message: string; done?: boolean };

const shq = (s: string): string => (/^[A-Za-z0-9_./:=@-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

/** The command that reopens a session in a plain terminal. */
export const resumeCommand = (s: SessionNode): string => [...(s.cwd ? ['cd', shq(s.cwd), '&&'] : []), ...resumeArgv(s.agent, s.id).map(shq)].join(' ');

export function focusSession(s: SessionNode, r: Runners, env: NodeJS.ProcessEnv = {}): ActionResult {
  const pane = s.terminal.herdr_pane;
  if (pane && r.herdr) {
    try {
      r.herdr(['agent', 'focus', pane]);
      return { ok: true, message: `focused herdr pane ${pane}`, done: true };
    } catch (e: any) {
      const msg = commandErrorLine(e);
      if (!s.terminal.tmux_pane) return { ok: false, message: `herdr could not focus ${pane} (${msg}); resume with: ${resumeCommand(s)}` };
    }
  }
  const tp = s.terminal.tmux_pane;
  if (tp && r.tmux && (env.TMUX || !pane)) {
    try {
      r.tmux(['select-window', '-t', tp]);
      r.tmux(['select-pane', '-t', tp]);
      return { ok: true, message: `selected tmux pane ${tp}`, done: true };
    } catch {
      /* fall through */
    }
  }
  if (s.status === 'ended') return { ok: false, message: `session ended; resume with: ${resumeCommand(s)}` };
  return { ok: false, message: `no pane to focus; resume with: ${resumeCommand(s)}` };
}

// ---------- VS Code ----------

export const requestsDir = (paths: Paths): string => path.join(paths.stateDir, 'vscode', 'requests');
export const windowsDir = (paths: Paths): string => path.join(paths.stateDir, 'vscode', 'windows');
/** a window heartbeat older than this is a closed window */
export const HEARTBEAT_MS = 90_000;

type RevealRequest = {
  v: 1;
  id: string;
  ts: string;
  kind: 'turn';
  agent: string;
  session: string;
  turn: number;
  repo: { key: string; root: string; worktree: string };
  record: string | null;
  from: 'snowy tree' | 'snowy daemon' | 'snowy turns';
};

/** Write a reveal request whole: a hidden temp file (the extension skips dot files), then a rename. */
export function writeRevealRequest(paths: Paths, rec: Pick<RevealRequest, 'agent' | 'session' | 'turn' | 'repo'>, record: string | null, from: RevealRequest['from'], now: Date): string {
  const dir = requestsDir(paths);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const req: RevealRequest = { v: 1, id: ulid(now.getTime()), ts: now.toISOString(), kind: 'turn', agent: rec.agent, session: rec.session, turn: rec.turn, repo: { key: rec.repo.key, root: rec.repo.root, worktree: rec.repo.worktree }, record, from };
  const file = path.join(dir, `${req.id}.json`);
  const tmp = path.join(dir, `.${req.id}.json.${process.pid}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(req) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
  return file;
}

/** A heartbeat without a usable pid counts as alive (its age still decides). */
const windowAlive = (pid: unknown): boolean => !Number.isInteger(pid) || (pid as number) <= 0 || pidAlive(pid as number);

/**
 * Live VS Code windows (Slice 6 heartbeats). Read leniently: a JSON file per window with the
 * folders it covers under `repos`, `folders` or `roots`, an optional `pid`, and its mtime (or
 * `ts`) within HEARTBEAT_MS.
 */
export function liveWindows(paths: Paths, nowMs: number): { file: string; folders: string[] }[] {
  const dir = windowsDir(paths);
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const out: { file: string; folders: string[] }[] = [];
  for (const n of names) {
    if (!n.endsWith('.json')) continue;
    const file = path.join(dir, n);
    try {
      const st = fs.statSync(file);
      const o = JSON.parse(fs.readFileSync(file, 'utf8'));
      const ts = Date.parse(o?.ts ?? o?.time ?? '') || st.mtimeMs;
      if (nowMs - Math.max(ts, st.mtimeMs) > HEARTBEAT_MS || !windowAlive(o?.pid)) continue;
      const folders = [o?.repos, o?.folders, o?.roots].flatMap((x) => (Array.isArray(x) ? x : [])).map((x: any) => (typeof x === 'string' ? x : typeof x?.root === 'string' ? x.root : null)).filter((x: string | null): x is string => !!x && path.isAbsolute(x));
      out.push({ file, folders });
    } catch {
      /* half-written: skip */
    }
  }
  return out;
}

/** A window covers a turn only when it has the turn's worktree itself: the Snowy Turns extension
 * claims reveal requests for its own worktrees, so a window on the main checkout (or a parent
 * folder) would never take a request for a linked worktree. */
export function windowCovers(folders: string[], repo: { root: string; worktree: string }): boolean {
  return folders.some((f) => f.replace(/\/$/, '') === repo.worktree);
}

/** The turn `r` reviews: the newest changed and unreviewed one, else the newest record, else the current turn. */
export function turnToReview(s: SessionNode): { n: number; record: TurnInfo | null } | null {
  const list = s.turn_list ?? [];
  const pick = list.find((x) => x.files > 0 && !x.reviewed) ?? list[0];
  if (pick) return { n: pick.n, record: pick };
  return s.turns ? { n: s.turns, record: null } : null;
}

/** Write a reveal request, then open VS Code on the worktree when no live window covers it. */
export function revealTurn(paths: Paths, s: SessionNode, n: number, record: TurnInfo | null, r: Runners, now: Date): ActionResult {
  if (!s.repo) return { ok: false, message: 'this session is not in a git repo; there is no diff to open' };
  writeRevealRequest(paths, { agent: s.agent, session: s.id, turn: n, repo: s.repo }, record?.record ?? null, 'snowy tree', now);
  const covered = liveWindows(paths, now.getTime()).some((w) => windowCovers(w.folders, s.repo!));
  if (covered) return { ok: true, message: `asked VS Code to open t${n}` };
  if (!r.code) return { ok: true, message: `reveal request written for t${n}; no VS Code window has this repo (open it with: code ${shq(s.repo.worktree)})` };
  try {
    r.code([s.repo.worktree]);
    return { ok: true, message: `opening VS Code on ${path.basename(s.repo.worktree)} for t${n}` };
  } catch (e: any) {
    return { ok: false, message: `reveal request written, but \`code\` failed: ${String(e?.message ?? e).split('\n')[0]}` };
  }
}
