// Slice 10, the work overlay: employer-specific settings live in the private overlay folder
// (local/overlay/, gitignored, never published), and `snowy sync` generates them into place.
//   <overlay>/claude/settings.json   work entries for ~/.claude/settings.json, in its own shape:
//     { "version": 1,
//       "settings": { "extraKnownMarketplaces": {…}, "enabledPlugins": {…}, "env": {…},
//                     "autoMode": { "environment": […] }, "permissions": { "allow": […], "ask": […] } },
//       "keptInPlace": { "env": ["NAME"] } }      secret-looking values: listed by name, never copied
//   <overlay>/work-names.txt         one name per line: an entry naming one of them is work
// Merge rules (docs/03 §Layering): the overlay adds entries and owns them. It never edits in
// place an entry that another layer or the user owns, and never writes a key managed policy
// controls. An entry is a map key (marketplace, plugin, env name) or a list string (rule).
import path from 'node:path';
import type { Paths } from '../core/paths.ts';
import { tilde } from '../core/paths.ts';
import { readTextOrNull } from '../core/jsonfile.ts';
import { activeRecords, readJournal } from '../core/journal.ts';
import { MARKETPLACE, PLUGIN_ID } from '../slice3/gen.ts';
import { pluginsToDisable } from '../slice2/pieces.ts';

export const FEATURE = 'work-overlay';
export const MAP_KEYS = ['extraKnownMarketplaces', 'enabledPlugins', 'env'] as const;
export const LIST_KEYS = ['autoMode.environment', 'permissions.allow', 'permissions.ask'] as const;
export type Key = (typeof MAP_KEYS)[number] | (typeof LIST_KEYS)[number] | 'permissions.deny';
export const KEYS: Key[] = [...MAP_KEYS, ...LIST_KEYS];
export const isList = (k: Key): boolean => k.includes('.');

export type Entry = { key: Key; id: string; value: unknown };
export type Overlay = { file: string; entries: Entry[]; kept: string[] };

export const overlaySettingsFile = (paths: Paths): string => path.join(paths.overlayDir, 'claude', 'settings.json');
export const namesFile = (paths: Paths): string => path.join(paths.overlayDir, 'work-names.txt');
export const remoteSettingsFile = (paths: Paths): string => path.join(paths.claudeDir, 'remote-settings.json');

export const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);
export const ek = (e: { key: Key; id: string }): string => `${e.key}\u0000${e.id}`;

/** JSON with sorted keys, so two values compare equal whatever their key order. */
const canon = (v: unknown): string => JSON.stringify(v, (_k, x) => (isObj(x) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x));
export const same = (a: unknown, b: unknown): boolean => canon(a) === canon(b);

const short = (s: string, n = 60): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
export function entryLabel(e: { key: Key; id: string }): string {
  if (e.key === 'env') return `env.${e.id}`;
  return isList(e.key) ? `${e.key}: ${JSON.stringify(short(e.id))}` : `${e.key}[${JSON.stringify(e.id)}]`;
}

export function getPath(data: any, p: string): any {
  let cur = data;
  for (const part of p.split('.')) cur = isObj(cur) ? cur[part] : undefined;
  return cur;
}

/** Every entry of the overlay's keys in a settings object, in file order. */
export function liveEntries(data: any, keys: Key[] = KEYS): Entry[] {
  const out: Entry[] = [];
  for (const key of keys) {
    const c = getPath(data, key);
    if (isList(key)) {
      if (Array.isArray(c)) for (const x of c) if (typeof x === 'string') out.push({ key, id: x, value: x });
    } else if (isObj(c)) for (const [id, value] of Object.entries(c)) out.push({ key, id, value });
  }
  return out;
}

export function getEntry(data: any, e: { key: Key; id: string }): { present: boolean; value?: unknown } {
  const c = getPath(data, e.key);
  if (isList(e.key)) return Array.isArray(c) && c.includes(e.id) ? { present: true, value: e.id } : { present: false };
  return isObj(c) && Object.hasOwn(c, e.id) ? { present: true, value: c[e.id] } : { present: false };
}

/** The container for a key, made (and listed in `created`) when it is missing. */
function container(data: any, key: Key, created: string[]): any {
  const parts = key.split('.');
  let cur = data;
  for (let i = 0; i < parts.length; i++) {
    const last = i === parts.length - 1;
    const want = last && isList(key) ? 'a list' : 'an object';
    if (cur[parts[i]] === undefined) {
      cur[parts[i]] = last && isList(key) ? [] : {};
      created.push(parts.slice(0, i + 1).join('.'));
    }
    const v = cur[parts[i]];
    if (want === 'a list' ? !Array.isArray(v) : !isObj(v)) throw new Error(`settings.json "${parts.slice(0, i + 1).join('.')}" is not ${want}; snowy will not touch it`);
    cur = v;
  }
  return cur;
}

