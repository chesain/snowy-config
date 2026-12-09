// The turns part of `snowy doctor`: the consumer's switch and live state, the instruction
// blocks, snapshot p50/p95 and the last snapshot error (from the snapshot log), refs count and
// size per known repo, and records awaiting review. Read-only; git runs with GIT_OPTIONAL_LOCKS=0.
import fs from 'node:fs';
import type { Paths } from '../core/paths.ts';
import { tilde } from '../core/paths.ts';
import { markedBlockState } from '../slice1/envmask.ts';
import { readPipelineConfig } from '../daemon/config.ts';
import { daemonState, sockRequest } from '../daemon/control.ts';
import type { GitExec } from '../git/exec.ts';
import { gitExec } from '../git/exec.ts';
import { REF_PREFIX, listRefs, snowyDiskUsage } from '../git/snapshot.ts';
import { listRecords, readRepos, readSnapLog } from '../turns/record.ts';
import { TURNS_BLOCK, codexInstructions } from './install.ts';

type BlockState = 'present' | 'absent' | 'differs';

export type TurnsStatusReport = {
  switch: boolean | null;
  daemon: { state: string; enabled: boolean | null; handled?: number; dropped?: number; errors?: number; live?: any };
  blocks: { claude: BlockState; codex: { file: string; state: BlockState; override: boolean } | null };
  snapshots: { days: number; n: number; p50: number | null; p95: number | null; partial: number; errors: number; lastError: { ts: string; error: string } | null };
  repos: { key: string; dir: string | null; refs: number | null; bytes: number | null }[];
  records: number;
  awaiting: number;
  gate: number;
};

function readText(f: string): string | null {
  try {
    return fs.readFileSync(f, 'utf8');
  } catch {
    return null;
  }
}

const pct = (xs: number[], p: number): number | null => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
};

export async function turnsStatus(paths: Paths, opts: { days: number; now: Date; git?: GitExec }): Promise<TurnsStatusReport> {
  const git = opts.git ?? gitExec();
  const cfg = readPipelineConfig(paths);
  const sw = Object.hasOwn(cfg.consumers, 'turns') ? cfg.consumers.turns : null;
  const st = await daemonState(paths);
  const daemon: TurnsStatusReport['daemon'] = { state: st.state, enabled: null };
  const c = st.health?.consumers?.find((x: any) => x.name === 'turns');
  if (c) Object.assign(daemon, { enabled: c.enabled, handled: c.handled, dropped: c.dropped, errors: c.errors });
  if (c?.enabled) {
    try {
      const r = await sockRequest(paths, 'GET', '/v1/turns', undefined, {}, 1500);
      if (r.status === 200) daemon.live = JSON.parse(r.body);
    } catch {
      /* not answering */
    }
  }
  const codexFile = fs.existsSync(paths.codexDir) ? codexInstructions(paths) : null;
  const since = opts.now.getTime() - opts.days * 86_400_000;
  const log = readSnapLog(paths).filter((e) => Date.parse(e.ts) >= since);
  const ok = log.filter((e) => !e.error);
  const errs = log.filter((e) => e.error);
  const last = errs[errs.length - 1];
  const recs = listRecords(paths);
  const known = new Map<string, string[]>();
  for (const [k, e] of Object.entries(readRepos(paths))) known.set(k, [...e.worktrees, e.root]);
  for (const { rec } of recs) if (!known.has(rec.repo.key)) known.set(rec.repo.key, [rec.repo.worktree, rec.repo.root]);
  const repos: TurnsStatusReport['repos'] = [];
  for (const [key, dirs] of known) {
    const dir = dirs.find((d) => fs.existsSync(d)) ?? null;
    let refs: number | null = null;
    let bytes: number | null = null;
    if (dir) {
      try {
        refs = (await listRefs(git, dir, REF_PREFIX)).length;
        bytes = refs ? await snowyDiskUsage(git, dir) : 0;
      } catch {
        /* not a repo any more */
      }
    }
    repos.push({ key, dir, refs, bytes });
  }
  return {
    switch: sw,
    daemon,
    blocks: {
      claude: markedBlockState(readText(paths.claudeMd), TURNS_BLOCK),
      codex: codexFile ? { file: codexFile.file, state: markedBlockState(readText(codexFile.file), TURNS_BLOCK), override: codexFile.override } : null,
    },
    snapshots: { days: opts.days, n: ok.length, p50: pct(ok.map((e) => e.ms), 50), p95: pct(ok.map((e) => e.ms), 95), partial: ok.filter((e) => e.partial).length, errors: errs.length, lastError: last ? { ts: last.ts, error: last.error! } : null },
    repos,
    records: recs.length,
    awaiting: recs.filter((f) => !f.rec.reviewed).length,
    gate: recs.filter((f) => f.rec.level === 'gate' && !f.rec.reviewed && !f.rec.acked).length,
  };
}

const kb = (n: number): string => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.round(n / 1024)} KB`);

export function formatTurns(s: TurnsStatusReport, paths: Paths): string[] {
  const out = ['', 'Turn snapshots (slice 5)'];
  const sw = s.switch === null ? 'off (not set in pipeline.json)' : s.switch ? 'on' : 'off';
  const live = s.daemon.enabled === null ? `daemon ${s.daemon.state}` : `daemon ${s.daemon.state}, consumer ${s.daemon.enabled ? 'on' : 'off'}${s.daemon.handled !== undefined ? `, ${s.daemon.handled} events, ${s.daemon.dropped} dropped, ${s.daemon.errors} errors` : ''}`;
  out.push(`  consumer: ${sw}; ${live}`);
  if (s.switch && s.daemon.state === 'running' && s.daemon.enabled === false) out.push('  ! the daemon has the consumer off; run `snowy daemon restart`');
  if (s.daemon.live) {
    const b = s.daemon.live.barrier;
    out.push(`  open turns: ${s.daemon.live.open}; barrier: ${b.waits} waits of ${b.checks} write calls (max ${Math.round(b.maxMs)} ms, ${b.timeouts} at the 2 s cap)`);
  }
  out.push(`  instruction block: ~/.claude/CLAUDE.md ${s.blocks.claude}${s.blocks.codex ? `, ${tilde(s.blocks.codex.file, paths)} ${s.blocks.codex.state}` : ', Codex not set up'}`);
  if (s.blocks.codex?.override) out.push('  note: Codex reads AGENTS.override.md, so the block lives there');
  const sn = s.snapshots;
  out.push(sn.n ? `  snapshots (${sn.days} d): ${sn.n}, p50 ${sn.p50} ms, p95 ${sn.p95} ms, ${sn.partial} partial, ${sn.errors} errors` : `  snapshots (${sn.days} d): none yet${sn.errors ? `, ${sn.errors} errors` : ''}`);
  if (sn.lastError) out.push(`  last snapshot error: ${sn.lastError.ts}: ${sn.lastError.error}`);
  if (sn.p95 !== null && sn.p95 > 2000) out.push('  ! snapshots exceed the 2 s budget; large repos may profit from `git config feature.manyFiles true` (snowy never sets it)');
  for (const r of s.repos) out.push(`  repo ${r.dir ? tilde(r.dir, paths) : `${r.key} (gone)`}: ${r.refs ?? '?'} refs${r.bytes !== null && r.bytes !== undefined ? `, ${kb(r.bytes)}` : ''}`);
  out.push(`  records: ${s.records}, ${s.awaiting} awaiting review${s.gate ? `, ${s.gate} holding the pace gate (snowy turns ack)` : ''}`);
  return out;
}
