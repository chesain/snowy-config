// Slice 9 generator: content/ plus a sample overlay give exactly test/golden/slice9/.
// Refresh after an intended change with `SNOWY_UPDATE_GOLDEN=1 node --test test/slice9-golden.test.ts`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, tempDir } from './helpers.ts';
import { CLAUDE_MD, SAMPLE_OVERLAY, TEST_REPO } from './slice9-helpers.ts';
import { resolvePaths } from '../src/core/paths.ts';
import { contentSkills, gitTree, instructionParts, loadLock, renderInstructions } from '../src/sync/content.ts';
import { blockText, planInstructions } from '../src/sync/instructions.ts';

const GOLD = path.join(ROOT, 'test', 'golden', 'slice9');
const UPDATE = process.env.SNOWY_UPDATE_GOLDEN === '1';

function golden(rel: string, text: string): void {
  const file = path.join(GOLD, rel);
  if (UPDATE) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  assert.equal(fs.readFileSync(file, 'utf8'), text, `test/golden/slice9/${rel} differs from what content/ generates`);
}

const pathsWith = (overlay: string) => resolvePaths({ SNOWY_HOME: tempDir('home-'), SNOWY_REPO_DIR: TEST_REPO(), SNOWY_OVERLAY_DIR: overlay });

test('slice9 golden 1. instructions blocks from claude/CLAUDE.md plus the sample overlay', () => {
  const p = pathsWith(SAMPLE_OVERLAY);
  const claude = instructionParts(p, 'claude');
  const codex = instructionParts(p, 'codex');
  assert.deepEqual(claude.map((x) => x.layer), ['personal', 'overlay']);
  assert.deepEqual(codex.map((x) => x.layer), ['personal', 'overlay', 'overlay']);
  golden('claude/CLAUDE.instructions.md', blockText(renderInstructions(claude)) + '\n');
  golden('codex/AGENTS.instructions.md', blockText(renderInstructions(codex)) + '\n');
});

test('slice9 golden 2. without an overlay: CLAUDE.md as the first sync leaves it, and Codex gets the same rules', () => {
  const p = pathsWith(path.join(tempDir('none-'), 'overlay'));
  const body = renderInstructions(instructionParts(p, 'claude'));
  const plan = planInstructions('claude', CLAUDE_MD, body, undefined);
  assert.equal(plan.kind, 'write');
  if (plan.kind !== 'write') return;
  assert.equal(plan.change.prev.kind, 'adopted');
  golden('claude/CLAUDE.after-first-sync.md', plan.text);
  // the only change: the two marker lines around the text that was already there
  const removed = plan.text.split('\n').filter((l) => !l.startsWith('<!-- snowy:instructions:'));
  assert.equal(removed.join('\n'), CLAUDE_MD);
  assert.equal(renderInstructions(instructionParts(p, 'codex')), body, 'both agents get claude/CLAUDE.md');
  assert.equal(renderInstructions(instructionParts(pathsWith(SAMPLE_OVERLAY), 'codex', false)), body, 'a personal Codex home gets no work rules');
});

test('slice9 golden 3. the linked skills: names, layers and pins', () => {
  const p = pathsWith(SAMPLE_OVERLAY);
  const { skills, errors } = contentSkills(p);
  assert.deepEqual(errors, []);
  const lock = loadLock(ROOT);
  const lines = skills.map((s) => `${s.name}\t${s.label}\t${s.entry.tree ?? gitTree(s.dir)}`);
  golden('skills.tsv', lines.join('\n') + '\n');
  // every third-party pin matches the vendored folder, and every lock entry has a folder
  for (const s of skills) if (s.layer === 'third-party') assert.equal(gitTree(s.dir), s.entry.tree, s.name);
  assert.deepEqual(Object.keys(lock.skills).sort(), skills.map((s) => s.name).sort());
});