export function putEntry(data: any, e: Entry, created: string[] = [], index?: number): void {
  const c = container(data, e.key, created);
  if (!isList(e.key)) c[e.id] = e.value;
  else if (!c.includes(e.id)) c.splice(index === undefined ? c.length : Math.min(index, c.length), 0, e.id);
}

/** Remove an entry; returns its list position (lists) or -1. */
export function dropEntry(data: any, e: { key: Key; id: string }): number {
  const c = getPath(data, e.key);
  if (isList(e.key)) {
    const i = Array.isArray(c) ? c.indexOf(e.id) : -1;
    if (i >= 0) c.splice(i, 1);
    return i;
  }
  if (isObj(c)) delete c[e.id];
  return -1;
}

/** Containers snowy made, removed again (innermost first) once they are empty. */
export function dropCreated(data: any, created: string[]): void {
  for (const p of [...created].reverse()) {
    const parts = p.split('.');
    const parent = parts.length > 1 ? getPath(data, parts.slice(0, -1).join('.')) : data;
    const v = isObj(parent) ? parent[parts[parts.length - 1]] : undefined;
    if ((Array.isArray(v) && !v.length) || (isObj(v) && !Object.keys(v).length)) delete parent[parts[parts.length - 1]];
  }
}

// ---------- the overlay file ----------

/** Parse and check <overlay>/claude/settings.json. Throws `<file>: …`. */
export function parseOverlay(text: string, file: string): Overlay {
  let d: any;
  try {
    d = JSON.parse(text);
  } catch (e: any) {
    throw new Error(`${file}: not valid JSON (${e.message})`);
  }
  const fail = (m: string): never => {
    throw new Error(`${file}: ${m}`);
  };
  if (!isObj(d) || d.version !== 1) fail('needs "version": 1');
  for (const k of Object.keys(d)) if (!['$comment', 'version', 'settings', 'keptInPlace'].includes(k)) fail(`unknown key "${k}" (expected settings, keptInPlace)`);
  const s = d.settings ?? {};
  if (!isObj(s)) fail('"settings" must be an object');
  const allowed: Record<string, string[] | null> = { extraKnownMarketplaces: null, enabledPlugins: null, env: null, autoMode: ['environment'], permissions: ['allow', 'ask'] };
  for (const [k, v] of Object.entries(s)) {
    if (!Object.hasOwn(allowed, k)) fail(`settings.${k} is not a key the overlay holds (it holds ${KEYS.join(', ')})`);
    const sub = allowed[k];
    if (sub) {
      if (!isObj(v)) fail(`settings.${k} must be an object`);
      for (const kk of Object.keys(v)) if (!sub.includes(kk)) fail(`settings.${k}.${kk} is not a key the overlay holds${kk === 'deny' ? ' (work deny rules go in permissions/deny-read.txt, which `snowy switch cred-deny` reads)' : ''}`);
    }
  }
  const entries: Entry[] = [];
  for (const key of MAP_KEYS) {
    const c = s[key];
    if (c === undefined) continue;
    if (!isObj(c)) fail(`settings.${key} must be an object`);
    for (const [id, value] of Object.entries(c)) {
      if (key === 'enabledPlugins' && typeof value !== 'boolean') fail(`settings.enabledPlugins["${id}"] must be true or false`);
      if (key === 'env' && typeof value !== 'string') fail(`settings.env.${id} must be a string`);
      if (key === 'extraKnownMarketplaces' && !isObj(value)) fail(`settings.extraKnownMarketplaces["${id}"] must be an object`);
      entries.push({ key, id, value });
    }
  }
  for (const key of LIST_KEYS) {
    const c = getPath(s, key);
    if (c === undefined) continue;
    if (!Array.isArray(c) || !c.every((x) => typeof x === 'string')) fail(`settings.${key} must be a list of strings`);
    for (const x of new Set<string>(c)) entries.push({ key, id: x, value: x });
  }
  const kept = d.keptInPlace ?? {};
  if (!isObj(kept) || Object.keys(kept).some((k) => k !== 'env') || (kept.env !== undefined && (!Array.isArray(kept.env) || !kept.env.every((x: unknown) => typeof x === 'string')))) fail('"keptInPlace" holds only "env": a list of names');
  const keptEnv: string[] = kept.env ?? [];
  for (const n of keptEnv) if (entries.some((e) => e.key === 'env' && e.id === n)) fail(`env.${n} is both an entry and kept in place`);
  return { file, entries, kept: keptEnv };
}

