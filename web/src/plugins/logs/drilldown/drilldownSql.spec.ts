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
  MAX_CANDIDATES,
  binEdgeValue,
  buildBatchSql,
  buildBinsSql,
  buildHistogramSql,
  buildSides,
  buildSlowThresholdSql,
  buildTogetherSql,
  chunk,
  computeBinSpec,
  candidateKind,
  detectErrorPredicate,
  detectErrorRule,
  hasFullTextFunction,
  detectSlowField,
  needsSlowThreshold,
  quoteIdent,
  quoteLiteral,
  recentSplit,
  selectCandidateFields,
  type DrillDownCandidate,
} from "./drilldownSql";
import type { DrillDownAnalysisInput, DrillDownSides, DrillDownStreamField } from "./types";

const input = (patch: Partial<DrillDownAnalysisInput> = {}): DrillDownAnalysisInput => ({
  org: "org1",
  streamName: "app",
  streamType: "logs",
  range: { start: 1000, end: 9000 },
  baseFilter: "",
  fields: [],
  samples: [],
  pinned: [],
  selection: null,
  preset: null,
  timestampColumn: "_timestamp",
  ...patch,
});

const cat = (name: string, numericType = false): DrillDownCandidate => ({
  name,
  kind: "categorical",
  numericType,
  pinned: false,
});

const num = (name: string): DrillDownCandidate => ({
  name,
  kind: "numeric",
  numericType: true,
  pinned: false,
});

const brushSides: DrillDownSides = {
  mode: "brush",
  common: "level = 'x'",
  selection: '"_timestamp" >= 1 AND "_timestamp" <= 2',
  baseline: '"_timestamp" < 1 OR "_timestamp" > 2',
};

describe("quoting", () => {
  it("always double-quotes identifiers and doubles inner quotes", () => {
    expect(quoteIdent("level")).toBe('"level"');
    expect(quoteIdent('we"ird.name')).toBe('"we""ird.name"');
  });

  it("escapes single quotes in string literals", () => {
    expect(quoteLiteral("it's")).toBe("'it''s'");
  });
});

describe("detectErrorPredicate", () => {
  it("prefers a string level field, case-insensitively", () => {
    const fields: DrillDownStreamField[] = [
      { name: "status_code", type: "Int64" },
      { name: "Severity", type: "Utf8" },
    ];
    expect(detectErrorPredicate(fields)).toBe(
      `lower(CAST("Severity" AS VARCHAR)) IN ('error', 'err', 'fatal', 'critical', 'crit', 'alert', 'emerg', 'panic')`,
    );
  });

  it("falls back to a numeric status code field", () => {
    expect(detectErrorPredicate([{ name: "response_code", type: "Int64" }])).toBe(
      '"response_code" >= 500',
    );
  });

  it("skips a numeric severity for the level check and uses it as an OTel severity number", () => {
    expect(
      detectErrorPredicate([
        { name: "severity", type: "Int64" },
        { name: "duration", type: "Float64" },
      ]),
    ).toBe('"severity" >= 17');
  });

  it("prefers HTTP status over the OTel severity number", () => {
    expect(
      detectErrorPredicate([
        { name: "severity_number", type: "Int32" },
        { name: "status_code", type: "UInt16" },
      ]),
    ).toBe('"status_code" >= 500');
    expect(detectErrorPredicate([{ name: "SeverityNumber", type: "Int32" }])).toBe(
      '"SeverityNumber" >= 17',
    );
  });

  it("needs a known string type for level fields", () => {
    expect(detectErrorPredicate([{ name: "level" }])).toBeNull();
    expect(detectErrorPredicate([{ name: "level", type: "LargeUtf8" }])).toMatch(/^lower/);
  });

  it("ignores a numeric level field, a string code field and labels", () => {
    expect(
      detectErrorPredicate([
        { name: "level", type: "Int64" },
        { name: "status_code", type: "Utf8" },
        { name: "severity", label: true },
      ]),
    ).toBeNull();
  });
});

describe("candidateKind", () => {
  it("keeps text as values even when a histogram was chosen", () => {
    expect(candidateKind("size", "Utf8", { size: "numeric" })).toBe("categorical");
    expect(candidateKind("size", "Int64")).toBe("numeric");
    expect(candidateKind("severity_number", "Int32")).toBe("categorical");
  });
});

describe("detectErrorRule", () => {
  it("words each kind of error split", () => {
    expect(detectErrorRule([{ name: "level", type: "Utf8" }])?.text).toBe("level ≥ error");
    expect(detectErrorRule([{ name: "response_code", type: "Int64" }])).toEqual({
      sql: '"response_code" >= 500',
      text: "response_code ≥ 500",
    });
    expect(detectErrorRule([{ name: "severity_number", type: "Int32" }])?.text).toBe(
      "severity_number ≥ 17",
    );
    expect(detectErrorRule([{ name: "x" }])).toBeNull();
  });
});

