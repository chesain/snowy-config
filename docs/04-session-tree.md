# 04 · Feature A: session tree sidebar

## Conclusions

- **Build it, small.** snowy's daemon already receives every hook event, so the tree is mostly a view over the `sessions` consumer ([03](03-architecture.md)). It borrows agents-tree's JSON tree schema, AgentHUD's event contract and claude-code-log's fork detection, and pando is the reference user experience (§Build vs adopt).
- **herdr's sidebar can't nest.** Rows are panes, subagents aren't panes, and plugin v1 has no native UI. Upstream closed the request as not planned (#3153, #5948). So the full tree runs as **`snowy tree` in a narrow herdr pane**, and herdr's native rows get glyph and count tokens (the herdr-radar technique).
- **Telling forks from subagents is mostly a data problem.**
  - Codex records `forked_from_id` and `parent_thread_id`.
  - Claude hooks give `agent_id` and `agent_type` for subagents, but **no parent id for a session fork**.
  - So snowy records lineage itself when it launches a fork, and otherwise reads Claude's undocumented `forkedFrom` transcript field as a best-effort fallback.
- **Shaped by the usage numbers:**
  - 2–9 live sessions at once, usually in one checkout, so the "needs me" state and the filter matter most.
  - Subagents are common (26 of 70 sessions); forks are rare.
  - The worktree level usually collapses into `main`.
- **Two views of the same data.** The default **graph view** looks like VS Code's Source Control Graph: each session is a lane, each turn is a node, forks branch off the turn they came from, and subagents hang off the turn that ran them. The compact **tree view** fits narrow panes. `g` and `t` switch between them.

## Data model

```
Repo        { key, name, root, common_git_dir }
 └ Branch   { name, worktree_path?, is_main, ahead, behind, dirty, head }              # git rev-parse, status, rev-list
    └ Session { agent: claude|codex|pi, id, title, status, model, cwd, started, turns, unreviewed,
                terminal: { herdr_pane?, tmux_pane?, tty? }, background: bool }
       ├ Fork     { session…, forked_from: { session, turn|message } }                   # peer conversation, talkable
       └ Subagent { id, type, status, parent_session, parent_turn, transcript? }          # worker owned by its parent
```

`status` is one of:
- `working`: between `turn.start` and `turn.end`, tools still running, or a subagent still running
- `needs_input`: a `PermissionRequest`, or a Claude notification of type `permission_prompt`, an elicitation type or `agent_needs_input`. Claude's `idle_prompt` fires about 60 s after any finished turn, so it only ends a stale `working` (→ `done`)
- `done`: the turn ended and nobody has seen it yet
- `idle`
- `error`
- `ended`

Subagents are `running` or `done`. A parent shows its most urgent child's status and a "2 running" rollup.

## Data sources

| Level | Primary (live, stable) | Backfill and enrichment |
|---|---|---|
| Repo, branch, worktree | `cwd` from every event, then `git rev-parse --show-toplevel --git-common-dir` | Ahead/behind (against the upstream, else `main` or `master`) and dirty count with `GIT_OPTIONAL_LOCKS=0`, cached and refreshed on `turn.end` or every 30 s at most |
| Session | `session.start`/`end` and `turn.*` hook events (both agents) | `claude agents --json` (interactive: `pid, cwd, kind, startedAt, sessionId, name, status, waitingFor`; background: `id` and `state` instead of `pid` and `status`). Its `cwd` is the launch folder, so a session started outside a repo stays in "(no repo)" until a hook event reports a cwd inside one. Codex `session_index.jsonl` (`thread_name`) and rollout `session_meta` |
| Terminal binding | snowy's hooks send `HERDR_PANE_ID`, `TMUX_PANE` and the tty (as headers on Claude's `http` hooks) | — |
| Fork | Codex: `session_meta.forked_from_id`, except on subagent threads (`source.subagent`), which are subagents, not forks. Claude: a fork snowy launched is recorded at spawn (`$XDG_STATE_HOME/snowy/sessions/forks/`) | Claude `SessionStart source=fork` plus transcript `forkedFrom{sessionId, messageUuid}` (undocumented, read only on Claude 2.1.x, best effort) |
| Subagent | Claude `SubagentStart`/`SubagentStop` (`agent_id`, `agent_type`, `agent_transcript_path`); Codex Subagent* (`session_id` = parent) | Claude `<session>/subagents/agent-*.meta.json` (`agentType`, `spawnDepth`, `isFork`); Codex `source.subagent.thread_spawn{parent_thread_id, depth, agent_role}` |
| Unreviewed turns | snowy turn records ([05](05-turn-review.md)) | — |

