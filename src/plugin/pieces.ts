// Slice 3 install pieces, each `snowy switch <piece> on|off [--dry-run]`, journaled with
// the Slice 1 machinery (backup first, byte-for-byte restore when unchanged, otherwise
// only snowy's own part is removed):
//   snowy-plugin-claude  owned keys in ~/.claude/settings.json: the repo's marketplace in
//                        extraKnownMarketplaces (a local directory source) and the plugin in enabledPlugins
//   snowy-plugin-codex   one marked block at the end of ~/.codex/config.toml: [marketplaces.snowy-config]
//                        (a local source) and [plugins."snowy@snowy-config"] enabled = true
//   snowy-agents-codex   the generated ~/.codex/agents/snowy-<name>.toml files
import fs from 'node:fs';
import path from 'node:path';
import { otherCodexHomes, tilde, withCodexHome } from '../core/paths.ts';
import { clone, readTextOrNull } from '../core/jsonfile.ts';
import { removeCreatedDirs } from '../core/journal.ts';
import { editSettings, editText, registerUndo, switchOff, writeEdit } from '../safety/ops.ts';
import type { Ctx, Transform } from '../safety/ops.ts';
import { unifiedDiff } from '../core/diff.ts';
import { checkRepo, CLAUDE_MARKETPLACE, CODEX_AGENT_MARK, CODEX_MARKETPLACE, driftCount, genCodexAgents, MARKETPLACE, PLUGIN, PLUGIN_ID } from './gen.ts';
import { codexBlock, findBlock, findConflicts, blockLines, separatorFor, tomlString } from './toml.ts';
import type { CodexBlock } from './toml.ts';
import { repoPath } from '../core/layout.ts';

export const SLICE3_PIECES = ['snowy-plugin-claude', 'snowy-plugin-codex', 'snowy-agents-codex'] as const;
export type Slice3Piece = (typeof SLICE3_PIECES)[number];

export function isSlice3Piece(s: string): s is Slice3Piece {
  return (SLICE3_PIECES as readonly string[]).includes(s);
}

const exists = (p: string): boolean => {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
};

/** The marketplace source Claude is told about: this repo, as a local directory. */
export const claudeMarketplaceEntry = (repoDir: string): any => ({ source: { source: 'directory', path: repoDir } });

// ---------- snowy-plugin-claude ----------

export type ClaudePluginChange = {
  part: 'claude-plugin';
  marketplace: { created: boolean; prev?: unknown; value: unknown };
  enabled: { created: boolean; prev?: unknown };
  createdKeys: string[];
};

function isObj(v: unknown): v is Record<string, any> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function claudeTransform(ctx: Ctx): Transform {
  const want = claudeMarketplaceEntry(ctx.paths.repoDir);
  return (input) => {
    const data = clone(input);
    const createdKeys: string[] = [];
    for (const k of ['extraKnownMarketplaces', 'enabledPlugins']) {
      if (data[k] === undefined) {
        data[k] = {};
        createdKeys.push(k);
      } else if (!isObj(data[k])) throw new Error(`settings.json "${k}" is not an object; snowy will not touch it`);
    }
    const km = data.extraKnownMarketplaces;
    const ep = data.enabledPlugins;
    const mSame = JSON.stringify(km[MARKETPLACE]) === JSON.stringify(want);
    const eSame = ep[PLUGIN_ID] === true;
    if (mSame && eSame) return { data: input, changed: false, summary: [], details: {} };
    const change: ClaudePluginChange = {
      part: 'claude-plugin',
      marketplace: Object.hasOwn(km, MARKETPLACE) ? { created: false, prev: km[MARKETPLACE], value: want } : { created: true, value: want },
      enabled: Object.hasOwn(ep, PLUGIN_ID) ? { created: false, prev: ep[PLUGIN_ID] } : { created: true },
      createdKeys,
    };
    km[MARKETPLACE] = want;
    ep[PLUGIN_ID] = true;
    const summary = [
      `snowy-plugin-claude: ${mSame ? 'keep' : change.marketplace.created ? 'add' : 'repoint'} extraKnownMarketplaces["${MARKETPLACE}"] -> directory ${tilde(ctx.paths.repoDir, ctx.paths)}`,
      `snowy-plugin-claude: ${eSame ? 'keep' : 'set'} enabledPlugins["${PLUGIN_ID}"] = true`,
    ];
    return { data, changed: true, summary, details: { ...change, what: `${PLUGIN_ID} marketplace and plugin enabled` } };
  };
}

