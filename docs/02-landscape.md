# 02 · Landscape

Tools compete only within their own layer. Scores and facts were checked 2026-12-08 against primary sources (§Sources). The criteria come from the usage profile:
- Claude Code is the main agent, with 2–9 parallel sessions, usually in one checkout.
- Codex is the second agent, and was quiet in the last 30 days.
- herdr is the daily harness.
- Worktrees are rarely used.
- Turns are small, with a long tail.

## Conclusions

| Question | Answer |
|---|---|
| Keep herdr, switch, or go harness-free? | **Keep herdr, but only as an adapter.** Milou's core emits one event feed, and herdr reads it. herdr runs both agents unmodified, persists sessions, has a 102-method socket API with an event stream, and every existing add-on targets it. Its risks are why Milou must not depend on it:<br>• No stable release since 0.9.5 (2026-10-14).<br>• The vendor is investing in the new Herdr app.<br>• The sidebar can't nest.<br>• Claude and Codex state is partly screen-scraped. |
| Pi or Oh My Pi as a third agent? | **Pi, later, in a narrow role:**<br>• cheap or local second opinions (around 30 providers, Ollama, headless JSON mode)<br>• experiments with tree-shaped sessions<br>Not Oh My Pi: 118 releases in 90 days, approvals off by default, and Claude OAuth rotation that risks the account. **OpenCode** is the fallback if a general third agent is ever wanted. |
| Adopt a premade setup wholesale? | **No. Build a thin layer.** Agent Deck and Paradev (formerly Superset) come closest, but each replaces herdr rather than sitting beside it. Others are gone or tied to another runtime:<br>• Conductor: acquired, cloud shut down.<br>• Vibe Kanban: the company shut down.<br>• Crystal: dead.<br>• Hive and Nimbalyst: run Claude through the Agent SDK, not the CLI.<br>Borrow patterns instead (§Finalists). |
| Feature A (session tree) | **Build** a collector and renderers. Reuse **agents-tree**'s tree schema, **AgentHUD**'s event contract and **claude-code-log**'s fork detection. pando is the reference user experience. → [04](04-session-tree.md) |
| Feature B (turn review) | **Build thin.** Nothing covers both agents, terminal sessions, per-turn diffs *and* VS Code (§Layer 4). → [05](05-turn-review.md) |

## Layer map

