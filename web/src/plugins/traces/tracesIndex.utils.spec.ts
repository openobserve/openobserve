// Copyright 2026 OpenObserve Inc.

import { beforeAll, describe, it, expect } from "vitest";
import { withSqlTieBreaks } from "./tracesIndex.utils";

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
