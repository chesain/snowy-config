// Every path snowy touches derives from SNOWY_HOME (default: the real home folder)
// and the XDG variables. When SNOWY_HOME points somewhere other than the real home
// (tests, trial runs), XDG variables that point outside SNOWY_HOME are ignored, so a
// sandboxed run can never write into the real data folders.
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

export type Paths = {
  home: string;
  realHome: string;
  /** true when SNOWY_HOME is the user's real home folder */
  isRealHome: boolean;
  configDir: string;
  dataDir: string;
  stateDir: string;
  /** $XDG_CACHE_HOME/snowy: KEV feed and OSV results for `snowy scan deps` */
  cacheDir: string;
  journalFile: string;
  backupsDir: string;
  ownedFile: string;
  claudeDir: string;
  claudeSettings: string;
  claudeMd: string;
  /** Claude's global config file (~/.claude.json; inside $CLAUDE_CONFIG_DIR when that is set) */
  claudeJson: string;
  claudeProjects: string;
  /** ~/.local/bin/snowy, and the launcher it should point to */
  linkPath: string;
  linkTarget: string;
  managedSettings: string;
  trashDir: string;
  repoDir: string;
  overlayDir: string;
  /** ~/.claude/skills (personal skills, mostly symlinks into ~/.agents/skills) */
  claudeSkills: string;
  /** ~/.agents/skills and the skills CLI's lock file ~/.agents/.skill-lock.json */
  agentsSkills: string;
  skillLock: string;
  /** Claude Code's record of installed plugin versions (read-only) */
  installedPlugins: string;
  /** herdr's plugin registry, written by `herdr plugin link|unlink` */
  herdrPlugins: string;
  herdrPluginConfigDir: string;
  /** Postman bootstrap leftovers in the home folder */
  postmanLeftovers: string[];
  /** Codex's home ($CODEX_HOME, default ~/.codex), its config.toml, hooks.json and custom agents folder */
  codexDir: string;
  codexConfig: string;
  codexHooks: string;
  codexAgentsDir: string;
  /** Claude Code's record of the marketplaces it has fetched (read-only) */
  knownMarketplaces: string;
  /** Slice 4 (event pipeline): daemon socket, port and pid files */
  runtimeDir: string;
  /** ~/.local/bin/snowy-hook, the hook client */
  hookBinPath: string;
  /** gitignored folder in the code repo where the C client is built */
  buildDir: string;
  /** $XDG_CONFIG_HOME/snowy/pipeline.json (port, consumer switches) */
  pipelineConfig: string;
  /** Slice 11: the personal Codex home (~/.codex-personal) and its launcher ~/.local/bin/codexp */
  codexPersonalDir: string;
  codexpPath: string;
};

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO_DIR = path.resolve(here, '..', '..');

/** realpath of the deepest existing ancestor, plus the rest (so /var and /private/var compare equal). */
function canon(p: string): string {
  const abs = path.resolve(p);
  let head = abs;
  const tail: string[] = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync(head), ...tail);
    } catch {
      const up = path.dirname(head);
      if (up === head) return abs;
      tail.unshift(path.basename(head));
      head = up;
    }
  }
}

