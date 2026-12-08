# 06 · Roadmap: thin, reversible slices

Nothing here runs until the decisions in [SUMMARY](SUMMARY.md) are approved. Every slice follows the same rules:
- It backs up each file it touches into `$XDG_DATA_HOME/milou/backups/<ts>/` before writing.
- It records every write in the journal.
- It can be undone with **one command**: `milou switch <piece> legacy|off`, or `milou uninstall` for everything.

Slices are ordered by value against effort ([03 §Additions](03-architecture.md)). Slice 1 stands alone and takes under a day.

| # | Slice | Does | Touches outside `Milou/` | Tested by | Rolled back by |
|---|---|---|---|---|---|
| **1** | **Hook diet + guardrails** *(day 1)* | Adds the `milou` CLI skeleton (journal, backups, `doctor`, `backup`). **Removes the dead ccdeck hooks (13 events) and cc-status hooks (10 events).** Adds **credential deny-read rules**: core list (`~/.ssh`, `~/.config/gh`, `~/.netrc`, `~/.npmrc`, `~/.docker/config.json`, `~/.kube`, `**/.env*`, `~/.codex*/auth.json`) plus machine-specific paths from `local/overlay`. Codex gets them through a `[permissions.milou]` profile if D11 is approved. `doctor` reports hook chains, per-event cost from transcripts, and managed-policy flags | `~/.claude/settings.json` (owned keys: `hooks` entries, `permissions.deny`) · `~/.codex/config.toml` (`default_permissions`, `[permissions.milou]`) · `~/.config/milou/`, `~/.local/share/milou/` | Golden transform tests · install → uninstall round trip in a throwaway `HOME` (byte-identical) · `doctor` before and after (hook count 23 → 0 legacy; per-event cost drops from ~1.2 s to the herdr hook alone) · deny check: each agent tries to read a dummy `.env` in a temp repo and is refused | `milou uninstall` restores the backup when the file is unchanged since; otherwise it re-inserts the removed hook entries from the journal and drops only the added deny rules |
| 2 | **Prune and tidy** | Retires skills with no use and no plan (Caveman Cloud ×6, cavecrew, caveman-explore, caveman-help/-stats/-learn, find-skills; D10). Disables the duplicate Postman plugin. Turns the `~/.claude/skills/herdr` copy into a symlink to the output of `herdr --skill`. Removes the Postman bootstrap leftovers `~/AGENTS.md` and `~/postman` (D9). Narrows the herdr fan-out rule in `~/.claude/CLAUDE.md` (D9). Unlinks the broken `testy-cool` herdr plugin | `~/.agents/skills/*`, `~/.agents/.skill-lock.json`, `~/.claude/skills/*`, `~/.claude/settings.json` (`enabledPlugins`), `~/AGENTS.md`, `~/postman/`, `~/.claude/CLAUDE.md`, herdr `plugins.json` (via `herdr plugin unlink`) | `doctor` shows the skill-listing token count before and after (~12.6k → target < 6k) · `/skills` in both agents lists the expected set · `claude plugin list` | Journal: moved folders and files restored from backup; plugin re-enabled; `herdr plugin link` re-run |
| 3 | **Event pipeline (shadow)** | The daemon (TS), the `milou-hook` C client (sh+curl fallback), Claude `http` hooks, Codex `command` hooks (one entry per event), the SessionStart `ensure` hook, and a redacted event log plus fixture recorder. Legacy hooks stay; Milou only observes | `~/.claude/settings.json` (owned `hooks.*` entries, `allowedHttpHookUrls`) · `~/.codex/hooks.json` (owned entries beside herdr's; trust approved once in `/hooks`) · `~/.local/bin/{milou,milou-hook}` | Recorded payloads from both agents → normalizer golden tests · `doctor --bench` p95 < 50 ms · kill the daemon → both agents unaffected (fail-open) | `milou switch pipeline off` |
| 4 | **Turn snapshots** (Feature B core) | `turns` consumer: start and stop snapshots, the PreToolUse barrier, attribution (`bashEditDiff`, file-history, `apply_patch`), `mixed` and `interrupted` flags, `refs/milou/*` with retention, and the `milou turns list\|show\|diff\|review` CLI. Adds the "Changed / Why / Check" instruction block for both agents | `refs/milou/*` in repos where agents run · `~/.claude/CLAUDE.md` (an owned, marked block) · `~/.codex/AGENTS.md` (new, Milou-owned) | e2e temp repos: edit tool, Bash, user edit, subagent, 2 parallel sessions, interrupt, LFS/big file, submodule · 30k-file timing · `.git/index`, HEAD and stash unchanged | `milou switch turns off` · `milou gc --all` deletes `refs/milou/*` · journal removes the instruction blocks |
| 5 | **VS Code review extension** + pace guard | Turns tree, per-file and whole-turn diffs (`vscode.changes`), mark reviewed, status-bar count, per-window watcher and heartbeat, `code <repo>` fallback. Pace guard: notice at 8 files / 400 lines, warn at 15 / 1,000 (D7) | VS Code extensions folder (`code --install-extension milou-*.vsix`). No VS Code settings changes | `@vscode/test-electron` (tree, commands, watcher) · manual: 2 windows, 2 repos, the right window reacts | `code --uninstall-extension <id>` · `milou switch paceguard off` |
| 6 | **herdr adapter + unified notifications** | `pane.report_agent` from hooks (fixes "idle while subagents run"), "needs input" notifications for both agents (herdr `notification.show`, falling back to macOS), rate-limited and focus-aware | None new (herdr socket at runtime only) | Fake herdr socket server in unit tests · live check with `herdr agent list` | `milou switch herdr off` / `notify off` (releases agent authority) |
| 7 | **Session tree** (Feature A MVP) | `sessions` consumer + `milou tree` (evolved from agent-board) + herdr plugin pane and sidebar tokens. Retires the agent-board popup and tab-bar poller | herdr plugin link · `~/.config/herdr/config.toml` (owned: `prefix+d` key, `tab_bar_right` entry) | Render snapshot tests · fixture replay · live: fork and subagent visibly different | `herdr plugin unlink milou` · journal restores `config.toml` |
| 8 | **One source of truth** | `content/` becomes canonical: generated `~/.claude/CLAUDE.md` stub, `~/.codex/AGENTS.md`, skill symlinks into both roots, Codex agent TOMLs, `milou.lock` for third-party skills, the Milou dual marketplace (the read-aloud mod moves there), and `milou new <task>` | `~/.claude/{CLAUDE.md,skills,agents}`, `~/.codex/{AGENTS.md,agents}`, `~/.agents/skills`, `~/.claude/local-plugins/read-aloud`, `settings.json` marketplaces and plugins, `config.toml` marketplaces | Golden generator tests · `doctor` drift = 0 · `/skills` and `/agents` in both agents | Journal |
| 9 | **Work overlay** | Moves org-specific settings (work auto-mode rules, work env vars, org marketplaces and plugins, project color rules) into `local/overlay/`, generated into place | Owned keys in `settings.json`, herdr `config.toml` color rules | The diff of generated output against today's live config must be **empty** | Journal |
| 10 | **Codex parity + personal home** | `~/.local/bin/codexp` wrapper for the personal `CODEX_HOME`, both homes generated from one base. Status line items, notifications. Narrows trust (drop `~` and scratch paths; D11). Drops stale keys (`js_repl`, stale hook trust) | `~/.codex/config.toml`, `~/.codex-personal/config.toml`, `~/.local/bin/codexp` (no shell rc edits) | Golden tests · `codex doctor --json` · `codex features list` | Journal |
| 11 | **Bootstrap + additions** | `milou install` on a clean Mac; `milou stats`; then, in value order: handoff notes, cross-agent second opinion, opt-in review gate, skill trigger evals (`--no-publish`), Herdr app mod, Claude "this turn" mod | Per addition, listed in its PR | Throwaway-`HOME` bootstrap test; per addition | Per addition |

## Dependencies

```
1 ─┬─ 2
   └─ 3 ─┬─ 4 ── 5
         ├─ 6
         └─ 7 (uses 4 for unreviewed counts)
8 ─ 9 ─ 10 ─ 11            (8 can start after 1; it doesn't need the pipeline)
```

## Trials that would sharpen the plan (each needs your approval)

| Trial | Writes anything? | Why |
|---|---|---|
| `npx skills check -g` | no | Confirms which of the 17 unchecked skills are stale |
| `claude import codex --dry-run` | no | Shows Claude's own mapping, as a diff reference |
| agents-tree's herdr plugin in a throwaway herdr session | yes (session-scoped) | Decides whether to fork its schema or write our own |
| `claude plugin eval --no-publish` on one skill | costs model usage | Checks that the trigger-test harness fits |
