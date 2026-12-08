# 01 · Claude Code ↔ Codex portability

Checked against Claude Code **2.1.339** and Codex CLI **0.174.0** (the installed `--help`, official docs and Codex source at tag `rust-v0.174.0`), 2026-12-08. Source keys are listed at the bottom.

## Conclusions

1. **Write a thin generator rather than adopting a sync tool.**
   - rulesync is the only tool that covers hooks, permissions and MCP for both agents. It has no backup or uninstall, it takes over whole hook lists and MCP tables, and it shipped 92 releases in 90 days, including breaking v44 on 2026-12-08 [SY-RS].
   - snowy needs owned-key edits, reversibility, one stable hook entry per event, and awareness of org policy.
2. **Hooks behave differently in each agent.**
   - Claude Code has a no-spawn `http` handler that POSTs the event JSON to a URL [CC-H][CC-SET].
   - Codex runs only `command` (always via `<shell> -c`) and `mcp_tool`, and has no `http` handler [CX-H][CX-S-PROTO].
   - So Claude posts straight to snowy's daemon, and Codex runs a tiny compiled client.
   - Measured on this Mac: `node -e 0` p95 184 ms, `sh -c true` 7 ms, `/usr/bin/true` 4 ms. A Node hook can't meet a 50 ms budget.
3. **One skills folder can serve both agents, through symlinks.**
   - Codex reads `~/.agents/skills` [CX-SK]; Claude reads `~/.claude/skills` [CC-SK].
   - snowy holds the canonical copy and links each skill into both folders, which is the same pattern Vercel's `skills` CLI already uses on this machine.
4. **Your AGENTS.md belief is right.**
   - Claude reads `AGENTS.md` "only when you have no `CLAUDE.md` in your working directory or above it" [CC-MEM].
   - `CLAUDE.local.md` and `.claude/CLAUDE.md` count as a CLAUDE.md.
   - `~/.claude/CLAUDE.md`, the managed CLAUDE.md and `.claude/rules/` don't count.
   - The behaviour is switchable via `instructionFiles` (since 2.1.277).
   - Codex never reads CLAUDE.md unless you list it in `project_doc_fallback_filenames` [CX-AGM].
5. **One repo can be a marketplace for both agents.**
   - Codex reads `.claude-plugin/` manifests as a fallback, alongside `.codex-plugin/` and `.agents/plugins/marketplace.json` [CX-S-PLUG].
   - Codex skips a plugin's `agents/`, output styles, LSP and mods.
   - Hooks must differ per agent. So: two plugin folders under one pair of marketplace files (the mem9 layout [SY-MEM9]).

## Matrix

