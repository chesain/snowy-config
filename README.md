# snowy-config

<div align="center">

<img src="assets/snowy-1929.png" alt="Snowy, sitting, as Hergé drew him in 1929" width="180">[^1]

</div>

A personal, standard setup for AI-assisted coding with **Claude Code** and **Codex CLI**. Instructions, skills, subagents, hooks, MCP servers and permissions are defined once here and installed into each agent in its own format. Every change is backed up first and undone with one command.

| | Status |
|---|---|
| Dead-hook cleanup, credential deny rules, masked `.env`, skill and plugin pruning, backups and one-command undo (Slices 1–2) | ✅ works today |
| `/snowy:*` workflow commands, dependency and secret scans, review gate (Slice 3) | ✅ works today |
| One event pipeline, per-turn snapshots, review in VS Code, pace guard (Slices 4–6) | ✅ works today |
| "Needs you" notifications, session graph in herdr, the session tree in herdr's Agents list (Slices 7–8d; herdr 0.9.5 limits state reporting) | ✅ works today |
| One source of truth: `snowy sync` generates both agents' instructions and skill links from `content/`, third-party skills pinned in `snowy.lock` (Slice 9) | ✅ works today |
| Work overlay: employer-specific settings in a private `local/overlay/`, owned by `snowy sync` with an empty diff, secrets kept in place (Slice 10) | ✅ works today |
| Codex parity: the `snowy` permission profile, masked `.env`, named-repo trust and `codexp` for a personal Codex home (Slice 11) | ✅ works today |
| `snowy stats`, a second opinion on one turn, skill trigger tests, `snowy new`, the Claude "this turn" pane (Slice 12) | ✅ works today |
| `snowy install` on a clean Mac, tested from a fresh clone on throwaway homes (Slice 12) | ✅ works today |

## Workflow commands

`plan → tasks → execute → review → validate → push`. Each command also works on its own, and `ask` works between turns (mid-turn it waits for the turn to end; use `/btw` then).

| Command | Does |
|---|---|
| `/snowy:plan` | Interviews you, writes `PLAN.md`, and has it reviewed |
| `/snowy:tasks` | Splits the plan into test-first tasks, each with a model and effort sized to its difficulty |
| `/snowy:execute` | Runs an implementer and a reviewer per task, RED before GREEN, in waves |
| `/snowy:review` | Checks dependencies against CISA's exploited-vulnerability list, scans for secrets, then has the *other* agent review; blocks on high or critical findings |
| `/snowy:validate` | Walks through each done criterion with you and records pass or fail |
| `/snowy:push` | Commits, pushes and opens the PR |
| `/snowy:ask` | Answers a side question in a pane; the answer stays out of the session |
| `/snowy:turn` | Shows this turn's files and its Changed / Why / Check lines in a pane beside the chat |

In Codex, type `$snowy:plan` instead of `/snowy:plan`, and use `/side` for side questions.

## Setup

Needs macOS, git and Node.js 22.18 or newer (snowy's TypeScript runs directly, with no build step), and Claude Code, Codex, or both. Optional: `cc` from Apple's Command Line Tools (`xcode-select --install`) for the faster hook client (without it snowy uses a sh + curl one); herdr for the session tree; VS Code with `code` and npm for the review extension.

Run Codex once before you install: snowy sets Codex up only where `~/.codex` exists. Claude Code's settings are written even before its first run. If you add Codex or herdr later, run the install again; it changes only what is new.

```sh
npx github:chesain/snowy-config --dry-run   # what it would clone and install
npx github:chesain/snowy-config             # clone into ~/snowy-config (or update it), then install
```

The repo has to stay where it is: your skills, the plugins and `~/.local/bin/snowy` link into it. So `npx` runs a small installer that clones it into `~/snowy-config` (`--dir <folder>` for another place; an existing install is found and updated with `git pull --ff-only`), then runs `bin/snowy install` from there. Nothing is published to npm. `--no-install` only clones or updates.

By hand, the same steps:

```sh
git clone https://github.com/chesain/snowy-config.git ~/snowy-config && cd ~/snowy-config
bin/snowy doctor               # read-only health check (before install it lists what install adds)
bin/snowy install --dry-run    # preview every change
bin/snowy install              # apply; each file is backed up first
bin/snowy sync                 # re-apply content/ after you edit it (bin/snowy update pulls, then syncs)
bin/snowy uninstall            # undo everything
```

For the VS Code extension (needs npm and a network connection): `npm --prefix vscode ci && npm --prefix vscode run package`, then `bin/snowy switch vscode on`. Without the `.vsix`, `install` skips the extension and says so.

Then, once:
- Put `~/.local/bin` on your PATH if `bin/snowy doctor` says it isn't there (Claude Code's installer asks for the same). `install` links `snowy` and `codexp` there, and the instructions it adds tell agents to run `snowy env`.
- In Codex, open `/hooks` and trust snowy's hooks (with a personal Codex home, also in `codexp`).
- In Claude, run `/reload-plugins` (or start a new session) so `/snowy:*` appears.

`uninstall` keeps its journal and backups in `~/.local/share/snowy`; delete that folder once you no longer need them. herdr keeps the empty config and state folders it made for snowy's plugin, as `herdr plugin unlink` does. `bin/snowy --help` lists every command.

## Docs

[Summary and decisions](docs/SUMMARY.md) · [Portability](docs/01-portability.md) · [Landscape](docs/02-landscape.md) · [Architecture](docs/03-architecture.md) · [Session tree](docs/04-session-tree.md) · [Turn review](docs/05-turn-review.md) · [Roadmap](docs/06-roadmap.md) · [Workflow commands](docs/07-workflow-commands.md)

[^1]: Snowy as Hergé drew him in *Le Petit Vingtième*, 1929 (public domain in the US). Not affiliated with Hergé's estate.
