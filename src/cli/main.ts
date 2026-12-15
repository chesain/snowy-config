// snowy command line. No argument library: subcommands, --flags, exit codes
// 0 ok, 1 failure or refusal, 2 usage error.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolvePaths } from '../core/paths.ts';
import { collectSecrets, makeOutput, usage } from '../core/redact.ts';
import type { Output } from '../core/redact.ts';
import { formatDoctor, runDoctor } from '../safety/doctor.ts';
import { applySlice1, backupList, backupRestore, cleanupCcdeck, switchOff, switchOn, uninstall } from '../safety/ops.ts';
import { shellPathOn } from '../safety/shellpath.ts';
import type { Ctx, Feature } from '../safety/ops.ts';
import type { OsascriptRunner, TrashMover } from '../safety/ccdeck.ts';
import { applySlice2, isPiece, slice2Switch, SLICE2_PIECES } from '../prune/pieces.ts';
import { herdrFor } from '../prune/herdr.ts';
import type { HerdrRunner } from '../prune/herdr.ts';
import { envCommand, revealCommand } from '../env/command.ts';
import { readJson } from '../core/jsonfile.ts';
import { applySlice3, hasSlice3Content, isSlice3Piece, slice3Switch, SLICE3_PIECES } from '../plugin/pieces.ts';
import { checkRepo, driftCount, writeRepo } from '../plugin/gen.ts';
import { codexRunner, routeCommand } from '../plugin/route.ts';
import type { CodexRunner } from '../plugin/route.ts';
import { plansCommand } from '../plans/plans.ts';
import { applySlice4, pipelineSwitch } from '../pipeline/install.ts';
import type { CcRunner } from '../pipeline/build.ts';
import { formatPipeline, pipelineStatus } from '../pipeline/doctor.ts';
import { formatBench, runBench } from '../pipeline/bench.ts';
import { daemonStart, daemonStatus, daemonStop } from '../daemon/control.ts';
import { runDaemon } from '../daemon/run.ts';
import { reviewMain, scanMain } from '../review/cmd.ts';
import { toolsFor } from '../scan/tools.ts';
import type { ScanTools } from '../scan/tools.ts';
import { applySlice5, turnsSwitch } from '../turns/install.ts';
import { formatTurns, turnsStatus } from '../turns/doctor.ts';
import { gcCommand, turnLastCommand, turnsCommand } from '../turns/cli.ts';
import { treeCommand } from '../tree/command.ts';
import { realRunners } from '../tree/actions.ts';
import type { Runner } from '../tree/actions.ts';
import { applySlice8, treeSwitch } from '../tree/install.ts';
import { formatTree, treeStatus } from '../tree/doctor.ts';
import { reloadAfterOff, sidebarActive, sidebarSwitch } from '../tree/sidebar.ts';
import type { ConfigCheck } from '../tree/sidebar.ts';
import { formatSidebar, sidebarStatus } from '../tree/sidebar-doctor.ts';
import type { ItermReader } from '../tree/sidebar-doctor.ts';
import { applySlice6, paceSwitch, vscodeSwitch } from '../turn-review/install.ts';
import { formatSlice6, slice6Status } from '../turn-review/doctor.ts';
import { reviewOpen } from '../turn-review/review.ts';
import { applySlice7, isSlice7Piece, slice7Switch } from '../notify/install.ts';
import { formatSlice7, slice7Status } from '../notify/doctor.ts';
import type { HerdrCaller } from '../consumers/herdr-tokens.ts';
import { applySlice9, isSlice9Piece, slice9On, sync, update } from '../sync/sync.ts';
import { hasSlice9Content } from '../sync/content.ts';
import { formatSlice9, slice9Status } from '../sync/doctor.ts';
import { vendorHerdr } from '../sync/vendor.ts';
import { workOverlayOn } from '../overlay/piece.ts';
import { capture as overlayCapture } from '../overlay/capture.ts';
import { duplicatesOn } from '../overlay/duplicates.ts';
import { formatOverlay, overlayStatus } from '../overlay/doctor.ts';
import { gitExec } from '../git/exec.ts';
import type { GitExec } from '../git/exec.ts';
import { applySlice11, hasSlice11Content, isSlice11Piece, slice11Switch, SLICE11_PIECES } from '../codex/pieces.ts';
import { formatSlice11, slice11Doctor } from '../codex/doctor.ts';
import { statsCommand } from '../stats/cmd.ts';
import { evalsCommand, realEvalRunner } from '../review/evals.ts';
import type { EvalRunner } from '../review/evals.ts';
import { NEW_AGENTS, newTask } from '../new/new.ts';
import type { NewAgent } from '../new/new.ts';
import { dryRunNotes, dryState } from '../bootstrap/notes.ts';

export const VERSION = '0.1.0';

