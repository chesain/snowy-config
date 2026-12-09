// OSV.dev and CISA KEV for `snowy scan deps`.
// - OSV querybatch (https://google.github.io/osv.dev/post-v1-querybatch/) returns only
//   ids and `modified`, in input order, paginated per query with next_page_token;
//   GET /v1/vulns/{id} (https://google.github.io/osv.dev/get-v1-vulns/) gives aliases,
//   severity vectors and affected ranges. Details are cached by id and `modified`.
// - The KEV catalog JSON (https://www.cisa.gov/known-exploited-vulnerabilities-catalog)
//   is cached for a day in $XDG_CACHE_HOME/snowy/kev.json, trimmed to what snowy uses.
import fs from 'node:fs';
import path from 'node:path';
import type { Http } from './tools.ts';
import type { Ecosystem } from './lockfiles.ts';
import type { Severity } from '../review/finding.ts';
import { cvss3Score } from './cvss.ts';

export const OSV_API = 'https://api.osv.dev/v1';
export const KEV_URL = 'https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json';
const BATCH = 1000;
const DAY = 86_400_000;

export type PkgQuery = { ecosystem: Ecosystem; name: string; version: string };
export type VulnRef = { id: string; modified: string };
export type OsvVuln = {
  id: string;
  modified: string;
  summary?: string;
  aliases?: string[];
  severity?: { type: string; score: string }[];
  database_specific?: { severity?: string; cwe_ids?: string[] };
  affected?: { package?: { ecosystem?: string; name?: string }; ranges?: { type?: string; events?: Record<string, string>[] }[] }[];
};

function readJsonFile(p: string): any {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}

function writeJsonFile(p: string, data: unknown): void {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, p);
}

const qkey = (q: PkgQuery): string => `${q.ecosystem}|${q.name}|${q.version}`;

/**
 * Vulnerability ids for each query, in order. Online: querybatch in chunks, following
 * next_page_token, and the answers are remembered for --offline. Offline: the remembered
 * answers only; queries never seen before come back as null.
 */
export async function queryBatch(http: Http | null, cacheDir: string, queries: PkgQuery[], now: Date): Promise<(VulnRef[] | null)[]> {
  const cacheFile = path.join(cacheDir, 'osv', 'queries.json');
  const cache: Record<string, { at: string; vulns: VulnRef[] }> = readJsonFile(cacheFile) ?? {};
  if (!http) return queries.map((q) => cache[qkey(q)]?.vulns ?? null);
  const out: VulnRef[][] = queries.map(() => []);
  for (let start = 0; start < queries.length; start += BATCH) {
    let pending = queries.slice(start, start + BATCH).map((q, k) => ({ idx: start + k, q, token: undefined as string | undefined }));
    for (let round = 0; pending.length && round < 20; round++) {
      const body = { queries: pending.map((p) => ({ package: { ecosystem: p.q.ecosystem, name: p.q.name }, version: p.q.version, ...(p.token ? { page_token: p.token } : {}) })) };
      const res = await http.postJson(`${OSV_API}/querybatch`, body);
      const results: any[] = Array.isArray(res?.results) ? res.results : [];
      if (results.length !== pending.length) throw new Error(`OSV querybatch returned ${results.length} results for ${pending.length} queries`);
      const again: typeof pending = [];
      results.forEach((r, k) => {
        for (const v of r?.vulns ?? []) if (typeof v?.id === 'string') out[pending[k].idx].push({ id: v.id, modified: String(v.modified ?? '') });
        if (typeof r?.next_page_token === 'string' && r.next_page_token) again.push({ ...pending[k], token: r.next_page_token });
      });
      pending = again;
    }
  }
  const at = now.toISOString();
  queries.forEach((q, i) => (cache[qkey(q)] = { at, vulns: out[i] }));
  try {
    writeJsonFile(cacheFile, cache);
  } catch {
    /* the cache is an optimization */
  }
  return out;
}

function trimVuln(v: any): OsvVuln {
  return {
    id: String(v.id),
    modified: String(v.modified ?? ''),
    ...(typeof v.summary === 'string' ? { summary: v.summary } : {}),
    ...(Array.isArray(v.aliases) ? { aliases: v.aliases.filter((a: unknown) => typeof a === 'string') } : {}),
    ...(Array.isArray(v.severity) ? { severity: v.severity.filter((s: any) => typeof s?.type === 'string' && typeof s?.score === 'string').map((s: any) => ({ type: s.type, score: s.score })) } : {}),
    ...(v.database_specific && (v.database_specific.severity || v.database_specific.cwe_ids)
      ? { database_specific: { ...(typeof v.database_specific.severity === 'string' ? { severity: v.database_specific.severity } : {}), ...(Array.isArray(v.database_specific.cwe_ids) ? { cwe_ids: v.database_specific.cwe_ids } : {}) } }
      : {}),
    ...(Array.isArray(v.affected)
      ? { affected: v.affected.map((a: any) => ({ package: { ecosystem: a?.package?.ecosystem, name: a?.package?.name }, ranges: (a?.ranges ?? []).map((r: any) => ({ type: r?.type, events: (r?.events ?? []).filter((e: any) => e && (e.fixed || e.introduced || e.last_affected)) })) })) }
      : {}),
  };
}

