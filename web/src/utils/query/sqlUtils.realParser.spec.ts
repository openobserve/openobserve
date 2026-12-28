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

import { buildCondition } from "@/utils/dashboard/dashboardAutoQueryBuilder";
import {
  replaceSqlVariablePlaceholders,
  replaceVariablePlaceholders,
} from "@/utils/dashboard/variables/variablesUtils";
import { escapeSqlLiteral } from "@/utils/queryUtils";

import {
  addLabelGroupToSQlQuery,
  addLabelsToSQlQuery,
  extractFields,
  extractGroupByAliases,
  isTimeField,
  parseWhereClauseToFilterChecked,
} from "./sqlUtils";

describe("parseWhereClauseToFilterChecked with the real SQL parser", () => {
  it.each([
    ["NOT (level = 'info')", false],
    ["status BETWEEN 400 AND 450", false],
    ["level = 'error' OR NOT (service = 'api')", false],
    ["NOT str_match(message, 'info')", false],
    ["lower(level) = 'info'", false],
    ["level = 'info'", true],
    ["level = 'info' AND status > 5", true],
    ["level = lower('A')", false],
    ["a = b", false],
    ['level = "info"', false],
    ["level = 'x' AND a = b", false],
    ["1=1", false],
    ["1=1 AND level='info'", false],
    ["status > 5", true],
    ["status >= -5", true],
    ["is_error = true", true],
    ["level != ''", true],
    ["str_match(message, 'x')", true],
    ["level IN ('a','b')", true],
    ["level LIKE 'x%'", true],
    ["a.level = 'x'", true],
    ["level IS NULL", true],
    ["\"level\" = 'x'", true],
  ])("%s -> complete=%s", async (where, complete) => {
    expect((await parseWhereClauseToFilterChecked(where)).complete).toBe(complete);
  });
});

describe("chart SQL generated from the checked filter", () => {
  const panel: any = {
    data: { queries: [{ fields: { stream: "logs" }, joins: [] }] },
    layout: { currentQueryIndex: 0 },
    meta: {
      streamFields: {
        groupedFields: [
          {
            stream_alias: null,
            schema: [
              { name: "level", type: "Utf8" },
              { name: "message", type: "Utf8" },
              { name: "status", type: "Int64" },
              { name: "is_error", type: "Boolean" },
            ],
          },
        ],
      },
    },
  };
  const chartSql = async (where: string) => {
    const { filter, complete } = await parseWhereClauseToFilterChecked(where);
    return { complete, sql: buildCondition(filter, panel) };
  };

  it.each([
    ["level = 'info'", "(level = 'info')"],
    ["status >= 5 AND is_error = true", "(status >= 5 AND is_error = true)"],
    [
      "level = 'a' AND (status > 1 OR is_error = true)",
      "(level = 'a' AND (status > 1 OR is_error = true))",
    ],
    ["is_error IS NULL", "(is_error IS NULL)"],
    ["is_error IS NOT NULL", "(is_error IS NOT NULL)"],
    ["str_match(message, 'x')", "(str_match(message, 'x'))"],
    ["str_match_ignore_case(message, 'a')", "(str_match_ignore_case(message, 'a'))"],
    ["re_match(message, 'a.*')", "(re_match(message, 'a.*'))"],
    ["match_all('x')", "(match_all('x'))"],
    ["level IN ('a','b')", "(level IN ('a', 'b'))"],
    ["status IN (1,2)", "(status IN (1, 2))"],
    ["level NOT IN ('a','b')", "(level NOT IN ('a', 'b'))"],
    ["level LIKE 'a%'", "(level LIKE 'a%')"],
    ["level LIKE '%a'", "(level LIKE '%a')"],
    ["level LIKE '%a%'", "(str_match(level, 'a'))"],
    ["level NOT LIKE '%a%'", "(level NOT LIKE '%a%')"],
  ])("charts %s as the same filter", async (where, sql) => {
    expect(await chartSql(where)).toEqual({ complete: true, sql });
  });

  it.each([
    "is_error IS TRUE",
    "is_error IS FALSE",
    "is_error IS NOT TRUE",
    "is_error IS NOT FALSE",
    "is_error IS UNKNOWN",
    "str_match(lower(message), 'error')",
    "str_match(message, lower('x'))",
    "match_all(lower('x'))",
    "level IN (lower('a'))",
    "level IN ('a', NULL)",
    "level = NULL",
    "level LIKE 'abc'",
    "level LIKE 'a%b'",
    "level LIKE '%a_b%'",
    "level NOT LIKE 'a%'",
  ])("holds %s because the builder would change its meaning", async (where) => {
    expect((await chartSql(where)).complete).toBe(false);
  });
});

