Use a fresh read-only planner for the design and all revisions. You coordinate the conversation and write its result to disk. Give it the goal, constraints, relevant paths, prior answers and the instructions and format below.

{{#claude}}
Start the Agent tool with `subagent_type: "{{agent:planner}}"`, `model: "{{model:plan}}"` and `effort: "{{effort:plan}}"`. If that model is unavailable, retry with `model: "{{planfallback}}"` at the same effort.
{{/claude}}
{{#codex}}
Run `snowy route codex plan --model`. Use `spawn_agent` with `agent_type: "{{agent:planner}}"`, `fork_turns: "none"`, `model: "<the printed {{model:plan}} slug>"` and `reasoning_effort: "{{effort:plan}}"`, then `wait_agent`. Use the resolved slug for every local planning call.
{{/codex}}

If the tool can't run an approved planning model at `max` or `xhigh`, stop and report the blocker. Never draft on a worker model or silently inherit the session model.
