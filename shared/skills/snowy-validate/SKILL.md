---
name: validate
description: Walk through each WHEN … THEN … criterion of the snowy plan with you and record pass, fail or skip in UAT.md. Failures become tasks.
---
# {{cmd:validate}}: user acceptance

{{include:plan-files}}

## 1. Collect the criteria

Run `snowy plans current --json`, then read `PLAN.md`, `TASKS.md` and `UAT.md` if it exists. List every `WHEN … THEN …` criterion (`AC1`, `AC2`, …) with the tasks that cover it. Criteria already recorded as `pass` in `UAT.md` for the current commit are skipped unless the user asks to redo them.

## 2. One criterion at a time

For each criterion:

1. Say what to check and exactly how: steps, commands, URLs, inputs, and what the user should see.
2. Run any automated check yourself first (the covering tasks' verify commands, a script, a request) and show the evidence.
3. Ask: **pass, fail or skip**, with an optional note.
{{#claude}}
   Use `AskUserQuestion` with the options `pass`, `fail` and `skip`; the user's note comes as their own text.
{{/claude}}
{{#codex}}
   Ask in plain chat: "AC2: pass, fail or skip? Add a note after the word if you like." Then stop and wait for the answer.
{{/codex}}
4. Record the answer in `.snowy/plans/<slug>/UAT.md` right away, so nothing is lost if the session ends.

```markdown
# UAT: <plan title>

| Criterion | Result | Evidence | Note | Time |
|---|---|---|---|---|
| AC1 WHEN … THEN … | pass | `npm test -- verify`: 12 passed | | 2026-12-08T12:00Z |
```

## 3. Failures become tasks

Skip this step if nothing failed. For failures only, have the planner break down the fixes.

{{include:planner}}

Give it `PLAN.md`, `TASKS.md`, the failures from `UAT.md` and the worker rows from `snowy route {{driver}}`. Request one self-contained block per failure in the existing format, with criterion, dependencies, files, ordered edits, edge cases, a RED test reproducing the failure, GREEN condition, verify command and numbered worker route. Append the blocks to `TASKS.md` in a new wave, mark them `todo` and update `tasks.total`.

## 4. Done

Validation is done when every criterion passes or the user accepts the rest (a `skip` with their note). Update `state.json`: `uat.pass`, `uat.fail`, `uat.skip`, `uat.at`, `phase` `validate`, and `status` `done` when nothing failed; run `snowy plans init`. Suggest `{{cmd:execute}}` when there are new tasks, else `{{cmd:push}}`.
