// CVSS v3.0/v3.1 base score from a vector string. OSV records carry vectors, not
// scores. Formula and Roundup from the CVSS v3.1 specification §7.1 and Appendix A
// (https://www.first.org/cvss/v3.1/specification-document). CVSS v4 vectors are not
// scored here (v4 needs the full macrovector lookup table); callers fall back to the
// advisory's own severity label.

const W: Record<string, Record<string, number>> = {
  AV: { N: 0.85, A: 0.62, L: 0.55, P: 0.2 },
  AC: { L: 0.77, H: 0.44 },
  UI: { N: 0.85, R: 0.62 },
  C: { H: 0.56, L: 0.22, N: 0 },
  I: { H: 0.56, L: 0.22, N: 0 },
  A: { H: 0.56, L: 0.22, N: 0 },
};

function roundup(x: number): number {
  const i = Math.round(x * 100000);
  return i % 10000 === 0 ? i / 100000 : (Math.floor(i / 10000) + 1) / 10;
}

/** Base score 0.0–10.0, or null when the vector isn't a complete CVSS 3.x vector. */
export function cvss3Score(vector: string): number | null {
  const m = /^CVSS:3\.[01]\/(.*)$/.exec(vector.trim());
  if (!m) return null;
  const v: Record<string, string> = {};
  for (const part of m[1].split('/')) {
    const [k, val] = part.split(':');
    if (k && val) v[k] = val;
  }
  const scope = v.S;
  if (scope !== 'U' && scope !== 'C') return null;
  const pr = v.PR === 'N' ? 0.85 : v.PR === 'L' ? (scope === 'C' ? 0.68 : 0.62) : v.PR === 'H' ? (scope === 'C' ? 0.5 : 0.27) : undefined;
  const get = (k: string): number | undefined => W[k][v[k]];
  const [av, ac, ui, c, i, a] = ['AV', 'AC', 'UI', 'C', 'I', 'A'].map(get);
  if ([av, ac, ui, c, i, a, pr].some((x) => x === undefined)) return null;
  const iss = 1 - (1 - c!) * (1 - i!) * (1 - a!);
  const impact = scope === 'U' ? 6.42 * iss : 7.52 * (iss - 0.029) - 3.25 * Math.pow(iss - 0.02, 15);
  const exploitability = 8.22 * av! * ac! * pr! * ui!;
  if (impact <= 0) return 0;
  return scope === 'U' ? roundup(Math.min(impact + exploitability, 10)) : roundup(Math.min(1.08 * (impact + exploitability), 10));
}
