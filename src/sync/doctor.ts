// `snowy doctor`, Slice 9 section ("source of truth"): for each target snowy generates from
// the repo, how many entries differ from what `snowy sync` would write (0 when synced), and
// which layer each entry comes from. Read-only; prints names, states and counts, never
// file contents.
import fs from 'node:fs';
import path from 'node:path';
import type { Paths } from '../core/paths.ts';
import { tilde } from '../core/paths.ts';
import { featureOn } from '../core/journal.ts';
import { readTextOrNull } from '../core/jsonfile.ts';
import { callHerdr } from '../prune/herdr.ts';
import type { HerdrRunner } from '../prune/herdr.ts';
import { checkRepo, driftCount, MARKETPLACE, PLUGIN_ID } from '../plugin/gen.ts';
import { claudeMarketplaceEntry, codexAgentStates, codexPluginBlock } from '../plugin/pieces.ts';
import { findBlock } from '../plugin/toml.ts';
import { contentSkills, hasSlice9Content } from './content.ts';
import { instructionsState, instructionTargets } from './instructions.ts';
import { planSpots } from './skills.ts';

export type Entry = { name: string; layer: string; state: string };
export type Target = { target: string; drift: number; note?: string; entries: Entry[] };
export type Slice9Status = { available: boolean; targets: Target[]; total: number; errors: string[]; herdr: { vendored: string | null; installed: string | null; skill: 'same' | 'differs' | 'unknown'; why?: string } };

/** The other pieces' blocks in an instructions file: their text lives in the code of the slice that owns them. */
const FEATURE_BLOCKS: Record<string, string> = { env: 'env-mask', attribution: 'pr-attribution', turns: 'turns' };