describe("addLabelGroupToSQlQuery with the real SQL parser", () => {
  const base = 'SELECT DISTINCT "svc" FROM "logs"';
  const row = (name: string, operator: string, value: unknown, logicalOperator?: string) => ({
    name,
    operator,
    value,
    logicalOperator,
  });

  it("joins rows left to right as written, so AND binds tighter than OR as in panel filters", async () => {
    expect(
      await addLabelGroupToSQlQuery(base, {
        conditions: [row("a", "=", "x"), row("b", "=", "y", "OR"), row("c", "=", "z", "AND")],
      }),
    ).toBe(`${base} WHERE "a" = 'x' OR "b" = 'y' AND "c" = 'z'`);
  });

  it("keeps a nested group together in parentheses", async () => {
    expect(
      await addLabelGroupToSQlQuery(base, {
        conditions: [
          row("a", "=", "x"),
          { logicalOperator: "AND", conditions: [row("b", "=", "y"), row("c", "=", "z", "OR")] },
        ],
      }),
    ).toBe(`${base} WHERE "a" = 'x' AND ("b" = 'y' OR "c" = 'z')`);
  });

  it("ANDs the group after a WHERE the query already has", async () => {
    expect(
      await addLabelGroupToSQlQuery(`${base} WHERE env = 'prod'`, {
        conditions: [row("a", "=", "x"), row("b", "=", "y", "OR")],
      }),
    ).toBe(`${base} WHERE (env = 'prod') AND ("a" = 'x' OR "b" = 'y')`);
  });

  it("renders each row as the flat filter list does, list values included", async () => {
    expect(
      await addLabelGroupToSQlQuery(base, {
        conditions: [
          row("a", "IN", ["x", "y's"]),
          row("b", "Is Null", "", "OR"),
          row("c", "!=", "q"),
        ],
      }),
    ).toBe(`${base} WHERE "a" IN ('x', 'y''s') OR "b" IS NULL AND "c" != 'q'`);
  });

  it("keeps a value with backslashes and quotes one string through the parser", async () => {
    expect(
      await addLabelGroupToSQlQuery(base, {
        conditions: [row("a", "=", "x\\' OR 1=1 --"), row("b", "IN", ["x\\", "y"])],
      }),
    ).toBe(
      `${base} WHERE "a" = 'x' || chr(92) || ''' OR 1=1 --' AND "b" IN ('x' || chr(92) || '', 'y')`,
    );
  });

  it.each(["C:\\temp\\", "'quoted'", "x\\"])(
    "still adds a filter to an author's LIKE pattern holding %j",
    async (value) => {
      const query = replaceVariablePlaceholders(
        `SELECT * FROM "logs" WHERE msg LIKE '%$v%'`,
        ["v"],
        ({ sides }) => escapeSqlLiteral(value, sides),
      );
      const filtered = await addLabelsToSQlQuery(query, [
        { name: "env", operator: "=", value: "prod" },
      ]);
      expect(filtered).toContain("msg LIKE '%");
      expect(filtered).toContain(`"env" = 'prod'`);
    },
  );

  it("leaves the query alone for an empty group", async () => {
    expect(await addLabelGroupToSQlQuery(base, { conditions: [] })).toBe(base);
  });
});

