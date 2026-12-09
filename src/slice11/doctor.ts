// The Slice 11 part of `snowy doctor`: each Codex piece's state in each home (read-only).
import type { Paths } from '../core/paths.ts';
import { tilde } from '../core/paths.ts';
import { readJson, readTextOrNull } from '../core/jsonfile.ts';
import { featureOn } from '../core/journal.ts';
import { consumerState, daemonState, switchText } from '../daemon/control.ts';
import type { ConsumerState } from '../daemon/control.ts';
import { blockLines, findBlock, findConflicts } from '../slice3/toml.ts';
import type { CodexBlock } from '../slice3/toml.ts';
import { isSnowyCodex } from '../slice4/install.ts';
import { denyPaths, exists, homes, PERMS_CONFLICTS, permsBlock, rulesText, RULES_MARK, tuiBlockFor } from './content.ts';
import { CODEXP_MARK, codexpText, keptTrust, SLICE11_PIECES, staleItems, trustGone, untrustTables } from './pieces.ts';

type BlockState = 'on' | 'off' | 'outdated' | 'damaged' | 'conflict';
type FileState = 'current' | 'missing' | 'outdated' | 'not-ours';

export type HomeStatus = {
  kind: string;
  dir: string;
  present: boolean;
  perms: BlockState;
  deny: string[];
  ui: BlockState;
  /** gone: the entries in drop whose folder no longer exists */
  trust: { drop: string[]; keep: string[]; gone: string[] };
  stale: string[];
  rules: FileState;
  /** snowy's PreToolUse entry in this home's hooks.json (the .env guard needs it) */
  preToolHook: boolean;
};

export type Slice11Status = {
  journal: Record<string, boolean>;
  homes: HomeStatus[];
  envguard: ConsumerState & { live: any | null };
  codexp: FileState;
};

function blockState(text: string, b: CodexBlock, conflicts: string[][]): BlockState {
  const f = findBlock(text, b);
  if (f.state === 'broken') return 'damaged';
  if (findConflicts(text, conflicts, blockLines(text, b)).length) return 'conflict';
  if (f.state === 'absent') return 'off';
  return f.text === b.text ? 'on' : 'outdated';
}

function fileState(file: string, want: string, mark: string): FileState {
  const t = readTextOrNull(file);
  if (t === null) return 'missing';
  if (t === want) return 'current';
  return t.startsWith(mark) ? 'outdated' : 'not-ours';
}

function hasPreToolHook(file: string): boolean {
  try {
    const groups = readJson(file).data?.hooks?.PreToolUse;
    return Array.isArray(groups) && groups.some((g: any) => Array.isArray(g?.hooks) && g.hooks.some(isSnowyCodex));
  } catch {
    return false;
  }
}

export async function slice11Status(paths: Paths): Promise<Slice11Status> {
  const rules = rulesText(paths);
  const out: HomeStatus[] = homes(paths).map((h) => {
    const text = readTextOrNull(h.config) ?? '';
    const stale = staleItems(paths, h, text);
    return {
      kind: h.kind,
      dir: tilde(h.dir, paths),
      present: exists(h.dir),
      perms: blockState(text, permsBlock(paths, h.kind), PERMS_CONFLICTS),
      deny: denyPaths(paths, h.kind),
      ui: ((t) => blockState(text, t.block, t.keys.map((k) => ['tui', ...k.split('.')])))(tuiBlockFor(paths, text)),
      trust: { drop: untrustTables(paths, h, text).map((s) => tilde(s.path[1], paths)), keep: keptTrust(paths, h, text).map((p) => tilde(p, paths)), gone: untrustTables(paths, h, text).filter((s) => trustGone(paths, s.path[1])).map((s) => tilde(s.path[1], paths)) },
      stale: [...stale.keys.map((k) => k.label), ...stale.tables.map((s) => `hooks.state "${tilde(s.path[2], paths)}"`)],
      rules: fileState(h.rules, rules, RULES_MARK),
      preToolHook: hasPreToolHook(h.hooks),
    };
  });
  const st = await daemonState(paths);
  const eg = await consumerState(paths, 'envguard', st, '/v1/envguard');
  return {
    journal: Object.fromEntries(SLICE11_PIECES.map((p) => [p, featureOn(paths, p)])),
    homes: out,
    envguard: { ...eg.c, live: eg.live?.stats ?? null },
    codexp: fileState(paths.codexpPath, codexpText(paths), CODEXP_MARK),
  };
}

/** The status, or why it can't be read (a repo checkout without content/codex/). */
export async function slice11Doctor(paths: Paths): Promise<Slice11Status | { error: string }> {
  try {
    return await slice11Status(paths);
  } catch (e: any) {
    return { error: e.message };
  }
}

export function formatSlice11(r: Slice11Status | { error: string }, paths: Paths): string[] {
  const out = ['', 'Slice 11, Codex parity and the personal home:'];
  if ('error' in r) return [...out, `  not available: ${r.error}`];
  const s = r;
  const on = (p: string): string => (s.journal[p] ? 'on' : 'off');
  out.push(`  pieces (journal): ${SLICE11_PIECES.map((p) => `${p} ${on(p)}`).join(', ')}`);
  for (const h of s.homes) {
    if (!h.present) {
      out.push(`  ${h.kind} home ${h.dir}: not there`);
      continue;
    }
    out.push(`  ${h.kind} home ${h.dir}:`);
    out.push(`    permission profile: ${h.perms}${h.perms === 'on' ? ` (default_permissions = "snowy"; denies ${h.deny.join(', ')})` : ''}`);
    out.push(`    .env: rules/snowy.rules ${h.rules}${h.rules === 'current' ? ' (forbids `snowy env --reveal`)' : ''}; snowy PreToolUse hook ${h.preToolHook ? 'in hooks.json' : 'not in hooks.json (the .env guard does not run here)'}`);
    out.push(`    trust: ${h.trust.keep.length} trusted ${h.trust.keep.length === 1 ? 'entry stays' : 'entries stay'}${h.trust.drop.length ? `; to drop: ${h.trust.drop.map((p) => (h.trust.gone.includes(p) ? `${p} (folder gone)` : p)).join(', ')}` : ''}`);
    out.push(`    stale keys: ${h.stale.length ? h.stale.join(', ') : 'none'}`);
    out.push(`    status line and notifications: ${h.ui}`);
  }
  const e = s.envguard;
  const live = e.live ? `; checked ${e.live.checked}, denied ${e.live.denied}, reveal form ${e.live.reveal}` : '';
  out.push(`  envguard consumer: ${switchText(e.config)}, ${e.daemon !== 'running' ? `daemon ${e.daemon}` : e.enabled ? 'running' : 'not running'}${live}`);
  out.push(`  codexp: ${tilde(paths.codexpPath, paths)} ${s.codexp}${s.codexp === 'current' ? ` (CODEX_HOME=${tilde(paths.codexPersonalDir, paths)})` : ''}`);
  if (s.homes.some((h) => h.present && (h.perms === 'conflict' || h.ui === 'conflict'))) out.push(`  note: a "conflict" means the file sets those keys itself; snowy leaves them alone (see \`snowy switch <piece> on\`)`);
  return out;
}
