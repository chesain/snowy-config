// `snowy route`: today's model and effort per difficulty. Codex never runs here: the resolver
// gets a fake runner, and the CLI tests put a fake `codex` script first (and alone) on PATH.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, run, tempDir } from './helpers.ts';
import { loadRouting } from '../src/plugin/gen.ts';
import { compareVersions, newestByFamily, resolveCodex, routeCommand } from '../src/plugin/route.ts';
import type { CodexRunner } from '../src/plugin/route.ts';

// Invented entries in the catalog's shape; the prompt text stands for the templates the real one carries.
const PROMPT = 'PROMPT-TEMPLATE-must-never-be-printed';
const entry = (slug: string, visibility = 'list'): object => ({ slug, visibility, display_name: slug, description: 'x', base_instructions: PROMPT, model_messages: { instructions_template: PROMPT } });
const CATALOG = JSON.stringify({
  models: [
    entry('gpt-6.2-sol'),
    entry('gpt-6.10-sol'),
    entry('gpt-6.9-sol'),
    entry('gpt-6.2-astra'),
    entry('gpt-6-astra'),
    entry('gpt-7-astra', 'hide'),
    entry('gpt-6-luna'),
    entry('gpt-reserve', 'hide'),
    entry('codex-auto-review', 'hide'),
    entry('gpt-6.3-astra-preview'),
  ],
});

const fake = (out: { status?: number | null; stdout?: string; error?: Error }, calls: string[][] = []): CodexRunner => (args) => {
  calls.push(args);
  return { status: out.status === undefined ? 0 : out.status, stdout: out.stdout ?? '', error: out.error };
};
const enoent = (): Error => Object.assign(new Error('spawnSync codex ENOENT'), { code: 'ENOENT' });

function cmd(args: string[], opts: { json?: boolean; model?: boolean } = {}, runner: CodexRunner = fake({ stdout: CATALOG })): { code: number; out: string; err: string } {
  let out = '';
  let err = '';
  const o = { secrets: new Set<string>(), raw: (s: string) => (out += s), out: (s: string) => (out += s + '\n'), err: (s: string) => (err += s + '\n') };
  const code = routeCommand(o, args, { json: !!opts.json, model: !!opts.model }, { repoDir: ROOT, codex: runner });
  return { code, out, err };
}

test('route 1. versions compare numerically, component by component', () => {
  assert.ok(compareVersions('6.10', '6.2') > 0);
  assert.ok(compareVersions('6.2', '6') > 0);
  assert.ok(compareVersions('7', '6.10') > 0);
  assert.equal(compareVersions('6', '6.0'), 0);
});

test('route 2. the newest listed slug of each family; hidden and non-matching models are ignored', () => {
  const m = newestByFamily(CATALOG);
  assert.equal(m.get('sol'), 'gpt-6.10-sol', '6.10 is newer than 6.9 and 6.2');
  assert.equal(m.get('astra'), 'gpt-6.2-astra', 'gpt-7-astra is hidden; gpt-6.3-astra-preview is not gpt-<version>-<family>');
  assert.equal(m.get('luna'), 'gpt-6-luna');
  assert.equal(m.has('reserve'), false);
  assert.deepEqual(newestByFamily(JSON.stringify([entry('gpt-6.1-sol')])).get('sol'), 'gpt-6.1-sol', 'a bare array works too');
  assert.throws(() => newestByFamily('{"nope":1}'), /no models array/);
});

test('route 3. both agents, every difficulty: Claude aliases as they are, Codex families resolved once', () => {
  const calls: string[][] = [];
  const r = cmd([], {}, fake({ stdout: CATALOG }, calls));
  assert.equal(r.code, 0);
  assert.equal(r.err, '');
  assert.deepEqual(calls, [['debug', 'models']]);
  const rows = r.out.trimEnd().split('\n');
  assert.match(rows[0], /^agent +difficulty +model +effort +tier$/);
  assert.equal(rows.length, 11);
  assert.match(r.out, /^claude +5 critical +sonnet +max +sonnet$/m);
  assert.match(r.out, /^claude +4 hard +sonnet +xhigh +sonnet$/m);
  assert.match(r.out, /^claude +3 standard +sonnet +high +sonnet$/m);
  assert.match(r.out, /^claude +2 easy +haiku +medium +haiku$/m);
  assert.match(r.out, /^claude +1 lookup +haiku +low +haiku$/m);
  assert.match(r.out, /^codex +5 critical +gpt-6\.10-sol +max +sol$/m);
  assert.match(r.out, /^codex +4 hard +gpt-6\.10-sol +xhigh +sol$/m);
  assert.match(r.out, /^codex +3 standard +gpt-6\.10-sol +high +sol$/m);
  assert.match(r.out, /^codex +2 easy +gpt-6\.10-sol +medium +sol$/m);
  assert.match(r.out, /^codex +1 lookup +gpt-6\.10-sol +low +sol$/m);
  assert.doesNotMatch(r.out, /fable|opus|astra/);
  assert.doesNotMatch(r.out, new RegExp(PROMPT));
});

