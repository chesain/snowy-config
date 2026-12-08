// Credential-store deny rules for Claude: `Read(<path>)` entries in permissions.deny.
// snowy records exactly which rules it added and removes only those.
import fs from 'node:fs';
import path from 'node:path';
import type { Paths } from '../core/paths.ts';
import { clone } from '../core/jsonfile.ts';

export type DenySource = { file: string; rules: string[] };

export function parseRuleLines(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    out.push(/^[A-Za-z]+\(.*\)$/.test(line) ? line : `Read(${line})`);
  }
  return out;
}

export function denySources(paths: Paths): string[] {
  return [path.join(paths.repoDir, 'content', 'permissions', 'deny-read.txt'), path.join(paths.overlayDir, 'permissions', 'deny-read.txt')];
}

/** Rules from content/ (required) plus the overlay (optional), de-duplicated, in order. */
export function loadDenyRules(paths: Paths): { rules: string[]; sources: DenySource[] } {
  const [core, overlay] = denySources(paths);
  const sources: DenySource[] = [];
  if (!fs.existsSync(core)) throw new Error(`missing ${core}`);
  sources.push({ file: core, rules: parseRuleLines(fs.readFileSync(core, 'utf8')) });
  if (fs.existsSync(overlay)) sources.push({ file: overlay, rules: parseRuleLines(fs.readFileSync(overlay, 'utf8')) });
  const rules = [...new Set(sources.flatMap((s) => s.rules))];
  return { rules, sources };
}

export type DenyChange = { added: string[]; createdPermissions: boolean; createdDeny: boolean };
export type RuleList = 'deny' | 'ask' | 'allow';
export type RuleChange = { added: string[]; createdPermissions: boolean; createdList: boolean };

export function currentRules(data: any, list: RuleList): string[] {
  const d = data?.permissions?.[list];
  return Array.isArray(d) ? d.filter((x: unknown) => typeof x === 'string') : [];
}

export function currentDeny(data: any): string[] {
  return currentRules(data, 'deny');
}

/** Append the rules not already in permissions.<list>, creating permissions/<list> if missing. */
export function addRules(input: any, list: RuleList, rules: string[]): { data: any; change: RuleChange } {
  const data = clone(input);
  const change: RuleChange = { added: [], createdPermissions: false, createdList: false };
  const have = new Set(currentRules(data, list));
  const todo = [...new Set(rules)].filter((r) => !have.has(r));
  if (!todo.length) return { data, change };
  if (!data.permissions || typeof data.permissions !== 'object' || Array.isArray(data.permissions)) {
    if (data.permissions !== undefined) throw new Error('settings.json "permissions" is not an object; snowy will not touch it');
    data.permissions = {};
    change.createdPermissions = true;
  }
  if (!Array.isArray(data.permissions[list])) {
    if (data.permissions[list] !== undefined) throw new Error(`settings.json "permissions.${list}" is not a list; snowy will not touch it`);
    data.permissions[list] = [];
    change.createdList = true;
  }
  data.permissions[list].push(...todo);
  change.added = todo;
  return { data, change };
}

/** Remove only the rules snowy added (one occurrence each, the last one), and the keys it created if now empty. */
export function removeRules(input: any, list: RuleList, change: RuleChange): { data: any; removed: string[] } {
  const data = clone(input);
  const removed: string[] = [];
  const arr = data?.permissions?.[list];
  if (!Array.isArray(arr)) return { data, removed };
  for (const rule of change.added) {
    const i = arr.lastIndexOf(rule);
    if (i >= 0) {
      arr.splice(i, 1);
      removed.push(rule);
    }
  }
  if (change.createdList && arr.length === 0) delete data.permissions[list];
  if (change.createdPermissions && Object.keys(data.permissions).length === 0) delete data.permissions;
  return { data, removed };
}

export function addDeny(input: any, rules: string[]): { data: any; change: DenyChange } {
  const { data, change } = addRules(input, 'deny', rules);
  return { data, change: { added: change.added, createdPermissions: change.createdPermissions, createdDeny: change.createdList } };
}

export function removeDeny(input: any, change: DenyChange): { data: any; removed: string[] } {
  return removeRules(input, 'deny', { added: change.added, createdPermissions: change.createdPermissions, createdList: change.createdDeny });
}

/** Rules from a content/permissions/<name> file (required). */
export function loadRuleFile(paths: Paths, name: string): { rules: string[]; file: string } {
  const file = path.join(paths.repoDir, 'content', 'permissions', name);
  if (!fs.existsSync(file)) throw new Error(`missing ${file}`);
  return { rules: [...new Set(parseRuleLines(fs.readFileSync(file, 'utf8')))], file };
}
