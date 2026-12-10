// Slice 8c: snowy draws herdr's sidebar rows (`snowy switch sidebar on|off [--dry-run]`).
// herdr draws a token only where a [ui.sidebar.*] row names it, and those rows live in
// herdr-radar's managed block, which herdr-radar rewrites. So `on` takes the layout over in one
// write: herdr-radar's sidebar block (only the text between its markers) becomes a
// `# >>> snowy sidebar` block in the same spot, with the same tables cell for cell, today's dark
// styles (content/herdr/sidebar.toml), the workspace colour rules from the private overlay, and
// snowy's cells on each agent layout's title row. Slice 8d adds the tree under each session row
// (child rows after the title row, a fork's corner in front of its logo, snowy's own gap), sets
// herdr-radar's order to `off` (its flag file, journaled with the config edit) and puts snowy's
// order on herdr's Agents list (src/tree/sideview.ts); `off` undoes both and releases the order.
// herdr-radar's daemon keeps publishing its tokens and ordering; with these tables declared outside
// its markers it removes only its own block and refuses to reinstall it (its lib/managed-config.js,
// foreignTables and refusal).
// Before the write: snowy's checks (each table once; at most 16 rows, 16 cells a row, 16 rules a
// cell; one condition a rule; hex colours; known rows_by_agent keys and fields), then the whole
// candidate file through `herdr config check` with HERDR_CONFIG_PATH=/dev/stdin (nothing written).
// After it: `server.reload_config` must answer `applied`; anything else (partial, failed, no
// answer) puts the old bytes back and reloads again. `off` restores the old bytes when the file is
// unchanged since, else swaps snowy's block back for the saved herdr-radar block; then a reload.
// herdr 0.9.5 (checked 2026-12-09): configuration.mdx §Sidebar row layouts,
// https://raw.githubusercontent.com/herdrdev/herdr/v0.9.5/docs/next/website/src/content/docs/configuration.mdx;
// `herdr api schema --json` (server.reload_config → config_reload {status, diagnostics});
// `herdr --help` ("HERDR_CONFIG_PATH overrides config file path"); `herdr config check --help`.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { Paths } from '../core/paths.ts';
import { tilde } from '../core/paths.ts';
import { activeRecords, appendRecord, newId, readJournal, saveBackup } from '../core/journal.ts';
import { atomicWrite, sha256, writeJsonAtomic } from '../core/jsonfile.ts';
import type { JournalRecord } from '../core/journal.ts';
import { pidAlive } from '../daemon/control.ts';
import { editText, now, registerUndo, switchOff } from '../safety/ops.ts';
import type { Ctx } from '../safety/ops.ts';
import { findBlock, findConflicts, blockLines } from '../plugin/toml.ts';
import type { CodexBlock } from '../plugin/toml.ts';
import { HerdrTokenClient, herdrSocketPath } from '../consumers/herdr-tokens.ts';
import type { HerdrCaller } from '../consumers/herdr-tokens.ts';
import { herdrConfigPath } from '../notify/config.ts';
import { RADAR_ID } from './marks.ts';
import { emitKey, emitRows, emitValue, isTable, parseToml, toTable } from './sidetoml.ts';
import { SNOWY_BLOCK, TREE_CELL, clearView, radarOrder, radarOrderFile, setView } from './sideview.ts';
import type { TomlTable, TomlValue } from './sidetoml.ts';
import { repoPath } from '../core/layout.ts';

export const FEATURE = 'sidebar';
const marks = (name: string, begin: string, end: string): CodexBlock => ({ name, begin, end, text: '' });
export const RADAR_BLOCK = marks('herdr-radar sidebar', '# >>> herdr-radar sidebar block', '# <<< herdr-radar sidebar block');
export { SNOWY_BLOCK };
const TABLES = [
  ['ui', 'sidebar', 'agents'],
  ['ui', 'sidebar', 'agents', 'rows_by_agent'],
  ['ui', 'sidebar', 'spaces'],
];
/** herdr 0.9.5's rows_by_agent keys; any other key makes the whole file invalid (checked with `herdr config check`) */
const AGENT_KEYS = ['pi', 'claude', 'codex', 'gemini', 'cursor', 'devin', 'agy', 'cline', 'omp', 'mastracode', 'opencode', 'copilot', 'kimi', 'kiro', 'droid', 'amp', 'grok', 'hermes', 'kilo', 'qodercli', 'qwen', 'letta', 'maki', 'muse'];
const LIMIT = 16;
const AGENT_BUILTINS = ['state_icon', 'state_text', 'machine', 'workspace', 'tab', 'pane', 'agent', 'terminal_title', 'terminal_title_stripped'];
const SPACE_BUILTINS = ['state_icon', 'state_text', 'workspace', 'branch', 'git_status'];
/** built-ins with fixed styles: herdr refuses rules on them ("sidebar rules require a text-valued token") */
const NO_RULES = ['state_icon', 'git_status'];
const CELL_FIELDS = ['token', 'fg', 'bold', 'dim', 'rules'];
const CONDS = ['equals', 'contains', 'starts_with', 'gt', 'lt'];
const RULE_FIELDS = [...CONDS, 'ignore_case', 'fg', 'bold', 'dim', 'hide'];
const HEX = /^#(?:[0-9A-Fa-f]{3}|[0-9A-Fa-f]{6})$/;
const TOKEN = /^\$[A-Za-z0-9_-]{1,32}$/;

