import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { run, tempDir } from './helpers.ts';
import { display, entropy, parseDotenv } from '../src/env/dotenv.ts';

// Dummy secrets are assembled at runtime so no token-shaped string sits in the repo
// (secret scanners would flag it on push). None of these are real.
const j = (...p: string[]): string => p.join('');
const R = 'Zq8xK2mN7pL4vR9tW3yB6cH1dF5gJ0sA'; // filler
const S: Record<string, string> = {
  OPENAI_API_KEY: j('sk', '-proj-', R, 'x9f2c'),
  STRIPE_LIVE: j('sk', '_live_', R),
  STRIPE_TEST: j('sk', '_test_', R.slice(0, 20)),
  STRIPE_RESTRICTED: j('rk', '_live_', R.slice(2, 26)),
  GH_PERSONAL: j('gh', 'p_', R, '1234'),
  GH_OAUTH: j('gh', 'o_', R),
  GH_SERVER: j('gh', 's_', R),
  GH_FINE: j('github', '_pat_', R, '_', R),
  GITLAB: j('gl', 'pat-', R.slice(0, 20)),
  SLACK_BOT: j('xo', 'xb-', '123456789012-', R.slice(0, 24)),
  SLACK_USER: j('xo', 'xp-', '123456789012-', R.slice(4, 28)),
  AWS_ID: j('AK', 'IA', 'QWERTYUIOPASDFGH'),
  AWS_TEMP_ID: j('AS', 'IA', 'ZXCVBNMLKJHGFDSA'),
  GOOGLE_MAPS: j('AI', 'za', 'Sy', R),
  JWT_VALUE: j('ey', 'J', 'hbGciOiJIUzI1NiJ9.', 'eyJzdWIiOiIxIn0.', R),
  NPM_PUBLISH: j('np', 'm_', R.slice(0, 36)),
  PYPI_UPLOAD: j('py', 'pi-', 'AgEIcHlwaS5vcmc', R),
  DB_PASSWORD: 'hunter2-dummy',
  SESSION_SECRET: j('sess-', R),
  COOKIE_SALT: 'salty-dummy-salt-value',
  AUTH_HEADER: j('Bearer-', R.slice(0, 18)),
  SIGNING_KEY: j('sign-', R.slice(3, 23)),
  CERT_BODY: 'cert-body-dummy-0001',
  SENTRY_DSN: j('https://', 'abc123def456', '@o1.ingest.example.io/42'),
  MY_PWD: 'pwd-dummy-1',
  SOME_CREDENTIAL: 'credential-dummy-value',
  PRIVATE_THING: 'private-dummy-value-xyz',
  ACCESS_TOKEN: j('tok-', R),
  RANDOM_BLOB: 'Xk9mP2qL7vR4tY8wZ3nB6cF1',
};
const PEM = j('-----BEGIN', ' PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\nYm9ndXMtZHVtbXkta2V5LWRhdGE=\n-----END PRIVATE KEY-----');
const URL_PW = 'Pg-dummy-pass-77';
const REDIS_PW = 'r3dis-dummy-pw';
const QS_TOKEN = 'tok-dummy-1234567890abcd';
const QS_SIG = 'abcdef0123456789abcd';
const HOOK_TOKEN = 'Zx9q2LmP4rT7vW1yK8nB3cD5';
const ALL_SECRETS = [...Object.values(S), PEM, URL_PW, REDIS_PW, QS_TOKEN, QS_SIG, HOOK_TOKEN];

const PLAIN: Record<string, string> = {
  PORT: '3000',
  NODE_ENV: 'development',
  LOG_LEVEL: 'debug',
  FEATURE_X: 'true',
  HOMEPAGE: 'https://example.com/docs',
  BUILD_DIR: '/var/build/output/artifacts/2026',
  BIG_NUMBER: '12345678901234567890123',
};

function envText(): string {
  return [
    '# app settings',
    ...Object.entries(PLAIN).map(([k, v]) => `${k}=${v}`),
    'export EXPORTED=yes',
    "SINGLE='single quoted value'",
    'DOUBLE="double # not a comment"',
    'INLINE=plain value # trailing comment',
    'APP_NAME="My App"',
    '',
    ...Object.entries(S).map(([k, v]) => `${k}=${v}`),
    `TLS_PEM="${PEM}"`,
    `DATABASE_URL=postgres://app:${URL_PW}@db.internal:5432/app?sslmode=require`,
    `REDIS_URL=redis://:${REDIS_PW}@cache:6379/0`,
    `CALLBACK=https://api.example.com/hook?page=2&token=${QS_TOKEN}&sig=${QS_SIG}`,
    `WEBHOOK=https://hooks.example.com/services/T0AAAAAAA/B0BBBBBBB/${HOOK_TOKEN}`,
    'EMPTY_ONE=',
    'EMPTY_QUOTED=""',
    'FEATURE_X=true',
    'this line is MALFORMED-CONTENT-123',
    'BAD KEY=value-MALFORMED-xyz',
    "UNTERMINATED='abc MALFORMED-q",
    '',
  ].join('\n');
}

