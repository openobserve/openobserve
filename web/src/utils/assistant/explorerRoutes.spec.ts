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

import { b64DecodeUnicode } from "@/utils/formatters";

import {
  epochMs,
  explorerOf,
  explorerTarget,
  sqlStatements,
  streamTypeOf,
  whereClauseOf,
} from "./explorerRoutes";

const FROM = 1_760_000_000_000;
const TO = 1_760_000_900_000;

const sql = {
  language: "sql" as const,
  text: "SELECT * FROM \"default\" WHERE level = 'error' ORDER BY _timestamp",
  stream: "default",
  streamType: "logs",
  from: FROM,
  to: TO,
  org: "acme",
};

describe("explorerTarget", () => {
  it("opens Logs with the exact SQL, stream, absolute range in microseconds and a nonce, never a run flag", () => {
    expect(explorerTarget(sql, "logs", "42")).toEqual({
      name: "logs",
      query: {
        org_identifier: "acme",
        type: "ai_chat_query",
        t: "42",
        stream_type: "logs",
        sql_mode: "true",
        quick_mode: "false",
        show_histogram: "true",
        refresh: "0",
        fn_editor: "false",
        stream: "default",
        query: expect.any(String),
        from: String(FROM * 1000),
        to: String(TO * 1000),
      },
    });
    const route = explorerTarget(sql, "logs", "42");
    expect(b64DecodeUnicode(route.query!.query)).toBe(sql.text);
    expect(route.query).not.toHaveProperty("run");
  });

  it("opens Logs with the VRL function in the function editor when the query carries one", () => {
    const route = explorerTarget({ ...sql, functionContent: ".x = 1" }, "logs", "1");
    expect(route.query).toMatchObject({ fn_editor: "true" });
    expect(b64DecodeUnicode(route.query!.functionContent)).toBe(".x = 1");
  });

  it("opens Metrics with the PromQL and a millisecond range", () => {
    const route = explorerTarget(
      { language: "promql", text: "rate(x[5m])", from: FROM, to: TO, org: "acme" },
      "metrics",
      "1",
    );
    expect(route.name).toBe("metrics");
    expect(route.query).toMatchObject({ query_type: "promql", from: String(FROM), to: String(TO) });
    expect(b64DecodeUnicode(route.query!.query)).toBe("rate(x[5m])");
  });

  it("opens Traces with only the WHERE clause when the SQL is a plain filter", () => {
    const route = explorerTarget(
      { ...sql, streamType: "traces", text: "SELECT * FROM t WHERE duration > 10;" },
      "traces",
      "1",
    );
    expect(route.name).toBe("traces");
    expect(b64DecodeUnicode(route.query!.query)).toBe("duration > 10");
    expect(route.query).not.toHaveProperty("sql_mode");
    expect(route.query).not.toHaveProperty("tab");
  });

  it.each([
    "SELECT * FROM t WHERE duration > 10 ORDER BY 1",
    "SELECT service_name, count(*) FROM t GROUP BY service_name",
    "SELECT * FROM t LIMIT 5",
    "SELECT * FROM t WHERE a = 1 UNION SELECT * FROM t WHERE a = 2",
    "SELECT * FROM t JOIN u ON t.x = u.x WHERE t.y = 1",
    "SELECT * FROM (SELECT * FROM t) WHERE a = 1",
    "SELECT trace_id FROM t WHERE a = 1",
    "WITH x AS (SELECT * FROM t) SELECT * FROM x",
  ])(
    "opens Spans in SQL Mode with the full statement when it is more than a filter: %s",
    (text) => {
      const { stream: _s, ...noStream } = sql;
      const route = explorerTarget({ ...noStream, streamType: "traces", text }, "traces", "1");
      expect(route.query).toMatchObject({ tab: "spans", sql_mode: "true", stream: "t" });
      expect(b64DecodeUnicode(route.query!.query)).toBe(text);
    },
  );

  it("keeps the link's own stream over the one the SQL reads", () => {
    const text = "SELECT service_name, count(*) FROM t GROUP BY service_name";
    const route = explorerTarget({ ...sql, streamType: "traces", text }, "traces", "1");
    expect(route.query).toMatchObject({ stream: "default", sql_mode: "true", tab: "spans" });
  });

  it("names a plain filter's stream from its FROM when the link carries none", () => {
    const { stream: _s, ...noStream } = sql;
    const route = explorerTarget(
      { ...noStream, streamType: "traces", text: '/* hi */ SELECT * FROM "t" WHERE a = 1 -- x' },
      "traces",
      "1",
    );
    expect(route.query).toMatchObject({ stream: "t" });
    expect(route.query).not.toHaveProperty("sql_mode");
    expect(b64DecodeUnicode(route.query!.query)).toBe("a = 1");
  });

  it("never names the stream from a FROM inside a comment", () => {
    const { stream: _s, ...noStream } = sql;
    const route = explorerTarget(
      { ...noStream, streamType: "traces", text: '/* from x */ SELECT * FROM "t" WHERE a = 1' },
      "traces",
      "1",
    );
    expect(route.query).toMatchObject({ stream: "t" });
  });

  it.each([
    'SELECT extract(hour FROM _timestamp) AS h, count(*) FROM "t" GROUP BY h',
    "SELECT trim(both ' ' FROM service_name) AS s FROM t",
    "SELECT substring(lower(service_name) FROM 1 FOR 2) AS s FROM t",
    "SELECT 'from x' AS a, count(*) FROM t GROUP BY a",
    "SELECT n FROM (SELECT extract(hour FROM _timestamp) AS n FROM t)",
    "WITH a AS (SELECT * FROM t) SELECT * FROM a",
  ])("names the stream from the FROM that reads it: %s", (text) => {
    const { stream: _s, ...noStream } = sql;
    const route = explorerTarget({ ...noStream, streamType: "traces", text }, "traces", "1");
    expect(route.query).toMatchObject({ stream: "t" });
  });

  it.each([
    "OFFSET 5",
    "FETCH FIRST 5 ROWS ONLY",
    "EXCEPT SELECT * FROM u",
    "INTERSECT ALL SELECT * FROM u",
    "WINDOW w AS (PARTITION BY b)",
  ])("opens a WHERE followed by %s in SQL Mode", (tail) => {
    const text = `SELECT * FROM t WHERE a = 1 ${tail}`;
    const route = explorerTarget({ ...sql, streamType: "traces", text }, "traces", "1");
    expect(route.query).toMatchObject({ sql_mode: "true" });
    expect(b64DecodeUnicode(route.query!.query)).toBe(text);
  });

  it("keeps a filter on fields named like clauses", () => {
    const filter = "offset > 5 AND window = 'w' AND qualify IS NULL";
    const text = `SELECT * FROM t WHERE ${filter}`;
    const route = explorerTarget({ ...sql, streamType: "traces", text }, "traces", "1");
    expect(route.query).not.toHaveProperty("sql_mode");
    expect(b64DecodeUnicode(route.query!.query)).toBe(filter);
  });

  it.each(["union_id = 5", "SELECT * FROM t WHERE union_id = 5"])(
    "keeps a filter on a field that starts with union: %s",
    (text) => {
      const route = explorerTarget({ ...sql, streamType: "traces", text }, "traces", "1");
      expect(route.query).not.toHaveProperty("sql_mode");
      expect(b64DecodeUnicode(route.query!.query)).toBe("union_id = 5");
    },
  );

  it("opens a WHERE that holds a subquery in SQL Mode, since a filter cannot run one", () => {
    const text =
      'SELECT * FROM "t" WHERE trace_id IN (SELECT trace_id FROM "t" WHERE duration > 9)';
    const route = explorerTarget({ ...sql, streamType: "traces", text }, "traces", "1");
    expect(route.query).toMatchObject({ tab: "spans", sql_mode: "true" });
    expect(b64DecodeUnicode(route.query!.query)).toBe(text);
  });

  it("opens two statements in SQL Mode, never as one filter", () => {
    const text = 'SELECT * FROM "t" WHERE a = 1; SELECT * FROM "u"';
    const route = explorerTarget({ ...sql, streamType: "traces", text }, "traces", "1");
    expect(route.query).toMatchObject({ tab: "spans", sql_mode: "true" });
    expect(b64DecodeUnicode(route.query!.query)).toBe(text);
  });

  it("opens Traces with a bare filter as written, since it already is the editor's filter", () => {
    const filter = "service_name='payment' AND span_status='ERROR'";
    const route = explorerTarget({ ...sql, streamType: "traces", text: filter }, "traces", "1");
    expect(b64DecodeUnicode(route.query!.query)).toBe(filter);
  });

  it("drops a bare Traces filter's comments and refuses one whose quotes do not balance", () => {
    const traces = (text: string) =>
      explorerTarget({ ...sql, streamType: "traces", text }, "traces", "1").query!;
    expect(b64DecodeUnicode(traces("duration > 10 -- slow only").query)).toBe("duration > 10");
    expect(traces("service_name = 'open")).not.toHaveProperty("query");
    expect(b64DecodeUnicode(traces("-- why\nSELECT * FROM t WHERE a = 1").query)).toBe("a = 1");
  });

  it("falls back to a 15 minute window when the range is unknown", () => {
    const { from: _f, to: _t, ...noRange } = sql;
    expect(explorerTarget(noRange, "logs", "1").query).toMatchObject({ period: "15m" });
  });
});

