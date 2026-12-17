# 08 · Keeping current: what snowy depends on

A plan, not built yet (2026-12-12). Nothing here changes how snowy works today.

## Conclusions

- **Two kinds of dependency.** *Repo pins* live in this repo: libraries, vendored skills and rules. They change only on a branch, after the tests pass, through a pull request you review. *Home tools* live on your machine: Node, Claude Code, Codex, herdr and the scanners. snowy only reports them and prints each tool's own update command.
- **`snowy outdated` comes first.** It is read-only: it writes no file, no journal entry and no cache. It sends only public names (npm package names, public GitHub URLs) to their official sources.
- **`snowy bump` makes the pull request.** It bumps repo pins on a new branch, runs `node --test test/` and `bin/snowy gen --check`, and opens a PR with `gh`. It never merges and never pushes to `main`.
- **`snowy update` keeps its meaning.** It already pulls this repo into an install and re-syncs. After a bump PR is merged, `snowy update` is how each machine gets it.
- **Some things need no pin.** The CISA KEV feed and OSV are read live, and model aliases resolve at use (below).

## What is checked, and where each pin lives

Inventory checked 2026-12-12 against `origin/main` (9cec49b). "Today" is the state on that date.

### Repo pins (changed only by a PR)

| Id | What | Pin and where it lives | Newest, from | Today |
|---|---|---|---|---|
| `npm:<name>` | The VS Code extension's build tools: `typescript`, `@vscode/vsce`, `@vscode/test-electron`, `@types/node`. The CLI itself has no npm dependencies | Exact versions in `vscode/package.json` `devDependencies` and `vscode/package-lock.json` | npm registry | 6.0.3, 4.1.1, 3.1.0, 22.15.0 |
| `npm:@types/vscode` | VS Code API types | 1.90.0, equal to `engines.vscode` (`^1.90.0`) in the same file | Moves only with `engines.vscode`: vsce refuses a newer one ("@types/vscode … greater than engines.vscode") [VSCE] | 1.90.0 |
| `caveman-skills` | Seven third-party skills from one repo: caveman, investigate-first, lean-build, migration, safe-refactor, surgical-patch, verify-and-stop | One commit for all seven, plus each folder's git tree SHA, in `snowy.lock`. Licenses in `shared/licenses/caveman/` | `git ls-remote` on the source's HEAD | Pinned 4c7c112; upstream HEAD c5fea1e |
| `herdr-skill` | The herdr skill | `snowy.lock` (`herdrVersion` 0.9.5, tag, tree), written by `snowy vendor herdr` from `herdr --skill`. License in `shared/licenses/herdr/` | Follows the installed herdr | Current |
| `gitleaks-rules` | 32 secret rules vendored from gitleaks (MIT) | `source.commit` 5f6ec56 (2026-10-23) in `shared/review/secret-rules.json`. License in `shared/review/LICENSE-gitleaks` | `config/gitleaks.toml` at gitleaks HEAD | HEAD is still 5f6ec56 |
| `opengrep-rules` | opengrep's community rules (github.com/opengrep/opengrep-rules) | A commit, because the repo has no tags. The pin is being added in separate work; its file and key go into this table when it lands | That repo's HEAD | Not pinned yet |
| `codex-slugs` | Codex's last-known model slug per family | `lastKnown` in `shared/routing.json` (checked 2026-12-09, Codex 0.174.0) | `codex debug models`, which `snowy route codex` already reads | — |

### Home tools, and the versions snowy was checked against

