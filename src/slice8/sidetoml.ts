// A small reader and writer for the TOML that herdr's sidebar tables use (Slice 8c): table
// headers, `key = value` with basic and literal strings, integers, booleans, arrays (over several
// lines, trailing comma allowed) and inline tables, and comments. Enough to copy herdr-radar's
// sidebar block cell for cell and to read content/herdr/sidebar.toml; not a general TOML parser
// (no arrays of tables, multi-line strings, floats or dates: those are refused with a line number).
// Format: https://toml.io/en/v1.0.0 (checked 2026-12-09).

export type TomlValue = string | number | boolean | TomlValue[] | TomlTable;
export type TomlTable = { [k: string]: TomlValue };
/** One `[header]` and its `key = value` lines; path [] is the part before the first header. */
export type Section = { path: string[]; entries: { key: string[]; value: TomlValue; line: number }[]; line: number };

class Reader {
  i = 0;
  line = 1;
  s: string;
  constructor(s: string) {
    this.s = s;
  }
  fail(msg: string): never {
    throw new Error(`line ${this.line}: ${msg}`);
  }
  get end(): boolean {
    return this.i >= this.s.length;
  }
  peek(n = 0): string {
    return this.s[this.i + n] ?? '';
  }
  take(): string {
    const c = this.s[this.i++];
    if (c === '\n') this.line++;
    return c;
  }
  ws(): void {
    while (this.peek() === ' ' || this.peek() === '\t') this.i++;
  }
  /** spaces, newlines and comments */
  wsnl(): void {
    for (;;) {
      this.ws();
      const c = this.peek();
      if (c === '\n' || c === '\r') this.take();
      else if (c === '#') while (!this.end && this.peek() !== '\n') this.i++;
      else return;
    }
  }
  /** the rest of a line after a header or a value: only a comment may follow */
  eol(): void {
    this.ws();
    if (this.peek() === '#') while (!this.end && this.peek() !== '\n') this.i++;
    if (this.peek() === '\r') this.i++;
    if (!this.end && this.peek() !== '\n') this.fail(`unexpected ${JSON.stringify(this.peek())} after a value`);
  }
  expect(c: string): void {
    if (this.peek() !== c) this.fail(`expected ${JSON.stringify(c)}`);
    this.take();
  }
}

