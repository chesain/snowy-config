# Working on snowy-config

This repo is the source for one setup of Claude Code and Codex. The `snowy` CLI in it installs that setup into a home folder. These rules are for changing the repo; the setup's own global rules are `claude/CLAUDE.md` (copied to `codex/AGENTS.md` by `bin/snowy gen`).

## Run it
- Node ≥ 22.18 runs the TypeScript directly: `bin/snowy <command>`. No build step, and no npm dependencies in the CLI (the VS Code extension in `vscode/` has its own).
- Tests: `node --test test/` (all; a few minutes) or `node --test test/<file>.test.ts`. Expected outputs live in `test/golden/`; regenerate them with `SNOWY_UPDATE_GOLDEN=1` and read the diff before committing.
- In Codex, `.codex/config.toml` lets the suite start its daemon inside the sandbox (local ports, and test sockets under `/private/tmp/snowy-test`; the internet stays blocked). `test/bench.test.ts` still fails there, and commits still need your approval.
- `bin/snowy gen --check` must pass. `bin/snowy gen` rebuilds the generated files from `shared/`: `plugins/claude-plugin` (except its hand-written `hooks/`), `plugins/codex-plugin`, and both marketplace files. Never edit those by hand.

## Tests never touch the real home
- Every test runs on a throwaway home: `tempDir()` from `test/helpers.ts`, passed as `SNOWY_HOME`. Keep the real `HOME`.
- Delete only literal temp paths or `tempDir()` results, never a path built from a variable that could be empty.
- Don't put the `snowy env` reveal command in shell text; tests pass it to node as an argv array.

## Changing a home folder
- Every write to a home goes through the journal: back up first, support `--dry-run`, and come with an off path (`snowy switch <piece> off`, `snowy backup restore <id>`, `snowy uninstall`).
- Install and sync fail loudly and stop. Hooks fail open, so a broken snowy never blocks an agent.
- Keep Claude and Codex at parity: when you add or change something for one, check whether the other needs it.
- Cover every agent home, not just the default one: Claude's `$CLAUDE_CONFIG_DIR` (default `~/.claude`), and Codex's `$CODEX_HOME` (default `~/.codex`) plus `~/.codex-personal` when it exists. Work overlay entries go to the work home only. A Codex piece covers another home by running again with that home's paths (`withCodexHome` in `src/core/paths.ts`), as `CODEX_HOME=<home> snowy …` would. Every Codex home gets the same global rules and turn-size section.
- On the user's real machine, show the `--dry-run` first and apply only with their OK.

## Privacy
- The repo is public. Employer names, work tickets and work-only tools go in `local/overlay/` (git-ignored), never in a commit. Before pushing, scan the new commits against `local/overlay/work-names.txt`.
- Never read credential stores, auth or token files, or `.env` values. Usage evidence is aggregate counts only, never prompt or transcript text.

## Layout
- `bin/` CLI entry points (`snowy`, and `snowy-config.mjs` for `npx`) · `test/` tests and goldens
- `src/` the CLI, one folder per feature: `cli` (commands), `core` (journal, paths), `safety` (deny rules, `.env` mask), `prune`, `plugin` (`snowy gen`), `sync`, `overlay`, `codex`, `pipeline` and `daemon` (hook events), `consumers` (what reacts to them), `turns`, `turn-review` (VS Code, pace guard), `notify`, `tree` (session tree, herdr sidebar), `review` and `scan` (review gate), `stats`, `new`, `env`, `git`, `plans`
- What gets installed: `shared/` (both agents: skills, worker agents, permissions, review prompts, routing), `claude/` and `codex/` (one agent each), and `herdr/`. `src/core/layout.ts` names these folders; use it instead of writing the paths.
- `plugins/`, `.claude-plugin/`, `.agents/` the generated snowy plugin and marketplaces
- `adapters/` herdr plugin · `shim/` hook client · `vscode/` turn-review extension · `docs/` design (start at `docs/03-architecture.md`, plan in `docs/06-roadmap.md`)
