// The `.env` guard for Codex (Slice 11, D11): a sync PreToolUse rule in snowy's pipeline. Codex
// sends every shell call to PreToolUse as tool_name "Bash" with tool_input.command, the command
// string the model wrote (codex-rs/core/src/tools/handlers/unified_exec/exec_command.rs at
// rust-v0.175.0). A command that reads a common .env file directly is denied with a pointer to
// `snowy env`; programs that load .env themselves are untouched. The names come from
// content/permissions/env-deny.txt, the list Claude's deny rules use, so `.env.example`,
// `.sample` and `.template` stay readable.
//
// A guardrail, not a vault (docs/03 §Credentials): it parses the command the way a shell splits
// it (quotes, pipes, `&&`, `;`, redirections, `$(…)`, `bash -c '…'`, `eval`) and knows the
// common readers. A recursive grep, `find -exec`, `xargs` or a script file still reads .env.
// Fails open: with the daemon down, or past the deadline, the command runs.
import fs from 'node:fs';
import path from 'node:path';
import type { Consumer, ConsumerCtx } from '../daemon/bus.ts';
import { sendJson } from '../daemon/bus.ts';
import type { Delivered } from '../pipeline/event.ts';
import type { Reply } from '../pipeline/reply.ts';
import { repoPath } from '../core/layout.ts';

// ---------- names ----------

/** Basename globs from env-deny.txt (`//**\/.env.*.local` → `.env.*.local`). */
export function loadEnvNames(repoDir: string): string[] {
  const text = fs.readFileSync(repoPath(repoDir, 'permissions', 'env-deny.txt'), 'utf8');
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'))
    .map((l) => l.split('/').pop()!)
    .filter(Boolean);
}

function globRe(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else if (c === '[') {
      const j = glob.indexOf(']', i + 1);
      if (j < 0) re += '\\[';
      else {
        re += '[' + glob.slice(i + 1, j).replace(/^!/, '^').replace(/\\/g, '\\\\') + ']';
        i = j;
      }
    } else re += c.replace(/[.+^${}()|\\]/g, '\\$&');
  }
  return new RegExp('^' + re + '$');
}

const GLOB = /[*?[]/;

/** Does an argument name a protected .env file? A glob argument counts when it could expand to one. */
export function envFileArg(arg: string, names: string[]): string | null {
  const base = arg.replace(/\/+$/, '').split('/').pop() ?? '';
  if (!base.startsWith('.')) return null;
  if (!GLOB.test(base)) return names.some((n) => globRe(n).test(base)) ? base : null;
  const samples = names.map((n) => n.replace(/\*/g, 'development').replace(/\?/g, 'x'));
  return samples.some((s) => globRe(base).test(s)) ? base : null;
}

// ---------- a small shell splitter ----------

type Seg = { words: string[]; inputs: string[] };

/** Split a command into simple commands; `$(…)`, backticks and `<(…)` come back as nested commands. */
export function split(cmd: string): { segs: Seg[]; nested: string[] } {
  const segs: Seg[] = [];
  const nested: string[] = [];
  let seg: Seg = { words: [], inputs: [] };
  let word = '';
  let inWord = false;
  let redirect: 'in' | 'out' | 'skip' | null = null;
  const endWord = (): void => {
    if (!inWord) return;
    if (redirect === 'in') seg.inputs.push(word);
    else if (!redirect) seg.words.push(word);
    redirect = null;
    word = '';
    inWord = false;
  };
  const endSeg = (): void => {
    endWord();
    if (seg.words.length || seg.inputs.length) segs.push(seg);
    seg = { words: [], inputs: [] };
  };
  /** the text up to the bracket that closes the one before `i` */
  const balanced = (i: number, open: string, close: string): number => {
    let depth = 1;
    let q: string | null = null;
    for (let j = i; j < cmd.length; j++) {
      const c = cmd[j];
      if (q) {
        if (c === '\\' && q === '"') j++;
        else if (c === q) q = null;
      } else if (c === "'" || c === '"') q = c;
      else if (c === '\\') j++;
      else if (c === open) depth++;
      else if (c === close && --depth === 0) return j;
    }
    return cmd.length;
  };
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (c === '\\') {
      if (cmd[i + 1] === '\n') i++;
      else if (i + 1 < cmd.length) {
        word += cmd[++i];
        inWord = true;
      }
    } else if (c === "'") {
      const j = cmd.indexOf("'", i + 1);
      word += cmd.slice(i + 1, j < 0 ? cmd.length : j);
      inWord = true;
      i = j < 0 ? cmd.length : j;
    } else if (c === '"') {
      inWord = true;
      for (i++; i < cmd.length && cmd[i] !== '"'; i++) {
        if (cmd[i] === '\\' && i + 1 < cmd.length) word += cmd[++i];
        else if (cmd[i] === '$' && cmd[i + 1] === '(') {
          const j = balanced(i + 2, '(', ')');
          nested.push(cmd.slice(i + 2, j));
          i = j;
        } else if (cmd[i] === '`') {
          const j = cmd.indexOf('`', i + 1);
          nested.push(cmd.slice(i + 1, j < 0 ? cmd.length : j));
          i = j < 0 ? cmd.length : j;
        } else word += cmd[i];
      }
    } else if (c === '$' && cmd[i + 1] === '(') {
      const j = balanced(i + 2, '(', ')');
      nested.push(cmd.slice(i + 2, j));
      word += '$()';
      inWord = true;
      i = j;
    } else if (c === '`') {
      const j = cmd.indexOf('`', i + 1);
      nested.push(cmd.slice(i + 1, j < 0 ? cmd.length : j));
      i = j < 0 ? cmd.length : j;
    } else if ((c === '<' || c === '>') && cmd[i + 1] === '(') {
      const j = balanced(i + 2, '(', ')');
      nested.push(cmd.slice(i + 2, j));
      i = j;
    } else if (c === '<' || c === '>') {
      if (inWord && /^\d+$/.test(word)) {
        word = '';
        inWord = false;
      }
      endWord();
      if (c === '<' && cmd[i + 1] === '<') {
        while (cmd[i + 1] === '<' || cmd[i + 1] === '-') i++;
        redirect = 'skip';
      } else {
        while (cmd[i + 1] === '>' || cmd[i + 1] === '&' || cmd[i + 1] === '|') i++;
        redirect = c === '<' ? 'in' : 'skip';
      }
    } else if (c === '#' && !inWord) {
      while (i < cmd.length && cmd[i] !== '\n') i++;
      endSeg();
    } else if (c === ' ' || c === '\t') endWord();
    else if (c === '\n' || c === ';' || c === '|' || c === '&' || c === '(' || c === ')' || c === '{' || c === '}') {
      if ((c === '{' || c === '}') && inWord) word += c;
      else if (c === '&' && cmd[i + 1] === '>') {
        endWord();
        i++;
        redirect = 'skip';
      } else endSeg();
    } else {
      word += c;
      inWord = true;
    }
  }
  endSeg();
  return { segs, nested };
}