const layoutFile = (paths: Paths): string => repoPath(paths.repoDir, 'herdr', 'sidebar.toml');
const overlayFile = (paths: Paths): string => path.join(paths.overlayDir, 'herdr', 'sidebar-rules.toml');
export const sidebarStateFile = (paths: Paths): string => path.join(paths.stateDir, 'herdr', 'sidebar.json');

// ---------- the layout, the overlay ----------

export type Style = { fg?: string; bold?: boolean; dim?: boolean };
export type Layout = {
  before: string;
  workspaceTokens: string[];
  /** before the title row's first `before` cell */
  cells: TomlTable[];
  /** at the start of the title row (Slice 8d: a fork's corner) */
  lead: TomlTable[];
  /** right after the title row (Slice 8d: the tree under the session) */
  childRows: TomlTable[][];
  /** herdr-radar's tokens swapped for snowy's in the agent layouts */
  rename: Record<string, string>;
  style: Record<string, Style>;
  byAgent: Record<string, Record<string, Style>>;
};
export type Overlay = Record<string, TomlTable[]>;

const styleOf = (t: TomlValue): Style => {
  const s: Style = {};
  if (!isTable(t)) return s;
  if (typeof t.fg === 'string') s.fg = t.fg;
  if (typeof t.bold === 'boolean') s.bold = t.bold;
  if (typeof t.dim === 'boolean') s.dim = t.dim;
  return s;
};

export function parseLayout(text: string): Layout {
  const t = toTable(parseToml(text));
  const sn = t.snowy;
  if (!isTable(sn) || typeof sn.before !== 'string' || !Array.isArray(sn.cells) || !sn.cells.every(isTable)) throw new Error('[snowy] needs before = "<token prefix>" and cells = [{ token = … }]');
  const ws = Array.isArray(sn.workspace_tokens) ? sn.workspace_tokens.filter((x): x is string => typeof x === 'string') : [];
  const style: Record<string, Style> = {};
  const byAgent: Record<string, Record<string, Style>> = {};
  for (const [k, v] of Object.entries(isTable(t.style) ? t.style : {})) {
    if (k !== 'by_agent') style[k] = styleOf(v);
    else if (isTable(v)) for (const [a, m] of Object.entries(v)) byAgent[a] = Object.fromEntries(Object.entries(isTable(m) ? m : {}).map(([tok, s]) => [tok, styleOf(s)]));
  }
  const tables = (v: TomlValue | undefined, what: string): TomlTable[] => {
    if (v === undefined) return [];
    if (!Array.isArray(v) || !v.every(isTable)) throw new Error(`[snowy] ${what} must be a list of cells`);
    return v as TomlTable[];
  };
  if (sn.child_rows !== undefined && !Array.isArray(sn.child_rows)) throw new Error('[snowy] child_rows must be a list of rows');
  const childRows = Array.isArray(sn.child_rows) ? sn.child_rows.map((r) => tables(r, 'child_rows rows')) : [];
  const rename: Record<string, string> = {};
  for (const [k, v] of Object.entries(isTable(sn.rename) ? sn.rename : {})) if (typeof v === 'string') rename[k] = v;
  return { before: sn.before, workspaceTokens: ws, cells: sn.cells as TomlTable[], lead: tables(sn.lead, 'lead'), childRows, rename, style, byAgent };
}

export function parseOverlay(text: string): Overlay {
  const out: Overlay = {};
  for (const [k, v] of Object.entries(toTable(parseToml(text)))) {
    if (!Array.isArray(v) || !v.every(isTable)) throw new Error(`${k}: expected a list of rules`);
    out[k] = v as TomlTable[];
  }
  return out;
}

