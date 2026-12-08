# Milou: summary

Research and design are done; nothing outside this repo has been changed. Full inventory: `local/inventory.md` (private, gitignored).

## What you have (2026-12-08)

- **302 items:** 112 yours, 127 third-party and 62 org.
- **Claude Code is the main agent.** It had 141 sessions and 1,160 prompts in 90 days, with 2–9 sessions running at once, usually in one checkout (0 linked worktrees).
- **Codex has been quiet since Nov 6.**
- **herdr 0.9.5** (in Ghostty) is the daily harness. Herdr.app is installed too, but Milou won't target it (D4).
- **Turns are small.** 53% change no files. Changing turns: median 2 files and 82 lines; p90 12–17 files.
- **Three hook chains fire on most events, and two of them are dead.**
  - ccdeck/agent-dag: no consumer since Oct 28, and **~1.2 s per event**.
  - iTerm2 cc-status: iTerm2 isn't running.
  - The herdr hook is the useful one.
- **Skills mostly go unused.** 164 of 184 skills and commands were never invoked in 90 days, and their listing (~12.6k tokens) overflows Claude's budget.

## Keep / cut

| Keep (core or pinned) | Cut (retire) | Work overlay (never published) |
|---|---|---|
| herdr + its hook, herdr-radar, Ghostty/tmux config, read-aloud mod, llm-artifact, caveman, the 6 "native" workflow skills, herdr skill (from `herdr --skill`), Claude/Codex/VS Code base config, ai-design-skill (as its own pinned repo) | ccdeck hooks and data, cc-status hook, 13 unused caveman-family skills and find-skills (listed in [06](06-roadmap.md), Slice 2), duplicate Postman plugin, `~/AGENTS.md` + `~/postman` leftovers, broken `testy-cool` herdr plugin, dormant Devin/Windsurf/cagent/Agent Deck state, failing `contextctl` hook | 2 employer marketplaces, 5 org plugins (and their org-synced copies), org MCP/connectors, work auto-mode rules and env vars, work memories, project color rules in herdr. Managed policy is respected, never copied |

## Recommended stack

- **Agents:** Claude Code + Codex, first class. Pi is deferred (D13).
- **Milou core:**
  - a TypeScript CLI and daemon
  - a C hook client for Codex
  - Claude `http` hooks, so no process spawn per event
  - one event pipeline
  - an owned-keys generator with a backup journal
- **Adapters:**
  - herdr TUI (now)
  - plain terminal or tmux (always)
  - the Milou VS Code extension
  - a Claude mod (later, optional)
- **Credentials:** personal login stores (SSH keys, tokens) are denied; project secrets such as `.env`, keys and values, stay readable to both agents ([03 §Credentials](03-architecture.md#credentials-what-agents-can-read)).
- **Not adopted:** sync tools (rulesync and others), GitButler, jj, chezmoi/stow, Herdr.app, or any premade agent setup. Ideas are borrowed from them. ([01](01-portability.md), [02](02-landscape.md), [03](03-architecture.md))

## The two features

- **A · Session tree** ([04](04-session-tree.md)): repo → worktree → session → fork/subagent.
  - Built from hook events by Milou's `sessions` consumer.
  - Forks (`⑂`, dotted connector, bright) and subagents (`↳`, solid connector, dim) are told apart by glyph, connector and color.
  - Shown as `milou tree` in a narrow herdr pane, with glyph tokens on herdr's native rows. A VS Code view comes later.
- **B · Per-turn review** ([05](05-turn-review.md)): snapshots at prompt and at stop.
  - Each snapshot uses a temporary index plus `write-tree` under `refs/milou/*`; your index, branch and stash are never touched. The snapshot diff is the truth, and tool events say who changed what.
  - A VS Code extension, per window, shows the Turns tree, the multi-file diff and the reviewed flag. VS Code opens when a turn changed files and no window has the repo.
  - Pace guard: notice at 8 files / 400 lines, warn at 15 / 1,000, optional gate at 25 / 2,500.

## Decisions (your answers, 2026-12-08)

Answers are in **bold**. Nothing outside this repo changes until you give the go for Slice 1.

1. Slice 1 ([roadmap](06-roadmap.md)): remove the dead ccdeck and cc-status hooks, add the credential-store deny rules for Claude, and move the ccdeck leftovers to the Trash. → **Agreed. Starts on your go.**
2. ccdeck leftovers, including a 43 MB log of raw prompts. → **Delete them.** They go to the macOS Trash, so Finder's "Put Back" can undo it until you empty the Trash.
3. Hook transport and runtime. → **Agreed: Claude's built-in `http` hook to a localhost daemon; for Codex, a small C program run as an ordinary command hook; TypeScript/Node for the rest.** Both are the agents' documented hook mechanisms.
4. Harness. → **Terminal only: the herdr TUI as an adapter, plain terminal or tmux always. Herdr.app is not a target.** Pi and Oh My Pi are coding agents, not harnesses (see 13).
5. Daemon start. → **On demand: the first session starts it, the next prompt restarts it if it ever crashes, and it exits after 2 h with no sessions.** No launchd service.
6. Turn snapshots. → **Hidden refs under `refs/milou/*` in each repo, kept 30 days (7 after review). Each turn record keeps the first 80 characters of the prompt, on this machine only.** Plain-terms explainer in [05](05-turn-review.md).
7. Pace guard and VS Code. → **Notice and warn on; the gate off. VS Code opens when needed:** as soon as a turn changes files and no window has the repo. A window you close isn't reopened during that agent session.
8. Parallel sessions in one checkout. → **Allow them.** Overlapping turns are marked "mixed" and attributed file by file. `milou new <task>` (a worktree per task) is suggested, never forced.
9. Instruction cleanup. → **Agreed.** Delete `~/AGENTS.md` and `~/postman` (Postman bootstrap leftovers that the Postman plugin already covers). Reword the herdr rule in `~/.claude/CLAUDE.md`: visible helper panes for long, independent parts; ordinary subagents for quick lookups.
10. Skill and plugin pruning. → **Agreed. Remove 14 unused skills (list in [06](06-roadmap.md), Slice 2) and the duplicate Postman plugin. Keep caveman, herdr, llm-artifact and the 6 workflow skills.** "No attribution in commits" moves into Claude's `attribution` setting.
11. Codex. → **Agreed, with project secrets readable.** A `milou` permission profile denies only files no command needs (the agents' auth files and paths listed in the overlay). Project `.env` files, keys and values, stay readable. Trust only named repos. A `codexp` command for the personal Codex home.
12. Work overlay contents. → **Agreed: everything employer-specific. Of each org plugin, the marketplace copy that your repos reference stays; the org-synced duplicate goes.**
13. A third agent (Pi). → **Defer.** Pi is a coding agent like Claude Code and Codex, not a terminal harness. Revisit it for cheap or local second opinions. Not Oh My Pi.
14. FrontMan (dormant). → **Leave it archived as is. Don't port the handoff notes:** you continue work with `/resume`, and their value was never shown.
15. Third-party skills. → **Copy the few you keep into Milou, pinned in `milou.lock` with source commit and license. Drop Vercel's `skills` CLI:** it can't pin versions, sends telemetry by default, and manages the same folders as Milou.
16. Trials. → **None needed.** The optional checks are dropped or folded into later slices ([06](06-roadmap.md)).
17. Repository visibility. → **Keep `chesain/Milou` public.** `local/` (inventory, evidence, briefs, later the work overlay) is gitignored and never committed.
