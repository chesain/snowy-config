// `snowy tree`: the session graph in any terminal (docs/04 §Surfaces).
//   snowy tree                       interactive; graph view (`--compact`: tree view)
//   snowy tree --once [--json] [--compact] [--width N] [--color|--no-color]
//                                    one frame (or the tree as JSON) for tests and scripts
//   snowy tree --summary             one short line, for herdr's tab bar
//   snowy tree review [--pane ID]    open the latest turn of the session in a herdr pane in
//                                    VS Code (the herdr plugin's review action)
import type { Paths } from '../core/paths.ts';
import type { Output } from '../core/redact.ts';
import { loadTree } from './data.ts';
import type { Mode } from './paint.ts';
import { paint, pickMode } from './paint.ts';
import { newView, render, summaryLine } from './render.ts';
import type { Runners } from './actions.ts';
import { revealTurn, turnToReview } from './actions.ts';
import { TreeApp, runTui, seenVia } from './tui.ts';
import { treeMarks } from './marks.ts';
import { newTask } from '../new/new.ts';
import { gitExec } from '../git/exec.ts';

export type TreeFlags = { once: boolean; json: boolean; compact: boolean; summary: boolean; color: boolean; noColor: boolean; width: string | undefined; pane: string | undefined };

export type TreeDeps = {
  env: NodeJS.ProcessEnv;
  runners: Runners;
  now: () => Date;
  stdin?: NodeJS.ReadStream;
  stdout?: NodeJS.WriteStream;
};

/** The pane `snowy tree review` acts on: --pane, the herdr action's focused pane, else this pane. */
export function paneFromEnv(env: NodeJS.ProcessEnv, flag?: string): string | null {
  if (flag) return flag;
  try {
    const ctx = JSON.parse(env.HERDR_PLUGIN_CONTEXT_JSON ?? '');
    if (typeof ctx?.focused_pane_id === 'string' && ctx.focused_pane_id) return ctx.focused_pane_id;
  } catch {
    /* none */
  }
  return env.HERDR_PANE_ID || null;
}

export async function treeCommand(paths: Paths, o: Output, args: string[], f: TreeFlags, deps: TreeDeps): Promise<number> {
  const out = deps.stdout;
  const tty = !!out?.isTTY;
  let width = out?.columns || 80;
  if (f.width !== undefined) {
    const n = Number(f.width);
    if (!Number.isInteger(n) || n < 20 || n > 400) {
      o.err('snowy: --width needs a whole number of columns (20-400)');
      return 2;
    }
    width = n;
  }
  if (args.length && args[0] !== 'review') {
    o.err(`snowy: unknown tree subcommand ${args[0]}; usage: snowy tree [--once] [--json] [--compact] [--width N] | --summary | review [--pane ID]`);
    return 2;
  }
  const loaded = await loadTree(paths, deps.now());

  if (args[0] === 'review') {
    const pane = paneFromEnv(deps.env, f.pane);
    if (!pane) {
      o.err('snowy: no pane given (--pane ID) and not inside herdr');
      return 2;
    }
    const s = Object.values(loaded.tree.sessions).find((x) => x.terminal.herdr_pane === pane && x.status !== 'ended');
    if (!s) {
      o.err(`snowy: no live session is bound to herdr pane ${pane}`);
      return 1;
    }
    const pick = turnToReview(s);
    if (!pick) {
      o.out('snowy: this session has no turns yet');
      return 0;
    }
    const r = revealTurn(paths, s, pick.n, pick.record, deps.runners, deps.now());
    if (r.ok) o.out(r.message);
    else o.err(`snowy: ${r.message}`);
    return r.ok ? 0 : 1;
  }

  if (f.summary) {
    o.out(summaryLine(loaded.tree));
    return 0;
  }
  if (f.json) {
    o.out(JSON.stringify(loaded.tree, null, 2));
    return 0;
  }
  const view = f.compact ? 'tree' : 'graph';
  const mode: Mode = pickMode(deps.env, tty, { color: f.color, noColor: f.noColor });
  if (f.once || !tty || !deps.stdin?.isTTY) {
    const lines = paint(render(loaded.tree, newView(view), { width, home: paths.home, glyph: treeMarks(paths).glyph }), mode);
    for (const l of lines) o.out(l);
    if (loaded.note && !f.once) o.err(`snowy: ${loaded.note}`);
    return 0;
  }
  const app = new TreeApp(view, {
    paths,
    runners: deps.runners,
    env: deps.env,
    now: deps.now,
    home: paths.home,
    glyph: treeMarks(paths).glyph,
    // the herdr side pane (entrypoint `tree`) stays open; the popup closes after a focus
    exitOnFocus: deps.env.HERDR_PLUGIN_ENTRYPOINT_ID !== 'tree',
    seen: seenVia(paths),
    cwd: process.cwd(),
    // the `n` key: the same code as `snowy new <task>`; the footer shows its last line
    newTask: async (task, dir) => {
      const r = await newTask({ task, agent: 'claude', noAgent: false, dryRun: false, cwd: dir, env: deps.env, paths, git: gitExec(deps.env), herdr: deps.runners.herdr });
      return r.lines[r.lines.length - 1] ?? '';
    },
  });
  return runTui(app, { stdin: deps.stdin!, stdout: out!, mode });
}