| # | Primitive | Claude Code | Codex | Gap → closest equivalent | snowy canonical | → Claude | → Codex |
|---|---|---|---|---|---|---|---|
| 1 | Instructions | CLAUDE.md hierarchy, `@imports` (4 hops), `.claude/rules` with `paths:`; AGENTS.md only if no CLAUDE.md [CC-MEM] | `AGENTS.override.md` / `AGENTS.md`, global then repo root → cwd, 32 KiB cap, no imports [CX-AGM] | Codex has no imports and no path-scoped rules → generator concatenates; nested AGENTS.md | `instructions/{global,claude,codex}.md` | **generated stub** `~/.claude/CLAUDE.md` with `@import`s | **generated** `~/.codex/AGENTS.md` (warn > 32 KiB) |
| 2 | Skills | `~/.claude/skills`, project, plugin; `/name` + auto; rich frontmatter [CC-SK] | `~/.agents/skills`, repo `.agents/skills`, plugin; `$name` + implicit; `agents/openai.yaml` [CX-SK] | Codex ignores `allowed-tools`, `context: fork`, `disable-model-invocation` → generate `policy.allow_implicit_invocation:false` | `skills/<name>/SKILL.md` | **symlink** per skill | **symlink** per skill (+ generated `openai.yaml`) |
| 3 | Commands / prompts | merged into skills [CC-SK] | custom prompts deprecated [CX-PR] | none needed | skills only | — | — |
| 4 | Subagents | `agents/*.md`: tools, model, `isolation: worktree`, memory… [CC-SUB] | `agents/*.toml`: only model, effort and instructions apply; sandbox is inherited [CX-SUB] | tool limits, isolation and memory can't be enforced in Codex → write them as instructions | `agents/<name>.md` (Claude format) | **symlink** into `~/.claude/agents/` | **generated** `~/.codex/agents/<name>.toml` |
| 5 | Hooks | 34 events; `command`, `http`, `mcp_tool`, `prompt`, `agent`; exec form, `async` [CC-H] | 14 events; `command` + `mcp_tool`; hash-based trust (`/hooks`); no dedupe across files [CX-H] | 21 Claude-only events, 3 Codex-only; Codex can't `ask`/`defer` in PreToolUse | `hooks/pipeline.yaml` → daemon | **generated** `http` entry per event → `127.0.0.1:<port>` | **generated** `command` per event → `snowy-hook` (a byte-stable string, so trust survives) |
| 6 | MCP | `~/.claude.json` / `.mcp.json`; stdio, http, sse, ws; `${VAR:-def}` [CC-MCP] | `[mcp_servers]` TOML; stdio + streamable HTTP; `env_vars`, `bearer_token_env_var` [CX-MCP] | No SSE/ws or env defaults in Codex | `mcp/servers.yaml` (env var **names** only) | `claude mcp add-json -s user` (never hand-edit `~/.claude.json`) | owned `[mcp_servers.*]` tables |
| 7 | Permissions | modes; deny > ask > allow; sandbox; `autoMode` [CC-PERM] | permission profiles (`deny` also blocks reads), `.rules` prefix rules, approval policy [CX-PERM][CX-RULES] | glob vs prefix; no file "ask" in Codex; profiles exclude `sandbox_mode` | `permissions/intent.yaml` | **generated** `permissions.*` (+ `sandbox.*` opt-in) | **generated** `[permissions.snowy]` + `rules/snowy.rules` |
| 8 | Plugins / marketplaces | `.claude-plugin/{plugin,marketplace}.json`; bundles skills, agents, hooks, MCP, LSP, mods, evals [CC-PLM] | `.codex-plugin/plugin.json` (`.claude-plugin` as fallback), `.agents/plugins/marketplace.json`; skills, MCP, apps, hooks [CX-S-PLUG] | Codex skips agents, styles, LSP and mods; plugin hooks re-hash on every run [CX-S-PTRUST] | snowy-config repo = dual marketplace (mods, evals, shareable bundles) | `claude plugin marketplace add` | `codex plugin marketplace add` |
| 9 | Memory | auto memory per project [CC-MEM] | `memories` feature, off [CX-MEM] | different engines | **not synced** (machine-local, `local/`) | — | — |
| 10 | Status line | `statusLine.command` + JSON on stdin [CC-SL] | built-in items; MCP-tool provider is experimental [CX-CFG] | no shell status line in Codex | `snowy status` renderer (C or sh, not Node) | **generated** `statusLine` | built-in items now; MCP tool later |
| 11 | Notifications | Notification + PermissionRequest hooks; `preferredNotifChannel` [CC-H] | `notify` (turn end only, one program) + `tui.notifications` [CX-ADV] | Codex has no idle or permission notify except via hooks; `notify` is already taken by the Codex app | daemon notifier | via hooks | via PermissionRequest and Stop hooks |
| 12 | Sessions | `-r`, `-c`, `--fork-session`, `/branch`, `/fork`, `/rewind`, `--bg`, `claude agents --json` [CC-SESS][CC-AV] | `resume`, `fork`, `exec fork`, `/fork`, `agents` (TUI only), `--worktree`; undo removed [CX-CMD] | Claude rewind has no Codex peer; Claude forks carry no parent id in hooks | read-only adapters ([04](04-session-tree.md)) | — | — |
| 13 | Built-in migration | `claude import codex\|gemini\|cursor` [CC-CLI] | `/import` from Claude; `migrate-to-codex` skill [CX-IMP][SY-M2C] | both one-shot and lossy (Codex imports only `command` hooks; the skill was last checked 2026-04-20) | not used (diff reference only) | — | — |
| 14 | Mods | documented, on since 2.1.287; panes, bands, toasts, tool intercepts [CC-MOD] | none | Claude-only | `adapters/claude-mods/` | plugin | — |
| 15 | Skill trigger tests | `claude plugin eval` (with vs without, `tool_used: Skill`) [CC-EVAL] | none found | Claude-only harness | `evals/` | `--no-publish` (default publishes the report) | manual |

