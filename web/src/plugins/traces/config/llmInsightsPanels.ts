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

/**
 * LLM Insights panel definitions.
 *
 * Each entry describes one chart on the LLM Insights dashboard. The shape is
 * intentionally JSON-serializable so that, in a future iteration, these can be
 * persisted to and loaded from a database (organization-level dashboard
 * configuration) without changing the renderer.
 *
 * SQL query templates support these placeholders:
 *   {{stream}}    — stream name, quoted at substitution time
 *   {{startTime}} — epoch microseconds (current window start)
 *   {{endTime}}   — epoch microseconds (current window end)
 *   {{interval}}  — auto-selected histogram bucket width string ("5 minutes" etc.)
 */

import { type I18nKey } from "@/types/i18n";
import type { AiAlertKind } from "@/utils/alerts/prefill/fromAi";
import { LLM_ERRORS_COLOR, LLM_TRACES_COLOR } from "@/utils/dashboard/colorPalette";
import { quoteStream } from "@/composables/firstEvent/confirmQuery";
import { TRACE_ERRORED_SQL } from "@/plugins/traces/llmTraceOutcome";

export type LLMPanelType =
  | "stacked-area"
  | "stacked-bar"
  | "line"
  | "horizontal-bar"
  /** The errors grouped by message (LLMTopErrorsTable). */
  | "error-table"
  /** The failing-tools ranking (LLMFailingToolsTable). */
  | "tool-table";

export type LLMValueFormat = "cost" | "latency-ms" | "count";

export interface LLMPanelQuery {
  /** SQL with {{stream}}, {{startTime}}, {{endTime}}, {{interval}} placeholders */
  sql: string;
  /** Optional fallback SQL adding agent-span-only usage when the window has any. */
  agentOnlySql?: string;
  /** Hit field used for the time axis (bucket timestamp). */
  timeField?: string;
  /** Hit field used to break out series or as a category axis (e.g. "model"). */
  seriesField?: string;
  /** Hit field used for the y-value (or bar length). */
  valueField?: string;
  /** i18n key for the value axis title, and the legend label when seriesField is unset; resolved per locale. */
  seriesLabelKey?: I18nKey;
  /** Series drawn one per value column; `errored` picks errored (true) or error-free (false) traces on click. */
  measures?: Array<{ field: string; labelKey: I18nKey; color?: string; errored?: boolean }>;
  /**
   * Hint to the renderer for axis / tooltip formatting.
   * - "cost": prefix with `$` and use 2-decimal precision in tooltips.
   * - "count": exact whole numbers, unscaled.
   */
  valueFormat?: LLMValueFormat;
  /** Keep the top `n` series; `others` folds the rest only for additive values (percentiles don't add up). */
  topSeries?: { n: number; others: boolean };
}

export interface LLMPanelLayout {
  /** Number of grid columns this panel spans (1 or 2 in a 2-col layout). */
  colSpan: 1 | 2;
}

export interface LLMPanelDef {
  id: string;
  /** i18n KEY for the panel heading, resolved by the panel component. */
  titleKey: I18nKey;
  type: LLMPanelType;
  layout: LLMPanelLayout;
  query: LLMPanelQuery;
  /** Optional single color for monochrome panels (e.g. horizontal-bar). */
  color?: string;
  /** Optional row cap for horizontal-bar panels (top N). */
  limit?: number;
  /**
   * A trace matches when any span has the `seriesSql` value; `errored` selects errored traces; `byTraceStart` lists the traces that start in the clicked bucket.
   * `llmSpans`: the panel reads LLM spans only, so the list matches, dates and fails a trace by its LLM spans.
   */
  drill?: { seriesSql?: string; errored?: true; byTraceStart?: true; llmSpans?: true };
  /** "Create alert" from this panel: the pack template it maps to. */
  alert?: AiAlertKind;
}

/** The series expressions a drill can select on, shared with the panels. */
export const MODEL_SERIES_SQL = "gen_ai_response_model";
const TOOL_SERIES_SQL = "gen_ai_tool_name";
/** The failing span's status message; a span with none groups under "". */
export const ERROR_MESSAGE_SQL = "COALESCE(status_message, '')";