A session with no event for 72 h leaves the tree, unless `claude agents --json` still lists it; ended sessions go after 24 h (7 days with unreviewed turns).

## Graph view (default)

It borrows the layout of VS Code's Source Control Graph, with agent sessions in place of branches:

| VS Code Source Control Graph | snowy graph view |
|---|---|
| Repository | The project folder (workspace) |
| Branch or worktree badge | A band per branch or worktree: `⎇ feat/x · worktree · ↑3 · 3 to review` |
| Colored lane | One agent session. Its color is the agent's: Claude orange, Codex teal |
| Commit node | A turn. `●` changed files not yet reviewed, `○` no changes or reviewed. The newest node of a lane is the agent glyph, `◆` Claude or `◇` Codex |
| Branch created from a commit | A **fork**: a magenta lane that leaves, with a dotted connector, the turn it was forked from |
| Short branch merged back | A **subagent**: a dim `↳` tick on the turn that ran it, folded when done |
| Branch label pill | The session's head row: agent, title, status, turn number and ± lines |

Mockup (about 66 columns; narrow panes drop the turn and ± columns):

```
snowy · ~/code/FrontMan · 4 sessions · 1 needs you     [g]raph [t]ree [!]

⎇ feat/turn-review · worktree · ↑3 · 3 to review
◆         claude  wire Stop hook        ● working    t7  +42 −8
├╴↳       Explore                       ✓ done
├╴↳       test-runner                   ● running
●                                                    t6  +12 −3
│   ◆     ⑂ fork  try sqlite            ○ idle       t2   +5 −0  ✓
│   ○                                                t1   —
●┄┄┄╯     forked here                                t5   +3 −1
│     ◇   codex  second-opinion review  ▲ needs you  t1   —
○                                                    t1–t4 folded ✓

⎇ fix/statusline · worktree             ▸ 1 session  ✓ done
⎇ main                                  ▸ 1 session  ○ idle
```

- Turn nodes come from Feature B's turn records ([05](05-turn-review.md)), so the graph also works as a review queue: **`Enter` on a turn opens its diff in VS Code**, and `Enter` on a head row focuses that session's pane.
- `●` is a changed, unreviewed turn and `○` a reviewed one or one without changes; `✓` marks reviewed changed turns.
- Several sessions in one checkout appear as parallel lanes in the same band, at most 4. Only sessions with something to show get a lane (working, needs you, unseen done, error, unreviewed turns); the rest fold into one row, `▸ N idle sessions`, which `→` unfolds and `!` hides. A turn flagged `mixed` gets a `⇄` mark, linking it to the lane it overlapped.
- Older turns fold into one row per lane. `→` unfolds them.

## Tree view (compact, 44 columns, as in a narrow herdr side pane)

