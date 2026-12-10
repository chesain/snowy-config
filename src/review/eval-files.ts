// The skill trigger eval cases in content/evals/, as files for `snowy gen` to copy into the Claude
// plugin's evals/ folder, where `claude plugin eval` looks by default. Kept apart from evals.ts,
// which imports the generator, so gen.ts can import this without a cycle.
import fs from 'node:fs';
import path from 'node:path';
import { LAYOUT } from '../core/layout.ts';

export const EVALS_SRC = LAYOUT.evals;
/** What `claude plugin eval` writes inside the eval folder: never generated, never removed by `snowy gen`. */
export const EVAL_OUTPUT = /(^|\/)(results|mock-recordings)\//;

/** Every case file under shared/evals/, relative to it (sorted; .DS_Store skipped). */
export function evalSources(repoDir: string): { rel: string; text: string }[] {
  const root = path.join(repoDir, EVALS_SRC);
  const out: { rel: string; text: string }[] = [];
  const walk = (d: string): void => {
    let ents: fs.Dirent[];
    try {
      ents = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      const p = path.join(d, e.name);
      const rel = path.relative(root, p).split(path.sep).join('/');
      if (e.isDirectory()) walk(p);
      else if (e.name !== '.DS_Store' && !EVAL_OUTPUT.test(rel)) out.push({ rel, text: fs.readFileSync(p, 'utf8') });
    }
  };
  walk(root);
  return out.sort((a, b) => (a.rel < b.rel ? -1 : 1));
}