// Time-range pruning is handled by the search engine via the start_time /
// end_time fields on the request payload — no need to repeat it in WHERE.
//
// LLM Insights panels reference only the new OTEL gen_ai_* semantic-convention
// fields. DataFusion validates column references at parse time, so referencing
// a legacy column that doesn't exist on a given stream's schema would fail
// the entire query — staying on the standard fields keeps panels portable.
export const LLM_SPAN_FILTER = `gen_ai_operation_name IS NOT NULL`;

// Centralised column names so a future rename only touches this file.
const COST_FIELD = `gen_ai_usage_cost`;
const INPUT_TOKENS_FIELD = `gen_ai_usage_input_tokens`;
const OUTPUT_TOKENS_FIELD = `gen_ai_usage_output_tokens`;
const TOTAL_TOKENS_FIELD = `gen_ai_usage_total_tokens`;
const MODEL_FIELD = `gen_ai_response_model`;
const OBSERVATION_TYPE_FIELD = `gen_ai_operation_name`;

// Tool and evaluator spans carry no model; bucketing them as "unknown" swamped
// the per-model panels, so model panels also require a model.
const modelScopedFilter = `${LLM_SPAN_FILTER} AND ${MODEL_FIELD} IS NOT NULL`;

// Operations that are LLM calls (mirrors GENERATION_GEN_AI_OPERATIONS in
// src/config/src/meta/traces.rs). Agent/workflow spans repeat their children's
// usage, so summing every span double-counts tokens and cost.
const GENERATION_GEN_AI_OPERATIONS = ["chat", "text_completion", "generate_content", "embeddings"];

/**
 * SUM of a usage column over LLM-call spans only — the same rule the backend
 * applies to trace/session totals. A span without an operation name counts.
 *
 * Every LLM Insights query already references `gen_ai_operation_name`, so a
 * stream without that column fails at parse time and lands on the "no LLM
 * fields" empty state; there is no plain-SUM fallback to pick here.
 *
 * @example
 *   llmCallUsageSum("gen_ai_usage_cost")
 *   // => SUM(CASE WHEN (gen_ai_operation_name IS NULL OR gen_ai_operation_name IN ('chat', ...)) THEN gen_ai_usage_cost ELSE 0 END)
 */
export function llmCallUsageSum(column: string): string {
  const ops = GENERATION_GEN_AI_OPERATIONS.map((op) => `'${op}'`).join(", ");
  const predicate = `(${OBSERVATION_TYPE_FIELD} IS NULL OR ${OBSERVATION_TYPE_FIELD} IN (${ops}))`;
  return `SUM(CASE WHEN ${predicate} THEN ${column} ELSE 0 END)`;
}

export const AGENT_SPAN = `${OBSERVATION_TYPE_FIELD} = 'invoke_agent'`;

/** Usage of every agent span; stands in when a trace's LLM calls report none. */
export const agentUsageSum = (column: string) => `SUM(CASE WHEN ${AGENT_SPAN} THEN ${column} END)`;

/** Agent usage when no LLM call in the trace carries any; per-model views show it as unattributed. */
export const agentFallbackUsage = (column: string) =>
  `CASE WHEN COALESCE(${llmCallUsageSum(column)}, 0) = 0 ` +
  `THEN COALESCE(${agentUsageSum(column)}, 0) ELSE 0 END`;

/** Spans that can add to a usage sum: one with none of `columns` set adds nothing to `llmCallUsageSum` or `agentUsageSum`. */
export const usageSpanFilter = (columns: string[]): string =>
  `(${columns.map((c) => `${c} IS NOT NULL`).join(" OR ")})`;

/**
 * Agent-only traces judged whole (not per bucket) so they never count twice; `first_ts` because `_timestamp` cannot be aliased.
 * Only usage-carrying spans are read, so `first_ts` is the trace's first usage span, not its first span.
 */
