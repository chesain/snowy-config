// The "Review tools" section of `snowy doctor`: optional scanners on PATH, the KEV
// cache age, and which cross-model reviewers are installed. Read-only: it creates no
// cache folder and runs nothing but `uv audit --help`.
import type { ScanTools } from '../scan/tools.ts';
import { kevCacheAge } from '../scan/osv.ts';

export type ReviewToolsStatus = {
  limited: string | null;
  scanners: { name: string; path: string | null; note?: string }[];
  kev: { ageHours: number | null; catalogVersion: string | null };
  reviewers: { name: string; path: string | null }[];
};

export async function reviewToolsStatus(tools: ScanTools | null, cacheDir: string, now: Date): Promise<ReviewToolsStatus> {
  const which = tools?.which ?? (() => null);
  const scanners: ReviewToolsStatus['scanners'] = ['gitleaks', 'betterleaks', 'opengrep', 'npm', 'uv'].map((name) => ({ name, path: which(name) }));
  const uv = scanners.find((s) => s.name === 'uv')!;
  if (uv.path && tools) {
    try {
      const r = await tools.exec('uv', ['audit', '--help'], { cwd: '/', timeoutMs: 15_000 });
      uv.note = r.code === 0 ? 'uv audit available' : 'this uv has no `uv audit` (uv audit skipped)';
    } catch {
      uv.note = '`uv audit --help` failed (uv audit skipped)';
    }
  }
  const kev = kevCacheAge(cacheDir, now);
  return {
    limited: tools?.limited ?? (tools ? null : 'no tools'),
    scanners,
    kev: { ageHours: kev ? Math.max(0, Math.round(kev.ageMs / 3_600_000)) : null, catalogVersion: kev?.catalogVersion ?? null },
    reviewers: ['codex', 'claude', 'agy'].map((name) => ({ name, path: which(name) })),
  };
}

export function formatReviewTools(r: ReviewToolsStatus): string[] {
  const out = ['Review tools (snowy scan, snowy review)'];
  if (r.limited) out.push(`   info  ${r.limited}: tools not looked up`);
  const on = r.scanners.filter((s) => s.path);
  const off = r.scanners.filter((s) => !s.path);
  out.push(`   info  optional scanners on PATH: ${on.map((s) => (s.note ? `${s.name} (${s.note})` : s.name)).join(', ') || 'none'}${off.length ? `; absent: ${off.map((s) => s.name).join(', ')}` : ''}`);
  if (r.kev.ageHours === null) out.push('   info  CISA KEV cache: none yet (fetched on the next `snowy scan deps`)');
  else out.push(`   ${r.kev.ageHours < 24 ? 'ok  ' : 'info'}  CISA KEV cache: ${r.kev.ageHours} h old, catalog ${r.kev.catalogVersion}${r.kev.ageHours >= 24 ? ' (refreshed on the next scan)' : ''}`);
  const rv = r.reviewers.filter((x) => x.path).map((x) => x.name);
  const missing = r.reviewers.filter((x) => !x.path).map((x) => x.name);
  out.push(`   ${rv.length >= 2 || r.limited ? 'ok  ' : 'WARN'}  cross-model reviewers: ${rv.join(', ') || 'none'}${missing.length ? `; absent: ${missing.join(', ')}` : ''}${!r.limited && rv.length < 2 ? ' (a cross-family review needs both codex and claude)' : ''}`);
  return out;
}