export function slice9Status(paths: Paths, opts: { herdr?: HerdrRunner | null } = {}): Slice9Status {
  const s: Slice9Status = { available: hasSlice9Content(paths.repoDir), targets: [], total: 0, errors: [], herdr: { vendored: null, installed: null, skill: 'unknown' } };
  if (!s.available) return s;
  const t = (p: string): string => tilde(p, paths);

  for (const tg of instructionTargets(paths)) {
    const agent = tg.agent;
    try {
      const st = instructionsState(tg.paths, agent, tg.work);
      if (!st.file) continue;
      const entries: Entry[] = st.layers.map((l) => ({ name: t(l.file), layer: l.layer, state: st.state === 'current' ? 'in the file' : 'not in the file yet' }));
      const text = readTextOrNull(st.file) ?? '';
      for (const m of text.matchAll(/^<!-- snowy:([a-z-]+):begin -->$/gm)) {
        if (m[1] !== 'instructions') entries.push({ name: `snowy:${m[1]} block`, layer: 'core', state: `owned by \`snowy switch ${FEATURE_BLOCKS[m[1]] ?? m[1]}\`` });
      }
      const drift = st.state === 'current' || st.state === 'none' ? 0 : 1;
      const note = { current: 'current', none: 'nothing generated', missing: 'not written yet', differs: 'out of date', edited: 'edited by hand (sync refuses it)', foreign: 'has text snowy did not write (sync replaces it, keeping a backup)', skipped: '' }[st.state];
      s.targets.push({ target: t(st.file), drift, note, entries });
    } catch (e: any) {
      s.errors.push(`${agent} instructions: ${e.message}`);
    }
  }

  try {
    const { skills, errors } = contentSkills(paths);
    s.errors.push(...errors);
    const spots = planSpots(paths, skills);
    const label = new Map(skills.map((k) => [k.name, k.label]));
    for (const root of ['agents', 'claude'] as const) {
      const mine = spots.filter((x) => x.root === root);
      if (!mine.length) continue;
      const words = { ok: 'linked', absent: 'missing', 'same-folder': 'a copy, same as the repo (sync links it)', 'other-folder': 'a copy that differs from the repo (sync needs --replace)', 'other-link': 'a link to somewhere else (sync needs --replace)', 'old-link': "snowy's link from before the repo moved its skills (sync re-links it)", file: 'a file (sync needs --replace)' };
      const entries = mine.map((x) => ({ name: x.skill, layer: label.get(x.skill)!, state: words[x.state] }));
      s.targets.push({ target: t(root === 'agents' ? paths.agentsSkills : paths.claudeSkills), drift: mine.filter((x) => x.state !== 'ok').length, entries });
    }
    const h = skills.find((k) => k.entry.vendoredFrom === 'herdr --skill');
    if (h) {
      s.herdr.vendored = h.entry.herdrVersion ?? null;
      const v = callHerdr(opts.herdr ?? null, ['--version']);
      const sk = callHerdr(opts.herdr ?? null, ['--skill']);
      if (v.ok) s.herdr.installed = v.out.trim().replace(/^herdr\s+/, '');
      if (sk.ok) s.herdr.skill = sk.out === fs.readFileSync(path.join(h.dir, 'SKILL.md'), 'utf8') ? 'same' : 'differs';
      else s.herdr.why = sk.why;
    }
  } catch (e: any) {
    s.errors.push(`skills: ${e.message}`);
  }

  // the generated pieces Slice 3 owns, compared only while their switch is on
  try {
    const d = checkRepo(paths.repoDir);
    s.targets.push({ target: "this repo's plugins/ and marketplace files", drift: driftCount(d), entries: [{ name: 'snowy plugin (both agents)', layer: 'core', state: driftCount(d) ? 'stale; run `snowy gen`' : 'generated' }] });
  } catch (e: any) {
    s.errors.push(`generated plugin files: ${e.message}`);
  }
  if (featureOn(paths, 'snowy-plugin-claude')) {
    let data: any = {};
    try {
      data = JSON.parse(readTextOrNull(paths.claudeSettings) ?? '{}');
    } catch {
      /* slice1 doctor reports it */
    }
    const m = JSON.stringify(data?.extraKnownMarketplaces?.[MARKETPLACE]) === JSON.stringify(claudeMarketplaceEntry(paths.repoDir));
    const e = data?.enabledPlugins?.[PLUGIN_ID] === true;
    s.targets.push({ target: `${t(paths.claudeSettings)} (plugin keys)`, drift: (m ? 0 : 1) + (e ? 0 : 1), entries: [{ name: `extraKnownMarketplaces["${MARKETPLACE}"], enabledPlugins["${PLUGIN_ID}"]`, layer: 'core', state: m && e ? 'current' : 'differs' }] });
  }
  if (featureOn(paths, 'snowy-plugin-codex')) {
    const b = codexPluginBlock(paths.repoDir);
    const f = findBlock(readTextOrNull(paths.codexConfig) ?? '', b);
    const ok = f.state === 'present' && f.text === b.text;
    s.targets.push({ target: `${t(paths.codexConfig)} (plugin block)`, drift: ok ? 0 : 1, entries: [{ name: `[marketplaces.${MARKETPLACE}], [plugins."${PLUGIN_ID}"]`, layer: 'core', state: ok ? 'current' : f.state === 'present' ? 'differs' : 'missing' }] });
  }
  if (featureOn(paths, 'snowy-agents-codex')) {
    try {
      const a = codexAgentStates({ paths });
      s.targets.push({ target: t(paths.codexAgentsDir), drift: a.files.filter((f) => f.state !== 'current').length + a.extra.length, entries: [...a.files.map((f) => ({ name: f.name, layer: 'core', state: f.state })), ...a.extra.map((n) => ({ name: n, layer: 'core', state: 'not generated any more' }))] });
    } catch (e: any) {
      s.errors.push(`Codex agents: ${e.message}`);
    }
  }
  s.total = s.targets.reduce((n, x) => n + x.drift, 0) + s.errors.length;
  return s;
}

export function formatSlice9(s: Slice9Status): string[] {
  const out = ['', 'Source of truth (Slice 9): drift between the repo and the live files'];
  if (!s.available) {
    out.push('  no snowy.lock in this repo; nothing is generated from the repo yet');
    return out;
  }
  for (const x of s.targets) {
    out.push(`  ${x.drift === 0 ? 'ok  ' : 'WARN'}  ${x.target}: drift ${x.drift}${x.note ? ` (${x.note})` : ''}`);
    for (const e of x.entries) out.push(`          ${e.name}  [${e.layer}]  ${e.state}`);
  }
  for (const e of s.errors) out.push(`  WARN  ${e}`);
  const h = s.herdr;
  if (h.vendored) {
    if (h.skill === 'unknown') out.push(`  info  herdr skill: vendored from herdr ${h.vendored}; not compared (${h.why})`);
    else out.push(`  ${h.skill === 'same' ? 'ok  ' : 'WARN'}  herdr skill: vendored from herdr ${h.vendored}, installed herdr ${h.installed ?? '?'}: ${h.skill === 'same' ? 'same as `herdr --skill`' : 'differs from `herdr --skill`; run `snowy vendor herdr`, then `snowy sync`'}`);
  }
  out.push(`  ${s.total === 0 ? 'ok  ' : 'WARN'}  total drift ${s.total}${s.total ? '; `snowy sync --dry-run` shows what sync would change' : ''}`);
  return out;
}
