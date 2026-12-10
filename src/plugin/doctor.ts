// `snowy doctor`, Slice 3 section: is the snowy plugin known and enabled in each agent,
// are the generated Codex agents present and current, and do the plugin files in the
// repo match their sources in shared/. Read-only; prints states and counts, never file contents.
import fs from 'node:fs';
import path from 'node:path';
import type { Paths } from '../core/paths.ts';
import { readTextOrNull } from '../core/jsonfile.ts';
import { otherCodexHomes, tilde, withCodexHome } from '../core/paths.ts';
import { frontmatter } from '../prune/doctor.ts';
import { checkRepo, CLAUDE_PLUGIN_DIR, CODEX_PLUGIN_DIR, driftCount, MARKETPLACE, PLUGIN_ID, SKILLS } from './gen.ts';
import type { Drift } from './gen.ts';
import { claudeMarketplaceEntry, codexAgentStates, codexPluginBlock, CODEX_TABLES } from './pieces.ts';
import type { AgentFileState } from './pieces.ts';
import { blockLines, findBlock, findConflicts } from './toml.ts';

export type Slice3Status = {
  repo: { drift: Drift | null; error?: string; claudeSkills: number; claudeManual: number; codexSkills: number; codexExplicit: number };
  claude: { marketplace: 'ours' | 'other' | 'absent'; enabled: string; known: 'yes' | 'no' | 'unknown' };
  codex: { home: boolean; config: 'block' | 'outside-block' | 'absent' | 'stale-block' | 'no-file' };
  agents: { home: boolean; files: AgentFileState[]; extra: string[]; error?: string };
  /** the other Codex homes snowy covers (~/.codex-personal), each with its own codex and agents parts */
  others?: Array<{ dir: string } & Pick<Slice3Status, 'codex' | 'agents'>>;
};

function skillDirs(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir)
      .filter((n) => fs.existsSync(path.join(dir, n, 'SKILL.md')))
      .sort();
  } catch {
    return [];
  }
}

export function slice3Status(paths: Paths, settings: any): Slice3Status {
  const repo: Slice3Status['repo'] = { drift: null, claudeSkills: 0, claudeManual: 0, codexSkills: 0, codexExplicit: 0 };
  try {
    repo.drift = checkRepo(paths.repoDir);
  } catch (e: any) {
    repo.error = e.message;
  }
  const cs = path.join(paths.repoDir, CLAUDE_PLUGIN_DIR, 'skills');
  for (const n of skillDirs(cs)) {
    repo.claudeSkills++;
    if (frontmatter(readTextOrNull(path.join(cs, n, 'SKILL.md')) ?? '')['disable-model-invocation'] === 'true') repo.claudeManual++;
  }
  const xs = path.join(paths.repoDir, CODEX_PLUGIN_DIR, 'skills');
  for (const n of skillDirs(xs)) {
    repo.codexSkills++;
    if (/^\s*allow_implicit_invocation:\s*false\s*$/m.test(readTextOrNull(path.join(xs, n, 'agents', 'openai.yaml')) ?? '')) repo.codexExplicit++;
  }

  const km = settings?.extraKnownMarketplaces?.[MARKETPLACE];
  const marketplace = km === undefined ? 'absent' : JSON.stringify(km) === JSON.stringify(claudeMarketplaceEntry(paths.repoDir)) ? 'ours' : 'other';
  const ev = settings?.enabledPlugins?.[PLUGIN_ID];
  let known: Slice3Status['claude']['known'] = 'unknown';
  const kmText = readTextOrNull(paths.knownMarketplaces);
  if (kmText !== null) {
    try {
      known = Object.hasOwn(JSON.parse(kmText) ?? {}, MARKETPLACE) ? 'yes' : 'no';
    } catch {
      /* unknown */
    }
  }

  const others = otherCodexHomes(paths).map((dir) => ({ dir, ...codexStatus(withCodexHome(paths, dir)) }));
  return { repo, claude: { marketplace, enabled: ev === undefined ? 'absent' : JSON.stringify(ev), known }, ...codexStatus(paths), others };
}

