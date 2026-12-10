---
name: tasks
description: Split the approved snowy plan into test-first tasks, ordered in waves, each with a difficulty and the model and effort it runs at.
---
# {{cmd:tasks}}: split the plan into tasks

{{include:plan-files}}

## 1. Load the plan

Run `snowy plans current --json`. If there is no plan for this branch, say so and suggest `{{cmd:plan}}`. If its `status` is `draft`, ask whether to approve it first. Read `PLAN.md`, and `TASKS.md` if it exists (then you are revising: keep the ids and statuses of tasks that still apply).

## 2. Split

Split the work into tasks that each fit one reviewable turn: about 8 files or 400 changed lines, split at natural boundaries. Each task leaves the code working, with its tests passing. A change that only works as a whole stays one task: mark it large and say why. Every acceptance criterion is covered by at least one task, and every task covers at least one criterion (`AC…`), or is marked as setup with the reason.

Each task is test-first: name the test that is written first (RED), the command that shows it failing and the failure expected, what passing means (GREEN), and the verify command that must pass when the task is done.

## 3. Order into waves

Wave 1 holds tasks that depend on nothing. Each later wave holds tasks whose dependencies are all in earlier waves. Tasks in one wave never depend on each other.{{#claude}} Note which tasks in a wave touch disjoint files: `{{cmd:execute}}` runs those in parallel worktrees.{{/claude}}

## 4. Score and route

Score each task's **difficulty from 1 to 5** from its ambiguity, coupling, risk (security, data, migrations, concurrency), size and how hard it is to test. Then take its model and effort from this table (generated from snowy's `content/routing.json`):

{{routing}}

Write the model and effort for this agent ({{driver}}). The model is the tier name: {{#claude}}the Claude alias (`opus`), never a full model id{{/claude}}{{#codex}}the Codex family (`astra`), never a slug; `{{cmd:execute}}` turns the family into today's model when it starts the task{{/codex}}.

**Calibrate:** read the `history` lines of earlier `TASKS.md` files in `.snowy/plans/*/` if there are any. When tasks of one difficulty passed first time three times in a row, suggest one level lower for similar tasks, and say so.

## 5. Write TASKS.md

Write `.snowy/plans/<slug>/TASKS.md`, one block per task:

```markdown
# Tasks: <plan title>

### T3 · Reject expired tokens                          wave 2 · difficulty 4 · {{routeexample:4}}
Covers: AC2 "WHEN a token's exp is past THEN the API returns 401"
Depends: T1
Files:  src/auth/verify.ts, test/auth/verify.test.ts
RED:    test "rejects a token whose exp is in the past" → `npm test -- verify` fails: expected 401, got 200
GREEN:  that test passes and the suite stays green
Verify: npm test && npm run typecheck
Status: todo
```

`Status` is `todo`, `in-progress`, `done` or `blocked`. `{{cmd:execute}}` appends `history` lines under a task (attempts, escalations, verdicts); keep them.

Then set `state.json` `tasks.total` and `tasks.done`, `phase` to `tasks`, and run `snowy plans init`. Show the user the waves as a short list (id, title, difficulty, model and effort) and suggest `{{cmd:execute}}`.
