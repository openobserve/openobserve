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

// The Cost & tokens tab: usage per trace. A trace's cost and tokens follow the page's rule (LLM-call usage, else agent-span usage).

import { quoteStream } from "@/composables/firstEvent/confirmQuery";
import { sqlLiteral } from "@/utils/query/sqlFilterBuilder";
import { llmCallUsageSum, usageSpanFilter } from "./config/llmInsightsPanels";
import { traceUsageSum, unpricedTokensSum } from "./llmAttribution";
import { andScope, limitRanked, MODEL_CALL_SPANS, type StreamColumns } from "./llmInsightsTabs";

export const COST = "gen_ai_usage_cost";
export const TOKENS = "gen_ai_usage_total_tokens";
export const INPUT = "gen_ai_usage_input_tokens";
export const OUTPUT = "gen_ai_usage_output_tokens";
export const CACHE_READ = "gen_ai_usage_cache_read_input_tokens";
export const CACHE_CREATION = "gen_ai_usage_cache_creation_input_tokens";
const REASONING = "gen_ai_usage_reasoning_output_tokens";
const CACHE_SAVINGS = "gen_ai_usage_cost_cache_read_savings";
const NET_CACHE_IMPACT = "gen_ai_usage_cost_net_cache_impact";
const COST_STATUS = "gen_ai_usage_cost_status";
const AGENT_NAME = "gen_ai_agent_name";

/** Columns every query of the tab reads; without one the tab is not instrumented. */
const REQUIRED = [
  "trace_id",
  "gen_ai_operation_name",
  "gen_ai_response_model",
  INPUT,
  OUTPUT,
  TOKENS,
  COST,
];

/** The attributes named in the tab's "not instrumented" text. */
export const COST_ATTRIBUTES =
  "gen_ai.usage.input_tokens, gen_ai.usage.output_tokens, gen_ai.usage.cost";

/** The optional columns the stream has. */
export interface CostColumns {
  costStatus: boolean;
  cacheRead: boolean;
  cacheCreation: boolean;
  reasoning: boolean;
  cacheSavings: boolean;
  netCacheImpact: boolean;
  agentName: boolean;
}

/** Null when a required column is missing. */
export function costColumns(cols: StreamColumns): CostColumns | null {
  if (!REQUIRED.every((c) => cols.has(c))) return null;
  return {
    costStatus: cols.has(COST_STATUS),
    cacheRead: cols.has(CACHE_READ),
    cacheCreation: cols.has(CACHE_CREATION),
    reasoning: cols.has(REASONING),
    cacheSavings: cols.has(CACHE_SAVINGS),
    netCacheImpact: cols.has(NET_CACHE_IMPACT),
    agentName: cols.has(AGENT_NAME),
  };
}

/**
 * A span whose tokens have no price. Ingest marks it when the stream records the status; without that
 * a $0 cannot be told from a missing price, so it counts as unpriced, as the cost cells read it. Never NULL.
 */
export const unpricedSpanSql = (cc: CostColumns) =>
  cc.costStatus
    ? `COALESCE(${COST_STATUS}, '') = 'unpriced'`
    : `(COALESCE(${TOKENS}, 0) > 0 AND COALESCE(${COST}, 0) = 0)`;

/** Only these spans can add to a trace's usage. */
const USAGE_SPANS = usageSpanFilter([COST, TOKENS]);
/** Usage spans and model calls: a call without usage still counts as a call. */
const TRACE_SPANS = `(${USAGE_SPANS} OR ${MODEL_CALL_SPANS})`;
const count = (predicate: string) => `SUM(CASE WHEN ${predicate} THEN 1 ELSE 0 END)`;

/** One row: traces with usage, model calls with tokens and how many have a price, and the unpriced models. */
export function costCoverageSql(stream: string, scope: string, cc: CostColumns): string {
  const tokenCall = `${MODEL_CALL_SPANS} AND COALESCE(${TOKENS}, 0) > 0`;
  return (
    `SELECT approx_distinct(CASE WHEN COALESCE(${COST}, 0) > 0 OR COALESCE(${TOKENS}, 0) > 0 ` +
    `THEN trace_id END) AS traces, ` +
    `${count(tokenCall)} AS token_calls, ` +
    `${count(`${tokenCall} AND NOT (${unpricedSpanSql(cc)})`)} AS priced_calls, ` +
    `approx_distinct(CASE WHEN ${MODEL_CALL_SPANS} AND ${unpricedSpanSql(cc)} ` +
    `THEN gen_ai_response_model END) AS unpriced_models ` +
    `FROM ${quoteStream(stream)} WHERE ${USAGE_SPANS}${andScope(scope)}`
  );
}

