// Rows → terminal text. Three modes:
//   color  24-bit colors (the user's herdr palette, as agent-board uses) plus attributes
//   mono   attributes only (bold, dim, italic, reverse): the docs/04 "fallback without color"
//   plain  no escape codes at all (pipes, tests, --once without a terminal)
import type { Role, Row } from './render.ts';
import { width } from './text.ts';

export type Mode = 'color' | 'mono' | 'plain';

/** Palette: Claude orange, Codex teal, fork magenta, branch blue; statuses yellow/red/green/grey. */
export const PALETTE = {
  bg: '#171421',
  selected: '#49334C',
  text: '#F8EFF5',
  dim: '#9F91AC',
  header: '#FFCA80',
  repo: '#F8EFF5',
  branch: '#A9BEFF',
  claude: '#FFB68B',
  codex: '#77E3CA',
  other: '#C6ABFF',
  fork: '#FF8FD8',
  sub: '#B7ADC9',
  working: '#FFCA80',
  needs: '#FFA5A9',
  done: '#88EACE',
  idle: '#9F91AC',
  error: '#FF7A85',
  changed: '#FFCA80',
};

type Style = { fg?: string; bold?: boolean; dim?: boolean; italic?: boolean };

const STYLES: Record<Role, { color: Style; mono: Style }> = {
  text: { color: { fg: PALETTE.text }, mono: {} },
  dim: { color: { fg: PALETTE.dim }, mono: { dim: true } },
  header: { color: { fg: PALETTE.header, bold: true }, mono: { bold: true } },
  repo: { color: { fg: PALETTE.repo, bold: true }, mono: { bold: true } },
  branch: { color: { fg: PALETTE.branch }, mono: {} },
  claude: { color: { fg: PALETTE.claude, bold: true }, mono: { bold: true } },
  codex: { color: { fg: PALETTE.codex, bold: true }, mono: { bold: true } },
  other: { color: { fg: PALETTE.other, bold: true }, mono: { bold: true } },
  // a fork is a peer: bright and the same weight as a session
  fork: { color: { fg: PALETTE.fork, bold: true }, mono: { bold: true } },
  // a subagent is a worker: dim and italic
  sub: { color: { fg: PALETTE.sub, dim: true, italic: true }, mono: { dim: true, italic: true } },
  working: { color: { fg: PALETTE.working }, mono: {} },
  running: { color: { fg: PALETTE.working, dim: true }, mono: { dim: true } },
  needs_input: { color: { fg: PALETTE.needs, bold: true }, mono: { bold: true } },
  done: { color: { fg: PALETTE.done }, mono: {} },
  idle: { color: { fg: PALETTE.idle }, mono: { dim: true } },
  error: { color: { fg: PALETTE.error, bold: true }, mono: { bold: true } },
  ended: { color: { fg: PALETTE.dim, dim: true }, mono: { dim: true } },
  key: { color: { fg: PALETTE.dim }, mono: { dim: true } },
  keyOn: { color: { fg: PALETTE.header, bold: true }, mono: { bold: true } },
  changed: { color: { fg: PALETTE.changed }, mono: {} },
  message: { color: { fg: PALETTE.needs }, mono: { bold: true } },
};

const rgb = (hex: string): string => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(';');

function sgr(style: Style, mode: Mode, selected: boolean): string {
  const codes: string[] = ['0'];
  if (style.bold) codes.push('1');
  if (style.dim) codes.push('2');
  if (style.italic) codes.push('3');
  if (mode === 'color') {
    if (style.fg) codes.push(`38;2;${rgb(style.fg)}`);
    if (selected) codes.push(`48;2;${rgb(PALETTE.selected)}`);
  } else if (selected) codes.push('7');
  return `\x1b[${codes.join(';')}m`;
}

/** One row as a string; selected rows are highlighted to the full width. */
export function paintRow(row: Row, mode: Mode, opts: { selected?: boolean; width?: number } = {}): string {
  const sel = !!opts.selected;
  if (mode === 'plain') {
    const text = row.spans.map((s) => s.text).join('');
    return (sel ? '> ' : '') + text.replace(/\s+$/, '');
  }
  let out = '';
  let used = 0;
  for (const s of row.spans) {
    out += sgr(STYLES[s.role][mode === 'color' ? 'color' : 'mono'], mode, sel) + s.text;
    used += width(s.text);
  }
  if (sel && opts.width && used < opts.width) out += sgr({}, mode, true) + ' '.repeat(opts.width - used);
  return out + '\x1b[0m';
}

export function paint(rows: Row[], mode: Mode, selected = -1, w?: number): string[] {
  return rows.map((r, i) => paintRow(r, mode, { selected: i === selected, width: w }));
}

/** NO_COLOR (https://no-color.org) and TERM=dumb fall back to monochrome; a non-terminal gets plain text. */
export function pickMode(env: NodeJS.ProcessEnv, isTTY: boolean, flags: { color?: boolean; noColor?: boolean }): Mode {
  if (flags.noColor) return isTTY ? 'mono' : 'plain';
  if (flags.color) return 'color';
  if (!isTTY) return 'plain';
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== '') return 'mono';
  if (env.TERM === 'dumb') return 'mono';
  return 'color';
}
