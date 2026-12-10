// `snowy review cross` (review stage 5): the other agent family reviews the diff,
// headless and read-only, with the stage 1–4 results as context.
//   Claude drove → `codex exec review` with snowy's prompt as its custom instructions
//   Codex drove  → `claude -p` in dontAsk mode with read-only tools and a JSON schema
//   fallbacks    → `agy -p --mode plan --sandbox`, then the same agent in a fresh process
// Codex 0.174.0 facts this relies on (codex-rs, tag rust-v0.174.0): `exec review`'s
// PROMPT conflicts with --base/--commit/--uncommitted (exec/src/cli.rs ReviewArgs), a
// prompt becomes ReviewTarget::Custom whose text replaces the target instructions while
// the review rubric stays the system prompt (core/src/tasks/review.rs,
// prompts/src/review_request.rs), --output-schema is not sent with review/start
// (exec/src/lib.rs), and the last message is the rendered review text
// (protocol/src/review_format.rs). So snowy names the merge base in its prompt and parses
// the rendered findings. The runner is injectable: tests use a fake; a trial home never
// runs a real model. Every reviewer runs at the difficulty-5 tier of content/routing.json
// (reviewerModel). With a TurnTarget the diff is one agent turn's (review/turn.ts).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Finding, Severity, Source } from './finding.ts';
import { SEVERITIES, findingId, normalizeCwe, normalizeOwasp, sortFindings } from './finding.ts';
import type { Base } from './git.ts';
import { MAX_TEXT, changedLineCount, git, isBinary, untrackedFiles } from './git.ts';
import type { ScanTools } from '../scan/tools.ts';
import { level, loadRouting } from '../plugin/gen.ts';
import { resolveCodex } from '../plugin/route.ts';
import type { CodexRunner } from '../plugin/route.ts';

const CONTENT = (f: string): string => fileURLToPath(new URL(`../../content/review/${f}`, import.meta.url));
const CODE_REPO = fileURLToPath(new URL('../..', import.meta.url));
export const PROMPT_FILE = CONTENT('security-review-prompt.md');
const SCHEMA_FILE = CONTENT('model-findings.schema.json');
export const DEFAULT_MAX_LINES = 1000;
const MODEL_TIMEOUT = 30 * 60_000;

export type Driver = 'claude' | 'codex' | 'unknown';
export type Reviewer = 'codex' | 'claude' | 'agy';
export type Pick = { reviewer: Reviewer; fresh: boolean; why: string };

export function detectDriver(flag: string | undefined, env: NodeJS.ProcessEnv): Driver {
  if (flag === 'claude' || flag === 'codex') return flag;
  if (env.CLAUDECODE === '1') return 'claude';
  return 'unknown';
}

/** The other family first, then Antigravity, then the same agent in a fresh process. */
export function reviewerOrder(driver: Driver): Reviewer[] {
  if (driver === 'claude') return ['codex', 'agy', 'claude'];
  if (driver === 'codex') return ['claude', 'agy', 'codex'];
  return ['codex', 'claude', 'agy'];
}

export function pickReviewer(driver: Driver, which: (cmd: string) => string | null): Pick | null {
  const order = reviewerOrder(driver);
  const missing: string[] = [];
  for (const r of order) {
    if (!which(r)) {
      missing.push(r);
      continue;
    }
    const fresh = r === driver;
    const why =
      driver === 'unknown'
        ? `driver unknown (no --driver and CLAUDECODE unset); ${r} is the first available reviewer`
        : fresh
          ? `${missing.join(' and ')} not on PATH, so ${r} reviews in a fresh context (same family as the driver)`
          : missing.length
            ? `${driver} drove; ${missing.join(' and ')} not on PATH, so ${r} reviews`
            : `${driver} drove, so ${r} reviews`;
    return { reviewer: r, fresh, why };
  }
  return null;
}

/** The prompt template without its attribution comment, and the output section for the reviewer. */
const BRANCH_SCOPE = 'The changes are the working tree compared with {{BASE_REF}} (merge base {{MERGE_BASE}}).';
const TURN_SCOPE = 'The changes are what one agent turn changed ({{BASE_REF}}): its stop snapshot compared with its start snapshot {{MERGE_BASE}}. Files on disk may have changed since that turn; the diff below is the change under review.';

