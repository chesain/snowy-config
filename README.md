# snowy-config

```text
                              /\
                             /  \__
     __                   .-'      `-.__________
    (  )                 /     o                `-._
    |  |                |                          (@)
    |  |                |                  _____.--'
    |  |               /          ___.---''
    |  \______________/          /
   /                            /
  /                            |
 |                             \
(                               )
(                              /
 \         \  ________        /
  \        |  |       |   |   |
   |      /   |       |   |   |
   |     |    |       |   |   |
   |     \    \       |   |   \
   |_____\_)__\_)     |___|___\_)
```

A personal, standard setup for AI-assisted coding with **Claude Code** and **Codex CLI**. Instructions, skills, subagents, hooks, MCP servers and permissions are defined once here and installed into each agent in its own format. Every change is backed up first and undone with one command.

| | Status |
|---|---|
| Dead-hook cleanup, credential deny rules, masked `.env`, skill and plugin pruning, backups and one-command undo | ✅ works today |
| `/snowy:*` workflow commands | ⏭️ next ([Slice 3](docs/06-roadmap.md)) |
| Per-turn review in VS Code, session graph, one event pipeline | 📐 designed |

## Workflow commands

`plan → tasks → execute → review → validate → push`. Each command also works on its own, and `ask` works at any time.

| Command | Does |
|---|---|
| `/snowy:plan` | Interviews you, writes `PLAN.md`, and has it reviewed |
| `/snowy:tasks` | Splits the plan into test-first tasks, each with a model and effort sized to its difficulty |
| `/snowy:execute` | Runs an implementer and a reviewer per task, RED before GREEN, in waves |
| `/snowy:review` | Checks dependencies against CISA's exploited-vulnerability list, scans for secrets, then has the *other* agent review; blocks on high or critical findings |
| `/snowy:validate` | Walks through each done criterion with you and records pass or fail |
| `/snowy:push` | Commits, pushes and opens the PR |
| `/snowy:ask` | Answers a side question without adding it to the session |

In Codex, type `$snowy:plan` instead of `/snowy:plan`, and use `/side` for side questions.

## Setup

Needs macOS, git, Node ≥ 22.18, and Claude Code, Codex, or both.

```sh
git clone https://github.com/chesain/snowy-config.git && cd snowy-config
bin/snowy doctor               # read-only health check
bin/snowy install --dry-run    # preview every change
bin/snowy install              # apply; each file is backed up first
bin/snowy uninstall            # undo everything
```

## Docs

[Summary and decisions](docs/SUMMARY.md) · [Portability](docs/01-portability.md) · [Landscape](docs/02-landscape.md) · [Architecture](docs/03-architecture.md) · [Session tree](docs/04-session-tree.md) · [Turn review](docs/05-turn-review.md) · [Roadmap](docs/06-roadmap.md) · [Workflow commands](docs/07-workflow-commands.md)