function makeRepo(): { repo: string; home: string } {
  const repo = tempDir('repo-');
  fs.mkdirSync(path.join(repo, '.git'));
  fs.mkdirSync(path.join(repo, 'src', 'deep'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.env'), envText());
  fs.writeFileSync(path.join(repo, '.env.local'), `LOCAL_ONLY=1\nPORT=4000\nNODE_ENV=${S.SESSION_SECRET}\n`);
  fs.writeFileSync(path.join(repo, '.env.example'), 'PORT=\nNODE_ENV=\nMISSING_ONE=EXAMPLE-CANARY\nOPENAI_API_KEY=\n');
  for (const n of ['.env.template', '.env.sample', '.env.dist', '.env.production.example']) fs.writeFileSync(path.join(repo, n), 'SKIPPED_KEY=TEMPLATE-CANARY\n');
  return { repo, home: tempDir('home-') };
}

test('snowy env: every key in order, secrets masked, plain values in full, report', async () => {
  const { repo, home } = makeRepo();
  const r = await run(home, ['env'], { cwd: path.join(repo, 'src', 'deep') });
  assert.equal(r.code, 0, r.err);
  const out = r.out;
  for (const v of ALL_SECRETS) assert.ok(!out.includes(v), `full secret printed: ${v.slice(0, 6)}…`);
  for (const bad of ['MALFORMED', 'CANARY', 'SKIPPED_KEY']) assert.ok(!out.includes(bad), bad);
  for (const [k, v] of Object.entries(PLAIN)) assert.match(out, new RegExp(`^  ${k}=${v.replace(/[/.]/g, '\\$&')}$`, 'm'));
  assert.match(out, /^ {2}EXPORTED=yes$/m);
  assert.match(out, /^ {2}SINGLE=single quoted value$/m);
  assert.match(out, /^ {2}DOUBLE=double # not a comment$/m);
  assert.match(out, /^ {2}INLINE=plain value$/m);
  assert.match(out, /^ {2}OPENAI_API_KEY=sk-p…9f2c \(\d+ chars\)$/m);
  assert.match(out, /^ {2}DB_PASSWORD=•••• \(13 chars\)$/m);
  assert.match(out, /^ {2}AWS_ID=AKIA…DFGH \(20 chars\)$/m);
  assert.match(out, /^ {2}TLS_PEM=----…---- \(\d+ chars\)$/m);
  assert.match(out, /^ {2}RANDOM_BLOB=Xk9m…6cF1 \(24 chars\)$/m);
  assert.match(out, /^ {2}DATABASE_URL=postgres:\/\/app:••••@db\.internal:5432\/app\?sslmode=require$/m);
  assert.match(out, /^ {2}REDIS_URL=redis:\/\/:••••@cache:6379\/0$/m);
  assert.match(out, /^ {2}CALLBACK=https:\/\/api\.example\.com\/hook\?page=2&token=tok-…abcd \(24 chars\)&sig=abcd…abcd \(20 chars\)$/m);
  assert.match(out, /^ {2}EMPTY_ONE=\(empty\)$/m);
  // file order: the first keys are the plain ones, in file order
  const keys = out.split('\n').filter((l) => l.startsWith('  ') && l.includes('=')).map((l) => l.trim().split('=')[0]);
  assert.deepEqual(keys.slice(0, 7), Object.keys(PLAIN));
  // report
  assert.match(out, /duplicate keys: FEATURE_X \(lines 5, \d+\)/);
  assert.match(out, /empty values: EMPTY_ONE, EMPTY_QUOTED/);
  assert.match(out, /in \.env\.example but missing here: MISSING_ONE/);
  assert.match(out, /malformed lines \(not shown\): \d+, \d+, \d+/);
  // only .env and .env.local, .env first, paths relative to the cwd
  const headers = out.split('\n').filter((l) => /^\S.*\(\d+ keys\)$/.test(l));
  assert.deepEqual(headers.map((h) => h.split(' ')[0]), ['../../.env', '../../.env.local']);
  assert.match(out, /NODE_ENV=sess…/, '.env.local secret by entropy is masked');

  const js = await run(home, ['env', '--json'], { cwd: repo });
  for (const v of ALL_SECRETS) assert.ok(!js.out.includes(v));
  const parsed = JSON.parse(js.out);
  assert.deepEqual(parsed.files.map((f: any) => f.file), ['.env', '.env.local']);
  assert.ok(!('value' in parsed.files[0].keys[0]));
  assert.equal(parsed.files[1].missingFromExample.join(), 'MISSING_ONE,OPENAI_API_KEY');
});

test('snowy env --reveal prints exactly one value, nothing else', async () => {
  const { repo, home } = makeRepo();
  let r = await run(home, ['env', '--reveal', 'OPENAI_API_KEY'], { cwd: repo });
  assert.equal(r.code, 0);
  assert.equal(r.out, S.OPENAI_API_KEY + '\n');
  assert.equal(r.err, '');
  r = await run(home, ['env', '--reveal', 'TLS_PEM', '--file', '.env'], { cwd: repo });
  assert.equal(r.out, PEM + '\n');
  r = await run(home, ['env', '--reveal', 'LOCAL_ONLY'], { cwd: repo });
  assert.equal(r.out, '1\n');
  r = await run(home, ['env', '--reveal', 'NOPE'], { cwd: repo });
  assert.equal(r.code, 1);
  assert.equal(r.out, '');
  // PORT differs between .env and .env.local: ambiguous without --file
  r = await run(home, ['env', '--reveal', 'PORT'], { cwd: repo });
  assert.equal(r.code, 1);
  assert.match(r.err, /different values/);
  assert.ok(!r.err.includes('3000') && !r.err.includes('4000'));
  r = await run(home, ['env', '--reveal', 'PORT', '--file', '.env.local'], { cwd: repo });
  assert.equal(r.out, '4000\n');
  assert.equal((await run(home, ['env', '--reveal'], { cwd: repo })).code, 2);
  assert.equal((await run(home, ['env', '--reveal', 'X', '--json'], { cwd: repo })).code, 2);
});

test('snowy env: explicit files, no files, missing file', async () => {
  const { repo, home } = makeRepo();
  const r = await run(home, ['env', '.env.local'], { cwd: repo });
  assert.match(r.out, /^\.env\.local \(3 keys\)$/m);
  assert.ok(!/^\.env \(/m.test(r.out), 'only the named file');
  const empty = tempDir('empty-');
  assert.match((await run(home, ['env'], { cwd: empty })).out, /no \.env files/);
  assert.equal((await run(home, ['env', 'nope.env'], { cwd: empty })).code, 1);
});

test('dotenv parser', () => {
  const t = [
    'A=1',
    'export B = two ',
    "C='x # y'",
    'D="line1\\nline2 \\"q\\""',
    'E="multi',
    'line',
    'value" # done',
    'F=val#nospace',
    'G= # only comment',
    '# comment',
    '',
    'H=',
    '1BAD=x',
    'I="x" trailing',
  ].join('\r\n');
  const p = parseDotenv(t);
  assert.deepEqual(
    p.entries.map((e) => [e.key, e.value, e.line]),
    [
      ['A', '1', 1],
      ['B', 'two', 2],
      ['C', 'x # y', 3],
      ['D', 'line1\nline2 "q"', 4],
      ['E', 'multi\nline\nvalue', 5],
      ['F', 'val#nospace', 8],
      ['G', '', 9],
      ['H', '', 12],
    ],
  );
  assert.deepEqual(p.malformed, [13, 14]);
  assert.deepEqual(parseDotenv('A="never closed\nB=1\n').malformed, [1]);
});

test('display rules', () => {
  assert.equal(display('NODE_ENV', 'development').text, 'development');
  assert.equal(display('X', '').text, '(empty)');
  assert.equal(display('API_KEY', 'short').text, '•••• (5 chars)');
  assert.equal(display('API_KEY', '0123456789abcdef').text, '0123…cdef (16 chars)');
  assert.equal(display('KEYBOARD_LAYOUT', 'us').kind, 'secret', 'key-name rule is deliberately broad');
  assert.equal(display('PATHISH', '/usr/local/share/some/long/path/x9').kind, 'plain');
  assert.equal(display('NUM', '123456789012345678901234').kind, 'plain');
  assert.equal(display('WORDS', 'aaaaaaaaaaaaaaaaaaaaaaaa').kind, 'plain', 'low entropy');
  assert.equal(display('MOTD', 'Welcome back, have a great day!').kind, 'plain', 'phrases with spaces are not tokens');
  assert.ok(entropy('Xk9mP2qL7vR4tY8wZ3nB6cF1') >= 3.5);
  assert.equal(display('APP_URL', 'http://localhost:3000/x').text, 'http://localhost:3000/x');
});
