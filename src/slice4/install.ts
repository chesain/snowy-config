// Slice 4 install piece: `snowy switch pipeline on|off`, `snowy apply slice4`.
// Shadow mode: snowy adds its own hook entries beside the legacy and herdr ones and only observes.
// Owned keys:
//   ~/.claude/settings.json  one snowy handler per wired event (its own matcher group) and the
//                            "http://127.0.0.1:*" entry in allowedHttpHookUrls
//   ~/.codex/hooks.json      one snowy command handler per wired event (its own group, appended
//                            after herdr's so herdr's trust keys keep their indexes); the same
//                            entries in ~/.codex-personal/hooks.json when that home exists
//   ~/.local/bin/snowy-hook  the built client (or the sh fallback)
// Every write is backed up and journaled with the Slice 1 machinery; `off` reverts them.
import fs from 'node:fs';
import path from 'node:path';
import type { Paths } from '../core/paths.ts';
import { tilde } from '../core/paths.ts';
import { atomicWrite, clone, fileSha, readJson, sha256 } from '../core/jsonfile.ts';
import { activeRecords, appendRecord, newId, readJournal, saveBackup } from '../core/journal.ts';
import { editSettings, now, registerUndo, switchOff } from '../slice1/ops.ts';
import type { Ctx, Transform } from '../slice1/ops.ts';
import { CLAUDE_COMMAND_EVENTS, CLAUDE_HTTP_EVENTS } from '../pipeline/claude.ts';
import { CODEX_ASYNC_EVENTS, CODEX_EVENTS } from '../pipeline/codex.ts';
import { readPipelineConfig } from '../daemon/config.ts';
import { daemonStop } from '../daemon/control.ts';
import { buildClient } from './build.ts';
import { homes as codexHomes } from '../slice11/content.ts';
import type { Built, CcRunner } from './build.ts';

export const FEATURE = 'pipeline';
export const URL_PATTERN = 'http://127.0.0.1:*';
/** env vars Claude may put into the http hook headers (terminal ids for the session tree) */
const HEADER_ENV = ['HERDR_PANE_ID', 'TMUX_PANE', 'ITERM_SESSION_ID'];
/** Claude http hooks give up after this many seconds (Slice 5's PreToolUse barrier waits ≤ 2 s) */
const HTTP_TIMEOUT = 5;
const COMMAND_TIMEOUT = 10;
/** Codex clamps SessionEnd and Interrupt hooks to at most 3 s (codex-rs/hooks/src/engine/discovery.rs) */
const CODEX_SHORT = new Set(['SessionEnd', 'Interrupt']);

export type Slice4Ctx = Ctx & { cc?: CcRunner | null; env?: NodeJS.ProcessEnv };

// ---------- the handlers snowy owns ----------

function claudeHandler(event: string, port: number, hookBin: string): any {
  if (CLAUDE_COMMAND_EVENTS.includes(event)) return { type: 'command', command: hookBin, args: ['claude', event], timeout: COMMAND_TIMEOUT };
  return {
    type: 'http',
    url: `http://127.0.0.1:${port}/v1/hook/claude/${event}`,
    headers: { 'X-Snowy': '1', 'X-Snowy-Herdr-Pane': '$HERDR_PANE_ID', 'X-Snowy-Tmux-Pane': '$TMUX_PANE', 'X-Snowy-Iterm': '$ITERM_SESSION_ID' },
    allowedEnvVars: HEADER_ENV,
    timeout: HTTP_TIMEOUT,
  };
}

