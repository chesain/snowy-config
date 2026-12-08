// `snowy env [file…] [--json]` and `snowy env --reveal KEY [--file F]`.
import fs from 'node:fs';
import path from 'node:path';
import type { Output } from '../core/redact.ts';
import { display, isSecret, parseDotenv } from './dotenv.ts';
import type { Entry, Kind } from './dotenv.ts';

const ENV_NAME = /^\.env(\..+)?$/;
const SKIP_SUFFIX = /\.(example|sample|template|dist)$/;

export function repoRoot(cwd: string): string {
  let d = path.resolve(cwd);
  for (;;) {
    if (fs.existsSync(path.join(d, '.git'))) return d;
    const up = path.dirname(d);
    if (up === d) return path.resolve(cwd);
    d = up;
  }
}

/** .env and .env.* in the repo root (or cwd), minus example/sample/template/dist; `.env` first. */
export function defaultEnvFiles(cwd: string): { root: string; files: string[] } {
  const root = repoRoot(cwd);
  let names: string[] = [];
  try {
    names = fs.readdirSync(root);
  } catch {
    /* unreadable */
  }
  const files = names
    .filter((n) => ENV_NAME.test(n) && !SKIP_SUFFIX.test(n))
    .filter((n) => {
      try {
        return fs.statSync(path.join(root, n)).isFile();
      } catch {
        return false;
      }
    })
    .sort((a, b) => (a === '.env' ? -1 : b === '.env' ? 1 : a.localeCompare(b)))
    .map((n) => path.join(root, n));
  return { root, files };
}

export type FileReport = {
  file: string;
  keys: { key: string; line: number; kind: Kind; display: string }[];
  duplicates: { key: string; lines: number[] }[];
  empty: string[];
  missingFromExample: string[] | null;
  malformed: number[];
};

function exampleFor(file: string): string | null {
  if (SKIP_SUFFIX.test(path.basename(file))) return null;
  const ex = path.join(path.dirname(file), '.env.example');
  return fs.existsSync(ex) ? ex : null;
}

export function reportFile(file: string, secrets?: Set<string>): FileReport {
  const { entries, malformed } = parseDotenv(fs.readFileSync(file, 'utf8'));
  const lines = new Map<string, number[]>();
  for (const e of entries) lines.set(e.key, [...(lines.get(e.key) ?? []), e.line]);
  const keys = entries.map((e) => {
    const d = display(e.key, e.value);
    if (secrets && e.value.length >= 8 && (d.kind === 'secret' || d.kind === 'url' || isSecret(e.key, e.value))) secrets.add(e.value);
    return { key: e.key, line: e.line, kind: d.kind, display: d.text };
  });
  const ex = exampleFor(file);
  let missingFromExample: string[] | null = null;
  if (ex) {
    const have = new Set(entries.map((e) => e.key));
    missingFromExample = [...new Set(parseDotenv(fs.readFileSync(ex, 'utf8')).entries.map((e) => e.key))].filter((k) => !have.has(k));
  }
  return {
    file,
    keys,
    duplicates: [...lines].filter(([, l]) => l.length > 1).map(([key, l]) => ({ key, lines: l })),
    empty: [...new Set(entries.filter((e) => e.value === '').map((e) => e.key))],
    missingFromExample,
    malformed,
  };
}

function resolveFiles(cwd: string, given: string[]): { root: string; files: string[] } {
  if (given.length) return { root: path.resolve(cwd), files: given.map((f) => path.resolve(cwd, f)) };
  return defaultEnvFiles(cwd);
}

export function envCommand(o: Output, cwd: string, given: string[], json: boolean): number {
  const { root, files } = resolveFiles(cwd, given);
  const missing = files.filter((f) => !fs.existsSync(f));
  if (missing.length) {
    o.err(`snowy: no such file: ${missing.map((f) => path.relative(cwd, f) || f).join(', ')}`);
    return 1;
  }
  const reports = files.map((f) => reportFile(f, o.secrets));
  const rel = (f: string): string => path.relative(cwd, f) || path.basename(f);
  if (json) {
    o.out(JSON.stringify({ root, files: reports.map((r) => ({ ...r, file: rel(r.file) })) }, null, 2));
    return 0;
  }
  if (!reports.length) {
    o.out(`no .env files in ${root} (example, sample, template and dist files are skipped)`);
    return 0;
  }
  reports.forEach((r, i) => {
    if (i) o.out('');
    o.out(`${rel(r.file)} (${r.keys.length} keys)`);
    for (const k of r.keys) o.out(`  ${k.key}=${k.display}`);
    const notes: string[] = [];
    if (r.duplicates.length) notes.push(`duplicate keys: ${r.duplicates.map((d) => `${d.key} (lines ${d.lines.join(', ')})`).join('; ')}`);
    if (r.empty.length) notes.push(`empty values: ${r.empty.join(', ')}`);
    if (r.missingFromExample?.length) notes.push(`in .env.example but missing here: ${r.missingFromExample.join(', ')}`);
    if (r.malformed.length) notes.push(`malformed lines (not shown): ${r.malformed.join(', ')}`);
    if (notes.length) {
      o.out('  --');
      for (const n of notes) o.out(`  ${n}`);
    }
  });
  o.out('');
  o.out('Secret-looking values are masked. Full value: snowy env --reveal KEY [--file F] (asks first).');
  return 0;
}

/** Print exactly one full value. Exit 1 when the key is absent or ambiguous. */
export function revealCommand(o: Output, raw: (s: string) => void, cwd: string, key: string, file: string | undefined): number {
  const files = file ? [path.resolve(cwd, file)] : defaultEnvFiles(cwd).files;
  const found: { file: string; entry: Entry }[] = [];
  for (const f of files) {
    if (!fs.existsSync(f)) {
      o.err(`snowy: no such file: ${path.relative(cwd, f) || f}`);
      return 1;
    }
    const hits = parseDotenv(fs.readFileSync(f, 'utf8')).entries.filter((e) => e.key === key);
    if (hits.length) found.push({ file: f, entry: hits[hits.length - 1] });
  }
  if (!found.length) {
    o.err(`snowy: ${key} is not set in ${files.length ? files.map((f) => path.relative(cwd, f) || f).join(', ') : 'any .env file here'}`);
    return 1;
  }
  if (new Set(found.map((x) => x.entry.value)).size > 1) {
    o.err(`snowy: ${key} has different values in ${found.map((x) => path.relative(cwd, x.file)).join(', ')}; pick one with --file`);
    return 1;
  }
  raw(found[0].entry.value + '\n');
  return 0;
}