### Hook event mapping (the pipeline's normalized names)

| snowy event | Claude Code | Codex | Notes |
|---|---|---|---|
| `session.start` | SessionStart (`source`: startup, resume, clear, compact, fork) | SessionStart (same set) | Claude fork: no parent id |
| `turn.start` | UserPromptSubmit | UserPromptSubmit (+`turn_id`) | Claude can block with a reason |
| `tool.pre` | PreToolUse | PreToolUse | Codex: deny, or allow only with `updatedInput`; `ask` fails open |
| `permission.request` | PermissionRequest | PermissionRequest | |
| `tool.post` / `tool.fail` | PostToolUse / PostToolUseFailure | PostToolUse (also for non-zero Bash) | |
| `subagent.start` / `subagent.stop` | SubagentStart / SubagentStop (`agent_id`, `agent_type`, `agent_transcript_path`) | SubagentStart / SubagentStop (`session_id` = parent) | |
| `turn.end` / `turn.fail` | Stop / StopFailure | Stop / ≈PostModelRequest `failed` | |
| `turn.interrupt` | — (inferred at the next prompt or after idle) | Interrupt | |
| `needs.input` | Notification (`permission_prompt`, `idle_prompt`, …) | — (PermissionRequest, Stop) | |
| `compact.pre` / `compact.post` | PreCompact / PostCompact | PreCompact / PostCompact | |
| `session.end` | SessionEnd | SessionEnd (1 s timeout) | |
| (ignored) | Setup, InstructionsLoaded, ConfigChange, Cwd/FileChanged, Worktree*, Task*, Elicitation*… | Pre/PostModelRequest | Off unless a consumer needs them |

## Gaps (one side can't) and snowy's answer

| Need | Missing in | snowy's equivalent |
|---|---|---|
| Hook without a process spawn | Codex | C client `snowy-hook`, ~6–10 ms p95 (sh -c + exec) |
| `ask` decision in PreToolUse | Codex | Codex `.rules` `prompt` for commands; PermissionRequest hook |
| Path-scoped instructions, imports | Codex | nested AGENTS.md; the generator concatenates |
| Subagent tool limits and worktree isolation | Codex | written as instruction text; session-level `--worktree` |
| Shell status line | Codex | built-in items; MCP-tool provider later (experimental flag) |
| Idle and permission notifications | Codex | PermissionRequest and Stop hooks → daemon notifier |
| Rewind / undo | Codex | snowy turn snapshots ([05](05-turn-review.md)) give a per-turn restore point for both agents |
| UI panels (mods) | Codex | optional Claude-only adapter; VS Code and TUI surfaces are shared |
| Skill eval harness | Codex | Claude-side trigger tests only |

## Chosen approach per primitive (summary)

| Primitive | Delivery | Why |
|---|---|---|
| Instructions | generated stub (Claude `@import`) and generated file (Codex) | Live edits for Claude; Codex has no imports |
| Skills, Claude subagents | symlinks | Zero drift. Both agents follow symlinks for user skills. **Exception:** agent-writable files are copied, not linked, because Claude's `/rewind` skips symlinked paths |
| Codex subagents, hooks, MCP (Codex), permissions, status line | generated owned keys and files, recorded in a manifest | Exact ownership, which allows a surgical uninstall |
| MCP (Claude) | the `claude mcp` CLI | The supported path into an account-bearing file |
| Mods, evals, shareable bundles | snowy marketplace, with per-agent plugin folders | Native install and update; Codex hooks stay out of plugins (per-run re-hash cost) |
| Third-party skills | copied into snowy, pinned in `snowy.lock` (repo + sha + license); Vercel's `skills` CLI is dropped (D15) | Keeps upstream updates explicit |

## Sync tools compared