export interface CostCoverage {
  traces: number;
  tokenCalls: number;
  pricedCalls: number;
  unpricedModels: number;
}

const num = (value: unknown) => Number(value) || 0;
/** A number, or null when the query returned none. */
const maybe = (value: unknown) =>
  value === null || value === undefined || value === "" || !Number.isFinite(Number(value))
    ? null
    : Number(value);

export function toCostCoverage(hit: Record<string, unknown> | undefined): CostCoverage {
  return {
    traces: num(hit?.traces),
    tokenCalls: num(hit?.token_calls),
    pricedCalls: num(hit?.priced_calls),
    unpricedModels: num(hit?.unpriced_models),
  };
}

/** The optional sums the KPIs need, each with how many spans reported its column; absent columns are never named. */
function optionalSums(cc: CostColumns): Array<[alias: string, column: string]> {
  const sums: Array<[alias: string, column: string, present: boolean]> = [
    ["cache_read", CACHE_READ, cc.cacheRead],
    ["reasoning", REASONING, cc.reasoning],
    ["cache_savings", CACHE_SAVINGS, cc.cacheSavings],
    ["net_cache_impact", NET_CACHE_IMPACT, cc.netCacheImpact],
  ];
  return sums.filter(([, , present]) => present).map(([alias, column]) => [alias, column]);
}

/** Per-trace percentiles of priced cost and of tokens, and the window's input-side and output-side shares. */
export function costKpiSql(stream: string, scope: string, cc: CostColumns): string {
  const optional = optionalSums(cc);
  const perTrace = [
    `${traceUsageSum(COST)} AS cost`,
    `${traceUsageSum(TOKENS)} AS tokens`,
    `COALESCE(${llmCallUsageSum(INPUT)}, 0) AS input_tokens`,
    `COALESCE(${llmCallUsageSum(OUTPUT)}, 0) AS output_tokens`,
    ...optional.flatMap(([alias, col]) => [
      `COALESCE(${llmCallUsageSum(col)}, 0) AS ${alias}`,
      `${count(`${col} IS NOT NULL`)} AS ${alias}_spans`,
    ]),
  ];
  const window = [
    `${count("cost > 0")} AS priced_traces`,
    "approx_percentile_cont(CASE WHEN cost > 0 THEN cost END, 0.5) AS cost_p50",
    "approx_percentile_cont(CASE WHEN cost > 0 THEN cost END, 0.95) AS cost_p95",
    `${count("tokens > 0")} AS token_traces`,
    "approx_percentile_cont(CASE WHEN tokens > 0 THEN tokens END, 0.5) AS tokens_p50",
    "approx_percentile_cont(CASE WHEN tokens > 0 THEN tokens END, 0.95) AS tokens_p95",
    "SUM(input_tokens) AS input_tokens",
    "SUM(output_tokens) AS output_tokens",
    ...optional.flatMap(([alias]) => [
      `SUM(${alias}) AS ${alias}`,
      `SUM(${alias}_spans) AS ${alias}_spans`,
    ]),
  ];
  return (
    `SELECT ${window.join(", ")} FROM (` +
    `SELECT trace_id, ${perTrace.join(", ")} FROM ${quoteStream(stream)} ` +
    `WHERE ${TRACE_SPANS}${andScope(scope)} GROUP BY trace_id)`
  );
}

/** Each KPI, or null when it is not reported: the tile shows "—", never 0. */
export interface CostKpis {
  costP50: number | null;
  costP95: number | null;
  tokensP50: number | null;
  tokensP95: number | null;
  /** Cache-read tokens over input tokens, 0–1. */
  cacheShare: number | null;
  cacheSavings: number | null;
  /** Reasoning tokens over output tokens, 0–1. */
  reasoningShare: number | null;
  netCacheImpact: number | null;
}

