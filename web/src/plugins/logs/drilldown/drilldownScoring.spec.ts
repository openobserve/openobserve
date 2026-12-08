// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

import { describe, expect, it } from "vitest";
import {
  NO_VALUE_LABEL,
  PATTERNS_FIELD,
  buildPatternsRow,
  buildRow,
  describeRules,
  evaluateTogether,
  formatCompact,
  formatDuration,
  parseBins,
  fillHistogram,
  parseHistogram,
  parseHistogramInterval,
  parsePatternsResponse,
  parseSideBatch,
  parseValueCompareRows,
  parseValueRows,
  pickTogetherPairs,
  rankRows,
  withFieldShares,
  parseBreakdownHistogram,
  epochUnitOf,
  isIdLike,
  type SideFieldStats,
  countTogether,
  sampleBinCounts,
  sampleFieldStats,
} from "./drilldownScoring";
import { computeBinSpec, type DrillDownBinSpec, type DrillDownCandidate } from "./drilldownSql";
import type { DrillDownRow } from "./types";

const cat = (name: string, pinned = false): DrillDownCandidate => ({
  name,
  kind: "categorical",
  numericType: false,
  pinned,
});

const stats = (patch: Partial<SideFieldStats>): SideFieldStats => {
  const n = patch.n ?? 100;
  const count = patch.count ?? n;
  return {
    n,
    count,
    coverage: n > 0 ? count / n : 0,
    topk: [],
    median: null,
    p90: null,
    p99: null,
    min: null,
    max: null,
    ...patch,
  };
};

const fullTopk = (prefix: string, count: number) =>
  Array.from({ length: 20 }, (_, i) => ({ value: `${prefix}${i}`, count }));

const row = (patch: Partial<DrillDownRow>): DrillDownRow => ({
  field: "f",
  kind: "categorical",
  score: null,
  selectionCoverage: 1,
  baselineCoverage: 1,
  values: [],
  bins: [],
  binsLoading: false,
  pinned: false,
  ...patch,
});

describe("parsing", () => {
  it("reads a side's top values, taking the NULL group as the field's missing rows", () => {
    const res = parseValueRows(
      [
        { value: "a", c: 60 },
        { value: "(no value)", c: 30 },
        { value: 500, c: "10" },
      ],
      200,
    );
    expect(res).toMatchObject({ n: 200, count: 170, coverage: 0.85, topkFull: false });
    expect(res.topk).toEqual([
      { value: "a", count: 60 },
      { value: "500", count: 10 },
    ]);
    expect(
      parseValueRows(
        Array.from({ length: 5 }, (_, i) => ({ value: `v${i}`, c: 1 })),
        9,
      ).topkFull,
    ).toBe(true);
  });

  it("tells the NULL group from a stored '(no value)' by the nv marker", () => {
    const res = parseValueRows(
      [
        { value: "(no value)", nv: false, c: 40 },
        { value: "(no value)", nv: true, c: 30 },
        { value: "a", nv: false, c: 20 },
      ],
      100,
    );
    expect(res).toMatchObject({ count: 70, coverage: 0.7 });
    expect(res.topk).toEqual([
      { value: "(no value)", count: 40 },
      { value: "a", count: 20 },
    ]);
  });

  it("splits a two-sided values query by series, with each side's total from the rows", () => {
    const totals = { ns: 10, nb: 200 };
    const res = parseValueCompareRows([
      { value: "b", series: "baseline", c: 150, ...totals },
      { value: "a", series: "selection", c: 8, ...totals },
      { value: "(no value)", series: "selection", c: 2, ...totals },
      { value: "a", series: "baseline", c: 10, ...totals },
    ]);
    expect(res.selection).toMatchObject({ n: 10, count: 8, coverage: 0.8, topkFull: false });
    expect(res.selection.topk).toEqual([{ value: "a", count: 8 }]);
    expect(res.baseline).toMatchObject({ n: 200, count: 200, topkFull: false });
    expect(res.baseline.topk).toEqual([
      { value: "b", count: 150 },
      { value: "a", count: 10 },
    ]);
    expect(parseValueCompareRows([]).selection).toMatchObject({ n: 0, topk: [] });
  });

  it("parses a positional batch row into per-field stats", () => {
    const fields: DrillDownCandidate[] = [
      { name: "latency", kind: "numeric", numericType: true, pinned: false },
    ];
    const res = parseSideBatch(
      { n: 200, c0: 200, m0: 12.5, q0: "40", r0: 90, lo0: 1, hi0: 300 },
      fields,
    );
    expect(res.n).toBe(200);
    expect(res.stats.latency).toMatchObject({
      median: 12.5,
      p90: 40,
      p99: 90,
      min: 1,
      max: 300,
      topk: [],
    });
  });

  it("treats a missing row as an empty side", () => {
    const res = parseSideBatch(undefined, [cat("host")]);
    expect(res.n).toBe(0);
    expect(res.stats.host.coverage).toBe(0);
  });

  it("parses histogram timestamps as UTC and sorts them", () => {
    expect(
      parseHistogram([
        { t: "2026-11-30T10:02:00", c: 4 },
        { t: "2026-11-30T10:01:00", c: "7" },
        { t: null, c: 1 },
      ]),
    ).toEqual([
      { ts: Date.UTC(2026, 10, 30, 10, 1) * 1000, count: 7 },
      { ts: Date.UTC(2026, 10, 30, 10, 2) * 1000, count: 4 },
    ]);
  });
});

