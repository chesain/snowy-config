// Hook entries in Claude's settings.json: classify them into chains, remove the dead
// chains (remembering exact positions), and put them back.
import { clone } from '../core/jsonfile.ts';

export type Chain = 'ccdeck' | 'cc-status' | 'herdr' | 'other';
export const CHAINS: Chain[] = ['ccdeck', 'cc-status', 'herdr', 'other'];
export const DEAD_CHAINS: Chain[] = ['ccdeck', 'cc-status'];

export type RemovedHook = {
  chain: Chain;
  event: string;
  /** position of the event key inside `hooks`, before removal */
  eventIndex: number;
  eventDropped: boolean;
  /** position of the matcher group inside the event's array, before removal */
  groupIndex: number;
  groupDropped: boolean;
  /** the group's keys in order, and its values other than `hooks` */
  groupKeys: string[];
  groupProps: Record<string, unknown>;
  handlerIndex: number;
  handler: any;
};

export function commandText(h: any): string {
  if (!h || typeof h !== 'object') return '';
  const parts = [h.command, h.url, ...(Array.isArray(h.args) ? h.args : [])];
  return parts.filter((x) => typeof x === 'string').join(' ');
}

export function classifyCommand(cmd: string | undefined | null): Chain {
  const c = cmd ?? '';
  if (c.includes('agent-dag/hook.js')) return 'ccdeck';
  if (c.includes('cc-status')) return 'cc-status';
  if (c.includes('herdr-agent-state.sh')) return 'herdr';
  return 'other';
}

export function classify(h: any): Chain {
  return classifyCommand(commandText(h));
}

