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
  parseTopk,
  reconcileEmptyValue,
  pickTogetherPairs,
  rankRows,
  type SideFieldStats,
} from "./drilldownScoring";
import type { DrillDownCandidate } from "./drilldownSql";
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
  it("parses topk arrays and JSON strings, coercing values to strings", () => {
    expect(
      parseTopk([
        { value: 500, count: "3" },
        { value: null, count: 1 },
      ]),
    ).toEqual([{ value: "500", count: 3 }]);
    expect(parseTopk('[{"value":"a","count":2}]')).toEqual([{ value: "a", count: 2 }]);
    expect(parseTopk("not json")).toEqual([]);
  });

  it("parses a positional batch row into per-field stats", () => {
    const fields: DrillDownCandidate[] = [
      cat("host"),
      { name: "latency", kind: "numeric", numericType: true, pinned: false },
    ];
    const res = parseSideBatch(
      {
        n: 200,
        c0: 150,
        t0: [{ value: "a", count: 100 }],
        c1: 200,
        m1: 12.5,
        q1: "40",
        r1: 90,
        lo1: 1,
        hi1: 300,
      },
      fields,
    );
    expect(res.n).toBe(200);
    expect(res.stats.host).toMatchObject({
      count: 150,
      coverage: 0.75,
      topk: [{ value: "a", count: 100 }],
    });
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
        topk: parseTopk([
          { value: "", count: 50 },
          { value: "a", count: 30 },
        ]),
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
      { from: 0, to: 1, selectionShare: 0.5, baselineShare: 0, openStart: true },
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

describe("empty-string top-k values", () => {
  it('drops a "" entry that only counts NULL rows', () => {
    expect(
      reconcileEmptyValue(
        [
          { value: "", count: 1000 },
          { value: "a", count: 500 },
        ],
        2000,
        1000,
      ),
    ).toEqual([{ value: "a", count: 500 }]);
  });

  it("absorbs small approximation error", () => {
    expect(reconcileEmptyValue([{ value: "", count: 1004 }], 2000, 1000)).toEqual([]);
  });

  it("keeps real empty strings beyond the NULL rows", () => {
    expect(reconcileEmptyValue([{ value: "", count: 600 }], 1000, 600)).toEqual([
      { value: "", count: 200 },
    ]);
  });

  it("leaves the list alone without NULL rows", () => {
    const list = [{ value: "", count: 50 }];
    expect(reconcileEmptyValue(list, 100, 100)).toBe(list);
  });

  it("does not show NULL rows twice and keeps a full list unknown after the drop", () => {
    const t0 = [
      { value: "", count: 400 },
      ...Array.from({ length: 19 }, (_, i) => ({ value: `v${i}`, count: 30 })),
    ];
    const sel = parseSideBatch({ n: 1000, c0: 600, t0 }, [cat("org_id")]).stats.org_id;
    const base = parseSideBatch({ n: 1000, c0: 1000, t0: [{ value: "z", count: 1000 }] }, [
      cat("org_id"),
    ]).stats.org_id;
    const r = buildRow(cat("org_id"), sel, base);
    expect(r.values.some((v) => v.raw === "")).toBe(false);
    expect(r.values.find((v) => v.raw === null)).toMatchObject({ selectionShare: 0.4 });
    expect(r.values.find((v) => v.raw === "z")).toMatchObject({ selectionShare: null });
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