describe("fillHistogram", () => {
  const S = 30_000_000;

  it("reads the server interval in seconds as µs", () => {
    expect(parseHistogramInterval({ histogram_interval: 30 })).toBe(S);
    expect(parseHistogramInterval({ histogram_interval: 0 })).toBeNull();
    expect(parseHistogramInterval({ hits: [] })).toBeNull();
  });

  it("zero-fills every bucket on the server grid across the range", () => {
    const range = { start: 10_000_000, end: 100_000_000 };
    expect(fillHistogram([{ ts: 60_000_000, count: 7 }], range, S)).toEqual([
      { ts: 0, count: 0 },
      { ts: S, count: 0 },
      { ts: 2 * S, count: 7 },
      { ts: 3 * S, count: 0 },
    ]);
  });

  it("keeps the buckets as they are without an interval or past the bucket cap", () => {
    const buckets = [{ ts: S, count: 1 }];
    expect(fillHistogram(buckets, { start: 0, end: 4 * S }, null)).toBe(buckets);
    expect(fillHistogram(buckets, { start: 0, end: 20_000 * S }, S)).toBe(buckets);
  });
});

describe("buildRow (categorical)", () => {
  it("computes shares of each side's total with a (no value) bucket", () => {
    const r = buildRow(
      cat("level"),
      stats({
        n: 100,
        count: 90,
        topk: [
          { value: "error", count: 60 },
          { value: "info", count: 30 },
        ],
      }),
      stats({
        n: 1000,
        count: 1000,
        topk: [
          { value: "info", count: 900 },
          { value: "error", count: 100 },
        ],
      }),
    );
    const byRaw = Object.fromEntries(r.values.map((v) => [String(v.raw), v]));
    expect(byRaw.error).toMatchObject({
      selectionShare: 0.6,
      baselineShare: 0.1,
      selectionCount: 60,
    });
    expect(byRaw.info).toMatchObject({ selectionShare: 0.3, baselineShare: 0.9 });
    expect(byRaw.null).toMatchObject({
      value: NO_VALUE_LABEL,
      selectionShare: 0.1,
      baselineShare: 0,
    });
    expect(r.score).toBeCloseTo(0.6);
    expect(r.values[0].raw).toBe("info");
  });

  it("keeps an empty-string value apart from the (no value) bucket", () => {
    const r = buildRow(
      cat("host"),
      stats({
        n: 100,
        count: 80,
        topk: [
          { value: "", count: 50 },
          { value: "a", count: 30 },
        ],
      }),
      null,
    );
    const empty = r.values.find((v) => v.raw === "");
    const missing = r.values.find((v) => v.raw === null);
    expect(empty).toMatchObject({ value: "", selectionShare: 0.5 });
    expect(missing).toMatchObject({ value: NO_VALUE_LABEL, selectionShare: 0.2 });
  });

  it("knows a missing value is exactly 0 when the other list is short", () => {
    const r = buildRow(
      cat("host"),
      stats({ topk: [{ value: "a", count: 100 }] }),
      stats({ topk: [{ value: "b", count: 100 }] }),
    );
    const a = r.values.find((v) => v.raw === "a");
    expect(a).toMatchObject({ baselineShare: 0, baselineCount: 0 });
    expect(a?.baselineBelow).toBeUndefined();
    expect(r.score).toBeCloseTo(1);
  });

  it("marks a value unknown below the side's smallest top-k count when the list is full", () => {
    const r = buildRow(
      cat("host"),
      stats({ n: 100, topk: [{ value: "rare", count: 50 }] }),
      stats({ n: 1000, topk: fullTopk("h", 5) }),
    );
    const rare = r.values.find((v) => v.raw === "rare");
    expect(rare).toMatchObject({ baselineShare: null, baselineCount: null, baselineBelow: 0.005 });
  });

  it("caps shown values and ranks by the larger share", () => {
    const r = buildRow(cat("host"), stats({ n: 1000, topk: fullTopk("h", 10) }), null);
    expect(r.values).toHaveLength(8);
  });

  it("has no score or baseline without a comparison", () => {
    const r = buildRow(cat("host"), stats({ topk: [{ value: "a", count: 100 }] }), null);
    expect(r.score).toBeNull();
    expect(r.baselineCoverage).toBeNull();
    expect(r.values[0]).toMatchObject({ selectionShare: 1, baselineShare: null });
  });

  it("scores at least the coverage difference", () => {
    const r = buildRow(
      cat("host"),
      stats({ n: 100, count: 100, topk: [{ value: "a", count: 100 }] }),
      stats({ n: 100, count: 20, topk: [{ value: "a", count: 20 }] }),
    );
    expect(r.score).toBeCloseTo(0.8);
  });
});

