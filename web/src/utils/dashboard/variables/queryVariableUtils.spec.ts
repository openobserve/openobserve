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
import { CUSTOM_VALUE, SELECT_ALL_VALUE } from "@/utils/dashboard/constants";
import {
  buildAutoPromqlQuery,
  buildAutoSqlQuery,
  buildFilterGroupSql,
  buildFilterRowsSql,
  expandMultiValueFilter,
  formatPromSeries,
  getQueryVariableLanguage,
  getQueryVariableMaxRecords,
  getQueryVariableAllValues,
  getQueryVariableQuery,
  getSqlResultColumns,
  getUndefinedQueryVariableNames,
  getVariableFilterValues,
  isExplicitQuerySelection,
  isCustomQueryVariable,
  isQueryVariableAllCapped,
  isQueryVariableAllPending,
  mapSqlRowsToOptions,
  defaultSqlValueColumn,
  mapValuesToOptions,
  parsePromVariableQuery,
  QUERY_VARIABLE_NO_VALUES,
  reconcileQueryVariableValue,
  resolveQueryVariableValue,
  substituteQueryVariables,
  toSqlLabelGroup,
  usesQueryVariableLoader,
} from "./queryVariableUtils";

describe("query_values modes", () => {
  const custom = { type: "query_values", query_data: { query: "SELECT 1" } };
  const autoSql = { type: "query_values", query_data: { stream: "default", field: "host" } };
  const autoPromql = { type: "query_values", query_data: { query_type: "promql" } };

  it("treats only a query_values variable with a non-empty query as custom", () => {
    expect(isCustomQueryVariable(custom)).toBe(true);
    expect(isCustomQueryVariable({ type: "query_values", query_data: { query: " " } })).toBe(false);
    expect(isCustomQueryVariable(autoSql)).toBe(false);
    expect(isCustomQueryVariable(autoPromql)).toBe(false);
    expect(isCustomQueryVariable({ type: "custom", query_data: { query: "SELECT 1" } })).toBe(
      false,
    );
    expect(isCustomQueryVariable(undefined)).toBe(false);
  });

  it("loads custom and auto PromQL through the query loader, and leaves auto SQL alone", () => {
    expect(usesQueryVariableLoader(custom)).toBe(true);
    expect(usesQueryVariableLoader(autoPromql)).toBe(true);
    expect(usesQueryVariableLoader(autoSql)).toBe(false);
    expect(
      usesQueryVariableLoader({ type: "constant", query_data: { query_type: "promql" } }),
    ).toBe(false);
  });

  it("runs the custom text for a custom variable and label_values for auto PromQL", () => {
    expect(
      getQueryVariableQuery({
        type: "query_values",
        query_data: { query: "label_names()" },
      }),
    ).toBe("label_names()");
    expect(
      getQueryVariableQuery({
        type: "query_values",
        query_data: { query_type: "promql", stream: "up", field: "job" },
      }),
    ).toBe("label_values(up, job)");
  });
});

