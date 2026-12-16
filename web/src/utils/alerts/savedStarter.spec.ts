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
import { buildEventFill, buildMetricFill, compareFunction, type IntentSlots } from "./alertIntents";
import { holdsFill, savedStarter, type SavedQuery } from "./savedStarter";

const leaf = (column: string, operator: string, value: unknown, more = {}) => ({
  filterType: "condition",
  column,
  operator,
  value,
  ...more,
});
const tree = (...conditions: unknown[]) => ({
  filterType: "group",
  logicalOperator: "AND",
  conditions,
});
const saved = (query: SavedQuery["query"], more: Partial<SavedQuery> = {}): SavedQuery => ({
  streamType: "logs",
  stream: "app",
  realTime: false,
  aggregated: !!query?.aggregation,
  periodMinutes: 10,
  trigger: { operator: ">=", threshold: 1 },
  query: { type: "custom", ...query },
  ...more,
});
const measured = (fn: string, groups: string[] = [], column = "took") => ({
  function: fn,
  group_by: groups,
  multi_alert: groups.length > 0,
  having: { column, operator: ">", value: 5 },
});
const metric = { streamType: "metrics", stream: "cpu" };
const read = (s: SavedQuery) => {
  const found = savedStarter(s);
  return found && [found.fill.intent, found.slots];
};
const ERROR = leaf("level", "=", "error");

describe("savedStarter", () => {
  it.each<[string, SavedQuery, unknown]>([
    ["no filter", saved({ conditions: null }), ["countWhere", {}]],
    [
      "one value",
      saved({ conditions: tree(ERROR) }),
      ["countWhere", { field: "level", values: ["error"] }],
    ],
    [
      "several values",
      saved({ conditions: tree(leaf("level", "in", ["error", "fatal"])) }),
      ["countWhere", { field: "level", values: ["error", "fatal"] }],
    ],
    [
      "a count per group",
      saved({ conditions: tree(ERROR), aggregation: measured("count", ["host"], "host") }),
      ["countWhere", { field: "level", values: ["error"], groups: ["host"] }],
    ],
    [
      "a percentile",
      saved({ aggregation: measured("p95") }),
      ["percentile", { agg: "p95", measure: "took", groups: [] }],
    ],
    [
      "a metric's average",
      saved({ aggregation: measured("avg", [], "value") }, metric),
      ["metricAbove", { agg: "avg", groups: [] }],
    ],
    [
      "a counter's rate",
      saved({ type: "promql", promql: "rate(cpu[10m])" }, { ...metric, counter: true }),
      ["metricAbove", { agg: "rate", groups: [] }],
    ],
    [
      "each event",
      saved({ conditions: tree(ERROR) }, { realTime: true }),
      ["anyEvent", { field: "level", values: ["error"] }],
    ],
  ])("%s reads as its starter", (_, query, want) => {
    expect(read(query)).toEqual(want);
  });

  const compare = (slots: IntentSlots) =>
    buildEventFill("compareLastWeek", slots, { stream: "app", id: () => "u" }).values;
  const compared = (slots: IntentSlots, more = {}, rest: Partial<SavedQuery> = {}) => {
    const v = compare(slots);
    return saved(
      {
        type: "sql",
        sql: v["query_condition.sql"] as string,
        vrl_function: v["query_condition.vrl_function"] as string,
        multi_time_range: [{ offSet: "1w" }],
        ...more,
      },
      rest,
    );
  };
  it.each<[IntentSlots]>([
    [{ factor: 2 }],
    [{ field: "level", values: ["it's"], factor: 3 }],
    [{ field: 'a"b', values: ["x, 'y'", "z)"], factor: 2.5 }],
  ])("a comparison with last week reads back %j", (slots) => {
    expect(read(compared(slots))).toEqual(["compareLastWeek", slots]);
  });

  it.each<[string, SavedQuery]>([
    [
      "a rate that needs several series",
      saved(
        { type: "promql", promql: "rate(cpu[10m])" },
        { ...metric, counter: true, trigger: { operator: ">=", threshold: 5 } },
      ),
    ],
    ["an empty builder over stored SQL", saved({ conditions: null, sql: "SELECT 1" })],
    ["two filters", saved({ conditions: tree(ERROR, leaf("host", "=", "a")) })],
    ["a nested group", saved({ conditions: tree(tree(ERROR)) })],
    ["another operator", saved({ conditions: tree(leaf("level", "!=", "error")) })],
    ["an empty value", saved({ conditions: tree(leaf("level", "=", "")) })],
    [
      "a case rule",
      saved({ conditions: tree(leaf("level", "=", "a", { case_insensitive: true })) }),
    ],
    ["an unconverted old filter", saved({ conditions: { or: [ERROR] } })],
    ["an unconverted older filter", saved({ conditions: [ERROR] })],
    ["a filtered percentile", saved({ conditions: tree(ERROR), aggregation: measured("p95") })],
    ["a plain average of a field", saved({ aggregation: measured("avg") })],
    [
      "a limit on how many groups match",
      saved({ aggregation: { ...measured("p95", ["host"]), multi_alert: false } }),
    ],
    ["a function on a builder alert", saved({ vrl_function: ".a = 1" })],
    [
      "a filtered metric",
      saved({ conditions: tree(ERROR), aggregation: measured("avg", [], "value") }, metric),
    ],
    ["a count of samples", saved({}, metric)],
    [
      "a counter's raw average",
      saved({ aggregation: measured("avg", [], "value") }, { ...metric, counter: true }),
    ],
    [
      "PromQL of the user's own",
      saved({ type: "promql", promql: "sum(rate(cpu[10m])) > 1" }, { ...metric, counter: true }),
    ],
    [
      "a rate over another window",
      saved({ type: "promql", promql: "rate(cpu[5m])" }, { ...metric, counter: true }),
    ],
    [
      "a rate of another metric",
      saved({ type: "promql", promql: "rate(mem[10m])" }, { ...metric, counter: true }),
    ],
    [
      "a forecast",
      saved(
        { type: "promql", promql: "rate(cpu[10m])" },
        { ...metric, counter: true, forecast: {} },
      ),
    ],
    ["SQL of the user's own", saved({ type: "sql", sql: "SELECT 1" })],
    [
      "a comparison with another day",
      compared({ factor: 2 }, { multi_time_range: [{ offSet: "1d" }] }),
    ],
    [
      "a comparison with an edited query",
      compared({ factor: 2 }, { sql: 'SELECT count(*) AS events FROM "app" WHERE a = 1' }),
    ],
    [
      "a comparison with its own row limit",
      compared({ factor: 2 }, {}, { trigger: { operator: ">=", threshold: 3 } }),
    ],
  ])("%s has more to say than a sentence, so it is nobody's starter", (_, query) => {
    expect(savedStarter(query)).toBeNull();
  });

  it("every starter saved from its sentence reads back as itself", () => {
    const id = () => "g";
    const events = (["countWhere", "percentile"] as const).map((intent) => {
      const slots =
        intent === "percentile"
          ? { measure: "took", agg: "p99", groups: ["host"] }
          : { field: "level", values: ["a"], groups: ["host"] };
      return [buildEventFill(intent, slots, { stream: "app", id }), {}] as const;
    });
    const metrics = [
      [
        buildMetricFill(
          "metricAbove",
          { metric: "cpu", groups: ["host"], counter: true },
          { periodMinutes: 10 },
        ),
        { ...metric, counter: true },
      ],
      [
        buildMetricFill(
          "metricAbove",
          { metric: "cpu", agg: "max", counter: false },
          { periodMinutes: 10 },
        ),
        metric,
      ],
      [
        buildMetricFill("percentile", { metric: "cpu", bucket: true }, { periodMinutes: 10 }),
        { ...metric, bucket: true },
      ],
    ] as const;
    for (const [fill, more] of [...events, ...metrics]) {
      const query = Object.fromEntries(
        Object.entries(fill.values).map(([path, v]) => [path.replace("query_condition.", ""), v]),
      );
      const found = savedStarter(saved(query, { ...more, aggregated: fill.aggregation }));
      expect(found?.fill.intent).toBe(fill.intent);
    }
  });
});