export function agentOnlyTracesSql(
  columns: Array<[string, string]>,
  havingColumns: string[],
  stream = "{{stream}}",
  scope = "{{scope}}",
  /** Also returns the one group of spans that have no trace id. */
  withUntraced = false,
): string {
  const projected = columns.map(([col, alias]) => `${agentFallbackUsage(col)} as ${alias}`);
  const usageColumns = [...new Set([...columns.map(([col]) => col), ...havingColumns])];
  return `
    SELECT trace_id, MIN(_timestamp) as first_ts, ${projected.join(", ")}
    FROM ${stream}
    WHERE ${withUntraced ? "" : "trace_id IS NOT NULL AND "}${usageSpanFilter(usageColumns)}${scope}
    GROUP BY trace_id
    HAVING ${havingColumns.map((col) => `${agentFallbackUsage(col)} > 0`).join(" OR ")}`;
}

export const LLM_INSIGHTS_PANELS: LLMPanelDef[] = [
  {
    // Each LLM trace counts once, in the bucket of its first LLM span, and is errored if one of its LLM spans is,
    // which is how the Traces and Error rate tiles count it.
    id: "traces-over-time",
    titleKey: "aiObservability.panels.tracesOverTime.title",
    type: "stacked-bar",
    layout: { colSpan: 1 },
    // A click lists the traces of the clicked series (`measures[].errored`) that start in the bucket.
    drill: { byTraceStart: true, llmSpans: true },
    alert: "failure_rate",
    query: {
      // Agent attributes sit on every span of an agent trace (the integration contract, as Sessions assumes),
      // so an errored child span is itself an LLM span and the per-trace read needs only LLM spans.
      sql: `
        SELECT
          histogram(first_ts, '{{interval}}') as ts,
          COUNT(*) - SUM(errored) as ok,
          SUM(errored) as errored
        FROM (
          SELECT trace_id, MIN(_timestamp) as first_ts, ${TRACE_ERRORED_SQL} as errored
          FROM {{stream}}
          WHERE ${LLM_SPAN_FILTER}{{scope}}
          GROUP BY trace_id
        )
        GROUP BY ts
        ORDER BY ts
      `,
      timeField: "ts",
      measures: [
        {
          field: "ok",
          labelKey: "aiObservability.panels.tracesOverTime.ok",
          color: LLM_TRACES_COLOR,
          errored: false,
        },
        {
          field: "errored",
          labelKey: "aiObservability.panels.tracesOverTime.errored",
          color: LLM_ERRORS_COLOR,
          errored: true,
        },
      ],
      valueFormat: "count",
    },
  },
  {
    id: "latency-trend",
    titleKey: "aiObservability.panels.latencyByModel.title",
    // Not stacked: percentiles of two models do not add up.
    type: "line",
    layout: { colSpan: 1 },
    drill: { seriesSql: MODEL_SERIES_SQL },
    query: {
      // Scoped to LLM calls so fast tool/child spans don't drag the tail down.
      sql: `
        SELECT
          histogram(_timestamp, '{{interval}}') as ts,
          ${MODEL_FIELD} as model,
          approx_percentile_cont(duration, 0.95) / 1000.0 as p95
        FROM {{stream}}
        WHERE ${modelScopedFilter}
        GROUP BY ts, ${MODEL_FIELD}
        ORDER BY ts
      `,
      timeField: "ts",
      seriesField: "model",
      // The unit formatter adds ms / s.
      valueField: "p95",
      seriesLabelKey: "aiObservability.panels.latencyByModel.axis",
      valueFormat: "latency-ms",
      topSeries: { n: 10, others: false },
    },
  },
  {
    // `operation` uses MIN so it is stable across reloads.
    id: "top-errors",
    titleKey: "aiObservability.panels.topErrors.title",
    type: "error-table",
    layout: { colSpan: 1 },
    drill: { seriesSql: ERROR_MESSAGE_SQL, errored: true, llmSpans: true },
    query: {
      // An errored child span of an agent trace carries the agent attributes, so it is an LLM span.
      // Ties break on recency, then message, so equal counts keep their order between loads.
      sql: `
        SELECT
          ${ERROR_MESSAGE_SQL} as message,
          MIN(operation_name) as operation,
          approx_distinct(operation_name) as operations,
          approx_distinct(trace_id) as traces,
          MAX(_timestamp) as last_seen
        FROM {{stream}}
        WHERE span_status = 'ERROR' AND ${LLM_SPAN_FILTER}
        GROUP BY ${ERROR_MESSAGE_SQL}
        ORDER BY traces DESC, last_seen DESC, message
        LIMIT 10
      `,
    },
  },
  {
    // Every span carries the agent's canonical name, so the agent filter needs no parent climb.
    id: "failing-tools",
    titleKey: "aiObservability.panels.failingTools.title",
    type: "tool-table",
    layout: { colSpan: 1 },
    drill: { seriesSql: TOOL_SERIES_SQL, errored: true },
    query: {
      sql: `
        SELECT
          ${TOOL_SERIES_SQL} as tool,
          SUM(CASE WHEN span_status = 'ERROR' THEN 1 ELSE 0 END) as failures,
          COUNT(*) as calls,
          approx_distinct(CASE WHEN span_status = 'ERROR' THEN trace_id END) as traces,
          MAX(CASE WHEN span_status = 'ERROR' THEN _timestamp END) as last_failed
        FROM {{stream}}
        WHERE ${OBSERVATION_TYPE_FIELD} = 'execute_tool' AND ${TOOL_SERIES_SQL} IS NOT NULL
        GROUP BY ${TOOL_SERIES_SQL}
        HAVING SUM(CASE WHEN span_status = 'ERROR' THEN 1 ELSE 0 END) > 0
        ORDER BY failures DESC
        LIMIT 10
      `,
    },
  },
  {
    id: "cost-trend",
    titleKey: "aiObservability.panels.costTrend.title",
    type: "stacked-bar",
    layout: { colSpan: 1 },
    drill: { seriesSql: MODEL_SERIES_SQL },
    alert: "cost",
    query: {
      // Flat single-pass SQL for normal streams; agentOnlySql adds the unattributed branch only when needed.
      sql: `
        SELECT
          histogram(_timestamp, '{{interval}}') as ts,
          ${MODEL_FIELD} as model,
          COALESCE(${llmCallUsageSum(COST_FIELD)}, 0) as cost
        FROM {{stream}}
        WHERE ${modelScopedFilter}{{scope}}
        GROUP BY ts, ${MODEL_FIELD}
        ORDER BY ts
      `,
      agentOnlySql: `
        SELECT ts, model, SUM(cost) as cost
        FROM (
          SELECT
            histogram(_timestamp, '{{interval}}') as ts,
            ${MODEL_FIELD} as model,
            COALESCE(${llmCallUsageSum(COST_FIELD)}, 0) as cost
          FROM {{stream}}
          WHERE ${modelScopedFilter}{{scope}}
          GROUP BY ts, ${MODEL_FIELD}
          UNION ALL
          SELECT histogram(first_ts, '{{interval}}') as ts, {{unattributed}} as model, cost
          FROM (${agentOnlyTracesSql([[COST_FIELD, "cost"]], [COST_FIELD])})
        )
        GROUP BY ts, model
        ORDER BY ts
      `,
      timeField: "ts",
      seriesField: "model",
      valueField: "cost",
      seriesLabelKey: "aiObservability.panels.costTrend.axis",
      valueFormat: "cost",
      topSeries: { n: 10, others: true },
    },
  },
  {
    id: "token-trend",
    titleKey: "aiObservability.panels.tokenTrend.title",
    type: "stacked-bar",
    layout: { colSpan: 1 },
    // A click lists the bucket's LLM traces; input and output are measures, not a filter.
    drill: { llmSpans: true },
    query: {
      // Flat single-pass SQL for normal streams; agentOnlySql adds agent-only traces only when needed.
      sql: `
        SELECT
          histogram(_timestamp, '{{interval}}') as ts,
          COALESCE(${llmCallUsageSum(INPUT_TOKENS_FIELD)}, 0) as input_tokens,
          COALESCE(${llmCallUsageSum(OUTPUT_TOKENS_FIELD)}, 0) as output_tokens
        FROM {{stream}}
        WHERE ${LLM_SPAN_FILTER}{{scope}}
        GROUP BY ts
        ORDER BY ts
      `,
      agentOnlySql: `
        SELECT ts, SUM(input_tokens) as input_tokens, SUM(output_tokens) as output_tokens
        FROM (
          SELECT
            histogram(_timestamp, '{{interval}}') as ts,
            COALESCE(${llmCallUsageSum(INPUT_TOKENS_FIELD)}, 0) as input_tokens,
            COALESCE(${llmCallUsageSum(OUTPUT_TOKENS_FIELD)}, 0) as output_tokens
          FROM {{stream}}
          WHERE ${LLM_SPAN_FILTER}{{scope}}
          GROUP BY ts
          UNION ALL
          SELECT histogram(first_ts, '{{interval}}') as ts, input_tokens, output_tokens
          FROM (${agentOnlyTracesSql(
            [
              [INPUT_TOKENS_FIELD, "input_tokens"],
              [OUTPUT_TOKENS_FIELD, "output_tokens"],
            ],
            [TOTAL_TOKENS_FIELD],
          )})
        )
        GROUP BY ts
        ORDER BY ts
      `,
      timeField: "ts",
      measures: [
        { field: "input_tokens", labelKey: "aiObservability.panels.tokenTrend.input" },
        { field: "output_tokens", labelKey: "aiObservability.panels.tokenTrend.output" },
      ],
    },
  },
];

