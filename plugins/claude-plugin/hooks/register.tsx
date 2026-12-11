// The snowy mod: answers /snowy:ask on the side (docs/07 §/snowy:ask).
//
// The plugin skill `ask` gives the command its name (/snowy:ask). A command.run hook on
// that command answers without calling next, so the skill never runs: the row it prints
// is display-only (it goes in no request), and the answer is drawn in a pane beside the
// chat, never added to the conversation.
//
//   /snowy:ask <q>          $.model.fork: the conversation so far, from the prompt cache, no tools
//   /snowy:ask --tools <q>  $.agent.spawn({ subagentType: 'fork' }): the conversation and tools;
//                           its report is consumed (agent.report), and tool.check refuses every
//                           call of that fork that isn't read-only or that starts another agent
//
// Every answer is also appended to $XDG_STATE_HOME/snowy/asks/<date>.md.
// /snowy:turn, the "this turn" pane, is in turn.tsx.
import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { AskEntry } from '../types'
import { registerTurn } from './turn'

const COMMAND = 'snowy:ask'
const PANE = 'snowy-ask'
const KEEP = 20
const EARLIER = 3
// Tools a read-only side question never gets, whatever they say about themselves.
const DELEGATES = new Set(['Agent', 'Task', 'Workflow', 'SendMessage', 'TeamCreate'])
const READ_ONLY_REASON =
  '/snowy:ask runs read-only: this call would change something or start another agent. Answer from what you can read.'

// Change the tag when a stored value's fields change: it declines what an earlier version stored.
const asks = atom({ plugin: 'snowy', key: 'asks' } as const, [], { shape: 'asks-1' })
const forks = atom({ plugin: 'snowy', key: 'forks' } as const, [], { shape: 'forks-1' })
// A synchronous mirror of `forks` for the .catch guards; refilled from $.state after a reload.
const forkIds = new Set<string>()

type $ = EngineInterface

export function parseArgs(args: string): { tools: boolean; question: string } {
  const m = /^\s*--tools(?:\s+|$)/.exec(args)
  return m ? { tools: true, question: args.slice(m[0].length).trim() } : { tools: false, question: args.trim() }
}

export function framePrompt(question: string, tools: boolean, earlier: AskEntry[]): string {
  const parts = [
    'This is a side question the user asked with /snowy:ask. It is not part of the main task: answer it, then stop. Do not continue, plan or change the main work.',
    tools
      ? 'You may use read-only tools: read and search files, and read-only shell commands. Never edit, write or delete anything, and start no other agents; such calls are refused.'
      : 'You cannot call tools here. Answer straight away from the conversation so far, without thinking it over at length; if the conversation does not hold the answer, say what you would look up.',
    'Be brief: a few sentences or a short list.',
  ]
  const done = earlier.filter((a) => a.status === 'answered').slice(-EARLIER)
  if (done.length) {
    parts.push(
      'Earlier side questions and their answers, for context only:\n\n' +
        done.map((a) => `Q: ${a.question}\nA: ${a.answer.slice(0, 1500)}`).join('\n\n'),
    )
  }
  parts.push(`Question: ${question}`)
  return parts.join('\n\n')
}

async function isFork($: $, agentId: string | undefined): Promise<boolean> {
  if (!agentId) return false
  if (forkIds.has(agentId)) return true
  const ids = await read($, forks)
  for (const id of ids) forkIds.add(id)
  return forkIds.has(agentId)
}

async function finish($: $, id: string, answer: string, status: AskEntry['status']): Promise<void> {
  let done: AskEntry | undefined
  await update($, asks, (list) => list.map((a) => (a.id === id ? (done = { ...a, answer, status }) : a)))
  if (done) await saveNote($, done).catch(() => $.ui.log('snowy: could not save the side answer to the notes file'))
}

/** $XDG_STATE_HOME/snowy/asks/<yyyy-mm-dd>.md, with snowy's own SNOWY_HOME sandbox rule. */
async function notesFile($: $, at: string): Promise<string | null> {
  const sandbox = await $.env.get('SNOWY_HOME')
  const home = sandbox || (await $.env.get('HOME'))
  const xdg = await $.env.get('XDG_STATE_HOME')
  const ok = !!xdg && xdg.startsWith('/') && (!sandbox || xdg === sandbox || xdg.startsWith(sandbox.replace(/\/$/, '') + '/'))
  const base = ok ? xdg : home ? `${home}/.local/state` : null
  return base ? `${base}/snowy/asks/${at.slice(0, 10)}.md` : null
}

async function saveNote($: $, a: AskEntry): Promise<void> {
  const file = await notesFile($, a.at)
  if (!file) return
  let cur = ''
  try {
    cur = await $.fs.read(file)
  } catch {
    // a new file
  }
  const session = (await $.session.id()).slice(0, 8)
  const head = `## ${a.at} · session ${session}${a.tools ? ' · with tools' : ''} · ${a.status}`
  await $.fs.write(file, `${cur}${cur && !cur.endsWith('\n\n') ? '\n' : ''}${head}\n\n**Q:** ${a.question}\n\n${a.answer}\n\n`)
}

