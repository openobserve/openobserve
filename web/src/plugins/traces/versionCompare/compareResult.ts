// compareResult.ts
import type { LLMKPI } from "../composables/useLLMInsights";
import type { MetricDelta } from "@/services/gen-ai-agent-mapping.service";
import { MIN_SAMPLE, BOOTSTRAP_ITERS, CI_LEVEL } from "./constants";
import type { CompareWindows } from "./windows";
import {
  proportionDiffCI,
  bootstrapDiffCI,
  bootstrapPercentilesDiffCI,
  sortedPercentile,
  mean,
  classifyVerdict,
  type DiffCI,
  type Verdict,
} from "./stats";

export type MetricKey = "volume" | "errorRate" | "p50" | "p95" | "p99" | "cost";
export interface MetricResult {
  key: MetricKey;
  a: number;
  b: number;
  deltaPct: number | null;
  ci: DiffCI | null;
  verdict: Verdict;
  flagged: boolean;
  associative: boolean;
}
export interface CompareResult {
  metrics: MetricResult[];
  enoughSample: boolean;
  nA: number;
  nB: number;
}

// Percentage change FROM the baseline A TO the newer B — the view is framed
// "from {a} to {b}", so the delta must be (B − A) / A. (Was (A − B) / B, which
// reported the change backwards: a latency rise A→B showed as a negative %.)
const pct = (a: number, b: number) => (a === 0 ? null : ((b - a) / a) * 100);

export function buildCompareResult(
  kpiA: LLMKPI,
  kpiB: LLMKPI,
  samplesA: { durations: number[]; costs: number[] },
  samplesB: { durations: number[]; costs: number[] },
  windows: CompareWindows,
  seed: number,
): CompareResult {
  const nA = kpiA.traceCount,
    nB = kpiB.traceCount;
  const enoughSample = nA >= MIN_SAMPLE && nB >= MIN_SAMPLE;
  const associative = windows.mode !== "sameWallClock";
  // A raw-sample fetch can come back empty (network hiccup, transient error
  // swallowed upstream into `{durations:[],costs:[]}`) even when traceCount
  // clears MIN_SAMPLE. Bootstrap CIs over an empty array degenerate to delta
  // 0 / CI [0,0] — a confident "nochange" that isn't earned. Gate the
  // bootstrap-backed metrics on sample presence, independent of enoughSample.
  const finiteDurA = samplesA.durations.every(Number.isFinite);
  const finiteDurB = samplesB.durations.every(Number.isFinite);
  const hasDurationSamples =
    samplesA.durations.length > 0 && samplesB.durations.length > 0 && finiteDurA && finiteDurB;
  const hasCostSamples =
    samplesA.costs.length > 0 &&
    samplesB.costs.length > 0 &&
    samplesA.costs.every(Number.isFinite) &&
    samplesB.costs.every(Number.isFinite);
  const hoursA = Math.max(1e-9, (windows.a.end - windows.a.start) / 3_600_000_000);
  const hoursB = Math.max(1e-9, (windows.b.end - windows.b.start) / 3_600_000_000);

  const errRateA = nA ? kpiA.errorCount / nA : 0;
  const errRateB = nB ? kpiB.errorCount / nB : 0;
  const costPerA = nA ? kpiA.totalCost / nA : 0;
  const costPerB = nB ? kpiB.totalCost / nB : 0;
  const volA = kpiA.traceCount / hoursA,
    volB = kpiB.traceCount / hoursB;

  const sortedDurA = finiteDurA
    ? Float64Array.from(samplesA.durations).sort()
    : new Float64Array(0);
  const sortedDurB = finiteDurB
    ? Float64Array.from(samplesB.durations).sort()
    : new Float64Array(0);
  const errCI = proportionDiffCI(kpiA.errorCount, nA, kpiB.errorCount, nB);
  const [p50CI, p95CI] = hasDurationSamples
    ? bootstrapPercentilesDiffCI(
        samplesA.durations,
        samplesB.durations,
        [0.5, 0.95],
        BOOTSTRAP_ITERS,
        CI_LEVEL,
        seed,
      )
    : [null, null];
  const costCI = hasCostSamples
    ? bootstrapDiffCI(samplesA.costs, samplesB.costs, mean, BOOTSTRAP_ITERS, CI_LEVEL, seed + 2)
    : null;

  const metrics: MetricResult[] = [
    {
      key: "volume",
      a: volA,
      b: volB,
      deltaPct: pct(volA, volB),
      ci: null,
      verdict: "nochange",
      flagged: false,
      associative,
    },
    {
      key: "errorRate",
      a: errRateA,
      b: errRateB,
      deltaPct: pct(errRateA, errRateB),
      ci: errCI,
      verdict: classifyVerdict(errCI, "up-worse", enoughSample),
      flagged: true,
      associative,
    },
    {
      key: "p50",
      a: sortedPercentile(sortedDurA, 0.5),
      b: sortedPercentile(sortedDurB, 0.5),
      deltaPct: null,
      ci: p50CI,
      verdict: p50CI ? classifyVerdict(p50CI, "up-worse", enoughSample) : "insufficient",
      flagged: true,
      associative,
    },
    {
      key: "p95",
      a: sortedPercentile(sortedDurA, 0.95),
      b: sortedPercentile(sortedDurB, 0.95),
      deltaPct: null,
      ci: p95CI,
      verdict: p95CI ? classifyVerdict(p95CI, "up-worse", enoughSample) : "insufficient",
      flagged: true,
      associative,
    },
    {
      key: "cost",
      a: costPerA,
      b: costPerB,
      deltaPct: pct(costPerA, costPerB),
      ci: costCI,
      verdict: costCI ? classifyVerdict(costCI, "up-worse", enoughSample) : "insufficient",
      flagged: true,
      associative,
    },
    {
      key: "p99",
      a: sortedPercentile(sortedDurA, 0.99),
      b: sortedPercentile(sortedDurB, 0.99),
      deltaPct: null,
      ci: null,
      verdict: "nochange",
      flagged: true,
      associative,
    },
  ];
  // Backfill deltaPct from a/b for every metric that didn't set it inline (p50/
  // p95 defer it to here; p99 has no CI but is still colored by direction), so
  // the strip can color EVERY metric by the sign of its change.
  metrics.forEach((m) => {
    if (m.deltaPct === null) m.deltaPct = pct(m.a, m.b);
  });
  return { metrics, enoughSample, nA, nB };
}

