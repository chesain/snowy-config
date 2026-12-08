# 04 · Feature A: session tree sidebar

## Conclusions

- **Build it, small.** Milou's daemon already receives every hook event, so the tree is mostly a view over the `sessions` consumer ([03](03-architecture.md)). Three existing tools contribute parts:
  - **agents-tree**: its provider-neutral JSON tree schema, which we pin or fork
  - **AgentHUD**: its NDJSON lifecycle event contract
  - **claude-code-log**: its fork detection
  - **pando** is the reference user experience; it is the only workspace that already nests project → worktree → session → subagent.
- **herdr's sidebar can't nest.** Rows are panes, subagents aren't panes, and plugin v1 has no native UI. Upstream closed the request as not planned (#3153, #5948). So the full tree runs as **`milou tree` in a narrow herdr pane**, and herdr's native rows get glyph and count tokens (the herdr-radar technique).
- **Telling forks from subagents is mostly a data problem.**
  - Codex records `forked_from_id` and `parent_thread_id`.
  - Claude hooks give `agent_id` and `agent_type` for subagents, but **no parent id for a session fork**.
  - So Milou records lineage itself when it launches a fork, and otherwise reads Claude's undocumented `forkedFrom` transcript field as a best-effort fallback.
- **Shaped by the usage numbers:**
  - 2–9 live sessions at once, usually in one checkout, so the "needs me" state and the filter matter most.
  - Subagents are common (26 of 70 sessions); forks are rare.
  - The worktree level usually collapses into `main`.

## Data model

```
Repo        { key, name, root, common_git_dir }
 └ Branch   { name, worktree_path?, is_main, ahead, behind, dirty, head }              # git worktree list --porcelain
    └ Session { agent: claude|codex|pi, id, title, status, model, cwd, started, turns, unreviewed,
                terminal: { herdr_pane?, tmux_pane?, tty? }, background: bool }
       ├ Fork     { session…, forked_from: { session, turn|message } }                   # peer conversation, talkable
       └ Subagent { id, type, status, parent_session, parent_turn, transcript? }          # worker owned by its parent
```

`status` is one of:
- `working`: between `turn.start` and `turn.end`, or tools still running
- `needs_input`: a permission or idle-prompt notification, or Codex PermissionRequest
- `done`: the turn ended and nobody has seen it yet
- `idle`
- `error`
- `ended`

Subagents are `running` or `done`. A parent shows its most urgent child's status and a "2 running" rollup.

## Data sources

| Level | Primary (live, stable) | Backfill and enrichment |
|---|---|---|
| Repo, branch, worktree | `cwd` from every event, then `git rev-parse --show-toplevel --git-common-dir` | `git worktree list --porcelain`; ahead/behind and dirty count with `GIT_OPTIONAL_LOCKS=0`, cached and refreshed on `turn.end` or every 30 s at most; herdr `worktree.list` |
| Session | `session.start`/`end` and `turn.*` hook events (both agents) | `claude agents --json` (keys `id, cwd, kind, startedAt, sessionId, name, state`); Codex `session_index.jsonl` (`thread_name`) and rollout `session_meta` |
| Terminal binding | Milou's SessionStart **command** hook (it also starts the daemon) sends `HERDR_PANE_ID`, `TMUX_PANE` and the tty | herdr `agent list` → `agent_session.value` = Claude session id → pane |
| Fork | Codex: `session_meta.forked_from_id`. Claude: a fork Milou launched (`milou fork`, or `f` in the TUI) is recorded at spawn | Claude `SessionStart source=fork` plus transcript `forkedFrom{sessionId, messageUuid}` (undocumented, version-gated, best effort) |
| Subagent | Claude `SubagentStart`/`SubagentStop` (`agent_id`, `agent_type`, `agent_transcript_path`); Codex Subagent* (`session_id` = parent) | Claude `<session>/subagents/agent-*.meta.json` (`agentType`, `spawnDepth`, `isFork`); Codex `source.subagent.thread_spawn{parent_thread_id, depth, agent_role}` |
| Unreviewed turns | Milou turn records ([05](05-turn-review.md)) | — |

## Mockup (TUI, 44 columns, as in a herdr side pane)

```
Milou · 6 sessions · 1 needs you      [!] [/]
FrontMan                     main ↓2 ●1
├─⎇ feat/turn-review [wt] ↑3 ●3
│  ├─◆ claude  wire Stop hook
│  │    ● working · t7 · 2 unreviewed
│  │  ├┄⑂ fork  try sqlite      ○ idle t2
│  │  └─↳ Explore               ✓ done
│  └─◇ codex  second-opinion review
│       ▲ NEEDS YOU · t1
└─⎇ fix/statusline
   └─◆ claude                   ✓ done t4
```

| Element | Glyph | Connector | Color (fallback without color) |
|---|---|---|---|
| Repo | bold name | none | default, bold |
| Branch / worktree | `⎇`, plus `[wt]` for linked worktrees | `├─` / `└─` | blue |
| Session | `◆` Claude · `◇` Codex · `◈` other | `├─` / `└─` (solid) | agent color (Claude orange, Codex teal), bright |
| **Fork** (a peer you can talk to) | `⑂`, label `fork` | **dotted** `├┄` / `└┄` | **magenta, bright, same weight as a session**, with a "from tN" hint |
| **Subagent** (a worker owned by its parent) | `↳`, then the agent type | thin solid `├─` / `└─`, indented one level deeper | **dim or italic**; collapsed when done |
| Status | `●` working (with spinner) · `▲` needs you · `✓` done · `○` idle · `✗` error | — | yellow · **red bold** · green · grey · red |