export function buildPrompt(o: { reviewer: Reviewer; baseRef: string; mergeBase: string; diff: string; context: Finding[]; template?: string; turn?: boolean }): string {
  const raw = o.template ?? fs.readFileSync(PROMPT_FILE, 'utf8');
  const stripped = raw.replace(/^<!--[\s\S]*?-->\s*/, '');
  const body = o.turn ? stripped.replace(BRANCH_SCOPE, TURN_SCOPE) : stripped;
  const [main, rest = ''] = body.split('<!-- output:json -->');
  const [jsonOut, codexOut = ''] = rest.split('<!-- output:codex -->');
  const results = o.context.length
    ? sortFindings(o.context)
        .map((f) => `- id ${f.id} [${f.severity}] ${f.stage}/${f.source} ${f.file ?? '-'}${f.line ? `:${f.line}` : ''}: ${f.title}${f.cwe ? ` (${f.cwe})` : ''}. ${f.evidence.slice(0, 240)}`)
        .join('\n')
    : '(no findings)';
  const fill: Record<string, string> = {
    BASE_REF: o.baseRef,
    MERGE_BASE: o.mergeBase,
    SCANNER_RESULTS: results,
    DIFF: o.diff,
    OUTPUT_FORMAT: (o.reviewer === 'codex' ? codexOut : jsonOut).trim(),
  };
  // one pass, so text inside the diff that looks like a placeholder is never expanded
  return main.replace(/\{\{(BASE_REF|MERGE_BASE|SCANNER_RESULTS|DIFF|OUTPUT_FORMAT)\}\}/g, (_, k: string) => fill[k]).trimEnd() + '\n';
}

export type Command = { cmd: string; args: string[]; input: string };
export type Tier = { model: string; effort: string };

/**
 * The model and effort the reviewer runs at: the difficulty-5 tier of content/routing.json (docs/07
 * §Routing). Claude's is an alias, passed as it is. Codex's is a family, resolved to today's slug
 * with `codex debug models` (the runner; null = never run it, as in a trial home, so the family's
 * last-known slug stands in). Antigravity takes no model here.
 */
export function reviewerModel(reviewer: Reviewer, codex: CodexRunner | null, repoDir: string = CODE_REPO): (Tier & { note: string | null }) | null {
  if (reviewer === 'agy') return null;
  const r = loadRouting(repoDir);
  const tier = level(r, 5)[reviewer];
  if (reviewer === 'claude') return { model: tier.model, effort: tier.effort, note: null };
  if (!codex) return { model: r.lastKnown[tier.model], effort: tier.effort, note: `the last-known ${r.lastKnown[tier.model]} stands in for the newest ${tier.model} model (codex debug models is never run outside the real home)` };
  const res = resolveCodex(r, [tier.model], codex);
  return { model: res.slugs[tier.model], effort: tier.effort, note: res.note };
}

/** The exact command line for each reviewer. Flags verified with --help (Codex 0.174.0, Claude 2.1.340) and the agy CLI reference. */
export function commandFor(reviewer: Reviewer, prompt: string, o: { schemaJson: string; outFile: string; model?: Tier | null }): Command {
  switch (reviewer) {
    case 'codex':
      // PROMPT "-" = read the custom review instructions from stdin. `codex exec review` has -m but no
      // effort flag; its help names `-c model_reasoning_effort` for that (codex 0.175.0)
      return {
        cmd: 'codex',
        args: ['exec', 'review', ...(o.model ? ['-m', o.model.model, '-c', `model_reasoning_effort="${o.model.effort}"`] : []), '-c', 'sandbox_mode="read-only"', '--ephemeral', '-o', o.outFile, '-'],
        input: prompt,
      };
    case 'claude':
      // The branch under review is untrusted input: `claude -p` would otherwise run hooks
      // and .mcp.json servers from the repository's own settings without a trust dialog
      // (code.claude.com/docs/en/permissions#what-runs-before-you-trust-a-folder). So:
      // user settings only, every hook off, no MCP servers, read-only tools.
      return {
        cmd: 'claude',
        args: [
          '-p', '--permission-mode', 'dontAsk', '--output-format', 'json', '--json-schema', o.schemaJson, '--no-session-persistence',
          ...(o.model ? ['--model', o.model.model, '--effort', o.model.effort] : []),
          '--setting-sources', 'user', '--settings', '{"disableAllHooks":true}', '--strict-mcp-config', '--tools', 'Read,Grep,Glob',
        ],
        input: prompt,
      };
    case 'agy':
      return { cmd: 'agy', args: ['-p', prompt, '--mode', 'plan', '--sandbox', '--output-format', 'json', '--json-schema', o.schemaJson, '--print-timeout', '30m'], input: '' };
  }
}

