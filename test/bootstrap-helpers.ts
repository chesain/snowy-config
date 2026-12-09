// Slice 12c, `snowy install` on a clean Mac: a fresh copy of this repo (the files a clone has)
// and throwaway homes shaped like a new Mac. Every outside program is either absent (it throws
// ENOENT, as a missing binary does) or a fake that behaves like the installed version.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { ROOT, tempDir, write } from './helpers.ts';
import type { MainOpts } from '../src/cli/main.ts';

/**
 * The files a clone of this repo has once the work tree is committed: tracked files plus untracked
 * ones that no .gitignore excludes (so no local/, node_modules/, build/ or vscode/dist/), read
 * with `git ls-files` (read-only, no global or system git config). For a clean tree this is
 * exactly what `git archive HEAD` holds; unlike it, it also covers changes not committed yet.
 * Null when ROOT is not a git checkout.
 */
export function cloneFiles(): string[] | null {
  try {
    const out = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
      cwd: ROOT,
      encoding: 'utf8',
      env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 64 * 1024 * 1024,
    });
    return out.split('\0').filter(Boolean);
  } catch {
    return null;
  }
}

/** Copy those files (permission bits and symlinks kept, no .git) into a new temp folder. */
export function freshClone(files: string[]): string {
  const dir = tempDir('clone-');
  for (const f of files) {
    const src = path.join(ROOT, f);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(src);
    } catch {
      continue; // deleted in the work tree: the next commit won't have it either
    }
    const dst = path.join(dir, f);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    if (st.isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(src), dst);
    else {
      fs.copyFileSync(src, dst);
      fs.chmodSync(dst, st.mode & 0o777);
    }
  }
  return dir;
}

/** The clone's own CLI, so its repo folder, launcher and build/ are the clone's. */
export async function cloneMain(clone: string): Promise<(argv: string[], opts: MainOpts) => Promise<number>> {
  return (await import(pathToFileURL(path.join(clone, 'src', 'cli', 'main.ts')).href)).main;
}

export type Kind = 'bare' | 'fresh' | 'full';

/**
 * - bare: an empty home; neither agent has run.
 * - fresh: what first runs of Claude Code 2.1.341 and Codex 0.175.0 leave, and no herdr, VS Code or cc.
 *   Claude Code: the native installer's ~/.local/bin/claude link into ~/.local/share/claude/versions/
 *   (code.claude.com/docs/en/setup); ~/.claude.json, written when a session starts
 *   (code.claude.com/docs/en/claude-directory); ~/.claude/ with its session data; no
 *   ~/.claude/settings.json, which is written only when a setting is saved (code.claude.com/docs/en/settings).
 *   Codex (openai/codex at rust-v0.175.0): CODEX_HOME and its tmp/arg0-<os> folder, mode 0700
 *   (codex-rs/arg0/src/lib.rs), installation_id (codex-rs/runtime-agent-instance/src/installation_id.rs),
 *   and the [projects."<dir>"] trust entry the trust prompt writes to config.toml.
 * - full: the same plus herdr after its onboarding, which writes `onboarding = false` to
 *   ~/.config/herdr/config.toml (herdr.dev/tui/docs/configuration/), and cc.
 * Every value is invented.
 */
export function cleanHome(kind: Kind): string {
  const home = tempDir(`home-${kind}-`);
  if (kind === 'bare') return home;
  firstRuns(home);
  if (kind === 'full') write(home, { '.config/herdr/config.toml': 'onboarding = false\n' });
  return home;
}

/** What first runs of Claude Code and Codex add to a home (see cleanHome). */
export function firstRuns(home: string): void {
  write(home, {
    '.claude.json': '{\n  "numStartups": 1\n}\n',
    '.local/share/claude/versions/2.1.341': '#!/bin/sh\n',
    '.codex/installation_id': '00000000-0000-4000-8000-000000000000',
    '.codex/config.toml': '[projects."/Users/dev/code/demo"]\ntrust_level = "trusted"\n',
  });
  fs.chmodSync(path.join(home, '.local/share/claude/versions/2.1.341'), 0o755);
  fs.mkdirSync(path.join(home, '.claude', 'projects'), { recursive: true });
  fs.mkdirSync(path.join(home, '.local', 'bin'), { recursive: true });
  fs.symlinkSync('../share/claude/versions/2.1.341', path.join(home, '.local', 'bin', 'claude'));
  const arg0 = path.join(home, '.codex', 'tmp', 'arg0-macos');
  fs.mkdirSync(arg0, { recursive: true });
  fs.chmodSync(arg0, 0o700);
}

