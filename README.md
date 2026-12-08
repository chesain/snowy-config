# snowy-config

snowy-config is a personal, standard setup for AI-assisted development. **Claude Code** and **Codex CLI** are both first-class agents. Everything is defined once here and installed into each agent in its native format:
- instructions, skills and subagents
- hooks, MCP servers and permissions
- status line and notifications

It works in a plain terminal. Harnesses such as herdr, tmux and iTerm2, and the VS Code extension, are optional adapters. Install, update, doctor and uninstall will each be one command, and every change is backed up first.

> **Status: design phase.** This repo holds research and design only. Nothing has been installed, and no files outside this repo have been changed. The decisions and answers are in [docs/SUMMARY.md](docs/SUMMARY.md); building starts with Slice 1 of the [roadmap](docs/06-roadmap.md).

## Read in this order

| Doc | What |
|---|---|
| [docs/SUMMARY.md](docs/SUMMARY.md) | One page: what exists, keep/cut, recommended stack, **decisions to make** |
| [docs/01-portability.md](docs/01-portability.md) | Claude Code ↔ Codex mapping for every primitive, with citations; why snowy uses a thin generator |
| [docs/02-landscape.md](docs/02-landscape.md) | Tools sorted into layers and scored; what we adopt (tool, pattern or idea) |
| [docs/03-architecture.md](docs/03-architecture.md) | Layers, repo layout, `snowy` commands, the single event pipeline, latency budget, migration, testing, ranked additions |
| [docs/04-session-tree.md](docs/04-session-tree.md) | Feature A: the session tree (repo → worktree → session → fork/subagent) |
| [docs/05-turn-review.md](docs/05-turn-review.md) | Feature B: review in VS Code what each agent turn changed, plus the pace guard |
| [docs/06-roadmap.md](docs/06-roadmap.md) | Thin, reversible slices; slice 1 takes under a day |

## Where things live

| Path | Contents | Published |
|---|---|---|
| `docs/` | Design and research | yes |
| `content/`, `src/`, `shim/`, `adapters/`, `vscode/`, `tui/`, `test/` (planned) | Canonical content, CLI and daemon, Codex hook client, surface adapters, tests | yes |
| `local/` | Machine-specific data: inventory (`inventory.json`, `inventory.md`), raw evidence, helper briefs, and the **work overlay** (anything employer-specific) | **no** (gitignored) |
| `~/.config/snowy`, `~/.local/share/snowy`, `~/.local/state/snowy` (planned) | Config, journal and backups, runtime state (XDG) | — |

## Principles

1. One source of truth; each agent receives its native format.
2. Harness-independent core. Hooks fail open and stay fast (p95 under 50 ms, and no Node process per event).
3. snowy edits only the keys it owns, never whole files, and every change is backed up and journaled.
4. Org policy is read, respected and never worked around. Work-specific content stays in `local/`.
5. Defaults come from measured usage, not generic best practice.