describe("buildRow (numeric)", () => {
  const latency: DrillDownCandidate = {
    name: "latency",
    kind: "numeric",
    numericType: true,
    pinned: false,
  };

  it("scores the relative median / p90 shift", () => {
    const r = buildRow(latency, stats({ median: 300, p90: 900 }), stats({ median: 100, p90: 300 }));
    expect(r.score).toBeCloseTo(0.5);
    expect(r.selectionMedian).toBe(300);
    expect(r.baselineMedian).toBe(100);
    expect(r.values).toEqual([]);
    expect(r.numericCapable).toBe(true);
  });

  it("treats two zero medians as no difference", () => {
    const r = buildRow(latency, stats({ median: 0, p90: 0 }), stats({ median: 0, p90: 0 }));
    expect(r.score).toBe(0);
  });
});

describe("rankRows", () => {
  it("puts pinned rows first in pinned order, then by score", () => {
    const ranked = rankRows(
      [
        row({ field: "a", score: 0.2 }),
        row({ field: "b", score: 0.9 }),
        row({ field: "p2", score: 0.1, pinned: true }),
        row({ field: "p1", score: 0.0, pinned: true }),
      ],
      ["p1", "p2"],
      true,
    );
    expect(ranked.map((r) => r.field)).toEqual(["p1", "p2", "b", "a"]);
  });

  it("drops rows with no coverage on any side unless pinned", () => {
    const ranked = rankRows(
      [
        row({ field: "empty", selectionCoverage: 0, baselineCoverage: 0 }),
        row({ field: "pinnedEmpty", selectionCoverage: 0, baselineCoverage: 0, pinned: true }),
        row({ field: "kept", selectionCoverage: 0, baselineCoverage: 0.2 }),
      ],
      ["pinnedEmpty"],
      true,
    );
    expect(ranked.map((r) => r.field)).toEqual(["pinnedEmpty", "kept"]);
  });

  it("keeps an empty row whose panel is already laid out", () => {
    const ranked = rankRows(
      [
        row({ field: "shown", selectionCoverage: 0, baselineCoverage: 0 }),
        row({ field: "stale", selectionCoverage: 0, baselineCoverage: 0 }),
      ],
      [],
      true,
      undefined,
      new Set(["shown"]),
    );
    expect(ranked.map((r) => r.field)).toEqual(["shown"]);
  });

  it("browses low-cardinality fields first, then numeric, then the rest", () => {
    const value = (raw: string) => ({
      value: raw,
      raw,
      selectionCount: 1,
      baselineCount: null,
      selectionShare: 0.5,
      baselineShare: null,
    });
    const ranked = rankRows(
      [
        row({ field: "single", values: [value("x")], selectionCoverage: 1 }),
        row({ field: "num", kind: "numeric", selectionCoverage: 1 }),
        row({ field: "lowCov", values: [value("a"), value("b")], selectionCoverage: 0.3 }),
        row({ field: "highCov", values: [value("a"), value("b")], selectionCoverage: 0.9 }),
        row({ field: "manyIds", values: [value("a"), value("b")], selectionCoverage: 1 }),
      ],
      [],
      false,
      new Map([["manyIds", 20]]),
    );
    expect(ranked.map((r) => r.field)).toEqual(["highCov", "lowCov", "num", "manyIds", "single"]);
  });
});

describe("bins", () => {
  it("maps bucket counts to shares of each side's total", () => {
    const bins = parseBins(
      { lo: 0, hi: 4, count: 4, log: false },
      [
        { b: 0, c: 5 },
        { b: 3, c: 5 },
      ],
      [
        { b: "1", c: 50 },
        { b: 9, c: 50 },
      ],
      10,
      100,
    );
    expect(bins).toEqual([
      { from: 0, to: 1, selectionShare: 0.5, baselineShare: 0 },
      { from: 1, to: 2, selectionShare: 0, baselineShare: 0.5 },
      { from: 2, to: 3, selectionShare: 0, baselineShare: 0 },
      { from: 3, to: 4, selectionShare: 0.5, baselineShare: 0.5, openEnd: true },
    ]);
  });

  it("converts log-domain edges back to field values", () => {
    const bins = parseBins({ lo: 0, hi: 2, count: 2, log: true }, [], [], 0, 0);
    expect(bins[0].from).toBeCloseTo(0);
    expect(bins[0].to).toBeCloseTo(9);
    expect(bins[1].to).toBeCloseTo(99);
  });
});

