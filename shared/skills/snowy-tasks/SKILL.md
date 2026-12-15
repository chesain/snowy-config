---
name: tasks
description: Split the approved snowy plan into test-first tasks, ordered in waves, each with a difficulty and the model and effort it runs at.
---
# {{cmd:tasks}}: split the plan into tasks

{{include:plan-files}}

## 1. Load the plan

Run `snowy plans current --json`. If there is no plan for this branch, say so and suggest `{{cmd:plan}}`. If its `status` is `draft`, ask whether to approve it first. Read `PLAN.md`, and `TASKS.md` if it exists (then you are revising: keep the ids and statuses of tasks that still apply).

{{include:planner}}

Give the planner the approved plan, existing tasks and this agent's routing table. Ask it to return the complete task breakdown using steps 2–5. Preserve completed tasks and history. Split or clarify blocked tasks before returning them to `todo`.

## 2. Split

Split the work into tasks that each fit one reviewable turn: about 8 files or 400 changed lines, split at natural boundaries. Each task leaves the code working, with its tests passing. A change that only works as a whole stays one task: mark it large and say why. Every acceptance criterion is covered by at least one task, and every task covers at least one criterion (`AC…`), or is marked as setup with the reason.

Each task is test-first: name the test that is written first (RED), the command that shows it failing and the failure expected, what passing means (GREEN), and the verify command that must pass when the task is done.

Make each block self-contained. Include the dependency outputs it consumes, files and symbols to change, ordered edits, interfaces, examples, edge cases and what must stay unchanged. Split or clarify any task that leaves a design choice to the implementer. If the approved approach must change, go back to `{{cmd:plan}}` before dispatch.

## 3. Order into waves

Wave 1 holds tasks that depend on nothing. Each later wave holds tasks whose dependencies are all in earlier waves. Tasks in one wave never depend on each other.{{#claude}} Note which tasks in a wave touch disjoint files: `{{cmd:execute}}` runs those in parallel worktrees.{{/claude}}

## 4. Score and route

Score each task's **difficulty from 1 to 5** from coupling, risk (security, data, migrations, concurrency), size and test complexity. Use only the worker rows in this table (from `shared/routing.json`):

{{routing}}

Record the tier and effort for {{driver}} as in `{{routeexample:3}}`. Use the {{#claude}}alias{{/claude}}{{#codex}}family{{/codex}} so `{{cmd:execute}}` can resolve the current model.

Read prior `history` lines in `.snowy/plans/*/TASKS.md`. Suggest one level lower for similar tasks only after three consecutive first-try passes at that difficulty on current worker tiers. Ignore successes on former planning models.

## 5. Write TASKS.md

Write `.snowy/plans/<slug>/TASKS.md`, one block per task:

```markdown
# Tasks: <plan title>

### T3 · Reject expired tokens                          wave 2 · difficulty 4 · {{routeexample:4}}
Covers: AC2 "WHEN a token's exp is past THEN the API returns 401"
Depends: T1 supplies the injected clock now() in Unix seconds
Files:  src/auth/verify.ts (verify), test/auth/verify.test.ts
Steps:  After signature verification, compare exp with now(). Return the existing 401 response for exp <= now() before loading the user.
Edges:  Test exp one second before, equal to and one second after now(). Preserve the existing missing-exp policy.
RED:    test "rejects a token whose exp is in the past" → `npm test -- verify` fails: expected 401, got 200
GREEN:  that test passes and the suite stays green
Verify: npm test && npm run typecheck
Status: todo
```

`Status` is `todo`, `in-progress`, `done` or `blocked`. `{{cmd:execute}}` appends `history` lines under a task (attempts, escalations, verdicts); keep them.

Before saving, check every criterion has coverage, each dependency is in an earlier wave and every unfinished task can run from its block and the repo alone. Send gaps back to the planner. Then set `state.json` `tasks.total` and `tasks.done`, `phase` to `tasks`, and run `snowy plans init`. Show the user the waves as a short list (id, title, difficulty, model and effort) and suggest `{{cmd:execute}}`.
