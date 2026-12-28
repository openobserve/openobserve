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
import { MODEL_CALL_SPANS, TAB_ROWS } from "../llmInsightsTabs";
import {
  errorLabelSpanSql,
  failureSql,
  formatMicros,
  formatPercent,
  LATENCY_PERCENTILES,
  missingAttributes,
  modelErrorSpanSql,
  modelErrorsSql,
  modelRouteSpanSql,
  modelRoutingSql,
  modelRowSpanSql,
  MODELS_LATENCY_PANELS,
  MODELS_REQUESTS_PANEL,
  MODELS_REQUIRED,
  modelsCoverageSql,
  modelsTtftPanel,
  modelTableSql,
  toModelErrorRows,
  toModelRouteRows,
  toModelRows,
  toModelsCoverage,
} from "./llmInsightsModelsPanels";

const REQUIRED = MODELS_REQUIRED.map(([column]) => column);
const OPTIONAL = [
  "gen_ai_provider_name",
  "gen_ai_response_time_to_first_chunk",
  "gen_ai_usage_cache_read_input_tokens",
  "gen_ai_request_model",
  "gen_ai_usage_cost_status",
  "error_type",
  "status_message",
];
const MIN = new Set(REQUIRED);
const ALL = new Set([...REQUIRED, ...OPTIONAL]);

// Every statement and predicate the tab can send for these columns.
const statements = (cols: Set<string>) => [
  modelsCoverageSql("s", "", cols),
  modelTableSql("s", "", cols),
  modelErrorsSql("s", "", cols),
  modelRoutingSql("s", "", cols) ?? "",
  modelRowSpanSql({ model: "m", provider: "p" }, cols),
  modelErrorSpanSql(
    { key: "", model: "m", label: "x", byType: false, errors: 1, traces: 1, lastSeen: 0 },
    cols,
  ),
  MODELS_REQUESTS_PANEL.query.sql,
  ...LATENCY_PERCENTILES.map((p) => MODELS_LATENCY_PANELS[p].query.sql),
  modelsTtftPanel(cols)?.query.sql ?? "",
];

describe("column gating", () => {
  it("never names an optional column the stream lacks", () => {
    for (const sql of statements(MIN)) {
      for (const col of OPTIONAL) expect(sql).not.toContain(col);
    }
  });

  it("reads each optional column once the stream has it", () => {
    const all = statements(ALL).join("\n");
    for (const col of OPTIONAL) expect(all).toContain(col);
  });

  it("hides routing and the TTFT trend without their columns", () => {
    expect(modelRoutingSql("s", "", MIN)).toBeNull();
    expect(modelsTtftPanel(MIN)).toBeNull();
    expect(modelsTtftPanel(ALL)?.id).toBe("models-ttft-p95");
  });

  it("names the missing required attributes", () => {
    expect(missingAttributes(MODELS_REQUIRED, ALL)).toEqual([]);
    const cols = new Set(REQUIRED.filter((c) => c !== "gen_ai_response_model"));
    expect(missingAttributes(MODELS_REQUIRED, cols)).toEqual(["gen_ai.response.model"]);
  });
});