describe("explorerOf / epochMs", () => {
  it("routes PromQL and metrics streams to Metrics and traces streams to Traces", () => {
    expect(explorerOf({ language: "promql" })).toBe("metrics");
    expect(explorerOf({ language: "sql", streamType: "traces" })).toBe("traces");
    expect(explorerOf({ language: "sql" })).toBe("logs");
  });

  it("reads microseconds and milliseconds, and nothing else", () => {
    expect(epochMs(FROM * 1000)).toBe(FROM);
    expect(epochMs(String(FROM))).toBe(FROM);
    expect(epochMs("nope")).toBeNull();
    expect(epochMs(-1)).toBeNull();
  });
});

describe("whereClauseOf / streamTypeOf", () => {
  it("ends the filter at a top-level clause, never at a keyword inside a literal or subquery", () => {
    expect(whereClauseOf("SELECT * FROM t WHERE msg = 'rate limit hit'")).toBe(
      "msg = 'rate limit hit'",
    );
    expect(
      whereClauseOf(
        "SELECT * FROM t WHERE id IN (SELECT id FROM u WHERE a = 1 GROUP BY id) ORDER BY 1",
      ),
    ).toBe("id IN (SELECT id FROM u WHERE a = 1 GROUP BY id)");
    expect(whereClauseOf("SELECT * FROM t WHERE a = 'it''s' LIMIT 5")).toBe("a = 'it''s'");
  });

  it("reads past comments, ends at a clause right after a parenthesis, and refuses a UNION", () => {
    expect(whereClauseOf("SELECT * FROM t WHERE a = 1 /* group by x */ LIMIT 3")).toBe("a = 1");
    expect(whereClauseOf("SELECT * FROM t WHERE (a=1)ORDER BY ts")).toBe("(a=1)");
    expect(
      whereClauseOf("SELECT a FROM t WHERE a = 1 UNION SELECT a FROM u WHERE b = 2"),
    ).toBeNull();
    expect(whereClauseOf("SELECT * FROM t WHERE a = 1 /* open")).toBeNull();
  });

  it("drops comments from the filter, at the end and in the middle, and keeps literals as written", () => {
    expect(whereClauseOf("SELECT * FROM t WHERE a = 1 -- errors only\nORDER BY ts")).toBe("a = 1");
    expect(whereClauseOf("SELECT * FROM t WHERE a = 1 -- trailing")).toBe("a = 1");
    expect(whereClauseOf("SELECT * FROM t WHERE a = 1 -- order by\nAND b = 2")).toBe(
      "a = 1 AND b = 2",
    );
    expect(whereClauseOf("SELECT * FROM t WHERE a = 1 /* note */ AND b = 2")).toBe(
      "a = 1 AND b = 2",
    );
    expect(whereClauseOf("SELECT * FROM t WHERE a = 1 /* trailing */")).toBe("a = 1");
    expect(whereClauseOf("SELECT * FROM t WHERE msg = '-- not  /* a */ comment' -- x")).toBe(
      "msg = '-- not  /* a */ comment'",
    );
  });

  it("carries no filter when quotes or parentheses do not balance, or there is no WHERE", () => {
    expect(whereClauseOf("SELECT * FROM t WHERE msg = 'open")).toBeNull();
    expect(whereClauseOf("SELECT * FROM t WHERE (a = 1")).toBeNull();
    expect(whereClauseOf("SELECT * FROM t")).toBeNull();
  });

  it("keeps only logs, metrics or traces as a stream type, so no value adds URL parameters", () => {
    expect(streamTypeOf("traces")).toBe("traces");
    expect(streamTypeOf("logs&search_type=dashboards#")).toBeUndefined();
    expect(streamTypeOf(7)).toBeUndefined();
    const route = explorerTarget({ ...sql, streamType: "logs&use_cache=false" }, "logs", "1");
    expect(route.query!.stream_type).toBe("logs");
  });
});