/** herdr/sidebar.toml and the overlay (null when there is none). Throws `<file>: line N: …`. */
function loadInputs(paths: Paths): { layout: Layout; overlay: Overlay | null } {
  const read = <T>(file: string, parse: (s: string) => T, optional: boolean): T | null => {
    let text: string;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (e: any) {
      if (optional && e.code === 'ENOENT') return null;
      throw new Error(`${tilde(file, paths)}: ${e.code === 'ENOENT' ? 'not found' : e.message}`);
    }
    try {
      return parse(text);
    } catch (e: any) {
      throw new Error(`${tilde(file, paths)}: ${e.message}`);
    }
  };
  return { layout: read(layoutFile(paths), parseLayout, false)!, overlay: read(overlayFile(paths), parseOverlay, true) };
}

// ---------- checks ----------

function checkRule(where: string, r: TomlValue, out: string[]): void {
  if (!isTable(r)) return void out.push(`${where}: a rule is not a table`);
  const conds = CONDS.filter((k) => r[k] !== undefined);
  if (conds.length !== 1) out.push(`${where}: a rule needs exactly one of ${CONDS.join(', ')}`);
  for (const [k, v] of Object.entries(r)) {
    if (!RULE_FIELDS.includes(k)) out.push(`${where}: unknown rule field ${k}`);
    else if (['equals', 'contains', 'starts_with'].includes(k) ? typeof v !== 'string' : ['gt', 'lt'].includes(k) ? typeof v !== 'number' : k === 'fg' ? !(typeof v === 'string' && HEX.test(v)) : typeof v !== 'boolean') out.push(`${where}: rule field ${k} has a bad value ${JSON.stringify(v)}`);
  }
}

function checkCell(where: string, c: TomlValue, builtins: string[], out: string[]): void {
  const tok = typeof c === 'string' ? c : isTable(c) ? c.token : undefined;
  if (typeof tok !== 'string' || !(TOKEN.test(tok) || builtins.includes(tok))) return void out.push(`${where}: unknown token ${JSON.stringify(tok ?? null)}`);
  if (!isTable(c)) return;
  for (const k of Object.keys(c)) if (!CELL_FIELDS.includes(k)) out.push(`${where} ${tok}: unknown cell field ${k}`);
  if (c.fg !== undefined && !(typeof c.fg === 'string' && HEX.test(c.fg))) out.push(`${where} ${tok}: fg ${JSON.stringify(c.fg)} is not #RGB or #RRGGBB`);
  for (const b of ['bold', 'dim']) if (c[b] !== undefined && typeof c[b] !== 'boolean') out.push(`${where} ${tok}: ${b} is not true or false`);
  if (c.rules === undefined) return;
  if (!Array.isArray(c.rules)) return void out.push(`${where} ${tok}: rules is not a list`);
  if (NO_RULES.includes(tok)) out.push(`${where} ${tok}: takes no rules`);
  if (c.rules.length > LIMIT) out.push(`${where} ${tok}: ${c.rules.length} rules (herdr allows ${LIMIT})`);
  for (const r of c.rules) checkRule(`${where} ${tok}`, r, out);
}

function checkRows(where: string, rows: TomlValue | undefined, builtins: string[], out: string[]): void {
  if (!Array.isArray(rows)) return void out.push(`${where}: no list of rows`);
  if (rows.length > LIMIT) out.push(`${where}: ${rows.length} rows (herdr allows ${LIMIT})`);
  rows.forEach((row, i) => {
    if (!Array.isArray(row)) return void out.push(`${where} row ${i + 1}: not a list of cells`);
    if (row.length > LIMIT) out.push(`${where} row ${i + 1}: ${row.length} cells (herdr allows ${LIMIT})`);
    for (const c of row) checkCell(`${where} row ${i + 1}`, c, builtins, out);
  });
}

/** What herdr would refuse in the sidebar tables (empty: fine). */
export function checkTables(t: TomlTable): string[] {
  const out: string[] = [];
  const sb = isTable(t.ui) && isTable(t.ui.sidebar) ? t.ui.sidebar : null;
  const agents = sb && isTable(sb.agents) ? sb.agents : null;
  if (!agents) return ['no [ui.sidebar.agents] table'];
  checkRows('agents.rows', agents.rows, AGENT_BUILTINS, out);
  if (agents.rows_by_agent !== undefined) {
    if (!isTable(agents.rows_by_agent)) out.push('rows_by_agent is not a table');
    else
      for (const [k, rows] of Object.entries(agents.rows_by_agent)) {
        if (!AGENT_KEYS.includes(k)) out.push(`rows_by_agent.${k}: not an agent herdr knows`);
        checkRows(`rows_by_agent.${k}`, rows, AGENT_BUILTINS, out);
      }
  }
  if (sb && isTable(sb.spaces) && sb.spaces.rows !== undefined) checkRows('spaces.rows', sb.spaces.rows, SPACE_BUILTINS, out);
  return out;
}

