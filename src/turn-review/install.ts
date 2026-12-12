// Slice 6 install pieces:
//   snowy switch vscode on|off [--dry-run]
//     1. the Snowy Turns extension: `code --install-extension vscode/dist/snowy-turns-<v>.vsix --force`,
//        journaled as snowy's marker file $XDG_DATA_HOME/snowy/vscode-extension.json; undoing
//        it runs `code --uninstall-extension snowy.snowy-turns`
//     2. pipeline.json consumers.vscode = true (the daemon's VS Code opener)
//   snowy switch paceguard on|gate|off [--dry-run]
//     pipeline.json consumers.paceguard = true (notice + warn); gate adds paceguard.gate = true
//   snowy apply slice6 = vscode on (skipped with a note when VS Code is missing) + paceguard on
//   A .vsix that is not built yet is built first (`npm --prefix vscode ci`, `npm --prefix vscode run
//   package`); `code` is the one on PATH, else the copy inside VS Code.app.
// `code` and npm run only in the real home or when a runner is injected (tests); VS Code settings
// are never touched. Every write is backed up and journaled; off undoes it newest first.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { commandErrorLine } from '../core/redact.ts';
import type { Paths } from '../core/paths.ts';
import { codeBinary, tilde } from '../core/paths.ts';
import { clone } from '../core/jsonfile.ts';
import { activeRecords, missingDirs, readJournal, removeCreatedDirs } from '../core/journal.ts';
import { editSettings, editText, now, registerUndo, switchOff } from '../safety/ops.ts';
import type { Ctx, Transform } from '../safety/ops.ts';
import { readPipelineConfig } from '../daemon/config.ts';
import { reloadDaemon } from '../daemon/control.ts';
import type { PaceMode } from './config.ts';

export const EXTENSION_ID = 'snowy.snowy-turns';
const VSCODE_FEATURE = 'vscode';
const PACE_FEATURE = 'paceguard';

/** Runs `code <args>` (or `npm <args>`) and returns stdout; throws on failure (err.code ENOENT: not installed). */
type CodeCli = (args: string[]) => string;

type Slice6Ctx = Ctx & { code?: CodeCli | null; npm?: CodeCli | null };

function codeCliFor(paths: Paths, injected: CodeCli | null | undefined): CodeCli | null {
  if (injected !== undefined) return injected;
  if (!paths.isRealHome) return null;
  return (args) => execFileSync(codeBinary(paths.home), args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000 });
}

function npmCliFor(paths: Paths, injected: CodeCli | null | undefined): CodeCli | null {
  if (injected !== undefined) return injected;
  if (!paths.isRealHome) return null;
  return (args) => execFileSync('npm', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 600_000 });
}

export const markerFile = (paths: Paths): string => path.join(paths.dataDir, 'vscode-extension.json');
const extensionDir = (paths: Paths): string => path.join(paths.repoDir, 'vscode');

/** The extension's version (vscode/package.json) and where `npm run package` puts its .vsix. */
export function vsixInfo(paths: Paths): { version: string | null; file: string | null } {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(extensionDir(paths), 'package.json'), 'utf8'));
    const version = typeof pkg.version === 'string' ? pkg.version : null;
    return { version, file: version ? path.join(extensionDir(paths), 'dist', `snowy-turns-${version}.vsix`) : null };
  } catch {
    return { version: null, file: null };
  }
}

/** `code --list-extensions --show-versions` → the installed version of Snowy Turns, or null. */
function installedVersion(run: CodeCli): string | null {
  for (const line of run(['--list-extensions', '--show-versions']).split('\n')) {
    const m = line.trim().match(/^([^@\s]+)@(\S+)$/);
    if (m && m[1].toLowerCase() === EXTENSION_ID) return m[2];
  }
  return null;
}

const why = (e: any): string => (e?.code === 'ENOENT' ? '`code` is not installed or not on PATH' : commandErrorLine(e));

function checkObject(data: any, key: string): void {
  if (data[key] !== undefined && (data[key] === null || typeof data[key] !== 'object' || Array.isArray(data[key]))) throw new Error(`pipeline.json "${key}" is not an object; snowy will not touch it`);
}

// ---------- pipeline.json: consumers.vscode ----------

