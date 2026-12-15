---
name: review
description: Review this branch with snowy - dependency, secret, code-analysis and hygiene scanners, then the other agent family read-only, then the gate that blocks high or critical findings.
argument-hint: "[base]"
---
# {{cmd:review}}: review the change

Base given with the command, if any: {{args}}

{{include:plan-files}}

## 0. Scope

- **Base:** the one given; else `base` in the plan's `state.json` (`snowy plans current --json`); else the repository's default branch (`git symbolic-ref --short refs/remotes/origin/HEAD`, without `origin/`), else `main`.
- **Output folder:** the plan folder `.snowy/plans/<slug>/` when a plan is active; otherwise `.snowy/reviews/`, with files named by the time (`<yyyymmdd-hhmmss>.json` and `.md`). Run `snowy plans init` first so `.snowy/` is excluded from git.
- Count the changed lines: `git diff --shortstat <base>...HEAD`.

Every snowy command below prints a JSON array of findings with `--json`:
`{ "id", "stage", "severity", "title", "file", "line", "cwe", "owasp", "evidence", "exploit", "source", "refuted" }`. Never print a secret: the scanners mask matches, keep them masked.

## 1-4. Deterministic stages

Run each, and keep its findings:

1. Dependencies: `snowy scan deps --json --base <base>` (lockfiles → OSV → CISA Known Exploited Vulnerabilities, plus `npm audit` and `uv audit` where their lockfile exists).
2. Secrets: `snowy scan secrets --json --base <base>` (added lines and new files).
3. Code analysis: `snowy scan sast --json --base <base>` (opengrep over changed JS/TS, Python and shell with snowy's rules and the pinned community rules; added lines only). When opengrep is not installed it finds nothing and its note says so: record the stage as skipped in `REVIEW.md`, not as passed.
4. Hygiene: `snowy scan hygiene --json --base <base>` (big files, merge markers, debug leftovers, `.only`).

If a command is missing or fails, record that in `REVIEW.md` and go on; never treat a scanner that didn't run as a pass.

## 5. Cross-model review

If more than 1,000 lines changed, ask the user before this stage: it is the costly one.

{{include:asking}}

Run `snowy review cross --json --base <base> --driver {{driver}}`. It runs the other agent family ({{other}}) headless and read-only with snowy's security prompt (OWASP Top 10:2025, injection, auth, XSS, unsafe deserialization, logic errors) and prints its findings.

If it can't run (the other agent isn't installed or signed in), fall back to the same agent in a fresh context:
{{#claude}}
the `{{agent:security-reviewer}}` subagent with the Agent tool, `model: "{{model:5}}"`, `effort: "{{effort:5}}"`. Give it the base, the changed files and the findings of stages 1-4.
{{/claude}}
{{#codex}}
run `snowy route codex 5 --model`, then `spawn_agent` with `agent_type: "{{agent:security-reviewer}}"`, `fork_turns: "none"`, `model: "<the slug it printed>"`, `reasoning_effort: "{{effort:5}}"`. Give it the base, the changed files and the findings of stages 1-4.
{{/codex}}
Its answer is a JSON array in the same format. If the worker route is unavailable, report the review as blocked. Never substitute a planning model.

## 6. Refute

Merge every stage's findings into one JSON array (one entry per `id`). For each CRITICAL or HIGH finding, you, the authoring model, either **refute** it with evidence from the code (a check that already prevents it, a path that can't be reached) or **concede** it. Don't refute without evidence. For a refuted finding set:

```json
"refuted": { "by": "{{driver}}", "reason": "<the evidence, with file:line>", "at": "<ISO time>" }
```

Write the array to `review.json` in the output folder.

## 7. Gate

Run `snowy review gate --json --findings <output folder>/review.json --base <base>`. Exit 0 means pass; exit 1 means blocked, and it prints the blocking findings. A finding blocks only when it is CRITICAL or HIGH, in changed lines, has a file and line, a CWE or OWASP id and an exploit path, and isn't refuted or waived. Pre-existing problems never block.

A blocking finding the user accepts as a risk can be waived for 30 days: `snowy review waive <finding-id> --reason "<why>"`. Only the user decides a waiver; never waive on your own.

## 8. Checklist

Check, and record each as pass, fail or n/a:

- The test suite passes (run it). Failing tests block.
- Lint and typecheck pass, where the repository has them.
- Docs changed when a public API, command or flag changed.
- Migrations have a rollback note.
- The branch isn't a protected branch (`main`, `master`, `release/*`), and no commit went to one.
- The repository's own rules: `CONTRIBUTING.md`, `CLAUDE.md`, `AGENTS.md`.

## 9. Report

Write `REVIEW.md` (or `<time>.md` in `.snowy/reviews/`):

```markdown
# Review: <plan title or branch>

Base: <base> · Head: <short sha> · Changed: <files> files, <lines> lines · <date>
Gate: PASS | BLOCKED (<n> blocking)

## Stages
| # | Stage | Ran | Findings |
## Blocking findings
### <id> · <severity> · <title>
<file>:<line> · <cwe> · <owasp> · source <source>
Evidence: …  Exploit: …
## Other findings
## Refuted
## Waivers
## Checklist
```

Update `state.json`: `review.gate` (`pass` or `blocked`), `review.at`, `phase` `review`; run `snowy plans init`. Tell the user the gate result and the blocking findings in a few lines. On a pass, suggest `{{cmd:validate}}`.
