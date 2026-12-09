// Snowy Turns (Slice 6, docs/05 §Review surface). One extension host per window, so each window
// watches only turns/<repoKey>/ of its own workspace folders' repos, writes a heartbeat that
// says which worktrees it covers, and takes the reveal requests meant for those worktrees.
//   Tree      session → turn (files, ±lines, level, flags) → file (status, who changed it)
//   Diffs     one file: vscode.diff over snowy-git: (git cat-file blob); a turn: vscode.changes
//   Review    Mark reviewed / Mark all reviewed: the record's `reviewed`, written with a rename
//   Status    $(git-compare) N unreviewed, opening the oldest
//   Badges    T7 on files changed by unreviewed turns
import * as vscode from 'vscode';
import fs from 'node:fs';
import path from 'node:path';
import * as core from './core.ts';
import { blobAt, repoOf } from './git.ts';

export const SCHEME = 'snowy-git';
const VIEW = 'snowy.turns';

type SessionNode = { kind: 'session'; key: string };
type TurnNode = { kind: 'turn'; id: string; session: string };
type FileNode = { kind: 'file'; id: string; index: number; session: string };
export type Node = SessionNode | TurnNode | FileNode;

export type ApiEvent = { kind: 'changes' | 'diffs' | 'diff' | 'reveal' | 'reviewed' | 'request' | 'request-missing'; id?: string; detail?: string };

// ---------- the records this window sees ----------

export class TurnsModel implements vscode.Disposable {
  repos: core.RepoInfo[] = [];
  private byFile = new Map<string, core.Found>();
  private seen = new Set<string>();
  private watchers = new Map<string, vscode.FileSystemWatcher>();
  private changed = new vscode.EventEmitter<{ added: core.Found[] }>();
  readonly onDidChange = this.changed.event;

  constructor(
    readonly state: string,
    private log: (m: string) => void,
  ) {}

  worktrees(): Set<string> {
    return new Set(this.repos.map((r) => r.worktree));
  }

  all(): core.Found[] {
    return [...this.byFile.values()];
  }

  byId(id: string): core.Found | undefined {
    for (const f of this.byFile.values()) if (f.rec.id === id) return f;
    return undefined;
  }

  async setFolders(folders: readonly vscode.WorkspaceFolder[] | undefined): Promise<void> {
    const infos = await Promise.all((folders ?? []).filter((f) => f.uri.scheme === 'file').map((f) => repoOf(f.uri.fsPath)));
    const seen = new Set<string>();
    this.repos = infos.filter((r): r is core.RepoInfo => !!r && !seen.has(r.worktree) && !!seen.add(r.worktree));
    for (const w of this.watchers.values()) w.dispose();
    this.watchers.clear();
    this.ensureWatchers();
    this.byFile.clear();
    this.rescan(false);
  }

  /** One non-recursive watcher per repo folder; `snowy gc` removes empty folders, so a tick re-creates them. */
  ensureWatchers(): void {
    for (const key of new Set(this.repos.map((r) => r.key))) {
      const dir = core.turnsDir(this.state, key);
      if (this.watchers.has(key) && fs.existsSync(dir)) continue;
      this.watchers.get(key)?.dispose();
      try {
        // the watcher needs the folder to exist; snowy's daemon creates it the same way (0700)
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      } catch (e: any) {
        this.log(`cannot create ${dir}: ${e.message}`);
      }
      const w = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(dir), '*.json'));
      w.onDidCreate((u) => this.load(u.fsPath, true));
      w.onDidChange((u) => this.load(u.fsPath, true));
      w.onDidDelete((u) => this.drop(u.fsPath));
      this.watchers.set(key, w);
    }
  }

  /** Re-read every record: the first load, and the fallback in case the watcher missed an event. */
  rescan(announce: boolean): void {
    const found = new Map<string, core.Found>();
    const wt = this.worktrees();
    for (const key of new Set(this.repos.map((r) => r.key))) for (const f of core.listRecords(core.turnsDir(this.state, key))) if (wt.has(f.rec.repo.worktree)) found.set(f.file, f);
    const added: core.Found[] = [];
    let changed = found.size !== this.byFile.size;
    for (const [file, f] of found) {
      const old = this.byFile.get(file);
      if (!old || JSON.stringify(old.rec) !== JSON.stringify(f.rec)) changed = true;
      if (!this.seen.has(f.rec.id)) {
        this.seen.add(f.rec.id);
        if (announce) added.push(f);
      }
    }
    this.byFile = found;
    if (changed || added.length) this.changed.fire({ added });
  }

  load(file: string, announce: boolean): void {
    if (path.basename(file).startsWith('.')) return;
    const rec = core.readRecord(file);
    if (!rec || !this.worktrees().has(rec.repo.worktree)) return this.drop(file);
    const isNew = !this.seen.has(rec.id);
    this.seen.add(rec.id);
    const f = { file, rec };
    this.byFile.set(file, f);
    this.changed.fire({ added: isNew && announce ? [f] : [] });
  }

  drop(file: string): void {
    if (this.byFile.delete(file)) this.changed.fire({ added: [] });
  }

  dispose(): void {
    for (const w of this.watchers.values()) w.dispose();
    this.changed.dispose();
  }
}

