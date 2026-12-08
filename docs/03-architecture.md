# 03 · Architecture

## Conclusions

- **Shape.** snowy is **a TypeScript CLI + daemon**, a **~150-line C hook client**, content in neutral formats, generators that write each agent's native config, and optional surface adapters (herdr, VS Code, TUI, Claude mods).
- **One event pipeline replaces three hook chains.**
  - Claude Code posts hook events straight to the daemon over `http` (no process spawn). Codex calls the C client.
  - The daemon normalizes every event to `snowy.event.v1` and fans it out to consumers.
  - Two of today's chains are dead weight. They are measured, not guessed (below).
- **No Node in the hot path.** On this Mac `node -e 0` takes 172 ms (p50) and 184–211 ms (p95, two runs; see [01](01-portability.md)), so the hook budget is met by not spawning Node at all.
- **Everything is reversible.**
  - Every write outside the repo goes through a journal: back up first, record the hash before and after.
  - `snowy uninstall` walks the journal backwards.
  - snowy owns specific keys in shared files, never whole files.
- **Layers stack** in this order: core (publishable) → personal → work overlay (`local/`, never published). Managed org policy sits above them all; snowy reads it and never writes it.

## Principles

1. **One source of truth, native delivery.** Content lives once in `content/`, and each agent gets its own format ([01](01-portability.md)).
2. **The harness is optional.** The core needs only a terminal, git and the two agents. herdr, tmux, iTerm2 and VS Code are adapters.
3. **Hooks fail open and stay fast.** If snowy is down, the agents behave as if it weren't installed. Only explicit opt-in gates ever block.
4. **Own keys, not files.** In `settings.json`, `config.toml` and `hooks.json`, snowy edits only the entries listed in its owned-keys manifest.
5. **Respect policy.** snowy reads managed and remote settings and Codex cloud requirements. It never writes a key they control, and `doctor` reports conflicts instead of working around them.
6. **Local and private by default.** Event logs hold no prompt text; turn records keep at most an 80-character prompt summary. Nothing leaves the machine. If managed policy exports telemetry, snowy adds no new channel.
7. **Evidence-driven defaults.** Thresholds and the skill set come from `snowy stats` and can be recalibrated.

## Today's three hook chains, measured (inventory 2026-12-08)