| Layer | Candidates | Milou's pick |
|---|---|---|
| 1. Agent harness | Claude Code, Codex, Pi, Oh My Pi, OpenCode, Crush, Goose, Amp, Droid, Gemini CLI (now `agy`), Copilot CLI, Cursor CLI (now Grok Build), Hermes, Kimi Code | **Claude Code + Codex** as first-class agents. Pi optional ([SUMMARY D13](SUMMARY.md)). |
| 2. Workspace / orchestration | herdr TUI, Herdr app + herdr-core, pando, Agent Deck, Paradev, cmux, Sidecar, ccmanager, Claude Squad, Crystl, tmux, zellij, Conductor, Vibe Kanban, Hive, Nimbalyst, Crystal | **herdr TUI** as an adapter. **tmux** as the fallback multiplexer. Herdr app as a future render target. |
| 3. Front-end protocol / IDE | ACP (Zed, Toad, JetBrains, Neovim), VS Code Agents window and Sessions, the Claude Code extension and `/ide`, Claude Code **mods** | **VS Code extension** (Milou's own) for turn review. A Claude mod is an optional in-agent pane. ACP is not needed now. |
| 4. VCS for agent work | GitButler, jj, Claude checkpoints and `/diff`, Codex `turn/diff/updated`, PromptVC, git-ai, Entire, agentdiff, Cline shadow git | **Milou snapshots** (private refs). Checkpoints and transcript `bashEditDiff` for attribution. |
| 5. Config distribution and packs | rulesync, ruler, agentsync, Vercel `skills` CLI; chezmoi, stow; Superpowers, BMAD, Spec Kit, OpenSpec, oh-my-claudecode, ECC, wshobson/agents | **Thin Milou generator** ([01](01-portability.md)). Packs are idea sources only. Skip chezmoi and stow, because stow's symlinks break Claude's `/rewind`. |

## Scored matrix: layer 2 (0–3 per criterion, higher is better)

C1 runs CC + Codex unmodified · C2 terminal-first on macOS · C3 scriptable · C4 persistent sessions + worktrees · C5 detects agent state · C6 custom sidebar/panels · C7 fork/subagent aware · C8 change review · C9 fits existing add-ons · C10 health + license · C11 low lock-in

| Tool | C1 | C2 | C3 | C4 | C5 | C6 | C7 | C8 | C9 | C10 | C11 | Σ |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| **herdr TUI 0.9.5** | 3 | 3 | 3 | 3 | 2 | 2 | 1 | 0 | 3 | 2 | 3 | **25** |
| Herdr app 0.1.x + herdr-core | 3 | 1 | 2 | 3 | 3 | 3 | 1 | 2 | 2 | 2 | 2 | 24 |
| pando | 3 | 3 | 2 | 3 | 1 | 0 | 2 | 3 | 1 | 1 | 3 | 22 |
| Agent Deck | 3 | 3 | 2 | 3 | 2 | 1 | 2 | 0 | 0 | 3 | 2 | 21 |
| Paradev (formerly Superset) | 3 | 0 | 3 | 3 | 3 | 2 | 0 | 3 | 0 | 2 | 2 | 21 |
| cmux (manaflow) | 3 | 1 | 3 | 1 | 3 | 2 | 1 | 2 | 0 | 2 | 2 | 20 |
| Sidecar | 3 | 3 | 3 | 2 | 1 | 2 | 0 | 2 | 0 | 1 | 3 | 20 |
| tmux 3.8 | 3 | 3 | 3 | 2 | 0 | 2 | 0 | 0 | 1 | 3 | 3 | 20 |
| zellij | 3 | 3 | 2 | 2 | 0 | 2 | 0 | 0 | 0 | 3 | 3 | 18 |
| ccmanager | 3 | 3 | 1 | 1 | 1 | 1 | 0 | 1 | 0 | 2 | 3 | 16 |
| Crystl (closed source) | 3 | 1 | 3 | 2 | 3 | 0 | 1 | 1 | 0 | 1 | 1 | 16 |
| Claude Squad (AGPL) | 2 | 3 | 0 | 2 | 1 | 0 | 0 | 2 | 0 | 1 | 3 | 14 |

## Scored matrix: layer 1

C1′ adds providers beyond CC + Codex · C5 state visible to outside tools (hooks) · C7 fork/subagent model on disk · C8 review/undo. The other columns mean the same as above.

| Agent | C1′ | C2 | C3 | C4 | C5 | C6 | C7 | C8 | C9 | C10 | C11 | Σ |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| Codex CLI 0.174.0 | 2 | 3 | 3 | 3 | 2 | 2 | 3 | 2 | 3 | 3 | 2 | 28 |
| OpenCode 2.4.6 | 3 | 3 | 3 | 2 | 1 | 3 | 2 | 2 | 3 | 3 | 3 | 28 |
| Claude Code 2.1.339 | 1 | 3 | 3 | 3 | 3 | 3 | 2 | 2 | 3 | 2 | 1 | 26 |
| Pi 1.8.0 | 3 | 3 | 2 | 2 | 1 | 3 | 2 | 1 | 3 | 2 | 3 | 25 |
| Oh My Pi 19.4.9 | 3 | 3 | 2 | 2 | 1 | 3 | 3 | 1 | 2 | 1 | 2 | 23 |

Key facts behind the scores:
- **Claude Code** has 34 hook events, with `command`, `http`, `mcp_tool`, `prompt` and `agent` handlers [1]. `claude agents --json` lists live sessions, but **a session fork carries no parent id** in hooks or in that roster [2][3].
- **Codex** has explicit `forked_from_id` and subagent `parent_thread_id`/`depth` on disk [4]. It has 14 hook events, with `command` and `mcp_tool` handlers only [5]. `codex agents` is a TUI only, with no JSON output (local `--help`).

## Layer 4 (VCS for agent work): why we build turn snapshots

| Tool | Both agents | Terminal sessions | Per turn | In VS Code | Touches your git? | Verdict |
|---|---|---|---|---|---|---|
| VS Code Changes view "Last Turn" (1.149) | lists both | continues them | only for turns VS Code ran | yes | no | partial [6][7] |
| Claude checkpoints + `/diff` turn view | Claude only | yes | edit tools only (not Bash) | as a mod pane | no | complement [8][9] |
| Codex `turn/diff/updated` | Codex only | app-server only | `apply_patch` only | no | no | data source [10] |
| GitButler | — | — | hooks **removed** 2026-05 | own app | takes over HEAD and the index | no [11] |
| jj | DIY | yes | per command | jjk | git ends up in detached HEAD | no; parallel agents get mixed [12] |
| PromptVC | Codex 0.80 only | yes | yes | debug build | no | dead [13] |
| git-ai | both | yes | per commit/line | gutter | adds notes | optional later [14] |
| Entire | both | yes | per commit | no | **pushes `refs/entire/*`** | no [15] |

## Finalists: what we adopt

| Finalist | Adopt | What exactly |
|---|---|---|
| herdr TUI | **the tool, as an adapter** | Use `events.subscribe`, `pane.report_agent` and `pane.report_metadata` (tokens), `notification.show`, and plugin panes [16]. Copy herdr-radar's token and sort-key trick to suggest grouping in the native sidebar [17]. |
| Herdr app | **watch; a later render target** | Its JS mods can draw real trees. Its `agents` mod already nests `hc run` children and its `spaces` mod nests worktrees [18]. In-process subagents are invisible to it, so Milou has to supply them. |
| Agent Deck | pattern | "Hook status read by every consumer"; first-class fork. It's the fallback harness if herdr stalls [19]. |
| Paradev | pattern | Hooks that do nothing outside their own terminals (env-gated); one `snapshot --json` call [20]. |
| pando | reference | It's the only workspace that already renders project → worktree → session → subagent. It reads Claude's `subagents/*.meta.json` [21]. |
| agents-tree | **schema (fork or pin)** | A provider-neutral, versioned `--json` tree from `claude agents --json` and `~/.codex`, and it ships a herdr plugin. It has no forks [22]. |
| AgentHUD | **event contract** | NDJSON `follow --json` with `session_start`/`subagent_spawn`/`subagent_done`. We add `fork` [23]. |
| claude-code-log | logic | Fork-point detection for Claude (rewind and parallel forks) and Codex [24]. |
| Claude Code mods | optional surface | A pane beside the transcript in the terminal or the VS Code panel, with `turn.start`/`turn.complete` events [25]. |
| Superpowers, OpenSpec | ideas | Small steps that each end in a verify command; a review gate with a fresh reviewer; handoff statuses; change folders [26][27]. |

## Recommendation and risks

**Recommended stack:**
- Claude Code + Codex as the agents.
- Milou core: hooks → one event pipeline → state on disk.
- Adapters:
  - herdr TUI (now)
  - plain terminal and tmux (always)
  - VS Code extension (turn review and tree)
  - Herdr app mod and Claude mod (later and optional)

| Risk | Mitigation |
|---|---|
| herdr's TUI stagnates, or the vendor pivots to the app | The core never imports herdr. Switching harness only means swapping one adapter. |
| Agent hook or schema churn (both ship weekly) | Record real payloads per agent version as fixtures. `milou doctor` flags unknown fields and events. |
| Claude forks have no parent id | Milou's launcher records lineage. Otherwise match heuristically: a fork's history duplicates its parent's prefix. |
| Parallel sessions in one checkout blur turn attribution | Attribute from tool events and `bashEditDiff`, and mark overlapping turns as `mixed`. Suggest a worktree per parallel session. |

## Sources (all checked 2026-12-08)

1. https://code.claude.com/docs/en/hooks
2. https://code.claude.com/docs/en/agent-view
3. https://code.claude.com/docs/en/sessions
4. https://raw.githubusercontent.com/openai/codex/main/codex-rs/protocol/src/protocol.rs
5. https://learn.chatgpt.com/docs/hooks (redirect target of developers.openai.com/codex/hooks)
6. https://code.visualstudio.com/docs/agents/run/agents-window
7. https://code.visualstudio.com/updates/v1_135 · https://code.visualstudio.com/updates/v1_141 · https://code.visualstudio.com/updates/v1_149
8. https://code.claude.com/docs/en/checkpointing
9. https://github.com/anthropics/claude-code/tree/main/mods/diff
10. https://learn.chatgpt.com/docs/app-server
11. https://github.com/gitbutlerapp/gitbutler/pull/13850 · https://docs.gitbutler.com/workspace-branch
12. https://github.com/jj-vcs/jj/blob/main/docs/git-compatibility.md
13. https://github.com/sehmim/promptvc
14. https://github.com/git-ai-project/git-ai
15. https://github.com/entireio/cli
16. https://raw.githubusercontent.com/herdrdev/herdr/v0.9.5/docs/next/website/src/content/docs/socket-api.mdx · …/plugins.mdx
17. https://github.com/hhdebb/herdr-radar
18. https://github.com/herdrdev/herdr-app · https://raw.githubusercontent.com/herdrdev/herdr-app/master/defaults/AGENTS.md
19. https://github.com/asheshgoplani/agent-deck
20. https://docs.paradev.com/agent-status.md · https://docs.paradev.com/cli/cli-reference.md
21. https://github.com/xseman/pando · https://raw.githubusercontent.com/xseman/pando/HEAD/docs/01-architecture.md
22. https://github.com/blavka/agents-tree
23. https://raw.githubusercontent.com/neochoon/agenthud/main/FEATURES.md
24. https://github.com/daaain/claude-code-log
25. https://code.claude.com/docs/en/plugins/mods/overview.md · https://code.claude.com/docs/en/plugins/mods/events.md
26. https://github.com/obra/superpowers
27. https://github.com/Fission-AI/OpenSpec

Herdr release and health facts: https://github.com/herdrdev/herdr/releases and issues #3153, #5004 and #5948. Pi and Oh My Pi: https://github.com/earendil-works/pi and https://github.com/can1357/oh-my-pi. Conductor: https://techcrunch.com/2026/11/04/meta-acquires-ai-coding-startup-conductor/ (its own site is blocked by network policy). Vibe Kanban: https://vibekanban.com/blog/shutdown.
