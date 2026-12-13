# 07 · Workflow commands: `/snowy:*`

## Conclusions

- **One `snowy` plugin gives both agents the same eight commands.** You type `/snowy:plan` in Claude Code and `$snowy:plan` in Codex, because Codex invokes plugin skills with `$plugin:skill` and has no custom slash commands [CC-SK][CX-SK][CX-MAN].
- **A path, not a cage.** The default order is `plan → tasks → execute → review → validate → push`, but every command also works alone: `:review` on any diff, `:push` after a quick fix, `:plan` only to think.
- **Commands run only when you type them** (`disable-model-invocation` in Claude, `allow_implicit_invocation: false` in Codex), so they never fire by surprise and add nothing to the skill listing either agent reads.
- **One hidden folder per piece of work** holds the plan, tasks, review and UAT results, so any session of either agent can pick it up.
- **Model and effort are chosen per task,** at the moment each subagent starts. Both agents support this: Claude's Agent tool takes `model` and `effort` per call, and Codex's `spawn_agent` takes `model` and `reasoning_effort` [CC-SUB][CX-SPAWN]. A failing task escalates.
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
| `TASKS.md` | `:tasks`, `:execute`, `:validate` | One block per task: criteria it covers, RED/GREEN test, verify command, difficulty, model and effort, status |
| `REVIEW.md`, `review.json` | `:review` | Scanner and reviewer findings with severity and evidence, refutations, waivers, checklist results; the JSON is what the gate reads |
| `UAT.md` | `:validate` | Each criterion: pass, fail or skip, with evidence, a note and the time |
| `state.json` | all | Machine-readable progress and branch, so work resumes after a restart (`version, slug, title, status, branch, base, phase, created, updated, tasks, review, uat, pr`) |
| `.snowy/plans/INDEX.md` | `:plan` | Every plan with its status (draft, approved, in progress, done), branch and last update |
| `.snowy/waivers.json` | `snowy review waive` | Waived finding ids, each with a reason, author and expiry |
| `.snowy/private-scopes` | you | Package scopes (`@scope`, one per line) that `scan deps` never sends anywhere |

## Commands

### `/snowy:plan [goal]`

1. **Detect.** It looks for a plan on the current branch (`state.json`), then for any `PLAN.md` in the repo or `.snowy/plans/`. If one matches, it offers to continue it, and edits go into its change log. Otherwise it starts a new plan.
2. **Read first.** The agent's built-in explorer maps the relevant code, so nothing the code already answers gets asked.
3. **Interview,** one question at a time, multiple choice where possible. It covers the goal and why, scope and non-goals, constraints, testable acceptance criteria, risks and rollback, and test strategy, and stops once the plan is unambiguous (usually ≤ 8 questions).
   - Claude: `AskUserQuestion` [CC-TOOLS].
   - Codex: structured questions (`request_user_input`) exist only in Plan mode, and Plan mode can't write files [CX-RUI][CX-PLAN]. So in Codex the interview is plain numbered questions in chat.
4. **Write** `PLAN.md` and update `INDEX.md`. This runs in normal mode, because neither agent's plan mode can write files.
5. **Review.** The `plan-reviewer` checks for ambiguity, untestable criteria, missing edge cases, scope creep and risk gaps. It is the other agent family when installed, run headless and read-only, as in `:review`; otherwise a subagent at high effort. At most two rounds of revision, each shown as a diff.
6. **Approve.** You approve, and the status becomes `approved`.

### `/snowy:tasks`

1. Splits the approved plan into tasks, each small enough for one reviewable turn: about 8 files or 400 changed lines, the pace-guard notice level ([05](05-turn-review.md)), split at natural boundaries. Each task leaves the code working with its tests passing; a change that only works as a whole stays one task, marked large with the reason.
2. Orders them into **waves** by dependency. Tasks in one wave don't depend on each other.
3. Scores each task's **difficulty (1–5)** from ambiguity, coupling, risk (security, data, migrations, concurrency), size and test difficulty, and assigns a model and effort from §Routing. `TASKS.md` records the tier name, the Claude alias or the Codex family, never a model id or slug.