const HELP = `snowy ${VERSION}: one setup for Claude Code and Codex

Usage:
  snowy doctor [--json] [--days N]            read-only health report (hooks, deny rules,
                                              ccdeck leftovers, managed policy, hook cost,
                                              slice2 state, skill-listing size)
  snowy switch dead-hooks on|off [--dry-run]  remove / restore the ccdeck and cc-status hooks
  snowy switch cred-deny on|off [--dry-run]   add / remove snowy's credential-store deny rules
  snowy switch env-mask on|off [--dry-run]    .env read denies, an ask rule for --reveal and the
                                              ~/.local/bin/snowy link (the rule is in claude/CLAUDE.md)
  snowy switch shell-path on|off [--dry-run]  put ~/.local/bin on PATH at the end of ~/.zshrc (only when it
                                              is not on PATH yet and the shell is zsh)
  snowy cleanup ccdeck [--dry-run]            move ccdeck leftovers to the Trash
  snowy apply slice1 [--dry-run]              dead-hooks on, the ~/.local/bin/snowy link, cleanup ccdeck,
                                              shell-path on (cred-deny and env-mask's .env rules are opt-in)

Slice 2, prune and tidy (snowy switch <piece> on|off [--dry-run]):
  skills             move the skills in shared/skills/remove.txt out of ~/.agents/skills
                     into the backup folder, drop their links and .skill-lock.json entries
  herdr-skill        replace the ~/.claude/skills/herdr copy with a link to ~/.agents/skills/herdr,
                     refreshing that SKILL.md from \`herdr --skill\` first
  plugins            set the ids in claude/disable-plugins.txt to false in enabledPlugins
  pr-attribution     attribution.pr = "" (commit attribution unchanged); the rule for PR
                     descriptions and comments is in claude/CLAUDE.md
  herdr-rule         reword the herdr helper paragraph in ~/.claude/CLAUDE.md
  postman-leftovers  move ~/AGENTS.md and ~/postman into the backup folder
  herdr-plugin       \`herdr plugin unlink testy-cool.herdr-sidebar\` (registry backed up first)
  snowy apply slice2 [--dry-run]              every piece above, in that order

Slice 3, workflow commands (snowy switch <piece> on|off [--dry-run]):
  snowy-plugin-claude  extraKnownMarketplaces["snowy-config"] (this repo, a local directory) and
                       enabledPlugins["snowy@snowy-config"] in ~/.claude/settings.json: /snowy:plan …
  snowy-plugin-codex   a marked block in ~/.codex/config.toml: [marketplaces.snowy-config] (local)
                       and [plugins."snowy@snowy-config"] enabled: $snowy:plan …
  snowy-agents-codex   the generated ~/.codex/agents/snowy-*.toml worker agents
  snowy apply slice3 [--dry-run]              every piece above, in that order
  snowy gen [--check] [--dry-run]             regenerate plugins/ and the marketplace files in this
                                              repo from shared/ (--check: exit 1 when they differ)
  snowy route [claude|codex] [plan|1-5] [--model] [--json]
                                              worker models and efforts by difficulty, or plan for planning
                                              Codex uses the newest family member from \`codex debug models\`
  snowy plans init [<slug>] [--title T] [--dry-run] [--json]
                                              create .snowy/plans/ in this repo, exclude .snowy/ in
                                              .git/info/exclude, refresh INDEX.md; with a slug, a new plan
  snowy plans list [--json]                   every plan in this repo
  snowy plans current [--json]                the plan for the current branch (exit 1 when none)
  snowy install [--dry-run]                   apply every implemented slice, in order

Slice 4, event pipeline (shadow: snowy observes beside the existing hooks):
  snowy switch pipeline on|off [--dry-run]    build and install ~/.local/bin/snowy-hook, add snowy's
                                              hooks to ~/.claude/settings.json and ~/.codex/hooks.json
                                              (and ~/.codex-personal/hooks.json when that home exists)
  snowy apply slice4 [--dry-run]              the same as \`snowy switch pipeline on\`
  snowy daemon start|stop|restart|status [--json]   the event daemon (hooks start it on demand)
  snowy doctor --bench [--json]               replay 200 fixture events; p95 must be < 50 ms

Slice 5, turn snapshots (what each agent turn changed, kept in refs/snowy/* of the repo):
  snowy switch turns on|off [--dry-run]       the turns consumer in pipeline.json (the turn-size and
                                              Changed/Why/Check rule is in claude/CLAUDE.md; off leaves
                                              the snapshots; see gc --all)
  snowy apply slice5 [--dry-run]              the same as \`snowy switch turns on\`
  snowy turns list [--repo P] [--unreviewed] [--json]   turn records, newest first
  snowy turns show <id> [--json]              one turn: files, who changed them, flags, summary
  snowy turns diff <id> [-- <path>…]          git diff of the turn's start and stop snapshots
  snowy turns review <id>|--all [--repo P]    mark turns reviewed
  snowy turns review [--repo P]               (no id) open the oldest unreviewed turn here in VS Code
  snowy turns ack [<id>]                      let the next prompt through the pace gate
  snowy gc [--all] [--dry-run] [--json]       drop snapshots 30 days after the turn or 7 after review;
                                              --all: every refs/snowy/* ref and every turn record
  snowy env [file…] [--json]                  every key of the repo's .env files, secrets masked
  snowy env --reveal KEY [--file F]           print one full value (Claude asks you first; Codex refuses it)

Slice 6, VS Code review extension and pace guard:
  snowy switch vscode on|off [--dry-run]      install the Snowy Turns extension (code --install-extension
                                              vscode/dist/snowy-turns-<v>.vsix, built first with npm when
                                              missing) and the daemon's VS Code opener
  snowy switch paceguard on|gate|off [--dry-run]
                                              on: notice + warn (the next prompt after a large unreviewed
                                              turn tells the agent to keep it small); gate: also hold the next
                                              prompt until that turn is reviewed (snowy turns ack, or !skip)
  snowy apply slice6 [--dry-run]              vscode on (skipped when the .vsix or \`code\` is missing), paceguard on

Slice 7, herdr state and notifications (consumers in the daemon; switches in pipeline.json):
  snowy switch herdr on|off [--dry-run]       report each herdr-hosted session's state to herdr
                                              (working while subagents run, blocked on a permission
                                              request); off hands every pane back to herdr
  snowy switch notify on|off [--dry-run]      one "needs you" notification per session state change:
                                              herdr notification.show, else macOS; rate-limited,
                                              skipped on the focused pane and where herdr pops up itself
  snowy apply slice7 [--dry-run]              both of the above

Slice 8, session tree:
  snowy tree [--compact]                      the session graph (g) and tree (t); Enter focuses a
                                              session's pane or opens a turn's diff, r reviews,
                                              ! needs me, / search, s subagents, q quit
  snowy tree --once [--json] [--compact] [--width N] [--color|--no-color]
                                              one frame (or the tree as JSON) for scripts
  snowy tree --summary                        one short line (herdr's tab bar)
  snowy tree review [--pane ID]               open the latest turn of a herdr pane's session in VS Code
  snowy switch tree on|off [--dry-run]        sessions consumer on, herdr plugin linked, herdr's
                                              prefix+d key and tab-bar summary moved from agent-board
  snowy apply slice8 [--dry-run]              the same as \`snowy switch tree on\`
  snowy switch sidebar on|off [--dry-run]     the session tree in herdr's Agents list: running
                                              subagents and a turn line under each session, forks
                                              under their parents, in snowy's order: herdr-radar's
                                              sidebar block becomes snowy's, checked, then reloaded
                                              (rolled back unless herdr says applied); herdr-radar's
                                              own order goes off; needs herdr-radar

Slice 9, one source of truth (this repo generates each agent's native files):
  snowy sync [--dry-run] [--rebuild] [--replace a,b]
                                              whole instruction files for Claude and every Codex home,
                                              skill links into ~/.agents/skills and ~/.claude/skills (snowy.lock),
                                              and the Slice 3 pieces that are on; --rebuild runs \`snowy gen\` and
                                              rebuilds the hook client first; --replace lets the named skills'
                                              differing copies go into the backup folder
  snowy update                                git pull --ff-only in this repo, then \`snowy sync --rebuild\`
  snowy switch instructions|skill-links on|off [--dry-run]   one piece of sync
  snowy apply slice9 [--dry-run]              the same as \`snowy sync\`
  snowy vendor herdr [--dry-run]              refresh shared/skills/herdr from \`herdr --skill\` and pin
                                              herdr's version in snowy.lock (writes the repo only)

Slice 11, Codex parity and the personal home (each piece covers both Codex homes, $CODEX_HOME
(default ~/.codex) and ~/.codex-personal; snowy switch <piece> on|off [--dry-run]):
  codex-perms        default_permissions = "snowy" and [permissions.snowy] in config.toml: the
                     :workspace sandbox with the agents' login files unreadable (codex/deny.txt)
  codex-env          the envguard consumer (Codex PreToolUse: direct .env reads point to \`snowy env\`)
                     and rules/snowy.rules (forbids \`snowy env --reveal\`: you run it in your own shell)
  codex-trust        drop the [projects] trust entries in codex/untrust.txt (~ and ~/code)
  codex-stale        drop old Codex keys (features.js_repl, features.multi_agent) and stale [hooks.state] trust
  codex-ui           [tui] status_line and notifications from codex/tui.toml
  codexp             ~/.local/bin/codexp: codex with CODEX_HOME=~/.codex-personal
  snowy apply slice11 [--dry-run]             every piece above, in that order

Slice 10, the work overlay (local/overlay/, private, never published):
  snowy overlay capture [--dry-run]           copy today's work entries in ~/.claude/settings.json (those
                                              naming local/overlay/work-names.txt) into the overlay;
                                              secret-looking env values stay in place, listed by name
  snowy switch work-overlay on|off [--dry-run]
                                              the overlay step of \`snowy sync\`: owns the overlay's entries
                                              (entries already there are taken over unchanged)
  snowy switch org-duplicates on|off [--dry-run]
                                              opt-in: turn off the org-synced copy (<name>@synced) of each
                                              org plugin that is also installed from its marketplace

Slice 12, additions:
  snowy new <task> [--agent claude|codex] [--base <ref>] [--no-agent] [--dry-run]
                                              a branch and worktree named after the task, in herdr's
                                              worktrees folder (~/.herdr/worktrees/<repo>/<task>); inside
                                              herdr also a pane there with the agent started; outside,
                                              the cd and agent command to run (the tree's n key does the same)
  snowy turns last --session <id> [--json]    a session's newest turn record, and whether snowy records
                                              turns (the Claude pane /snowy:turn shows it)

  snowy uninstall [--dry-run]                 undo every snowy change, newest first
  snowy backup list [--json]                  list journal entries
  snowy backup restore <id> [--dry-run]       undo one journal entry

Slice 3, review tools (run inside a git repository; findings as JSON with --json):
  snowy scan deps [--json] [--base <ref>] [--offline]
                     lockfiles → OSV → CISA KEV (plus npm audit / uv audit when present);
                     only public-registry package names and versions are sent
  snowy scan secrets [--json] [--base <ref>]   added lines vs vendored gitleaks rules, tracked .env
  snowy scan sast [--json] [--base <ref>] [--offline]
                     opengrep (when on PATH) over changed JS/TS, Python and shell files, with
                     snowy's rules and the pinned community rules (fetched once, rule files only)
  snowy scan hygiene [--json] [--base <ref>]   large files, merge markers, debug leftovers, .only
  snowy review cross [--json] [--base <ref>] [--driver claude|codex] [--max-lines N]
                     [--findings <file>] [--yes]
                     the other agent reviews the diff, read-only, at the difficulty-5 model and
                     effort of \`snowy route\`; refuses over N changed lines (default 1000)
                     unless --yes, because it costs money
  snowy review cross --turn <session>:<n> [--json] [--driver …] [--max-lines N] [--yes]
                     the same for one agent turn: the diff between its snapshots
  snowy review gate [--json] [--findings <file>] [--base <ref>]
                     exit 0 pass, 1 blocked; says why each blocker blocks
  snowy review waive <finding-id> --reason "<text>" [--days 30]
  snowy review waivers [--json]               waivers in .snowy/waivers.json, active and expired

Slice 12, usage and calibration:
  snowy stats [--json] [--days N]             sessions, turns, tool calls, skills, slash commands,
                                              subagents, models and tokens for both agents (default
                                              30 days), turn sizes, hook latency, routing calibration;
                                              aggregate counts only, no transcript text
  snowy stats --recalibrate [--days N] [--apply [--dry-run]] [--json]
                                              propose pace thresholds from the last 90 days of turns;
                                              --apply writes them to pipeline.json (journaled)
  snowy evals [--json]                        list the snowy plugin's skill trigger evals (shared/evals)
                                              and check their structure; no model runs
  snowy evals --run                           run them: claude plugin eval plugins/claude-plugin
                                              --no-publish (costs tokens; results in ~/.local/state/snowy/evals)

Every change is backed up and journaled in $XDG_DATA_HOME/snowy (default
~/.local/share/snowy). --dry-run writes nothing. SNOWY_HOME replaces the home
folder for trial runs; then the Trash is $SNOWY_HOME/.Trash, and neither Finder
(osascript) nor herdr is ever run.

Exit codes: 0 ok, 1 failure or refusal, 2 usage error.`;

