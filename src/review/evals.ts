// Skill trigger evals for the snowy plugin: one case.yaml per case in content/evals/<case>/,
// in the format `claude plugin eval` reads (https://code.claude.com/docs/en/plugin-evals,
// checked 2026-12-09). `snowy gen` copies them into plugins/claude-plugin/evals/.
//   `snowy evals [--json]`  lists the cases and checks their structure; no model runs
//   `snowy evals --run`     runs them with `claude plugin eval … --no-publish`; costs tokens,
//                           so only on request, never in tests (the runner is injectable)
// The cases use a small YAML subset (block maps and lists, flow lists of plain words, quoted or
// one-word scalars, whole numbers), so they are read here without a YAML library; anything
// outside the subset is a structure error.
import { spawn } from 'node:child_process';
import path from 'node:path';
import type { Paths } from '../core/paths.ts';
import { tilde } from '../core/paths.ts';
import type { Output } from '../core/redact.ts';
import { CLAUDE_PLUGIN_DIR, SKILLS, checkRepo, genClaudePlugin } from '../slice3/gen.ts';
import { EVALS_SRC, evalSources } from './eval-files.ts';

/** Runs a program with the terminal attached (the eval prints progress and may ask to trust the plugin); resolves to its exit code. */
export type EvalRunner = (cmd: string, args: string[], cwd: string) => Promise<number>;

export const realEvalRunner: EvalRunner = (cmd, args, cwd) =>
  new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, stdio: 'inherit' });
    child.on('error', reject);
    child.on('close', (code) => resolve(code ?? 1));
  });

// ---------- the YAML subset ----------

type Line = { indent: number; text: string; n: number };

