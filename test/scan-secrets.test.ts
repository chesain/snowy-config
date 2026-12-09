// Secret samples are built at run time from a seeded generator, so this file holds no
// literal token (GitHub push protection and snowy's own scan stay quiet).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeHome, run } from './helpers.ts';
import { commit, fakeTools, makeRepo, rnd, write } from './scan-helpers.ts';
import { loadRules, matchRules, RULES_FILE } from '../src/scan/secrets.ts';
import type { Finding } from '../src/review/finding.ts';

const HEX = '0123456789abcdef';
const UP = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const LOW = 'abcdefghijklmnopqrstuvwxyz0123456789';
const AGE = 'QPZRY9X8GF2TVDW0S3JN54KHCE6MUA7L';
const j = (...p: string[]): string => p.join('');

/** rule id → [a line that must match, the secret inside it, a near miss that must not]. */
const SAMPLES: Record<string, [string, string, string]> = (() => {
  const s: Record<string, [string, string, string]> = {};
  const add = (id: string, secret: string, near: string, wrap = (x: string) => `token = "${x}"`): void => {
    s[id] = [wrap(secret), secret, wrap(near)];
  };
  const pkBody = Array.from({ length: 4 }, (_, i) => rnd(`pk${i}`, 64, 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/')).join('\n');
  const pk = j('-----BEGIN', ' RSA PRIVATE', ' KEY-----\n', pkBody, '\n-----END RSA PRIVATE', ' KEY-----');
  s['private-key'] = [pk, pk, j('-----BEGIN', ' PRIVATE', ' KEY----- (see docs) -----END PRIVATE', ' KEY-----')];
  add('aws-access-token', j('AK', 'IA', rnd('aws', 16, UP)), j('AK', 'IA', 'IOSFODNN7', 'EXAMPLE'));
  add('github-pat', j('gh', 'p_', rnd('ghp', 36)), j('gh', 'p_', 'a'.repeat(36)));
  add('github-fine-grained-pat', j('github', '_pat_', rnd('ghf', 82, 'ABCDEFabcdef0123456789_')), j('github', '_pat_', rnd('ghf', 40)));
  add('github-oauth', j('gh', 'o_', rnd('gho', 36)), j('gh', 'o_', rnd('gho', 20)));
  add('github-app-token', j('gh', 's_', rnd('ghs', 36)), j('gh', 'x_', rnd('ghs', 36)));
  add('github-refresh-token', j('gh', 'r_', rnd('ghr', 36)), j('gh', 'r_', rnd('ghr', 30)));
  add('gitlab-pat', j('glp', 'at-', rnd('glpat', 20)), j('glp', 'at-', rnd('glpat', 12)));
  add('slack-bot-token', j('xo', 'xb-', '1234567890-', '9876543210123-', rnd('xoxb', 24)), j('xo', 'xb-', '123-456'));
  add('slack-user-token', j('xo', 'xp-', '1234567890-1234567890-1234567890-', rnd('xoxp', 32, LOW)), j('xo', 'xp-', '1234567890-1234567890-', rnd('xoxp', 32, LOW)));
  add('slack-app-token', j('xa', 'pp-', '1-A0123BCDEF-1234567890-', rnd('xapp', 40, HEX)), j('xa', 'pp-', 'x-', rnd('xapp', 10)));
  add('slack-webhook-url', j('https://hooks.', 'slack.com/services/', rnd('hook', 44)), j('https://hooks.', 'slack.com/services/', rnd('hook', 20)));
  add('stripe-access-token', j('sk', '_live_', rnd('stripe', 24)), j('sk', '_demo_', rnd('stripe', 24)));
  add('gcp-api-key', j('AI', 'za', rnd('gcp', 35)), j('AI', 'zaSy', 'abcdefghijklmnopqrstuvwxyz1234567'));
  add('openai-api-key', j('sk-', rnd('oai1', 20), 'T3Blbk', 'FJ', rnd('oai2', 20)), j('sk-', rnd('oai1', 20), 'XXXXXXXX', rnd('oai2', 20)));
  add('anthropic-api-key', j('sk-', 'ant-', 'api03-', rnd('ant', 93), 'AA'), j('sk-', 'ant-', 'api03-', rnd('ant', 93), 'ZZ'));
  add('anthropic-admin-api-key', j('sk-', 'ant-', 'admin01-', rnd('adm', 93), 'AA'), j('sk-', 'ant-', 'admin01-', rnd('adm', 80), 'AA'));
  add('npm-access-token', j('np', 'm_', rnd('npm', 36, LOW)), j('np', 'm_', rnd('npm', 30, LOW)));
  add('pypi-upload-token', j('pypi-', 'AgEIcHlwaS5vcmc', rnd('pypi', 60)), j('pypi-', 'AgEIcHlwaS5vcmc', rnd('pypi', 10)));
  add('jwt', j('ey', 'JhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9', '.ey', 'JzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4ifQ', '.', rnd('sig', 43)), j('ey', 'Jhb.ey', 'Jzd.sig'));
  add('sendgrid-api-token', j('SG', '.', rnd('sg1', 22), '.', rnd('sg2', 43)), j('SG', '.', rnd('sg1', 22)));
  add('digitalocean-pat', j('dop', '_v1_', rnd('do', 64, HEX)), j('dop', '_v1_', rnd('do', 63, HEX)));
  add('shopify-access-token', j('shp', 'at_', rnd('shop', 32, HEX)), j('shp', 'at_', rnd('shop', 31, HEX)));
  add('huggingface-access-token', j('h', 'f_', rnd('hf', 34, 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ')), j('h', 'f_', rnd('hf', 34, LOW).replace(/^./, '7')));
  add('age-secret-key', j('AGE-', 'SECRET-KEY-1', rnd('age', 58, AGE)), j('AGE-', 'SECRET-KEY-1', rnd('age', 40, AGE)));
  add('doppler-api-token', j('dp', '.pt.', rnd('dop', 43)), j('dp', '.pt.', rnd('dop', 30)));
  add('hashicorp-tf-api-token', j(rnd('tf1', 14, LOW), '.atlas', 'v1.', rnd('tf2', 64, LOW)), j(rnd('tf1', 14, LOW), '.ATLAS', 'V1.', rnd('tf2', 64, LOW)));
  add('databricks-api-token', j('da', 'pi', rnd('dapi', 32, HEX)), j('da', 'pi', rnd('dapi', 31, HEX)));
  add('postman-api-token', j('PM', 'AK-', rnd('pm1', 24, HEX), '-', rnd('pm2', 34, HEX)), j('PM', 'AK-', rnd('pm1', 23, HEX), '-', rnd('pm2', 34, HEX)));
  add('grafana-service-account-token', j('gl', 'sa_', rnd('gl1', 32), '_', rnd('gl2', 8, HEX)), j('gl', 'sa_', rnd('gl1', 32), '_', rnd('gl2', 7, HEX)));
  add('sentry-user-token', j('sntr', 'yu_', rnd('sentry', 64, HEX)), j('sntr', 'yu_', rnd('sentry', 63, HEX)));
  add('vault-service-token', j('hv', 's.', rnd('vault', 100)), j('hv', 's.', rnd('vault', 50)));
  return s;
})();

const asChange = (text: string) => ({ file: 'src/config.ts', status: 'added' as const, binary: false, added: text.split('\n').map((t, i) => ({ line: i + 10, text: t })) });

test('every vendored rule: a true positive matches, its near miss does not, and the match is masked', () => {
  const { rules, commit } = loadRules();
  assert.equal(rules.length, 32);
  assert.deepEqual(Object.keys(SAMPLES).sort(), rules.map((r) => r.id).sort(), 'one sample per rule');
  for (const rule of rules) {
    const [line, secret, near] = SAMPLES[rule.id];
    const secrets = new Set<string>();
    const hits = matchRules([rule], 'src/config.ts', asChange(line), commit, secrets);
    assert.equal(hits.length, 1, `${rule.id} should match`);
    assert.equal(hits[0].line, 10);
    assert.equal(hits[0].severity, rule.id === 'jwt' ? 'MEDIUM' : 'HIGH');
    assert.ok(secrets.has(secret) || [...secrets].some((s) => secret.includes(s)), `${rule.id}: the matched value goes to the scrubber`);
    assert.ok(!JSON.stringify(hits).includes(secret), `${rule.id}: the full secret must not be in the finding`);
    assert.match(hits[0].evidence, /match .{4}….{4} \(\d+ chars\)|match •••• \(\d+ chars\)/);
    assert.equal(matchRules([rule], 'src/config.ts', asChange(near), commit, new Set()).length, 0, `${rule.id} near miss matched`);
  }
});

test('the vendored rule file keeps its gitleaks attribution and license', () => {
  const doc = JSON.parse(fs.readFileSync(RULES_FILE, 'utf8'));
  assert.equal(doc.source.repo, 'https://github.com/gitleaks/gitleaks');
  assert.match(doc.source.commit, /^[0-9a-f]{40}$/);
  assert.equal(doc.source.license, 'MIT');
  const lic = fs.readFileSync(path.join(path.dirname(RULES_FILE), 'LICENSE-gitleaks'), 'utf8');
  assert.match(lic, /MIT License/);
  assert.match(lic, /Copyright \(c\) 2019 Zachary Rice/);
});

test('scan secrets: added lines and untracked files, line numbers, gitleaks:allow, lockfiles skipped, never the full value', async () => {
  const repo = makeRepo({ 'src/app.ts': 'export const a = 1;\n', 'package-lock.json': '{}\n' });
  const gh = SAMPLES['github-pat'][1];
  const aws = SAMPLES['aws-access-token'][1];
  const stripe = SAMPLES['stripe-access-token'][1];
  const pk = SAMPLES['private-key'][1];
  write(repo, {
    'src/app.ts': `export const a = 1;\nconst gh = "${gh}";\nconst ok = "${aws}"; // gitleaks:allow\n`,
    'package-lock.json': `{"x": "${stripe}"}\n`,
  });
  commit(repo);
  write(repo, { 'keys/id_rsa': `${pk}\n`, 'notes.md': `stripe ${stripe}\n` });
  const home = makeHome();
  const r = await run(home, ['scan', 'secrets', '--json'], { cwd: repo, scanTools: fakeTools() });
  assert.equal(r.code, 0, r.err);
  const list: Finding[] = JSON.parse(r.out);
  const at = list.map((f) => `${f.file}:${f.line} ${f.title.match(/\((.*)\)/)![1]}`).sort();
  assert.deepEqual(at, ['keys/id_rsa:1 private-key', 'notes.md:1 stripe-access-token', 'src/app.ts:2 github-pat']);
  assert.equal(list.find((f) => f.file === 'keys/id_rsa')!.cwe, 'CWE-321');
  assert.equal(list.find((f) => f.file === 'src/app.ts')!.owasp, 'A07:2025');
  const text = await run(home, ['scan', 'secrets'], { cwd: repo, scanTools: fakeTools() });
  for (const secret of [gh, aws, stripe, pk, pk.split('\n')[1]]) {
    for (const out of [r.out, r.err, text.out, text.err]) assert.ok(!out.includes(secret), 'a secret value was printed');
  }
  assert.match(r.err, /32 vendored gitleaks rules \(commit 5f6ec56\)/);
  assert.match(r.err, /gitleaks and betterleaks are not on PATH/);
  // ids don't depend on the line: moving the secret keeps its id
  write(repo, { 'src/app.ts': `// moved\n\nexport const a = 1;\nconst gh = "${gh}";\n` });
  const moved: Finding[] = JSON.parse((await run(home, ['scan', 'secrets', '--json'], { cwd: repo, scanTools: fakeTools() })).out);
  assert.equal(moved.find((f) => f.file === 'src/app.ts')!.id, list.find((f) => f.file === 'src/app.ts')!.id);
});

test('scan secrets: a tracked .env is HIGH (examples are not); pre-existing vs newly added', async () => {
  const repo = makeRepo({ '.env': 'A=1\n', '.env.example': 'A=\n' });
  write(repo, { 'config/.env.production': 'B=2\n' });
  commit(repo);
  const r = await run(makeHome(), ['scan', 'secrets', '--json', '--base', 'main'], { cwd: repo, scanTools: fakeTools() });
  const env = JSON.parse(r.out).filter((f: Finding) => f.title === 'A .env file is tracked by git');
  assert.deepEqual(env.map((f: Finding) => [f.file, f.severity, f.line]), [
    ['.env', 'HIGH', 1],
    ['config/.env.production', 'HIGH', 1],
  ]);
  assert.match(env[0].evidence, /already tracked at main/);
  assert.match(env[1].evidence, /changed since main/);
  assert.ok(!r.out.includes('B=2'));
});

test('scan secrets: gitleaks or betterleaks on PATH run over the commits since the base, redacted', async () => {
  const repo = makeRepo({ 'a.txt': 'x\n' });
  write(repo, { 'b.txt': 'y\n' });
  commit(repo);
  for (const tool of ['gitleaks', 'betterleaks']) {
    const tools = fakeTools({
      onPath: [tool],
      exec: (cmd, args, opts) => {
        assert.equal(cmd, tool);
        assert.equal(args[0], 'git');
        assert.ok(args.includes('--redact'));
        assert.match(args[1], /^--log-opts=[0-9a-f]{40}\.\.HEAD$/);
        assert.equal(opts.env?.BETTERLEAKS_VALIDATE, 'false');
        const report = args[args.indexOf('--report-path') + 1];
        fs.writeFileSync(report, JSON.stringify([{ RuleID: 'generic-api-key', File: 'b.txt', StartLine: 1, Secret: 'REDACTED', Match: 'REDACTED', Commit: 'abcdef1234', Fingerprint: 'abcdef1234:b.txt:generic-api-key:1' }]));
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    const r = await run(makeHome(), ['scan', 'secrets', '--json'], { cwd: repo, scanTools: tools });
    assert.equal(r.code, 0, r.err);
    const f = JSON.parse(r.out).find((x: Finding) => x.source === tool);
    assert.equal(f.severity, 'MEDIUM', 'generic rules are MEDIUM');
    assert.equal(f.file, 'b.txt');
    assert.match(f.evidence, /redacted/);
    assert.equal(tools.calls.length, 1);
  }
  // a failing external scanner is a note, not an error
  const bad = fakeTools({ onPath: ['gitleaks'], exec: () => ({ code: 2, stdout: '', stderr: 'boom' }) });
  const r = await run(makeHome(), ['scan', 'secrets'], { cwd: repo, scanTools: bad });
  assert.equal(r.code, 0);
  assert.match(r.err, /gitleaks: exit 2/);
});