/** Short, printable name for a hook command: its script or program basename. */
export function hookBasename(cmd: string | undefined | null): string {
  if (!cmd || !cmd.trim()) return '<none>';
  const chain = classifyCommand(cmd);
  if (chain !== 'other') return chain;
  const tokens = cmd.match(/'[^']*'|"[^"]*"|\S+/g) ?? [];
  const words = tokens.map((t) => t.replace(/^['"]|['"]$/g, ''));
  const wrappers = new Set(['sh', 'bash', 'zsh', 'env', 'node', 'python', 'python3', 'uv', 'npx', 'bun', 'deno', 'exec', 'cat']);
  let pick = '';
  for (const w of words) {
    if (!w || w.startsWith('-') || /^[A-Z_][A-Z0-9_]*=/.test(w)) continue;
    const base = w.split('/').pop() ?? w;
    pick = base;
    if (!wrappers.has(base)) break;
  }
  const safe = pick.replace(/[^A-Za-z0-9._@+-]/g, '');
  return safe.slice(0, 60) || '<other>';
}

function groupsOf(data: any): Record<string, any[]> | null {
  const h = data?.hooks;
  return h && typeof h === 'object' && !Array.isArray(h) ? h : null;
}

/** Remove every hook handler of the given chains. Empty matcher groups and events are dropped. */
export function removeChains(input: any, chains: Chain[] = DEAD_CHAINS): { data: any; removed: RemovedHook[] } {
  const data = clone(input);
  const hooks = groupsOf(data);
  const removed: RemovedHook[] = [];
  if (!hooks) return { data, removed };
  Object.keys(hooks).forEach((event, eventIndex) => {
    const groups = hooks[event];
    if (!Array.isArray(groups)) return;
    const mine: RemovedHook[] = [];
    const kept: any[] = [];
    groups.forEach((group, groupIndex) => {
      if (!group || typeof group !== 'object' || !Array.isArray(group.hooks)) {
        kept.push(group);
        return;
      }
      const groupKeys = Object.keys(group);
      const groupProps: Record<string, unknown> = {};
      for (const k of groupKeys) if (k !== 'hooks') groupProps[k] = group[k];
      const keepHandlers: any[] = [];
      const gone: RemovedHook[] = [];
      group.hooks.forEach((handler: any, handlerIndex: number) => {
        const chain = classify(handler);
        if (chains.includes(chain)) {
          gone.push({ chain, event, eventIndex, eventDropped: false, groupIndex, groupDropped: false, groupKeys, groupProps, handlerIndex, handler });
        } else keepHandlers.push(handler);
      });
      if (gone.length && keepHandlers.length === 0) {
        for (const g of gone) g.groupDropped = true;
      } else {
        group.hooks = keepHandlers;
        kept.push(group);
      }
      mine.push(...gone);
    });
    if (!mine.length) return;
    if (kept.length === 0) {
      delete hooks[event];
      for (const r of mine) r.eventDropped = true;
    } else hooks[event] = kept;
    removed.push(...mine);
  });
  return { data, removed };
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

function sameGroup(group: any, props: Record<string, unknown>): boolean {
  if (!group || typeof group !== 'object') return false;
  const a: Record<string, unknown> = {};
  for (const k of Object.keys(group)) if (k !== 'hooks') a[k] = group[k];
  return same(Object.keys(a).sort().map((k) => [k, a[k]]), Object.keys(props).sort().map((k) => [k, props[k]]));
}

function buildGroup(r: RemovedHook, handlers: any[]): any {
  const g: any = {};
  for (const k of r.groupKeys) g[k] = k === 'hooks' ? handlers : clone(r.groupProps[k]);
  if (!('hooks' in g)) g.hooks = handlers;
  return g;
}

/**
 * Put removed handlers back where they were. Works on a file that changed since:
 * positions are clamped, groups are matched by their non-hook keys, and a handler that
 * is already present in the event is not added twice.
 */
export function reinsertHooks(input: any, removed: RemovedHook[]): { data: any; inserted: number; skipped: number } {
  const data = clone(input);
  if (!data.hooks || typeof data.hooks !== 'object' || Array.isArray(data.hooks)) data.hooks = {};
  let inserted = 0;
  let skipped = 0;
  const byEvent = new Map<string, RemovedHook[]>();
  for (const r of [...removed].sort((a, b) => a.eventIndex - b.eventIndex || a.groupIndex - b.groupIndex || a.handlerIndex - b.handlerIndex)) {
    if (!byEvent.has(r.event)) byEvent.set(r.event, []);
    byEvent.get(r.event)!.push(r);
  }
  for (const [event, rs] of byEvent) {
    if (!Array.isArray(data.hooks[event])) {
      const entries = Object.entries(data.hooks).filter(([k]) => k !== event);
      entries.splice(Math.min(rs[0].eventIndex, entries.length), 0, [event, []]);
      data.hooks = Object.fromEntries(entries);
    }
    const arr: any[] = data.hooks[event];
    const present = (r: RemovedHook): boolean =>
      arr.some((g) => sameGroup(g, r.groupProps) && Array.isArray(g?.hooks) && g.hooks.some((x: any) => same(x, r.handler)));
    const byGroup = new Map<number, RemovedHook[]>();
    for (const r of rs) {
      if (!byGroup.has(r.groupIndex)) byGroup.set(r.groupIndex, []);
      byGroup.get(r.groupIndex)!.push(r);
    }
    for (const [gi, grs] of byGroup) {
      const todo = grs.filter((r) => {
        if (present(r)) {
          skipped++;
          return false;
        }
        return true;
      });
      if (!todo.length) continue;
      let target: any = null;
      if (!grs[0].groupDropped) {
        target = sameGroup(arr[gi], grs[0].groupProps) ? arr[gi] : arr.find((g) => sameGroup(g, grs[0].groupProps) && Array.isArray(g.hooks));
      }
      if (!target) {
        arr.splice(Math.min(gi, arr.length), 0, buildGroup(grs[0], todo.map((r) => clone(r.handler))));
        inserted += todo.length;
        continue;
      }
      for (const r of todo) {
        target.hooks.splice(Math.min(r.handlerIndex, target.hooks.length), 0, clone(r.handler));
        inserted++;
      }
    }
  }
  return { data, inserted, skipped };
}

export type EventRow = { event: string; counts: Record<Chain, number>; other: string[] };

export function hookTable(data: any): EventRow[] {
  const hooks = groupsOf(data);
  if (!hooks) return [];
  const rows: EventRow[] = [];
  for (const [event, groups] of Object.entries(hooks)) {
    const row: EventRow = { event, counts: { ccdeck: 0, 'cc-status': 0, herdr: 0, other: 0 }, other: [] };
    for (const g of Array.isArray(groups) ? groups : []) {
      for (const h of Array.isArray(g?.hooks) ? g.hooks : []) {
        const c = classify(h);
        row.counts[c]++;
        if (c === 'other') row.other.push(hookBasename(commandText(h)));
      }
    }
    rows.push(row);
  }
  return rows;
}

export function countChains(data: any, chains: Chain[]): number {
  return hookTable(data).reduce((n, r) => n + chains.reduce((m, c) => m + r.counts[c], 0), 0);
}