export type MainOpts = {
  env?: NodeJS.ProcessEnv;
  stdout?: (s: string) => void;
  stderr?: (s: string) => void;
  trash?: TrashMover;
  osascript?: OsascriptRunner;
  /** how herdr runs; null = never. Default: the real herdr, only when SNOWY_HOME is the real home */
  herdr?: HerdrRunner | null;
  now?: () => Date;
  cwd?: string;
  /** how cc runs for the hook client; null = never (use the sh fallback) */
  cc?: CcRunner | null;
  /** PATH lookup, process runner and HTTP for scans and reviews; default: real ones only in the real home */
  scanTools?: ScanTools | null;
  /** how tmux and `code` run for `snowy tree`; null = never. Default: real only in the real home */
  tmux?: Runner | null;
  code?: Runner | null;
  /** npm, to build the VS Code extension when its .vsix is missing; null = never. Default: real only in the real home */
  npm?: Runner | null;
  /** the node binary herdr's config.toml entries run (default: this process's) */
  node?: string;
  /** herdr's socket for `snowy switch herdr off`; null = never. Default: the real one only in the real home */
  herdrCaller?: HerdrCaller | null;
  /** \`snowy switch sidebar\`: \`herdr config check\` (null = skip) and herdr-radar's daemon liveness; default: real only in the real home */
  sidebar?: { check?: ConfigCheck | null; alive?: (pid: number) => boolean; iterm?: ItermReader | null };
  /** git for `snowy update`; null = never. Default: the real git only in the real home */
  git?: GitExec | null;
  /** `snowy update` runs `snowy sync --rebuild` from the pulled code through this; default: a child process */
  relaunch?: (args: string[]) => Promise<number>;
  /** `snowy review cross`: how `codex debug models` runs to pick the reviewer's model; null = never. Default: real only in the real home */
  codexModels?: CodexRunner | null;
  /** `snowy evals --run`: how `claude plugin eval` runs; null = never. Default: real only in the real home */
  evalRunner?: EvalRunner | null;
};

