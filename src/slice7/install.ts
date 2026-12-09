// Slice 7 install pieces: `snowy switch herdr on|off`, `snowy switch notify on|off`,
// `snowy apply slice7` (both on). Each is one journaled switch in pipeline.json
// (consumers.herdr / consumers.notify; both consumers are off by default). A running daemon is
// asked to re-read its switches (SIGHUP). `herdr off` also hands back every pane snowy reported:
// the daemon releases them when it turns the consumer off, and the CLI releases the panes in
// snowy's state file itself (herdr's socket, real home only), which covers a stopped daemon.
import fs from 'node:fs';
import path from 'node:path';
import type { Paths } from '../core/paths.ts';
import { clone } from '../core/jsonfile.ts';
import { activeRecords, readJournal } from '../core/journal.ts';
import { editSettings, registerUndo, switchOff } from '../slice1/ops.ts';
import type { Ctx, Transform } from '../slice1/ops.ts';
import { readPipelineConfig } from '../daemon/config.ts';
import { daemonState } from '../daemon/control.ts';
import { HerdrTokenClient, herdrSocketPath, seqClock } from '../consumers/herdr-tokens.ts';
import type { HerdrCaller } from '../consumers/herdr-tokens.ts';
import { readHerdrState, releasePanes } from '../consumers/herdr-state.ts';
import { herdrStateFile, writeJsonAtomic } from './config.ts';

export type Piece = 'herdr' | 'notify';
export const SLICE7_PIECES: Piece[] = ['herdr', 'notify'];
export const isSlice7Piece = (p: string): p is Piece => (SLICE7_PIECES as string[]).includes(p);

export type Slice7Ctx = Ctx & {
  env?: NodeJS.ProcessEnv;
  /** herdr's socket for releasing panes; default: the real one only in the real home; null = never */
  herdrCaller?: HerdrCaller | null;
};

const WHAT: Record<Piece, string> = { herdr: 'herdr state reporting', notify: 'needs-input notifications' };

/** Folders that do not exist yet, outermost first (removed again by `off` when still empty). */
function missingDirs(dir: string): string[] {
  const out: string[] = [];
  for (let d = dir; !fs.existsSync(d); d = path.dirname(d)) {
    out.unshift(d);
    if (path.dirname(d) === d) break;
  }
  return out;
}

/** consumers.<name> = true in pipeline.json, remembering what was there. */
export function consumerOnTransform(name: Piece, createdDirs: string[] = []): Transform {
  return (input) => {
    const data = clone(input) ?? {};
    if (typeof data !== 'object' || Array.isArray(data)) throw new Error('pipeline.json is not a JSON object; snowy will not touch it');
    if (data.consumers !== undefined && (typeof data.consumers !== 'object' || Array.isArray(data.consumers) || data.consumers === null)) throw new Error('pipeline.json "consumers" is not an object; snowy will not touch it');
    const createdConsumers = data.consumers === undefined;
    data.consumers ??= {};
    const prev = Object.hasOwn(data.consumers, name) ? data.consumers[name] : undefined;
    if (prev === true) return { data, changed: false, summary: [], details: {} };
    data.consumers[name] = true;
    return {
      data,
      changed: true,
      summary: [`${name}: turn on the ${name} consumer (${WHAT[name]}) in pipeline.json${prev === false ? ' (was off)' : ''}`],
      details: { part: `pipeline-${name}`, consumer: name, prev: prev === undefined ? null : prev, hadPrev: prev !== undefined, createdConsumers, ...(createdDirs.length ? { createdDirs } : {}), what: `${name} consumer on` },
    };
  };
}

for (const name of SLICE7_PIECES) {
  registerUndo(`pipeline-${name}`, {
    json: (input, rec) => {
      const data = clone(input);
      if (data?.consumers && typeof data.consumers === 'object') {
        if (rec.details.hadPrev) data.consumers[name] = rec.details.prev;
        else delete data.consumers[name];
        if (rec.details.createdConsumers && Object.keys(data.consumers).length === 0) delete data.consumers;
      }
      return { data, note: `the ${name} consumer switch is back as it was` };
    },
    afterRestore: (_ctx, rec, dryRun) => {
      if (dryRun) return;
      for (const d of [...((rec.details.createdDirs as string[] | undefined) ?? [])].reverse()) {
        try {
          fs.rmdirSync(d);
        } catch {
          /* not empty: something else lives there now */
        }
      }
    },
  });
}

