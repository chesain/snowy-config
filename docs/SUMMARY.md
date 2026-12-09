# snowy-config: summary

Research and design are done, and **Slices 1–8 are built and applied** (2026-12-08), plus 8c (sidebar markers) and tiered model routing (2026-12-09). Slices 9–12 are built (2026-12-09), including the clean-Mac bootstrap test, and wait to be applied. Full inventory: `local/inventory.md` (private, gitignored).

## What you have (2026-12-08)

- **302 items:** 112 yours, 127 third-party and 62 org.
- **Claude Code is the main agent.** It had 141 sessions and 1,160 prompts in 90 days, with 2–9 sessions running at once, usually in one checkout (0 linked worktrees).
- **Codex has been quiet since Nov 6.**
- **herdr 0.9.5** (in Ghostty) is the daily harness. Herdr.app is installed but not a target (D4).
- **Turns are small.** 53% change no files. Changing turns: median 2 files and 82 lines; p90 12–17 files.
- **Three hook chains fire on most events, and two of them are dead.**
  - ccdeck/agent-dag: no consumer since Oct 28, and **~1.2 s per event**.
  - iTerm2 cc-status: iTerm2 isn't running.
  - The herdr hook is the useful one.
- **Skills mostly go unused.** 164 of 184 skills and commands were never invoked in 90 days, and their listing (~12.6k tokens) overflows Claude's budget.

## Keep / cut

| Keep (core or pinned) | Cut (retire) | Work overlay (never published) |
|---|---|---|
| herdr + its hook, herdr-radar, Ghostty/tmux config, caveman, the 6 "native" workflow skills, herdr skill (from `herdr --skill`), Claude/Codex/VS Code base config, ai-design-skill (as its own pinned repo) | ccdeck hooks and data, cc-status hook, 13 unused caveman-family skills (listed in [06](06-roadmap.md), Slice 2; `find-skills` too, on 2026-12-09), both Postman plugins (unused), GitHub plugin, `~/AGENTS.md` + `~/postman` leftovers, broken `testy-cool` herdr plugin, dormant Devin/Windsurf/cagent/Agent Deck state, failing `contextctl` hook, llm-artifact and the read-aloud mod (unused; 2026-12-09) | 2 employer marketplaces, 5 org plugins (and their org-synced copies), org MCP/connectors, work auto-mode rules and env vars, work memories, project color rules in herdr. Managed policy is respected, never copied |

## Recommended stack