describe("sqlStatements", () => {
  it("cuts a text at each top-level semicolon, dropping the separators and comment-only tails", () => {
    expect(
      sqlStatements(
        "-- errors per service\nSELECT service FROM logs;\n\nSELECT count(*) FROM traces; -- done",
      ),
    ).toEqual(["-- errors per service\nSELECT service FROM logs", "SELECT count(*) FROM traces"]);
  });

  it("never cuts inside a literal, a quoted name, a comment or parentheses", () => {
    const one = [
      "SELECT * FROM t WHERE msg = 'a;b'",
      'SELECT "a;b" FROM t',
      "SELECT * FROM t -- a; b\nWHERE x = 1",
      "SELECT * FROM t /* a; b */ WHERE x = 1",
      "SELECT * FROM t WHERE id IN (SELECT id FROM u; )",
    ];
    for (const text of one) expect(sqlStatements(text)).toEqual([text]);
  });

  it("never cuts inside a dollar-quoted literal or a nested comment, as the search parser reads them", () => {
    const one = [
      "SELECT $$a;b$$ AS msg FROM logs;",
      "SELECT $tag$a;$$;b$tag$ AS msg FROM logs",
      "SELECT * FROM t /* a /* b; */ c; */ WHERE x = 1",
      "SELECT a$b, 'x' FROM t WHERE c = 1",
    ];
    for (const text of one) expect(sqlStatements(text)).toEqual([text]);
    expect(sqlStatements("SELECT a$x FROM t; SELECT b$x FROM u")).toEqual([
      "SELECT a$x FROM t",
      "SELECT b$x FROM u",
    ]);
    expect(sqlStatements("SELECT 1; /* a /* b */")).toEqual(["SELECT 1; /* a /* b */"]);
    expect(whereClauseOf("SELECT * FROM t WHERE msg = $$a  -- b$$ /* x /* y */ */ LIMIT 1")).toBe(
      "msg = $$a  -- b$$",
    );
  });

  it("keeps a text with one statement as written, its own semicolon included", () => {
    expect(sqlStatements("SELECT 1;\n")).toEqual(["SELECT 1;\n"]);
    expect(sqlStatements("SELECT 1; -- one")).toEqual(["SELECT 1; -- one"]);
  });

  it("keeps the text whole when a quote or comment never closes", () => {
    const text = "SELECT 'open; SELECT 2";
    expect(sqlStatements(text)).toEqual([text]);
    expect(sqlStatements("SELECT 1; /* open")).toEqual(["SELECT 1; /* open"]);
  });
});