/** The Codex part of the status for one Codex home. */
function codexStatus(paths: Paths): Pick<Slice3Status, 'codex' | 'agents'> {
  const codexHome = fs.existsSync(paths.codexDir);
  let config: Slice3Status['codex']['config'] = 'no-file';
  const toml = readTextOrNull(paths.codexConfig);
  if (toml !== null) {
    const b = codexPluginBlock(paths.repoDir);
    const f = findBlock(toml, b);
    if (f.state === 'present') config = f.text === b.text ? 'block' : 'stale-block';
    else config = findConflicts(toml, CODEX_TABLES, blockLines(toml, b)).length ? 'outside-block' : 'absent';
  }

  const agents: Slice3Status['agents'] = { home: codexHome, files: [], extra: [] };
  try {
    Object.assign(agents, codexAgentStates({ paths }));
  } catch (e: any) {
    agents.error = e.message;
  }
  return { codex: { home: codexHome, config }, agents };
}

export function formatSlice3(r: Slice3Status, paths: Paths): string[] {
  const t = (p: string): string => tilde(p, paths);
  const ok = (b: boolean): string => (b ? 'ok  ' : 'WARN');
  const out: string[] = ['8. Workflow commands (slice3)'];
  const R = r.repo;
  if (R.error) out.push(`   WARN  generated plugin files: ${R.error}`);
  else if (R.drift) {
    const n = driftCount(R.drift);
    const parts = [R.drift.missing.length && `${R.drift.missing.length} missing`, R.drift.changed.length && `${R.drift.changed.length} changed`, R.drift.extra.length && `${R.drift.extra.length} extra`].filter(Boolean);
    out.push(`   ${ok(n === 0)}  generated plugin files in ${t(paths.repoDir)}: ${n === 0 ? 'match their sources' : `${parts.join(', ')}; run \`snowy gen\``}`);
  }
  out.push(`   ${ok(R.claudeSkills === SKILLS.length && R.claudeManual === SKILLS.length)}  Claude plugin skills: ${R.claudeSkills} (${R.claudeManual} run only when typed)`);
  out.push(`   ${ok(R.codexSkills === SKILLS.length && R.codexExplicit === SKILLS.length)}  Codex plugin skills: ${R.codexSkills} (${R.codexExplicit} with implicit invocation off)`);
  const c = r.claude;
  out.push(`   ${ok(c.marketplace === 'ours')}  Claude extraKnownMarketplaces["${MARKETPLACE}"]: ${c.marketplace === 'ours' ? `this repo (${t(paths.repoDir)})` : c.marketplace === 'other' ? 'points somewhere else' : 'absent'}`);
  out.push(`   ${ok(c.enabled === 'true')}  Claude enabledPlugins["${PLUGIN_ID}"]: ${c.enabled}`);
  out.push(`   info  Claude has fetched the marketplace (${t(paths.knownMarketplaces)}): ${c.known}`);
  out.push(...formatCodex(r, paths));
  for (const h of r.others ?? []) out.push(...formatCodex(h, withCodexHome(paths, h.dir)));
  return out;
}

function formatCodex(r: Pick<Slice3Status, 'codex' | 'agents'>, paths: Paths): string[] {
  const t = (p: string): string => tilde(p, paths);
  const ok = (b: boolean): string => (b ? 'ok  ' : 'WARN');
  const out: string[] = [];
  const x = r.codex;
  if (!x.home) out.push(`   info  ${t(paths.codexDir)} does not exist; Codex pieces are skipped`);
  else {
    const words = { block: "snowy's block, current", 'stale-block': "snowy's block, out of date (run `snowy switch snowy-plugin-codex on`)", 'outside-block': 'configured outside snowy\'s block', absent: 'not configured', 'no-file': 'no config.toml' } as const;
    out.push(`   ${ok(x.config === 'block' || x.config === 'outside-block')}  Codex marketplace ${MARKETPLACE} and ${PLUGIN_ID} in ${t(paths.codexConfig)}: ${words[x.config]}`);
    const A = r.agents;
    if (A.error) out.push(`   WARN  Codex agents: ${A.error}`);
    for (const f of A.files) out.push(`   ${ok(f.state === 'current')}  ${t(f.file)}: ${f.state}`);
    for (const n of A.extra) out.push(`   WARN  ${t(path.join(paths.codexAgentsDir, n))}: not generated any more`);
  }
  return out;
}
