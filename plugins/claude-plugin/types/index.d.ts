// The snowy mod's $.state contract: the side questions asked with /snowy:ask in this
// session, the ids of the forks answering them with tools, and the /snowy:turn pane.
export type AskEntry = {
  id: string
  question: string
  tools: boolean
  status: 'asking' | 'answered' | 'failed'
  answer: string
  at: string
  agentId?: string
}

/** One turn record as the /snowy:turn pane keeps it (from `snowy turns last --json`). */
export type TurnView = {
  n: number
  started: string
  ended: string
  files: { path: string; status: string; add: number; del: number; binary: boolean }[]
  add: number
  del: number
  summary: { changed: string; why: string; check: string } | null
  reviewed: boolean
}

/** The /snowy:turn pane: closed until the command; off or error ends its work until the next one. */
export type TurnPane = {
  status: 'closed' | 'loading' | 'on' | 'off' | 'error'
  why?: string
  /** this session's newest record */
  last?: TurnView | null
  /** the turn under way: when it started, the files its edit tools touched */
  running?: { since: number; files: string[] } | null
  /** the turn ended; its record is not in yet */
  waiting?: boolean
  /** the turn ended with no record: it changed no files */
  quiet?: boolean
  /** `last` is the record of the turn that just ended */
  fresh?: boolean
}

declare module 'claude-code' {
  interface PluginState {
    snowy: { asks: Shaped<AskEntry[]>; forks: Shaped<string[]>; turn: Shaped<TurnPane> }
  }
}
