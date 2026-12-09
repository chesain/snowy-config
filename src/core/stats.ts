// Nearest-rank percentiles, for the hook latency in doctor, the bench and snapshot timings.

export type Latency = { n: number; p50: number | null; p95: number | null };

/** The p-quantile (0–1) of an ascending list, by nearest rank; null when the list is empty. */
export function percentile(sorted: number[], p: number): number | null {
  return sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)] : null;
}

export function latency(ms: number[]): Latency {
  const s = [...ms].sort((a, b) => a - b);
  return { n: s.length, p50: percentile(s, 0.5), p95: percentile(s, 0.95) };
}
