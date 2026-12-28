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

// The Cost & tokens tab's charts. Distributions bucket whole traces, so a bar cannot map back to spans and has no drill.

import { llmCallUsageSum, usageSpanFilter, type LLMPanelDef } from "./llmInsightsPanels";
import { traceUsageSum } from "../llmAttribution";
import { MODEL_CALL_SPANS } from "../llmInsightsTabs";
import {
  CACHE_CREATION,
  CACHE_READ,
  COST,
  INPUT,
  TOKENS,
  type CostColumns,
} from "../llmInsightsCostTab";

/** A bucket holds values up to `upTo` (exclusive for cost, inclusive for counts); the last has none. */
interface Bucket {
  upTo: number | null;
  label: string;
}

// Log-ish fixed edges: a few costly traces stand apart from a broadly higher cost.
export const COST_BUCKETS: Bucket[] = [
  { upTo: 0.01, label: "< $0.01" },
  { upTo: 0.05, label: "$0.01–0.05" },
  { upTo: 0.1, label: "$0.05–0.10" },
  { upTo: 0.25, label: "$0.10–0.25" },
  { upTo: 0.5, label: "$0.25–0.50" },
  { upTo: 1, label: "$0.50–1" },
  { upTo: null, label: "> $1" },
];

export const CALL_BUCKETS: Bucket[] = [
  { upTo: 1, label: "1" },
  { upTo: 2, label: "2" },
  { upTo: 5, label: "3–5" },
  { upTo: 10, label: "6–10" },
  { upTo: 20, label: "11–20" },
  { upTo: null, label: "> 20" },
];

/** The bucket label and its rank; the chart lists bars in query order, so it sorts by the rank's alias. */
function bucketColumns(expr: string, buckets: Bucket[], op: "<" | "<="): string {
  const arms = (value: (b: Bucket, i: number) => string) =>
    `CASE ${buckets
      .filter((b) => b.upTo !== null)
      .map((b, i) => `WHEN ${expr} ${op} ${b.upTo} THEN ${value(b, i)}`)
      .join(" ")} ELSE ${value(buckets[buckets.length - 1], buckets.length - 1)} END`;
  return `${arms((b) => `'${b.label}'`)} AS bucket, ${arms((_, i) => String(i))} AS bucket_order`;
}

const histogramSql = (perTrace: string, expr: string, buckets: Bucket[], op: "<" | "<=") => `
  SELECT bucket, bucket_order, COUNT(*) AS traces
  FROM (SELECT ${bucketColumns(expr, buckets, op)} FROM (${perTrace}) WHERE ${expr} > 0)
  GROUP BY bucket, bucket_order
  ORDER BY bucket_order
`;

const USAGE_SPANS = usageSpanFilter([COST, TOKENS]);

export const COST_PER_TRACE_PANEL: LLMPanelDef = {
  id: "cost-per-trace",
  titleKey: "llmInsightsTabs.cost.panels.costPerTrace",
  type: "horizontal-bar",
  layout: { colSpan: 1 },
  query: {
    // Priced traces only: an unpriced trace's $0 is not a cost.
    sql: histogramSql(
      `SELECT trace_id, ${traceUsageSum(COST)} AS cost FROM {{stream}} WHERE ${USAGE_SPANS}{{scope}} GROUP BY trace_id`,
      "cost",
      COST_BUCKETS,
      "<",
    ),
    seriesField: "bucket",
    valueField: "traces",
    seriesLabelKey: "llmInsightsTabs.cost.panels.traces",
    valueFormat: "count",
  },
};

export const CALLS_PER_TRACE_PANEL: LLMPanelDef = {
  id: "cost-calls-per-trace",
  titleKey: "llmInsightsTabs.cost.panels.callsPerTrace",
  type: "horizontal-bar",
  layout: { colSpan: 1 },
  query: {
    sql: histogramSql(
      `SELECT trace_id, COUNT(*) AS calls FROM {{stream}} WHERE ${MODEL_CALL_SPANS}{{scope}} GROUP BY trace_id`,
      "calls",
      CALL_BUCKETS,
      "<=",
    ),
    seriesField: "bucket",
    valueField: "traces",
    seriesLabelKey: "llmInsightsTabs.cost.panels.traces",
    valueFormat: "count",
  },
};

/** Input tokens split by cache use; null without the cache-read column, which every split needs. */
export function cachePanel(cc: CostColumns): LLMPanelDef | null {
  if (!cc.cacheRead) return null;
  const creation = cc.cacheCreation ? ` - COALESCE(${CACHE_CREATION}, 0)` : "";
  // Floored per span: a provider that reports input without the cached part must not go negative.
  const uncached = `COALESCE(${INPUT}, 0) - COALESCE(${CACHE_READ}, 0)${creation}`;
  // Explicit colors: the default palette draws read and creation in near-identical greens.
  const measures: NonNullable<LLMPanelDef["query"]["measures"]> = [
    { field: "cache_read", labelKey: "llmInsightsTabs.cost.panels.cacheRead", color: "#3b82f6" },
    ...(cc.cacheCreation
      ? [
          {
            field: "cache_creation",
            labelKey: "llmInsightsTabs.cost.panels.cacheCreation" as const,
            color: "#a855f7",
          },
        ]
      : []),
    { field: "uncached", labelKey: "llmInsightsTabs.cost.panels.uncached", color: "#f59e0b" },
  ];
  return {
    id: "cost-cache",
    titleKey: "llmInsightsTabs.cost.panels.cache",
    type: "stacked-bar",
    layout: { colSpan: 1 },
    drill: { llmSpans: true },
    query: {
      sql: `
        SELECT
          histogram(_timestamp, '{{interval}}') AS ts,
          COALESCE(${llmCallUsageSum(CACHE_READ)}, 0) AS cache_read,
          ${cc.cacheCreation ? `COALESCE(${llmCallUsageSum(CACHE_CREATION)}, 0) AS cache_creation,` : ""}
          COALESCE(${llmCallUsageSum(`CASE WHEN ${uncached} > 0 THEN ${uncached} ELSE 0 END`)}, 0) AS uncached
        FROM {{stream}}
        WHERE ${INPUT} IS NOT NULL{{scope}}
        GROUP BY ts
        ORDER BY ts
      `,
      timeField: "ts",
      measures,
    },
  };
}
