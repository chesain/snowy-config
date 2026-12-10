// snowy's owned entries in herdr's ~/.config/herdr/config.toml (Slice 8). The file is large and
// hand-tuned, with herdr-radar's managed blocks, so snowy changes single lines and nothing else:
//   1. tab_bar_right: the agent-board `--summary` command entry → `snowy tree --summary`
//      (same line, same indentation, same trailing comma, same interval and timeout)
//   2. [[keys.command]] key = "prefix+d": its agent-board `command` → `snowy tree` (popup size
//      and the rest of the table untouched), and its description
//   When there is no prefix+d binding at all, a marked [[keys.command]] block is appended instead.
// `off` puts the old lines back; a byte-for-byte restore when the file is unchanged since.
// Format: https://raw.githubusercontent.com/herdrdev/herdr/v0.9.5/docs/next/website/src/content/docs/configuration.mdx
// ([ui] tab_bar_right command entries; [[keys.command]] type = "popup"), checked 2026-12-08.

export const KEY = 'prefix+d';
export const BLOCK_START = '# >>> snowy tree shortcut';
export const BLOCK_END = '# <<< snowy tree shortcut';
const DESCRIPTION = 'snowy tree';

export type ConfEdit = { line: number; old: string; new: string; what: 'tab-bar' | 'key-command' | 'key-description' };
/** bareEnd: the file did not end with a newline, so the appended block was preceded by two */
export type ConfChange = { edits: ConfEdit[]; appended: string | null; notes: string[]; bareEnd?: boolean };