type Parsed = { args: string[]; flags: Set<string>; values: Map<string, string>; days: number; help: boolean; version: boolean; error?: string; dashdash?: string[] };

const VALUE_FLAGS = new Set(['--reveal', '--file', '--title', '--base', '--findings', '--driver', '--max-lines', '--reason', '--repo', '--width', '--pane', '--replace', '--turn', '--agent', '--session']);
const KNOWN = new Set(['--dry-run', '--json', '--check', '--bench', '--quiet', '--offline', '--yes', '--unreviewed', '--all', '--once', '--compact', '--summary', '--color', '--no-color', '--model', '--rebuild', '--recalibrate', '--apply', '--run', '--no-agent']);

function parse(argv: string[]): Parsed {
  const p: Parsed = { args: [], flags: new Set(), values: new Map(), days: 7, help: false, version: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      p.dashdash = argv.slice(i + 1);
      break;
    } else if (a === '-h' || a === '--help') p.help = true;
    else if (a === '-V' || a === '--version') p.version = true;
    else if (a === '--days' || a.startsWith('--days=')) {
      const v = a.includes('=') ? a.slice(7) : argv[++i];
      const n = Number(v);
      if (!Number.isInteger(n) || n < 1 || n > 3650) p.error = '--days needs a whole number of days (1-3650)';
      else p.days = n;
    } else if (VALUE_FLAGS.has(a.split('=')[0])) {
      const name = a.split('=')[0];
      const v = a.includes('=') ? a.slice(name.length + 1) : argv[++i];
      if (!v || v.startsWith('--')) p.error = `${name} needs a value`;
      else p.values.set(name, v);
      p.flags.add(name);
    } else if (a.startsWith('-')) {
      if (KNOWN.has(a)) p.flags.add(a);
      else p.error = `unknown option ${a}`;
    } else p.args.push(a);
  }
  return p;
}

/** --replace a,b → [a, b] */
const replaceList = (p: Parsed): string[] => (p.values.get('--replace') ?? '').split(',').map((s) => s.trim()).filter(Boolean);

function allow(o: Output, p: Parsed, flags: string[]): boolean {
  for (const f of p.flags) {
    if (!flags.includes(f)) {
      usage(o, `${f} is not valid for \`${p.args.join(' ')}\``);
      return false;
    }
  }
  return true;
}

