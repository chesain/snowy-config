// `snowy doctor --bench` in CI mode: 200 fixture events through the real client and a real
// daemon process (temp runtime dir, trial home). The assertion uses a relaxed threshold so a
// loaded CI machine does not flake; the real budget (p95 < 50 ms) is reported as a diagnostic.
// SNOWY_BENCH_STRICT=1 asserts the real budget instead.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolvePaths } from '../src/core/paths.ts';
import { BENCH_THRESHOLD_MS, formatBench, runBench } from '../src/pipeline/bench.ts';
import { makeHome, run } from './helpers.ts';

const RELAXED_MS = 250;

test('bench: 200 events through the real client and daemon; p95 reported against the 50 ms budget', async (t) => {
  const strict = process.env.SNOWY_BENCH_STRICT === '1';
  const r = await runBench(resolvePaths({ SNOWY_HOME: makeHome() }), { n: 200, threshold: strict ? BENCH_THRESHOLD_MS : RELAXED_MS });
  for (const line of formatBench(r)) t.diagnostic(line);
  t.diagnostic(`real budget (p95 < ${BENCH_THRESHOLD_MS} ms): ${r.p95 < BENCH_THRESHOLD_MS ? 'PASS' : 'FAIL'}`);
  assert.equal(r.failures, 0);
  assert.equal(r.client, 'c');
  assert.deepEqual(r.rows.map((x) => x.path), ['http', 'client', 'client+sh']);
  assert.equal(r.rows.reduce((n, x) => n + x.lat.n, 0), 200);
  assert.ok(r.ok, `worst p95 ${r.p95} ms >= ${r.threshold} ms`);
});

test('snowy doctor --bench --json through the CLI', async () => {
  const r = await run(makeHome(), ['doctor', '--bench', '--json']);
  const j = JSON.parse(r.out);
  assert.equal(j.n, 200);
  assert.equal(j.threshold, BENCH_THRESHOLD_MS);
  assert.equal(r.code, j.ok ? 0 : 1);
});
