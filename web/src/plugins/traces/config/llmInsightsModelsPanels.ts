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

// The Models tab: one row per response model and provider, over model-call spans. Optional columns are only referenced when the stream has them.

import { quoteStream } from "@/composables/firstEvent/confirmQuery";
import { sqlLiteral } from "@/utils/query/sqlFilterBuilder";
import { usageColumns, usageFailureSql } from "../llmSkillMcpUsage";
import { unpricedTokensSum } from "../llmAttribution";
import { costKind } from "../llmDataTrust.utils";
import { splitDuration } from "../llmInsightsDashboard.utils";
import {
  andScope,
  isSet,
  limitRanked,
  MODEL_CALL_SPANS,
  type StreamColumns,
} from "../llmInsightsTabs";
import {
  compactSql,
  llmCallUsageSum,
  MODEL_SERIES_SQL,
  type LLMPanelDef,
} from "./llmInsightsPanels";

const PROVIDER = "gen_ai_provider_name";
const TTFT = "gen_ai_response_time_to_first_chunk";
const CACHE_READ = "gen_ai_usage_cache_read_input_tokens";
const REQUEST_MODEL = "gen_ai_request_model";
const COST_STATUS = "gen_ai_usage_cost_status";

/** Columns a tab cannot run without, with the attribute each is flattened from. */
export type RequiredColumns = ReadonlyArray<readonly [column: string, attribute: string]>;

/** Every model-level query reads these; any missing means the stream is not instrumented. */
export const MODELS_REQUIRED: RequiredColumns = [
  ["gen_ai_operation_name", "gen_ai.operation.name"],
  ["gen_ai_response_model", "gen_ai.response.model"],
  ["gen_ai_usage_input_tokens", "gen_ai.usage.input_tokens"],
  ["gen_ai_usage_output_tokens", "gen_ai.usage.output_tokens"],
  ["gen_ai_usage_total_tokens", "gen_ai.usage.total_tokens"],
  ["gen_ai_usage_cost", "gen_ai.usage.cost"],
  ["span_status", "span_status"],
  ["duration", "duration"],
  ["trace_id", "trace_id"],
];

/** The attributes of the required columns the stream lacks; empty when the tab can run. */
export const missingAttributes = (required: RequiredColumns, cols: StreamColumns): string[] =>
  required.filter(([column]) => !cols.has(column)).map(([, attribute]) => attribute);

/** A span the failure rule of the Skills & MCP card counts: errored status, or a reported `error.type`. */
export const failureSql = (cols: StreamColumns) =>
  usageFailureSql(usageColumns(Array.from(cols, (name) => ({ name }))));

/** What a failure groups under: its `error.type`, else its status message, else "". */
export function errorLabelSql(cols: StreamColumns): { label: string; byType: string } {
  const message = cols.has("status_message") ? "COALESCE(status_message, '')" : "''";
  if (!cols.has("error_type")) return { label: message, byType: "0" };
  const typed = isSet("error_type");
  return {
    label: `CASE WHEN ${typed} THEN error_type ELSE ${message} END`,
    byType: `CASE WHEN ${typed} THEN 1 ELSE 0 END`,
  };
}

/** The failures a row counted: those with its `error.type`, or untyped ones with its message. */
export function errorLabelSpanSql(cols: StreamColumns, label: string, byType: boolean): string {
  if (byType) return `error_type = ${sqlLiteral(label)}`;
  const message = cols.has("status_message")
    ? `COALESCE(status_message, '') = ${sqlLiteral(label)}`
    : label
      ? "false"
      : "true";
  return cols.has("error_type") ? `NOT ${isSet("error_type")} AND ${message}` : message;
}

