// Skill trigger evals: the case files' structure (the documented case.yaml schema plus snowy's own
// rules), their copy in the generated plugin, and `snowy evals`. No model runs here: `--run` is
// checked with a fake runner, and a trial home refuses it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, makeHome, run, tempDir } from './helpers.ts';
import { caseProblems, checkSuite, parseCaseYaml } from '../src/review/evals.ts';
import type { EvalRunner } from '../src/review/evals.ts';
import { SKILLS, checkRepo, writeRepo } from '../src/plugin/gen.ts';

// one positive (1 run) and one near-miss (2 runs) per command skill
const CASES = SKILLS.length * 2;
const SESSIONS = SKILLS.length * 3;

/** A copy of this repo's content/ in a temp folder, with the plugins generated from it. */
function repoCopy(edit?: (dir: string) => void): string {
  const dir = tempDir('snowy-repo-');
  fs.cpSync(path.join(ROOT, 'content'), path.join(dir, 'content'), { recursive: true });
  edit?.(dir);
  writeRepo(dir, false);
  return dir;
}
const caseFile = (dir: string, name: string): string => path.join(dir, 'content', 'evals', name, 'case.yaml');
const editCase = (dir: string, name: string, fn: (s: string) => string): void => fs.writeFileSync(caseFile(dir, name), fn(fs.readFileSync(caseFile(dir, name), 'utf8')));

