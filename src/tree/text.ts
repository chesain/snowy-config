// Terminal-cell widths, grapheme aware, so CJK titles, combining marks and emoji stay aligned.
// Copied from the user's agent-board renderer (~/.config/herdr/agent-board.cjs: glyphs, cells,
// width, cut, clip, clean), unchanged apart from types.
import { stripVTControlCharacters } from 'node:util';

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

export function glyphs(s: string): string[] {
  return Array.from(segmenter.segment(s), (x) => x.segment);
}

export function cells(g: string): number {
  const n = g.codePointAt(0) ?? 0;
  if (/^\p{M}+$/u.test(g)) return 0;
  if (/\p{Emoji_Presentation}|️/u.test(g)) return 2;
  return (n >= 0x1100 && n <= 0x115f) ||
    (n >= 0x2e80 && n <= 0xa4cf && n !== 0x303f) ||
    (n >= 0xac00 && n <= 0xd7a3) ||
    (n >= 0xf900 && n <= 0xfaff) ||
    (n >= 0xfe10 && n <= 0xfe6f) ||
    (n >= 0xff01 && n <= 0xff60) ||
    (n >= 0xffe0 && n <= 0xffe6) ||
    (n >= 0x20000 && n <= 0x3fffd)
    ? 2
    : 1;
}

export function width(s: string): number {
  if (/^[\x20-\x7e]*$/.test(s)) return s.length;
  return glyphs(s).reduce((sum, g) => sum + cells(g), 0);
}

/** The longest prefix of s that fits in limit cells. */
export function cut(s: string, limit: number): string {
  if (limit < 1) return '';
  let out = '';
  let used = 0;
  for (const g of glyphs(s)) {
    const w = cells(g);
    if (used + w > limit) break;
    out += g;
    used += w;
  }
  return out;
}

/** s in at most n cells, with … when cut. */
export function clip(s: string, n: number): string {
  return width(s) <= n ? s : n < 1 ? '' : cut(s, n - 1) + '…';
}

/** Control characters and bidi overrides out, whitespace collapsed (titles come from agents). */
export function clean(value: unknown): string {
  if (typeof value !== 'string') return '';
  return stripVTControlCharacters(value)
    .replace(/[\x00-\x1f\x7f-\x9f‪-‮⁦-⁩]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

export function pad(s: string, n: number): string {
  const w = width(s);
  return w >= n ? s : s + ' '.repeat(n - w);
}
