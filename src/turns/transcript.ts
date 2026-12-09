// Attribution evidence from the agents' own transcripts, read by structure only: file paths
// come out, no message or command text is kept or logged.
//   Claude: rows whose toolUseResult.bashEditDiff lists files a Bash call changed
//           ({changedFiles: [path], files: [{filePath, …}]}), in the session transcript
//           (rows of this turn: promptId = the hook's prompt_id) and in subagent transcripts.
//   Codex:  rollout rows {type: "event_msg", payload: {type: "item_completed", turn_id,
//           item: {type: "FileChange", changes: {<path>: {type, move_path}}}}}.
import fs from 'node:fs';
import path from 'node:path';

/** At most this many bytes of a transcript are read for one turn (from the turn's start offset). */
export const MAX_SLICE = 16 * 1024 * 1024;

export function fileSize(file: string | null): number {
  if (!file) return 0;
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

/** Parsed JSONL rows from `offset` to the end of the file (the last MAX_SLICE bytes at most). */
export function readRows(file: string | null, offset = 0, max = MAX_SLICE): any[] {
  if (!file) return [];
  let fd: number;
  try {
    fd = fs.openSync(file, 'r');
  } catch {
    return [];
  }
  try {
    const size = fs.fstatSync(fd).size;
    let from = offset > size ? 0 : offset; // rewritten or compacted: read it again
    if (size - from > max) from = size - max;
    const buf = Buffer.alloc(size - from);
    fs.readSync(fd, buf, 0, buf.length, from);
    const lines = buf.toString('utf8').split('\n');
    if (from > 0 && from !== offset) lines.shift(); // cut mid-line
    const rows: any[] = [];
    for (const l of lines) {
      if (!l || l[0] !== '{') continue;
      try {
        rows.push(JSON.parse(l));
      } catch {
        /* a row being written */
      }
    }
    return rows;
  } finally {
    fs.closeSync(fd);
  }
}

const abs = (p: unknown, cwd: unknown): string | null => {
  if (typeof p !== 'string' || !p) return null;
  if (path.isAbsolute(p)) return p;
  return typeof cwd === 'string' && cwd ? path.join(cwd, p) : null;
};

/** Files Claude's Bash calls changed (toolUseResult.bashEditDiff), for one prompt id or all rows. */
export function claudeBashFiles(rows: any[], promptId: string | null): Set<string> {
  const out = new Set<string>();
  for (const r of rows) {
    if (promptId && typeof r?.promptId === 'string' && r.promptId !== promptId) continue;
    const d = r?.toolUseResult?.bashEditDiff;
    if (!d || typeof d !== 'object') continue;
    for (const f of bashEditDiffFiles(d, r.cwd)) out.add(f);
  }
  return out;
}

/** The paths in one bashEditDiff object (a transcript row's, or a PostToolUse tool_response's). */
export function bashEditDiffFiles(d: any, cwd: unknown): string[] {
  // fields per https://code.claude.com/docs/en/hooks (PostToolUse, tool_response.bashEditDiff)
  const out: string[] = [];
  for (const k of ['changedFiles', 'createdFiles', 'deletedFiles']) if (Array.isArray(d?.[k])) for (const p of d[k]) out.push(abs(p, cwd) ?? '');
  if (Array.isArray(d?.files)) for (const f of d.files) out.push(abs(f?.filePath, cwd) ?? '');
  return [...new Set(out.filter(Boolean))];
}

/** Files in Codex FileChange items for one turn id (or every turn when null). */
export function codexFileChanges(rows: any[], turnId: string | null, cwd: string): Set<string> {
  const out = new Set<string>();
  for (const r of rows) {
    const p = r?.payload;
    if (r?.type !== 'event_msg' || p?.type !== 'item_completed' || p?.item?.type !== 'FileChange') continue;
    if (turnId && p.turn_id !== turnId) continue;
    const changes = p.item.changes;
    if (!changes || typeof changes !== 'object') continue;
    for (const [k, v] of Object.entries<any>(changes)) {
      const a = abs(k, cwd);
      if (a) out.add(a);
      const m = abs(v?.move_path, cwd);
      if (m) out.add(m);
    }
  }
  return out;
}
