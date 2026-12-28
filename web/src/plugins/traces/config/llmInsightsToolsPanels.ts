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

// The Tools tab: every called tool, its kind from the MCP and skill attribute rules (`gen_ai.tool.type` is not kept). Optional columns are only referenced when the stream has them.

import { quoteStream } from "@/composables/firstEvent/confirmQuery";
import { sqlLiteral } from "@/utils/query/sqlFilterBuilder";
import { MCP_CALL } from "../llmSkillMcpUsage";
import {
  andScope,
  EXECUTE_TOOL_SPANS,
  isSet,
  limitRanked,
  type StreamColumns,
} from "../llmInsightsTabs";
import { compactSql, type LLMPanelDef } from "./llmInsightsPanels";
import {
  errorLabelSpanSql,
  errorLabelSql,
  failureSql,
  groupBy,
  type RequiredColumns,
} from "./llmInsightsModelsPanels";

const TOOL = "gen_ai_tool_name";
const SKILL = "gen_ai_skill_name";
const MCP_METHOD = "mcp_method_name";

export const TOOLS_REQUIRED: RequiredColumns = [
  ["gen_ai_operation_name", "gen_ai.operation.name"],
  [TOOL, "gen_ai.tool.name"],
  ["span_status", "span_status"],
  ["duration", "duration"],
  ["trace_id", "trace_id"],
];

export type ToolKind = "mcp" | "skill" | "function";
export type ToolKindFilter = "all" | ToolKind;

/** The kinds the stream can tell apart: MCP and skills need their attribute's column. */
export const toolKinds = (cols: StreamColumns): ToolKind[] => [
  ...(cols.has(MCP_METHOD) ? (["mcp"] as const) : []),
  ...(cols.has(SKILL) ? (["skill"] as const) : []),
  "function",
];

/** Tool calls with a name; MCP client calls are not always `execute_tool` spans, so they count too. */
export const toolSourceSql = (cols: StreamColumns) =>
  `${cols.has(MCP_METHOD) ? `(${EXECUTE_TOOL_SPANS} OR ${MCP_CALL})` : EXECUTE_TOOL_SPANS} AND ${isSet(TOOL)}`;

/** A skill wins over MCP, as a skill load is never an MCP call. */
export function toolKindSql(cols: StreamColumns): string {
  const branches = [
    ...(cols.has(SKILL) ? [`WHEN ${isSet(SKILL)} THEN 'skill'`] : []),
    ...(cols.has(MCP_METHOD) ? [`WHEN ${MCP_CALL} THEN 'mcp'`] : []),
  ];
  return branches.length ? `CASE ${branches.join(" ")} ELSE 'function' END` : "'function'";
}

const num = (v: unknown) => Number(v) || 0;
const asKind = (v: unknown): ToolKind => (v === "mcp" || v === "skill" ? v : "function");

// ---- Coverage -----------------------------------------------------------------

export function toolsCoverageSql(stream: string, scope: string, cols: StreamColumns): string {
  const kind = toolKindSql(cols);
  const byKind = toolKinds(cols).flatMap((k) => [
    ...(k === "function"
      ? []
      : [`SUM(CASE WHEN ${kind} = '${k}' THEN 1 ELSE 0 END) AS ${k}_spans`]),
    `approx_distinct(CASE WHEN ${kind} = '${k}' THEN ${TOOL} END) AS ${k}_tools`,
  ]);
  return compactSql(
    `SELECT COUNT(*) AS spans, approx_distinct(${TOOL}) AS tools, ${byKind.join(", ")} ` +
      `FROM ${quoteStream(stream)} WHERE ${toolSourceSql(cols)}${andScope(scope)}`,
  );
}

export interface ToolsCoverage {
  spans: number;
  tools: number;
  /** Share (0-100) of calls; undefined when the stream cannot tell the kind. */
  mcpShare?: number;
  skillShare?: number;
  /** Distinct tools per kind filter; undefined for a kind the stream cannot tell. */
  toolsByKind: Partial<Record<ToolKindFilter, number>>;
}