describe("holdsFill", () => {
  const { fill } = savedStarter(saved({ conditions: tree(ERROR) }))!;
  const holds = (query: SavedQuery["query"], aggregated = false) =>
    holdsFill(fill, { query: { type: "custom", ...query }, aggregated });

  it("stays true while the form holds what the sentence shows, and false once anything else is in it", () => {
    expect(holds({ conditions: tree(ERROR) })).toBe(true);
    expect(holds({ conditions: tree(ERROR, leaf("host", "=", "a")) })).toBe(false);
    expect(holds({ conditions: tree(leaf("level", "=", "warn")) })).toBe(false);
    expect(holds({ conditions: tree(ERROR), type: "sql" })).toBe(false);
    expect(holds({ conditions: tree(ERROR), aggregation: measured("avg") }, true)).toBe(false);
  });

  it("a comparison keeps its sentence when only its factor changes", () => {
    const v = buildEventFill("compareLastWeek", {}, { stream: "app", id: () => "u" });
    const query = {
      type: "sql",
      sql: v.values["query_condition.sql"] as string,
      multi_time_range: [{ offSet: "1w" }],
    };
    const with_ = (vrl_function: string) =>
      holdsFill(v, { query: { ...query, vrl_function }, aggregated: false });
    expect(with_(compareFunction(5))).toBe(true);
    expect(with_(".")).toBe(false);
  });
});
