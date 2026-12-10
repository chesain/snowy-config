// Replay the real hook benchmark once through the CLI. CI uses a relaxed assertion while
// the command still reports and enforces its own 50 ms budget.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import { BENCH_THRESHOLD_MS, formatBench } from '../src/pipeline/bench.ts';
import type { BenchResult } from '../src/pipeline/bench.ts';
import { makeHome, run } from './helpers.ts';

test('doctor --bench --json: 200 events through the real client and daemon', async (t) => {
  const tmp = process.env.SNOWY_TEST_TMP;
  if (tmp) t.mock.method(os, 'tmpdir', () => tmp);

  const cli = await run(makeHome(), ['doctor', '--bench', '--json']);
  assert.equal(cli.err, '');
  const r: BenchResult = JSON.parse(cli.out);
  for (const line of formatBench(r)) t.diagnostic(line);
  assert.equal(r.n, 200);
  assert.equal(r.failures, 0);
  assert.equal(r.client, 'c');
  assert.deepEqual(r.rows.map((x) => x.path), ['http', 'client', 'client+sh']);
  assert.equal(r.rows.reduce((n, x) => n + x.lat.n, 0), 200);
  assert.equal(r.threshold, BENCH_THRESHOLD_MS);
  assert.equal(r.ok, r.p95 < r.threshold);
  assert.equal(cli.code, r.ok ? 0 : 1);
  const limit = process.env.SNOWY_BENCH_STRICT === '1' ? r.threshold : 250;
  assert.ok(r.p95 < limit, `worst p95 ${r.p95} ms >= ${limit} ms`);
});
