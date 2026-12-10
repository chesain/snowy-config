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

Map the code the goal touches before asking anything, so you never ask what the code already answers.
{{#claude}}
Use the built-in `Explore` subagent for this.
{{/claude}}
{{#codex}}
Use the built-in `explorer` agent for this, or read the files yourself when the area is small.
{{/codex}}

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
2. Write `.snowy/plans/<slug>/PLAN.md`:

```markdown
# <Title>

Status: draft · Branch: <branch> · Updated: <date>

## Goal
## Context
## Scope
### Non-goals
## Approach
### Alternatives considered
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

## 5. Review

Have the plan reviewed for ambiguity, untestable criteria, missing edge cases, scope creep and risk gaps. Prefer the other agent family, run headless and read-only:

{{#claude}}
- If `codex` is on `PATH`, run:
  `codex exec --sandbox read-only --ephemeral -m {{othershellmodel:5}} -c model_reasoning_effort="{{othereffort:5}}" -o .snowy/plans/<slug>/plan-review.md "Review the plan .snowy/plans/<slug>/PLAN.md. Follow the developer_instructions in ~/.codex/agents/snowy-plan-reviewer.toml. Do not edit files."`
- Otherwise start the `{{agent:plan-reviewer}}` subagent with the Agent tool, `model: "{{model:5}}"` and `effort: "{{effort:5}}"`, and give it the plan's path. {{unavailable}}
{{/claude}}
{{#codex}}
- If `claude` is on `PATH`, run:
  `claude -p "Review the plan .snowy/plans/<slug>/PLAN.md. Do not edit files." --agent snowy:plan-reviewer --model {{othershellmodel:5}} --effort {{othereffort:5}} --permission-mode dontAsk --no-session-persistence > .snowy/plans/<slug>/plan-review.md`
- Otherwise run `snowy route codex 5 --model`, then spawn the `{{agent:plan-reviewer}}` agent with `spawn_agent` (`agent_type: "{{agent:plan-reviewer}}"`, `model: "<the slug it printed>"`, `reasoning_effort: "{{effort:5}}"`) and give it the plan's path. {{unavailable}}
{{/codex}}

Apply the findings you agree with and show the user each revision as a diff. Explain any finding you reject. At most two review rounds; after the second, list what is still open under "Open questions".

## 6. Approve

Ask the user to approve the plan. On approval set `status` to `approved` in `state.json`, add a change-log line, and run `snowy plans init`. Then suggest `{{cmd:tasks}}`.
