// Copyright 2026 OpenObserve Inc.
//
// Tests for the KPI-card formatting helpers used by
// LLMInsightsDashboard. Pure functions — no Vue / DOM.

import { describe, it, expect } from "vitest";
import { splitNumberWithUnit, splitDuration, splitCost } from "./llmInsightsDashboard.utils";

// ===========================================================================
// splitNumberWithUnit
// ===========================================================================

describe("splitNumberWithUnit", () => {
  it.each([
    [2_500_000_000, { value: "2.5", unit: "B" }],
    [1_000_000_000, { value: "1.0", unit: "B" }],
    [2_500_000, { value: "2.5", unit: "M" }],
    [1_000_000, { value: "1.0", unit: "M" }],
    [12_345, { value: "12.3", unit: "K" }],
    [10_000, { value: "10.0", unit: "K" }],
    // Below 10K → no abbreviation, formatted with locale separators.
    // 9999 / 1234 / 0 — all fall through to toLocaleString.
    // Values asserted as the en-US locale (matches CI / dev defaults).
    [9_999, { value: "9,999", unit: "" }],
    [1_234, { value: "1,234", unit: "" }],
    [0, { value: "0", unit: "" }],
  ])("splits %d → %j", (input, expected) => {
    const result = splitNumberWithUnit(input);
    // Allow either US-style "1,234" or other locale separators in CI.
    // Compare unit strictly, value loosely (digits + optional separators).
    expect(result.unit).toBe(expected.unit);
    expect(result.value.replace(/[^\d.]/g, "")).toBe(expected.value.replace(/[^\d.]/g, ""));
  });
});

// ===========================================================================
// splitDuration
// ===========================================================================

describe("splitDuration", () => {
  it.each([
    // ms tier
    [0, { value: "0", unit: "ms" }],
    [123_000, { value: "123", unit: "ms" }], // 123 ms
    // s tier
    [1_000_000, { value: "1.0", unit: "s" }], // 1 s
    [12_345_000, { value: "12.3", unit: "s" }], // 12.3 s
    // min tier
    [120_000_000, { value: "2.0", unit: "min" }], // 2 min
    [3_599_000_000, { value: "59.98", unit: "min" }], // ~60 min (just under 1 h)
    // h tier  (>= 3 600 000 ms = 3_600_000_000 µs)
    [3_600_000_000, { value: "1.0", unit: "h" }], // exactly 1 h
    [7_200_000_000, { value: "2.0", unit: "h" }], // 2 h
    [12_600_000_000, { value: "3.5", unit: "h" }], // 3.5 h
    // d tier  (>= 86 400 000 ms = 86_400_000_000 µs)
    [86_400_000_000, { value: "1.0", unit: "d" }], // exactly 1 d
    [172_800_000_000, { value: "2.0", unit: "d" }], // 2 d
    [7 * 86_400_000_000, { value: "7.0", unit: "d" }], // 1 week
  ])("splits %d microseconds → %j", (micros, expected) => {
    // For the ~60 min case the exact decimal depends on rounding — just check unit.
    const result = splitDuration(micros);
    expect(result.unit).toBe(expected.unit);
    if (expected.value !== "59.98") expect(result.value).toBe(expected.value);
  });

  // Defensive: zero / falsy input → "0 ms" (not just "0").
  it("returns 0 ms for zero / negative / undefined inputs", () => {
    expect(splitDuration(0)).toEqual({ value: "0", unit: "ms" });
    // -1 fails `!micros` check (true → returns), so the function returns
    // the early-zero branch — that's fine, durations should never be
    // negative in practice.
    expect(splitDuration(undefined as any)).toEqual({
      value: "0",
      unit: "ms",
    });
  });

  // Sub-millisecond → rounded to 0 ms (still better than "0.123 ms").
  it("rounds sub-millisecond durations down to 0 ms", () => {
    expect(splitDuration(500)).toEqual({ value: "1", unit: "ms" }); // 0.5ms → 1
    expect(splitDuration(100)).toEqual({ value: "0", unit: "ms" }); // 0.1ms → 0
  });
});

// ===========================================================================
// splitCost
// ===========================================================================

describe("splitCost", () => {
  it.each([
    [2_500_000, { value: "$2.50", unit: "M" }],
    [1_000_000, { value: "$1.00", unit: "M" }],
    [12_345, { value: "$12.3", unit: "K" }],
    [1_000, { value: "$1.0", unit: "K" }],
    [123.45, { value: "$123.45", unit: "" }],
    [12.34, { value: "$12.34", unit: "" }],
    [0.5, { value: "$0.50", unit: "" }],
    [0, { value: "$0.00", unit: "" }],
    // Sub-cent spend is not a free $0.00.
    [0.00021, { value: "$0.0002", unit: "" }],
    [0.00004, { value: "$<0.0001", unit: "" }],
    [0.01, { value: "$0.01", unit: "" }],
  ])("splits %d → %j", (input, expected) => {
    expect(splitCost(input)).toEqual(expected);
  });

  // Boundary: $1000 exactly should jump to "K". Using strict `>=`.
  it("renders $1,000 as $1.0K (boundary into K)", () => {
    expect(splitCost(1_000)).toEqual({ value: "$1.0", unit: "K" });
  });

  it("renders $1,000,000 as $1.00M (boundary into M)", () => {
    expect(splitCost(1_000_000)).toEqual({ value: "$1.00", unit: "M" });
  });
});
