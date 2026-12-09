// The interactive `snowy tree`: plain Node, raw keys, an alternate screen, no framework (the
// agent-board approach). TreeApp holds the state and handles keys without a terminal, so tests
// drive it directly; runTui wires it to stdin/stdout, the daemon stream and timers.
import { emitKeypressEvents } from 'node:readline';
import type { Paths } from '../core/paths.ts';
import type { SessionNode, TreeSnapshot } from './model.ts';
import { emptySnapshot } from './model.ts';
import type { Item, Row, ViewState } from './render.ts';
import { newView, render } from './render.ts';
import type { Mode } from './paint.ts';
import { paintRow } from './paint.ts';
import { clip, glyphs, width as cellWidth } from './text.ts';
import type { ActionResult, Runners } from './actions.ts';
import { focusSession, revealTurn, turnToReview } from './actions.ts';
import { fromState, loadTree, markSeen, streamTree } from './data.ts';

export type AppOpts = {
  paths: Paths;
  runners: Runners;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
  home?: string;
  /** leave after focusing a pane (the herdr popup); stay in a plugin side pane */
  exitOnFocus?: boolean;
  /** tells the daemon a session was looked at (done → idle) */
  seen?: (key: string) => void;
  /** the agent mark (marks.ts); default ◆ ◇ ◈ */
  glyph?: (agent: string) => string;
  /** `n`: `snowy new <task>` in a checkout (the selected session's, else cwd); resolves the line to show */
  newTask?: (task: string, dir: string) => Promise<string>;
  /** where `n` makes the worktree when no session is selected */
  cwd?: string;
};

const HINTS: Record<'graph' | 'tree', string[]> = {
  graph: ['↑↓ move', '←→ fold', '⏎ focus/diff', 'r review', 't tree', '! needs', '/ find', 's subagents', 'n new'],
  tree: ['↑↓ move', '←→ fold', '⏎ focus', 'r review', 'g graph', '! needs', '/ find', 's subagents', 'n new'],
};

/** As many key hints as fit, always ending with `q quit`. */
function hints(view: 'graph' | 'tree', width: number, note: string): string {
  const tail = '  q quit';
  let out = '';
  for (const h of HINTS[view]) {
    const next = `${out}  ${h}`;
    if (cellWidth(next + tail + note) + 1 > width) break;
    out = next;
  }
  return clip(' ' + (out + tail).trimStart() + note, width);
}

export class TreeApp {
  tree: TreeSnapshot = emptySnapshot();
  from: 'daemon' | 'state-files' = 'state-files';
  note: string | null = null;
  v: ViewState;
  sel: string | null = null;
  message = '';
  opts: AppOpts;
  /** `n`: the task name being typed; null when not asking */
  asking: string | null = null;
  /** redraws after work that ends later (`n`); runTui sets it */
  onChange: (() => void) | null = null;
  private last: Row[] = [];

  constructor(view: 'graph' | 'tree', opts: AppOpts) {
    this.v = newView(view);
    this.opts = opts;
  }

  setTree(t: TreeSnapshot, from: 'daemon' | 'state-files', note: string | null): void {
    this.tree = t;
    this.from = from;
    this.note = note;
  }

  rows(width: number): Row[] {
    this.last = render(this.tree, this.v, { width, home: this.opts.home, glyph: this.opts.glyph });
    return this.last;
  }

  private selectable(): { i: number; item: Item }[] {
    return this.last.map((r, i) => ({ i, item: r.item! })).filter((x) => !!x.item);
  }

  /** Index of the selected row in the last render (the first selectable row by default). */
  selectedIndex(): number {
    const s = this.selectable();
    if (!s.length) return -1;
    const hit = s.find((x) => x.item.id === this.sel);
    const pick = hit ?? s[0];
    this.sel = pick.item.id;
    return pick.i;
  }

  selectedItem(): Item | null {
    const i = this.selectedIndex();
    return i >= 0 ? this.last[i].item! : null;
  }

  private session(key: string | undefined): SessionNode | null {
    return key ? (this.tree.sessions[key] ?? null) : null;
  }

  private move(delta: number): void {
    const s = this.selectable();
    if (!s.length) return;
    const cur = Math.max(0, s.findIndex((x) => x.item.id === this.sel));
    this.sel = s[Math.max(0, Math.min(s.length - 1, cur + delta))].item.id;
  }

  private fold(open: boolean): void {
    const it = this.selectedItem();
    if (!it) return;
    const { collapsed, expanded } = this.v;
    if (this.v.view === 'graph') {
      // ← on a row the band's fold row unfolded (and whose own turns are folded): fold the group back
      if (!open && it.group && it.kind === 'session' && !expanded.has(`${it.key}#turns`)) {
        expanded.delete(it.group);
        this.sel = it.group;
        return;
      }
      const id = it.kind === 'band' || it.kind === 'quiet' ? it.id : it.kind === 'session' || it.kind === 'fold' || it.kind === 'turn' ? `${it.key}#turns` : null;
      if (!id) return;
      if (open) {
        expanded.add(id);
        collapsed.delete(id);
      } else {
        expanded.delete(id);
        if (it.kind === 'band') collapsed.add(id);
      }
      if (it.kind === 'fold' && !open) this.sel = it.key ?? this.sel;
      return;
    }
    const id = it.kind === 'sub' ? it.key! : it.id;
    if (open) {
      if (collapsed.has(id)) collapsed.delete(id);
      else if (it.kind === 'session') expanded.add(id);
    } else if (it.kind === 'session' && expanded.has(id)) expanded.delete(id);
    else {
      collapsed.add(id);
      this.sel = id;
    }
  }

