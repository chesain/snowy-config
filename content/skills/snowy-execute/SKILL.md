---
name: execute
description: Run the snowy plan's tasks wave by wave, an implementer and a reviewer per task, test first, escalating the model when a task fails.
argument-hint: "[--wave N] [--task T3]"
---
# {{cmd:execute}}: implement the tasks

Options given with the command, if any: {{args}}. `--wave N` runs only that wave; `--task T3` runs only that task.

{{include:plan-files}}

## 1. Load

Run `snowy plans current --json`, then read `PLAN.md` and `TASKS.md`. With no `TASKS.md`, suggest `{{cmd:tasks}}` and stop. Set `state.json` `status` to `in-progress` and `phase` to `execute`.

Pick the first wave that still has tasks other than `done` (or the one `--wave` names). Within it, take every task that isn't `done`.

Each task names its difficulty, model and effort. The routing table they come from (snowy's `content/routing.json`):

{{routing}}
{{#codex}}

Run `snowy route codex` once now, and spawn every agent below with the slugs it prints: a family's model is the slug on that family's rows. Never pass a family name as a model.
{{/codex}}

## 2. Each task

Mark it `in-progress` in `TASKS.md`. Then:

1. **Implementer.** Start the `{{agent:implementer}}` agent with the task's model and effort:
{{#claude}}
   Agent tool, `subagent_type: "{{agent:implementer}}"`, `model: "<task model>"`, `effort: "<task effort>"`. The model is the alias the task names, and Claude Code resolves it.
{{/claude}}
{{#codex}}
   `spawn_agent` with `agent_type: "{{agent:implementer}}"`, `model: "<today's slug for the task's family>"`, `reasoning_effort: "<task effort>"`. Then `wait_agent` for it.
{{/codex}}
   Its prompt is the task block, the plan's criteria it covers, and the plan's path. It shows RED, then GREEN, then refactors with the tests green.
2. **Reviewer.** Start the `{{agent:task-reviewer}}` agent in a fresh context, one level above the implementer: the model and effort of the next row up in the routing table (difficulty + 1, at most 5){{#codex}}, with that row's slug from `snowy route codex`{{/codex}}. Give it the task block, the criteria, and the implementer's report. It reviews the spec first (criteria met, the test really tests them, RED before GREEN, verify passes), then code quality and scope, and answers `VERDICT: pass` or `VERDICT: block`.
3. **On a block, or after two failed GREEN attempts,** escalate one step and run the task again with a new implementer, giving it the reviewer's findings:

{{escalation}}

   **A model you can't use.** {{unavailable}} Record it in the task's `history` lines.
4. **Done.** On `VERDICT: pass`, mark the task `done` and append a `history` line: `- <date> pass at <model>/<effort> after <n> attempts`. Update `tasks.done` in `state.json`.

Never set a model or effort on yourself, only on the agents you start: switching the session's model makes the next request re-read the whole conversation uncached.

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
