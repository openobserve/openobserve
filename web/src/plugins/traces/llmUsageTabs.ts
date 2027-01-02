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

// The MCP and Skills tabs: what they add to the usage ranking (llmSkillMcpUsage.ts), on the same detection rules.

import { sqlLiteral } from "@/utils/query/sqlFilterBuilder";
import { quoteStream } from "@/composables/firstEvent/confirmQuery";
import type { LLMPanelDef } from "./config/llmInsightsPanels";
import { andScope, isSet, limitRanked } from "./llmInsightsTabs";
import {
  MCP_CALL,
  okSql,
  serverSql,
  skillLoadSql,
  skillReadSql,
  toolSql,
  usageFailureSql,
  type UsageColumns,
  type UsageRow,
} from "./llmSkillMcpUsage";

export type UsageKind = "mcp" | "skills";

/** Tools fetched for the server rows' children; a server's tools past this are cut and the table says so. */
export const MCP_TOOL_ROWS = 200;

const num = (value: unknown) => Number(value) || 0;
/** A percentile with no spans behind it is unknown, not 0. */
const optional = (value: unknown) =>
  value === null || value === undefined || value === "" ? null : Number(value);

/** The error type of a failed span; '' when the stream or the span does not report one. */
export const errorTypeSql = (cols: UsageColumns) =>
  cols.errorType ? `CASE WHEN ${isSet("error_type")} THEN error_type ELSE '' END` : "''";

/** Per server (or per server and tool): duration percentiles, distinct tools, last call. */
export function mcpStatsSql(
  stream: string,
  scope: string,
  cols: UsageColumns,
  byTool: boolean,
): string {
  const keys: Array<[string, string]> = [["server", serverSql(cols)]];
  if (byTool) keys.push(["tool", toolSql(cols)]);
  return (
    `SELECT ${keys.map(([alias, expr]) => `${expr} AS ${alias}`).join(", ")}, ` +
    `approx_percentile_cont(duration, 0.5) / 1000.0 AS p50, ` +
    `approx_percentile_cont(duration, 0.95) / 1000.0 AS p95, ` +
    `approx_distinct(${toolSql(cols)}) AS tools, MAX(_timestamp) AS last_seen ` +
    `FROM ${quoteStream(stream)} WHERE ${MCP_CALL}${andScope(scope)} ` +
    `GROUP BY ${keys.map(([, expr]) => expr).join(", ")}`
  );
}

/** Per skill: when it last loaded successfully. */
export function skillStatsSql(stream: string, scope: string, cols: UsageColumns): string {
  return (
    `SELECT gen_ai_skill_name AS skill, MAX(_timestamp) AS last_seen ` +
    `FROM ${quoteStream(stream)} WHERE ${skillLoadSql(cols)} AND ${okSql(cols)}${andScope(scope)} ` +
    `GROUP BY gen_ai_skill_name`
  );
}

export interface UsageStats {
  p50: number | null;
  p95: number | null;
  tools: number;
  lastSeen: number | null;
}

export type StatRow = UsageRow & UsageStats & { key: string };

export const usageKey = (r: { skill?: string; server?: string; tool?: string }) =>
  `${r.skill ?? ""}|${r.server ?? ""}|${r.tool ?? ""}`;

/** Joins the stats onto the ranked rows by key; a row without stats keeps them unknown. */
export function withStats(rows: UsageRow[], hits: Array<Record<string, unknown>>): StatRow[] {
  const byKey = new Map(
    hits.map((h) => [
      usageKey({
        skill: h.skill === undefined ? undefined : String(h.skill ?? ""),
        server: h.server === undefined ? undefined : String(h.server ?? ""),
        tool: h.tool === undefined ? undefined : String(h.tool ?? ""),
      }),
      h,
    ]),
  );
  return rows.map((r) => {
    const key = usageKey(r);
    const h = byKey.get(key);
    return {
      ...r,
      key,
      p50: optional(h?.p50),
      p95: optional(h?.p95),
      tools: num(h?.tools),
      lastSeen: optional(h?.last_seen),
    };
  });
}

export type ServerRow = StatRow & { children?: StatRow[] };