test('route 4. Claude alone never runs Codex', () => {
  const calls: string[][] = [];
  const r = cmd(['claude'], {}, fake({ stdout: CATALOG }, calls));
  assert.equal(r.code, 0);
  assert.deepEqual(calls, []);
  assert.doesNotMatch(r.out, /^codex/m);
});

test('route plan is separate from every execution difficulty and resolves the newest Astra', () => {
  const calls: string[][] = [];
  const runner = fake({ stdout: JSON.stringify({ models: [entry('gpt-6.2-astra'), entry('gpt-6.3-astra')] }) }, calls);
  const plans = cmd(['plan'], { json: true }, runner);
  assert.deepEqual(JSON.parse(plans.out), [
    { agent: 'claude', difficulty: null, label: 'plan', tier: 'fable', model: 'fable', effort: 'max', source: 'alias' },
    { agent: 'codex', difficulty: null, label: 'plan', tier: 'astra', model: 'gpt-6.3-astra', effort: 'max', source: 'codex' },
  ]);
  assert.equal(plans.err, '', 'planning needs no Sol');
  assert.deepEqual(cmd(['claude', 'plan'], { model: true }, runner), { code: 0, out: 'fable\n', err: '' });
  assert.deepEqual(calls, [['debug', 'models']]);
  assert.deepEqual(cmd(['codex', 'plan'], { model: true }, runner), { code: 0, out: 'gpt-6.3-astra\n', err: '' });
  assert.match(cmd(['plan']).out, /^codex +plan +gpt-6\.2-astra +max +astra$/m);
});

test('route 5. --model prints the model only; --json prints the rows', () => {
  assert.deepEqual(cmd(['codex', '5'], { model: true }), { code: 0, out: 'gpt-6.10-sol\n', err: '' });
  assert.deepEqual(cmd(['codex', '1'], { model: true }), { code: 0, out: 'gpt-6.10-sol\n', err: '' });
  assert.deepEqual(cmd(['claude', '5'], { model: true }), { code: 0, out: 'sonnet\n', err: '' });
  const j = JSON.parse(cmd(['codex', '4'], { json: true }).out);
  assert.deepEqual(j, [{ agent: 'codex', difficulty: 4, label: 'hard', tier: 'sol', model: 'gpt-6.10-sol', effort: 'xhigh', source: 'codex' }]);
  const all = JSON.parse(cmd([], { json: true }).out);
  assert.equal(all.length, 10);
  assert.deepEqual(all[0], { agent: 'claude', difficulty: 5, label: 'critical', tier: 'sonnet', model: 'sonnet', effort: 'max', source: 'alias' });
  const d3 = JSON.parse(cmd(['3'], { json: true }).out);
  assert.deepEqual(d3.map((x: any) => `${x.agent} ${x.model}/${x.effort}`), ['claude sonnet/high', 'codex gpt-6.10-sol/high']);
});