Forks and subagents differ in three independent ways: glyph (`⑂` vs `↳`), connector (dotted vs solid) and weight (bright vs dim). They stay distinct in monochrome terminals and to colorblind users.

## Interaction

| Key | Action | How |
|---|---|---|
| `↑↓` / `jk`, `←→` | move, fold and unfold | — |
| `Enter` | focus the session's pane, or attach | herdr `agent focus` / `pane focus`; tmux `select-pane`; plain terminal: print or run `claude --resume <id>` / `codex resume <id>` in a new window |
| `r` | review the latest turn in VS Code | daemon → reveal request for the extension; `code <repo>` if no window has it ([05](05-turn-review.md)) |
| `n` | new worktree + session | `milou new <task>`: `git worktree add` (or herdr `worktree.create`), then start the agent in a new pane |
| `f` | fork the selected session | `claude --resume <id> --fork-session` / `codex fork <id>` in a new pane; **Milou records the lineage** |
| `!` | filter to "needs me" | statuses `needs_input`, `done` (unseen) and `error` |
| `/`, `s`, `q` | search, show or hide subagents, quit | — |

## Surfaces

| Surface | What | Status |
|---|---|---|
| `milou tree` | A TUI for any terminal. It reads the daemon's `GET /v1/tree` plus the NDJSON stream, and falls back to state files if the daemon is down. Built by evolving the user's **agent-board.cjs** renderer (plain Node, grapheme-aware, filter tabs) instead of adding a framework | MVP |
| herdr | Plugin `milou` with a `[[panes]]` split (~44 columns) running `milou tree --compact`, plus `[[actions]]` for new, fork and review. Native sidebar rows get `pane.report_metadata` tokens: a kind glyph, the unreviewed count and a sort key | MVP |
| VS Code | A "Milou Sessions" TreeView in the Milou extension, filtered to the window's repos | Later |
| Herdr app | A JS mod (GPUI rows with Collapsible) fed by the daemon over `fetch`. Its own `agents` mod nests only `hc run` terminals | Later |
| Claude mod | An optional pane listing this session's subagents and forks | Later |

## Build vs adopt

| Candidate | Gives | Gap | Decision |
|---|---|---|---|
| herdr TUI sidebar | live rows, state, focus | no nesting; rows = panes; no lineage fields | **Adapter only** (tokens and a plugin pane) |
| Herdr app `agents` / `spaces` mods | real nesting (`hc run` children, worktrees under repo) | in-process subagents and forks invisible; secondary surface for this user | Later render target |
| pando | project → worktree → session → subagent | it's a whole harness (would replace herdr); 1 author; no forks | Reference UX only |
| agents-tree | versioned JSON tree from `claude agents --json` + `~/.codex`; ships a herdr plugin | no forks; 4 stars | **Pin or fork the schema** |
| AgentHUD | `follow --json` NDJSON: `session_start`, `subagent_spawn`, `subagent_done` | transcript heuristics | **Adopt the event contract**; add `fork` |
| claude-code-log | fork-point detection (rewind, parallel, Codex) | batch tool | **Port the logic** for backfill |
| `claude agents --json` / `codex agents` | live Claude roster; Codex TUI | no parent fields; Codex has no JSON | Inputs |
| **Milou `sessions` consumer + `milou tree`** | everything above, for both agents, harness-free | — | **Build** |

## MVP scope

1. **`sessions` consumer.**
   - Builds the graph from hook events for Claude and Codex: sessions, subagents, status and terminal binding.
   - Groups by repo and worktree.
   - Fork lineage: Codex `forked_from_id`; Claude forks launched through Milou; Claude `forkedFrom` as a best-effort fallback.
   - On daemon start, backfills from `claude agents --json` and from Codex rollout `session_meta`.
   - Shows the unreviewed-turn count.
2. **`milou tree` TUI**, evolved from agent-board, with `Enter`, `r` and `!`.
3. **herdr plugin**: a side pane, and sidebar tokens for glyph and unreviewed count.

**Later:** `n`/`f` actions, background-agent merge, the VS Code tree, the Herdr app mod, and a Pi provider if Pi is adopted (D13).

## Sources (all checked 2026-12-08)

- herdr plugins and socket API: https://raw.githubusercontent.com/herdrdev/herdr/v0.9.5/docs/next/website/src/content/docs/plugins.mdx · …/socket-api.mdx
- herdr issues #3153 and #5948: https://github.com/herdrdev/herdr/issues/3153 · https://github.com/herdrdev/herdr/issues/5948
- herdr-radar: https://github.com/hhdebb/herdr-radar
- Herdr app mod docs: https://raw.githubusercontent.com/herdrdev/herdr-app/master/defaults/AGENTS.md
- Claude Code: https://code.claude.com/docs/en/hooks · https://code.claude.com/docs/en/agent-view · https://code.claude.com/docs/en/sub-agents · https://code.claude.com/docs/en/sessions (the transcript format is internal and unstable)
- Codex: https://raw.githubusercontent.com/openai/codex/main/codex-rs/protocol/src/protocol.rs · https://learn.chatgpt.com/docs/app-server
- Prior art:
  - https://github.com/xseman/pando
  - https://github.com/blavka/agents-tree
  - https://raw.githubusercontent.com/neochoon/agenthud/main/FEATURES.md
  - https://github.com/daaain/claude-code-log
