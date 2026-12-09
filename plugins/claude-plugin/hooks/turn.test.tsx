// `claude plugin test plugins/claude-plugin`: the /snowy:turn pane, with every engine call answered by
// the test. `snowy turns last` is never run: process.run answers with what it would print.
import { expect, mock, test } from 'claude-code/testing'

const T0 = Date.UTC(2026, 11, 9, 12)
const SESSION = 'abcdef12-3456'

const PANE = {
  plugin: 'snowy',
  component: 'Pane',
  requestId: 'snowy-turn',
  props: {
    title: 'snowy turn',
    isFocused: false,
    bodyColumns: 60,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 20 },
    view: {},
  },
} as const

const turnCmd = { command: 'snowy:turn', args: '', origin: { kind: 'composer' as const }, presentation: { isFullscreen: true, columns: 140 } }

/** A turn record as `snowy turns last --json` prints it (Slice 5's shape, invented values). */
function record(n: number, startedMs: number, extra: Record<string, unknown> = {}) {
  return {
    v: 1,
    id: `01JZ${n}`,
    agent: 'claude',
    session: SESSION,
    turn: n,
    prompt: { summary: 'not shown by the pane', uuid: null },
    started: new Date(startedMs).toISOString(),
    ended: new Date(startedMs + 30_000).toISOString(),
    files: [
      { path: 'src/a.ts', status: 'M', add: 10, del: 3, by: ['agent'] },
      { path: 'docs/b.md', status: 'A', add: 2, del: 0, by: ['bash'] },
    ],
    stats: { files: 2, add: 12, del: 3, tools: 4 },
    summary: { changed: 'a.ts parses dates', why: 'the report showed UTC', check: 'node --test test/a.test.ts' },
    reviewed: null,
    ...extra,
  }
}

