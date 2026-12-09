// Helpers for the scan and review tests: temp git repos, fake tools (PATH, process
// runner, HTTP) and recorded OSV/KEV fixtures. Nothing here touches the network or
// runs a real scanner or model.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { FIX, tempDir } from './helpers.ts';
import type { ExecOpts, ExecResult, ScanTools } from '../src/scan/tools.ts';
import { KEV_URL, OSV_API } from '../src/scan/osv.ts';

export const SCAN_FIX = path.join(FIX, 'scan');
export const LOCKS = path.join(SCAN_FIX, 'locks');
export const readFix = (rel: string): string => fs.readFileSync(path.join(SCAN_FIX, rel), 'utf8');

export function sh(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } });
}

/** A git repo on branch main with one commit holding `files`, plus a work branch checked out. */
export function makeRepo(files: Record<string, string> = { 'README.md': '# fixture\n' }, opts: { branch?: string } = {}): string {
  const dir = tempDir('repo-');
  sh(dir, 'init', '-q', '-b', 'main');
  sh(dir, 'config', 'user.name', 'Test Author');
  sh(dir, 'config', 'user.email', 'test@example.invalid');
  sh(dir, 'config', 'commit.gpgsign', 'false');
  write(dir, files);
  sh(dir, 'add', '-A');
  sh(dir, 'commit', '-q', '-m', 'base');
  if (opts.branch !== '') sh(dir, 'checkout', '-q', '-b', opts.branch ?? 'work');
  return dir;
}

export function write(dir: string, files: Record<string, string>): void {
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
}

export function commit(dir: string, msg = 'change'): void {
  sh(dir, 'add', '-A');
  sh(dir, 'commit', '-q', '-m', msg);
}

/** Deterministic random-looking text from a seed, over an alphabet. */
export function rnd(seed: string, n: number, alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'): string {
  let out = '';
  let i = 0;
  while (out.length < n) {
    const h = crypto.createHash('sha256').update(`${seed}:${i++}`).digest();
    for (const b of h) if (out.length < n) out += alphabet[b % alphabet.length];
  }
  return out;
}

export type Call = { cmd: string; args: string[]; opts: ExecOpts };
export type FakeOpts = {
  onPath?: string[];
  exec?: (cmd: string, args: string[], opts: ExecOpts) => ExecResult | Promise<ExecResult>;
  http?: ScanTools['http'];
};

export function fakeTools(o: FakeOpts = {}): ScanTools & { calls: Call[] } {
  const calls: Call[] = [];
  const onPath = new Set(o.onPath ?? []);
  return {
    calls,
    which: (cmd) => (onPath.has(cmd) ? `/fake/bin/${cmd}` : null),
    exec: async (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      if (!o.exec) throw Object.assign(new Error(`unexpected exec ${cmd}`), { code: 'ENOENT' });
      return o.exec(cmd, args, opts);
    },
    http: o.http === undefined ? null : o.http,
  };
}

/** HTTP that answers OSV and KEV from the recorded fixtures and counts requests. */
export function fixtureHttp(): NonNullable<ScanTools['http']> & { posts: any[]; gets: string[] } {
  const batch = JSON.parse(readFix('osv-querybatch.json'));
  const vulns = JSON.parse(readFix('osv-vulns.json')).vulns;
  const kev = JSON.parse(readFix('kev.json'));
  const posts: any[] = [];
  const gets: string[] = [];
  return {
    posts,
    gets,
    postJson: async (url, body: any) => {
      posts.push(body);
      if (url !== `${OSV_API}/querybatch`) throw new Error(`unexpected POST ${url}`);
      return {
        results: body.queries.map((q: any) => {
          const i = batch._queries.findIndex((r: any) => r.package.ecosystem === q.package.ecosystem && r.package.name === q.package.name && r.version === q.version);
          return i >= 0 ? batch.results[i] : {};
        }),
      };
    },
    getJson: async (url) => {
      gets.push(url);
      if (url === KEV_URL) return kev;
      const m = /\/vulns\/(.+)$/.exec(url);
      if (m && vulns[decodeURIComponent(m[1])]) return vulns[decodeURIComponent(m[1])];
      throw new Error(`GET ${url} returned HTTP 404`);
    },
  };
}