describe("together", () => {
  const v = (raw: string, s: number, b: number | null) => ({
    value: raw,
    raw,
    selectionCount: null,
    baselineCount: null,
    selectionShare: s,
    baselineShare: b,
  });

  it("picks the best value per field with a lift of at least 0.1, top 3", () => {
    const pairs = pickTogetherPairs(
      [
        row({ field: "a", values: [v("x", 0.9, 0.1), v("y", 0.95, 0.9)] }),
        row({ field: "b", values: [v("z", 0.5, 0.45)] }),
        row({ field: "c", values: [v("w", 0.7, 0.2)] }),
        row({ field: "d", values: [v("q", 0.6, 0.3)] }),
        row({ field: "e", values: [v("r", 0.6, 0.4)] }),
        row({ field: "n", kind: "numeric" }),
      ],
      (field) => field === "c",
    );
    expect(pairs.map((p) => [p.field, p.raw, p.numericType])).toEqual([
      ["a", "x", false],
      ["c", "w", true],
      ["d", "q", false],
    ]);
  });

  it("shows the group only when the joint share holds up", () => {
    const pairs = [
      { field: "a", raw: "x", value: "x", numericType: false, selectionShare: 0.9 },
      { field: "b", raw: "y", value: "y", numericType: false, selectionShare: 0.5 },
    ];
    expect(evaluateTogether(pairs, 45, 100, 10, 1000)).toEqual({
      pairs: [
        { field: "a", value: "x", raw: "x" },
        { field: "b", value: "y", raw: "y" },
      ],
      selectionShare: 0.45,
      baselineShare: 0.01,
    });
    expect(evaluateTogether(pairs, 30, 100, 10, 1000)).toBeNull();
    expect(evaluateTogether(pairs.slice(0, 1), 90, 100, 0, 1000)).toBeNull();
  });
});

describe("patterns", () => {
  it("parses templates, falling back to the description and merging duplicates", () => {
    expect(
      parsePatternsResponse({
        patterns: [
          { template: "a <*>", frequency: 3 },
          { description: "b", frequency: "2" },
          { template: "a <*>", frequency: 1 },
          { frequency: 9 },
        ],
        statistics: { total_logs_analyzed: 10 },
      }),
    ).toEqual({
      total: 10,
      patterns: [
        { value: "a <*>", count: 4 },
        { value: "b", count: 2 },
      ],
    });
  });

  it("returns nothing for empty or malformed responses", () => {
    expect(
      parsePatternsResponse({ patterns: [], statistics: { total_logs_analyzed: 5 } }),
    ).toBeNull();
    expect(parsePatternsResponse({ patterns: [{ template: "a", frequency: 1 }] })).toBeNull();
    expect(parsePatternsResponse(null)).toBeNull();
  });

  it("merges two sides into a scored row of template shares", () => {
    const r = buildPatternsRow(
      {
        total: 10,
        patterns: [
          { value: "timeout", count: 8 },
          { value: "ok", count: 2 },
        ],
      },
      {
        total: 100,
        patterns: [
          { value: "ok", count: 90 },
          { value: "timeout", count: 10 },
        ],
      },
    );
    expect(r).toMatchObject({ field: PATTERNS_FIELD, kind: "categorical", pinned: false });
    expect(r?.score).toBeCloseTo(0.7);
    const byRaw = Object.fromEntries((r?.values ?? []).map((v) => [String(v.raw), v]));
    expect(byRaw.timeout).toMatchObject({
      value: "timeout",
      selectionShare: 0.8,
      baselineShare: 0.1,
    });
    expect(byRaw.ok).toMatchObject({ selectionShare: 0.2, baselineShare: 0.9 });
  });

  it("knows a missing template is 0 when the other list covers every log", () => {
    const r = buildPatternsRow(
      { total: 10, patterns: [{ value: "new", count: 10 }] },
      { total: 100, patterns: [{ value: "old", count: 100 }] },
    );
    const fresh = r?.values.find((v) => v.raw === "new");
    expect(fresh).toMatchObject({ baselineShare: 0, baselineCount: 0 });
    expect(r?.score).toBe(1);
  });

  it("marks a missing template unknown when the other list leaves logs unaccounted", () => {
    const r = buildPatternsRow(
      { total: 10, patterns: [{ value: "new", count: 10 }] },
      {
        total: 100,
        patterns: [
          { value: "old", count: 60 },
          { value: "other", count: 4 },
        ],
      },
    );
    const fresh = r?.values.find((v) => v.raw === "new");
    expect(fresh).toMatchObject({ baselineShare: null, baselineCount: null, baselineBelow: 0.04 });
    expect(r?.baselineCoverage).toBeCloseTo(0.64);
  });

  it("is never picked for together pairs", () => {
    const r = buildPatternsRow(
      { total: 10, patterns: [{ value: "a", count: 10 }] },
      { total: 10, patterns: [{ value: "b", count: 10 }] },
    );
    expect(r).not.toBeNull();
    if (!r) return;
    expect(pickTogetherPairs([r], () => false)).toEqual([]);
  });
});

