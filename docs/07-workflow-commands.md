# 07 · Workflow commands: `/snowy:*`

## Conclusions

- **One `snowy` plugin gives both agents the same eight commands.** You type `/snowy:plan` in Claude Code and `$snowy:plan` in Codex, because Codex invokes plugin skills with `$plugin:skill` and has no custom slash commands [CC-SK][CX-SK][CX-MAN].
- **A path, not a cage.** The default order is `plan → tasks → execute → review → validate → push`, but every command also works alone: `:review` on any diff, `:push` after a quick fix, `:plan` only to think.
- **Commands run only when you type them** (`disable-model-invocation` in Claude, `allow_implicit_invocation: false` in Codex), so they never fire by surprise and add nothing to the skill listing either agent reads.
- **One hidden folder per piece of work** holds the plan, tasks, review and UAT results, so any session of either agent can pick it up.
- **Planning and execution have separate model routes.** The planner owns the design and task breakdown. Implementers, task reviewers and code reviewers use only the five worker levels. Claude's Agent tool takes `model` and `effort` per call, and Codex's `spawn_agent` takes `model` and `reasoning_effort` [CC-SUB][CX-SPAWN].
- **Review is deterministic first, then cross-model.** Zero-install scanners run before any model. The reviewer is the other agent family, run headless and read-only, and CRITICAL or HIGH findings with evidence block `:push`.
- **`:ask` uses what each agent already has.** Codex's `/side` already answers with tools in a separate transcript. Claude's `/btw` doesn't grow the context but has no tools, so snowy adds `/snowy:ask` for that one gap: a plugin skill gives it the name, and a small mod in the same plugin answers it on the side.

## The flow

```
 /snowy:plan ──► /snowy:tasks ──► /snowy:execute ──► /snowy:review ──► /snowy:validate ──► /snowy:push
  interview,      TDD tasks,       implementer +      scanners +         walk through       commit, push,
  PLAN.md,        model/effort     reviewer per       cross-model        each done          open the PR
  plan review     per task         task, in waves     review, gate       criterion
      ▲                                  ▲                                   │
      └──── edit the plan ───────────────┴──── failed criteria become tasks ─┘
```

## Where plans live