/** GROUP BY keys without the constants a missing column turns into: a number there is a column position. */
export const groupBy = (...keys: string[]) =>
  keys.filter((key) => !/^('[^']*'|\d+)$/.test(key)).join(", ");

const num = (v: unknown) => Number(v) || 0;

/** Table cells: an unreported value reads "—", never 0. */
export const NO_VALUE = "—";

export function formatMicros(us: number | undefined): string {
  if (us === undefined) return NO_VALUE;
  const { value, unit } = splitDuration(us);
  return `${value} ${unit}`;
}

/** Below 10% keeps a decimal so a small rate never rounds to 0%. */
export function formatPercent(pct: number | undefined): string {
  if (pct === undefined) return NO_VALUE;
  return `${pct > 0 && pct < 10 ? pct.toFixed(1) : Math.round(pct)}%`;
}

// ---- Coverage -----------------------------------------------------------------

export function modelsCoverageSql(stream: string, scope: string, cols: StreamColumns): string {
  const parts = [
    "COUNT(*) AS spans",
    "approx_distinct(gen_ai_response_model) AS models",
    ...(cols.has(PROVIDER)
      ? [`approx_distinct(CASE WHEN ${isSet(PROVIDER)} THEN ${PROVIDER} END) AS providers`]
      : []),
    ...(cols.has(TTFT) ? [`COUNT(${TTFT}) AS ttft_spans`] : []),
  ];
  return compactSql(
    `SELECT ${parts.join(", ")} FROM ${quoteStream(stream)} WHERE ${MODEL_CALL_SPANS}${andScope(scope)}`,
  );
}

export interface ModelsCoverage {
  spans: number;
  models: number;
  /** Undefined without a provider column. */
  providers?: number;
  /** Share (0-100) of model calls reporting time to first token; undefined without the column. */
  ttftShare?: number;
}

export function toModelsCoverage(
  hit: Record<string, unknown> | undefined,
  cols: StreamColumns,
): ModelsCoverage {
  const spans = num(hit?.spans);
  return {
    spans,
    models: num(hit?.models),
    providers: cols.has(PROVIDER) ? num(hit?.providers) : undefined,
    ttftShare: cols.has(TTFT) && spans > 0 ? (100 * num(hit?.ttft_spans)) / spans : undefined,
  };
}

// ---- Model table ----------------------------------------------------------------

const providerSql = (cols: StreamColumns) =>
  cols.has(PROVIDER) ? `COALESCE(${PROVIDER}, '')` : "''";

export function modelTableSql(stream: string, scope: string, cols: StreamColumns): string {
  const provider = providerSql(cols);
  const parts = [
    "gen_ai_response_model AS model",
    `${provider} AS provider`,
    "COUNT(*) AS requests",
    `SUM(CASE WHEN ${failureSql(cols)} THEN 1 ELSE 0 END) AS errors`,
    "approx_percentile_cont(duration, 0.5) AS p50",
    "approx_percentile_cont(duration, 0.95) AS p95",
    // Seconds per the semantic convention; µs like duration.
    ...(cols.has(TTFT)
      ? [
          `approx_percentile_cont(${TTFT}, 0.95) * 1000000.0 AS ttft_p95`,
          `COUNT(${TTFT}) AS ttft_spans`,
        ]
      : []),
    `${llmCallUsageSum("gen_ai_usage_input_tokens")} AS input_tokens`,
    `${llmCallUsageSum("gen_ai_usage_output_tokens")} AS output_tokens`,
    ...(cols.has(CACHE_READ)
      ? [`${llmCallUsageSum(CACHE_READ)} AS cache_read`, `COUNT(${CACHE_READ}) AS cache_spans`]
      : []),
    `${llmCallUsageSum("gen_ai_usage_total_tokens")} AS tokens`,
    `${llmCallUsageSum("gen_ai_usage_cost")} AS cost`,
    `${unpricedTokensSum(cols.has(COST_STATUS))} AS unpriced`,
    "MAX(_timestamp) AS last_seen",
  ];
  return limitRanked(
    compactSql(
      `SELECT ${parts.join(", ")} FROM ${quoteStream(stream)} ` +
        `WHERE ${MODEL_CALL_SPANS}${andScope(scope)} ` +
        `GROUP BY ${groupBy("gen_ai_response_model", provider)} ` +
        `ORDER BY requests DESC, model, provider`,
    ),
  );
}

export interface ModelRow {
  key: string;
  model: string;
  provider: string;
  requests: number;
  /** 0-100. */
  errorRate: number;
  /** µs. */
  p50: number;
  p95: number;
  /** µs; undefined when no span in the row reports it. */
  ttftP95?: number;
  inputTokens: number;
  outputTokens: number;
  /** Cache-read share of input, 0-100; undefined when not reported. */
  cacheShare?: number;
  cost: number;
  tokens: number;
  unpriced: number;
  /** Undefined when the cost is unknown. */
  costPerRequest?: number;
  lastSeen: number;
}

export function toModelRows(hits: Array<Record<string, unknown>>, cols: StreamColumns): ModelRow[] {
  return hits.map((h) => {
    const model = String(h.model ?? "");
    const provider = String(h.provider ?? "");
    const requests = num(h.requests);
    const input = num(h.input_tokens);
    const cost = num(h.cost);
    const tokens = num(h.tokens);
    const unpriced = num(h.unpriced);
    const ttftReported = cols.has(TTFT) && num(h.ttft_spans) > 0;
    const cacheReported = cols.has(CACHE_READ) && num(h.cache_spans) > 0 && input > 0;
    const costKnown =
      requests > 0 && costKind(cost, tokens, unpriced) !== "unknown" && (cost > 0 || tokens > 0);
    return {
      key: `${model}|${provider}`,
      model,
      provider,
      requests,
      errorRate: requests ? (100 * num(h.errors)) / requests : 0,
      p50: num(h.p50),
      p95: num(h.p95),
      ttftP95: ttftReported ? num(h.ttft_p95) : undefined,
      inputTokens: input,
      outputTokens: num(h.output_tokens),
      cacheShare: cacheReported ? (100 * num(h.cache_read)) / input : undefined,
      cost,
      tokens,
      unpriced,
      costPerRequest: costKnown ? cost / requests : undefined,
      lastSeen: num(h.last_seen),
    };
  });
}

/** The model-call spans a row counted. */
export const modelRowSpanSql = (row: Pick<ModelRow, "model" | "provider">, cols: StreamColumns) =>
  `${MODEL_CALL_SPANS} AND gen_ai_response_model = ${sqlLiteral(row.model)}` +
  (cols.has(PROVIDER) ? ` AND ${providerSql(cols)} = ${sqlLiteral(row.provider)}` : "");

// ---- Errors by model and error.type -------------------------------------------

export function modelErrorsSql(stream: string, scope: string, cols: StreamColumns): string {
  const { label, byType } = errorLabelSql(cols);
  return limitRanked(
    compactSql(
      `SELECT gen_ai_response_model AS model, ${label} AS label, ${byType} AS by_type, ` +
        `COUNT(*) AS errors, approx_distinct(trace_id) AS traces, MAX(_timestamp) AS last_seen ` +
        `FROM ${quoteStream(stream)} WHERE ${MODEL_CALL_SPANS} AND ${failureSql(cols)}${andScope(scope)} ` +
        `GROUP BY ${groupBy("gen_ai_response_model", label, byType)} ` +
        `ORDER BY errors DESC, last_seen DESC, model, label`,
    ),
  );
}

export interface ModelErrorRow {
  key: string;
  model: string;
  /** `error.type`, or the status message when `byType` is false; "" when neither is reported. */
  label: string;
  byType: boolean;
  errors: number;
  traces: number;
  lastSeen: number;
}

export const toModelErrorRows = (hits: Array<Record<string, unknown>>): ModelErrorRow[] =>
  hits.map((h) => {
    const model = String(h.model ?? "");
    const label = String(h.label ?? "");
    const byType = num(h.by_type) === 1;
    return {
      key: `${model}|${byType ? 1 : 0}|${label}`,
      model,
      label,
      byType,
      errors: num(h.errors),
      traces: num(h.traces),
      lastSeen: num(h.last_seen),
    };
  });

export const modelErrorSpanSql = (row: ModelErrorRow, cols: StreamColumns) =>
  `${MODEL_CALL_SPANS} AND gen_ai_response_model = ${sqlLiteral(row.model)} AND ${failureSql(cols)} AND ` +
  errorLabelSpanSql(cols, row.label, row.byType);

// ---- Model routing ----------------------------------------------------------------

/** Null without a request model column: routing cannot be told. */
export function modelRoutingSql(stream: string, scope: string, cols: StreamColumns): string | null {
  if (!cols.has(REQUEST_MODEL)) return null;
  // The share is of every request for the requested model, so the window runs before the filter.
  const pairs =
    `SELECT ${REQUEST_MODEL} AS requested, gen_ai_response_model AS answered, COUNT(*) AS requests, ` +
    `SUM(COUNT(*)) OVER (PARTITION BY ${REQUEST_MODEL}) AS requested_total, MAX(_timestamp) AS last_seen ` +
    `FROM ${quoteStream(stream)} WHERE ${MODEL_CALL_SPANS} AND ${isSet(REQUEST_MODEL)}${andScope(scope)} ` +
    `GROUP BY ${REQUEST_MODEL}, gen_ai_response_model`;
  return limitRanked(
    compactSql(
      `SELECT requested, answered, requests, requested_total, last_seen FROM (${pairs}) ` +
        `WHERE requested != answered ORDER BY requests DESC, requested, answered`,
    ),
  );
}

export interface ModelRouteRow {
  key: string;
  requested: string;
  answered: string;
  requests: number;
  /** Share (0-100) of the requested model's requests. */
  share: number;
  lastSeen: number;
}

export const toModelRouteRows = (hits: Array<Record<string, unknown>>): ModelRouteRow[] =>
  hits.map((h) => {
    const requested = String(h.requested ?? "");
    const answered = String(h.answered ?? "");
    const requests = num(h.requests);
    const total = num(h.requested_total);
    return {
      key: `${requested}|${answered}`,
      requested,
      answered,
      requests,
      share: total ? (100 * requests) / total : 0,
      lastSeen: num(h.last_seen),
    };
  });

export const modelRouteSpanSql = (row: Pick<ModelRouteRow, "requested" | "answered">) =>
  `${MODEL_CALL_SPANS} AND ${REQUEST_MODEL} = ${sqlLiteral(row.requested)} AND ` +
  `gen_ai_response_model = ${sqlLiteral(row.answered)}`;

// ---- Charts -----------------------------------------------------------------------

export const LATENCY_PERCENTILES = ["p50", "p95", "p99"] as const;
export type LatencyPercentile = (typeof LATENCY_PERCENTILES)[number];
const QUANTILE: Record<LatencyPercentile, number> = { p50: 0.5, p95: 0.95, p99: 0.99 };

export const MODELS_REQUESTS_PANEL: LLMPanelDef = {
  id: "models-requests",
  titleKey: "llmInsightsTabs.models.panels.requests",
  type: "stacked-bar",
  layout: { colSpan: 1 },
  drill: { seriesSql: MODEL_SERIES_SQL },
  query: {
    sql: `
      SELECT histogram(_timestamp, '{{interval}}') as ts, gen_ai_response_model as model, COUNT(*) as requests
      FROM {{stream}}
      WHERE ${MODEL_CALL_SPANS}{{scope}}
      GROUP BY ts, gen_ai_response_model
      ORDER BY ts
    `,
    timeField: "ts",
    seriesField: "model",
    valueField: "requests",
    seriesLabelKey: "llmInsightsTabs.models.panels.requestsAxis",
    valueFormat: "count",
    topSeries: { n: 10, others: true },
  },
};

/** One def per percentile, each with its own id so the panel cache never mixes them. */
export const MODELS_LATENCY_PANELS = Object.fromEntries(
  LATENCY_PERCENTILES.map((p): [LatencyPercentile, LLMPanelDef] => [
    p,
    {
      id: `models-latency-${p}`,
      titleKey: "llmInsightsTabs.models.panels.latency",
      // Not stacked: percentiles of two models do not add up.
      type: "line",
      layout: { colSpan: 1 },
      drill: { seriesSql: MODEL_SERIES_SQL },
      query: {
        sql: `
          SELECT
            histogram(_timestamp, '{{interval}}') as ts,
            gen_ai_response_model as model,
            approx_percentile_cont(duration, ${QUANTILE[p]}) / 1000.0 as ${p}
          FROM {{stream}}
          WHERE ${MODEL_CALL_SPANS}{{scope}}
          GROUP BY ts, gen_ai_response_model
          ORDER BY ts
        `,
        timeField: "ts",
        seriesField: "model",
        valueField: p,
        seriesLabelKey: "llmInsightsTabs.models.panels.latencyAxis",
        valueFormat: "latency-ms",
        topSeries: { n: 10, others: false },
      },
    },
  ]),
) as Record<LatencyPercentile, LLMPanelDef>;

/** Null without the time-to-first-chunk column. */
export function modelsTtftPanel(cols: StreamColumns): LLMPanelDef | null {
  if (!cols.has(TTFT)) return null;
  return {
    id: "models-ttft-p95",
    titleKey: "llmInsightsTabs.models.panels.ttft",
    type: "line",
    layout: { colSpan: 1 },
    drill: { seriesSql: MODEL_SERIES_SQL },
    query: {
      sql: `
        SELECT
          histogram(_timestamp, '{{interval}}') as ts,
          gen_ai_response_model as model,
          approx_percentile_cont(${TTFT}, 0.95) * 1000.0 as ttft_p95
        FROM {{stream}}
        WHERE ${MODEL_CALL_SPANS} AND ${TTFT} IS NOT NULL{{scope}}
        GROUP BY ts, gen_ai_response_model
        ORDER BY ts
      `,
      timeField: "ts",
      seriesField: "model",
      valueField: "ttft_p95",
      seriesLabelKey: "llmInsightsTabs.models.panels.ttftAxis",
      valueFormat: "latency-ms",
      topSeries: { n: 10, others: false },
    },
  };
}
