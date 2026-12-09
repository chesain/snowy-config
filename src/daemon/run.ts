// `snowy daemon run`: the daemon process itself (foreground). `snowy daemon start` and the
// hook client start it detached, in its own session. It logs to $XDG_STATE_HOME/snowy/daemon.log
// and exits on SIGTERM/SIGINT, after 2 h idle with no live session, or on a crash (which leaves
// daemon.pid behind, so the next hook client reports it).
import fs from 'node:fs';
import { execFile } from 'node:child_process';
import type { Paths } from '../core/paths.ts';
import type { Agent } from '../pipeline/event.ts';
import { builtinConsumers } from '../consumers/index.ts';
import { Daemon } from './server.ts';
import type { VersionFn } from './server.ts';
import { logPath } from './config.ts';

const LOG_MAX = 5 * 1024 * 1024;

export function fileLogger(paths: Paths): (msg: string) => void {
  const file = logPath(paths);
  fs.mkdirSync(paths.stateDir, { recursive: true, mode: 0o700 });
  return (msg) => {
    try {
      if ((fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0) > LOG_MAX) fs.renameSync(file, `${file}.1`);
      fs.appendFileSync(file, `${new Date().toISOString()} [${process.pid}] ${msg}\n`, { mode: 0o600 });
    } catch {
      /* logging never takes the daemon down */
    }
  };
}

/**
 * Agent versions for the envelope. In the real home: `claude --version` / `codex --version`
 * (read-only), run in the background at most once an hour. In a trial home no agent CLI is
 * ever run; SNOWY_AGENT_VERSIONS="claude=2.1.339,codex=0.174.0" supplies them instead.
 */
export function versionProvider(paths: Paths, env: NodeJS.ProcessEnv): VersionFn {
  const fixed = new Map<string, string>();
  for (const kv of (env.SNOWY_AGENT_VERSIONS ?? '').split(',')) {
    const [k, v] = kv.split('=');
    if (k && v) fixed.set(k.trim(), v.trim());
  }
  if (fixed.size || !paths.isRealHome) return (a) => fixed.get(a) ?? null;
  const cache = new Map<Agent, { v: string | null; at: number }>();
  return (agent) => {
    const hit = cache.get(agent);
    if (!hit || Date.now() - hit.at > 3_600_000) {
      cache.set(agent, { v: hit?.v ?? null, at: Date.now() });
      execFile(agent, ['--version'], { timeout: 5000 }, (err, out) => {
        const m = /(\d+\.\d+\.\d+)/.exec(String(out));
        if (!err && m) cache.set(agent, { v: m[1], at: Date.now() });
      });
    }
    return cache.get(agent)?.v ?? null;
  };
}

export async function runDaemon(paths: Paths, env: NodeJS.ProcessEnv): Promise<number> {
  const log = fileLogger(paths);
  // a hook client starts the daemon from the agent's project folder; do not hold it
  try {
    process.chdir(paths.home);
  } catch {
    /* stay where we are */
  }
  const idle = Number(env.SNOWY_IDLE_MS);
  const daemon = new Daemon({
    paths,
    env,
    consumers: builtinConsumers(),
    versions: versionProvider(paths, env),
    log,
    pidFile: true,
    idleMs: Number.isFinite(idle) && idle > 0 ? idle : undefined,
    tickMs: Number.isFinite(idle) && idle > 0 ? Math.max(50, Math.min(60_000, idle / 4)) : undefined,
    onStop: (reason) => {
      log(`stopped (${reason})`);
      process.exit(0);
    },
  });
  process.on('uncaughtException', (e) => {
    log(`crash: ${e?.stack ?? e}`);
    process.exit(70); // daemon.pid stays: the next hook reports the crash
  });
  process.on('SIGHUP', () => daemon.reload());
  for (const sig of ['SIGTERM', 'SIGINT'] as const) process.on(sig, () => void daemon.stop(sig));
  try {
    await daemon.start();
  } catch (e: any) {
    log(`start failed: ${e?.message ?? e}`);
    process.stderr.write(`snowy daemon: ${e?.message ?? e}\n`);
    return 1;
  }
  // stay alive until stop() exits the process
  await new Promise(() => {});
  return 0;
}
