// Snowy Turns, the part without `vscode`: where snowy keeps its state, turn records (Slice 5's
// format, read and marked reviewed the same way `snowy turns review` does), window heartbeats,
// reveal requests from `snowy tree` (Slice 8's format), and the labels the tree shows.
// It runs under plain Node too: the unit tests and snowy's own suite import this file.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// ---------- where snowy's state lives (the same rule as src/core/paths.ts) ----------

function canon(p: string): string {
  const abs = path.resolve(p);
  let head = abs;
  const tail: string[] = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync(head), ...tail);
    } catch {
      const up = path.dirname(head);
      if (up === head) return abs;
      tail.unshift(path.basename(head));
      head = up;
    }
  }
}

function inside(child: string, parent: string): boolean {
  const rel = path.relative(canon(parent), canon(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * $XDG_STATE_HOME/snowy, else ~/.local/state/snowy. SNOWY_HOME replaces the home folder (trial
 * runs, tests); then an XDG_STATE_HOME outside it is ignored, exactly as snowy's CLI does.
 */
export function stateDirFrom(env: Record<string, string | undefined>, realHome: string = os.homedir()): string {
  const home = path.resolve(env.SNOWY_HOME || realHome);
  const isReal = canon(home) === canon(realHome);
  const v = env.XDG_STATE_HOME;
  const stateHome = v && path.isAbsolute(v) && (isReal || inside(v, home)) ? v : path.join(home, '.local', 'state');
  return path.join(stateHome, 'snowy');
}

export const safeName = (s: string): string => s.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120) || '_';
export const turnsDir = (state: string, key: string): string => path.join(state, 'turns', safeName(key));
export const windowsDir = (state: string): string => path.join(state, 'vscode', 'windows');
export const requestsDir = (state: string): string => path.join(state, 'vscode', 'requests');

// ---------- repos (the same key as src/pipeline/repo.ts) ----------

export type RepoInfo = { key: string; root: string; worktree: string; branch: string | null };

/** The arguments snowy's daemon passes to `git rev-parse` for a cwd. */
export const REV_PARSE_ARGS = ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir', '--abbrev-ref', 'HEAD'];

/** repoKey: sha256 of the absolute git common dir, first 12 hex (linked worktrees share it). */
export const repoKey = (commonDir: string): string => crypto.createHash('sha256').update(commonDir).digest('hex').slice(0, 12);

export function parseRevParse(out: string): RepoInfo | null {
  const [top, common, branch] = out.split('\n').map((s) => s.trim());
  if (!top || !common) return null;
  const root = path.basename(common) === '.git' ? path.dirname(common) : common;
  return { root, worktree: top, branch: branch && branch !== 'HEAD' ? branch : null, key: repoKey(common) };
}

// ---------- turn records ----------

export type TurnFile = { path: string; status: string; add: number; del: number; by: string[]; from?: string; binary?: true };
export type Level = 'quiet' | 'notice' | 'warn' | 'gate';

export type TurnRecord = {
  v: 1;
  id: string;
  agent: string;
  session: string;
  turn: number;
  repo: { root: string; worktree: string; branch: string | null; key: string };
  prompt: { summary: string; uuid: string | null };
  started: string;
  ended: string;
  end: string;
  start: string;
  stop: string;
  files: TurnFile[];
  subagents: { id: string; type: string; files: number }[];
  stats: { files: number; add: number; del: number; tools: number };
  flags: string[];
  summary: { changed: string; why: string; check: string } | null;
  reviewed: { at: string } | null;
  level?: Level;
  acked?: { at: string } | null;
};

export type Found = { file: string; rec: TurnRecord };

export function readRecord(file: string): TurnRecord | null {
  try {
    const r = JSON.parse(fs.readFileSync(file, 'utf8'));
    return r && r.v === 1 && typeof r.id === 'string' && Array.isArray(r.files) && r.repo && typeof r.repo.worktree === 'string' ? r : null;
  } catch {
    return null;
  }
}

/** Every record in one repo's folder (unsorted). Temp and claimed files never end in .json. */
export function listRecords(dir: string): Found[] {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const out: Found[] = [];
  for (const n of names) {
    if (!n.endsWith('.json') || n.startsWith('.')) continue;
    const file = path.join(dir, n);
    const rec = readRecord(file);
    if (rec) out.push({ file, rec });
  }
  return out;
}

/** Write a whole file through a temp name in the same folder and a rename (readers never see half). */
export function writeAtomic(file: string, text: string, mode = 0o600): void {
  const dir = path.dirname(file);
  const tmp = path.join(dir, `.${path.basename(file)}.snowy-vscode-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  const fd = fs.openSync(tmp, 'wx', mode);
  try {
    fs.writeSync(fd, text);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

/** `snowy turns review`: read, set `reviewed: { at }`, write back with a rename. false when the record is gone. */
export function markReviewed(file: string, at: string): boolean {
  const rec = readRecord(file);
  if (!rec) return false;
  if (rec.reviewed) return true;
  writeAtomic(file, JSON.stringify({ ...rec, reviewed: { at } }, null, 2) + '\n');
  return true;
}

export const isUnreviewed = (r: TurnRecord): boolean => !r.reviewed && r.files.length > 0;
export const sessionKey = (r: { agent: string; session: string }): string => `${r.agent}:${r.session}`;

/** The 8-hex session tag snowy uses (src/git/snapshot.ts): UUIDv7 ids (Codex) use their random tail. */
export function session8(id: string): string {
  const hex = id.toLowerCase().replace(/-/g, '');
  if (/^[0-9a-f]{32}$/.test(hex)) return hex[12] === '7' ? hex.slice(-8) : hex.slice(0, 8);
  return crypto.createHash('sha256').update(id).digest('hex').slice(0, 8);
}

const byAge = (a: Found, b: Found): number => (a.rec.ended < b.rec.ended ? -1 : a.rec.ended > b.rec.ended ? 1 : a.rec.turn - b.rec.turn);

export function oldestUnreviewed(all: Found[]): Found | null {
  return all.filter((f) => isUnreviewed(f.rec)).sort(byAge)[0] ?? null;
}

export type SessionGroup = { key: string; agent: string; session: string; turns: Found[]; unreviewed: number; latest: string };

/** Sessions, newest activity first; turns newest first. */
export function groupSessions(all: Found[]): SessionGroup[] {
  const m = new Map<string, SessionGroup>();
  for (const f of all) {
    const k = sessionKey(f.rec);
    let g = m.get(k);
    if (!g) m.set(k, (g = { key: k, agent: f.rec.agent, session: f.rec.session, turns: [], unreviewed: 0, latest: '' }));
    g.turns.push(f);
    if (isUnreviewed(f.rec)) g.unreviewed++;
    if (f.rec.ended > g.latest) g.latest = f.rec.ended;
  }
  const out = [...m.values()];
  for (const g of out) g.turns.sort((a, b) => -byAge(a, b));
  return out.sort((a, b) => (a.latest < b.latest ? 1 : a.latest > b.latest ? -1 : 0));
}

// ---------- labels ----------

const plural = (n: number, w: string): string => `${n} ${w}${n === 1 ? '' : 's'}`;
const clip = (s: string, n: number): string => (s.length > n ? s.slice(0, n - 1) + '…' : s);
const oneLine = (s: string): string => s.replace(/\s+/g, ' ').trim();

export function levelOf(r: TurnRecord): Level {
  return r.level ?? (r.flags.includes('oversized') ? 'notice' : 'quiet');
}

/** "t7  <Changed line, else the prompt's first 80 characters>" */
export function turnLabel(r: TurnRecord): string {
  const text = oneLine(r.summary?.changed || r.prompt?.summary || '');
  return `t${r.turn}  ${text ? clip(text, 72) : '(no summary)'}`;
}

/** The turn's badge: files, ±lines, then the pace level (notice and up) and the other flags. */
export function turnBadge(r: TurnRecord): string {
  const parts = [`${plural(r.stats.files, 'file')} +${r.stats.add} −${r.stats.del}`];
  const level = levelOf(r);
  if (level !== 'quiet') parts.push(level);
  const flags = r.flags.filter((f) => f !== 'oversized');
  if (flags.length) parts.push(flags.join(', '));
  if (r.reviewed) parts.push('reviewed');
  return parts.join(' · ');
}

export function turnTooltip(r: TurnRecord): string {
  const lines = [`**t${r.turn}** · ${r.agent} ${session8(r.session)} · ${r.repo.branch ?? 'detached'}`, ''];
  if (r.summary) {
    lines.push(`Changed: ${oneLine(r.summary.changed)}`);
    if (r.summary.why) lines.push(`Why: ${oneLine(r.summary.why)}`);
    if (r.summary.check) lines.push(`Check: ${oneLine(r.summary.check)}`);
    lines.push('');
  }
  if (r.prompt?.summary) lines.push(`Prompt: ${oneLine(r.prompt.summary)}`, '');
  lines.push(`${turnBadge(r)}`, `${r.started} → ${r.ended} (${r.end})`);
  if (r.reviewed) lines.push(`Reviewed ${r.reviewed.at}`);
  return lines.join('  \n');
}

export function sessionLabel(g: SessionGroup): string {
  return `${g.agent} ${session8(g.session)}`;
}

export function sessionDescription(g: SessionGroup): string {
  const latest = g.turns[0]?.rec;
  const text = latest ? oneLine(latest.prompt?.summary || latest.summary?.changed || '') : '';
  return [g.unreviewed ? `${g.unreviewed} to review` : 'reviewed', text ? clip(text, 48) : ''].filter(Boolean).join(' · ');
}

export function fileDescription(f: TurnFile): string {
  const dir = path.posix.dirname(f.path);
  const size = f.binary ? 'binary' : `+${f.add} −${f.del}`;
  return [dir === '.' ? '' : dir, `${f.status}${f.from ? ` from ${f.from}` : ''} ${size}`, f.by.join(', ')].filter(Boolean).join(' · ');
}

// ---------- diffs ----------

export type Side = { commit: string; path: string } | null;
export type DiffEntry = { rel: string; status: string; left: Side; right: Side };

/** One entry per changed file: added files have no left side, deleted ones no right side. */
export function diffEntries(r: TurnRecord): DiffEntry[] {
  return r.files.map((f) => {
    const st = f.status[0];
    const left: Side = st === 'A' ? null : { commit: r.start, path: st === 'R' || st === 'C' ? (f.from ?? f.path) : f.path };
    const right: Side = st === 'D' ? null : { commit: r.stop, path: f.path };
    return { rel: f.path, status: st, left, right };
  });
}

/** `snowy-git:` URI parts: the path ends in the file's own path (language detection), the query names commit and repo. */
export function gitUriQuery(repo: string, commit: string): string {
  return new URLSearchParams({ c: commit, r: repo }).toString();
}

export function parseGitUriQuery(query: string): { commit: string; repo: string } | null {
  const q = new URLSearchParams(query);
  const commit = q.get('c');
  const repo = q.get('r');
  if (!commit || !/^[0-9a-f]{7,64}$/i.test(commit) || !repo || !path.isAbsolute(repo)) return null;
  return { commit, repo };
}

/** Text for a blob: binary content becomes a one-line note (the diff editor shows text only). */
export function blobText(buf: Uint8Array): string {
  const head = buf.subarray(0, 8000);
  if (head.includes(0)) return `(binary file, ${buf.length} bytes: snowy shows text diffs only)\n`;
  return Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength).toString('utf8');
}

// ---------- reveal setting and file badges ----------

export type RevealSetting = 'off' | 'badge' | 'reveal' | 'open';
export type RevealAction = 'none' | 'reveal' | 'open';

export function revealSetting(v: unknown): RevealSetting {
  return v === 'off' || v === 'badge' || v === 'reveal' || v === 'open' ? v : 'reveal';
}

/** What a new turn does: `oversized` turns always open (unless the setting is off). */
export function revealFor(setting: RevealSetting, r: TurnRecord): RevealAction {
  if (setting === 'off' || !isUnreviewed(r)) return 'none';
  if (levelOf(r) !== 'quiet' || r.flags.includes('oversized')) return 'open';
  if (setting === 'open') return 'open';
  if (setting === 'reveal') return 'reveal';
  return 'none';
}

/** A file badge is at most two characters (VS Code's FileDecoration rule): T7, then 12, then T. */
export const badgeFor = (turn: number): string => (turn < 10 ? `T${turn}` : turn < 100 ? String(turn) : 'T');

/** Absolute path → the newest unreviewed turn that changed it, and how many unreviewed turns did. */
export function touchedFiles(all: Found[]): Map<string, { turn: number; count: number; session: string }> {
  const m = new Map<string, { turn: number; count: number; session: string; ended: string }>();
  for (const { rec } of all) {
    if (!isUnreviewed(rec)) continue;
    for (const f of rec.files) {
      const abs = path.join(rec.repo.worktree, f.path);
      const cur = m.get(abs);
      if (!cur) m.set(abs, { turn: rec.turn, count: 1, session: rec.session, ended: rec.ended });
      else {
        cur.count++;
        if (rec.ended > cur.ended) Object.assign(cur, { turn: rec.turn, session: rec.session, ended: rec.ended });
      }
    }
  }
  return m;
}

// ---------- window heartbeats ----------

/** A window with no heartbeat for this long is closed (snowy tree uses the same 90 s). */
export const HEARTBEAT_MS = 90_000;
export const HEARTBEAT_EVERY_MS = 30_000;

/**
 * One file per window in $XDG_STATE_HOME/snowy/vscode/windows/. `folders` and each repo's `root`
 * are the worktrees this window watches; snowy tree and the daemon read them.
 */
export type Heartbeat = {
  v: 1;
  pid: number;
  ts: string;
  window: string;
  app: string;
  version: string;
  folders: string[];
  repos: { key: string; root: string; worktree: string; main: string; branch: string | null }[];
};

export function heartbeat(window: string, app: string, version: string, repos: RepoInfo[], now: Date, pid: number = process.pid): Heartbeat {
  return {
    v: 1,
    pid,
    ts: now.toISOString(),
    window,
    app,
    version,
    folders: [...new Set(repos.map((r) => r.worktree))],
    repos: repos.map((r) => ({ key: r.key, root: r.worktree, worktree: r.worktree, main: r.root, branch: r.branch })),
  };
}

export const heartbeatFile = (state: string, window: string): string => path.join(windowsDir(state), `${safeName(window)}.json`);

// ---------- reveal requests (written by `snowy tree` and snowy's daemon) ----------

export type RevealRequest = {
  v: 1;
  id: string;
  ts: string;
  kind: 'turn';
  agent: string;
  session: string;
  turn: number;
  repo: { key: string; root: string; worktree: string };
  record: string | null;
  from: string;
};

/** Requests older than this are dropped: the user moved on. */
export const REQUEST_TTL_MS = 120_000;

export function parseRequest(text: string): RevealRequest | null {
  try {
    const r = JSON.parse(text);
    if (r?.v !== 1 || r.kind !== 'turn' || typeof r.id !== 'string' || typeof r.session !== 'string' || !Number.isInteger(r.turn)) return null;
    if (!r.repo || typeof r.repo.worktree !== 'string' || typeof r.repo.key !== 'string') return null;
    return r;
  } catch {
    return null;
  }
}

/** Take a request for this window: a rename only one window can win. Returns the claimed path or null. */
export function claimRequest(file: string): string | null {
  const claimed = path.join(path.dirname(file), `.${path.basename(file)}.claimed-${process.pid}-${crypto.randomBytes(3).toString('hex')}`);
  try {
    fs.renameSync(file, claimed);
    return claimed;
  } catch {
    return null;
  }
}

/** The record a request names: its path when it is one of ours, else agent + session + turn. */
export function findRequested(req: RevealRequest, all: Found[]): Found | null {
  if (req.record) {
    const hit = all.find((f) => f.file === req.record);
    if (hit) return hit;
  }
  return all.find((f) => f.rec.session === req.session && f.rec.turn === req.turn && (!req.agent || f.rec.agent === req.agent)) ?? null;
}