// ---------- building snowy's block ----------

const tokenOf = (c: TomlValue): string | null => (typeof c === 'string' ? c : isTable(c) && typeof c.token === 'string' ? c.token : null);

/** One cell restyled: [style] (and by_agent) fields, workspace rules from the overlay only. */
function restyle(c: TomlValue, style: Record<string, Style>, layout: Layout, overlay: Overlay | null): TomlValue {
  const tok = tokenOf(c);
  if (tok === null) return c;
  const st = style[tok];
  const ws = layout.workspaceTokens.includes(tok);
  if (!st && !ws) return c;
  const base: TomlTable = isTable(c) ? { ...c } : { token: tok };
  const out: TomlTable = { token: tok };
  for (const k of ['fg', 'bold', 'dim'] as const) {
    const v = st?.[k] ?? base[k];
    if (v !== undefined) out[k] = v;
  }
  const rules = ws ? overlay?.[tok] : base.rules;
  if (rules !== undefined && (!Array.isArray(rules) || rules.length)) out.rules = rules;
  for (const [k, v] of Object.entries(base)) if (!(k in out) && k !== 'rules') out[k] = v;
  return Object.keys(out).length === 1 ? tok : out;
}

/** One of herdr-radar's cells under snowy's name ([snowy.rename]), its style kept. */
function renamed(c: TomlValue, rename: Record<string, string>): TomlValue {
  const tok = tokenOf(c);
  const to = tok === null ? undefined : rename[tok];
  if (to === undefined) return c;
  return isTable(c) ? { ...c, token: to } : to;
}

/** A layout's rows restyled; in agent layouts, snowy's cells on the title row and its rows after it. */
function layoutRows(where: string, rows: TomlValue, style: Record<string, Style>, layout: Layout, overlay: Overlay | null, insert: boolean): TomlValue[] {
  if (!Array.isArray(rows)) throw new Error(`${where}: no list of rows in herdr-radar's block`);
  const out = rows.map((row) => (Array.isArray(row) ? row.map((c) => restyle(insert ? renamed(c, layout.rename) : c, style, layout, overlay)) : row));
  if (!insert) return out;
  for (const [i, row] of out.entries()) {
    if (!Array.isArray(row)) continue;
    const at = row.findIndex((c) => tokenOf(c)?.startsWith(layout.before));
    if (at < 0) continue;
    row.splice(at, 0, ...layout.cells.map((c) => ({ ...c })));
    row.unshift(...layout.lead.map((c) => ({ ...c })));
    out.splice(i + 1, 0, ...layout.childRows.map((r) => r.map((c) => ({ ...c }))));
    return out;
  }
  throw new Error(`${where}: no ${layout.before}… cell to put snowy's cells before (herdr-radar's layout changed?)`);
}

export type Built = { block: string; notes: string[]; tables: TomlTable };

/** snowy's block from herdr-radar's block text (markers included or not). Throws when it can't be built. */
export function buildBlock(radarText: string, layout: Layout, overlay: Overlay | null): Built {
  const sections = parseToml(radarText);
  if (sections[0].entries.length) throw new Error(`herdr-radar's block has keys before its first table (line ${sections[0].entries[0].line})`);
  const t = toTable(sections);
  const notes: string[] = [];
  const sb = isTable(t.ui) && isTable(t.ui.sidebar) ? t.ui.sidebar : null;
  const agents = sb && isTable(sb.agents) ? sb.agents : null;
  if (!sb || !agents) throw new Error("herdr-radar's block has no [ui.sidebar.agents] table");
  const radarRules = layout.workspaceTokens.reduce((n, tok) => n + countRules(t, tok), 0);
  if (!overlay && radarRules) notes.push(`warning: no overlay file: herdr-radar's ${radarRules} workspace colour rule${radarRules === 1 ? '' : 's'} are left out (put them in local/overlay/herdr/sidebar-rules.toml)`);
  for (const k of Object.keys(overlay ?? {})) if (!layout.workspaceTokens.includes(k)) notes.push(`warning: the overlay names ${k}, which is not a workspace token; ignored`);
  agents.rows = layoutRows('agents.rows', agents.rows, layout.style, layout, overlay, true);
  if (isTable(agents.rows_by_agent))
    for (const [k, rows] of Object.entries(agents.rows_by_agent)) agents.rows_by_agent[k] = layoutRows(`rows_by_agent.${k}`, rows, { ...layout.style, ...(layout.byAgent[k] ?? {}) }, layout, overlay, true);
  if (isTable(sb.spaces) && sb.spaces.rows !== undefined) sb.spaces.rows = layoutRows('spaces.rows', sb.spaces.rows, layout.style, layout, overlay, false);
  const lines = [
    SNOWY_BLOCK.begin,
    '# Written by `snowy switch sidebar on` (Slices 8c, 8d): herdr-radar\'s sidebar layout, cell for cell, with',
    "# snowy's cells, the session tree's rows and dark styles (herdr/sidebar.toml in snowy-config). `snowy switch sidebar off` puts herdr-radar's block back.",
  ];
  sections.slice(1).forEach((s, i) => {
    if (i) lines.push('');
    lines.push(`[${s.path.join('.')}]`);
    let tbl: any = t;
    for (const k of s.path) tbl = tbl[k];
    for (const e of s.entries) {
      let v: any = tbl;
      for (const k of e.key) v = v[k];
      const key = e.key.length === 1 ? e.key[0] : null;
      const rowsLike = key !== null && Array.isArray(v) && (key === 'rows' || s.path.at(-1) === 'rows_by_agent');
      lines.push(...(rowsLike ? emitRows(key, v) : [`${e.key.map(emitKey).join('.')} = ${emitValue(v)}`]));
    }
  });
  lines.push(SNOWY_BLOCK.end);
  return { block: lines.join('\n') + '\n', notes, tables: t };
}

