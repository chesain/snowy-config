// Snowy's owned part of ~/.codex/config.toml: one marked block appended at the end, so the
// rest of the file is never rewritten. Before appending, a small line scanner checks that
// the file doesn't already define the same tables in a way that would make the result
// invalid TOML (a duplicate table, an inline table, an array of tables).

export type TomlConflict = { line: number; what: string };

/** Split a dotted TOML key path, honouring quoted parts: plugins."a@b".x → [plugins, a@b, x]. */
export function keyPath(s: string): string[] {
  const out: string[] = [];
  let i = 0;
  const t = s.trim();
  while (i < t.length) {
    while (t[i] === ' ' || t[i] === '\t') i++;
    let part = '';
    if (t[i] === '"' || t[i] === "'") {
      const qch = t[i++];
      while (i < t.length && t[i] !== qch) {
        if (qch === '"' && t[i] === '\\' && i + 1 < t.length) {
          part += t[i + 1];
          i += 2;
        } else part += t[i++];
      }
      i++;
    } else {
      while (i < t.length && /[A-Za-z0-9_-]/.test(t[i])) part += t[i++];
    }
    out.push(part);
    while (t[i] === ' ' || t[i] === '\t') i++;
    if (t[i] === '.') i++;
    else break;
  }
  return out;
}

const same = (a: string[], b: string[]): boolean => a.length === b.length && a.every((x, i) => x === b[i]);
const startsWith = (a: string[], b: string[]): boolean => a.length >= b.length && b.every((x, i) => a[i] === x);

/**
 * Where the text already defines the tables `paths` names (each a key path such as
 * [marketplaces, snowy-config]), outside the lines in `skip`.
 */
export function findConflicts(text: string, paths: string[][], skip: (lineNo: number) => boolean = () => false): TomlConflict[] {
  const out: TomlConflict[] = [];
  const parents = new Set(paths.map((p) => p[0]));
  let table: string[] = [];
  let inMulti: string | null = null;
  const lines = text.split('\n');
  lines.forEach((raw, idx) => {
    const n = idx + 1;
    const line = raw.replace(/\r$/, '');
    if (inMulti) {
      if (line.split(inMulti).length % 2 === 0) inMulti = null;
      return;
    }
    if (skip(n)) return;
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) return;
    const arr = /^\[\[\s*(.+?)\s*\]\](\s*#.*)?$/.exec(trimmed);
    if (arr) {
      const p = keyPath(arr[1]);
      table = p;
      if (parents.has(p[0]) && p.length === 1) out.push({ line: n, what: `[[${arr[1]}]] (an array of tables)` });
      return;
    }
    const hdr = /^\[\s*(.+?)\s*\](\s*#.*)?$/.exec(trimmed);
    if (hdr) {
      table = keyPath(hdr[1]);
      for (const p of paths) if (same(table, p)) out.push({ line: n, what: `[${hdr[1]}]` });
      return;
    }
    const kv = /^((?:[A-Za-z0-9_-]+|"(?:[^"\\]|\\.)*"|'[^']*')(?:\s*\.\s*(?:[A-Za-z0-9_-]+|"(?:[^"\\]|\\.)*"|'[^']*'))*)\s*=\s*(.*)$/.exec(trimmed);
    if (kv) {
      const full = [...table, ...keyPath(kv[1])];
      const value = kv[2];
      for (const p of paths) {
        // the key defines the table itself (inline), or something inside it (dotted)
        if (startsWith(full, p) || (same(full, p.slice(0, full.length)) && full.length < p.length && value.startsWith('{'))) out.push({ line: n, what: `${kv[1].trim()} = …` });
      }
      for (const m of ['"""', "'''"]) if (value.split(m).length === 2) inMulti = m;
    }
  });
  return out;
}

export type CodexBlock = { name: string; begin: string; end: string; text: string };

export function codexBlock(piece: string, body: string[]): CodexBlock {
  const begin = `# snowy:begin ${piece}`;
  const end = `# snowy:end ${piece}`;
  return { name: piece, begin, end, text: [begin, ...body, end, ''].join('\n') };
}

export type BlockState = { state: 'absent' } | { state: 'present'; start: number; stop: number; text: string } | { state: 'broken'; why: string };

/** Find the block by its marker lines (character offsets of the whole block, end-marker line included). */
export function findBlock(text: string, b: CodexBlock): BlockState {
  const lines = text.split('\n');
  const bi = lines.findIndex((l) => l.trim() === b.begin);
  const ei = lines.findIndex((l) => l.trim() === b.end);
  if (bi < 0 && ei < 0) return { state: 'absent' };
  if (bi < 0 || ei < bi || lines.filter((l) => l.trim() === b.begin).length > 1) return { state: 'broken', why: 'its marker lines are missing, repeated or out of order' };
  const start = lines.slice(0, bi).reduce((n, l) => n + l.length + 1, 0);
  let stop = lines.slice(0, ei + 1).reduce((n, l) => n + l.length + 1, 0);
  if (stop > text.length) stop = text.length;
  return { state: 'present', start, stop, text: text.slice(start, stop) };
}

/** The separator to put before a block appended to `text`. */
export function separatorFor(text: string): string {
  if (text === '' || text.endsWith('\n\n')) return '';
  return text.endsWith('\n') ? '\n' : '\n\n';
}

/** Lines of `text` (1-based) inside the block, for findConflicts' skip. */
export function blockLines(text: string, b: CodexBlock): (n: number) => boolean {
  const f = findBlock(text, b);
  if (f.state !== 'present') return () => false;
  const first = text.slice(0, f.start).split('\n').length;
  const last = first + f.text.replace(/\n$/, '').split('\n').length - 1;
  return (n) => n >= first && n <= last;
}

export const tomlString = (s: string): string => JSON.stringify(s);