export function toCostKpis(hit: Record<string, unknown> | undefined, cc: CostColumns): CostKpis {
  const h = hit ?? {};
  const has = (alias: string, present: boolean) => present && num(h[`${alias}_spans`]) > 0;
  const share = (part: string, present: boolean, whole: number) =>
    has(part, present) && whole > 0 ? num(h[part]) / whole : null;
  const priced = num(h.priced_traces) > 0;
  const tokened = num(h.token_traces) > 0;
  return {
    costP50: priced ? maybe(h.cost_p50) : null,
    costP95: priced ? maybe(h.cost_p95) : null,
    tokensP50: tokened ? maybe(h.tokens_p50) : null,
    tokensP95: tokened ? maybe(h.tokens_p95) : null,
    cacheShare: share("cache_read", cc.cacheRead, num(h.input_tokens)),
    cacheSavings: has("cache_savings", cc.cacheSavings) ? num(h.cache_savings) : null,
    reasoningShare: share("reasoning", cc.reasoning, num(h.output_tokens)),
    netCacheImpact: has("net_cache_impact", cc.netCacheImpact) ? num(h.net_cache_impact) : null,
  };
}

/**
 * The priced traces by cost. Every span of the trace in scope is read, so the duration is the trace's
 * extent in the window: the last span end minus the first span start.
 */
export function expensiveTracesSql(stream: string, scope: string, cc: CostColumns): string {
  const modelCall = (expr: string) => `CASE WHEN ${MODEL_CALL_SPANS} THEN ${expr} END`;
  const perTrace = [
    "trace_id",
    `${traceUsageSum(COST)} AS cost`,
    `${traceUsageSum(TOKENS)} AS tokens`,
    `${unpricedTokensSum(cc.costStatus)} AS unpriced`,
    `${count(MODEL_CALL_SPANS)} AS calls`,
    `approx_distinct(${modelCall("gen_ai_response_model")}) AS models`,
    `MIN(${modelCall("gen_ai_response_model")}) AS model`,
    ...(cc.agentName ? [`MAX(${AGENT_NAME}) AS agent`] : []),
    "MIN(_timestamp) AS started",
    "(MAX(end_time) - MIN(start_time)) / 1000 AS duration_us",
  ];
  return limitRanked(
    `SELECT * FROM (SELECT ${perTrace.join(", ")} FROM ${quoteStream(stream)}` +
      `${scope ? ` WHERE ${scope}` : ""} GROUP BY trace_id) ` +
      `WHERE cost > 0 ORDER BY cost DESC, trace_id`,
  );
}

export interface ExpensiveTrace {
  traceId: string;
  cost: number;
  tokens: number;
  unpriced: number;
  calls: number;
  /** Distinct models of the trace's model calls; `model` is the first by name. */
  models: number;
  model: string;
  agent: string;
  started: number;
  durationUs: number;
}

export function toExpensiveTraces(hits: Array<Record<string, unknown>>): ExpensiveTrace[] {
  return hits.map((h) => ({
    traceId: String(h.trace_id ?? ""),
    cost: num(h.cost),
    tokens: num(h.tokens),
    unpriced: num(h.unpriced),
    calls: num(h.calls),
    models: num(h.models),
    model: String(h.model ?? ""),
    agent: String(h.agent ?? ""),
    started: num(h.started),
    durationUs: num(h.duration_us),
  }));
}

/** Model calls whose tokens have no price, by model. */
export function unpricedModelsSql(stream: string, scope: string, cc: CostColumns): string {
  return limitRanked(
    `SELECT gen_ai_response_model AS model, COUNT(*) AS calls, ` +
      `COALESCE(SUM(${TOKENS}), 0) AS tokens, MIN(_timestamp) AS first_seen, ` +
      `MAX(_timestamp) AS last_seen FROM ${quoteStream(stream)} ` +
      `WHERE ${MODEL_CALL_SPANS} AND ${unpricedSpanSql(cc)}${andScope(scope)} ` +
      `GROUP BY gen_ai_response_model ORDER BY tokens DESC, model`,
  );
}

export interface UnpricedModel {
  model: string;
  calls: number;
  tokens: number;
  firstSeen: number;
  lastSeen: number;
}

export function toUnpricedModels(hits: Array<Record<string, unknown>>): UnpricedModel[] {
  return hits.map((h) => ({
    model: String(h.model ?? ""),
    calls: num(h.calls),
    tokens: num(h.tokens),
    firstSeen: num(h.first_seen),
    lastSeen: num(h.last_seen),
  }));
}

/** Exactly the spans an unpriced row counted. */
export const unpricedSpanDrillSql = (model: string, cc: CostColumns) =>
  `${MODEL_CALL_SPANS} AND ${unpricedSpanSql(cc)} AND gen_ai_response_model = ${sqlLiteral(model)}`;