/** Fills `{{…}}` placeholders; `{{stream}}` is quoted since DataFusion folds unquoted identifiers. */
export function renderPanelSql(
  sql: string,
  ctx: {
    stream: string;
    startTime: number;
    endTime: number;
    interval: string;
    // Bare agent predicate (no leading AND). Empty = "All Agents".
    // Auto-spliced into each panel's WHERE (see below).
    agentFilter?: string;
    /** Translated name of the series for usage with no model ({{unattributed}}). */
    unattributedLabel?: string;
  },
): string {
  const marked = sql.includes("{{scope}}");
  const rendered = sql
    .replace(/\{\{stream\}\}/g, () => quoteStream(ctx.stream))
    .replace(/\{\{startTime\}\}/g, String(ctx.startTime))
    .replace(/\{\{endTime\}\}/g, String(ctx.endTime))
    .replace(/\{\{interval\}\}/g, ctx.interval)
    // Function replacers: a `$` in a user's filter or label is not a replacement pattern.
    .replace(/\{\{scope\}\}/g, () => (ctx.agentFilter ? ` AND (${ctx.agentFilter})` : ""))
    .replace(
      /\{\{unattributed\}\}/g,
      () => `'${(ctx.unattributedLabel ?? "Unattributed").replace(/'/g, "''")}'`,
    );

  if (!ctx.agentFilter || marked) return compactSql(rendered);

  // Append the agent predicate to the query's WHERE clause. Every panel has
  // exactly one flat WHERE, so we splice ` AND
  // <agentFilter>` in just before the first GROUP BY / ORDER BY / LIMIT (or at
  // the end if none). Panel templates carry no subqueries of their own, so the
  // first such keyword always belongs to the main query, not the agent
  // sub-select that gets inserted here.
  const clause = ` AND ${ctx.agentFilter} `;
  const tail = rendered.match(/\b(group\s+by|order\s+by|limit)\b/i);
  if (tail && tail.index !== undefined) {
    return compactSql(rendered.slice(0, tail.index) + clause + rendered.slice(tail.index));
  }
  return compactSql(`${rendered}${clause}`);
}

