---
name: push
description: Commit this snowy plan's changes, push, and open or update the pull request, after checking the review gate and UAT. Never merges.
---
# {{cmd:push}}: commit, push, open the PR

{{include:plan-files}}

This command commits, pushes, and opens or updates the pull request. It **never merges or closes a pull request**, never force-pushes unless the user asks for it in this conversation, and never pushes to `main`, `master` or `release/*`.

## 1. Gates

Run `snowy plans current --json`. Without a plan (a quick fix), skip to step 2 and say that no gates applied.

1. **Review:** `review.json` must exist in the plan folder. Run `snowy review gate --json --findings .snowy/plans/<slug>/review.json --base <base>` again (waivers may have changed). Exit 1 stops here: show the blocking findings and suggest `{{cmd:review}}`, or a waiver the user decides on.
2. **UAT:** every criterion in `UAT.md` is `pass` or an accepted `skip`. A `fail` stops here and suggests `{{cmd:execute}}`. No `UAT.md`, or skips: warn, and ask whether to go on.

{{include:asking}}

## 2. Stage only this work

Other sessions may have changed files in this checkout, so never run `git add -A` or `git add .`.

1. Build the file set from the `Files:` lines of the plan's done tasks, plus files the tasks' reports name. Without a plan, use the files you changed in this conversation.
2. Compare it with `git status --porcelain`. Show the user three lists: will be committed, changed but not in this work (left alone), and in the set but unchanged.
3. On their go, stage exactly the set: `git add -- <file> …`. Check `git diff --cached --stat` matches.

If the current branch is a protected one, ask for a branch name and run `git switch -c <name>` first.

## 3. Commit

Write a Conventional Commits message: `type(scope): summary` (`feat`, `fix`, `refactor`, `test`, `docs`, `chore`, `perf`, `build`, `ci`), a body that says what changed and why, and `Refs:` the plan slug. {{#claude}}Add a commit trailer only as your `attribution` setting says.{{/claude}}{{#codex}}Add no AI attribution line.{{/codex}} Commit with `git commit -F <file>` so the message isn't mangled by the shell.

## 4. Push and open or update the PR

1. `git push -u origin <branch>`.
2. `gh pr view --json number,url,state` tells whether a PR is open for this branch.
3. Write the PR body to a temporary file:

```markdown
## Summary
<the plan's goal and approach in a few lines>

## Tasks
- [x] T1 · <title>
## Review
Gate: PASS · <n> findings (<n> refuted, <n> waived) · base <base>
<each waiver: id, reason, expiry>
## User acceptance
<n> pass · <n> skip, each criterion on one line
```

   The PR body carries no AI attribution (no "Generated with" footer, no Co-Authored-By line).
4. No open PR: `gh pr create --base <base> --title "<commit summary>" --body-file <file>`. An open PR: `gh pr edit <number> --body-file <file>`.
5. Show the PR link. Merging is the user's.

Update `state.json`: `pr` (the URL), `phase` `push`; run `snowy plans init`.