const shq = (p: string): string => (/^[A-Za-z0-9_./~-]+$/.test(p) ? p : `'${p.replace(/'/g, `'\\''`)}'`);

/** Byte-stable: Codex trust hashes the whole handler (and its matcher), so never change these strings. */
export function codexHandler(event: string, hookBin: string): any {
  const h: any = { type: 'command', command: `${shq(hookBin)} codex ${event}`, timeout: CODEX_SHORT.has(event) ? 3 : COMMAND_TIMEOUT };
  if (CODEX_ASYNC_EVENTS.includes(event)) h.async = true;
  return h;
}

export function isSnowyClaude(h: any): boolean {
  if (!h || typeof h !== 'object') return false;
  if (h.type === 'http') return typeof h.url === 'string' && /^http:\/\/127\.0\.0\.1:\d+\/v1\/hook\/claude\/[A-Za-z0-9]+$/.test(h.url);
  return h.type === 'command' && typeof h.command === 'string' && /(^|\/)snowy-hook$/.test(h.command) && Array.isArray(h.args) && h.args[0] === 'claude';
}

export function isSnowyCodex(h: any): boolean {
  return !!h && h.type === 'command' && typeof h.command === 'string' && /snowy-hook'? codex [A-Za-z0-9]+$/.test(h.command);
}

// ---------- owned-key transforms ----------

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

type HookChange = { added: string[]; createdEvents: string[]; updated: { event: string; prev: any }[]; dups: number };

/** Make sure each event has exactly one snowy handler equal to `want(event)`. */
function ensureHandlers(hooks: Record<string, any>, events: string[], want: (e: string) => any, ours: (h: any) => boolean): HookChange {
  const ch: HookChange = { added: [], createdEvents: [], updated: [], dups: 0 };
  for (const event of events) {
    if (!Array.isArray(hooks[event])) {
      if (hooks[event] !== undefined) throw new Error(`hooks.${event} is not a list; snowy will not touch it`);
      hooks[event] = [];
      ch.createdEvents.push(event);
    }
    const groups: any[] = hooks[event];
    let found = false;
    const emptied = new Set<any>();
    for (const g of groups) {
      if (!g || !Array.isArray(g.hooks)) continue;
      const next: any[] = [];
      for (const h of g.hooks) {
        if (!ours(h)) next.push(h);
        else if (found) ch.dups++;
        else {
          found = true;
          const w = want(event);
          if (same(h, w)) next.push(h);
          else {
            ch.updated.push({ event, prev: h });
            next.push(w);
          }
        }
      }
      if (next.length === 0 && g.hooks.length > 0) emptied.add(g);
      g.hooks = next;
    }
    hooks[event] = groups.filter((g) => !emptied.has(g));
    if (!found) {
      hooks[event].push({ hooks: [want(event)] });
      ch.added.push(event);
    }
  }
  return ch;
}

/** Inverse of ensureHandlers for a file that changed since: remove added handlers, put updated ones back. */
function undoHandlers(hooks: Record<string, any>, ch: HookChange, ours: (h: any) => boolean): number {
  let n = 0;
  for (const event of ch.added) {
    if (!Array.isArray(hooks[event])) continue;
    const emptied = new Set<any>();
    for (const g of hooks[event]) {
      if (!g || !Array.isArray(g.hooks)) continue;
      const before = g.hooks.length;
      g.hooks = g.hooks.filter((h: any) => !ours(h));
      n += before - g.hooks.length;
      if (before > 0 && g.hooks.length === 0) emptied.add(g);
    }
    hooks[event] = hooks[event].filter((g: any) => !emptied.has(g));
    if (ch.createdEvents.includes(event) && hooks[event].length === 0) delete hooks[event];
  }
  for (const u of ch.updated) {
    for (const g of Array.isArray(hooks[u.event]) ? hooks[u.event] : []) {
      if (!g || !Array.isArray(g.hooks)) continue;
      const i = g.hooks.findIndex((h: any) => ours(h));
      if (i >= 0) {
        g.hooks[i] = u.prev;
        n++;
        break;
      }
    }
  }
  return n;
}

export function wildcardMatch(pattern: string, url: string): boolean {
  const re = new RegExp('^' + pattern.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$', 'i');
  return re.test(url);
}

export function claudeTransform(port: number, hookBin: string, warn: (s: string) => void = () => {}): Transform {
  const events = [...CLAUDE_COMMAND_EVENTS, ...CLAUDE_HTTP_EVENTS];
  return (input) => {
    const data = clone(input);
    if (data.hooks !== undefined && (typeof data.hooks !== 'object' || Array.isArray(data.hooks) || data.hooks === null)) throw new Error('settings.json "hooks" is not an object; snowy will not touch it');
    const createdHooks = data.hooks === undefined;
    data.hooks ??= {};
    const ch = ensureHandlers(data.hooks, events, (e) => claudeHandler(e, port, hookBin), isSnowyClaude);
    const allow = { created: false, added: false };
    const list = data.allowedHttpHookUrls;
    if (list === undefined) {
      const others = otherHttpUrls(data).filter((u) => !wildcardMatch(URL_PATTERN, u));
      if (others.length) warn(`pipeline: allowedHttpHookUrls is unset (any URL allowed); adding it limits http hooks to the listed URLs, and ${others.length} other http hook URL(s) in settings.json would stop running. Add their patterns to allowedHttpHookUrls first.`);
      data.allowedHttpHookUrls = [URL_PATTERN];
      allow.created = allow.added = true;
    } else if (Array.isArray(list)) {
      if (!list.includes(URL_PATTERN)) {
        list.push(URL_PATTERN);
        allow.added = true;
      }
    } else throw new Error('settings.json "allowedHttpHookUrls" is not a list; snowy will not touch it');
    const changed = ch.added.length > 0 || ch.updated.length > 0 || ch.dups > 0 || allow.added;
    const summary = changed
      ? [
          `pipeline: Claude hooks in settings.json: ${ch.added.length} added, ${ch.updated.length} updated${ch.dups ? `, ${ch.dups} duplicates removed` : ''} (http -> 127.0.0.1:${port} for ${CLAUDE_HTTP_EVENTS.length} events; snowy-hook for ${CLAUDE_COMMAND_EVENTS.join(', ')})`,
          ...(allow.added ? [`pipeline: allowedHttpHookUrls += "${URL_PATTERN}"${allow.created ? ' (new key)' : ''}`] : []),
        ]
      : [];
    return { data, changed, summary, details: { part: 'claude-pipeline', port, hooks: ch, createdHooks, allow, what: `${ch.added.length} Claude hooks added, ${ch.updated.length} updated` } };
  };
}

function otherHttpUrls(data: any): string[] {
  const out: string[] = [];
  for (const groups of Object.values(data?.hooks ?? {})) {
    for (const g of Array.isArray(groups) ? groups : []) for (const h of Array.isArray(g?.hooks) ? g.hooks : []) if (h?.type === 'http' && typeof h.url === 'string' && !isSnowyClaude(h)) out.push(h.url);
  }
  return out;
}

registerUndo('claude-pipeline', {
  json: (input, rec) => {
    const data = clone(input);
    const d = rec.details;
    let n = 0;
    if (data.hooks && typeof data.hooks === 'object') {
      n = undoHandlers(data.hooks, d.hooks as HookChange, isSnowyClaude);
      if (d.createdHooks && Object.keys(data.hooks).length === 0) delete data.hooks;
    }
    if (d.allow?.added && Array.isArray(data.allowedHttpHookUrls)) {
      data.allowedHttpHookUrls = data.allowedHttpHookUrls.filter((u: string) => u !== URL_PATTERN);
      if (d.allow.created && data.allowedHttpHookUrls.length === 0) delete data.allowedHttpHookUrls;
    }
    return { data, note: `removed ${n} snowy hook entries${d.allow?.added ? ' and the allowedHttpHookUrls entry' : ''}` };
  },
});

function codexTransform(hookBin: string): Transform {
  return (input) => {
    const data = clone(input);
    if (data.hooks !== undefined && (typeof data.hooks !== 'object' || Array.isArray(data.hooks) || data.hooks === null)) throw new Error('hooks.json "hooks" is not an object; snowy will not touch it');
    const createdHooks = data.hooks === undefined;
    data.hooks ??= {};
    const ch = ensureHandlers(data.hooks, CODEX_EVENTS, (e) => codexHandler(e, hookBin), isSnowyCodex);
    const changed = ch.added.length > 0 || ch.updated.length > 0 || ch.dups > 0;
    const summary = changed ? [`pipeline: Codex hooks.json: ${ch.added.length} added, ${ch.updated.length} updated${ch.dups ? `, ${ch.dups} duplicates removed` : ''} (snowy-hook for ${CODEX_EVENTS.length} events)`] : [];
    return { data, changed, summary, details: { part: 'codex-pipeline', hooks: ch, createdHooks, what: `${ch.added.length} Codex hooks added, ${ch.updated.length} updated` } };
  };
}

registerUndo('codex-pipeline', {
  json: (input, rec) => {
    const data = clone(input);
    let n = 0;
    if (data.hooks && typeof data.hooks === 'object') {
      n = undoHandlers(data.hooks, rec.details.hooks as HookChange, isSnowyCodex);
      if (rec.details.createdHooks && Object.keys(data.hooks).length === 0) delete data.hooks;
    }
    return { data, note: `removed ${n} snowy hook entries` };
  },
});

// ---------- ~/.local/bin/snowy-hook ----------

registerUndo('hook-bin', { leaveNote: 'it was replaced since snowy installed it' });

function installClient(ctx: Slice4Ctx, built: Built, dryRun: boolean): number {
  const { paths, o } = ctx;
  const dest = paths.hookBinPath;
  const name = tilde(dest, paths);
  const cur = fileSha(dest);
  if (built.sha && cur === built.sha) {
    o.out(`pipeline: ${name} is up to date (${built.kind === 'c' ? 'C client' : 'sh fallback'})`);
    return 0;
  }
  const ours = activeRecords(readJournal(paths)).some((r) => r.target === dest && r.details?.part === 'hook-bin');
  let st: fs.Stats | null = null;
  try {
    st = fs.lstatSync(dest);
  } catch {
    /* absent */
  }
  if (st && !ours) {
    o.err(`snowy: refusing to replace ${name}: snowy did not put it there. Move it away and run \`snowy switch pipeline on\` again; nothing was changed.`);
    return 1;
  }
  o.out(`pipeline: ${dryRun ? 'would install' : 'install'} ${name} (${built.kind === 'c' ? `C client, ${built.sha ? 'built' : 'to be built'} with cc into ${tilde(built.file, paths)}` : `sh + curl fallback: ${built.note}`})`);
  if (dryRun) return 0;
  const id = newId(now(ctx));
  const b = saveBackup(paths, id, dest);
  const bytes = fs.readFileSync(built.file);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  atomicWrite(dest, bytes, { mode: 0o755, expectSha: b.sha });
  appendRecord(paths, { id, ts: now(ctx).toISOString(), op: 'edit', target: dest, backup: b.backup, sha_before: b.sha, sha_after: sha256(bytes), details: { feature: FEATURE, action: 'on', part: 'hook-bin', mode: b.mode ?? 0o755, kind: built.kind, what: `snowy-hook installed (${built.kind})` } });
  o.out(`pipeline: wrote ${name} (journal ${id})`);
  return 0;
}