registerUndo('claude-plugin', {
  json: (input, rec) => {
    const data = clone(input);
    const c = rec.details as ClaudePluginChange;
    const notes: string[] = [];
    const km = data.extraKnownMarketplaces;
    if (isObj(km) && JSON.stringify(km[MARKETPLACE]) === JSON.stringify(c.marketplace.value)) {
      if (c.marketplace.created) delete km[MARKETPLACE];
      else km[MARKETPLACE] = c.marketplace.prev;
      notes.push(`extraKnownMarketplaces["${MARKETPLACE}"] ${c.marketplace.created ? 'removed' : 'restored'}`);
    } else notes.push(`extraKnownMarketplaces["${MARKETPLACE}"] was changed since; left as is`);
    const ep = data.enabledPlugins;
    if (isObj(ep) && ep[PLUGIN_ID] === true) {
      if (c.enabled.created) delete ep[PLUGIN_ID];
      else ep[PLUGIN_ID] = c.enabled.prev;
      notes.push(`enabledPlugins["${PLUGIN_ID}"] ${c.enabled.created ? 'removed' : 'restored'}`);
    } else notes.push(`enabledPlugins["${PLUGIN_ID}"] was changed since; left as is`);
    for (const k of c.createdKeys) if (isObj(data[k]) && Object.keys(data[k]).length === 0) delete data[k];
    return { data, note: notes.join('; ') };
  },
});

function requireMarketplace(ctx: Ctx, rel: string, piece: string): boolean {
  const f = path.join(ctx.paths.repoDir, rel);
  if (fs.existsSync(f)) return true;
  ctx.o.err(`snowy: ${piece}: ${f} is missing; run \`snowy gen\` in the snowy-config repo first. Nothing was changed.`);
  return false;
}

function claudeOn(ctx: Ctx, dryRun: boolean): number {
  const { paths, o } = ctx;
  if (!exists(paths.claudeDir)) {
    o.out(`snowy-plugin-claude: ${tilde(paths.claudeDir, paths)} does not exist (Claude Code not set up); skipped`);
    return 0;
  }
  if (!requireMarketplace(ctx, CLAUDE_MARKETPLACE, 'snowy-plugin-claude')) return 1;
  const rec = editSettings(ctx, 'snowy-plugin-claude', claudeTransform(ctx), dryRun);
  if (rec) o.out(`snowy-plugin-claude: Claude Code registers the marketplace in the background at the next session start; run /reload-plugins there (or start another session) to load /snowy:*`);
  return 0;
}

// ---------- snowy-plugin-codex ----------

export function codexPluginBlock(repoDir: string): CodexBlock {
  return codexBlock('snowy-plugin-codex', [
    `# The ${PLUGIN} plugin from snowy-config's own marketplace ($${PLUGIN}:plan, …).`,
    '# Owned by snowy: `snowy switch snowy-plugin-codex off` removes this block.',
    `[marketplaces.${MARKETPLACE}]`,
    'source_type = "local"',
    `source = ${tomlString(repoDir)}`,
    '',
    `[plugins.${tomlString(PLUGIN_ID)}]`,
    'enabled = true',
  ]);
}

export const CODEX_TABLES = [
  ['marketplaces', MARKETPLACE],
  ['plugins', PLUGIN_ID],
];

export type CodexConfigChange = { part: 'codex-config'; created: boolean; sep: string; block: string; replaced?: string };