| Id | Used for | Checked against, and where that is cited | Installed today | Newest, from |
|---|---|---|---|---|
| `node` | Runs the CLI (TypeScript type stripping) | Minimum 22.18: `bin/snowy`, `bin/snowy-config.mjs`, `package.json` `engines`, README | 26.10.0 | nodejs.org release list |
| `claude-code` | The main agent; hooks, headless review, mods | 2.1.339 for hook events (`src/pipeline/claude.ts`), 2.1.340 for CLI flags (`src/review/cross.ts`, `src/consumers/sessions-backfill.ts`), docs 02, 05, 07 | 2.1.346 | npm `@anthropic-ai/claude-code` |
| `codex` | The second agent; hooks, `exec review` | 0.174.0 and its `rust-v0.174.0` sources (`src/pipeline/`, `src/sync/skills.ts`, `src/plugin/gen.ts`, `codex/tui.toml`, docs 01, 05, 07); 0.175.0 for `src/codex/envguard.ts`, `exec review` flags and doc 03 | 0.177.3 | npm `@openai/codex` (0.177.4) |
| `herdr` | Pane state, notifications, session tree, `snowy new` | 0.9.5: `src/tree/`, `src/notify/`, `src/consumers/herdr-*.ts`, `src/new/new.ts`, `adapters/herdr-plugin/herdr-plugin.toml`, docs 04 and SUMMARY | 0.9.5 | herdrdev/herdr tags |
| `herdr-radar` | The sidebar (`snowy switch sidebar`) | 1.5.2 at commit 8619655: `src/tree/sideview.ts` | `herdr plugin list --json` | `herdr plugin update` |
| `gitleaks`, `betterleaks` | Optional; `snowy scan secrets` runs one if on PATH | No version cited | Not installed | — |
| `opengrep` | Optional SAST, listed by the review doctor | No version cited | 2.1.0 | opengrep/opengrep releases |
| `npm`, `uv` | `npm audit`, `uv audit` in `snowy scan deps` when their lockfile exists | No version cited | 11.19.1, 0.13.1 | npm comes with Node; uv from Homebrew |
| `vscode` | The Snowy Turns extension, installed with `code --install-extension` | `engines.vscode ^1.90.0` | 1.150.0 | VS Code updates itself |
| `cosign` | Nothing in snowy calls it today | — | 3.1.6 (Homebrew) | — |

If the opengrep work starts verifying release signatures with cosign, cosign gets a "used for" entry.

### No pin, nothing to update

- **CISA KEV and OSV** are fetched when `snowy scan deps` runs (`src/scan/osv.ts`; KEV is cached for a day).
- **Model names.** Claude Code resolves the `opus`, `sonnet` and `fable` aliases. `snowy route codex` resolves Codex families at use. Only the `codex-slugs` fallback is pinned.
- **No GitHub Actions.** The repo has no `.github/` folder. Workflows added later pin their actions to commit SHAs and join the repo pins.
- **Fonts.** herdr-radar installs its fonts; snowy only checks they are there (`src/tree/sidebar-doctor.ts`). They update with herdr-radar.
- **Built from source here.** The hook client `shim/snowy-hook.c` builds with the system `cc`. The Claude plugin's `types/index.d.ts` is snowy's own file, not a vendored one.

## Where the list lives

One file, `shared/deps.json`, holds one entry per id above: its kind (repo pin, home tool or feed), where the pin is (a file and a key), and how to find the newest version. Home tools also record the version snowy was last checked against, its date, and the files that cite it.

Pins stay where they are today (`snowy.lock`, `secret-rules.json`, `vscode/package.json`). `deps.json` points at them and never copies them, so each pin has one source.

## `snowy outdated` (built first, read-only)

```
snowy outdated [--json]
```

- **One row per id:** what is pinned or checked against, what is installed (home tools), the newest version, and the next step. The next step is a `snowy bump <id>` command for repo pins, and the tool's own update command for home tools.
- **Writes nothing.** No repo file, no home file, no journal entry. Temporary fetches go into a throwaway folder that it deletes.
- **Repo pins:** `git ls-remote` gives the upstream commit. A shallow fetch then gives the tree SHA of each skill folder, or the blob of `config/gitleaks.toml`. If upstream moved but the folder or file is the same, the row says current. npm packages come from the npm registry.
- **Home tools:** `<tool> --version` for tools on PATH, and `herdr plugin list --json` for herdr-radar. The update command depends on how the tool was installed: `brew upgrade <name>` under the Homebrew prefix, otherwise the tool's own updater (`claude update`, `codex update`, `herdr update`, and `herdr plugin update` for herdr-radar), otherwise its official download page.
- **Checked-against versions:** when an installed tool is newer than the version snowy was checked against, the row lists the files that cite it. Those notes need a re-check (below).
- **No source, no claim.** A source it can't reach shows as unknown, never as current.
- **Privacy.** Every name it sends comes from this public repo. Nothing from a home's config or the work overlay leaves the machine.

