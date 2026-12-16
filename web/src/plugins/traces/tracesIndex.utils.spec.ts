// Copyright 2026 OpenObserve Inc.
//
// Tests for `computeInsightsTimeRange` — the helper that resolves the
// LLM Insights tab's time window from `searchObj.data.datetime`.
// Pure function, getConsumableRelativeTime is injected so we can drive
// every branch without a real Date.now() dependency.

import { beforeAll, describe, it, expect, vi } from "vitest";
import {
  computeInsightsTimeRange,
  EMPTY_INSIGHTS_TIME_RANGE,
  withSqlTieBreaks,
} from "./tracesIndex.utils";

// ===========================================================================
// Null / empty input
// ===========================================================================

describe("computeInsightsTimeRange — null / undefined input", () => {
  // The dashboard reads {0,0} as "no usable window" and renders the
  // skeleton — so this branch must produce that fallback safely.
  it("returns {0,0} when dt is null", () => {
    const result = computeInsightsTimeRange(null, () => null);
    expect(result).toEqual(EMPTY_INSIGHTS_TIME_RANGE);
  });

  it("returns {0,0} when dt is undefined", () => {
    expect(computeInsightsTimeRange(undefined, () => null)).toEqual(EMPTY_INSIGHTS_TIME_RANGE);
  });

  // The function returns a fresh object each time so callers can safely
  // mutate the returned ref's value (no shared reference to the const).
  it("returns a fresh object (not a reference to the constant)", () => {
    const a = computeInsightsTimeRange(null, () => null);
    const b = computeInsightsTimeRange(null, () => null);
    expect(a).toEqual(b);
    expect(a).not.toBe(EMPTY_INSIGHTS_TIME_RANGE);
    expect(a).not.toBe(b);
  });
});

// ===========================================================================
// Relative ranges
// ===========================================================================

describe("computeInsightsTimeRange — relative", () => {
  // The injected getConsumableRelativeTime is called with the period
  // string and its result is propagated through.
  it("delegates to getConsumableRelativeTime when period is set", () => {
    const spy = vi.fn(() => ({ startTime: 1_000_000, endTime: 2_000_000 }));
    const result = computeInsightsTimeRange({ type: "relative", relativeTimePeriod: "12h" }, spy);
    expect(spy).toHaveBeenCalledWith("12h");
    expect(result).toEqual({ startTime: 1_000_000, endTime: 2_000_000 });
  });

  // Falsy period (null / "") → {0,0} without invoking the resolver.
  it("returns {0,0} when relativeTimePeriod is missing", () => {
    const spy = vi.fn();
    const r1 = computeInsightsTimeRange({ type: "relative" }, spy);
    const r2 = computeInsightsTimeRange({ type: "relative", relativeTimePeriod: null }, spy);
    const r3 = computeInsightsTimeRange({ type: "relative", relativeTimePeriod: "" }, spy);
    expect(r1).toEqual(EMPTY_INSIGHTS_TIME_RANGE);
    expect(r2).toEqual(EMPTY_INSIGHTS_TIME_RANGE);
    expect(r3).toEqual(EMPTY_INSIGHTS_TIME_RANGE);
    expect(spy).not.toHaveBeenCalled();
  });

  // Resolver returns null/undefined (period was unrecognized) → {0,0}.
  it("returns {0,0} when getConsumableRelativeTime yields null", () => {
    const result = computeInsightsTimeRange(
      { type: "relative", relativeTimePeriod: "weird" },
      () => null,
    );
    expect(result).toEqual(EMPTY_INSIGHTS_TIME_RANGE);
  });

  it("returns {0,0} when getConsumableRelativeTime yields undefined", () => {
    const result = computeInsightsTimeRange(
      { type: "relative", relativeTimePeriod: "weird" },
      () => undefined,
    );
    expect(result).toEqual(EMPTY_INSIGHTS_TIME_RANGE);
  });
});

// ===========================================================================
// Absolute ranges
// ===========================================================================