function vscodeConsumerTransform(createdDirs: string[]): Transform {
  return (input) => {
    if (input !== undefined && input !== null && (typeof input !== 'object' || Array.isArray(input))) throw new Error('pipeline.json is not a JSON object; snowy will not touch it');
    const data = clone(input) ?? {};
    checkObject(data, 'consumers');
    const createdConsumers = data.consumers === undefined;
    data.consumers ??= {};
    if (data.consumers.vscode === true) return { data, changed: false, summary: [], details: {} };
    const prev = Object.hasOwn(data.consumers, 'vscode') ? { value: data.consumers.vscode } : null;
    data.consumers.vscode = true;
    const auto = data.vscode?.auto_open === false ? ' (auto_open is false: it only answers status)' : '';
    return { data, changed: true, summary: [`vscode: switch the VS Code opener on (consumers.vscode = true)${auto}`], details: { part: 'vscode-consumer', prev, createdConsumers, ...(createdDirs.length ? { createdDirs } : {}), what: 'VS Code opener on' } };
  };
}

registerUndo('vscode-consumer', {
  json: (input, rec) => {
    const data = clone(input);
    if (data?.consumers && typeof data.consumers === 'object') {
      if (rec.details.prev) data.consumers.vscode = rec.details.prev.value;
      else delete data.consumers.vscode;
      if (rec.details.createdConsumers && Object.keys(data.consumers).length === 0) delete data.consumers;
    }
    return { data, note: 'the VS Code opener switch is back as it was' };
  },
  afterRestore: (_ctx, rec, dryRun) => {
    if (!dryRun) removeCreatedDirs(rec.details.createdDirs);
  },
});

// ---------- pipeline.json: consumers.paceguard and paceguard.gate ----------

function paceTransform(mode: 'on' | 'gate', createdDirs: string[]): Transform {
  return (input) => {
    if (input !== undefined && input !== null && (typeof input !== 'object' || Array.isArray(input))) throw new Error('pipeline.json is not a JSON object; snowy will not touch it');
    const data = clone(input) ?? {};
    checkObject(data, 'consumers');
    checkObject(data, 'paceguard');
    const summary: string[] = [];
    const createdConsumers = data.consumers === undefined;
    const hadPace = data.paceguard !== undefined;
    data.consumers ??= {};
    const prevConsumer = Object.hasOwn(data.consumers, 'paceguard') ? { value: data.consumers.paceguard } : null;
    const prevGate = hadPace && Object.hasOwn(data.paceguard, 'gate') ? { value: data.paceguard.gate } : null;
    if (data.consumers.paceguard !== true) {
      data.consumers.paceguard = true;
      summary.push('paceguard: switch the pace guard on (notice and warn; consumers.paceguard = true)');
    }
    if (mode === 'gate' && data.paceguard?.gate !== true) {
      data.paceguard ??= {};
      data.paceguard.gate = true;
      summary.push('paceguard: switch the opt-in gate on (paceguard.gate = true): a gate-size unreviewed turn holds the next prompt');
    }
    if (mode === 'on' && hadPace && Object.hasOwn(data.paceguard, 'gate') && data.paceguard.gate !== false) {
      delete data.paceguard.gate;
      if (Object.keys(data.paceguard).length === 0) delete data.paceguard;
      summary.push('paceguard: switch the gate off (notice and warn stay on)');
    }
    if (!summary.length) return { data, changed: false, summary, details: {} };
    if (createdConsumers && Object.keys(data.consumers).length === 0) delete data.consumers;
    return { data, changed: true, summary, details: { part: 'paceguard-config', pace: mode, prevConsumer, prevGate, createdConsumers, hadPace, ...(createdDirs.length ? { createdDirs } : {}), what: `pace guard ${mode}` } };
  };
}

