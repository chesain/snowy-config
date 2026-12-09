// `snowy doctor`, Slice 10 section ("work overlay"): every entry of the overlay's keys in
// ~/.claude/settings.json with its layer (core, personal or overlay) and state, the overlay's
// other files (herdr colour rules, deny rules, instructions), org-synced duplicates, and a
// warning for each work-looking entry outside the overlay (by <overlay>/work-names.txt: no work
// names live in code), including published content/instructions. Read-only; never prints an
// env value.
import fs from 'node:fs';
import path from 'node:path';
import type { Paths } from '../core/paths.ts';
import { tilde } from '../core/paths.ts';
import { featureOn } from '../core/journal.ts';
import { readTextOrNull } from '../core/jsonfile.ts';
import { isSecret } from '../env/dotenv.ts';
import { loadDenyRules } from '../slice1/deny.ts';
import { parseOverlay as parseSidebarRules } from '../slice8/sidebar.ts';
import { ek, entryLabel, getEntry, KEYS, liveEntries, loadNames, loadOverlay, managedReason, managedSources, otherOwners, ownedEntries, same, workMatcher } from './overlay.ts';
import type { Entry, Key } from './overlay.ts';
import { proposals } from './capture.ts';
import { findDuplicates } from './duplicates.ts';
import type { Dupe } from './duplicates.ts';

export type OvEntry = { entry: string; layer: 'core' | 'personal' | 'overlay'; state: string; warn: boolean };
export type OverlayStatus = {
  dir: string;
  exists: boolean;
  names: number;
  files: { file: string; what: string }[];
  entries: OvEntry[];
  drift: number;
  workOutside: number;
  duplicates: Dupe[];
  proposals: { codex: string[]; mcp: string[] };
  content: string[];
  errors: string[];
  total: number;
};

export function overlayStatus(paths: Paths): OverlayStatus {
  const t = (f: string): string => tilde(f, paths);
  const pl = (n: number, w: string): string => `${n} ${w}${n === 1 ? '' : 's'}`;
  const s: OverlayStatus = { dir: t(paths.overlayDir), exists: fs.existsSync(paths.overlayDir), names: 0, files: [], entries: [], drift: 0, workOutside: 0, duplicates: [], proposals: { codex: [], mcp: [] }, content: [], errors: [], total: 0 };
  const names = loadNames(paths);
  s.names = names.length;
  const match = workMatcher(names) ?? (() => false);
  let data: any = {};
  try {
    data = JSON.parse(readTextOrNull(paths.claudeSettings) ?? '{}');
  } catch {
    s.errors.push(`${t(paths.claudeSettings)} is not valid JSON`);
  }
  let ov = null;
  try {
    ov = loadOverlay(paths);
  } catch (e: any) {
    s.errors.push(e.message);
  }
  const owned = new Map(ownedEntries(paths).map((e) => [ek(e), e]));
  const others = otherOwners(paths);
  const managed = managedSources(paths);
  const want = new Map((ov?.entries ?? []).map((e) => [ek(e), e]));
  const kept = new Set(ov?.kept ?? []);
  let deny: { core: Set<string>; overlay: Set<string> } = { core: new Set(), overlay: new Set() };
  try {
    const d = loadDenyRules(paths);
    deny = { core: new Set(d.sources[0]?.rules ?? []), overlay: new Set(d.sources[1]?.rules ?? []) };
  } catch {
    /* a repo without the deny list */
  }

  const push = (e: Entry, layer: OvEntry['layer'], state: string, warn = false): void => void s.entries.push({ entry: entryLabel(e), layer, state, warn });
  for (const e of liveEntries(data, [...KEYS, 'permissions.deny' as Key])) {
    const w = want.get(ek(e));
    const secret = e.key === 'env' && isSecret(e.id, String(e.value));
    const refused = w ? (managedReason(managed, w) ? 'managed policy controls it' : others.has(ek(e)) ? `\`snowy switch ${others.get(ek(e))}\` owns it` : null) : null;
    if (w && refused) {
      s.drift++;
      push(e, 'overlay', `in the overlay, but \`snowy sync\` refuses it: ${refused}`, true);
    } else if (w) {
      const mine = owned.get(ek(e));
      const ok = mine && same(mine.value, e.value) && same(w.value, e.value);
      if (!ok) s.drift++;
      push(e, 'overlay', ok ? 'snowy\'s' : same(w.value, e.value) ? 'taken over at the next `snowy sync`' : 'differs from the overlay (`snowy sync --dry-run` says what it would do)', !ok);
    } else if (e.key === 'env' && kept.has(e.id)) push(e, 'overlay', 'kept in place: its value looks like a secret, so it is never copied');
    else if (others.has(ek(e))) push(e, others.get(ek(e)) === 'org-duplicates' ? 'overlay' : 'core', `\`snowy switch ${others.get(ek(e))}\``);
    else if (e.key === 'permissions.deny' && (deny.core.has(e.id) || deny.overlay.has(e.id))) push(e, deny.core.has(e.id) ? 'core' : 'overlay', `\`snowy switch cred-deny\` (${deny.core.has(e.id) ? 'content/' : 'overlay'} permissions/deny-read.txt)`);
    else if (owned.has(ek(e))) {
      s.drift++;
      push(e, 'overlay', 'snowy\'s, but no longer in the overlay (`snowy sync` removes it)', true);
    } else {
      const work = e.id !== '$defaults' && (match(e.id) || (!secret && typeof e.value === 'string' && match(e.value)) || (e.key === 'extraKnownMarketplaces' && match(JSON.stringify(e.value))));
      const pinned = work && managedReason(managed, e);
      if (work && !pinned) s.workOutside++;
      push(e, 'personal', pinned ? 'looks like work, but managed policy sets it, so it stays as it is' : work ? 'looks like work (it names one of work-names.txt) but sits outside the overlay; `snowy overlay capture` moves it in' : e.id === '$defaults' ? 'Claude Code\'s built-in rules' : 'yours, not managed by snowy', !!work && !pinned);
    }
  }
  for (const w of want.values()) {
    if (getEntry(data, w).present) continue;
    s.drift++;
    s.entries.push({ entry: entryLabel(w), layer: 'overlay', state: managedReason(managed, w) ? 'refused: managed policy controls it' : 'missing; `snowy sync` adds it', warn: true });
  }

  const f = (rel: string): string => path.join(paths.overlayDir, rel);
  if (ov) s.files.push({ file: 'claude/settings.json', what: `${ov.entries.length} entr${ov.entries.length === 1 ? 'y' : 'ies'}${ov.kept.length ? `, ${ov.kept.length} kept in place by name` : ''}; owned by \`snowy sync\` (${featureOn(paths, 'work-overlay') ? 'in effect' : 'not synced yet'})` });
  if (names.length) s.files.push({ file: 'work-names.txt', what: `${pl(names.length, 'name')} for capture and this check` });
  const rules = readTextOrNull(f('herdr/sidebar-rules.toml'));
  if (rules !== null) {
    try {
      const r = parseSidebarRules(rules);
      const n = Object.values(r).reduce((a, x) => a + x.length, 0);
      s.files.push({ file: 'herdr/sidebar-rules.toml', what: `${pl(n, 'workspace colour rule')} for ${Object.keys(r).join(', ')}; used by \`snowy switch sidebar\` (${featureOn(paths, 'sidebar') ? 'on' : 'off'})` });
    } catch (e: any) {
      s.errors.push(`herdr/sidebar-rules.toml: ${e.message}`);
    }
  }
  if (deny.overlay.size) s.files.push({ file: 'permissions/deny-read.txt', what: `${pl(deny.overlay.size, 'deny rule')}; used by \`snowy switch cred-deny\`` });
  const instr = (() => {
    try {
      return fs.readdirSync(f('instructions')).filter((n) => n.endsWith('.md'));
    } catch {
      return [];
    }
  })();
  if (instr.length) s.files.push({ file: 'instructions/', what: `${instr.join(', ')}; the overlay part of \`snowy sync\`'s instructions block` });

  s.duplicates = findDuplicates(paths, data).dupes;
  if (names.length) {
    s.proposals = proposals(paths, match);
    for (const dir of [path.join(paths.repoDir, 'content', 'instructions'), path.join(paths.repoDir, 'content', 'instructions', 'personal')]) {
      let files: string[] = [];
      try {
        files = fs.readdirSync(dir).filter((n) => n.endsWith('.md'));
      } catch {
        continue;
      }
      for (const n of files) {
        const lines = (readTextOrNull(path.join(dir, n)) ?? '').split('\n').filter((l) => match(l)).length;
        if (lines) s.content.push(`${path.relative(paths.repoDir, path.join(dir, n))}: ${lines} line(s) name work; published content must not`);
      }
    }
  }
  s.total = s.drift + s.workOutside + s.content.length + s.errors.length + s.duplicates.filter((d) => !d.off && !d.required).length;
  return s;
}