/** A program that is not installed: every call is recorded, then fails as spawn does. */
export function absent(name: string, calls: string[][]): (args: string[]) => never {
  return (args) => {
    calls.push([name, ...args]);
    throw Object.assign(new Error(`spawn ${name} ENOENT`), { code: 'ENOENT' });
  };
}

/**
 * herdr 0.9.5 as snowy's install uses it. `--skill` prints the skill content/skills/herdr vendors
 * (byte-identical to `herdr --skill` 0.9.5); `plugin link` registers the plugin in plugins.json and
 * creates its config and state folders, and `plugin unlink` only unregisters it, leaving files alone
 * (herdrdev/herdr v0.9.5, docs/next/website/src/content/docs/plugins.mdx).
 */
export function fakeHerdr(home: string, clone: string, calls: string[][]): (args: string[]) => string {
  const reg = path.join(home, '.config', 'herdr', 'plugins.json');
  return (args) => {
    calls.push(['herdr', ...args]);
    if (args[0] === '--version') return 'herdr 0.9.5\n';
    if (args[0] === '--skill') return fs.readFileSync(path.join(clone, 'content', 'skills', 'herdr', 'SKILL.md'), 'utf8');
    if (args[0] === 'plugin' && args[1] === 'link') {
      const list = fs.existsSync(reg) ? JSON.parse(fs.readFileSync(reg, 'utf8')) : [];
      const id = /^id\s*=\s*"([^"]+)"/m.exec(fs.readFileSync(path.join(args[2], 'herdr-plugin.toml'), 'utf8'))![1];
      list.push({ plugin_id: id, name: id, version: '0.1.0', enabled: true, source: { kind: 'local' }, plugin_root: args[2], manifest_path: path.join(args[2], 'herdr-plugin.toml') });
      fs.mkdirSync(path.dirname(reg), { recursive: true });
      fs.writeFileSync(reg, JSON.stringify(list, null, 2) + '\n');
      fs.mkdirSync(path.join(home, '.config', 'herdr', 'plugins', 'config', id), { recursive: true });
      fs.mkdirSync(path.join(home, '.local', 'state', 'herdr', 'plugins', id), { recursive: true });
      return `linked ${id}\n`;
    }
    if (args[0] === 'plugin' && args[1] === 'unlink') {
      const list = JSON.parse(fs.readFileSync(reg, 'utf8'));
      fs.writeFileSync(reg, JSON.stringify(list.filter((x: any) => x.plugin_id !== args[2]), null, 2) + '\n');
      return `unlinked ${args[2]}\n`;
    }
    if (args[0] === 'server' && args[1] === 'reload-config') return 'reloaded\n';
    throw Object.assign(new Error(`fake herdr: unexpected \`herdr ${args.join(' ')}\``), { stderr: 'unexpected' });
  };
}

/** true when an executable `name` is on PATH */
export function onPath(name: string): boolean {
  return (process.env.PATH ?? '').split(':').some((d) => {
    try {
      fs.accessSync(path.join(d, name), fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

/** Every value under a key named errors / lastError / warnings / paneError that isn't empty, 0, false or null. */
export function jsonProblems(v: unknown, at = ''): string[] {
  if (!v || typeof v !== 'object') return [];
  const out: string[] = [];
  for (const [k, x] of Object.entries(v)) {
    const empty = x === null || x === 0 || x === false || (Array.isArray(x) && !x.length);
    if (/^(errors?|lastError|warnings|paneError)$/.test(k) && !empty) out.push(`${at}.${k} = ${JSON.stringify(x)}`);
    out.push(...jsonProblems(x, `${at}.${k}`));
  }
  return out;
}
