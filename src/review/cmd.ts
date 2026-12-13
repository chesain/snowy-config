// `snowy scan deps|secrets|sast|hygiene` and `snowy review cross|gate|waive|waivers`.
// Scans and `review cross` print a JSON array of findings with --json (a table
// otherwise) and exit 0 even when they find something; 1 means an error. `review gate`
// exits 0 on pass and 1 when blocked (or when its input can't be read: it fails
// closed). Notes about what ran go to stderr, so --json stdout stays parseable.
import fs from 'node:fs';
import path from 'node:path';
import type { Output } from '../core/redact.ts';
import { usage } from '../core/redact.ts';
import type { Paths } from '../core/paths.ts';
import type { Finding } from './finding.ts';
import { formatFindings, invalidFinding, sortFindings, withDefaults } from './finding.ts';
import type { Base } from './git.ts';
import { changedLineMap, changes, repoRoot, resolveBase } from './git.ts';
import { DEFAULT_MAX_LINES, detectDriver, reviewCross } from './cross.ts';
import { formatGate, runGate } from './gate.ts';
import { ID_RE, addWaiver, isActive, readWaivers, waiversFile } from './waivers.ts';
import { scanDeps } from '../scan/deps.ts';
import type { ScanResult } from '../scan/deps.ts';
import { scanSecrets } from '../scan/secrets.ts';
import { scanHygiene } from '../scan/hygiene.ts';
import { scanSast } from '../scan/sast.ts';
import type { ScanTools } from '../scan/tools.ts';
import type { CodexRunner } from '../plugin/route.ts';
import { findTurn, turnTarget } from './turn.ts';

export type ReviewCtx = {
  paths: Paths;
  env: NodeJS.ProcessEnv;
  cwd: string;
  now: Date;
  tools: ScanTools;
  /** --days when given */ days?: number;
  /** runs `codex debug models` to resolve the reviewer's model; null = never (the last-known slug stands in) */
  codex?: CodexRunner | null;
};

function onlyFlags(o: Output, flags: Set<string>, ok: string[], what: string): boolean {
  for (const f of flags) {
    if (!ok.includes(f)) {
      usage(o, `${f} is not valid for \`snowy ${what}\``);
      return false;
    }
  }
  return true;
}

function notes(o: Output, base: Base, list: string[]): void {
  o.err(`note: base ${base.ref} (${base.commit.slice(0, 7)})${base.how === '--base' ? '' : `, ${base.how}`}`);
  for (const n of list) o.err(`note: ${n}`);
}

function print(o: Output, findings: Finding[], json: boolean): void {
  if (json) o.out(JSON.stringify(sortFindings(findings), null, 2));
  else for (const l of formatFindings(findings)) o.out(l);
}