test('route 6. any failure falls back to the last-known slug, with one line on stderr', () => {
  const r = loadRouting(ROOT);
  const cases: [string, CodexRunner, RegExp][] = [
    ['codex missing', fake({ error: enoent(), status: null }), /^snowy route: codex is not on PATH; using the last-known gpt-6\.2-astra\n$/],
    ['non-zero exit', fake({ status: 3 }), /^snowy route: codex debug models exited 3; using the last-known gpt-6\.2-astra\n$/],
    ['bad JSON', fake({ stdout: `{"models": [ ${PROMPT}` }), /^snowy route: codex debug models printed something that isn't its model catalog; using the last-known gpt-6\.2-astra\n$/],
    ['no match', fake({ stdout: JSON.stringify({ models: [entry('gpt-6.2-sol'), entry('gpt-9-astra', 'hide')] }) }), /^snowy route: Codex lists no gpt-<version>-astra model; using the last-known gpt-6\.2-astra\n$/],
  ];
  for (const [name, runner, note] of cases) {
    const x = cmd(['codex', 'plan'], { model: true }, runner);
    assert.equal(x.code, 0, name);
    assert.equal(x.out, `${r.lastKnown.astra}\n`, name);
    assert.match(x.err, note, name);
    assert.doesNotMatch(x.err, new RegExp(PROMPT), `${name}: the catalog is never echoed`);
  }
  // only the families asked for fall back; the table marks them
  const partial = cmd(['codex'], {}, fake({ stdout: JSON.stringify({ models: [entry('gpt-6.4-sol')] }) }));
  assert.equal(partial.err, '', 'execution needs no Astra');
  assert.match(partial.out, /^codex +5 critical +gpt-6\.4-sol +max +sol$/m);
  assert.match(partial.out, /^codex +1 lookup +gpt-6\.4-sol +low +sol$/m);
  const missingSol = cmd(['codex'], {}, fake({ stdout: JSON.stringify({ models: [entry('gpt-6.3-astra')] }) }));
  assert.match(missingSol.out, /^codex +5 critical +gpt-6\.2-sol +max +sol \(last known\)$/m);
  assert.doesNotMatch(missingSol.out, /astra/);
  assert.equal(JSON.parse(cmd(['codex', 'plan'], { json: true }, fake({ status: 1 })).out)[0].source, 'last-known');
  // two families missing: still one line
  const both = resolveCodex(r, ['sol', 'astra'], fake({ error: enoent(), status: null }));
  assert.deepEqual(both.lastKnown, ['sol', 'astra']);
  assert.equal(both.note, 'snowy route: codex is not on PATH; using the last-known gpt-6.2-sol, gpt-6.2-astra');
});

test('route 7. a bad agent, difficulty or flag mix exits 2', () => {
  for (const [args, opts, msg] of [
    [['gemini'], {}, /unknown agent "gemini"/],
    [['codex', '6'], {}, /difficulty must be 1-5, not "6"/],
    [['codex', '0'], {}, /difficulty must be 1-5/],
    [['claude', 'x'], {}, /difficulty must be 1-5, not "x"/],
    [['codex', 'p'], { model: true }, /difficulty must be 1-5/],
    [['codex', 'plan', '3'], {}, /unexpected argument "3"/],
    [['plan'], { model: true }, /--model needs an agent/],
    [['codex', '5', 'extra'], {}, /unexpected argument "extra"/],
    [['codex'], { model: true }, /--model needs an agent and a difficulty/],
    [['5'], { model: true }, /--model needs an agent and a difficulty/],
    [['codex', '5'], { model: true, json: true }, /--model and --json/],
  ] as [string[], { model?: boolean; json?: boolean }, RegExp][]) {
    const calls: string[][] = [];
    const r = cmd(args, opts, fake({ stdout: CATALOG }, calls));
    assert.equal(r.code, 2, args.join(' '));
    assert.match(r.err, msg);
    assert.match(r.err, /usage: snowy route \[claude\|codex\] \[plan\|1-5\] \[--model\] \[--json\]/);
    assert.equal(r.out, '');
    assert.deepEqual(calls, [], 'usage errors run nothing');
  }
});

// Through the CLI: `codex` is found on the env's PATH, which holds only a fake script.
function fakeCodexBin(catalog: string | null): { dir: string; log: string } {
  const dir = tempDir('codex-bin-');
  const log = path.join(dir, 'calls.log');
  if (catalog !== null) {
    fs.writeFileSync(path.join(dir, 'catalog.json'), catalog);
    fs.writeFileSync(path.join(dir, 'codex'), `#!/bin/sh\necho "$@" >> "${log}"\n/bin/cat "${path.join(dir, 'catalog.json')}"\n`, { mode: 0o755 });
  }
  return { dir, log };
}

test('route 8. `snowy route` through main: the fake codex on PATH, --model, a usage error, codex missing', async () => {
  const home = tempDir('home-');
  const bin = fakeCodexBin(CATALOG);
  const env = { PATH: bin.dir, SNOWY_HOME: home, SNOWY_REPO_DIR: ROOT };
  const a = await run(home, ['route', 'codex', '2', '--model'], { env });
  assert.deepEqual([a.code, a.out, a.err], [0, 'gpt-6.10-sol\n', '']);
  assert.equal(fs.readFileSync(bin.log, 'utf8'), 'debug models\n');
  const b = await run(home, ['route', 'codex', '9'], { env });
  assert.equal(b.code, 2);
  assert.match(b.err, /difficulty must be 1-5/);
  const c = await run(home, ['route', 'claude', '--dry-run'], { env });
  assert.equal(c.code, 2, 'route takes only --model and --json');
  const none = fakeCodexBin(null);
  const d = await run(home, ['route', 'codex', 'plan', '--model'], { env: { ...env, PATH: none.dir } });
  assert.deepEqual([d.code, d.out, d.err], [0, 'gpt-6.2-astra\n', 'snowy route: codex is not on PATH; using the last-known gpt-6.2-astra\n']);
  const help = await run(home, ['--help'], { env });
  assert.match(help.out, /snowy route \[claude\|codex\] \[plan\|1-5\] \[--model\] \[--json\]/);
});