describe("bin edges", () => {
  it("rounds integer edges up so >= from AND < to stays exact", () => {
    const bins = parseBins({ lo: 0, hi: 10, count: 4, log: false }, [], [], 0, 0, true);
    expect(bins.map((b) => [b.from, b.to])).toEqual([
      [0, 3],
      [3, 5],
      [5, 8],
      [8, 10],
    ]);
  });

  it("trims float artefacts in log mode", () => {
    const bins = parseBins({ lo: 0, hi: Math.log10(1001), count: 3, log: true }, [], [], 0, 0);
    expect(bins[2].to).toBe(1000);
    expect(bins.every((b) => String(b.from).length < 16)).toBe(true);
  });
});

describe("describeRules", () => {
  const MIN = 60_000_000;
  const T0 = Date.UTC(2026, 10, 30, 9, 35) * 1000;
  const base = {
    range: { start: T0, end: T0 + 60 * MIN },
    selection: null,
    recentMid: T0 + 30 * MIN,
    baseFilter: "",
    errorText: null,
    slowField: null,
    slowThreshold: null,
    time: (us: number) => new Date(us / 1000).toISOString().slice(11, 16),
    words: {
      everythingElse: "everything else",
      notMatching: "not matching",
      faster90: "faster 90%",
      restOfRange: "rest of the range",
      beforeSelection: (span: string) => `before selection: ${span}`,
      beforeRange: "before the range",
    },
  };

  it("words each split and leaves browse mode without a rule", () => {
    expect(describeRules({ ...base, mode: "none" }).rule).toBeUndefined();
    expect(
      describeRules({
        ...base,
        mode: "brush",
        selection: { start: T0 + 31 * MIN, end: T0 + 37 * MIN },
      }).rule,
    ).toEqual({ selection: "10:06 → 10:12", baseline: "rest of the range" });
    expect(describeRules({ ...base, mode: "recent" }).rule).toEqual({
      selection: "10:05 → 10:35",
      baseline: "09:35 → 10:05",
    });
    expect(
      describeRules({ ...base, mode: "errors", errorText: "response_code ≥ 500" }).rule,
    ).toEqual({ selection: "response_code ≥ 500", baseline: "everything else" });
    expect(describeRules({ ...base, mode: "filter", baseFilter: " level = 'x' " }).rule).toEqual({
      selection: "level = 'x'",
      baseline: "not matching",
    });
  });

  it("shows the slow threshold once known", () => {
    const slow = { ...base, mode: "slow" as const, slowField: "duration" };
    expect(describeRules(slow).rule?.selection).toBe("duration > p90");
    expect(describeRules({ ...slow, slowThreshold: 742.31 }).rule).toEqual({
      selection: "duration > 742 (p90)",
      baseline: "faster 90%",
    });
  });

  it("lists only the presets the stream can offer", () => {
    expect(describeRules({ ...base, mode: "none" }).presetRules).toEqual({
      recent: "10:05 → 10:35",
    });
    expect(
      describeRules({
        ...base,
        mode: "none",
        errorText: "level ≥ error",
        slowField: "latency_ms",
        baseFilter: "a = 1",
      }).presetRules,
    ).toEqual({
      errors: "level ≥ error",
      slow: "latency_ms > p90",
      filter: "a = 1",
      recent: "10:05 → 10:35",
    });
  });

  it("keeps numbers compact", () => {
    expect(formatCompact(1.2345)).toBe("1.23");
    expect(formatCompact(742.6)).toBe("743");
    expect(formatCompact(1_500_000)).toBe("1.5M");
  });
});