registerUndo('paceguard-config', {
  json: (input, rec) => {
    const data = clone(input);
    const d = rec.details;
    if (data && typeof data === 'object') {
      if (data.consumers && typeof data.consumers === 'object') {
        if (d.prevConsumer) data.consumers.paceguard = d.prevConsumer.value;
        else delete data.consumers.paceguard;
        if (d.createdConsumers && Object.keys(data.consumers).length === 0) delete data.consumers;
      }
      if (d.prevGate) {
        data.paceguard ??= {};
        data.paceguard.gate = d.prevGate.value;
      } else if (data.paceguard && typeof data.paceguard === 'object') {
        delete data.paceguard.gate;
        if (!d.hadPace && Object.keys(data.paceguard).length === 0) delete data.paceguard;
      }
    }
    return { data, note: 'the pace guard switches are back as they were' };
  },
  afterRestore: (_ctx, rec, dryRun) => {
    if (!dryRun) removeCreatedDirs(rec.details.createdDirs);
  },
});

// ---------- the extension ----------

registerUndo('vscode-extension', {
  // the marker is snowy's own file; when it is restored (removed), the extension goes too
  afterRestore: (ctx, rec, dryRun) => {
    const args = ['--uninstall-extension', rec.details.id ?? EXTENSION_ID];
    if (dryRun) {
      ctx.o.out(`vscode: would run \`code ${args.join(' ')}\``);
      return;
    }
    const run = codeCliFor(ctx.paths, (ctx as Slice6Ctx).code);
    if (!run) {
      ctx.o.out(`vscode: \`code\` is never run outside the real home; uninstall by hand: code ${args.join(' ')}`);
      return;
    }
    try {
      run(args);
      ctx.o.out(`vscode: uninstalled ${args[1]}${rec.details.prev ? ` (version ${rec.details.prev} was installed before snowy; reinstall it by hand if you want it back)` : ''}`);
    } catch (e: any) {
      ctx.o.err(`warning: \`code ${args.join(' ')}\` failed: ${why(e)}; uninstall it from VS Code's Extensions view`);
    }
  },
  leaveNote: `snowy's marker changed; uninstall by hand with \`code --uninstall-extension ${EXTENSION_ID}\` if you want it gone`,
});

function markerActive(paths: Paths): boolean {
  try {
    return activeRecords(readJournal(paths)).some((r) => r.details?.part === 'vscode-extension' && r.target === markerFile(paths));
  } catch {
    return false;
  }
}

/** Install (or update) the extension. 0 = done or nothing to do, 1 = failed, 3 = skipped (prerequisite missing). */
function installExtension(ctx: Slice6Ctx, dryRun: boolean, strict: boolean): number {
  const { paths, o } = ctx;
  const v = vsixInfo(paths);
  const skip = (msg: string): number => {
    if (strict) {
      o.err(`snowy: ${msg}`);
      return 1;
    }
    o.out(`vscode: skipped: ${msg}`);
    return 3;
  };
  if (!v.file || !v.version) return skip(`${tilde(path.join(extensionDir(paths), 'package.json'), paths)} is missing or has no version`);
  const build = `npm --prefix vscode ci && npm --prefix vscode run package`;
  const run = codeCliFor(paths, ctx.code);
  if (!run) return skip(`\`code\` is never run outside the real home (SNOWY_HOME is a trial home); install by hand: ${fs.existsSync(v.file) ? '' : `${build} in ${tilde(paths.repoDir, paths)}, then `}code --install-extension ${v.file}`);
  let have: string | null;
  try {
    have = installedVersion(run);
  } catch (e: any) {
    return skip(`cannot list VS Code extensions: ${why(e)}`);
  }
  if (have === v.version) {
    o.out(`vscode: ${EXTENSION_ID} ${have} is already installed${markerActive(paths) ? '' : ' (not by snowy; left as is)'}`);
    return 0;
  }
  if (!fs.existsSync(v.file)) {
    const notBuilt = `${tilde(v.file, paths)} is not built yet; build it with \`${build}\` in ${tilde(paths.repoDir, paths)}`;
    const npm = npmCliFor(paths, ctx.npm);
    if (!npm) return skip(notBuilt);
    o.out(`vscode: ${dryRun ? 'would build' : 'build'} ${tilde(v.file, paths)} (\`${build}\`)`);
    if (!dryRun) {
      try {
        npm(['--prefix', extensionDir(paths), 'ci']);
        npm(['--prefix', extensionDir(paths), 'run', 'package']);
      } catch (e: any) {
        return skip(`building the extension failed: ${e?.code === 'ENOENT' ? 'npm is not installed or not on PATH' : commandErrorLine(e)}; ${notBuilt}`);
      }
      if (!fs.existsSync(v.file)) return skip(`the build did not make ${tilde(v.file, paths)}`);
    }
  }
  o.out(`vscode: ${dryRun ? 'would run' : 'run'} \`code --install-extension ${tilde(v.file, paths)} --force\`${have ? ` (replaces ${have})` : ''}`);
  if (!dryRun) {
    try {
      run(['--install-extension', v.file, '--force']);
    } catch (e: any) {
      o.err(`snowy: \`code --install-extension\` failed: ${why(e)}`);
      return 1;
    }
  }
  editText(
    ctx,
    markerFile(paths),
    VSCODE_FEATURE,
    (text) => {
      const body = { v: 1, id: EXTENSION_ID, version: v.version, vsix: v.file, installed: now(ctx).toISOString(), prev: have };
      if (text !== null) return null;
      return { text: JSON.stringify(body, null, 2) + '\n', details: { part: 'vscode-extension', id: EXTENSION_ID, version: v.version, prev: have, what: `VS Code extension ${EXTENSION_ID} ${v.version} installed` }, summary: [`vscode: record the install in ${tilde(markerFile(paths), paths)}`] };
    },
    dryRun,
  );
  return 0;
}