| Chain | Owner | Events | Cost per event | What it achieves today | Verdict |
|---|---|---|---|---|---|
| `~/.config/iterm2/cc-status` → `it2 handle-agent-hook` | third-party (ships inside iTerm2 3.7.9) | 10 | ~50–100 ms (Stop median 57 ms, SessionStart 135 ms) | **Nothing here.** iTerm2 isn't running, `ITERM_SESSION_ID` is unset in herdr panes, and Claude also reports to iTerm2 natively (OSC 7501) | Retire. Optional iTerm2 adapter later |
| `~/.claude/agent-dag/hook.js` (ccdeck forwarder) | third-party (ccdeck, AGPL) | 12 | **1.26 s median at normal load, 4.8 s under load**, 3 s timeout. 786 PreToolUse timeouts on one busy day | **Nothing.** No ccdeck deck has run since 2026-10-28. Its log kept raw prompts (43 MB) | Retire now |
| `herdr-agent-state.sh` (Claude v11, Codex v10) | third-party (written by herdr's integration) | SessionStart | ~40–60 ms, once per session | Session identity, so herdr can resume a pane | Keep, owned by herdr. snowy adds state reporting beside it |

There are also plugin hooks (org `guard.py` and `pretooluse.py`, Python) and a `contextctl` hook that failed on 73 of 73 runs. A Bash tool call currently spawns about **17 processes** across hook chains. Hooks on the same event run in parallel, so the slowest hook (ccdeck) sets the delay.

## Layers

```
 content/ (core + personal, publishable)     local/overlay/ (work, gitignored)     managed policy (read-only)
            └──────────────┬──────────────────────────┘                                   │
                     snowy sync  ── generators + journal + owned-keys manifest ◄───── doctor checks
            ┌──────────────┴──────────────┐
   Claude adapter                     Codex adapter
   settings.json: http hooks,         hooks.json: command → snowy-hook (C)
   permissions, statusLine, env       config.toml: [permissions.snowy], [mcp_servers.*], status items
   ~/.claude/CLAUDE.md stub           ~/.codex/AGENTS.md, agents/*.toml
   skills/agents symlinks             ~/.agents/skills symlinks
            └──────────────┬──────────────┘
              snowy daemon (TS): normalize → snowy.event.v1 → bus
   ┌──────────┬───────────┬──────────┬─────────────┬───────────┬──────────────┐
 sessions    turns      notify     herdr        vscode-bridge  event log
 (Feature A) (Feature B) (macOS)   (tokens,     (files under   (redacted, rotating;
                                   state)       XDG state)     test fixtures)
   │            │                                   │
 snowy tree   refs/snowy/* in each repo        snowy VS Code extension (per window)
 (TUI, herdr pane)
```

## Repository layout

Target layout. Slice 1's code lives in `src/{cli,core,env,slice1}` and moves into these folders as later slices land.

```
snowy-config/
  README.md  docs/  package.json  tsconfig.json  snowy.lock      # snowy.lock pins third-party skills and plugins (repo+sha)
  bin/snowy                       # sh launcher: checks Node ≥ 22.18, then runs src/cli/main.ts directly (type stripping, no build)
  src/
    cli/        install sync update doctor uninstall status stats switch backup turns tree
    daemon/     http (127.0.0.1) + unix socket server, normalizers, bus, per-worktree job queues
    pipeline/   snowy.event.v1 schema, claude.ts, codex.ts
    consumers/  sessions.ts turns.ts notify.ts herdr.ts vscode.ts log.ts iterm2.ts(optional)
    gen/        claude.ts codex.ts  (instructions, skills, agents, hooks, mcp, permissions, status)
    journal/    backups, journal.jsonl, owned-keys manifest
    git/        snapshot.ts (temp index, write-tree, refs/snowy), diff.ts
  shim/snowy-hook.c  shim/snowy-hook.sh            # Codex client, plus a sh+curl fallback
  content/
    instructions/{global,claude,codex}.md   skills/<name>/   agents/<name>.md
    hooks/pipeline.yaml   mcp/servers.yaml   permissions/intent.yaml
  plugins/{claude-plugin,codex-plugin}/     .claude-plugin/marketplace.json   .agents/plugins/marketplace.json
  adapters/  herdr-plugin/  claude-mods/  iterm2/ (later)
  vscode/    tui/    evals/
  test/      fixtures/{claude-2.1.339,codex-0.174.0}/   golden/{claude,codex}/   e2e/
  local/     (gitignored) overlay/  machine.toml  inventory.*  evidence
```

## Commands

| Command | Does | Writes outside the repo |
|---|---|---|
| `snowy install` | Checks prerequisites, builds `snowy-hook` with `cc`, creates XDG dirs, runs `sync`, then `doctor` | yes, journaled |
| `snowy sync [--dry-run]` | Regenerates native config from `content/` + overlay, shows the diff, applies owned keys only | yes, journaled |
| `snowy update` | `git pull --ff-only`, rebuild, `sync` | yes, journaled |
| `snowy doctor [--bench]` | Read-only checks:<br>• hooks wired exactly once per event<br>• no legacy chains double-firing<br>• hook p50/p95 from the event log<br>• daemon health<br>• managed-policy conflicts (`allowManagedHooksOnly`, `allowedHttpHookUrls`, Codex requirements)<br>• drift between generated and live files<br>• Codex hook trust<br>• git snapshot speed | no |
| `snowy uninstall` | Reverts the journal in reverse order:<br>• restores a backup when the file still matches snowy's last write<br>• otherwise removes only owned keys and warns<br>Also stops the daemon | yes |
| `snowy switch <feature> legacy\|shadow\|on\|off` | Migration toggles (below) | yes, journaled |
| `snowy backup list\|restore <id>` | Inspect and restore any single change | yes |
| `snowy status`, `stats`, `turns`, `tree` | Read-only UIs | no |

## State (XDG; macOS defaults when the variables are unset)

| Kind | Location | Contents |
|---|---|---|
| Config | `$XDG_CONFIG_HOME/snowy/config.toml` (`~/.config/snowy`) | switches, thresholds, enabled adapters, overlay path |
| Data | `$XDG_DATA_HOME/snowy/` (`~/.local/share/snowy`) | `journal.jsonl`, `backups/<ts>/`, `owned.json`, `shadow/` repos for non-git folders |
| State | `$XDG_STATE_HOME/snowy/` (`~/.local/state/snowy`) | `events/<date>.jsonl` (redacted), `sessions/`, `turns/<repoKey>/`, `vscode/windows/`, `spool/`, logs |
| Runtime | `$XDG_RUNTIME_DIR/snowy/`, else `$TMPDIR/snowy-$UID/` | `snowy.sock`, `port`, `daemon.pid` |
| Cache | `$XDG_CACHE_HOME/snowy/` | status line cache, git metadata cache |
| In each repo | `refs/snowy/t/<session8>/<n>/{start,stop}` | turn snapshots, pruned after 30 days ([05](05-turn-review.md)) |

## Language and runtime

| Part | Choice | Why |
|---|---|---|
| CLI, daemon, generators, TUI, VS Code extension, herdr plugin, Claude mods | **TypeScript on Node ≥ 22.18** (runs `.ts` directly) | It's the user's stack (FrontMan, agent-board, read-aloud mod, herdr-app mods). The VS Code extension and Claude mods must be TS/JS anyway, so the event, turn and session types are shared everywhere. Node's startup cost doesn't matter for a long-running daemon or a UI. |
| Codex hook client | **C (~150 lines), built at install with the system `cc`** | Apple clang is present; Go, Rust and Zig aren't. A tiny binary starts in about 3 ms. A POSIX `sh` + `curl --unix-socket` fallback (~15 ms) covers machines without `cc`. |
| Claude hook transport | **`http` hook → `http://127.0.0.1:<port>/v1/hook/claude/<event>`** | No spawn at all [CC-H]. Fails open on connection errors unless `onFailure: block`. `allowedHttpHookUrls: ["http://127.0.0.1:*"]` is set in snowy's user settings. |
| Daemon start | **On demand.** Every Codex event, and Claude's `SessionStart` and `UserPromptSubmit`, go through `snowy-hook` as command hooks (~10 ms). The client starts the daemon (detached) if its socket is missing, then delivers the event. So the first session starts it, a crash is repaired by the next prompt without losing that turn's start snapshot, and it exits after 2 h idle with no live sessions. **A crash is never silent:** when the client finds a pid file with no live process, it alerts you (a notification, plus a one-line message in the agent: crash time, restart result, how many turns have no review record) and offers a retry (`snowy restart`, or simply the next prompt). Work is never blocked. | No OS service to install or remove (D5). |

**Latency budget: p95 < 50 ms per hook as the agent sees it.**

| Path | Budget | How it's met |
|---|---|---|
| Claude, observe-only events (`http`) | ≤ 5 ms | The daemon enqueues the work and replies `204` before doing it |
| Claude `SessionStart` and `UserPromptSubmit` | ≤ 15 ms | The C client, as for Codex; it also restarts the daemon if needed |
| Codex, observe-only | ≤ 15 ms | `zsh -c` (5.4 ms measured) + exec of the C client (~3 ms) + a socket write. `async: true` where Codex allows it. The command string stays byte-stable, so Codex trust never needs re-approving. |
| `PreToolUse` barrier | ≤ 5 ms normally, ≤ 2 s worst case | It waits only while that session's `turn.start` snapshot is still running |
| Opt-in review gate (`UserPromptSubmit`) | ≤ 15 ms | The same command hook; the daemon reads an in-memory flag |

Proof: the client stamps its own start time and the daemon logs receive and reply times. `snowy doctor --bench` replays 200 fixture events. Slice 4's acceptance requires measured p95 < 50 ms.

**Hardening of the localhost port:**
- It binds only to `127.0.0.1`.
- It requires the `X-Snowy: 1` header, which a browser can't send cross-origin without a preflight.
- It rejects any request that carries an `Origin` header.
- It checks the `Host` header.
- The payload must parse against the agent's schema.

## The event pipeline

**Envelope** (`snowy.event.v1`, one JSON object per event):

```json
{ "v": 1, "id": "ulid", "ts": "…", "seq": 1234, "agent": "claude|codex", "agent_version": "2.1.339",
  "event": "session.start|turn.start|tool.pre|tool.post|tool.fail|permission.request|needs.input|subagent.start|subagent.stop|turn.end|turn.fail|turn.interrupt|compact.pre|compact.post|session.end",
  "native": "PreToolUse", "session": { "id": "…", "source": "startup|resume|fork|…", "transcript": "…" },
  "turn": { "n": 7, "id": "codex turn_id?" }, "subagent": { "id": "…", "type": "Explore" },
  "cwd": "…", "repo": { "root": "…", "worktree": "…", "branch": "…", "key": "…" },
  "tool": { "name": "Edit", "class": "edit|bash|read|mcp|agent|other", "files": ["…"] },
  "term": { "herdr_pane": "w2:p1", "iterm_session": null, "tmux_pane": null, "tty": "…" },
  "timing": { "client_start": "…", "recv": "…" } }
```

- **Normalizers** map each agent's events onto these names (the table in [01](01-portability.md)). Unknown events and fields are kept as `native` and counted. `doctor` flags them after an agent update.
- **Ordering:** a per-session `seq` is forwarded to herdr's `seq` so stale writes are dropped. Each worktree has its own serial queue for git jobs.
- **Backpressure:** each consumer has a bounded queue. A slow consumer drops events and counts the drops; it never blocks a hook.
- **Redaction:** prompts, tool inputs and outputs never reach the event log, which keeps only hashes, file paths, tool names and counts. A per-agent recorder for raw fixtures is off by default and redacts before it writes.

**Consumers**, each behind its own switch:

| Consumer | Replaces or adds | Output |
|---|---|---|
| `sessions` | (new) Feature A model | `sessions/*.json` plus an in-memory graph, served at `GET /v1/tree` and as an NDJSON stream |
| `turns` | (new) Feature B | `refs/snowy/*`, `turns/<repoKey>/*.json` |
| `notify` | Today, alerts come from ccdeck, iTerm2 and herdr separately. This makes them one | One "needs input" notification per session state change, sent to herdr `notification.show` if available, else macOS. Rate-limited, and skipped when you're focused on that pane |
| `herdr` | Adds to `herdr-agent-state.sh` without replacing it | `pane.report_metadata` tokens (`snowy_kind`, `snowy_unrev`, `snowy_files`, glyph and sort key). `pane.report_agent` for blocked/idle/working, which fixes "idle while subagents run". It always releases on `session.end` |
| `iterm2` (off) | `cc-status` | Status via `it2` or OSC sequences, for when iTerm2 is the host again |
| `log` | (new) | Redacted daily NDJSON, plus fixtures and stats |

## Layering

| Layer | Lives in | Examples | Published? |
|---|---|---|---|
| Managed org policy | `remote-settings.json`, `policy-limits.json`, managed builtin plugin, Codex cloud requirements | telemetry export, denied features, model policy | Never touched |
| Work overlay | `local/overlay/` | org marketplaces and plugins, org MCP and connectors, work `autoMode.environment` rules, work env vars, work memories, sidebar color rules that name projects | Never (gitignored) |
| Personal | `content/` with `personal: true` | your skills (llm-artifact, read-aloud mod), your herdr palette and keys | Yes |
| Core | `content/` | instructions, credential-store deny rules, the pipeline, turn review, session tree, small-steps contract | Yes |

Merge rules:
- Later layers can add entries or turn entries off by id, but can't edit them in place.
- `doctor` lists the effective set and which layer each entry came from.
- An overlay never writes a key that managed policy controls.

## Credentials: what agents can read

Agents need project secrets to build and debug, but whatever a model reads lands in its transcript, and managed org telemetry may export tool details. So personal login stores are denied, and `.env` files are shown **masked**: every key, and enough of each secret value to identify it, never the whole secret unless you approve.

| Kind | Examples | Claude Code | Codex |
|---|---|---|---|
| Personal login stores | `~/.ssh`, `~/.config/gh/hosts.yml`, `~/.netrc`, `~/.npmrc`, `~/.docker/config.json`, `~/.codex*/auth.json`. Machine-specific paths, such as account backups and loose credential notes, are listed in `local/overlay` | **Denied** to the Read tool and to shell reads Claude can parse (`cat`, `head`, `sed`). Programs that use these files (git, ssh, gh, npm, docker) still work, because they read the files themselves | **Denied** in the `snowy` permission profile only for files no command needs: the agents' auth files and the overlay's paths. A Codex deny is enforced by its sandbox, so denying `~/.ssh` or the `gh` token there would break git and gh inside Codex. For those, the instructions say not to print them |
| `.env` files | `.env`, `.env.local`, `.env.development`, … (`.env.example`, `.sample` and `.template` stay readable) | **Masked.** Direct reads of common `.env` names are denied, and the instructions point to `snowy env` | **Masked.** A PreToolUse hook turns direct reads (`cat .env`) into a pointer to `snowy env`. A sandbox deny would break your programs |
| Service configs | dbt profiles, Snowflake connection files, kube config, service-account files | Readable | Readable |
| Everything else | code, configs, logs | Readable | Readable |

- **`snowy env [file]`** prints every key. Non-secret values (`PORT=3000`, `NODE_ENV=dev`) appear in full. Secret-looking values (by key name, known prefixes such as `sk-` or `ghp_`, or high entropy) show only their first and last 4 characters and length (`sk-p…9f2c (164 chars)`), or just the length when shorter than 16 characters. Passwords inside URLs become `••••`. It also flags empty values, duplicate keys, and keys missing compared with `.env.example`.
- **`snowy env --reveal KEY`** prints one full value, and always asks you first (an `ask` rule in Claude, a `prompt` rule in Codex).
- **Programs are unaffected:** your app, tests and scripts still read the real `.env`.
- **snowy adds no copies.** The event log keeps no tool inputs or outputs, and turn snapshots skip gitignored files, which normally include `.env`.
- **A guardrail, not a vault.** The rules stop accidental reads. A script written to dump a file would still work.

## Migration: snowy takes over piece by piece

Each piece has a `legacy → shadow → on` switch, and each flip is a journaled change that `snowy switch <piece> legacy` reverts.

| # | Piece | Shadow means | "On" removes |
|---|---|---|---|
| 1 | Dead hooks | — | ccdeck (12 entries) and cc-status (10 entries) from `settings.json` |
| 2 | Pipeline | snowy hooks added beside the legacy hooks; events logged only | — |
| 3 | herdr state and notifications | Tokens written under a snowy source id; notifications to the log only | Nothing (herdr's own hook stays) |
| 4 | Turn snapshots | Records written, no UI | — |
| 5 | Instructions and skills | Generated files written to `--dry-run` paths and diffed against the live ones | The hand-made copies (backed up). snowy becomes canonical |
| 6 | Permissions | Rules printed, not applied | — (additive) |
| 7 | Work overlay | Overlay generated; diff against today's settings must be empty | Org bits that are mixed into personal files |

## Testing

| Layer | Test |
|---|---|
| Normalizers | **Recorded payloads** from both agents as fixtures (`test/fixtures/<agent>-<version>/<event>.json`, redacted at capture), with a golden normalized output for each. A new agent version means recording again, and the diffs show schema drift. |
| Generators | **Golden files.** `content/` plus a sample overlay must produce exactly `test/golden/{claude,codex}/…` (settings fragment, hooks.json, config.toml fragment, AGENTS.md, agent TOML, marketplaces). |
| Journal | An install → uninstall round trip in a throwaway `HOME` must restore files byte for byte. A second round trip runs with user edits made in between: only owned keys are removed. |
| Turn snapshots | Scripted temp repos covering an edit-tool change, a Bash edit, a user edit, a subagent, two parallel sessions, an interrupt, a non-git folder, LFS and big files, submodules, and a 30k-file timing check. The user's index and HEAD must be unchanged afterwards. |
| Hooks | `snowy doctor --bench` asserts p95 < 50 ms. A dead-daemon test checks that agents run unaffected (fail-open). |
| UI | VS Code: `@vscode/test-electron` (tree, diff commands, watcher). TUI: render snapshot tests. Claude mods: `claude plugin test`. |
| Skills | `claude plugin eval --no-publish` positive and near-miss cases, run on demand because they cost model usage. |

## Additions, ranked by value against effort (judged against the usage evidence)

The `/snowy:*` workflow commands ([07](07-workflow-commands.md)) are a requirement rather than an addition; they are built in Slice 3.

| Rank | Addition | Evidence | Value | Effort | Where |
|---|---|---|---|---|---|
| 1 | **Hook diet**: retire ccdeck and cc-status hooks | They save ~1–3 s per tool call and ~1.2 s per turn; both consumers are dead | very high | trivial | Slice 1 |
| 2 | **Credential-store deny rules** for both agents (§Credentials) | Login stores such as SSH keys and tokens sit in the home folder. Auto mode is the default, and managed telemetry can export tool details, so an accidental read can leave the machine. `.env` files are masked, not denied (D11) | high | small | Slice 1 (Claude), Slice 11 (Codex) |
| 3 | **Prune skills and plugins** | 164 of 184 skills and commands unused in 90 days. Listing is ~12.6k tokens, over budget. Duplicate Postman plugins. Broken cavecrew and caveman-explore | high | small | Slice 2 |
| 4 | **Per-turn Changed / Why / Check summaries** | Feeds review and the VS Code tree | high | small | Slice 5 |
| 5 | **Unified "needs input" notifications** | 2–9 sessions at once; herdr state is partly screen-scraped | high | small | Slice 7 |
| 6 | **`snowy new <task>`**: worktree + session + pane in one step | 0 linked worktrees, yet up to 9 parallel sessions in one checkout make mixed turns | medium-high | small | Slice 9 |
| 7 | **Hook health in `doctor`** | `contextctl` failed 73/73; 786 timeouts in a day went unnoticed | medium | small | Slice 1 |
| 8 | **`snowy stats`**: usage and cost across both agents | The inventory scripts already compute it; recalibrates thresholds | medium | small | Slice 12 |
| 9 | **Cross-agent second opinion** on a turn (`codex review` / `claude -p`) | Heavy Codex review use in Jul–Aug; Codex idle now | medium | medium | Slice 12 |
| 10 | **New-machine bootstrap** (`snowy install` on a clean Mac) | Requirement 1 ("one standard setup everywhere") | medium | medium | Slice 12 |
| 11 | **Skill trigger tests** (`claude plugin eval --no-publish`) | Trigger collisions (caveman-review vs code-review) | medium | medium (costs tokens) | Slice 12 |
| 12 | Claude mod "this turn" pane | Claude-only; the VS Code view covers it | low-medium | small | Slice 12 |
| 13 | Decision log (`docs/decisions/` + agent instruction) | No evidence of need yet | low | small | Later |
| 14 | CodeTour export of a turn | Low-maintenance extension | low | small | Later |
| 15 | Pi as a third agent | Optional cheap or local second opinions | low | small (plus API cost) | Deferred (D13) |

Dropped on 2026-12-08:
- **Handoff notes** between sessions or agents. You continue work with `/resume` (59× in 90 days), which restores the whole conversation, and FrontMan's handoffs were never shown to help.
- **A Herdr.app mod for the tree.** snowy is terminal-only (D4).

[CC-H] https://code.claude.com/docs/en/hooks (checked 2026-12-08). Measurements and inventory figures come from this machine on 2026-12-08; details are in `local/` (not published).