/** The rules on the first cell for `tok` (every agent layout repeats the same cells). */
function countRules(t: TomlTable, tok: string): number {
  let n = -1;
  const walk = (v: TomlValue): void => {
    if (n >= 0) return;
    if (Array.isArray(v)) v.forEach(walk);
    else if (isTable(v)) {
      if (v.token === tok) n = Array.isArray(v.rules) ? v.rules.length : 0;
      else Object.values(v).forEach(walk);
    }
  };
  walk(t);
  return Math.max(n, 0);
}

// ---------- the file ----------

export type Owner = 'snowy' | 'herdr-radar' | 'other' | 'nobody' | 'broken';

/** Lines of `text` inside either managed sidebar block. */
const inBlocks = (text: string): ((n: number) => boolean) => {
  const a = blockLines(text, SNOWY_BLOCK);
  const b = blockLines(text, RADAR_BLOCK);
  return (n) => a(n) || b(n);
};

/** Who declares the sidebar tables: snowy's block, herdr-radar's, someone else, nobody (herdr's defaults). */
export function sidebarOwner(text: string | null): Owner {
  if (text === null) return 'nobody';
  const s = findBlock(text, SNOWY_BLOCK);
  const r = findBlock(text, RADAR_BLOCK);
  if (s.state === 'broken' || r.state === 'broken' || (s.state === 'present' && r.state === 'present')) return 'broken';
  if (findConflicts(text, TABLES, inBlocks(text)).length) return s.state === 'present' || r.state === 'present' ? 'broken' : 'other';
  return s.state === 'present' ? 'snowy' : r.state === 'present' ? 'herdr-radar' : 'nobody';
}

export type OnPlan = { ok: false; why: string[] } | { ok: true; next: string; radar: string; block: string; notes: string[] };

/** The one write `on` makes: herdr-radar's block → snowy's, in the same spot. */
export function planOn(text: string, layout: Layout, overlay: Overlay | null): OnPlan {
  const r = findBlock(text, RADAR_BLOCK);
  const s = findBlock(text, SNOWY_BLOCK);
  if (s.state !== 'absent') return { ok: false, why: [s.state === 'broken' ? `snowy's sidebar block in config.toml is damaged (${s.why})` : "snowy's sidebar block is already in config.toml"] };
  if (r.state === 'broken') return { ok: false, why: [`herdr-radar's sidebar block is damaged (${r.why})`] };
  if (r.state === 'absent') return { ok: false, why: ["herdr-radar's sidebar block is not in config.toml (its Agents panel may be handed back to herdr in its settings); snowy builds its layout from that block"] };
  const dup = findConflicts(text, TABLES, inBlocks(text));
  if (dup.length) return { ok: false, why: dup.map((c) => `line ${c.line}: ${c.what} declares a sidebar table outside the managed blocks; TOML allows a table once`) };
  let built: Built;
  try {
    built = buildBlock(r.text, layout, overlay);
  } catch (e: any) {
    return { ok: false, why: [e.message] };
  }
  const problems = checkTables(built.tables);
  if (problems.length) return { ok: false, why: problems };
  return { ok: true, next: text.slice(0, r.start) + built.block + text.slice(r.stop), radar: r.text, block: built.block, notes: built.notes };
}

