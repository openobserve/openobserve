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
import { alertRowFilter, scopedPromql, withSqlThresholds } from "./alertSignal";
import type { StreamInfo } from "@/services/service_streams";
import { SELECT_ALL_VALUE } from "@/utils/dashboard/constants";

const metric = (filters: Record<string, string>): StreamInfo => ({
  stream_name: "node_cpu",
  stream_type: "metrics",
  filters,
});

describe("scopedPromql", () => {
  it.each([
    {
      shape: "a bare selector",
      query: "avg(node_cpu) by (host) > 90",
      scoped: 'avg(node_cpu{k8s_cluster="prod"}) by (host) > 90',
      applied: true,
    },
    {
      shape: "the stream's own braces",
      query: 'avg(node_cpu{mode="idle"}) by (host) > 90',
      scoped: 'avg(node_cpu{mode="idle",k8s_cluster="prod"}) by (host) > 90',
      applied: true,
    },
    {
      shape: "the stream named twice",
      query: "node_cpu / ignoring(cpu) node_cpu > 1",
      scoped: "node_cpu / ignoring(cpu) node_cpu > 1",
      applied: false,
    },
    {
      shape: "braces of another selector",
      query: 'node_cpu > on(host) other{job="x"}',
      scoped: 'node_cpu > on(host) other{job="x"}',
      applied: false,
    },
    {
      shape: "the stream's name inside a grouping label list only",
      query: "sum(other_metric) by (node_cpu)",
      scoped: "sum(other_metric) by (node_cpu)",
      applied: false,
    },
    {
      shape: "a selector and a grouping label with the stream's name",
      query: "sum(node_cpu) by (node_cpu)",
      scoped: 'sum(node_cpu{k8s_cluster="prod"}) by (node_cpu)',
      applied: true,
    },
    {
      shape: "another selector pinning the scope's value",
      query: 'node_cpu + other{k8s_cluster="prod"}',
      scoped: 'node_cpu + other{k8s_cluster="prod"}',
      applied: false,
    },
    {
      shape: "an inequality on the scope's label",
      query: 'node_cpu{k8s_cluster!="dev"} > 90',
      scoped: 'node_cpu{k8s_cluster!="dev",k8s_cluster="prod"} > 90',
      applied: true,
    },
    {
      shape: "a regex on the scope's label",
      query: 'node_cpu{k8s_cluster=~"pr.*"} > 90',
      scoped: 'node_cpu{k8s_cluster=~"pr.*",k8s_cluster="prod"} > 90',
      applied: true,
    },
    {
      shape: "the scope's own equality",
      query: 'node_cpu{k8s_cluster="prod"} > 90',
      scoped: 'node_cpu{k8s_cluster="prod"} > 90',
      applied: null,
    },
    {
      shape: "an equality pinning another value",
      query: 'node_cpu{k8s_cluster="dev"} > 90',
      scoped: 'node_cpu{k8s_cluster="dev"} > 90',
      applied: false,
    },
    {
      shape: "a brace and a matcher inside a label value",
      query: "node_cpu{path=\"a}b,k8s_cluster='dev'\"} > 90",
      scoped: 'node_cpu{path="a}b,k8s_cluster=\'dev\'",k8s_cluster="prod"} > 90',
      applied: true,
    },
    {
      shape: "a comment holding a quote",
      query: 'node_cpu # "\nother{cluster="prod"}',
      scoped: 'node_cpu # "\nother{cluster="prod"}',
      applied: false,
    },
  ])("scopes $shape only when the edit is safe", ({ query, scoped, applied }) => {
    const result = scopedPromql(query, metric({ k8s_cluster: "prod", host: SELECT_ALL_VALUE }));
    expect(result.query).toBe(scoped);
    expect(result.chips).toEqual(
      applied === null ? [] : [{ field: "k8s_cluster", value: "prod", applied }],
    );
  });
});

