// shell-path: puts ~/.local/bin (where `snowy` and `snowy-hook` live) on PATH for new zsh terminals,
// with a marked block at the end of ~/.zshrc. `snowy switch shell-path on|off [--dry-run]`; install
// runs on. Nothing changes when ~/.local/bin is on PATH already, ~/.zshrc mentions it, or the shell
// is not zsh (macOS's default). The block is journaled like every other edit; off removes it.
import path from 'node:path';
import type { Paths } from '../core/paths.ts';
import { tilde } from '../core/paths.ts';
import { readTextOrNull } from '../core/jsonfile.ts';
import { addMarkedBlock, onPath, registerBlock } from './envmask.ts';
import { editText } from './ops.ts';
import type { Ctx } from './ops.ts';

const FEATURE = 'shell-path';
const BEGIN = '# snowy:shell-path:begin';
const END = '# snowy:shell-path:end';
export const SHELL_PATH_BLOCK = registerBlock({ name: FEATURE, begin: BEGIN, end: END, text: [BEGIN, 'export PATH="$HOME/.local/bin:$PATH"', END].join('\n') });

export const zshrc = (paths: Paths): string => path.join(paths.home, '.zshrc');

export function shellPathOn(ctx: Ctx & { env: NodeJS.ProcessEnv }, dryRun: boolean): number {
  const { paths, o, env } = ctx;
  const dir = tilde(path.dirname(paths.linkPath), paths);
  if (onPath(paths, env.PATH)) {
    o.out(`${FEATURE}: ${dir} is on PATH already; nothing to change`);
    return 0;
  }
  if (path.basename(env.SHELL ?? '') !== 'zsh') {
    o.out(`${FEATURE}: skipped: the shell is ${env.SHELL || 'unknown'}, not zsh; put ${dir} on PATH in its startup file`);
    return 0;
  }
  const file = tilde(zshrc(paths), paths);
  const current = readTextOrNull(zshrc(paths));
  if (current?.includes('.local/bin') && !current.includes(BEGIN)) {
    o.out(`${FEATURE}: ${file} already puts .local/bin on PATH; open a new terminal to pick it up`);
    return 0;
  }
  // ~/.zshrc often holds tokens, so a dry run shows only the added lines, never the diff's context
  if (dryRun) {
    if (current?.includes(BEGIN)) o.out(`${FEATURE}: nothing to change in ${file}`);
    else o.out([`${FEATURE}: would put ${dir} on PATH at the end of ${file}, adding:`, ...SHELL_PATH_BLOCK.text.split('\n').map((l) => `+${l}`)].join('\n'));
    return 0;
  }
  editText(
    ctx,
    zshrc(paths),
    FEATURE,
    (text) => {
      const r = addMarkedBlock(text, SHELL_PATH_BLOCK);
      if (!r) return null;
      return { text: r.text, details: { ...r.change, what: `${dir} on PATH in ${file}` }, summary: [`${FEATURE}: put ${dir} on PATH at the end of ${file} (new terminals pick it up)`] };
    },
    false,
  );
  return 0;
}