// ---------- managed policy ----------

export type PolicyConflict = { key: string; problem: string };

/** What managed settings say about snowy's hooks. Read-only; snowy never works around them. */
export function managedConflicts(paths: Paths, port: number): PolicyConflict[] {
  let m: any;
  try {
    m = JSON.parse(fs.readFileSync(paths.managedSettings, 'utf8'));
  } catch {
    return [];
  }
  const out: PolicyConflict[] = [];
  if (m?.allowManagedHooksOnly === true) out.push({ key: 'allowManagedHooksOnly', problem: 'only managed hooks run; none of snowy\'s Claude hooks will fire' });
  if (m?.disableAllHooks === true) out.push({ key: 'disableAllHooks', problem: 'all hooks are disabled by managed settings' });
  const spc = m?.strictPluginOnlyCustomization;
  if (spc === true || (Array.isArray(spc) && spc.includes('hooks'))) out.push({ key: 'strictPluginOnlyCustomization', problem: 'hooks from user settings are blocked' });
  if (Array.isArray(m?.allowedHttpHookUrls) && !m.allowedHttpHookUrls.some((p: string) => typeof p === 'string' && wildcardMatch(p, `http://127.0.0.1:${port}/v1/hook/claude/PreToolUse`)))
    out.push({ key: 'allowedHttpHookUrls', problem: `the managed list does not allow http://127.0.0.1:${port}/…; Claude's http hooks will not run (lists merge, so snowy's own entry cannot widen it)` });
  if (Array.isArray(m?.httpHookAllowedEnvVars)) {
    const missing = HEADER_ENV.filter((v) => !m.httpHookAllowedEnvVars.includes(v));
    if (missing.length) out.push({ key: 'httpHookAllowedEnvVars', problem: `${missing.join(', ')} not allowed; terminal ids in http hook headers stay empty (events still arrive)` });
  }
  return out;
}

