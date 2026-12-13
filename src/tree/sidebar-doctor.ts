// The sidebar part of `snowy doctor` (Slice 8c): who declares herdr's sidebar tables, herdr-radar
// and its daemon, the last reload status, snowy's tokens on each live agent pane (herdr's
// `pane.list`, PaneInfo.tokens), the tree's agent marks, and a warning when herdr-radar's tokens are
// missing on live panes (an update may have renamed them: `off`, let it rewrite its block, `on`).
// With logos (herdr-radar's variant = "font"): herdr's font is in ~/Library/Fonts, and iTerm2's
// default profile uses it (Ghostty finds it on its own; in iTerm2, macOS's fallback draws an empty box).
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { Paths } from '../core/paths.ts';
import { readTextOrNull } from '../core/jsonfile.ts';
import { tilde } from '../core/paths.ts';
import { findBlock } from '../plugin/toml.ts';
import type { HerdrCaller } from '../consumers/herdr-tokens.ts';
import { treeMarks } from './marks.ts';
import { herdrConfigPath } from '../notify/config.ts';
import type { Owner, RadarState } from './sidebar.ts';
import { SNOWY_BLOCK, callerFor, radarState, sidebarOwner, sidebarStateFile } from './sidebar.ts';
import { isTable, parseToml, toTable } from './sidetoml.ts';
import { radarOrder, treeLayoutOn } from './sideview.ts';
import type { RadarOrder } from './sideview.ts';

const SNOWY_TOKENS = ['snowy_kind', 'snowy_busy', 'snowy_unrev'];

export type PaneTokens = { pane: string; agent: string; snowy: string[]; missing: boolean };

/** iTerm2's default profile fonts ("<PostScript name> <size>"); null when iTerm2 is not installed or has no profile yet. */
export type ItermFonts = { normal: string; nonAscii: string | null };
export type ItermReader = () => ItermFonts | null;