function scalar(s: string, n: number): unknown {
  const bad = (why: string): never => {
    throw new Error(`line ${n}: ${why}`);
  };
  if (s.startsWith('"')) {
    if (!s.endsWith('"') || s.length < 2) bad('unterminated "string"');
    try {
      return JSON.parse(s);
    } catch {
      return bad(`unsupported escapes in ${s}`);
    }
  }
  if (s.startsWith("'")) {
    if (!s.endsWith("'") || s.length < 2 || /(^|[^'])'(?!')/.test(s.slice(1, -1).replace(/''/g, ''))) bad("unterminated 'string'");
    return s.slice(1, -1).replace(/''/g, "'");
  }
  if (s.startsWith('[')) {
    if (!s.endsWith(']')) bad('unterminated [list]');
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    return inner.split(',').map((x) => {
      const w = x.trim();
      if (!/^[A-Za-z0-9_][\w.:@+-]*$/.test(w)) bad(`list items must be plain words: ${w}`);
      return w;
    });
  }
  if (/^-?\d+$/.test(s)) return Number(s);
  if (s === 'true' || s === 'false') return s === 'true';
  if (/^[A-Za-z_][\w.-]*$/.test(s) && !['null', 'yes', 'no', 'on', 'off'].includes(s)) return s;
  return bad(`quote this value: ${s}`);
}

/** The YAML subset of the case files, as plain data. Throws "line N: …" on anything else. */
export function parseCaseYaml(src: string): any {
  if (src.includes('\t')) throw new Error('tabs are not allowed (indent with spaces)');
  const lines: Line[] = [];
  src.split('\n').forEach((t, i) => {
    const text = t.trim();
    if (text && !text.startsWith('#')) lines.push({ indent: t.length - t.trimStart().length, text, n: i + 1 });
  });
  let i = 0;
  const err = (l: Line, why: string): Error => new Error(`line ${l.n}: ${why}`);
  const block = (indent: number): any => (lines[i].text.startsWith('- ') ? list(indent) : map(indent));
  const map = (indent: number): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    while (i < lines.length && lines[i].indent === indent && !lines[i].text.startsWith('- ')) {
      const l = lines[i++];
      const m = /^([A-Za-z_][\w-]*):(?:\s+(.*))?$/.exec(l.text);
      if (!m) throw err(l, 'expected "key: value"');
      if (Object.hasOwn(out, m[1])) throw err(l, `duplicate key ${m[1]}`);
      if (m[2] !== undefined && m[2] !== '') out[m[1]] = scalar(m[2], l.n);
      else if (i < lines.length && lines[i].indent > indent) out[m[1]] = block(lines[i].indent);
      else throw err(l, `${m[1]} has no value`);
    }
    if (i < lines.length && lines[i].indent > indent) throw err(lines[i], 'unexpected indentation');
    return out;
  };
  const list = (indent: number): unknown[] => {
    const out: unknown[] = [];
    while (i < lines.length && lines[i].indent === indent && lines[i].text.startsWith('- ')) {
      const l = lines[i];
      const rest = l.text.slice(2).trim();
      if (/^[A-Za-z_][\w-]*:(\s|$)/.test(rest)) {
        lines[i] = { indent: indent + 2, text: rest, n: l.n }; // "- key: v" opens a map at indent + 2
        out.push(map(indent + 2));
      } else {
        i++;
        out.push(scalar(rest, l.n));
      }
    }
    return out;
  };
  if (!lines.length) throw new Error('empty file');
  const v = map(0);
  if (i < lines.length) throw err(lines[i], 'unexpected line');
  return v;
}

// ---------- the case schema (docs: "case.yaml fields", "Grader types") ----------

const TOP = ['schema_version', 'name', 'description', 'tags', 'plugins', 'runs', 'expected_outcome', 'execution', 'context', 'graders'];
const EXECUTION = ['model', 'max_turns', 'timeout_seconds', 'allowed_tools', 'disallowed_tools', 'append_system_prompt', 'env', 'prompt'];
const COMMON = ['name', 'type', 'weight', 'arm'];
const GRADERS: Record<string, string[]> = {
  regex: ['pattern', 'flags', 'match', 'target'],
  tool_used: ['tool', 'input_match', 'min', 'max'],
  tool_order: ['before', 'after'],
  file_exists: ['path', 'exists'],
  llm: ['criteria', 'focus'],
  baseline: ['baseline_file', 'criteria'],
};
const TARGETS = ['last_message', 'trace', 'files', 'mock_calls'];

const isInt = (v: unknown, lo: number, hi: number): boolean => Number.isInteger(v) && (v as number) >= lo && (v as number) <= hi;
const isWords = (v: unknown): boolean => Array.isArray(v) && v.every((x) => typeof x === 'string');

function regexOk(p: unknown, flags: unknown = ''): string | null {
  if (typeof p !== 'string' || !p) return 'needs a pattern string';
  try {
    new RegExp(p, typeof flags === 'string' ? flags : '');
    return null;
  } catch (e: any) {
    return `pattern does not compile: ${e.message}`;
  }
}

/** Problems with one case against the documented schema; [] when it is valid. */
export function caseProblems(c: any, dir: string): string[] {
  const p: string[] = [];
  const unknown = (obj: any, ok: string[], where: string): void => {
    for (const k of Object.keys(obj ?? {})) if (!ok.includes(k)) p.push(`${where}: unknown key ${k}`);
  };
  if (!c || typeof c !== 'object') return ['not a map'];
  unknown(c, TOP, 'case');
  if (c.schema_version !== '1.1') p.push('schema_version must be "1.1" (quoted)');
  if (c.name !== dir) p.push(`name must be the folder name, ${dir}`);
  if (c.tags !== undefined && !isWords(c.tags)) p.push('tags must be a list of words');
  if (c.runs !== undefined && !isInt(c.runs, 1, 50)) p.push('runs must be 1-50');
  const e = c.execution;
  if (!e || typeof e !== 'object') p.push('execution is missing');
  else {
    unknown(e, EXECUTION, 'execution');
    if (typeof e.prompt !== 'string' || !e.prompt.trim()) p.push('execution.prompt is missing (there is no prompt.md)');
    if (e.max_turns !== undefined && !isInt(e.max_turns, 1, 200)) p.push('execution.max_turns must be 1-200');
    if (e.timeout_seconds !== undefined && !isInt(e.timeout_seconds, 1, 3600)) p.push('execution.timeout_seconds must be 1-3600');
    for (const k of ['allowed_tools', 'disallowed_tools']) if (e[k] !== undefined && !isWords(e[k])) p.push(`execution.${k} must be a list of tool names`);
  }
  if (!Array.isArray(c.graders) || !c.graders.length) p.push('graders: at least one is required');
  const names = new Set<string>();
  for (const [i, g] of (Array.isArray(c.graders) ? c.graders : []).entries()) {
    const at = `grader ${typeof g?.name === 'string' ? g.name : i + 1}`;
    if (typeof g?.name !== 'string' || !g.name) p.push(`${at}: needs a name`);
    else if (names.has(g.name)) p.push(`${at}: duplicate name`);
    else names.add(g.name);
    const keys = GRADERS[g?.type];
    if (!keys) {
      p.push(`${at}: type must be one of ${Object.keys(GRADERS).join(', ')}`);
      continue;
    }
    unknown(g, [...COMMON, ...keys], at);
    if (g.weight !== undefined && !(typeof g.weight === 'number' && g.weight > 0)) p.push(`${at}: weight must be positive`);
    if (g.arm !== undefined && !['with-only', 'both'].includes(g.arm)) p.push(`${at}: arm must be with-only or both`);
    if (g.type === 'regex') {
      const r = regexOk(g.pattern, g.flags);
      if (r) p.push(`${at}: ${r}`);
      if (g.target !== undefined && !TARGETS.includes(g.target)) p.push(`${at}: target must be one of ${TARGETS.join(', ')}`);
      if (g.match !== undefined && !(g.match === 'not_contains' || /^count:\d+$/.test(String(g.match)))) p.push(`${at}: match must be not_contains or count:N`);
    }
    if (g.type === 'tool_used') {
      if (typeof g.tool !== 'string' || !g.tool) p.push(`${at}: needs a tool`);
      if (g.input_match !== undefined) {
        const r = regexOk(g.input_match);
        if (r) p.push(`${at}: input_match ${r}`);
      }
      for (const k of ['min', 'max']) if (g[k] !== undefined && !isInt(g[k], 0, 1e6)) p.push(`${at}: ${k} must be a whole number`);
      if (Number.isInteger(g.min) && Number.isInteger(g.max) && g.min > g.max) p.push(`${at}: min is above max`);
    }
  }
  return p;
}

// ---------- the suite: every snowy skill has a positive and a near-miss case ----------

export type EvalCase = { name: string; skill: string | null; kind: 'positive' | 'near-miss' | null; runs: number; prompt: string; problems: string[] };
export type Suite = { cases: EvalCase[]; problems: string[] };

const skillJson = (skill: string): string => JSON.stringify({ skill: `snowy:${skill}` });

/** Parse and check every case in content/evals, against the documented schema and snowy's own rules. */
export function checkSuite(repoDir: string): Suite {
  const files = evalSources(repoDir);
  const skillText = new Map(genClaudePlugin(repoDir).filter((f) => /^skills\/[^/]+\/SKILL\.md$/.test(f.rel)).map((f) => [f.rel.split('/')[1], JSON.stringify(f.text)]));
  const cases: EvalCase[] = [];
  const problems: string[] = [];
  for (const f of files) {
    const [dir, base, ...more] = f.rel.split('/');
    if (base !== 'case.yaml' || more.length) {
      problems.push(`${f.rel}: only <case>/case.yaml files belong in ${EVALS_SRC}`);
      continue;
    }
    let c: any;
    try {
      c = parseCaseYaml(f.text);
    } catch (e: any) {
      cases.push({ name: dir, skill: null, kind: null, runs: 0, prompt: '', problems: [`case.yaml ${e.message}`] });
      continue;
    }
    const p = caseProblems(c, dir);
    const tags: string[] = Array.isArray(c.tags) ? c.tags : [];
    const skill = tags.find((t) => t.startsWith('snowy-'))?.slice(6) ?? null;
    const kind = tags.includes('positive') ? 'positive' : tags.includes('near-miss') ? 'near-miss' : null;
    const prompt = typeof c.execution?.prompt === 'string' ? c.execution.prompt : '';
    const graders: any[] = Array.isArray(c.graders) ? c.graders : [];
    if (!skill || !(SKILLS as readonly string[]).includes(skill)) p.push(`tags must name one snowy skill (snowy-${SKILLS.join('|snowy-')})`);
    if (!kind) p.push('tags must include positive or near-miss');
    const dis: string[] = Array.isArray(c.execution?.disallowed_tools) ? c.execution.disallowed_tools : [];
    for (const t of ['Bash', 'Write', 'Edit']) if (!dis.includes(t)) p.push(`execution.disallowed_tools must include ${t}: a trigger test never runs commands or edits files`);
    if (!(Number.isInteger(c.execution?.max_turns) && c.execution.max_turns <= 3)) p.push('execution.max_turns must be 3 or less: a trigger test needs only the first turn');
    if (skill && kind === 'positive') {
      if (!new RegExp(`^/snowy:${skill}(\\s|$)`).test(prompt)) p.push(`a positive case's prompt starts with /snowy:${skill}`);
      const loaded = graders.find((g) => g?.type === 'regex' && g.target === 'trace' && g.match === undefined);
      const text = skillText.get(skill) ?? '';
      if (!loaded) p.push('a positive case needs a regex grader on the trace that finds the loaded skill');
      else if (!regexOk(loaded.pattern, loaded.flags)) {
        const re = new RegExp(loaded.pattern, loaded.flags ?? '');
        if (!re.test(text)) p.push(`grader ${loaded.name}: its pattern does not match the generated ${skill} SKILL.md, so it can't see the skill load`);
        if (re.test(JSON.stringify(prompt))) p.push(`grader ${loaded.name}: its pattern matches the prompt itself, so it passes without the skill`);
      }
    }
    if (skill && kind === 'near-miss') {
      if (/snowy/i.test(prompt) || prompt.startsWith('/')) p.push("a near-miss prompt is phrased the way a user would type it: no slash command, no 'snowy'");
      const guard = graders.find((g) => g?.type === 'tool_used' && g.tool === 'Skill' && g.max === 0);
      if (!guard) p.push('a near-miss case needs a tool_used Skill grader with max 0');
      else if (!regexOk(guard.input_match)) {
        const re = new RegExp(guard.input_match);
        if (!re.test(skillJson(skill))) p.push(`grader ${guard.name}: input_match misses ${skillJson(skill)}`);
        for (const other of SKILLS) if (other !== skill && re.test(skillJson(other))) p.push(`grader ${guard.name}: input_match also matches snowy:${other}`);
        if (guard.arm !== 'both') p.push(`grader ${guard.name}: needs arm: both, so it scores in a two-arm run`);
      }
    }
    cases.push({ name: dir, skill, kind, runs: Number.isInteger(c.runs) ? c.runs : 3, prompt, problems: p });
  }
  for (const s of SKILLS) {
    for (const k of ['positive', 'near-miss'] as const) if (!cases.some((c) => c.skill === s && c.kind === k)) problems.push(`no ${k} case for snowy:${s}`);
  }
  const drift = checkRepo(repoDir);
  const stale = [...drift.missing, ...drift.changed, ...drift.extra].filter((r) => r.startsWith(`${CLAUDE_PLUGIN_DIR}/evals/`));
  if (stale.length) problems.push(`${stale.length} files in ${CLAUDE_PLUGIN_DIR}/evals differ from content/evals; run \`snowy gen\``);
  return { cases, problems };
}

/** The command that runs the suite, from the repo root, with results under snowy's state folder. */
export function evalCommand(paths: Paths, stamp: string): { cmd: string; args: string[]; out: string } {
  const out = path.join(paths.stateDir, 'evals', stamp);
  return { cmd: 'claude', args: ['plugin', 'eval', CLAUDE_PLUGIN_DIR, '--no-publish', '--ablation', 'none', '--output-dir', out, '--report', path.join(out, 'report.html')], out };
}

export async function evalsCommand(o: Output, paths: Paths, a: { run: boolean; json: boolean; now: Date }, runner: EvalRunner | null): Promise<number> {
  const s = checkSuite(paths.repoDir);
  const bad = s.problems.length + s.cases.reduce((n, c) => n + c.problems.length, 0);
  const cmd = evalCommand(paths, a.now.toISOString().replace(/[-:]/g, '').replace(/\..*$/, ''));
  const runs = s.cases.reduce((n, c) => n + c.runs, 0);
  if (a.json) o.out(JSON.stringify({ v: 1, ok: bad === 0, cases: s.cases, problems: s.problems, runs, command: [cmd.cmd, ...cmd.args] }, null, 2));
  else {
    for (const c of s.cases) o.out(`${c.problems.length ? 'FAIL' : 'ok  '}  ${c.name.padEnd(20)} ${(c.kind ?? '?').padEnd(9)} ×${c.runs}  ${c.prompt}`);
    for (const c of s.cases) for (const p of c.problems) o.out(`  ${c.name}: ${p}`);
    for (const p of s.problems) o.out(`  ${p}`);
    o.out(`evals: ${s.cases.length} cases, ${bad ? `${bad} problems` : 'structure ok'}; a run is ${runs} Claude sessions (tokens on your account)`);
    if (!a.run) o.out(`run them from ${tilde(paths.repoDir, paths)}: ${cmd.cmd} ${cmd.args.map((x) => tilde(x, paths)).join(' ')}\n  or: snowy evals --run`);
  }
  if (bad) return 1;
  if (!a.run) return 0;
  if (!runner) {
    o.err('snowy: evals --run never runs outside the real home (SNOWY_HOME is a trial home)');
    return 1;
  }
  o.err(`evals: running ${s.cases.length} cases (${runs} sessions); results in ${tilde(cmd.out, paths)}`);
  try {
    return await runner(cmd.cmd, cmd.args, paths.repoDir);
  } catch (e: any) {
    o.err(`snowy: ${e?.code === 'ENOENT' ? 'claude is not on PATH' : (e?.message ?? e)}`);
    return 1;
  }
}
