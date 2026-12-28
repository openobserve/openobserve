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

import { describe, it, expect } from "vitest";
import {
  costColumns,
  costCoverageSql,
  costKpiSql,
  expensiveTracesSql,
  toCostCoverage,
  toCostKpis,
  toExpensiveTraces,
  toUnpricedModels,
  unpricedModelsSql,
  unpricedSpanDrillSql,
  unpricedSpanSql,
  type CostColumns,
} from "./llmInsightsCostTab";
import {
  CALLS_PER_TRACE_PANEL,
  cachePanel,
  COST_BUCKETS,
  COST_PER_TRACE_PANEL,
} from "./config/llmInsightsCostPanels";
import { traceUsageSum } from "./llmAttribution";
import { renderPanelSql } from "./config/llmInsightsPanels";

const REQUIRED = [
  "trace_id",
  "gen_ai_operation_name",
  "gen_ai_response_model",
  "gen_ai_usage_input_tokens",
  "gen_ai_usage_output_tokens",
  "gen_ai_usage_total_tokens",
  "gen_ai_usage_cost",
];
const OPTIONAL = [
  "gen_ai_usage_cost_status",
  "gen_ai_usage_cache_read_input_tokens",
  "gen_ai_usage_cache_creation_input_tokens",
  "gen_ai_usage_reasoning_output_tokens",
  "gen_ai_usage_cost_cache_read_savings",
  "gen_ai_usage_cost_net_cache_impact",
  "gen_ai_agent_name",
];

const MINIMAL = costColumns(new Set(REQUIRED))!;
const ALL = costColumns(new Set([...REQUIRED, ...OPTIONAL]))!;

/** Every statement the tab can send for these columns. */
const statements = (cc: CostColumns, scope = "") => [
  costCoverageSql("s", scope, cc),
  costKpiSql("s", scope, cc),
  expensiveTracesSql("s", scope, cc),
  unpricedModelsSql("s", scope, cc),
  unpricedSpanDrillSql("m", cc),
  COST_PER_TRACE_PANEL.query.sql,
  CALLS_PER_TRACE_PANEL.query.sql,
  ...(cachePanel(cc) ? [cachePanel(cc)!.query.sql] : []),
];

describe("costColumns", () => {
  it("is null when a required column is missing, so the tab reads as not instrumented", () => {
    for (const col of REQUIRED) {
      expect(costColumns(new Set(REQUIRED.filter((c) => c !== col)))).toBeNull();
    }
  });

  it("flags each optional column the stream has", () => {
    expect(Object.values(MINIMAL).every((v) => v === false)).toBe(true);
    expect(Object.values(ALL).every((v) => v === true)).toBe(true);
  });
});

describe("column gating", () => {
  it("never names an optional column the stream lacks", () => {
    for (const sql of statements(MINIMAL, "gen_ai_agent_id = 'a'")) {
      for (const col of OPTIONAL) expect(sql).not.toContain(col);
    }
  });

  it("reads each optional column once the stream has it", () => {
    const all = statements(ALL).join("\n");
    for (const col of OPTIONAL) expect(all).toContain(col);
  });

  it("drops the cache chart without the cache-read column, and the creation series without its column", () => {
    expect(cachePanel(MINIMAL)).toBeNull();
    const readOnly = cachePanel({ ...MINIMAL, cacheRead: true })!;
    expect(readOnly.query.measures!.map((m) => m.field)).toEqual(["cache_read", "uncached"]);
    expect(readOnly.query.sql).not.toContain("gen_ai_usage_cache_creation_input_tokens");
    expect(cachePanel(ALL)!.query.measures!.map((m) => m.field)).toEqual([
      "cache_read",
      "cache_creation",
      "uncached",
    ]);
  });
});

