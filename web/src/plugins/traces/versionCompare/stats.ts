// stats.ts (part 1 — proportions + classifier)
import { CI_LEVEL } from "./constants";

export interface DiffCI {
  delta: number;
  lower: number;
  upper: number;
  straddlesZero: boolean;
}

// z for a two-sided (1-level) tail. 0.90 → 1.6449.
function zFor(level: number): number {
  // rational approximation (Acklam) of the inverse normal CDF at (1+level)/2
  const p = (1 + level) / 2;
  const a = [
    -39.6968302866538, 220.946098424521, -275.928510446969, 138.357751867269, -30.6647980661472,
    2.50662827745924,
  ];
  const b = [
    -54.4760987982241, 161.585836858041, -155.698979859887, 66.8013118877197, -13.2806815528857,
  ];
  const c = [
    -7.78489400243029e-3, -0.322396458041136, -2.40075827716184, -2.54973253934373,
    4.37466414146497, 2.93816398269878,
  ];
  const d = [7.78469570904146e-3, 0.32246712907004, 2.445134137143, 3.75440866190742];
  const plow = 0.02425,
    phigh = 1 - plow;
  let q, r;
  if (p < plow) {
    q = Math.sqrt(-2 * Math.log(p));
    return (
      (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
      ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1)
    );
  }
  if (p <= phigh) {
    q = p - 0.5;
    r = q * q;
    return (
      ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) /
      (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1)
    );
  }
  q = Math.sqrt(-2 * Math.log(1 - p));
  return (
    -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
    ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1)
  );
}

// Single-proportion Wilson score interval [lo, hi].
function wilson(x: number, n: number, z: number): [number, number] {
  if (n === 0) return [0, 1];
  const phat = x / n;
  const denom = 1 + (z * z) / n;
  const centre = phat + (z * z) / (2 * n);
  const margin = z * Math.sqrt((phat * (1 - phat) + (z * z) / (4 * n)) / n);
  return [(centre - margin) / denom, (centre + margin) / denom];
}

// Newcombe method for the difference p_a - p_b.
export function proportionDiffCI(
  errA: number,
  nA: number,
  errB: number,
  nB: number,
  level = CI_LEVEL,
): DiffCI {
  const z = zFor(level);
  const [l1, u1] = wilson(errA, nA, z);
  const [l2, u2] = wilson(errB, nB, z);
  const pa = nA ? errA / nA : 0;
  const pb = nB ? errB / nB : 0;
  const delta = pa - pb;
  const lower = delta - Math.sqrt((pa - l1) ** 2 + (u2 - pb) ** 2);
  const upper = delta + Math.sqrt((u1 - pa) ** 2 + (pb - l2) ** 2);
  return { delta, lower, upper, straddlesZero: lower <= 0 && upper >= 0 };
}

export type MetricDir = "up-worse" | "neutral";
export type Verdict = "higher" | "lower" | "nochange" | "insufficient";

// The verdict describes the NEWER version B relative to the baseline A (the view
// is framed "from A to B"). The CI delta is oriented A − B, so `ci.lower > 0`
// means A > B — i.e. B is LOWER than A → verdict "lower". `ci.upper < 0` means
// A < B → B is HIGHER → "higher". (Returning "higher" for A>B, as before, labelled
// a latency/cost regression as an improvement.)
export function classifyVerdict(ci: DiffCI, dir: MetricDir, enoughSample: boolean): Verdict {
  if (!enoughSample) return "insufficient";
  if (dir === "neutral") return "nochange";
  if (ci.straddlesZero) return "nochange";
  return ci.lower > 0 ? "lower" : "higher";
}

