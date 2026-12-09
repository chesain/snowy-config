// The journal: one JSON record per change in $XDG_DATA_HOME/snowy/journal.jsonl, a
// byte-for-byte backup of every file before snowy writes it, and owned.json, the
// summary of what snowy currently owns. Nothing here is created until the first write.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { Paths } from './paths.ts';
import { atomicWrite, sha256 } from './jsonfile.ts';

// move: a path moved into its record's backup folder (Slice 2); unlink: a symlink removed
export type Op = 'edit' | 'trash' | 'link' | 'move' | 'unlink' | 'revert';

export type JournalRecord = {
  id: string;
  ts: string;
  op: Op;
  target: string;
  backup: string | null;
  sha_before: string | null;
  sha_after: string | null;
  details: any;
};

let lastStamp = '';
let counter = 0;

/** Sortable id: UTC time to the millisecond, a counter, then randomness. */
export function newId(now: Date = new Date()): string {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace('.', '');
  counter = stamp === lastStamp ? counter + 1 : 0;
  lastStamp = stamp;
  return `${stamp}-${counter.toString(36).padStart(2, '0')}${crypto.randomBytes(3).toString('hex')}`;
}

export function readJournal(paths: Paths): JournalRecord[] {
  let text: string;
  try {
    text = fs.readFileSync(paths.journalFile, 'utf8');
  } catch (e: any) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
  const out: JournalRecord[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      throw new Error(`journal ${paths.journalFile} has a corrupt line; fix or move it before running snowy`);
    }
  }
  return out;
}

function ensureDataDir(paths: Paths): void {
  // ~/.local/share and above are everyone's folders: made with the usual mode; only snowy's own is private
  fs.mkdirSync(path.dirname(paths.dataDir), { recursive: true });
  fs.mkdirSync(paths.backupsDir, { recursive: true, mode: 0o700 });
}

export function appendRecord(paths: Paths, rec: JournalRecord): void {
  ensureDataDir(paths);
  const fd = fs.openSync(paths.journalFile, 'a', 0o600);
  try {
    fs.writeSync(fd, JSON.stringify(rec) + '\n');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  writeOwned(paths, readJournal(paths));
}

/** Copy a file's current bytes into backups/<id>/. Returns null when the file does not exist. */
export function saveBackup(paths: Paths, id: string, file: string): { backup: string | null; sha: string | null; mode: number | null } {
  let bytes: Buffer;
  let mode: number;
  try {
    bytes = fs.readFileSync(file);
    mode = fs.statSync(file).mode & 0o7777;
  } catch (e: any) {
    if (e.code === 'ENOENT') return { backup: null, sha: null, mode: null };
    throw e;
  }
  ensureDataDir(paths);
  const dir = path.join(paths.backupsDir, id);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const backup = path.join(dir, path.basename(file));
  atomicWrite(backup, bytes, { mode: 0o600 });
  return { backup, sha: sha256(bytes), mode };
}

/** ids of records that a later revert record has undone */
export function revertedIds(records: JournalRecord[]): Set<string> {
  const s = new Set<string>();
  for (const r of records) if (r.op === 'revert' && r.details?.reverts) s.add(r.details.reverts);
  return s;
}

/** Changes still in effect, oldest first. */
export function activeRecords(records: JournalRecord[]): JournalRecord[] {
  const gone = revertedIds(records);
  return records.filter((r) => r.op !== 'revert' && !gone.has(r.id));
}

/** Whether an active record belongs to `feature`; false when the journal can't be read. */
export function featureOn(paths: Paths, feature: string): boolean {
  try {
    return activeRecords(readJournal(paths)).some((r) => r.details?.feature === feature);
  } catch {
    return false;
  }
}

/** Folders that do not exist yet, outermost first: a record's `createdDirs`, removed again on undo when still empty. */
export function missingDirs(dir: string): string[] {
  const out: string[] = [];
  for (let d = dir; !fs.existsSync(d); d = path.dirname(d)) {
    out.unshift(d);
    if (path.dirname(d) === d) break;
  }
  return out;
}

/** Undo `createdDirs`, innermost first; a folder that isn't empty (someone else uses it now) or is gone stays as it is. */
export function removeCreatedDirs(dirs: string[] | undefined): void {
  for (const d of [...(dirs ?? [])].reverse()) {
    try {
      fs.rmdirSync(d);
    } catch {
      /* not empty, or already gone */
    }
  }
}

/** owned.json: what snowy currently owns, derived from the active journal records. */
function writeOwned(paths: Paths, records: JournalRecord[]): void {
  type Owned = { rules: string[]; blocks: string[]; hooksRemoved: number; records: string[] };
  const files: Record<string, Owned> = {};
  const trash: { from: string; to: string; id: string }[] = [];
  const links: { path: string; to: string; id: string }[] = [];
  const moved: { from: string; to: string; id: string }[] = [];
  const unlinked: { path: string; to: string; id: string }[] = [];
  for (const r of activeRecords(records)) {
    const d = r.details ?? {};
    if (r.op === 'edit') {
      const f = (files[r.target] ??= { rules: [], blocks: [], hooksRemoved: 0, records: [] });
      f.records.push(r.id);
      if (d.feature === 'cred-deny') f.rules.push(...(d.added ?? []));
      if (d.feature === 'dead-hooks') f.hooksRemoved += (d.removed ?? []).length;
      if (d.part === 'settings') f.rules.push(...(d.deny?.added ?? []), ...(d.ask?.added ?? []));
      if (d.part === 'claude-md') f.blocks.push(`snowy:${d.block ?? 'env'}`);
    } else if (r.op === 'trash') {
      trash.push({ from: r.target, to: d.to, id: r.id });
    } else if (r.op === 'link') {
      links.push({ path: r.target, to: d.to, id: r.id });
    } else if (r.op === 'move') {
      moved.push({ from: r.target, to: d.to, id: r.id });
    } else if (r.op === 'unlink') {
      unlinked.push({ path: r.target, to: d.linkTo, id: r.id });
    }
  }
  ensureDataDir(paths);
  atomicWrite(paths.ownedFile, JSON.stringify({ version: 1, files, trash, links, moved, unlinked }, null, 2) + '\n', { mode: 0o600 });
}