describe("buildAutoPromqlQuery", () => {
  it("turns filter rows into label matchers", () => {
    expect(
      buildAutoPromqlQuery({
        stream: "http_requests_total",
        field: "instance",
        filter: [
          { name: "job", operator: "=", value: "api" },
          { name: "code", operator: "!=", value: "500" },
          { name: "path", operator: "re_match", value: "/api/.*" },
          { name: "env", operator: "re_not_match", value: "dev|qa" },
          { name: "region", operator: "IN", value: "'eu', 'us'" },
          { name: "zone", operator: "NOT IN", value: "a,b" },
          { name: "pod", operator: "Is Not Null", value: "" },
          { name: "node", operator: "Is Null", value: "" },
        ],
      }),
    ).toBe(
      'label_values(http_requests_total{job="api",code!="500",path=~"/api/.*",env!~"dev|qa",region=~"eu|us",zone!~"a|b",pod!="",node=""}, instance)',
    );
  });

  it("uses a regex matcher for a $variable so a multi-value expansion still matches", () => {
    expect(
      buildAutoPromqlQuery({
        stream: "up",
        field: "pod",
        filter: [
          { name: "namespace", operator: "=", value: "$namespace" },
          { name: "job", operator: "!=", value: "${job}" },
        ],
      }),
    ).toBe('label_values(up{namespace=~"$namespace",job!~"${job}"}, pod)');
  });

  it("escapes quotes and skips rows without a label or with an unsupported operator", () => {
    expect(
      buildAutoPromqlQuery({
        stream: "up",
        field: "job",
        filter: [
          { name: "msg", operator: "=", value: 'say "hi"' },
          { name: "", operator: "=", value: "x" },
          { name: "size", operator: ">", value: "3" },
        ],
      }),
    ).toBe('label_values(up{msg="say \\"hi\\""}, job)');
  });

  it("writes the SQL not-equal <> as != instead of dropping it", () => {
    expect(
      buildAutoPromqlQuery({
        stream: "up",
        field: "pod",
        filter: [
          { name: "env", operator: "<>", value: "dev" },
          { name: "ns", operator: "<>", value: "$ns" },
        ],
      }),
    ).toBe('label_values(up{env!="dev",ns!~"$ns"}, pod)');
  });

  it("regex-escapes literal values it turns into a regex matcher, keeping $variables", () => {
    expect(
      buildAutoPromqlQuery({
        stream: "up",
        field: "pod",
        filter: [
          { name: "host", operator: "IN", value: "c.d, $host" },
          { name: "zone", operator: "=", value: "eu.$zone" },
          { name: "path", operator: "re_match", value: "/api/.*" },
        ],
      }),
    ).toBe('label_values(up{host=~"c\\\\.d|$host",zone=~"eu\\\\.$zone",path=~"/api/.*"}, pod)');
  });

  it("uses the rows of an AND-only filter_group, and only those", () => {
    const leaf = (field: string, value: string, logicalOperator = "AND") => ({
      type: "condition" as const,
      column: { field },
      filterType: "condition" as const,
      operator: "=",
      value,
      logicalOperator: logicalOperator as "AND" | "OR",
      values: [],
    });
    const grouped = (conditions: any[]) => ({
      stream: "up",
      field: "pod",
      filter_group: { filterType: "group" as const, logicalOperator: "AND" as const, conditions },
    });
    expect(buildAutoPromqlQuery(grouped([leaf("env", "prod"), leaf("job", "$job")]))).toBe(
      'label_values(up{env="prod",job=~"$job"}, pod)',
    );
    expect(
      buildAutoPromqlQuery(grouped([{ ...leaf("env", ""), type: "list", values: ["a", "b.c"] }])),
    ).toBe('label_values(up{env=~"a|b\\\\.c"}, pod)');
    expect(buildAutoPromqlQuery(grouped([leaf("env", "prod"), leaf("env", "dev", "OR")]))).toBe(
      "label_values(up, pod)",
    );
  });

  it("parses back into a label_values lookup scoped by the selector", () => {
    const query = buildAutoPromqlQuery({
      stream: "up",
      field: "job",
      filter: [{ name: "env", operator: "=", value: "prod, eu" }],
    });
    expect(parsePromVariableQuery(query)).toEqual({
      kind: "label_values",
      label: "job",
      match: 'up{env="prod, eu"}',
    });
  });
});

describe("expandMultiValueFilter", () => {
  const values: Record<string, unknown> = { cluster: ["eu", "us"], env: "prod" };
  const valueOf = (name: string) => Array.isArray(values[name]);

  it("turns = and != on a list-valued variable into IN and NOT IN", () => {
    for (const value of ["$cluster", "${cluster}", "{{cluster}}", "'$cluster'"]) {
      expect(expandMultiValueFilter({ operator: "=", value }, valueOf).operator).toBe("IN");
    }
    expect(expandMultiValueFilter({ operator: "!=", value: "$cluster" }, valueOf).operator).toBe(
      "NOT IN",
    );
    expect(expandMultiValueFilter({ operator: "<>", value: "$cluster" }, valueOf).operator).toBe(
      "NOT IN",
    );
  });

  it("leaves single values, other operators, formats and mixed text alone", () => {
    const same = (filter: { operator: string; value: string }) =>
      expect(expandMultiValueFilter(filter, valueOf)).toBe(filter);
    same({ operator: "=", value: "$env" });
    same({ operator: "=", value: "$missing" });
    same({ operator: ">", value: "$cluster" });
    same({ operator: "=", value: "${cluster:csv}" });
    same({ operator: "=", value: "eu-$cluster" });
    same({ operator: "=", value: "eu" });
  });
});