describe("describeRules for traces selections", () => {
  const MIN = 60_000_000;
  const T0 = Date.UTC(2026, 10, 30, 11, 0) * 1000;
  const base = {
    range: { start: T0, end: T0 + 60 * MIN },
    selection: { start: T0 + 12 * MIN, end: T0 + 22 * MIN },
    recentMid: T0 + 30 * MIN,
    baseFilter: "",
    errorText: null,
    slowField: null,
    slowThreshold: null,
    time: (us: number) => new Date(us / 1000).toISOString().slice(11, 16),
    words: {
      everythingElse: "everything else",
      notMatching: "not matching",
      faster90: "faster 90%",
      restOfRange: "rest of the range",
      beforeSelection: (span: string) => `before selection: ${span}`,
      beforeRange: "before the range",
    },
  };

  it("words a box selection and its before window", () => {
    expect(
      describeRules({
        ...base,
        mode: "custom",
        customLabel: "duration 1 ms – 5 ms",
        baselineMode: "before",
        before: { start: T0 + 2 * MIN, end: T0 + 12 * MIN },
      }).rule,
    ).toEqual({
      selection: "duration 1 ms – 5 ms · 11:12 → 11:22",
      baseline: "before selection: 11:02 → 11:12",
    });
    expect(
      describeRules({ ...base, mode: "custom", selection: null, customLabel: "box" }).rule,
    ).toEqual({ selection: "box", baseline: "everything else" });
    expect(
      describeRules({ ...base, mode: "brush", baselineMode: "before", before: null }).rule
        ?.baseline,
    ).toBe("before the range");
  });

  it("shows a µs threshold in a readable unit", () => {
    expect(
      describeRules({
        ...base,
        selection: null,
        mode: "slow",
        slowField: "duration",
        slowThreshold: 742_300,
        slowUnit: "us",
      }).rule?.selection,
    ).toBe("duration > 742 ms (p90)");
    expect(formatDuration(2_500_000, "us")).toBe("2.5 s");
    expect(formatDuration(0.5, "ms")).toBe("500 µs");
    expect(formatDuration(120, "ns")).toBe("120 ns");
  });
});

describe("integer bins", () => {
  it("never repeats an edge or starts below the data", () => {
    const bins = parseBins(
      { lo: 0, hi: Math.log10(3), count: 4, log: true },
      [0, 1, 2, 3].map((b) => ({ b, c: 1 })),
      [],
      4,
      0,
      true,
    );
    const edges = bins.map((b) => [b.from, b.to]);
    expect(new Set(edges.map((e) => e.join("-"))).size).toBe(bins.length);
    expect(bins.slice(0, -1).every((b) => b.to > b.from)).toBe(true);
    expect(bins[0].from).toBe(0);
    expect(bins.reduce((sum, b) => sum + b.selectionShare, 0)).toBeCloseTo(1);
    expect(bins.some((b) => b.openStart)).toBe(false);
  });

  it("labels span_kind codes on traces and keeps the raw code for filters", () => {
    const row = buildRow(
      {
        name: "span_kind",
        kind: "categorical",
        numericType: false,
        pinned: false,
        valueLabels: { "2": "Server", "3": "Client" },
      },
      {
        n: 10,
        count: 10,
        coverage: 1,
        topk: [
          { value: "3", count: 7 },
          { value: "2", count: 3 },
        ],
        median: null,
        p90: null,
        p99: null,
        min: null,
        max: null,
      },
      null,
    );
    expect(row.values.map((v) => [v.raw, v.label])).toEqual([
      ["3", "Client"],
      ["2", "Server"],
    ]);
  });

  it("keeps a single-valued field's one value at 100% without a comparison", () => {
    const row = buildRow(
      { name: "span_status", kind: "categorical", numericType: false, pinned: false },
      {
        n: 25394,
        count: 25394,
        coverage: 1,
        topk: [{ value: "ERROR", count: 25394 }],
        median: null,
        p90: null,
        p99: null,
        min: null,
        max: null,
      },
      null,
    );
    expect(row.values).toEqual([
      {
        value: "ERROR",
        raw: "ERROR",
        selectionCount: 25394,
        baselineCount: null,
        selectionShare: 1,
        baselineShare: null,
      },
    ]);
  });
});

