// `claude plugin test plugins/claude-plugin`: the snowy mod's /snowy:ask hooks, with every
// engine call answered by the test (no model, no files, no network).
import { expect, mock, test } from 'claude-code/testing'

const USAGE = { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 900 }

/** /snowy:ask typed at the prompt, in a terminal 120 columns wide. */
const ask = (args: string) => ({ command: 'snowy:ask', args, origin: { kind: 'composer' as const }, presentation: { isFullscreen: true, columns: 120 } })

const PANE = {
  plugin: 'snowy',
  component: 'Pane',
  requestId: 'snowy-ask',
  props: {
    title: 'snowy ask',
    isFocused: false,
    bodyColumns: 60,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 20 },
    view: {},
  },
} as const

/** The engine beneath the plugin: a pane that opens, an in-memory notes folder, a fixed session. */
function world(on: any, files: Map<string, string>) {
  const clock = mock.clock(on, { now: Date.UTC(2026, 11, 8, 12) })
  mock.env(on, { HOME: '/home/t', XDG_STATE_HOME: '/home/t/.local/state' })
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.log', () => ({ value: undefined }))
  on('session.id', () => ({ value: 'abcdef12-3456' }))
  on('fs.read', (_: any, e: any) => {
    const v = files.get(e.path)
    return v === undefined ? { deny: 'ENOENT: no such file' } : { value: v }
  })
  on('fs.write', (_: any, e: any) => {
    files.set(e.path, String(e.text))
    return { value: undefined }
  })
  return clock
}

test('a side question is answered from a fork, display-only, and saved', async ($, on) => {
  const files = new Map<string, string>()
  const clock = world(on, files)
  const forked: string[] = []
  on('model.fork', (_: any, e: any) => {
    forked.push(e.prompt)
    return { value: { isAnswered: true, text: 'It was src/a.ts.', usage: USAGE } }
  })

  const r = await $.command.run(ask('which file did we edit?'))
  expect(r.isTextDisplayOnly).toBe(true)
  expect(r.text).toMatch(/snowy ask pane/)
  expect(r.context).toBeUndefined()

  await clock.settle()
  expect(forked.length).toBe(1)
  expect(forked[0]).toMatch(/Question: which file did we edit\?/)
  expect(forked[0]).toMatch(/cannot call tools/)

  const note = files.get('/home/t/.local/state/snowy/asks/2026-12-08.md') ?? ''
  expect(note).toMatch(/\*\*Q:\*\* which file did we edit\?/)
  expect(note).toMatch(/It was src\/a\.ts\./)

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect((await ui.find({ type: 'Text', text: /It was src\/a\.ts/ }))?.text).toBe('It was src/a.ts.')
    await ui.unmount()
  }
})

test('nothing to fork yet (new, cleared or just compacted) falls back to the read-only fork agent', async ($, on) => {
  const clock = world(on, new Map())
  const spawned: any[] = []
  on('model.fork', () => ({ value: { isAnswered: false, reason: 'nothing-to-fork' } }))
  on('agent.spawn', (_: any, e: any) => {
    spawned.push(JSON.parse(JSON.stringify(e)))
    return { model: 'inherit' }
  })
  await $.command.run(ask('anything?'))
  await clock.settle()
  expect(spawned.length).toBe(1)
  expect(spawned[0].subagent_type).toBe('fork')
  expect(spawned[0].prompt).toMatch(/read-only tools/)
  expect(spawned[0].prompt).toMatch(/Question: anything\?/)
})

test('--tools starts a fork of the conversation with a read-only prompt', async ($, on) => {
  const clock = world(on, new Map())
  const spawned: any[] = []
  // The kit raises the spawn as the Agent tool's call. It can't start an agent, so
  // the spawn has no agentId here and the mod says it couldn't start one.
  on('agent.spawn', (_: any, e: any) => {
    spawned.push(JSON.parse(JSON.stringify(e)))
    return { model: 'inherit' }
  })
  const r = await $.command.run(ask('--tools list the docs folder'))
  expect(r.isTextDisplayOnly).toBe(true)
  expect(r.text).toMatch(/read-only tools/)
  await clock.settle()
  expect(spawned.length).toBe(1)
  expect(spawned[0].subagent_type).toBe('fork')
  expect(spawned[0].run_in_background).toBe(true)
  expect(spawned[0].prompt).toMatch(/read-only tools/)
  expect(spawned[0].prompt).toMatch(/Question: list the docs folder/)
})

/** A session in which /snowy:ask --tools already started the fork `fork-1`. */
function withFork(on: any) {
  const entry = { id: 'a1', question: 'list the docs folder', tools: true, status: 'asking', answer: '', at: '2026-12-08T12:00:00.000Z', agentId: 'fork-1' }
  on('state.get', (_: any, e: any) => {
    if (e.key === 'forks') return { value: { value: { shape: 'forks-1', value: ['fork-1'] }, version: 1 } }
    if (e.key === 'asks') return { value: { value: { shape: 'asks-1', value: [entry] }, version: 1 } }
    return { value: { value: undefined, version: 0 } }
  })
  on('state.set', () => ({ value: { isSet: true, version: 2 } }))
}

test("the fork's calls are kept read-only; other loops are untouched", async ($, on) => {
  world(on, new Map())
  withFork(on)
  const ran: string[] = []
  on('tool.call', (_: any, e: any) => {
    ran.push(`${e.tool}@${e.agentId ?? 'main'}`)
    return { result: {} }
  })
  // a test's $.tool.call carries agentId into tool.check as a subagent's loop does
  const w = await $.tool.call({ tool: 'Write', file_path: 'x.txt', content: 'x', agentId: 'fork-1' } as any)
  expect(w.isError ?? !!w.deny).toBe(true)
  const a = await $.tool.call({ tool: 'Agent', prompt: 'p', description: 'd', agentId: 'fork-1' } as any)
  expect(a.isError ?? !!a.deny).toBe(true)
  await $.tool.call({ tool: 'Write', file_path: 'y.txt', content: 'y', agentId: 'someone-else' } as any)
  expect(ran).toEqual(['Write@someone-else'])
})

test("the fork's report is consumed and saved, never delivered", async ($, on) => {
  const files = new Map<string, string>()
  world(on, files)
  withFork(on)
  const report = await $.agent.report({ agentId: 'fork-1', subagentType: 'fork', provider: { plugin: 'engine', tier: 'core' }, status: 'completed', text: 'docs/ has 8 files.' } as any)
  expect(report.consumed).toMatch(/snowy:ask/)
  const note = files.get('/home/t/.local/state/snowy/asks/2026-12-08.md') ?? ''
  expect(note).toMatch(/with tools/)
  expect(note).toMatch(/docs\/ has 8 files\./)
})

test('a report from any other agent goes on as usual', async ($, on) => {
  world(on, new Map())
  on('agent.report', (_: any, e: any) => ({ text: e.text }))
  const report = await $.agent.report({ agentId: 'someone', subagentType: 'Explore', provider: { plugin: 'engine', tier: 'core' }, status: 'completed', text: 'done' } as any)
  expect(report.consumed).toBeUndefined()
  expect(report.text).toBe('done')
})

test('an empty question shows the usage', async ($, on) => {
  world(on, new Map())
  const r = await $.command.run(ask('   '))
  expect(r.text).toMatch(/Usage: \/snowy:ask/)
  expect(r.isTextDisplayOnly).toBe(true)
})