/**
 * Map a backend `MetricDelta` (sketch-endpoint response) into a `DiffCI` for
 * `classifyVerdict`. Field names are the wire names verbatim —
 * `{a,b,delta,lo,hi,straddles_zero,insufficient}` (see
 * `o2_enterprise/.../agent_signals/compare.rs`).
 */
function diffCIFromMetricDelta(md: MetricDelta): DiffCI {
  return { delta: md.delta, lower: md.lo, upper: md.hi, straddlesZero: md.straddles_zero };
}

/**
 * Build the p50/p95/p99/cost MetricResults from the sketch-compare endpoint
 * response, keeping error-rate + volume computed from KPI exactly as the
 * raw-sample path does (C2 — the endpoint does not return error-rate).
 *
 * @param endpoint the `{p50,p95,p99,cost}` response from
 *   `compareAgentVersions`. p99 stays display-only (no verdict) per spec,
 *   even though the endpoint now supplies its a/b/delta.
 */
export function buildCompareResultFromEndpoint(
  kpiA: LLMKPI,
  kpiB: LLMKPI,
  endpoint: { p50: MetricDelta; p95: MetricDelta; p99: MetricDelta; cost: MetricDelta },
  windows: CompareWindows,
): CompareResult {
  const nA = kpiA.traceCount,
    nB = kpiB.traceCount;
  const enoughSample = nA >= MIN_SAMPLE && nB >= MIN_SAMPLE;
  const associative = windows.mode !== "sameWallClock";
  const hoursA = Math.max(1e-9, (windows.a.end - windows.a.start) / 3_600_000_000);
  const hoursB = Math.max(1e-9, (windows.b.end - windows.b.start) / 3_600_000_000);

  const errRateA = nA ? kpiA.errorCount / nA : 0;
  const errRateB = nB ? kpiB.errorCount / nB : 0;
  const volA = kpiA.traceCount / hoursA,
    volB = kpiB.traceCount / hoursB;

  const errCI = proportionDiffCI(kpiA.errorCount, nA, kpiB.errorCount, nB);

  const p50 = endpoint.p50,
    p95 = endpoint.p95,
    p99 = endpoint.p99,
    cost = endpoint.cost;
  const p50CI = diffCIFromMetricDelta(p50);
  const p95CI = diffCIFromMetricDelta(p95);
  const costCI = diffCIFromMetricDelta(cost);

  const metrics: MetricResult[] = [
    {
      key: "volume",
      a: volA,
      b: volB,
      deltaPct: pct(volA, volB),
      ci: null,
      verdict: "nochange",
      flagged: false,
      associative,
    },
    {
      key: "errorRate",
      a: errRateA,
      b: errRateB,
      deltaPct: pct(errRateA, errRateB),
      ci: errCI,
      verdict: classifyVerdict(errCI, "up-worse", enoughSample),
      flagged: true,
      associative,
    },
    {
      key: "p50",
      a: p50.a,
      b: p50.b,
      deltaPct: pct(p50.a, p50.b),
      ci: p50.insufficient ? null : p50CI,
      verdict: p50.insufficient ? "insufficient" : classifyVerdict(p50CI, "up-worse", enoughSample),
      flagged: true,
      associative,
    },
    {
      key: "p95",
      a: p95.a,
      b: p95.b,
      deltaPct: pct(p95.a, p95.b),
      ci: p95.insufficient ? null : p95CI,
      verdict: p95.insufficient ? "insufficient" : classifyVerdict(p95CI, "up-worse", enoughSample),
      flagged: true,
      associative,
    },
    {
      key: "cost",
      a: cost.a,
      b: cost.b,
      deltaPct: pct(cost.a, cost.b),
      ci: cost.insufficient ? null : costCI,
      verdict: cost.insufficient
        ? "insufficient"
        : classifyVerdict(costCI, "up-worse", enoughSample),
      flagged: true,
      associative,
    },
    {
      key: "p99",
      a: p99.a,
      b: p99.b,
      deltaPct: pct(p99.a, p99.b),
      ci: null,
      verdict: "nochange",
      flagged: true,
      associative,
    },
  ];
  return { metrics, enoughSample, nA, nB };
}

/** Latency/cost is usable from the endpoint when none of p50/p95/cost report
 * `insufficient` and the arm produced no transport error. p99 is
 * display-only and does not gate the fallback decision. */
export function endpointHasSufficientLatencyAndCost(endpoint: {
  p50: MetricDelta;
  p95: MetricDelta;
  cost: MetricDelta;
}): boolean {
  // Gate on p95 (the headline latency metric) only. p50 can legitimately be
  // `insufficient` when its density probe degenerates on tightly-clustered data
  // (it still carries a valid point estimate) — that must NOT discard the whole
  // endpoint result and trigger the expensive raw-sample + bootstrap fallback
  // (a ~3s synchronous block). If p95 came back from the merged sketch, the
  // endpoint path is good; p50/cost render their own point/insufficient state.
  return !endpoint.p95.insufficient;
}
