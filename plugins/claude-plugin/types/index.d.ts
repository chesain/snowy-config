// The snowy mod's $.state contract: the side questions asked with /snowy:ask in this
// session, and the ids of the forks answering them with tools.
export type AskEntry = {
  id: string
  question: string
  tools: boolean
  status: 'asking' | 'answered' | 'failed'
  answer: string
  at: string
  agentId?: string
}

declare module 'claude-code' {
  interface PluginState {
    snowy: { asks: Shaped<AskEntry[]>; forks: Shaped<string[]> }
  }
}
