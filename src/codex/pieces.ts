// Slice 11, Codex parity and the personal Codex home. Each piece is a journaled
// `snowy switch <piece> on|off [--dry-run]` over both Codex homes (work: $CODEX_HOME, default
// ~/.codex; personal: ~/.codex-personal), generated from codex/ (Slice 1's backup and
// journal; off restores the file when it is unchanged, else takes out only snowy's part):
//   codex-perms  a marked block above the first table of config.toml: default_permissions = "snowy"
//                and [permissions.snowy] (extends :workspace with the internet on; reads as in Codex's defaults)
//   codex-env    opt-in (install skips it: stricter than Codex's defaults): the `envguard` consumer in pipeline.json (Codex PreToolUse denies direct .env
//                reads, pointing to `snowy env`) and <home>/rules/snowy.rules (forbids the reveal)
//   codex-trust  drops the [projects."<path>"] trust entries in codex/untrust.txt (plus the
//                overlay's, in both homes) and every entry whose folder no longer exists
//   codex-stale  drops keys Codex no longer reads or only warns about (features.js_repl,
//                features.multi_agent) and hook trust whose hooks file is gone ([hooks.state."…"])
//   codex-ui     a marked block in [tui]: status_line and notifications
//   codexp       ~/.local/bin/codexp, which runs codex with CODEX_HOME=~/.codex-personal
import fs from 'node:fs';
import path from 'node:path';
import { tilde } from '../core/paths.ts';
import type { Paths } from '../core/paths.ts';
import { clone, readJson, readTextOrNull } from '../core/jsonfile.ts';
import { isSnowyCodex } from '../pipeline/install.ts';
import { activeRecords, featureOn, missingDirs, readJournal, removeCreatedDirs } from '../core/journal.ts';
import { editSettings, editText, registerUndo, switchOff, writeEdit } from '../safety/ops.ts';
import type { Ctx, Transform } from '../safety/ops.ts';
import { readPipelineConfig } from '../daemon/config.ts';
import { reloadDaemon } from '../daemon/control.ts';
import { unifiedDiff } from '../core/diff.ts';
import { blockLines, findBlock, findConflicts } from '../plugin/toml.ts';
import type { CodexBlock } from '../plugin/toml.ts';
import { cutLines, placeBlock, restoreCuts, sections, unplaceBlock } from './cfgtoml.ts';
import type { BlockChange, Cut, Placement, Section } from './cfgtoml.ts';
import { exists, expand, homes, list, PERMS_CONFLICTS, permsBlock, rulesText, RULES_OWNED, tuiBlockFor } from './content.ts';
import type { Home } from './content.ts';
import { repoPath } from '../core/layout.ts';

export const SLICE11_PIECES = ['codex-stale', 'codex-trust', 'codex-perms', 'codex-ui', 'codex-env', 'codexp'] as const;
export type Slice11Piece = (typeof SLICE11_PIECES)[number];
export const isSlice11Piece = (s: string): s is Slice11Piece => (SLICE11_PIECES as readonly string[]).includes(s);

export type Slice11Ctx = Ctx & { env?: NodeJS.ProcessEnv };

// ---------- marked blocks (codex-perms, codex-ui) ----------

registerUndo('codex11-block', { text: (text, rec) => unplaceBlock(text, rec.details as BlockChange) });