export function toToolsCoverage(
  hit: Record<string, unknown> | undefined,
  cols: StreamColumns,
): ToolsCoverage {
  const spans = num(hit?.spans);
  const kinds = toolKinds(cols);
  const share = (k: ToolKind) =>
    kinds.includes(k) && spans > 0 ? (100 * num(hit?.[`${k}_spans`])) / spans : undefined;
  return {
    spans,
    tools: num(hit?.tools),
    mcpShare: share("mcp"),
    skillShare: share("skill"),
    toolsByKind: {
      all: num(hit?.tools),
      ...Object.fromEntries(kinds.map((k) => [k, num(hit?.[`${k}_tools`])])),
    },
  };
}

// ---- Tool table -------------------------------------------------------------------

const kindFilterSql = (kind: string, filter: ToolKindFilter) =>
  filter === "all" ? "" : ` AND ${kind} = '${filter}'`;

export function toolTableSql(
  stream: string,
  scope: string,
  cols: StreamColumns,
  filter: ToolKindFilter,
): string {
  const kind = toolKindSql(cols);
  const failed = failureSql(cols);
  const from = quoteStream(stream);
  const spans = `${toolSourceSql(cols)}${andScope(scope)}${kindFilterSql(kind, filter)}`;
  const bySpan =
    `SELECT ${TOOL} AS tool, ${kind} AS kind, COUNT(*) AS calls, ` +
    `SUM(CASE WHEN ${failed} THEN 1 ELSE 0 END) AS failures, ` +
    `approx_percentile_cont(duration, 0.5) AS p50, approx_percentile_cont(duration, 0.95) AS p95, ` +
    `MAX(CASE WHEN ${failed} THEN _timestamp END) AS last_failure ` +
    `FROM ${from} WHERE ${spans} GROUP BY ${groupBy(TOOL, kind)}`;
  // Calls per trace need a per-trace count first; percentiles need the spans, so the two are joined.
  const perTrace =
    `SELECT ${TOOL} AS p_tool, ${kind} AS p_kind, COUNT(*) AS n ` +
    `FROM ${from} WHERE ${spans} GROUP BY ${groupBy("trace_id", TOOL, kind)}`;
  const byTrace =
    `SELECT p_tool AS t_tool, p_kind AS t_kind, COUNT(*) AS traces, MAX(n) AS max_per_trace ` +
    `FROM (${perTrace}) GROUP BY p_tool, p_kind`;
  return limitRanked(
    compactSql(
      `SELECT tool, kind, calls, failures, p50, p95, last_failure, traces, max_per_trace ` +
        `FROM (${bySpan}) AS by_span LEFT JOIN (${byTrace}) AS by_trace ` +
        `ON tool = t_tool AND kind = t_kind ORDER BY calls DESC, tool, kind`,
    ),
  );
}

export interface ToolRow {
  key: string;
  tool: string;
  kind: ToolKind;
  calls: number;
  failures: number;
  /** 0-100. */
  failureRate: number;
  /** µs. */
  p50: number;
  p95: number;
  traces: number;
  callsPerTrace: number;
  maxPerTrace: number;
  /** Undefined when the tool never failed. */
  lastFailure?: number;
}

export const toToolRows = (hits: Array<Record<string, unknown>>): ToolRow[] =>
  hits.map((h) => {
    const tool = String(h.tool ?? "");
    const kind = asKind(h.kind);
    const calls = num(h.calls);
    const failures = num(h.failures);
    const traces = num(h.traces);
    return {
      key: `${tool}|${kind}`,
      tool,
      kind,
      calls,
      failures,
      failureRate: calls ? (100 * failures) / calls : 0,
      p50: num(h.p50),
      p95: num(h.p95),
      traces,
      callsPerTrace: traces ? calls / traces : 0,
      maxPerTrace: num(h.max_per_trace),
      lastFailure: num(h.last_failure) || undefined,
    };
  });

/** Every call a row counted, whatever its outcome. */
export const toolRowSpanSql = (row: Pick<ToolRow, "tool" | "kind">, cols: StreamColumns) =>
  `${toolSourceSql(cols)} AND ${TOOL} = ${sqlLiteral(row.tool)} AND ${toolKindSql(cols)} = '${row.kind}'`;

