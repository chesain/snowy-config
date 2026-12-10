// A throwaway home shaped like the real one for Slice 10: settings.json with work marketplaces,
// plugins, auto-mode rules, env vars (two with secret-looking values) and a permission rule,
// next to personal and core entries; a server-managed settings cache; a claude.ai org-synced
// plugin manifest; a Codex config and ~/.claude.json with work-looking names. Every name is
// invented ("acme"). The overlay is a copy of the sample one, so tests may change it.
import fs from 'node:fs';
import path from 'node:path';
import { FIX, ROOT, envFor, makeHome, run, tempDir } from './helpers.ts';
import type { RunResult } from './helpers.ts';
import type { MainOpts } from '../src/cli/main.ts';

export const S10 = path.join(FIX, 'overlay-capture');
export const SETTINGS = fs.readFileSync(path.join(S10, 'settings.json'), 'utf8');
export const GOLDEN_OVERLAY = path.join(ROOT, 'test', 'golden', 'overlay', 'overlay-settings.json');
/** Secret-looking values in the fixture: neither may ever reach the overlay, output or the journal. */
export const MARKERS = ['Zq8vR2mX9kL4pT7wY1nB6cD3fG5hJ0sAqW', 'marker-token-5be1c0de', 'mcp-env-marker-77aa21'];

const put = (file: string, text: string): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};

export function makeOverlay(): string {
  const dir = tempDir('overlay10-');
  fs.cpSync(path.join(S10, 'overlay'), dir, { recursive: true });
  return dir;
}

export function makeSlice10Home(opts: { settings?: string; home?: string } = {}): string {
  const home = opts.home ?? makeHome({ settings: null });
  put(path.join(home, '.claude', 'settings.json'), opts.settings ?? SETTINGS);
  fs.chmodSync(path.join(home, '.claude', 'settings.json'), 0o600);
  fs.copyFileSync(path.join(S10, 'remote-settings.json'), path.join(home, '.claude', 'remote-settings.json'));
  put(path.join(home, '.claude', 'plugins', 'synced', 'org1_acct1', 'manifest.json'), fs.readFileSync(path.join(S10, 'manifest.json'), 'utf8'));
  if (!fs.existsSync(path.join(home, '.codex', 'config.toml'))) put(path.join(home, '.codex', 'config.toml'), 'model = "gpt-test"\n');
  fs.appendFileSync(path.join(home, '.codex', 'config.toml'), '\n[marketplaces.acme-codex]\nsource_type = "git"\nsource = "https://example.invalid/acme-codex.git"\n');
  put(path.join(home, '.claude.json'), JSON.stringify({ numStartups: 3, projects: { '/Users/someone/code/acme-app': { mcpServers: { 'acme-warehouse': { type: 'stdio', command: 'uv', env: { WAREHOUSE_TOKEN: MARKERS[2] } } } } } }, null, 2));
  return home;
}

export const env10 = (home: string, overlay: string): NodeJS.ProcessEnv => envFor(home, { SNOWY_REPO_DIR: ROOT, SNOWY_OVERLAY_DIR: overlay });

export const run10 = (home: string, overlay: string, argv: string[], opts: Partial<MainOpts> = {}): Promise<RunResult> => run(home, argv, { env: env10(home, overlay), herdr: null, ...opts });

export const settingsOf = (home: string): string => fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8');
export const overlayFile = (overlay: string): string => path.join(overlay, 'claude', 'settings.json');