function blockOn(ctx: Ctx, piece: Slice11Piece, h: Home, b: CodexBlock, where: Placement, conflicts: string[][], dryRun: boolean): number {
  const name = tilde(h.config, ctx.paths);
  const cur = readTextOrNull(h.config) ?? '';
  const found = findConflicts(cur, conflicts, blockLines(cur, b));
  if (found.length) {
    ctx.o.err(`snowy: ${piece}: ${name} already sets ${found.map((c) => `line ${c.line}: ${c.what}`).join('; ')} outside snowy's block. Remove ${found.length === 1 ? 'it' : 'them'} (or keep your own and leave ${piece} off); nothing was changed there.`);
    return 1;
  }
  const f = findBlock(cur, b);
  if (f.state === 'broken') {
    ctx.o.err(`snowy: ${name}: snowy's ${piece} block is damaged (${f.why}); fix or remove its "# snowy:" lines by hand. Nothing was changed there.`);
    return 1;
  }
  editText(
    ctx,
    h.config,
    piece,
    (t) => {
      const before = t ?? '';
      const now = findBlock(before, b);
      if (now.state === 'present' && now.text === b.text) return null;
      const earlier = activeRecords(readJournal(ctx.paths)).filter((x) => x.target === h.config && x.details?.part === 'codex11-block' && x.details.piece === piece).map((x) => String(x.details.block));
      const r = placeBlock(before, b, where, earlier);
      if ('error' in r) throw new Error(`${name}: ${r.error}`);
      const change: BlockChange = { piece, inserted: r.inserted, block: b.text, ...(r.replaced !== undefined ? { replaced: r.replaced } : {}) };
      return { text: r.text, details: { part: 'codex11-block', home: h.kind, ...change, what: `${piece} block in the ${h.kind} home` }, summary: [`${piece}: ${r.replaced !== undefined ? 'update' : t === null ? 'create' : 'add'} snowy's block in ${name}`] };
    },
    dryRun,
  );
  return 0;
}

// ---------- removed lines (codex-trust, codex-stale) ----------

registerUndo('codex11-cut', {
  text: (text, rec) => {
    const r = restoreCuts(text, rec.details.cuts as Cut[]);
    return { text: r.text, note: `put back ${r.restored.join(', ') || 'nothing'}${r.skipped.length ? `; left out ${r.skipped.join(', ')}` : ''}` };
  },
});

function cutOn(ctx: Ctx, piece: Slice11Piece, h: Home, pick: (text: string) => { tables: Section[]; keys: { line: number; label: string }[]; notes?: string[] }, dryRun: boolean): void {
  editText(
    ctx,
    h.config,
    piece,
    (t) => {
      if (t === null) return null;
      const { tables, keys, notes = [] } = pick(t);
      if (!tables.length && !keys.length) return null;
      const r = cutLines(t, tables, keys);
      const home = ctx.paths.home;
      const labels = r.cuts
        .map((c) => c.label)
        .join(', ')
        .replaceAll(`"${home}/`, '"~/')
        .replaceAll(`"${home}"`, '"~"');
      return { text: r.text, details: { part: 'codex11-cut', piece, home: h.kind, cuts: r.cuts, what: `${piece}: removed ${labels} (${h.kind} home)` }, summary: [`${piece}: remove from ${tilde(h.config, ctx.paths)}: ${labels}`, ...notes] };
    },
    dryRun,
  );
}

/** A trust entry whose folder no longer exists (an absolute or `~` path with nothing there). */
export function trustGone(paths: Paths, p: string): boolean {
  const abs = expand(p, paths);
  return path.isAbsolute(abs) && !exists(abs);
}

/** [projects."<path>"] tables whose path is in the untrust list (either spelling, `~` or absolute), or whose folder is gone. */
export function untrustTables(paths: Paths, h: Home, text: string): Section[] {
  const drop = new Set(list(paths, 'untrust.txt', h.kind).map((p) => path.resolve(expand(p, paths))));
  return sections(text).secs.filter((s) => s.path.length === 2 && s.path[0] === 'projects' && (drop.has(path.resolve(expand(s.path[1], paths))) || trustGone(paths, s.path[1])));
}

function trustPick(paths: Paths, h: Home, text: string): { tables: Section[]; keys: { line: number; label: string }[]; notes: string[] } {
  const tables = untrustTables(paths, h, text);
  const gone = tables.filter((s) => trustGone(paths, s.path[1])).map((s) => tilde(expand(s.path[1], paths), paths));
  return { tables, keys: [], notes: gone.length ? [`  (folder gone: ${gone.join(', ')})`] : [] };
}