// ---------- what a command reads ----------

const READERS = new Set(['cat', 'bat', 'batcat', 'less', 'more', 'most', 'head', 'tail', 'sed', 'awk', 'gawk', 'nawk', 'mawk', 'grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack', 'nl', 'od', 'xxd', 'hexdump', 'strings', 'cut', 'sort', 'uniq', 'tac', 'rev', 'paste', 'column', 'fold', 'fmt', 'pr', 'diff', 'sdiff', 'comm', 'join', 'base64', 'iconv', 'dd', 'look', 'view']);
/** the first operand is a pattern or script, not a file, unless one is given with an option */
const PATTERN_FIRST = new Set(['grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack', 'sed', 'awk', 'gawk', 'nawk', 'mawk', 'look']);
const PATTERN_OPTS = /^(-[a-zA-Z]*[ef]|--regexp|--file|--expression|--source)(=.*)?$/;
const INTERPRETERS = new Set(['python', 'python3', 'node', 'ruby', 'perl', 'php', 'bun', 'deno']);
const CODE_OPTS = /^(-[a-zA-Z]*[cepr]|--eval|--print)$/;
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish']);
const WRAPPERS = new Set(['sudo', 'command', 'builtin', 'exec', 'nohup', 'time', 'nice', 'stdbuf', 'caffeinate']);
const ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;
const ENV_MENTION = /(?:^|[\s'"`(,=/:[])(\.env(?:\.[A-Za-z0-9_.-]+)?)(?=$|[\s'"`),;:\]])/g;

export type Finding = { kind: 'env-read'; program: string; file: string } | { kind: 'reveal-form' };

/** The program word and its arguments, after assignments and wrappers such as `sudo` or `env A=b`. */
function program(words: string[]): { at: number; name: string } | null {
  let i = 0;
  while (i < words.length) {
    const w = words[i];
    const base = path.basename(w);
    if (ASSIGN.test(w)) i++;
    else if (WRAPPERS.has(base) || base === 'env' || base === 'timeout') {
      i++;
      while (i < words.length && (words[i].startsWith('-') || ASSIGN.test(words[i]))) i += /^-[ugCSn]$/.test(words[i]) ? 2 : 1;
      if (base === 'timeout' && i < words.length) i++;
    } else return { at: i, name: base };
  }
  return null;
}

function checkSeg(seg: Seg, names: string[], depth: number): Finding | null {
  for (const f of seg.inputs) {
    const hit = envFileArg(f, names);
    if (hit) return { kind: 'env-read', program: '<', file: hit };
  }
  const p = program(seg.words);
  if (!p) return null;
  const args = seg.words.slice(p.at + 1);
  if (p.name === 'snowy' && args[0] === 'env' && args.some((a) => a.startsWith('--reveal'))) {
    // only `snowy env --reveal KEY …` as the whole command matches the Codex rule that forbids it
    // (an absolute path to snowy matches it through execpolicy's basename fallback; `~/…` does not);
    // every other spelling is denied here, so no reveal form runs in Codex
    const w = seg.words[0];
    return p.at === 0 && (w === 'snowy' || w.startsWith('/')) && args[1] === '--reveal' ? null : { kind: 'reveal-form' };
  }
  if (SHELLS.has(p.name)) {
    const ci = args.findIndex((a) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(a));
    return ci >= 0 && args[ci + 1] !== undefined ? check(args[ci + 1], names, depth + 1) : null;
  }
  if (p.name === 'eval') return check(args.join(' '), names, depth + 1);
  if (INTERPRETERS.has(p.name)) {
    const ci = args.findIndex((a) => CODE_OPTS.test(a));
    if (ci < 0 || args[ci + 1] === undefined) return null;
    for (const m of args[ci + 1].matchAll(ENV_MENTION)) {
      const hit = envFileArg(m[1], names);
      if (hit) return { kind: 'env-read', program: p.name, file: hit };
    }
    return null;
  }
  if (!READERS.has(p.name)) return null;
  let operands = args.filter((a) => !a.startsWith('-') || a === '-');
  if (PATTERN_FIRST.has(p.name) && !args.some((a) => PATTERN_OPTS.test(a))) operands = operands.slice(1);
  const values = args.filter((a) => a.includes('=')).map((a) => a.slice(a.indexOf('=') + 1));
  // `grep -f .env`, `sed -f .env`: the option's own argument is a file too
  const optArgs = args.flatMap((a, i) => (PATTERN_OPTS.test(a) && /[f]$|--file/.test(a) && !a.includes('=') ? [args[i + 1] ?? ''] : []));
  for (const a of [...operands, ...values, ...optArgs]) {
    const hit = envFileArg(a, names);
    if (hit) return { kind: 'env-read', program: p.name, file: hit };
  }
  return null;
}

/** The first protected read in a shell command, or null. */
export function check(cmd: string, names: string[], depth = 0): Finding | null {
  if (depth > 4) return null;
  const { segs, nested } = split(cmd);
  for (const s of segs) {
    const f = checkSeg(s, names, depth);
    if (f) return f;
  }
  for (const n of nested) {
    const f = check(n, names, depth + 1);
    if (f) return f;
  }
  return null;
}

export function reason(f: Finding): string {
  if (f.kind === 'reveal-form')
    return 'snowy: Codex never prints a full secret: ask the user to run `snowy env --reveal KEY [--file F]` in their own shell. `snowy env` shows every key with secret values masked.';
  return (
    `snowy: reading ${f.file} directly (${f.program === '<' ? 'a < redirect' : f.program}) is blocked, so its secrets stay out of this transcript. ` +
    'Run `snowy env` to see every key with secret values masked (`snowy env <file>` for one file); for one full value, ask the user to run `snowy env --reveal KEY` in their own shell. ' +
    'Programs that load .env themselves (the app, builds, tests) are not affected.'
  );
}

/** The PreToolUse input's shell command, for Codex's Bash tool (a string; older shell tools sent an argv list). */
export function commandOf(raw: Record<string, any>): string | null {
  if (raw?.tool_name !== 'Bash') return null;
  const c = raw.tool_input?.command;
  if (typeof c === 'string') return c;
  if (Array.isArray(c) && c.every((x) => typeof x === 'string')) return c.map((x) => (/^[A-Za-z0-9_./=:@%+-]+$/.test(x) ? x : `'${x.replace(/'/g, `'\\''`)}'`)).join(' ');
  return null;
}

export type EnvGuardStats = { checked: number; denied: number; reveal: number; errors: number };

/** The `envguard` consumer: off by default; `snowy switch codex-env on` turns it on. */
export function envguardConsumer(): Consumer {
  let names: string[] = [];
  const st: EnvGuardStats = { checked: 0, denied: 0, reveal: 0, errors: 0 };
  return {
    name: 'envguard',
    defaultOn: false,
    events: [],
    sync: {
      events: ['codex:tool.pre'],
      deadlineMs: 200,
      reply: (d: Delivered): Reply | void => {
        const cmd = commandOf(d.raw);
        if (cmd === null) return;
        st.checked++;
        const f = check(cmd, names);
        if (!f) return;
        if (f.kind === 'reveal-form') st.reveal++;
        else st.denied++;
        return { block: { reason: reason(f) } };
      },
    },
    routes: [{ method: 'GET', path: '/v1/envguard', handle: (_req, res) => sendJson(res, { stats: st }) }],
    start: (ctx: ConsumerCtx) => {
      try {
        names = loadEnvNames(ctx.paths.repoDir);
      } catch (e: any) {
        st.errors++;
        ctx.log(`envguard: cannot read env-deny.txt (${e.message}); the guard lets every command through`);
        names = [];
      }
    },
  };
}