// ---------- the switch ----------

function pipelineOn(ctx: Slice4Ctx, dryRun: boolean): number {
  const { paths, o } = ctx;
  const cfg = readPipelineConfig(paths);
  if (cfg.error) {
    o.err(`snowy: ${cfg.error}; fix it first (it sets the daemon's port)`);
    return 1;
  }
  for (const c of managedConflicts(paths, cfg.port)) o.err(`warning: managed policy ${c.key}: ${c.problem}. snowy does not work around managed settings.`);
  // read every file first: an unreadable one stops the switch before anything is written
  readJson(paths.claudeSettings);
  const codex = codexHomes(paths).map((h) => ({ ...h, before: fs.existsSync(h.dir) ? readJson(h.hooks) : null }));

  const built = buildClient(paths, ctx.cc === undefined ? undefined : ctx.cc, undefined, { plan: dryRun });
  if (built.kind === 'sh') o.err(`warning: pipeline: using the sh + curl fallback client (${built.note}); hooks cost ~15 ms instead of ~3 ms`);
  const code = installClient(ctx, built, dryRun);
  if (code) return code;

  editSettings(ctx, FEATURE, claudeTransform(cfg.port, paths.hookBinPath, (s) => o.err(`warning: ${s}`)), dryRun);

  // the same entries in each Codex home: the work home ($CODEX_HOME) and ~/.codex-personal
  const changed: typeof codex = [];
  for (const h of codex) {
    if (!h.before) {
      o.out(`pipeline: ${tilde(h.dir, paths)} does not exist (${h.kind === 'work' ? 'Codex not set up' : 'no personal Codex home'}); ${h.kind === 'work' ? 'Codex' : 'its'} hooks skipped`);
      continue;
    }
    const rec = editSettings(ctx, FEATURE, codexTransform(paths.hookBinPath), dryRun, h.hooks);
    if (rec || (dryRun && codexTransform(paths.hookBinPath)(h.before.data).changed)) changed.push(h);
  }
  if (changed.length) {
    o.out('pipeline: Codex runs new hooks only after you trust them once: open Codex, run /hooks, review the snowy-hook entries and trust them.');
    for (const h of changed) if (h.kind === 'personal') o.out(`          Each Codex home trusts its own hooks: for ${tilde(h.dir, paths)}, run \`codexp\`, then /hooks there too.`);
    o.out('          (snowy never uses --dangerously-bypass-hook-trust; the command strings stay byte-stable, so this is a one-time step)');
  }
  return 0;
}

export async function pipelineSwitch(ctx: Slice4Ctx, on: boolean, dryRun: boolean): Promise<number> {
  if (on) return pipelineOn(ctx, dryRun);
  const code = switchOff(ctx, FEATURE, dryRun);
  if (!dryRun) await daemonStop(ctx.paths, ctx.o);
  else ctx.o.out('pipeline: would stop the daemon if it is running');
  return code;
}

export const applySlice4 = (ctx: Slice4Ctx, dryRun: boolean): number => pipelineOn(ctx, dryRun);