/** Trusted project paths that stay (for doctor and the report). */
export function keptTrust(paths: Paths, h: Home, text: string): string[] {
  const gone = new Set(untrustTables(paths, h, text).map((s) => s.path[1]));
  return sections(text)
    .secs.filter((s) => s.path.length === 2 && s.path[0] === 'projects' && !gone.has(s.path[1]))
    .map((s) => s.path[1]);
}

/** A [hooks.state."<source>:<event>:<group>:<handler>"] key whose hooks file is gone. */
export function hookTrustStale(h: Home, key: string): boolean {
  const parts = key.split(':');
  if (parts.length < 4) return false;
  const source = parts.slice(0, -3).join(':');
  if (path.isAbsolute(source)) return !exists(source);
  const m = /^([^@:/]+)@([^:/]+):(.+)$/.exec(source);
  if (!m) return false;
  const [, plugin, market, rel] = m;
  const dir = path.join(h.dir, 'plugins', 'cache', market, plugin);
  let versions: string[] = [];
  try {
    versions = fs.readdirSync(dir);
  } catch {
    return true;
  }
  return !versions.some((v) => exists(path.join(dir, v, rel)));
}

export function staleItems(paths: Paths, h: Home, text: string): { tables: Section[]; keys: { line: number; label: string }[] } {
  const { secs } = sections(text);
  const keys: { line: number; label: string }[] = [];
  for (const dotted of list(paths, 'stale.txt', h.kind)) {
    const want = dotted.split('.');
    for (const s of secs) {
      for (const k of s.keys) {
        const full = [...s.path, ...k.key];
        if (full.join('\0') === want.join('\0')) keys.push({ line: k.line, label: dotted });
      }
    }
  }
  const tables = secs.filter((s) => s.path.length === 3 && s.path[0] === 'hooks' && s.path[1] === 'state' && hookTrustStale(h, s.path[2]));
  return { tables, keys };
}

// ---------- whole files (rules/snowy.rules, codexp) ----------

registerUndo('codex11-file', {
  leaveNote: 'it was edited after snowy wrote it',
  afterRestore: (_ctx, rec, dryRun) => {
    if (!dryRun) removeCreatedDirs(rec.details?.createdDirs);
  },
});

function fileOn(ctx: Ctx, piece: Slice11Piece, file: string, text: string, mark: string, mode: number, dryRun: boolean): number {
  const { paths, o } = ctx;
  const name = tilde(file, paths);
  let st: fs.Stats | null = null;
  try {
    st = fs.lstatSync(file);
  } catch {
    /* absent */
  }
  const before = st ? (st.isFile() ? fs.readFileSync(file, 'utf8') : null) : null;
  if (st && (!st.isFile() || !before!.startsWith(mark))) {
    o.err(`snowy: refusing to replace ${name}: it exists and snowy did not write it. Move it away and run \`snowy switch ${piece} on\` again; nothing was changed there.`);
    return 1;
  }
  if (before === text) {
    o.out(`${piece}: ${name} is current`);
    return 0;
  }
  o.out(`${piece}: ${dryRun ? 'would ' : ''}${before === null ? 'write' : 'update'} ${name}`);
  if (dryRun) {
    const d = unifiedDiff(before ?? '', text, `a/${name}`, `b/${name}`);
    if (d) o.out(d.trimEnd());
    return 0;
  }
  const createdDirs = missingDirs(path.dirname(file));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeEdit(ctx, file, piece, before, text, mode, { part: 'codex11-file', piece, createdDirs, what: `${path.basename(file)} ${before === null ? 'written' : 'updated'}` });
  return 0;
}

const shq = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;
export const CODEXP_MARK = '#!/bin/sh\n# snowy: codexp';

export function codexpText(paths: Paths): string {
  return [
    '#!/bin/sh',
    '# snowy: codexp runs Codex with the personal home. Written by `snowy switch codexp on`;',
    '# `snowy switch codexp off` removes it. No shell rc edits: CODEX_HOME is set for this run only.',
    `CODEX_HOME=${shq(paths.codexPersonalDir)}`,
    'export CODEX_HOME',
    'if [ ! -d "$CODEX_HOME" ]; then',
    '  echo "codexp: $CODEX_HOME does not exist (Codex needs the folder to exist)" >&2',
    '  exit 1',
    'fi',
    'exec codex "$@"',
    '',
  ].join('\n');
}

