// `snowy doctor`: read-only checks. Prints numbers, hook basenames, paths and sizes,
// never file contents, prompts or env values.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import type { Paths } from '../core/paths.ts';
import { tilde } from '../core/paths.ts';
import { readJson, roundTrips } from '../core/jsonfile.ts';
import { activeRecords, readJournal } from '../core/journal.ts';
import { percentile } from '../core/stats.ts';
import { CHAINS, hookBasename, hookTable } from './hooks.ts';
import type { Chain, EventRow } from './hooks.ts';
import { currentRules, loadDenyRules } from './deny.ts';
import { diskUsage, fixedLeftovers, human, npxCcdeckDirs } from './ccdeck.ts';
import { envMaskStatus } from './envmask.ts';
import type { EnvMaskStatus } from './envmask.ts';
import { formatSlice2, slice2Status } from '../prune/doctor.ts';
import type { Slice2Status } from '../prune/doctor.ts';
import type { HerdrRunner } from '../prune/herdr.ts';
import { formatSlice3, slice3Status } from '../plugin/doctor.ts';
import type { Slice3Status } from '../plugin/doctor.ts';
import { formatReviewTools, reviewToolsStatus } from '../review/doctor.ts';
import type { ReviewToolsStatus } from '../review/doctor.ts';
import type { ScanTools } from '../scan/tools.ts';

export type CostRow = { event: string; hook: string; count: number; median: number | null; p90: number | null; errors: number; cancelled: number };

export type DoctorReport = {
  home: string;
  settings: { path: string; exists: boolean; valid: boolean; roundTrips: boolean | null; error?: string };
  hooks: { rows: EventRow[]; totals: Record<Chain, number>; legacy: number };
  deny: { expected: number; present: number; missing: string[]; addedBySnowy: number; error?: string };
  leftovers: { path: string; exists: boolean; bytes: number; size: string }[];
  managed: { path: string; exists: boolean; readable: boolean; allowManagedHooksOnly: boolean | null; allowManagedPermissionRulesOnly: boolean | null; denyCount: number | null };
  hookCost: { days: number; files: number; records: number; rows: CostRow[] };
  envMask: EnvMaskStatus;
  slice2: Slice2Status;
  slice3: Slice3Status;
  reviewTools: ReviewToolsStatus;
  journal: { records: number; active: number };
};

function median(s: number[]): number | null {
  if (!s.length) return null;
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
}

export function listJsonl(dir: string, cutoffMs: number): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    let ents: fs.Dirent[];
    try {
      ents = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && e.name.endsWith('.jsonl')) {
        try {
          if (fs.statSync(p).mtimeMs >= cutoffMs) out.push(p);
        } catch {
          /* vanished */
        }
      }
    }
  };
  walk(dir);
  return out.sort();
}

const HOOK_ATTACHMENTS = new Set(['hook_success', 'hook_non_blocking_error', 'hook_blocking_error', 'hook_error_during_execution', 'hook_cancelled']);
const HOOK_ERRORS = new Set(['hook_non_blocking_error', 'hook_blocking_error', 'hook_error_during_execution']);
const SAFE_EVENT = /^[A-Za-z]{1,40}$/;

/**
 * Hook cost from Claude transcripts. Reads only: attachment records whose
 * attachment.type starts with "hook" (hookEvent, command, durationMs), and
 * system/stop_hook_summary records (hookInfos[].command, durationMs, failed indexes).
 */