function pipelineIsOn(paths: Paths): boolean {
  try {
    return activeRecords(readJournal(paths)).some((r) => r.details?.feature === 'pipeline');
  } catch {
    return false;
  }
}

/** Ask a running daemon (one that answers on this home's socket) to re-read its switches. */
async function reload(ctx: Ctx, piece: Piece): Promise<boolean> {
  const st = await daemonState(ctx.paths);
  if (st.state !== 'running' || !st.pid) return false;
  try {
    process.kill(st.pid, 'SIGHUP');
    ctx.o.out(`${piece}: the running daemon (pid ${st.pid}) re-read its switches`);
    return true;
  } catch (e: any) {
    ctx.o.err(`warning: could not signal the daemon (${e.code ?? e.message}); run \`snowy daemon restart\``);
    return false;
  }
}

const callerFor = (ctx: Slice7Ctx): HerdrCaller | null =>
  ctx.herdrCaller !== undefined ? ctx.herdrCaller : ctx.paths.isRealHome ? new HerdrTokenClient(herdrSocketPath(ctx.paths, ctx.env ?? process.env)) : null;

/** Release the panes snowy's state file says snowy reported, and mark them released there. */
export async function releaseFromStateFile(ctx: Slice7Ctx, dryRun: boolean): Promise<number> {
  const file = herdrStateFile(ctx.paths);
  const saved = readHerdrState(file);
  const held = (saved?.panes ?? []).filter((p) => p.mode === 'reported');
  if (!saved || !held.length) return 0;
  const list = held.map((p) => `${p.pane} (${p.agent} ${p.state})`).join(', ');
  if (dryRun) {
    ctx.o.out(`herdr: would release ${held.length} pane${held.length === 1 ? '' : 's'} snowy reported: ${list}`);
    return 0;
  }
  const caller = callerFor(ctx);
  if (!caller) {
    ctx.o.out(`herdr: ${held.length} pane${held.length === 1 ? '' : 's'} left as reported (${list}): herdr is never called outside the real home`);
    return 0;
  }
  try {
    const n = await releasePanes(caller, held, seqClock());
    ctx.o.out(`herdr: released ${n} of ${held.length} pane${held.length === 1 ? '' : 's'} snowy reported (${list})${n < held.length ? '; the rest go back to herdr when their agent exits or herdr restarts' : ''}`);
    writeJsonAtomic(file, { ...saved, panes: saved.panes.filter((p) => p.mode !== 'reported') });
    return n;
  } finally {
    if (ctx.herdrCaller === undefined) caller.close?.();
  }
}

export async function pieceOn(ctx: Slice7Ctx, piece: Piece, dryRun: boolean): Promise<number> {
  const { paths, o } = ctx;
  const cfg = readPipelineConfig(paths);
  if (cfg.error) {
    o.err(`snowy: ${cfg.error}; fix it first`);
    return 1;
  }
  if (!pipelineIsOn(paths)) o.err(`warning: ${piece}: the event pipeline is not on yet (\`snowy switch pipeline on\`); ${piece === 'herdr' ? 'reports' : 'notifications'} start once it is`);
  editSettings(ctx, piece, consumerOnTransform(piece, fs.existsSync(paths.pipelineConfig) ? [] : missingDirs(path.dirname(paths.pipelineConfig))), dryRun, paths.pipelineConfig);
  if (piece === 'herdr') o.out("herdr: note: herdr 0.9.5 keeps screen detection for panes whose session identity herdr's own Claude/Codex hook reported; snowy defers on those (`snowy doctor` lists them)");
  if (dryRun) o.out(`${piece}: would ask a running daemon to re-read its switches`);
  else await reload(ctx, piece);
  return 0;
}

export async function slice7Switch(ctx: Slice7Ctx, piece: Piece, on: boolean, dryRun: boolean): Promise<number> {
  if (on) return pieceOn(ctx, piece, dryRun);
  const code = switchOff(ctx, piece, dryRun);
  if (!dryRun) await reload(ctx, piece);
  else if (fs.existsSync(ctx.paths.pipelineConfig)) ctx.o.out(`${piece}: would ask a running daemon to re-read its switches`);
  // the daemon hands its panes back when it turns the consumer off; a stopped daemon cannot
  if (piece === 'herdr') await releaseFromStateFile(ctx, dryRun);
  return code;
}

export async function applySlice7(ctx: Slice7Ctx, dryRun: boolean): Promise<number> {
  return (await pieceOn(ctx, 'herdr', dryRun)) || (await pieceOn(ctx, 'notify', dryRun));
}