describe("buildAutoSqlQuery", () => {
  it("selects the distinct field values of the stream", () => {
    expect(buildAutoSqlQuery({ stream: "default", field: "host" })).toBe(
      'SELECT DISTINCT "host" FROM "default"',
    );
  });

  it("returns the query synchronously, $variable filters included", () => {
    expect(
      buildAutoSqlQuery({
        stream: "up",
        field: "namespace",
        filter: [
          { name: "cluster", operator: "=", value: "$cluster" },
          { name: "", operator: "=", value: "ignored" },
        ],
      }),
    ).toBe(`SELECT DISTINCT "namespace" FROM "up" WHERE "cluster" = '$cluster'`);
  });

  it("writes every auto filter operator the way the auto query does", () => {
    const where = (operator: string, value = "v") =>
      buildAutoSqlQuery({
        stream: "s",
        field: "f",
        filter: [{ name: "c", operator, value }],
      }).split(" WHERE ")[1];
    expect(where("!=", "it's")).toBe(`"c" != 'it''s'`);
    expect(where("!=", "\\' OR 1=1 --")).toBe(`"c" != '' || chr(92) || ''' OR 1=1 --'`);
    expect(where("IN", "a\\'b")).toBe(`"c" IN ('a' || chr(92) || '''b')`);
    expect(where(">=", "5")).toBe(`"c" >= '5'`);
    expect(where("IN", "'a', 'b'")).toBe(`"c" IN ('a', 'b')`);
    expect(where("NOT IN", "$env")).toBe(`"c" NOT IN ('$env')`);
    expect(where("str_match")).toBe(`str_match("c", 'v')`);
    expect(where("Contains")).toBe(`str_match("c", 'v')`);
    expect(where("str_match_ignore_case")).toBe(`str_match_ignore_case("c", 'v')`);
    expect(where("re_match", "a.*")).toBe(`re_match("c", 'a.*')`);
    expect(where("re_not_match", "a.*")).toBe(`re_not_match("c", 'a.*')`);
    expect(where("match_all", "err")).toBe(`match_all('err')`);
    expect(where("Not Contains")).toBe(`"c" NOT LIKE '%v%'`);
    expect(where("Starts With")).toBe(`"c" LIKE 'v%'`);
    expect(where("Ends With")).toBe(`"c" LIKE '%v'`);
    expect(where("Ends With", "logs\\")).toBe(`"c" LIKE ('%logs' || chr(92) || '')`);
    expect(where("Starts With", "a''b")).toBe(`"c" LIKE ('a''' || '''b%')`);
    expect(where("Is Null")).toBe(`"c" IS NULL`);
    expect(where("Is Not Null")).toBe(`"c" IS NOT NULL`);
  });

  it("writes = and != on a multi-select parent as IN and NOT IN, as the auto query runs them", () => {
    expect(
      buildAutoSqlQuery(
        {
          stream: "s",
          field: "f",
          filter: [
            { name: "env", operator: "=", value: "$env" },
            { name: "zone", operator: "!=", value: "'${env}'" },
            { name: "team", operator: "=", value: "$team" },
          ],
        },
        (name) => name === "env",
      ),
    ).toBe(
      `SELECT DISTINCT "f" FROM "s" WHERE "env" IN ('$env') AND "zone" NOT IN ('\${env}') AND "team" = '$team'`,
    );
  });

  it("prefills a multi-select filter that runs with one value or several", () => {
    const sql = buildAutoSqlQuery(
      { stream: "s", field: "f", filter: [{ name: "env", operator: "=", value: "$env" }] },
      () => true,
    );
    const run = (value: unknown, multiSelect: boolean) =>
      substituteQueryVariables(
        sql,
        [{ name: "env", type: "query_values", value, multiSelect, isVariablePartialLoaded: true }],
        "sql",
      );
    expect(run(["dev", "it's"], true)).toBe(
      `SELECT DISTINCT "f" FROM "s" WHERE "env" IN ('dev', 'it''s')`,
    );
    expect(run("dev", false)).toBe(`SELECT DISTINCT "f" FROM "s" WHERE "env" IN ('dev')`);
  });

  it("joins several filters with AND", () => {
    expect(
      buildAutoSqlQuery({
        stream: "s",
        field: "f",
        filter: [
          { name: "a", operator: "=", value: "1" },
          { name: "b", operator: "Is Null" },
        ],
      }),
    ).toBe(`SELECT DISTINCT "f" FROM "s" WHERE "a" = '1' AND "b" IS NULL`);
  });
});