/** `off` for a file that changed since: snowy's block back to the saved herdr-radar block. */
export function revertSidebar(text: string, saved: { radar: string }): { text: string; note: string } {
  const s = findBlock(text, SNOWY_BLOCK);
  if (s.state !== 'present') return { text, note: "snowy's sidebar block is no longer there" };
  const radarBack = findBlock(text, RADAR_BLOCK).state === 'absent' ? saved.radar : '';
  return { text: text.slice(0, s.start) + radarBack + text.slice(s.stop), note: radarBack ? "snowy's sidebar block swapped back for herdr-radar's" : "snowy's sidebar block removed (herdr-radar's block is there again)" };
}

registerUndo('herdr-sidebar', {
  text: (text, rec) => revertSidebar(text, rec.details),
});

/** `off` for herdr-radar's order flag changed since: put its old value back only while it still says off. */
export function revertRadarOrder(text: string, saved: { before: string | null }): { text: string | null; note: string } {
  if (text.trim() !== 'off') return { text, note: `herdr-radar's order was changed since (now ${JSON.stringify(text.trim())}); left as is` };
  return { text: saved.before, note: saved.before === null ? "herdr-radar's order flag removed (its default order)" : "herdr-radar's order put back" };
}

registerUndo('herdr-radar-order', {
  text: (text, rec) => revertRadarOrder(text, rec.details),
});

// ---------- herdr-radar, herdr ----------

export type RadarState = { installed: boolean; enabled: boolean | null; daemon: 'running' | 'stopped' | 'no pid file'; pid: number | null };

/** herdr-radar's registry entry and its daemon's pid file (<XDG_STATE_HOME>/herdr/plugins/<id>/animator.pid, its lib/state.js LOCK). */
export function radarState(paths: Paths, alive: (pid: number) => boolean = pidAlive): RadarState {
  let entry: any = null;
  try {
    const list = JSON.parse(fs.readFileSync(paths.herdrPlugins, 'utf8'));
    entry = Array.isArray(list) ? list.find((x: any) => x?.plugin_id === RADAR_ID) : null;
  } catch {
    /* no registry */
  }
  let pid: number | null = null;
  try {
    pid = Number.parseInt(fs.readFileSync(path.join(path.dirname(paths.stateDir), 'herdr', 'plugins', RADAR_ID, 'animator.pid'), 'utf8').trim(), 10);
    if (!Number.isInteger(pid) || pid <= 1) pid = null;
  } catch {
    /* none */
  }
  const daemon = pid === null ? 'no pid file' : alive(pid) ? 'running' : 'stopped';
  return { installed: !!entry, enabled: entry ? entry.enabled === true : null, daemon, pid };
}

/** `herdr config check` on candidate text; ok false with its diagnostics. */
export type ConfigCheck = (text: string) => { ok: boolean; out: string };

export function realConfigCheck(paths: Paths): ConfigCheck {
  return (text) => {
    if (!paths.isRealHome) throw new Error('internal: the real herdr used outside the real home');
    try {
      const out = execFileSync('herdr', ['config', 'check'], { input: text, env: { ...process.env, HERDR_CONFIG_PATH: '/dev/stdin' }, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 15_000 });
      return { ok: true, out };
    } catch (e: any) {
      if (e.code === 'ENOENT') throw e;
      return { ok: false, out: `${e.stdout ?? ''}${e.stderr ?? ''}`.trim() || String(e.message) };
    }
  };
}

export type SidebarCtx = Ctx & {
  env?: NodeJS.ProcessEnv;
  /** herdr's socket (reload, pane.list); null = never. Default: the real one only in the real home */
  herdrCaller?: HerdrCaller | null;
  /** `herdr config check`; null = skip. Default: the real herdr only in the real home */
  checkConfig?: ConfigCheck | null;
  alive?: (pid: number) => boolean;
};

export const callerFor = (ctx: { paths: Paths; herdrCaller?: HerdrCaller | null; env?: NodeJS.ProcessEnv }): HerdrCaller | null => (ctx.herdrCaller !== undefined ? ctx.herdrCaller : ctx.paths.isRealHome ? new HerdrTokenClient(herdrSocketPath(ctx.paths, ctx.env ?? process.env), { timeoutMs: 5000 }) : null);

export type ReloadResult = { status: 'applied' | 'partial' | 'failed' | 'no answer'; diagnostics: string[] };

async function reloadConfig(caller: HerdrCaller): Promise<ReloadResult> {
  const r = await caller.call('server.reload_config', {});
  if (!r.ok) return { status: 'no answer', diagnostics: r.error ? [r.error] : [] };
  const st = r.result?.status;
  return { status: st === 'applied' || st === 'partial' || st === 'failed' ? st : 'no answer', diagnostics: Array.isArray(r.result?.diagnostics) ? r.result.diagnostics.map(String) : [] };
}