// ---------- the tree ----------

class TurnsTree implements vscode.TreeDataProvider<Node> {
  private emitter = new vscode.EventEmitter<Node | undefined | void>();
  readonly onDidChangeTreeData = this.emitter.event;

  constructor(private model: TurnsModel) {}

  refresh(): void {
    this.emitter.fire();
  }

  private group(key: string): core.SessionGroup | undefined {
    return core.groupSessions(this.model.all()).find((g) => g.key === key);
  }

  getChildren(n?: Node): Node[] {
    if (!n) return core.groupSessions(this.model.all()).map((g) => ({ kind: 'session', key: g.key }));
    if (n.kind === 'session') return (this.group(n.key)?.turns ?? []).map((f) => ({ kind: 'turn', id: f.rec.id, session: n.key }));
    if (n.kind === 'turn') return (this.model.byId(n.id)?.rec.files ?? []).map((_, index) => ({ kind: 'file', id: n.id, index, session: n.session }));
    return [];
  }

  getParent(n: Node): Node | undefined {
    if (n.kind === 'turn') return { kind: 'session', key: n.session };
    if (n.kind === 'file') return { kind: 'turn', id: n.id, session: n.session };
    return undefined;
  }

  getTreeItem(n: Node): vscode.TreeItem {
    if (n.kind === 'session') {
      const g = this.group(n.key);
      const item = new vscode.TreeItem(g ? core.sessionLabel(g) : n.key, g?.unreviewed ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed);
      item.id = `s:${n.key}`;
      item.description = g ? core.sessionDescription(g) : '';
      item.iconPath = new vscode.ThemeIcon(g?.agent === 'codex' ? 'terminal' : 'hubot');
      item.contextValue = g?.unreviewed ? 'session.unreviewed' : 'session';
      return item;
    }
    const f = this.model.byId(n.id);
    if (!f) return new vscode.TreeItem('(gone)');
    const r = f.rec;
    if (n.kind === 'turn') {
      const item = new vscode.TreeItem(core.turnLabel(r), vscode.TreeItemCollapsibleState.Collapsed);
      item.id = `t:${r.id}`;
      item.description = core.turnBadge(r);
      item.tooltip = new vscode.MarkdownString(core.turnTooltip(r));
      const level = core.levelOf(r);
      const color = level === 'gate' ? 'list.errorForeground' : level === 'warn' ? 'list.warningForeground' : level === 'notice' ? 'editorWarning.foreground' : 'charts.blue';
      item.iconPath = core.isUnreviewed(r) ? new vscode.ThemeIcon('circle-filled', new vscode.ThemeColor(color)) : new vscode.ThemeIcon('pass');
      item.contextValue = core.isUnreviewed(r) ? 'turn.unreviewed' : 'turn.reviewed';
      item.command = { command: 'snowy.turns.openTurn', title: 'Open Turn Changes', arguments: [n] };
      return item;
    }
    const file = r.files[n.index];
    const item = new vscode.TreeItem(vscode.Uri.file(path.join(r.repo.worktree, file.path)), vscode.TreeItemCollapsibleState.None);
    item.id = `f:${r.id}:${n.index}`;
    item.description = core.fileDescription(file);
    item.tooltip = `${file.status} ${file.from ? `${file.from} → ` : ''}${file.path}\nchanged by ${file.by.join(', ')}`;
    item.contextValue = 'file';
    item.command = { command: 'snowy.turns.openFile', title: 'Open File Diff', arguments: [n] };
    return item;
  }
}

// ---------- file badges ----------

