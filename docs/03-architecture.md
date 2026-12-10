# 03 · Architecture

## Conclusions

- **Shape.** snowy is **a TypeScript CLI + daemon**, a **~200-line C hook client**, content in neutral formats, generators that write each agent's native config, and optional surface adapters (herdr, VS Code, TUI, Claude mods).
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

1. **One source of truth, native delivery.** Content lives once in the repo (`shared/` for both agents, `claude/` and `codex/` for one), and each agent gets its own format ([01](01-portability.md)).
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
 sessions    turns      notify     herdr        vscode,        event log
 (Feature A) (Feature B) (macOS)   (state)      paceguard      (redacted, rotating;
 (tokens)                                       (XDG state)    test fixtures)
   │            │                                   │
 snowy tree   refs/snowy/* in each repo        snowy VS Code extension (per window)
 (TUI, herdr pane)
```

## Repository layout

Target layout. Today's code lives in `src/{cli,core,env,daemon,pipeline,consumers,git,turns,tree,plans,review,scan,stats,new,bootstrap,turnpane}`, plus one folder per feature for its install pieces and doctor section, named by what it does (they were `src/sliceN/` until 2026-12-10): `safety` (Slice 1), `prune` (2), `plugin` (3), `turn-review` (6), `notify` (7), `sync` (9), `overlay` (10) and `codex` (11). Slices 4, 5 and 8 live in `pipeline`, `turns` and `tree`.

```
snowy-config/
  README.md  docs/  package.json  tsconfig.json  snowy.lock      # snowy.lock: linked skills; third-party ones pinned by repo, commit, tree SHA and license
  bin/snowy                       # sh launcher: checks Node ≥ 22.18, then runs src/cli/main.ts directly (type stripping, no build)
  src/
    cli/        install sync update doctor uninstall status stats switch backup turns tree
    daemon/     http (127.0.0.1) + unix socket server, normalizers, bus, per-worktree job queues
    pipeline/   snowy.event.v1 schema, claude.ts, codex.ts
    consumers/  sessions.ts turns.ts notify.ts herdr-state.ts vscode.ts paceguard.ts log.ts fixtures.ts
    gen/        claude.ts codex.ts  (instructions, skills, agents, hooks, mcp, permissions, status)
    journal/    backups, journal.jsonl, owned-keys manifest
    git/        snapshot.ts (temp index, write-tree, refs/snowy), diff.ts
  shim/snowy-hook.c  shim/snowy-hook.sh            # Codex client, plus a sh+curl fallback
  shared/     skills/<name>/   agents/<name>.md   evals/<case>/case.yaml   licenses/<upstream>/   permissions/   review/   routing.json
  claude/     disable-plugins.txt          codex/   deny.txt snowy.rules stale.txt tui.toml untrust.txt          herdr/   sidebar.toml
  claude/CLAUDE.md                # your global rules, for both agents (codex/AGENTS.md is generated from it); content/ until 2026-12-10
  plugins/{claude-plugin,codex-plugin}/     .claude-plugin/marketplace.json   .agents/plugins/marketplace.json
  adapters/  herdr-plugin/  claude-mods/  iterm2/ (later)
  vscode/    tui/    evals/
  test/      fixtures/{claude-2.1.339,codex-0.174.0}/   golden/{claude,codex}/   e2e/
  local/     (gitignored) overlay/{claude/settings.json,work-names.txt,herdr/sidebar-rules.toml,permissions/deny-read.txt,instructions/}
             machine.toml  inventory.*  evidence   # work-names.txt marks entries as work for capture and doctor; no work names in code
```

## Commands

| Command | Does | Writes outside the repo |
|---|---|---|
| `snowy install [--dry-run]` | Applies every built slice: 1–8, then 11, then 9; building `snowy-hook` with `cc` is part of Slice 4 | yes, journaled |
| `snowy sync [--dry-run] [--rebuild] [--replace a,b]` (Slice 9) | Regenerates the instructions blocks and skill links from `content/` plus the overlay, and refreshes the Slice 3 pieces that are on. Shows the diff; refuses hand-edited blocks and unowned files in link spots | yes, journaled |
| `snowy update` (Slice 9) | `git pull --ff-only`, then `snowy sync --rebuild` (`snowy gen`, hook client rebuild, sync) from the pulled code | yes, journaled |
| `snowy overlay capture [--dry-run]` (Slice 10) | Copies today's work entries in `~/.claude/settings.json` (those naming a line of `<overlay>/work-names.txt`) into `<overlay>/claude/settings.json`. Secret-looking env values stay in place, listed by name | no (the overlay folder only) |
| `snowy vendor herdr` (Slice 9) | Refreshes `shared/skills/herdr` and its `snowy.lock` pin from `herdr --skill` | in the repo only |
| `snowy doctor [--bench]` | Read-only checks:<br>• hooks wired exactly once per event<br>• no legacy chains double-firing<br>• hook p50/p95 from the event log<br>• daemon health<br>• managed-policy conflicts (`allowManagedHooksOnly`, `allowedHttpHookUrls`, Codex requirements)<br>• drift between `content/` and the live files, per target, with each entry's layer (Slice 9 section)<br>• every settings entry with its layer (core, personal, overlay), and work-looking entries outside the overlay, including in published `content/instructions` (Slice 10 section)<br>• Codex hook trust<br>• git snapshot speed | no |
| `snowy uninstall` | Reverts the journal in reverse order:<br>• restores a backup when the file still matches snowy's last write<br>• otherwise removes only owned keys and warns<br>Also stops the daemon | yes |
| `snowy switch <piece> on\|off [--dry-run]`, `snowy apply sliceN` | One piece, or a whole slice (below); `paceguard` also takes `gate`. `work-overlay` is the overlay step of `snowy sync`; `org-duplicates` (opt-in) turns off the org-synced copy of plugins also installed from their marketplace | yes, journaled |
| `snowy daemon start\|stop\|restart\|status` | The event daemon; hooks start it on demand | runtime files |
| `snowy gen`, `plans`, `scan`, `review`, `route`, `evals` | Workflow-command support ([07](07-workflow-commands.md)); `route` is read-only and runs `codex debug models`; `evals --run` keeps its reports in `~/.local/state/snowy/evals/` | in repos only |
| `snowy turns list\|show\|diff\|review\|ack\|last`, `snowy gc` | Turn records and snapshots ([05](05-turn-review.md)); `last --session <id>` is what the Claude "this turn" pane reads | records, `refs/snowy/*` |
| `snowy new <task> [--agent claude\|codex] [--base <ref>] [--no-agent] [--dry-run]` (Slice 12) | A branch and worktree named after the task, in herdr's worktrees folder; inside herdr also a pane with the agent started | the new worktree; herdr panes |
| `snowy backup list\|restore <id>` | Inspect and restore any single change | yes |
| `snowy tree`, `env`, `stats`; later `status` | Read-only UIs; `stats --recalibrate --apply` writes the pace thresholds, journaled | no |

## State (XDG; macOS defaults when the variables are unset)

| Kind | Location | Contents |
|---|---|---|
| Config | `$XDG_CONFIG_HOME/snowy/pipeline.json` (`~/.config/snowy`) | daemon port, consumer switches, turn thresholds, `vscode.auto_open`, `paceguard.gate`, `notify` settings |
| Data | `$XDG_DATA_HOME/snowy/` (`~/.local/share/snowy`) | `journal.jsonl`, `backups/<ts>/`, `owned.json`, `vscode-extension.json`; later `shadow/` repos for non-git folders |
| State | `$XDG_STATE_HOME/snowy/` (`~/.local/state/snowy`) | `events/<date>.jsonl` (redacted), `daemon.log`, `fixtures/`, `sessions/` (with `forks/`), `turns/<repoKey>/`, `turns-repos.json`, `turns-snapshots.jsonl`, `vscode/{windows,requests}/`, `herdr/{state,sidebar}.json`, `notify/<date>.jsonl`, `asks/<date>.md` |
| Runtime | `$SNOWY_RUNTIME_DIR`, else `$XDG_RUNTIME_DIR/snowy/`, else `$TMPDIR/snowy-$UID/` | `snowy.sock`, `port`, `daemon.pid`, `daemon.crashed` |
| Cache | `$XDG_CACHE_HOME/snowy/` | CISA KEV feed and OSV results for `snowy scan deps` |
| In each repo | `refs/snowy/t/<session8>/<n>/{start,stop}` | turn snapshots, pruned after 30 days ([05](05-turn-review.md)) |
| | `.snowy/` (excluded in `.git/info/exclude`) | plans, reviews, waivers ([07](07-workflow-commands.md)) |

## Language and runtime

| Part | Choice | Why |
|---|---|---|
| CLI, daemon, generators, TUI, VS Code extension, herdr plugin, Claude mods | **TypeScript on Node ≥ 22.18** (runs `.ts` directly) | It's the user's stack (FrontMan, agent-board, herdr-app mods). The VS Code extension and Claude mods must be TS/JS anyway, so the event, turn and session types are shared everywhere. Node's startup cost doesn't matter for a long-running daemon or a UI. |
| Codex hook client | **C (~200 lines), built at install with the system `cc`** | Apple clang is present; Go, Rust and Zig aren't. A tiny binary starts in about 3 ms. A POSIX `sh` + `curl --unix-socket` fallback (31 ms p50, 44 ms p95) covers machines without `cc`. |
| Claude hook transport | **`http` hook → `http://127.0.0.1:47615/v1/hook/claude/<event>`** | No spawn at all [CC-H]. Fails open on connection errors unless `onFailure: block`. `allowedHttpHookUrls: ["http://127.0.0.1:*"]` is set in snowy's user settings. The port is fixed (change it in `pipeline.json`, then `snowy switch pipeline on` again), because http hook URLs don't expand env vars. Terminal ids travel as headers through `allowedEnvVars`. |
| Daemon start | **On demand.** Every Codex event, and Claude's `SessionStart` and `UserPromptSubmit`, go through `snowy-hook` as command hooks (~10 ms). The client starts the daemon (detached) if its socket is missing, then delivers the event. So the first session starts it, a crash is repaired by the next prompt without losing that turn's start snapshot, and it exits after 2 h idle with no live sessions. **A crash is never silent:** when the client finds a pid file with no live process, it alerts you (a notification, plus a one-line message in the agent: when it was last alive and whether the restart worked) and offers a retry (`snowy daemon start`, or simply the next prompt). Work is never blocked. | No OS service to install or remove (D5). |

**Latency budget: p95 < 50 ms per hook as the agent sees it.**

| Path | Budget | How it's met |
|---|---|---|
| Claude, observe-only events (`http`) | ≤ 5 ms | The daemon enqueues the work and replies `204` before doing it |
| Claude `SessionStart` and `UserPromptSubmit` | ≤ 15 ms | The C client, run in exec form (`command` + `args`, no shell); it also restarts the daemon if needed |
| Codex, observe-only | ≤ 15 ms | Codex runs hooks through `$SHELL -lc` by default (to confirm live; a login zsh costs ~35–40 ms) + the C client (~3 ms) + a socket write. `PostToolUse` is `async: true`. The command string stays byte-stable, so Codex trust never needs re-approving. |
| `PreToolUse` barrier | ≤ 5 ms normally, ≤ 2 s worst case | It waits only while that session's `turn.start` snapshot is still running |
| Pace guard (`UserPromptSubmit`) | ≤ 15 ms | The same command hook; the daemon reads this session's latest turn records (500 ms deadline, fails open) |

Proof: the client stamps its own start time and the daemon logs receive and reply times. `snowy doctor --bench` replays 200 fixture events. Measured on this Mac: p95 0.8 ms for http, 3.3 ms for the C client, 8.4 ms for the client through `sh -c`.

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
  "tool": { "name": "Edit", "class": "edit|bash|read|mcp|agent|other", "files": ["…"], "use_id": "…", "mcp_server": null },
  "term": { "herdr_pane": "w2:p1", "iterm_session": null, "tmux_pane": null, "tty": "…" },
  "timing": { "client_start": "…", "recv": "…", "reply_ms": 0 },
  "detail": { "source": "startup" }, "text": { "prompt": { "sha": "…", "len": 42 } }, "unknown": [] }
```

- **Normalizers** map each agent's events onto these names (the table in [01](01-portability.md)). Unknown events and fields are kept as `native` and counted. `doctor` flags them after an agent update.
- **Ordering:** `seq` counts events per session. herdr's `seq` is a µs clock taken in processing order, because herdr keys it by pane and source and the envelope's `seq` restarts with each daemon and session. Each worktree has its own serial queue for git jobs.
- **Sync replies:** consumers may answer a hook before the daemon replies (context, block, system message), within a deadline of at most 2 s. Merge rules and the per-agent mapping are in [`src/consumers/README.md`](../src/consumers/README.md).
- **Backpressure:** each consumer has a bounded queue. A slow consumer drops events and counts the drops; it never blocks a hook.
- **Redaction:** prompts, tool inputs and outputs never reach the event log, which keeps only hashes, file paths, tool names and counts. A per-agent recorder for raw fixtures is off by default and redacts before it writes.

**Consumers**, each behind its own switch:

| Consumer | Replaces or adds | Output |
|---|---|---|
| `sessions` | (new) Feature A model | `sessions/*.json` plus an in-memory graph, served at `GET /v1/tree` and as an NDJSON stream. herdr sidebar tokens through `pane.report_metadata` ([04 §Surfaces](04-session-tree.md#surfaces)) |
| `turns` | (new) Feature B | `refs/snowy/*`, `turns/<repoKey>/*.json` |
| `notify` | Today, alerts come from ccdeck, iTerm2 and herdr separately. This makes them one | One silent "needs input" notification per session state change, sent to herdr `notification.show` if available, else macOS. At most one per session per 30 s, skipped when you're focused on that pane, and left to herdr where herdr's `[ui.toast]` popups already show it |
| `herdr` | Adds to `herdr-agent-state.sh` without replacing it | `pane.report_agent` (source `snowy`) for blocked/idle/working, which keeps a pane `working` while subagents run. herdr 0.9.5 ignores it on panes whose session identity herdr's own hook reported (every pane where that hook runs); snowy defers there and `doctor` lists them. Releases with `pane.release_agent` on `session.end`, switch-off and daemon stop; never `clear_agent_authority`, which would drop herdr's resume identity |
| `vscode`, `paceguard` | (new) Feature B | Open VS Code for a turn no window shows; warn or gate the next prompt after a large unreviewed turn ([05](05-turn-review.md)) |
| `iterm2` (later) | `cc-status` | Status via `it2` or OSC sequences, for when iTerm2 is the host again |
| `log`, `fixtures` | (new) | Redacted daily NDJSON, kept 30 days; `fixtures` (off) records redacted native payloads for tests |

## Layering

| Layer | Lives in | Examples | Published? |
|---|---|---|---|
| Managed org policy | `remote-settings.json`, `policy-limits.json`, managed builtin plugin, Codex cloud requirements | telemetry export, denied features, model policy | Never touched |
| Work overlay | `local/overlay/` | org marketplaces and plugins, org MCP and connectors, work `autoMode.environment` rules, work env vars, work memories, sidebar color rules that name projects | Never (gitignored) |
| Personal | `content/` with `personal: true` (`"source": "personal"` in `snowy.lock` for a skill) | your own skills (none today; the layer stays for new ones), your herdr palette and keys | Yes |
| Core | `content/` | instructions, credential-store deny rules, the pipeline, turn review, session tree, small-steps contract | Yes |

Merge rules:
- Later layers can add entries or turn entries off by id, but can't edit them in place.
- `doctor` lists the effective set and which layer each entry came from.
- An overlay never writes a key that managed policy controls.
- The overlay owns the entries it lists. An entry already present with the overlay's value is taken over without a write. An entry present with another value is refused, never edited. An entry the overlay drops is removed only if it still has the value snowy wrote. Secret-looking env values are never copied into the overlay; their names are listed under `keptInPlace`.

Instructions come from one file, `claude/CLAUDE.md` (`codex/AGENTS.md` is generated from it for reading), then in a work home the overlay's `local/overlay/instructions/{global,<agent>}.md`. Since 2026-12-10 `snowy sync` writes `~/.claude/CLAUDE.md` and every Codex home's `AGENTS.md` whole, under a header line: a file holding only snowy's old marked blocks is replaced, a file with other text is replaced with a warning (the backup keeps it), and a file edited by hand since snowy wrote it is refused. The env, attribution and turn-size rules are sections of `claude/CLAUDE.md`, no longer blocks owned by their switches. `snowy doctor` lists every source with its layer.

## Credentials: what agents can read

Agents need project secrets to build and debug, but whatever a model reads lands in its transcript, and managed org telemetry may export tool details. So personal login stores are denied, and `.env` files are shown **masked**: every key, and enough of each secret value to identify it, never the whole secret unless you approve.

| Kind | Examples | Claude Code | Codex |
|---|---|---|---|
| Personal login stores | `~/.ssh`, `~/.config/gh/hosts.yml`, `~/.netrc`, `~/.npmrc`, `~/.docker/config.json`, `~/.codex*/auth.json`. Machine-specific paths, such as account backups and loose credential notes, are listed in `local/overlay` | **Denied** to the Read tool and to shell reads Claude can parse (`cat`, `head`, `sed`). Programs that use these files (git, ssh, gh, npm, docker) still work, because they read the files themselves | **Denied** in the `snowy` permission profile only for files no command needs: the agents' auth files and the overlay's paths. A Codex deny is enforced by its sandbox, so denying `~/.ssh` or the `gh` token there would break git and gh inside Codex. For those, the instructions say not to print them. (Codex 0.175 keeps deny-read rules even for commands you approve to run outside the sandbox, and once any exists, `allow` rules no longer skip the sandbox) |
| `.env` files | `.env`, `.env.local`, `.env.development`, … (`.env.example`, `.sample` and `.template` stay readable) | **Masked.** Direct reads of common `.env` names are denied, and the instructions point to `snowy env` | **Masked.** snowy's `envguard` consumer answers Codex's PreToolUse: direct reads (`cat .env`, `sed -n … .env`, `bash -c 'cat .env'`) are denied with a pointer to `snowy env`. A sandbox deny would break your programs. The personal home is covered once it has snowy's hooks |
| Service configs | dbt profiles, Snowflake connection files, kube config, service-account files | Readable | Readable |
| Everything else | code, configs, logs | Readable | Readable |

- **`snowy env [file]`** prints every key. Non-secret values (`PORT=3000`, `NODE_ENV=dev`) appear in full. Secret-looking values (by key name, known prefixes such as `sk-` or `ghp_`, or high entropy) show only their first and last 4 characters and length (`sk-p…9f2c (164 chars)`), or just the length when shorter than 16 characters. Passwords inside URLs become `••••`. It also flags empty values, duplicate keys, and keys missing compared with `.env.example`.
- **`snowy env --reveal KEY`** prints one full value. Claude asks you first (an `ask` rule). Codex never runs it: a `forbidden` rule in `rules/snowy.rules` (both Codex homes) blocks it without asking anyone, so no approval, yours or the automatic reviewer's, prints a secret into a Codex session. The agent asks you to run it in your own shell, and the `.env` guard denies the spellings the rule can't match.
- **Programs are unaffected:** your app, tests and scripts still read the real `.env`.
- **snowy adds no copies.** The event log keeps no tool inputs or outputs, and turn snapshots skip gitignored files, which normally include `.env`.
- **A guardrail, not a vault.** The rules stop accidental reads. A script written to dump a file would still work.

## Migration: snowy takes over piece by piece

Each piece moves `legacy → shadow → on`. Each step is a journaled `snowy switch <piece> on`, and `snowy switch <piece> off` reverts it.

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
| Normalizers | **Payload fixtures** for both agents (`test/fixtures/<agent>-<version>/<event>.json`), with a golden normalized output for each. Today's are synthetic, built from the documented schemas; the `fixtures` consumer records real ones, redacted at capture. A new agent version means recording again, and the diffs show schema drift. |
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
| 6 | **`snowy new <task>`**: worktree + session + pane in one step | 0 linked worktrees, yet up to 9 parallel sessions in one checkout make mixed turns | medium-high | small | Slice 12 (built 2026-12-09) |
| 7 | **Hook health in `doctor`** | `contextctl` failed 73/73; 786 timeouts in a day went unnoticed | medium | small | Slice 1 |
| 8 | **`snowy stats`**: usage and tokens across both agents (no cost: no dated price list to cite) | The inventory scripts already compute it; recalibrates thresholds | medium | small | Slice 12 (built 2026-12-09) |
| 9 | **Cross-agent second opinion** on a turn (`codex review` / `claude -p`) | Heavy Codex review use in Jul–Aug; Codex idle now | medium | medium | Slice 12 (built 2026-12-09: `snowy review cross --turn`) |
| 10 | **New-machine bootstrap** (`snowy install` on a clean Mac) | Requirement 1 ("one standard setup everywhere") | medium | medium | Slice 12 |
| 11 | **Skill trigger tests** (`claude plugin eval --no-publish`) | Trigger collisions (caveman-review vs code-review) | medium | medium (costs tokens) | Slice 12 (built 2026-12-09: `content/evals/`, `snowy evals`) |
| 12 | Claude mod "this turn" pane | Claude-only; the VS Code view covers it | low-medium | small | Slice 12 (built 2026-12-09: `/snowy:turn`) |
| 13 | Decision log (`docs/decisions/` + agent instruction) | No evidence of need yet | low | small | Later |
| 14 | CodeTour export of a turn | Low-maintenance extension | low | small | Later |
| 15 | Pi as a third agent | Optional cheap or local second opinions | low | small (plus API cost) | Deferred (D13) |

`snowy new <task>` makes the branch `<slug>` and the worktree `~/.herdr/worktrees/<repo>/<slug>` (herdr's `[worktrees] directory`, the folder its own new-worktree key uses; outside every repo, so `.gitignore` is never touched). Inside herdr it opens that worktree's workspace (`herdr worktree open`) and starts the agent in its pane (`herdr agent start`); outside it prints the `cd` and agent command. It refuses when the branch or folder exists; a dirty base is fine.

Dropped on 2026-12-08:
- **Handoff notes** between sessions or agents. You continue work with `/resume` (59× in 90 days), which restores the whole conversation, and FrontMan's handoffs were never shown to help.
- **A Herdr.app mod for the tree.** snowy is terminal-only (D4).

[CC-H] https://code.claude.com/docs/en/hooks (checked 2026-12-08). Measurements and inventory figures come from this machine on 2026-12-08; details are in `local/` (not published).