export async function hookCost(projectsDir: string, days: number, now: Date): Promise<DoctorReport['hookCost']> {
  const cutoff = now.getTime() - days * 86_400_000;
  const files = listJsonl(projectsDir, cutoff);
  type Acc = { d: number[]; count: number; errors: number; cancelled: number };
  const acc = new Map<string, Acc>();
  const bump = (event: string, cmd: unknown): Acc => {
    // hookBasename gives the chain name for known chains, else the script's basename
    const key = `${event}\u0000${hookBasename(typeof cmd === 'string' ? cmd : '')}`;
    let a = acc.get(key);
    if (!a) acc.set(key, (a = { d: [], count: 0, errors: 0, cancelled: 0 }));
    a.count++;
    return a;
  };
  let records = 0;
  for (const f of files) {
    const rl = readline.createInterface({ input: fs.createReadStream(f, { encoding: 'utf8' }), crlfDelay: Infinity });
    for await (const line of rl) {
      if (!line.includes('hook_')) continue;
      let d: any;
      try {
        d = JSON.parse(line);
      } catch {
        continue;
      }
      const ts = Date.parse(d?.timestamp ?? '');
      if (!Number.isFinite(ts) || ts < cutoff || ts > now.getTime()) continue;
      if (d.type === 'attachment') {
        const a = d.attachment ?? {};
        if (typeof a.type !== 'string' || !a.type.startsWith('hook') || !HOOK_ATTACHMENTS.has(a.type)) continue;
        records++;
        const ev = typeof a.hookEvent === 'string' && SAFE_EVENT.test(a.hookEvent) ? a.hookEvent : '<other>';
        const r = bump(ev, a.command);
        if (typeof a.durationMs === 'number') r.d.push(a.durationMs);
        if (HOOK_ERRORS.has(a.type)) r.errors++;
        if (a.type === 'hook_cancelled') r.cancelled++;
      } else if (d.type === 'system' && d.subtype === 'stop_hook_summary') {
        records++;
        const failed = new Set(Array.isArray(d.failedHookErrorIndexes) ? d.failedHookErrorIndexes : []);
        (Array.isArray(d.hookInfos) ? d.hookInfos : []).forEach((hi: any, i: number) => {
          const r = bump('Stop (summary)', hi?.command);
          if (typeof hi?.durationMs === 'number') r.d.push(hi.durationMs);
          if (failed.has(i)) r.errors++;
        });
      }
    }
  }
  const rows: CostRow[] = [...acc.entries()].map(([k, a]) => {
    const [event, hook] = k.split('\u0000');
    const s = [...a.d].sort((x, y) => x - y);
    return { event, hook, count: a.count, median: median(s), p90: percentile(s, 0.9), errors: a.errors, cancelled: a.cancelled };
  });
  rows.sort((x, y) => x.event.localeCompare(y.event) || y.count - x.count || x.hook.localeCompare(y.hook));
  return { days, files: files.length, records, rows };
}

function managedFlags(p: string): DoctorReport['managed'] {
  const r: DoctorReport['managed'] = { path: p, exists: false, readable: false, allowManagedHooksOnly: null, allowManagedPermissionRulesOnly: null, denyCount: null };
  if (!fs.existsSync(p)) return r;
  r.exists = true;
  try {
    const d = JSON.parse(fs.readFileSync(p, 'utf8'));
    r.readable = true;
    r.allowManagedHooksOnly = d?.allowManagedHooksOnly === true;
    r.allowManagedPermissionRulesOnly = d?.allowManagedPermissionRulesOnly === true;
    r.denyCount = Array.isArray(d?.permissions?.deny) ? d.permissions.deny.length : 0;
  } catch {
    /* unreadable or not JSON: report as such */
  }
  return r;
}

