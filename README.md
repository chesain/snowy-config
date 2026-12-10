# snowy-config

<div align="center">

<img src="assets/snowy-1929.png" alt="Snowy, sitting, as Hergé drew him in 1929" width="180">[^1]

</div>

A personal, standard setup for AI-assisted coding with **Claude Code** and **Codex CLI**. Instructions, skills, subagents, hooks and permissions are defined once here and installed into each agent in its own format. Every change is backed up first and undone with one command.

## Install

```sh
npx github:chesain/snowy-config --dry-run   # what it would clone and install
npx github:chesain/snowy-config             # clone into ~/snowy-config (or update it), then install
```

Needs macOS, git, Node.js 22.18 or newer, and Claude Code, Codex, or both. Run Codex once first: snowy sets Codex up only where `~/.codex` exists. Optional: herdr for the session tree, VS Code for turn review, and `cc` from Apple's Command Line Tools (`xcode-select --install`) for the faster hook client.

The repo has to stay where it is, because your skills, the plugins and `~/.local/bin/snowy` link into it. `npx` clones it into `~/snowy-config` (`--dir <folder>` for another place; an existing install is found and updated with `git pull --ff-only`), then runs `bin/snowy install`. Nothing is published to npm. `--no-install` only clones or updates.

Then, once:
- Put `~/.local/bin` on your PATH if `snowy doctor` says it isn't there.
- In Codex, open `/hooks` and trust snowy's hooks (with a personal Codex home, also in `codexp`).
- In Claude, run `/reload-plugins` (or start a new session) so `/snowy:*` appears.
- For the VS Code extension: `npm --prefix vscode ci && npm --prefix vscode run package`, then `snowy switch vscode on`.

If you add Codex or herdr later, run the install again; it changes only what is new.

## What it sets up

| Where | What |
|---|---|
| `~/.claude/CLAUDE.md`, every Codex home's `AGENTS.md` | Your global rules from `claude/CLAUDE.md`, as the whole file (work homes also get the overlay's work-only rules) |
| `~/.claude/settings.json` | Deny rules for credential stores and `.env` files, the snowy plugin, snowy's hooks, plugins you don't use turned off, no AI attribution in PRs |
| `~/.codex/config.toml` | The `snowy` permission profile, the snowy plugin, trust for named repos only, status line and notifications |
| `~/.codex/hooks.json`, `rules/`, `agents/` | snowy's hooks, a rule that blocks revealing `.env` values, the worker agents |
| `~/.agents/skills/`, `~/.claude/skills/` | Links to the skills in this repo |
| `~/.local/bin/` | `snowy`, the `snowy-hook` client, and `codexp` (Codex with a personal home) |
| herdr | Each session's state, "needs you" notifications, and the session tree in the Agents list |
| VS Code | The Snowy Turns extension, to review what each agent turn changed |

Work-only settings live in a private `local/overlay/` that never leaves your machine; `snowy sync` adds them on top.

## Use it

The workflow commands, in order: `plan → tasks → execute → review → validate → push`. Each also works on its own.

| Command | Does |
|---|---|
| `/snowy:plan` | Interviews you, writes `PLAN.md`, and has it reviewed |
| `/snowy:tasks` | Splits the plan into test-first tasks, each with a model and effort sized to its difficulty |
| `/snowy:execute` | Runs an implementer and a reviewer per task, RED before GREEN, in waves |
| `/snowy:review` | Checks dependencies against CISA's exploited-vulnerability list, scans for secrets, then has the *other* agent review; blocks on high or critical findings |
| `/snowy:validate` | Walks through each done criterion with you and records pass or fail |
| `/snowy:push` | Commits, pushes and opens the PR |
| `/snowy:ask` | Answers a side question in a pane; the answer stays out of the session (between turns; mid-turn use `/btw`) |
| `/snowy:turn` | Shows this turn's files and its Changed / Why / Check lines in a pane beside the chat |

In Codex, type `$snowy:plan` instead of `/snowy:plan`, and use `/side` for side questions.

From the shell:

| Command | Does |
|---|---|
| `snowy sync` | Re-apply this repo after you edit it (`snowy update` pulls first) |
| `snowy doctor` | Read-only health check |
| `snowy env` | Every key in the repo's `.env` files, secrets masked |
| `snowy new <task>` | A branch and worktree for the task, with an agent started in it |
| `snowy turns list` | What each agent turn changed (`snowy turns review` opens one in VS Code) |
| `snowy tree` | The session tree: sessions, subagents, forks and turns |
| `snowy stats` | Usage counts for both agents, no transcript text |
| `snowy uninstall` | Undo everything |

`snowy --help` lists every command.

## Skills

The workflow skills above come with the snowy plugin. These are linked into both agents:

| Skill | Use it to |
|---|---|
| `investigate-first` | Find the cause of a confusing failure before editing |
| `surgical-patch` | Fix a bug at the narrowest layer, with a regression test |
| `safe-refactor` | Restructure code without changing behaviour |
| `lean-build` | Build a feature without overbuilding |
| `migration` | Make a reversible schema, API or config change |
| `verify-and-stop` | Prove finished work meets its criteria, nothing more |
| `caveman` | Shorter answers, fewer tokens |
| `herdr` | Drive herdr panes and agents |

Third-party skills are verbatim copies pinned to a commit in `snowy.lock`, with their licenses in `shared/licenses/`.

## Make it yours

Your global rules are `claude/CLAUDE.md`: edit it, run `snowy gen` (which writes the same rules to `codex/AGENTS.md`), then `snowy sync`. Both agents, in every home, get them; work homes also get the work-only rules in `local/overlay/instructions/`. Skills go in `shared/skills/<name>/`.

## Repository layout

```text
bin/        snowy, and snowy-config.mjs (the npx installer)
shared/     what both agents get: skills, worker agents, permissions, review prompts, routing
claude/     your global rules (CLAUDE.md) and Claude-only pieces (plugins to turn off)
codex/      the same rules for Codex (AGENTS.md, generated) and Codex-only pieces: permission profile, rules, trust, status line
herdr/      the session tree's sidebar layout
plugins/    the snowy plugin for each agent (generated from shared/ by `snowy gen`)
src/        the snowy CLI
test/       tests, on throwaway homes
adapters/   the herdr plugin
shim/       the hook client
vscode/     the Snowy Turns extension
docs/       design and roadmap
```

`AGENTS.md` (and `CLAUDE.md`, which includes it) has the rules for working on this repo.

## Undo

`snowy uninstall` undoes every change, newest first. `snowy switch <piece> off` undoes one piece, and `snowy backup list` / `snowy backup restore <id>` undo one change. Backups and the journal stay in `~/.local/share/snowy`; delete that folder once you no longer need them.

## Docs

[Summary and decisions](docs/SUMMARY.md) · [Portability](docs/01-portability.md) · [Landscape](docs/02-landscape.md) · [Architecture](docs/03-architecture.md) · [Session tree](docs/04-session-tree.md) · [Turn review](docs/05-turn-review.md) · [Roadmap and status](docs/06-roadmap.md) · [Workflow commands](docs/07-workflow-commands.md)

[^1]: Snowy as Hergé drew him in *Le Petit Vingtième*, 1929 (public domain in the US). Not affiliated with Hergé's estate.