function relPath(file: string, root: string): string {
  let f = file.trim().replace(/^`|`$/g, '');
  if (path.isAbsolute(f)) {
    const rel = path.relative(root, f);
    if (!rel.startsWith('..') && !path.isAbsolute(rel)) f = rel;
    else {
      // macOS /private/var vs /var and similar: compare real paths
      try {
        const real = path.relative(fs.realpathSync(root), fs.realpathSync(f));
        if (!real.startsWith('..')) f = real;
      } catch {
        /* keep as given */
      }
    }
  }
  return f.replace(/^\.\//, '').split(path.sep).join('/');
}

const normTitle = (t: string): string => t.toLowerCase().replace(/\[p\d\]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
const noneToNull = (v: string | undefined | null): string | null => (v && !/^(none|null|n\/a|-)\.?$/i.test(v.trim()) ? v.trim() : null);

function modelFinding(o: { source: Source; root: string; title: string; severity: Severity; file: string | null; line: number | null; cwe: string | null; owasp: string | null; exploit: string | null; evidence: string; confidence: number | null }): Finding {
  let severity = o.severity;
  let evidence = o.evidence.trim().slice(0, 4000);
  if (o.confidence !== null && o.confidence < 0.8 && (severity === 'CRITICAL' || severity === 'HIGH')) {
    evidence = `${evidence}\n(confidence ${o.confidence}: below 0.8, so ${severity} is lowered to MEDIUM)`;
    severity = 'MEDIUM';
  } else if (o.confidence !== null) evidence = `${evidence}\n(confidence ${o.confidence})`;
  const file = o.file ? relPath(o.file, o.root) : null;
  const title = o.title.replace(/^\s*\[P\d\]\s*/i, '').trim().slice(0, 200);
  return {
    id: findingId('model', o.source, file, o.cwe ?? o.owasp ?? '', normTitle(title)),
    stage: 'model',
    severity,
    title,
    file,
    line: o.line && o.line > 0 ? o.line : null,
    cwe: o.cwe,
    owasp: o.owasp,
    evidence,
    exploit: o.exploit,
    source: o.source,
    refuted: null,
  };
}

const PRIORITY: Severity[] = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'];

function fromBody(source: Source, root: string, title: string, body: string, file: string | null, line: number | null, priority: number | null): Finding {
  const tag = /\[P([0-3])\]/i.exec(title)?.[1];
  const p = tag !== undefined ? Number(tag) : priority;
  const conf = /^\s*Confidence:\s*([01](?:\.\d+)?)/im.exec(body)?.[1];
  return modelFinding({
    source,
    root,
    title,
    severity: p !== null && p >= 0 && p <= 3 ? PRIORITY[p] : 'MEDIUM',
    file,
    line,
    cwe: normalizeCwe(/^\s*CWE:\s*([^;\n]*)/im.exec(body)?.[1] ?? '') ?? normalizeCwe(`${title} ${body}`),
    owasp: normalizeOwasp(/OWASP:\s*([^;\n]*)/i.exec(body)?.[1] ?? '') ?? normalizeOwasp(`${title} ${body}`),
    exploit: noneToNull(/^\s*Exploit(?: path| scenario)?:\s*(.+)$/im.exec(body)?.[1]),
    evidence: body,
    confidence: conf !== undefined ? Number(conf) : null,
  });
}

/** Codex's rendered review: "- [P1] Title — /abs/path:10-12" and the indented body lines. */
export function parseCodexReview(text: string, root: string): { findings: Finding[]; explanation: string } {
  const lines = text.split('\n');
  const items: { title: string; file: string; line: number; body: string[] }[] = [];
  const head: string[] = [];
  let cur: (typeof items)[number] | null = null;
  for (const l of lines) {
    const m = /^- (?:\[[ x]\] )?(.*) — (.+?):(\d+)-(\d+)\s*$/.exec(l);
    if (m) {
      cur = { title: m[1], file: m[2], line: Number(m[3]), body: [] };
      items.push(cur);
    } else if (cur && (l.startsWith('  ') || l === '')) cur.body.push(l.replace(/^ {2}/, ''));
    else if (!cur && !/^(Full review comments|Review comment):\s*$/.test(l.trim())) head.push(l);
  }
  if (items.length) return { findings: items.map((i) => fromBody('codex', root, i.title, i.body.join('\n'), i.file, i.line, null)), explanation: head.join('\n').trim() };
  // the rubric's raw JSON, when Codex could not parse the model's output itself
  const s = text.indexOf('{');
  const e = text.lastIndexOf('}');
  if (s >= 0 && e > s) {
    try {
      const j = JSON.parse(text.slice(s, e + 1));
      if (Array.isArray(j.findings)) {
        return {
          findings: j.findings.map((f: any) => fromBody('codex', root, String(f.title ?? ''), String(f.body ?? ''), f.code_location?.absolute_file_path ?? null, f.code_location?.line_range?.start ?? null, Number.isInteger(f.priority) ? f.priority : null)),
          explanation: String(j.overall_explanation ?? ''),
        };
      }
    } catch {
      /* not JSON */
    }
  }
  return { findings: [], explanation: text.trim() };
}

/** Findings in snowy's JSON schema (Claude structured output, Antigravity response). */
export function parseJsonFindings(obj: any, root: string, source: Source): Finding[] {
  const list: any[] = Array.isArray(obj?.findings) ? obj.findings : [];
  return list.map((f) => {
    const sev = String(f.severity ?? '').toUpperCase();
    return modelFinding({
      source,
      root,
      title: String(f.title ?? 'untitled finding'),
      severity: (SEVERITIES as readonly string[]).includes(sev) ? (sev as Severity) : 'MEDIUM',
      file: typeof f.file === 'string' && f.file ? f.file : null,
      line: Number.isInteger(f.line) ? f.line : null,
      cwe: normalizeCwe(f.cwe),
      owasp: normalizeOwasp(f.owasp),
      exploit: noneToNull(typeof f.exploit === 'string' ? f.exploit : null),
      evidence: [String(f.evidence ?? ''), f.recommendation ? `Fix: ${f.recommendation}` : ''].filter(Boolean).join('\n'),
      confidence: typeof f.confidence === 'number' ? f.confidence : null,
    });
  });
}

function jsonIn(text: string): any {
  try {
    return JSON.parse(text);
  } catch {
    const s = text.indexOf('{');
    const e = text.lastIndexOf('}');
    if (s >= 0 && e > s) return JSON.parse(text.slice(s, e + 1));
    throw new Error('no JSON object in the output');
  }
}

/** The diff the reviewer sees: tracked changes against the merge base plus untracked files as added files. */
function reviewDiff(root: string, base: Base): string {
  let diff = git(root, ['diff', '--no-color', '--no-ext-diff', '--find-renames', base.commit, '--']) ?? '';
  for (const rel of untrackedFiles(root)) {
    try {
      const buf = fs.readFileSync(path.join(root, rel));
      if (isBinary(buf) || buf.length > MAX_TEXT) {
        diff += `diff --git a/${rel} b/${rel}\nnew file (untracked)\nBinary or large file not shown\n`;
        continue;
      }
      const lines = buf.toString('utf8').split('\n');
      if (lines[lines.length - 1] === '') lines.pop();
      diff += `diff --git a/${rel} b/${rel}\nnew file (untracked)\n--- /dev/null\n+++ b/${rel}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => `+${l}`).join('\n')}\n`;
    } catch {
      /* vanished */
    }
  }
  return diff;
}

/** One agent turn instead of the branch: its diff (start → stop snapshot) and its changed lines. */
export type TurnTarget = { diff: string; lines: number };

export type CrossOpts = { root: string; base: Base; tools: ScanTools; driver: Driver; maxLines: number; yes: boolean; context: Finding[]; codex?: CodexRunner | null; turn?: TurnTarget };

export async function reviewCross(o: CrossOpts): Promise<{ findings: Finding[]; notes: string[] }> {
  const notes: string[] = [];
  const count = o.turn ? o.turn.lines : changedLineCount(o.root, o.base);
  if (count === 0) {
    notes.push(`no changes against ${o.base.ref}; nothing to review`);
    return { findings: [], notes };
  }
  if (count > o.maxLines && !o.yes) {
    throw Object.assign(new Error(`${count} changed lines is over --max-lines ${o.maxLines}. The cross-model review costs money; rerun with --yes to run it anyway${o.turn ? '' : ', or narrow the diff with --base'}.`), { refusal: true });
  }
  const pick = pickReviewer(o.driver, o.tools.which);
  if (!pick) throw new Error(`no reviewer available: none of ${reviewerOrder(o.driver).join(', ')} is on PATH${o.tools.limited ? ` (${o.tools.limited})` : ''}`);
  notes.push(`reviewer: ${pick.reviewer} (${pick.why}); ${count} changed lines against ${o.base.ref} (${o.base.commit.slice(0, 7)})`);
  const model = reviewerModel(pick.reviewer, o.codex ?? null);
  if (model) notes.push(`model: ${model.model} at effort ${model.effort} (the difficulty-5 tier)${model.note ? `; ${model.note}` : ''}`);
  const prompt = buildPrompt({ reviewer: pick.reviewer, baseRef: o.base.ref, mergeBase: o.base.commit, diff: o.turn ? o.turn.diff : reviewDiff(o.root, o.base), context: o.context, turn: !!o.turn });
  const schemaJson = JSON.stringify(JSON.parse(fs.readFileSync(SCHEMA_FILE, 'utf8')));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'snowy-review-'));
  const outFile = path.join(dir, 'last-message.txt');
  try {
    const c = commandFor(pick.reviewer, prompt, { schemaJson, outFile, model });
    const res = await o.tools.exec(c.cmd, c.args, { cwd: o.root, input: c.input, timeoutMs: MODEL_TIMEOUT });
    if (res.code !== 0) throw new Error(`${c.cmd} exited ${res.code}: ${res.stderr.trim().split('\n').slice(-3).join(' | ') || 'no error output'}`);
    let findings: Finding[];
    if (pick.reviewer === 'codex') {
      const text = fs.existsSync(outFile) ? fs.readFileSync(outFile, 'utf8') : res.stdout;
      const parsed = parseCodexReview(text, o.root);
      findings = parsed.findings;
      if (parsed.explanation) notes.push(`codex: ${parsed.explanation.split('\n')[0].slice(0, 300)}`);
    } else if (pick.reviewer === 'claude') {
      const j = jsonIn(res.stdout);
      if (j.is_error) throw new Error(`claude reported an error (${j.subtype ?? 'unknown'})`);
      const structured = j.structured_output ?? (typeof j.result === 'string' ? jsonIn(j.result) : null);
      if (!structured) throw new Error(`claude returned no structured output (${j.subtype ?? 'unknown'})`);
      findings = parseJsonFindings(structured, o.root, 'claude');
      if (typeof j.total_cost_usd === 'number') notes.push(`claude: estimated cost $${j.total_cost_usd.toFixed(2)}`);
      if (structured.summary) notes.push(`claude: ${String(structured.summary).slice(0, 300)}`);
    } else {
      const j = jsonIn(res.stdout);
      if (j.status !== 'SUCCESS') throw new Error(`agy finished with status ${j.status ?? 'unknown'}${j.error ? `: ${j.error}` : ''}`);
      const structured = typeof j.response === 'string' ? jsonIn(j.response.replace(/^```(?:json)?\s*|\s*```\s*$/g, '')) : j.response;
      findings = parseJsonFindings(structured, o.root, 'agy');
    }
    return { findings: sortFindings(findings), notes };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