| Tool | Hooks | Permissions | MCP | Plugins | User-level | Reversible | Health (90 d) | Verdict |
|---|---|---|---|---|---|---|---|---|
| rulesync | yes (both formats; replaces lists) | lossy | owns whole table | no manifests | yes | `--delete`; no backup | 92 releases, v44 breaking | **read as a spec only** |
| ruler | no | no | project only | no | no | revert + `.bak` | 2 releases | no |
| agentsync (spxrogers) | command only, drops events | no | yes | read-only | yes | revert, doctor | 5, 44★ | no |
| agentsync (dallay) | no | no | project | no | no | revert | 11 | no |
| Vercel `skills` | no | no | no | — | yes | lock + remove | 15, 42.8k★ | no: can't pin versions (D15) |
| skillshare | native, no translation | no | yes | via native CLIs | yes | backups, uninstall | 92 | no |
| getsentry/dotagents | Claude only | no | yes | both marketplaces | yes | remove, doctor | 5 | ideas |

## Sources (all checked 2026-12-08)

Claude Code (docs.claude.com/en/docs/claude-code/* redirects to code.claude.com):
- [CC-MEM] https://code.claude.com/docs/en/memory
- [CC-SK] https://code.claude.com/docs/en/skills
- [CC-SUB] https://code.claude.com/docs/en/sub-agents
- [CC-H] https://code.claude.com/docs/en/hooks
- [CC-SET] https://code.claude.com/docs/en/settings-reference
- [CC-PERM] https://code.claude.com/docs/en/permissions
- [CC-MCP] https://code.claude.com/docs/en/mcp
- [CC-SL] https://code.claude.com/docs/en/statusline
- [CC-SESS] https://code.claude.com/docs/en/sessions
- [CC-AV] https://code.claude.com/docs/en/agent-view
- [CC-PLM] https://code.claude.com/docs/en/plugins/manifest-reference
- [CC-MOD] https://code.claude.com/docs/en/plugins/mods/overview
- [CC-EVAL] https://code.claude.com/docs/en/plugin-evals
- [CC-CLI] https://code.claude.com/docs/en/cli-reference
- Changelog: https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md

Codex (developers.openai.com/codex/* redirects to learn.chatgpt.com/docs):
- [CX-AGM] https://learn.chatgpt.com/docs/agent-configuration/agents-md
- [CX-SK] https://learn.chatgpt.com/docs/build-skills
- [CX-PR] https://learn.chatgpt.com/docs/custom-prompts
- [CX-SUB] https://learn.chatgpt.com/docs/agent-configuration/subagents
- [CX-H] https://learn.chatgpt.com/docs/hooks
- [CX-MCP] https://learn.chatgpt.com/docs/extend/mcp
- [CX-PERM] https://learn.chatgpt.com/docs/permissions
- [CX-RULES] https://learn.chatgpt.com/docs/agent-configuration/rules
- [CX-CFG] https://learn.chatgpt.com/docs/config-file/config-reference
- [CX-ADV] https://learn.chatgpt.com/docs/config-file/config-advanced
- [CX-MEM] https://learn.chatgpt.com/docs/customization/memories
- [CX-CMD] https://learn.chatgpt.com/docs/developer-commands?surface=cli
- [CX-IMP] https://learn.chatgpt.com/docs/import
- Codex source at `rust-v0.174.0`:
  - [CX-S-PROTO] https://github.com/openai/codex/blob/rust-v0.174.0/codex-rs/protocol/src/hooks.rs
  - [CX-S-PLUG] https://github.com/openai/codex/blob/rust-v0.174.0/codex-rs/core-plugins/src/manifest.rs
  - [CX-S-PTRUST] https://github.com/openai/codex/blob/rust-v0.174.0/codex-rs/hooks/src/engine/plugin_trust.rs

Sync tools and examples:
- [SY-RS] https://github.com/dyoshikawa/rulesync
- https://github.com/intellectronica/ruler
- https://github.com/spxrogers/agentsync
- https://github.com/dallay/agentsync
- https://github.com/vercel-labs/skills
- https://github.com/runkids/skillshare
- https://github.com/getsentry/dotagents
- [SY-M2C] https://github.com/openai/skills/tree/main/skills/.curated/migrate-to-codex
- [SY-MEM9] https://github.com/mem9-ai/mem9