/**
 * Collapse a multi-line SQL template into a single clean line.
 *
 * Flattens all runs of whitespace — newlines, tabs, leading indentation — down
 * to a single space and trims the ends. The result is byte-for-byte equivalent
 * SQL: none of these queries embed intentional multi-space string literals
 * (`'1 hour'`, `'5 minutes'` etc. keep their single space), so collapsing
 * whitespace can't alter any value.
 *
 * @example
 *   compactSql(`
 *     SELECT a
 *     FROM "default"
 *     WHERE b IS NOT NULL
 *   `)
 *   // => `SELECT a FROM "default" WHERE b IS NOT NULL`
 */
export function compactSql(sql: string): string {
  return sql.replace(/\s+/g, " ").trim();
}

/**
 * Choose a histogram bucket width that yields roughly 30 buckets across the
 * given window. Mirrors the helper used by KPI sparklines so panels remain
 * visually aligned (same bucket → same x-axis ticks → same tooltips).
 *
 * The breakpoints are chosen so that "Past 15 minutes" → 30 × 30s = 15 min,
 * "Past 1 hour" → 30 × ~2min = ~60 min (rounded to "1 minute" buckets), etc.
 *
 * @param durationMicros window duration in microseconds (endTime - startTime)
 * @returns interval string accepted by DataFusion's `histogram()` function
 *
 * Branch boundaries (strict `<` at each threshold):
 *   duration <  15 min  → "10 seconds"
 *   duration <   1 hr   → "1 minute"
 *   duration <   5 hr   → "5 minutes"
 *   duration <  15 hr   → "15 minutes"
 *   duration <  30 hr   → "30 minutes"
 *   duration <   7.5 d  → "1 hour"
 *   duration <  30 d    → "6 hours"
 *   else                → "1 day"
 *
 * @example
 *   pickInterval(10 * 60 * 1_000_000)     // "10 seconds" (10 min window)
 *   pickInterval(30 * 60 * 1_000_000)     // "1 minute"   (30 min window)
 *   pickInterval(3 * 3600 * 1_000_000)    // "5 minutes"  (3 hr window)
 *   pickInterval(12 * 3600 * 1_000_000)   // "15 minutes" (12 hr window)
 *   pickInterval(24 * 3600 * 1_000_000)   // "30 minutes" (24 hr window)
 *   pickInterval(5 * 86400 * 1_000_000)   // "1 hour"     (5 day window)
 *   pickInterval(14 * 86400 * 1_000_000)  // "6 hours"    (14 day window)
 *   pickInterval(60 * 86400 * 1_000_000)  // "1 day"      (60 day window)
 */