describe("computeInsightsTimeRange — absolute", () => {
  // Numeric timestamps pass through unchanged (already in microseconds).
  it("uses numeric startTime / endTime as-is", () => {
    const result = computeInsightsTimeRange(
      { type: "absolute", startTime: 100, endTime: 200 },
      () => null,
    );
    expect(result).toEqual({ startTime: 100, endTime: 200 });
  });

  // String timestamps are parsed via Date and scaled to microseconds.
  it("converts ISO-string timestamps to microseconds", () => {
    const result = computeInsightsTimeRange(
      {
        type: "absolute",
        startTime: "2026-05-08T00:00:00Z",
        endTime: "2026-05-08T01:00:00Z",
      },
      () => null,
    );
    // 1 hour difference, in microseconds = 3,600,000,000
    expect(result.endTime - result.startTime).toBe(3_600_000_000);
  });

  // Mixed (one number, one string) → still works.
  it("handles mixed numeric + string timestamps", () => {
    const result = computeInsightsTimeRange(
      { type: "absolute", startTime: 1_700_000_000_000, endTime: "2026-05-08T01:00:00Z" },
      () => null,
    );
    expect(typeof result.startTime).toBe("number");
    expect(typeof result.endTime).toBe("number");
  });

  // Type unspecified → falls through to absolute branch (defensive).
  it("treats missing dt.type as absolute", () => {
    const result = computeInsightsTimeRange({ startTime: 100, endTime: 200 }, () => null);
    expect(result).toEqual({ startTime: 100, endTime: 200 });
  });

  // Invalid date strings → NaN (the function doesn't sanitize). Caller
  // should validate. Documenting the behaviour here so a future change
  // that adds NaN-guarding is intentional, not accidental.
  it("yields NaN start/end for unparseable date strings", () => {
    const result = computeInsightsTimeRange(
      { type: "absolute", startTime: "not a date", endTime: "also not" },
      () => null,
    );
    expect(Number.isNaN(result.startTime)).toBe(true);
    expect(Number.isNaN(result.endTime)).toBe(true);
  });
});

// ===========================================================================
// Boundary: relative resolver returns 0/0 explicitly
// ===========================================================================

describe("computeInsightsTimeRange — resolver returning {0,0}", () => {
  // Some resolvers return {0,0} for a known-bad period instead of null.
  // The function should pass that through (not falsy-coerce).
  it("passes through resolver's {0,0} result", () => {
    const result = computeInsightsTimeRange({ type: "relative", relativeTimePeriod: "0s" }, () => ({
      startTime: 0,
      endTime: 0,
    }));
    expect(result).toEqual({ startTime: 0, endTime: 0 });
  });
});

describe("withSqlTieBreaks", () => {
  let parser: any;
  const FIELDS = ["trace_id", "span_id", "http_status_code", "service_name"];
  const tie = (sql: string, fields = FIELDS) => withSqlTieBreaks(sql, parser, fields, "_timestamp");

  beforeAll(async () => {
    const mod = await import("@openobserve/node-sql-parser/build/datafusionsql");
    parser = new mod.default.Parser();
  });

  it("adds trace_id and span_id after an ORDER BY with ties", () => {
    expect(tie(`SELECT * FROM "shop_traces" ORDER BY http_status_code`)).toBe(
      `SELECT * FROM "shop_traces" ORDER BY http_status_code, trace_id ASC, span_id ASC`,
    );
  });

  it("adds only the keys the ORDER BY lacks, and drops a trailing semicolon", () => {
    expect(tie(`SELECT * FROM "a" ORDER BY trace_id DESC;`)).toBe(
      `SELECT * FROM "a" ORDER BY trace_id DESC, span_id ASC`,
    );
    expect(tie(`SELECT * FROM "a" ORDER BY trace_id, span_id`)).toBe(
      `SELECT * FROM "a" ORDER BY trace_id, span_id`,
    );
  });

  it("sends a bracketed statement as typed, since its ORDER BY sits inside the brackets", () => {
    const sql = `(SELECT * FROM "a" ORDER BY http_status_code)`;
    expect(tie(sql)).toBe(sql);
  });

  it("adds only the keys the stream has", () => {
    expect(tie(`SELECT * FROM "a" ORDER BY service_name`, ["span_id", "service_name"])).toBe(
      `SELECT * FROM "a" ORDER BY service_name, span_id ASC`,
    );
  });

  it.each([
    ["no ORDER BY", `SELECT * FROM "a" WHERE x = 1`],
    ["the time sort, which stays single-key", `SELECT * FROM "a" ORDER BY _timestamp DESC`],
    ["GROUP BY", `SELECT service_name, count(*) AS n FROM "a" GROUP BY service_name ORDER BY n`],
    ["an aggregate", `SELECT count(*) AS n FROM "a" ORDER BY n`],
    ["DISTINCT", `SELECT DISTINCT service_name FROM "a" ORDER BY service_name`],
    ["a JOIN", `SELECT a.x FROM "a" a JOIN "b" b ON a.id = b.id ORDER BY a.x`],
    ["EXPLAIN", `EXPLAIN SELECT * FROM "a" ORDER BY service_name`],
    ["a LIMIT", `SELECT * FROM "a" ORDER BY service_name LIMIT 5`],
    ["a WITH", `WITH t AS (SELECT * FROM "a") SELECT * FROM t ORDER BY service_name`],
    ["a comment that could hide the keys", `SELECT * FROM "a" ORDER BY service_name -- note`],
  ])("leaves the SQL as typed with %s", (_name, sql) => {
    expect(tie(sql)).toBe(sql);
  });
});