describe("queries", () => {
  it("ranks with one extra row, ordered by an output alias, scoped", () => {
    const sql = modelTableSql("s", "agent = 'a'", ALL);
    expect(sql).toMatch(new RegExp(`LIMIT ${TAB_ROWS + 1}$`));
    expect(sql).toContain("ORDER BY requests DESC");
    expect(sql).toContain(`WHERE ${MODEL_CALL_SPANS} AND (agent = 'a')`);
  });

  it("counts cost and tokens on LLM-call spans only", () => {
    const sql = modelTableSql("s", "", MIN);
    expect(sql).toMatch(
      /SUM\(CASE WHEN \(gen_ai_operation_name IS NULL OR .*gen_ai_usage_cost ELSE 0 END\) AS cost/,
    );
  });

  it("groups failures by error.type, else the status message", () => {
    expect(modelErrorsSql("s", "", ALL)).toContain(
      "CASE WHEN (error_type IS NOT NULL AND error_type != '') THEN error_type ELSE COALESCE(status_message, '') END AS label",
    );
    expect(modelErrorsSql("s", "", new Set([...REQUIRED, "status_message"]))).toContain(
      "COALESCE(status_message, '') AS label, 0 AS by_type",
    );
  });

  // DataFusion reads `GROUP BY 0` as a column position, which fails the whole query.
  it("never groups by a constant a missing column leaves", () => {
    const sql = modelErrorsSql("s", "", MIN);
    expect(sql).toContain("GROUP BY gen_ai_response_model ORDER BY");
    expect(modelTableSql("s", "", MIN)).toContain("GROUP BY gen_ai_response_model ORDER BY");
  });

  it("shares routing across every request for the requested model, then keeps the differing pairs", () => {
    const sql = modelRoutingSql("s", "", ALL)!;
    expect(sql).toContain("SUM(COUNT(*)) OVER (PARTITION BY gen_ai_request_model)");
    expect(sql).toContain("WHERE requested != answered");
  });

  it("keeps a distinct panel id per latency percentile", () => {
    const ids = LATENCY_PERCENTILES.map((p) => MODELS_LATENCY_PANELS[p].id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(MODELS_LATENCY_PANELS.p99.query.sql).toContain("approx_percentile_cont(duration, 0.99)");
  });
});

describe("rows and the — rule", () => {
  const hit = {
    model: "gpt-4.1",
    provider: "openai",
    requests: 200,
    errors: 5,
    p50: 1_000_000,
    p95: 3_000_000,
    ttft_p95: 400_000,
    ttft_spans: 10,
    input_tokens: 1000,
    output_tokens: 300,
    cache_read: 250,
    cache_spans: 4,
    tokens: 1300,
    cost: 2,
    unpriced: 0,
    last_seen: 1_700_000_000_000_000,
  };

  it("maps a reported row", () => {
    const [row] = toModelRows([hit], ALL);
    expect(row).toMatchObject({
      key: "gpt-4.1|openai",
      errorRate: 2.5,
      ttftP95: 400_000,
      cacheShare: 25,
      costPerRequest: 0.01,
    });
  });

  it("reads — for a metric whose column is absent, never 0", () => {
    const [row] = toModelRows([hit], MIN);
    expect(row.ttftP95).toBeUndefined();
    expect(row.cacheShare).toBeUndefined();
    expect(formatMicros(row.ttftP95)).toBe("—");
    expect(formatPercent(row.cacheShare)).toBe("—");
  });

  it("reads — when no span in the row reports it", () => {
    const [row] = toModelRows([{ ...hit, ttft_p95: null, ttft_spans: 0, cache_spans: 0 }], ALL);
    expect(row.ttftP95).toBeUndefined();
    expect(row.cacheShare).toBeUndefined();
  });

  it("keeps a reported 0 as 0", () => {
    const [row] = toModelRows([{ ...hit, cache_read: 0, errors: 0 }], ALL);
    expect(formatPercent(row.cacheShare)).toBe("0%");
    expect(formatPercent(row.errorRate)).toBe("0%");
  });

  it("has no cost per request when nothing is priced", () => {
    const [row] = toModelRows([{ ...hit, cost: 0, unpriced: 1300 }], ALL);
    expect(row.costPerRequest).toBeUndefined();
  });

  it("maps error and routing rows", () => {
    const [err] = toModelErrorRows([
      { model: "m", label: "rate_limit", by_type: 1, errors: 3, traces: 2, last_seen: 5 },
    ]);
    expect(err).toMatchObject({ label: "rate_limit", byType: true, errors: 3 });
    const [route] = toModelRouteRows([
      { requested: "gpt-4.1", answered: "gpt-4o-mini", requests: 37, requested_total: 1000 },
    ]);
    expect(route.share).toBeCloseTo(3.7);
  });

  it("reads coverage shares only from present columns", () => {
    expect(toModelsCoverage({ spans: 10, models: 2, ttft_spans: 7 }, MIN)).toEqual({
      spans: 10,
      models: 2,
      providers: undefined,
      ttftShare: undefined,
    });
    expect(toModelsCoverage({ spans: 10, models: 2, providers: 1, ttft_spans: 7 }, ALL)).toEqual({
      spans: 10,
      models: 2,
      providers: 1,
      ttftShare: 70,
    });
  });
});

describe("row drills select exactly the counted spans", () => {
  it("a model row: its model-call spans, with the provider when reported", () => {
    expect(modelRowSpanSql({ model: "o'brien", provider: "" }, ALL)).toBe(
      `${MODEL_CALL_SPANS} AND gen_ai_response_model = 'o''brien' AND COALESCE(gen_ai_provider_name, '') = ''`,
    );
    expect(modelRowSpanSql({ model: "m", provider: "" }, MIN)).toBe(
      `${MODEL_CALL_SPANS} AND gen_ai_response_model = 'm'`,
    );
  });

  it("an error row: the failures with its type, or untyped ones with its message", () => {
    const row = { key: "", model: "m", errors: 1, traces: 1, lastSeen: 0 };
    expect(modelErrorSpanSql({ ...row, label: "timeout", byType: true }, ALL)).toBe(
      `${MODEL_CALL_SPANS} AND gen_ai_response_model = 'm' AND ${failureSql(ALL)} AND error_type = 'timeout'`,
    );
    expect(errorLabelSpanSql(ALL, "boom", false)).toBe(
      "NOT (error_type IS NOT NULL AND error_type != '') AND COALESCE(status_message, '') = 'boom'",
    );
    // Without a message column every untyped failure groups under "".
    expect(errorLabelSpanSql(MIN, "", false)).toBe("true");
  });

  it("a routing row: that request-response pair", () => {
    expect(modelRouteSpanSql({ requested: "a", answered: "b" })).toBe(
      `${MODEL_CALL_SPANS} AND gen_ai_request_model = 'a' AND gen_ai_response_model = 'b'`,
    );
  });
});