function basicString(r: Reader): string {
  if (r.peek(1) === '"' && r.peek(2) === '"') r.fail('multi-line strings are not supported here');
  r.take();
  let out = '';
  for (;;) {
    if (r.end || r.peek() === '\n') r.fail('unterminated string');
    const c = r.take();
    if (c === '"') return out;
    if (c !== '\\') {
      out += c;
      continue;
    }
    const e = r.take();
    const simple: Record<string, string> = { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', e: '\x1b', '"': '"', '\\': '\\' };
    if (e in simple) out += simple[e];
    else if (e === 'u' || e === 'U') {
      const n = e === 'u' ? 4 : 8;
      const hex = r.s.slice(r.i, r.i + n);
      if (!/^[0-9A-Fa-f]+$/.test(hex) || hex.length !== n) r.fail('bad \\u escape');
      r.i += n;
      out += String.fromCodePoint(parseInt(hex, 16));
    } else r.fail(`bad escape \\${e}`);
  }
}

function literalString(r: Reader): string {
  if (r.peek(1) === "'" && r.peek(2) === "'") r.fail('multi-line strings are not supported here');
  r.take();
  const j = r.s.indexOf("'", r.i);
  const nl = r.s.indexOf('\n', r.i);
  if (j < 0 || (nl >= 0 && nl < j)) r.fail('unterminated string');
  const out = r.s.slice(r.i, j);
  r.i = j + 1;
  return out;
}

function keyPath(r: Reader): string[] {
  const out: string[] = [];
  for (;;) {
    r.ws();
    const c = r.peek();
    if (c === '"') out.push(basicString(r));
    else if (c === "'") out.push(literalString(r));
    else {
      const m = /^[A-Za-z0-9_-]+/.exec(r.s.slice(r.i, r.i + 256));
      if (!m) r.fail('expected a key');
      out.push(m[0]);
      r.i += m[0].length;
    }
    r.ws();
    if (r.peek() !== '.') return out;
    r.take();
  }
}

function setPath(t: TomlTable, key: string[], v: TomlValue, r: Reader): void {
  let cur = t;
  for (const k of key.slice(0, -1)) {
    const next = cur[k];
    if (next === undefined) cur = cur[k] = {};
    else if (typeof next === 'object' && !Array.isArray(next)) cur = next;
    else r.fail(`key ${key.join('.')} is defined twice`);
  }
  const last = key[key.length - 1];
  if (Object.hasOwn(cur, last)) r.fail(`key ${key.join('.')} is defined twice`);
  cur[last] = v;
}

function value(r: Reader): TomlValue {
  const c = r.peek();
  if (c === '"') return basicString(r);
  if (c === "'") return literalString(r);
  if (c === '[') {
    r.take();
    const items: TomlValue[] = [];
    for (;;) {
      r.wsnl();
      if (r.peek() === ']') {
        r.take();
        return items;
      }
      items.push(value(r));
      r.wsnl();
      if (r.peek() === ',') r.take();
      else if (r.peek() !== ']') r.fail('expected "," or "]" in an array');
    }
  }
  if (c === '{') {
    r.take();
    const t: TomlTable = {};
    r.ws();
    if (r.peek() === '}') {
      r.take();
      return t;
    }
    for (;;) {
      const k = keyPath(r);
      r.expect('=');
      r.ws();
      setPath(t, k, value(r), r);
      r.ws();
      if (r.peek() === ',') {
        r.take();
        r.ws();
      } else if (r.peek() === '}') {
        r.take();
        return t;
      } else r.fail('expected "," or "}" in an inline table');
    }
  }
  const rest = r.s.slice(r.i, r.i + 64);
  const b = /^(true|false)(?![A-Za-z0-9_-])/.exec(rest);
  if (b) {
    r.i += b[1].length;
    return b[1] === 'true';
  }
  const n = /^[+-]?(0|[1-9](_?[0-9])*)(?![0-9A-Za-z_.:-])/.exec(rest);
  if (n) {
    r.i += n[0].length;
    return Number(n[0].replace(/_/g, ''));
  }
  return r.fail('unsupported value (strings, integers, booleans, arrays and inline tables only)');
}

/** Sections in file order. Throws `line N: …` on anything outside the subset. */
export function parseToml(text: string): Section[] {
  const r = new Reader(text);
  const out: Section[] = [{ path: [], entries: [], line: 1 }];
  for (;;) {
    r.wsnl();
    if (r.end) return out;
    const line = r.line;
    if (r.peek() === '[') {
      if (r.peek(1) === '[') r.fail('arrays of tables are not supported here');
      r.take();
      const p = keyPath(r);
      r.expect(']');
      r.eol();
      out.push({ path: p, entries: [], line });
      continue;
    }
    const k = keyPath(r);
    r.expect('=');
    r.ws();
    const v = value(r);
    r.eol();
    out[out.length - 1].entries.push({ key: k, value: v, line });
  }
}

/** The sections as one nested table (a header declared twice is an error, as in TOML). */
export function toTable(sections: Section[]): TomlTable {
  const root: TomlTable = {};
  const seen = new Set<string>();
  for (const s of sections) {
    const name = s.path.join('.');
    if (s.path.length && seen.has(name)) throw new Error(`line ${s.line}: table [${name}] is declared twice`);
    seen.add(name);
    let t = root;
    for (const k of s.path) {
      const next = t[k];
      if (next === undefined) t = t[k] = {};
      else if (typeof next === 'object' && !Array.isArray(next)) t = next;
      else throw new Error(`line ${s.line}: [${name}] is already a value`);
    }
    for (const e of s.entries) {
      const fake = new Reader('');
      fake.line = e.line;
      setPath(t, e.key, e.value, fake);
    }
  }
  return root;
}

export const isTable = (v: unknown): v is TomlTable => typeof v === 'object' && v !== null && !Array.isArray(v);

export function emitKey(k: string): string {
  return /^[A-Za-z0-9_-]+$/.test(k) ? k : emitString(k);
}

/** A basic string: JSON's escapes are valid TOML escapes; DEL, private-use glyphs (icon-font logos) and invisible format characters are escaped too. */
export function emitString(s: string): string {
  return JSON.stringify(s).replace(/[\x7f\p{Co}\p{Cf}]/gu, (c) => {
    const n = c.codePointAt(0)!;
    return n > 0xffff ? `\\U${n.toString(16).toUpperCase().padStart(8, '0')}` : `\\u${n.toString(16).toUpperCase().padStart(4, '0')}`;
  });
}

/** One value on one line (inline tables never span lines). */
export function emitValue(v: TomlValue): string {
  if (typeof v === 'string') return emitString(v);
  if (typeof v === 'number') {
    if (!Number.isSafeInteger(v)) throw new Error(`only integers are written here, not ${v}`);
    return String(v);
  }
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (Array.isArray(v)) return `[${v.map(emitValue).join(', ')}]`;
  const kv = Object.entries(v).map(([k, x]) => `${emitKey(k)} = ${emitValue(x)}`);
  return kv.length ? `{ ${kv.join(', ')} }` : '{}';
}

/** A list of rows (arrays of cells), one cell per line: `rows = [` … `]`. */
export function emitRows(key: string, rows: TomlValue[]): string[] {
  const out = [`${emitKey(key)} = [`];
  for (const row of rows) {
    if (!Array.isArray(row) || row.length <= 1) out.push(`  ${emitValue(row)},`);
    else out.push('  [', ...row.map((c) => `    ${emitValue(c)},`), '  ],');
  }
  out.push(']');
  return out;
}
