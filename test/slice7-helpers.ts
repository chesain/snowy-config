// Slice 7 test helpers: a fake herdr socket server that follows herdr 0.9.5's rules for the
// methods snowy uses (verified in herdr's source at tag v0.9.5; see build-s7.md):
//   - pane.report_agent: ignored (reply still ok) while the pane's session identity belongs to another
//     source; dropped when its seq is not above the last one from that source for that pane
//   - pane.release_agent: drops the source's authority, keeps a foreign identity
//   - pane.get, session.snapshot (focused pane, agent statuses), notification.show (a reason)
//   - pane.report_metadata (Slice 8 sidebar tokens): ok for any pane
//   - mode 'error' answers every request pane_not_found; 'silent' reads requests and never answers
//   - restart(): a new server on a new socket file, with every report and seq forgotten, as a herdr restart does
//   - one request per connection: it answers, then closes the connection, as herdr 0.9.5 does
// Plus a consumer context in a throwaway home, and a recording notifier.
import net from 'node:net';
import path from 'node:path';
import type { ConsumerCtx } from '../src/daemon/bus.ts';
import { resolvePaths } from '../src/core/paths.ts';
import type { Paths } from '../src/core/paths.ts';
import type { Note } from '../src/notify/notifier.ts';
import { makeHome } from './helpers.ts';
import { shortRuntime } from './pipeline-helpers.ts';

export type Identity = { source: string; agent: string; kind: 'id'; value: string };
export type Authority = { source: string; agent: string; state: string; message: string | null };

export class FakeHerdr {
  sock: string;
  got: any[] = [];
  /** panes herdr knows; any other pane id answers pane_not_found */
  panes = new Set<string>(['w1:p1', 'w1:p2', 'w2:p1', 'w2:p2']);
  identity = new Map<string, Identity>();
  authority = new Map<string, Authority>();
  seqs = new Map<string, number>();
  ignored: any[] = [];
  stale: any[] = [];
  focused: string | null = null;
  status = new Map<string, string>();
  show: 'shown' | 'disabled' | 'no_foreground_client' | 'busy' | 'rate_limited' = 'shown';
  mode: 'ok' | 'error' | 'silent' = 'ok';
  /** connections accepted: one per request, since herdr closes after each reply */
  accepted = 0;
  private server: net.Server;
  private conns = new Set<net.Socket>();

  constructor(sock: string) {
    this.sock = sock;
    this.server = net.createServer(this.onConn);
  }

  private onConn = (c: net.Socket): void => {
    this.accepted++;
    this.conns.add(c);
    c.on('close', () => this.conns.delete(c));
    c.setEncoding('utf8');
    let buf = '';
    c.on('data', (d: string) => {
      buf += d;
      const i = buf.indexOf('\n');
      if (i < 0) return;
      const msg = JSON.parse(buf.slice(0, i));
      buf = '';
      this.got.push(msg);
      if (this.mode !== 'silent') c.end(JSON.stringify(this.answer(msg)) + '\n');
    });
  };

  static async start(sock = path.join(shortRuntime(), 'h.sock')): Promise<FakeHerdr> {
    const f = new FakeHerdr(sock);
    await new Promise<void>((r) => f.server.listen(f.sock, r));
    return f;
  }

  /** requests of one method */
  calls(method: string): any[] {
    return this.got.filter((m) => m.method === method).map((m) => m.params);
  }

  private newer(pane: string, source: string, seq: unknown): boolean {
    const k = `${pane}|${source}`;
    if (typeof seq !== 'number') return true;
    if ((this.seqs.get(k) ?? -1) >= seq) return false;
    this.seqs.set(k, seq);
    return true;
  }

  private answer(msg: any): any {
    const p = msg.params ?? {};
    const ok = { id: msg.id, result: { type: 'ok' } };
    const notFound = { id: msg.id, error: { code: 'pane_not_found', message: `pane ${p.pane_id} not found` } };
    if (this.mode === 'error') return notFound;
    switch (msg.method) {
      case 'pane.report_metadata':
        return ok;
      case 'pane.get':
        if (!this.panes.has(p.pane_id)) return notFound;
        return { id: msg.id, result: { type: 'pane_info', pane: { pane_id: p.pane_id, agent_session: this.identity.get(p.pane_id) ?? null, agent_status: this.status.get(p.pane_id) ?? 'idle', focused: this.focused === p.pane_id } } };
      case 'pane.report_agent': {
        if (!this.panes.has(p.pane_id)) return notFound;
        const id = this.identity.get(p.pane_id);
        if (id && id.source !== p.source) {
          this.ignored.push(p);
          return ok;
        }
        if (!this.newer(p.pane_id, p.source, p.seq)) {
          this.stale.push(p);
          return ok;
        }
        this.authority.set(p.pane_id, { source: p.source, agent: p.agent, state: p.state, message: p.message ?? null });
        return ok;
      }
      case 'pane.release_agent': {
        if (!this.panes.has(p.pane_id)) return notFound;
        const a = this.authority.get(p.pane_id);
        if (a && (a.source !== p.source || a.agent !== p.agent)) return ok;
        if (this.newer(p.pane_id, p.source, p.seq)) this.authority.delete(p.pane_id);
        return ok;
      }
      case 'pane.clear_agent_authority':
        // herdr would also drop the pane's session identity here; snowy must never send it
        this.identity.delete(p.pane_id);
        this.authority.delete(p.pane_id);
        return ok;
      case 'session.snapshot':
        return { id: msg.id, result: { type: 'session_snapshot', snapshot: { version: '0.9.5', protocol: 22, focused_pane_id: this.focused, workspaces: [], tabs: [], panes: [], layouts: [], agents: [...this.panes].map((pane_id) => ({ pane_id, agent_status: this.status.get(pane_id) ?? 'idle' })) } } };
      case 'notification.show':
        return { id: msg.id, result: { type: 'notification_show', shown: this.show === 'shown', reason: this.show } };
      default:
        return { id: msg.id, error: { code: 'unknown_method', message: msg.method } };
    }
  }

  /** a herdr restart: connections drop, a new socket file; reports and seqs are gone (identities come back from session.json) */
  async restart(): Promise<void> {
    await this.close();
    this.authority.clear();
    this.seqs.clear();
    this.server = net.createServer(this.onConn);
    await new Promise<void>((r) => this.server.listen(this.sock, r));
  }

  /** herdr drops every open connection */
  drop(): void {
    for (const c of this.conns) c.destroy();
  }

  close(): Promise<void> {
    this.drop();
    return new Promise((r) => this.server.close(() => r()));
  }
}

export type Clock = { t: number; now: () => Date; advance: (ms: number) => void };
export function clock(start = '2026-12-08T10:00:00.000Z'): Clock {
  const c: Clock = { t: Date.parse(start), now: () => new Date(c.t), advance: (ms) => (c.t += ms) };
  return c;
}

/** A consumer context in a throwaway home. */
export function consumerCtx(c: Clock, home = makeHome()): { ctx: ConsumerCtx; paths: Paths; home: string; logs: string[] } {
  const paths = resolvePaths({ SNOWY_HOME: home });
  const logs: string[] = [];
  return { ctx: { paths, now: c.now, log: (m) => logs.push(m) }, paths, home, logs };
}

export function recorder(): { notes: Note[]; notifier: (n: Note) => Promise<void> } {
  const notes: Note[] = [];
  return { notes, notifier: async (n) => void notes.push(n) };
}