describe("bin shares add up to coverage", () => {
  // Mirrors buildBinsSql's bucket expression, so the invariant covers the query and the parser together.
  const bucketOf = (spec: DrillDownBinSpec, v: number): number => {
    const x = spec.log ? Math.log10(v + 1) : v;
    if (spec.count <= 1) return 0;
    const width = (spec.hi - spec.lo) / spec.count;
    return Math.min(spec.count - 1, Math.max(0, Math.floor((x - spec.lo) / width)));
  };
  const side = (values: (number | null)[], integer: boolean) => {
    const present = values.filter((v): v is number => v !== null);
    const sorted = [...present].sort((a, b) => a - b);
    return {
      n: values.length,
      present,
      bounds: {
        min: sorted[0] ?? null,
        max: sorted[sorted.length - 1] ?? null,
        p99: sorted[Math.floor(0.99 * (sorted.length - 1))] ?? null,
      },
      integer,
    };
  };
  const rowsFor = (spec: DrillDownBinSpec, present: number[]) => {
    const counts = new Map<number, number>();
    present.forEach((v) => counts.set(bucketOf(spec, v), (counts.get(bucketOf(spec, v)) ?? 0) + 1));
    return [...counts].map(([b, c]) => ({ b, c }));
  };
  const check = (sel: (number | null)[], base: (number | null)[], integer: boolean) => {
    const s = side(sel, integer);
    const b = side(base, integer);
    const spec = computeBinSpec([s.bounds, b.bounds], integer)!;
    const bins = withFieldShares(
      parseBins(spec, rowsFor(spec, s.present), rowsFor(spec, b.present), s.n, b.n, integer),
      s.present.length / s.n,
      b.present.length / b.n,
    );
    const sum = (k: "selectionShare" | "baselineShare") => bins.reduce((t, x) => t + x[k], 0);
    expect(sum("selectionShare")).toBeCloseTo(s.present.length / s.n, 2);
    expect(sum("baselineShare")).toBeCloseTo(b.present.length / b.n, 2);
    expect(bins.reduce((t, x) => t + (x.selectionFieldShare ?? 0), 0)).toBeCloseTo(1, 2);
    return spec;
  };
  // Sparse like took_wait_in_queue: present on ~0.12% of rows, so its bins sum to ~0.12%.
  const sparse = (n: number, every: number, f: (i: number) => number) =>
    Array.from({ length: n }, (_, i) => (i % every === 0 ? f(i) : null));

  it("linear floats", () => {
    const spec = check(
      Array.from({ length: 500 }, (_, i) => 10 + (i % 7) * 0.5),
      Array.from({ length: 800 }, (_, i) => 12 + (i % 11) * 0.3),
      false,
    );
    expect(spec.log).toBe(false);
  });

  it("log-scaled heavy tails", () => {
    const spec = check(
      Array.from({ length: 1000 }, (_, i) => (i % 50) ** 3),
      Array.from({ length: 1000 }, (_, i) => (i % 30) ** 2),
      false,
    );
    expect(spec.log).toBe(true);
  });

  it("integers, narrow and wide, including a sparse field", () => {
    check(
      Array.from({ length: 300 }, (_, i) => i % 3),
      Array.from({ length: 300 }, (_, i) => i % 5),
      true,
    );
    check(
      sparse(10_000, 800, (i) => i % 2500),
      sparse(10_000, 900, (i) => (i * 7) % 3000),
      true,
    );
  });

  it("a single value", () => {
    const spec = check([5, 5, null, 5], [5, null], true);
    expect(spec.count).toBe(1);
  });
});

describe("parseBreakdownHistogram", () => {
  const rows = [
    { t: "1970-01-01T00:00:00", k: "error", c: 2 },
    { t: "1970-01-01T00:00:00", k: "info", c: 5 },
    { t: "1970-01-01T00:01:00", k: null, c: 1 },
    { t: "1970-01-01T00:01:00", k: "debug", c: 3 },
    { t: "1970-01-01T00:01:00", k: "zeta", c: 1 },
    { t: "1970-01-01T00:01:00", k: "info", c: 4 },
  ];

  it("orders series like the Logs histogram and keeps per-bucket counts", () => {
    const { buckets, series } = parseBreakdownHistogram(rows);
    expect(series).toEqual(["debug", "info", "error", "", "zeta"]);
    expect(buckets).toEqual([
      { ts: 0, count: 7, series: { error: 2, info: 5 } },
      { ts: 60_000_000, count: 9, series: { "": 1, debug: 3, zeta: 1, info: 4 } },
    ]);
  });

  it("zero-fills missing buckets with empty series", () => {
    const { buckets } = parseBreakdownHistogram(rows);
    const filled = fillHistogram(buckets, { start: 0, end: 180_000_000 }, 60_000_000);
    expect(filled.map((b) => [b.ts, b.count, b.series])).toEqual([
      [0, 7, { error: 2, info: 5 }],
      [60_000_000, 9, { "": 1, debug: 3, zeta: 1, info: 4 }],
      [120_000_000, 0, {}],
      [180_000_000, 0, {}],
    ]);
  });
});

describe("whole-number log bins", () => {
  it("keeps every edge whole, never repeats a range and labels by the last value", () => {
    const spec = computeBinSpec([{ min: 0, max: 10_000, p99: 10_000 }], true)!;
    expect(spec.log).toBe(true);
    const rows = Array.from({ length: spec.count }, (_, b) => ({ b, c: 1 }));
    const bins = parseBins(spec, rows, [], spec.count, 0, true);
    for (const b of bins) {
      expect(Number.isInteger(b.from)).toBe(true);
      expect(Number.isInteger(b.to)).toBe(true);
    }
    for (let i = 1; i < bins.length; i++) {
      expect(bins[i].from).toBe(bins[i - 1].to);
      expect(bins[i].from).toBeGreaterThan(bins[i - 1].from);
    }
    const closed = bins.filter((b) => !b.openEnd);
    expect(closed.every((b) => b.last === b.to - 1 && b.last >= b.from)).toBe(true);
    expect(closed[0]).toMatchObject({ from: 0, last: 0 });
    expect(bins[bins.length - 1].last).toBeUndefined();
    expect(bins.reduce((t, b) => t + b.selectionShare, 0)).toBeCloseTo(1);
  });
});

