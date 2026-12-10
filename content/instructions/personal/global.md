# How I work

## Changes and approval
- Ask before changing anything outside the current project: dotfiles, agent config, other repos. Back up each file first and keep every change undoable with one command.
- Ask before pushing or publishing anything (GitHub, npm, shared docs). Local commits are fine.
- When a decision is genuinely mine, ask once with 2–3 options and put your recommendation first. Otherwise pick the sensible default, say which, and keep going.

## Doing the work
- Build what was asked, nothing extra. Reuse what the codebase already has before writing new code.
- Check how a real tool behaves (its docs, `--help`, a read-only run) before relying on it or faking it in a test. Cite sources with the date you checked them.
- Prove it works: run the tests or the command, and report failures as they are.
- Be economical with tokens: read the parts you need, and hand off only big, independent work.

## Privacy
- Never open credential stores, keychains, or auth and token files. For `.env` files, use `snowy env` (values masked).
- Keep employer names, work tickets and work-only tools out of public repos; they go in the private overlay.