// ---------- pipeline.json: the envguard consumer ----------

const CONSUMER = 'envguard';

function consumerOn(createdDirs: string[]): Transform {
  return (input) => {
    const data = clone(input) ?? {};
    if (typeof data !== 'object' || Array.isArray(data)) throw new Error('pipeline.json is not a JSON object; snowy will not touch it');
    if (data.consumers !== undefined && (typeof data.consumers !== 'object' || Array.isArray(data.consumers) || data.consumers === null)) throw new Error('pipeline.json "consumers" is not an object; snowy will not touch it');
    const createdConsumers = data.consumers === undefined;
    data.consumers ??= {};
    const prev = Object.hasOwn(data.consumers, CONSUMER) ? data.consumers[CONSUMER] : undefined;
    if (prev === true) return { data, changed: false, summary: [], details: {} };
    data.consumers[CONSUMER] = true;
    return {
      data,
      changed: true,
      summary: [`codex-env: turn on the ${CONSUMER} consumer in pipeline.json (Codex PreToolUse: direct .env reads point to \`snowy env\`)`],
      details: { part: 'pipeline-envguard', hadPrev: prev !== undefined, prev: prev ?? null, createdConsumers, ...(createdDirs.length ? { createdDirs } : {}), what: `${CONSUMER} consumer on` },
    };
  };
}

registerUndo('pipeline-envguard', {
  json: (input, rec) => {
    const data = clone(input);
    if (data?.consumers && typeof data.consumers === 'object') {
      if (rec.details.hadPrev) data.consumers[CONSUMER] = rec.details.prev;
      else delete data.consumers[CONSUMER];
      if (rec.details.createdConsumers && Object.keys(data.consumers).length === 0) delete data.consumers;
    }
    return { data, note: `the ${CONSUMER} consumer switch is back as it was` };
  },
  afterRestore: (_ctx, rec, dryRun) => {
    if (!dryRun) removeCreatedDirs(rec.details.createdDirs);
  },
});

/** snowy's PreToolUse entry in a Codex hooks.json (the .env guard needs it; `snowy switch pipeline on` writes it). */
export function hasPreToolHook(file: string): boolean {
  try {
    const groups = readJson(file).data?.hooks?.PreToolUse;
    return Array.isArray(groups) && groups.some((g: any) => Array.isArray(g?.hooks) && g.hooks.some(isSnowyCodex));
  } catch {
    return false;
  }
}

// ---------- the switches ----------

/** Run `fn` for each Codex home that exists; a missing home is skipped with a note. */
function eachHome(ctx: Ctx, piece: Slice11Piece, fn: (h: Home) => number | void): number {
  let code = 0;
  for (const h of homes(ctx.paths)) {
    if (!exists(h.dir)) {
      ctx.o.out(`${piece}: ${tilde(h.dir, ctx.paths)} does not exist (no ${h.kind} Codex home); skipped`);
      continue;
    }
    code = (fn(h) || 0) || code;
  }
  return code;
}

async function envOn(ctx: Slice11Ctx, dryRun: boolean): Promise<number> {
  const { paths, o } = ctx;
  const cfg = readPipelineConfig(paths);
  if (cfg.error) {
    o.err(`snowy: ${cfg.error}; fix it first`);
    return 1;
  }
  const rules = rulesText(paths);
  if (!featureOn(paths, 'pipeline')) o.err('warning: codex-env: the event pipeline is not on yet (`snowy switch pipeline on`); the .env guard starts once it is');
  editSettings(ctx, 'codex-env', consumerOn(fs.existsSync(paths.pipelineConfig) ? [] : missingDirs(path.dirname(paths.pipelineConfig))), dryRun, paths.pipelineConfig);
  const code = eachHome(ctx, 'codex-env', (h) => {
    const c = fileOn(ctx, 'codex-env', h.rules, rules, RULES_OWNED, 0o644, dryRun);
    if (h.kind === 'personal' && !c && !hasPreToolHook(h.hooks)) o.out(`codex-env: note: ${tilde(h.hooks, paths)} has no snowy hooks yet (\`snowy switch pipeline on\` adds them), so the .env guard (PreToolUse) does not run in the personal home; its rules file does`);
    return c;
  });
  if (dryRun) o.out('codex-env: would ask a running daemon to re-read its switches');
  else await reloadDaemon(paths, o, 'codex-env');
  return code;
}

