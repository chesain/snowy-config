// Slice 8 install piece: `snowy switch tree on|off [--dry-run]`, `snowy apply slice8`.
//   1. pipeline.json   consumers.sessions = true (the sessions consumer is off by default)
//   2. herdr           `herdr plugin link <repo>/adapters/herdr-plugin` (registry backed up first;
//                      herdr runs only in the real home)
//   3. config.toml     ~/.config/herdr/config.toml: the agent-board popup key (prefix+d) and its
//                      tab-bar `--summary` poller now run `snowy tree` (herdrconf.ts)
// Every write is backed up and journaled; `off` undoes them newest first, after
// `herdr plugin unlink snowy`.
import fs from 'node:fs';
import path from 'node:path';
import type { Paths } from '../core/paths.ts';
import { tilde } from '../core/paths.ts';
import { clone, fileSha } from '../core/jsonfile.ts';
import { appendRecord, newId, saveBackup } from '../core/journal.ts';
import { editSettings, editText, now, registerUndo, switchOff } from '../slice1/ops.ts';
import type { Ctx, Transform } from '../slice1/ops.ts';
import { callHerdr, herdrFor } from '../slice2/herdr.ts';
import { daemonState } from '../daemon/control.ts';
import { readPipelineConfig } from '../daemon/config.ts';
import type { ConfChange } from './herdrconf.ts';
import { applyHerdrConfig, planHerdrConfig, revertHerdrConfig, snowyCommand } from './herdrconf.ts';

export const FEATURE = 'tree';
export const PLUGIN_ID = 'snowy';

export type Slice8Ctx = Ctx & { env?: NodeJS.ProcessEnv; node?: string };

export const herdrConfigPath = (paths: Paths): string => path.join(paths.home, '.config', 'herdr', 'config.toml');
export const pluginDir = (paths: Paths): string => path.join(paths.repoDir, 'adapters', 'herdr-plugin');
export const mainTs = (paths: Paths): string => path.join(paths.repoDir, 'src', 'cli', 'main.ts');

// ---------- 1. the consumer switch ----------

export function sessionsOnTransform(): Transform {
  return (input) => {
    const data = clone(input) ?? {};
    if (data.consumers !== undefined && (typeof data.consumers !== 'object' || Array.isArray(data.consumers) || data.consumers === null)) throw new Error('pipeline.json "consumers" is not an object; snowy will not touch it');
    const createdConsumers = data.consumers === undefined;
    data.consumers ??= {};
    const prev = Object.hasOwn(data.consumers, 'sessions') ? data.consumers.sessions : undefined;
    if (prev === true) return { data, changed: false, summary: [], details: {} };
    data.consumers.sessions = true;
    return { data, changed: true, summary: [`tree: turn on the sessions consumer in pipeline.json${prev === false ? ' (was off)' : ''}`], details: { part: 'pipeline-sessions', prev: prev === undefined ? null : prev, hadPrev: prev !== undefined, createdConsumers, what: 'sessions consumer on' } };
  };
}

registerUndo('pipeline-sessions', {
  json: (input, rec) => {
    const data = clone(input);
    if (data?.consumers && typeof data.consumers === 'object') {
      if (rec.details.hadPrev) data.consumers.sessions = rec.details.prev;
      else delete data.consumers.sessions;
      if (rec.details.createdConsumers && Object.keys(data.consumers).length === 0) delete data.consumers;
    }
    return { data, note: 'the sessions consumer switch is back as it was' };
  },
});

// ---------- 2. the herdr plugin ----------

export function snowyPluginState(paths: Paths): { state: 'linked' | 'not linked' | 'no registry' | 'unreadable'; root?: string; enabled?: boolean } {
  let list: any;
  try {
    list = JSON.parse(fs.readFileSync(paths.herdrPlugins, 'utf8'));
  } catch (e: any) {
    return { state: e.code === 'ENOENT' ? 'no registry' : 'unreadable' };
  }
  if (!Array.isArray(list)) return { state: 'unreadable' };
  const e = list.find((x: any) => x?.plugin_id === PLUGIN_ID);
  if (!e) return { state: 'not linked' };
  return { state: 'linked', root: typeof e.plugin_root === 'string' ? e.plugin_root : undefined, enabled: e.enabled === true };
}

