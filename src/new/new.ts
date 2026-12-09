// `snowy new <task>` (docs/03 §Additions row 6, docs/04 tree key `n`): a branch and a linked
// worktree named after the task, and, inside herdr, a pane in it with the agent started there.
// Worktrees are suggested, never forced (D8): nothing else in snowy depends on them.
//
// Layout: <herdr's worktrees directory>/<repo name>/<slug>, the folder herdr's own "new worktree"
// key uses (herdr 0.9.5: `[worktrees] directory` in ~/.config/herdr/config.toml, default
// ~/.herdr/worktrees; src/worktree.rs default_checkout_path). It is outside every repo, so the
// repo's .gitignore is never touched, and worktrees made by herdr or by snowy sit together.
//
// Steps, the same inside and outside herdr:
//   git rev-parse (repo, base), git show-ref (branch free), the folder free, then
//   git worktree add -b <slug> <folder> <base>       (a dirty base checkout is fine)
// Inside herdr (HERDR_ENV=1 and a herdr runner):
//   herdr worktree open --cwd <repo> --path <folder> --label <task> --no-focus
//   herdr agent list, then herdr agent start <name> --kind claude|codex --pane <its root pane>
// Outside herdr it prints the `cd` and agent command to run. git runs as the user would run it
// (the repo's hooks included); herdr's CLI answers {"result"} on stdout (exit 0) or {"error"} on
// stderr (exit 1), src/cli.rs print_response at v0.9.5.
import fs from 'node:fs';
import path from 'node:path';
import type { Paths } from '../core/paths.ts';
import { tilde } from '../core/paths.ts';
import { readTextOrNull } from '../core/jsonfile.ts';
import type { GitExec } from '../git/exec.ts';
import type { HerdrRunner } from '../slice2/herdr.ts';

export type NewAgent = 'claude' | 'codex';
export const NEW_AGENTS: NewAgent[] = ['claude', 'codex'];

export type NewOpts = {
  task: string;
  agent: NewAgent;
  /** the commit the branch starts from (default HEAD of the checkout you are in) */
  base?: string;
  noAgent: boolean;
  dryRun: boolean;
  cwd: string;
  env: NodeJS.ProcessEnv;
  paths: Paths;
  git: GitExec;
  /** null: never run herdr (a trial home, or not installed) */
  herdr: HerdrRunner | null;
};

export type NewResult = {
  /** 0 done, 1 refused or failed, 2 usage */
  code: 0 | 1 | 2;
  lines: string[];
  branch?: string;
  folder?: string;
  pane?: string;
  agentName?: string;
};

const SLUG_MAX = 48;

/** The task as a branch and folder name: ASCII letters and digits, dashes between words, at most 48 characters. */
export function taskSlug(task: string): string {
  const ascii = task.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase();
  let s = ascii.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (s.length > SLUG_MAX) {
    const cut = s.slice(0, SLUG_MAX);
    const dash = cut.lastIndexOf('-');
    s = (dash >= 16 ? cut.slice(0, dash) : cut).replace(/-+$/, '');
  }
  return s;
}

/** A herdr agent name (`[a-z][a-z0-9_-]{0,31}`, unique among live agents) from the slug. */
export function agentName(slug: string, taken: Set<string>): string {
  const base = (/^[a-z]/.test(slug) ? slug : `t-${slug}`).slice(0, 32).replace(/-+$/, '');
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) {
    const tail = `-${n}`;
    const name = base.slice(0, 32 - tail.length).replace(/-+$/, '') + tail;
    if (!taken.has(name)) return name;
  }
}

/** herdr's worktrees directory: `[worktrees] directory` in its config.toml, else ~/.herdr/worktrees. */
export function worktreesDir(paths: Paths): string {
  const fallback = path.join(paths.home, '.herdr', 'worktrees');
  const text = readTextOrNull(path.join(paths.home, '.config', 'herdr', 'config.toml'));
  if (!text) return fallback;
  let inSection = false;
  for (const raw of text.split('\n')) {
    const line = raw.replace(/^\s+/, '');
    if (line.startsWith('[')) {
      inSection = /^\[\s*worktrees\s*\]\s*(#.*)?$/.test(line.trimEnd());
      continue;
    }
    if (!inSection) continue;
    const m = /^directory\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)')\s*(#.*)?$/.exec(line.trimEnd());
    if (!m) continue;
    const v = m[1] !== undefined ? m[1].replace(/\\(.)/g, '$1') : m[2];
    if (v === '~') return paths.home;
    if (v.startsWith('~/')) return path.join(paths.home, v.slice(2));
    // a relative directory has no stable meaning for snowy; herdr's default is used instead
    return path.isAbsolute(v) ? v : fallback;
  }
  return fallback;
}

