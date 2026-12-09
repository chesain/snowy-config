// `snowy turns last --session <id> [--json]`: the newest turn record of one session, and whether
// snowy is recording turns at all. The Claude "this turn" pane (the snowy mod's /snowy:turn,
// plugins/claude-plugin/hooks/turn.tsx) runs it; it reads files and the daemon's health only.
//   state "on"   the daemon answers and its turns consumer is on
//   state "off"  either is not so; `why` says which and how to turn it on
import type { Paths } from '../core/paths.ts';
import type { Output } from '../core/redact.ts';
import { consumerState, daemonState } from '../daemon/control.ts';
import { session8 } from '../git/snapshot.ts';
import { listRecords } from '../turns/record.ts';
import type { TurnRecord } from '../turns/record.ts';

export type TurnLast = { v: 1; state: 'on' | 'off'; why: string | null; daemon: string; session: string; turn: TurnRecord | null };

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

const sign = (n: number, c: string): string => `${c}${n}`;

export function formatTurnLast(t: TurnLast): string[] {
  const out: string[] = [];
  if (t.why) out.push(`off: ${t.why}`);
  const r = t.turn;
  if (!r) {
    out.push(`no turn of session ${session8(t.session)} changed files yet`);
    return out;
  }
  out.push(`turn ${r.turn} of ${r.agent} ${session8(r.session)} · ended ${r.ended} · ${r.stats.files} file${r.stats.files === 1 ? '' : 's'} ${sign(r.stats.add, '+')} ${sign(r.stats.del, '-')} · ${r.reviewed ? 'reviewed' : 'not reviewed'}`);
  for (const f of r.files) out.push(`  ${f.status.padEnd(2)} ${f.path}  ${f.binary ? 'binary' : `${sign(f.add, '+')} ${sign(f.del, '-')}`}`);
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