class Badges implements vscode.FileDecorationProvider {
  private emitter = new vscode.EventEmitter<vscode.Uri[] | undefined>();
  readonly onDidChangeFileDecorations = this.emitter.event;
  private map = new Map<string, { turn: number; count: number }>();

  constructor(
    private model: TurnsModel,
    private setting: () => core.RevealSetting,
  ) {}

  update(): void {
    const next = this.setting() === 'off' ? new Map() : core.touchedFiles(this.model.all());
    const keys = new Set([...this.map.keys(), ...next.keys()]);
    this.map = next;
    if (keys.size) this.emitter.fire([...keys].map((k) => vscode.Uri.file(k)));
  }

  get(fsPath: string): { turn: number; count: number } | undefined {
    return this.map.get(fsPath);
  }

  provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
    if (uri.scheme !== 'file') return undefined;
    const t = this.map.get(uri.fsPath);
    if (!t) return undefined;
    return new vscode.FileDecoration(core.badgeFor(t.turn), `snowy: changed by unreviewed turn t${t.turn}${t.count > 1 ? ` (${t.count} unreviewed turns changed it)` : ''}`);
  }
}

// ---------- window heartbeat ----------

class Heartbeat implements vscode.Disposable {
  readonly file: string;
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private state: string,
    private window: string,
    private version: string,
    private repos: () => core.RepoInfo[],
    private tick: () => void,
    private log: (m: string) => void,
  ) {
    this.file = core.heartbeatFile(state, window);
  }

  start(): void {
    this.write();
    this.timer = setInterval(() => {
      this.write();
      this.tick();
    }, core.HEARTBEAT_EVERY_MS);
  }

  write(): void {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      core.writeAtomic(this.file, JSON.stringify(core.heartbeat(this.window, vscode.env.appName, this.version, this.repos(), new Date())) + '\n');
    } catch (e: any) {
      this.log(`heartbeat: ${e.message}`);
    }
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer);
    try {
      fs.rmSync(this.file, { force: true });
    } catch {
      /* best effort */
    }
  }
}

// ---------- activation ----------

export type Api = {
  stateDir: string;
  model: TurnsModel;
  tree: TurnsTree;
  ready: Promise<void>;
  events: ApiEvent[];
  heartbeatFile: string;
  statusText: () => string | undefined;
  badge: (fsPath: string) => string | undefined;
  processRequests: () => void;
  tick: () => void;
};

let heartbeatRef: Heartbeat | undefined;

