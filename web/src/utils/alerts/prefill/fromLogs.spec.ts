import { describe, it, expect } from "vitest";
import { buildPrefillFromLogs, logsAlertSnapshot, type LogsPrefillInput } from "./fromLogs";
import { isPrefillBlocked, normalizePrefill, withStream } from "../alertPrefill";

// Unless a case says otherwise, Logs resolves the typed filter to itself.
const logs = (overrides: Partial<LogsPrefillInput> = {}): LogsPrefillInput => {
  const rawQuery = overrides.rawQuery ?? "code = 200";
  return {
    streamNames: ["k8s_logs"],
    streamType: "logs",
    sqlMode: false,
    rawQuery,
    resolvedSql: `select * from "k8s_logs"${rawQuery ? ` WHERE ${rawQuery}` : ""}`,
    datetime: { type: "relative", relativeTimePeriod: "15m" },
    ...overrides,
  };
};

const keys = (p: ReturnType<typeof buildPrefillFromLogs>) => p.warnings.map((w) => w.key);

describe("buildPrefillFromLogs", () => {
  describe("query selection", () => {
    it("uses the editor content verbatim in SQL mode", () => {
      const p = buildPrefillFromLogs(
        logs({ sqlMode: true, rawQuery: 'SELECT * FROM "k8s_logs" WHERE a = 1' }),
      );
      expect(p.sql).toBe('SELECT * FROM "k8s_logs" WHERE a = 1');
      expect(keys(p)).not.toContain("convertedToSql");
    });

    it("draws a simple filter as builder conditions, with no SQL and no conversion note", () => {
      const p = buildPrefillFromLogs(logs());
      expect(p.queryType).toBe("custom");
      expect(p.sql).toBeUndefined();
      expect(p.conditions).toMatchObject({
        filterType: "group",
        logicalOperator: "AND",
        conditions: [{ filterType: "condition", column: "code", operator: "=", value: "200" }],
      });
      // One match fires, as on the count-SQL path.
      expect(p.triggerThreshold).toBe(1);
      expect(p.triggerOperator).toBe(">=");
      expect(keys(p)).not.toContain("convertedToSql");
    });

    it("counts a fractional or exponent number in SQL, where the backend keeps its type", () => {
      for (const rawQuery of ["duration_ms > 1.5", "latency < .25", "size >= 1e3"]) {
        const p = buildPrefillFromLogs(
          logs({ rawQuery, resolvedSql: `select * from "k8s_logs" WHERE ${rawQuery}` }),
        );
        expect(p.queryType).toBe("sql");
        expect(p.sql).toBe(
          `SELECT count(*) AS matches FROM "k8s_logs" WHERE ${rawQuery} HAVING count(*) >= 1`,
        );
        expect(keys(p)).toContain("convertedToSql");
      }
    });

    it("still draws a number inside a quoted value or a field name", () => {
      const p = buildPrefillFromLogs(logs({ rawQuery: "version = '1.5' AND http2 = 200" }));
      expect(p.queryType).toBe("custom");
    });

    it("counts an empty-value comparison in SQL, since the builder refuses an empty value", () => {
      const p = buildPrefillFromLogs(
        logs({
          rawQuery: "message = ''",
          resolvedSql: "select * from \"k8s_logs\" WHERE message = ''",
        }),
      );
      expect(p.queryType).toBe("sql");
      expect(p.sql).toBe(
        "SELECT count(*) AS matches FROM \"k8s_logs\" WHERE message = '' HAVING count(*) >= 1",
      );
    });

    it("keeps a value-less operator such as IS NULL in the builder", () => {
      const p = buildPrefillFromLogs(logs({ rawQuery: "trace_id IS NULL" }));
      expect(p.queryType).toBe("custom");
    });

    it("keeps AND / OR, comparisons and IS NULL in the builder", () => {
      const p = buildPrefillFromLogs(
        logs({ rawQuery: "level = 'warn' OR (code >= 500 AND trace_id IS NOT NULL)" }),
      );
      expect(p.queryType).toBe("custom");
      const [first, second] = p.conditions!.conditions;
      expect(first).toMatchObject({ column: "level", operator: "=", value: "warn" });
      expect(second).toMatchObject({ filterType: "group", logicalOperator: "OR" });
      expect(second.conditions).toEqual([
        expect.objectContaining({ column: "code", operator: ">=", value: "500" }),
        expect.objectContaining({ column: "trace_id", operator: "is_not_null" }),
      ]);
    });

    // The count SQL is always exact; the builder takes only what it evaluates the same way.
    it.each([
      ["str_match on a numeric column", "str_match(status, '50')"],
      ["LIKE", "path LIKE '%/api%'"],
      ["IN", "code IN (500, 503)"],
      ["a boolean literal", "is_error = true"],
      ["a column on the right", "code = status"],
      ["a function on the left", "lower(level) = 'warn'"],
      ["NOT", "NOT level = 'warn'"],
    ])("counts %s in SQL", (_, rawQuery) => {
      const p = buildPrefillFromLogs(logs({ rawQuery }));
      expect(p.queryType).toBe("sql");
      expect(p.sql).toBe(
        `SELECT count(*) AS matches FROM "k8s_logs" WHERE ${rawQuery} HAVING count(*) >= 1`,
      );
    });

    it("turns a filter the builder cannot draw into a saveable count of the resolved filter", () => {
      const p = buildPrefillFromLogs(
        logs({
          rawQuery: "match_all('timeout')",
          resolvedSql:
            "select * from \"k8s_logs\" WHERE match_all('timeout') ORDER BY _timestamp DESC",
        }),
      );
      expect(p.queryType).toBe("sql");
      expect(p.sql).toBe(
        "SELECT count(*) AS matches FROM \"k8s_logs\" WHERE match_all('timeout') HAVING count(*) >= 1",
      );
      // count(*) returns one row even at 0, so the gate is the HAVING, not the row count.
      expect(p.triggerThreshold).toBe(1);
      expect(p.triggerOperator).toBe(">=");
      expect(keys(p)).toContain("convertedToSql");
      expect(keys(p)).not.toContain("orderByStripped");
    });

    it("counts the first stream's arm of a multi-stream search and says only it is used", () => {
      const p = buildPrefillFromLogs(
        logs({
          streamNames: ["a", "b"],
          rawQuery: "NOT (code = 200)",
          resolvedSql: `select *, 'a' as _stream_name from "a" WHERE NOT (code = 200) UNION ALL BY NAME select *, 'b' as _stream_name from "b" WHERE NOT (code = 200) ORDER BY _timestamp DESC`,
        }),
      );
      expect(p.sql).toBe(
        'SELECT count(*) AS matches FROM "a" WHERE NOT (code = 200) HAVING count(*) >= 1',
      );
      expect(keys(p)).toContain("joinSingleStream");
    });

    it("reads a UNION ALL inside a quoted literal as text, not as the next stream's arm", () => {
      const where = "match_all('union all failure')";
      const p = buildPrefillFromLogs(
        logs({
          streamNames: ["a", "b"],
          rawQuery: where,
          resolvedSql: `select *, 'a' as _stream_name from "a" WHERE ${where} UNION ALL BY NAME select *, 'b' as _stream_name from "b" WHERE ${where}`,
        }),
      );
      expect(p.sql).toBe(`SELECT count(*) AS matches FROM "a" WHERE ${where} HAVING count(*) >= 1`);
    });

    it("reads the selected stream's arm when the search left that stream out of the front", () => {
      const p = buildPrefillFromLogs(
        logs({
          streamNames: ["a", "b"],
          rawQuery: "match_all('x')",
          resolvedSql: `select "_timestamp",level, 'b' as _stream_name from "b" WHERE match_all('x') UNION ALL BY NAME select "_timestamp",level, 'a' as _stream_name from "a" WHERE NOT (level = 'x')`,
        }),
      );
      expect(p.sql).toBe(
        `SELECT count(*) AS matches FROM "a" WHERE NOT (level = 'x') HAVING count(*) >= 1`,
      );
    });

    // Logs puts the stream's own name in place of _stream_name, which is no column the alert can read.
    it("draws the selected stream's resolved filter, not the typed one", () => {
      const rawQuery = "level = 'error' AND _stream_name != 'rum'";
      const p = buildPrefillFromLogs(
        logs({
          streamNames: ["app", "rum"],
          rawQuery,
          resolvedSql: `select *, 'app' as _stream_name from "app" WHERE level = 'error' AND 'app' != 'rum' UNION ALL BY NAME select *, 'rum' as _stream_name from "rum" WHERE level = 'error' AND 'rum' != 'rum'`,
        }),
      );
      expect(p.queryType).toBe("sql");
      expect(p.sql).toBe(
        `SELECT count(*) AS matches FROM "app" WHERE level = 'error' AND 'app' != 'rum' HAVING count(*) >= 1`,
      );
      expect(JSON.stringify(p.conditions ?? null)).not.toContain("_stream_name");
    });

    it("rebuilds the count for a second stream the user picks, with that stream's own literal", () => {
      const p = buildPrefillFromLogs(
        logs({
          streamNames: ["app", "rum"],
          rawQuery: "level = 'error' AND _stream_name != 'rum'",
          resolvedSql: `select *, 'app' as _stream_name from "app" WHERE level = 'error' AND 'app' != 'rum' UNION ALL BY NAME select *, 'rum' as _stream_name from "rum" WHERE level = 'error' AND 'rum' != 'rum'`,
        }),
      );
      const rum = withStream(normalizePrefill(p), "rum");
      expect(rum.streamName).toBe("rum");
      expect(rum.queryType).toBe("sql");
      expect(rum.sql).toBe(
        `SELECT count(*) AS matches FROM "rum" WHERE level = 'error' AND 'rum' != 'rum' HAVING count(*) >= 1`,
      );
    });

    it("rebuilds the builder conditions for a second stream under its own mapped column", () => {
      const p = buildPrefillFromLogs(
        logs({
          streamNames: ["app", "rum"],
          rawQuery: "severity = 'error'",
          resolvedSql: `select *, 'app' as _stream_name from "app" WHERE level = 'error' UNION ALL BY NAME select *, 'rum' as _stream_name from "rum" WHERE severity = 'error'`,
        }),
      );
      const rum = withStream(normalizePrefill(p), "rum");
      expect(rum.queryType).toBe("custom");
      expect(rum.sql).toBeUndefined();
      expect(rum.conditions!.conditions).toEqual([
        expect.objectContaining({ column: "severity", operator: "=", value: "error" }),
      ]);
      expect(withStream(normalizePrefill(p), "app").conditions!.conditions).toEqual([
        expect.objectContaining({ column: "level" }),
      ]);
    });

    // Logs leaves out a stream that lacks a filter field; that stream has no query to alert on.
    it("offers only the streams the search ran, never one with another stream's filter", () => {
      const p = buildPrefillFromLogs(
        logs({
          streamNames: ["a", "b"],
          rawQuery: "code = 500",
          resolvedSql: `select *, 'b' as _stream_name from "b" WHERE code = 500`,
        }),
      );
      expect(p.streamName).toBe("b");
      expect(p.streamCandidates).toEqual([{ name: "b", type: "logs" }]);
      expect(p.conditions!.conditions).toEqual([
        expect.objectContaining({ column: "code", value: "500" }),
      ]);
      expect(keys(p)).not.toContain("joinSingleStream");
    });

    it("blocks a multi-stream search whose resolved query names no selected stream", () => {
      const p = normalizePrefill(
        buildPrefillFromLogs(
          logs({
            streamNames: ["a", "b"],
            rawQuery: "code = 500",
            resolvedSql: 'select [FIELD_LIST] from "[INDEX_NAME]" [WHERE_CLAUSE]',
          }),
        ),
      );
      expect(isPrefillBlocked(p)).toBe(true);
      expect(p.conditions).toBeUndefined();
    });

    it("draws a single stream's plain typed filter when its resolved query cannot be read", () => {
      const p = buildPrefillFromLogs(
        logs({ rawQuery: "code = 500", resolvedSql: 'select [FIELD_LIST] from "[INDEX_NAME]"' }),
      );
      expect(p.queryType).toBe("custom");
      expect(isPrefillBlocked(normalizePrefill(p))).toBe(false);
    });

    it("draws an equivalent field under the column the selected stream has", () => {
      const p = buildPrefillFromLogs(
        logs({
          streamNames: ["app", "rum"],
          rawQuery: "severity = 'error'",
          resolvedSql: `select *, 'app' as _stream_name from "app" WHERE level = 'error' UNION ALL BY NAME select *, 'rum' as _stream_name from "rum" WHERE severity = 'error'`,
        }),
      );
      expect(p.queryType).toBe("custom");
      expect(p.conditions!.conditions).toEqual([
        expect.objectContaining({ column: "level", operator: "=", value: "error" }),
      ]);
    });

    it("keeps a regex match in SQL, whose escapes differ from the builder's regexp_like", () => {
      for (const rawQuery of ["re_match(path, '\\bapi')", "re_not_match(path, '^/health')"]) {
        const p = buildPrefillFromLogs(
          logs({ rawQuery, resolvedSql: `select * from "k8s_logs" WHERE ${rawQuery}` }),
        );
        expect(p.queryType).toBe("sql");
        expect(p.sql).toBe(
          `SELECT count(*) AS matches FROM "k8s_logs" WHERE ${rawQuery} HAVING count(*) >= 1`,
        );
      }
    });

    it("keeps a single stream's quoted UNION ALL whole", () => {
      const where = "match_all('union all failure')";
      const p = buildPrefillFromLogs(
        logs({ rawQuery: where, resolvedSql: `select * from "k8s_logs" WHERE ${where}` }),
      );
      expect(p.sql).toBe(
        `SELECT count(*) AS matches FROM "k8s_logs" WHERE ${where} HAVING count(*) >= 1`,
      );
    });

    it("warns that a SQL-mode SELECT * cannot be saved as is", () => {
      const star = buildPrefillFromLogs(
        logs({ sqlMode: true, rawQuery: 'SELECT * FROM "k8s_logs" WHERE a = 1' }),
      );
      expect(keys(star)).toContain("selectStarInSql");
      const counted = buildPrefillFromLogs(
        logs({ sqlMode: true, rawQuery: 'SELECT count(*) AS n FROM "k8s_logs"' }),
      );
      expect(keys(counted)).not.toContain("selectStarInSql");
    });

    it("keeps the conversion note for a filter the condition builder cannot draw", () => {
      const p = buildPrefillFromLogs(logs({ rawQuery: "status=500 -404 AND is_error" }));
      expect(keys(p)).toContain("convertedToSql");
    });

    it("does not warn for a plain level = 'warn' or an AND of simple conditions", () => {
      for (const rawQuery of ["level = 'warn'", "level = 'warn' AND code >= 500"]) {
        expect(keys(buildPrefillFromLogs(logs({ rawQuery })))).not.toContain("convertedToSql");
      }
    });

    it("never leaks the unresolved WHERE template", () => {
      const p = normalizePrefill(
        buildPrefillFromLogs(
          logs({
            rawQuery: "status=500 -404 AND is_error",
            resolvedSql: 'select [FIELD_LIST] from "[INDEX_NAME]" [WHERE_CLAUSE]',
          }),
        ),
      );
      expect(keys(p)).toContain("unresolvedQuery");
      expect(isPrefillBlocked(p)).toBe(true);
    });
  });

  describe("display-only clauses", () => {
    it("strips LIMIT, which would otherwise cap the alert's count", () => {
      const p = buildPrefillFromLogs(
        logs({ sqlMode: true, rawQuery: 'SELECT * FROM "k8s_logs" LIMIT 100' }),
      );
      expect(p.sql).toBe('SELECT * FROM "k8s_logs"');
      expect(keys(p)).toContain("limitStripped");
    });

    it("strips ORDER BY", () => {
      const p = buildPrefillFromLogs(
        logs({ sqlMode: true, rawQuery: 'SELECT * FROM "k8s_logs" ORDER BY _timestamp DESC' }),
      );
      expect(p.sql).toBe('SELECT * FROM "k8s_logs"');
      expect(keys(p)).toContain("orderByStripped");
    });

    it("leaves a subquery's LIMIT alone", () => {
      const sql = 'SELECT * FROM "k8s_logs" WHERE id IN (SELECT id FROM "t" LIMIT 5)';
      const p = buildPrefillFromLogs(logs({ sqlMode: true, rawQuery: sql }));
      expect(p.sql).toBe(sql);
    });
  });

  describe("blocking cases", () => {
    it("blocks a histogram query — per-bucket rows cannot drive a threshold", () => {
      const p = buildPrefillFromLogs(
        logs({
          sqlMode: true,
          rawQuery: "SELECT histogram(_timestamp, '10 second') AS x, count(*) FROM \"k8s_logs\"",
        }),
      );
      expect(keys(p)).toContain("histogramNotSupported");
      expect(isPrefillBlocked(normalizePrefill(p))).toBe(true);
    });

    it("blocks when no stream is selected", () => {
      const p = buildPrefillFromLogs(logs({ streamNames: [] }));
      expect(keys(p)).toContain("noStream");
      expect(isPrefillBlocked(normalizePrefill(p))).toBe(true);
    });
  });

  describe("streams", () => {
    it("offers every selected stream as a candidate for the dialog", () => {
      const p = buildPrefillFromLogs(logs({ streamNames: ["a", "b"] }));
      expect(p.streamCandidates).toEqual([
        { name: "a", type: "logs" },
        { name: "b", type: "logs" },
      ]);
      expect(p.streamName).toBe("a");
    });

    it("warns that a join collapses to a single stream", () => {
      const p = buildPrefillFromLogs(
        logs({
          sqlMode: true,
          rawQuery: 'SELECT * FROM "a" JOIN "b" ON a.id = b.id',
          streamNames: ["a", "b"],
        }),
      );
      expect(keys(p)).toContain("joinSingleStream");
    });

    it("does not cry join for a single-stream query", () => {
      expect(
        keys(buildPrefillFromLogs(logs({ sqlMode: true, rawQuery: 'SELECT * FROM "a"' }))),
      ).not.toContain("joinSingleStream");
    });

    it("carries the stream type through for metrics and traces", () => {
      expect(buildPrefillFromLogs(logs({ streamType: "traces" })).streamType).toBe("traces");
    });
  });

  describe("transforms", () => {
    it("carries a VRL function and notes it was copied by value", () => {
      const p = buildPrefillFromLogs(logs({ transformType: "function", vrl: ".foo = 1" }));
      expect(p.vrlFunction).toBe(".foo = 1");
      expect(keys(p)).toContain("savedFunctionCopied");
    });
  });

  describe("time range", () => {
    it("maps a relative range to the rolling window", () => {
      expect(
        buildPrefillFromLogs(logs({ datetime: { type: "relative", relativeTimePeriod: "1h" } }))
          .periodMinutes,
      ).toBe(60);
    });

    it("converts an absolute range and warns", () => {
      const start = 1_700_000_000_000_000;
      const p = buildPrefillFromLogs(
        logs({
          datetime: { type: "absolute", startTime: start, endTime: start + 20 * 60_000_000 },
        }),
      );
      expect(p.periodMinutes).toBe(20);
      expect(keys(p)).toContain("absoluteToRolling");
    });
  });

  describe("advisories", () => {
    it("warns when the search has no filter at all", () => {
      expect(keys(buildPrefillFromLogs(logs({ rawQuery: "  " })))).toContain("broadMatch");
    });

    it("stays quiet about breadth when a filter is present", () => {
      expect(keys(buildPrefillFromLogs(logs()))).not.toContain("broadMatch");
    });

    it("opens a held filter with the filter-dropped warning, the same as patterns", () => {
      const p = normalizePrefill(
        buildPrefillFromLogs(
          logs({
            rawQuery: "status=500 -404 AND is_error",
            resolvedSql: 'select * from "k8s_logs"',
            heldFilterDropped: true,
          }),
        ),
      );
      expect(keys(p)).toContain("heldFilterDropped");
      expect(keys(p)).not.toContain("textFilterDropped");
      expect(keys(p)).toContain("broadMatch");
      expect(keys(p)).not.toContain("convertedToSql");
      expect(isPrefillBlocked(p)).toBe(false);
      expect(p.sql).toBe('SELECT count(*) AS matches FROM "k8s_logs" HAVING count(*) >= 1');
    });

    it("notes an empty result set without blocking", () => {
      const p = buildPrefillFromLogs(logs({ hasResults: false }));
      expect(keys(p)).toContain("noResults");
      expect(isPrefillBlocked(normalizePrefill(p))).toBe(false);
    });

    it("exposes an aggregate alias so the form can threshold on the number", () => {
      const p = buildPrefillFromLogs(
        logs({ sqlMode: true, rawQuery: 'SELECT count(*) AS total FROM "k8s_logs"' }),
      );
      expect(p.meta?.aggregateAlias).toBe("total");
    });
  });

  it("names the alert after the stream", () => {
    expect(buildPrefillFromLogs(logs()).name).toBe("Alert_from_k8s_logs");
  });

  it("produces a contract-valid prefill for an ordinary search", () => {
    const p = normalizePrefill(buildPrefillFromLogs(logs()));
    expect(isPrefillBlocked(p)).toBe(false);
    expect(p.source).toBe("logs");
    expect(p.streamName).toBe("k8s_logs");
  });
});