Each plan gets a hidden folder, `.snowy/plans/<slug>/`, made by `snowy plans init`. snowy adds `.snowy/` to `.git/info/exclude` (the common git dir's, so linked worktrees share it), so the repo's tracked files never change.

| File | Written by | Holds |
|---|---|---|
| `PLAN.md` | `:plan` | Goal, context, scope and non-goals, approach and alternatives, **acceptance criteria as `WHEN … THEN …` lines** (the definition of done), risks and rollback, test strategy, open questions, change log |
| `TASKS.md` | `:tasks`, `:execute`, `:validate` | One block per task with criteria, dependencies, files, steps, constraints, RED/GREEN test, verify command, worker route, status and history |
| `REVIEW.md`, `review.json` | `:review` | Scanner and reviewer findings with severity and evidence, refutations, waivers, checklist results; the JSON is what the gate reads |
| `UAT.md` | `:validate` | Each criterion: pass, fail or skip, with evidence, a note and the time |
| `state.json` | all | Machine-readable progress and branch, so work resumes after a restart (`version, slug, title, status, branch, base, phase, created, updated, tasks, review, uat, pr`) |
| `.snowy/plans/INDEX.md` | `:plan` | Every plan with its status (draft, approved, in progress, done), branch and last update |
| `.snowy/waivers.json` | `snowy review waive` | Waived finding ids, each with a reason, author and expiry |
| `.snowy/private-scopes` | you | Package scopes (`@scope`, one per line) that `scan deps` never sends anywhere |

## Commands

### `/snowy:plan [goal]`

1. **Detect.** It looks for a plan on the current branch (`state.json`), then for any `PLAN.md` in the repo or `.snowy/plans/`. If one matches, it offers to continue it, and edits go into its change log. Otherwise it starts a new plan.
2. **Read first.** A read-only planner maps the relevant code and identifies what the repository can't answer.
3. **Interview,** one question at a time, multiple choice where possible. It covers the goal and why, scope and non-goals, constraints, testable acceptance criteria, risks and rollback, and test strategy, and stops once the plan is unambiguous (usually ≤ 8 questions).
   - Claude: `AskUserQuestion` [CC-TOOLS].
   - Codex: structured questions (`request_user_input`) exist only in Plan mode, and Plan mode can't write files [CX-RUI][CX-PLAN]. So in Codex the interview is plain numbered questions in chat.
4. **Write.** The planner uses the answers to draft the approach, ordered changes, contracts, risks and tests. The session saves the draft to `PLAN.md` and updates `INDEX.md` in normal mode.
5. **Review.** An independent `plan-reviewer` checks the design, edge cases and criteria, including whether a fresh worker could implement it. Prefer the other CLI in read-only mode. The local fallback uses the same planning route as the planner. The planner handles revisions, each shown as a diff. After two rounds, unresolved design decisions block approval.
6. **Approve.** You approve, and the status becomes `approved`.

### `/snowy:tasks`

1. The planner splits the approved plan into tasks, each small enough for one reviewable turn: about 8 files or 400 changed lines, the pace-guard notice level ([05](05-turn-review.md)), split at natural boundaries. Each task leaves the code working with its tests passing; a change that only works as a whole stays one task, marked large with the reason.
2. Orders them into **waves** by dependency. Tasks in one wave don't depend on each other.
3. The planner resolves design questions before assigning difficulty (1–5) from coupling, risk, size and test complexity. Each block contains the decisions a fresh worker needs. `TASKS.md` records the Claude alias or Codex family so execution can resolve the model at runtime.

```markdown
### T3 · Reject expired tokens                          wave 2 · difficulty 4 · claude sonnet/xhigh
Covers: AC2 "WHEN a token's exp is past THEN the API returns 401"
Depends: T1 supplies the injected clock now() in Unix seconds
Files:  src/auth/verify.ts (verify), test/auth/verify.test.ts
Steps:  After signature verification, compare exp with now(). Return the existing 401 response for exp <= now() before loading the user.
Edges:  Test exp one second before, equal to and one second after now(). Preserve the existing missing-exp policy.
RED:    test "rejects a token whose exp is in the past" → `npm test -- verify` fails: expected 401, got 200
GREEN:  that test passes and the suite stays green
Verify: npm test && npm run typecheck
Status: todo
```

### `/snowy:execute [--wave N] [--task T3]`

For each wave, for each task:
1. **Implementer.** Resolve the task's difficulty against today's worker table for the current agent, even on resume. Update stale or other-agent assignments. Pass the task, covered criteria, contracts and dependency outputs to the implementer. In Codex resolve the slugs once with `snowy route codex`.
   - **RED:** writes the test first and shows it failing for the expected reason.
   - **GREEN:** makes the smallest change that passes, then runs the verify command.
   - Then refactors with the tests still green.
2. **Reviewer.** A fresh worker one row above the implementer, capped at row 5, checks the spec and tests first, then code quality and scope. It returns pass or block with findings.
3. **Retry.** A reviewer block or two failed GREEN attempts move the task up one worker row. At row 5, or immediately for a missing design decision, mark it blocked and return the evidence to `:tasks`. Revise the plan if the approved design needs to change.
4. **Pass.** Mark the task done and record the actual worker model, effort and attempts. Its turns appear in the session graph and turn review ([04](04-session-tree.md), [05](05-turn-review.md)).

Waves repeat until every task is done. In Claude, tasks in one wave that touch different files run in parallel with `isolation: worktree` [CC-SUB]. Codex subagents can't get their own worktree, so there they run one at a time. A TDD hook that refuses edits to non-test files before a failing test has been recorded is a later option; it needs the event pipeline.

### `/snowy:review [base]`

The diff is the branch against its base by default, or the turns of the active plan ([05](05-turn-review.md)).

| # | Stage | What runs | Blocks |
|---|---|---|---|
| 1 | Dependencies | Lockfiles (npm, pnpm, yarn, uv, poetry, pinned requirements) → OSV.dev batch query → CVE ids → match against **CISA's Known Exploited Vulnerabilities** feed (CC0, cached daily). Plus `npm audit` and `uv audit` where their lockfile exists and every package in it is public. Only public-registry package names leave the machine; scopes listed in `.snowy/private-scopes` never do [OSV][KEV]. snowy scores CVSS 3.x vectors itself; v4-only advisories use their GHSA label | KEV hit = CRITICAL; CVSS ≥ 9 = CRITICAL; ≥ 7 = HIGH |
| 2 | Secrets | Added lines and new files, against ~30 vendored high-signal rules from gitleaks (MIT, attributed); gitleaks or betterleaks if on PATH. A tracked `.env` is HIGH. Matches are never sent anywhere or printed whole [GL] | private key or provider token = HIGH |
| 3 | Code analysis (SAST) | opengrep, when installed, over the changed JS/TS, Python and shell files: snowy's own rules (`shared/review/sast-rules/`, each with examples checked by `opengrep test`) plus the security rules of opengrep's community set (LGPL-2.1 with the Commons Clause, a fork of the older semgrep-rules), pinned to a commit in `shared/review/opengrep-rules.json` and fetched once into the cache as rule files only, because that repo keeps example attack code that endpoint security flags. opengrep runs offline; only added lines count, and the matched code is never stored. Semgrep's current registry rules aren't used (their license forbids redistribution) and CodeQL isn't used on private code (license) [OG][SG][CQ] | snowy's rules: ERROR = HIGH, WARNING = MEDIUM; community rules: HIGH only at high confidence |
| 4 | Hygiene | Files over 500 kB, merge markers, debug leftovers, `.only` | warns |
| 5 | Cross-model review | The **other** agent reviews, read-only, against the diff and the stage 1–4 results. If Claude drove: `codex exec review -c sandbox_mode="read-only" --ephemeral -o <file> -`, with snowy's prompt on stdin naming the merge base and carrying the diff; `codex exec review` can't take `--base` with a prompt and ignores `--output-schema`, so snowy parses its rendered findings. If Codex drove: `claude -p --permission-mode dontAsk --output-format json --json-schema … --setting-sources user --settings '{"disableAllHooks":true}' --strict-mcp-config --tools Read,Grep,Glob`: the branch under review is untrusted, so the reviewer reads only user settings and runs no hooks or MCP servers [CC-PERM]. Fallbacks: the Antigravity CLI (`agy -p --mode plan --sandbox`), then the same agent in a fresh context [CX-HELP][CC-HL][AGY]. The prompt covers the OWASP Top 10:2025 (A01 Broken Access Control … A10 Mishandling of Exceptional Conditions), injection, auth, XSS, unsafe deserialization and logic errors. It is adapted from Anthropic's MIT-licensed security-review prompt [OWASP][CSR]. The reviewer runs at the difficulty-5 tier: `codex exec review -m "$(snowy route codex 5 --model)" -c model_reasoning_effort="max"`, or `claude -p --model sonnet --effort max`. `snowy review cross --turn <session>:<n>` reviews one agent turn's diff (its start and stop snapshots) instead of the branch | via the gate |
| 6 | Refute | Each would-block finding goes back to the authoring model: refute it with evidence, or concede. Refuted findings drop to MEDIUM | — |
| 7 | Gate | A finding blocks only if it is CRITICAL or HIGH, sits in changed lines, has file:line, a CWE or OWASP id and an exploit path, and isn't waived. Pre-existing problems never block. Waivers need a reason and expire after 30 days by default (`snowy review waive <id> --reason … [--days N]`, at most 365) | **yes** |
| 8 | Checklist | Tests, lint and typecheck, docs touched when APIs or flags changed, migrations with a rollback note, no commit to a protected branch, plus the repo's own rules (CONTRIBUTING, CLAUDE.md, AGENTS.md) | failing tests block |

Above 1,000 changed lines it asks before running stage 5, which is the costly one (`snowy review cross` refuses unless `--yes`). Results go to `REVIEW.md`, or `.snowy/reviews/` when no plan is active.

### `/snowy:validate`

Conversational user-acceptance testing over the definition of done:
1. Takes each `WHEN … THEN …` criterion from `PLAN.md` and the tasks.
2. Says what to check and exactly how (steps, commands, URLs), runs any automated check first, and shows the evidence.
3. Asks you **pass, fail or skip**, with a note: `AskUserQuestion` in Claude, plain chat in Codex.
4. Records each answer in `UAT.md`. Only if a criterion fails, the planner uses the recorded reproducer to prepare a new wave of tasks for `:execute`.
5. Done when every criterion passes or you accept the rest.

### `/snowy:push`

1. **Gates:** the review has no unwaived blocker, and UAT passed. A skipped UAT gets a warning.
2. **Stages only this work.** Other sessions may have changed files in a shared checkout, so the file set comes from the plan's tasks and turn records ([05](05-turn-review.md)), and it's shown before the commit.
3. **Commits** with a Conventional Commits message, following your `attribution` setting (no AI trailer).
4. **Pushes, then opens or updates the PR** with `gh`. The PR body is the plan summary, tasks, review result, waivers and UAT. Merging stays with you.

Claude's bundled `/ship` also commits, pushes and opens PRs [CC-SHIP]. `:push` stays thin and adds only the gates and the change-set staging.

### `/snowy:ask`

| | Claude Code | Codex |
|---|---|---|
| Built in | `/btw`: sees the whole conversation, adds nothing to it, but **has no tools** [CC-IM] | `/side`: inherits the conversation, **has tools**, keeps its own transcript [CX-CMD] |
| snowy adds | `/snowy:ask [--tools] <question>`. The plugin skill `ask` gives the name and the `/` menu entry. The plugin's mod catches the command before the skill runs: a `command.run` hook answers without calling `next`, as display-only text [CC-MODEV][CC-MODTYPES]. It answers from a fork of the conversation through the prompt cache (`$.model.fork`) and shows the answer in a pane beside the chat. `--tools` starts an in-process fork that has the conversation and tools (`$.agent.spawn`, `subagentType: "fork"`). With nothing to fork yet (a new, cleared or just-compacted conversation, until the next reply), plain `/snowy:ask` falls back to that fork. The mod consumes its report (`agent.report`), so the report never reaches the main conversation, and a `tool.check` hook keeps it read-only. Answers are kept in `~/.local/state/snowy/asks/<date>.md`. If mods are off, the skill only says to use `/btw` [CC-MOD] | The same skill (`$snowy:ask`) says to use `/side` |

The skill exists only for the name: mod commands can't be namespaced (they run as `/<name>`) [CC-MOD], and a plain skill would put the question and answer into the conversation. Live checks (2026-12-08, Claude Code 2.1.340):
- **The answer stays out; the question doesn't.** The answer never reaches the conversation. But Claude Code records every slash command it runs, so the typed `/snowy:ask` line, question included, reaches the model at its next turn. `isTextDisplayOnly` covers only the output. Keeping the question out too would need a non-slash trigger that a `prompt.submit` hook drops. **Decided 2026-12-09: keep `/snowy:ask` as it is.**
- **Mid-turn, it waits.** Typed during a turn, `/snowy:ask` is queued until the turn ends, then answers on the side. ctrl+enter ("send now") runs it at once but interrupts the turn. For an answer mid-turn, use `/btw`.
- **`--tools`:** no fork notice reaches the main conversation, then or at the next turn. The guard held: a forced Write was denied with "/snowy:ask runs read-only: …".

### `/snowy:turn`

What this turn changed, read-only. In Claude the snowy mod answers it with a pane beside the chat ([05](05-turn-review.md)); the skill exists for the name, as with `:ask`, and where the mod isn't loaded it replies with one line naming `snowy turns list` and `show`. In Codex, `$snowy:turn` runs those two commands for the repo's newest Codex turn.

## Worker agents

Defined once in `shared/agents/`. Claude gets them as plugin agents (`snowy:implementer`). Codex skips plugin agents, so it gets generated `~/.codex/agents/snowy-*.toml` files [CC-SUB][CX-SUB].

| Agent | Used by | Tools | Model and effort |
|---|---|---|---|
| `planner` | `:plan`, `:tasks`, fix planning after failed `:validate` checks | read-only | planning route |
| `plan-reviewer` | `:plan` | read-only | other CLI's planning route or local planning route |
| `implementer` | `:execute` | read, edit, run commands | per task |
| `task-reviewer` | `:execute` | read-only, run tests | one worker row above the implementer, capped at 5 |
| `security-reviewer` | `:review` (its prompt also goes to the other agent's CLI) | read-only, run scanners | difficulty 5 tier |

### Skill trigger tests

`shared/evals/` holds one positive and one near-miss case per command, in `claude plugin eval`'s case.yaml format. `snowy gen` copies them into the plugin.
- **Positive:** the user types `/snowy:<command>`. Its text must load, and no other skill may run in its place.
- **Near-miss:** a request that sounds like the command without typing it. The snowy skill must neither run nor load, which guards the collisions with code-review, ship, plan mode and `/btw`.

The graders are all free (regex and `tool_used`). The cases can't run commands or edit files. `snowy evals` checks the cases' structure without a model. `snowy evals --run` runs `claude plugin eval plugins/claude-plugin --no-publish --ablation none` (24 sessions for the current 16 cases) and keeps the report in `~/.local/state/snowy/evals/`.

## Routing

`snowy route [claude|codex] [plan|1-5] [--model] [--json]` reads `shared/routing.json`. With no selector it shows only workers. `snowy route plan` selects planning separately. Its JSON rows have `label: "plan"` and `difficulty: null`. Use `snowy route codex plan --model` to get just the current Astra slug.

| Route | Work | Claude Code | Codex |
|---|---|---|---|
| plan | Design, plan review, task breakdown and revisions | `fable` · `max`, then `opus` · `max` if unavailable | `astra` · `max` |
| 5 critical | Security-sensitive code, concurrency, data migration, final code review | `sonnet` · `max` | `sol` · `max` |
| 4 hard | Multi-file integration, subtle bug, complex tests | `sonnet` · `xhigh` | `sol` · `xhigh` |
| 3 standard | Clear scope, 1–3 files, obvious tests | `sonnet` · `high` | `sol` · `high` |
| 2 easy | Mechanical edits, config, docs, test scaffolds | `haiku` · `medium` | `sol` · `medium` |
| 1 lookup | Search, summarize, inventory | `haiku` · `low` | `sol` · `low` |

**Selection.** Claude Code resolves aliases when the agent starts. On the Anthropic API these currently select Fable 5.2, Opus 5.5, Sonnet 5.5 and Haiku 5.5 [CC-MODEL]. Provider settings can change alias resolution. Codex uses the newest listed `gpt-<version>-<family>` from `codex debug models`, comparing versions numerically. If discovery fails or omits the family, Snowy warns and tries its last-known slug in that same family.

**Limits.** Planning effort must be `max` or `xhigh`. The generator rejects overlap between planning models (including the Claude fallback) and worker models. When Haiku is unavailable, use row 3. If the appropriate route can't run, report the blocker. A planner can refine the design or split work, but only a worker implements it. Workers do not delegate.

**Sessions.** Skills leave the session model unchanged to preserve its prompt cache [CC-CACHE]. Codex roles fix effort for planning and security review. A pinned model in a role file overrides the spawn's model [CX-ROLE], so each spawn passes the current slug and starts with `fork_turns: "none"` [CX-SPAWN]. The host CLI controls availability and runs the calls. The skills instruct it to stop on an unavailable route or unexpected model substitution.

**Calibration.** `snowy stats` compares the assigned difficulty with the lowest worker row that covers the passing model and effort. Three consecutive first-try passes at or below the assignment suggest trying one row lower for similar tasks. A historical pass outside the worker table shows `?` and breaks the streak.

To change allocation, edit `shared/routing.json` and run `snowy gen`, then `snowy sync`. To check model availability, compare `snowy route plan` and `snowy route`. Alias, effort and fallback behavior checked 2026-12-15 against [CC-MODEL], [CC-SUB] and the [Claude CLI reference](https://code.claude.com/docs/en/cli-reference). Codex model discovery checked with `codex debug models` (0.172.0-alpha.2) and spawn parameters against [CX-SPAWN].

## Delivery and build

| Piece | Claude Code | Codex |
|---|---|---|
| Commands | Plugin skills → `/snowy:plan` … | The same skill files → `$snowy:plan` … |
| Agents | Plugin `agents/*.md` | Generated `~/.codex/agents/snowy-*.toml` |
| Per-task model and effort | Agent tool `model` (alias) + `effort` | `spawn_agent` `model` (today's slug from `snowy route codex`) + `reasoning_effort` |
| Interviews and UAT | `AskUserQuestion` | Numbered questions in chat |
| Who drove? | `CLAUDECODE=1` is set | No documented marker, so the Codex copy of the skill has the driver written in |
| `:ask` | Plugin skill (the name) + mod (the answer) | `/side` |

Built in **Slice 3** ([roadmap](06-roadmap.md), done 2026-12-08): the skills, the original four agents, `snowy scan deps|secrets|hygiene`, `snowy review cross|gate|waive|waivers`, the `:ask` mod, and the plugin in this repo's own marketplace `snowy-config`, with tests for the scanners and the gate. One source in `shared/skills/snowy-*/`, `shared/agents/` and `shared/routing.json`; `snowy gen` writes `plugins/claude-plugin/` and `plugins/codex-plugin/`.

## Prior art (ideas only; nothing is adopted)

| Project | Borrowed for |
|---|---|
| GSD core (MIT) | waves, per-role model and effort, cross-AI plan review, conversational UAT (`verify-work`), a security gate before shipping [GSD] |
| Superpowers (MIT) | fresh implementer per task, then spec review, then code-quality review; strict TDD [SP] |
| OpenSpec, Spec Kit, BMAD (MIT) | `WHEN … THEN` acceptance criteria, one folder per change, "built isn't done" until verified [OS][SK][BM] |
| openai/codex-plugin-cc (Apache-2.0) | adversarial review with a steerable focus [CPC] |

## Open questions

1. Settled: the three `/snowy:ask` live checks were run (results above).
2. Settled: in `codex exec review` a custom prompt replaces the review target instructions; the review rubric stays as the system prompt (codex-rs `rust-v0.174.0`: `exec/src/cli.rs`, `exec/src/lib.rs`, `core/src/tasks/review.rs`).
3. The Antigravity CLI isn't installed. It's only a fallback reviewer and needs a Google sign-in, so it stays optional.

## Sources (all checked 2026-12-08)

- [CC-SK] https://code.claude.com/docs/en/skills · [CC-PERM] https://code.claude.com/docs/en/permissions#what-runs-before-you-trust-a-folder · [CC-SUB] https://code.claude.com/docs/en/sub-agents · [CC-TOOLS] https://code.claude.com/docs/en/tools-reference · [CC-IM] https://code.claude.com/docs/en/interactive-mode · [CC-SESS] https://code.claude.com/docs/en/sessions · [CC-CACHE] https://code.claude.com/docs/en/prompt-caching · [CC-HL] https://code.claude.com/docs/en/headless · [CC-MODEL] https://code.claude.com/docs/en/model-config · [CC-SHIP] https://code.claude.com/docs/en/ship-command · [CC-MOD] https://code.claude.com/docs/en/plugins/mods/api · [CC-MODEV] https://code.claude.com/docs/en/plugins/mods/events · [CC-MODTYPES] https://raw.githubusercontent.com/anthropics/claude-code/main/mods/types/claude-code.d.ts
- [CX-SK] https://learn.chatgpt.com/docs/build-skills · [CX-MAN] https://learn.chatgpt.com/docs/codex-manual.md · [CX-CMD] https://learn.chatgpt.com/docs/developer-commands?surface=cli · [CX-SUB] https://learn.chatgpt.com/docs/agent-configuration/subagents · [CX-MODELS] https://learn.chatgpt.com/docs/models · [CX-HELP] local `codex exec review --help` (0.174.0) · [CX-SPAWN] https://github.com/openai/codex/blob/rust-v0.174.0/codex-rs/core/src/tools/handlers/multi_agents_spec.rs · [CX-ROLE] https://github.com/openai/codex/blob/rust-v0.174.0/codex-rs/core/src/agent/role.rs and …/core/src/agent/child_config.rs · [CX-RUI] …/core/src/tools/handlers/request_user_input.rs · [CX-PLAN] …/collaboration-mode-templates/templates/plan.md
- [AGY] https://antigravity.google/docs/cli/headless/
- [OWASP] https://top10.owasp.org/2025/ · [KEV] https://www.cisa.gov/known-exploited-vulnerabilities-catalog · [OSV] https://google.github.io/osv.dev/post-v1-querybatch/ · [GL] https://github.com/gitleaks/gitleaks · [OG] https://github.com/opengrep/opengrep · [SG] https://semgrep.dev/legal/rules-license · [CQ] https://github.com/github/codeql-cli-binaries/blob/main/LICENSE.md · [CSR] https://github.com/anthropics/claude-code-security-review
- [GSD] https://github.com/open-gsd/gsd-core · [SP] https://github.com/obra/superpowers · [OS] https://github.com/Fission-AI/OpenSpec · [SK] https://github.com/github/spec-kit · [BM] https://github.com/bmad-code-org/BMAD-METHOD · [CPC] https://github.com/openai/codex-plugin-cc