/** Shell words for a herdr command string: `exec '<node>' … '<main.ts>' tree [args]`. */
export function snowyCommand(node: string, mainTs: string, args: string[]): string {
  for (const p of [node, mainTs]) if (/['"\\\n\r]/.test(p)) throw new Error(`cannot put ${p} into herdr's config.toml (quote or backslash in the path)`);
  return ["exec '" + node + "'", '--disable-warning=ExperimentalWarning', "'" + mainTs + "'", 'tree', ...args].join(' ');
}

const isAgentBoard = (line: string): boolean => /agent-board\.cjs/.test(line);
const isSnowy = (line: string): boolean => /src\/cli\/main\.ts'? tree\b/.test(line);

function tomlString(s: string): string {
  return '"' + s.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

/** The [[keys.command]] tables: [start, end) line ranges. */
function keyTables(lines: string[]): { start: number; end: number }[] {
  const out: { start: number; end: number }[] = [];
  let cur: { start: number; end: number } | null = null;
  lines.forEach((raw, i) => {
    const t = raw.trim();
    if (/^\[\[?[^\]]+\]\]?\s*(#.*)?$/.test(t)) {
      if (cur) {
        cur.end = i;
        out.push(cur);
        cur = null;
      }
      if (/^\[\[\s*keys\.command\s*\]\]/.test(t)) cur = { start: i, end: lines.length };
    }
  });
  if (cur) out.push(cur);
  return out;
}

const keyOf = (line: string): string | null => {
  const m = /^\s*key\s*=\s*(?:"([^"]*)"|'([^']*)')\s*(#.*)?$/.exec(line);
  return m ? (m[1] ?? m[2]) : null;
};

/** Plan the edits. Returns null when everything is already snowy's. */
export function planHerdrConfig(text: string, summaryCmd: string, popupCmd: string): ConfChange {
  const lines = text.split('\n');
  const ch: ConfChange = { edits: [], appended: null, notes: [] };

  // 1. the tab-bar entry
  const tab = lines.map((l, i) => ({ l, i })).filter(({ l }) => /^\s*\{\s*type\s*=\s*["']command["']/.test(l) && /--summary/.test(l));
  const board = tab.filter(({ l }) => isAgentBoard(l));
  const mine = tab.filter(({ l }) => isSnowy(l));
  if (board.length === 1) {
    const { l, i } = board[0];
    const m = /^(\s*\{\s*type\s*=\s*["']command["']\s*,\s*command\s*=\s*)(?:"(?:[^"\\]|\\.)*"|'[^']*')(.*)$/.exec(l);
    if (m) ch.edits.push({ line: i, old: l, new: m[1] + tomlString(summaryCmd) + m[2], what: 'tab-bar' });
    else ch.notes.push('the agent-board tab-bar entry has an unexpected shape; left as is');
  } else if (board.length > 1) ch.notes.push(`${board.length} agent-board tab-bar entries; left as is`);
  else if (!mine.length) ch.notes.push('no agent-board entry in tab_bar_right; tab bar left as is');

  // 2. the prefix+d key
  const tables = keyTables(lines).filter((t) => lines.slice(t.start, t.end).some((l) => keyOf(l) === KEY));
  if (tables.length > 1) ch.notes.push(`${tables.length} [[keys.command]] tables bind ${KEY}; left as is`);
  else if (tables.length === 1) {
    const t = tables[0];
    let cmdLine = -1;
    let descLine = -1;
    for (let i = t.start; i < t.end; i++) {
      if (/^\s*command\s*=/.test(lines[i])) cmdLine = i;
      if (/^\s*description\s*=/.test(lines[i])) descLine = i;
    }
    const typeOk = lines.slice(t.start, t.end).some((l) => /^\s*type\s*=\s*["']popup["']/.test(l));
    if (cmdLine >= 0 && isSnowy(lines[cmdLine])) {
      /* already snowy's */
    } else if (cmdLine < 0 || !isAgentBoard(lines[cmdLine]) || !typeOk) ch.notes.push(`${KEY} is bound to something other than the agent-board popup; left as is`);
    else {
      const m = /^(\s*command\s*=\s*)(?:"(?:[^"\\]|\\.)*"|'[^']*')(\s*(#.*)?)$/.exec(lines[cmdLine]);
      if (!m) ch.notes.push(`the ${KEY} command line has an unexpected shape; left as is`);
      else {
        ch.edits.push({ line: cmdLine, old: lines[cmdLine], new: m[1] + tomlString(popupCmd) + m[2], what: 'key-command' });
        const d = descLine >= 0 ? /^(\s*description\s*=\s*)(?:"(?:[^"\\]|\\.)*"|'[^']*')(\s*(#.*)?)$/.exec(lines[descLine]) : null;
        if (d) ch.edits.push({ line: descLine, old: lines[descLine], new: d[1] + tomlString(DESCRIPTION) + d[2], what: 'key-description' });
      }
    }
  } else if (!text.includes(BLOCK_START)) {
    ch.bareEnd = !text.endsWith('\n');
    ch.appended = [BLOCK_START, '[[keys.command]]', `key = "${KEY}"`, 'type = "popup"', `command = ${tomlString(popupCmd)}`, `description = "${DESCRIPTION}"`, 'width = "96%"', 'height = "86%"', BLOCK_END].join('\n');
  }
  return ch;
}

export function applyHerdrConfig(text: string, ch: ConfChange): string {
  const lines = text.split('\n');
  for (const e of ch.edits) {
    if (lines[e.line] !== e.old) throw new Error('config.toml changed while snowy was reading it');
    lines[e.line] = e.new;
  }
  let out = lines.join('\n');
  if (ch.appended) out = out + appendedText(ch);
  return out;
}

/** Exactly what apply adds after the file's last byte: a blank line, the block, a newline. */
const appendedText = (ch: ConfChange): string => (ch.bareEnd ? '\n\n' : '\n') + ch.appended + '\n';

/** Undo snowy's lines in a file that changed since: each new line back to its old one, the appended block out. */
export function revertHerdrConfig(text: string, ch: ConfChange): { text: string; restored: number; missing: number } {
  const lines = text.split('\n');
  let restored = 0;
  let missing = 0;
  for (const e of ch.edits) {
    const hits = lines.map((l, i) => (l === e.new ? i : -1)).filter((i) => i >= 0);
    if (hits.length === 1) {
      lines[hits[0]] = e.old;
      restored++;
    } else missing++;
  }
  let out = lines.join('\n');
  if (ch.appended) {
    // remove exactly the bytes apply added; what the user wrote before or after stays
    const block = appendedText(ch);
    const i = out.indexOf(block);
    const loose = i < 0 ? out.indexOf(ch.appended + '\n') : -1;
    if (i >= 0) {
      out = out.slice(0, i) + out.slice(i + block.length);
      restored++;
    } else if (loose >= 0) {
      // the separator was edited away: take the block and its own newline only
      out = out.slice(0, loose) + out.slice(loose + ch.appended.length + 1);
      restored++;
    } else missing++;
  }
  return { text: out, restored, missing };
}

/** What doctor checks: are snowy's entries in place? */
export function herdrConfigState(text: string | null): { tabBar: 'snowy' | 'agent-board' | 'absent'; key: 'snowy' | 'agent-board' | 'other' | 'absent' } {
  if (text === null) return { tabBar: 'absent', key: 'absent' };
  const lines = text.split('\n');
  const tab = lines.filter((l) => /^\s*\{\s*type\s*=\s*["']command["']/.test(l) && /--summary/.test(l));
  const tabBar = tab.some(isSnowy) ? 'snowy' : tab.some(isAgentBoard) ? 'agent-board' : 'absent';
  const tables = keyTables(lines).filter((t) => lines.slice(t.start, t.end).some((l) => keyOf(l) === KEY));
  let key: 'snowy' | 'agent-board' | 'other' | 'absent' = 'absent';
  for (const t of tables) {
    const cmd = lines.slice(t.start, t.end).find((l) => /^\s*command\s*=/.test(l)) ?? '';
    key = isSnowy(cmd) ? 'snowy' : isAgentBoard(cmd) ? 'agent-board' : 'other';
  }
  return { tabBar, key };
}