describe("logsAlertSnapshot", () => {
  const searchObj = () => ({
    data: {
      query: "code = 200",
      tempFunctionContent: ".a = 1",
      transformType: "function",
      stream: { selectedStream: ["k8s_logs", "app_logs"], streamType: "logs" },
      datetime: {
        type: "relative",
        relativeTimePeriod: "30m",
        startTime: 1,
        endTime: 2,
      },
      queryResults: { hits: [{ a: 1 }] },
    },
    meta: { sqlMode: true },
  });

  it("flattens searchObj into the adapter's input", () => {
    const snapshot = logsAlertSnapshot(searchObj(), "SELECT 1", "Asia/Kolkata");

    expect(snapshot).toEqual({
      streamNames: ["k8s_logs", "app_logs"],
      streamType: "logs",
      sqlMode: true,
      rawQuery: "code = 200",
      resolvedSql: "SELECT 1",
      vrl: ".a = 1",
      transformType: "function",
      datetime: { type: "relative", relativeTimePeriod: "30m", startTime: 1, endTime: 2 },
      timezone: "Asia/Kolkata",
      hasResults: true,
    });
  });

  it("reports no results when the last run returned none", () => {
    const obj = searchObj();
    obj.data.queryResults = { hits: [] };
    expect(logsAlertSnapshot(obj, "SELECT 1").hasResults).toBe(false);
  });

  it("survives a half-initialised searchObj without throwing", () => {
    expect(() => logsAlertSnapshot({}, "")).not.toThrow();

    const snapshot = logsAlertSnapshot({}, "");
    expect(snapshot.streamNames).toEqual([]);
    expect(snapshot.streamType).toBe("logs");
    expect(snapshot.datetime).toBeNull();
    expect(snapshot.hasResults).toBe(false);
  });

  it("carries the dropped-filter flag through to the adapter", () => {
    expect(logsAlertSnapshot(searchObj(), "SELECT 1", undefined, true).heldFilterDropped).toBe(
      true,
    );
    expect(logsAlertSnapshot(searchObj(), "SELECT 1").heldFilterDropped).toBeFalsy();
  });

  it("feeds the adapter end to end", () => {
    const p = buildPrefillFromLogs(logsAlertSnapshot(searchObj(), "SELECT 1"));
    expect(p.source).toBe("logs");
    expect(p.streamCandidates).toHaveLength(2);
    expect(p.periodMinutes).toBe(30);
  });
});