```
snowy · 6 sessions · 1 needs you      [!] [/]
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
| `Enter` | on a head row: focus the session's pane. On a turn node: open that turn's diff in VS Code | herdr `agent focus`; tmux `select-window` and `select-pane`; otherwise it prints `cd <cwd> && claude --resume <id>` / `codex resume <id>` |
| `r` | review the latest turn in VS Code | a reveal request for the extension in `$XDG_STATE_HOME/snowy/vscode/requests/`; `code <worktree>` if no window has it ([05](05-turn-review.md)) |
| `n` | new worktree + session | asks for a task name, then runs `snowy new <task>` in the selected session's checkout (else the tree's folder): `git worktree add -b <slug>` into herdr's worktrees folder, `herdr worktree open`, then `herdr agent start` in its pane. The footer shows the result |
| `f` (later) | fork the selected session | `claude --resume <id> --fork-session` / `codex fork <id>` in a new pane; **snowy records the lineage** |
| `!` | filter to "needs me" | statuses `needs_input`, `done` (unseen) and `error` |
| `g` / `t` | graph view / tree view | — |
| `/`, `s`, `q` | search, show or hide subagents, quit | — |

## Surfaces

| Surface | What | Status |
|---|---|---|
| `snowy tree` | A TUI for any terminal. It reads the daemon's `GET /v1/tree` and `GET /v1/tree/stream` (NDJSON), and falls back to state files if the daemon is down. Built by evolving the user's **agent-board.cjs** renderer (plain Node, grapheme-aware, filter tabs) instead of adding a framework. `--once`, `--json` and `--summary` (one line for herdr's tab bar) are for scripts | Built (Slice 8) |
| herdr | Plugin `snowy`: a `tree` split pane (~44 columns, `--compact`), a `graph` popup, and the actions `open-tree` and `review`. `snowy switch sidebar on` (Slices 8c, 8d) takes herdr-radar's sidebar block over and draws the tree in herdr's own Agents list: running subagents and a turn line under each session, forks under their parents (`└─ ⑂`), in snowy's order (`agent.view.set`; herdr-radar's head pane stays first, because radar indents rows by its own order; herdr-radar's order is set `off`). Tokens come from `pane.report_metadata` (`snowy_tree`, `snowy_kind`, `snowy_sub1`–`3`, `snowy_sub_more`, `snowy_turn`, `snowy_turn_state`, `snowy_unrev`, `snowy_gap`, `snowy_sort`, `snowy_busy`; herdr 0.9.5 answers one request per socket connection and takes at most 16 tokens a report). herdr-radar keeps drawing logos, titles and headers; `doctor` shows who owns the rows, the order, and warns when herdr-radar's tokens go missing or its order isn't off. `snowy tree` draws herdr-radar's Claude and Codex logos when herdr-radar uses its icon font, else ◆ ◇. herdr-radar rewrites its tab-bar block on start, which can drop the `--summary` entry; `doctor` reports it | Built (Slices 8, 8c, 8d) |
| VS Code | A "Snowy Sessions" TreeView in the snowy extension, filtered to the window's repos | Later |
| Claude mod | An optional pane listing this session's subagents and forks | Later |

## Build vs adopt

| Candidate | Gives | Gap | Decision |
|---|---|---|---|
| herdr TUI sidebar | live rows, state, focus | no nesting; rows = panes; no lineage fields | **Adapter only** (tokens and a plugin pane) |
| Herdr app `agents` / `spaces` mods | real nesting (`hc run` children, worktrees under repo) | in-process subagents and forks invisible; a desktop app, and snowy is terminal-only | Not used (D4) |
| pando | project → worktree → session → subagent | it's a whole harness (would replace herdr); 1 author; no forks | Reference UX only |
| agents-tree | versioned JSON tree from `claude agents --json` + `~/.codex`; ships a herdr plugin | no forks; 4 stars | **Pin or fork the schema** |
| AgentHUD | `follow --json` NDJSON: `session_start`, `subagent_spawn`, `subagent_done` | transcript heuristics | **Adopt the event contract**; add `fork` |
| claude-code-log | fork-point detection (rewind, parallel, Codex) | batch tool | **Port the logic** for backfill |
| `claude agents --json` / `codex agents` | live Claude roster; Codex TUI | no parent fields; Codex has no JSON | Inputs |
| **snowy `sessions` consumer + `snowy tree`** | everything above, for both agents, harness-free | — | **Build** |

## MVP scope

1. **`sessions` consumer.**
   - Builds the graph from hook events for Claude and Codex: sessions, subagents, status and terminal binding.
   - Groups by repo and worktree.
   - Fork lineage: Codex `forked_from_id`; Claude forks launched through snowy; Claude `forkedFrom` as a best-effort fallback.
   - On daemon start, backfills from `claude agents --json` and from Codex rollout `session_meta`.
   - Shows the unreviewed-turn count.
2. **`snowy tree` TUI**, evolved from agent-board: the graph view (turn nodes once Feature B's turn records exist) and the tree view, with `Enter`, `r`, `g`/`t` and `!`.
3. **herdr plugin**: a side pane, and sidebar tokens for glyph and unreviewed count.

`snowy switch tree on` turns the consumer on in `pipeline.json`; a running daemon loads it after `snowy daemon restart`.

**Later:** the `f` action, background-agent merge, the VS Code tree, and a Pi provider if Pi is adopted (D13).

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