function saveReload(ctx: SidebarCtx, action: string, r: ReloadResult): void {
  writeJsonAtomic(sidebarStateFile(ctx.paths), { v: 1, at: now(ctx).toISOString(), action, ...r });
}

/** The candidate through `herdr config check`: refused only for issues the current file doesn't have. */
function configCheck(ctx: SidebarCtx, before: string, after: string): string[] | null {
  const check = ctx.checkConfig !== undefined ? ctx.checkConfig : ctx.paths.isRealHome ? realConfigCheck(ctx.paths) : null;
  if (!check) {
    ctx.o.out('sidebar: `herdr config check` skipped (herdr is never run outside the real home)');
    return null;
  }
  try {
    const b = check(after);
    if (b.ok) return null;
    const a = check(before);
    const old = new Set(a.out.split('\n').map((l) => l.trim()));
    const fresh = b.out.split('\n').map((l) => l.trim()).filter((l) => l && !old.has(l));
    return a.ok || fresh.length ? (fresh.length ? fresh : [b.out]) : null;
  } catch (e: any) {
    ctx.o.out(`sidebar: \`herdr config check\` skipped (${e.code === 'ENOENT' ? 'herdr is not installed' : e.message})`);
    return null;
  }
}

/** A failed reload: the old bytes back (journaled as a revert of `rec`), then reload again. */
async function rollback(ctx: SidebarCtx, rec: JournalRecord, old: string, caller: HerdrCaller, why: ReloadResult): Promise<void> {
  const { paths, o } = ctx;
  const id = newId(now(ctx));
  const b = saveBackup(paths, id, rec.target);
  atomicWrite(rec.target, old, { mode: rec.details?.mode ?? null, expectSha: rec.sha_after });
  appendRecord(paths, { id, ts: now(ctx).toISOString(), op: 'revert', target: rec.target, backup: b.backup, sha_before: b.sha, sha_after: sha256(old), details: { reverts: rec.id, method: 'rollback', reload: why.status } });
  o.err(`snowy: herdr's reload answered ${why.status}${why.diagnostics.length ? `: ${why.diagnostics.join('; ')}` : ''}; put ${tilde(rec.target, paths)} back as it was (journal ${id})`);
  const again = await reloadConfig(caller);
  saveReload(ctx, 'rollback', again);
  o.err(`sidebar: reloaded the old config: ${again.status}`);
}

async function sidebarOn(ctx: SidebarCtx, dryRun: boolean): Promise<number> {
  const { paths, o } = ctx;
  const file = herdrConfigPath(paths);
  const refuse = (why: string[]): number => {
    o.err(`snowy: sidebar: not changed: ${why[0]}`);
    for (const w of why.slice(1, 12)) o.err(`  ${w}`);
    if (why.length > 12) o.err(`  … and ${why.length - 12} more`);
    return 1;
  };
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return refuse([`${tilde(file, paths)} not found (herdr not set up)`]);
  }
  const mine = findBlock(text, SNOWY_BLOCK);
  if (mine.state === 'present' && findBlock(text, RADAR_BLOCK).state === 'absent') {
    if (!mine.text.includes(`"${TREE_CELL}"`)) return refuse(["snowy's sidebar block in config.toml is Slice 8c's (no session tree rows): run `snowy switch sidebar off`, then `on`"]);
    o.out('sidebar: already on (snowy\'s block is in config.toml); to rebuild it, run `snowy switch sidebar off`, then `on`');
    return 0;
  }
  const radar = radarState(paths, ctx.alive);
  if (!radar.installed || radar.enabled === false) return refuse([`herdr-radar (${RADAR_ID}) is ${radar.installed ? 'disabled' : 'not installed'}: its daemon publishes the tokens the rows draw`]);
  if (radar.daemon !== 'running') return refuse([`herdr-radar's daemon is not running (${radar.daemon}): the rows would be blank without it`]);
  let inputs: ReturnType<typeof loadInputs>;
  try {
    inputs = loadInputs(paths);
  } catch (e: any) {
    return refuse([e.message]);
  }
  const plan = planOn(text, inputs.layout, inputs.overlay);
  if (!plan.ok) return refuse(plan.why);
  for (const n of plan.notes) o.err(`${n.startsWith('warning') ? '' : 'sidebar: '}${n}`);
  const issues = configCheck(ctx, text, plan.next);
  if (issues) return refuse(['`herdr config check` finds problems in the result', ...issues]);
  const rec = editText(
    ctx,
    file,
    FEATURE,
    (t) => {
      if (t !== text) throw new Error(`${tilde(file, paths)} changed while snowy was reading it; nothing written`);
      return { text: plan.next, details: { part: 'herdr-sidebar', radar: plan.radar, block: plan.block, what: "herdr-radar's sidebar block → snowy's" }, summary: [`sidebar: ${tilde(file, paths)}: herdr-radar's sidebar block → snowy's block (same tables, plus snowy's cells on each title row and the session tree's rows under it)`] };
    },
    dryRun,
  );
  if (dryRun) {
    radarOrderOff(ctx, true);
    o.out("sidebar: would put snowy's order on herdr's Agents list (agent.view.set, source snowy: workspaces in herdr's order, then each session's tree)");
    return 0;
  }
  if (!rec) return 0;
  const caller = callerFor(ctx);
  try {
    if (caller) {
      const r = await reloadConfig(caller);
      saveReload(ctx, 'on', r);
      if (r.status !== 'applied') {
        await rollback(ctx, rec, text, caller, r);
        return 1;
      }
      o.out('sidebar: herdr reloaded its config: applied');
    } else o.out('sidebar: herdr not reloaded (herdr is never called outside the real home)');
    radarOrderOff(ctx, false);
    if (!caller) {
      o.out("sidebar: herdr's agent order not set (herdr is never called outside the real home)");
      return 0;
    }
    const v = await setView(caller);
    if (v.ok) o.out("sidebar: herdr's Agents list now in snowy's order (workspaces in herdr's order, then each session's tree)");
    else o.err(`warning: sidebar: herdr did not take snowy's order (${v.error ?? 'no answer'}); snowy's daemon sets it when it starts or herdr restarts`);
    return 0;
  } finally {
    if (caller && ctx.herdrCaller === undefined) caller.close?.();
  }
}

