// Sync replies: what consumers return within their deadline, how several replies merge, and
// how the merged reply maps onto each agent's hook output format.
//
// Merge rules: context strings concatenate (blank line between, consumer order); any block
// wins (reasons concatenate); system messages concatenate; a consumer that misses its
// deadline or throws is ignored (fail open).
//
// Output formats (checked 2026-12-08):
// - Claude Code https://code.claude.com/docs/en/hooks §JSON output, §Decision control. An
//   `http` hook's 2xx JSON body and a command hook's stdout use the same schema.
// - Codex 0.174.0 https://learn.chatgpt.com/docs/hooks and codex-rs/hooks/src/schema.rs,
//   engine/output_parser.rs at rust-v0.174.0 (PreToolUse: deny needs a reason; `ask`, plain
//   `allow`, `continue:false` are rejected; Stop needs JSON on stdout).
import type { Agent } from './event.ts';

export type Reply = {
  /** text for the model (additionalContext) */
  context?: string;
  /** stop the action: UserPromptSubmit blocks the prompt, PreToolUse denies the tool call, Stop continues the turn */
  block?: { reason: string };
  /** a one-line notice for the user */
  systemMessage?: string;
};

export function mergeReplies(replies: (Reply | void | null | undefined)[]): Reply {
  const ctx: string[] = [];
  const reasons: string[] = [];
  const msgs: string[] = [];
  for (const r of replies) {
    if (!r) continue;
    if (r.context?.trim()) ctx.push(r.context.trim());
    if (r.block) reasons.push(r.block.reason?.trim() || 'blocked by snowy');
    if (r.systemMessage?.trim()) msgs.push(r.systemMessage.trim());
  }
  const out: Reply = {};
  if (ctx.length) out.context = ctx.join('\n\n');
  if (reasons.length) out.block = { reason: reasons.join('\n') };
  if (msgs.length) out.systemMessage = msgs.join(' · ');
  return out;
}

export const isEmpty = (r: Reply): boolean => !r.context && !r.block && !r.systemMessage;

/** Where context and blocks are accepted, per agent and native event. */
const CONTEXT_EVENTS: Record<Agent, Set<string>> = {
  claude: new Set(['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'SubagentStart', 'Stop', 'SubagentStop']),
  codex: new Set(['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'SubagentStart']),
};
const BLOCK_EVENTS: Record<Agent, Set<string>> = {
  claude: new Set(['UserPromptSubmit', 'PreToolUse', 'PermissionRequest', 'PostToolUse', 'Stop', 'SubagentStop']),
  codex: new Set(['UserPromptSubmit', 'PreToolUse', 'PermissionRequest', 'PostToolUse', 'Stop', 'SubagentStop']),
};
/** Codex events whose output schema has no systemMessage (Interrupt has only systemMessage, so it is fine). */
const NO_SYSTEM_MESSAGE: Record<Agent, Set<string>> = { claude: new Set(), codex: new Set(['SessionEnd']) };

export type Mapped = { body: string | null; dropped: string[] };

/**
 * The hook output for one agent and event, as JSON text (exit code 0), or null for "no
 * output". `dropped` names the parts the event cannot carry (logged by the daemon).
 */
export function mapReply(agent: Agent, native: string, r: Reply): Mapped {
  const dropped: string[] = [];
  if (isEmpty(r)) return { body: null, dropped };
  const out: Record<string, any> = {};
  const hso: Record<string, any> = { hookEventName: native };
  if (r.block) {
    if (!BLOCK_EVENTS[agent].has(native)) dropped.push('block');
    else if (native === 'PreToolUse') {
      hso.permissionDecision = 'deny';
      hso.permissionDecisionReason = r.block.reason;
    } else if (native === 'PermissionRequest') {
      hso.decision = { behavior: 'deny', message: r.block.reason };
    } else {
      out.decision = 'block';
      out.reason = r.block.reason;
    }
  }
  if (r.context) {
    if (!CONTEXT_EVENTS[agent].has(native)) dropped.push('context');
    else hso.additionalContext = r.context;
  }
  if (r.systemMessage) {
    if (NO_SYSTEM_MESSAGE[agent].has(native)) dropped.push('systemMessage');
    else out.systemMessage = r.systemMessage;
  }
  if (Object.keys(hso).length > 1) out.hookSpecificOutput = hso;
  return { body: Object.keys(out).length ? JSON.stringify(out) : null, dropped };
}
