// Slice 5 install piece: `snowy switch turns on|off`. On: the turns consumer's switch and
// thresholds in snowy's config (pipeline.json), and the pace-guard instruction block for both
// agents: a marked block in ~/.claude/CLAUDE.md and in ~/.codex/AGENTS.md (a new snowy-owned
// file when there is none). Every write is backed up and journaled; `off` undoes them and
// leaves the snapshots alone (`snowy gc --all` removes those).
import fs from 'node:fs';
import path from 'node:path';
import type { Paths } from '../core/paths.ts';
import { tilde } from '../core/paths.ts';
import { clone } from '../core/jsonfile.ts';
import { featureOn, missingDirs, removeCreatedDirs } from '../core/journal.ts';
import { addMarkedBlock, markedBlock, registerBlock } from '../safety/envmask.ts';
import { editSettings, editText, registerUndo, switchOff } from '../safety/ops.ts';
import type { Ctx, Transform } from '../safety/ops.ts';
import { readPipelineConfig } from '../daemon/config.ts';
import { reloadDaemon } from '../daemon/control.ts';
import { DEFAULT_THRESHOLDS } from './config.ts';
import { otherCodexHomes, withCodexHome } from '../core/paths.ts';

export const FEATURE = 'turns';

/** The pace-guard contract (docs/05 §Pace guard), the same text for both agents. */
export const TURNS_BLOCK = registerBlock(
  markedBlock('turns', [
    '## Turn size and summary',
    '- Work in steps of about 8 files or 400 changed lines, split at natural boundaries.',
    '- Each step must leave the code working, with tests passing.',
    "- Don't split a change that only works as a whole: do it in one step and say why it is large.",
    '- End every turn that changed files with these three lines:',
    '  Changed: <what changed>',
    '  Why: <why>',
    '  Check: <how to check it>',
  ]),
);

/**
 * The file Codex reads its global instructions from: $CODEX_HOME/AGENTS.override.md when it
 * exists, else $CODEX_HOME/AGENTS.md (codex-rs/codex-home/src/instructions/mod.rs, rust-v0.174.0).
 */
export function codexInstructions(paths: Paths): { file: string; override: boolean } {
  const override = path.join(paths.codexDir, 'AGENTS.override.md');
  return fs.existsSync(override) ? { file: override, override: true } : { file: path.join(paths.codexDir, 'AGENTS.md'), override: false };
}

type ConfigChange = { part: 'turns-config'; createdConsumers: boolean; prevConsumer: { value: unknown } | null; addedTurns: boolean; createdDirs?: string[] };

function configTransform(createdDirs: string[]): Transform {
  return (input) => {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('pipeline.json is not a JSON object; snowy will not touch it');
    const data = clone(input);
    const c: ConfigChange = { part: 'turns-config', createdConsumers: false, prevConsumer: null, addedTurns: false, ...(createdDirs.length ? { createdDirs } : {}) };
    const summary: string[] = [];
    if (data.consumers === undefined) {
      data.consumers = {};
      c.createdConsumers = true;
    } else if (!data.consumers || typeof data.consumers !== 'object' || Array.isArray(data.consumers)) throw new Error('pipeline.json "consumers" is not an object; snowy will not touch it');
    if (data.consumers.turns !== true) {
      if (Object.hasOwn(data.consumers, 'turns')) c.prevConsumer = { value: data.consumers.turns };
      data.consumers.turns = true;
      summary.push('turns: switch the turns consumer on (consumers.turns = true)');
    }
    if (data.turns === undefined) {
      data.turns = clone(DEFAULT_THRESHOLDS);
      c.addedTurns = true;
      summary.push('turns: add the pace thresholds (notice 8 files / 400 lines, warn 15 / 1,000, gate 25 / 2,500)');
    }
    if (!summary.length) return { data, changed: false, summary, details: {} };
    return { data, changed: true, summary, details: { ...c, what: 'turns consumer on' } };
  };
}

registerUndo('turns-config', {
  json: (input, rec) => {
    const data = clone(input);
    const c = rec.details as ConfigChange;
    const notes: string[] = [];
    if (data?.consumers?.turns === true) {
      if (c.prevConsumer) data.consumers.turns = c.prevConsumer.value;
      else delete data.consumers.turns;
      if (c.createdConsumers && Object.keys(data.consumers).length === 0) delete data.consumers;
      notes.push('switched the turns consumer off');
    }
    if (c.addedTurns && data && JSON.stringify(data.turns) === JSON.stringify(DEFAULT_THRESHOLDS)) {
      delete data.turns;
      notes.push('removed the default thresholds');
    } else if (c.addedTurns && data?.turns !== undefined) notes.push('kept your edited thresholds');
    return { data, note: notes.join('; ') || 'nothing of snowy left' };
  },
  afterRestore: (_ctx, rec, dryRun) => {
    if (dryRun) return;
    removeCreatedDirs((rec.details as ConfigChange).createdDirs);
  },
});

function blockEdit(ctx: Ctx, file: string, dryRun: boolean): void {
  editText(
    ctx,
    file,
    FEATURE,
    (text) => {
      const r = addMarkedBlock(text, TURNS_BLOCK);
      const name = tilde(file, ctx.paths);
      return r && { text: r.text, details: { ...r.change, what: `${path.basename(file)} turns block added` }, summary: [r.change.created ? `turns: create ${name} with the turn-size and summary block` : `turns: add the turn-size and summary block to ${name}`] };
    },
    dryRun,
  );
}

async function turnsOn(ctx: Ctx, dryRun: boolean): Promise<number> {
  const { paths, o } = ctx;
  const cfg = readPipelineConfig(paths);
  if (cfg.error) {
    o.err(`snowy: ${cfg.error}; fix it first`);
    return 1;
  }
  if (!featureOn(paths, 'pipeline')) o.err('warning: turns: the event pipeline is not on yet (`snowy switch pipeline on`); snapshots start once it is');
  editSettings(ctx, FEATURE, configTransform(fs.existsSync(paths.pipelineConfig) ? [] : missingDirs(path.dirname(paths.pipelineConfig))), dryRun, paths.pipelineConfig);
  blockEdit(ctx, paths.claudeMd, dryRun);
  if (!fs.existsSync(paths.codexDir)) o.out(`turns: ${tilde(paths.codexDir, paths)} does not exist (Codex not set up); AGENTS.md skipped`);
  else {
    const c = codexInstructions(paths);
    if (c.override) o.err(`warning: turns: Codex reads ${tilde(c.file, paths)} instead of AGENTS.md, so the block goes there`);
    blockEdit(ctx, c.file, dryRun);
    for (const dir of otherCodexHomes(paths)) blockEdit(ctx, codexInstructions(withCodexHome(paths, dir)).file, dryRun);
  }
  if (!dryRun) await reloadDaemon(ctx.paths, ctx.o, 'turns');
  else o.out('turns: would ask a running daemon to re-read its switches');
  return 0;
}

export async function turnsSwitch(ctx: Ctx, on: boolean, dryRun: boolean): Promise<number> {
  if (on) return turnsOn(ctx, dryRun);
  const code = switchOff(ctx, FEATURE, dryRun);
  if (!dryRun) await reloadDaemon(ctx.paths, ctx.o, 'turns');
  ctx.o.out('turns: snapshots (refs/snowy/*) and turn records stay; `snowy gc --all` removes them');
  return code;
}

export const applySlice5 = (ctx: Ctx, dryRun: boolean): Promise<number> => turnsOn(ctx, dryRun);
