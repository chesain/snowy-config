<!-- snowy:instructions:begin -->
# Personal preferences

## Parallel work in Herdr
When I give you a task inside Herdr (`HERDR_ENV=1`), give its long, independent parts to Claude Code helpers in their own visible panes (use the `herdr` skill), and use ordinary subagents for quick lookups:
- Give each helper one assignment that it finishes on its own.
- Collect the helpers' results in my original pane and report back from there.
<!-- snowy:instructions:end -->

<!-- snowy:env:begin -->
## .env files
Direct reads of `.env` files are blocked. Run `snowy env` to see every key, with secret values masked. Ask me before running `snowy env --reveal KEY`.
<!-- snowy:env:end -->

<!-- snowy:attribution:begin -->
## Attribution
Leave AI attribution (Co-Authored-By lines, "Generated with ..." footers) out of pull request descriptions, PR and issue comments, and other descriptions. Commit trailers are fine.
<!-- snowy:attribution:end -->

<!-- snowy:turns:begin -->
## Turn size and summary
- Work in steps of about 8 files or 400 changed lines, split at natural boundaries.
- Each step must leave the code working, with tests passing.
- Don't split a change that only works as a whole: do it in one step and say why it is large.
- End every turn that changed files with these three lines:
  Changed: <what changed>
  Why: <why>
  Check: <how to check it>
<!-- snowy:turns:end -->
