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
  journalFile: string;
  backupsDir: string;
  ownedFile: string;
  claudeDir: string;
  claudeSettings: string;
  claudeMd: string;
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
  /** Codex's home ($CODEX_HOME, default ~/.codex), its config.toml and its custom agents folder */
  codexDir: string;
  codexConfig: string;
  codexAgentsDir: string;
  /** Claude Code's record of the marketplaces it has fetched (read-only) */
  knownMarketplaces: string;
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
  const dataDir = path.join(dataHome, 'snowy');
  const claudeDir = path.join(home, '.claude');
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
    journalFile: path.join(dataDir, 'journal.jsonl'),
    backupsDir: path.join(dataDir, 'backups'),
    ownedFile: path.join(dataDir, 'owned.json'),
    claudeDir,
    claudeSettings: path.join(claudeDir, 'settings.json'),
    claudeMd: path.join(claudeDir, 'CLAUDE.md'),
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
    codexDir,
    codexConfig: path.join(codexDir, 'config.toml'),
    codexAgentsDir: path.join(codexDir, 'agents'),
    knownMarketplaces: path.join(claudeDir, 'plugins', 'known_marketplaces.json'),
  };
}

/** Display form: the snowy home folder is shown as `~`, other files in the repo relative to it. */
export function tilde(p: string, paths: Paths): string {
  if (p === paths.home) return '~';
  if (p.startsWith(paths.home + path.sep)) return '~' + p.slice(paths.home.length);
  if (p.startsWith(paths.repoDir + path.sep)) return path.relative(paths.repoDir, p);
  return p;
}
