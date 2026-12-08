// A small unified diff (LCS over lines) for --dry-run output. No dependencies.

type Line = { t: ' ' | '-' | '+'; s: string };

function lines(text: string): string[] {
  if (text === '') return [];
  const l = text.split('\n');
  if (l[l.length - 1] === '') l.pop();
  return l;
}

function diffLines(A: string[], B: string[]): Line[] {
  let pre = 0;
  while (pre < A.length && pre < B.length && A[pre] === B[pre]) pre++;
  let suf = 0;
  while (suf < A.length - pre && suf < B.length - pre && A[A.length - 1 - suf] === B[B.length - 1 - suf]) suf++;
  const a = A.slice(pre, A.length - suf);
  const b = B.slice(pre, B.length - suf);
  const out: Line[] = A.slice(0, pre).map((s) => ({ t: ' ' as const, s }));
  const n = a.length;
  const m = b.length;
  if (n * m > 25_000_000) {
    for (const s of a) out.push({ t: '-', s });
    for (const s of b) out.push({ t: '+', s });
  } else {
    const L = new Uint32Array((n + 1) * (m + 1));
    const w = m + 1;
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        L[i * w + j] = a[i] === b[j] ? L[(i + 1) * w + j + 1] + 1 : Math.max(L[(i + 1) * w + j], L[i * w + j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (a[i] === b[j]) {
        out.push({ t: ' ', s: a[i] });
        i++;
        j++;
      } else if (L[(i + 1) * w + j] >= L[i * w + j + 1]) {
        out.push({ t: '-', s: a[i++] });
      } else {
        out.push({ t: '+', s: b[j++] });
      }
    }
    while (i < n) out.push({ t: '-', s: a[i++] });
    while (j < m) out.push({ t: '+', s: b[j++] });
  }
  for (const s of A.slice(A.length - suf)) out.push({ t: ' ', s });
  return out;
}

export function unifiedDiff(before: string, after: string, aName: string, bName: string, context = 3): string {
  if (before === after) return '';
  const ops = diffLines(lines(before), lines(after));
  // line numbers (1-based) of each op in a and b
  const aNo: number[] = [];
  const bNo: number[] = [];
  let ai = 1;
  let bi = 1;
  for (const op of ops) {
    aNo.push(ai);
    bNo.push(bi);
    if (op.t !== '+') ai++;
    if (op.t !== '-') bi++;
  }
  const changed = ops.map((o, k) => (o.t !== ' ' ? k : -1)).filter((k) => k >= 0);
  const hunks: [number, number][] = [];
  for (const k of changed) {
    const start = Math.max(0, k - context);
    const end = Math.min(ops.length - 1, k + context);
    const last = hunks[hunks.length - 1];
    if (last && start <= last[1] + 1) last[1] = Math.max(last[1], end);
    else hunks.push([start, end]);
  }
  const out = [`--- ${aName}`, `+++ ${bName}`];
  for (const [s, e] of hunks) {
    const slice = ops.slice(s, e + 1);
    const aLen = slice.filter((o) => o.t !== '+').length;
    const bLen = slice.filter((o) => o.t !== '-').length;
    const aStart = aLen ? aNo[s] : aNo[s] - 1;
    const bStart = bLen ? bNo[s] : bNo[s] - 1;
    out.push(`@@ -${aStart},${aLen} +${bStart},${bLen} @@`);
    for (const o of slice) out.push(o.t + o.s);
  }
  return out.join('\n') + '\n';
}
