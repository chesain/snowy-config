// Where `snowy tree` gets its data: the daemon's `GET /v1/tree` and `/v1/tree/stream` over the
// unix socket, falling back to the sessions consumer's state files when the daemon is down or
// the consumer is off.
import http from 'node:http';
import type { Paths } from '../core/paths.ts';
import { sockRequest } from '../daemon/control.ts';
import { socketPath } from '../daemon/config.ts';
import type { TreeSnapshot } from './model.ts';
import { enrich, snapshotFromState } from './state.ts';
import { TurnReader } from './turns.ts';

export type Loaded = { tree: TreeSnapshot; from: 'daemon' | 'state-files'; note: string | null };

function valid(t: any): t is TreeSnapshot {
  return t && t.schema === 'snowy.tree.v1' && t.sessions && typeof t.sessions === 'object' && Array.isArray(t.repos);
}

export function fromState(paths: Paths, now: Date, turns?: TurnReader): TreeSnapshot {
  return enrich(snapshotFromState(paths.stateDir, now), turns ?? new TurnReader(paths.stateDir));
}

export async function loadTree(paths: Paths, now: Date, timeoutMs = 1500): Promise<Loaded> {
  let note: string;
  try {
    const r = await sockRequest(paths, 'GET', '/v1/tree', undefined, {}, timeoutMs);
    if (r.status === 200) {
      const t = JSON.parse(r.body);
      if (valid(t)) return { tree: t, from: 'daemon', note: null };
      note = 'the daemon sent an unexpected tree; showing saved state';
    } else note = r.status === 404 ? 'the sessions consumer is off (`snowy switch tree on`); showing saved state' : `the daemon answered ${r.status}; showing saved state`;
  } catch {
    note = 'the daemon is not running; showing saved state';
  }
  return { tree: fromState(paths, now), from: 'state-files', note };
}

/** Follow `/v1/tree/stream`; calls onTree for every snapshot line. Resolves when the stream ends. */
export function streamTree(paths: Paths, onTree: (t: TreeSnapshot) => void): { done: Promise<string>; close: () => void } {
  let req: http.ClientRequest | null = null;
  const done = new Promise<string>((resolve) => {
    req = http.request({ socketPath: socketPath(paths), method: 'GET', path: '/v1/tree/stream', headers: { 'X-Snowy': '1', Host: 'snowy' } }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        return resolve(res.statusCode === 404 ? 'the sessions consumer is off' : `status ${res.statusCode}`);
      }
      res.setEncoding('utf8');
      let buf = '';
      res.on('data', (c: string) => {
        buf += c;
        let i: number;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 1);
          try {
            const t = JSON.parse(line);
            if (valid(t)) onTree(t);
          } catch {
            /* skip */
          }
        }
      });
      res.on('end', () => resolve('stream ended'));
      res.on('error', () => resolve('stream failed'));
    });
    req.on('error', () => resolve('the daemon is not running'));
    req.end();
  });
  return { done, close: () => req?.destroy() };
}

/** Tell the daemon the user looked at a session (done → idle). Best effort. */
export async function markSeen(paths: Paths, key: string): Promise<void> {
  try {
    await sockRequest(paths, 'POST', '/v1/tree/seen', JSON.stringify({ key }), {}, 800);
  } catch {
    /* daemon down: nothing to mark */
  }
}