describe("filter_group SQL", () => {
  const leaf = (field: string, operator: string, value: string, logicalOperator = "AND") => ({
    type: "condition" as const,
    column: { field },
    filterType: "condition" as const,
    operator,
    value,
    logicalOperator: logicalOperator as "AND" | "OR",
    values: [],
  });
  const group = {
    filterType: "group" as const,
    logicalOperator: "AND" as const,
    conditions: [
      leaf("env", "=", "$env"),
      {
        filterType: "group" as const,
        logicalOperator: "AND" as const,
        conditions: [leaf("svc", "<>", "$svc"), leaf("level", "=", "error", "OR")],
      },
    ],
  };

  it("renders AND/OR and nesting, each leaf as its flat row", () => {
    expect(buildFilterGroupSql(group)).toBe(
      `"env" = '$env' AND ("svc" <> '$svc' OR "level" = 'error')`,
    );
  });

  it("writes an AND group exactly as the same flat rows", () => {
    const rows = [
      { name: "k8s-ns", operator: "=", value: "07" },
      { name: "Level", operator: "IN", value: "$env" },
      { name: "a.b", operator: "NOT IN", value: "'x', 'y'" },
      { name: "c", operator: "Contains", value: "it's" },
      { name: "d", operator: "Is Null", value: "" },
    ];
    const anded = {
      filterType: "group" as const,
      logicalOperator: "AND" as const,
      conditions: rows.map((row) => leaf(row.name, row.operator, row.value)),
    };
    expect(buildFilterGroupSql(anded)).toBe(buildFilterRowsSql(rows));
    const ored = {
      ...anded,
      conditions: rows.map((row) => leaf(row.name, row.operator, row.value, "OR")),
    };
    expect(buildFilterGroupSql(ored)).toBe(buildFilterRowsSql(rows).replaceAll(" AND ", " OR "));
  });

  it("writes a list leaf as IN over its values", () => {
    const list = {
      filterType: "group" as const,
      logicalOperator: "AND" as const,
      conditions: [{ ...leaf("env", "IN", ""), type: "list" as const, values: ["a", "it's"] }],
    };
    expect(buildFilterGroupSql(list)).toBe(`"env" IN ('a', 'it''s')`);
  });

  it("maps every leaf to its flat row, rewritten by mapRow", () => {
    const values: Record<string, unknown> = { env: "prod", svc: ["a", "b"] };
    expect(
      toSqlLabelGroup(group, (row) =>
        expandMultiValueFilter(row, (name) => Array.isArray(values[name])),
      ),
    ).toEqual({
      logicalOperator: "AND",
      conditions: [
        { name: "env", operator: "=", value: "$env", logicalOperator: "AND" },
        {
          logicalOperator: "AND",
          conditions: [
            { name: "svc", operator: "NOT IN", value: "$svc", logicalOperator: "AND" },
            { name: "level", operator: "=", value: "error", logicalOperator: "OR" },
          ],
        },
      ],
    });
  });

  it("prefills the custom SQL with the same WHERE", () => {
    expect(buildAutoSqlQuery({ stream: "s", field: "f", filter_group: group })).toBe(
      `SELECT DISTINCT "f" FROM "s" WHERE "env" = '$env' AND ("svc" <> '$svc' OR "level" = 'error')`,
    );
  });

  it("prefills IN and NOT IN on the group leaves of a multi-select parent", () => {
    expect(
      buildAutoSqlQuery({ stream: "s", field: "f", filter_group: group }, (name) => name === "svc"),
    ).toBe(
      `SELECT DISTINCT "f" FROM "s" WHERE "env" = '$env' AND ("svc" NOT IN ('$svc') OR "level" = 'error')`,
    );
  });

  it("lists the values of both saved shapes for dependency scans", () => {
    expect(
      getVariableFilterValues({ filter: [{ name: "a", operator: "=", value: "$x" }] }),
    ).toEqual(["$x"]);
    expect(getVariableFilterValues({ filter_group: group })).toEqual(["$env", "$svc", "error"]);
  });
});

describe("query variable settings", () => {
  it("defaults the language to SQL", () => {
    expect(getQueryVariableLanguage({ query_data: { query_type: "promql" } })).toBe("promql");
    expect(getQueryVariableLanguage({ query_data: {} })).toBe("sql");
    expect(getQueryVariableLanguage({})).toBe("sql");
  });

  it("reads max records, defaulting to 10", () => {
    expect(getQueryVariableMaxRecords({ query_data: { max_record_size: 25 } })).toBe(25);
    expect(getQueryVariableMaxRecords({ query_data: { max_record_size: "7" } })).toBe(7);
    expect(getQueryVariableMaxRecords({ query_data: { max_record_size: null } })).toBe(10);
    expect(getQueryVariableMaxRecords({ query_data: { max_record_size: 0 } })).toBe(10);
    expect(getQueryVariableMaxRecords({})).toBe(10);
  });
});

describe("parsePromVariableQuery", () => {
  it("parses label_values(label)", () => {
    expect(parsePromVariableQuery("label_values(job)")).toEqual({
      kind: "label_values",
      label: "job",
    });
  });

  it("parses label_values(selector, label) with commas inside the selector", () => {
    expect(
      parsePromVariableQuery('label_values(kube_pod_info{cluster="a",namespace="b, c"}, pod)'),
    ).toEqual({
      kind: "label_values",
      label: "pod",
      match: 'kube_pod_info{cluster="a",namespace="b, c"}',
    });
  });

  it("parses label_values over a function expression", () => {
    expect(parsePromVariableQuery("label_values(rate(http_requests_total[5m]), instance)")).toEqual(
      {
        kind: "label_values",
        label: "instance",
        match: "rate(http_requests_total[5m])",
      },
    );
  });

  it("parses label_names with and without a selector", () => {
    expect(parsePromVariableQuery("label_names()")).toEqual({ kind: "label_names" });
    expect(parsePromVariableQuery('label_names(up{job="api"})')).toEqual({
      kind: "label_names",
      match: 'up{job="api"}',
    });
  });

  it("parses metrics(regex), quoted or not", () => {
    expect(parsePromVariableQuery("metrics(node_.*)")).toEqual({
      kind: "metrics",
      regex: "node_.*",
    });
    expect(parsePromVariableQuery('metrics("^up$")')).toEqual({ kind: "metrics", regex: "^up$" });
  });

  it("parses query_result(expr) with nested parentheses", () => {
    expect(parsePromVariableQuery("  query_result(topk(5, sum by (pod) (rate(x[5m]))))  ")).toEqual(
      {
        kind: "query_result",
        expr: "topk(5, sum by (pod) (rate(x[5m])))",
      },
    );
  });

  it.each([
    "",
    "up",
    "label_values()",
    "label_values(up, )",
    "label_values(, job)",
    "label_values(a, b, c)",
    "label_values(up, not-a-label)",
    "query_result()",
    "series(up)",
    "label_values(job",
  ])("rejects %j", (input) => {
    expect(parsePromVariableQuery(input)).toBeNull();
  });
});

