// The macOS fallback for `notify`: `osascript` "display notification", with the title and body
// passed as arguments (never spliced into the script). Silent: herdr already plays its own
// request sound when a pane turns blocked. Only in the real home; trial and test homes get none
// unless a notifier is injected.
import { execFile } from 'node:child_process';
import type { Paths } from '../core/paths.ts';

export type Note = { title: string; body: string };
export type Notifier = (n: Note) => Promise<void>;
export type ExecRunner = (file: string, args: string[]) => Promise<void>;

const SCRIPT = ['-e', 'on run argv', '-e', 'display notification (item 2 of argv) with title (item 1 of argv)', '-e', 'end run'];

/** The osascript argv for one notification (`--` ends osascript's own options). */
export const osascriptArgs = (n: Note): string[] => [...SCRIPT, '--', n.title, n.body];

const realExec: ExecRunner = (file, args) =>
  new Promise((resolve, reject) => {
    execFile(file, args, { timeout: 5000 }, (err) => (err ? reject(err) : resolve()));
  });

export function macNotifier(run: ExecRunner = realExec): Notifier {
  return (n) => run('/usr/bin/osascript', osascriptArgs(n));
}

/** The default notifier: osascript on macOS in the real home, else none. */
export function defaultNotifier(paths: Paths): Notifier | null {
  return paths.isRealHome && process.platform === 'darwin' ? macNotifier() : null;
}