function codexConfigOn(ctx: Ctx, dryRun: boolean): number {
  const { paths, o } = ctx;
  const name = tilde(paths.codexConfig, paths);
  if (!exists(paths.codexDir)) {
    o.out(`snowy-plugin-codex: ${tilde(paths.codexDir, paths)} does not exist (Codex not set up); skipped`);
    return 0;
  }
  if (!requireMarketplace(ctx, CODEX_MARKETPLACE, 'snowy-plugin-codex')) return 1;
  const b = codexPluginBlock(paths.repoDir);
  let text: string | null = null;
  try {
    text = fs.readFileSync(paths.codexConfig, 'utf8');
  } catch (e: any) {
    if (e.code !== 'ENOENT') throw e;
  }
  const cur = text ?? '';
  const found = findBlock(cur, b);
  if (found.state === 'broken') {
    o.err(`snowy: ${name}: snowy's block is damaged (${found.why}); fix or remove the "# snowy:" lines by hand. Nothing was changed.`);
    return 1;
  }
  const conflicts = findConflicts(cur, CODEX_TABLES, blockLines(cur, b));
  if (conflicts.length) {
    o.err(`snowy: ${name} already configures the ${PLUGIN_ID} plugin or its marketplace outside snowy's block (${conflicts.map((c) => `line ${c.line}: ${c.what}`).join('; ')}). Remove those lines (or \`codex plugin marketplace remove ${MARKETPLACE}\`) and run \`snowy switch snowy-plugin-codex on\` again; nothing was changed.`);
    return 1;
  }
  if (found.state === 'present' && found.text === b.text) {
    o.out(`snowy-plugin-codex: nothing to change in ${name}`);
    return 0;
  }
  editText(
    ctx,
    paths.codexConfig,
    'snowy-plugin-codex',
    (t) => {
      const before = t ?? '';
      if (found.state === 'present') {
        const next = before.slice(0, found.start) + b.text + before.slice(found.stop);
        return { text: next, details: { part: 'codex-config', created: false, sep: '', block: b.text, replaced: found.text, what: 'config.toml block updated' }, summary: [`snowy-plugin-codex: update snowy's block in ${name}`] };
      }
      const sep = separatorFor(before);
      return {
        text: before + sep + b.text,
        details: { part: 'codex-config', created: t === null, sep, block: b.text, what: `config.toml block ${t === null ? 'created' : 'added'}` },
        summary: [`snowy-plugin-codex: ${t === null ? 'create' : 'append a marked block to'} ${name}: marketplace ${MARKETPLACE} (local ${tilde(paths.repoDir, paths)}) and ${PLUGIN_ID} enabled`],
      };
    },
    dryRun,
  );
  if (!dryRun) o.out(`snowy-plugin-codex: Codex copies the plugin into its cache at its next start ($${PLUGIN}:plan …); \`codex plugin list\` shows it`);
  return 0;
}

registerUndo('codex-config', {
  text: (text, rec) => {
    const c = rec.details as CodexConfigChange;
    if (c.replaced !== undefined) {
      if (!text.includes(c.block)) return { text, note: "snowy's block was changed since; left as is" };
      return { text: text.replace(c.block, () => c.replaced!), note: "put snowy's earlier block back" };
    }
    if (text.includes(c.sep + c.block)) {
      const next = text.replace(c.sep + c.block, '');
      return { text: c.created && next === '' ? null : next, note: "removed snowy's block" };
    }
    const b = { begin: c.block.split('\n')[0], end: c.block.split('\n').at(-2)!, name: '', text: c.block };
    const f = findBlock(text, b);
    if (f.state !== 'present') return { text, note: "snowy's block is already gone" };
    return { text: text.slice(0, f.start) + text.slice(f.stop), note: "removed snowy's block (it was edited since)" };
  },
});

// ---------- snowy-agents-codex ----------

export type AgentFileState = { name: string; file: string; state: 'current' | 'missing' | 'drifted' | 'not-ours' };

export function codexAgentStates(ctx: { paths: Ctx['paths'] }): { files: AgentFileState[]; extra: string[] } {
  const { paths } = ctx;
  const gen = genCodexAgents(paths.repoDir);
  const files = gen.map((g) => {
    const file = path.join(paths.codexAgentsDir, g.rel);
    const cur = readTextOrNull(file);
    const state: AgentFileState['state'] = cur === null ? 'missing' : cur === g.text ? 'current' : cur.startsWith(CODEX_AGENT_MARK) ? 'drifted' : 'not-ours';
    return { name: g.rel, file, state };
  });
  let extra: string[] = [];
  try {
    const want = new Set(gen.map((g) => g.rel));
    extra = fs.readdirSync(paths.codexAgentsDir).filter((n) => n.startsWith(`${PLUGIN}-`) && n.endsWith('.toml') && !want.has(n)).sort();
  } catch {
    /* no folder */
  }
  return { files, extra };
}