describe("buildSides", () => {
  it("recent: second half of the range against the first half", () => {
    const sides = buildSides(input({ preset: "recent", baseFilter: "a = 1" }));
    expect(recentSplit({ start: 1000, end: 9000 }).mid).toBe(5000);
    expect(sides).toEqual({
      mode: "recent",
      common: "a = 1",
      selection: '"_timestamp" >= 5000',
      baseline: '"_timestamp" < 5000',
    });
  });

  it("recent loses to a brush", () => {
    const sides = buildSides(input({ preset: "recent", selection: { start: 2000, end: 3000 } }));
    expect(sides.mode).toBe("brush");
  });

  it("brush: splits on the timestamp and keeps the filter common", () => {
    const sides = buildSides(
      input({ baseFilter: " code = 1 ", selection: { start: 10, end: 20 } }),
    );
    expect(sides).toEqual({
      mode: "brush",
      common: "code = 1",
      selection: '"_timestamp" >= 10 AND "_timestamp" <= 20',
      baseline: '"_timestamp" < 10 OR "_timestamp" > 20',
    });
  });

  it("brush wins over a preset", () => {
    const sides = buildSides(
      input({
        preset: "errors",
        selection: { start: 1, end: 2 },
        fields: [{ name: "level", type: "Utf8" }],
      }),
    );
    expect(sides.mode).toBe("brush");
  });

  it("errors: uses the detected predicate and keeps NULL rows in the baseline", () => {
    const sides = buildSides(
      input({ preset: "errors", baseFilter: "a = 1", fields: [{ name: "status", type: "Utf8" }] }),
    );
    expect(sides.mode).toBe("errors");
    expect(sides.common).toBe("a = 1");
    expect(sides.selection).toMatch(/^\(lower\(CAST\("status" AS VARCHAR\)\) IN/);
    expect(sides.baseline).toMatch(/\) IS NOT TRUE$/);
  });

  it("errors without a usable field falls back to none", () => {
    expect(buildSides(input({ preset: "errors", fields: [{ name: "x" }] })).mode).toBe("none");
  });

  it("filter: compares the filter against its negation with no common part", () => {
    const sides = buildSides(input({ preset: "filter", baseFilter: "match_all('boom')" }));
    expect(sides).toEqual({
      mode: "filter",
      common: "",
      selection: "(match_all('boom'))",
      baseline: "NOT (match_all('boom'))",
    });
  });

  it("filter: keeps NULL rows in the baseline for plain predicates", () => {
    const sides = buildSides(input({ preset: "filter", baseFilter: "str_match(\"m\", 'GET')" }));
    expect(sides.baseline).toBe("(str_match(\"m\", 'GET')) IS NOT TRUE");
  });

  it("detects match_all-family functions", () => {
    expect(hasFullTextFunction("a = 1 AND match_all_raw_ignore_case('x')")).toBe(true);
    expect(hasFullTextFunction("fuzzy_match_all('x', 1)")).toBe(true);
    expect(hasFullTextFunction("re_match(\"m\", 'x') AND match_allowed = 1")).toBe(false);
  });

  it("filter without a base filter is none", () => {
    expect(buildSides(input({ preset: "filter" })).mode).toBe("none");
  });

  it("none: only the common filter", () => {
    expect(buildSides(input({ baseFilter: "a = 1" }))).toEqual({
      mode: "none",
      common: "a = 1",
      selection: "",
      baseline: "",
    });
  });
});