function inside(child: string, parent: string): boolean {
  const rel = path.relative(canon(parent), canon(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function resolvePaths(env: NodeJS.ProcessEnv = process.env): Paths {
  const realHome = os.homedir();
  const home = path.resolve(env.SNOWY_HOME || realHome);
  const isRealHome = canon(home) === canon(realHome);
  const xdg = (name: string, fallback: string): string => {
    const v = env[name];
    if (!v || !path.isAbsolute(v)) return fallback;
    if (!isRealHome && !inside(v, home)) return fallback;
    return v;
  };
  const configHome = xdg('XDG_CONFIG_HOME', path.join(home, '.config'));
  const dataHome = xdg('XDG_DATA_HOME', path.join(home, '.local', 'share'));
  const stateHome = xdg('XDG_STATE_HOME', path.join(home, '.local', 'state'));
  // Runtime: SNOWY_RUNTIME_DIR, else $XDG_RUNTIME_DIR/snowy, else $TMPDIR/snowy-$UID (the hook
  // client resolves it the same way). A trial home never falls back to the real one; it uses
  // SNOWY_RUNTIME_DIR wherever it points (tests need short socket paths), else a folder inside it.
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  const tmp = env.TMPDIR && path.isAbsolute(env.TMPDIR) ? env.TMPDIR : os.tmpdir();
  const runtimeDir =
    env.SNOWY_RUNTIME_DIR && path.isAbsolute(env.SNOWY_RUNTIME_DIR)
      ? path.resolve(env.SNOWY_RUNTIME_DIR)
      : env.XDG_RUNTIME_DIR && path.isAbsolute(env.XDG_RUNTIME_DIR) && (isRealHome || inside(env.XDG_RUNTIME_DIR, home))
        ? path.join(env.XDG_RUNTIME_DIR, 'snowy')
        : isRealHome
          ? path.join(tmp, `snowy-${uid}`)
          : path.join(home, '.local', 'run', 'snowy');
  const cacheHome = xdg('XDG_CACHE_HOME', path.join(home, '.cache'));
  const dataDir = path.join(dataHome, 'snowy');
  // CLAUDE_CONFIG_DIR moves Claude's whole config folder, as CODEX_HOME does Codex's.
  const claudeDir = xdg('CLAUDE_CONFIG_DIR', path.join(home, '.claude'));
  // The managed policy file is a system path. In a sandboxed home it is looked up
  // under SNOWY_HOME instead, so tests are deterministic.
  const sysRoot = isRealHome ? '/' : home;
  const repoDir = path.resolve(env.SNOWY_REPO_DIR || REPO_DIR);
  const codexDir = xdg('CODEX_HOME', path.join(home, '.codex'));
  return {
    home,
    realHome,
    isRealHome,
    configDir: path.join(configHome, 'snowy'),
    dataDir,
    stateDir: path.join(stateHome, 'snowy'),
    cacheDir: path.join(cacheHome, 'snowy'),
    journalFile: path.join(dataDir, 'journal.jsonl'),
    backupsDir: path.join(dataDir, 'backups'),
    ownedFile: path.join(dataDir, 'owned.json'),
    claudeDir,
    claudeSettings: path.join(claudeDir, 'settings.json'),
    claudeMd: path.join(claudeDir, 'CLAUDE.md'),
    // With CLAUDE_CONFIG_DIR, .claude.json is read inside that folder only, so a moved home
    // never reads the default home's file.
    claudeJson: claudeDir === path.join(home, '.claude') ? path.join(home, '.claude.json') : path.join(claudeDir, '.claude.json'),
    linkPath: path.join(home, '.local', 'bin', 'snowy'),
    linkTarget: path.join(REPO_DIR, 'bin', 'snowy'),
    claudeProjects: path.join(claudeDir, 'projects'),
    managedSettings: path.join(sysRoot, 'Library', 'Application Support', 'ClaudeCode', 'managed-settings.json'),
    trashDir: path.join(home, '.Trash'),
    repoDir,
    overlayDir: path.resolve(env.SNOWY_OVERLAY_DIR || path.join(repoDir, 'local', 'overlay')),
    claudeSkills: path.join(claudeDir, 'skills'),
    agentsSkills: path.join(home, '.agents', 'skills'),
    skillLock: path.join(home, '.agents', '.skill-lock.json'),
    installedPlugins: path.join(claudeDir, 'plugins', 'installed_plugins.json'),
    herdrPlugins: path.join(home, '.config', 'herdr', 'plugins.json'),
    herdrPluginConfigDir: path.join(home, '.config', 'herdr', 'plugins', 'config'),
    postmanLeftovers: [path.join(home, 'AGENTS.md'), path.join(home, 'postman')],
    ...codexPaths(codexDir),
    knownMarketplaces: path.join(claudeDir, 'plugins', 'known_marketplaces.json'),
    runtimeDir,
    hookBinPath: path.join(home, '.local', 'bin', 'snowy-hook'),
    buildDir: path.join(REPO_DIR, 'build'),
    pipelineConfig: path.join(configHome, 'snowy', 'pipeline.json'),
    codexPersonalDir: path.join(home, '.codex-personal'),
    codexpPath: path.join(home, '.local', 'bin', 'codexp'),
  };
}

/** A Codex home's own paths: resolvePaths uses it for $CODEX_HOME, withCodexHome for the others. */
function codexPaths(dir: string): Pick<Paths, 'codexDir' | 'codexConfig' | 'codexHooks' | 'codexAgentsDir'> {
  return { codexDir: dir, codexConfig: path.join(dir, 'config.toml'), codexHooks: path.join(dir, 'hooks.json'), codexAgentsDir: path.join(dir, 'agents') };
}

/** The paths `CODEX_HOME=<dir> snowy …` would see: how a Codex piece covers another Codex home. */
export function withCodexHome(paths: Paths, dir: string): Paths {
  return { ...paths, ...codexPaths(dir) };
}

/** The Codex homes besides $CODEX_HOME that snowy also covers: ~/.codex-personal, when it exists. */
export function otherCodexHomes(paths: Paths): string[] {
  const p = paths.codexPersonalDir;
  return path.resolve(p) !== path.resolve(paths.codexDir) && fs.existsSync(p) ? [p] : [];
}

/** Display form: the snowy home folder is shown as `~`, other files in the repo relative to it. */
export function tilde(p: string, paths: Paths): string {
  if (p === paths.home) return '~';
  if (p.startsWith(paths.home + path.sep)) return '~' + p.slice(paths.home.length);
  if (p.startsWith(paths.repoDir + path.sep)) return path.relative(paths.repoDir, p);
  return p;
}

const VSCODE_CLI = path.join('Visual Studio Code.app', 'Contents', 'Resources', 'app', 'bin', 'code');

/** VS Code's `code`: plain `code` when it is on PATH, else the copy inside VS Code.app (when VS Code's
 *  "Install 'code' command in PATH" was never run), else plain `code` (which then fails with ENOENT). */
export function codeBinary(home: string, envPath = process.env.PATH ?? '', exists: (p: string) => boolean = fs.existsSync): string {
  if (envPath.split(path.delimiter).some((dir) => dir && exists(path.join(dir, 'code')))) return 'code';
  for (const apps of ['/Applications', path.join(home, 'Applications')]) if (exists(path.join(apps, VSCODE_CLI))) return path.join(apps, VSCODE_CLI);
  return 'code';
}
