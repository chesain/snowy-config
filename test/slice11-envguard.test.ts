// Slice 11: the Codex `.env` guard. The scanner on its own, the consumer's reply as Codex's
// PreToolUse output, and a temp daemon answering fake Codex PreToolUse events end to end.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { check, commandOf, envFileArg, envguardConsumer, loadEnvNames, reason, split } from '../src/slice11/envguard.ts';
import { mapReply } from '../src/pipeline/reply.ts';
import { matches } from '../src/daemon/bus.ts';
import { ROOT } from './helpers.ts';
import { fixture, startDaemon } from './pipeline-helpers.ts';

const NAMES = loadEnvNames(ROOT);
const REVEAL = ['snowy', 'env', '--reveal'].join(' ');

// [command, denied?]
const CASES: [string, boolean][] = [
  // the brief's cases
  ['cat .env', true],
  ['cat .env.local', true],
  ['cat .env.production', true],
  ['cat .env.example', false],
  ['cat .env | grep API_KEY', true],
  ['sed -n 1,5p .env', true],
  ["sed -n '/KEY/p' .env.local", true],
  ['npm run build', false],
  // more spellings of a direct read
  ['cat ./app/.env.development.local', true],
  ['head -n 3 .env.staging', true],
  ['FOO=1 tail -f .env.test', true],
  ['sudo -u root cat /srv/app/.env', true],
  ['grep KEY .env', true],
  ['grep -f .env notes.txt', true],
  ['while read l; do echo "$l"; done < .env', true],
  ['bash -lc "cat .env"', true],
  ["sh -c 'cd app && cat .env'", true],
  ['eval "cat .env"', true],
  ['echo $(cat .env)', true],
  ['echo "`cat .env.local`"', true],
  ['diff <(cat .env) .env.example', true],
  ['python3 -c "print(open(\'.env\').read())"', true],
  ['node -e "console.log(require(\'fs\').readFileSync(\'.env.local\', \'utf8\'))"', true],
  ['cat .env*', true],
  ['cat "$HOME/proj/.env.test"', true],
  ['diff .env .env.example', true],
  // left alone
  ['cat .env.sample .env.template', false],
  ['cat .env.ex*', false],
  ['cat .envrc', false],
  ['grep -rn "\\.env" src', false],
  ['rg .env', false],
  ['ls -la .env', false],
  ['cp .env.example .env', false],
  ['echo API_KEY=x >> .env', false],
  ['dotenv -f .env run -- npm test', false],
  ['set -a; . ./.env; set +a; npm test', false],
  ['make test && go build ./...', false],
  ['git status && gh auth status', false],
  ['cargo build --release 2>&1 | tail -20', false],
  ['snowy env', false],
  ['snowy env .env.local', false],
  [`${REVEAL} API_KEY`, false],
  [`/Users/dev/.local/bin/${REVEAL} API_KEY --file .env.local`, false],
  // a reveal written so the Codex rule that forbids it would not match it: the guard denies it
  ['snowy env --file .env.local --reveal API_KEY', true],
  [`FOO=1 ${REVEAL} API_KEY`, true],
  [`~/.local/bin/${REVEAL} API_KEY`, true],
  ['snowy env --reveal=API_KEY', true],
];

test('the .env names come from env-deny.txt (the list Claude uses)', () => {
  assert.deepEqual(NAMES, ['.env', '.env.local', '.env.*.local', '.env.development', '.env.production', '.env.staging', '.env.test']);
  assert.equal(envFileArg('.env.example', NAMES), null);
  assert.equal(envFileArg('/a/b/.env.production', NAMES), '.env.production');
  assert.equal(envFileArg('.env.*', NAMES), '.env.*', 'a glob that can expand to a protected name counts');
  assert.equal(envFileArg('*', NAMES), null, 'a leading * does not match dotfiles in a shell');
});

test('the scanner denies direct .env reads and leaves builds, git, gh and snowy env alone', () => {
  const wrong = CASES.filter(([c, want]) => !!check(c, NAMES) !== want).map(([c, want]) => `${want ? 'missed' : 'false alarm'}: ${c}`);
  assert.deepEqual(wrong, []);
});

