#!/usr/bin/env node
// The npx installer: `npx github:chesain/snowy-config [--dry-run] [--dir <folder>] [--no-install]`.
// Plain JavaScript on purpose: npx runs it from its cache under node_modules, where Node
// refuses to strip TypeScript types (ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING). snowy itself
// also needs its repo in a folder that stays (skills, plugins and ~/.local/bin/snowy link into
// it), so this clones the repo there, or updates it, and runs its `bin/snowy install`.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REPO_URL = process.env.SNOWY_REPO_URL || 'https://github.com/chesain/snowy-config.git';
const NEED = [22, 18];
// the same home snowy uses (SNOWY_HOME gives tests a throwaway one)
const home = path.resolve(process.env.SNOWY_HOME || os.homedir());
const tilde = (p) => (p === home || p.startsWith(home + path.sep) ? '~' + p.slice(home.length) : p);
const say = (s) => process.stdout.write(s + '\n');
const fail = (s, code = 1) => {
  process.stderr.write(`snowy-config: ${s}\n`);
  process.exit(code);
};

const HELP = `npx github:chesain/snowy-config [--dry-run] [--dir <folder>] [--no-install]

Clones snowy-config into a folder that stays (default ~/snowy-config; an existing install is
found through ~/.local/bin/snowy), or updates it with git pull --ff-only, then runs its
bin/snowy install. Running it again later updates and re-applies; unchanged files stay as they are.

  --dry-run      clone or update nothing; preview install when the folder already exists
  --dir <folder> where the repo lives (default ~/snowy-config)
  --no-install   only clone or update the repo
Needs Node.js 22.18 or newer and git.`;

// ---------- arguments ----------
const args = process.argv.slice(2);
const opt = { dry: false, dir: null, install: true };
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--help' || a === '-h') {
    say(HELP);
    process.exit(0);
  } else if (a === '--dry-run') opt.dry = true;
  else if (a === '--no-install') opt.install = false;
  else if (a === '--dir' && args[i + 1]) opt.dir = path.resolve(args[++i].replace(/^~(?=$|\/)/, home));
  else if (a.startsWith('--dir=')) opt.dir = path.resolve(a.slice(6).replace(/^~(?=$|\/)/, home));
  else fail(`unknown argument ${a}\n\n${HELP}`, 2);
}

// ---------- prerequisites ----------
const [maj, min] = process.versions.node.split('.').map(Number);
if (maj < NEED[0] || (maj === NEED[0] && min < NEED[1])) {
  fail(`snowy needs Node.js ${NEED.join('.')} or newer (it runs its TypeScript directly); this is ${process.versions.node}. Update Node, then run this again.`);
}
const git = (argv, opts = {}) => execFileSync('git', argv, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts }).trim();
try {
  git(['--version']);
} catch {
  fail('git is not installed. On macOS, `xcode-select --install` adds it (Apple Command Line Tools), then run this again.');
}

// ---------- which folder ----------
/** The repo an existing install uses: ~/.local/bin/snowy links to <repo>/bin/snowy. */
function installedRepo() {
  try {
    const link = path.join(home, '.local', 'bin', 'snowy');
    if (!fs.lstatSync(link).isSymbolicLink()) return null;
    const target = path.resolve(path.dirname(link), fs.readlinkSync(link));
    const dir = path.dirname(path.dirname(target));
    return path.basename(path.dirname(target)) === 'bin' && fs.existsSync(path.join(dir, '.git')) ? dir : null;
  } catch {
    return null;
  }
}
const found = opt.dir ? null : installedRepo();
const dir = opt.dir ?? found ?? path.join(home, 'snowy-config');
const isSnowyClone = (d) => fs.existsSync(path.join(d, 'bin', 'snowy')) && fs.existsSync(path.join(d, 'snowy.lock')) && fs.existsSync(path.join(d, '.git'));

// ---------- clone or update ----------
if (!fs.existsSync(dir)) {
  if (opt.dry) {
    say(`would clone ${REPO_URL} into ${tilde(dir)}, then run bin/snowy install there`);
    say(`for the full preview: npx github:chesain/snowy-config --no-install, then ${tilde(path.join(dir, 'bin', 'snowy'))} install --dry-run`);
    process.exit(0);
  }
  say(`cloning ${REPO_URL} into ${tilde(dir)}`);
  const r = spawnSync('git', ['clone', '--quiet', REPO_URL, dir], { stdio: 'inherit' });
  if (r.status !== 0) fail(`git clone failed (exit ${r.status}); nothing else was changed`);
} else if (!isSnowyClone(dir)) {
  fail(`${tilde(dir)} exists and is not a snowy-config clone; pass --dir <folder> to use another folder`);
} else {
  say(`${found ? 'found the installed repo' : 'using'} ${tilde(dir)}`);
  if (opt.dry) say('dry run: not updating it');
  else {
    const dirty = git(['-C', dir, 'status', '--porcelain', '--untracked-files=no']);
    if (dirty) say(`it has uncommitted changes; not updating it (commit or stash them, then run this again to update)`);
    else {
      const r = spawnSync('git', ['-C', dir, 'pull', '--ff-only', '--quiet'], { stdio: 'inherit' });
      if (r.status !== 0) fail(`git pull --ff-only failed in ${tilde(dir)} (exit ${r.status}); install did not run`);
      say(`updated to ${git(['-C', dir, 'log', '-1', '--format=%h %s'])}`);
    }
  }
}

if (!opt.install) {
  say(`repo ready in ${tilde(dir)}; run ${tilde(path.join(dir, 'bin', 'snowy'))} install when you want`);
  process.exit(0);
}

// ---------- install, from the folder that stays ----------
say(`running ${tilde(path.join(dir, 'bin', 'snowy'))} install${opt.dry ? ' --dry-run' : ''}`);
const env = { ...process.env };
delete env.SNOWY_REPO_DIR; // the launcher finds its own repo
const r = spawnSync(path.join(dir, 'bin', 'snowy'), ['install', ...(opt.dry ? ['--dry-run'] : [])], { stdio: 'inherit', env });
if (r.error) fail(`could not run bin/snowy: ${r.error.message}`);
if (r.status === 0 && !opt.dry) {
  say('');
  say('snowy is installed. Once:');
  say('- if `snowy doctor` says ~/.local/bin is not on your PATH, add it;');
  say('- in Codex (and `codexp`), run /hooks and trust the snowy-hook entries;');
  say('- in Claude, run /reload-plugins or start a new session for /snowy:*.');
}
process.exit(r.status ?? 1);