export async function runDoctor(paths: Paths, opts: { days: number; now: Date; envPath?: string; herdr?: HerdrRunner | null; reviewTools?: ScanTools | null }): Promise<DoctorReport> {
  const settingsInfo: DoctorReport['settings'] = { path: paths.claudeSettings, exists: false, valid: false, roundTrips: null };
  let data: any = {};
  try {
    const doc = readJson(paths.claudeSettings);
    settingsInfo.exists = doc.exists;
    settingsInfo.valid = true;
    settingsInfo.roundTrips = doc.exists ? roundTrips(doc) : null;
    data = doc.data;
  } catch (e: any) {
    settingsInfo.exists = true;
    settingsInfo.error = e.message;
  }
  const rows = hookTable(data);
  const totals = { ccdeck: 0, 'cc-status': 0, herdr: 0, other: 0 } as Record<Chain, number>;
  for (const r of rows) for (const c of CHAINS) totals[c] += r.counts[c];

  const records = (() => {
    try {
      return readJournal(paths);
    } catch {
      return [];
    }
  })();
  const active = activeRecords(records);
  const addedBySnowy = new Set(active.filter((r) => r.details?.feature === 'cred-deny').flatMap((r) => r.details.added ?? []));
  const deny: DoctorReport['deny'] = { expected: 0, present: 0, missing: [], addedBySnowy: 0 };
  try {
    const { rules } = loadDenyRules(paths);
    const have = new Set(currentRules(data, 'deny'));
    deny.expected = rules.length;
    deny.present = rules.filter((r) => have.has(r)).length;
    deny.missing = rules.filter((r) => !have.has(r));
    deny.addedBySnowy = rules.filter((r) => addedBySnowy.has(r) && have.has(r)).length;
  } catch (e: any) {
    deny.error = e.message;
  }

  const leftovers = [...fixedLeftovers(paths), ...npxCcdeckDirs(paths)].map((p) => {
    const exists = fs.existsSync(p);
    const bytes = exists ? diskUsage(p) : 0;
    return { path: p, exists, bytes, size: exists ? human(bytes) : '-' };
  });

  return {
    home: paths.home,
    settings: settingsInfo,
    hooks: { rows, totals, legacy: totals.ccdeck + totals['cc-status'] },
    deny,
    leftovers,
    managed: managedFlags(paths.managedSettings),
    hookCost: await hookCost(paths.claudeProjects, opts.days, opts.now),
    envMask: envMaskStatus(paths, data, opts.envPath),
    slice2: slice2Status(paths, data, opts.herdr ?? null),
    slice3: slice3Status(paths, data),
    reviewTools: await reviewToolsStatus(opts.reviewTools ?? null, paths.cacheDir, opts.now),
    journal: { records: records.length, active: active.length },
  };
}

function table(head: string[], rows: (string | number)[][]): string[] {
  const all = [head, ...rows.map((r) => r.map(String))];
  const w = head.map((_, i) => Math.max(...all.map((r) => r[i].length)));
  return all.map((r, k) => r.map((c, i) => (k > 0 && i > 0 && /^[\d.,]+[A-Z]?$|^-$/.test(c) ? c.padStart(w[i]) : c.padEnd(w[i]))).join('  ').trimEnd());
}

