// `log` consumer: the redacted event log, one NDJSON file per local day in
// $XDG_STATE_HOME/snowy/events/<YYYY-MM-DD>.jsonl. A line is the snowy.event.v1 envelope,
// which by construction holds no prompt, tool input, tool output or message text: only ids,
// paths, tool names, enum values, hashes and sizes. Files older than 30 days are deleted.
import fs from 'node:fs';
import path from 'node:path';
import type { Consumer, ConsumerCtx } from '../daemon/bus.ts';
import { eventsDir } from '../daemon/config.ts';

const RETENTION_DAYS = 30;

export function localDate(d: Date): string {
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function pruneDailyLogs(dir: string, cutoff: string): void {
  for (const f of fs.readdirSync(dir)) {
    const m = /^(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(f);
    if (m && m[1] < cutoff) fs.rmSync(path.join(dir, f), { force: true });
  }
}

export function logConsumer(): Consumer {
  let ctx: ConsumerCtx;
  let dir = '';
  let pruned = '';
  return {
    name: 'log',
    defaultOn: true,
    queue: 5000,
    start(c) {
      ctx = c;
      dir = eventsDir(c.paths);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    },
    async handle(d) {
      const day = localDate(ctx.now());
      if (pruned !== day) {
        pruned = day;
        const cutoff = localDate(new Date(ctx.now().getTime() - RETENTION_DAYS * 86_400_000));
        try {
          pruneDailyLogs(dir, cutoff);
        } catch {
          /* still append the event */
        }
      }
      await fs.promises.appendFile(path.join(dir, `${day}.jsonl`), JSON.stringify(d.event) + '\n', { mode: 0o600 });
    },
  };
}
