# 05 · Feature B: per-turn change review in VS Code

## In plain terms

- **When you send a prompt,** snowy quietly records the state of every file in the repo. **When the agent finishes,** it records it again. The difference is exactly what that turn changed, including edits made through Bash and by subagents.
- **Where it's kept:** inside the repo's own `.git`, under hidden refs (`refs/snowy/…`). They aren't branches or commits on your branch, they don't show in `git log`, `git branch` or your remotes (`git log --all` and GUIs that list all refs do show them), they never touch your staging area or stash, and they aren't pushed. Git stores each file version once, so a snapshot costs only the new versions of changed files.
- **Next to it,** a small JSON record per turn (in `~/.local/state/snowy/turns/`): which files changed and by how much, who changed each (the agent, Bash, a subagent, another session, or you), the agent's "Changed / Why / Check" lines, and the first 80 characters of your prompt so you can recognize the turn. It stays on this machine.
- **How long:** 30 days, or 7 days after you mark the turn reviewed. Turns that changed nothing keep nothing. `snowy gc --all` removes everything.
- **What you see:** a list of turns in VS Code. Click one for its multi-file diff, then mark it reviewed.

## Conclusions

- **Build it thin.** Nothing existing shows "the files changed by *this* turn, in VS Code, for terminal sessions of both Claude Code and Codex" ([02 §Layer 4](02-landscape.md)). The building blocks are all verified (below).
- **The snapshot diff is the truth; tool events only explain it.** A turn's diff is `tree(stop) − tree(start)` of the whole worktree. Claude's `bashEditDiff`, its file-history rows, Codex `apply_patch` and subagent ids then say *who* made each change.
- **Shared checkouts are the normal case, not an edge case.** This machine has 0 linked worktrees, and up to 9 Claude sessions run at once in one checkout. Overlapping turns are flagged `mixed` and attributed file by file.
- **Pace-guard thresholds come from 382 real turns.** 53% of turns change no files and stay silent. The rest of the thresholds are in §Pace guard.

## Evidence used (from local inventory, aggregate only)

| Metric (Claude, 2026-10-29 → 12-07) | Value |
|---|---|
| Turns with 0 files changed | 52.6% |
| Files per changing turn: median / p75 / p90 / p95 | 2 / 7 / 17 / 25, counting Bash edits (2 / 4 / 12 / 22 without git pull or merge turns) |
| Lines changed per changing turn: median / p90 / p95 | 82 / 1,053 / 2,399 |
| Turns where Bash changed files that the edit tools didn't | 14%. **Edit-tool tracking alone misses them.** |
| Turn duration (active): median / p90 | 99 s / 13 min |
| Codex (all-time): files per changing turn, median / p90 | 4 / 21 |

## Capture

### The snapshot (verified with git 2.50.1 on 2026-12-08)

```sh
T=$(mktemp -u); cp -p "$(git rev-parse --git-path index)" "$T"  # inherit stat cache, untracked cache, fsmonitor; keep the mtime (racy git)
G="git -c core.hooksPath=/dev/null -c gc.auto=0"                   # no user hooks, no auto gc
printf '%s\0' . ':(exclude,attr:filter=lfs)' ':(exclude,literal)<untracked file >10MB>' |
  GIT_INDEX_FILE=$T $G add -A --ignore-errors --pathspec-from-file=- --pathspec-file-nul
tree=$(GIT_INDEX_FILE=$T $G write-tree); rm -f "$T"
c=$($G commit-tree --no-gpg-sign "$tree" -p <HEAD | start> -m "snowy <agent> <session> turn <n> start|stop")  # as snowy <snowy@localhost>
git update-ref refs/snowy/t/<session8>/<n>/{start|stop} "$c"
git diff-tree -r -M -z --numstat <start> <stop>
```

- **The user's repo state is untouched.** `.git/index`, HEAD, branch, reflog and stash are unchanged; only the temp index takes a lock.
- **Untracked files are captured; ignored files never are.** So `.env` and build output stay out.
- **Refs survive `git gc`.** Default push refspecs never push `refs/snowy/*`. `<session8>` is the first 8 hex digits of a v4 session id, the last 8 of a v7 one (Codex), else a sha256 prefix.
- **Keep the index's mtime on the copy.** Git re-checks "racily clean" entries only when they aren't older than the index; a fresh mtime hid same-size edits in 5 of 6 test runs.
- **Fast enough.** On a 30k-file repo a snapshot takes **0.2–0.5 s** with the copied index, against 40–82 s when rebuilt from HEAD.
- **Ruled out:**
  - `git stash create`: it misses untracked files and **rewrote the index** in testing.
  - Shadow `--git-dir`: it duplicates blobs and starts cold. It is kept only for non-git folders, later.