export function formatDoctor(r: DoctorReport, paths: Paths): string[] {
  const t = (p: string): string => tilde(p, paths);
  const out: string[] = [];
  const ok = (b: boolean): string => (b ? 'ok  ' : 'WARN');
  out.push(`snowy doctor (home ${r.home === paths.realHome ? '~' : r.home})`, '');

  out.push(`1. Hooks in ${t(r.settings.path)}`);
  if (r.settings.error) out.push(`   WARN  ${r.settings.error}`);
  else if (!r.settings.exists) out.push('   (file does not exist)');
  else {
    out.push(...table(['   event', 'ccdeck', 'cc-status', 'herdr', 'other', 'other hooks'], r.hooks.rows.map((x) => ['   ' + x.event, x.counts.ccdeck, x.counts['cc-status'], x.counts.herdr, x.counts.other, x.other.join(', ') || '-'])));
    out.push(`   ${ok(r.hooks.legacy === 0)}  legacy entries (ccdeck + cc-status): ${r.hooks.legacy}  [ccdeck ${r.hooks.totals.ccdeck}, cc-status ${r.hooks.totals['cc-status']}, herdr ${r.hooks.totals.herdr}, other ${r.hooks.totals.other}]`);
    if (r.settings.roundTrips === false) out.push('   WARN  settings.json is not in standard JSON layout; a snowy edit would also normalize its formatting (the backup keeps the original bytes)');
  }
  out.push('');

  out.push('2. Credential-store deny rules (permissions.deny)');
  if (r.deny.error) out.push(`   WARN  ${r.deny.error}`);
  else {
    if (r.deny.addedBySnowy === 0) out.push(`   info  off, as in Claude's defaults (opt-in: \`snowy switch cred-deny on\`)${r.deny.present ? `; you have ${r.deny.present} of its ${r.deny.expected} rules yourself` : ''}`);
    else {
      out.push(`   ${ok(r.deny.missing.length === 0)}  ${r.deny.present} of ${r.deny.expected} present (${r.deny.addedBySnowy} added by snowy)`);
      for (const m of r.deny.missing) out.push(`         missing: ${m}`);
    }
  }
  out.push('');

  out.push('3. ccdeck leftovers');
  const present = r.leftovers.filter((l) => l.exists);
  out.push(...table(['   path', 'size'], r.leftovers.map((l) => ['   ' + t(l.path), l.exists ? l.size : 'absent'])));
  out.push(`   ${ok(present.length === 0)}  ${present.length} present, ${human(present.reduce((n, l) => n + l.bytes, 0))} in all`);
  out.push('');

  out.push(`4. Managed policy (${r.managed.path})`);
  if (!r.managed.exists) out.push('   ok    not present: user hooks and permission rules are allowed');
  else if (!r.managed.readable) out.push('   WARN  present but not readable as JSON');
  else {
    out.push(`   ${ok(!r.managed.allowManagedHooksOnly)}  allowManagedHooksOnly: ${r.managed.allowManagedHooksOnly}`);
    out.push(`   ${ok(!r.managed.allowManagedPermissionRulesOnly)}  allowManagedPermissionRulesOnly: ${r.managed.allowManagedPermissionRulesOnly}`);
    out.push(`   info  managed permissions.deny rules: ${r.managed.denyCount}`);
  }
  out.push('');

  const hc = r.hookCost;
  out.push(`5. Hook cost from Claude transcripts, last ${hc.days} days (${hc.files} files, ${hc.records} hook records)`);
  if (!hc.rows.length) out.push('   (no hook records)');
  else {
    const ms = (v: number | null): string => (v === null ? '-' : String(v));
    out.push(...table(['   event', 'hook', 'runs', 'median ms', 'p90 ms', 'errors', 'cancelled'], hc.rows.map((x) => ['   ' + x.event, x.hook, x.count, ms(x.median), ms(x.p90), x.errors, x.cancelled])));
  }
  out.push('');

  const em = r.envMask;
  out.push('6. .env masking (env-mask)');
  if (em.error) out.push(`   WARN  ${em.error}`);
  else if (em.deny.present === 0 && em.ask.present === 0) out.push("   info  .env rules off, as in Claude's defaults (opt-in: `snowy switch env-mask on`); `snowy env` still masks values");
  else {
    out.push(`   ${ok(em.deny.present === em.deny.expected)}  .env deny rules: ${em.deny.present} of ${em.deny.expected} present`);
    out.push(`   ${ok(em.ask.present === em.ask.expected)}  ask rules for \`snowy env --reveal\`: ${em.ask.present} of ${em.ask.expected} present`);
  }
  const linkText = em.link.state === 'ours' ? 'links to snowy' : em.link.state === 'absent' ? 'absent' : `taken by ${em.link.what}`;
  out.push(`   ${ok(em.link.state === 'ours')}  ${t(paths.linkPath)}: ${linkText}`);
  out.push(`   ${ok(em.linkDirOnPath)}  ${t(path.dirname(paths.linkPath))} on PATH: ${em.linkDirOnPath ? 'yes' : em.linkDirInZshrc ? 'no (~/.zshrc adds it; open a new terminal)' : 'no (`snowy switch shell-path on` adds it for zsh)'}`);
  out.push('');
  out.push(...formatSlice2(r.slice2, paths));
  out.push('');
  out.push(...formatSlice3(r.slice3, paths));
  out.push(...formatReviewTools(r.reviewTools));
  out.push('');
  out.push(`journal: ${r.journal.records} records, ${r.journal.active} changes in effect (${t(paths.journalFile)})`);
  return out;
}