function linkPlugin(ctx: Slice8Ctx, dryRun: boolean): number {
  const { paths, o } = ctx;
  const dir = pluginDir(paths);
  const reg = tilde(paths.herdrPlugins, paths);
  if (!fs.existsSync(path.join(dir, 'herdr-plugin.toml'))) {
    o.err(`warning: tree: ${tilde(dir, paths)}/herdr-plugin.toml is missing; herdr plugin not linked`);
    return 0;
  }
  const st = snowyPluginState(paths);
  if (st.state === 'unreadable') {
    o.err(`snowy: ${reg} is not a JSON list; not touching herdr plugins`);
    return 1;
  }
  if (st.state === 'linked') {
    o.out(`tree: herdr plugin ${PLUGIN_ID} is already linked${st.root && st.root !== dir ? ` (from ${st.root}, not ${tilde(dir, paths)})` : ''}`);
    return 0;
  }
  const run = herdrFor(paths, ctx.herdr);
  if (!run) {
    o.out('tree: herdr plugin: skipped: herdr is never run outside the real home (SNOWY_HOME is a trial home)');
    return 0;
  }
  o.out(`tree: ${dryRun ? 'would back up' : 'back up'} ${reg}, then run \`herdr plugin link ${tilde(dir, paths)}\``);
  if (dryRun) return 0;
  const id = newId(now(ctx));
  const b = saveBackup(paths, id, paths.herdrPlugins);
  const r = callHerdr(run, ['plugin', 'link', dir]);
  if (!r.ok) {
    fs.rmSync(path.join(paths.backupsDir, id), { recursive: true, force: true });
    if (r.missing) {
      o.out(`tree: herdr plugin: skipped: ${r.why}`);
      return 0;
    }
    o.err(`snowy: ${r.why}`);
    return 1;
  }
  appendRecord(paths, { id, ts: now(ctx).toISOString(), op: 'edit', target: paths.herdrPlugins, backup: b.backup, sha_before: b.sha, sha_after: fileSha(paths.herdrPlugins), details: { feature: FEATURE, action: 'on', part: 'herdr-link', mode: b.mode, plugin: PLUGIN_ID, dir, what: `herdr plugin ${PLUGIN_ID} linked` } });
  if (snowyPluginState(paths).state !== 'linked') {
    o.err(`snowy: \`herdr plugin link\` ran, but ${reg} does not list ${PLUGIN_ID} (journal ${id})`);
    return 1;
  }
  o.out(`tree: linked herdr plugin ${PLUGIN_ID} (journal ${id})`);
  return 0;
}

registerUndo('herdr-link', {
  // herdr rewrote its registry since: drop only snowy's entry (none left after `herdr plugin unlink snowy`)
  json: (input, rec) => {
    const list = Array.isArray(input) ? clone(input) : input;
    if (!Array.isArray(list)) return { data: input, note: 'the registry is not a list; left as is' };
    const next = list.filter((x: any) => x?.plugin_id !== rec.details.plugin);
    return { data: next, note: next.length === list.length ? `${rec.details.plugin} is no longer linked` : `removed ${rec.details.plugin} from the registry` };
  },
  afterRestore: (ctx) => ctx.o.out('tree: herdr may need `herdr server reload-config` or a restart to drop the snowy plugin pane'),
});

// ---------- 3. herdr's config.toml ----------

export function herdrConfigTransform(paths: Paths, node: string): (text: string | null) => { text: string; details: any; summary: string[] } | null {
  return (text) => {
    if (text === null) return null;
    const ch = planHerdrConfig(text, snowyCommand(node, mainTs(paths), ['--summary']), snowyCommand(node, mainTs(paths), []));
    if (!ch.edits.length && !ch.appended) return null;
    const summary = [
      ...ch.edits.filter((e) => e.what !== 'key-description').map((e) => `tree: ${tilde(herdrConfigPath(paths), paths)}: ${e.what === 'tab-bar' ? 'tab_bar_right agent-board --summary entry → snowy tree --summary' : 'prefix+d agent-board popup → snowy tree'}`),
      ...(ch.appended ? [`tree: ${tilde(herdrConfigPath(paths), paths)}: add a prefix+d → snowy tree popup key (marked block)`] : []),
    ];
    return { text: applyHerdrConfig(text, ch), details: { part: 'herdr-config', change: ch, what: `${ch.edits.length} lines changed${ch.appended ? ', a key block added' : ''}` }, summary };
  };
}

