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
  buildBinsCompareSql,
  buildNumericStatsCompareSql,
  buildNumericStatsSql,
  buildSideCountSql,
  buildValuesCompareSql,
  buildValuesSql,
  buildBinsSql,
  buildHistogramSql,
  histogramRowLimit,
  buildSides,
  buildSlowThresholdSql,
  buildTogetherCompareSql,
  computeBinSpec,
  candidateKind,
  detectErrorPredicate,
  detectErrorRule,
  hasFullTextFunction,
  detectSlowField,
  needsSlowThreshold,
  quoteIdent,
  beforeWindow,
  durationUnit,
  fieldUnit,
  quoteLiteral,
  recentSplit,
  sampledFields,
  selectCandidateFields,
  buildCountSql,
  buildSampleSql,
  sampleColumns,
  sampleThreshold,
  selectionInRange,
  sidePopulations,
  usesSampling,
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
    expect(detectErrorRule([{ name: "level", type: "Utf8" }])?.text).toBe(
      "level in error, err, fatal, critical, crit, alert, emerg, panic",
    );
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
      input({ baseFilter: " code = 1 ", selection: { start: 2000, end: 3000 } }),
    );
    expect(sides).toEqual({
      mode: "brush",
      common: "code = 1",
      selection: '"_timestamp" >= 2000 AND "_timestamp" <= 3000',
      baseline: '"_timestamp" < 2000 OR "_timestamp" > 3000',
    });
  });

  it("brush wins over a preset", () => {
    const sides = buildSides(
      input({
        preset: "errors",
        selection: { start: 2000, end: 3000 },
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

describe("sampledFields", () => {
  const fields: DrillDownStreamField[] = [
    { name: "service", isInterestingField: true },
    { name: "host" },
    { name: "zone" },
  ];

  it("names the fields holding a value in the loaded rows", () => {
    const samples = [{ _timestamp: 1, service: "api", host: "a", zone: null }, { zone: "" }];
    expect(sampledFields(samples, fields)).toEqual(new Set(["_timestamp", "service", "host"]));
  });

  it("cannot tell without rows, or from rows holding only the interesting fields", () => {
    expect(sampledFields([], fields)).toBeNull();
    expect(sampledFields([{ _timestamp: 1, service: "api" }], fields)).toBeNull();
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
    const out = selectCandidateFields(
      fields,
      [{ sampled: "x", indexed: "y", interesting: "z" }],
      [],
      opts,
    );
    expect(out.map((c) => c.name)).toEqual(["interesting", "indexed", "sampled", "plain"]);
  });

  it("puts fields with no value in the loaded rows last, even interesting or indexed ones", () => {
    const fields: DrillDownStreamField[] = [
      { name: "level", isInterestingField: true },
      { name: "severity", isIndexed: true },
      { name: "host" },
    ];
    const out = selectCandidateFields(fields, [{ host: "a" }], [], opts);
    expect(out.map((c) => c.name)).toEqual(["host", "level", "severity"]);
  });

  it("ranks by interest when quick mode loaded only the interesting fields", () => {
    const fields: DrillDownStreamField[] = [
      { name: "service", isInterestingField: true },
      { name: "pod", isIndexed: true },
      { name: "host" },
    ];
    const out = selectCandidateFields(fields, [{ _timestamp: 1, service: "api" }], [], opts);
    expect(out.map((c) => c.name)).toEqual(["service", "pod", "host"]);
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
  it("asks one side's top five values per field, the NULL group marked apart from a stored '(no value)'", () => {
    expect(buildValuesSql("app", "host", "_timestamp", brushSides, "baseline")).toBe(
      `SELECT COALESCE(CAST("host" AS VARCHAR), '(no value)') AS value, "host" IS NULL AS nv, count("_timestamp") AS c FROM "app" ` +
        `WHERE (level = 'x') AND ("_timestamp" < 1 OR "_timestamp" > 2) GROUP BY "host" ORDER BY c DESC LIMIT 5`,
    );
  });

  it("asks both sides' top values in one query, ranked by side share with each side total on every row", () => {
    const sql = buildValuesCompareSql("app", "host", "_timestamp", brushSides);
    const branch = (side: string, pred: string) =>
      `SELECT COALESCE(CAST("host" AS VARCHAR), '(no value)') AS value, "host" IS NULL AS nv, '${side}' AS series, count("_timestamp") AS c ` +
      `FROM "app" WHERE (level = 'x') AND (${pred}) GROUP BY "host"`;
    expect(sql).toContain(
      `FROM (${branch("selection", '"_timestamp" >= 1 AND "_timestamp" <= 2')} UNION ALL ${branch(
        "baseline",
        '"_timestamp" < 1 OR "_timestamp" > 2',
      )}) AS u0`,
    );
    expect(sql).toMatch(/^SELECT value, nv, series, c, ns, nb FROM /);
    expect(sql).toContain("DENSE_RANK() OVER (ORDER BY mx DESC, value, nv)");
    expect(sql).toContain("SUM(CASE WHEN series = 'selection' THEN c ELSE 0 END) OVER () AS ns");
    expect(sql).toContain("SUM(CASE WHEN series = 'baseline' THEN c ELSE 0 END) OVER () AS nb");
    expect(sql).toContain(
      "MAX(CAST(c AS DOUBLE) / NULLIF(CASE WHEN series = 'selection' THEN ns ELSE nb END, 0)) OVER (PARTITION BY value, nv) AS mx",
    );
    expect(sql).toMatch(/WHERE rk <= 5 ORDER BY c DESC$/);
    expect(sql.match(/ FROM "app" /g)).toHaveLength(2);
  });

  it("summarises and bins a numeric field for both sides in one query", () => {
    const stats = buildNumericStatsCompareSql("app", "latency", brushSides);
    expect(stats.split(" UNION ALL ")).toEqual([
      `SELECT 'selection' AS series, ${buildNumericStatsSql("app", "latency", brushSides, "selection").slice(7)}`,
      `SELECT 'baseline' AS series, ${buildNumericStatsSql("app", "latency", brushSides, "baseline").slice(7)}`,
    ]);
    const bins = buildBinsCompareSql(
      "app",
      "latency",
      { lo: 0, hi: 24, count: 24, log: false },
      brushSides,
    );
    const parts = bins.split(" UNION ALL ");
    expect(parts).toHaveLength(2);
    expect(parts[0]).toMatch(/^SELECT 'selection' AS series, LEAST\(/);
    expect(parts[1]).toMatch(
      /^SELECT 'baseline' AS series, LEAST\(.*"_timestamp" < 1 .* GROUP BY b$/,
    );
  });

  it("counts a side's rows and summarises one numeric field per query", () => {
    const sides: DrillDownSides = { mode: "none", common: "", selection: "", baseline: "" };
    expect(buildSideCountSql("app", sides, "selection")).toBe('SELECT count(*) AS n FROM "app"');
    expect(buildNumericStatsSql("app", "latency", brushSides, "selection")).toBe(
      'SELECT count(*) AS n, count("latency") AS c0, approx_percentile_cont("latency", 0.5) AS m0, ' +
        'approx_percentile_cont("latency", 0.9) AS q0, approx_percentile_cont("latency", 0.99) AS r0, ' +
        'min("latency") AS lo0, max("latency") AS hi0 FROM "app" ' +
        `WHERE (level = 'x') AND ("_timestamp" >= 1 AND "_timestamp" <= 2)`,
    );
  });

  it("builds the histogram on the common filter only, leaving the interval to the server as Search does", () => {
    expect(
      buildHistogramSql("app", "_timestamp", brushSides, { start: 0, end: 3_600_000_000 }),
    ).toBe(
      `SELECT histogram("_timestamp") AS t, count(*) AS c FROM "app" WHERE (level = 'x') GROUP BY t ORDER BY t LIMIT 361`,
    );
  });

  it("builds one together query for both sides with escaped values and casts for numeric types", () => {
    const sql = buildTogetherCompareSql(
      "app",
      [
        { field: "host", raw: "o'neil", numericType: false },
        { field: "code", raw: "500", numericType: true },
      ],
      brushSides,
    );
    const preds = `AND ("host" = 'o''neil') AND (CAST("code" AS VARCHAR) = '500')`;
    expect(sql).toBe(
      `SELECT 'selection' AS series, count(*) AS n FROM "app" WHERE (level = 'x') AND ("_timestamp" >= 1 AND "_timestamp" <= 2) ${preds}` +
        ` UNION ALL SELECT 'baseline' AS series, count(*) AS n FROM "app" WHERE (level = 'x') AND ("_timestamp" < 1 OR "_timestamp" > 2) ${preds}`,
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

  it("never groups by a constant bucket for a single-valued field", () => {
    const sql = buildBinsSql(
      "app",
      "bytes",
      { lo: 0, hi: 0, count: 1, log: false },
      brushSides,
      "selection",
    );
    expect(sql).toBe(
      'SELECT 0 AS b, count(*) AS c FROM "app" ' +
        `WHERE (level = 'x') AND ("_timestamp" >= 1 AND "_timestamp" <= 2) AND ("bytes" IS NOT NULL)`,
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
      needsSlowThreshold(input({ preset: "slow", fields, selection: { start: 2000, end: 3000 } })),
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

describe("custom selections and the before baseline", () => {
  const box = { sql: '"duration" >= 1000 AND "duration" < 5000', label: "1 ms – 5 ms" };

  it("custom: compares the box against everything else and wins over a preset", () => {
    const sides = buildSides(
      input({ customSelection: box, preset: "errors", fields: [{ name: "level", type: "Utf8" }] }),
    );
    expect(sides).toEqual({
      mode: "custom",
      common: "",
      selection: box.sql,
      baseline: `(${box.sql}) IS NOT TRUE`,
    });
  });

  it("custom with a brush ANDs the box with the window", () => {
    const sides = buildSides(
      input({ customSelection: box, selection: { start: 4000, end: 5000 } }),
    );
    expect(sides.mode).toBe("custom");
    expect(sides.selection).toBe(
      `(${box.sql}) AND ("_timestamp" >= 4000 AND "_timestamp" <= 5000)`,
    );
  });

  it("before: a same-length window just before the brush, clipped to the range", () => {
    const sides = buildSides(
      input({ selection: { start: 4000, end: 5000 }, baselineMode: "before" }),
    );
    expect(sides.baseline).toBe('("_timestamp" >= 2999 AND "_timestamp" < 4000)');
    expect(beforeWindow({ start: 1500, end: 5000 }, { start: 1000, end: 9000 })).toEqual({
      start: 1000,
      end: 1500,
    });
  });

  it("before: as long as the inclusive selection, so a bucket's first event is kept", () => {
    const step = 60_000_000;
    const snapped = { start: 10 * step, end: 11 * step - 1 };
    expect(beforeWindow(snapped, { start: 0, end: 20 * step })).toEqual({
      start: 9 * step,
      end: 10 * step,
    });
  });

  it("before: keeps the box in the earlier window", () => {
    const sides = buildSides(
      input({
        customSelection: box,
        selection: { start: 4000, end: 5000 },
        baselineMode: "before",
      }),
    );
    expect(sides.baseline).toBe(`(${box.sql}) AND ("_timestamp" >= 2999 AND "_timestamp" < 4000)`);
  });

  it("before: a window ahead of the range is empty by construction", () => {
    const sides = buildSides(input({ customSelection: box, baselineMode: "before" }));
    expect(sides).toMatchObject({ baseline: "false", baselineOutOfRange: true });
    expect(beforeWindow({ start: 1000, end: 2000 }, { start: 1000, end: 9000 })).toBeNull();
  });
});

describe("traces streams", () => {
  it("detects span errors and only HTTP-named codes", () => {
    expect(
      detectErrorRule(
        [
          { name: "status_code", type: "Int64" },
          { name: "span_status", type: "Utf8" },
        ],
        "traces",
      ),
    ).toEqual({ sql: `"span_status" = 'ERROR'`, text: "span_status = ERROR" });
    expect(detectErrorRule([{ name: "status_code", type: "Int64" }], "traces")).toBeNull();
    expect(detectErrorRule([{ name: "http_status_code", type: "Int64" }], "traces")?.sql).toBe(
      '"http_status_code" >= 500',
    );
    expect(detectErrorRule([{ name: "status_code", type: "Int64" }])?.sql).toBe(
      '"status_code" >= 500',
    );
  });

  it("knows the unit of duration-like fields", () => {
    expect(durationUnit("duration", "traces")).toBe("us");
    expect(durationUnit("duration", "logs")).toBeNull();
    expect(durationUnit("latency_ms", "logs")).toBe("ms");
    expect(durationUnit("busy_ns", "traces")).toBe("ns");
    expect(durationUnit("upstream_service_time", "logs")).toBeNull();
  });

  it("compares duration and status_code, skipping the span time columns", () => {
    const samples = Array.from({ length: 60 }, (_, i) => ({
      duration: 1000 + i,
      status_code: i % 3,
      span_id: `s${i}`,
    }));
    const out = selectCandidateFields(
      [
        { name: "duration", type: "Int64" },
        { name: "status_code", type: "Int64" },
        { name: "span_id", type: "Utf8" },
        { name: "start_time", type: "UInt64" },
      ],
      samples,
      [],
      { timestampColumn: "_timestamp", streamType: "traces" },
    );
    expect(out.map((c) => [c.name, c.kind])).toEqual([
      ["duration", "numeric"],
      ["status_code", "categorical"],
    ]);
  });
});

describe("duration units on candidates", () => {
  it("marks numeric duration-like fields with their stored unit", () => {
    const fields = [
      { name: "duration", type: "Int64" },
      { name: "busy_ns", type: "Int64" },
      { name: "latency_ms", type: "Float64" },
      { name: "idle_ns", type: "Utf8" },
      { name: "bytes", type: "Int64" },
    ];
    const units = (streamType: string) =>
      Object.fromEntries(
        selectCandidateFields(fields, [], [], { timestampColumn: "_timestamp", streamType }).map(
          (c) => [c.name, c.unit ?? null],
        ),
      );
    expect(units("traces")).toEqual({
      duration: "us",
      busy_ns: "ns",
      latency_ms: "ms",
      idle_ns: null,
      bytes: "bytes",
    });
    expect(units("logs").duration).toBeNull();
  });

  it("splits a brush into an inclusive window and its exact complement", () => {
    const sides = buildSides(input({ selection: { start: 2010, end: 2019 } }));
    expect(sides.selection).toBe('"_timestamp" >= 2010 AND "_timestamp" <= 2019');
    expect(sides.baseline).toBe('"_timestamp" < 2010 OR "_timestamp" > 2019');
  });
});

describe("fieldUnit", () => {
  it("reads size-like names as bytes on any stream and keeps duration units first", () => {
    for (const name of [
      "bytes",
      "bytes_sent",
      "body_bytes_received",
      "request_bytes",
      "response_size",
      "content_length",
      "body_length",
      "PayloadSize",
      "size_bytes",
      "body_bytes_sent",
      "upstream_response_length",
      "resource_transfer_size",
    ]) {
      expect(fieldUnit(name, "logs"), name).toBe("bytes");
    }
    expect(fieldUnit("duration", "traces")).toBe("us");
    expect(fieldUnit("latency_ms", "logs")).toBe("ms");
    expect(fieldUnit("retries", "logs")).toBeNull();
    expect(fieldUnit("lengthy", "logs")).toBeNull();
  });

  it("leaves counts and already-scaled sizes unitless", () => {
    for (const name of [
      "batch_size",
      "queue_length",
      "page_size",
      "group_size",
      "size_gb",
      "memory_size_mb",
    ]) {
      expect(fieldUnit(name, "logs"), name).toBeNull();
    }
  });
});

describe("integer bin specs", () => {
  it("uses whole-number edges of equal width for small integer ranges", () => {
    expect(computeBinSpec([{ min: 0, max: 2, p99: 2 }], true)).toEqual({
      lo: 0,
      hi: 3,
      count: 3,
      log: false,
    });
    expect(computeBinSpec([{ min: 0, max: 60, p99: 60 }], true)).toEqual({
      lo: 0,
      hi: 63,
      count: 21,
      log: false,
    });
  });

  it("falls back to log bins for wide integer ranges", () => {
    expect(computeBinSpec([{ min: 0, max: 50_000, p99: 50_000 }], true)?.log).toBe(true);
  });
});

describe("histogram breakdown", () => {
  const sides: DrillDownSides = { mode: "none", common: "a = 1", selection: "", baseline: "" };

  const range = { start: 0, end: 3_600_000_000 };
  const day = 86_400_000_000;

  it("groups by time and the field only when a breakdown is set", () => {
    expect(buildHistogramSql("app", "_timestamp", sides, range)).toBe(
      'SELECT histogram("_timestamp") AS t, count(*) AS c FROM "app" WHERE (a = 1) GROUP BY t ORDER BY t LIMIT 361',
    );
    expect(buildHistogramSql("app", "_timestamp", sides, range, "level")).toBe(
      'SELECT histogram("_timestamp") AS t, "level" AS k, count(*) AS c FROM "app" WHERE (a = 1) GROUP BY t, k ORDER BY t LIMIT 36100',
    );
  });

  it("asks for every bucket of every series, past the server's default row cap", () => {
    expect(histogramRowLimit(range, false)).toBe(361);
    expect(histogramRowLimit(range, true)).toBeGreaterThan(1000);
    // Past 60 days the server draws one bucket a day, so a long range needs more rows.
    expect(histogramRowLimit({ start: 0, end: 400 * day }, false)).toBe(402);
    expect(histogramRowLimit({ start: 0, end: 400 * day }, true)).toBe(40200);
    expect(
      buildHistogramSql("app", "_timestamp", sides, { start: 0, end: 400 * day }, "level"),
    ).toMatch(/ LIMIT 40200$/);
  });
});

describe("traces count + sample", () => {
  const hour = 3600 * 1_000_000;
  const base = (patch: Partial<DrillDownAnalysisInput> = {}): DrillDownAnalysisInput => ({
    org: "o",
    streamName: "default",
    streamType: "traces",
    range: { start: 0, end: 24 * hour },
    baseFilter: "",
    fields: [{ name: "span_status", type: "Utf8" }],
    samples: [],
    pinned: [],
    selection: null,
    preset: null,
    timestampColumn: "_timestamp",
    ...patch,
  });

  it("samples traces only", () => {
    expect(usesSampling("traces")).toBe(true);
    expect(usesSampling("logs")).toBe(false);
  });

  it("counts rows and distinct traces exactly", () => {
    expect(buildCountSql("default", '("x" = 1)')).toBe(
      'SELECT count(*) AS n, approx_distinct(trace_id) AS traces FROM "default" WHERE ("x" = 1)',
    );
    expect(buildCountSql("default", "")).toBe(
      'SELECT count(*) AS n, approx_distinct(trace_id) AS traces FROM "default"',
    );
  });

  it("sizes the span_id hash threshold for about 2,000 rows and keeps every row at or below it", () => {
    expect(sampleThreshold(2000)).toBeNull();
    expect(sampleThreshold(4000)).toBe("80000000");
    expect(sampleThreshold(1_000_000_000)).toBe("0000218e");
    expect(buildSampleSql("default", '("x" = 1)', ["a", "b"], 1500)).toBe(
      'SELECT "a", "b" FROM "default" WHERE ("x" = 1) LIMIT 4000',
    );
    expect(buildSampleSql("default", "", ["a"], 8000)).toBe(
      `SELECT "a" FROM "default" WHERE lower(right(span_id, 8)) < '40000000' LIMIT 4000`,
    );
  });

  it("samples every panel-able column but system, timestamp and per-span bookkeeping ones", () => {
    const fields = [
      { name: "_timestamp" },
      { name: "_o2_id" },
      { name: "service_name" },
      { name: "start_time" },
      { name: "events" },
      { name: "AWS", label: true },
      { name: "duration" },
    ];
    expect(sampleColumns(fields, { timestampColumn: "_timestamp", streamType: "traces" })).toEqual([
      "service_name",
      "duration",
    ]);
  });

  it("narrows a rest-of-range baseline to 3 h either side of the window", () => {
    const input = base({ selection: { start: 10 * hour, end: 11 * hour - 1 } });
    const pops = sidePopulations(input, buildSides(input));
    expect(pops.selection).toMatchObject({ start: 10 * hour, end: 11 * hour });
    expect(pops.baseline).toMatchObject({ start: 7 * hour, end: 14 * hour });
    expect(pops.baseline?.where).toBe('("_timestamp" < 36000000000 OR "_timestamp" > 39599999999)');
    expect(pops.capped).toBe(true);
  });

  it("keeps the whole range when the window is within 3 h of both ends", () => {
    const input = base({
      range: { start: 0, end: 4 * hour },
      selection: { start: hour, end: 2 * hour },
    });
    const pops = sidePopulations(input, buildSides(input));
    expect(pops.baseline).toMatchObject({ start: 0, end: 4 * hour });
    expect(pops.capped).toBe(false);
  });

  it("uses the same-length window before the selection in before mode", () => {
    const input = base({
      selection: { start: 10 * hour, end: 11 * hour },
      baselineMode: "before",
    });
    const pops = sidePopulations(input, buildSides(input));
    expect(pops.baseline).toMatchObject({ start: 9 * hour - 1, end: 10 * hour });
    expect(pops.capped).toBe(false);
  });

  it("scans each half for recent and the whole range for presets and browsing", () => {
    const recent = base({ preset: "recent" });
    expect(sidePopulations(recent, buildSides(recent))).toMatchObject({
      selection: { start: 12 * hour, end: 24 * hour },
      baseline: { start: 0, end: 12 * hour },
    });
    const errors = base({ preset: "errors", baseFilter: "x = 1" });
    const pops = sidePopulations(errors, buildSides(errors));
    expect(pops.selection).toEqual({
      where: "(x = 1) AND ((\"span_status\" = 'ERROR'))",
      start: 0,
      end: 24 * hour,
    });
    expect(pops.baseline).toMatchObject({ start: 0, end: 24 * hour });
    const none = base();
    expect(sidePopulations(none, buildSides(none)).baseline).toBeNull();
  });

  it("queries no baseline whose window lies outside the range", () => {
    const input = base({
      customSelection: { sql: '"duration" > 5', label: "slow" },
      baselineMode: "before",
    });
    expect(sidePopulations(input, buildSides(input)).baseline).toBeNull();
  });

  describe("a window partly or wholly outside the range", () => {
    const range = { start: 10 * hour, end: 20 * hour };

    it("cuts the window to the range, or drops it when nothing is left", () => {
      expect(selectionInRange({ start: 9 * hour, end: 11 * hour }, range)).toEqual({
        start: 10 * hour,
        end: 11 * hour,
      });
      expect(selectionInRange({ start: 19 * hour, end: 21 * hour }, range)).toEqual({
        start: 19 * hour,
        end: 20 * hour - 1,
      });
      expect(selectionInRange({ start: 12 * hour, end: 13 * hour }, range)).toEqual({
        start: 12 * hour,
        end: 13 * hour,
      });
      expect(selectionInRange({ start: 1 * hour, end: 2 * hour }, range)).toBeNull();
      expect(selectionInRange({ start: 9 * hour, end: 10 * hour }, range)).toBeNull();
      expect(selectionInRange(null, range)).toBeNull();
    });

    it("queries only the part of a straddling window inside the range", () => {
      const input = base({ range, selection: { start: 9 * hour, end: 11 * hour } });
      const sides = buildSides(input);
      expect(sides.selection).toBe(`"_timestamp" >= ${10 * hour} AND "_timestamp" <= ${11 * hour}`);
      expect(sides.baseline).toBe(`"_timestamp" < ${10 * hour} OR "_timestamp" > ${11 * hour}`);
      const pops = sidePopulations(input, sides);
      expect(pops.selection).toMatchObject({ start: 10 * hour, end: 11 * hour + 1 });
      expect(pops.baseline).toMatchObject({ start: 10 * hour, end: 14 * hour + 1 });
    });

    it("finds no before window for a window cut at the range start", () => {
      const input = base({
        range,
        selection: { start: 9 * hour, end: 11 * hour },
        baselineMode: "before",
      });
      const sides = buildSides(input);
      expect(sides).toMatchObject({ baseline: "false", baselineOutOfRange: true });
      expect(sidePopulations(input, sides).baseline).toBeNull();
    });

    it("measures the before window from the cut window", () => {
      const input = base({
        range,
        selection: { start: 19 * hour, end: 21 * hour },
        baselineMode: "before",
      });
      const pops = sidePopulations(input, buildSides(input));
      expect(pops.selection).toMatchObject({ start: 19 * hour, end: 20 * hour });
      // The cut window is one hour of inclusive µs, so the before window is one hour too.
      expect(pops.baseline).toMatchObject({ start: 18 * hour, end: 19 * hour });
    });

    it("analyses as if nothing were selected when the window lies wholly outside", () => {
      const outside = { start: 1 * hour, end: 2 * hour };
      expect(buildSides(base({ range, selection: outside })).mode).toBe("none");
      const errors = base({ range, selection: outside, preset: "errors" });
      expect(buildSides(errors).mode).toBe("errors");
      expect(sidePopulations(errors, buildSides(errors)).selection).toMatchObject(range);
      const slow = base({
        range,
        selection: outside,
        preset: "slow",
        fields: [{ name: "duration", type: "Int64" }],
      });
      expect(needsSlowThreshold(slow)).toBe(true);
    });

    it("keeps a custom selection without the window when the window lies wholly outside", () => {
      const box = { sql: '"duration" >= 1000', label: "≥ 1 ms" };
      const sides = buildSides(
        base({ range, selection: { start: 1 * hour, end: 2 * hour }, customSelection: box }),
      );
      expect(sides).toMatchObject({ mode: "custom", selection: box.sql });
    });
  });
});