```markdown
### T3 · Reject expired tokens                          wave 2 · difficulty 4 · claude opus/max
Covers: AC2 "WHEN a token's exp is past THEN the API returns 401"
RED:    test "rejects a token whose exp is in the past" → `npm test -- verify` fails: expected 401, got 200
GREEN:  that test passes and the suite stays green
Verify: npm test && npm run typecheck
Status: todo
```

### `/snowy:execute [--wave N] [--task T3]`

For each wave, for each task:
1. **Implementer** subagent, started with the task's model and effort (in Codex, today's slug for the task's family, from one `snowy route codex` run at the start):
   - **RED:** writes the test first and shows it failing for the expected reason.
   - **GREEN:** makes the smallest change that passes, then runs the verify command.
   - Then refactors with the tests still green.
2. **Reviewer** subagent, in a fresh context one level above the implementer. Two passes: first spec (are the criteria met, and does the test really test them, RED before GREEN?), then code quality and scope. Verdict: pass, or block with findings.
3. **On a block, or two failed GREEN attempts,** the task escalates one step (§Routing) and retries. On the top model you can use, at `max`, it stops and asks you.
4. The task is marked done. Its turns appear in the session graph and turn review ([04](04-session-tree.md), [05](05-turn-review.md)).

Waves repeat until every task is done. In Claude, tasks in one wave that touch different files run in parallel with `isolation: worktree` [CC-SUB]. Codex subagents can't get their own worktree, so there they run one at a time. A TDD hook that refuses edits to non-test files before a failing test has been recorded is a later option; it needs the event pipeline.

### `/snowy:review [base]`

The diff is the branch against its base by default, or the turns of the active plan ([05](05-turn-review.md)).

| # | Stage | What runs | Blocks |
|---|---|---|---|
| 1 | Dependencies | Lockfiles (npm, pnpm, yarn, uv, poetry, pinned requirements) → OSV.dev batch query → CVE ids → match against **CISA's Known Exploited Vulnerabilities** feed (CC0, cached daily). Plus `npm audit` and `uv audit` where their lockfile exists and every package in it is public. Only public-registry package names leave the machine; scopes listed in `.snowy/private-scopes` never do [OSV][KEV]. snowy scores CVSS 3.x vectors itself; v4-only advisories use their GHSA label | KEV hit = CRITICAL; CVSS ≥ 9 = CRITICAL; ≥ 7 = HIGH |
| 2 | Secrets | Added lines and new files, against ~30 vendored high-signal rules from gitleaks (MIT, attributed); gitleaks or betterleaks if on PATH. A tracked `.env` is HIGH. Matches are never sent anywhere or printed whole [GL] | private key or provider token = HIGH |
| 3 | Code analysis (SAST) | opengrep, when installed, over the changed JS/TS, Python and shell files: snowy's own rules (`shared/review/sast-rules/`, each with examples checked by `opengrep test`) plus the security rules of opengrep's community set (LGPL-2.1 with the Commons Clause, a fork of the older semgrep-rules), pinned to a commit in `shared/review/opengrep-rules.json` and fetched once into the cache as rule files only, because that repo keeps example attack code that endpoint security flags. opengrep runs offline; only added lines count, and the matched code is never stored. Semgrep's current registry rules aren't used (their license forbids redistribution) and CodeQL isn't used on private code (license) [OG][SG][CQ] | snowy's rules: ERROR = HIGH, WARNING = MEDIUM; community rules: HIGH only at high confidence |
| 4 | Hygiene | Files over 500 kB, merge markers, debug leftovers, `.only` | warns |
| 5 | Cross-model review | The **other** agent reviews, read-only, against the diff and the stage 1–4 results. If Claude drove: `codex exec review -c sandbox_mode="read-only" --ephemeral -o <file> -`, with snowy's prompt on stdin naming the merge base and carrying the diff; `codex exec review` can't take `--base` with a prompt and ignores `--output-schema`, so snowy parses its rendered findings. If Codex drove: `claude -p --permission-mode dontAsk --output-format json --json-schema … --setting-sources user --settings '{"disableAllHooks":true}' --strict-mcp-config --tools Read,Grep,Glob`: the branch under review is untrusted, so the reviewer reads only user settings and runs no hooks or MCP servers [CC-PERM]. Fallbacks: the Antigravity CLI (`agy -p --mode plan --sandbox`), then the same agent in a fresh context [CX-HELP][CC-HL][AGY]. The prompt covers the OWASP Top 10:2025 (A01 Broken Access Control … A10 Mishandling of Exceptional Conditions), injection, auth, XSS, unsafe deserialization and logic errors. It is adapted from Anthropic's MIT-licensed security-review prompt [OWASP][CSR]. The reviewer runs at the difficulty-5 tier: `codex exec review -m "$(snowy route codex 5 --model)" -c model_reasoning_effort="max"`, or `claude -p --model fable --effort max`. `snowy review cross --turn <session>:<n>` reviews one agent turn's diff (its start and stop snapshots) instead of the branch | via the gate |
| 6 | Refute | Each would-block finding goes back to the authoring model: refute it with evidence, or concede. Refuted findings drop to MEDIUM | — |
| 7 | Gate | A finding blocks only if it is CRITICAL or HIGH, sits in changed lines, has file:line, a CWE or OWASP id and an exploit path, and isn't waived. Pre-existing problems never block. Waivers need a reason and expire after 30 days by default (`snowy review waive <id> --reason … [--days N]`, at most 365) | **yes** |
| 8 | Checklist | Tests, lint and typecheck, docs touched when APIs or flags changed, migrations with a rollback note, no commit to a protected branch, plus the repo's own rules (CONTRIBUTING, CLAUDE.md, AGENTS.md) | failing tests block |

