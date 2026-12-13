// Slice 11's base, read from codex/ (both Codex homes) plus the work overlay
// (local/overlay/codex/: the work home only, except untrust.txt, which applies to both),
// and the fragments generated from it.
//   deny.txt     paths the `snowy` permission profile makes unreadable
//   untrust.txt  [projects."<path>"] trust entries to drop (entries whose folder is gone go too)
//   stale.txt    dotted keys Codex no longer reads
//   tui.toml     snowy's keys in [tui] (status line, notifications)
//   snowy.rules  the execpolicy rules file copied to <home>/rules/snowy.rules
import fs from 'node:fs';
import path from 'node:path';
import type { Paths } from '../core/paths.ts';
import { readTextOrNull } from '../core/jsonfile.ts';
import { parseToml } from '../tree/sidetoml.ts';
import { codexBlock, sections } from './cfgtoml.ts';
import { findBlock } from '../plugin/toml.ts';
import type { CodexBlock } from '../plugin/toml.ts';
import { tomlString } from '../plugin/toml.ts';
import { repoPath } from '../core/layout.ts';

export type HomeKind = 'work' | 'personal';
/** A Codex home snowy manages. The work home is $CODEX_HOME (default ~/.codex). */
export type Home = { kind: HomeKind; dir: string; config: string; rules: string; hooks: string };

export const PROFILE = 'snowy';
export const RULES_MARK = '# snowy: generated from codex/snowy.rules';
/** How a rules file snowy wrote starts, whichever repo folder it came from (content/codex/ before 2026-12-10). */
export const RULES_OWNED = '# snowy: generated from ';

/** The homes, work first; one entry when CODEX_HOME already points at the personal home. */
export function homes(paths: Paths): Home[] {
  const mk = (kind: HomeKind, dir: string): Home => ({ kind, dir, config: path.join(dir, 'config.toml'), rules: path.join(dir, 'rules', 'snowy.rules'), hooks: path.join(dir, 'hooks.json') });
  const out = [mk('work', paths.codexDir)];
  if (path.resolve(paths.codexPersonalDir) !== path.resolve(paths.codexDir)) out.push(mk('personal', paths.codexPersonalDir));
  return out;
}

const contentFile = (paths: Paths, name: string): string => repoPath(paths.repoDir, 'codex', name);
const overlayFile = (paths: Paths, name: string): string => path.join(paths.overlayDir, 'codex', name);

function lines(text: string | null): string[] {
  return (text ?? '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));
}

function required(paths: Paths, name: string): string {
  const t = readTextOrNull(contentFile(paths, name));
  if (t === null) throw new Error(`missing ${contentFile(paths, name)}`);
  return t;
}

/** Overlay lists that apply to both homes: dropping a trust entry adds no work information to the personal home. */
const BOTH_HOMES = new Set(['untrust.txt']);

/** A list from codex/<name>, plus the overlay's (the work home's only, unless BOTH_HOMES); de-duplicated, in order. */
export function list(paths: Paths, name: string, kind: HomeKind): string[] {
  const base = lines(required(paths, name));
  const extra = kind === 'work' || BOTH_HOMES.has(name) ? lines(readTextOrNull(overlayFile(paths, name))) : [];
  return [...new Set([...base, ...extra])];
}

/** `~` and `~/x` against the snowy home. */
export const expand = (p: string, paths: Paths): string => (p === '~' ? paths.home : p.startsWith('~/') ? path.join(paths.home, p.slice(2)) : p);

// ---------- codex-perms ----------

export function permsBlock(paths: Paths, kind: HomeKind): CodexBlock {
  const deny = list(paths, 'deny.txt', kind);
  return codexBlock('codex-perms', [
    "# snowy's Codex permission profile (docs/03 §Credentials): the :workspace sandbox with the",
    "# internet on, plus deny rules for the agents' login files. Owned by snowy: `snowy switch codex-perms off`.",
    `default_permissions = ${tomlString(PROFILE)}`,
    '',
    `[permissions.${PROFILE}]`,
    `description = ${tomlString("Workspace sandbox with the internet; the agents' login files are unreadable (snowy)")}`,
    'extends = ":workspace"',
    '',
    `[permissions.${PROFILE}.filesystem]`,
    ...deny.map((p) => `${tomlString(p)} = "deny"`),
    '',
    `[permissions.${PROFILE}.network]`,
    'enabled = true',
  ]);
}

/** Keys and tables that must not exist outside snowy's block (Codex: don't combine with sandbox_mode). */
export const PERMS_CONFLICTS = [['default_permissions'], ['sandbox_mode'], ['sandbox_workspace_write'], ['permissions', PROFILE]];

// ---------- codex-ui ----------

/**
 * snowy's keys in [tui]. `headed`: the block carries the `[tui]` header itself, for a file that
 * has no [tui] table yet (it then goes at the end; otherwise right below the existing header).
 */
export function tuiBlock(paths: Paths, headed = false): { block: CodexBlock; keys: string[] } {
  const body = lines(required(paths, 'tui.toml'));
  const parsed = parseToml(body.join('\n') + '\n');
  if (parsed.length !== 1 || parsed[0].path.length) throw new Error(`${contentFile(paths, 'tui.toml')} must hold plain keys only (no tables)`);
  const keys = parsed[0].entries.map((e) => e.key.join('.'));
  const note = "# snowy's Codex status line and notifications. Owned by snowy: `snowy switch codex-ui off`.";
  return { block: codexBlock('codex-ui', headed ? [note, '[tui]', ...body] : [note, ...body]), keys };
}

/** The codex-ui block that fits `text`: the one already there, else headed when there is no [tui] table. */
export function tuiBlockFor(paths: Paths, text: string): { block: CodexBlock; keys: string[]; headed: boolean } {
  const plain = tuiBlock(paths, false);
  const f = findBlock(text, plain.block);
  const headed = f.state === 'present' ? /^\[tui\]\s*$/m.test(f.text) : !sections(text).secs.some((s) => s.header >= 0 && s.path.length === 1 && s.path[0] === 'tui');
  return { ...(headed ? tuiBlock(paths, true) : plain), headed };
}

// ---------- codex-env ----------

export function rulesText(paths: Paths): string {
  const t = required(paths, 'snowy.rules');
  if (!t.startsWith(RULES_MARK)) throw new Error(`${contentFile(paths, 'snowy.rules')} must start with "${RULES_MARK}"`);
  return t;
}

/** The deny paths each home gets, for doctor and the report. */
export function denyPaths(paths: Paths, kind: HomeKind): string[] {
  return list(paths, 'deny.txt', kind);
}

export const exists = (p: string): boolean => {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
};
