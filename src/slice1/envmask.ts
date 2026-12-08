// env-mask: deny direct reads of common .env names, ask before `snowy env --reveal`,
// a marked block in ~/.claude/CLAUDE.md, and the ~/.local/bin/snowy link.
import fs from 'node:fs';
import path from 'node:path';
import type { Paths } from '../core/paths.ts';
import { addRules, currentRules, loadRuleFile, removeRules } from './deny.ts';
import type { RuleChange } from './deny.ts';

export const BLOCK_BEGIN = '<!-- snowy:env:begin -->';
export const BLOCK_END = '<!-- snowy:env:end -->';
export const ENV_BLOCK = [
  BLOCK_BEGIN,
  '## .env files',
  'Direct reads of `.env` files are blocked. Run `snowy env` to see every key, with secret values masked. Ask me before running `snowy env --reveal KEY`.',
  BLOCK_END,
].join('\n');

/** `ask` rules: the bare command (as briefed) and any path to it (a Bash rule matches the command text). */
export const ASK_RULES = ['Bash(snowy env --reveal *)', 'Bash(*/snowy env --reveal *)'];

export function envDenyRules(paths: Paths): { rules: string[]; file: string } {
  return loadRuleFile(paths, 'env-deny.txt');
}

export type EnvSettingsChange = { part: 'settings'; deny: RuleChange; ask: RuleChange };

export function addEnvSettings(data: any, denyRules: string[]): { data: any; change: EnvSettingsChange } {
  const d = addRules(data, 'deny', denyRules);
  const a = addRules(d.data, 'ask', ASK_RULES);
  return { data: a.data, change: { part: 'settings', deny: d.change, ask: a.change } };
}

export function removeEnvSettings(data: any, change: EnvSettingsChange): { data: any; removed: number } {
  const a = removeRules(data, 'ask', change.ask);
  const d = removeRules(a.data, 'deny', change.deny);
  return { data: d.data, removed: a.removed.length + d.removed.length };
}

export type BlockChange = { part: 'claude-md'; created: boolean; sep: string };

/** Append the block. Returns null when a snowy env block is already there. */
export function addBlock(text: string | null): { text: string; change: BlockChange } | null {
  if (text !== null && text.includes(BLOCK_BEGIN)) return null;
  if (text === null || text === '') return { text: ENV_BLOCK + '\n', change: { part: 'claude-md', created: text === null, sep: '' } };
  const sep = text.endsWith('\n\n') ? '' : text.endsWith('\n') ? '\n' : '\n\n';
  return { text: text + sep + ENV_BLOCK + '\n', change: { part: 'claude-md', created: false, sep } };
}

/** Remove the block (and the separator snowy added). null means "delete the file". */
export function removeBlock(text: string, change: BlockChange): { text: string | null; removed: boolean } {
  let out = text;
  let removed = false;
  const exact = change.sep + ENV_BLOCK + '\n';
  const i = text.lastIndexOf(exact);
  if (i >= 0) {
    out = text.slice(0, i) + text.slice(i + exact.length);
    removed = true;
  } else {
    const b = text.indexOf(BLOCK_BEGIN);
    const e = text.indexOf(BLOCK_END, b);
    if (b >= 0 && e >= 0) {
      let end = e + BLOCK_END.length;
      if (text[end] === '\n') end++;
      out = text.slice(0, b) + text.slice(end);
      removed = true;
    }
  }
  if (change.created && out.trim() === '') return { text: null, removed };
  return { text: out, removed };
}

export function blockState(text: string | null): 'present' | 'absent' | 'differs' {
  if (text === null || !text.includes(BLOCK_BEGIN)) return 'absent';
  return text.includes(ENV_BLOCK) ? 'present' : 'differs';
}

export type LinkState = { state: 'absent' | 'ours' | 'other'; what?: string };

export function linkState(paths: Paths): LinkState {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(paths.linkPath);
  } catch {
    return { state: 'absent' };
  }
  if (st.isSymbolicLink()) {
    const to = fs.readlinkSync(paths.linkPath);
    if (path.resolve(path.dirname(paths.linkPath), to) === paths.linkTarget) return { state: 'ours' };
    return { state: 'other', what: `a symlink to ${to}` };
  }
  return { state: 'other', what: st.isDirectory() ? 'a folder' : 'a file' };
}

/** Create the link and any missing parent folders. Returns the folders it created, outermost first. */
export function createLink(paths: Paths): string[] {
  const created: string[] = [];
  let d = path.dirname(paths.linkPath);
  const missing: string[] = [];
  while (!fs.existsSync(d)) {
    missing.unshift(d);
    d = path.dirname(d);
  }
  for (const m of missing) {
    fs.mkdirSync(m, { mode: 0o755 });
    created.push(m);
  }
  fs.symlinkSync(paths.linkTarget, paths.linkPath);
  return created;
}

export function onPath(paths: Paths, envPath: string | undefined): boolean {
  return (envPath ?? '').split(':').some((p) => p && path.resolve(p) === path.dirname(paths.linkPath));
}

export type EnvMaskStatus = {
  deny: { expected: number; present: number };
  ask: { expected: number; present: number };
  claudeMd: 'present' | 'absent' | 'differs';
  link: LinkState;
  linkDirOnPath: boolean;
  error?: string;
};

export function envMaskStatus(paths: Paths, settings: any, envPath: string | undefined): EnvMaskStatus {
  const st: EnvMaskStatus = { deny: { expected: 0, present: 0 }, ask: { expected: ASK_RULES.length, present: 0 }, claudeMd: 'absent', link: linkState(paths), linkDirOnPath: onPath(paths, envPath) };
  try {
    const { rules } = envDenyRules(paths);
    const have = new Set(currentRules(settings, 'deny'));
    st.deny = { expected: rules.length, present: rules.filter((r) => have.has(r)).length };
  } catch (e: any) {
    st.error = e.message;
  }
  const ask = new Set(currentRules(settings, 'ask'));
  st.ask.present = ASK_RULES.filter((r) => ask.has(r)).length;
  try {
    st.claudeMd = blockState(fs.readFileSync(paths.claudeMd, 'utf8'));
  } catch {
    st.claudeMd = 'absent';
  }
  return st;
}
