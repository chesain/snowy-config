// Slice 3 generator: content/ → both plugins, the marketplaces and the Codex agents.
// Golden files live in test/golden/{claude,codex}/; refresh them after an intended change
// with `SNOWY_UPDATE_GOLDEN=1 node --test test/slice3-gen.test.ts`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT, tempDir } from './helpers.ts';
import { frontmatter } from '../src/slice2/doctor.ts';
import { agentSources, checkRepo, codexAgentFile, driftCount, genClaudePlugin, genCodexAgents, genCodexPlugin, genMarketplaces, genRepoFiles, loadRouting, render, SKILLS, tomlText, writeRepo } from '../src/slice3/gen.ts';
import type { GenFile } from '../src/slice3/gen.ts';
import { codexPluginBlock } from '../src/slice3/pieces.ts';
import { keyPath } from '../src/slice3/toml.ts';

const GOLD = path.join(ROOT, 'test', 'golden');
const UPDATE = process.env.SNOWY_UPDATE_GOLDEN === '1';

function golden(dir: string, files: GenFile[]): void {
  const base = path.join(GOLD, dir);
  if (UPDATE) {
    fs.rmSync(base, { recursive: true, force: true });
    for (const f of files) {
      fs.mkdirSync(path.dirname(path.join(base, f.rel)), { recursive: true });
      fs.writeFileSync(path.join(base, f.rel), f.text);
    }
  }
  const want = new Map(files.map((f) => [f.rel, f.text]));
  const have: string[] = [];
  const walk = (d: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else have.push(path.relative(base, p).split(path.sep).join('/'));
    }
  };
  walk(base);
  assert.deepEqual(have.sort(), [...want.keys()].sort(), `${dir}: the golden file set differs`);
  for (const [rel, text] of want) assert.equal(fs.readFileSync(path.join(base, rel), 'utf8'), text, `${dir}/${rel} differs from its golden file`);
}

test('gen 1. golden files: Claude plugin, Codex plugin, marketplaces, Codex agents, owned fragments', () => {
  golden('claude/plugin', genClaudePlugin(ROOT));
  golden('codex/plugin', genCodexPlugin(ROOT));
  golden('codex/agents', genCodexAgents(ROOT));
  const [cm, xm] = genMarketplaces();
  golden('claude/marketplace', [{ rel: 'marketplace.json', text: cm.text }]);
  golden('codex/marketplace', [{ rel: 'marketplace.json', text: xm.text }]);
  // the owned fragments snowy writes into each agent's config, for a repo at /REPO
  golden('claude/fragment', [{ rel: 'settings.fragment.json', text: JSON.stringify({ extraKnownMarketplaces: { 'snowy-config': { source: { source: 'directory', path: '/REPO' } } }, enabledPlugins: { 'snowy@snowy-config': true } }, null, 2) + '\n' }]);
  golden('codex/fragment', [{ rel: 'config.fragment.toml', text: codexPluginBlock('/REPO').text }]);
});

test('gen 2. the plugin files checked into the repo are exactly what content/ generates', () => {
  const d = checkRepo(ROOT);
  assert.equal(driftCount(d), 0, `run \`bin/snowy gen\`: ${JSON.stringify(d)}`);
});

test('gen 3. every command skill: name, description, run only when typed in both agents', () => {
  const claude = genClaudePlugin(ROOT);
  const codex = genCodexPlugin(ROOT);
  for (const name of SKILLS) {
    const c = claude.find((f) => f.rel === `skills/${name}/SKILL.md`)!;
    const fm = frontmatter(c.text);
    assert.equal(fm.name, name);
    assert.ok(fm.description.length > 20 && fm.description.length < 300, `${name}: description`);
    assert.equal(fm['disable-model-invocation'], 'true', `${name}: Claude copy must have disable-model-invocation: true`);
    assert.equal(fm.model, undefined, `${name}: a model in a skill's frontmatter would switch the session's model`);
    assert.equal(fm.effort, undefined, `${name}: no effort in frontmatter`);
    const x = codex.find((f) => f.rel === `skills/${name}/SKILL.md`)!;
    const xf = frontmatter(x.text);
    assert.equal(xf.name, name);
    assert.equal(xf.description, fm.description);
    assert.equal(xf['disable-model-invocation'], undefined, 'Claude-only keys stay out of the Codex copy');
    const policy = codex.find((f) => f.rel === `skills/${name}/agents/openai.yaml`)!;
    assert.match(policy.text, /^policy:\n  allow_implicit_invocation: false$/m);
    assert.match(policy.text, new RegExp(`display_name: "snowy:${name}"`));
    for (const t of [c.text, x.text]) assert.doesNotMatch(t, /\{\{|\}\}/, `${name}: unrendered placeholder`);
  }
});