/** Findings from a file: a JSON array, or an object with a "findings" array. */
function readFindings(file: string, cwd: string): Finding[] {
  const p = path.resolve(cwd, file);
  let j: any;
  try {
    j = JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (e: any) {
    throw new Error(`--findings ${file}: ${e?.code === 'ENOENT' ? 'no such file' : `not valid JSON (${e?.message ?? e})`}`);
  }
  const list = Array.isArray(j) ? j : Array.isArray(j?.findings) ? j.findings : null;
  if (!list) throw new Error(`--findings ${file}: expected a JSON array of findings or an object with a "findings" array`);
  return list.map((raw: any, i: number) => {
    const f = withDefaults(raw);
    const bad = invalidFinding(f);
    if (bad) throw new Error(`--findings ${file}: finding ${i + 1}${typeof f?.id === 'string' ? ` (${f.id})` : ''}: ${bad}`);
    return f as Finding;
  });
}

async function deterministic(c: ReviewCtx, o: Output, root: string, base: Base, offlineDeps: boolean): Promise<ScanResult> {
  const list = changes(root, base);
  const parts = [
    await scanDeps({ root, base, tools: c.tools, cacheDir: c.paths.cacheDir, now: c.now, offline: offlineDeps }),
    await scanSecrets({ root, base, tools: c.tools, secrets: o.secrets, list }),
    await scanSast({ root, base, tools: c.tools, cacheDir: c.paths.cacheDir, list }),
    await scanHygiene({ root, base, list }),
  ];
  return { findings: parts.flatMap((p) => p.findings), notes: parts.flatMap((p) => p.notes) };
}

export async function scanMain(o: Output, args: string[], flags: Set<string>, values: Map<string, string>, c: ReviewCtx): Promise<number> {
  const [sub, ...rest] = args;
  if (!['deps', 'secrets', 'sast', 'hygiene'].includes(sub) || rest.length) return usage(o, 'usage: snowy scan deps|secrets|sast|hygiene [--json] [--base <ref>] (deps and sast also take --offline)');
  if (!onlyFlags(o, flags, sub === 'deps' || sub === 'sast' ? ['--json', '--base', '--offline'] : ['--json', '--base'], `scan ${sub}`)) return 2;
  const root = repoRoot(c.cwd);
  const base = resolveBase(root, values.get('--base'));
  const r =
    sub === 'deps'
      ? await scanDeps({ root, base, tools: c.tools, cacheDir: c.paths.cacheDir, now: c.now, offline: flags.has('--offline') })
      : sub === 'secrets'
        ? await scanSecrets({ root, base, tools: c.tools, secrets: o.secrets })
        : sub === 'sast'
          ? await scanSast({ root, base, tools: c.tools, cacheDir: c.paths.cacheDir, offline: flags.has('--offline') })
          : await scanHygiene({ root, base });
  print(o, r.findings, flags.has('--json'));
  notes(o, base, r.notes);
  return 0;
}

export async function reviewMain(o: Output, args: string[], flags: Set<string>, values: Map<string, string>, c: ReviewCtx): Promise<number> {
  const [sub, ...rest] = args;
  const json = flags.has('--json');
  switch (sub) {
    case 'cross': {
      if (rest.length) return usage(o, 'usage: snowy review cross [--json] [--base <ref> | --turn <session>:<n>] [--driver claude|codex] [--max-lines N] [--findings <file>] [--yes]');
      if (!onlyFlags(o, flags, ['--json', '--base', '--turn', '--driver', '--max-lines', '--findings', '--yes'], 'review cross')) return 2;
      if (flags.has('--turn') && flags.has('--base')) return usage(o, '--turn and --base do not go together: a turn is reviewed against its own start snapshot');
      const d = values.get('--driver');
      if (d !== undefined && d !== 'claude' && d !== 'codex') return usage(o, '--driver must be claude or codex');
      const ml = values.get('--max-lines');
      const maxLines = ml === undefined ? DEFAULT_MAX_LINES : Number(ml);
      if (!Number.isInteger(maxLines) || maxLines < 1) return usage(o, '--max-lines needs a whole number of lines (1 or more)');
      const ctxNotes: string[] = [];
      let turn: ReturnType<typeof turnTarget> | null = null;
      if (values.has('--turn')) {
        try {
          turn = turnTarget(findTurn(c.paths, values.get('--turn')!));
        } catch (e: any) {
          if (e?.usage) return usage(o, e.message);
          throw e;
        }
      }
      const root = turn ? turn.dir : repoRoot(c.cwd);
      const base = turn ? turn.base : resolveBase(root, values.get('--base'));
      let context: Finding[];
      if (values.has('--findings')) context = readFindings(values.get('--findings')!, c.cwd);
      else if (turn) {
        context = [];
        ctxNotes.push("context: no scanner results (the scanners read the working tree, not a turn's snapshots; pass --findings to add some)");
      } else {
        const det = await deterministic(c, o, root, base, true);
        context = det.findings;
        ctxNotes.push(`context: stages 1, 2 and 4 run here (dependencies from the cache only): ${det.findings.length} findings`);
      }
      try {
        const r = await reviewCross({ root, base, tools: c.tools, driver: detectDriver(d, c.env), maxLines, yes: flags.has('--yes'), context, codex: c.codex ?? null, ...(turn ? { turn: turn.target } : {}) });
        print(o, r.findings, json);
        notes(o, base, [...ctxNotes, ...r.notes]);
        return 0;
      } catch (e: any) {
        if (e?.refusal) {
          o.err(`snowy: ${e.message}`);
          return 1;
        }
        throw e;
      }
    }
    case 'gate': {
      if (rest.length) return usage(o, 'usage: snowy review gate [--json] [--findings <file>] [--base <ref>]');
      if (!onlyFlags(o, flags, ['--json', '--findings', '--base'], 'review gate')) return 2;
      const root = repoRoot(c.cwd);
      const base = resolveBase(root, values.get('--base'));
      let findings: Finding[];
      const extra: string[] = [];
      if (values.has('--findings')) findings = readFindings(values.get('--findings')!, c.cwd);
      else {
        const det = await deterministic(c, o, root, base, false);
        findings = det.findings;
        extra.push('no --findings: gating the deterministic scans (deps, secrets, sast, hygiene) run now', ...det.notes);
      }
      const r = runGate(findings, changedLineMap(changes(root, base)), readWaivers(root), c.now, root);
      if (json) {
        o.out(
          JSON.stringify(
            {
              result: r.blocked ? 'blocked' : 'pass',
              base: { ref: base.ref, commit: base.commit },
              blocking: r.verdicts.filter((v) => v.blocks).map((v) => ({ ...v.finding, why: v.why })),
              notBlocking: r.verdicts.filter((v) => !v.blocks).map((v) => ({ id: v.finding.id, stage: v.finding.stage, severity: v.finding.severity, title: v.finding.title, file: v.finding.file, line: v.finding.line, why: v.why })),
              waivers: { active: r.activeWaivers.length, expired: r.expiredWaivers.map((w) => w.id) },
            },
            null,
            2,
          ),
        );
      } else for (const l of formatGate(r, `${base.ref} ${base.commit.slice(0, 7)}`)) o.out(l);
      for (const n of extra) o.err(`note: ${n}`);
      return r.blocked ? 1 : 0;
    }
    case 'waive': {
      const [id, ...more] = rest;
      if (!id || more.length) return usage(o, 'usage: snowy review waive <finding-id> --reason "<text>" [--days 30]');
      if (!onlyFlags(o, flags, ['--reason'], 'review waive')) return 2;
      if (!ID_RE.test(id)) return usage(o, `${id} is not a finding id (16 hex characters, as the scans and the gate print them)`);
      const reason = values.get('--reason')?.trim();
      if (!reason) return usage(o, 'a waiver needs --reason "<why this finding is acceptable>"');
      const days = c.days ?? 30;
      if (days > 365) return usage(o, '--days can be at most 365 for a waiver');
      const root = repoRoot(c.cwd);
      const r = addWaiver(root, { id, reason, days, now: c.now });
      o.out(`${r.replaced ? 'renewed' : 'waived'} ${id} until ${r.waiver.expires.slice(0, 10)} (${days} days) by ${r.waiver.author}: ${reason}`);
      o.out(`wrote ${path.relative(root, waiversFile(root))}${r.excludeAdded ? '; added .snowy/ to .git/info/exclude' : ''}`);
      return 0;
    }
    case 'waivers': {
      if (rest.length) return usage(o, 'usage: snowy review waivers [--json]');
      if (!onlyFlags(o, flags, ['--json'], 'review waivers')) return 2;
      const root = repoRoot(c.cwd);
      const list = readWaivers(root).map((w) => ({ ...w, status: isActive(w, c.now) ? 'active' : 'expired' }));
      if (json) o.out(JSON.stringify(list, null, 2));
      else if (!list.length) o.out('no waivers');
      else for (const w of list) o.out(`${w.status === 'active' ? 'active ' : 'EXPIRED'}  ${w.id}  until ${w.expires.slice(0, 10)}  by ${w.author}: ${w.reason}`);
      return 0;
    }
    default:
      return usage(o, 'usage: snowy review cross|gate|waive|waivers');
  }
}
