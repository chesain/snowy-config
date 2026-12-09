// Read, patch and write JSON files while keeping their look: key order (as parsed),
// indentation (detected, default 2 spaces) and the trailing newline.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export type JsonDoc = {
  file: string;
  exists: boolean;
  text: string;
  data: any;
  indent: string;
  trailingNewline: boolean;
  /** file mode bits (0o7777 mask), or null when the file does not exist */
  mode: number | null;
};

export function sha256(data: string | Buffer | null): string | null {
  if (data === null) return null;
  return crypto.createHash('sha256').update(data).digest('hex');
}

/** Private state (folder 0o700, file 0o600) as one-line JSON, through a temp file and a rename. */
export function writeJsonAtomic(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** A file's text, or null when it can't be read (missing, a folder, no permission). */
export function readTextOrNull(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

/** The values of a .jsonl file, one per line (blank and torn lines skipped), or null when it can't be read. */
export function readJsonl(file: string): any[] | null {
  const text = readTextOrNull(file);
  if (text === null) return null;
  const out: any[] = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      /* a torn line */
    }
  }
  return out;
}

export function fileSha(file: string): string | null {
  try {
    return sha256(fs.readFileSync(file));
  } catch (e: any) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

export function detectIndent(text: string): string {
  for (const line of text.split('\n').slice(1)) {
    const m = /^([ \t]+)\S/.exec(line);
    if (m) return m[1];
  }
  return '  ';
}

export function parseJsonText(file: string, text: string, mode: number | null): JsonDoc {
  let data: any;
  try {
    data = JSON.parse(text);
  } catch (e: any) {
    throw new Error(`${path.basename(file)} is not valid JSON (${e.message}); snowy will not touch it`);
  }
  return { file, exists: true, text, data, indent: detectIndent(text), trailingNewline: text.endsWith('\n'), mode };
}

export function readJson(file: string): JsonDoc {
  let text: string;
  let mode: number | null = null;
  try {
    text = fs.readFileSync(file, 'utf8');
    mode = fs.statSync(file).mode & 0o7777;
  } catch (e: any) {
    if (e.code !== 'ENOENT') throw e;
    return { file, exists: false, text: '', data: {}, indent: '  ', trailingNewline: true, mode: null };
  }
  return parseJsonText(file, text, mode);
}

/** Serialize data in the same style as the document it came from. */
export function render(doc: JsonDoc, data: unknown = doc.data): string {
  return JSON.stringify(data, null, doc.indent) + (doc.trailingNewline ? '\n' : '');
}

/** True when re-serializing the file unchanged would give the same bytes. */
export function roundTrips(doc: JsonDoc): boolean {
  return !doc.exists || render(doc, JSON.parse(doc.text)) === doc.text;
}

export function clone<T>(v: T): T {
  return v === undefined ? v : JSON.parse(JSON.stringify(v));
}

/**
 * Atomic write: temp file in the same folder, fsync, rename. Keeps the file's mode.
 * Writes through a symlink to its target, so a linked settings file stays linked.
 * When expectSha is given (sha256 or null for "absent"), the write is refused if the
 * file changed on disk since it was read.
 */
export function atomicWrite(file: string, data: string | Buffer, opts: { mode?: number | null; expectSha?: string | null } = {}): void {
  let target = file;
  try {
    target = fs.realpathSync(file);
  } catch {
    /* new file */
  }
  if (opts.expectSha !== undefined) {
    const now = fileSha(target);
    if (now !== opts.expectSha) throw new Error(`${file} changed on disk while snowy was working; nothing written, run the command again`);
  }
  let mode = opts.mode ?? null;
  if (mode === null) {
    try {
      mode = fs.statSync(target).mode & 0o7777;
    } catch {
      mode = 0o600;
    }
  }
  const dir = path.dirname(target);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(target)}.snowy-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  const fd = fs.openSync(tmp, 'wx', mode);
  try {
    fs.writeSync(fd, typeof data === 'string' ? Buffer.from(data, 'utf8') : data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.chmodSync(tmp, mode); // umask may have narrowed the mode given to open()
    fs.renameSync(tmp, target);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}