function realItermReader(paths: Paths): ItermReader | null {
  if (!paths.isRealHome) return null;
  const file = path.join(paths.home, 'Library', 'Preferences', 'com.googlecode.iterm2.plist');
  const get = (key: string): string | null => {
    try {
      return execFileSync('plutil', ['-extract', key, 'raw', '-o', '-', file], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim();
    } catch {
      return null;
    }
  };
  return () => {
    if (!fs.existsSync('/Applications/iTerm.app')) return null;
    const want = get('Default Bookmark Guid');
    for (let i = 0; ; i++) {
      const guid = get(`New Bookmarks.${i}.Guid`);
      if (guid === null) return null;
      if (want !== null && guid !== want) continue;
      return { normal: get(`New Bookmarks.${i}.Normal Font`) ?? '', nonAscii: get(`New Bookmarks.${i}.Use Non-ASCII Font`) === 'true' ? get(`New Bookmarks.${i}.Non Ascii Font`) : null };
    }
  };
}

/** herdr's font files in ~/Library/Fonts, and iTerm2's default profile fonts (null: no iTerm2, or not asked) */
type LogoFont = { files: string[]; iterm: ItermFonts | null };

function logoFont(paths: Paths, iterm: ItermReader | null, warnings: string[]): LogoFont {
  let files: string[] = [];
  try {
    files = fs.readdirSync(path.join(paths.home, 'Library', 'Fonts')).filter((f) => /^(HerdrAgentIcons|JetBrainsMonoHerdr)/.test(f));
  } catch {
    /* no fonts folder */
  }
  const boxes = "herdr's Claude and Codex logos show as empty boxes";
  if (!files.length) warnings.push(`herdr-radar draws logos with its font, but no herdr font is in ~/Library/Fonts: ${boxes} (reinstall herdr-radar, or set its variant to "text")`);
  const fonts = iterm?.() ?? null;
  if (fonts && ![fonts.normal, fonts.nonAscii].some((f) => f && /herdr/i.test(f)))
    warnings.push(`iTerm2's default profile font is ${fonts.normal || 'unset'}: ${boxes} there; set Settings → Profiles → Text → Font to JetBrains Mono Herdr (Ghostty needs nothing)`);
  return { files, iterm: fonts };
}

export type SidebarStatus = {
  file: string;
  exists: boolean;
  owner: Owner;
  radar: RadarState;
  marks: { kind: 'logos' | 'glyphs'; why: string };
  /** only when herdr-radar draws logos */
  logoFont: LogoFont | null;
  reload: { at: string; action: string; status: string; diagnostics: string[] } | null;
  /** Slice 8d: snowy's tree layout in herdr's config, and herdr-radar's own order (its flag file) */
  order: { tree: boolean; radar: RadarOrder };
  /** live agent panes; null when herdr was not asked (trial home) or did not answer */
  panes: PaneTokens[] | null;
  paneError: string | null;
  warnings: string[];
};

/** The tokens on snowy's title rows other than snowy's own: what herdr-radar must keep publishing. */
function radarTitleTokens(text: string): string[] {
  const b = findBlock(text, SNOWY_BLOCK);
  if (b.state !== 'present') return [];
  try {
    const t: any = toTable(parseToml(b.text));
    const rows: any[] = t.ui?.sidebar?.agents?.rows ?? [];
    const row = rows.find((r) => Array.isArray(r) && r.some((c: any) => isTable(c) && String(c.token).startsWith('$snowy_')));
    return (row ?? []).map((c: any) => String(typeof c === 'string' ? c : c.token)).filter((x: string) => x.startsWith('$') && !x.startsWith('$snowy_')).map((x: string) => x.slice(1));
  } catch {
    return [];
  }
}

export async function sidebarStatus(paths: Paths, opts: { herdrCaller?: HerdrCaller | null; env?: NodeJS.ProcessEnv; alive?: (pid: number) => boolean; iterm?: ItermReader | null } = {}): Promise<SidebarStatus> {
  const file = herdrConfigPath(paths);
  const text = readTextOrNull(file);
  const owner = sidebarOwner(text);
  const radar = radarState(paths, opts.alive);
  const m = treeMarks(paths);
  let reload: SidebarStatus['reload'] = null;
  try {
    const r = JSON.parse(fs.readFileSync(sidebarStateFile(paths), 'utf8'));
    if (r?.v === 1) reload = { at: String(r.at), action: String(r.action), status: String(r.status), diagnostics: Array.isArray(r.diagnostics) ? r.diagnostics.map(String) : [] };
  } catch {
    /* none yet */
  }
  let panes: PaneTokens[] | null = null;
  let paneError: string | null = null;
  const caller = callerFor({ paths, herdrCaller: opts.herdrCaller, env: opts.env });
  if (caller) {
    try {
      const r = await caller.call('pane.list', {});
      if (!r.ok || !Array.isArray(r.result?.panes)) paneError = r.error ?? 'no pane list';
      else {
        const want = text && owner === 'snowy' ? radarTitleTokens(text) : [];
        panes = r.result.panes
          .filter((p: any) => typeof p?.pane_id === 'string' && typeof p.agent === 'string' && p.agent)
          .map((p: any) => {
            const tok = isTable(p.tokens) ? (p.tokens as Record<string, unknown>) : {};
            return { pane: p.pane_id, agent: p.agent, snowy: SNOWY_TOKENS.map((n) => tok[n]).filter((v): v is string => typeof v === 'string' && v !== ''), missing: want.length > 0 && !want.some((n) => typeof tok[n] === 'string') };
          });
      }
    } finally {
      if (opts.herdrCaller === undefined) caller.close?.();
    }
  }
  const warnings: string[] = [];
  if (owner === 'broken') warnings.push('the sidebar tables are declared more than once, or a managed block is damaged: herdr would start on its defaults (check with `herdr config check`)');
  if (owner === 'snowy' && !radar.installed) warnings.push('herdr-radar is not installed, so the rows have no tokens: run `snowy switch sidebar off`');
  else if (owner === 'snowy' && radar.daemon !== 'running') warnings.push(`herdr-radar's daemon is not running (${radar.daemon}): the rows stay blank until it starts`);
  const miss = (panes ?? []).filter((p) => p.missing);
  if (owner === 'snowy' && miss.length && radar.daemon === 'running')
    warnings.push(`herdr-radar's tokens are missing on ${miss.length} of ${panes!.length} agent pane${panes!.length === 1 ? '' : 's'} (${miss.map((p) => p.pane).join(', ')}): if herdr-radar was updated, run \`snowy switch sidebar off\`, let it rewrite its block, then \`snowy switch sidebar on\``);
  const order = { tree: treeLayoutOn(paths), radar: radarOrder(paths) };
  if (owner === 'snowy' && !order.tree) warnings.push("snowy's sidebar block is Slice 8c's (no session tree rows): run `snowy switch sidebar off`, then `on`");
  if (owner === 'snowy' && order.tree && order.radar !== 'off') warnings.push(`herdr-radar's order is ${order.radar}: it sets its own order every 15 s, over snowy's; run \`snowy switch sidebar off\`, then \`on\``);
  const font = m.kind === 'logos' ? logoFont(paths, opts.iterm !== undefined ? opts.iterm : realItermReader(paths), warnings) : null;
  if (reload && reload.status !== 'applied') warnings.push(`herdr's last reload (${reload.action}) answered ${reload.status}${reload.diagnostics.length ? `: ${reload.diagnostics.join('; ')}` : ''}`);
  return { file, exists: text !== null, owner, radar, marks: { kind: m.kind, why: m.why }, logoFont: font, reload, order, panes, paneError, warnings };
}

export function formatSidebar(s: SidebarStatus, paths: Paths): string[] {
  const out = ['', 'Sidebar (Slices 8c, 8d)'];
  if (!s.exists) out.push(`  herdr config: ${tilde(s.file, paths)} not found`);
  else
    out.push(
      `  sidebar tables: ${{ snowy: "snowy's block (herdr-radar's block saved for `off`)", 'herdr-radar': "herdr-radar's block (`snowy switch sidebar on` adds snowy's markers)", other: 'hand-written, outside the managed blocks', nobody: "none (herdr's default rows)", broken: 'DAMAGED (see the warning)' }[s.owner]}`,
    );
  const r = s.radar;
  out.push(`  herdr-radar: ${r.installed ? `installed${r.enabled === false ? ', DISABLED' : ''}, daemon ${r.daemon === 'running' ? `running (pid ${r.pid})` : r.daemon}` : 'not installed'}`);
  out.push(`  last reload: ${s.reload ? `${s.reload.status} (${s.reload.action}, ${s.reload.at})` : 'none recorded'}`);
  out.push(`  agent order: ${s.order.tree ? "snowy's session tree (its daemon sets it on start and after a herdr restart)" : 'not snowy\'s'}; herdr-radar's order: ${s.order.radar}`);
  if (s.panes) out.push(`  agent panes: ${s.panes.length ? s.panes.map((p) => `${p.pane} ${p.agent}${p.snowy.length ? ` ${p.snowy.join(' ')}` : ''}`).join('; ') : 'none'}`);
  else out.push(`  agent panes: ${s.paneError ? `herdr did not answer (${s.paneError})` : 'herdr not asked (herdr is never called outside the real home)'}`);
  out.push(`  tree marks: ${s.marks.kind === 'logos' ? 'Claude and Codex logos' : '◆ Claude · ◇ Codex · ◈ other'} (${s.marks.why})`);
  const f = s.logoFont;
  if (f) out.push(`  logo font: ${f.files.length ? f.files.join(', ') : 'NOT INSTALLED'} in ~/Library/Fonts${f.iterm ? `; iTerm2's default profile: ${[f.iterm.normal, f.iterm.nonAscii].filter(Boolean).join(' + non-ASCII ')}` : ''}`);
  for (const w of s.warnings) out.push(`  warning: ${w}`);
  return out;
}