## `snowy bump` (repo pins only)

```
snowy bump <id>… | --all  [--dry-run]
```

1. **Its own branch and worktree.** It makes `deps/<date>-<id>` from `origin/main` in a new worktree, as `snowy new` does, so a checkout other sessions are editing stays untouched.
2. **One commit per id:**
   - `npm:<name>`: `npm install --save-exact <name>@<newest>` in `vscode/`, which updates `package.json` and the lockfile. A major version gets a PR to itself. `@types/vscode` never moves alone.
   - `caveman-skills`: copies the seven folders verbatim from the new commit, then writes the commit and each tree SHA to `snowy.lock`. If a license file changed upstream, it stops and says so: a license change is your call.
   - `herdr-skill`: runs `snowy vendor herdr`, so the home herdr is updated first.
   - `gitleaks-rules`: re-imports the rules from `config/gitleaks.toml` at the new commit, with the changes listed in `secret-rules.json`, and updates `source`. The PR body lists the rules added, removed or changed.
   - `opengrep-rules`: the same shape, once its pin has landed.
   - `codex-slugs`: writes the newest slugs from `codex debug models` to `lastKnown`, then runs `bin/snowy gen`.
3. **Checks:** `node --test test/` and `bin/snowy gen --check`, plus `npm ci && npm test` in `vscode/` when `vscode/` changed. Then `snowy scan deps` and `snowy scan secrets` on the branch, and the work-names scan when `local/overlay/work-names.txt` exists. On any failure it stops, keeps the branch for you to inspect, and opens no PR.
4. **Push and PR:** it pushes the branch and runs `gh pr create --base main`. The body has each pin's old and new value, a link to the upstream changes, the license check and the check results. It never merges.
5. **`--dry-run`** prints the branch, each file it would change and each command it would run, and changes nothing.

Because it pushes, an agent shows the `--dry-run` and runs `snowy bump` only with your OK.

### Re-checking a tool version

`snowy bump` doesn't move checked-against versions: no test can prove that a new Claude Code still sends the hook fields snowy reads. When `snowy outdated` lists one, a person or an agent re-reads the cited sources (hook docs, `--help`, the new `rust-v` sources) and opens an ordinary PR. That PR updates the version and date in `deps.json` and in the comments it re-checked.

## Home tools: report, or update with your OK

- `snowy outdated` lists them with the tool's own update command. snowy never runs that command. You run it, or an agent asks you first, one command at a time.
- The reason: these updates replace programs outside snowy's journal, and only the tool's own installer can undo them. snowy can't offer an off path for them, so it doesn't make them.
- After one, run `snowy doctor`. It checks the pieces that depend on the tool: hook wiring and trust, the herdr plugin and sidebar. After a herdr update, also `snowy bump herdr-skill`.
- Raising a minimum (Node 22.18, `engines.vscode`) is an ordinary PR, never part of a bump. For VS Code it moves `@types/vscode` with it.

## How it keeps the repo's rules (AGENTS.md)