registerUndo('herdr-config', {
  text: (text, rec) => {
    const ch = rec.details.change as ConfChange;
    const r = revertHerdrConfig(text, ch);
    return { text: r.text, note: `${r.restored} entr${r.restored === 1 ? 'y' : 'ies'} restored${r.missing ? `; ${r.missing} no longer found as snowy wrote it (left as is)` : ''}` };
  },
});

function reloadHerdr(ctx: Slice8Ctx, dryRun: boolean): void {
  const run = herdrFor(ctx.paths, ctx.herdr);
  if (!run || dryRun) return;
  const r = callHerdr(run, ['server', 'reload-config']);
  if (!r.ok && !r.missing) ctx.o.err(`warning: tree: ${r.why}; run \`herdr server reload-config\` yourself`);
}

function configOn(ctx: Slice8Ctx, dryRun: boolean): number {
  const { paths, o } = ctx;
  const file = herdrConfigPath(paths);
  if (!fs.existsSync(file)) {
    o.out(`tree: ${tilde(file, paths)} does not exist (herdr not set up); config entries skipped`);
    return 0;
  }
  const node = ctx.node ?? process.execPath;
  const text = fs.readFileSync(file, 'utf8');
  for (const n of planHerdrConfig(text, snowyCommand(node, mainTs(paths), ['--summary']), snowyCommand(node, mainTs(paths), [])).notes) o.out(`tree: ${n}`);
  const rec = editText(ctx, file, FEATURE, herdrConfigTransform(paths, node), dryRun);
  if (rec) reloadHerdr(ctx, dryRun);
  return 0;
}

// ---------- the switch ----------

export async function treeOn(ctx: Slice8Ctx, dryRun: boolean): Promise<number> {
  const { paths, o } = ctx;
  const cfg = readPipelineConfig(paths);
  if (cfg.error) {
    o.err(`snowy: ${cfg.error}; fix it first`);
    return 1;
  }
  editSettings(ctx, FEATURE, sessionsOnTransform(), dryRun, paths.pipelineConfig);
  const code = linkPlugin(ctx, dryRun) || configOn(ctx, dryRun);
  if (code) return code;
  if (!dryRun) {
    const st = await daemonState(paths);
    const c = st.health?.consumers?.find((x: any) => x.name === 'sessions');
    if (st.state === 'running' && !c?.enabled) o.out('tree: the daemon is running without the sessions consumer; run `snowy daemon restart` to load it (or it loads at the next daemon start)');
  }
  return 0;
}

export async function treeSwitch(ctx: Slice8Ctx, on: boolean, dryRun: boolean): Promise<number> {
  if (on) return treeOn(ctx, dryRun);
  const st = snowyPluginState(ctx.paths);
  const run = herdrFor(ctx.paths, ctx.herdr);
  if (st.state === 'linked' && run) {
    ctx.o.out(`tree: ${dryRun ? 'would run' : 'run'} \`herdr plugin unlink ${PLUGIN_ID}\``);
    if (!dryRun) {
      const r = callHerdr(run, ['plugin', 'unlink', PLUGIN_ID]);
      if (!r.ok && !r.missing) ctx.o.err(`warning: ${r.why}; the journal undo removes the registry entry instead`);
    }
  }
  const code = switchOff(ctx, FEATURE, dryRun);
  if (fs.existsSync(herdrConfigPath(ctx.paths))) reloadHerdr(ctx, dryRun);
  return code;
}

export const applySlice8 = (ctx: Slice8Ctx, dryRun: boolean): Promise<number> => treeOn(ctx, dryRun);
