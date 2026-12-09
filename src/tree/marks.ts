// Agent marks for `snowy tree` (Slice 8c): Claude's and Codex's real logos from herdr-radar's icon
// font ("Herdr Agent Icons Max"), the ones herdr's sidebar shows, when herdr-radar draws with that
// font: `variant = "font"` in its settings (~/.config/herdr/plugins/config/hhdebb.herdr-radar/
// config.toml). Otherwise ◆ Claude · ◇ Codex · ◈ other, because without the font a logo is an empty
// box. snowy doesn't ship the font; it uses the copy herdr-radar installed.
// The codepoints are herdr-radar's (lib/logos.js, PUA table; MIT, © 2025 qintmb, © 2026 herdr-kit
// contributors). The logos are Anthropic's and OpenAI's trademarks and only identify the agent.
// Only the tree's drawing uses them: the sidebar token snowy_kind keeps ◆ ◇ ◈ ⑂.
import fs from 'node:fs';
import path from 'node:path';
import type { Paths } from '../core/paths.ts';
import { agentGlyph } from './model.ts';

export const RADAR_ID = 'hhdebb.herdr-radar';
export const LOGOS: Record<string, string> = { claude: '', codex: '' };

export type Marks = { kind: 'logos' | 'glyphs'; why: string; glyph: (agent: string) => string };

export const radarSettingsFile = (paths: Paths): string => path.join(paths.herdrPluginConfigDir, RADAR_ID, 'config.toml');

/** herdr-radar's `variant` (auto | font | text | none), null when it has no settings file, 'unreadable' on any other error. */
export function radarVariant(paths: Paths): string | null {
  let text: string;
  try {
    text = fs.readFileSync(radarSettingsFile(paths), 'utf8');
  } catch (e: any) {
    return e.code === 'ENOENT' ? null : 'unreadable';
  }
  for (const line of text.split('\n')) {
    if (/^\s*\[/.test(line)) break; // a top-level key only
    const m = /^\s*variant\s*=\s*(?:"([^"]*)"|'([^']*)')\s*(#.*)?$/.exec(line);
    if (m) return m[1] ?? m[2];
  }
  return 'auto';
}

export function treeMarks(paths: Paths): Marks {
  const v = radarVariant(paths);
  if (v === 'font') return { kind: 'logos', why: 'herdr-radar variant = "font"', glyph: (a) => LOGOS[a] ?? agentGlyph(a) };
  const why = v === null ? 'no herdr-radar settings' : v === 'unreadable' ? "herdr-radar's settings are unreadable" : `herdr-radar variant = "${v}"`;
  return { kind: 'glyphs', why, glyph: agentGlyph };
}