describe("alertRowFilter", () => {
  const logs = (...queries: (string | undefined)[]): StreamInfo => ({
    stream_name: "app_logs",
    stream_type: "logs",
    filters: {},
    alerts: queries.map((query, i) => ({ id: `a${i}`, name: `A${i}`, query_type: "sql", query })),
  });

  it.each([
    {
      case: "one WHERE",
      alerts: ["SELECT count(*) FROM \"app_logs\" WHERE level = 'error'"],
      want: {
        blocked: false,
        where: "level = 'error'",
        fields: { level: "error" },
        pinned: { level: "error" },
      },
    },
    {
      case: "the OR of two WHEREs",
      alerts: [
        "SELECT count(*) FROM app_logs WHERE level = 'error'",
        "SELECT count(*) FROM app_logs WHERE code >= 500",
      ],
      want: { blocked: false, where: "(level = 'error') OR (code >= 500)", pinned: {} },
    },
    {
      case: "what two WHEREs share",
      alerts: [
        "SELECT count(*) FROM app_logs WHERE service = 'api' AND level = 'error'",
        "SELECT count(*) FROM app_logs WHERE service = 'api' AND level = 'fatal'",
      ],
      want: {
        blocked: false,
        where: "(service = 'api' AND level = 'error') OR (service = 'api' AND level = 'fatal')",
        pinned: { service: "api" },
      },
    },
    {
      case: "an OR inside one WHERE",
      alerts: ["SELECT count(*) FROM app_logs WHERE level = 'error' OR code = 500"],
      want: { blocked: false, where: "level = 'error' OR code = 500", pinned: {} },
    },
    {
      case: "a quoted column",
      alerts: ["SELECT count(*) FROM app_logs WHERE \"Level\" = 'error'"],
      want: {
        blocked: false,
        where: "\"Level\" = 'error'",
        fields: { Level: "error" },
        pinned: { Level: "error" },
      },
    },
    {
      case: "a backtick column beside a backtick in a string",
      alerts: ["SELECT count(*) FROM app_logs WHERE `Level` = 'a`b'"],
      want: {
        blocked: false,
        where: "\"Level\" = 'a`b'",
        fields: { Level: "a`b" },
        pinned: { Level: "a`b" },
      },
    },
    {
      case: "an AND of equalities",
      alerts: ["SELECT count(*) FROM app_logs WHERE level = 'error' AND code = 500"],
      want: {
        blocked: false,
        where: "level = 'error' AND code = 500",
        fields: { level: "error", code: "500" },
        pinned: { level: "error", code: "500" },
      },
    },
    {
      case: "a range, which no field value holds",
      alerts: ["SELECT count(*) FROM app_logs WHERE level = 'error' AND code >= 500"],
      want: {
        blocked: false,
        where: "level = 'error' AND code >= 500",
        pinned: { level: "error" },
      },
    },
    { case: "no WHERE", alerts: ["SELECT count(*) FROM app_logs"], want: { blocked: false } },
    {
      case: "another stream",
      alerts: ["SELECT count(*) FROM other WHERE a = 1"],
      want: { blocked: true },
    },
    {
      case: "a subquery",
      alerts: ["SELECT count(*) FROM app_logs WHERE id IN (SELECT id FROM app_logs)"],
      want: { blocked: true },
    },
    {
      case: "a join",
      alerts: ["SELECT count(*) FROM app_logs a JOIN other b ON a.id = b.id"],
      want: { blocked: true },
    },
    {
      case: "a HAVING",
      alerts: [
        "SELECT host, count(*) FROM app_logs WHERE level = 'error' GROUP BY host HAVING count(*) > 10",
      ],
      want: { blocked: true },
    },
    {
      case: "a LIMIT",
      alerts: ["SELECT * FROM app_logs WHERE level = 'error' ORDER BY _timestamp DESC LIMIT 5"],
      want: { blocked: true },
    },
    {
      case: "an aliased stream",
      alerts: ["SELECT count(*) FROM app_logs AS l WHERE l.level = 'error'"],
      want: { blocked: true },
    },
    {
      case: "a DISTINCT",
      alerts: ["SELECT DISTINCT host FROM app_logs WHERE level = 'error'"],
      want: { blocked: true },
    },
    { case: "an alert the server couldn't read", alerts: [undefined], want: { blocked: true } },
  ])("carries $case into the search", async ({ alerts, want }) => {
    expect(await alertRowFilter(logs(...alerts))).toEqual(want);
  });
});

describe("withSqlThresholds", () => {
  it.each([
    {
      case: "a HAVING on the average",
      query: "SELECT avg(value) FROM m HAVING avg(value) >= 95",
      want: [95, ">="],
    },
    {
      case: "a HAVING on an alias",
      query: "SELECT avg(value) AS cpu FROM m GROUP BY pod HAVING cpu > 0.9",
      want: [0.9, ">"],
    },
    {
      case: "a WHERE row filter",
      query: "SELECT * FROM m WHERE service = 'x' AND value < 5",
      want: [],
    },
    {
      case: "a row count",
      query: "SELECT pod, count(*) FROM m GROUP BY pod HAVING count(*) > 10",
      want: [],
    },
    { case: "a sum", query: "SELECT sum(value) AS s FROM m HAVING s > 100", want: [] },
    {
      case: "an average and a count",
      query: "SELECT avg(value) FROM m HAVING avg(value) > 90 AND count(*) > 10",
      want: [],
    },
    {
      case: "two comparisons",
      query: "SELECT avg(value) FROM m HAVING avg(value) > 10 AND avg(value) < 90",
      want: [],
    },
    {
      case: "no comparison",
      query: "SELECT avg(value) AS cpu FROM m WHERE service = 'x'",
      want: [],
    },
    {
      case: "a server threshold over the average",
      query: 'SELECT AVG("value") AS alert_agg_value FROM "m" HAVING alert_agg_value >= 5',
      read: 7,
      want: [7, ">="],
    },
    {
      case: "a server threshold over a count",
      query: 'SELECT COUNT("value") AS alert_agg_value FROM "m" HAVING alert_agg_value >= 7',
      read: 7,
      want: [],
    },
  ])("reads $case", async ({ query, read, want }) => {
    const server = read === undefined ? {} : { threshold: read, operator: ">=" };
    const [alert] = await withSqlThresholds([
      { id: "a", name: "A", query_type: "custom", query, ...server },
    ]);
    expect([alert.threshold, alert.operator].filter((v) => v !== undefined)).toEqual(want);
  });
});
