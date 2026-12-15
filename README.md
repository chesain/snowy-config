# snowy-config

<div align="center">

<img src="assets/snowy-1929.png" alt="Snowy, sitting, as Hergé drew him in 1929" width="180">[^1]

</div>

A personal, standard setup for AI-assisted coding with **Claude Code** and **Codex CLI**. Instructions, skills, subagents, hooks and permissions are defined once here and installed into each agent in its own format. Every change is backed up first and undone with one command.

## Install

On a new Mac, three steps: what `npx` can't do for you, the install itself, then a few one-time steps inside the apps.

**1. Before you start** (`npx` can't do these):
- **Apple's Command Line Tools:** `xcode-select --install`. They bring git, and `cc` for the faster hook client.
- **Node.js 22.18 or newer**, from nodejs.org or `brew install node`.
- **Claude Code, Codex, or both**, installed and signed in. Run Codex once, because snowy sets Codex up only where `~/.codex` exists. For a second, personal Codex account, also create its home: `mkdir ~/.codex-personal`.
- **Work machine:** the work overlay (`local/overlay/`) is private and never in git. Clone first with `npx github:chesain/snowy-config --no-install`, copy your `local/overlay/` from your old machine into `~/snowy-config/local/`, then run step 2.
- **Optional:** VS Code in `/Applications` for turn review (the install builds and adds snowy's extension), and herdr with herdr-radar for the session tree.
- **Optional, for `/snowy:review`:** gitleaks for a fuller secret scan (`brew install gitleaks`), and opengrep for code analysis (`brew install cosign`, then `curl -fsSL https://raw.githubusercontent.com/opengrep/opengrep/main/install.sh | bash -s -- --verify-signatures`, which checks the download's signature).

**2. Install:**

```sh
npx github:chesain/snowy-config --dry-run   # what it would clone and install
npx github:chesain/snowy-config             # clone into ~/snowy-config (or update it), then install
```

The repo has to stay where it is, because your skills, the plugins and `~/.local/bin/snowy` link into it. `npx` clones it into `~/snowy-config` (`--dir <folder>` for another place; an existing install is found and updated with `git pull --ff-only`), then runs `bin/snowy install`. Nothing is published to npm. `--no-install` only clones or updates.

**3. Then, once:**
- Open a new terminal, so `snowy` and `codexp` are on PATH. (With a shell other than zsh, put `~/.local/bin` on PATH yourself.)
- In Codex, open `/hooks` and trust snowy's `snowy-hook` entries. Leave hooks you don't recognize untrusted: a hook whose program isn't installed fails on every event ("hook exited with code 127"). With a personal Codex home, run `codexp`, sign in with that account, and trust snowy's hooks there too.
- In Claude, run `/reload-plugins` (or start a new session) so `/snowy:*` appears. In Codex the commands are `$snowy:plan` and so on.
- In VS Code, reload any open windows (⇧⌘P → "Developer: Reload Window") so the Snowy Turns extension starts. If you install VS Code later, run `snowy switch vscode on`.
- With herdr: the Claude and Codex logos in its sidebar need the font herdr-radar installs. Ghostty finds it on its own. In iTerm2 and other terminals, set the profile's font to **JetBrains Mono Herdr**, or the logos show as empty boxes (`snowy doctor` checks iTerm2's default profile).
- Last, run `snowy doctor`: it lists anything still missing.

If you add Codex, a personal Codex home or herdr later, run `snowy install` again; it changes only what is new.

**Already installed?** `snowy update` pulls the latest and re-applies your rules, skills and plugin. Then run `snowy install` for the rest (the Codex profile, hooks, settings); note that it also turns back on any piece you switched off. If you installed before 2026-12-12, that version also blocked reading `.env` and credential files. To match the new defaults, run `snowy switch cred-deny off`, `snowy switch codex-env off` and `snowy switch env-mask off`, then `~/snowy-config/bin/snowy install` (it puts the `snowy` link back).

## What it sets up

| Where | What |
|---|---|
| `~/.claude/CLAUDE.md`, every Codex home's `AGENTS.md` | Your global rules from `claude/CLAUDE.md`, as the whole file (work homes also get the overlay's work-only rules) |
| `~/.claude/settings.json` | The snowy plugin, snowy's hooks, plugins you don't use turned off, no AI attribution in PRs |
| `~/.codex/config.toml` | The `snowy` permission profile (the workspace sandbox with the internet on), the snowy plugin, trust for named repos only, status line and notifications |
| `~/.codex/hooks.json`, `agents/` | snowy's hooks and the worker agents |
| `~/.agents/skills/`, `~/.claude/skills/` | Links to the skills in this repo |
| `~/.local/bin/` | `snowy`, the `snowy-hook` client, and `codexp` (Codex with a personal home); a line at the end of `~/.zshrc` puts this folder on PATH when it isn't there yet |
| herdr | Each session's state, "needs you" notifications, and the session tree in the Agents list |
| VS Code | The Snowy Turns extension, to review what each agent turn changed |

Work-only settings live in a private `local/overlay/` that never leaves your machine; `snowy sync` adds them on top.

Neither agent is stricter than its defaults about reading files: blocking reads of `.env` files and credential stores (`~/.ssh`, tokens) is opt-in, with `snowy switch cred-deny on` and `snowy switch env-mask on` for Claude and `snowy switch codex-env on` for Codex.

## Use it

The workflow commands, in order: `plan → tasks → execute → review → validate → push`. Each also works on its own.

| Command | Does |
|---|---|
| `/snowy:plan` | Interviews you, has a read-only planner design the change, saves `PLAN.md` and gets a separate plan review |
| `/snowy:tasks` | Has the planner turn the approved design into self-contained, test-first tasks with a worker model and effort |
| `/snowy:execute` | Runs an implementer and a reviewer per task, RED before GREEN, in waves |
| `/snowy:review` | Checks dependencies against CISA's exploited-vulnerability list, scans for secrets and risky code (opengrep), then has the *other* agent review; blocks on high or critical findings |
| `/snowy:validate` | Walks through each done criterion with you and records pass or fail |
| `/snowy:push` | Commits, pushes and opens the PR |
| `/snowy:ask` | Answers a side question in a pane; the answer stays out of the session (between turns; mid-turn use `/btw`) |
| `/snowy:turn` | Shows this turn's files and its Changed / Why / Check lines in a pane beside the chat |

In Codex, type `$snowy:plan` instead of `/snowy:plan`, and use `/side` for side questions.

**Model allocation** — `snowy route plan` shows the planning models. `snowy route` shows only workers. Snowy keeps your session model unchanged and sets the model and effort on each agent it starts.

| Work | Claude Code | Codex |
|---|---|---|
| Design, plan review and task breakdown | Fable at `max`, falling back to Opus at `max` | Newest listed Astra at `max` |
| Lookups and mechanical changes | Haiku | Newest listed Sol |
| Implementation and code review | Sonnet, or Haiku for easy tasks | Newest listed Sol |

Retries stay on the [five worker levels](docs/07-workflow-commands.md#routing). If a worker needs a design decision or still fails at the top level, the planner gets the evidence to clarify or split the task. To apply changes from this checkout, preview `bin/snowy sync --dry-run`, run `bin/snowy sync` and start fresh sessions.

From the shell:

| Command | Does |
|---|---|
| `snowy update` | Pull the latest snowy-config, then re-apply your rules, skills and plugin (`snowy install` applies the rest) |
| `snowy sync` | Re-apply your rules, skills and plugin after you edit them |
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