describe("selectCandidateFields", () => {
  const opts = { timestampColumn: "_timestamp", allFieldsName: "_all_fields" };

  it("drops headers, timestamp, underscore, all-fields and fts fields; orders by interest", () => {
    const fields: DrillDownStreamField[] = [
      { name: "Group", label: true },
      { name: "_timestamp", type: "Int64" },
      { name: "_all_fields" },
      { name: "_o2_id" },
      { name: "body", ftsKey: true },
      { name: "plain" },
      { name: "sampled" },
      { name: "indexed", isIndexed: true },
      { name: "interesting", isInterestingField: true },
    ];
    const out = selectCandidateFields(fields, [{ sampled: "x" }], [], opts);
    expect(out.map((c) => c.name)).toEqual(["interesting", "indexed", "sampled", "plain"]);
  });

  it("keeps pinned fields first, even when they would be dropped", () => {
    const out = selectCandidateFields(
      [{ name: "a" }, { name: "body", ftsKey: true }],
      [],
      ["body", "ghost"],
      opts,
    );
    expect(out.map((c) => [c.name, c.pinned])).toEqual([
      ["body", true],
      ["ghost", true],
      ["a", false],
    ]);
  });

  it("drops long-text and ID-like fields once there are enough samples", () => {
    const samples = Array.from({ length: 60 }, (_, i) => ({
      msg: "x".repeat(150),
      trace_id: `id-${i}`,
      host: `h${i % 3}`,
    }));
    const out = selectCandidateFields(
      [{ name: "msg" }, { name: "trace_id" }, { name: "host" }],
      samples,
      [],
      opts,
    );
    expect(out.map((c) => c.name)).toEqual(["host"]);
  });

  it("treats float types as numeric even with few distinct samples", () => {
    const samples = Array.from({ length: 30 }, (_, i) => ({ duration: i % 2, code: i % 2 }));
    const out = selectCandidateFields(
      [
        { name: "duration", type: "Float64" },
        { name: "code", type: "Int64" },
      ],
      samples,
      [],
      opts,
    );
    expect(out.map((c) => [c.name, c.kind])).toEqual([
      ["duration", "numeric"],
      ["code", "categorical"],
    ]);
  });

  it("picks the kind from the schema alone, whatever the samples hold", () => {
    const samples = Array.from({ length: 30 }, () => ({ retries: 1, http_status_code: 200 }));
    const out = selectCandidateFields(
      [
        { name: "retries", type: "Int64" },
        { name: "http_status_code", type: "Int64" },
      ],
      samples,
      [],
      opts,
    );
    expect(out.map((c) => [c.name, c.kind])).toEqual([
      ["retries", "numeric"],
      ["http_status_code", "categorical"],
    ]);
  });

  it("applies a chart choice only where the schema type can be binned", () => {
    const out = selectCandidateFields(
      [
        { name: "latency", type: "Float64" },
        { name: "response_code", type: "Int64" },
        { name: "host", type: "Utf8" },
      ],
      [],
      [],
      {
        ...opts,
        kindOverrides: { latency: "categorical", response_code: "numeric", host: "numeric" },
      },
    );
    expect(Object.fromEntries(out.map((c) => [c.name, c.kind]))).toEqual({
      latency: "categorical",
      response_code: "numeric",
      host: "categorical",
    });
  });

  it("detects numeric kind only for many-valued numeric fields", () => {
    const samples = Array.from({ length: 30 }, (_, i) => ({
      latency: i * 1.5,
      response_code: i % 2 === 0 ? 200 : 500,
    }));
    const out = selectCandidateFields(
      [
        { name: "latency", type: "Float64" },
        { name: "response_code", type: "Int64" },
        { name: "unseen", type: "UInt32" },
        { name: "host", type: "Utf8" },
      ],
      samples,
      [],
      opts,
    );
    const kinds = Object.fromEntries(out.map((c) => [c.name, [c.kind, c.numericType]]));
    expect(kinds).toEqual({
      latency: ["numeric", true],
      response_code: ["categorical", true],
      unseen: ["numeric", true],
      host: ["categorical", false],
    });
  });

  it("caps the candidate list", () => {
    const fields = Array.from({ length: 80 }, (_, i) => ({ name: `f${i}` }));
    expect(selectCandidateFields(fields, [], [], opts)).toHaveLength(MAX_CANDIDATES);
  });
});

describe("query builders", () => {
  it("builds one positional batch query per side", () => {
    const sql = buildBatchSql("app", [cat("host"), num("latency")], brushSides, "baseline");
    expect(sql).toBe(
      'SELECT count(*) AS n, count("host") AS c0, approx_topk("host", 20) AS t0, ' +
        'count("latency") AS c1, approx_percentile_cont("latency", 0.5) AS m1, ' +
        'approx_percentile_cont("latency", 0.9) AS q1, approx_percentile_cont("latency", 0.99) AS r1, ' +
        'min("latency") AS lo1, max("latency") AS hi1 FROM "app" ' +
        `WHERE (level = 'x') AND ("_timestamp" < 1 OR "_timestamp" > 2)`,
    );
  });

  it("omits WHERE when there is nothing to filter", () => {
    const sides: DrillDownSides = { mode: "none", common: "", selection: "", baseline: "" };
    expect(buildBatchSql("app", [cat("a")], sides, "selection")).toBe(
      'SELECT count(*) AS n, count("a") AS c0, approx_topk("a", 20) AS t0 FROM "app"',
    );
  });

  it("builds the histogram on the common filter only, leaving the interval to the server as Search does", () => {
    expect(buildHistogramSql("app", "_timestamp", brushSides)).toBe(
      `SELECT histogram("_timestamp") AS t, count(*) AS c FROM "app" WHERE (level = 'x') GROUP BY t ORDER BY t`,
    );
  });

  it("builds together queries with escaped values and casts for numeric types", () => {
    const sql = buildTogetherSql(
      "app",
      [
        { field: "host", raw: "o'neil", numericType: false },
        { field: "code", raw: "500", numericType: true },
      ],
      brushSides,
      "selection",
    );
    expect(sql).toBe(
      `SELECT count(*) AS n FROM "app" WHERE (level = 'x') AND ("_timestamp" >= 1 AND "_timestamp" <= 2) ` +
        `AND ("host" = 'o''neil') AND (CAST("code" AS VARCHAR) = '500')`,
    );
  });
});