export async function main(argv: string[], opts: MainOpts = {}): Promise<number> {
  const o = makeOutput(opts.stdout ?? ((s) => process.stdout.write(s)), opts.stderr ?? ((s) => process.stderr.write(s)));
  const p = parse(argv);
  if (p.version) {
    o.out(VERSION);
    return 0;
  }
  if (p.help || p.args.length === 0) {
    o.out(HELP);
    return p.help ? 0 : 2;
  }
  if (p.error) return usage(o, p.error);
  const paths = resolvePaths(opts.env ?? process.env);
  const ctx: Ctx = { paths, o, trash: opts.trash, osascript: opts.osascript, herdr: herdrFor(paths, opts.herdr), now: opts.now };
  const dry = p.flags.has('--dry-run');
  const [cmd, a1, a2, ...rest] = p.args;
  try {
    switch (cmd) {
      case 'doctor': {
        if (p.args.length > 1) return usage(o, 'doctor takes no arguments');
        if (!allow(o, p, ['--json', '--bench'])) return 2;
        if (p.flags.has('--bench')) {
          const r = await runBench(paths, opts.cc);
          if (p.flags.has('--json')) o.out(JSON.stringify(r, null, 2));
          else for (const line of formatBench(r)) o.out(line);
          return r.ok ? 0 : 1;
        }
        // collect env values first so nothing below can print them
        try {
          collectSecrets(readJson(paths.claudeSettings).data, o.secrets);
        } catch {
          /* doctor reports the problem */
        }
        const report = await runDoctor(paths, { days: p.days, now: ctx.now ? ctx.now() : new Date(), envPath: (opts.env ?? process.env).PATH, herdr: ctx.herdr, reviewTools: toolsFor(paths, (opts.env ?? process.env).PATH, opts.scanTools) });
        const pipeline = await pipelineStatus(paths, { days: p.days, now: ctx.now ? ctx.now() : new Date() });
        const turns = await turnsStatus(paths, { days: p.days, now: ctx.now ? ctx.now() : new Date() });
        const tree = await treeStatus(paths, ctx.now ? ctx.now() : new Date());
        const slice6 = await slice6Status(paths, ctx.now ? ctx.now() : new Date());
        const slice7 = await slice7Status(paths, ctx.now ? ctx.now() : new Date());
        const sidebar = await sidebarStatus(paths, { herdrCaller: opts.herdrCaller, env: opts.env ?? process.env, alive: opts.sidebar?.alive, iterm: opts.sidebar?.iterm });
        const slice9 = slice9Status(paths, { herdr: ctx.herdr });
        const slice11 = await slice11Doctor(paths);
        const overlay = overlayStatus(paths);
        if (p.flags.has('--json')) o.out(JSON.stringify({ ...report, pipeline, turns, slice6, slice7, tree, sidebar, slice9, slice11, overlay }, null, 2));
        else for (const line of [...formatDoctor(report, paths), ...formatPipeline(pipeline, paths), ...formatTurns(turns, paths), ...formatSlice6(slice6, paths), ...formatSlice7(slice7), ...formatTree(tree, paths), ...formatSidebar(sidebar, paths), ...formatSlice9(slice9), ...formatSlice11(slice11, paths), ...formatOverlay(overlay)]) o.out(line);
        return 0;
      }
      case 'switch': {
        if (a1 === 'tree' && ['on', 'off'].includes(a2) && !rest.length) {
          if (!allow(o, p, ['--dry-run'])) return 2;
          return await treeSwitch({ ...ctx, env: opts.env ?? process.env, node: opts.node }, a2 === 'on', dry);
        }
        if (a1 === 'sidebar' && ['on', 'off'].includes(a2) && !rest.length) {
          if (!allow(o, p, ['--dry-run'])) return 2;
          return await sidebarSwitch({ ...ctx, env: opts.env ?? process.env, herdrCaller: opts.herdrCaller, checkConfig: opts.sidebar?.check, alive: opts.sidebar?.alive }, a2 === 'on', dry);
        }
        if (a1 === 'shell-path' && ['on', 'off'].includes(a2) && !rest.length) {
          if (!allow(o, p, ['--dry-run'])) return 2;
          return a2 === 'on' ? shellPathOn({ ...ctx, env: opts.env ?? process.env }, dry) : switchOff(ctx, 'shell-path', dry);
        }
        if (a1 === 'pipeline' && ['on', 'off'].includes(a2) && !rest.length) {
          if (!allow(o, p, ['--dry-run'])) return 2;
          return await pipelineSwitch({ ...ctx, cc: opts.cc, env: opts.env ?? process.env }, a2 === 'on', dry);
        }
        if (a1 === 'vscode' && ['on', 'off'].includes(a2) && !rest.length) {
          if (!allow(o, p, ['--dry-run'])) return 2;
          return await vscodeSwitch({ ...ctx, code: opts.code, npm: opts.npm }, a2 === 'on', dry);
        }
        if (a1 === 'paceguard' && ['on', 'off', 'gate'].includes(a2) && !rest.length) {
          if (!allow(o, p, ['--dry-run'])) return 2;
          return await paceSwitch({ ...ctx, code: opts.code }, a2 as 'on' | 'off' | 'gate', dry);
        }
        if (a1 === 'turns' && ['on', 'off'].includes(a2) && !rest.length) {
          if (!allow(o, p, ['--dry-run'])) return 2;
          return await turnsSwitch(ctx, a2 === 'on', dry);
        }
        if (isSlice9Piece(a1) && ['on', 'off'].includes(a2) && !rest.length) {
          if (!allow(o, p, ['--dry-run', ...(a1 === 'skill-links' && a2 === 'on' ? ['--replace'] : [])])) return 2;
          return a2 === 'on' ? slice9On({ ...ctx, replace: replaceList(p) }, a1, dry) : switchOff(ctx, a1, dry);
        }
        if (isSlice11Piece(a1) && ['on', 'off'].includes(a2) && !rest.length) {
          if (!allow(o, p, ['--dry-run'])) return 2;
          return await slice11Switch({ ...ctx, env: opts.env ?? process.env }, a1, a2 === 'on', dry);
        }
        if ((a1 === 'work-overlay' || a1 === 'org-duplicates') && ['on', 'off'].includes(a2) && !rest.length) {
          if (!allow(o, p, ['--dry-run'])) return 2;
          if (a2 === 'off') return switchOff(ctx, a1, dry);
          return a1 === 'work-overlay' ? workOverlayOn(ctx, dry) : duplicatesOn(ctx, dry);
        }
        if (isSlice7Piece(a1) && ['on', 'off'].includes(a2) && !rest.length) {
          if (!allow(o, p, ['--dry-run'])) return 2;
          return await slice7Switch({ ...ctx, env: opts.env ?? process.env, herdrCaller: opts.herdrCaller }, a1, a2 === 'on', dry);
        }
        if (!['dead-hooks', 'cred-deny', 'env-mask', ...SLICE2_PIECES, ...SLICE3_PIECES].includes(a1) || !['on', 'off'].includes(a2) || rest.length)
          return usage(o, `usage: snowy switch ${['dead-hooks', 'cred-deny', 'env-mask', 'shell-path', ...SLICE2_PIECES, ...SLICE3_PIECES, 'pipeline', 'turns', 'vscode', 'herdr', 'notify', 'tree', 'sidebar', 'instructions', 'skill-links', ...SLICE11_PIECES, 'work-overlay', 'org-duplicates'].join('|')} on|off [--dry-run]\n       snowy switch paceguard on|gate|off [--dry-run]`);
        if (!allow(o, p, ['--dry-run'])) return 2;
        if (isPiece(a1)) return slice2Switch(ctx, a1, a2 === 'on', dry);
        if (isSlice3Piece(a1)) return slice3Switch(ctx, a1, a2 === 'on', dry);
        return a2 === 'on' ? switchOn(ctx, a1 as Feature, dry) : switchOff(ctx, a1 as Feature, dry);
      }
      case 'new': {
        if (!allow(o, p, ['--agent', '--base', '--no-agent', '--dry-run'])) return 2;
        const task = p.args.slice(1).join(' ').trim();
        const agent = p.values.get('--agent') ?? 'claude';
        if (!task || !NEW_AGENTS.includes(agent as NewAgent)) return usage(o, 'usage: snowy new <task> [--agent claude|codex] [--base <ref>] [--no-agent] [--dry-run]');
        const env = opts.env ?? process.env;
        const git = opts.git !== undefined ? opts.git : gitExec(env);
        if (!git) return usage(o, 'snowy new needs git');
        const r = await newTask({ task, agent: agent as NewAgent, base: p.values.get('--base'), noAgent: p.flags.has('--no-agent'), dryRun: dry, cwd: opts.cwd ?? process.cwd(), env, paths, git, herdr: ctx.herdr });
        // what was done goes to stdout; a refusal or failure (the last line) to stderr
        r.lines.forEach((line, i) => (r.code !== 0 && i === r.lines.length - 1 ? o.err : o.out)(line));
        return r.code;
      }
      case 'cleanup': {
        if (a1 !== 'ccdeck' || a2 !== undefined) return usage(o, 'usage: snowy cleanup ccdeck [--dry-run]');
        if (!allow(o, p, ['--dry-run'])) return 2;
        return cleanupCcdeck(ctx, dry);
      }
      case 'apply': {
        if (a1 === 'slice8' && a2 === undefined) {
          if (!allow(o, p, ['--dry-run'])) return 2;
          return await applySlice8({ ...ctx, env: opts.env ?? process.env, node: opts.node }, dry);
        }
        if (a1 === 'slice11' && a2 === undefined) {
          if (!allow(o, p, ['--dry-run'])) return 2;
          return await applySlice11({ ...ctx, env: opts.env ?? process.env }, dry);
        }
        if (a1 === 'slice4' && a2 === undefined) {
          if (!allow(o, p, ['--dry-run'])) return 2;
          return applySlice4({ ...ctx, cc: opts.cc, env: opts.env ?? process.env }, dry);
        }
        if (a1 === 'slice5' && a2 === undefined) {
          if (!allow(o, p, ['--dry-run'])) return 2;
          return await applySlice5(ctx, dry);
        }
        if (a1 === 'slice6' && a2 === undefined) {
          if (!allow(o, p, ['--dry-run'])) return 2;
          return await applySlice6({ ...ctx, code: opts.code, npm: opts.npm }, dry);
        }
        if (a1 === 'slice9' && a2 === undefined) {
          if (!allow(o, p, ['--dry-run'])) return 2;
          return await applySlice9(ctx, dry);
        }
        if (a1 === 'slice7' && a2 === undefined) {
          if (!allow(o, p, ['--dry-run'])) return 2;
          return await applySlice7({ ...ctx, env: opts.env ?? process.env, herdrCaller: opts.herdrCaller }, dry);
        }
        if (!['slice1', 'slice2', 'slice3'].includes(a1) || a2 !== undefined) return usage(o, 'usage: snowy apply slice1|slice2|slice3|slice4|slice5|slice6|slice7|slice8|slice9|slice11 [--dry-run]');
        if (!allow(o, p, ['--dry-run'])) return 2;
        if (a1 === 'slice3') return applySlice3(ctx, dry);
        return a1 === 'slice1' ? applySlice1(ctx, dry) || shellPathOn({ ...ctx, env: opts.env ?? process.env }, dry) : applySlice2(ctx, dry);
      }
      case 'install': {
        // install = apply every implemented slice, in order; each piece is a no-op where its target is absent
        if (p.args.length > 1) return usage(o, 'install takes no arguments');
        if (!allow(o, p, ['--dry-run'])) return 2;
        const before = dry ? dryState(paths) : null;
        const installed = (
          (applySlice1(ctx, dry) ||
          shellPathOn({ ...ctx, env: opts.env ?? process.env }, dry) ||
          applySlice2(ctx, dry) ||
          (hasSlice3Content(ctx.paths.repoDir) ? applySlice3(ctx, dry) : 0) ||
          applySlice4({ ...ctx, cc: opts.cc, env: opts.env ?? process.env }, dry)) ||
          (await applySlice5(ctx, dry)) ||
          (await applySlice6({ ...ctx, code: opts.code, npm: opts.npm }, dry)) ||
          (await applySlice7({ ...ctx, env: opts.env ?? process.env, herdrCaller: opts.herdrCaller }, dry)) ||
          (await applySlice8({ ...ctx, env: opts.env ?? process.env, node: opts.node }, dry)) ||
          (hasSlice11Content(ctx.paths.repoDir) ? await applySlice11({ ...ctx, env: opts.env ?? process.env }, dry) : 0) ||
          (hasSlice9Content(ctx.paths.repoDir) ? await applySlice9(ctx, dry) : 0)
        );
        if (before) for (const note of dryRunNotes(paths, before)) o.err(note);
        return installed;
      }
      case 'sync': {
        if (p.args.length > 1) return usage(o, 'usage: snowy sync [--dry-run] [--rebuild] [--replace a,b]');
        if (!allow(o, p, ['--dry-run', '--rebuild', '--replace'])) return 2;
        return await sync({ ...ctx, replace: replaceList(p), env: opts.env ?? process.env, cc: opts.cc }, dry, { rebuild: p.flags.has('--rebuild') });
      }
      case 'update': {
        if (p.args.length > 1) return usage(o, 'usage: snowy update');
        if (!allow(o, p, [])) return 2;
        const env = opts.env ?? process.env;
        return await update({ ...ctx, env, cc: opts.cc, git: opts.git !== undefined ? opts.git : paths.isRealHome ? gitExec(env) : null, relaunch: opts.relaunch });
      }
      case 'overlay': {
        if (a1 !== 'capture' || a2 !== undefined) return usage(o, 'usage: snowy overlay capture [--dry-run]');
        if (!allow(o, p, ['--dry-run'])) return 2;
        return overlayCapture(ctx, dry);
      }
      case 'vendor': {
        if (a1 !== 'herdr' || a2 !== undefined) return usage(o, 'usage: snowy vendor herdr [--dry-run]');
        if (!allow(o, p, ['--dry-run'])) return 2;
        return vendorHerdr(ctx, dry);
      }
      case 'plans': {
        if (!allow(o, p, ['--json', '--dry-run', '--title'])) return 2;
        return plansCommand(o, { sub: a1, rest: p.args.slice(2), json: p.flags.has('--json'), dryRun: dry, title: p.values.get('--title') }, opts.cwd ?? process.cwd(), ctx.now ? ctx.now() : new Date());
      }
      case 'gen': {
        if (p.args.length > 1) return usage(o, 'usage: snowy gen [--check] [--dry-run]');
        if (!allow(o, p, ['--check', '--dry-run'])) return 2;
        if (p.flags.has('--check')) {
          const d = checkRepo(paths.repoDir);
          for (const f of d.missing) o.out(`missing  ${f}`);
          for (const f of d.changed) o.out(`changed  ${f}`);
          for (const f of d.extra) o.out(`extra    ${f}`);
          o.out(driftCount(d) ? `gen: ${driftCount(d)} files differ from their sources; run \`snowy gen\`` : 'gen: generated files match their sources');
          return driftCount(d) ? 1 : 0;
        }
        const r = writeRepo(paths.repoDir, dry);
        for (const f of r.written) o.out(`${dry ? 'would write' : 'wrote'}  ${f}`);
        for (const f of r.removed) o.out(`${dry ? 'would remove' : 'removed'}  ${f}`);
        if (!r.written.length && !r.removed.length) o.out('gen: generated files match their sources');
        return 0;
      }
      case 'route': {
        if (!allow(o, p, ['--model', '--json'])) return 2;
        return routeCommand(o, p.args.slice(1), { json: p.flags.has('--json'), model: p.flags.has('--model') }, { repoDir: paths.repoDir, codex: codexRunner(opts.env ?? process.env) });
      }
      case 'env': {
        const cwd = opts.cwd ?? process.cwd();
        if (p.flags.has('--reveal')) {
          if (!allow(o, p, ['--reveal', '--file'])) return 2;
          if (p.args.length > 1) return usage(o, 'usage: snowy env --reveal KEY [--file F]');
          return revealCommand(o, cwd, p.values.get('--reveal')!, p.values.get('--file'));
        }
        if (!allow(o, p, ['--json'])) return 2;
        return envCommand(o, cwd, p.args.slice(1), p.flags.has('--json'));
      }
      case 'turns': {
        if (a1 === 'last') {
          if (!allow(o, p, ['--json', '--session'])) return 2;
          if (p.args.length > 2) return usage(o, 'usage: snowy turns last --session <id> [--json]');
          return await turnLastCommand(o, paths, p.values.get('--session'), p.flags.has('--json'));
        }
        if (!allow(o, p, ['--json', '--repo', '--unreviewed', '--all'])) return 2;
        if (p.dashdash && a1 !== 'diff') return usage(o, '`--` is only valid for `snowy turns diff`');
        if (a1 === 'review' && p.args.length === 2 && !p.flags.has('--all')) {
          if (!allow(o, p, ['--repo'])) return 2;
          const code = realRunners(paths, { herdr: ctx.herdr, ...(opts.code !== undefined ? { code: opts.code } : {}) }).code;
          return await reviewOpen(o, paths, { repo: p.values.get('--repo'), cwd: opts.cwd ?? process.cwd(), now: ctx.now ? ctx.now() : new Date(), code });
        }
        return await turnsCommand(
          o,
          paths,
          { sub: a1, rest: p.args.slice(2), paths: p.dashdash ?? [], json: p.flags.has('--json'), unreviewed: p.flags.has('--unreviewed'), all: p.flags.has('--all'), repo: p.values.get('--repo') },
          opts.cwd ?? process.cwd(),
          ctx.now ? ctx.now() : new Date(),
        );
      }
      case 'gc': {
        if (p.args.length > 1) return usage(o, 'usage: snowy gc [--all] [--dry-run] [--json]');
        if (!allow(o, p, ['--all', '--dry-run', '--json'])) return 2;
        return await gcCommand(o, paths, { all: p.flags.has('--all'), dryRun: dry, json: p.flags.has('--json') }, ctx.now ? ctx.now() : new Date());
      }
      case 'uninstall': {
        if (p.args.length > 1) return usage(o, 'uninstall takes no arguments');
        if (!allow(o, p, ['--dry-run'])) return 2;
        const hadSidebar = sidebarActive(paths);
        const undone = uninstall({ ...ctx, code: opts.code } as Ctx, dry); // code: Slice 6 uninstalls its extension
        if (!dry && hadSidebar) await reloadAfterOff({ ...ctx, env: opts.env ?? process.env, herdrCaller: opts.herdrCaller });
        if (!dry) await daemonStop(paths, o, { quiet: true });
        return undone;
      }
      case 'backup': {
        if (a1 === 'list' && a2 === undefined) {
          if (!allow(o, p, ['--json'])) return 2;
          return backupList(ctx, p.flags.has('--json'));
        }
        if (a1 === 'restore' && a2 && !rest.length) {
          if (!allow(o, p, ['--dry-run'])) return 2;
          return backupRestore(ctx, a2, dry);
        }
        return usage(o, 'usage: snowy backup list | snowy backup restore <id>');
      }
      case 'tree': {
        if (!allow(o, p, ['--once', '--json', '--compact', '--width', '--summary', '--color', '--no-color', '--pane'])) return 2;
        const env = opts.env ?? process.env;
        const injected = opts.stdout !== undefined;
        return await treeCommand(
          paths,
          o,
          p.args.slice(1),
          { once: p.flags.has('--once'), json: p.flags.has('--json'), compact: p.flags.has('--compact'), summary: p.flags.has('--summary'), color: p.flags.has('--color'), noColor: p.flags.has('--no-color'), width: p.values.get('--width'), pane: p.values.get('--pane') },
          { env, runners: realRunners(paths, { herdr: ctx.herdr, ...(opts.tmux !== undefined ? { tmux: opts.tmux } : {}), ...(opts.code !== undefined ? { code: opts.code } : {}) }), now: ctx.now ?? (() => new Date()), stdin: injected ? undefined : process.stdin, stdout: injected ? undefined : process.stdout },
        );
      }
      case 'daemon': {
        const env = opts.env ?? process.env;
        if (a1 === 'run' && a2 === undefined) {
          if (!allow(o, p, [])) return 2;
          return await runDaemon(paths, env);
        }
        if (!['start', 'stop', 'status', 'restart'].includes(a1) || a2 !== undefined) return usage(o, 'usage: snowy daemon start|stop|restart|status [--json]');
        if (!allow(o, p, ['--json', '--quiet'])) return 2;
        const q = { quiet: p.flags.has('--quiet'), json: p.flags.has('--json') };
        if (a1 === 'status') return daemonStatus(paths, o, q.json);
        if (a1 === 'stop') return daemonStop(paths, o, q);
        if (a1 === 'restart') return (await daemonStop(paths, o, q)) || daemonStart(paths, env, o, q);
        return daemonStart(paths, env, o, q);
      }
      case 'scan':
      case 'review': {
        const env = opts.env ?? process.env;
        const rc = {
          paths,
          env,
          cwd: opts.cwd ?? process.cwd(),
          now: ctx.now ? ctx.now() : new Date(),
          tools: toolsFor(paths, env.PATH, opts.scanTools),
          days: argv.some((a) => a === '--days' || a.startsWith('--days=')) ? p.days : undefined,
          codex: opts.codexModels !== undefined ? opts.codexModels : paths.isRealHome ? codexRunner(env) : null,
        };
        // await, so a rejection lands in the catch below (exit 1)
        return await (cmd === 'scan' ? scanMain(o, p.args.slice(1), p.flags, p.values, rc) : reviewMain(o, p.args.slice(1), p.flags, p.values, rc));
      }
      case 'stats': {
        if (p.args.length > 1) return usage(o, 'usage: snowy stats [--json] [--days N] [--recalibrate [--apply [--dry-run]]]');
        if (!allow(o, p, ['--json', '--recalibrate', '--apply', '--dry-run'])) return 2;
        if ((p.flags.has('--apply') || dry) && !p.flags.has('--recalibrate')) return usage(o, '--apply and --dry-run go with --recalibrate');
        if (dry && !p.flags.has('--apply')) return usage(o, '--dry-run goes with --apply (without --apply nothing is written anyway)');
        const days = argv.some((a) => a === '--days' || a.startsWith('--days=')) ? p.days : undefined;
        return await statsCommand(ctx, { json: p.flags.has('--json'), days, recalibrate: p.flags.has('--recalibrate'), apply: p.flags.has('--apply'), dryRun: dry, cwd: opts.cwd ?? process.cwd(), now: ctx.now ? ctx.now() : new Date() });
      }
      case 'evals': {
        if (p.args.length > 1) return usage(o, 'usage: snowy evals [--json] [--run]');
        if (!allow(o, p, ['--json', '--run'])) return 2;
        const runner = opts.evalRunner !== undefined ? opts.evalRunner : paths.isRealHome ? realEvalRunner : null;
        return await evalsCommand(o, paths, { run: p.flags.has('--run'), json: p.flags.has('--json'), now: ctx.now ? ctx.now() : new Date() }, runner);
      }
      default:
        return usage(o, `unknown command ${cmd}`);
    }
  } catch (e: any) {
    o.err(`snowy: ${e?.message ?? e}`);
    return 1;
  }
}

function isEntry(): boolean {
  const meta = import.meta as any;
  if (typeof meta.main === 'boolean') return meta.main;
  try {
    return !!process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntry()) {
  for (const stream of [process.stdout, process.stderr]) {
    stream.on('error', (e: any) => {
      if (e?.code === 'EPIPE') process.exit(process.exitCode ?? 0);
      throw e;
    });
  }
  process.exitCode = await main(process.argv.slice(2));
}