describe("SQL", () => {
  it("splices the scope into every tab query", () => {
    for (const sql of statements(ALL, "gen_ai_agent_id = 'a'").slice(0, 4)) {
      expect(sql).toContain("gen_ai_agent_id = 'a'");
    }
  });

  it("charts take the scope through their {{scope}} marker", () => {
    const sql = renderPanelSql(COST_PER_TRACE_PANEL.query.sql, {
      stream: "s",
      startTime: 1,
      endTime: 2,
      interval: "",
      agentFilter: "gen_ai_agent_id = 'a'",
    });
    expect(sql).toContain("AND (gen_ai_agent_id = 'a') GROUP BY trace_id");
    expect(sql).not.toContain("{{");
  });

  it("counts a trace's cost and tokens with the page's per-trace rule", () => {
    expect(costKpiSql("s", "", ALL)).toContain(`${traceUsageSum("gen_ai_usage_cost")} AS cost`);
    expect(expensiveTracesSql("s", "", ALL)).toContain(
      `${traceUsageSum("gen_ai_usage_total_tokens")} AS tokens`,
    );
  });

  it("ranks the priced traces by cost and fetches one extra row", () => {
    const sql = expensiveTracesSql("s", "", ALL);
    expect(sql).toMatch(/WHERE cost > 0 ORDER BY cost DESC, trace_id LIMIT 21$/);
  });

  it("marks unpriced spans by ingest's status when recorded, else by tokens without cost", () => {
    expect(unpricedSpanSql(ALL)).toBe("COALESCE(gen_ai_usage_cost_status, '') = 'unpriced'");
    expect(unpricedSpanSql(MINIMAL)).toBe(
      "(COALESCE(gen_ai_usage_total_tokens, 0) > 0 AND COALESCE(gen_ai_usage_cost, 0) = 0)",
    );
  });

  it("drills into exactly the spans an unpriced row counted", () => {
    const sql = unpricedSpanDrillSql("o'model", ALL);
    expect(sql).toContain(unpricedSpanSql(ALL));
    expect(sql).toContain("gen_ai_response_model = 'o''model'");
    expect(unpricedModelsSql("s", "", ALL)).toContain(unpricedSpanSql(ALL));
  });

  it("buckets cost per trace in ascending order, so the chart lists them cheapest first", () => {
    const sql = COST_PER_TRACE_PANEL.query.sql;
    const positions = COST_BUCKETS.map((b) => sql.indexOf(`'${b.label}'`));
    expect(positions.every((p) => p > 0)).toBe(true);
    expect(sql).toContain("ORDER BY bucket_order");
    expect(sql).toContain("WHEN cost < 0.01 THEN 0");
    expect(sql).toContain("ELSE 6 END AS bucket_order");
  });
});

describe("toCostKpis", () => {
  const hit = {
    priced_traces: 3,
    cost_p50: 0.02,
    cost_p95: 0.4,
    token_traces: 4,
    tokens_p50: 1200,
    tokens_p95: 9000,
    input_tokens: 1000,
    output_tokens: 200,
    cache_read: 400,
    cache_read_spans: 5,
    reasoning: 0,
    reasoning_spans: 2,
    cache_savings: 1.5,
    cache_savings_spans: 5,
    net_cache_impact: -1.2,
    net_cache_impact_spans: 5,
  };

  it("reads each reported figure", () => {
    expect(toCostKpis(hit, ALL)).toEqual({
      costP50: 0.02,
      costP95: 0.4,
      tokensP50: 1200,
      tokensP95: 9000,
      cacheShare: 0.4,
      cacheSavings: 1.5,
      reasoningShare: 0,
      netCacheImpact: -1.2,
    });
  });

  it("shows — for a column the stream lacks, even if the row carries a value", () => {
    const k = toCostKpis(hit, MINIMAL);
    expect(k.cacheShare).toBeNull();
    expect(k.cacheSavings).toBeNull();
    expect(k.reasoningShare).toBeNull();
    expect(k.netCacheImpact).toBeNull();
  });

  it("shows — when no span reported the column, and 0 when spans reported 0", () => {
    const none = toCostKpis({ ...hit, cache_read: 0, cache_read_spans: 0 }, ALL);
    expect(none.cacheShare).toBeNull();
    expect(toCostKpis(hit, ALL).reasoningShare).toBe(0);
  });

  it("shows — for cost percentiles when no trace is priced, and for shares over no tokens", () => {
    const k = toCostKpis(
      { ...hit, priced_traces: 0, token_traces: 0, input_tokens: 0, output_tokens: 0 },
      ALL,
    );
    expect(k.costP50).toBeNull();
    expect(k.costP95).toBeNull();
    expect(k.tokensP50).toBeNull();
    expect(k.cacheShare).toBeNull();
    expect(k.reasoningShare).toBeNull();
  });

  it("reads an empty result as nothing reported", () => {
    expect(Object.values(toCostKpis(undefined, ALL)).every((v) => v === null)).toBe(true);
  });
});

describe("row mapping", () => {
  it("maps the coverage row, with absent counts as 0", () => {
    expect(
      toCostCoverage({ traces: 5, token_calls: "10", priced_calls: 9, unpriced_models: 1 }),
    ).toEqual({ traces: 5, tokenCalls: 10, pricedCalls: 9, unpricedModels: 1 });
    expect(toCostCoverage(undefined).traces).toBe(0);
  });

  it("maps expensive traces", () => {
    expect(
      toExpensiveTraces([
        {
          trace_id: "abc",
          cost: 1.25,
          tokens: 5000,
          unpriced: 0,
          calls: 4,
          models: 2,
          model: "gpt-4.1",
          agent: null,
          started: 1700,
          duration_us: 2_000_000,
        },
      ]),
    ).toEqual([
      {
        traceId: "abc",
        cost: 1.25,
        tokens: 5000,
        unpriced: 0,
        calls: 4,
        models: 2,
        model: "gpt-4.1",
        agent: "",
        started: 1700,
        durationUs: 2_000_000,
      },
    ]);
  });

  it("maps unpriced models", () => {
    expect(
      toUnpricedModels([{ model: "m", calls: 3, tokens: 90, first_seen: 1, last_seen: 2 }]),
    ).toEqual([{ model: "m", calls: 3, tokens: 90, firstSeen: 1, lastSeen: 2 }]);
  });
});