const ON: Record<Slice11Piece, (ctx: Slice11Ctx, dryRun: boolean) => number | Promise<number>> = {
  'codex-perms': (ctx, dryRun) => eachHome(ctx, 'codex-perms', (h) => blockOn(ctx, 'codex-perms', h, permsBlock(), { at: 'before-first-table' }, PERMS_CONFLICTS, dryRun)),
  'codex-ui': (ctx, dryRun) =>
    eachHome(ctx, 'codex-ui', (h) => {
      const { block, keys, headed } = tuiBlockFor(ctx.paths, readTextOrNull(h.config) ?? '');
      return blockOn(ctx, 'codex-ui', h, block, headed ? { at: 'end' } : { at: 'after-header', header: 'tui' }, keys.map((k) => ['tui', ...k.split('.')]), dryRun);
    }),
  'codex-trust': (ctx, dryRun) => eachHome(ctx, 'codex-trust', (h) => cutOn(ctx, 'codex-trust', h, (t) => trustPick(ctx.paths, h, t), dryRun)),
  'codex-stale': (ctx, dryRun) => eachHome(ctx, 'codex-stale', (h) => cutOn(ctx, 'codex-stale', h, (t) => staleItems(ctx.paths, h, t), dryRun)),
  'codex-env': envOn,
  codexp: (ctx, dryRun) => {
    if (!exists(ctx.paths.codexPersonalDir)) ctx.o.err(`warning: codexp: ${tilde(ctx.paths.codexPersonalDir, ctx.paths)} does not exist yet; codexp says so until it does`);
    return fileOn(ctx, 'codexp', ctx.paths.codexpPath, codexpText(ctx.paths), CODEXP_MARK, 0o755, dryRun);
  },
};

export async function slice11Switch(ctx: Slice11Ctx, piece: Slice11Piece, on: boolean, dryRun: boolean): Promise<number> {
  if (on) {
    const code = await ON[piece](ctx, dryRun);
    if (!dryRun && !code && ['codex-perms', 'codex-ui', 'codex-env'].includes(piece)) ctx.o.out(`${piece}: Codex reads it at its next start; sessions already running keep their settings`);
    return code;
  }
  const code = switchOff(ctx, piece, dryRun);
  if (piece === 'codex-env') {
    if (!dryRun) await reloadDaemon(ctx.paths, ctx.o, 'codex-env');
    else if (fs.existsSync(ctx.paths.pipelineConfig)) ctx.o.out('codex-env: would ask a running daemon to re-read its switches');
  }
  return code;
}

/** A repo from before Slice 11 (no codex/untrust.txt) has nothing for `snowy install` to apply here. */
export function hasSlice11Content(repoDir: string): boolean {
  return fs.existsSync(repoPath(repoDir, 'codex', 'untrust.txt')) || fs.existsSync(path.join(repoDir, 'content', 'codex', 'untrust.txt'));
}

/** Every piece, in order; stops at the first failure. */
/** Every piece but codex-env, which is opt-in (its .env guard is stricter than Codex's defaults). */
export async function applySlice11(ctx: Slice11Ctx, dryRun: boolean): Promise<number> {
  for (const p of SLICE11_PIECES.filter((x) => x !== 'codex-env')) {
    const code = await ON[p](ctx, dryRun);
    if (code) return code;
  }
  return 0;
}
