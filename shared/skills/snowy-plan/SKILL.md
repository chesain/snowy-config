---
name: plan
description: Plan a piece of work with snowy. Interviews you, writes PLAN.md with WHEN … THEN … acceptance criteria, has it reviewed, and asks for approval.
argument-hint: "[goal]"
---
# {{cmd:plan}}: plan a piece of work

Goal given with the command, if any: {{args}}

Work through the steps in order. Stay in the normal mode: plan mode can't write `PLAN.md`.

{{include:plan-files}}

## 1. Detect an existing plan

1. Run `snowy plans current --json`. If it prints a plan, that is the plan for this branch.
2. Otherwise run `snowy plans list --json`, and look for a `PLAN.md` at the repository root or under `docs/`.
3. If a plan matches the goal, ask whether to continue it or start a new one. When continuing, read its `PLAN.md` and `state.json`, and record every later edit in its change log.
4. Otherwise start a new plan.

## 2. Read first

{{include:planner}}

Have the planner map the code the goal touches and identify the questions the repository can't answer.

## 3. Interview

Ask one question at a time, multiple choice where you can. Cover, in this order and only as far as the code didn't settle them:

1. The goal and why it matters now.
2. Scope and non-goals.
3. Constraints (compatibility, performance, dependencies, deadlines).
4. Acceptance criteria: what must be true when it is done, each checkable by a test or by a person.
5. Risks and how to roll back.
6. Test strategy: which levels (unit, integration, end to end) and how RED is shown.

Stop as soon as the plan is unambiguous, usually within eight questions.

{{include:asking}}

## 4. Write the plan

1. Pick a short kebab-case slug from the goal. For a new plan run `snowy plans init <slug> --title "<title>"`.
2. Send the interview answers back to the planner for a complete draft. Save its response as `.snowy/plans/<slug>/PLAN.md`:

```markdown
# <Title>

Status: draft · Branch: <branch> · Updated: <date>

## Goal
## Context
## Scope
### Non-goals
## Approach
### Alternatives considered
### Implementation steps
1. <AC ids, paths and symbols, exact change, dependencies and check>
### Contracts and edge cases
- <inputs, outputs, errors, invariants and compatibility>
## Acceptance criteria
- AC1: WHEN <situation or action> THEN <observable result>
- AC2: …
## Risks and rollback
## Test strategy
## Open questions
## Change log
- <date>: created
```

Every acceptance criterion is one `WHEN … THEN …` line with an id (`AC1`, `AC2`, …). Each must be observable from outside the code: an output, a response, a file, a message. These lines are the definition of done; `{{cmd:tasks}}` and `{{cmd:validate}}` use them.

3. Set `state.json` `phase` to `plan`, then run `snowy plans init` to refresh `INDEX.md`.

Resolve open design choices with the planner before handoff. Each step must be implementable from the plan and repo alone.

## 5. Review

Have the plan reviewed for ambiguity, untestable criteria, missing edge cases, scope creep and risk gaps. Prefer the other agent family, run headless and read-only:

{{#claude}}
- If `codex` is on `PATH`, run:
  `codex exec --sandbox read-only --ephemeral -m {{othershellmodel:plan}} -c model_reasoning_effort="{{othereffort:plan}}" -o .snowy/plans/<slug>/plan-review.md "Review the plan .snowy/plans/<slug>/PLAN.md. Follow the developer_instructions in ${CODEX_HOME:-$HOME/.codex}/agents/snowy-plan-reviewer.toml. Do not edit files."`
- If unavailable, start a fresh Agent with `subagent_type: "{{agent:plan-reviewer}}"`, `model: "{{model:plan}}"` and `effort: "{{effort:plan}}"` and give it the plan's path. Use the same fallback as the planner.
{{/claude}}
{{#codex}}
- If `claude` is on `PATH`, run:
  `claude -p "Review the plan .snowy/plans/<slug>/PLAN.md. Do not edit files." --agent snowy:plan-reviewer --model {{othershellmodel:plan}} --effort {{othereffort:plan}} --fallback-model {{planfallback}} --permission-mode dontAsk --no-session-persistence > .snowy/plans/<slug>/plan-review.md`
- If unavailable, use `spawn_agent` with `agent_type: "{{agent:plan-reviewer}}"`, `fork_turns: "none"`, `model: "<the printed {{model:plan}} slug>"` and `reasoning_effort: "{{effort:plan}}"`. Give it the plan's path.
{{/codex}}

Send findings to the planner for revision. Show the user each diff and explain any rejected findings. After two rounds, list remaining issues under "Open questions". Stop before approval if a decision still blocks implementation.

## 6. Approve

Ask the user to approve the plan. On approval set `status` to `approved` in `state.json`, add a change-log line, and run `snowy plans init`. Then suggest `{{cmd:tasks}}`.