/** Each server row gets its tools, in their ranked order. */
export function serversWithTools(servers: StatRow[], tools: StatRow[]): ServerRow[] {
  const byServer = new Map<string, StatRow[]>();
  for (const tool of tools) {
    const list = byServer.get(tool.server ?? "") ?? [];
    list.push(tool);
    byServer.set(tool.server ?? "", list);
  }
  return servers.map((s) => {
    const children = byServer.get(s.server ?? "");
    return children?.length ? { ...s, children } : s;
  });
}

/** The spans a row counts that failed, with a given error type. */
function failedOf(kind: UsageKind, cols: UsageColumns): string {
  const spans = kind === "mcp" ? MCP_CALL : skillLoadSql(cols);
  return `${spans} AND ${usageFailureSql(cols)}`;
}

/** Failed MCP calls or skill loads, by server or skill and error type. */
export function usageFailuresSql(
  stream: string,
  kind: UsageKind,
  scope: string,
  cols: UsageColumns,
): string {
  const key = kind === "mcp" ? serverSql(cols) : "gen_ai_skill_name";
  const alias = kind === "mcp" ? "server" : "skill";
  const error = errorTypeSql(cols);
  return limitRanked(
    `SELECT ${key} AS ${alias}, ${error} AS error_type_value, COUNT(*) AS failed, ` +
      `approx_distinct(trace_id) AS traces, MAX(_timestamp) AS last_seen ` +
      `FROM ${quoteStream(stream)} WHERE ${failedOf(kind, cols)}${andScope(scope)} ` +
      `GROUP BY ${key}, ${error} ORDER BY failed DESC, last_seen DESC`,
  );
}

export function usageFailureSpanSql(
  kind: UsageKind,
  row: { skill?: string; server?: string; errorType: string },
  cols: UsageColumns,
): string {
  const key =
    kind === "mcp"
      ? `${serverSql(cols)} = ${sqlLiteral(row.server ?? "")}`
      : `gen_ai_skill_name = ${sqlLiteral(row.skill ?? "")}`;
  return `${failedOf(kind, cols)} AND ${key} AND ${errorTypeSql(cols)} = ${sqlLiteral(row.errorType)}`;
}

export interface FailureRow {
  key: string;
  skill?: string;
  server?: string;
  errorType: string;
  failed: number;
  traces: number;
  lastSeen: number | null;
}

export function toFailureRows(hits: Array<Record<string, unknown>>, kind: UsageKind): FailureRow[] {
  return hits.map((h) => {
    const name = String((kind === "mcp" ? h.server : h.skill) ?? "");
    const errorType = String(h.error_type_value ?? "");
    return {
      key: `${name}|${errorType}`,
      ...(kind === "mcp" ? { server: name } : { skill: name }),
      errorType,
      failed: num(h.failed),
      traces: num(h.traces),
      lastSeen: optional(h.last_seen),
    };
  });
}

/** Resource reads per skill and resource; null when the stream has no resource column. */
export function skillResourcesSql(
  stream: string,
  scope: string,
  cols: UsageColumns,
): string | null {
  if (!cols.skillResource) return null;
  return limitRanked(
    `SELECT gen_ai_skill_name AS skill, gen_ai_skill_resource_name AS resource, COUNT(*) AS reads, ` +
      `SUM(CASE WHEN ${usageFailureSql(cols)} THEN 1 ELSE 0 END) AS failed, ` +
      `approx_distinct(trace_id) AS traces ` +
      `FROM ${quoteStream(stream)} WHERE ${skillReadSql(cols)}${andScope(scope)} ` +
      `GROUP BY gen_ai_skill_name, gen_ai_skill_resource_name ORDER BY reads DESC, skill, resource`,
  );
}

export const skillResourceSpanSql = (
  row: { skill: string; resource: string },
  cols: UsageColumns,
) =>
  `${skillReadSql(cols)} AND gen_ai_skill_name = ${sqlLiteral(row.skill)} AND ` +
  `gen_ai_skill_resource_name = ${sqlLiteral(row.resource)}`;