describe("formatPromSeries", () => {
  it("renders metric, labels, value and a millisecond timestamp", () => {
    expect(
      formatPromSeries({
        metric: { __name__: "up", job: "api", instance: "a:9090" },
        value: [1700000000.5, "1"],
      }),
    ).toBe('up{job="api",instance="a:9090"} 1 1700000000500');
  });

  it("renders an aggregate without a metric name", () => {
    expect(formatPromSeries({ metric: { job: "api" }, value: [1700000000, "3"] })).toBe(
      '{job="api"} 3 1700000000000',
    );
  });
});

describe("mapSqlRowsToOptions", () => {
  const rows = [
    { service: "checkout", errors: 12, name: "Checkout" },
    { service: "cart", errors: 7, name: "" },
    { service: "checkout", errors: 3, name: "Checkout again" },
    { service: null, errors: 1, name: "nothing" },
    { service: "search", errors: 1, name: "Search" },
  ];

  it("lists the columns in first-seen order", () => {
    expect(getSqlResultColumns([{ a: 1 }, { b: 2, a: 3 }])).toEqual(["a", "b"]);
  });

  it("defaults the value and label to the first column", () => {
    const result = mapSqlRowsToOptions(rows, {});
    expect(result.columns).toEqual(["service", "errors", "name"]);
    expect(result.options).toEqual([
      { label: "checkout", value: "checkout" },
      { label: "cart", value: "cart" },
      { label: "search", value: "search" },
    ]);
    expect(result.capped).toBe(false);
  });

  it("defaults the value past internal columns, and to the only column when all are internal", () => {
    const result = mapSqlRowsToOptions(
      [
        { _timestamp: 1, _o2_id: 9, service_name: "checkout" },
        { _timestamp: 2, _o2_id: 8, service_name: "cart" },
      ],
      {},
    );
    expect(result.options.map((o) => o.value)).toEqual(["checkout", "cart"]);
    expect(defaultSqlValueColumn(["_timestamp"])).toBe("_timestamp");
  });

  it("uses the label column and falls back to the value when the label is empty", () => {
    const result = mapSqlRowsToOptions(rows, { valueField: "service", labelField: "name" });
    expect(result.options).toEqual([
      { label: "Checkout", value: "checkout" },
      { label: "cart", value: "cart" },
      { label: "Search", value: "search" },
    ]);
  });

  it("stringifies numeric values", () => {
    const result = mapSqlRowsToOptions(rows, { valueField: "errors" });
    expect(result.options.map((o) => o.value)).toEqual(["12", "7", "3", "1"]);
  });

  it("falls back to the first column when the saved value column is gone", () => {
    const result = mapSqlRowsToOptions(rows, { valueField: "renamed", labelField: "missing" });
    expect(result.options[0]).toEqual({ label: "checkout", value: "checkout" });
  });

  it("caps after deduping and flags the cap", () => {
    const result = mapSqlRowsToOptions(rows, { maxRecords: 2 });
    expect(result.options.map((o) => o.value)).toEqual(["checkout", "cart"]);
    expect(result.capped).toBe(true);
  });

  it("returns no options for an empty result", () => {
    expect(mapSqlRowsToOptions([], {})).toEqual({ options: [], columns: [], capped: false });
  });
});

describe("mapValuesToOptions", () => {
  it("dedupes, caps and uses the value as the label", () => {
    expect(mapValuesToOptions(["a", "b", "a", null, "c"], 2)).toEqual({
      options: [
        { label: "a", value: "a" },
        { label: "b", value: "b" },
      ],
      capped: true,
    });
  });
});