describe("timestamps and IDs", () => {
  const num = (median: number | null, p90: number | null) => ({
    n: 10,
    count: 10,
    coverage: 1,
    topk: [],
    median,
    p90,
    p99: p90,
    min: median,
    max: p90,
  });

  it("reads epoch values at each tick size and leaves plain numbers alone", () => {
    const s = Date.UTC(2026, 0, 1) / 1000;
    expect(epochUnitOf(num(s, s + 60))).toBe("epoch_s");
    expect(epochUnitOf(num(s * 1e3, s * 1e3))).toBe("epoch_ms");
    expect(epochUnitOf(num(s * 1e6, s * 1e6))).toBe("epoch_us");
    expect(epochUnitOf(num(s * 1e9, s * 1e9))).toBe("epoch_ns");
    expect(epochUnitOf(num(742, 1800))).toBeNull();
    expect(epochUnitOf(num(null, null))).toBeNull();
  });

  it("marks epoch rows and ID rows as low signal and ranks them last", () => {
    const s = Date.UTC(2026, 0, 1) * 1000;
    const end = buildRow(
      { name: "end_time", kind: "numeric", numericType: true, pinned: false },
      num(s, s),
      num(s - 5e9, s),
    );
    expect(end).toMatchObject({ unit: "epoch_us", lowSignal: true });
    const hex = (i: number) => `${i}`.padStart(32, "a");
    const trace = buildRow(
      { name: "trace_id", kind: "categorical", numericType: false, pinned: false },
      { ...num(null, null), topk: [{ value: hex(1), count: 1 }] },
      null,
    );
    const byValues = buildRow(
      { name: "ref", kind: "categorical", numericType: false, pinned: false },
      { ...num(null, null), topk: [1, 2, 3, 4].map((i) => ({ value: hex(i), count: 1 })) },
      null,
    );
    expect(trace.lowSignal).toBe(true);
    expect(byValues.lowSignal).toBe(true);
    const signal = { ...trace, field: "host", lowSignal: undefined, score: 0.1 };
    const ranked = rankRows([{ ...end, score: 0.9 }, { ...trace, score: 0.8 }, signal], [], true);
    expect(ranked.map((r) => r.field)).toEqual(["host", "end_time", "trace_id"]);
  });

  it("recognises ID names and values", () => {
    for (const name of ["span_id", "trace_id", "request_id", "k8s_pod_uid", "uuid", "sessionid"]) {
      expect(isIdLike(name, []), name).toBe(true);
    }
    expect(isIdLike("user_id_count", [])).toBe(false);
    expect(isIdLike("host", [])).toBe(false);
  });
});

describe("breakdown series", () => {
  it("keeps every value as its own series, like the Logs histogram", () => {
    const rows = Array.from({ length: 80 }, (_, i) => ({ t: 0, k: `v${i}`, c: i + 1 }));
    const { series, buckets } = parseBreakdownHistogram(rows);
    expect(series).toHaveLength(80);
    expect(Object.keys(buckets[0].series ?? {})).toHaveLength(80);
    expect(buckets[0].count).toBe((80 * 81) / 2);
  });
});

describe("sample stats", () => {
  const rows = [
    { host: "a", ms: 1 },
    { host: "a", ms: 2 },
    { host: "b", ms: 3 },
    { host: "", ms: 4 },
    { ms: 5 },
  ];

  it("counts values, coverage and empty strings over the sample", () => {
    const stats = sampleFieldStats(rows, "host", "categorical");
    expect(stats).toMatchObject({ n: 5, count: 4, coverage: 0.8, topkFull: false });
    expect(stats.topk).toEqual([
      { value: "a", count: 2 },
      { value: "", count: 1 },
      { value: "b", count: 1 },
    ]);
  });

  it("flags a top-k that could not hold every value", () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ id: `v${i}` }));
    const stats = sampleFieldStats(many, "id", "categorical");
    expect(stats.topk).toHaveLength(20);
    expect(stats.topkFull).toBe(true);
  });

  it("takes interpolated percentiles and bounds of a numeric field", () => {
    const stats = sampleFieldStats(rows, "ms", "numeric");
    expect(stats).toMatchObject({ median: 3, min: 1, max: 5, count: 5 });
    expect(stats.p90).toBeCloseTo(4.6);
  });

  it("buckets numeric values on the shared edges, clamping outliers into the end bins", () => {
    const spec = { lo: 0, hi: 10, count: 5, log: false };
    expect(
      sampleBinCounts([{ v: 0 }, { v: 1 }, { v: 9.9 }, { v: 50 }, { v: null }], "v", spec),
    ).toEqual([
      { b: 0, c: 2 },
      { b: 4, c: 2 },
    ]);
  });

  it("counts sample rows that carry every Seen together pair", () => {
    const pairs = [
      { field: "host", raw: "a", value: "a", numericType: false, selectionShare: 0.5 },
      { field: "ms", raw: "1", value: "1", numericType: true, selectionShare: 0.2 },
    ];
    expect(countTogether(rows, pairs)).toBe(1);
  });
});