/** Successful loads per agent and skill; null without agent identity on the spans. */
export function skillsByAgentSql(
  stream: string,
  scope: string,
  cols: UsageColumns,
  hasAgentName: boolean,
): string | null {
  if (!hasAgentName) return null;
  return limitRanked(
    `SELECT gen_ai_agent_name AS agent, gen_ai_skill_name AS skill, COUNT(*) AS loads, ` +
      `approx_distinct(trace_id) AS traces ` +
      `FROM ${quoteStream(stream)} WHERE ${skillLoadSql(cols)} AND ${okSql(cols)} AND ` +
      `${isSet("gen_ai_agent_name")}${andScope(scope)} ` +
      `GROUP BY gen_ai_agent_name, gen_ai_skill_name ORDER BY loads DESC, agent, skill`,
  );
}

export const skillAgentSpanSql = (row: { agent: string; skill: string }, cols: UsageColumns) =>
  `${skillLoadSql(cols)} AND gen_ai_skill_name = ${sqlLiteral(row.skill)} AND ` +
  `gen_ai_agent_name = ${sqlLiteral(row.agent)}`;

/** Calls and p95 duration over time, by server. A click lists the traces with an MCP call to that server. */
export function mcpPanels(cols: UsageColumns, notReported: string): LLMPanelDef[] {
  // Calls without a server share one labelled series.
  const series = `COALESCE(NULLIF(${serverSql(cols)}, ''), ${sqlLiteral(notReported)})`;
  const drill = { seriesSql: `CASE WHEN ${MCP_CALL} THEN ${series} END` };
  return [
    {
      id: "mcp-calls",
      titleKey: "llmInsightsTabs.mcp.callsOverTime",
      type: "stacked-bar",
      layout: { colSpan: 1 },
      drill,
      query: {
        sql: `
          SELECT histogram(_timestamp, '{{interval}}') AS ts, ${series} AS server, COUNT(*) AS calls
          FROM {{stream}}
          WHERE ${MCP_CALL}{{scope}}
          GROUP BY ts, ${series}
          ORDER BY ts
        `,
        timeField: "ts",
        seriesField: "server",
        valueField: "calls",
        seriesLabelKey: "llmInsightsTabs.mcp.columns.calls",
        valueFormat: "count",
        topSeries: { n: 10, others: true },
      },
    },
    {
      id: "mcp-p95",
      titleKey: "llmInsightsTabs.mcp.p95OverTime",
      type: "line",
      layout: { colSpan: 1 },
      drill,
      query: {
        sql: `
          SELECT histogram(_timestamp, '{{interval}}') AS ts, ${series} AS server,
            approx_percentile_cont(duration, 0.95) / 1000.0 AS p95
          FROM {{stream}}
          WHERE ${MCP_CALL}{{scope}}
          GROUP BY ts, ${series}
          ORDER BY ts
        `,
        timeField: "ts",
        seriesField: "server",
        valueField: "p95",
        seriesLabelKey: "llmInsightsTabs.mcp.columns.p95",
        valueFormat: "latency-ms",
        topSeries: { n: 10, others: false },
      },
    },
  ];
}

/** Successful loads over time for the top skills. */
export function skillPanels(cols: UsageColumns): LLMPanelDef[] {
  const loads = `${skillLoadSql(cols)} AND ${okSql(cols)}`;
  return [
    {
      id: "skills-loads",
      titleKey: "llmInsightsTabs.skills.loadsOverTime",
      type: "stacked-bar",
      layout: { colSpan: 1 },
      drill: { seriesSql: `CASE WHEN ${skillLoadSql(cols)} THEN gen_ai_skill_name END` },
      query: {
        sql: `
          SELECT histogram(_timestamp, '{{interval}}') AS ts, gen_ai_skill_name AS skill, COUNT(*) AS loads
          FROM {{stream}}
          WHERE ${loads}{{scope}}
          GROUP BY ts, gen_ai_skill_name
          ORDER BY ts
        `,
        timeField: "ts",
        seriesField: "skill",
        valueField: "loads",
        seriesLabelKey: "llmInsightsTabs.skills.columns.loads",
        valueFormat: "count",
        topSeries: { n: 10, others: true },
      },
    },
  ];
}