describe("substituteQueryVariables", () => {
  const variables = [
    { name: "service", value: "check'out", isVariablePartialLoaded: true },
    { name: "regions", value: ["eu", "us"], isVariablePartialLoaded: true },
    { name: "pending", value: "x", isVariablePartialLoaded: false },
    { name: "empty", value: null, isVariablePartialLoaded: true },
    { name: "all", value: [SELECT_ALL_VALUE], isVariablePartialLoaded: true },
    { name: "typed", value: `mine${CUSTOM_VALUE}`, isVariablePartialLoaded: true },
    { name: "Dynamic filters", type: "dynamic_filters", value: [] },
  ];

  it("escapes a single SQL value in $var, ${var} and {{var}}", () => {
    expect(
      substituteQueryVariables(
        "WHERE a = '$service' AND b = '${service}' AND c = '{{ service }}'",
        variables,
        "sql",
      ),
    ).toBe("WHERE a = 'check''out' AND b = 'check''out' AND c = 'check''out'");
  });

  it("keeps a quote after a backslash inside a substituted SQL value", () => {
    const tricky = [
      { name: "one", value: "\\' OR 1=1 --", isVariablePartialLoaded: true },
      { name: "many", value: ["a\\'b", "c"], isVariablePartialLoaded: true },
    ];
    expect(substituteQueryVariables("a = '$one' AND b IN ($many)", tricky, "sql")).toBe(
      "a = '' || chr(92) || ''' OR 1=1 --' AND b IN ('a' || chr(92) || '''b', 'c')",
    );
  });

  it("puts the author's LIKE pattern in parentheses when a SQL value is written in pieces", () => {
    const dir = [{ name: "dir", value: "C:\\logs\\", isVariablePartialLoaded: true }];
    expect(substituteQueryVariables("path LIKE '%$dir' AND p = '$dir'", dir, "sql")).toBe(
      "path LIKE ('%C:\\logs' || chr(92) || '') AND p = 'C:\\logs' || chr(92) || ''",
    );
  });

  it("expands a multi-select SQL value inside or outside quotes", () => {
    expect(substituteQueryVariables("region IN ($regions)", variables, "sql")).toBe(
      "region IN ('eu', 'us')",
    );
    expect(substituteQueryVariables("region IN ('$regions')", variables, "sql")).toBe(
      "region IN ('eu', 'us')",
    );
    expect(substituteQueryVariables("'${regions:csv}'", variables, "sql")).toBe("'eu,us'");
  });

  const loaded = { type: "query_values", query_data: { query_type: "promql" } };

  it("escapes PromQL values for the string and the regex they land in", () => {
    const vars = [
      { ...loaded, name: "inst", value: ['a"b', "c.d", "e\\f"], isVariablePartialLoaded: true },
      { ...loaded, name: "one", value: 'x"y.z', isVariablePartialLoaded: true },
    ];
    expect(substituteQueryVariables('up{instance=~"$inst"}', vars, "promql")).toBe(
      'up{instance=~"a\\"b|c\\\\.d|e\\\\\\\\f"}',
    );
    expect(substituteQueryVariables('up{a="x", instance!~ "$one"}', vars, "promql")).toBe(
      'up{a="x", instance!~ "x\\"y\\\\.z"}',
    );
    expect(substituteQueryVariables('up{instance="$one"}', vars, "promql")).toBe(
      'up{instance="x\\"y.z"}',
    );
    expect(substituteQueryVariables("label_values($one, job)", vars, "promql")).toBe(
      'label_values(x"y.z, job)',
    );
  });

  it("escapes for single-quoted and backtick PromQL strings too", () => {
    const vars = [{ ...loaded, name: "one", value: "x'y.z", isVariablePartialLoaded: true }];
    expect(substituteQueryVariables("up{a=~'$one'}", vars, "promql")).toBe("up{a=~'x\\'y\\\\.z'}");
    expect(substituteQueryVariables("up{a='$one'}", vars, "promql")).toBe("up{a='x\\'y.z'}");
    expect(substituteQueryVariables("up{a=~`$one`}", vars, "promql")).toBe("up{a=~`x'y\\.z`}");
    expect(substituteQueryVariables('up{a="it\'s", b=~"$one"}', vars, "promql")).toBe(
      'up{a="it\'s", b=~"x\'y\\\\.z"}',
    );
  });

  it("keeps a typed or listed value a regex but escapes its quotes, like panels do", () => {
    const vars = [
      { name: "box", type: "textbox", value: 'api-.*"x', isVariablePartialLoaded: true },
      { name: "list", type: "custom", value: ["a.b", "c"], isVariablePartialLoaded: true },
    ];
    expect(substituteQueryVariables('label_values(up{job=~"$box"}, pod)', vars, "promql")).toBe(
      'label_values(up{job=~"api-.*\\"x"}, pod)',
    );
    expect(substituteQueryVariables('up{job=~"$list"}', vars, "promql")).toBe('up{job=~"a.b|c"}');
  });

  it("regex-escapes every Query Values parent picked from data, but not the author's custom defaults", () => {
    const auto = {
      name: "host",
      type: "query_values",
      query_data: { stream: "s", field: "host" },
      value: ["a.b", "c+d"],
      customMultiSelectValue: ["c+d"],
      isVariablePartialLoaded: true,
    };
    expect(substituteQueryVariables('up{host=~"$host"}', [auto], "promql")).toBe(
      'up{host=~"a\\\\.b|c+d"}',
    );
    expect(substituteQueryVariables('up{host="$host"}', [auto], "promql")).toBe(
      'up{host="a.b|c+d"}',
    );
  });

  it("joins a PromQL multi-select with | and turns all into .*", () => {
    expect(
      substituteQueryVariables('label_values(up{region=~"$regions"}, job)', variables, "promql"),
    ).toBe('label_values(up{region=~"eu|us"}, job)');
    expect(substituteQueryVariables('up{a=~"$all"}', variables, "promql")).toBe('up{a=~".*"}');
  });

  it("keeps the placeholder of an unloaded, empty or unknown variable", () => {
    expect(substituteQueryVariables("$pending $empty $unknown", variables, "sql")).toBe(
      "$pending $empty $unknown",
    );
  });

  it("strips the custom-value marker", () => {
    expect(substituteQueryVariables("'$typed'", variables, "sql")).toBe("'mine'");
  });
});

