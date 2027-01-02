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

// The Prompts tab's version-over-version charts: one prompt, one line per version.

import type { I18nKey } from "@/types/i18n";
import { sqlLiteral } from "@/utils/query/sqlFilterBuilder";
import type { LLMPanelDef, LLMValueFormat } from "./llmInsightsPanels";
import {
  PROMPT_ERROR_SQL,
  PROMPT_SPANS,
  VERSION,
  type PromptColumns,
} from "../llmInsightsPromptsTab";

export const PROMPT_METRICS = ["requests", "p95", "cost"] as const;
export type PromptMetric = (typeof PROMPT_METRICS)[number];

const COST = "gen_ai_usage_cost";

/** A priced call: unpriced ones would pull the mean cost down to a price nobody paid. */
const pricedSql = (pc: PromptColumns) =>
  `${COST} IS NOT NULL` +
  (pc.costStatus ? " AND COALESCE(gen_ai_usage_cost_status, '') != 'unpriced'" : "");

const METRICS: Record<
  PromptMetric | "errors",
  { sql: (pc: PromptColumns) => string; format?: LLMValueFormat; labelKey: I18nKey }
> = {
  requests: {
    sql: () => "COUNT(*)",
    format: "count",
    labelKey: "llmInsightsTabs.prompts.versions.metrics.requests",
  },
  p95: {
    sql: () => "approx_percentile_cont(duration, 0.95) / 1000.0",
    format: "latency-ms",
    labelKey: "llmInsightsTabs.prompts.versions.metrics.p95",
  },
  cost: {
    sql: (pc) =>
      `SUM(CASE WHEN ${pricedSql(pc)} THEN ${COST} END) / ` +
      `NULLIF(SUM(CASE WHEN ${pricedSql(pc)} THEN 1 ELSE 0 END), 0)`,
    format: "cost",
    labelKey: "llmInsightsTabs.prompts.versions.metrics.cost",
  },
  errors: {
    sql: () => `100.0 * SUM(CASE WHEN ${PROMPT_ERROR_SQL} THEN 1 ELSE 0 END) / COUNT(*)`,
    labelKey: "llmInsightsTabs.prompts.versions.errorAxis",
  },
};

/** The version of `prompt`'s calls, NULL for every other span, so a drill on a version keeps to the prompt. */
const versionOf = (prompt: string) =>
  `CASE WHEN gen_ai_prompt_name = ${sqlLiteral(prompt)} THEN ${VERSION} END`;

function versionPanel(
  id: string,
  titleKey: I18nKey,
  metric: PromptMetric | "errors",
  prompt: string,
  pc: PromptColumns,
): LLMPanelDef {
  const m = METRICS[metric];
  return {
    id,
    titleKey,
    type: "line",
    layout: { colSpan: 1 },
    drill: {
      seriesSql: versionOf(prompt),
      llmSpans: true,
      ...(metric === "errors" ? { errored: true as const } : {}),
    },
    query: {
      sql: `
        SELECT
          histogram(_timestamp, '{{interval}}') AS ts,
          ${VERSION} AS prompt_version,
          ${m.sql(pc)} AS metric_value
        FROM {{stream}}
        WHERE ${PROMPT_SPANS} AND gen_ai_prompt_name = ${sqlLiteral(prompt)}
          AND ${VERSION} IS NOT NULL AND ${VERSION} != ''{{scope}}
        GROUP BY ts, ${VERSION}
        ORDER BY ts
      `,
      timeField: "ts",
      seriesField: "prompt_version",
      valueField: "metric_value",
      seriesLabelKey: m.labelKey,
      valueFormat: m.format,
      topSeries: { n: 10, others: false },
    },
  };
}

/**
 * The chosen metric per version over time, and error % per version. Null without the version column;
 * calls with no version are left out, since they are no version to compare.
 */
export function promptVersionPanels(
  prompt: string,
  metric: PromptMetric,
  pc: PromptColumns,
): { metric: LLMPanelDef; errors: LLMPanelDef } | null {
  if (!pc.version) return null;
  return {
    metric: versionPanel(
      `prompts-versions-${metric}`,
      "llmInsightsTabs.prompts.versions.title",
      metric,
      prompt,
      pc,
    ),
    errors: versionPanel(
      "prompts-versions-errors",
      "llmInsightsTabs.prompts.versions.errorTitle",
      "errors",
      prompt,
      pc,
    ),
  };
}