test('the shell splitter keeps quoted text together and finds nested commands', () => {
  const s = split(`A=1 cat 'my file' "x y" | grep -e "a|b" && echo $(cat .env) ; tail < in.txt 2>&1`);
  assert.deepEqual(
    s.segs.map((x) => x.words),
    [['A=1', 'cat', 'my file', 'x y'], ['grep', '-e', 'a|b'], ['echo', '$()'], ['tail']],
  );
  assert.deepEqual(s.segs[3].inputs, ['in.txt']);
  assert.deepEqual(s.nested, ['cat .env']);
});

test('the deny reason points to snowy env and names the file, never its contents', () => {
  const r = reason(check('cat .env.local', NAMES)!);
  assert.match(r, /snowy env/);
  assert.match(r, /\.env\.local/);
  const rv = reason(check('snowy env --file x --reveal K', NAMES)!);
  assert.match(rv, /--reveal KEY \[--file F\]/);
  assert.match(rv, /in their own shell/, 'Codex forbids the reveal, so the agent asks the user to run it');
  assert.doesNotMatch(r + rv, /approval|asks before/);
});

test('commandOf reads Codex Bash input only', () => {
  assert.equal(commandOf({ tool_name: 'Bash', tool_input: { command: 'cat .env' } }), 'cat .env');
  assert.equal(commandOf({ tool_name: 'Bash', tool_input: { command: ['cat', 'my .env'] } }), "cat 'my .env'");
  assert.equal(commandOf({ tool_name: 'apply_patch', tool_input: { command: '*** Begin Patch' } }), null);
  assert.equal(commandOf({ tool_name: 'mcp__fs__read', tool_input: { path: '.env' } }), null);
});

test('the consumer answers Codex tool.pre only, as a PreToolUse deny', async () => {
  const c = envguardConsumer();
  await c.start!({ paths: { repoDir: ROOT } as any, now: () => new Date(), log: () => {} });
  const ev = (agent: 'claude' | 'codex', command: string) => ({ event: { agent, event: 'tool.pre', native: 'PreToolUse' } as any, raw: { tool_name: 'Bash', tool_input: { command } } });
  assert.equal(matches(c.sync!.events, ev('claude', 'cat .env').event), false, 'Claude has its own deny rules');
  assert.equal(matches(c.sync!.events, ev('codex', 'cat .env').event), true);
  assert.equal(c.events?.length, 0, 'no async work');
  const r = (await c.sync!.reply(ev('codex', 'cat .env | head -3')))!;
  const out = JSON.parse(mapReply('codex', 'PreToolUse', r).body!);
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /snowy env/);
  assert.equal(await c.sync!.reply(ev('codex', 'npm run build')), undefined);
  assert.equal(await c.sync!.reply(ev('codex', 'cat .env.example')), undefined);
});

test('a temp daemon with envguard on denies fake Codex PreToolUse reads of .env and passes the rest', async () => {
  const d = await startDaemon({ config: { consumers: { envguard: true } } });
  try {
    const base = JSON.parse(fixture('codex', 'PreToolUse'));
    const send = (command: string) => d.post('codex', 'PreToolUse', JSON.stringify({ ...base, tool_input: { command } }));
    for (const cmd of ['cat .env', 'cat .env.local', 'cat .env.production', 'cat .env | grep KEY', 'sed -n 1p .env']) {
      const r = await send(cmd);
      assert.equal(r.status, 200, cmd);
      const out = JSON.parse(r.body);
      assert.equal(out.hookSpecificOutput.permissionDecision, 'deny', cmd);
      assert.match(out.hookSpecificOutput.permissionDecisionReason, /snowy env/, cmd);
    }
    for (const cmd of ['cat .env.example', 'npm run build', 'git status', 'gh auth status']) {
      const r = await send(cmd);
      assert.equal(r.status, 204, `${cmd} gets no reply (Codex goes ahead)`);
    }
    const claude = await d.post('claude', 'PreToolUse', JSON.stringify({ ...JSON.parse(fixture('claude', 'PreToolUse')), tool_name: 'Bash', tool_input: { command: 'cat .env' } }));
    assert.equal(claude.status, 204, 'Claude events are not the guard’s business');
  } finally {
    await d.stop();
  }
});

test('with envguard off (the default) Codex reads pass through', async () => {
  const d = await startDaemon();
  try {
    const base = JSON.parse(fixture('codex', 'PreToolUse'));
    const r = await d.post('codex', 'PreToolUse', JSON.stringify({ ...base, tool_input: { command: 'cat .env' } }));
    assert.equal(r.status, 204);
  } finally {
    await d.stop();
  }
});
