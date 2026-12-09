// `snowy doctor --bench`: replay fixture events through the real client and a real daemon
// process in a temp runtime dir, and measure what the agent sees:
//   http      Claude's observe-only events: one POST to 127.0.0.1 (no process spawn)
//   client    Claude SessionStart/UserPromptSubmit and every Codex event: spawn snowy-hook, write
//             stdin, wait for exit (Claude's exec form)
//   client+sh the same through `/bin/sh -c` (Codex runs every hook through a shell)
// The bench daemon runs in a trial home, so it never touches the real state or agents.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import type { Paths } from '../core/paths.ts';
import { CLAUDE_COMMAND_EVENTS } from '../pipeline/claude.ts';
import { CODEX_EVENTS } from '../pipeline/codex.ts';
import { MAIN } from '../daemon/control.ts';
import { buildClient } from './build.ts';
import type { CcRunner } from './build.ts';
import { latency } from '../core/stats.ts';
import type { Latency } from '../core/stats.ts';

export const BENCH_THRESHOLD_MS = 50;
export const FIXTURE_DIRS = { claude: 'claude-2.1.339', codex: 'codex-0.174.0' } as const;

export type BenchResult = { n: number; client: 'c' | 'sh'; rows: { path: string; lat: Latency }[]; p95: number; threshold: number; ok: boolean; daemonStartMs: number; failures: number };

type Job = { agent: 'claude' | 'codex'; event: string; body: string; via: 'http' | 'client' | 'client+sh' };

export function loadFixtures(fixturesRoot: string): Job[] {
  const jobs: Job[] = [];
  for (const agent of ['claude', 'codex'] as const) {
    const dir = path.join(fixturesRoot, FIXTURE_DIRS[agent]);
    for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.json') && (agent === 'claude' || CODEX_EVENTS.includes(x.slice(0, -5)))).sort()) {
      const event = f.slice(0, -5);
      const body = fs.readFileSync(path.join(dir, f), 'utf8');
      const via = agent === 'claude' && !CLAUDE_COMMAND_EVENTS.includes(event) ? 'http' : 'client';
      jobs.push({ agent, event, body, via });
    }
  }
  return jobs;
}

function post(port: number, j: Job): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: `/v1/hook/${j.agent}/${j.event}`, headers: { 'X-Snowy': '1', 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(j.body) }, agent: false }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode ?? 0));
    });
    req.on('error', reject);
    req.end(j.body);
  });
}

function runClient(cmd: string, args: string[], body: string, env: NodeJS.ProcessEnv): Promise<number> {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { env, stdio: ['pipe', 'ignore', 'ignore'] });
    p.on('error', () => resolve(127));
    p.on('close', (c) => resolve(c ?? 1));
    p.stdin.on('error', () => {});
    p.stdin.end(body);
  });
}

export async function runBench(paths: Paths, opts: { n?: number; threshold?: number; cc?: CcRunner | null; fixturesRoot?: string } = {}): Promise<BenchResult> {
  const n = opts.n ?? 200;
  const threshold = opts.threshold ?? BENCH_THRESHOLD_MS;
  const built = buildClient(paths, opts.cc === undefined ? undefined : opts.cc);
  const jobs = loadFixtures(opts.fixturesRoot ?? path.join(path.dirname(paths.buildDir), 'test', 'fixtures'));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'snowy-bench-'));
  const rt = path.join(tmp, 'rt');
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    SNOWY_HOME: path.join(tmp, 'home'),
    SNOWY_RUNTIME_DIR: rt,
    SNOWY_PORT: '0',
    SNOWY_AGENT_VERSIONS: 'claude=2.1.339,codex=0.174.0',
    SNOWY_BIN: paths.linkTarget,
    SNOWY_NOTIFY_CMD: '/usr/bin/true',
  };
  fs.mkdirSync(env.SNOWY_HOME!, { recursive: true });
  const t0 = performance.now();
  const daemon = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', MAIN, 'daemon', 'run'], { env, stdio: 'ignore' });
  let exited = false;
  daemon.on('exit', () => (exited = true));
  try {
    let port = 0;
    for (let i = 0; i < 400 && !port && !exited; i++) {
      try {
        if (fs.existsSync(path.join(rt, 'snowy.sock'))) port = Number(fs.readFileSync(path.join(rt, 'port'), 'utf8'));
      } catch {
        /* not yet */
      }
      if (!port) await new Promise((r) => setTimeout(r, 25));
    }
    if (!port) throw new Error('the bench daemon did not start');
    const daemonStartMs = Math.round(performance.now() - t0);
    const [cmd, pre] = built.kind === 'c' ? [built.file, [] as string[]] : ['/bin/sh', [built.file]];
    const once = async (j: Job): Promise<{ ms: number; ok: boolean }> => {
      const s = performance.now();
      let ok: boolean;
      if (j.via === 'http') ok = (await post(port, j)) === 204;
      else if (j.via === 'client') ok = (await runClient(cmd, [...pre, j.agent, j.event], j.body, env)) === 0;
      else ok = (await runClient('/bin/sh', ['-c', `${[cmd, ...pre].map((x) => `'${x}'`).join(' ')} ${j.agent} ${j.event}`], j.body, env)) === 0;
      return { ms: performance.now() - s, ok };
    };
    const shJobs = jobs.filter((j) => j.agent === 'codex').map((j) => ({ ...j, via: 'client+sh' as const }));
    for (const j of [...jobs.slice(0, 6), ...shJobs.slice(0, 3)]) await once(j); // warm up
    const samples: Record<string, number[]> = { http: [], client: [], 'client+sh': [] };
    let failures = 0;
    const all = [...jobs, ...shJobs];
    for (let i = 0; i < n; i++) {
      const j = all[i % all.length];
      const r = await once(j);
      samples[j.via].push(r.ms);
      if (!r.ok) failures++;
    }
    const round = (l: Latency): Latency => ({ n: l.n, p50: l.p50 === null ? null : Math.round(l.p50 * 10) / 10, p95: l.p95 === null ? null : Math.round(l.p95 * 10) / 10 });
    const rows = Object.entries(samples).map(([p, v]) => ({ path: p, lat: round(latency(v)) }));
    const p95 = Math.max(...rows.map((r) => r.lat.p95 ?? 0));
    return { n, client: built.kind, rows, p95, threshold, ok: p95 < threshold && failures === 0, daemonStartMs, failures };
  } finally {
    if (!exited) {
      daemon.kill('SIGTERM');
      await new Promise((r) => {
        const t = setTimeout(() => {
          daemon.kill('SIGKILL');
          r(null);
        }, 3000);
        daemon.on('exit', () => {
          clearTimeout(t);
          r(null);
        });
      });
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

export function formatBench(r: BenchResult): string[] {
  return [
    `bench: ${r.n} fixture events through the ${r.client === 'c' ? 'C client' : 'sh fallback'} and a real daemon (started in ${r.daemonStartMs} ms)`,
    ...r.rows.map((x) => `  ${x.path.padEnd(10)} p50 ${String(x.lat.p50 ?? '-').padStart(6)} ms   p95 ${String(x.lat.p95 ?? '-').padStart(6)} ms   (${x.lat.n} events)`),
    `  worst p95 ${r.p95} ms; budget < ${r.threshold} ms: ${r.ok ? 'PASS' : 'FAIL'}${r.failures ? ` (${r.failures} events failed)` : ''}`,
    '  Codex runs hooks through the session shell (`$SHELL -lc` by default in codex-rs/hooks/src/engine/command_runner.rs); a login zsh adds its own startup time on top of client+sh.',
  ];
}