test('evals: every snowy skill has a positive and a near-miss case, and the suite checks clean', () => {
  const s = checkSuite(ROOT);
  assert.deepEqual(s.problems, []);
  assert.deepEqual(s.cases.filter((c) => c.problems.length).map((c) => [c.name, c.problems]), []);
  assert.equal(s.cases.length, CASES);
  for (const k of SKILLS) {
    const pos = s.cases.find((c) => c.skill === k && c.kind === 'positive')!;
    const near = s.cases.find((c) => c.skill === k && c.kind === 'near-miss')!;
    assert.match(pos.prompt, new RegExp(`^/snowy:${k}\\b`));
    assert.doesNotMatch(near.prompt, /snowy|^\//i);
  }
  assert.deepEqual(checkRepo(ROOT).missing.filter((f) => f.includes('/evals/')), [], 'snowy gen copied them into the plugin');
  for (const c of s.cases) assert.equal(fs.readFileSync(path.join(ROOT, 'plugins', 'claude-plugin', 'evals', c.name, 'case.yaml'), 'utf8'), fs.readFileSync(caseFile(ROOT, c.name), 'utf8'));
});

test('evals: the YAML subset reader', () => {
  const v = parseCaseYaml(`# comment
schema_version: "1.1"
name: x-command
tags: [snowy-x, positive]
runs: 2
execution:
  max_turns: 2
  prompt: "say \\"hi\\""
graders:
  - name: a
    type: regex
    pattern: '"skill"\\s*:\\s*"it''s"'
  - name: b
    type: tool_used
    min: 0
`);
  assert.deepEqual(v, { schema_version: '1.1', name: 'x-command', tags: ['snowy-x', 'positive'], runs: 2, execution: { max_turns: 2, prompt: 'say "hi"' }, graders: [{ name: 'a', type: 'regex', pattern: `"skill"\\s*:\\s*"it's"` }, { name: 'b', type: 'tool_used', min: 0 }] });
  for (const [bad, why] of [
    ['a: 1\n\tb: 2\n', /tabs/],
    ['a: 1\na: 2\n', /line 2: duplicate key a/],
    ['a: two words\n', /line 1: quote this value: two words/],
    ['a: null\n', /quote this value/],
    ["a: 'open\n", /unterminated 'string'/],
    ['a: [x y, z]\n', /list items must be plain words/],
    ['a:\n', /a has no value/],
    ['a: 1\n  b: 2\n', /unexpected indentation/],
    ['', /empty file/],
  ] as const) assert.throws(() => parseCaseYaml(bad), why, bad);
});

test('evals: the documented case schema', () => {
  const good = parseCaseYaml(fs.readFileSync(caseFile(ROOT, 'review-near-miss'), 'utf8'));
  assert.deepEqual(caseProblems(good, 'review-near-miss'), []);
  const c = structuredClone(good);
  c.schema_version = '1.0';
  c.colour = 'blue';
  c.runs = 99;
  c.execution.max_turns = 0;
  delete c.execution.prompt;
  c.graders.push({ name: 'not-invoked', type: 'tool_used', tool: 'Skill', min: 3, max: 1 }, { name: 'x', type: 'contains' }, { name: 'y', type: 'regex', pattern: '(' }, { name: 'z', type: 'regex', pattern: 'a', match: 'maybe', target: 'stdout', arm: 'one' });
  assert.deepEqual(caseProblems(c, 'other-name'), [
    'case: unknown key colour',
    'schema_version must be "1.1" (quoted)',
    'name must be the folder name, other-name',
    'runs must be 1-50',
    'execution.prompt is missing (there is no prompt.md)',
    'execution.max_turns must be 1-200',
    'grader not-invoked: duplicate name',
    'grader not-invoked: min is above max',
    'grader x: type must be one of regex, tool_used, tool_order, file_exists, llm, baseline',
    'grader y: pattern does not compile: Invalid regular expression: /(/: Unterminated group',
    'grader z: arm must be with-only or both',
    'grader z: target must be one of last_message, trace, files, mock_calls',
    'grader z: match must be not_contains or count:N',
  ]);
  assert.deepEqual(caseProblems({ schema_version: '1.1', name: 'n', execution: { prompt: 'p' }, graders: [] }, 'n'), ['graders: at least one is required']);
});

test("evals: snowy's rules catch graders that can't see the skill, collisions, unsafe or stale cases", () => {
  const dir = repoCopy((d) => {
    editCase(d, 'plan-command', (s) => s.replace("pattern: '# /snowy:plan: plan a piece of work'", "pattern: 'snowy:plan'"));
    editCase(d, 'tasks-command', (s) => s.replace("pattern: '# /snowy:tasks: split the plan into tasks'", "pattern: 'no such heading'"));
    editCase(d, 'review-near-miss', (s) => s.replace('"(?:snowy:)?review"', '"snowy:').replace('    arm: both\n', '').replace('Review this branch', 'Run snowy review on this branch'));
    editCase(d, 'push-command', (s) => s.replace('disallowed_tools: [Bash, ', 'disallowed_tools: [').replace('max_turns: 2', 'max_turns: 10'));
    fs.rmSync(path.join(d, 'content', 'evals', 'ask-near-miss'), { recursive: true });
    fs.writeFileSync(path.join(d, 'content', 'evals', 'notes.md'), 'stray\n');
  });
  const s = checkSuite(dir);
  const by = (n: string): string[] => s.cases.find((c) => c.name === n)!.problems;
  assert.deepEqual(by('plan-command'), ['grader skill-loaded: its pattern matches the prompt itself, so it passes without the skill']);
  assert.deepEqual(by('tasks-command'), ["grader skill-loaded: its pattern does not match the generated tasks SKILL.md, so it can't see the skill load"]);
  assert.deepEqual(by('review-near-miss'), [
    "a near-miss prompt is phrased the way a user would type it: no slash command, no 'snowy'",
    ...SKILLS.filter((k) => k !== 'review').map((o) => `grader not-invoked: input_match also matches snowy:${o}`),
    'grader not-invoked: needs arm: both, so it scores in a two-arm run',
  ]);
  assert.deepEqual(by('push-command'), ['execution.disallowed_tools must include Bash: a trigger test never runs commands or edits files', 'execution.max_turns must be 3 or less: a trigger test needs only the first turn']);
  assert.deepEqual(s.problems, ['notes.md: only <case>/case.yaml files belong in content/evals', 'no near-miss case for snowy:ask']);
  // a hand edit of the generated copy is drift
  fs.appendFileSync(path.join(dir, 'plugins', 'claude-plugin', 'evals', 'plan-command', 'case.yaml'), '# edited\n');
  assert.ok(checkSuite(dir).problems.includes('1 files in plugins/claude-plugin/evals differ from content/evals; run `snowy gen`'));
});

test('snowy gen leaves eval run output alone', () => {
  const dir = repoCopy();
  for (const rel of ['results/20261209T120000/aggregate-result.json', 'plan-command/mock-recordings/x.json']) {
    const p = path.join(dir, 'plugins', 'claude-plugin', 'evals', rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, '{}');
  }
  const stray = path.join(dir, 'plugins', 'claude-plugin', 'evals', 'old-case', 'case.yaml');
  fs.mkdirSync(path.dirname(stray), { recursive: true });
  fs.writeFileSync(stray, 'x: 1\n');
  assert.deepEqual(checkRepo(dir).extra, ['plugins/claude-plugin/evals/old-case/case.yaml']);
  writeRepo(dir, false);
  assert.ok(fs.existsSync(path.join(dir, 'plugins', 'claude-plugin', 'evals', 'results', '20261209T120000', 'aggregate-result.json')));
  assert.ok(!fs.existsSync(stray), 'a case removed from content/ goes from the plugin too');
});

test('snowy evals: lists and checks; --run passes the documented flags to a fake runner; a trial home never runs', async () => {
  const home = makeHome();
  const env = { PATH: process.env.PATH, SNOWY_HOME: home, SNOWY_REPO_DIR: ROOT };
  const list = await run(home, ['evals'], { env });
  assert.equal(list.code, 0, list.err);
  assert.match(list.out, /^ok {4}ask-command {10}positive  ×1  \/snowy:ask what does git rebase --onto do\?$/m);
  assert.match(list.out, new RegExp(`evals: ${CASES} cases, structure ok; a run is ${SESSIONS} Claude sessions`));
  assert.match(list.out, /claude plugin eval plugins\/claude-plugin --no-publish --ablation none --output-dir ~\/\.local\/state\/snowy\/evals\/20261208T120000 --report /);
  const j = JSON.parse((await run(home, ['evals', '--json'], { env })).out);
  assert.equal(j.ok, true);
  assert.equal(j.cases.length, CASES);
  assert.deepEqual(j.command.slice(0, 7), ['claude', 'plugin', 'eval', 'plugins/claude-plugin', '--no-publish', '--ablation', 'none']);

  const calls: [string, string[], string][] = [];
  const runner: EvalRunner = async (cmd, args, cwd) => {
    calls.push([cmd, args, cwd]);
    return 0;
  };
  const ran = await run(home, ['evals', '--run'], { env, evalRunner: runner });
  assert.equal(ran.code, 0, ran.err);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][2], ROOT);
  assert.deepEqual(calls[0][1].slice(-4), ['--output-dir', path.join(home, '.local', 'state', 'snowy', 'evals', '20261208T120000'), '--report', path.join(home, '.local', 'state', 'snowy', 'evals', '20261208T120000', 'report.html')]);
  assert.match(ran.err, new RegExp(`evals: running ${CASES} cases \\(${SESSIONS} sessions\\)`));
  const failing = await run(home, ['evals', '--run'], { env, evalRunner: async () => 1 });
  assert.equal(failing.code, 1, "the eval's exit code comes back");

  const trial = await run(home, ['evals', '--run'], { env });
  assert.equal(trial.code, 1);
  assert.match(trial.err, /never runs outside the real home/);
  // problems: exit 1 and nothing runs
  const broken = repoCopy((d) => editCase(d, 'plan-command', (s) => s.replace('schema_version: "1.1"', 'schema_version: 1.1')));
  const bad = await run(home, ['evals', '--run'], { env: { ...env, SNOWY_REPO_DIR: broken }, evalRunner: runner });
  assert.equal(bad.code, 1);
  assert.match(bad.out, /^FAIL {2}plan-command/m);
  assert.match(bad.out, /plan-command: case\.yaml line 4: quote this value: 1\.1/);
  assert.equal(calls.length, 1);
  for (const argv of [['evals', 'x'], ['evals', '--yes']]) assert.equal((await run(home, argv, { env })).code, 2);
});
