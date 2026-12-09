// Slice 8c fixtures: a herdr config.toml with an invented herdr-radar sidebar block (made-up
// workspace names and colours), an invented overlay, a fake herdr socket caller and a home with
// herdr-radar "installed and running" (registry entry, pid file; liveness is injected).
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, envFor, makeHome, tempDir } from './helpers.ts';
import { HERDR_CONFIG } from './tree-helpers.ts';
import type { HerdrCaller, HerdrReply } from '../src/consumers/herdr-tokens.ts';

const C = (token: string, fg: string, bold = false, extra = ''): string => `{ token = "${token}", fg = "${fg}", bold = ${bold}, dim = false${extra} }`;
const WS = (fg: string): string => `, rules = [{ contains = "alpha project", ignore_case = true, fg = "${fg}" }]`;
const rows = (working: string): string =>
  `[[${C('$group_parent', '#101010', true, WS('#20A020'))}], [${C('$group', '#111111', true, WS('#20A020'))}, ${C('$group_stale', '#121212', true)}], [${C('$split_mark', '#131313')}, ${C('$logo', '#141414', false, ', rules = [{ contains = "\\ue1a0", fg = "#D0A070" }]')}, ${C('$logo_working', '#141414')}, ${C('$logo_stale', '#151515')}, ${C('$title_working', working, true)}, ${C('$title_done', '#171717')}, ${C('$title_blocked', '#181818', true)}, ${C('$title_idle', '#191919')}], ["$gap"]]`;

export const RADAR_SIDEBAR = `# >>> herdr-radar sidebar block
[ui.sidebar.agents]
# logo glyphs: font
rows = ${rows('#161616')}

[ui.sidebar.agents.rows_by_agent]
claude = ${rows('#1A1A1A')}
gemini = ${rows('#1E1E1E')}

[ui.sidebar.spaces]
row_gap = 0
rows = [
  [
    ${C('$space_blocked', '#1B1B1B', true)},
    ${C('$space_label', '#1C1C1C', false, ', rules = [{ contains = "beta-lab", ignore_case = true, fg = "#2020A0" }]')}
  ],
  [
    ${C('$space_logo_claude', '#1D1D1D')},
    "git_status",
    "branch"
  ]
]
# <<< herdr-radar sidebar block
`;

/** tree-helpers' HERDR_CONFIG with its sidebar block replaced by the fuller one above. */
export const SIDEBAR_CONFIG = HERDR_CONFIG.replace(/# >>> herdr-radar sidebar block[\s\S]*?# <<< herdr-radar sidebar block\n/, RADAR_SIDEBAR);

export const OVERLAY = `# invented workspace colour rules
"$group_parent" = [{ contains = "alpha project", ignore_case = true, fg = "#20A020" }]
"$group" = [{ contains = "alpha project", ignore_case = true, fg = "#20A020" }, { contains = "gamma", fg = "#A02020" }]
"$space_label" = [{ contains = "beta-lab", ignore_case = true, fg = "#2020A0" }]
`;

export const LAYOUT_FILE = path.join(ROOT, 'content', 'herdr', 'sidebar.toml');
export const RADAR_PID = 4242;

export type SideHome = { home: string; env: NodeJS.ProcessEnv; conf: string; overlay: string; flag: string };

/** A throwaway home: herdr's config.toml, herdr-radar registered with a pid file, a repo with content/herdr, an overlay. */
export function sideHome(opts: { conf?: string; overlay?: string | null; radar?: boolean } = {}): SideHome {
  const home = makeHome();
  const repo = tempDir('repo-');
  fs.mkdirSync(path.join(repo, 'content'), { recursive: true });
  fs.symlinkSync(path.join(ROOT, 'content', 'herdr'), path.join(repo, 'content', 'herdr'));
  const ov = tempDir('overlay-');
  if (opts.overlay !== null) {
    fs.mkdirSync(path.join(ov, 'herdr'), { recursive: true });
    fs.writeFileSync(path.join(ov, 'herdr', 'sidebar-rules.toml'), opts.overlay ?? OVERLAY);
  }
  const hd = path.join(home, '.config', 'herdr');
  fs.mkdirSync(hd, { recursive: true });
  const conf = path.join(hd, 'config.toml');
  fs.writeFileSync(conf, opts.conf ?? SIDEBAR_CONFIG);
  fs.writeFileSync(path.join(hd, 'plugins.json'), JSON.stringify(opts.radar === false ? [] : [{ plugin_id: 'hhdebb.herdr-radar', enabled: true }]) + '\n');
  const st = path.join(home, '.local', 'state', 'herdr', 'plugins', 'hhdebb.herdr-radar');
  fs.mkdirSync(st, { recursive: true });
  fs.writeFileSync(path.join(st, 'animator.pid'), String(RADAR_PID));
  return { home, env: envFor(home, { SNOWY_REPO_DIR: repo, SNOWY_OVERLAY_DIR: ov }), conf, overlay: path.join(ov, 'herdr', 'sidebar-rules.toml'), flag: path.join(st, 'agent-view.on') };
}

export type FakeCaller = HerdrCaller & { calls: [string, any][] };

/** herdr's socket: server.reload_config answers each status in turn (then applied); pane.list answers `panes`; agent.view.set and .clear answer ok. */
export function fakeCaller(reloads: ('applied' | 'partial' | 'failed' | 'no answer')[] = [], panes: any[] = []): FakeCaller {
  const calls: [string, any][] = [];
  return {
    calls,
    call: async (method, params): Promise<HerdrReply> => {
      calls.push([method, params]);
      if (method === 'server.reload_config') {
        const st = reloads.shift() ?? 'applied';
        if (st === 'no answer') return { ok: false, error: 'no reply' };
        return { ok: true, result: { type: 'config_reload', status: st, diagnostics: st === 'applied' ? [] : ['ui.sidebar.agents: invalid cell'] } };
      }
      if (method === 'pane.list') return { ok: true, result: { type: 'pane_list', panes } };
      if (method === 'agent.view.set') return { ok: true, result: { type: 'agent_view', active: true, source: params.source, label: params.label ?? null } };
      if (method === 'agent.view.clear') return { ok: true, result: { type: 'agent_view', active: false, source: null, label: null } };
      return { ok: false, error: `fake herdr: unexpected ${method}` };
    },
  };
}

/** Options for run(): the fake caller, a passing `herdr config check`, herdr-radar's pid alive. */
export const sideOpts = (caller: FakeCaller, check: (t: string) => { ok: boolean; out: string } = () => ({ ok: true, out: 'config: ok' })) => ({
  herdrCaller: caller,
  sidebar: { check, alive: (pid: number) => pid === RADAR_PID },
});
