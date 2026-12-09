// Turn records from Slice 5 (docs/05 §Turn record), read-only:
//   $XDG_STATE_HOME/snowy/turns/<repoKey>/<session>-<n>.json
// They give the graph its turn nodes (± lines, reviewed or not) and the unreviewed counts.
// Without them (Slice 5 not installed) everything still works: no turn nodes, 0 unreviewed.
// Only numbers, flags and the reviewed mark are read; the prompt summary never is.
import fs from 'node:fs';
import path from 'node:path';
import type { TurnInfo } from './model.ts';

export const turnsDir = (stateDir: string, repoKey: string): string => path.join(stateDir, 'turns', repoKey);

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);
const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);

export function parseTurnRecord(data: any, file: string | null): TurnInfo | null {
  if (!data || typeof data !== 'object' || !Number.isInteger(data.turn) || data.turn < 1) return null;
  const files = Array.isArray(data.files) ? data.files : [];
  const stats = data.stats && typeof data.stats === 'object' ? data.stats : {};
  let add = num(stats.add);
  let del = num(stats.del);
  if (!stats.add && !stats.del) for (const f of files) (add += num(f?.add)), (del += num(f?.del));
  return {
    n: data.turn,
    started: str(data.started),
    ended: str(data.ended),
    files: stats.files !== undefined ? num(stats.files) : files.length,
    add,
    del,
    reviewed: !!(data.reviewed && typeof data.reviewed === 'object'),
    flags: Array.isArray(data.flags) ? data.flags.filter((f: unknown) => typeof f === 'string' && /^[a-z-]{1,32}$/.test(f)) : [],
    record: file,
  };
}

type Cached = { mtimeMs: number; size: number; info: TurnInfo | null };

/** Reads and caches turn records by file mtime and size; one instance per process. */
export class TurnReader {
  private cache = new Map<string, Cached>();
  stateDir: string;

  constructor(stateDir: string) {
    this.stateDir = stateDir;
  }

  /** The session's turn records, newest first. */
  turns(repoKey: string, sessionId: string): TurnInfo[] {
    const dir = turnsDir(this.stateDir, repoKey);
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return [];
    }
    const prefix = `${sessionId}-`;
    const out: TurnInfo[] = [];
    for (const n of names) {
      if (!n.startsWith(prefix) || !/^\d+\.json$/.test(n.slice(prefix.length))) continue;
      const file = path.join(dir, n);
      let st: fs.Stats;
      try {
        st = fs.statSync(file);
      } catch {
        continue;
      }
      const hit = this.cache.get(file);
      let info: TurnInfo | null;
      if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) info = hit.info;
      else {
        try {
          info = parseTurnRecord(JSON.parse(fs.readFileSync(file, 'utf8')), file);
        } catch {
          info = null; // half-written or not a record: skip until it changes
        }
        this.cache.set(file, { mtimeMs: st.mtimeMs, size: st.size, info });
      }
      if (info) out.push(info);
    }
    if (this.cache.size > 5000) this.cache.clear();
    return out.sort((a, b) => b.n - a.n);
  }
}

export const unreviewedOf = (turns: TurnInfo[]): number => turns.filter((t) => !t.reviewed && t.files > 0).length;
