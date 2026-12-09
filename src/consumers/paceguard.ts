// `paceguard` consumer (Slice 6, docs/05 §Pace guard), on each prompt (UserPromptSubmit, sync):
//   notice  nothing here: the record's level shows as a badge flag in VS Code
//   warn    the session's previous turn is unreviewed and at least warn size: the agent gets
//           context ("previous turn unreviewed and large; keep this one small"), once per turn
//   gate    opt-in (`snowy switch paceguard gate`): while a gate-size turn of this session is
//           neither reviewed nor acknowledged, the prompt is blocked. `snowy turns ack`, or a
//           prompt starting with `!skip` (which acknowledges it), lets the next prompt through.
// Git sync turns are excluded (Slice 5 records them as `quiet` with the `git-sync` flag).
// Fails open: an error or a missed deadline lets the prompt through, and with the daemon down
// the hook client lets every prompt through.
import fs from 'node:fs';
import path from 'node:path';
import type { ServerResponse } from 'node:http';
import type { Consumer, ConsumerCtx } from '../daemon/bus.ts';
import type { Delivered } from '../pipeline/event.ts';
import type { Reply } from '../pipeline/reply.ts';
import type { Paths } from '../core/paths.ts';
import { readRecord, repoTurnsDir, safeName, updateRecord } from '../turns/record.ts';
import type { Found, TurnRecord } from '../turns/record.ts';
import { readTurnsConfig } from '../turns/config.ts';
import { readSlice6Config } from '../slice6/config.ts';

export const SKIP = /^\s*!skip\b/i;

/** This session's records in one repo (only its own files are read). */
export function sessionRecords(paths: Paths, key: string, agent: string, session: string): Found[] {
  const dir = repoTurnsDir(paths, key);
  const pre = `${safeName(session)}-`;
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const out: Found[] = [];
  for (const n of names) {
    if (!n.startsWith(pre) || !n.endsWith('.json')) continue;
    const file = path.join(dir, n);
    const rec = readRecord(file);
    if (rec && rec.session === session && rec.agent === agent) out.push({ file, rec });
  }
  return out.sort((a, b) => a.rec.turn - b.rec.turn);
}

const fmt = (n: number): string => n.toLocaleString('en-US');
const size = (r: TurnRecord): string => `t${r.turn}: ${r.stats.files} file${r.stats.files === 1 ? '' : 's'}, +${fmt(r.stats.add)} −${fmt(r.stats.del)} lines`;
const excluded = (r: TurnRecord): boolean => r.flags.includes('git-sync');

export type PaceStatus = { prompts: number; warned: number; blocked: number; skipped: number; errors: number };

export class PaceGuard {
  paths!: Paths;
  log: (m: string) => void = () => {};
  st: PaceStatus = { prompts: 0, warned: 0, blocked: 0, skipped: 0, errors: 0 };
  private warned = new Set<string>();

  start(ctx: Pick<ConsumerCtx, 'paths' | 'log'>): void {
    this.paths = ctx.paths;
    this.log = ctx.log;
  }

  status(): PaceStatus {
    return { ...this.st };
  }

  private keepSmall(): string {
    const n = readTurnsConfig(this.paths).thresholds.notice;
    return `Keep this turn small: at most about ${n.files} files or ${fmt(n.lines)} changed lines, and end it with the Changed / Why / Check lines.`;
  }

  /** The reply to one UserPromptSubmit (turn.start). */
  reply(d: Delivered, now: Date = new Date()): Reply | undefined {
    const e = d.event;
    if (e.event !== 'turn.start' || e.subagent || !e.repo) return undefined;
    try {
      this.st.prompts++;
      const cfg = readSlice6Config(this.paths);
      if (!cfg.paceguard) return undefined;
      const recs = sessionRecords(this.paths, e.repo.key, e.agent, e.session.id).filter((f) => !excluded(f.rec));
      const blocking = cfg.gate ? recs.filter((f) => f.rec.level === 'gate' && !f.rec.reviewed && !f.rec.acked) : [];
      const prompt = typeof d.raw?.prompt === 'string' ? d.raw.prompt : '';
      if (blocking.length) {
        const last = blocking[blocking.length - 1].rec;
        if (!SKIP.test(prompt)) {
          this.st.blocked++;
          const more = blocking.length > 1 ? ` (and ${blocking.length - 1} earlier turn${blocking.length > 2 ? 's' : ''})` : '';
          return {
            block: {
              reason: `snowy pace gate: turn ${size(last)}${more} is not reviewed yet. Review it in VS Code (Snowy Turns view) or with \`snowy turns review ${last.id.slice(0, 10)}\`; or run \`snowy turns ack\`, or start your prompt with !skip, to continue without a review.`,
            },
          };
        }
        const at = now.toISOString();
        for (const f of blocking) updateRecord(f.file, (r) => ({ ...r, acked: { at } }));
        for (const f of blocking) this.warned.add(f.rec.id);
        this.st.skipped++;
        return {
          context: `snowy: the user started this prompt with "!skip" only to pass snowy's pace gate; ignore that word. The previous turn (${size(last)}) is still unreviewed and large. ${this.keepSmall()}`,
          systemMessage: `snowy: pace gate skipped; t${last.turn} acknowledged without a review`,
        };
      }
      const prev = recs[recs.length - 1]?.rec;
      if (!prev || prev.reviewed || (prev.level !== 'warn' && prev.level !== 'gate') || this.warned.has(prev.id)) return undefined;
      this.warned.add(prev.id);
      if (this.warned.size > 5000) this.warned.delete(this.warned.values().next().value!);
      this.st.warned++;
      return { context: `snowy pace guard: the previous turn (${size(prev)}) is unreviewed and large. ${this.keepSmall()}` };
    } catch (err: any) {
      this.st.errors++;
      this.log(`paceguard: ${err?.message ?? err}; letting the prompt through`);
      return undefined;
    }
  }
}

/** The consumer; off until `snowy switch paceguard on|gate` sets consumers.paceguard in pipeline.json. */
export function paceguardConsumer(): Consumer & { guard: PaceGuard } {
  const guard = new PaceGuard();
  return {
    name: 'paceguard',
    defaultOn: false,
    sync: { events: ['turn.start'], deadlineMs: 500, reply: (d) => guard.reply(d) },
    routes: [
      {
        method: 'GET',
        path: '/v1/paceguard',
        handle: (_req, res: ServerResponse) => {
          const body = JSON.stringify(guard.status());
          res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
          res.end(body);
        },
      },
    ],
    start: (ctx) => guard.start(ctx),
    guard,
  };
}