  private finish(r: ActionResult): 'quit' | void {
    this.message = r.message;
    if (r.ok && r.done && this.opts.exitOnFocus !== false) return 'quit';
  }

  enter(): 'quit' | void {
    const it = this.selectedItem();
    if (!it) return;
    if (it.kind === 'band' || it.kind === 'repo' || it.kind === 'fold' || it.kind === 'quiet') {
      const open = this.v.view === 'graph' ? !this.v.expanded.has(it.kind === 'fold' ? `${it.key}#turns` : it.id) : this.v.collapsed.has(it.id);
      this.fold(open);
      return;
    }
    const s = this.session(it.key);
    if (!s) return;
    if (it.kind === 'turn') {
      const rec = s.turn_list?.find((x) => x.n === it.n) ?? null;
      this.message = revealTurn(this.opts.paths, s, it.n!, rec, this.opts.runners, (this.opts.now ?? (() => new Date()))()).message;
      return;
    }
    const r = focusSession(s, this.opts.runners, this.opts.env ?? {});
    if (r.ok) this.opts.seen?.(s.key);
    return this.finish(r);
  }

  review(): void {
    const it = this.selectedItem();
    const s = this.session(it?.key);
    if (!s) {
      this.message = 'select a session or a turn';
      return;
    }
    const pick = it?.kind === 'turn' ? { n: it.n!, record: s.turn_list?.find((x) => x.n === it.n) ?? null } : turnToReview(s);
    if (!pick) {
      this.message = 'this session has no turns yet';
      return;
    }
    this.message = revealTurn(this.opts.paths, s, pick.n, pick.record, this.opts.runners, (this.opts.now ?? (() => new Date()))()).message;
  }

  /** The checkout `n` works in: the selected session's worktree or folder, else cwd. */
  newDir(): string | null {
    const s = this.session(this.selectedItem()?.key);
    return s?.repo?.worktree ?? s?.cwd ?? this.opts.cwd ?? null;
  }

  /** `n`, then Enter: `snowy new <task>` there; the footer shows what it did when it ends. */
  private startNew(task: string): void {
    const dir = this.newDir();
    if (!this.opts.newTask || !dir) {
      this.message = 'snowy new is not available here';
      return;
    }
    this.message = `snowy new: making a worktree for "${task}"…`;
    this.opts.newTask(task, dir).then(
      (msg) => {
        this.message = msg;
        this.onChange?.();
      },
      (e: unknown) => {
        this.message = `snowy new failed: ${String((e as Error)?.message ?? e).split('\n')[0]}`;
        this.onChange?.();
      },
    );
  }

  private askKey(name: string | undefined, str: string | undefined, mods: { ctrl?: boolean; meta?: boolean }): void {
    const typed = this.asking ?? '';
    if (name === 'escape') this.asking = null;
    else if (name === 'return') {
      this.asking = null;
      if (typed.trim()) this.startNew(typed.trim());
    } else if (name === 'backspace') this.asking = glyphs(typed).slice(0, -1).join('');
    else if (!mods.ctrl && !mods.meta && str && !/\p{Cc}/u.test(str)) this.asking = (typed + str).slice(0, 100);
  }

  /** One key. Returns 'quit' to leave. */
  key(name: string | undefined, str: string | undefined, mods: { ctrl?: boolean; meta?: boolean; shift?: boolean } = {}): 'quit' | void {
    if (mods.ctrl && name === 'c') return 'quit';
    if (this.asking !== null) return this.askKey(name, str, mods);
    const v = this.v;
    if (v.searching) {
      if (name === 'escape') {
        v.searching = false;
        v.query = '';
      } else if (name === 'return') v.searching = false;
      else if (name === 'backspace') v.query = glyphs(v.query).slice(0, -1).join('');
      else if (!mods.ctrl && !mods.meta && str && !/\p{Cc}/u.test(str)) v.query = (v.query + str).slice(0, 100);
      return;
    }
    this.message = '';
    switch (name) {
      case 'q':
        return 'quit';
      case 'escape':
        if (v.query) v.query = '';
        else if (v.needs) v.needs = false;
        else return 'quit';
        return;
      case 'up':
      case 'k':
        return this.move(-1);
      case 'down':
      case 'j':
        return this.move(1);
      case 'pageup':
        return this.move(-10);
      case 'pagedown':
        return this.move(10);
      case 'left':
      case 'h':
        return this.fold(false);
      case 'right':
      case 'l':
        return this.fold(true);
      case 'return':
        return this.enter();
      case 'r':
        return this.review();
      case 'g':
        v.view = 'graph';
        return;
      case 't':
        v.view = 'tree';
        return;
      case 's':
        v.subagents = !v.subagents;
        this.message = v.subagents ? 'subagents shown' : 'subagents hidden';
        return;
      case 'n':
        this.asking = '';
        return;
      default:
        if (str === '!') v.needs = !v.needs;
        else if (str === '/') v.searching = true;
    }
  }