async function answerByFork($: $, entry: AskEntry): Promise<void> {
  const earlier = (await read($, asks)).filter((a) => a.id !== entry.id)
  const r = await $.model.fork({ prompt: framePrompt(entry.question, false, earlier) })
  if (r.isAnswered) return finish($, entry.id, r.text.trim() || '(no answer)', 'answered')
  if (r.reason === 'nothing-to-fork') {
    // A new, cleared or just-compacted conversation has no request to replay until the next
    // reply; a fork agent starts from the conversation as it is (slower, but it answers).
    await update($, asks, (list) => list.map((a) => (a.id === entry.id ? { ...a, tools: true } : a)))
    return answerWithTools($, entry)
  }
  return finish($, entry.id, `The side question failed (${r.reason}). Use /btw instead.`, 'failed')
}

async function answerWithTools($: $, entry: AskEntry): Promise<void> {
  const earlier = (await read($, asks)).filter((a) => a.id !== entry.id)
  const s = await $.agent.spawn({
    subagentType: 'fork',
    description: 'snowy:ask (read-only side question)',
    prompt: framePrompt(entry.question, true, earlier),
  })
  if (s.deny !== undefined || !s.agentId) {
    return finish($, entry.id, `Could not start the read-only fork${s.deny ? `: ${s.deny}` : ''}. Use /btw instead.`, 'failed')
  }
  const agentId = s.agentId
  forkIds.add(agentId)
  await update($, forks, (ids) => [...ids, agentId].slice(-KEEP))
  await update($, asks, (list) => list.map((a) => (a.id === entry.id ? { ...a, agentId } : a)))
}

export const register: Register = (on) => {
  registerTurn(on)
  on('command.run', { command: COMMAND }, async ($, e) => {
    const { tools, question } = parseArgs(e.args)
    if (!question) return { text: 'Usage: /snowy:ask [--tools] <question>', isTextDisplayOnly: true }
    const entry: AskEntry = {
      id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      question,
      tools,
      status: 'asking',
      answer: '',
      at: new Date(await $.clock.now()).toISOString(),
    }
    await update($, asks, (list) => [...list, entry].slice(-KEEP))
    void $.ui.open({ id: PANE, title: 'snowy ask' })
    // The answer outlives this dispatch: run it from a timer, not from the hook.
    $.clock.after(0, () => {
      void (tools ? answerWithTools($, entry) : answerByFork($, entry)).catch((err: unknown) =>
        finish($, entry.id, `The side question failed (${String(err)}). Use /btw instead.`, 'failed'),
      )
    })
    return {
      text: `asked on the side${tools ? ' with read-only tools' : ''}: the answer shows in the snowy ask pane`,
      isTextDisplayOnly: true,
    }
  }).catch(() => ({ text: 'The snowy mod could not take this side question; use /btw <question>.', isTextDisplayOnly: true }))

  on('agent.report', async ($, e, next) => {
    if (!(await isFork($, e.agentId))) return next(e)
    const entry = (await read($, asks)).find((a) => a.agentId === e.agentId)
    if (entry) {
      const ok = e.status === 'completed'
      await finish($, entry.id, ok ? e.text.trim() || '(no answer)' : `The fork ${e.status}. ${e.text}`.trim(), ok ? 'answered' : 'failed')
    }
    return { consumed: 'snowy:ask answer, shown in the snowy ask pane' }
  }).catch(($, e, next) => (forkIds.has(e.agentId) ? { consumed: 'snowy:ask answer (not saved: the mod failed)' } : next(e)))

  on('tool.check', async ($, e, next) => {
    if (!(await isFork($, e.agentId))) return next(e)
    if (e.isReadOnly && !DELEGATES.has(e.tool)) return next(e)
    return { decision: 'deny', reason: READ_ONLY_REASON }
  }).catch(($, e, next) => (e.agentId && forkIds.has(e.agentId) ? { decision: 'deny', reason: READ_ONLY_REASON } : next(e)))

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    const list = await read($, asks)
    if (!list.length) return <Text dimColor>No side questions yet. Type /snowy:ask &lt;question&gt;.</Text>
    return (
      <Box flexDirection="column">
        {[...list]
          .reverse()
          .slice(0, 5)
          .map((a) => (
            <Box flexDirection="column" marginBottom={1}>
              <Text bold>
                {a.tools ? '[tools] ' : ''}
                {a.question}
              </Text>
              {a.status === 'asking' ? <Text dimColor>answering…</Text> : <Text dimColor={a.status === 'failed'}>{a.answer}</Text>}
            </Box>
          ))}
      </Box>
    )
  })
}