- **Agents:** Claude Code + Codex, first class. Pi is deferred (D13).
- **snowy core** ([03](03-architecture.md)): a TypeScript CLI and daemon, one event pipeline fed by Claude `http` hooks and a C hook client for Codex, and an owned-keys generator with a backup journal.
- **Adapters** ([02](02-landscape.md)): herdr TUI (now), plain terminal or tmux (always), the snowy VS Code extension, a Claude mod (later, optional).
- **Credentials:** login stores denied, `.env` masked (D11, [03 §Credentials](03-architecture.md#credentials-what-agents-can-read)).
- **Not adopted:** sync tools (rulesync and others), GitButler, jj, chezmoi/stow, Herdr.app, or any premade agent setup; ideas are borrowed from them ([01](01-portability.md), [02](02-landscape.md)).

## The features

- **A · Session tree** ([04](04-session-tree.md)): repo → worktree → session → fork/subagent, built by the `sessions` consumer and shown as `snowy tree` in a herdr pane (graph view, D23).
- **B · Per-turn review** ([05](05-turn-review.md)): a snapshot at prompt and at stop under `refs/snowy/*`, reviewed turn by turn in a VS Code extension, with a pace guard (D6, D7).
- **C · Workflow commands** ([07](07-workflow-commands.md)): `plan → tasks → execute → review → validate → push`, plus `ask` (`/snowy:*` in Claude, `$snowy:*` in Codex), with per-task model routing and a review gate (D19–D21).

## Decisions (your answers, 2026-12-08)

Answers are in **bold**. Slices 9–12 are built and wait to be applied ([06](06-roadmap.md)).

1. Slice 1 ([roadmap](06-roadmap.md)): remove the dead ccdeck and cc-status hooks, add the credential-store deny rules for Claude, and move the ccdeck leftovers to the Trash. → **Done 2026-12-08** with `snowy install`, including the `.env` masking (D11); `snowy uninstall` undoes it.
2. ccdeck leftovers, including a 43 MB log of raw prompts. → **Delete them.** They go to the macOS Trash, so Finder's "Put Back" can undo it until you empty the Trash.
3. Hook transport and runtime. → **Agreed: Claude's built-in `http` hook to a localhost daemon; for Codex, a small C program run as an ordinary command hook; TypeScript/Node for the rest.** Both are the agents' documented hook mechanisms.
4. Harness. → **Terminal only: the herdr TUI as an adapter, plain terminal or tmux always. Herdr.app is not a target, and stays installed for now.** Pi and Oh My Pi are coding agents, not harnesses (see 13).
5. Daemon start. → **On demand: the first session starts it, the next prompt restarts it if it ever crashes, and it exits after 2 h with no sessions.** No launchd service. **A crash alerts you** (notification plus a line in the agent) and offers a retry; it never blocks work.
6. Turn snapshots. → **Hidden refs under `refs/snowy/*` in each repo, kept 30 days (7 after review). Each turn record keeps the first 80 characters of the prompt, on this machine only.** Plain-terms explainer in [05](05-turn-review.md).
7. Pace guard and VS Code. → **Notice and warn on; the gate off. VS Code opens when needed, on by default:** as soon as a turn changes files and no window has the repo. A window you close isn't reopened during that agent session.
8. Parallel sessions in one checkout. → **Allow them.** Overlapping turns are marked "mixed" and attributed file by file. A worktree per task is suggested, never forced: `snowy new <task>` (or the tree's `n`) makes one in a step.
9. Instruction cleanup. → **Agreed.** Delete `~/AGENTS.md` and `~/postman` (Postman bootstrap leftovers that the Postman plugin already covers). Reword the herdr rule in `~/.claude/CLAUDE.md`: visible helper panes for long, independent parts; ordinary subagents for quick lookups.
10. Skill and plugin pruning. → **Done 2026-12-08 (Slice 2): the 13 unused caveman-family skills and both Postman plugins (the duplicate, then the unused official one) are gone; `find-skills` followed on 2026-12-09. Kept: caveman, herdr and the 6 workflow skills; `llm-artifact` followed on 2026-12-09 (unused), and the read-aloud mod is disabled.** Attribution: **commit trailers stay; PR descriptions, comments and other descriptions get none** (`attribution.pr: ""` plus a CLAUDE.md block). The skill listing went from ~12.9k to ~8.5k tokens. The largest remaining sources are your claude.ai synced skills (~3.4k) and the org plugins (~1.8k). The synced skills are the last cut the < 6k target needs, and you'll look at them later; `skillOverrides: "name-only"` is the other option for them (it doesn't apply to plugin skills).
11. Codex and `.env`. → **Masked `.env` in both agents** ([03 §Credentials](03-architecture.md#credentials-what-agents-can-read)): `snowy env` shows every key with secret values masked, `snowy env --reveal KEY` asks you first in Claude and is refused in Codex (run it in your own shell), and programs still read the real file. For Codex, a `snowy` permission profile denies only files no command needs (the agents' auth files and overlay-listed paths). Trust only named repos; trust entries whose folder is gone are dropped too. A `codexp` command for the personal Codex home, and snowy's hooks run in both Codex homes.
12. Work overlay contents. → **Agreed: everything employer-specific. Of each org plugin, the marketplace copy that your repos reference stays; the org-synced duplicate goes.**
13. A third agent (Pi). → **Defer.** Pi is a coding agent like Claude Code and Codex, not a terminal harness. Revisit it for cheap or local second opinions. Not Oh My Pi.
14. FrontMan (dormant). → **Leave it archived as is. Handoff notes are not included in snowy:** you continue work with `/resume`, and their value was never shown.
15. Third-party skills. → **Copy the few you keep into snowy, pinned in `snowy.lock` with source commit and license. Drop Vercel's `skills` CLI:** it can't pin versions, sends telemetry by default, and manages the same folders as snowy.
16. Trials. → **None needed.** The optional checks are dropped or folded into later slices ([06](06-roadmap.md)).
17. Repository visibility. → **Keep `chesain/snowy-config` public.** `local/` (inventory, evidence, briefs, later the work overlay) is gitignored and never committed.

**Round 2 (your answers, 2026-12-08):**

18. Name. → **snowy-config**; the GitHub repo is renamed and old links redirect. The tool, daemon and plugin are `snowy`.
19. Workflow commands. → **`/snowy:plan · tasks · execute · review · validate · push · ask`**, all typed as `/snowy:<command>` in Claude (including `ask`) and `$snowy:<command>` in Codex. Designed in [07](07-workflow-commands.md), **built and applied in Slice 3 (2026-12-08)**.
20. Plans. → **Hidden:** `.snowy/plans/`, excluded from git locally.
21. `:push`. → **Commits, pushes, and opens or updates the PR. It never merges or closes one.**
22. GitHub plugin. → **Disabled (Slice 2, 2026-12-08);** `gh` covers GitHub.
23. Session view. → **The graph view** in [04](04-session-tree.md), modelled on VS Code's Source Control Graph.

**Round 3 (your answer, 2026-12-08):**

24. Slices 3–8. → **Build them now.** Built and applied 2026-12-08 ([06](06-roadmap.md)). One limit: herdr 0.9.5 ignores snowy's state on panes whose identity herdr's own hook reported (every live pane), so "needs you" notifications carry Slice 7.