  /** A full screen: rows scrolled so the selection stays visible, the header pinned, a footer. */
  frame(cols: number, height: number, mode: Mode): string[] {
    const width = Math.max(20, cols);
    const rows = this.rows(width);
    const sel = this.selectedIndex();
    const body = Math.max(1, height - 2);
    const content = rows.slice(1);
    const selC = sel - 1;
    let top = 0;
    if (selC >= body) top = selC - body + 1;
    if (content.length - top < body) top = Math.max(0, content.length - body);
    const out = [paintRow(rows[0], mode)];
    for (let i = 0; i < body; i++) {
      const r = content[top + i];
      out.push(r ? paintRow(r, mode, { selected: top + i === selC, width }) : '');
    }
    const note = this.from === 'state-files' ? ` · ${this.note ?? 'saved state'}` : '';
    const where = this.asking !== null ? this.newDir() : null;
    const foot: Row = this.asking !== null
      ? { spans: [{ text: clip(` new task${where ? ` in ${where.split('/').pop()}` : ''}: ${this.asking}▏  ⏎ make  esc cancel`, width), role: 'keyOn' }] }
      : this.message
      ? { spans: [{ text: clip(' ' + this.message, width), role: 'message' }] }
      : { spans: [{ text: hints(this.v.view, width, note), role: 'dim' }] };
    out.push(paintRow(foot, mode));
    return out;
  }
}

/** Run the TUI until q. Data: the daemon stream, else the state files (polled), retrying the daemon. */
export async function runTui(app: TreeApp, io: { stdin: NodeJS.ReadStream; stdout: NodeJS.WriteStream; mode: Mode }): Promise<number> {
  const { stdin, stdout, mode } = io;
  const { paths } = app.opts;
  const now = app.opts.now ?? (() => new Date());
  let ended = false;
  let stream: { done: Promise<string>; close: () => void } | null = null;
  const draw = (): void => {
    if (ended) return;
    const lines = app.frame(stdout.columns || 80, stdout.rows || 24, mode);
    stdout.write(lines.map((l, i) => `\x1b[${i + 1};1H${l}\x1b[K`).join('') + `\x1b[${lines.length + 1};1H\x1b[J`);
  };
  const first = await loadTree(paths, now());
  app.setTree(first.tree, first.from, first.note);

  const follow = async (): Promise<void> => {
    while (!ended) {
      let got = false;
      stream = streamTree(paths, (t) => {
        got = true;
        app.setTree(t, 'daemon', null);
        draw();
      });
      const why = await stream.done;
      stream = null;
      if (ended) return;
      if (!got || why) {
        app.setTree(fromState(paths, now()), 'state-files', why.includes('off') ? 'the sessions consumer is off (`snowy switch tree on`)' : 'the daemon is not running; showing saved state');
        draw();
      }
      // poll the state files until the daemon answers again
      for (let i = 0; i < 3 && !ended; i++) {
        await new Promise((r) => setTimeout(r, 2000));
        if (ended) return;
        if (app.from === 'state-files') {
          app.setTree(fromState(paths, now()), 'state-files', app.note);
          draw();
        }
      }
    }
  };

  const wasRaw = !!stdin.isRaw;
  let resolveDone: (code: number) => void = () => {};
  const done = new Promise<number>((r) => (resolveDone = r));
  const spinner = setInterval(() => {
    if (Object.values(app.tree.sessions).some((s) => s.status === 'working' || s.subagents.some((a) => a.status === 'running'))) {
      app.v.spin = (app.v.spin % 4) + 1;
      draw();
    }
  }, 250);
  const finish = (): void => {
    if (ended) return;
    ended = true;
    clearInterval(spinner);
    (stream as { close: () => void } | null)?.close();
    stdin.setRawMode?.(wasRaw);
    stdin.pause();
    stdout.write('\x1b[0m\x1b[?25h\x1b[?1049l');
    if (app.message) stdout.write(app.message + '\n');
    resolveDone(0);
  };
  app.onChange = draw;
  emitKeypressEvents(stdin);
  stdin.setRawMode?.(true);
  stdin.resume();
  stdout.write('\x1b[?1049h\x1b[?25l\x1b[2J');
  stdin.on('keypress', (str: string | undefined, key: any) => {
    if (ended) return;
    if (app.key(key?.name ?? str, str, { ctrl: key?.ctrl, meta: key?.meta, shift: key?.shift }) === 'quit') return finish();
    draw();
  });
  stdout.on('resize', () => {
    stdout.write('\x1b[2J');
    draw();
  });
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.once(sig, finish);
  draw();
  void follow();
  return done;
}

export const seenVia = (paths: Paths) => (key: string): void => void markSeen(paths, key);
