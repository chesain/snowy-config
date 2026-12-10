// Commands for turn records and Git snapshots. `turns last` also reports daemon health.
import fs from 'node:fs';
import path from 'node:path';
import type { Paths } from '../core/paths.ts';
import type { Output } from '../core/redact.ts';
import type { GitExec } from '../git/exec.ts';
import { gitExec } from '../git/exec.ts';
import { consumerState, daemonState } from '../daemon/control.ts';
import { session8 } from '../git/snapshot.ts';
import { repoLookup } from '../pipeline/repo.ts';
import { readTurnsConfig } from './config.ts';
import { applyGc, planGc } from './gc.ts';
import { findRecord, listRecords, markReviewed, updateRecord } from './record.ts';
import type { Found, TurnRecord } from './record.ts';

export type TurnsArgs = {
  sub: string | undefined;
  rest: string[];
  /** arguments after `--` */
  paths: string[];
  json: boolean;
  unreviewed: boolean;
  all: boolean;
  repo?: string;
};

const pad = (s: string, n: number): string => (s.length >= n ? s : s + ' '.repeat(n - s.length));

function local(iso: string): string {
  const d = new Date(iso);
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

const turnSize = (r: TurnRecord): string => `${r.stats.files} file${r.stats.files === 1 ? '' : 's'} +${r.stats.add} -${r.stats.del}`;

function line(r: TurnRecord): string {
  const who = `${r.agent} ${session8(r.session)}#${r.turn}`;
  const flags = r.flags.length ? ` [${r.flags.join(',')}]` : '';
  const mark = r.reviewed ? 'reviewed' : 'open';
  const text = r.summary?.changed || r.prompt.summary;
  return `${r.id.slice(0, 10)}  ${local(r.ended)}  ${pad(who, 22)} ${pad(turnSize(r), 20)} ${pad(mark, 8)} ${r.level}${flags}  ${text}`;
}

/** Latest turn and recorder state for the Claude turn pane and the CLI. */
type TurnLast = { v: 1; state: 'on' | 'off'; why: string | null; daemon: string; session: string; turn: TurnRecord | null };

export async function turnLast(paths: Paths, session: string): Promise<TurnLast> {
  const st = await daemonState(paths);
  const { c } = await consumerState(paths, 'turns', st, '/v1/turns');
  let why: string | null = null;
  if (c.config !== true) why = 'snowy turns are off (`snowy switch turns on`)';
  else if (st.state !== 'running') why = `the snowy daemon is ${st.state} (it starts with the next prompt, or \`snowy daemon start\`)`;
  else if (c.enabled === false) why = 'the daemon has the turns consumer off (`snowy daemon restart`)';
  const turn = listRecords(paths).find((f) => f.rec.session === session)?.rec ?? null;
  return { v: 1, state: why ? 'off' : 'on', why, daemon: st.state, session, turn };
}

export function formatTurnLast(t: TurnLast): string[] {
  const out: string[] = [];
  if (t.why) out.push(`off: ${t.why}`);
  const r = t.turn;
  if (!r) {
    out.push(`no turn of session ${session8(t.session)} changed files yet`);
    return out;
  }
  out.push(`turn ${r.turn} of ${r.agent} ${session8(r.session)} · ended ${r.ended} · ${turnSize(r)} · ${r.reviewed ? 'reviewed' : 'not reviewed'}`);
  for (const f of r.files) out.push(`  ${f.status.padEnd(2)} ${f.path}  ${f.binary ? 'binary' : `+${f.add} -${f.del}`}`);
  if (r.summary) out.push(`Changed: ${r.summary.changed}`, `Why: ${r.summary.why}`, `Check: ${r.summary.check}`);
  return out;
}

export async function turnLastCommand(o: Output, paths: Paths, session: string | undefined, json: boolean): Promise<number> {
  if (!session) {
    o.err('usage: snowy turns last --session <id> [--json]');
    return 2;
  }
  const t = await turnLast(paths, session);
  if (json) o.out(JSON.stringify(t, null, 2));
  else for (const line of formatTurnLast(t)) o.out(line);
  return 0;
}

async function repoKey(dir: string): Promise<string | null> {
  const r = await repoLookup()(path.resolve(dir));
  return r?.key ?? null;
}

export async function turnsCommand(o: Output, paths: Paths, a: TurnsArgs, cwd: string, now: Date, git: GitExec = gitExec()): Promise<number> {
  const usage = (): number => {
    o.err('usage: snowy turns list [--repo P] [--unreviewed] [--json] | show <id> [--json] | diff <id> [-- <path>…] | review <id>|--all [--repo P] | ack [<id>]');
    return 2;
  };
  const one = (): Found | null => {
    if (a.rest.length !== 1) return null;
    const f = findRecord(paths, a.rest[0]);
    if ('error' in f) {
      o.err(`snowy: ${f.error}`);
      return null;
    }
    return f;
  };
  let key: string | null = null;
  if (a.repo) {
    key = await repoKey(path.resolve(cwd, a.repo));
    if (!key) {
      o.err(`snowy: ${a.repo} is not inside a git repository`);
      return 1;
    }
  }
  switch (a.sub) {
    case 'list': {
      if (a.rest.length) return usage();
      let recs = listRecords(paths, key ?? undefined).map((f) => f.rec);
      if (a.unreviewed) recs = recs.filter((r) => !r.reviewed);
      if (a.json) {
        o.out(JSON.stringify({ v: 1, turns: recs }, null, 2));
        return 0;
      }
      if (!recs.length) {
        o.out(`turns: no ${a.unreviewed ? 'unreviewed ' : ''}turn records${a.repo ? ` for ${a.repo}` : ''}`);
        return 0;
      }
      for (const r of recs) o.out(line(r));
      const open = recs.filter((r) => !r.reviewed).length;
      o.out(`${recs.length} turn${recs.length === 1 ? '' : 's'}, ${open} awaiting review`);
      return 0;
    }
    case 'show': {
      const f = one();
      if (!f) return a.rest.length === 1 ? 1 : usage();
      const r = f.rec;
      if (a.json) {
        o.out(JSON.stringify(r, null, 2));
        return 0;
      }
      o.out(`turn ${r.id}  ${r.agent} session ${r.session} #${r.turn}`);
      o.out(`repo    ${r.repo.worktree}${r.repo.branch ? ` (${r.repo.branch})` : ''}`);
      o.out(`when    ${local(r.started)} → ${local(r.ended)}  end: ${r.end} (${r.closed})`);
      o.out(`prompt  ${r.prompt.summary}`);
      if (r.summary) {
        o.out(`Changed ${r.summary.changed}`);
        if (r.summary.why) o.out(`Why     ${r.summary.why}`);
        if (r.summary.check) o.out(`Check   ${r.summary.check}`);
      }
      o.out(`size    ${r.stats.files} files +${r.stats.add} -${r.stats.del}, ${r.stats.tools} tool calls, level ${r.level}${r.flags.length ? `, flags ${r.flags.join(', ')}` : ''}`);
      o.out(`review  ${r.reviewed ? `reviewed ${local(r.reviewed.at)}` : 'not reviewed'}${r.acked ? `, acknowledged ${local(r.acked.at)}` : ''}`);
      for (const s of r.subagents) o.out(`subagent ${s.type} ${s.id}: ${s.files} files`);
      for (const x of r.files) o.out(`  ${x.status} ${pad(x.from ? `${x.from} → ${x.path}` : x.path, 40)} ${x.binary ? 'binary' : `+${x.add} -${x.del}`}  ${x.by.join(', ')}`);
      o.out(`diff    snowy turns diff ${r.id.slice(0, 10)}`);
      return 0;
    }
    case 'diff': {
      const f = one();
      if (!f) return a.rest.length === 1 ? 1 : usage();
      const r = f.rec;
      const dir = [r.repo.worktree, r.repo.root].find((d) => fs.existsSync(d));
      if (!dir) {
        o.err(`snowy: the repo of this turn is gone (${r.repo.worktree})`);
        return 1;
      }
      const res = await git(['diff', r.start, r.stop, ...(a.paths.length ? ['--', ...a.paths] : [])], { cwd: dir, timeoutMs: 60_000 });
      if (res.code !== 0) {
        o.err(`snowy: git diff failed: ${res.stderr.split('\n')[0]}${/bad object|unknown revision/.test(res.stderr) ? ' (the snapshots were removed by snowy gc?)' : ''}`);
        return 1;
      }
      const text = res.stdout.toString('utf8');
      if (text) o.out(text.replace(/\n$/, ''));
      return 0;
    }
    case 'review': {
      const at = now.toISOString();
      let targets: Found[];
      if (a.all) {
        if (a.rest.length) return usage();
        targets = listRecords(paths, key ?? undefined).filter((f) => !f.rec.reviewed);
      } else {
        const f = one();
        if (!f) return a.rest.length === 1 ? 1 : usage();
        if (f.rec.reviewed) {
          o.out(`turns: ${f.rec.id.slice(0, 10)} was already reviewed ${local(f.rec.reviewed.at)}`);
          return 0;
        }
        targets = [f];
      }
      for (const f of targets) markReviewed(f.file, at);
      o.out(targets.length ? `turns: marked ${targets.length} turn${targets.length === 1 ? '' : 's'} reviewed` : 'turns: nothing awaiting review');
      return 0;
    }
    case 'ack': {
      // the pace gate holds the next prompt while a gate-level turn is neither reviewed nor acknowledged
      const at = now.toISOString();
      let targets: Found[];
      if (a.rest.length > 1) return usage();
      if (a.rest.length === 1) {
        const f = one();
        if (!f) return 1;
        targets = [f];
      } else targets = listRecords(paths, key ?? undefined).filter((f) => f.rec.level === 'gate' && !f.rec.reviewed && !f.rec.acked);
      for (const f of targets) updateRecord(f.file, (r) => ({ ...r, acked: { at } }));
      o.out(targets.length ? `turns: acknowledged ${targets.length} turn${targets.length === 1 ? '' : 's'}; the pace gate lets the next prompt through` : 'turns: no pending pace gate');
      return 0;
    }
    default:
      return usage();
  }
}

export async function gcCommand(o: Output, paths: Paths, a: { all: boolean; dryRun: boolean; json: boolean }, now: Date, git: GitExec = gitExec()): Promise<number> {
  const cfg = readTurnsConfig(paths);
  const plan = await planGc(paths, git, now.getTime(), cfg, a.all);
  const refs = plan.repos.reduce((n, r) => n + r.deleteRefs.length, 0);
  if (!a.dryRun) await applyGc(paths, git, plan);
  if (a.json) {
    o.out(JSON.stringify({ dryRun: a.dryRun, all: a.all, refs, records: plan.records.length, kept: plan.keptRecords, repos: plan.repos.map((r) => ({ key: r.key, dir: r.dir, refs: r.refs, deleted: r.deleteRefs.length, ...(r.note ? { note: r.note } : {}) })) }, null, 2));
    return 0;
  }
  const verb = a.dryRun ? 'would delete' : 'deleted';
  for (const r of plan.repos) {
    if (!r.dir) o.out(`gc: ${r.key}: ${r.note}`);
    else if (r.deleteRefs.length) o.out(`gc: ${r.dir}: ${verb} ${r.deleteRefs.length} of ${r.refs} refs/snowy refs`);
  }
  o.out(`gc: ${verb} ${refs} refs and ${plan.records.length} turn records${a.all ? '' : `; kept ${plan.keptRecords} (30 days, or 7 after review)`}`);
  return 0;
}
