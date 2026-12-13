# 06 · Roadmap and rollout

`snowy install` applies Slices 1–8, then Codex parity (11), then sync (9). Sync refreshes enabled workflow pieces and applies the private overlay (10). The sidebar and duplicate-plugin switches are opt-in. Use `snowy doctor` to check a particular home's state.

Snowy backs up existing files and records its changes in the journal under `$XDG_DATA_HOME/snowy`. Use `snowy switch <piece> off` to undo one piece or `snowy uninstall` to walk the journal backwards. The architecture guide covers owned files, native formats and the command interface. [Architecture](03-architecture.md) · [Decisions](SUMMARY.md)

| Slice | Delivered | Rollout checks and rollback details |
|---|---|---|
| 1 · Safety | Dec 8. Removed the 12 ccdeck and 10 cc-status hooks. Added Claude read-deny rules, dotenv masking and the CLI journal. | Doctor verified zero legacy hooks. Round trips restore owned entries and preserve later edits. Finder can put trashed leftovers back. |
| 2 · Pruning | Dec 8. Retired unused skills, plugins and bootstrap leftovers. Kept the eight linked skills and PR attribution policy. | Doctor estimated a drop from 12.9k to 8.5k listing tokens at rollout. The removal list is in `shared/skills/remove.txt` and the plugin list in `claude/disable-plugins.txt`. Moved folders have backups. |
| 3 · Workflows | Dec 8. Both agents load the snowy plugin. Plans, scanners, review and waivers share the repo-local `.snowy/` directory. [Workflow commands](07-workflow-commands.md) | Generated files have goldens and a drift check. Scanner tests use recorded inputs. Each agent manages its own plugin cache. |
| 4 · Event pipeline | Dec 8. Installed the daemon, hook client and per-agent event wiring. The personal Codex home followed Dec 9. | Load, deadline, transport and redaction tests cover both agents. The rollout fixture bench measured 0.8 ms HTTP and 3.3 ms C-client p95. Switching off the pipeline stops the daemon. |
| 5 · Turn snapshots | Dec 8. Captures turn boundaries, attributes edits and writes records and Git refs. [Turn capture](05-turn-review.md) | A 30k-file repo gave 250–340 ms snapshots at rollout. Parallel edits, interrupts, large files, LFS and submodules have coverage. Switching off preserves snapshots. `snowy gc --all` removes them. |
| 6 · Review and pace | Dec 8. Added the Snowy Turns VS Code extension, opener and opt-in pace gate. [Pace guard](05-turn-review.md#pace-guard) | Isolated extension tests covered diffs, watchers, review and window selection. The opener and gate also have HTTP tests. Switching off removes an extension installed by snowy. |
| 7 · Pane state and notifications | Dec 8. Reports session state to Herdr and delivers rate-limited notifications. | Socket and notifier tests cover identity deferral, sequence order, restart, focus and duplicate suppression. Switching off pane reporting hands tracked panes back to Herdr. |
| 8 · Session tree | Dec 8. Added the graph, tree, Herdr plugin and tab-bar summary. [Session tree](04-session-tree.md) | Golden frames at 44 and 66 columns cover color, monochrome, folding and lane limits. Switching off unlinks the plugin and restores Herdr config. |
| 8c · Sidebar markers | Dec 9. Added fork, subagent and unreviewed-turn markers with the layout in `herdr/sidebar.toml`. | A config check precedes reload. Partial, failed or missing replies trigger rollback. Tests cover later user edits and a rewritten sidebar block. |
| 8d · Sidebar tree | Dec 9. Added fork ordering, up to three subagent rows and a turn line to the Agents list. | Golden rows and socket tests cover restarts, stale subagents, moved panes and detached forks. Switching off releases the view and restores the saved order flag. |
| 9 · Sync | Dec 9. Sync links pinned skills and refreshes enabled pieces. Since Dec 10 it writes whole global instruction files from `claude/CLAUDE.md`, with extra rules in work homes. | Goldens cover the generated instructions and pins. The first replacement backs up foreign text. Later hand edits cause a refusal. Repeated sync journals nothing when current. |
| 10 · Work overlay | Dec 9. Private settings live in `local/overlay/`. Capture leaves secret-looking values in place. | Tests cover adopting matching entries without changing their bytes, respecting managed policy, drift refusal and undo. |
| 11 · Codex homes | Dec 9. Uses `codex/` for permission rules, trust cleanup and TUI settings in both homes. Installs the `codexp` launcher. | Golden configs cover existing tables and user edits. Each home trusts its own hook entries. The overlay's untrust list applies to both homes. |
| 12 · Bootstrap and additions | Dec 9. Added clean-home installation checks, aggregate stats, threshold recalibration, cross-review of one turn, skill evals, `snowy new` and the Claude turn pane. | Fresh-clone tests exercise bare, agent-initialized and Herdr-equipped homes through preview, install, doctor, sync and uninstall. Recalibration writes only with `--apply`. Evals check structure locally and run models on request. |
| 13 · Keeping current | Planned Dec 12, not built. `snowy outdated` reports what snowy depends on; `snowy bump` updates repo pins through a PR. [Keeping current](08-keeping-current.md) | Each of its eight steps has a check. Home tools are only reported; their own updaters run with your OK. |

## Dependencies

```
1 ─┬─ 2
   ├─ 3                      (workflow commands: needs only the CLI)
   └─ 4 ─┬─ 5 ── 6
         ├─ 7
         └─ 8 (uses 5 for unreviewed counts)
9 ─ 10 ─ 11 ─ 12             (9 can start after 1; it doesn't need the pipeline)
```