/** Details for each id, from the cache when its `modified` matches, else from OSV (8 at a time). */
export async function vulnDetails(http: Http | null, cacheDir: string, refs: VulnRef[]): Promise<{ vulns: Map<string, OsvVuln>; missing: string[] }> {
  const dir = path.join(cacheDir, 'osv', 'vulns');
  const vulns = new Map<string, OsvVuln>();
  const missing: string[] = [];
  const unique = [...new Map(refs.map((r) => [r.id, r])).values()];
  const todo: VulnRef[] = [];
  for (const r of unique) {
    const cached: OsvVuln | null = readJsonFile(path.join(dir, `${r.id.replace(/[^A-Za-z0-9._-]/g, '_')}.json`));
    if (cached && (!http || !r.modified || cached.modified === r.modified)) vulns.set(r.id, cached);
    else todo.push(r);
  }
  if (!http) {
    missing.push(...todo.map((r) => r.id));
    return { vulns, missing };
  }
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < todo.length) {
      const r = todo[next++];
      const v = trimVuln(await http.getJson(`${OSV_API}/vulns/${encodeURIComponent(r.id)}`));
      vulns.set(r.id, v);
      try {
        writeJsonFile(path.join(dir, `${r.id.replace(/[^A-Za-z0-9._-]/g, '_')}.json`), v);
      } catch {
        /* cache only */
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(8, todo.length) }, worker));
  return { vulns, missing };
}

export type KevEntry = { dateAdded: string; vulnerabilityName: string; knownRansomwareCampaignUse: string };
export type Kev = { catalogVersion: string; fetchedAt: string; entries: Map<string, KevEntry>; note?: string };

export function kevCacheFile(cacheDir: string): string {
  return path.join(cacheDir, 'kev.json');
}

/** Age of the cached KEV catalog in ms, or null when there is none. */
export function kevCacheAge(cacheDir: string, now: Date): { ageMs: number; catalogVersion: string } | null {
  const c = readJsonFile(kevCacheFile(cacheDir));
  if (!c?.fetchedAt) return null;
  return { ageMs: now.getTime() - Date.parse(c.fetchedAt), catalogVersion: String(c.catalogVersion ?? '?') };
}

function kevFromCache(c: any): Kev {
  return { catalogVersion: String(c.catalogVersion ?? '?'), fetchedAt: String(c.fetchedAt), entries: new Map(Object.entries(c.entries ?? {})) };
}

/** The KEV catalog: cached if fetched within a day (or any age offline), else downloaded. */
export async function loadKev(http: Http | null, cacheDir: string, now: Date): Promise<Kev | null> {
  const file = kevCacheFile(cacheDir);
  const cached = readJsonFile(file);
  const fresh = cached?.fetchedAt && now.getTime() - Date.parse(cached.fetchedAt) < DAY;
  if (cached && (fresh || !http)) return kevFromCache(cached);
  if (!http) return null;
  try {
    const feed = await http.getJson(KEV_URL);
    if (!Array.isArray(feed?.vulnerabilities)) throw new Error('the KEV feed has no "vulnerabilities" array');
    const entries: Record<string, KevEntry> = {};
    for (const v of feed.vulnerabilities) {
      if (typeof v?.cveID !== 'string') continue;
      entries[v.cveID] = { dateAdded: String(v.dateAdded ?? ''), vulnerabilityName: String(v.vulnerabilityName ?? ''), knownRansomwareCampaignUse: String(v.knownRansomwareCampaignUse ?? '') };
    }
    const data = { catalogVersion: String(feed.catalogVersion ?? '?'), dateReleased: feed.dateReleased ?? null, fetchedAt: now.toISOString(), entries };
    try {
      writeJsonFile(file, data);
    } catch {
      /* cache only */
    }
    return kevFromCache(data);
  } catch (e: any) {
    if (cached) return { ...kevFromCache(cached), note: `KEV download failed (${e?.message ?? e}); using the cached catalog from ${cached.fetchedAt}` };
    throw e;
  }
}

export type Scored = { severity: Severity; score: number | null; basis: string };

const LABEL: Record<string, Severity> = { CRITICAL: 'CRITICAL', HIGH: 'HIGH', MODERATE: 'MEDIUM', MEDIUM: 'MEDIUM', LOW: 'LOW' };

export function bandFor(score: number): Severity {
  return score >= 9 ? 'CRITICAL' : score >= 7 ? 'HIGH' : score >= 4 ? 'MEDIUM' : 'LOW';
}

/** CVSS ≥ 9 CRITICAL, ≥ 7 HIGH, ≥ 4 MEDIUM, else LOW; v3 vectors are scored, else the advisory's label is used. */
export function scoreVuln(v: OsvVuln): Scored {
  let best: number | null = null;
  let version = '';
  for (const s of v.severity ?? []) {
    if (s.type !== 'CVSS_V3') continue;
    const n = cvss3Score(s.score);
    if (n !== null && (best === null || n > best)) {
      best = n;
      version = /^CVSS:(3\.[01])/.exec(s.score)?.[1] ?? '3';
    }
  }
  if (best !== null) return { severity: bandFor(best), score: best, basis: `CVSS ${best.toFixed(1)} (v${version})` };
  const label = LABEL[String(v.database_specific?.severity ?? '').toUpperCase()];
  if (label) return { severity: label, score: null, basis: `advisory severity ${v.database_specific!.severity}` };
  if ((v.severity ?? []).some((s) => s.type === 'CVSS_V4')) return { severity: 'MEDIUM', score: null, basis: 'CVSS v4 only (not scored by snowy)' };
  return { severity: 'MEDIUM', score: null, basis: 'no severity published' };
}

/** Fixed versions for one package from the affected ranges. */
export function fixedVersions(v: OsvVuln, ecosystem: string, name: string, norm: (s: string) => string = (s) => s): string[] {
  const out = new Set<string>();
  for (const a of v.affected ?? []) {
    if (a.package?.ecosystem !== ecosystem || norm(a.package?.name ?? '') !== norm(name)) continue;
    for (const r of a.ranges ?? []) for (const e of r.events ?? []) if (e.fixed) out.add(e.fixed);
  }
  return [...out];
}
