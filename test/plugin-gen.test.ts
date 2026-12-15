// Slice 3 generator: shared/ → both plugins, the marketplaces and the Codex agents.
// Golden files live in test/golden/{claude,codex}/; refresh them after an intended change
// with `SNOWY_UPDATE_GOLDEN=1 node --test test/plugin-gen.test.ts`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT, tempDir } from './helpers.ts';
import { frontmatter } from '../src/prune/doctor.ts';
import { agentSources, checkRepo, codexAgentFile, driftCount, genClaudePlugin, genCodexAgents, genCodexPlugin, genMarketplaces, genRepoFiles, loadRouting, render, SKILLS, tomlText, writeRepo } from '../src/plugin/gen.ts';
import type { GenFile } from '../src/plugin/gen.ts';
import { codexPluginBlock } from '../src/plugin/pieces.ts';
import { keyPath } from '../src/plugin/toml.ts';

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

test('gen 2. the plugin files checked into the repo are exactly what shared/ generates', () => {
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
  assert.match(x('execute'), /`spawn_agent` with `agent_type: "snowy-implementer"`, `model: "<today's slug for the task's family>"`, `reasoning_effort: "<task effort>"`/);
  assert.match(x('execute'), /Run `snowy route codex` once now/);
  assert.doesNotMatch(c('execute'), /snowy route/, 'Claude passes the alias; Claude Code resolves it');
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

test('gen 5. routing lives in shared/routing.json and is embedded from there', () => {
  const r = loadRouting(ROOT);
  assert.deepEqual(r.levels.map((l) => l.difficulty).sort(), [1, 2, 3, 4, 5]);
  const claude = genClaudePlugin(ROOT).find((f) => f.rel === 'skills/tasks/SKILL.md')!.text;
  const codex = genCodexPlugin(ROOT).find((f) => f.rel === 'skills/tasks/SKILL.md')!.text;
  for (const l of r.levels) {
    assert.ok(claude.includes(`| ${l.difficulty} ${l.label} | ${l.shape} | \`${l.claude.model}\` | \`${l.claude.effort}\` |`), `claude row ${l.difficulty}`);
    assert.ok(codex.includes(`| ${l.difficulty} ${l.label} | ${l.shape} | \`${l.codex.model}\` | \`${l.codex.effort}\` |`), `codex row ${l.difficulty}`);
  }
  assert.deepEqual(r.plan, { claude: { model: 'fable', effort: 'max', fallback: 'opus' }, codex: { model: 'astra', effort: 'max' } });
  assert.deepEqual(r.levels.map((l) => `${l.difficulty} ${l.claude.model}/${l.claude.effort} ${l.codex.model}/${l.codex.effort}`).sort().reverse(), [
    '5 sonnet/max sol/max',
    '4 sonnet/xhigh sol/xhigh',
    '3 sonnet/high sol/high',
    '2 haiku/medium sol/medium',
    '1 haiku/low sol/low',
  ]);
  assert.deepEqual(r.models, { claude: ['haiku', 'sonnet'], codex: ['sol'] });
  assert.deepEqual(r.efforts, { claude: ['low', 'medium', 'high', 'xhigh', 'max'], codex: ['low', 'medium', 'high', 'xhigh', 'max'] });
  assert.deepEqual(r.lastKnown, { sol: 'gpt-6.2-sol', astra: 'gpt-6.2-astra' });
  assert.equal((r as any).lastResort, undefined);
  // a one-line change in the table reaches every generated skill
  const repo = tempDir('repo-');
  fs.cpSync(path.join(ROOT, 'shared'), path.join(repo, 'shared'), { recursive: true });
  const file = path.join(repo, 'shared', 'routing.json');
  const j = JSON.parse(fs.readFileSync(file, 'utf8'));
  j.models.codex.push('nova');
  j.lastKnown.nova = 'gpt-7-nova';
  j.levels.find((l: any) => l.difficulty === 5).codex.model = 'nova';
  fs.writeFileSync(file, JSON.stringify(j));
  const after = genCodexPlugin(repo).find((f) => f.rel === 'skills/tasks/SKILL.md')!.text;
  assert.match(after, /\| 5 critical \| .* \| `nova` \| `max` \|/);
  assert.match(genCodexPlugin(repo).find((f) => f.rel === 'skills/execute/SKILL.md')!.text, /`codex nova\/max`/);
  j.plan.claude.effort = 'xhigh';
  fs.writeFileSync(file, JSON.stringify(j));
  const updated = genClaudePlugin(repo);
  assert.equal(frontmatter(updated.find((f) => f.rel === 'agents/planner.md')!.text).effort, 'xhigh');
  assert.match(updated.find((f) => f.rel === 'skills/tasks/SKILL.md')!.text, /`model: "fable"` and `effort: "xhigh"`/);
  // a model that isn't on the ladder is refused
  const bad = (edit: (x: any) => void, msg: RegExp): void => {
    const k = structuredClone(j);
    edit(k);
    fs.writeFileSync(file, JSON.stringify(k));
    assert.throws(() => loadRouting(repo), msg);
  };
  bad((k) => (k.levels.find((l: any) => l.difficulty === 1).claude.model = 'haiku-typo'), /haiku-typo/);
  bad((k) => (k.levels.find((l: any) => l.difficulty === 1).codex.effort = 'ultra'), /effort "ultra" is not in efforts\.codex/);
  bad((k) => (k.plan.claude.effort = 'high'), /plan.claude needs a model at xhigh or max/);
  bad((k) => k.models.claude.push('opus'), /separate from workers/);
  bad((k) => k.models.claude.push('fable'), /separate from workers/);
  bad((k) => k.models.codex.push('astra'), /separate from workers/);
  bad((k) => (k.levels[0].codex.model = 'astra'), /"astra" is not in models.codex/);
  bad((k) => delete k.lastKnown.astra, /Codex family "astra" needs a last-known slug/);
  // every Codex family needs a last-known slug of that family
  bad((k) => delete k.lastKnown.nova, /Codex family "nova" needs a last-known slug/);
  bad((k) => (k.lastKnown.nova = 'gpt-7-astra'), /Codex family "nova" needs a last-known slug gpt-<version>-nova/);
  bad((k) => (k.lastKnown.nova = 'nova'), /Codex family "nova"/);
});

test('gen 6. agents: Claude tool lists and tiers, Codex TOML with no model and a fixed effort only for fixed-tier agents', () => {
  const claude = new Map(genClaudePlugin(ROOT).map((f) => [f.rel, f.text]));
  const codex = new Map(genCodexAgents(ROOT).map((f) => [f.rel, f.text]));
  const names = agentSources(ROOT).map((a) => a.name);
  assert.deepEqual(names, ['implementer', 'plan-reviewer', 'planner', 'security-reviewer', 'task-reviewer']);
  const fm = (n: string): Record<string, string> => frontmatter(claude.get(`agents/${n}.md`)!);
  assert.equal(fm('plan-reviewer').tools, 'Read, Grep, Glob');
  assert.equal(fm('plan-reviewer').disallowedTools, 'Edit, Write, NotebookEdit');
  assert.equal(fm('plan-reviewer').model, 'fable');
  assert.equal(fm('plan-reviewer').effort, 'max');
  assert.equal(fm('planner').model, 'fable');
  assert.equal(fm('planner').effort, 'max');
  assert.equal(fm('planner').tools, 'Read, Grep, Glob');
  assert.equal(fm('security-reviewer').model, 'sonnet');
  assert.equal(fm('implementer').tools, 'Read, Grep, Glob, Bash, Edit, Write');
  assert.equal(fm('implementer').model, undefined, 'per-task agents take model and effort per call');
  assert.equal(fm('task-reviewer').tools, 'Read, Grep, Glob, Bash');
  for (const n of names) {
    const t = codex.get(codexAgentFile(n))!;
    assert.match(t, /^# snowy:generated /);
    assert.match(t, new RegExp(`^name = "snowy-${n}"$`, 'm'));
    assert.match(t, /^description = ".+"$/m);
    assert.match(t, /^developer_instructions = '''\nAccess: /m);
    // Codex: a model in the file beats the spawn's, so no file pins one (the spawn passes today's
    // slug from `snowy route codex`); the fixed-tier agents fix their effort only
    const fixed = n === 'planner' || n === 'plan-reviewer' || n === 'security-reviewer';
    assert.equal(/^model = /m.test(t), false, n);
    assert.equal(/^model_reasoning_effort = "max"$/m.test(t), fixed, n);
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
  fs.cpSync(path.join(ROOT, 'shared'), path.join(repo, 'shared'), { recursive: true });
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

test('gen 10. planning uses its own route, including cross-family review, and workers stay on numbered routes', () => {
  const r = loadRouting(ROOT);
  const R = (s: string, a: 'claude' | 'codex'): string => render(s, a, r, { skill: 'x', repoDir: ROOT });
  assert.equal(R('{{model:plan}} {{othermodel:plan}} {{effort:plan}} {{othereffort:1}}', 'claude'), 'fable astra max low');
  assert.equal(R('{{model:2}} {{othermodel:4}}', 'codex'), 'sol sonnet');
  assert.equal(R('-m {{othershellmodel:plan}}', 'claude'), '-m "$(snowy route codex plan --model)"');
  assert.equal(R('-m {{shellmodel:2}}', 'codex'), '-m "$(snowy route codex 2 --model)"');
  assert.equal(R('--model {{othershellmodel:plan}}', 'codex'), '--model fable');
  assert.equal(R('--model {{shellmodel:3}}', 'claude'), '--model sonnet');
  assert.equal(R('{{routeexample:4}}', 'codex'), 'codex sol/xhigh');
  for (const f of [...genClaudePlugin(ROOT), ...genCodexPlugin(ROOT), ...genCodexAgents(ROOT)]) {
    assert.doesNotMatch(f.text, /luna|ultra|last try/i, f.rel);
    assert.doesNotMatch(f.text, /-m (astra|sol)\b|model: "(astra|sol)"|^model = /m, f.rel);
    if (/^skills\/(execute|review)\//.test(f.rel)) {
      assert.doesNotMatch(f.text, /\b(fable|opus|astra)\b|snowy route codex plan/i, f.rel);
    }
  }
  const c = new Map(genClaudePlugin(ROOT).map((f) => [f.rel, f.text]));
  const x = new Map(genCodexPlugin(ROOT).map((f) => [f.rel, f.text]));
  for (const name of ['plan', 'tasks', 'validate']) {
    const file = 'skills/' + name + '/SKILL.md';
    assert.match(c.get(file)!, /`subagent_type: "snowy:planner"`, `model: "fable"` and `effort: "max"`/);
    assert.match(c.get(file)!, /retry with `model: "opus"` at the same effort/);
    assert.match(x.get(file)!, /snowy route codex plan --model.*"snowy-planner".*fork_turns: "none".*printed astra slug.*reasoning_effort: "max"/);
  }
  assert.match(c.get('skills/plan/SKILL.md')!, /codex exec --sandbox read-only --ephemeral -m "\$\(snowy route codex plan --model\)" -c model_reasoning_effort="max"/);
  assert.match(x.get('skills/plan/SKILL.md')!, /--model fable --effort max --fallback-model opus/);
  assert.match(x.get('skills/plan/SKILL.md')!, /"snowy-plan-reviewer".*printed astra slug.*reasoning_effort: "max"/);
  assert.match(x.get('skills/review/SKILL.md')!, /snowy route codex 5 --model.*"snowy-security-reviewer".*reasoning_effort: "max"/);
  assert.match(c.get('skills/review/SKILL.md')!, /`model: "sonnet"`, `effort: "max"`/);
  for (const plugin of [c, x]) {
    const execute = plugin.get('skills/execute/SKILL.md')!;
    assert.match(execute, /Recompute the route even for resumed tasks/);
    assert.match(execute, /current row \+ 1, capped at 5/);
    assert.match(execute, /At row 5, stop retrying/);
    assert.match(execute, /`blocked`.*snowy:tasks/);
    assert.match(plugin.get('skills/tasks/SKILL.md')!, /Steps:.*\nEdges:.*\nRED:.*\nGREEN:.*\nVerify:/);
    assert.match(plugin.get('skills/validate/SKILL.md')!, /Skip this step if nothing failed\.[\s\S]+read-only planner/);
  }
});