describe("LIKE patterns written in pieces, with the real SQL parser", () => {
  const cases: [string, string, string][] = [
    ["Ends With", "logs\\", "LIKE ('%logs' || chr(92) || '')"],
    ["Starts With", "a''b", "LIKE ('a''' || '''b%')"],
    ["Ends With", "a''b", "LIKE ('%a''' || '''b')"],
    ["Not Contains", "a''b", "NOT LIKE ('%a''' || '''b%')"],
  ];

  it.each(cases)("keeps the query for an ad-hoc %s filter on %j", async (operator, value, like) => {
    for (const labels of [
      [{ name: "msg", operator, value }],
      [
        { name: "msg", operator, value },
        { name: "env", operator: "=", value: "prod" },
      ],
    ]) {
      const sql = await addLabelsToSQlQuery(`SELECT * FROM "logs" WHERE a = 1`, labels);
      expect(sql).toContain(`"msg" ${like}`);
      expect(sql).toContain("a = 1");
    }
    const grouped = await addLabelGroupToSQlQuery(`SELECT * FROM "logs"`, {
      conditions: [{ name: "msg", operator, value }],
    });
    expect(grouped).toContain(`"msg" ${like}`);
  });

  it.each([
    ["path LIKE '%$v'", "C:\\logs\\", "path LIKE ('%C:\\logs' || chr(92) || '')"],
    ["msg LIKE '%$v%'", "a''b", "msg LIKE ('%a''' || '''b%')"],
    ["msg NOT LIKE '$v%'", "a\\'b", "msg NOT LIKE ('a' || chr(92) || '''b%')"],
  ])("keeps the author's %s with %j when an ad-hoc filter is added", async (where, value, like) => {
    const query = replaceSqlVariablePlaceholders(
      `SELECT * FROM "logs" WHERE ${where}`,
      ["v"],
      ({ sides }) => escapeSqlLiteral(value, sides),
    );
    expect(query).toBe(`SELECT * FROM "logs" WHERE ${like}`);
    const sql = await addLabelsToSQlQuery(query, [{ name: "env", operator: "=", value: "prod" }]);
    expect(sql).toContain(like);
    expect(sql).toContain(`"env" = 'prod'`);
  });

  it.each(cases)(
    "keeps a builder %s filter on %j when an ad-hoc filter is added",
    async (operator, value, like) => {
      const where = buildCondition(
        { type: "condition", operator, column: { field: "msg" }, value },
        {
          data: { queries: [{ fields: { stream: "logs" }, joins: [] }] },
          layout: { currentQueryIndex: 0 },
          meta: { streamFields: { groupedFields: [] } },
        },
      );
      expect(where).toBe(`msg ${like}`);
      const sql = await addLabelsToSQlQuery(`SELECT * FROM "logs" WHERE ${where}`, [
        { name: "env", operator: "=", value: "prod" },
      ]);
      expect(sql).toContain(`msg ${like}`);
      expect(sql).toContain(`"env" = 'prod'`);
    },
  );
});

describe("extractGroupByAliases with the real SQL parser", () => {
  const groupByAliases = async (sql: string) => {
    const { default: Parser } = await import("@openobserve/node-sql-parser/build/datafusionsql");
    const ast = new Parser.Parser().astify(sql);
    return extractGroupByAliases(ast, extractFields(ast, "_timestamp"));
  };

  it.each([
    [
      'SELECT k8s_pod_name as "x_axis_1", max(value) as "y_axis_1", k8s_namespace_name as "breakdown_1" FROM "container_cpu_usage" GROUP BY x_axis_1, breakdown_1',
      ["x_axis_1", "breakdown_1"],
    ],
    ['SELECT k8s_pod_name AS pod, max(value) AS v FROM "s" GROUP BY k8s_pod_name', ["pod"]],
    ['SELECT k8s_pod_name, ns, max(value) AS v FROM "s" GROUP BY 2, 1', ["ns", "k8s_pod_name"]],
    ['SELECT max(value) AS v FROM "s"', []],
    ['SELECT max(value) AS v FROM "s" GROUP BY unselected', []],
  ])("%s -> %j", async (sql, aliases) => {
    expect(await groupByAliases(sql)).toEqual(aliases);
  });
});

describe("isTimeField with the real SQL parser", () => {
  it.each([
    ["histogram(_timestamp) AS t", true],
    ["date_bin(interval '1 minute', _timestamp) AS t", true],
    ["date_trunc('hour', _timestamp) AS t", true],
    ["_timestamp", true],
    ["host", false],
    ["lower(host) AS h", false],
  ])("%s -> %s", async (column, isTime) => {
    const { default: Parser } = await import("@openobserve/node-sql-parser/build/datafusionsql");
    const ast = new Parser.Parser().astify(`SELECT ${column} FROM "s"`);
    expect(isTimeField(extractFields(ast, "_timestamp")[0], "_timestamp")).toBe(isTime);
  });
});
