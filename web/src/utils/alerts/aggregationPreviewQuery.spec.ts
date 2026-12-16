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
  buildCountChartQuery,
  cleanAggregationQuery,
  groupColumns,
  withCompositeGroupLabel,
  withHistogramMinutes,
  withoutTimeBucket,
} from "./aggregationPreviewQuery";

/** Quote count must stay even, or the SQL parser hits "Unterminated string literal". */
const quotesBalanced = (sql: string) => (sql.match(/'/g) || []).length % 2 === 0;

/** Paren count must net to zero, or the rewrite cut the statement mid-expression. */
const parensBalanced = (sql: string) =>
  [...sql].reduce((d, c) => d + (c === "(" ? 1 : c === ")" ? -1 : 0), 0) === 0;

describe("withHistogramMinutes", () => {
  it.each([
    [
      "an automatic bucket",
      'SELECT histogram(_timestamp) AS zo_sql_key, count(*) AS zo_sql_num FROM "a" GROUP BY 1',
      "SELECT histogram(_timestamp, '5 minute') AS zo_sql_key, count(*) AS zo_sql_num FROM \"a\" GROUP BY 1",
    ],
    [
      "a bucket the query already names",
      "SELECT histogram(_timestamp, '1 hour') AS zo_sql_key FROM \"a\"",
      "SELECT histogram(_timestamp, '1 hour') AS zo_sql_key FROM \"a\"",
    ],
    [
      "a filter value spelling histogram(x)",
      "SELECT histogram(_timestamp) AS zo_sql_key FROM \"a\" WHERE m = 'histogram(x)'",
      "SELECT histogram(_timestamp, '5 minute') AS zo_sql_key FROM \"a\" WHERE m = 'histogram(x)'",
    ],
  ])("buckets %s by the given minutes", (_case, query, expected) => {
    expect(withHistogramMinutes(query, 5)).toBe(expected);
  });
});

describe("withoutTimeBucket", () => {
  it.each([
    [
      "a count",
      'SELECT histogram(_timestamp) AS zo_sql_key, count(*) AS zo_sql_num FROM "a" WHERE x = 1 GROUP BY 1',
      'SELECT count(*) AS zo_sql_num FROM "a" WHERE x = 1',
    ],
    [
      "a grouped measure",
      'SELECT histogram(_timestamp) AS zo_sql_key, approx_percentile_cont(0.95) WITHIN GROUP (ORDER BY "d") AS zo_sql_num, "svc" FROM "t" GROUP BY 1, "svc"',
      'SELECT approx_percentile_cont(0.95) WITHIN GROUP (ORDER BY "d") AS zo_sql_num, "svc" FROM "t" GROUP BY "svc"',
    ],
    [
      "a bucket grouped by its name",
      "SELECT histogram(_timestamp) AS zo_sql_key, avg(x) AS zo_sql_num, host FROM logs GROUP BY zo_sql_key, host",
      "SELECT avg(x) AS zo_sql_num, host FROM logs GROUP BY host",
    ],
    [
      "a bucket that is not the first column",
      "SELECT avg(x) AS zo_sql_num, histogram(_timestamp) AS zo_sql_key FROM logs GROUP BY 2",
      null,
    ],
    ["a query without a bucket", "SELECT count(*) AS zo_sql_num FROM logs", null],
  ])("turns %s into one row per group", (_case, query, expected) => {
    expect(withoutTimeBucket(query)).toBe(expected);
  });
});

describe("cleanAggregationQuery", () => {
  it("drops a multi-alert ORDER BY on the double-quoted alert_agg_value", () => {
    const query =
      'SELECT svc, avg(latency) AS alert_agg_value, MIN(_timestamp) as zo_sql_min_time, MAX(_timestamp) AS zo_sql_max_time FROM "default" GROUP BY svc ORDER BY CASE WHEN "alert_agg_value" > 90 THEN 2 ELSE 0 END DESC';
    const cleaned = cleanAggregationQuery(query);
    expect(cleaned).not.toContain("alert_agg_value");
    expect(cleaned).not.toMatch(/ORDER BY/i);
    expect(cleaned).toContain("avg(latency) AS zo_sql_num");
  });

  it("keeps alert_agg_value inside a single-quoted value even when double-quoted there", () => {
    const query =
      'SELECT svc, avg(latency) AS alert_agg_value FROM "default" WHERE msg = \'"alert_agg_value"\' GROUP BY svc';
    expect(cleanAggregationQuery(query)).toContain("'\"alert_agg_value\"'");
  });

  it("drops the HAVING clause on a plain query", () => {
    const out = cleanAggregationQuery(
      "SELECT histogram(_timestamp) AS zo_sql_key, count(*) AS zo_sql_val FROM stream GROUP BY zo_sql_key HAVING zo_sql_val >= 10",
    );
    expect(out).not.toMatch(/HAVING/i);
    expect(out).toContain("zo_sql_num");
  });

  it("does not truncate a WHERE-clause string literal that contains the word 'having'", () => {
    const query =
      "SELECT histogram(_timestamp) AS zo_sql_key, count(*) AS zo_sql_val FROM \"default\" WHERE message = 'alerts having errors' GROUP BY zo_sql_key HAVING zo_sql_val >= 10";
    const out = cleanAggregationQuery(query);
    // The literal must survive intact — an odd quote count means the SQL
    // parser will hit "Unterminated string literal".
    expect((out.match(/'/g) || []).length % 2).toBe(0);
    expect(out).toContain("'alerts having errors'");
    expect(out).not.toMatch(/HAVING\s+zo_sql_val/i);
  });

  it("does not truncate a WHERE-clause literal that contains 'group by'", () => {
    const query =
      "SELECT histogram(_timestamp) AS zo_sql_key, count(*) AS zo_sql_val FROM \"default\" WHERE message = 'items group by owner' GROUP BY zo_sql_key HAVING zo_sql_val >= 10";
    const out = cleanAggregationQuery(query);
    expect((out.match(/'/g) || []).length % 2).toBe(0);
    expect(out).toContain("'items group by owner'");
  });

  it("renames the aggregate alias and injects a time bucket for a plain aggregation query", () => {
    const sql =
      'SELECT svc, count(latency) AS alert_agg_value, MIN(_timestamp) as zo_sql_min_time, MAX(_timestamp) AS zo_sql_max_time FROM "bugtest" WHERE ("k8s_cluster" = \'production\') GROUP BY svc HAVING count(latency) > 0';

    const cleaned = cleanAggregationQuery(sql);

    expect(cleaned).toContain("histogram(_timestamp) AS zo_sql_key");
    expect(cleaned).toContain("AS zo_sql_num");
    expect(cleaned).toMatch(/GROUP BY 1, svc\b/);
    expect(cleaned).not.toContain("HAVING");
    expect(cleaned).not.toContain("zo_sql_min_time");
  });

  it("does not rewrite zo_sql_val when it only appears inside a quoted filter value", () => {
    const sql =
      'SELECT svc, count(latency) AS alert_agg_value, MIN(_timestamp) as zo_sql_min_time, MAX(_timestamp) AS zo_sql_max_time FROM "bugtest" WHERE ("k8s_cluster" = \'value zo_sql_val here\') GROUP BY svc HAVING count(latency) > 0';

    const cleaned = cleanAggregationQuery(sql);

    expect(cleaned).toContain("'value zo_sql_val here'");
    expect(cleaned).not.toContain("'value zo_sql_num here'");
  });

  it("does not rewrite alert_agg_value when it only appears inside a quoted filter value", () => {
    const sql =
      'SELECT svc, count(latency) AS alert_agg_value, MIN(_timestamp) as zo_sql_min_time, MAX(_timestamp) AS zo_sql_max_time FROM "bugtest" WHERE ("k8s_cluster" = \'alert_agg_value spotted\') GROUP BY svc HAVING count(latency) > 0';

    const cleaned = cleanAggregationQuery(sql);

    expect(cleaned).toContain("'alert_agg_value spotted'");
    expect(cleaned).not.toContain("'zo_sql_num spotted'");
  });

  it("still injects the time bucket when zo_sql_key only appears inside a quoted filter value", () => {
    const sql =
      'SELECT svc, count(latency) AS alert_agg_value, MIN(_timestamp) as zo_sql_min_time, MAX(_timestamp) AS zo_sql_max_time FROM "bugtest" WHERE ("k8s_cluster" = \'zo_sql_key is here\') GROUP BY svc HAVING count(latency) > 0';

    const cleaned = cleanAggregationQuery(sql);

    // The literal filter value must survive untouched...
    expect(cleaned).toContain("'zo_sql_key is here'");
    // ...and the chart must still get its own real time axis.
    expect(cleaned).toContain("histogram(_timestamp) AS zo_sql_key");
    expect(cleaned).toMatch(/GROUP BY 1, svc\b/);
  });

  // Regression for a stream that has a real column literally named
  // "zo_sql_key" (or "zo_sql_num"): DataFusion resolves a bare GROUP BY
  // identifier against a real base-table column of the same name before it
  // considers the SELECT list's own alias, so `GROUP BY zo_sql_key` bound to
  // the real column instead of the injected histogram bucket, leaving
  // histogram's `_timestamp` argument ungrouped and the query rejected by the
  // planner. Referencing the bucket by its SELECT-list position instead of by
  // name sidesteps that name resolution entirely.
  it("groups the injected time bucket positionally, not by the zo_sql_key name", () => {
    const sql =
      'SELECT svc, count(latency) AS alert_agg_value, MIN(_timestamp) as zo_sql_min_time, MAX(_timestamp) AS zo_sql_max_time FROM "collidetest" WHERE ("k8s_cluster" = \'production\') GROUP BY svc HAVING count(latency) > 0';

    const cleaned = cleanAggregationQuery(sql);

    expect(cleaned).toContain("histogram(_timestamp) AS zo_sql_key");
    expect(cleaned).toMatch(/GROUP BY 1, svc\b/);
    expect(cleaned).not.toMatch(/GROUP BY zo_sql_key\b/);
  });

  it("groups positionally even with no group-by columns at all", () => {
    const sql =
      'SELECT count(latency) AS alert_agg_value, MIN(_timestamp) as zo_sql_min_time, MAX(_timestamp) AS zo_sql_max_time FROM "collidetest" WHERE ("k8s_cluster" = \'production\') HAVING count(latency) > 0';

    const cleaned = cleanAggregationQuery(sql);

    expect(cleaned).toContain("histogram(_timestamp) AS zo_sql_key");
    expect(cleaned).toMatch(/GROUP BY 1\b/);
    expect(cleaned).not.toMatch(/GROUP BY zo_sql_key\b/);
  });

  it("drops the per-group severity ORDER BY, whose quoted alias the rename cannot reach", () => {
    const sql =
      'SELECT "service_name", approx_percentile_cont(0.95) WITHIN GROUP (ORDER BY "duration") AS alert_agg_value, MIN(_timestamp) as zo_sql_min_time, MAX(_timestamp) AS zo_sql_max_time FROM "default" GROUP BY "service_name" ORDER BY CASE WHEN "alert_agg_value" > 500000 THEN 2 ELSE 0 END DESC, "service_name"';

    const cleaned = cleanAggregationQuery(sql);

    expect(cleaned).not.toContain("alert_agg_value");
    expect(cleaned).toMatch(/GROUP BY 1, "service_name"$/);
    expect(cleaned).toContain('WITHIN GROUP (ORDER BY "duration") AS zo_sql_num');
    expect(parensBalanced(cleaned)).toBe(true);
  });

  it("moves an aggregate whose arguments hold a comma as one SELECT entry", () => {
    const sql =
      'SELECT histogram(_timestamp) AS zo_sql_key, approx_percentile_cont(duration, 0.95) as zo_sql_val , concat(service_name) as x_axis_2 FROM "default" GROUP BY zo_sql_key , x_axis_2 ORDER BY zo_sql_key ASC';

    expect(cleanAggregationQuery(sql)).toBe(
      'SELECT histogram(_timestamp) AS zo_sql_key, approx_percentile_cont(duration, 0.95) as zo_sql_num , concat(service_name) as x_axis_2 FROM "default" GROUP BY zo_sql_key , x_axis_2',
    );
  });
});

describe("buildCountChartQuery", () => {
  it("groups the time bucket positionally so a real zo_sql_key column can't collide", () => {
    const chartQuery = buildCountChartQuery(
      'SELECT * FROM "collidetest" WHERE ("k8s_cluster" = \'production\')',
    );

    expect(chartQuery).toContain("histogram(_timestamp) AS zo_sql_key");
    expect(chartQuery).toMatch(/GROUP BY 1$/);
    expect(chartQuery).not.toMatch(/GROUP BY zo_sql_key\b/);
  });
});

describe("withCompositeGroupLabel", () => {
  it("collapses two group-by columns into one composite label", () => {
    const cleaned = cleanAggregationQuery(
      "SELECT histogram(_timestamp) AS zo_sql_key, count(*) AS zo_sql_val, cost_center, availability_zone FROM stream GROUP BY zo_sql_key, cost_center, availability_zone HAVING zo_sql_val >= 10",
    );
    const out = withCompositeGroupLabel(cleaned, ["cost_center", "availability_zone"]);
    expect(out).toContain("zo_group_label");
    expect(out).toMatch(/GROUP BY zo_sql_key, zo_group_label/i);
  });

  it("leaves a WHERE-clause literal equal to a group-by column name untouched", () => {
    const cleaned = cleanAggregationQuery(
      "SELECT histogram(_timestamp) AS zo_sql_key, count(*) AS zo_sql_val, service, region FROM \"default\" WHERE code IN ('a', 'service') GROUP BY zo_sql_key, service, region HAVING zo_sql_val >= 10",
    );
    const out = withCompositeGroupLabel(cleaned, ["service", "region"]);
    expect(out).toContain("IN ('a', 'service')");
    expect(out).toContain("zo_group_label");
    expect(out).toMatch(/GROUP BY zo_sql_key, zo_group_label/i);
  });

  it("does not truncate a WHERE-clause literal that contains 'order by'", () => {
    const cleaned = cleanAggregationQuery(
      "SELECT histogram(_timestamp) AS zo_sql_key, count(*) AS zo_sql_val, service, region FROM \"default\" WHERE name = 'sort order by name' GROUP BY zo_sql_key, service, region HAVING zo_sql_val >= 10",
    );
    const out = withCompositeGroupLabel(cleaned, ["service", "region"]);
    expect((out.match(/'/g) || []).length % 2).toBe(0);
    expect(out).toContain("'sort order by name'");
    expect(out).toContain("zo_group_label");
    expect(out).toMatch(/GROUP BY zo_sql_key, zo_group_label/i);
  });
});

describe("buildCountChartQuery", () => {
  it("rewrites a plain custom SQL query into a count-over-time query", () => {
    const chartQuery = buildCountChartQuery('SELECT _timestamp FROM "bugtest"');

    expect(chartQuery).toBe(
      'SELECT histogram(_timestamp) AS zo_sql_key, count(*) AS zo_sql_num FROM "bugtest" GROUP BY 1',
    );
  });

  it("does not mistake a line comment's 'from' for the statement's real FROM", () => {
    const chartQuery = buildCountChartQuery(
      'SELECT _timestamp -- pick the from column\nFROM "bugtest"',
    );

    expect(chartQuery).toBe(
      'SELECT histogram(_timestamp) AS zo_sql_key, count(*) AS zo_sql_num FROM "bugtest" GROUP BY 1',
    );
  });

  it("does not mistake a block comment's 'from' for the statement's real FROM", () => {
    const chartQuery = buildCountChartQuery('SELECT _timestamp /* from here */ FROM "bugtest"');

    expect(chartQuery).toBe(
      'SELECT histogram(_timestamp) AS zo_sql_key, count(*) AS zo_sql_num FROM "bugtest" GROUP BY 1',
    );
  });

  it("returns null rather than a broken query for a query that starts with a CTE", () => {
    const chartQuery = buildCountChartQuery(
      'WITH x AS (SELECT _timestamp FROM "bugtest") SELECT _timestamp FROM x',
    );

    expect(chartQuery).toBeNull();
  });

  it("returns null rather than a broken query for a UNION", () => {
    const chartQuery = buildCountChartQuery(
      'SELECT _timestamp FROM "bugtest" UNION ALL SELECT _timestamp FROM "bugtest"',
    );

    expect(chartQuery).toBeNull();
  });

  it("returns null rather than a broken query for a JOIN", () => {
    const chartQuery = buildCountChartQuery(
      'SELECT a._timestamp FROM "bugtest" a JOIN "bugtest" b ON a.svc = b.svc',
    );

    expect(chartQuery).toBeNull();
  });

  it("still ignores a quoted filter value containing a real comment marker", () => {
    const chartQuery = buildCountChartQuery(
      "SELECT _timestamp FROM \"bugtest\" WHERE (note = '-- not a comment')",
    );

    expect(chartQuery).toContain("WHERE (note = '-- not a comment')");
  });

  // #14514: a projected string literal containing "from" must not be taken for
  // the statement's real FROM (regression lock for the maskStringLiterals fix).
  it("does not mistake a projected literal's 'from' for the statement's real FROM (#14514)", () => {
    const chartQuery = buildCountChartQuery(
      "SELECT 'copied from prod' AS note, _timestamp FROM \"bugtest\"",
    );

    expect(chartQuery).toBe(
      'SELECT histogram(_timestamp) AS zo_sql_key, count(*) AS zo_sql_num FROM "bugtest" GROUP BY 1',
    );
  });

  it("does not truncate at a WHERE-clause literal that contains 'group by' (#14514)", () => {
    const chartQuery = buildCountChartQuery(
      "SELECT * FROM \"bugtest\" WHERE (msg = 'items group by owner')",
    );

    expect(chartQuery).toBe(
      "SELECT histogram(_timestamp) AS zo_sql_key, count(*) AS zo_sql_num FROM \"bugtest\" WHERE (msg = 'items group by owner') GROUP BY 1",
    );
  });
});

describe("buildCountChartQuery — contract", () => {
  const STREAM = 'FROM "default"';

  it("replaces the projection with a bucketed count and keeps the WHERE clause", () => {
    const out = buildCountChartQuery(
      `SELECT _timestamp, log ${STREAM} WHERE k8s_container_name = 'controller'`,
    ) as string;
    expect(out).toBe(
      'SELECT histogram(_timestamp) AS zo_sql_key, count(*) AS zo_sql_num FROM "default" ' +
        "WHERE k8s_container_name = 'controller' GROUP BY 1",
    );
  });

  it("drops a trailing ORDER BY / LIMIT, which would truncate the series", () => {
    const out = buildCountChartQuery(
      `SELECT _timestamp ${STREAM} WHERE a = 1 ORDER BY _timestamp DESC LIMIT 10`,
    ) as string;
    expect(out).not.toMatch(/ORDER\s+BY/i);
    expect(out).not.toMatch(/LIMIT/i);
    expect(out).toContain("WHERE a = 1");
  });

  it("returns null when the statement is not a SELECT it can rewrite", () => {
    expect(buildCountChartQuery("")).toBeNull();
    expect(buildCountChartQuery('DELETE FROM "default"')).toBeNull();
    expect(buildCountChartQuery("SELECT 1")).toBeNull();
  });

  // ── #14514. A keyword inside a string literal or a function call is not the
  // statement's own keyword. Each of these produced a corrupted query before the
  // masking fix, and reached users as a raw SQL parser error where the alert's
  // Evaluation chart should have been.
  describe("keyword lookalikes (#14514)", () => {
    const CASES: Array<[string, string]> = [
      [
        "literal in the projection containing 'from'",
        `SELECT 'data selected from openobserve' AS description, _timestamp ${STREAM}`,
      ],
      [
        "the issue's own reported query",
        `SELECT 'test data selected from openobserve to keep' as description, count(*) as total_count ${STREAM} WHERE k8s_cluster = 'production'`,
      ],
      [
        "FROM inside EXTRACT(EPOCH FROM now())",
        `SELECT CAST(EXTRACT(EPOCH FROM now()) AS BIGINT) AS now_epoch, _timestamp ${STREAM}`,
      ],
      [
        "WHERE literal containing 'limit'",
        `SELECT _timestamp ${STREAM} WHERE msg = 'rate limit exceeded'`,
      ],
      [
        "WHERE literal containing 'order by'",
        `SELECT _timestamp ${STREAM} WHERE msg = 'sort order by name'`,
      ],
      [
        "WHERE literal containing 'having'",
        `SELECT _timestamp ${STREAM} WHERE msg = 'alerts having errors'`,
      ],
      [
        "WHERE literal containing 'group by'",
        `SELECT _timestamp ${STREAM} WHERE msg = 'group by service'`,
      ],
      ["stream name containing the word from", 'SELECT a FROM "my from stream" WHERE b = 1'],
      [
        "subquery carrying its own FROM and LIMIT",
        `SELECT _timestamp ${STREAM} WHERE svc IN (SELECT svc FROM "other" LIMIT 3)`,
      ],
      ["escaped quote inside the literal", `SELECT 'it''s from here' AS m, _timestamp ${STREAM}`],
      [
        "unbalanced paren inside a literal",
        `SELECT '( unbalanced from' AS m, _timestamp ${STREAM}`,
      ],
      [
        "CASE arms containing 'from'",
        `SELECT CASE WHEN x = 1 THEN 'from a' ELSE 'from b' END AS m, _timestamp ${STREAM}`,
      ],
    ];

    it.each(CASES)("%s", (_name, sql) => {
      const out = buildCountChartQuery(sql) as string;
      expect(out).not.toBeNull();
      // The rewrite must anchor on the real table reference, never mid-expression.
      expect(out).toMatch(/count\(\*\) AS zo_sql_num FROM /);
      expect(out).not.toMatch(/zo_sql_num FROM now\(\)/);
      expect(quotesBalanced(out)).toBe(true);
      expect(parensBalanced(out)).toBe(true);
      expect(out.endsWith("GROUP BY 1")).toBe(true);
    });

    it("keeps a WHERE-clause literal byte-for-byte", () => {
      const out = buildCountChartQuery(
        `SELECT _timestamp ${STREAM} WHERE msg = 'sort order by name'`,
      ) as string;
      expect(out).toContain("'sort order by name'");
    });
  });
});

describe("cleanAggregationQuery — rewrite safety", () => {
  it("keeps a literal containing 'order by' or 'limit' intact", () => {
    for (const value of ["sort order by name", "rate limit exceeded"]) {
      const out = cleanAggregationQuery(
        `SELECT histogram(_timestamp) AS zo_sql_key, count(*) AS zo_sql_val FROM "default" WHERE message = '${value}' GROUP BY zo_sql_key HAVING zo_sql_val >= 10`,
      );
      expect(quotesBalanced(out)).toBe(true);
      expect(out).toContain(`'${value}'`);
    }
  });

  it("strips the payload-only min/max timestamp projections", () => {
    const out = cleanAggregationQuery(
      'SELECT svc, count(*) AS alert_agg_value, MIN(_timestamp) as zo_sql_min_time, MAX(_timestamp) AS zo_sql_max_time FROM "default" GROUP BY svc HAVING alert_agg_value > 0',
    );
    expect(out).not.toMatch(/zo_sql_min_time|zo_sql_max_time/);
    expect(out).toContain("zo_sql_num");
  });

  // Exercises the GROUP BY *injection* path specifically: the query carries no
  // zo_sql_key, so a literal containing "group by" is the first match a raw text
  // search would find, and the injected clause lands inside the literal.
  it("injects GROUP BY around, not inside, a literal containing 'group by'", () => {
    const out = cleanAggregationQuery(
      "SELECT svc, count(*) AS alert_agg_value FROM \"default\" WHERE msg = 'group by service' GROUP BY svc",
    );
    expect(quotesBalanced(out)).toBe(true);
    expect(out).toContain("'group by service'");
    expect(out).toMatch(/GROUP BY 1, svc/i);
  });
});

describe("withCompositeGroupLabel — rewrite safety", () => {
  it("does not inject the label inside a function call containing FROM", () => {
    const cleaned = cleanAggregationQuery(
      'SELECT histogram(_timestamp) AS zo_sql_key, count(*) AS zo_sql_val, EXTRACT(EPOCH FROM now()) AS e, service, region FROM "default" GROUP BY zo_sql_key, service, region',
    );
    const out = withCompositeGroupLabel(cleaned, ["service", "region"]) as string;
    expect(out).not.toContain("EXTRACT(EPOCH,");
    expect(parensBalanced(out)).toBe(true);
    expect(out).toContain("zo_group_label");
  });

  it("returns null when there is nothing to collapse", () => {
    const cleaned = cleanAggregationQuery(
      'SELECT histogram(_timestamp) AS zo_sql_key, count(*) AS zo_sql_val, service FROM "default" GROUP BY zo_sql_key, service',
    );
    expect(withCompositeGroupLabel(cleaned, [])).toBeNull();
    expect(withCompositeGroupLabel(cleaned, ["service"])).toBeNull();
  });

  it("survives a filter value carrying 'having' alongside two group-by columns", () => {
    const cleaned = cleanAggregationQuery(
      "SELECT histogram(_timestamp) AS zo_sql_key, count(*) AS zo_sql_val, service, region FROM \"default\" WHERE msg = 'alerts having errors' GROUP BY zo_sql_key, service, region HAVING zo_sql_val >= 10",
    );
    const out = withCompositeGroupLabel(cleaned, ["service", "region"]) as string;
    expect(quotesBalanced(out)).toBe(true);
    expect(out).toContain("'alerts having errors'");
    expect(out).toContain("zo_group_label");
  });
});

describe("groupColumns", () => {
  it.each([
    [
      "joined into one alias",
      `SELECT histogram(_timestamp) AS zo_sql_key, avg(value) as zo_sql_val , concat(host,' : ',pod) as x_axis_2 FROM "m" GROUP BY zo_sql_key , x_axis_2`,
      ["host", "pod"],
      ["x_axis_2"],
    ],
    [
      "kept under their own names",
      `SELECT histogram(_timestamp) AS zo_sql_key, avg(value) AS zo_sql_val, host FROM "m" GROUP BY zo_sql_key, host`,
      ["host"],
      ["host"],
    ],
    [
      "named in a literal only",
      `SELECT histogram(_timestamp) AS zo_sql_key, count(*) AS zo_sql_val, host FROM "m" WHERE msg = 'x AS x_axis_2' GROUP BY zo_sql_key, host`,
      ["host"],
      ["host"],
    ],
  ])("reads the groups of a query %s", (_case, sql, groupBy, columns) => {
    expect(groupColumns(sql, groupBy)).toEqual(columns);
  });
});
