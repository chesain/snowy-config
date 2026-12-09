// The snowy mod's "this turn" pane (docs/03 §Additions row 12): /snowy:turn opens a pane beside the
// chat with what the session's turn changed: the files, their +/- counts, and its Changed / Why /
// Check lines, from snowy's turn records (`snowy turns last --session <id> --json`, Slice 5).
//
//   while a turn runs  the files its Edit and Write calls touched so far (counts come when it ends)
//   when a turn ends   snowy's record of it, once the daemon has snapshotted it and written it
//   snowy is off       (the daemon or its turns consumer) the pane says so and does nothing else,
//                      no process and no tracking, until /snowy:turn is typed again
//
// The plugin skill `turn` gives the command its name; the command.run hook below answers it without
// calling next, so the skill only runs where the mod is not loaded.
import { atom, read, update } from 'claude-code'
import type { EngineInterface, On } from 'claude-code'

import type { TurnPane, TurnView } from '../types'

const COMMAND = 'snowy:turn'
const PANE = 'snowy-turn'
// the edit tools (MultiEdit is matched by name: not every build registers it)
const EDITS = /^(?:Edit|Write|MultiEdit|NotebookEdit)$/
// after a turn ends, look for its record at these times (ms): the daemon snapshots first (< ~2 s)
export const TRIES: readonly number[] = [1500, 4000, 9000]
// a record that started this long before the mod heard the turn start still counts as this turn's
const SLACK_MS = 2000

const pane = atom({ plugin: 'snowy', key: 'turn' } as const, { status: 'closed' }, { shape: 'turn-1' })

type $ = EngineInterface

/** The record the pane keeps: what it draws, nothing of the prompt. */
export function view(rec: any): TurnView | null {
  if (!rec || typeof rec !== 'object' || !Array.isArray(rec.files)) return null
  return {
    n: Number(rec.turn) || 0,
    started: String(rec.started ?? ''),
    ended: String(rec.ended ?? ''),
    files: rec.files.map((f: any) => ({ path: String(f.path), status: String(f.status ?? 'M'), add: Number(f.add) || 0, del: Number(f.del) || 0, binary: f.binary === true })),
    add: Number(rec.stats?.add) || 0,
    del: Number(rec.stats?.del) || 0,
    summary: rec.summary && typeof rec.summary.changed === 'string' ? { changed: rec.summary.changed, why: String(rec.summary.why ?? ''), check: String(rec.summary.check ?? '') } : null,
    reviewed: !!rec.reviewed,
  }
}

/** snowy's launcher: the repo's bin/snowy beside this plugin (a directory marketplace), else `snowy` on PATH. */
async function snowyBin($: $): Promise<string> {
  const repo = $.plugin.root.replace(/\/+$/, '').replace(/\/plugins\/claude-plugin$/, '')
  const bin = `${repo}/bin/snowy`
  return repo !== $.plugin.root.replace(/\/+$/, '') && (await $.fs.exists(bin).catch(() => false)) ? bin : 'snowy'
}

/** Ask snowy for this session's newest record; false when snowy is off or could not be asked. */
async function refresh($: $): Promise<boolean> {
  let out: any
  try {
    const session = await $.session.id()
    const r = await $.process.run([await snowyBin($), 'turns', 'last', '--session', session, '--json'], { timeoutMs: 15_000 })
    if (r.exitCode !== 0) throw new Error(r.stderr.trim().split('\n')[0] || `exit ${r.exitCode}`)
    out = JSON.parse(r.stdout)
  } catch (err) {
    await update($, pane, (): TurnPane => ({ status: 'error', why: `could not ask snowy (${String((err as Error)?.message ?? err)})` }))
    return false
  }
  if (out?.state !== 'on') {
    await update($, pane, (): TurnPane => ({ status: 'off', why: String(out?.why ?? 'snowy does not record turns here') }))
    return false
  }
  await update($, pane, (s): TurnPane => ({ ...s, status: 'on', why: undefined, last: view(out.turn) }))
  return true
}

/** After a turn ends: look again until a record newer than the turn's start shows up, or give up. */
async function awaitRecord($: $, since: number, i: number): Promise<void> {
  if (!(await refresh($))) return
  const s = await read($, pane)
  const got = !!s.last && Date.parse(s.last.started) >= since - SLACK_MS
  if (got || i + 1 >= TRIES.length) {
    await update($, pane, (p) => ({ ...p, running: null, waiting: false, quiet: !got, fresh: got }))
    return
  }
  $.clock.after((TRIES[i + 1] ?? 0) - (TRIES[i] ?? 0), () => void awaitRecord($, since, i + 1).catch(() => {}))
}