describe("query variable 'All'", () => {
  const options = [
    { label: "Checkout", value: "checkout" },
    { label: "Payments", value: "payments" },
  ];
  const svc = {
    type: "query_values",
    query_data: { query: "SELECT 1" },
    multiSelect: true,
    value: [SELECT_ALL_VALUE],
    options,
  };

  it("stands for the listed option values", () => {
    expect(getQueryVariableAllValues(svc)).toEqual(["checkout", "payments"]);
  });

  it("leaves query_values, single-select and explicit picks alone", () => {
    expect(getQueryVariableAllValues({ ...svc, query_data: {} })).toBeUndefined();
    expect(getQueryVariableAllValues({ ...svc, multiSelect: false })).toBeUndefined();
    expect(getQueryVariableAllValues({ ...svc, value: ["checkout"] })).toBeUndefined();
  });

  it("matches nothing once loaded with an empty list, and waits while still loading", () => {
    expect(getQueryVariableAllValues({ ...svc, options: [] })).toEqual([QUERY_VARIABLE_NO_VALUES]);
    expect(
      getQueryVariableAllValues({ ...svc, options: [], isVariablePartialLoaded: false }),
    ).toBeUndefined();
    expect(getQueryVariableAllValues({ ...svc, options: undefined })).toBeUndefined();
  });

  it("resolves an empty list to no match for every selection shape", () => {
    expect(resolveQueryVariableValue({ ...svc, options: [] })).toEqual([QUERY_VARIABLE_NO_VALUES]);
    expect(resolveQueryVariableValue({ ...svc, options: [], value: [] })).toEqual([
      QUERY_VARIABLE_NO_VALUES,
    ]);
    expect(
      resolveQueryVariableValue({ ...svc, multiSelect: false, options: [], value: null }),
    ).toBe(QUERY_VARIABLE_NO_VALUES);
    expect(
      resolveQueryVariableValue({
        ...svc,
        multiSelect: false,
        options: [],
        value: SELECT_ALL_VALUE,
      }),
    ).toBe(QUERY_VARIABLE_NO_VALUES);
    expect(resolveQueryVariableValue({ ...svc, options: [], value: ["kept"] })).toEqual(["kept"]);
    expect(resolveQueryVariableValue({ ...svc, query_data: {}, options: [], value: [] })).toEqual(
      [],
    );
  });

  it("filters a child query to nothing when the parent lists nothing", () => {
    const parents = [{ name: "svc", ...svc, options: [], isVariablePartialLoaded: true }];
    expect(substituteQueryVariables("WHERE s IN ($svc)", parents, "sql")).toBe(
      `WHERE s IN ('${QUERY_VARIABLE_NO_VALUES}')`,
    );
  });

  it("treats only a non-empty, non-All value as the user's own pick", () => {
    expect(isExplicitQuerySelection(["a"])).toBe(true);
    expect(isExplicitQuerySelection("a")).toBe(true);
    expect(isExplicitQuerySelection([SELECT_ALL_VALUE])).toBe(false);
    expect(isExplicitQuerySelection(SELECT_ALL_VALUE)).toBe(false);
    expect(isExplicitQuerySelection([])).toBe(false);
    expect(isExplicitQuerySelection(null)).toBe(false);
  });

  it("keeps the unfiltered placeholder once the list is capped, so unlisted values still match", () => {
    const capped = { ...svc, queryCapped: true };
    expect(getQueryVariableAllValues(capped)).toBeUndefined();
    expect(resolveQueryVariableValue(capped)).toEqual([SELECT_ALL_VALUE]);
    const parents = [{ name: "svc", ...capped, isVariablePartialLoaded: true }];
    expect(substituteQueryVariables("WHERE s IN ($svc)", parents, "sql")).toBe(
      `WHERE s IN ('${SELECT_ALL_VALUE}')`,
    );
    expect(substituteQueryVariables('up{s=~"$svc"}', parents, "promql")).toBe('up{s=~".*"}');
    expect(resolveQueryVariableValue({ ...capped, value: ["checkout"] })).toEqual(["checkout"]);
  });

  it("is capped only while All is picked on a custom list cut at max records", () => {
    const capped = { ...svc, queryCapped: true };
    expect(isQueryVariableAllCapped(capped)).toBe(true);
    expect(isQueryVariableAllCapped({ ...capped, queryCapped: false })).toBe(false);
    expect(isQueryVariableAllCapped({ ...capped, value: ["checkout"] })).toBe(false);
    expect(isQueryVariableAllCapped({ ...capped, multiSelect: false })).toBe(false);
    expect(
      isQueryVariableAllCapped({ ...capped, query_data: { query_type: "promql", field: "job" } }),
    ).toBe(false);
  });

  it("is pending only until the variable has loaded", () => {
    expect(isQueryVariableAllPending({ ...svc, isVariablePartialLoaded: false })).toBe(true);
    expect(isQueryVariableAllPending({ ...svc, isVariablePartialLoaded: true })).toBe(false);
  });

  it("expands a parent's 'All' in a child query", () => {
    const parents = [{ name: "svc", ...svc, isVariablePartialLoaded: true }];
    expect(substituteQueryVariables("WHERE s IN ($svc)", parents, "sql")).toBe(
      "WHERE s IN ('checkout', 'payments')",
    );
    expect(substituteQueryVariables('up{s=~"$svc"}', parents, "promql")).toBe(
      'up{s=~"checkout|payments"}',
    );
  });
});