/** herdr-radar's order → off (its flag file), journaled with the sidebar piece: it then never sets or clears the list's order. */
function radarOrderOff(ctx: SidebarCtx, dryRun: boolean): void {
  const file = radarOrderFile(ctx.paths);
  editText(
    ctx,
    file,
    FEATURE,
    (t) => {
      if (t?.trim() === 'off') return null;
      const was = t === null ? 'grouped (its default; no flag file)' : JSON.stringify(t.trim());
      return { text: 'off', details: { part: 'herdr-radar-order', before: t, what: "herdr-radar's order → off" }, summary: [`sidebar: ${tilde(file, ctx.paths)}: herdr-radar's order ${was} → off (snowy orders the Agents list; herdr-radar keeps drawing its rows)`] };
    },
    dryRun,
  );
}

/** After `off` or `snowy uninstall` put herdr-radar's block back: reload, release snowy's order, and say how it went. */
export async function reloadAfterOff(ctx: SidebarCtx): Promise<void> {
  const caller = callerFor(ctx);
  if (!caller) return;
  try {
    if (fs.existsSync(herdrConfigPath(ctx.paths))) {
      const r = await reloadConfig(caller);
      saveReload(ctx, 'off', r);
      if (r.status === 'applied') ctx.o.out('sidebar: herdr reloaded its config: applied');
      else ctx.o.err(`warning: sidebar: herdr's reload answered ${r.status}${r.diagnostics.length ? `: ${r.diagnostics.join('; ')}` : ''}; run \`herdr server reload-config\``);
    }
    // only snowy's view goes (herdr clears a view only for its own source); herdr-radar re-sets its own within 15 s
    const v = await clearView(caller);
    if (v.ok) ctx.o.out(`sidebar: snowy's order released${radarOrder(ctx.paths) === 'off' ? " (herdr's own order now)" : " (herdr-radar puts its order back within 15 s)"}`);
    else ctx.o.err(`warning: sidebar: herdr did not release snowy's order (${v.error ?? 'no answer'}); it goes with herdr's next restart`);
  } finally {
    if (ctx.herdrCaller === undefined) caller.close?.();
  }
}

/** Is a sidebar change in effect (so `snowy uninstall` should reload herdr after undoing it)? */
export const sidebarActive = (paths: Paths): boolean => activeRecords(readJournal(paths)).some((r) => r.op === 'edit' && r.details?.feature === FEATURE);

export async function sidebarSwitch(ctx: SidebarCtx, on: boolean, dryRun: boolean): Promise<number> {
  if (on) return sidebarOn(ctx, dryRun);
  const had = sidebarActive(ctx.paths);
  const code = switchOff(ctx, FEATURE, dryRun);
  if (had && !dryRun) await reloadAfterOff(ctx);
  if (had && dryRun) ctx.o.out("sidebar: would release snowy's order on herdr's Agents list (agent.view.clear, source snowy)");
  return code;
}