// ---- Failures by tool and error.type ----------------------------------------------

export function toolFailuresSql(stream: string, scope: string, cols: StreamColumns): string {
  const kind = toolKindSql(cols);
  const { label, byType } = errorLabelSql(cols);
  return limitRanked(
    compactSql(
      `SELECT ${TOOL} AS tool, ${kind} AS kind, ${label} AS label, ${byType} AS by_type, ` +
        `COUNT(*) AS failures, approx_distinct(trace_id) AS traces, MAX(_timestamp) AS last_seen ` +
        `FROM ${quoteStream(stream)} WHERE ${toolSourceSql(cols)} AND ${failureSql(cols)}${andScope(scope)} ` +
        `GROUP BY ${groupBy(TOOL, kind, label, byType)} ` +
        `ORDER BY failures DESC, last_seen DESC, tool, label`,
    ),
  );
}

export interface ToolFailureRow {
  key: string;
  tool: string;
  kind: ToolKind;
  /** `error.type`, or the status message when `byType` is false; "" when neither is reported. */
  label: string;
  byType: boolean;
  failures: number;
  traces: number;
  lastSeen: number;
}

export const toToolFailureRows = (hits: Array<Record<string, unknown>>): ToolFailureRow[] =>
  hits.map((h) => {
    const tool = String(h.tool ?? "");
    const kind = asKind(h.kind);
    const label = String(h.label ?? "");
    const byType = num(h.by_type) === 1;
    return {
      key: `${tool}|${kind}|${byType ? 1 : 0}|${label}`,
      tool,
      kind,
      label,
      byType,
      failures: num(h.failures),
      traces: num(h.traces),
      lastSeen: num(h.last_seen),
    };
  });

export const toolFailureSpanSql = (row: ToolFailureRow, cols: StreamColumns) =>
  `${toolRowSpanSql(row, cols)} AND ${failureSql(cols)} AND ${errorLabelSpanSql(cols, row.label, row.byType)}`;

// ---- Charts -----------------------------------------------------------------------

/** The chart SQL reads MCP calls only when the stream has the MCP column. */
export function toolsPanels(cols: StreamColumns): { calls: LLMPanelDef; p95: LLMPanelDef } {
  const source = toolSourceSql(cols);
  return {
    calls: {
      id: "tools-calls",
      titleKey: "llmInsightsTabs.tools.panels.calls",
      type: "stacked-bar",
      layout: { colSpan: 1 },
      drill: { seriesSql: TOOL },
      query: {
        sql: `
          SELECT histogram(_timestamp, '{{interval}}') as ts, ${TOOL} as tool, COUNT(*) as calls
          FROM {{stream}}
          WHERE ${source}{{scope}}
          GROUP BY ts, ${TOOL}
          ORDER BY ts
        `,
        timeField: "ts",
        seriesField: "tool",
        valueField: "calls",
        seriesLabelKey: "llmInsightsTabs.tools.panels.callsAxis",
        valueFormat: "count",
        topSeries: { n: 10, others: true },
      },
    },
    p95: {
      id: "tools-p95",
      titleKey: "llmInsightsTabs.tools.panels.p95",
      // Percentiles of two tools do not add up, so no "others" series either.
      type: "line",
      layout: { colSpan: 1 },
      drill: { seriesSql: TOOL },
      query: {
        sql: `
          SELECT
            histogram(_timestamp, '{{interval}}') as ts,
            ${TOOL} as tool,
            approx_percentile_cont(duration, 0.95) / 1000.0 as p95
          FROM {{stream}}
          WHERE ${source}{{scope}}
          GROUP BY ts, ${TOOL}
          ORDER BY ts
        `,
        timeField: "ts",
        seriesField: "tool",
        valueField: "p95",
        seriesLabelKey: "llmInsightsTabs.tools.panels.p95Axis",
        valueFormat: "latency-ms",
        topSeries: { n: 10, others: false },
      },
    },
  };
}