// stats.ts (part 2 — percentile/mean/bootstrap)
export function sortedPercentile(sorted: ArrayLike<number>, q: number): number {
  if (sorted.length === 0) return 0;
  const idx = q * (sorted.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

export function percentile(xs: number[], q: number): number {
  if (xs.length === 0) return 0;
  return sortedPercentile(Float64Array.from(xs).sort(), q);
}

export function mean(xs: number[]): number {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0;
}
export type Estimator = (xs: number[]) => number;

function hasNonFinite(xs: ArrayLike<number>): boolean {
  for (let i = 0; i < xs.length; i++) {
    if (!Number.isFinite(xs[i])) return true;
  }
  return false;
}

const ZERO_CI: DiffCI = { delta: 0, lower: 0, upper: 0, straddlesZero: true };

// deterministic LCG so tests are reproducible under a seed
function lcg(seed: number) {
  let s = seed >>> 0;
  return () => (s = (s * 1664525 + 1013904223) >>> 0) / 0x100000000;
}

function resampleEstimate(xs: number[], buf: number[], est: Estimator, rnd: () => number): number {
  const n = xs.length;
  for (let i = 0; i < n; i++) buf[i] = xs[(rnd() * n) | 0];
  return est(buf);
}

interface QuantilePlan {
  ranks: Int32Array;
  loIdx: Int32Array;
  hiIdx: Int32Array;
  frac: Float64Array;
}

function buildQuantilePlan(n: number, qs: readonly number[]): QuantilePlan {
  const rawLo = new Int32Array(qs.length);
  const rawHi = new Int32Array(qs.length);
  const frac = new Float64Array(qs.length);
  const rankSet = new Set<number>();
  for (let k = 0; k < qs.length; k++) {
    const idx = qs[k] * (n - 1);
    const lo = Math.floor(idx);
    const hi = Math.ceil(idx);
    rawLo[k] = lo;
    rawHi[k] = hi;
    frac[k] = idx - lo;
    rankSet.add(lo);
    rankSet.add(hi);
  }
  const ranks = Int32Array.from([...rankSet].sort((a, b) => a - b));
  const rankPos = new Map<number, number>();
  for (let r = 0; r < ranks.length; r++) rankPos.set(ranks[r], r);
  const loIdx = new Int32Array(qs.length);
  const hiIdx = new Int32Array(qs.length);
  for (let k = 0; k < qs.length; k++) {
    loIdx[k] = rankPos.get(rawLo[k])!;
    hiIdx[k] = rankPos.get(rawHi[k])!;
  }
  return { ranks, loIdx, hiIdx, frac };
}

/** The sample in order, and the position each original index took in it. */
function rankSample(xs: ArrayLike<number>): { sorted: Float64Array; rankOf: Int32Array } {
  const order = Int32Array.from(xs, (_, i) => i).sort((a, b) => xs[a] - xs[b]);
  const sorted = new Float64Array(xs.length);
  const rankOf = new Int32Array(xs.length);
  for (let r = 0; r < order.length; r++) {
    sorted[r] = xs[order[r]];
    rankOf[order[r]] = r;
  }
  return { sorted, rankOf };
}

// Counting-sort distinct integer ranks first avoids losing shared lower ranks across overlapping quantiles.
// A draw picks an original index, as `bootstrapDiffCI` does, so one seed gives one interval in both.
function sampleSortedRanks(
  sorted: Float64Array,
  rankOf: Int32Array,
  counts: Int32Array,
  ranks: Int32Array,
  rankVals: Float64Array,
  state: number,
): number {
  const n = sorted.length;
  const scale = n / 0x100000000;
  let s = state | 0;
  counts.fill(0);
  for (let i = 0; i < n; i++) {
    s = (Math.imul(s, 1664525) + 1013904223) | 0;
    counts[rankOf[((s >>> 0) * scale) | 0]]++;
  }

  let acc = 0;
  let r = 0;
  const rLen = ranks.length;
  let need = ranks[0];
  for (let i = 0; i < n; i++) {
    acc += counts[i];
    if (acc > need) {
      const v = sorted[i];
      do {
        rankVals[r++] = v;
        if (r === rLen) return s;
        need = ranks[r];
      } while (acc > need);
    }
  }
  return s;
}

/** Exact deterministic bootstrap CIs for multiple quantiles via O(iters * (nA + nB)) index counting. */
export function bootstrapPercentilesDiffCI(
  sampleA: ArrayLike<number>,
  sampleB: ArrayLike<number>,
  qs: readonly number[],
  iters: number,
  level: number,
  seed: number,
): DiffCI[] {
  if (qs.length === 0) return [];
  if (
    sampleA.length === 0 ||
    sampleB.length === 0 ||
    iters <= 0 ||
    hasNonFinite(sampleA) ||
    hasNonFinite(sampleB)
  ) {
    return qs.map(() => ({ ...ZERO_CI }));
  }

  const { sorted: sortedA, rankOf: rankOfA } = rankSample(sampleA);
  const { sorted: sortedB, rankOf: rankOfB } = rankSample(sampleB);
  const planA = buildQuantilePlan(sortedA.length, qs);
  const planB = buildQuantilePlan(sortedB.length, qs);
  const countsA = new Int32Array(sortedA.length);
  const countsB = new Int32Array(sortedB.length);
  const rankValsA = new Float64Array(planA.ranks.length);
  const rankValsB = new Float64Array(planB.ranks.length);
  const qLen = qs.length;
  const diffsByQ = Array.from({ length: qLen }, () => new Float64Array(iters));
  let state = seed | 0;

  for (let i = 0; i < iters; i++) {
    state = sampleSortedRanks(sortedA, rankOfA, countsA, planA.ranks, rankValsA, state);
    state = sampleSortedRanks(sortedB, rankOfB, countsB, planB.ranks, rankValsB, state);
    for (let k = 0; k < qLen; k++) {
      const aLo = rankValsA[planA.loIdx[k]];
      const aVal = aLo + (rankValsA[planA.hiIdx[k]] - aLo) * planA.frac[k];
      const bLo = rankValsB[planB.loIdx[k]];
      const bVal = bLo + (rankValsB[planB.hiIdx[k]] - bLo) * planB.frac[k];
      diffsByQ[k][i] = aVal - bVal;
    }
  }

  const alpha = (1 - level) / 2;
  const results = new Array<DiffCI>(qLen);
  for (let k = 0; k < qLen; k++) {
    const diffs = diffsByQ[k];
    diffs.sort();
    const lower = sortedPercentile(diffs, alpha);
    const upper = sortedPercentile(diffs, 1 - alpha);
    const delta = sortedPercentile(sortedA, qs[k]) - sortedPercentile(sortedB, qs[k]);
    results[k] = { delta, lower, upper, straddlesZero: lower <= 0 && upper >= 0 };
  }
  return results;
}

export function bootstrapDiffCI(
  sampleA: number[],
  sampleB: number[],
  est: Estimator,
  iters: number,
  level: number,
  seed: number,
): DiffCI {
  if (
    sampleA.length === 0 ||
    sampleB.length === 0 ||
    iters <= 0 ||
    hasNonFinite(sampleA) ||
    hasNonFinite(sampleB)
  ) {
    return { ...ZERO_CI };
  }
  const diffs = new Float64Array(iters);
  if (est === mean) {
    const arrA = Float64Array.from(sampleA);
    const arrB = Float64Array.from(sampleB);
    const nA = arrA.length;
    const nB = arrB.length;
    const scaleA = nA / 0x100000000;
    const scaleB = nB / 0x100000000;
    let s = seed | 0;
    for (let i = 0; i < iters; i++) {
      let sumA = 0;
      for (let j = 0; j < nA; j++) {
        s = (Math.imul(s, 1664525) + 1013904223) | 0;
        sumA += arrA[((s >>> 0) * scaleA) | 0];
      }
      let sumB = 0;
      for (let j = 0; j < nB; j++) {
        s = (Math.imul(s, 1664525) + 1013904223) | 0;
        sumB += arrB[((s >>> 0) * scaleB) | 0];
      }
      diffs[i] = sumA / nA - sumB / nB;
    }
  } else {
    const rnd = lcg(seed);
    const bufA = new Array<number>(sampleA.length);
    const bufB = new Array<number>(sampleB.length);
    for (let i = 0; i < iters; i++) {
      diffs[i] =
        resampleEstimate(sampleA, bufA, est, rnd) - resampleEstimate(sampleB, bufB, est, rnd);
    }
  }
  diffs.sort();
  const alpha = (1 - level) / 2;
  const lower = sortedPercentile(diffs, alpha);
  const upper = sortedPercentile(diffs, 1 - alpha);
  const delta = est(sampleA) - est(sampleB);
  return { delta, lower, upper, straddlesZero: lower <= 0 && upper >= 0 };
}
