// Codex CLI 0.174.0 hook events → snowy.event.v1 names.
// Sources (checked 2026-12-08): https://learn.chatgpt.com/docs/hooks and, at tag rust-v0.174.0,
// codex-rs/hooks/src/schema.rs (input structs), codex-rs/hooks/src/events/model_request.rs.
import type { AgentSpec } from './claude.ts';

const TOOL = ['tool_name', 'tool_input', 'tool_use_id'];

export const CODEX: AgentSpec = {
  common: ['session_id', 'transcript_path', 'cwd', 'hook_event_name', 'model', 'turn_id', 'permission_mode', 'agent_id', 'agent_type'],
  events: {
    SessionStart: { name: 'session.start', fields: ['source'] },
    UserPromptSubmit: { name: 'turn.start', fields: ['prompt'] },
    PreToolUse: { name: 'tool.pre', fields: TOOL },
    PermissionRequest: { name: 'permission.request', fields: ['tool_name', 'tool_input'] },
    // Codex also fires PostToolUse for a Bash command that exits non-zero; there is no failure event.
    PostToolUse: { name: 'tool.post', fields: [...TOOL, 'tool_response'] },
    SubagentStart: { name: 'subagent.start', fields: [] },
    SubagentStop: { name: 'subagent.stop', fields: ['agent_transcript_path', 'stop_hook_active', 'last_assistant_message'] },
    Stop: { name: 'turn.end', fields: ['stop_hook_active', 'last_assistant_message'] },
    Interrupt: { name: 'turn.interrupt', fields: [] },
    PreCompact: { name: 'compact.pre', fields: ['trigger'] },
    PostCompact: { name: 'compact.post', fields: ['trigger'] },
    SessionEnd: { name: 'session.end', fields: ['reason'] },
    // Diagnostic, once per model request; not wired by snowy, but understood when they arrive.
    PreModelRequest: { name: 'native', fields: ['kind', 'request_id', 'attempt_number', 'thread_id'] },
    PostModelRequest: {
      name: (raw) => (raw?.status === 'failed' ? 'turn.fail' : 'native'),
      fields: ['kind', 'request_id', 'attempt_number', 'thread_id', 'status', 'error', 'token_usage', 'response_id'],
    },
  },
  syncCapable: ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PermissionRequest', 'PostToolUse', 'Stop', 'SubagentStop'],
};

/** Events snowy wires in ~/.codex/hooks.json (Pre/PostModelRequest fire per model call and stay off). */
export const CODEX_EVENTS = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PermissionRequest', 'PostToolUse', 'SubagentStart', 'SubagentStop', 'Stop', 'Interrupt', 'PreCompact', 'PostCompact', 'SessionEnd'];
/** Observe-only Codex events that run `async: true` (Codex does not wait; at most 8 run at once per session). */
export const CODEX_ASYNC_EVENTS = ['PostToolUse'];
