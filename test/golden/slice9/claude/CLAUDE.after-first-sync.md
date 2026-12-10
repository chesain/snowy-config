<!-- snowy:instructions:begin -->
# Personal preferences

## Parallel work
Hand long, independent parts to helpers in their own panes, and collect their results here.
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
