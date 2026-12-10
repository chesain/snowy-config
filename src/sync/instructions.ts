// The `instructions` piece: ~/.claude/CLAUDE.md and ~/.codex/AGENTS.md each get one marked
// block, `<!-- snowy:instructions:begin -->` … `<!-- snowy:instructions:end -->`, holding the
// instructions generated from content/ (and the overlay). Everything outside the block is
// the user's (and the other pieces' blocks, env, attribution and turns, stay theirs).
//   - The first sync adopts the text in place when the file already holds it verbatim:
//     only the two marker lines are added.
//   - Otherwise the block goes at the top of the file (or makes the file).
//   - A block edited by hand since snowy wrote it is never overwritten: sync refuses that file.
// Block-level HTML comments are stripped before Claude reads CLAUDE.md, so the markers cost
// Claude nothing (https://code.claude.com/docs/en/memory, checked 2026-12-09).
import fs from 'node:fs';
import type { Paths } from '../core/paths.ts';
import { tilde } from '../core/paths.ts';
import { activeRecords, readJournal } from '../core/journal.ts';
import { readTextOrNull } from '../core/jsonfile.ts';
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

export type InstrChange = {
  part: 'instructions';
  agent: Agent;
  /** the block snowy wrote; null when it removed its block */
  block: string | null;
  /** what was there: nothing (block inserted), an earlier block, or the same text without markers */
  prev: { kind: 'none'; tail: string } | { kind: 'block'; text: string } | { kind: 'adopted'; body: string };
  created: boolean;
};

export type Plan = { kind: 'current' } | { kind: 'nothing' } | { kind: 'refuse'; why: string } | { kind: 'write'; text: string; change: InstrChange; summary: string };

/** `lastWritten`: the block of snowy's newest record for this file (undefined when snowy never wrote one). */
export function planInstructions(agent: Agent, text: string | null, body: string, lastWritten: string | null | undefined): Plan {
  const cur = text ?? '';
  const f = findInstructions(cur);
  if (f.state === 'broken') return { kind: 'refuse', why: 'its snowy:instructions marker lines are missing, repeated or out of order; fix them by hand' };
  const want = body ? blockText(body) : null;
  if (f.state === 'present') {
    if (f.text === want) return { kind: 'current' };
    if (lastWritten === undefined || f.text !== lastWritten) return { kind: 'refuse', why: 'its snowy:instructions block was edited since snowy wrote it. Move your edit into content/instructions/ (or outside the block), or put the block back, then sync again' };
    if (want === null) {
      const after = cur.slice(f.stop);
      const next = cur.slice(0, f.start) + (after.startsWith('\n') ? after.slice(1) : after);
      return { kind: 'write', text: next, change: { part: 'instructions', agent, block: null, prev: { kind: 'block', text: f.text }, created: false }, summary: 'remove the instructions block (content/ has none for this agent)' };
    }
    return { kind: 'write', text: cur.slice(0, f.start) + want + cur.slice(f.stop), change: { part: 'instructions', agent, block: want, prev: { kind: 'block', text: f.text }, created: false }, summary: 'update the instructions block' };
  }
  if (want === null) return { kind: 'nothing' };
  // adopt: the generated text is already there, verbatim, once, from the start of a line
  const i = cur.indexOf(body);
  if (i >= 0 && cur.indexOf(body, i + 1) < 0 && (i === 0 || cur[i - 1] === '\n')) {
    const next = cur.slice(0, i) + want + '\n' + cur.slice(i + body.length);
    return { kind: 'write', text: next, change: { part: 'instructions', agent, block: want, prev: { kind: 'adopted', body }, created: false }, summary: 'wrap the instructions already there in snowy:instructions markers (the text itself is unchanged)' };
  }
  const tail = '\n' + (cur === '' ? '' : '\n');
  return {
    kind: 'write',
    text: want + tail + cur,
    change: { part: 'instructions', agent, block: want, prev: { kind: 'none', tail }, created: text === null },
    summary: text === null ? 'create it with the instructions block' : 'add the instructions block at the top',
  };
}

registerUndo('instructions', {
  text: (text, rec) => {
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

/** The block of snowy's newest active instructions record for this file. */
export function lastWrittenBlock(paths: Paths, file: string): string | null | undefined {
  const recs = activeRecords(readJournal(paths)).filter((r) => r.op === 'edit' && r.target === file && r.details?.part === 'instructions');
  return recs.length ? (recs[recs.length - 1].details.block ?? null) : undefined;
}

export type InstrState = { agent: Agent; file: string | null; body: string; state: 'current' | 'missing' | 'differs' | 'edited' | 'broken' | 'none' | 'skipped'; layers: { layer: string; file: string }[] };

/** Read-only: how one agent's file compares with what the repo generates. */
export function instructionsState(paths: Paths, agent: Agent, work = true): InstrState {
  const parts = instructionParts(paths, agent, work);
  const body = renderInstructions(parts);
  const file = instructionsTarget(paths, agent);
  const layers = parts.map((p) => ({ layer: p.layer, file: p.file }));
  if (!file) return { agent, file, body, state: 'skipped', layers };
  const f = findInstructions(readTextOrNull(file) ?? '');
  let state: InstrState['state'];
  if (f.state === 'broken') state = 'broken';
  else if (f.state === 'absent') state = body ? 'missing' : 'none';
  else if (body && f.text === blockText(body)) state = 'current';
  else state = f.text === lastWrittenBlock(paths, file) ? 'differs' : 'edited';
  return { agent, file, body, state, layers };
}

/** `snowy switch instructions on`: write both agents' blocks. Exit 1 when a file was refused. */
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
    const plan = planInstructions(agent, text, body, lastWrittenBlock(paths, file));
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
      const f = findInstructions(text ?? '');
      if (f.state === 'present' && body) {
        const d = unifiedDiff(f.text + '\n', blockText(body) + '\n', `a/${name} (now)`, `b/${name} (from the repo)`);
        if (d) o.err(d.trimEnd());
      }
      code = 1;
      continue;
    }
    if (agent === 'codex' && Buffer.byteLength(plan.text) > CODEX_CAP) o.err(`warning: instructions: ${name} would be ${Buffer.byteLength(plan.text)} bytes; Codex reads only the first 32 KiB by default`);
    editText(ctx, file, INSTRUCTIONS, () => ({ text: plan.text, details: { ...plan.change, what: `${agent} instructions block` }, summary: [`instructions: ${name}: ${plan.summary} (${from})`] }), dryRun);
  }
  return code;
}
