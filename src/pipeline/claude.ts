// Claude Code 2.1.339 hook events → snowy.event.v1 names.
// Source: https://code.claude.com/docs/en/hooks (checked 2026-12-08): common input fields,
// each event's input section, and the Notification type list.
import type { EventName } from './event.ts';

export type EventSpec = { name: EventName | ((raw: any) => EventName); fields: string[] };
export type AgentSpec = {
  common: string[];
  events: Record<string, EventSpec>;
  /** events whose reply can change what the agent does (the daemon waits for sync consumers) */
  syncCapable: string[];
};

const TOOL = ['tool_name', 'tool_input', 'tool_use_id', 'mcp_server'];

/** Notification types that mean "a person is needed" */
const NEEDS_INPUT = new Set(['permission_prompt', 'idle_prompt', 'elicitation_dialog', 'elicitation_url_dialog', 'agent_needs_input']);

export const CLAUDE: AgentSpec = {
  common: ['session_id', 'prompt_id', 'transcript_path', 'cwd', 'scratchpad_dir', 'permission_mode', 'effort', 'hook_event_name', 'agent_id', 'agent_type'],
  events: {
    SessionStart: {
      name: 'session.start',
      fields: ['source', 'model', 'session_title', 'seconds_since_last_response', 'context_tokens', 'prompt_cache_likely_expired', 'estimated_cache_write_usd'],
    },
    UserPromptSubmit: { name: 'turn.start', fields: ['prompt'] },
    PreToolUse: { name: 'tool.pre', fields: TOOL },
    PermissionRequest: { name: 'permission.request', fields: [...TOOL, 'permission_suggestions'] },
    PostToolUse: { name: 'tool.post', fields: [...TOOL, 'tool_response', 'duration_ms'] },
    PostToolUseFailure: { name: 'tool.fail', fields: [...TOOL, 'error', 'is_interrupt', 'duration_ms'] },
    Notification: { name: (raw) => (NEEDS_INPUT.has(raw?.notification_type) ? 'needs.input' : 'native'), fields: ['message', 'title', 'notification_type'] },
    SubagentStart: { name: 'subagent.start', fields: [] },
    SubagentStop: { name: 'subagent.stop', fields: ['stop_hook_active', 'agent_transcript_path', 'last_assistant_message', 'background_tasks', 'session_crons'] },
    Stop: { name: 'turn.end', fields: ['stop_hook_active', 'last_assistant_message', 'background_tasks', 'session_crons'] },
    // The docs list StopFailure's matcher values (error types) but its input fields were not
    // confirmed; `error` and `error_details` are the expected names. Others land in `unknown`.
    StopFailure: { name: 'turn.fail', fields: ['error', 'error_details', 'last_assistant_message'] },
    PreCompact: { name: 'compact.pre', fields: ['trigger', 'custom_instructions'] },
    PostCompact: { name: 'compact.post', fields: ['trigger', 'compact_summary'] },
    SessionEnd: { name: 'session.end', fields: ['reason'] },
  },
  syncCapable: ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PermissionRequest', 'PostToolUse', 'Stop', 'SubagentStop'],
};

/** Events snowy wires as `http` hooks (observe-only; no process spawn). */
export const CLAUDE_HTTP_EVENTS = ['PreToolUse', 'PermissionRequest', 'PostToolUse', 'PostToolUseFailure', 'Notification', 'SubagentStart', 'SubagentStop', 'Stop', 'StopFailure', 'PreCompact', 'PostCompact', 'SessionEnd'];
/** Events snowy wires as command hooks through snowy-hook (they also start the daemon). */
export const CLAUDE_COMMAND_EVENTS = ['SessionStart', 'UserPromptSubmit'];
