// Slice 7 settings and files.
//   pipeline.json "notify": { "rateLimitSec": 30, "done": false, "doneAfterSec": 300, "settleMs": 1500 }
//   $XDG_STATE_HOME/snowy/herdr/state.json   panes the herdr consumer reported or deferred, and its sessions
//   $XDG_STATE_HOME/snowy/notify/<date>.jsonl one line per notification decision (no text, ids and enums only)
// herdr's own popup setting, `[ui.toast] delivery` in ~/.config/herdr/config.toml, is read here
// (read-only) for the notify dedupe rule. Default "off": https://raw.githubusercontent.com/herdrdev/herdr/v0.9.5/docs/next/website/src/data/config-reference.json
import fs from 'node:fs';
import path from 'node:path';
import type { Paths } from '../core/paths.ts';

/** herdr's config file (the same path Slice 8 edits) */
export const herdrConfigFile = (paths: Paths): string => path.join(paths.home, '.config', 'herdr', 'config.toml');
export const herdrStateFile = (paths: Paths): string => path.join(paths.stateDir, 'herdr', 'state.json');
export const notifyLogDir = (paths: Paths): string => path.join(paths.stateDir, 'notify');

export type NotifySettings = {
  /** at most one notification per session in this many seconds */
  rateLimitSec: number;
  /** also notify when a long turn finishes (off by default) */
  done: boolean;
  doneAfterSec: number;
  /** for herdr panes, when herdr's own toasts are on: wait this long for herdr's detection before the dedupe check */
  settleMs: number;
};
export const NOTIFY_DEFAULTS: NotifySettings = { rateLimitSec: 30, done: false, doneAfterSec: 300, settleMs: 1500 };

export function readNotifySettings(paths: Paths): NotifySettings {
  const out = { ...NOTIFY_DEFAULTS };
  let data: any;
  try {
    data = JSON.parse(fs.readFileSync(paths.pipelineConfig, 'utf8'))?.notify;
  } catch {
    return out;
  }
  if (!data || typeof data !== 'object') return out;
  const num = (k: 'rateLimitSec' | 'doneAfterSec' | 'settleMs', max: number): void => {
    if (Number.isFinite(data[k]) && data[k] >= 0 && data[k] <= max) out[k] = data[k];
  };
  num('rateLimitSec', 3600);
  num('doneAfterSec', 86_400);
  num('settleMs', 10_000);
  if (typeof data.done === 'boolean') out.done = data.done;
  return out;
}

export type ToastDelivery = 'off' | 'herdr' | 'terminal' | 'system';
const DELIVERIES = new Set(['off', 'herdr', 'terminal', 'system']);

/**
 * herdr's `[ui.toast] delivery` (also `toast.delivery = …` or `toast = { delivery = … }` under `[ui]`).
 * A missing file or key means herdr's default, "off".
 */
export function parseToastDelivery(text: string | null): ToastDelivery {
  if (!text) return 'off';
  let section = '';
  let found: string | null = null;
  for (const raw of text.split('\n')) {
    const line = raw.replace(/#.*$/, '').trim();
    const h = /^\[([^\]]+)\]$/.exec(line);
    if (h) {
      section = h[1].trim();
      continue;
    }
    let m: RegExpExecArray | null = null;
    if (section === 'ui.toast') m = /^delivery\s*=\s*["']([a-z]+)["']/.exec(line);
    else if (section === 'ui') m = /^toast\.delivery\s*=\s*["']([a-z]+)["']/.exec(line) ?? /^toast\s*=\s*\{[^}]*\bdelivery\s*=\s*["']([a-z]+)["']/.exec(line);
    if (m) found = m[1];
  }
  return found && DELIVERIES.has(found) ? (found as ToastDelivery) : 'off';
}

export function herdrToastDelivery(paths: Paths): ToastDelivery {
  try {
    return parseToastDelivery(fs.readFileSync(herdrConfigFile(paths), 'utf8'));
  } catch {
    return 'off';
  }
}

/** Write JSON through a temp file and a rename. */
export function writeJsonAtomic(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
}
