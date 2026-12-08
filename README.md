<p align="center">
  <img src="assets/snowy-hero.svg" alt="snowy-config: an original white fox terrier mascot beside the project name and its workflow commands" width="100%">
</p>

**snowy-config** is a personal, standard setup for AI-assisted coding with **Claude Code** and **Codex CLI**. Instructions, skills, subagents, hooks, MCP servers and permissions are defined once here and installed into each agent in its own format. Every change is backed up first and undone with one command.

| | Status |
|---|---|
| Dead-hook cleanup, credential deny rules, masked `.env`, backups and one-command undo | ✅ works today |
| `/snowy:*` workflow commands | ⏭️ next ([Slice 3](docs/06-roadmap.md)) |
| Per-turn review in VS Code, session graph, one event pipeline | 📐 designed |

## The workflow

<p align="center">
  <img src="assets/workflow.svg" alt="The workflow: plan, tasks, execute, review, validate, push; failed criteria loop back to execute" width="100%">
</p>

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

## The session graph

<p align="center">
  <img src="assets/graph-view.svg" alt="snowy tree: each agent session is a lane, each turn a node; a fork branches off turn 5 and subagents hang off turn 7" width="80%">
</p>

Every agent session in a project is a lane, and every turn is a node you can open as a diff. Forks branch off like git branches, and subagents hang off the turn that ran them. See [docs/04](docs/04-session-tree.md).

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

## The name

Named after Snowy, Milou in the original French: Tintin's loyal white fox terrier, and this repo's first name. The mascot is an original drawing, not Hergé's; Snowy and Tintin belong to their rights holders.
