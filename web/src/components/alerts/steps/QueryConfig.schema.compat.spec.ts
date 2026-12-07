// Copyright 2026 OpenObserve Inc.
//
// Alerts saved by main's form must still pass this schema unless the server rejects them.

import { describe, it, expect } from "vitest";
import i18n from "@/locales";
import { makeQueryConfigSchema, type QueryConfigMeta } from "./QueryConfig.schema";

const t = (key: string, named?: Record<string, unknown>): string =>
  (i18n.global.t as any)(key, named);
const schema = makeQueryConfigSchema(t);

const meta = (over: Partial<QueryConfigMeta> = {}): QueryConfigMeta => ({
  tab: "custom",
  isRealTime: "false",
  isEventBased: true,
  selectedFunction: "total_events",
  frequencyMode: "minutes",
  hasConditions: false,
  hasGroupBy: false,
  aggregationEnabled: false,
  minAutoRefreshInterval: 0,
  ...over,
});

const parse = (over: Record<string, any> = {}) =>
  schema.safeParse({
    trigger_condition: { operator: ">=", threshold: 3, frequency: 10, ...over.trigger_condition },
    query_condition: {
      conditions: { filterType: "group", logicalOperator: "AND", conditions: [] },
      aggregation: null,
      promql_condition: null,
      sql: "SELECT 1",
      promql: "up",
      ...over.query_condition,
    },
    stream_type: over.stream_type ?? "logs",
    logGroupBy: [],
    _ui: { checkEvery: 10, ...over._ui },
    _meta: meta(over._meta),
  });

describe("QueryConfig.schema — alerts saved by main", () => {
  it.each([
    ["minutes", 600_000],
    ["hours", 10_000],
  ])("saves a Check every above one year (%s, %s)", (frequencyMode, checkEvery) => {
    // The server only range-checks a schedule that changed, so an older alert above a year still saves.
    const r = parse({ _ui: { checkEvery }, _meta: { frequencyMode } });
    expect(r.success).toBe(true);
  });

  it("saves a PromQL query whose by() label the metric lacks", () => {
    const r = parse({
      stream_type: "metrics",
      query_condition: {
        promql: "avg by (instance) (rate(node_cpu_seconds_total[5m]))",
        promql_condition: { column: "value", operator: ">", value: 0.85 },
      },
      _meta: {
        tab: "promql",
        isEventBased: false,
        // An older component may still pass a label verdict; the schema must not turn it into a block.
        ...({ promqlLabelIssue: "instance isn't a label of node_cpu_seconds_total." } as object),
      },
    });
    expect(r.success).toBe(true);
  });

  it("saves a six-field cron", () => {
    const r = parse({
      trigger_condition: { frequency_type: "cron", cron: "0 */10 * * * *", timezone: "UTC" },
      _meta: { frequencyMode: "cron" },
    });
    expect(r.success).toBe(true);
  });
});