/** The engine beneath: a pane that opens, a clock, the session id, and `snowy` answering from `answers`. */
function world(on: any, answers: () => unknown) {
  const clock = mock.clock(on, { now: T0 })
  const runs: string[][] = []
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.id', () => ({ value: SESSION }))
  on('fs.exists', () => ({ value: true }))
  on('process.run', (_: any, e: any) => {
    runs.push([...e.argv])
    const a = answers()
    if (a instanceof Error) return { deny: a.message }
    return { value: { exitCode: 0, stdout: JSON.stringify(a), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('turn.start', (_: any, e: any) => ({ turnId: e.turnId }))
  on('turn.complete', (_: any, e: any) => ({ text: e.answer }))
  on('tool.call', () => ({ result: {} }))
  return { clock, runs }
}

const on1 = (turn: unknown) => ({ v: 1, state: 'on', why: null, daemon: 'running', session: SESSION, turn })

async function has($: any, surface: 'terminal' | 'desktop', re: RegExp): Promise<string | undefined> {
  const ui = await $.ui.mount({ ...PANE, surface })
  const t = (await ui.find({ type: 'Text', text: re }))?.text
  await ui.unmount()
  return t
}

test('/snowy:turn opens the pane with the newest record: files, counts, Changed / Why / Check', async ($, on) => {
  const { clock, runs } = world(on, () => on1(record(3, T0 - 600_000)))
  const r = await $.command.run(turnCmd)
  expect(r.isTextDisplayOnly).toBe(true)
  expect(r.text).toMatch(/snowy turn pane/)
  await clock.settle()
  expect(runs.length).toBe(1)
  expect(runs[0]?.slice(1)).toEqual(['turns', 'last', '--session', SESSION, '--json'])
  expect(runs[0]?.[0]).toMatch(/\/bin\/snowy$/)
  for (const surface of ['terminal', 'desktop'] as const) {
    expect(await has($, surface, /^Newest turn with changes/)).toBe('Newest turn with changes · t3 · 2 files +12 -3')
    expect(await has($, surface, /src\/a\.ts/)).toBe('  M  src/a.ts  +10 -3')
    expect(await has($, surface, /docs\/b\.md/)).toBe('  A  docs/b.md  +2 -0')
    expect(await has($, surface, /^Changed:/)).toBe('Changed: a.ts parses dates')
    expect(await has($, surface, /^Check:/)).toBe('Check: node --test test/a.test.ts')
    expect(await has($, surface, /not shown/)).toBeUndefined()
  }
})

test('a turn: its edits show while it runs, then its record once snowy has written it', async ($, on) => {
  let current: unknown = null
  const { clock, runs } = world(on, () => on1(current))
  await $.command.run(turnCmd)
  await clock.settle()
  expect(await has($, 'terminal', /No turn of this session/)).toBeDefined()

  await $.turn.start({ text: 'go', turnId: 't1' })
  await $.tool.call({ tool: 'Edit', file_path: 'src/a.ts', old_string: 'a', new_string: 'b' } as any)
  await $.tool.call({ tool: 'Write', file_path: 'docs/b.md', content: 'x' } as any)
  await $.tool.call({ tool: 'Edit', file_path: 'src/a.ts', old_string: 'b', new_string: 'c' } as any)
  expect(await has($, 'terminal', /^This turn · running/)).toBeDefined()
  expect(await has($, 'terminal', /^ {2}docs\/b\.md$/)).toBe('  docs/b.md')
  expect(await has($, 'desktop', /counts when the turn ends/)).toBeDefined()
  // a subagent's turn ending does not end this one
  await $.turn.complete({ answer: 'sub done', durationMs: 5, isAborted: false, turnId: 's1', agentId: 'a1', reason: 'answer' } as any)
  expect(await has($, 'terminal', /^This turn · running/)).toBeDefined()

  await $.turn.complete({ answer: 'done', durationMs: 9000, isAborted: false, turnId: 't1', reason: 'answer' } as any)
  expect(await has($, 'terminal', /waiting for snowy's record/)).toBeDefined()
  expect(runs.length).toBe(1)
  // the daemon writes the record after its stop snapshot: not there at 1.5 s, there at 4 s
  await clock.advance(1500)
  expect(runs.length).toBe(2)
  current = record(4, T0)
  await clock.advance(2500)
  expect(runs.length).toBe(3)
  expect(await has($, 'terminal', /^This turn ·/)).toBe('This turn · t4 · 2 files +12 -3')
  await clock.advance(10_000)
  expect(runs.length).toBe(3)
})

test('a turn that changed nothing leaves no record: the pane says so after the last look', async ($, on) => {
  const { clock, runs } = world(on, () => on1(record(2, T0 - 900_000)))
  await $.command.run(turnCmd)
  await clock.settle()
  await clock.advance(60_000)
  await $.turn.start({ text: 'question only', turnId: 't2' })
  await $.turn.complete({ answer: 'an answer', durationMs: 3000, isAborted: false, turnId: 't2', reason: 'answer' } as any)
  await clock.advance(9000)
  expect(runs.length).toBe(4)
  for (const surface of ['terminal', 'desktop'] as const) {
    expect(await has($, surface, /changed no files/)).toBe('This turn left no record: it changed no files.')
    expect(await has($, surface, /^Newest turn with changes · t2/)).toBeDefined()
  }
})

test('snowy off: the pane says why and does nothing else, until /snowy:turn again', async ($, on) => {
  let answer: unknown = { v: 1, state: 'off', why: 'snowy turns are off (`snowy switch turns on`)', daemon: 'running', session: SESSION, turn: null }
  const { clock, runs } = world(on, () => answer)
  await $.command.run(turnCmd)
  await clock.settle()
  for (const surface of ['terminal', 'desktop'] as const) {
    expect(await has($, surface, /^snowy is off$/)).toBeDefined()
    expect(await has($, surface, /switch turns on/)).toBe('snowy turns are off (`snowy switch turns on`)')
  }
  await $.turn.start({ text: 'go', turnId: 't1' })
  await $.tool.call({ tool: 'Edit', file_path: 'src/a.ts', old_string: 'a', new_string: 'b' } as any)
  await $.turn.complete({ answer: 'done', durationMs: 10, isAborted: false, turnId: 't1', reason: 'answer' } as any)
  await clock.advance(20_000)
  expect(runs.length).toBe(1)
  expect(await has($, 'terminal', /^This turn/)).toBeUndefined()
  // turned on, then asked again
  answer = on1(record(5, T0))
  await $.command.run(turnCmd)
  await clock.settle()
  expect(runs.length).toBe(2)
  expect(await has($, 'terminal', /^Newest turn with changes · t5/)).toBeDefined()
})

test('snowy cannot be run: the pane says so and stops', async ($, on) => {
  const { clock, runs } = world(on, () => new Error('ENOENT: snowy not found'))
  await $.command.run(turnCmd)
  await clock.settle()
  expect(await has($, 'desktop', /^snowy could not be asked$/)).toBeDefined()
  expect(await has($, 'desktop', /could not ask snowy/)).toBeDefined()
  await $.turn.start({ text: 'go', turnId: 't1' })
  await $.turn.complete({ answer: 'done', durationMs: 10, isAborted: false, turnId: 't1', reason: 'answer' } as any)
  await clock.advance(20_000)
  expect(runs.length).toBe(1)
})

test('before /snowy:turn the mod runs nothing', async ($, on) => {
  const { clock, runs } = world(on, () => on1(null))
  await $.turn.start({ text: 'go', turnId: 't1' })
  await $.tool.call({ tool: 'Edit', file_path: 'src/a.ts', old_string: 'a', new_string: 'b' } as any)
  await $.turn.complete({ answer: 'done', durationMs: 10, isAborted: false, turnId: 't1', reason: 'answer' } as any)
  await clock.advance(20_000)
  expect(runs.length).toBe(0)
})
