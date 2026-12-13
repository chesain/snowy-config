// Line-level edits to a Codex config.toml for Slice 11. snowy never re-renders the file: it
// inserts marked blocks at a chosen line and removes whole lines, recording enough to put them
// back. Codex rewrites this file itself (trust prompts, /model), so every edit is checked
// against the bytes on disk at write time (Slice 1's journal).
import { codexBlock, findBlock, keyPath, separatorFor } from '../plugin/toml.ts';
import type { CodexBlock } from '../plugin/toml.ts';

/** A table and its lines: [start, end) in `lines`; the root part has header -1. */
export type Section = { path: string[]; header: number; start: number; end: number; keys: { key: string[]; line: number }[] };

const HDR = /^\[\s*(.+?)\s*\](\s*#.*)?$/;
const ARR = /^\[\[\s*(.+?)\s*\]\](\s*#.*)?$/;
const KV = /^((?:[A-Za-z0-9_-]+|"(?:[^"\\]|\\.)*"|'[^']*')(?:\s*\.\s*(?:[A-Za-z0-9_-]+|"(?:[^"\\]|\\.)*"|'[^']*'))*)\s*=\s*(.*)$/;

/** Tables in file order (multi-line strings are skipped, so a `[x]` inside one is not a header). */
export function sections(text: string): { lines: string[]; secs: Section[] } {
  const lines = text.split('\n');
  const secs: Section[] = [{ path: [], header: -1, start: 0, end: lines.length, keys: [] }];
  let multi: string | null = null;
  lines.forEach((raw, i) => {
    const line = raw.replace(/\r$/, '');
    if (multi) {
      if (line.split(multi).length % 2 === 0) multi = null;
      return;
    }
    const t = line.trim();
    if (!t || t.startsWith('#')) return;
    const m = ARR.exec(t) ?? HDR.exec(t);
    if (m) {
      secs[secs.length - 1].end = i;
      secs.push({ path: keyPath(m[1]), header: i, start: i, end: lines.length, keys: [] });
      return;
    }
    const kv = KV.exec(t);
    if (kv) {
      secs[secs.length - 1].keys.push({ key: keyPath(kv[1]), line: i });
      for (const q of ['"""', "'''"]) if (kv[2].split(q).length === 2) multi = q;
    }
  });
  return { lines, secs };
}

const isComment = (l: string): boolean => l.trim().startsWith('#');
const blank = (l: string): boolean => l.trim() === '';

/** The first line of a table including the comment lines right above its header. */
function leadIn(lines: string[], header: number): number {
  let i = header;
  while (i > 0 && isComment(lines[i - 1]) && !blank(lines[i - 1])) i--;
  return i;
}

// ---------- marked blocks ----------

export type Placement = { at: 'before-first-table' | 'after-header' | 'end'; header?: string };
/** What an insert did: the exact text added, the block, and the block it replaced. */
export type BlockChange = { piece: string; inserted: string; block: string; replaced?: string };

/**
 * Put `b` into `text`: replace a present block in place (`earlier`: the blocks snowy wrote before,
 * whose lines are snowy's too); otherwise insert it at the placement.
 * `before-first-table`: just above the first table (root keys must come before any table),
 * `after-header`: right below the `[header]` line (keys inside that table), else at the end.
 */
export function placeBlock(text: string, b: CodexBlock, where: Placement, earlier: string[] = []): { text: string; inserted: string; replaced?: string } | { error: string } {
  const f = findBlock(text, b);
  if (f.state === 'broken') return { error: `snowy's ${b.name} block is damaged (${f.why}); fix or remove its "# snowy:" lines by hand` };
  if (f.state === 'present') {
    const extra = foreign(f.text, [b.text, ...earlier]);
    if (extra.length) return { error: `its block holds lines snowy did not write (${extra.map((l) => JSON.stringify(l.trim())).join(', ')}); move them out of the block` };
    return { text: text.slice(0, f.start) + b.text + text.slice(f.stop), inserted: b.text, replaced: f.text };
  }
  const { lines, secs } = sections(text);
  let at = -1;
  if (where.at === 'before-first-table' && secs.length > 1) at = leadIn(lines, secs[1].header);
  if (where.at === 'after-header') {
    const s = secs.find((x) => x.header >= 0 && x.path.join('\0') === where.header);
    if (s) at = s.header + 1;
  }
  if (at < 0) {
    const sep = separatorFor(text);
    return { text: text + sep + b.text, inserted: sep + b.text };
  }
  const inserted = where.at === 'before-first-table' ? b.text + '\n' : b.text;
  const head = lines.slice(0, at).join('\n') + (at > 0 ? '\n' : '');
  return { text: head + inserted + lines.slice(at).join('\n'), inserted };
}

/**
 * Lines between a block's markers that none of `ours` contains: Codex rewrites config.toml
 * itself, and a key it adds to the table that ends inside snowy's block lands there.
 */
export function foreign(region: string, ours: string[]): string[] {
  const known = new Set(ours.flatMap((t) => t.split('\n')));
  return region.split('\n').filter((l) => l.trim() !== '' && !known.has(l));
}

/** Take snowy's block out again: the exact text inserted, else its own lines between its markers (others stay). */
export function unplaceBlock(text: string, c: BlockChange): { text: string; note: string } {
  if (c.replaced !== undefined) {
    if (!text.includes(c.block)) return { text, note: `snowy's ${c.piece} block was changed since; left as is` };
    return { text: text.replace(c.block, () => c.replaced!), note: `put snowy's earlier ${c.piece} block back` };
  }
  if (text.includes(c.inserted)) return { text: text.replace(c.inserted, ''), note: `removed snowy's ${c.piece} block` };
  const lines = c.block.split('\n');
  const f = findBlock(text, { name: c.piece, begin: lines[0], end: lines.at(-2)!, text: c.block });
  if (f.state !== 'present') return { text, note: `snowy's ${c.piece} block is already gone` };
  const keep = foreign(f.text, [c.block]);
  const tail = !keep.length && text.slice(f.stop).startsWith('\n') && c.inserted.endsWith('\n\n') ? 1 : 0;
  const kept = keep.map((l) => l + '\n').join('');
  return { text: text.slice(0, f.start) + kept + text.slice(f.stop + tail), note: `removed snowy's ${c.piece} block (it was edited since${keep.length ? `; kept ${keep.length} line${keep.length === 1 ? '' : 's'} snowy did not write` : ''})` };
}

export { codexBlock };

// ---------- removing lines, and putting them back ----------

/** Removed lines and the kept lines on either side of them in the result (the seam). */
export type Cut = { text: string; prev: string | null; next: string | null; table: boolean; label: string };

/**
 * Remove whole tables (by index into `secs`) and single key lines. Comments directly above a
 * following table stay with it; a table removed at the end of the file takes the blank lines
 * before it along. Adjacent removals merge into one cut.
 */
export function cutLines(text: string, tables: Section[], keyLines: { line: number; label: string }[]): { text: string; cuts: Cut[] } {
  const { lines } = sections(text);
  const drop = new Map<number, string>();
  const tableStart = new Set<number>();
  const last = lines.length - (lines.at(-1) === '' ? 1 : 0);
  for (const s of tables) {
    let end = s.end;
    while (end > s.header + 1 && end < last && isComment(lines[end - 1]) && !blank(lines[end - 1])) end--;
    let start = s.header;
    if (end >= last) while (start > 0 && blank(lines[start - 1])) start--;
    tableStart.add(start);
    for (let i = start; i < Math.min(end, last); i++) drop.set(i, `[${s.path.map((p) => (/^[A-Za-z0-9_-]+$/.test(p) ? p : JSON.stringify(p))).join('.')}]`);
  }
  for (const k of keyLines) drop.set(k.line, k.label);
  const kept: string[] = [];
  const cuts: Cut[] = [];
  let cur: { lines: string[]; labels: Set<string>; table: boolean; prev: string | null } | null = null;
  for (let i = 0; i < lines.length; i++) {
    if (drop.has(i)) {
      cur ??= { lines: [], labels: new Set(), table: false, prev: kept.length ? kept[kept.length - 1] : null };
      cur.lines.push(lines[i]);
      cur.labels.add(drop.get(i)!);
      if (tableStart.has(i)) cur.table = true;
      continue;
    }
    if (cur) {
      cuts.push({ text: cur.lines.map((l) => l + '\n').join(''), prev: cur.prev, next: lines[i], table: cur.table, label: [...cur.labels].join(', ') });
      cur = null;
    }
    kept.push(lines[i]);
  }
  if (cur) cuts.push({ text: cur.lines.map((l) => l + '\n').join(''), prev: cur.prev, next: null, table: cur.table, label: [...cur.labels].join(', ') });
  // a cut that ran to the end of a file with no final newline: its last line had none either
  let out = kept.join('\n');
  if (cuts.length && cuts.at(-1)!.next === null && !text.endsWith('\n')) {
    const c = cuts.at(-1)!;
    c.text = c.text.slice(0, -1);
  }
  return { text: out, cuts };
}

/** Put cuts back at their seams; a table whose seam is gone goes at the end, a key line is left out. */
export function restoreCuts(text: string, cuts: Cut[]): { text: string; restored: string[]; skipped: string[] } {
  const lines = text.split('\n');
  const restored: string[] = [];
  const skipped: string[] = [];
  let from = 0;
  const pending: { at: number; text: string }[] = [];
  const tail: Cut[] = [];
  for (const c of cuts) {
    const firstLine = c.text.split('\n').find((l) => l.trim() !== '');
    if (firstLine && HDR.test(firstLine.trim()) && lines.some((l) => l === firstLine)) {
      skipped.push(`${c.label} (already back)`);
      continue;
    }
    let at = -1;
    for (let i = from; i <= lines.length; i++) {
      const prevOk = c.prev === null ? i === 0 : i > 0 && lines[i - 1] === c.prev;
      const nextOk = c.next === null ? i === lines.length || (i === lines.length - 1 && lines[i] === '') : lines[i] === c.next;
      if (prevOk && nextOk) {
        at = i;
        break;
      }
    }
    if (at < 0) {
      if (c.table) tail.push(c);
      else skipped.push(`${c.label} (its place in the file is gone)`);
      continue;
    }
    pending.push({ at, text: c.text });
    restored.push(c.label);
    from = at;
  }
  let out = '';
  let i = 0;
  for (const p of pending) {
    out += lines.slice(i, p.at).map((l) => l + '\n').join('');
    out += p.text;
    i = p.at;
  }
  out += lines.slice(i).join('\n');
  for (const c of tail) {
    const body = c.text.replace(/^\n+/, '');
    out += separatorFor(out) + body + (body.endsWith('\n') ? '' : '\n');
    restored.push(`${c.label} (at the end)`);
  }
  return { text: out, restored, skipped };
}