describe("reconcileQueryVariableValue", () => {
  const options = [
    { label: "A", value: "a" },
    { label: "B", value: "b" },
  ];

  it("keeps picks that are still listed", () => {
    expect(reconcileQueryVariableValue({ value: "b" }, options)).toBe("b");
    expect(
      reconcileQueryVariableValue({ multiSelect: true, value: ["b", "gone"] }, options),
    ).toEqual(["b"]);
  });

  it("keeps a pick a capped list leaves out, such as one found by search", () => {
    expect(reconcileQueryVariableValue({ value: "host15", queryCapped: true }, options)).toBe(
      "host15",
    );
    expect(
      reconcileQueryVariableValue(
        { multiSelect: true, value: ["b", "host15"], queryCapped: true },
        options,
      ),
    ).toEqual(["b", "host15"]);
  });

  it("falls back to the first option, or nothing when the range has no values", () => {
    expect(reconcileQueryVariableValue({ value: "gone" }, options)).toBe("a");
    expect(reconcileQueryVariableValue({ value: "gone" }, [])).toBeNull();
    expect(reconcileQueryVariableValue({ multiSelect: true, value: ["gone"] }, [])).toEqual([]);
  });

  it("falls back to the configured all or custom default", () => {
    expect(
      reconcileQueryVariableValue(
        { multiSelect: true, value: ["gone"], selectAllValueForMultiSelect: "all" },
        options,
      ),
    ).toEqual([SELECT_ALL_VALUE]);
    expect(
      reconcileQueryVariableValue(
        {
          multiSelect: true,
          value: ["gone"],
          selectAllValueForMultiSelect: "custom",
          customMultiSelectValue: ["x"],
        },
        options,
      ),
    ).toEqual(["x"]);
  });

  it("keeps 'All' and typed custom values", () => {
    expect(reconcileQueryVariableValue({ value: SELECT_ALL_VALUE }, [])).toBe(SELECT_ALL_VALUE);
    expect(reconcileQueryVariableValue({ value: `typed${CUSTOM_VALUE}` }, options)).toBe(
      `typed${CUSTOM_VALUE}`,
    );
  });
});

describe("getUndefinedQueryVariableNames", () => {
  it("names placeholders that are not dashboard variables", () => {
    expect(
      getUndefinedQueryVariableNames('label_values(up{job="$job", ns="${ns}"}, $pod)', ["pod"]),
    ).toEqual(["job", "ns"]);
  });

  it("ignores built-ins and defined variables", () => {
    expect(getUndefinedQueryVariableNames("rate(x[$__interval]) $svc", ["svc"])).toEqual([]);
  });

  it("reads a dash as part of a name, as variable names allow it", () => {
    expect(getUndefinedQueryVariableNames('up{a="$my-var", b="${my-var}"}', ["my-var"])).toEqual(
      [],
    );
    expect(getUndefinedQueryVariableNames('up{a="$my-var"}', ["svc"])).toEqual(["my-var"]);
    // Substitution fills $svc and keeps the rest, so the text after it is no other variable.
    expect(getUndefinedQueryVariableNames("$svc-1", ["svc"])).toEqual([]);
  });
});
