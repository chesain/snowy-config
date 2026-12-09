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
| "Needs you" notifications, session graph in herdr, sidebar markers ⑂ ⋯ ● (Slices 7–8c; herdr 0.9.5 limits state reporting) | ✅ works today |
| One source of truth: `snowy sync` generates both agents' instructions and skill links from `content/`, third-party skills pinned in `snowy.lock` (Slice 9) | ✅ works today |
| Work overlay: employer-specific settings in a private `local/overlay/`, owned by `snowy sync` with an empty diff, secrets kept in place (Slice 10) | ✅ works today |
| Codex parity: the `snowy` permission profile, masked `.env`, named-repo trust and `codexp` for a personal Codex home (Slice 11) | ✅ works today |
| `snowy stats`, a second opinion on one turn, skill trigger tests, `snowy new`, the Claude "this turn" pane (Slice 12) | ✅ works today |
| `snowy install` on a clean Mac ([Slice 12](docs/06-roadmap.md)) | ⏭️ next |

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

Needs macOS, git, Node ≥ 22.18, and Claude Code, Codex, or both. The VS Code extension also needs npm and `code`.

```sh
git clone https://github.com/chesain/snowy-config.git && cd snowy-config
npm --prefix vscode ci && npm --prefix vscode run package   # build the VS Code extension (.vsix)
bin/snowy doctor               # read-only health check
bin/snowy install --dry-run    # preview every change
bin/snowy install              # apply; each file is backed up first
bin/snowy sync                 # re-apply content/ after you edit it (bin/snowy update pulls, then syncs)
bin/snowy uninstall            # undo everything
```

Then, once:
- In Codex, open `/hooks` and trust snowy's hooks.
- In Claude, run `/reload-plugins` (or start a new session) so `/snowy:*` appears.

Without the `.vsix`, `install` skips the extension; build it later and run `bin/snowy switch vscode on`. `bin/snowy --help` lists every command.

## Docs

[Summary and decisions](docs/SUMMARY.md) · [Portability](docs/01-portability.md) · [Landscape](docs/02-landscape.md) · [Architecture](docs/03-architecture.md) · [Session tree](docs/04-session-tree.md) · [Turn review](docs/05-turn-review.md) · [Roadmap](docs/06-roadmap.md) · [Workflow commands](docs/07-workflow-commands.md)

[^1]: Snowy as Hergé drew him in *Le Petit Vingtième*, 1929 (public domain in the US). Not affiliated with Hergé's estate.
