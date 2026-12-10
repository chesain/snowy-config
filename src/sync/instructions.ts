// The `instructions` piece: snowy sync writes ~/.claude/CLAUDE.md and each Codex home's AGENTS.md
// whole: a header line, your rules from claude/CLAUDE.md, and in a work home the overlay's
// work-only rules. The file is snowy's:
//   - A file an older snowy wrote block by block (only snowy:<name> blocks in it) is replaced.
//   - A file with text snowy didn't write is replaced the first time, with a warning; the old
//     text is in the backup.
//   - A file edited by hand since snowy wrote it is never overwritten: sync refuses it.
// Records from the block era (one snowy:instructions block) are still undone as before.
import fs from 'node:fs';
import type { Paths } from '../core/paths.ts';
import { tilde } from '../core/paths.ts';
import { activeRecords, readJournal } from '../core/journal.ts';
import { readTextOrNull, sha256 } from '../core/jsonfile.ts';
import { unifiedDiff } from '../core/diff.ts';
import { editText, registerUndo } from '../safety/ops.ts';
import type { Ctx } from '../safety/ops.ts';
import { codexInstructions } from '../turns/install.ts';
import { instructionParts, renderInstructions } from './content.ts';
import type { Agent } from './content.ts';
import { otherCodexHomes, withCodexHome } from '../core/paths.ts';

export const INSTRUCTIONS = 'instructions';
export const BEGIN = '<!-- snowy:instructions:begin -->';
export const END = '<!-- snowy:instructions:end -->';
/** Codex reads at most 32 KiB of AGENTS.md by default (docs/01, [CX-AGM]). */
const CODEX_CAP = 32 * 1024;

export const blockText = (body: string): string => `${BEGIN}\n${body}${END}`;

export type Found = { state: 'absent' } | { state: 'present'; start: number; stop: number; text: string } | { state: 'broken' };

/** The block's character span (end marker included, its newline not). */
export function findInstructions(text: string): Found {
  const at = (marker: string): number[] => {
    const out: number[] = [];
    for (let i = text.indexOf(marker); i >= 0; i = text.indexOf(marker, i + 1)) if (i === 0 || text[i - 1] === '\n') out.push(i);
    return out;
  };
  const b = at(BEGIN);
  const e = at(END);
  if (!b.length && !e.length) return { state: 'absent' };
  if (b.length !== 1 || e.length !== 1 || e[0] < b[0]) return { state: 'broken' };
  const stop = e[0] + END.length;
  return { state: 'present', start: b[0], stop, text: text.slice(b[0], stop) };
}

/** An instructions record from before 2026-12-10, when snowy kept one marked block in the file. */
export type InstrChange = {
  part: 'instructions';
  agent: Agent;
  /** the block snowy wrote; null when it removed its block */
  block: string | null;
  /** what was there: nothing (block inserted), an earlier block, or the same text without markers */
  prev: { kind: 'none'; tail: string } | { kind: 'block'; text: string } | { kind: 'adopted'; body: string };
  created: boolean;
};

/** The first line of each file snowy writes. */
export const HEADER = '<!-- Written by `snowy sync` from claude/CLAUDE.md in your snowy-config repo: edit that file, then run `snowy sync`. Edits made here are refused, not overwritten. -->';
export const wholeText = (body: string): string => `${HEADER}\n\n${body}`;

/** A whole-file write: what the file held before it. */
export type WholeChange = { part: 'instructions'; agent: Agent; whole: true; created: boolean; replaced: 'none' | 'ours' | 'snowy-blocks' | 'foreign' };

export type Plan = { kind: 'current' } | { kind: 'nothing' } | { kind: 'refuse'; why: string } | { kind: 'write'; text: string; change: WholeChange; summary: string; warn?: string };

/** True when everything outside snowy's marked blocks is whitespace: a file an older snowy wrote block by block. */
export function onlySnowyBlocks(text: string): boolean {
  return text.replace(/^<!-- snowy:([a-z-]+):begin -->$[\s\S]*?^<!-- snowy:\1:end -->$/gm, '').trim() === '';
}

/** `lastSha`: sha256 of what snowy last wrote to this file (undefined when it never wrote it whole). */
export function planInstructions(agent: Agent, text: string | null, body: string, lastSha: string | null | undefined): Plan {
  if (!body) return { kind: 'nothing' };
  const want = wholeText(body);
  if (text === want) return { kind: 'current' };
  const change = (replaced: WholeChange['replaced']): WholeChange => ({ part: 'instructions', agent, whole: true, created: text === null, replaced });
  if (text === null) return { kind: 'write', text: want, change: change('none'), summary: 'create it from claude/CLAUDE.md' };
  if (lastSha !== undefined) {
    if (sha256(text) === lastSha) return { kind: 'write', text: want, change: change('ours'), summary: 'update it from claude/CLAUDE.md' };
    return { kind: 'refuse', why: 'it was edited since snowy wrote it. Move your edit into claude/CLAUDE.md (work-only rules into local/overlay/instructions/), then sync again' };
  }
  if (onlySnowyBlocks(text)) return { kind: 'write', text: want, change: change('snowy-blocks'), summary: "replace snowy's marked blocks with the whole file from claude/CLAUDE.md" };
  return {
    kind: 'write',
    text: want,
    change: change('foreign'),
    summary: 'replace it with the file from claude/CLAUDE.md',
    warn: 'it had text snowy did not write; that text is in the backup (`snowy backup list`), so move what you want to keep into claude/CLAUDE.md',
  };
}