test('gen 4. the two copies differ only where the agents do', () => {
  const claude = new Map(genClaudePlugin(ROOT).map((f) => [f.rel, f.text]));
  const codex = new Map(genCodexPlugin(ROOT).map((f) => [f.rel, f.text]));
  const c = (n: string): string => claude.get(`skills/${n}/SKILL.md`)!;
  const x = (n: string): string => codex.get(`skills/${n}/SKILL.md`)!;
  // commands
  assert.match(c('plan'), /`\/snowy:tasks`/);
  assert.match(x('plan'), /`\$snowy:tasks`/);
  // questions
  assert.match(c('plan'), /AskUserQuestion/);
  assert.doesNotMatch(x('plan'), /AskUserQuestion/);
  assert.match(x('plan'), /numbered, with lettered options/);
  // per-task model and effort
  assert.match(c('execute'), /Agent tool, `subagent_type: "snowy:implementer"`, `model: "<task model>"`, `effort: "<task effort>"`/);
  assert.match(x('execute'), /`spawn_agent` with `agent_type: "snowy-implementer"`, `model: "<task model>"`, `reasoning_effort: "<task effort>"`/);
  // worktree isolation only in Claude
  assert.match(c('execute'), /isolation: "worktree"/);
  assert.doesNotMatch(x('execute'), /isolation/);
  assert.match(x('execute'), /one at a time/);
  // who drove
  assert.match(c('review'), /--driver claude/);
  assert.match(x('review'), /--driver codex/);
  // :ask fallbacks
  assert.match(c('ask'), /`\/btw <question>`/);
  assert.match(x('ask'), /`\/side <question>`/);
  // arguments
  assert.match(c('plan'), /\$ARGUMENTS/);
  assert.match(x('plan'), /the text after `\$snowy:plan` in the user's message/);
});

test('gen 5. routing lives in content/routing.json and is embedded from there', () => {
  const r = loadRouting(ROOT);
  assert.deepEqual(r.levels.map((l) => l.difficulty).sort(), [1, 2, 3, 4, 5]);
  const claude = genClaudePlugin(ROOT).find((f) => f.rel === 'skills/tasks/SKILL.md')!.text;
  const codex = genCodexPlugin(ROOT).find((f) => f.rel === 'skills/tasks/SKILL.md')!.text;
  for (const l of r.levels) {
    assert.ok(claude.includes(`| ${l.difficulty} ${l.label} | ${l.shape} | \`${l.claude.model}\` | \`${l.claude.effort}\` |`), `claude row ${l.difficulty}`);
    assert.ok(codex.includes(`| ${l.difficulty} ${l.label} | ${l.shape} | \`${l.codex.model}\` | \`${l.codex.effort}\` |`), `codex row ${l.difficulty}`);
  }
  // a one-line change in the table reaches every generated skill
  const repo = tempDir('repo-');
  fs.cpSync(path.join(ROOT, 'content'), path.join(repo, 'content'), { recursive: true });
  const j = JSON.parse(fs.readFileSync(path.join(repo, 'content', 'routing.json'), 'utf8'));
  j.models.codex.push('gpt-7-nova');
  j.levels.find((l: any) => l.difficulty === 5).codex.model = 'gpt-7-nova';
  fs.writeFileSync(path.join(repo, 'content', 'routing.json'), JSON.stringify(j));
  const after = genCodexPlugin(repo).find((f) => f.rel === 'skills/tasks/SKILL.md')!.text;
  assert.match(after, /\| 5 critical \| .* \| `gpt-7-nova` \| `xhigh` \|/);
  assert.match(genCodexAgents(repo).find((f) => f.rel === 'snowy-plan-reviewer.toml')!.text, /^model = "gpt-7-nova"$/m);
  // a model that isn't listed is refused
  j.levels.find((l: any) => l.difficulty === 1).claude.model = 'haiku-typo';
  fs.writeFileSync(path.join(repo, 'content', 'routing.json'), JSON.stringify(j));
  assert.throws(() => loadRouting(repo), /haiku-typo/);
});

test('gen 6. agents: Claude tool lists and tiers, Codex TOML with model only for fixed-tier agents', () => {
  const claude = new Map(genClaudePlugin(ROOT).map((f) => [f.rel, f.text]));
  const codex = new Map(genCodexAgents(ROOT).map((f) => [f.rel, f.text]));
  const names = agentSources(ROOT).map((a) => a.name);
  assert.deepEqual(names, ['implementer', 'plan-reviewer', 'security-reviewer', 'task-reviewer']);
  const fm = (n: string): Record<string, string> => frontmatter(claude.get(`agents/${n}.md`)!);
  assert.equal(fm('plan-reviewer').tools, 'Read, Grep, Glob');
  assert.equal(fm('plan-reviewer').disallowedTools, 'Edit, Write, NotebookEdit');
  assert.equal(fm('plan-reviewer').model, 'fable');
  assert.equal(fm('plan-reviewer').effort, 'xhigh');
  assert.equal(fm('implementer').tools, 'Read, Grep, Glob, Bash, Edit, Write');
  assert.equal(fm('implementer').model, undefined, 'per-task agents take model and effort per call');
  assert.equal(fm('task-reviewer').tools, 'Read, Grep, Glob, Bash');
  for (const n of names) {
    const t = codex.get(codexAgentFile(n))!;
    assert.match(t, /^# snowy:generated /);
    assert.match(t, new RegExp(`^name = "snowy-${n}"$`, 'm'));
    assert.match(t, /^description = ".+"$/m);
    assert.match(t, /^developer_instructions = '''\nAccess: /m);
    // Codex: a model in the file beats the spawn's, so per-task agents set none
    const fixed = n === 'plan-reviewer' || n === 'security-reviewer';
    assert.equal(/^model = /m.test(t), fixed, n);
    assert.equal(/^model_reasoning_effort = /m.test(t), fixed, n);
    // only keys Codex 0.174.0's agent role file accepts
    for (const line of t.split('\n')) {
      const m = /^([a-z_]+) = /.exec(line);
      if (m) assert.ok(['name', 'description', 'model', 'model_reasoning_effort', 'developer_instructions'].includes(m[1]), m[1]);
    }
  }
});

test('gen 7. templates refuse unknown placeholders; TOML strings stay valid', () => {
  const r = loadRouting(ROOT);
  assert.throws(() => render('{{nope}}', 'claude', r, { skill: 'x', repoDir: ROOT }), /unknown placeholder \{\{nope\}\}/);
  assert.equal(render('a{{#claude}}C{{/claude}}{{#codex}}X{{/codex}}b', 'codex', r, { skill: 'x', repoDir: ROOT }), 'aXb');
  assert.equal(render('a\n{{#claude}}\nC\n{{/claude}}\nb\n', 'codex', r, { skill: 'x', repoDir: ROOT }), 'a\nb\n');
  assert.equal(tomlText('plain\n'), "'''\nplain\n'''");
  assert.equal(tomlText("has ''' inside\\ and \"q\"\n"), '"""\nhas \'\'\' inside\\\\ and \\"q\\"\n"""');
  assert.deepEqual(keyPath('plugins."snowy@snowy-config".enabled'), ['plugins', 'snowy@snowy-config', 'enabled']);
  assert.deepEqual(keyPath(" marketplaces . 'snowy-config' "), ['marketplaces', 'snowy-config']);
});

test('gen 8. `snowy gen` writes into a repo copy and removes stale files from owned folders', () => {
  const repo = tempDir('repo-');
  fs.cpSync(path.join(ROOT, 'content'), path.join(repo, 'content'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'plugins', 'claude-plugin', 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'plugins', 'claude-plugin', 'hooks', 'register.tsx'), '// hand-written\n');
  fs.mkdirSync(path.join(repo, 'plugins', 'codex-plugin', 'skills', 'old'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'plugins', 'codex-plugin', 'skills', 'old', 'SKILL.md'), 'stale\n');
  assert.ok(driftCount(checkRepo(repo)) > 0);
  const dry = writeRepo(repo, true);
  assert.ok(dry.written.length === genRepoFiles(repo).length);
  assert.deepEqual(dry.removed, ['plugins/codex-plugin/skills/old/SKILL.md']);
  assert.equal(fs.existsSync(path.join(repo, '.claude-plugin')), false, '--dry-run writes nothing');
  writeRepo(repo, false);
  assert.equal(driftCount(checkRepo(repo)), 0);
  assert.equal(fs.readFileSync(path.join(repo, 'plugins', 'claude-plugin', 'hooks', 'register.tsx'), 'utf8'), '// hand-written\n', 'the mod is not the generator\'s');
});

// `claude plugin validate` reads the manifest, skills, agents and the mod as Claude Code
// will. It runs with a throwaway HOME so nothing is written to the real one.
test('gen 9. claude plugin validate passes on the plugin folder and the marketplace', (t) => {
  const which = spawnSync('sh', ['-c', 'command -v claude'], { encoding: 'utf8' });
  if (which.status !== 0 || process.env.SNOWY_SKIP_CLAUDE === '1') {
    t.skip('claude is not on PATH (or SNOWY_SKIP_CLAUDE=1); skipped');
    return;
  }
  const home = tempDir('claude-home-');
  const env = { PATH: process.env.PATH, HOME: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude') };
  for (const target of [path.join(ROOT, 'plugins', 'claude-plugin'), ROOT]) {
    const r = spawnSync('claude', ['plugin', 'validate', target, '--strict', '--json'], { encoding: 'utf8', env, timeout: 120_000 });
    assert.equal(r.status, 0, `claude plugin validate ${path.relative(ROOT, target) || '.'}:\n${r.stdout}\n${r.stderr}`);
  }
});