- **Journal.** `outdated` writes nothing. `bump` writes only the repo, on a branch, like `snowy gen` and `snowy vendor herdr`. Git is its undo: close the PR and delete the branch. Neither writes to a home, so neither adds a journal entry.
- **`--dry-run`.** `bump` has it. `outdated` is read-only already.
- **Off path.** Neither adds a piece, hook or daemon consumer, so there is nothing to switch off. A merged bump is undone with `git revert`, then `snowy update`.
- **Fail loudly.** `bump` stops at the first failed check. It isn't a hook, so fail-open doesn't apply.
- **Claude and Codex parity.** The report covers both CLIs. A bumped skill reaches both agents through `snowy sync`, and `bin/snowy gen --check` proves both generated plugins match their source.
- **Every agent home.** The bump changes the repo only. `snowy update` then syncs it into `$CLAUDE_CONFIG_DIR`, `$CODEX_HOME` and `~/.codex-personal`. One `codex` binary serves both Codex homes, so it is one row. Work overlay entries are untouched.
- **Tests.** Every test uses a `tempDir()` home and fakes for `git`, the npm registry, `gh` and each tool, with recorded responses and no network.
- **Privacy.** Only public names leave the machine, and the PR body is built from public data.

## Risks

- **A compromised upstream release.** Exact pins, a PR you read, `snowy scan deps` (OSV and KEV) on the branch, verbatim skill copies checked by tree SHA, and a stop on any license change. The vscode tests run `npm ci`, which runs the new versions' install scripts on your machine. That is the same exposure as building the extension today, and it only happens after you start a bump.
- **A skill's text changes how agents behave.** The PR shows the diff. Read it as you would read code.
- **A tool update quietly breaks hooks.** `outdated` flags a tool newer than what snowy was checked against, and `snowy doctor` runs after the update. Hooks fail open, so a mismatch loses events but never blocks an agent.
- **`deps.json` drifts from the comments.** The re-check PR updates both, and a test checks that every pointer in `deps.json` still resolves.
- **`@types/vscode` passes `engines.vscode`.** vsce then refuses to package. `bump` never moves it alone.
- **Rate limits or no network.** Rows show unknown, never current.

## Steps

Each step leaves the tests passing.

| # | Step | Check |
|---|---|---|
| 1 | `shared/deps.json` with the tables above, and a reader in `src/deps/` | A test loads it and every pointer resolves to an existing file and key. `bin/snowy gen --check` passes |
| 2 | `snowy outdated [--json]`, local facts only: pins, installed versions, install method | A golden for a `tempDir()` home with fake tools. The repo and home are byte-identical before and after |
| 3 | Newest versions: npm registry, `git ls-remote`, shallow fetch for tree and blob compares, `herdr plugin list --json` | Tests with recorded responses. An unreachable source shows unknown. Upstream moved with the folder unchanged shows current |
| 4 | `snowy bump --dry-run` for `npm:*` and `caveman-skills` | A golden of the plan it prints. The repo is unchanged afterwards |
| 5 | `snowy bump` for those ids: branch, worktree, commits, checks, PR through a fake `gh` | In a temp clone: one commit with the new commit and trees in `snowy.lock`, and the suite passes. A failing check leaves the branch and opens no PR. A changed license stops it |
| 6 | The gitleaks rule importer and `gitleaks-rules` | Importing `config/gitleaks.toml` at 5f6ec56 reproduces today's `secret-rules.json` exactly. Then as step 5 |
| 7 | `herdr-skill` (wraps `snowy vendor herdr`), `codex-slugs`, and `opengrep-rules` once its pin has landed | Each with a recorded input, as in step 5 |
| 8 | README command table, the `snowy` usage text, and this doc's status line | `node --test test/` and `bin/snowy gen --check` pass. A first real `snowy outdated` run is shown to you before any real `snowy bump` |

## Sources (checked 2026-12-12)

- Local `--help`: `claude update` ("Check for updates and install if available"), `codex` (`update`), `herdr` (`update`, `plugin update [-y]`, `plugin list --json`), `brew outdated` (`--json`).
- [VSCE] `@vscode/vsce` 4.1.1, `out/validation.js`: "@types/vscode … greater than engines.vscode".
- Newest versions: `npm view` for `@anthropic-ai/claude-code` and `@openai/codex`, and `git ls-remote` for herdrdev/herdr, gitleaks/gitleaks, JuliusBrussee/caveman and opengrep/opengrep-rules (no tags).
