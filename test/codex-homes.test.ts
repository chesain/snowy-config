// Every agent home: CLAUDE_CONFIG_DIR moves Claude's folder, and the Codex pieces that wrote only
// $CODEX_HOME now also cover ~/.codex-personal, as `CODEX_HOME=~/.codex-personal snowy …` would.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { FIX, NOW, ROOT, envFor, journalLines, makeHome, run, snapshot, tempDir } from './helpers.ts';
import { isSnowyData } from './slice2-helpers.ts';
import { codexRollout, writeJsonl } from './stats-helpers.ts';
import { genCodexAgents } from '../src/plugin/gen.ts';
import { codexPluginBlock } from '../src/plugin/pieces.ts';
import { otherCodexHomes, resolvePaths } from '../src/core/paths.ts';

const CONFIG = fs.readFileSync(path.join(FIX, 'slice3', 'config.toml'), 'utf8');
const run3 = (home: string, argv: string[]) => run(home, argv, { env: envFor(home, { SNOWY_REPO_DIR: ROOT }) });
const read = (p: string): string => fs.readFileSync(p, 'utf8');

function twoCodexHomes(): string {
  const home = makeHome();
  for (const d of ['.codex', '.codex-personal']) {
    fs.mkdirSync(path.join(home, d), { recursive: true });
    fs.writeFileSync(path.join(home, d, 'config.toml'), CONFIG);
  }
  return home;
}

test('homes: CLAUDE_CONFIG_DIR moves Claude\'s folder and .claude.json; the personal Codex home counts only when it exists', () => {
  const home = makeHome();
  const p = resolvePaths({ SNOWY_HOME: home });
  assert.equal(p.claudeDir, path.join(home, '.claude'));
  assert.equal(p.claudeJson, path.join(home, '.claude.json'));
  const moved = resolvePaths({ SNOWY_HOME: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude-personal') });
  assert.equal(moved.claudeSettings, path.join(home, '.claude-personal', 'settings.json'));
  assert.equal(moved.claudeMd, path.join(home, '.claude-personal', 'CLAUDE.md'));
  assert.equal(moved.claudeJson, path.join(home, '.claude-personal', '.claude.json'));
  assert.equal(resolvePaths({ SNOWY_HOME: home, CLAUDE_CONFIG_DIR: '/elsewhere' }).claudeDir, path.join(home, '.claude'), 'a trial home never reads outside itself');
  assert.deepEqual(otherCodexHomes(p), []);
  fs.mkdirSync(path.join(home, '.codex-personal'));
  assert.deepEqual(otherCodexHomes(resolvePaths({ SNOWY_HOME: home })), [path.join(home, '.codex-personal')]);
  assert.deepEqual(otherCodexHomes(resolvePaths({ SNOWY_HOME: home, CODEX_HOME: path.join(home, '.codex-personal') })), [], 'CODEX_HOME already is the personal home');
});

test('homes: the snowy plugin and worker agents go to both Codex homes; off, doctor and uninstall cover both', async () => {
  const home = twoCodexHomes();
  const before = snapshot(home);
  const r = await run3(home, ['apply', 'slice3']);
  assert.equal(r.code, 0, r.err);
  for (const d of ['.codex', '.codex-personal']) {
    assert.equal(read(path.join(home, d, 'config.toml')), CONFIG + '\n' + codexPluginBlock(ROOT).text, d);
    for (const g of genCodexAgents(ROOT)) assert.equal(read(path.join(home, d, 'agents', g.rel)), g.text, `${d}/${g.rel}`);
  }
  assert.match(r.out, /~\/\.codex-personal\/config\.toml/);
  const n = journalLines(home).length;
  assert.equal(n, 11, 'settings + 2 × (config.toml + 4 agent files)');
  assert.equal((await run3(home, ['apply', 'slice3'])).code, 0);
  assert.equal(journalLines(home).length, n, 'a second run journals nothing');

  const doc = await run3(home, ['doctor']);
  assert.match(doc.out, /ok +Codex marketplace snowy-config and snowy@snowy-config in ~\/\.codex-personal\/config\.toml: snowy's block, current/);
  assert.match(doc.out, /ok +~\/\.codex-personal\/agents\/snowy-implementer\.toml: current/);

  assert.equal((await run3(home, ['switch', 'snowy-agents-codex', 'off'])).code, 0);
  for (const d of ['.codex', '.codex-personal']) assert.equal(fs.existsSync(path.join(home, d, 'agents')), false, d);
  assert.equal((await run3(home, ['uninstall'])).code, 0);
  assert.deepEqual(snapshot(home, isSnowyData), before);
});

test('homes: stats counts the sessions of both Codex homes', async () => {
  const home = makeHome();
  const repo = tempDir('repo-');
  const ids = ['019a0000-0000-7000-8000-00000000000a', '019a0000-0000-7000-8000-00000000000b'];
  ['.codex', '.codex-personal'].forEach((d, i) =>
    writeJsonl(path.join(home, d, 'sessions', '2026', '12', '07', `rollout-2026-12-07T10-00-00-${ids[i]}.jsonl`), codexRollout({ id: ids[i], cwd: repo, now: NOW, daysAgo: 1 })),
  );
  const r = await run(home, ['stats', '--json'], { cwd: repo });
  assert.equal(r.code, 0, r.err);
  assert.equal(JSON.parse(r.out).agents.codex.sessions, 2);
});