describe("bins", () => {
  it("uses shared linear edges from side mins and p99s", () => {
    const spec = computeBinSpec([
      { min: 5, max: 900, p99: 40 },
      { min: 2, max: 50, p99: 60 },
    ]);
    expect(spec).toEqual({ lo: 2, hi: 60, count: 24, log: false });
  });

  it("falls back to max without p99 and switches to log bins for wide ranges", () => {
    const spec = computeBinSpec([{ min: 0, max: 9999, p99: null }]);
    if (!spec) throw new Error("expected a bin spec");
    expect(spec.log).toBe(true);
    expect(spec.lo).toBe(0);
    expect(spec.hi).toBeCloseTo(4);
    expect(binEdgeValue(spec, spec.hi)).toBeCloseTo(9999);
  });

  it("returns a single bin for a constant field and null without data", () => {
    expect(computeBinSpec([{ min: 3, max: 3, p99: 3 }])).toEqual({
      lo: 3,
      hi: 3,
      count: 1,
      log: false,
    });
    expect(computeBinSpec([{ min: null, max: null, p99: null }])).toBeNull();
  });

  it("clamps values into the last bin", () => {
    const sql = buildBinsSql(
      "app",
      "latency",
      { lo: 0, hi: 24, count: 24, log: false },
      brushSides,
      "selection",
    );
    expect(sql).toBe(
      'SELECT LEAST(GREATEST(CAST(floor(("latency" - 0) / 1) AS BIGINT), 0), 23) AS b, count(*) AS c FROM "app" ' +
        `WHERE (level = 'x') AND ("_timestamp" >= 1 AND "_timestamp" <= 2) AND ("latency" IS NOT NULL) GROUP BY b ORDER BY b`,
    );
  });

  it("bins on log10(f + 1) in log mode", () => {
    const sql = buildBinsSql(
      "app",
      "bytes",
      { lo: 0, hi: 48, count: 24, log: true },
      brushSides,
      "baseline",
    );
    expect(sql).toContain('floor((log10("bytes" + 1) - 0) / 2)');
  });
});

describe("chunk", () => {
  it("splits into fixed-size batches", () => {
    expect(chunk([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
  });
});

describe("slow preset", () => {
  const fields: DrillDownStreamField[] = [
    { name: "Latency", type: "Utf8" },
    { name: "took", type: "Int64" },
    { name: "Duration", type: "Float64" },
  ];

  it("detects the first numeric duration-like field in priority order", () => {
    expect(detectSlowField(fields)).toBe("Duration");
    expect(detectSlowField([{ name: "latency", type: "Utf8" }])).toBeNull();
  });

  it("needs a threshold only for the slow preset without a brush", () => {
    expect(needsSlowThreshold(input({ preset: "slow", fields }))).toBe(true);
    expect(
      needsSlowThreshold(input({ preset: "slow", fields, selection: { start: 1, end: 2 } })),
    ).toBe(false);
    expect(needsSlowThreshold(input({ preset: "slow" }))).toBe(false);
  });

  it("builds the p90 query on the base filter", () => {
    expect(buildSlowThresholdSql("app", "Duration", "a = 1")).toBe(
      'SELECT approx_percentile_cont("Duration", 0.9) AS p FROM "app" WHERE (a = 1)',
    );
  });

  it("splits on the threshold and keeps NULL rows in the baseline", () => {
    expect(buildSides(input({ preset: "slow", fields, baseFilter: "a = 1" }), 250.5)).toEqual({
      mode: "slow",
      common: "a = 1",
      selection: '"Duration" > 250.5',
      baseline: '("Duration" > 250.5) IS NOT TRUE',
    });
  });

  it("is none until the threshold is known", () => {
    expect(buildSides(input({ preset: "slow", fields })).mode).toBe("none");
  });
});
