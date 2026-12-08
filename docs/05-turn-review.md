# 05 · Feature B: per-turn change review in VS Code

## In plain terms

- **When you send a prompt,** snowy quietly records the state of every file in the repo. **When the agent finishes,** it records it again. The difference is exactly what that turn changed, including edits made through Bash and by subagents.
- **Where it's kept:** inside the repo's own `.git`, under hidden refs (`refs/snowy/…`). They aren't branches or commits on your branch, they don't show in `git log` or `git branch`, they never touch your staging area or stash, and they aren't pushed. Git stores each file version once, so a snapshot costs only the new versions of changed files.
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
T=$(mktemp -u); cp "$(git rev-parse --git-path index)" "$T"     # inherit stat cache, untracked cache, fsmonitor
GIT_INDEX_FILE=$T git add -A -- . ':(exclude)<untracked >10MB, LFS paths>'
tree=$(GIT_INDEX_FILE=$T git write-tree); rm -f "$T"
c=$(git commit-tree "$tree" -p <HEAD | start> -m "snowy <agent> <session> turn <n> start|stop")
git update-ref refs/snowy/t/<session8>/<n>/{start|stop} "$c"
git diff-tree -r -M -z --numstat <start> <stop>
```

- **The user's repo state is untouched.** `.git/index`, HEAD, branch, reflog and stash are unchanged; only the temp index takes a lock.
- **Untracked files are captured; ignored files never are.** So `.env` and build output stay out.
- **Refs survive `git gc`.** Default push refspecs never push `refs/snowy/*`.
- **Fast enough.** On a 30k-file repo a snapshot takes **0.2–0.5 s** with the copied index, against 40–82 s when rebuilt from HEAD.
- **Ruled out:**
  - `git stash create`: it misses untracked files and **rewrote the index** in testing.
  - Shadow `--git-dir`: it duplicates blobs and starts cold. It is kept only for non-git folders.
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
| Barrier and intent | `PreToolUse`: Edit, Write, MultiEdit, NotebookEdit and Bash, plus `mcp__*` writers | `PreToolUse`: `apply_patch`, shell, `exec` |
| Attribution | `PostToolUse`. At Stop, read the turn's transcript slice: Edit/Write paths, `toolUseResult.bashEditDiff`, `file-history-snapshot` rows keyed by the prompt's `messageId`, and `subagents/agent-*.jsonl` | `PostToolUse` (`apply_patch` file headers, `turn_id`). At Stop, read the rollout `FileChange` items |
| Subagents | `SubagentStart` / `SubagentStop` (`agent_id`, `agent_type`) | `SubagentStart` / `SubagentStop`; rollouts with `parent_thread_id` |
| Turn closes | `Stop` → `stop` snapshot → diff → record. `StopFailure` closes it as `failed` | `Stop` → same |
| Interrupted | No interrupt event. Closed lazily at the next `UserPromptSubmit` (its start is the previous turn's stop), at `SessionEnd`, or after 10 min idle → `interrupted` | `Interrupt` event → `interrupted` |
| Hook trust | settings.json `hooks` (managed policy permitting) | `~/.codex/hooks.json` needs a one-time trust approval in `/hooks`. snowy never uses `--dangerously-bypass-hook-trust`. |

### Attribution and flags

| Per file `by` | Source |
|---|---|
| `agent` | This session's main-thread tool events (Edit, Write, apply_patch) |
| `bash` | Claude `bashEditDiff`; Codex exec + `FileChange`. Otherwise "changed while a Bash call ran" |
| `subagent:<type>` | Subagent transcripts and hook `agent_id` |
| `session:<id>` | Another session's tool events in the same worktree inside this turn's window |
| `user` | The VS Code extension logs saves (`onDidSaveTextDocument`) made during the turn |
| `unknown` | Changed in the diff, but nothing above explains it |

Turn flags:
- `mixed`: the turn overlapped another session in the same worktree
- `interrupted`, `failed`
- `oversized`: over the pace-guard thresholds below
- `partial`: the snapshot time budget was hit
- `submodule-dirty`: only the gitlink is recorded
- `non-git`: shadow repo

### Edge cases

| Case | Handling |
|---|---|
| Subagent edits | They land in the same worktree, so the snapshot includes them. They are tagged by subagent id and type, and rolled into the parent turn. |
| User edits during the turn | Tagged `user` from VS Code save events. Anything else unexplained is `unknown`, never silently blamed on the agent. |
| Interrupted turn | See the flow table. The record still shows what changed up to the interruption. |
| Parallel sessions, one worktree | One snapshot queue per worktree. Overlapping turns get `mixed` and per-file `session:<id>`. The tree view and the doctor suggest `claude -w` / `codex --worktree` when overlap is frequent. |
| Folder that isn't a git repo | A shadow repo at `$XDG_DATA_HOME/snowy/shadow/<hash>.git` with default excludes (`node_modules`, `.venv`, `dist`, `.env*`) and a 200 MB cap, else `skip`. |
| Large repo | Snapshot budget 2 s, then the turn is marked `partial` and only tool-attributed files are listed. Untracked files over 10 MB and LFS paths are excluded. `snowy doctor` may *suggest* `feature.manyFiles`, but never sets it. |
| Submodules | Flagged. Recursive snapshots come later if needed. |

### Turn record (`$XDG_STATE_HOME/snowy/turns/<repoKey>/<session>-<n>.json`)

```json
{ "v": 1, "id": "01JF…", "agent": "claude", "session": "3fcc…", "turn": 7,
  "repo": { "root": "…", "worktree": "…", "branch": "main", "key": "a1b2c3" },
  "prompt": { "summary": "first 80 chars", "uuid": "…" },
  "started": "…", "ended": "…", "end": "stop|interrupted|failed|timeout",
  "start": "<commit>", "stop": "<commit>",
  "files": [ { "path": "src/x.ts", "status": "M", "add": 12, "del": 3, "by": ["agent"] } ],
  "subagents": [ { "id": "…", "type": "Explore", "files": 0 } ],
  "stats": { "files": 3, "add": 40, "del": 10, "tools": 12 },
  "flags": ["mixed"], "summary": { "changed": "…", "why": "…", "check": "…" },
  "reviewed": null }
```

`summary` is taken from the agent's closing "Changed / Why / Check" block (see Pace guard).

## Review surface: the "Snowy Turns" VS Code extension

| Need | Implementation (VS Code API verified 2026-12-08) |
|---|---|
| The right window | **One extension host per window.** Each window watches only `turns/<repoKey>/` for its own workspace folders, using a non-recursive `createFileSystemWatcher(RelativePattern(Uri.file(dir), '*.json'))`. This needs no URI routing. A plain `vscode://` URI would go to the *active* window instead. |
| No window open for the repo | Each window writes a heartbeat to `$XDG_STATE_HOME/snowy/vscode/windows/`. If none covers the repo and the turn changed files, the daemon runs `code <repo-root>` right away. `code <folder>` focuses an existing window for that folder, and otherwise opens one. If you close that window (its heartbeat stops), snowy doesn't reopen it during the same agent session: new turns only raise the unreviewed count, and `r` in `snowy tree` or `snowy turns review` opens it on request. Auto-open is on by default; `auto_open = false` in snowy's config turns it off (D7). |
| Turns tree | `createTreeView`: session → turn (badge: files, ±lines, flags) → file (status, `by`) |
| One file's diff | `vscode.diff(snowy-git:<start>:<path>, snowy-git:<stop>:<path>, title)`. A `TextDocumentContentProvider` runs `git cat-file blob`, which works in Restricted Mode. |
| The whole turn | `vscode.changes(title, [[label, original, modified], …])`, the multi-file diff editor (1.85+, on by default since 1.86). The fallback is a per-file `vscode.diff`. |
| Mark reviewed | A command that writes `reviewed {at}` to the record with an atomic rename. There is also "Mark all reviewed". |
| Unreviewed count | A status bar item, `$(git-compare) 2 unreviewed`. Clicking it opens the oldest unreviewed turn. |
| Auto-reveal | `snowy.turns.reveal`: `off` / `badge` / `reveal` (default) / `open`. Turns that are `oversized` always open. |
| Touched files | A `FileDecorationProvider` badge ("T7") on files changed by unreviewed turns |
| Trust | `capabilities.untrustedWorkspaces: "limited"` |

## Pace guard

| Level | Threshold per turn (files *or* changed lines) | Share of changing turns | Action |
|---|---|---|---|
| quiet | < 8 files and < 400 lines | about 89% | Record only |
| notice | ≥ 8 or ≥ 400 (about p75–p80) | about 11% | Badge in VS Code and in the herdr token |
| warn | ≥ 15 or ≥ 1,000 (about p90) | about 6% | Turn opens automatically. At the next prompt the agent is told: "previous turn unreviewed and large; keep this one small" |
| gate (opt-in) | ≥ 25 or ≥ 2,500 (about p95) | about 3% | **Hold the next prompt** until the turn is marked reviewed. Override: `snowy turns ack`, or start the prompt with `!skip` |

- Git sync turns (pull, merge, checkout) are recognized and excluded. They cause the 50–207-file outliers.
- `snowy stats --recalibrate` recomputes the thresholds from the last 90 days.
- Gate mechanics: in both agents, `UserPromptSubmit` can block (`decision: "block"` + reason, or exit 2), and its plain stdout becomes context for the model ([CC-H](https://code.claude.com/docs/en/hooks), [CX-H](https://learn.chatgpt.com/docs/hooks), checked 2026-12-08). The "warn" message goes in as context, and the gate is a block. The gate fails open if snowy is down.
- **Instructions to both agents** (a core instruction fragment):
  - Work in steps of at most about 8 files or 400 lines.
  - End every turn that changed files with three lines: **Changed / Why / Check**.
  - The daemon stores those lines as the turn summary.

## Build vs adopt

| Option | Verdict |
|---|---|
| VS Code Changes view, "Last Turn" | It covers only turns VS Code ran itself, and the user's turns run in the terminal. Keep it for sessions continued in VS Code. |
| Claude checkpoints and `/diff` | Claude only, edit tools only, and no hook API. **Reused for attribution** through transcript rows. |
| Codex `turn/diff/updated` | An app-server event only. It could enrich Codex attribution later. |
| GitButler, jj, Entire, PromptVC | Hooks removed, detached HEAD, refs pushed by default, or abandoned (respectively) |
| **snowy snapshots + extension** | **Build.** About two hook handlers plus 300–500 lines of extension code. It covers both agents, Bash edits and shared checkouts. |

## MVP

1. **Snapshotter and records.** Daemon-side `turn.start` / `turn.stop` for both agents, in git repos only, with the PreToolUse barrier, `mixed` detection and the CLI `snowy turns list|show|diff|review`.
2. **Extension.** The Turns tree, per-file and whole-turn diffs, mark reviewed, the status bar count, per-window watchers, and opening VS Code when no window has the repo.
3. **Pace guard.** The notice and warn levels, plus the Changed / Why / Check instruction.

**Later:**
- the opt-in gate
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