- **Any `git status` snowy runs uses `GIT_OPTIONAL_LOCKS=0`,** so it never rewrites the user's index.
- **Retention.** Refs are pruned 30 days after the turn, or 7 days after it is marked reviewed. Turns where `start == stop` keep no refs at all.

### When snapshots run (meeting the hook budget)

The hook itself takes about 5 ms; the snapshot runs in the daemon:
1. On **UserPromptSubmit**, the daemon starts the `start` snapshot for the session's worktree.
2. The model takes about 1 s or more before its first tool call, so the snapshot is normally done by then.
3. A **PreToolUse barrier** covers the rare fast case. PreToolUse waits only if that session's start snapshot is still running, capped at 2 s. That guarantees the baseline comes before the agent's first write, Bash included.
4. Snapshots are queued **per worktree**, so parallel sessions never race on git.

### Flow per agent

| Step | Claude Code 2.1.339 | Codex 0.174.0 |
|---|---|---|
| Turn opens | `UserPromptSubmit` → `turn.start` (session id, cwd, transcript path) | `UserPromptSubmit` → `turn.start` |
| Barrier and intent | `PreToolUse`: Edit, Write, MultiEdit, NotebookEdit and Bash, plus `mcp__*` writers | `PreToolUse`: `apply_patch` and `Bash` (`shell` and `exec` are model-side names) |
| Attribution | `PostToolUse`, including Bash's `tool_response.bashEditDiff`. At Stop, as a fallback, the turn's transcript slice: `toolUseResult.bashEditDiff` rows with the hook's `prompt_id`, and `subagents/agent-*.jsonl` | `PostToolUse` (`apply_patch` file headers, `turn_id`). At Stop, read the rollout `FileChange` items |
| Subagents | `SubagentStart` / `SubagentStop` (`agent_id`, `agent_type`) | `SubagentStart` / `SubagentStop`; rollouts with `parent_thread_id` |
| Turn closes | `Stop` → `stop` snapshot → diff → record. `StopFailure` closes it as `failed` | `Stop` → same |
| Interrupted | No interrupt event. Closed lazily at the next `UserPromptSubmit` (its start is the previous turn's stop), at `SessionEnd`, or after 10 min idle (up to 60 min while a tool call runs) → `interrupted` | `Interrupt` event → `interrupted` |
| Hook trust | settings.json `hooks` (managed policy permitting) | `~/.codex/hooks.json` needs a one-time trust approval in `/hooks`. snowy never uses `--dangerously-bypass-hook-trust`. |

### Attribution and flags

| Per file `by` | Source |
|---|---|
| `agent` | This session's main-thread tool events (Edit, Write, apply_patch) |
| `bash` | Claude `bashEditDiff` (PostToolUse or transcript); Codex exec + `FileChange`. Otherwise "changed while a Bash call ran" (its mtime falls in the call's window) |
| `subagent:<type>` | Subagent transcripts and hook `agent_id` |
| `session:<id>` | Another session's tool events in the same worktree inside this turn's window |
| `user` | Later: the VS Code extension logs saves (`onDidSaveTextDocument`) made during the turn. Until then these are `unknown` |
| `unknown` | Changed in the diff, but nothing above explains it |

Turn flags:
- `mixed`: the turn overlapped another session in the same worktree
- `git-sync`: a pull, merge or HEAD-moving checkout; always `quiet`
- `interrupted`, `failed`
- `oversized`: over the pace-guard thresholds below
- `partial`: the snapshot time budget was hit
- `submodule-dirty`: only the gitlink is recorded
- `non-git`: shadow repo (later; today non-git folders are skipped)

### Edge cases

| Case | Handling |
|---|---|
| Subagent edits | They land in the same worktree, so the snapshot includes them. They are tagged by subagent id and type, and rolled into the parent turn. |
| User edits during the turn | `unknown` (tagged `user` once VS Code save tracking lands), never silently blamed on the agent. Edits between turns land in no turn. |
| Interrupted turn | See the flow table. The record still shows what changed up to the interruption. |
| Parallel sessions, one worktree | One snapshot queue per worktree. Overlapping turns get `mixed` and per-file `session:<id>`. |
| Folder that isn't a git repo | Skipped today. Later: a shadow repo at `$XDG_DATA_HOME/snowy/shadow/<hash>.git` with default excludes (`node_modules`, `.venv`, `dist`, `.env*`) and a 200 MB cap. |
| Large repo | Snapshot budget 2 s, then the turn is marked `partial` and only tool-attributed files are listed. Untracked files over 10 MB and LFS paths are excluded. `snowy doctor` may *suggest* `feature.manyFiles`, but never sets it. |
| Submodules | Flagged. Recursive snapshots come later if needed. |

### Turn record (`$XDG_STATE_HOME/snowy/turns/<repoKey>/<session>-<n>.json`)

```json
{ "v": 1, "id": "01JF…", "agent": "claude", "session": "3fcc…", "turn": 7,
  "repo": { "root": "…", "worktree": "…", "branch": "main", "key": "a1b2c3" },
  "prompt": { "summary": "first 80 chars", "uuid": "Claude prompt_id or Codex turn_id" },
  "started": "…", "ended": "…", "end": "stop|interrupted|failed|timeout",
  "closed": "stop|failure|interrupt|next-prompt|session-end|idle", "timing": { "start_ms": 270, "stop_ms": 290 },
  "start": "<commit>", "stop": "<commit>", "refs": { "start": "refs/snowy/t/…/start", "stop": "…/stop" },
  "files": [ { "path": "src/x.ts", "status": "M", "add": 12, "del": 3, "by": ["agent"] } ],
  "subagents": [ { "id": "…", "type": "Explore", "files": 0 } ],
  "stats": { "files": 3, "add": 40, "del": 10, "tools": 12 },
  "flags": ["mixed"], "summary": { "changed": "…", "why": "…", "check": "…" },
  "level": "quiet|notice|warn|gate", "reviewed": null, "acked": null }
```

`summary` is taken from the agent's closing "Changed / Why / Check" block (see Pace guard). A renamed file also has `from`, and a binary one `binary: true`. Turn numbers continue after a daemon restart.

## Review surface: the "Snowy Turns" VS Code extension

| Need | Implementation (VS Code API verified 2026-12-08) |
|---|---|
| The right window | **One extension host per window.** Each window watches only `turns/<repoKey>/` for its own workspace folders, using a non-recursive `createFileSystemWatcher(RelativePattern(Uri.file(dir), '*.json'))`, and keeps the records whose `repo.worktree` is one of its worktrees, so linked worktrees go to their own windows. It creates the folder, and re-creates it after `snowy gc`. This needs no URI routing. A plain `vscode://` URI would go to the *active* window instead. |
| No window open for the repo | Each window writes a heartbeat to `$XDG_STATE_HOME/snowy/vscode/windows/`. If none covers the worktree and the turn changed files, the daemon writes a reveal request to `vscode/requests/` and runs `code <worktree>` right away, at most once per agent session. `code <folder>` focuses an existing window for that folder, and otherwise opens one. If you close that window (its heartbeat stops), snowy doesn't reopen it during the same agent session: new turns only raise the unreviewed count, and `r` in `snowy tree` or `snowy turns review` opens it on request. Auto-open is on by default; `"vscode": {"auto_open": false}` in `pipeline.json` turns it off (D7). |
| Turns tree | `createTreeView`: session → turn (badge: files, ±lines, flags) → file (status, `by`) |
| One file's diff | `vscode.diff(snowy-git:/<path>?c=<start>&r=<repo>, snowy-git:/<path>?c=<stop>&r=<repo>, title)`. A `TextDocumentContentProvider` runs `git cat-file blob`, which works in Restricted Mode. |
| The whole turn | `vscode.changes(title, [[label, original, modified], …])`, the multi-file diff editor (1.85+, on by default since 1.86). The fallback is a per-file `vscode.diff`. |
| Mark reviewed | A command that writes `reviewed {at}` to the record with an atomic rename. There is also "Mark all reviewed". |
| Unreviewed count | A status bar item, `$(git-compare) 2 unreviewed`. Clicking it opens the oldest unreviewed turn. |
| Auto-reveal | `snowy.turns.reveal`: `off` / `badge` / `reveal` (default) / `open`. Each adds to the one before: `badge` adds file badges, `reveal` selects new turns, `open` opens their diff. Turns that are `oversized` always open, unless `off`. |
| Touched files | A `FileDecorationProvider` badge on files changed by unreviewed turns: `T7`, then `12`, then `T` (VS Code allows 2 characters) |
| Trust | `capabilities.untrustedWorkspaces: { supported: "limited" }` |

**Claude "this turn" pane.** `/snowy:turn` (the snowy mod) opens a pane beside the chat with the session's turn: its files with +/− counts and the Changed / Why / Check lines, from `snowy turns last --session <id> --json`. While a turn runs it lists the files the edit tools touched; when it ends it shows snowy's record. With the daemon or turns off, it says so and does nothing else. In Codex, `$snowy:turn` shows the repo's newest Codex turn with `snowy turns list` and `show`.

## Pace guard

| Level | Threshold per turn (files *or* changed lines) | Share of changing turns | Action |
|---|---|---|---|
| quiet | < 8 files and < 400 lines | about 89% | Record only |
| notice | ≥ 8 or ≥ 400 (about p75–p80) | about 11% | Level flag on the turn's badge in VS Code, which opens the turn (herdr token: not yet) |
| warn | ≥ 15 or ≥ 1,000 (about p90) | about 6% | Once per turn, at the next prompt of the same session, the agent is told: "previous turn unreviewed and large; keep this one small" |
| gate (opt-in) | ≥ 25 or ≥ 2,500 (about p95) | about 3% | `snowy switch paceguard gate`. **Holds the session's next prompt** until the turn is marked reviewed. Override: `snowy turns ack`, or start the prompt with `!skip`, which acknowledges the turn (`acked`); the warning still comes |

- Git sync turns (pull, merge, checkout) are recognized and excluded. They cause the 50–207-file outliers.
- `snowy stats --recalibrate` proposes thresholds from the last 90 days: changing turns only, git syncs left out, both agents. Notice, warn and gate sit just above p80, p90 and p95, files and lines separately, and need at least 30 turns. `--apply` writes them to `pipeline.json` (`turns`) through the journal. The turns consumer re-reads them for every record. On 2026-12-09 it proposed 11/800, 20/1,600 and 48/2,600; not applied, because two days of eight-helper builds skew p95.
- Gate mechanics: in both agents, `UserPromptSubmit` can block (`decision: "block"` + reason, or exit 2), and its plain stdout becomes context for the model ([CC-H](https://code.claude.com/docs/en/hooks), [CX-H](https://learn.chatgpt.com/docs/hooks), checked 2026-12-08). The "warn" message goes in as context, and the gate is a block. The gate fails open if snowy is down.
- **Instructions to both agents** (a core instruction fragment):
  - Work in steps of about 8 files or 400 changed lines, split at natural boundaries.
  - Each step leaves the code working, with tests passing. A change that only works as a whole is done in one step, and the agent says why it is large.
  - End every turn that changed files with three lines: **Changed / Why / Check**.
  - The daemon stores those lines as the turn summary.

## Build vs adopt

**Build** snowy snapshots plus the extension: about two hook handlers and about 970 lines of extension code (400 of them a pure, unit-tested core). No existing tool covers both agents, Bash edits and shared checkouts ([02 §Layer 4](02-landscape.md#layer-4-vcs-for-agent-work-why-we-build-turn-snapshots)). Two are still used: Claude's checkpoints, read through transcript rows for attribution, and VS Code's "Last Turn" view for sessions continued in VS Code. Codex's `turn/diff/updated` could enrich Codex attribution later.

## MVP

1. **Snapshotter and records.** Daemon-side `turn.start` / `turn.stop` for both agents, in git repos only, with the PreToolUse barrier, `mixed` detection and the CLI `snowy turns list|show|diff|review`.
2. **Extension.** The Turns tree, per-file and whole-turn diffs, mark reviewed, the status bar count, per-window watchers, and opening VS Code when no window has the repo.
3. **Pace guard.** The notice and warn levels, the opt-in gate, plus the Changed / Why / Check instruction.

**Later:**
- shadow repos for non-git folders
- VS Code save tracking (`user`)
- a Claude mod pane
- CodeTour export
- the Codex `turn/diff` enrichment
- second-opinion review (another agent reviews the turn)

## Sources (all checked 2026-12-08)

- VS Code API and commands: https://code.visualstudio.com/api/references/commands · https://code.visualstudio.com/api/references/vscode-api · one extension host per window: https://code.visualstudio.com/blogs/2022/11/28/vscode-sandbox · folder-to-window matching: https://github.com/microsoft/vscode/blob/main/src/vs/platform/windows/electron-main/windowsMainService.ts · URI routing: https://github.com/microsoft/vscode/blob/main/src/vs/platform/url/common/urlIpc.ts · trust: https://code.visualstudio.com/api/extension-guides/workspace-trust · multi-diff: https://github.com/microsoft/vscode/issues/179000, https://code.visualstudio.com/updates/v1_86
- git: https://git-scm.com/docs/git#Documentation/git.txt-GITINDEXFILE · https://git-scm.com/docs/git-write-tree · https://git-scm.com/docs/git-commit-tree · https://git-scm.com/docs/git-update-ref · https://git-scm.com/docs/git-gc · https://git-scm.com/docs/git-stash · https://git-scm.com/docs/git-diff-tree · https://git-scm.com/docs/git#Documentation/git.txt-GITOPTIONALLOCKS
- Claude Code: https://code.claude.com/docs/en/hooks · https://code.claude.com/docs/en/checkpointing · https://code.claude.com/docs/en/vs-code
- Codex: https://learn.chatgpt.com/docs/hooks · https://learn.chatgpt.com/docs/app-server · ghost commits removed: https://github.com/openai/codex/pull/19481
- VS Code agent sessions: https://code.visualstudio.com/docs/agents/run/agents-window · https://code.visualstudio.com/docs/agents/run/review-code-edits