/** Mirrors `generate_histogram_interval` in histogram_interval.rs so a clicked bar maps back to its range. */
export function autoHistogramBucketMicros(startMicros: number, endMicros: number): number {
  const HOUR = 3_600_000_000;
  const range = endMicros - startMicros;
  const steps: Array<[number, number]> = [
    [24 * 60 * HOUR, 24 * HOUR],
    [24 * 30 * HOUR, 12 * HOUR],
    [24 * 28 * HOUR, 6 * HOUR],
    [24 * 21 * HOUR, 3 * HOUR],
    [24 * 15 * HOUR, 2 * HOUR],
    [6 * HOUR, HOUR],
    [2 * HOUR, 60_000_000],
    [HOUR, 30_000_000],
    [HOUR / 2, 15_000_000],
    [10_000_000, 10_000_000],
  ];
  for (const [atLeast, width] of steps) if (range >= atLeast) return width;
  return 1_000_000;
}

export function pickInterval(durationMicros: number): string {
  // Target ~30 buckets across the window — the histogram() arg is chosen
  // by checking which "round" interval slot the per-bucket width falls in.
  const seconds = durationMicros / 1_000_000;
  const target = seconds / 30;
  if (target < 30) return "10 seconds";
  if (target < 120) return "1 minute";
  if (target < 600) return "5 minutes";
  if (target < 1800) return "15 minutes";
  if (target < 3600) return "30 minutes";
  if (target < 21_600) return "1 hour";
  if (target < 86_400) return "6 hours";
  return "1 day";
}