const shq = (s: string): string => (/^[A-Za-z0-9_./:=@~+-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

async function git(o: NewOpts, args: string[], cwd: string): Promise<{ code: number; out: string; err: string }> {
  const r = await o.git(args, { cwd, timeoutMs: 60_000 });
  return { code: r.timedOut ? -1 : r.code, out: r.stdout.toString('utf8').trim(), err: r.stderr.split('\n').filter((l) => l && !l.startsWith('Preparing worktree')).join(' ').trim() };
}

type HerdrReply = { ok: true; result: any } | { ok: false; code: string; message: string };

function herdr(run: HerdrRunner, args: string[]): HerdrReply {
  const parse = (text: string): any => {
    try {
      return JSON.parse(text.trim().split('\n').filter(Boolean).pop() ?? '');
    } catch {
      return null;
    }
  };
  try {
    const j = parse(run(args));
    if (j?.result) return { ok: true, result: j.result };
    return { ok: false, code: 'bad_reply', message: 'herdr printed no result' };
  } catch (e: any) {
    if (e?.code === 'ENOENT') return { ok: false, code: 'not_installed', message: 'herdr is not installed' };
    const j = parse(String(e?.stderr ?? ''));
    if (j?.error) return { ok: false, code: String(j.error.code ?? 'error'), message: String(j.error.message ?? '') };
    return { ok: false, code: 'failed', message: String(e?.stderr || e?.message || e).trim().split('\n')[0] };
  }
}

/** Make the branch and worktree, then open a herdr pane with the agent, or say what to run. */
export async function newTask(o: NewOpts): Promise<NewResult> {
  const lines: string[] = [];
  const t = (p: string): string => tilde(p, o.paths);
  const slug = taskSlug(o.task);
  if (!slug) return { code: 2, lines: ['snowy new: the task needs at least one letter or digit (it names the branch and folder)'] };

  let top: string;
  let common: string;
  try {
    const r = await git(o, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir'], o.cwd);
    if (r.code !== 0) return { code: 1, lines: [`snowy new: ${t(o.cwd)} is not inside a git checkout (${r.err || `git exit ${r.code}`})`] };
    [top, common] = r.out.split('\n');
  } catch (e: any) {
    return { code: 1, lines: [`snowy new: git could not run (${e?.code === 'ENOENT' ? 'not installed' : e?.message ?? e})`] };
  }
  if (!top || !common) return { code: 1, lines: [`snowy new: ${t(o.cwd)} is not inside a git checkout`] };
  // the main checkout's folder name, also from a linked worktree (<main>/.git is the common dir)
  const repoName = path.basename(common) === '.git' ? path.basename(path.dirname(common)) : path.basename(top);

  const base = o.base ?? 'HEAD';
  const b = await git(o, ['rev-parse', '--verify', '--quiet', `${base}^{commit}`], top);
  if (b.code !== 0) return { code: 1, lines: [`snowy new: the base ${base} is not a commit here${base === 'HEAD' ? ' (a repo with no commits yet?)' : ''}`] };
  const baseSha = b.out.slice(0, 7);

  const branch = slug;
  const ref = await git(o, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], top);
  if (ref.code === 0) return { code: 1, lines: [`snowy new: the branch ${branch} already exists; name the task differently, or open that branch's worktree yourself`], branch };
  if (ref.code !== 1) return { code: 1, lines: [`snowy new: git show-ref failed (${ref.err || `exit ${ref.code}`})`] };

  const folder = path.join(worktreesDir(o.paths), repoName, slug);
  let present = false;
  try {
    fs.lstatSync(folder);
    present = true;
  } catch {
    /* free */
  }
  if (present) return { code: 1, lines: [`snowy new: the folder ${t(folder)} already exists`], branch, folder };

  const inHerdr = o.env.HERDR_ENV === '1';
  const agentCmd = o.agent;
  const addArgs = ['worktree', 'add', '-b', branch, folder, base];
  if (o.dryRun) {
    lines.push(`would run: git -C ${shq(t(top))} ${addArgs.map((a) => shq(a === folder ? t(a) : a)).join(' ')}   (${base} = ${baseSha})`);
    if (inHerdr && o.herdr) {
      lines.push(`would run: herdr worktree open --cwd ${shq(t(top))} --path ${shq(t(folder))} --label ${shq(label(o.task))} --no-focus`);
      if (!o.noAgent) lines.push(`would run: herdr agent start <${agentName(slug, new Set())}, or the next free name> --kind ${agentCmd} --pane <its pane>`);
    } else lines.push(`then: cd ${shq(folder)}${o.noAgent ? '' : ` && ${agentCmd}`}`);
    return { code: 0, lines, branch, folder };
  }

  const add = await git(o, addArgs, top);
  if (add.code !== 0) return { code: 1, lines: [`snowy new: git worktree add failed: ${add.err || `exit ${add.code}`}`], branch, folder };
  lines.push(`worktree ${t(folder)}  (new branch ${branch} from ${base} ${baseSha})`);

  const manual = `cd ${shq(folder)}${o.noAgent ? '' : ` && ${agentCmd}`}`;
  if (!inHerdr) {
    lines.push(`next: ${manual}`);
    return { code: 0, lines, branch, folder };
  }
  if (!o.herdr) {
    lines.push(`herdr is never run outside the real home (SNOWY_HOME is a trial home); next: ${manual}`);
    return { code: 0, lines, branch, folder };
  }

  const opened = herdr(o.herdr, ['worktree', 'open', '--cwd', top, '--path', folder, '--label', label(o.task), '--no-focus']);
  if (!opened.ok) {
    lines.push(`herdr could not open a pane there (${opened.code}: ${opened.message}); the worktree stays. Next: ${manual}`);
    return { code: 1, lines, branch, folder };
  }
  const pane: string | undefined = opened.result?.root_pane?.pane_id;
  const ws = opened.result?.workspace;
  if (!pane) {
    lines.push(`herdr opened ${ws?.label ?? 'a workspace'} but named no pane; next: ${manual}`);
    return { code: 1, lines, branch, folder };
  }
  lines.push(`herdr: workspace ${ws?.label ?? label(o.task)}${ws?.workspace_id ? ` (${ws.workspace_id})` : ''}, pane ${pane}`);
  if (o.noAgent) return { code: 0, lines, branch, folder, pane };

  const list = herdr(o.herdr, ['agent', 'list']);
  const taken = new Set<string>(list.ok ? (list.result?.agents ?? []).map((a: any) => a?.name).filter((n: unknown) => typeof n === 'string') : []);
  const name = agentName(slug, taken);
  // herdr waits for the agent to be ready (and retries while the new shell starts); stay under the runner's 30 s
  const started = herdr(o.herdr, ['agent', 'start', name, '--kind', agentCmd, '--pane', pane, '--timeout', '20000']);
  if (started.ok) {
    lines.push(`${agentCmd} started in pane ${pane} as ${name}; focus it with: herdr agent focus ${name}`);
    return { code: 0, lines, branch, folder, pane, agentName: name };
  }
  if (started.code === 'agent_not_ready') {
    // blocked at start-up: in a new folder that is usually the agent's folder-trust question
    lines.push(`${agentCmd} started in pane ${pane} as ${name} and is waiting for you (likely its folder-trust question): herdr agent focus ${name}`);
    return { code: 0, lines, branch, folder, pane, agentName: name };
  }
  lines.push(`herdr could not start ${agentCmd} in pane ${pane} (${started.code}: ${started.message}); type \`${agentCmd}\` in that pane`);
  return { code: 1, lines, branch, folder, pane };
}

/** herdr's workspace label: the task text, one line, at most 40 characters. */
function label(task: string): string {
  const one = task.replace(/\s+/g, ' ').trim();
  return [...one].length > 40 ? [...one].slice(0, 39).join('') + '…' : one;
}