export function formatOverlay(s: OverlayStatus): string[] {
  const out = ['', `Work overlay (Slice 10): ${s.dir}`];
  if (!s.exists) out.push('  info  no overlay folder; every work entry stays where it is, unowned');
  for (const x of s.files) out.push(`  ok    ${x.file}: ${x.what}`);
  if (s.exists && !s.names) out.push('  info  no work-names.txt, so neither `snowy overlay capture` nor the work-looking check can run');
  out.push(`  ${s.drift ? 'WARN' : 'ok  '}  ~/.claude/settings.json: overlay drift ${s.drift}`);
  for (const e of s.entries) out.push(`        ${e.warn ? '! ' : '  '}${e.entry}  [${e.layer}]  ${e.state}`);
  for (const d of s.duplicates) out.push(`  ${d.off || d.required ? 'ok  ' : 'WARN'}  org plugin installed twice: ${d.kept.join(', ')} and ${d.synced}: ${d.off ? 'the synced copy is off' : d.required ? 'the synced copy is required by your organization' : 'Claude Code loads the marketplace copy and reports the synced one as not loaded; `snowy switch org-duplicates on` turns it off'}`);
  if (s.proposals.codex.length) out.push(`  info  ~/.codex/config.toml: ${s.proposals.codex.length} work-looking table(s), not moved (no key there is the overlay's): ${s.proposals.codex.join(', ')}`);
  if (s.proposals.mcp.length) out.push(`  info  ~/.claude.json: ${s.proposals.mcp.length} work-looking MCP server(s), not moved (snowy owns no keys there): ${s.proposals.mcp.join(', ')}`);
  for (const c of s.content) out.push(`  WARN  ${c}`);
  for (const e of s.errors) out.push(`  WARN  ${e}`);
  const dup = s.duplicates.filter((d) => !d.off && !d.required).length;
  out.push(`  ${s.total ? 'WARN' : 'ok  '}  work overlay total ${s.total}: drift ${s.drift}, ${s.workOutside} work-looking entr${s.workOutside === 1 ? 'y' : 'ies'} outside the overlay, ${dup} org-synced duplicate${dup === 1 ? '' : 's'} still on`);
  return out;
}