export function loadOverlay(paths: Paths): Overlay | null {
  const file = overlaySettingsFile(paths);
  const text = readTextOrNull(file);
  return text === null ? null : parseOverlay(text, tilde(file, paths));
}

/** The overlay file for a set of entries, in settings.json's own shape. */
export function renderOverlay(entries: Entry[], kept: string[]): string {
  const settings: any = {};
  for (const e of entries) putEntry(settings, e);
  const out: any = {
    $comment: 'snowy work overlay for ~/.claude/settings.json. Private: never publish it. `snowy sync` owns these entries; `snowy overlay capture` refreshes them from the live file. keptInPlace: secret-looking values, never copied, listed by name only.',
    version: 1,
    settings,
  };
  if (kept.length) out.keptInPlace = { env: kept };
  return JSON.stringify(out, null, 2) + '\n';
}

// ---------- work names ----------

export function loadNames(paths: Paths): string[] {
  const text = readTextOrNull(namesFile(paths)) ?? '';
  return [...new Set(text.split('\n').map((l) => l.replace(/#.*/, '').trim().toLowerCase()).filter(Boolean))];
}

/** Whether a text names one of the work names as a whole word (case ignored); null without names. */
export function workMatcher(names: string[]): ((s: string) => boolean) | null {
  if (!names.length) return null;
  const esc = names.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const re = new RegExp(`(?:^|[^a-z0-9])(?:${esc.join('|')})(?![a-z0-9])`, 'i');
  return (s) => re.test(s);
}

// ---------- who else owns what ----------

export type Managed = { source: string; data: any }[];

/** Managed policy: the server-managed cache and the managed settings file, as far as they parse. */
export function managedSources(paths: Paths): Managed {
  const out: Managed = [];
  for (const f of [remoteSettingsFile(paths), paths.managedSettings]) {
    const t = readTextOrNull(f);
    if (t === null) continue;
    try {
      out.push({ source: tilde(f, paths), data: JSON.parse(t) });
    } catch {
      out.push({ source: tilde(f, paths), data: null });
    }
  }
  return out;
}

/** Why managed policy controls this entry, or null. An unreadable policy file controls everything. */
export function managedReason(m: Managed, e: { key: Key; id: string }): string | null {
  for (const { source, data } of m) {
    if (data === null) return `${source} can't be read, so snowy can't tell what it controls`;
    if (isList(e.key)) {
      if (e.key.startsWith('permissions.') && data?.allowManagedPermissionRulesOnly === true) return `${source} sets allowManagedPermissionRulesOnly`;
      const arr = getPath(data, e.key);
      if (Array.isArray(arr) && arr.includes(e.id)) return `${source} has this entry`;
    } else {
      const c = data?.[e.key];
      if (isObj(c) && Object.hasOwn(c, e.id)) return `${source} sets ${e.key === 'env' ? `env.${e.id}` : `${e.key}["${e.id}"]`}`;
    }
  }
  return null;
}

/** Entries other snowy switches own in settings.json, with the switch's name. */
export function otherOwners(paths: Paths): Map<string, string> {
  const m = new Map<string, string>();
  m.set(ek({ key: 'extraKnownMarketplaces', id: MARKETPLACE }), 'snowy-plugin-claude');
  m.set(ek({ key: 'enabledPlugins', id: PLUGIN_ID }), 'snowy-plugin-claude');
  try {
    for (const n of pluginsToDisable(paths).names) m.set(ek({ key: 'enabledPlugins', id: n }), 'plugins');
  } catch {
    /* a repo without the Slice 2 list */
  }
  for (const r of activeRecords(readJournal(paths))) {
    if (r.op !== 'edit' || r.target !== paths.claudeSettings) continue;
    const d = r.details ?? {};
    if (d.feature === 'env-mask' && d.part === 'settings') for (const x of d.ask?.added ?? []) m.set(ek({ key: 'permissions.ask', id: x }), 'env-mask');
    if (d.feature === 'env-mask' && d.part === 'settings') for (const x of d.deny?.added ?? []) m.set(ek({ key: 'permissions.deny', id: x }), 'env-mask');
    if (d.part === 'org-duplicates') for (const s of d.set ?? []) m.set(ek({ key: 'enabledPlugins', id: s.id }), 'org-duplicates');
  }
  return m;
}

/** The entries the overlay owns now: those of its newest record still in effect. */
export function ownedEntries(paths: Paths): Entry[] {
  const recs = activeRecords(readJournal(paths)).filter((r) => r.op === 'edit' && r.details?.part === FEATURE);
  return recs.length ? (recs[recs.length - 1].details.owned ?? []) : [];
}
