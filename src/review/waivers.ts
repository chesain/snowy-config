// Review waivers: `.snowy/waivers.json` in the repository (hidden, never committed:
// `.snowy/` goes into .git/info/exclude, the same line `snowy plans init` writes).
// Each waiver names a finding id, a reason, its author (git config user.name), when it
// was made and when it expires (30 days by default). Expired waivers stop counting.
import fs from 'node:fs';
import path from 'node:path';
import { git } from './git.ts';
import { EXCLUDE_LINE } from '../plans/git.ts';

export type Waiver = { id: string; reason: string; author: string; created: string; expires: string };

export const ID_RE = /^[0-9a-f]{16}$/;

export function waiversFile(root: string): string {
  return path.join(root, '.snowy', 'waivers.json');
}

export function readWaivers(root: string): Waiver[] {
  const file = waiversFile(root);
  if (!fs.existsSync(file)) return [];
  let j: any;
  try {
    j = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e: any) {
    throw new Error(`${path.relative(root, file)} is not valid JSON (${e?.message ?? e})`);
  }
  const list = Array.isArray(j?.waivers) ? j.waivers : [];
  return list.filter((w: any) => w && typeof w.id === 'string' && typeof w.expires === 'string');
}

export function isActive(w: Waiver, now: Date): boolean {
  return Date.parse(w.expires) > now.getTime();
}

/** Adds `.snowy/` to the repository's info/exclude once. Returns true when it wrote the line. */
function ensureExclude(root: string): boolean {
  const rel = git(root, ['rev-parse', '--git-path', 'info/exclude'])!.trim();
  const file = path.resolve(root, rel);
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    /* no exclude file yet */
  }
  const has = text.split('\n').some((l) => ['.snowy', '.snowy/', '/.snowy', '/.snowy/'].includes(l.trim()));
  if (has) return false;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${text}${text && !text.endsWith('\n') ? '\n' : ''}${EXCLUDE_LINE}\n`);
  return true;
}

export function addWaiver(root: string, o: { id: string; reason: string; days: number; now: Date }): { waiver: Waiver; replaced: boolean; excludeAdded: boolean } {
  const list = readWaivers(root);
  const author = git(root, ['config', 'user.name'], { allowFail: true })?.trim() || 'unknown';
  const waiver: Waiver = {
    id: o.id,
    reason: o.reason,
    author,
    created: o.now.toISOString(),
    expires: new Date(o.now.getTime() + o.days * 86_400_000).toISOString(),
  };
  const replaced = list.some((w) => w.id === o.id);
  const next = [...list.filter((w) => w.id !== o.id), waiver];
  const excludeAdded = ensureExclude(root);
  const file = waiversFile(root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, waivers: next }, null, 2) + '\n');
  fs.renameSync(tmp, file);
  return { waiver, replaced, excludeAdded };
}