const active = (s: TurnPane): boolean => s.status === 'on' || s.status === 'loading'

export function registerTurn(on: On): void {
  on('command.run', { command: COMMAND }, async ($) => {
    await update($, pane, (s): TurnPane => ({ ...s, status: 'loading', why: undefined }))
    void $.ui.open({ id: PANE, title: 'snowy turn' })
    $.clock.after(0, () => void refresh($).catch(() => {}))
    return { text: 'the snowy turn pane is open beside the chat', isTextDisplayOnly: true }
  }).catch(() => ({ text: 'The snowy mod could not open the turn pane; run `snowy turns last --session <id>` in a shell.', isTextDisplayOnly: true }))

  on('turn.start', async ($, e, next) => {
    if (!e.agentId && active(await read($, pane))) {
      const since = await $.clock.now()
      await update($, pane, (s) => ({ ...s, running: { since, files: [] }, waiting: false, quiet: false, fresh: false }))
    }
    return next(e)
  })

  on('tool.call', { tool: EDITS }, async ($, e, next) => {
    const ran = await next(e)
    const file = (e as any).file_path ?? (e as any).notebook_path
    if (typeof file === 'string' && !ran.isError) {
      await update($, pane, (s) => (active(s) && s.running && !s.running.files.includes(file) ? { ...s, running: { ...s.running, files: [...s.running.files, file] } } : s))
    }
    return ran
  }).catch(($, e, next) => next(e)) // after next ran, next(e) replays its result: the call never runs twice

  on('turn.complete', async ($, e, next) => {
    const done = await next(e)
    if (e.agentId) return done
    const s = await read($, pane)
    if (active(s) && s.running) {
      const since = s.running.since
      await update($, pane, (p) => ({ ...p, waiting: true }))
      $.clock.after(TRIES[0] ?? 0, () => void awaitRecord($, since, 0).catch(() => {}))
    }
    return done
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    const s = await read($, pane)
    if (s.status === 'off' || s.status === 'error') {
      return (
        <Box flexDirection="column">
          <Text bold>{s.status === 'off' ? 'snowy is off' : 'snowy could not be asked'}</Text>
          <Text dimColor>{s.why ?? ''}</Text>
          <Text dimColor>The pane does nothing more; type /snowy:turn again once snowy is on.</Text>
        </Box>
      )
    }
    if (s.status !== 'on') return <Text dimColor>Reading snowy's turn records…</Text>
    const room = Math.max(3, (e.viewport?.rows ?? 24) - 10)
    const rows = []
    if (s.running) {
      rows.push(<Text bold>This turn · {s.waiting ? 'ended; waiting for snowy\'s record…' : 'running'}</Text>)
      if (!s.running.files.length) rows.push(<Text dimColor>no files edited yet</Text>)
      for (const f of s.running.files.slice(-room)) rows.push(<Text>{`  ${f}`}</Text>)
      if (s.running.files.length) rows.push(<Text dimColor>  +/- counts when the turn ends</Text>)
    } else if (s.quiet) rows.push(<Text dimColor>This turn left no record: it changed no files.</Text>)
    const t = s.last
    if (!t) {
      if (!s.running) rows.push(<Text dimColor>No turn of this session has changed files yet.</Text>)
    } else {
      const head = `${s.fresh ? 'This turn' : 'Newest turn with changes'} · t${t.n} · ${t.files.length} file${t.files.length === 1 ? '' : 's'} +${t.add} -${t.del}${t.reviewed ? ' · reviewed' : ''}`
      rows.push(<Text bold>{head}</Text>)
      for (const f of t.files.slice(0, room)) rows.push(<Text>{`  ${f.status.padEnd(2)} ${f.path}  ${f.binary ? 'binary' : `+${f.add} -${f.del}`}`}</Text>)
      if (t.files.length > room) rows.push(<Text dimColor>{`  … ${t.files.length - room} more (snowy turns show)`}</Text>)
      if (t.summary) {
        rows.push(<Text>{`Changed: ${t.summary.changed}`}</Text>)
        if (t.summary.why) rows.push(<Text>{`Why: ${t.summary.why}`}</Text>)
        if (t.summary.check) rows.push(<Text>{`Check: ${t.summary.check}`}</Text>)
      } else rows.push(<Text dimColor>No Changed / Why / Check lines in the reply.</Text>)
    }
    return <Box flexDirection="column">{rows}</Box>
  })
}
