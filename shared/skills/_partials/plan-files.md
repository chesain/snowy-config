## Plan files

Each piece of work has a hidden folder `.snowy/plans/<slug>/` at the repository root. `.snowy/` is listed in `.git/info/exclude`, so it never shows in `git status` and tracked files never change. The `snowy` CLI manages the folder:

- `snowy plans init` creates `.snowy/plans/`, adds `.snowy/` to `.git/info/exclude` once, and rewrites `.snowy/plans/INDEX.md` from every plan's `state.json`. Run it after you change any `state.json`.
- `snowy plans init <slug> --title "<title>"` also creates `.snowy/plans/<slug>/state.json` for a new plan (status `draft`, the current branch).
- `snowy plans current --json` prints the plan whose `branch` is the current branch (exit 1 when there is none).
- `snowy plans list --json` prints every plan.

If `snowy` isn't on `PATH`, say so and stop: the user installs it with `bin/snowy install` from their snowy-config clone.

| File | Holds |
|---|---|
| `PLAN.md` | Goal, context, scope and non-goals, approach and alternatives, acceptance criteria as `WHEN … THEN …` lines, risks and rollback, test strategy, open questions, change log |
| `TASKS.md` | One block per task: criteria, RED/GREEN test, verify command, difficulty, model and effort, status |
| `REVIEW.md`, `review.json` | Review findings for people, and the merged findings `snowy review gate` reads |
| `UAT.md` | Each criterion: pass, fail or skip, with evidence, a note and the time |
| `state.json` | Machine-readable progress, below |

`state.json` (keep every key; update `updated` on every change):

```json
{
  "version": 1,
  "slug": "reject-expired-tokens",
  "title": "Reject expired tokens",
  "status": "draft",
  "branch": "feat/expired-tokens",
  "base": "main",
  "phase": "plan",
  "created": "2026-12-08T12:00:00.000Z",
  "updated": "2026-12-08T12:00:00.000Z",
  "tasks": { "total": 0, "done": 0 },
  "review": { "gate": null, "at": null },
  "uat": { "pass": 0, "fail": 0, "skip": 0, "at": null },
  "pr": null
}
```

`status` is `draft`, `approved`, `in-progress` or `done`. `phase` is the last command that ran: `plan`, `tasks`, `execute`, `review`, `validate` or `push`. `review.gate` is `pass` or `blocked`.