function agentsOn(ctx: Ctx, dryRun: boolean): number {
  const { paths, o } = ctx;
  if (!exists(paths.codexDir)) {
    o.out(`snowy-agents-codex: ${tilde(paths.codexDir, paths)} does not exist (Codex not set up); skipped`);
    return 0;
  }
  const gen = new Map(genCodexAgents(paths.repoDir).map((g) => [g.rel, g.text]));
  const { files, extra } = codexAgentStates(ctx);
  const createdDirs = exists(paths.codexAgentsDir) ? [] : [paths.codexAgentsDir];
  let code = 0;
  for (const f of files) {
    const name = tilde(f.file, paths);
    if (f.state === 'current') {
      o.out(`snowy-agents-codex: ${name} is current`);
      continue;
    }
    if (f.state === 'not-ours') {
      o.err(`snowy: refusing to replace ${name}: it exists and wasn't written by snowy. Move it away and run \`snowy switch snowy-agents-codex on\` again.`);
      code = 1;
      continue;
    }
    const before = f.state === 'missing' ? null : fs.readFileSync(f.file, 'utf8');
    const text = gen.get(f.name)!;
    o.out(`snowy-agents-codex: ${dryRun ? 'would ' : ''}${before === null ? 'write' : 'update'} ${name}`);
    if (dryRun) {
      const d = unifiedDiff(before ?? '', text, `a/${name}`, `b/${name}`);
      if (d) o.out(d.trimEnd());
      continue;
    }
    writeEdit(ctx, f.file, 'snowy-agents-codex', before, text, 0o644, { part: 'codex-agent', agent: f.name, createdDirs, what: `${f.name} ${before === null ? 'written' : 'updated'}` });
  }
  for (const n of extra) o.err(`warning: snowy-agents-codex: ${tilde(path.join(paths.codexAgentsDir, n), paths)} is not generated any more; remove it by hand if snowy wrote it`);
  return code;
}

registerUndo('codex-agent', {
  leaveNote: 'it was edited after snowy wrote it',
  afterRestore: (ctx, rec, dryRun) => {
    if (dryRun) return;
    removeCreatedDirs(rec.details?.createdDirs);
  },
});

// ---------- dispatch ----------

/** A Codex piece runs once per Codex home, as `CODEX_HOME=<home> snowy …` would; off undoes every home's records. */
const everyCodexHome = (on: (ctx: Ctx, dryRun: boolean) => number) => (ctx: Ctx, dryRun: boolean): number => {
  let code = on(ctx, dryRun);
  for (const dir of otherCodexHomes(ctx.paths)) if (!code) code = on({ ...ctx, paths: withCodexHome(ctx.paths, dir) }, dryRun);
  return code;
};

const ON: Record<Slice3Piece, (ctx: Ctx, dryRun: boolean) => number> = {
  'snowy-plugin-claude': claudeOn,
  'snowy-plugin-codex': everyCodexHome(codexConfigOn),
  'snowy-agents-codex': everyCodexHome(agentsOn),
};

export function slice3Switch(ctx: Ctx, piece: Slice3Piece, on: boolean, dryRun: boolean): number {
  return on ? ON[piece](ctx, dryRun) : switchOff(ctx, piece, dryRun);
}

/** Every piece in order; stops at the first failure. Warns when the repo's generated plugin files are stale. */
/** A repo from before Slice 3 (no routing.json) has nothing for `snowy install` to apply here. */
export function hasSlice3Content(repoDir: string): boolean {
  return fs.existsSync(repoPath(repoDir, 'routing')) || fs.existsSync(path.join(repoDir, 'content', 'routing.json'));
}

export function applySlice3(ctx: Ctx, dryRun: boolean): number {
  try {
    const d = checkRepo(ctx.paths.repoDir);
    if (driftCount(d)) ctx.o.err(`warning: the generated plugin files in ${ctx.paths.repoDir} differ from their sources (${driftCount(d)} files); run \`snowy gen\` there`);
  } catch (e: any) {
    ctx.o.err(`warning: could not check the generated plugin files: ${e.message}`);
  }
  for (const p of SLICE3_PIECES) {
    const code = ON[p](ctx, dryRun);
    if (code) return code;
  }
  return 0;
}