export function activate(context: vscode.ExtensionContext): Api {
  const out = vscode.window.createOutputChannel('Snowy Turns');
  const log = (m: string): void => out.appendLine(`${new Date().toISOString()} ${m}`);
  const state = core.stateDirFrom(process.env);
  const model = new TurnsModel(state, log);
  const tree = new TurnsTree(model);
  const view = vscode.window.createTreeView(VIEW, { treeDataProvider: tree, showCollapseAll: true });
  const setting = (): core.RevealSetting => core.revealSetting(vscode.workspace.getConfiguration('snowy.turns').get('reveal'));
  const badges = new Badges(model, setting);
  const events: ApiEvent[] = [];

  const status = vscode.window.createStatusBarItem('snowy.turns.status', vscode.StatusBarAlignment.Left, 50);
  status.name = 'Snowy Turns';
  status.command = 'snowy.turns.openOldest';
  let statusShown: string | undefined;
  const updateStatus = (): void => {
    const n = model.all().filter((f) => core.isUnreviewed(f.rec)).length;
    view.badge = n ? { value: n, tooltip: `${n} unreviewed turn${n === 1 ? '' : 's'}` } : undefined;
    if (!n) {
      status.hide();
      statusShown = undefined;
      return;
    }
    status.text = `$(git-compare) ${n} unreviewed`;
    status.tooltip = `snowy: ${n} agent turn${n === 1 ? '' : 's'} not reviewed yet; click to open the oldest`;
    status.show();
    statusShown = status.text;
  };

  // ----- diffs -----
  const repoDir = (r: core.TurnRecord): string => (fs.existsSync(r.repo.worktree) ? r.repo.worktree : r.repo.root);
  const sideUri = (r: core.TurnRecord, side: core.Side, fallback: { commit: string; path: string }): vscode.Uri => {
    const s = side ?? fallback;
    return vscode.Uri.from({ scheme: SCHEME, path: '/' + s.path, query: core.gitUriQuery(repoDir(r), s.commit) });
  };
  const fileDiff = async (r: core.TurnRecord, e: core.DiffEntry, opts: vscode.TextDocumentShowOptions = {}): Promise<void> => {
    const left = sideUri(r, e.left, { commit: r.start, path: e.rel });
    const right = sideUri(r, e.right, { commit: r.stop, path: e.rel });
    await vscode.commands.executeCommand('vscode.diff', left, right, `${path.posix.basename(e.rel)} (t${r.turn} · ${e.status})`, opts);
  };
  const turnTitle = (r: core.TurnRecord): string => `t${r.turn} · ${r.agent} ${core.session8(r.session)}${r.summary?.changed ? `: ${r.summary.changed.slice(0, 60)}` : ''}`;
  const openTurn = async (f: core.Found): Promise<void> => {
    const r = f.rec;
    const entries = core.diffEntries(r);
    const list = entries.map((e) => [vscode.Uri.file(path.join(r.repo.worktree, e.rel)), e.left ? sideUri(r, e.left, e.left) : undefined, e.right ? sideUri(r, e.right, e.right) : undefined]);
    try {
      await vscode.commands.executeCommand('vscode.changes', turnTitle(r), list);
      events.push({ kind: 'changes', id: r.id });
    } catch (err: any) {
      // no multi-file diff editor (VS Code before 1.85): one diff per file, the first ten
      log(`vscode.changes failed (${err?.message ?? err}); opening per-file diffs`);
      for (const e of entries.slice(0, 10)) await fileDiff(r, e, { preview: false });
      events.push({ kind: 'diffs', id: r.id });
    }
  };
  const revealNode = async (f: core.Found): Promise<void> => {
    try {
      await view.reveal({ kind: 'turn', id: f.rec.id, session: core.sessionKey(f.rec) }, { select: true, focus: false, expand: false });
      events.push({ kind: 'reveal', id: f.rec.id });
    } catch (e: any) {
      log(`reveal t${f.rec.turn}: ${e?.message ?? e}`);
    }
  };
  const act = async (f: core.Found, action: core.RevealAction): Promise<void> => {
    if (action === 'none') return;
    await revealNode(f);
    if (action === 'open') await openTurn(f);
  };

  // ----- reveal requests from snowy tree and the daemon -----
  let busy = false;
  const processRequests = (): void => {
    if (busy) return;
    busy = true;
    try {
      const dir = core.requestsDir(state);
      let names: string[] = [];
      try {
        names = fs.readdirSync(dir);
      } catch {
        return;
      }
      const mine = model.worktrees();
      for (const n of names) {
        if (!n.endsWith('.json') || n.startsWith('.')) continue;
        const file = path.join(dir, n);
        let req: core.RevealRequest | null = null;
        let age = 0;
        try {
          req = core.parseRequest(fs.readFileSync(file, 'utf8'));
          age = Date.now() - (Date.parse(req?.ts ?? '') || fs.statSync(file).mtimeMs);
        } catch {
          continue;
        }
        if (!req || age > core.REQUEST_TTL_MS) {
          fs.rmSync(file, { force: true });
          continue;
        }
        if (!mine.has(req.repo.worktree)) continue;
        const claimed = core.claimRequest(file);
        if (!claimed) continue;
        fs.rmSync(claimed, { force: true });
        const found = core.findRequested(req, model.all());
        if (!found) {
          events.push({ kind: 'request-missing', id: req.id });
          void vscode.window.showInformationMessage(`snowy: turn ${req.turn} of ${req.agent} ${core.session8(req.session)} has no recorded changes`);
          continue;
        }
        events.push({ kind: 'request', id: found.rec.id, detail: req.from });
        // a request from snowy tree is an explicit ask; one from the daemon follows the setting
        void act(found, req.from === 'snowy daemon' ? core.revealFor(setting(), found.rec) : 'open');
      }
    } finally {
      busy = false;
    }
  };
  const reqDir = core.requestsDir(state);
  try {
    fs.mkdirSync(reqDir, { recursive: true, mode: 0o700 });
  } catch (e: any) {
    log(`cannot create ${reqDir}: ${e.message}`);
  }
  const reqWatcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(reqDir), '*.json'), false, true, true);
  reqWatcher.onDidCreate(() => processRequests());

  // ----- wiring -----
  let refreshTimer: NodeJS.Timeout | undefined;
  model.onDidChange(({ added }) => {
    if (refreshTimer) clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => tree.refresh(), 50);
    updateStatus();
    badges.update();
    for (const f of added) void act(f, core.revealFor(setting(), f.rec));
  });

  const pick = (n: unknown): core.Found | undefined => {
    if (n && typeof n === 'object' && 'id' in (n as any)) return model.byId((n as any).id);
    if (typeof n === 'string') return model.byId(n);
    return undefined;
  };
  const markAll = (list: core.Found[]): number => {
    const at = new Date().toISOString();
    let k = 0;
    for (const f of list) if (core.isUnreviewed(f.rec) && core.markReviewed(f.file, at)) k++;
    for (const f of list) model.load(f.file, false);
    return k;
  };

  // every 30 s with the heartbeat: watcher folders back after `snowy gc`, missed events, waiting requests
  const tick = (): void => {
    model.ensureWatchers();
    model.rescan(true);
    processRequests();
  };
  const heartbeat = new Heartbeat(state, vscode.env.sessionId, String(context.extension.packageJSON.version ?? '0'), () => model.repos, tick, log);
  heartbeatRef = heartbeat;

  context.subscriptions.push(
    out,
    model,
    view,
    status,
    reqWatcher,
    heartbeat,
    vscode.window.registerFileDecorationProvider(badges),
    vscode.workspace.registerTextDocumentContentProvider(SCHEME, {
      async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
        const q = core.parseGitUriQuery(uri.query);
        if (!q) return '(snowy: not a snapshot address)\n';
        try {
          return core.blobText(await blobAt(q.repo, q.commit, uri.path.replace(/^\//, '')));
        } catch (e: any) {
          return `(snowy: ${e?.message ?? e})\n`;
        }
      },
    }),
    vscode.commands.registerCommand('snowy.turns.openTurn', async (n?: unknown) => {
      const f = pick(n) ?? core.oldestUnreviewed(model.all());
      if (!f) return void vscode.window.showInformationMessage('snowy: no turn to open');
      await openTurn(f);
    }),
    vscode.commands.registerCommand('snowy.turns.openFile', async (n?: unknown) => {
      const f = pick(n);
      const i = (n as FileNode | undefined)?.index ?? 0;
      if (!f || !f.rec.files[i]) return;
      await fileDiff(f.rec, core.diffEntries(f.rec)[i]);
      events.push({ kind: 'diff', id: f.rec.id, detail: f.rec.files[i].path });
    }),
    vscode.commands.registerCommand('snowy.turns.markReviewed', (n?: unknown) => {
      const f = pick(n);
      if (!f) return;
      if (markAll([f])) events.push({ kind: 'reviewed', id: f.rec.id });
    }),
    vscode.commands.registerCommand('snowy.turns.markAllReviewed', (n?: unknown) => {
      const key = n && typeof n === 'object' && (n as Node).kind === 'session' ? (n as SessionNode).key : null;
      const list = model.all().filter((f) => !key || core.sessionKey(f.rec) === key);
      const k = markAll(list);
      events.push({ kind: 'reviewed', detail: String(k) });
    }),
    vscode.commands.registerCommand('snowy.turns.openOldest', async () => {
      const f = core.oldestUnreviewed(model.all());
      if (!f) return void vscode.window.showInformationMessage('snowy: every turn here is reviewed');
      await act(f, 'open');
    }),
    vscode.commands.registerCommand('snowy.turns.refresh', () => {
      model.rescan(false);
      tree.refresh();
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('snowy.turns.reveal')) badges.update();
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(async () => {
      await model.setFolders(vscode.workspace.workspaceFolders);
      heartbeat.write();
      processRequests();
    }),
  );

  const ready = (async () => {
    await model.setFolders(vscode.workspace.workspaceFolders);
    updateStatus();
    badges.update();
    heartbeat.start();
    // a window snowy just opened for a turn finds its request already waiting
    processRequests();
    log(`watching ${model.repos.length} repo(s) in ${state}`);
  })();

  return {
    stateDir: state,
    model,
    tree,
    ready,
    events,
    heartbeatFile: heartbeat.file,
    statusText: () => statusShown,
    badge: (fsPath) => {
      const t = badges.get(fsPath);
      return t ? core.badgeFor(t.turn) : undefined;
    },
    processRequests,
    tick,
  };
}

export function deactivate(): void {
  // the window is closing: snowy's daemon must see no live heartbeat for its repos any more
  heartbeatRef?.dispose();
  heartbeatRef = undefined;
}
