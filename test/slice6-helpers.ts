// Helpers for the Slice 6 tests: a turn record in Slice 5's format with invented values.
import type * as core from '../vscode/src/core.ts';

export function rec(repo: core.TurnRecord['repo'], o: Partial<core.TurnRecord> & { turn: number; session?: string }): core.TurnRecord {
  const files = o.files ?? [{ path: 'src/a.ts', status: 'M', add: 1, del: 1, by: ['agent'] }];
  return {
    v: 1,
    id: o.id ?? `01TEST${o.turn}${(o.session ?? 'sess').slice(0, 4)}`.padEnd(26, 'X'),
    agent: o.agent ?? 'claude',
    session: o.session ?? '3fcc0a1e-1b2c-4d3e-8f40-5a6b7c8d9e0f',
    turn: o.turn,
    repo,
    prompt: { summary: o.prompt?.summary ?? 'Please tidy the demo module', uuid: null },
    started: o.started ?? '2026-12-08T10:00:00.000Z',
    ended: o.ended ?? '2026-12-08T10:01:00.000Z',
    end: 'stop',
    start: o.start ?? 'a'.repeat(40),
    stop: o.stop ?? 'b'.repeat(40),
    files,
    subagents: [],
    stats: o.stats ?? { files: files.length, add: files.reduce((n, f) => n + f.add, 0), del: files.reduce((n, f) => n + f.del, 0), tools: 1 },
    flags: o.flags ?? [],
    summary: o.summary ?? null,
    reviewed: o.reviewed ?? null,
    level: o.level ?? 'quiet',
    acked: o.acked ?? null,
    ...({ refs: { start: 'refs/snowy/t/x/1/start', stop: 'refs/snowy/t/x/1/stop' }, closed: 'stop', timing: { start_ms: 1, stop_ms: 2 } } as any),
  } as core.TurnRecord;
}