async function vscodeOn(ctx: Slice6Ctx, dryRun: boolean, strict = true): Promise<number> {
  const { paths, o } = ctx;
  const cfg = readPipelineConfig(paths);
  if (cfg.error) {
    o.err(`snowy: ${cfg.error}; fix it first`);
    return 1;
  }
  const ext = installExtension(ctx, dryRun, strict);
  if (ext === 1) return 1;
  if (ext === 3) {
    o.out('vscode: the VS Code opener stays off until the extension is installed (it would open windows nobody reports back from)');
    return 0;
  }
  editSettings(ctx, VSCODE_FEATURE, vscodeConsumerTransform(fs.existsSync(paths.pipelineConfig) ? [] : missingDirs(path.dirname(paths.pipelineConfig))), dryRun, paths.pipelineConfig);
  if (!dryRun) await reloadDaemon(ctx.paths, ctx.o, VSCODE_FEATURE);
  else o.out('vscode: would ask a running daemon to re-read its switches');
  return 0;
}

export async function vscodeSwitch(ctx: Slice6Ctx, on: boolean, dryRun: boolean): Promise<number> {
  if (on) return vscodeOn(ctx, dryRun, true);
  const code = switchOff(ctx, VSCODE_FEATURE, dryRun);
  if (!dryRun) await reloadDaemon(ctx.paths, ctx.o, VSCODE_FEATURE);
  return code;
}

export async function paceSwitch(ctx: Slice6Ctx, mode: PaceMode, dryRun: boolean): Promise<number> {
  const { paths, o } = ctx;
  if (mode === 'off') {
    const code = switchOff(ctx, PACE_FEATURE, dryRun);
    if (!dryRun) await reloadDaemon(ctx.paths, ctx.o, PACE_FEATURE);
    return code;
  }
  const cfg = readPipelineConfig(paths);
  if (cfg.error) {
    o.err(`snowy: ${cfg.error}; fix it first`);
    return 1;
  }
  if (!activeRecords(readJournal(paths)).some((r) => r.details?.feature === 'turns')) o.err('warning: paceguard: turn snapshots are not on (`snowy switch turns on`); the pace guard has no turns to look at until they are');
  editSettings(ctx, PACE_FEATURE, paceTransform(mode, fs.existsSync(paths.pipelineConfig) ? [] : missingDirs(path.dirname(paths.pipelineConfig))), dryRun, paths.pipelineConfig);
  if (!dryRun) await reloadDaemon(ctx.paths, ctx.o, PACE_FEATURE);
  else o.out('paceguard: would ask a running daemon to re-read its switches');
  return 0;
}

/** `snowy apply slice6`: the extension and opener (skipped with a note when they cannot be installed), then the pace guard. */
export async function applySlice6(ctx: Slice6Ctx, dryRun: boolean): Promise<number> {
  return (await vscodeOn(ctx, dryRun, false)) || (await paceSwitch(ctx, 'on', dryRun));
}