registerUndo('instructions', {
  text: (text, rec) => {
    if (rec.details?.whole) return { text, note: 'changed since snowy wrote it; left as is (the backup has what was there before)' };
    const c = rec.details as InstrChange;
    if (c.block === null) return { text, note: 'snowy had removed its instructions block here; left as is' };
    const f = findInstructions(text);
    if (f.state !== 'present' || f.text !== c.block) return { text, note: "snowy's instructions block was changed or removed since; left as is" };
    const before = text.slice(0, f.start);
    const after = text.slice(f.stop);
    if (c.prev.kind === 'block') return { text: before + c.prev.text + after, note: "put snowy's earlier instructions block back" };
    if (c.prev.kind === 'adopted') return { text: before + c.prev.body + (after.startsWith('\n') ? after.slice(1) : after), note: 'took the markers off; the instructions text stays' };
    const rest = after.startsWith(c.prev.tail) ? after.slice(c.prev.tail.length) : after.replace(/^\n/, '');
    const out = before + rest;
    return { text: c.created && out.trim() === '' ? null : out, note: "removed snowy's instructions block" };
  },
});

/** The file each agent reads its user-level instructions from; null when that agent isn't set up. */
/** Every file sync writes instructions into: Claude's, $CODEX_HOME's, and each other Codex home's (no work overlay there). */
export function instructionTargets(paths: Paths): { agent: Agent; paths: Paths; work: boolean }[] {
  return [
    { agent: 'claude', paths, work: true },
    { agent: 'codex', paths, work: true },
    ...otherCodexHomes(paths).map((dir) => ({ agent: 'codex' as Agent, paths: withCodexHome(paths, dir), work: false })),
  ];
}

export function instructionsTarget(paths: Paths, agent: Agent): string | null {
  if (agent === 'claude') return fs.existsSync(paths.claudeDir) ? paths.claudeMd : null;
  return fs.existsSync(paths.codexDir) ? codexInstructions(paths).file : null;
}

/** sha256 of snowy's newest active whole-file write to this file; undefined when it never wrote it whole. */
export function lastWrittenSha(paths: Paths, file: string): string | null | undefined {
  const recs = activeRecords(readJournal(paths)).filter((r) => r.op === 'edit' && r.target === file && r.details?.part === 'instructions' && r.details?.whole);
  return recs.length ? recs[recs.length - 1].sha_after : undefined;
}

export type InstrState = { agent: Agent; file: string | null; body: string; state: 'current' | 'missing' | 'differs' | 'edited' | 'foreign' | 'none' | 'skipped'; layers: { layer: string; file: string }[] };

/** Read-only: how one agent's file compares with what the repo generates. */
export function instructionsState(paths: Paths, agent: Agent, work = true): InstrState {
  const parts = instructionParts(paths, agent, work);
  const body = renderInstructions(parts);
  const file = instructionsTarget(paths, agent);
  const layers = parts.map((p) => ({ layer: p.layer, file: p.file }));
  if (!file) return { agent, file, body, state: 'skipped', layers };
  const text = readTextOrNull(file);
  let state: InstrState['state'];
  if (!body) state = 'none';
  else if (text === wholeText(body)) state = 'current';
  else if (text === null) state = 'missing';
  else {
    const last = lastWrittenSha(paths, file);
    if (last !== undefined) state = sha256(text) === last ? 'differs' : 'edited';
    else state = onlySnowyBlocks(text) ? 'differs' : 'foreign';
  }
  return { agent, file, body, state, layers };
}

/** `snowy switch instructions on`: write every agent home's file. Exit 1 when a file was refused. */
export function instructionsOn(ctx: Ctx, dryRun: boolean): number {
  const { o } = ctx;
  let code = 0;
  for (const { agent, paths, work } of instructionTargets(ctx.paths)) {
    if (!work && !fs.existsSync(paths.codexDir)) continue;
    const file = instructionsTarget(paths, agent);
    if (!file) {
      o.out(`instructions: ${tilde(agent === 'claude' ? paths.claudeDir : paths.codexDir, paths)} does not exist (${agent === 'claude' ? 'Claude Code' : 'Codex'} not set up); skipped`);
      continue;
    }
    const name = tilde(file, paths);
    const parts = instructionParts(paths, agent, work);
    const body = renderInstructions(parts);
    const text = readTextOrNull(file);
    const plan = planInstructions(agent, text, body, lastWrittenSha(paths, file));
    const from = parts.length ? parts.map((p) => `${p.layer}: ${tilde(p.file, paths)}`).join(', ') : 'no instruction files';
    if (plan.kind === 'current') {
      o.out(`instructions: ${name} is current (${from})`);
      continue;
    }
    if (plan.kind === 'nothing') {
      o.out(`instructions: nothing to generate for ${agent}; ${name} left as is`);
      continue;
    }
    if (plan.kind === 'refuse') {
      o.err(`snowy: refusing to sync ${name}: ${plan.why}. Nothing was changed there.`);
      const d = unifiedDiff(text ?? '', wholeText(body), `a/${name} (now)`, `b/${name} (from claude/CLAUDE.md)`);
      if (d) o.err(d.trimEnd());
      code = 1;
      continue;
    }
    if (agent === 'codex' && Buffer.byteLength(plan.text) > CODEX_CAP) o.err(`warning: instructions: ${name} would be ${Buffer.byteLength(plan.text)} bytes; Codex reads only the first 32 KiB by default`);
    if (plan.warn) o.err(`warning: instructions: ${name}: ${plan.warn}`);
    editText(ctx, file, INSTRUCTIONS, () => ({ text: plan.text, details: { ...plan.change, what: `${agent} instructions (whole file)` }, summary: [`instructions: ${name}: ${plan.summary} (${from})`] }), dryRun);
  }
  return code;
}
