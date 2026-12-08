# Milou: summary

Research and design are done; nothing outside this repo has been changed. Full inventory: `local/inventory.md` (private, gitignored).

## What you have (2026-12-08)

- **302 items:** 112 yours, 127 third-party and 62 org.
- **Claude Code is the main agent.** It had 141 sessions and 1,160 prompts in 90 days, with 2–9 sessions running at once, usually in one checkout (0 linked worktrees).
- **Codex has been quiet since Nov 6.**
- **herdr 0.9.5** (in Ghostty) is the daily harness. Herdr.app also runs.
- **Turns are small.** 53% change no files. Changing turns: median 2 files and 82 lines; p90 12–17 files.
- **Three hook chains fire on most events, and two of them are dead.**
  - ccdeck/agent-dag: no consumer since Oct 28, and **~1.2 s per event**.
  - iTerm2 cc-status: iTerm2 isn't running.
  - The herdr hook is the useful one.
- **Skills mostly go unused.** 164 of 184 skills and commands were never invoked in 90 days, and their listing (~12.6k tokens) overflows Claude's budget.

## Keep / cut

| Keep (core or pinned) | Cut (retire) | Work overlay (never published) |
|---|---|---|
| herdr + its hook, herdr-radar, Ghostty/tmux config, read-aloud mod, llm-artifact, caveman, the 6 "native" workflow skills, herdr skill (from `herdr --skill`), Claude/Codex/VS Code base config, ai-design-skill (as its own pinned repo) | ccdeck hooks and data, cc-status hook, Caveman Cloud skills ×6 + cavecrew + caveman-explore/help/stats/learn, find-skills, duplicate Postman plugin, `~/AGENTS.md` + `~/postman` leftovers, broken `testy-cool` herdr plugin, dormant Devin/Windsurf/cagent/Agent Deck state, failing `contextctl` hook | 2 employer marketplaces, 5 org plugins (and their org-synced copies), org MCP/connectors, work auto-mode rules and env vars, work memories, project color rules in herdr. Managed policy is respected, never copied |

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
  - Herdr.app and Claude mods (later)
- **Not adopted:** sync tools (rulesync and others), GitButler, jj, chezmoi/stow, or any premade agent setup. Ideas are borrowed from them. ([01](01-portability.md), [02](02-landscape.md), [03](03-architecture.md))

## The two features

- **A · Session tree** ([04](04-session-tree.md)): repo → worktree → session → fork/subagent.
  - Built from hook events by Milou's `sessions` consumer.
  - Forks (`⑂`, dotted connector, bright) and subagents (`↳`, solid connector, dim) are told apart by glyph, connector and color.
  - Shown as `milou tree` in a narrow herdr pane, with glyph tokens on herdr's native rows. VS Code and Herdr.app views come later.
- **B · Per-turn review** ([05](05-turn-review.md)): snapshots at prompt and at stop.
  - Each snapshot uses a temporary index plus `write-tree` under `refs/milou/*`; your index, branch and stash are never touched. The snapshot diff is the truth, and tool events say who changed what.
  - A VS Code extension, per window, shows the Turns tree, the multi-file diff and the reviewed flag.
  - Pace guard: notice at 8 files / 400 lines, warn at 15 / 1,000, optional gate at 25 / 2,500.

## Decisions for you (recommended default in **bold**)

1. **Approve Slice 1 ([roadmap](06-roadmap.md)):** remove the dead ccdeck and cc-status hooks, and add credential deny-read rules. → **Yes.**
2. ccdeck leftovers, including a 43 MB event log with raw prompts. → **Delete them.** It's your call, because the files sit outside Milou.
3. Hook transport and runtime. → **Claude `http` hook to a localhost daemon; a C client for Codex; TypeScript/Node for the rest.**
4. Harness. → **Keep the herdr TUI as an adapter. Re-evaluate Herdr.app in Q1 2027.**
5. Daemon start. → **On demand, from SessionStart or the Codex client.** No launchd agent.
6. Turn snapshot storage. → **`refs/milou/*` in each repo, pruned after 30 days. Prompt summaries capped at 80 characters, local only.**
7. Pace guard and VS Code. → **Notice and warn on; the gate off.** When no VS Code window has the repo, **auto-open one at most once every 10 min.**
8. Parallel sessions in one checkout. → **Accept "mixed" turns, and nudge toward `milou new` (a worktree per task).** Don't force it.
9. Instruction cleanup. → **Delete `~/AGENTS.md` and `~/postman` (Postman bootstrap leftovers). Change the herdr rule in `~/.claude/CLAUDE.md` to "only when I ask for visible helpers". Repos with both files use `@AGENTS.md`.**
10. Skill and plugin pruning (Slice 2 list). → **Yes. Keep caveman plus the 6 native workflow skills.**
11. Codex. → **Adopt a permission profile with credential deny-read** (no `sandbox_mode` is set today, so nothing conflicts). **Narrow trust from `~` and `~/code` to explicit repos. Add a `codexp` wrapper for the personal Codex home.**
12. Work overlay contents. → **Everything employer-specific, as listed in "Keep / cut". Keep one copy of each org plugin; which copy is your call.**
13. A third agent (Pi). → **Defer.** Optional trial later as a cheap or local second opinion.
14. FrontMan (dormant). → **Archive it.** Fold its handoff and continuity ideas into Milou (addition #9).
15. Third-party skills. → **Vendor the few you keep and pin them in `milou.lock`.** Drop Vercel's `skills` CLI.
16. Trials. → **Approve the read-only ones now** (`npx skills check -g`, `claude import codex --dry-run`). The agents-tree trial and `plugin eval` come later.
17. Repository visibility. → **Keep `chesain/Milou` public.** Core stays generic. `local/` (inventory, overlay, briefs) is never committed.