Above 1,000 changed lines it asks before running stage 5, which is the costly one (`snowy review cross` refuses unless `--yes`). Results go to `REVIEW.md`, or `.snowy/reviews/` when no plan is active.

### `/snowy:validate`

Conversational user-acceptance testing over the definition of done:
1. Takes each `WHEN … THEN …` criterion from `PLAN.md` and the tasks.
2. Says what to check and exactly how (steps, commands, URLs), runs any automated check first, and shows the evidence.
3. Asks you **pass, fail or skip**, with a note: `AskUserQuestion` in Claude, plain chat in Codex.
4. Records each answer in `UAT.md`. Each failure becomes a task, and `:execute` picks it up.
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
| `plan-reviewer` | `:plan` | read-only | difficulty 5 tier, or the other family |
| `implementer` | `:execute` | read, edit, run commands | per task |
| `task-reviewer` | `:execute` | read-only, run tests | one level above the implementer |
| `security-reviewer` | `:review` (its prompt also goes to the other agent's CLI) | read-only, run scanners | difficulty 5 tier |

Codebase exploration uses each agent's built-in explorer.

### Skill trigger tests

`shared/evals/` holds one positive and one near-miss case per command, in `claude plugin eval`'s case.yaml format. `snowy gen` copies them into the plugin.
- **Positive:** the user types `/snowy:<command>`. Its text must load, and no other skill may run in its place.
- **Near-miss:** a request that sounds like the command without typing it. The snowy skill must neither run nor load, which guards the collisions with code-review, ship, plan mode and `/btw`.

The graders are all free (regex and `tool_used`). The cases can't run commands or edit files. `snowy evals` checks the cases' structure without a model. `snowy evals --run` runs `claude plugin eval plugins/claude-plugin --no-publish --ablation none` (24 sessions for the current 16 cases) and keeps the report in `~/.local/state/snowy/evals/`.

## Routing: model and effort by difficulty

Decided 2026-12-09: plan with the strongest model, execute each task on the model its difficulty calls for, never below Sonnet.

| Difficulty | Task shape | Claude (alias · effort) | Codex (family · effort) |
|---|---|---|---|
| 5 critical | Security-sensitive code, cross-module design, concurrency, data migration | `fable` · `max` (`opus` when Fable can't be used) | `astra` · `max` |
| 4 hard | Multi-file feature, subtle bug, unclear test seam | `opus` · `max` | `astra` · `max` |
| 3 standard | Clear scope, 1–3 files, obvious tests | `opus` · `xhigh` | `astra` · `xhigh` |
| 2 easy | Mechanical edits, config, docs, test scaffolds | `sonnet` · `xhigh` | `sol` · `xhigh` |
| 1 lookup | Search, summarize, inventory | `sonnet` · `xhigh` | `sol` · `xhigh` |

- **Always the newest model of a family.** Claude's column holds aliases, which Claude Code resolves when the agent starts: on the Anthropic API, `opus` → Opus 5.5, `sonnet` → Sonnet 5.5, `fable` → Fable 5.2 [CC-MODEL]. Codex has no aliases, so its column holds families. `snowy route codex` resolves each one at the time of use to the newest `gpt-<version>-<family>` that `codex debug models` lists, comparing versions numerically (6.10 beats 6.2). When Codex can't answer, it uses the last-known slug from `shared/routing.json` and prints a note.
- **Matched across vendors.** Codex calls `gpt-6.2-astra` its "most capable model for complex coding and professional work" and `gpt-6.2-sol` its "fast, go-to model for coding and everyday work". So astra pairs with opus and fable, and sol with sonnet. Codex has nothing above astra, so difficulties 5 and 4 both run astra at `max`, as Claude does when Fable can't be used.
- **Left out:** Haiku, the luna family, and Codex's `ultra` effort ("maximum reasoning with automatic task delegation"), because an implementer must not delegate.
- **Escalate:** after a reviewer block or two failed GREEN attempts, raise the effort one step at a time up to `max`. At `max`, move to the next model up (`sonnet → opus → fable`, `sol → astra`), also at `max`. On the top model you can use, at `max`, stop and ask you. There is no separate last resort [CC-MODEL][CX-MODELS].
- **A model you can't use:** in Claude, if the Agent call fails or Claude Code reports that it ran the agent on another model, the next model down the ladder takes its place (`fable → opus`) [CC-SUB]. In Codex, `snowy route` returns only models Codex lists.
- **Calibrate:** if a level passes first time three times in a row, `:tasks` suggests one level lower for similar tasks, and `snowy stats` reports assigned versus needed difficulty. It reads the `history` lines of every `.snowy/plans/*/TASKS.md` it can find (snowy's known repos, recent session folders, the current one). For each assigned difficulty it reports tasks passed, first-time passes, mean attempts and the needed difficulty: the lowest routing row at or above the model and effort the task passed at.
- **Keep the cache:** model and effort are set per subagent call, never in a skill's frontmatter, because switching the session's model makes the next request re-read the whole history uncached [CC-CACHE].
- **Codex agent files fix only the effort.** A model in a role file would override the slug each spawn passes [CX-ROLE], so `~/.codex/agents/snowy-*.toml` sets none.
- `snowy route [claude|codex] [1-5] [--model] [--json]` prints today's model and effort per difficulty. Skills put `-m "$(snowy route codex 5 --model)"` in shell commands. Names checked 2026-12-09 (Claude: [CC-MODEL]; Codex: `codex debug models`, 0.174.0). A new model within a family needs no change. A new family or effort is a one-line change in `shared/routing.json`, then `snowy gen`.

## Delivery and build

| Piece | Claude Code | Codex |
|---|---|---|
| Commands | Plugin skills → `/snowy:plan` … | The same skill files → `$snowy:plan` … |
| Agents | Plugin `agents/*.md` | Generated `~/.codex/agents/snowy-*.toml` |
| Per-task model and effort | Agent tool `model` (alias) + `effort` | `spawn_agent` `model` (today's slug from `snowy route codex`) + `reasoning_effort` |
| Interviews and UAT | `AskUserQuestion` | Numbered questions in chat |
| Who drove? | `CLAUDECODE=1` is set | No documented marker, so the Codex copy of the skill has the driver written in |
| `:ask` | Plugin skill (the name) + mod (the answer) | `/side` |

Built in **Slice 3** ([roadmap](06-roadmap.md), done 2026-12-08): the skills, the four agents, `snowy scan deps|secrets|hygiene`, `snowy review cross|gate|waive|waivers`, the `:ask` mod, and the plugin in this repo's own marketplace `snowy-config`, with tests for the scanners and the gate. One source in `shared/skills/snowy-*/`, `shared/agents/` and `shared/routing.json`; `snowy gen` writes `plugins/claude-plugin/` and `plugins/codex-plugin/`.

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
