import fs from 'node:fs';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { main } from '../src/cli/main.ts';
import type { MainOpts } from '../src/cli/main.ts';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const FIX = path.join(ROOT, 'test', 'fixtures');
export const SECRET = 'dummy-secret-9f2c71ab';
export const NOW = new Date('2026-12-08T12:00:00.000Z');
export const BIN = path.join(ROOT, 'bin', 'snowy');
export const ORIGINAL = fs.readFileSync(path.join(FIX, 'settings.json'), 'utf8');
export const GOLDEN = fs.readFileSync(path.join(FIX, 'settings.safety.golden.json'), 'utf8');

export function assertGolden(file: string, actual: string): void {
  if (process.env.SNOWY_UPDATE_GOLDEN === '1') {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, actual);
  }
  assert.equal(actual, fs.readFileSync(file, 'utf8'), path.relative(ROOT, file));
}

// All throwaway homes live under one folder per test process, removed on exit.
// SNOWY_TEST_TMP picks where (default: the OS temp folder); SNOWY_TEST_KEEP=1 keeps it.
const TMP_BASE = process.env.SNOWY_TEST_TMP || os.tmpdir();
fs.mkdirSync(TMP_BASE, { recursive: true });
const TMP_ROOT = fs.mkdtempSync(path.join(TMP_BASE, 'snowy-test-'));
process.on('exit', () => {
  if (process.env.SNOWY_TEST_KEEP !== '1') fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

export function tempDir(prefix = 'tmp-'): string {
  return fs.mkdtempSync(path.join(TMP_ROOT, prefix));
}

/** A throwaway home with the fixture settings.json in ~/.claude/. */
export function makeHome(opts: { settings?: string | null; leftovers?: boolean } = {}): string {
  const home = tempDir('home-');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  if (opts.settings !== null) {
    const src = opts.settings ?? ORIGINAL;
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), src, { mode: 0o640 });
    fs.chmodSync(path.join(home, '.claude', 'settings.json'), 0o640);
  }
  if (opts.leftovers) seedLeftovers(home);
  return home;
}

export function withCodex(home: string, files: Record<string, string> = {}): string {
  const dir = path.join(home, '.codex');
  fs.mkdirSync(dir, { recursive: true });
  write(dir, files);
  return home;
}

export function seedLeftovers(home: string): void {
  const mk = (rel: string, file?: string): void => {
    fs.mkdirSync(path.join(home, rel), { recursive: true });
    if (file) fs.writeFileSync(path.join(home, rel, file), 'x'.repeat(5000));
  };
  mk('Library/Application Support/ccdeck', 'deck.db');
  mk('Library/Logs/ccdeck', 'ccdeck.log');
  mk('Library/Logs/other-app', 'keep.log');
  mk('.agents-deck', 'state.json');
  mk('.claude/agent-dag/browser-watch/staging');
  fs.writeFileSync(path.join(home, '.claude/agent-dag/hook.js'), '// hook');
  mk('.npm/_npx/aaa111/node_modules/ccdeck', 'package.json');
  mk('.npm/_npx/bbb222/node_modules/ccdeck', 'package.json');
  mk('.npm/_npx/ccc333/node_modules/prettier', 'package.json');
  mk('.npm/_npx/ddd444/node_modules/ccdeck-not-it', 'package.json');
}

export function envFor(home: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    SNOWY_HOME: home,
    SNOWY_REPO_DIR: path.join(FIX, 'repo'),
    SNOWY_OVERLAY_DIR: path.join(FIX, 'overlay'),
    ...extra,
  };
}

export type RunResult = { code: number; out: string; err: string; osascriptCalls: string[][] };

/** Run the CLI in-process against a temp home. osascript is always a spy. */
export async function run(home: string, argv: string[], opts: Partial<MainOpts> & { env?: NodeJS.ProcessEnv } = {}): Promise<RunResult> {
  let out = '';
  let err = '';
  const osascriptCalls: string[][] = [];
  const code = await main(argv, {
    env: opts.env ?? envFor(home),
    stdout: (s) => (out += s),
    stderr: (s) => (err += s),
    osascript: (args) => {
      osascriptCalls.push(args);
      throw new Error('osascript must not run in tests');
    },
    now: () => NOW,
    ...opts,
  });
  return { code, out, err, osascriptCalls };
}

export const settingsPath = (home: string): string => path.join(home, '.claude', 'settings.json');
export const readSettings = (home: string): string => fs.readFileSync(settingsPath(home), 'utf8');
export const journalPath = (home: string): string => path.join(home, '.local', 'share', 'snowy', 'journal.jsonl');
export const journalLines = (home: string): string[] =>
  fs.existsSync(journalPath(home)) ? fs.readFileSync(journalPath(home), 'utf8').split('\n').filter(Boolean) : [];

/** Every path under dir (minus `skip`): type, mode, content hash, and for symlinks the raw target. */
export function snapshot(dir: string, skip: (rel: string) => boolean = () => false): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string): void => {
    for (const n of fs.readdirSync(d).sort()) {
      const p = path.join(d, n);
      const rel = path.relative(dir, p);
      if (skip(rel)) continue;
      const st = fs.lstatSync(p);
      if (st.isSymbolicLink()) out[rel] = `link ${fs.readlinkSync(p)}`;
      else if (st.isDirectory()) {
        out[rel] = `dir ${st.mode & 0o7777}`;
        walk(p);
      } else out[rel] = `file ${st.mode & 0o7777} ${crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex')}`;
    }
  };
  walk(dir);
  return out;
}

/** Write files under dir, making folders as needed. */
export function write(dir: string, files: Record<string, string | Buffer>): void {
  for (const [rel, body] of Object.entries(files)) {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, body);
  }
}

export function exists(home: string, rel: string): boolean {
  return fs.existsSync(path.join(home, rel));
}
