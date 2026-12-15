---
name: execute
description: Run the snowy plan's tasks wave by wave with a test-first implementer and a fresh reviewer. Retry only on worker models and return design gaps for replanning.
argument-hint: "[--wave N] [--task T3]"
---
# {{cmd:execute}}: implement the tasks

Options given with the command, if any: {{args}}. `--wave N` runs only that wave; `--task T3` runs only that task.

{{include:plan-files}}

## 1. Load

Run `snowy plans current --json`, then read `PLAN.md` and `TASKS.md`. With no `TASKS.md`, suggest `{{cmd:tasks}}` and stop. Set `state.json` `status` to `in-progress` and `phase` to `execute`.

Pick the first unfinished wave (or the requested wave or task). Skip completed tasks. Keep blocked tasks paused until the planner revises them or the routing issue is resolved. Don't start dependent work while a prerequisite is blocked.

Use the task's difficulty to select a worker from this table for {{driver}}. Recompute the route even for resumed tasks. Replace stale or other-agent assignments in unfinished task headers and preserve history. Never run a model or effort copied from an old task.

{{routing}}
{{#codex}}

Run `snowy route codex` once now. Use the printed slug for each row's family. Never pass a bare family as a model. Use `fork_turns: "none"` on every spawn so the worker gets only its assignment.
{{/codex}}

## 2. Each task

Check the task has its inputs, steps, constraints, RED, GREEN and verify command. If anything is missing, use the blocked path below. Otherwise mark it `in-progress` in `TASKS.md`.

1. **Implementer.** Start the `{{agent:implementer}}` agent with the task's model and effort:
{{#claude}}
   Agent tool, `subagent_type: "{{agent:implementer}}"`, `model: "<task model>"`, `effort: "<task effort>"`. Pass the current row's alias and effort.
{{/claude}}
{{#codex}}
   `spawn_agent` with `agent_type: "{{agent:implementer}}"`, `model: "<today's slug for the task's family>"`, `reasoning_effort: "<task effort>"`. Then `wait_agent` for it.
{{/codex}}
   Give it the task block, covered criteria, plan path and relevant contracts and dependency outputs. It shows RED, then GREEN, then refactors with the tests green.
2. **Reviewer.** Start `{{agent:task-reviewer}}` in a fresh context with the same tool and explicit model and effort from the next worker row (current row + 1, capped at 5). Give it the task block, criteria and implementer's report. It reviews the spec first (criteria met, meaningful test, RED before GREEN, verify passes), then code quality and scope, and answers `VERDICT: pass` or `VERDICT: block`.
3. **Retry.** On a reviewer block or two failed GREEN attempts, record the evidence and route in `history`. Retry with a fresh implementer one row higher and pass along the findings. At row 5, stop retrying. Never promote a worker to a planning model or do its work yourself.
4. **Done.** On `VERDICT: pass`, mark the task `done` and append a `history` line: `- <date> pass at <model>/<effort> after <n> attempts`. Update `tasks.done` in `state.json`.

**Blocked.** On a missing design decision or a failed attempt at the ceiling (`{{routeexample:5}}`), mark the task `blocked`, record the failing check and open question, stop the wave and return it to `{{cmd:tasks}}` for clarification or splitting. Use `{{cmd:plan}}` if the approved design must change. Resume execution only with a revised worker assignment.

Keep the session model unchanged.{{#claude}} If `{{model:1}}` is unavailable, retry at row 3 and log the change.{{/claude}} If you can't explicitly set the worker route or the tool reports an unexpected substitution, mark the task `blocked` and report the routing problem. Never accept work from outside the table.

## 3. Parallel tasks

{{#claude}}
Tasks in one wave that touch disjoint files run in parallel: start their implementers in one message, each with `isolation: "worktree"`. Review each one as it finishes, then bring its changes into the main checkout (`git merge` or `git cherry-pick` of the worktree's branch) before the next wave. Tasks that share files run one at a time.
{{/claude}}
{{#codex}}
Codex subagents share one checkout, so run the tasks of a wave one at a time.
{{/codex}}

## 4. Waves

Repeat until every task is `done` (or the one wave or task asked for is). After each wave, run the full test suite once. When all tasks are done, run `snowy plans init` and suggest `{{cmd:review}}`.

If the user stops you midway, leave `TASKS.md` and `state.json` accurate so any later session of either agent can resume with `{{cmd:execute}}`.
