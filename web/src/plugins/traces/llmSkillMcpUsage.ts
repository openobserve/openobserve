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

// Skill loads and MCP tool calls are read from span attributes at query time. NULL and '' both mean absent, and a column the stream lacks is never referenced.

import { traceUsageSum } from "./llmAttribution";
import { sqlLiteral } from "@/utils/query/sqlFilterBuilder";
import { quoteStream } from "@/composables/firstEvent/confirmQuery";

export type UsageDim = "skill" | "mcpServer" | "mcpTool";
export type UsageSort = "calls" | "tokens";

/** Rows the card shows; the query fetches one more to know there are others. */
export const USAGE_ROWS = 20;

/** The span attribute each dimension is read from (for the empty-state text). */
export const USAGE_ATTRIBUTES: Record<UsageDim, string> = {
  skill: "gen_ai.skill.name",
  mcpServer: "mcp.method.name",
  mcpTool: "mcp.method.name",
};

/** Which optional columns the stream has. */
export interface UsageColumns {
  skillName: boolean;
  skillResource: boolean;
  skillSource: boolean;
  mcpMethod: boolean;
  toolName: boolean;
  serverAddress: boolean;
  serverPort: boolean;
  errorType: boolean;
}

export function usageColumns(schema: Array<{ name?: string }>): UsageColumns {
  const names = new Set(schema.map((f) => f?.name));
  return {
    skillName: names.has("gen_ai_skill_name"),
    skillResource: names.has("gen_ai_skill_resource_name"),
    skillSource: names.has("gen_ai_skill_source_uri"),
    mcpMethod: names.has("mcp_method_name"),
    toolName: names.has("gen_ai_tool_name"),
    serverAddress: names.has("server_address"),
    serverPort: names.has("server_port"),
    errorType: names.has("error_type"),
  };
}

/** Whether the column a dimension is read from exists; without it no query is sent. */
export const usageDimAvailable = (dim: UsageDim, cols: UsageColumns) =>
  dim === "skill" ? cols.skillName : cols.mcpMethod;

const set = (column: string) => `(${column} IS NOT NULL AND ${column} != '')`;
const unset = (column: string) => `(${column} IS NULL OR ${column} = '')`;
const all = (...terms: string[]) => terms.join(" AND ");
const where = (scope: string) => (scope ? ` WHERE ${scope}` : "");
const EXECUTE_TOOL = "gen_ai_operation_name = 'execute_tool'";

export const usageFailureSql = (cols: UsageColumns) =>
  cols.errorType ? `(span_status = 'ERROR' OR ${set("error_type")})` : "span_status = 'ERROR'";

const okSql = (cols: UsageColumns) =>
  all(
    "(span_status IS NULL OR span_status != 'ERROR')",
    ...(cols.errorType ? [unset("error_type")] : []),
  );

/** A resource read sent without its resource name looks like a load, and counts as one. */
const skillLoadSql = (cols: UsageColumns) =>
  all(
    set("gen_ai_skill_name"),
    ...(cols.skillResource ? [unset("gen_ai_skill_resource_name")] : []),
    EXECUTE_TOOL,
  );

/** Every span a skill row counts: a load or a resource read, whatever its outcome. */
const skillSpanSql = (cols: UsageColumns) =>
  all(
    set("gen_ai_skill_name"),
    `(${cols.skillResource ? `${set("gen_ai_skill_resource_name")} OR ` : ""}${EXECUTE_TOOL})`,
  );

const skillReadSql = (cols: UsageColumns) =>
  cols.skillResource ? all(set("gen_ai_skill_name"), set("gen_ai_skill_resource_name")) : "false";

/** The span_kind test drops the SERVER-side span of the same call. */
const MCP_CALL =
  "(mcp_method_name = 'tools/call' AND (span_kind IS NULL OR CAST(span_kind AS VARCHAR) != '2'))";

const serverSql = (cols: UsageColumns) => {
  if (!cols.serverAddress) return "''";
  const port = cols.serverPort
    ? ` || CASE WHEN ${set("CAST(server_port AS VARCHAR)")} THEN ':' || CAST(server_port AS VARCHAR) ELSE '' END`
    : "";
  return `CASE WHEN ${set("server_address")} THEN server_address${port} ELSE '' END`;
};

const toolSql = (cols: UsageColumns) => (cols.toolName ? "COALESCE(gen_ai_tool_name, '')" : "''");

/** The span expressions that make up a row's key, by dimension. */
function keySql(dim: UsageDim, cols: UsageColumns): Array<[alias: string, expr: string]> {
  if (dim === "skill") return [["skill", "gen_ai_skill_name"]];
  return dim === "mcpServer"
    ? [["server", serverSql(cols)]]
    : [
        ["server", serverSql(cols)],
        ["tool", toolSql(cols)],
      ];
}

const count = (predicate: string) => `SUM(CASE WHEN ${predicate} THEN 1 ELSE 0 END)`;

/** One row per (trace, key): its successful loads or calls, failed ones, and resource reads of any outcome. */
function perTraceKeySql(stream: string, dim: UsageDim, scope: string, cols: UsageColumns): string {
  const keys = keySql(dim, cols);
  const ok = okSql(cols);
  const failed = usageFailureSql(cols);
  const counted =
    dim === "skill"
      ? [
          `${count(all(skillLoadSql(cols), ok))} AS n_ok`,
          `${count(all(skillLoadSql(cols), failed))} AS n_failed`,
          `${count(skillReadSql(cols))} AS n_reads`,
        ]
      : [`${count(ok)} AS n_ok`, `${count(failed)} AS n_failed`];
  const spans = dim === "skill" ? skillSpanSql(cols) : MCP_CALL;
  return (
    `SELECT trace_id AS u_trace, ${keys.map(([alias, expr]) => `${expr} AS ${alias}`).join(", ")}, ` +
    `${counted.join(", ")} FROM ${quoteStream(stream)}` +
    `${where(scope ? `(${scope}) AND ${spans}` : spans)} ` +
    `GROUP BY trace_id, ${keys.map(([, expr]) => expr).join(", ")}`
  );
}

/** Every trace's usage, counted as the page's other panels count it. */
function perTraceUsageSql(stream: string, scope: string): string {
  return (
    `SELECT trace_id AS t_trace, ${traceUsageSum("gen_ai_usage_total_tokens")} AS tokens ` +
    `FROM ${quoteStream(stream)}${where(scope)} ` +
    `GROUP BY trace_id`
  );
}

/** A skill's source is not part of its identity; one name can carry several. */
function skillSourcesSql(stream: string, scope: string): string {
  const spans = all(set("gen_ai_skill_name"), set("gen_ai_skill_source_uri"));
  return (
    `SELECT gen_ai_skill_name AS s_skill, MIN(gen_ai_skill_source_uri) AS source_uri, ` +
    `COUNT(DISTINCT gen_ai_skill_source_uri) AS source_uris FROM ${quoteStream(stream)}` +
    `${where(scope ? `(${scope}) AND ${spans}` : spans)} GROUP BY gen_ai_skill_name`
  );
}

/**
 * Rows for one dimension, or null when the stream lacks the column it is read from.
 * `tokens` sums the usage of traces with a successful call, once each. Ingest stores 0 for a span that
 * reported none, so a trace with no usage is unknown (`token_traces`), not 0.
 */
export function usageSql(
  stream: string,
  dim: UsageDim,
  sort: UsageSort,
  scope: string,
  cols: UsageColumns,
): string | null {
  if (!usageDimAvailable(dim, cols)) return null;
  const keys = keySql(dim, cols).map(([alias]) => alias);
  const withSources = dim === "skill" && cols.skillSource;
  const measures = [
    "SUM(n_ok) AS calls",
    "SUM(n_failed) AS failed",
    ...(dim === "skill" ? ["SUM(n_reads) AS reads"] : []),
    "SUM(CASE WHEN n_ok > 0 THEN 1 ELSE 0 END) AS traces",
    "SUM(CASE WHEN n_ok > 0 AND tokens > 0 THEN tokens END) AS tokens",
    "SUM(CASE WHEN n_ok > 0 AND tokens > 0 THEN 1 ELSE 0 END) AS token_traces",
    ...(withSources ? ["MIN(source_uri) AS source_uri", "MAX(source_uris) AS source_uris"] : []),
  ];
  const sources = withSources
    ? ` LEFT JOIN (${skillSourcesSql(stream, scope)}) AS sources ON skill = s_skill`
    : "";
  // The search layer ignores ORDER BY on an expression, so the sort is by output alias; null tokens go last.
  const order = sort === "calls" ? "calls DESC" : "tokens DESC NULLS LAST, calls DESC";
  return (
    `SELECT ${[...keys, ...measures].join(", ")} FROM (${perTraceKeySql(stream, dim, scope, cols)}) ` +
    `LEFT JOIN (${perTraceUsageSql(stream, scope)}) AS usage ON u_trace = t_trace${sources} ` +
    `GROUP BY ${keys.join(", ")} ORDER BY ${order}, ${keys.join(", ")} LIMIT ${USAGE_ROWS + 1}`
  );
}

/**
 * One row of the window's totals: the denominators the coverage line reads.
 * A trace counts for a kind when it has a successful load or call of it.
 */
export function usageCoverageSql(stream: string, scope: string, cols: UsageColumns): string {
  const ok = okSql(cols);
  const toolSpan = cols.mcpMethod ? `(${EXECUTE_TOOL} OR ${MCP_CALL})` : EXECUTE_TOOL;
  const per: Record<string, string> = {
    tool_spans: count(toolSpan),
    skill_spans: cols.skillName ? count(all(EXECUTE_TOOL, set("gen_ai_skill_name"))) : "0",
    skill_other: cols.skillName
      ? count(
          all(
            set("gen_ai_skill_name"),
            ...(cols.skillResource ? [unset("gen_ai_skill_resource_name")] : []),
            `(gen_ai_operation_name IS NULL OR gen_ai_operation_name != 'execute_tool')`,
          ),
        )
      : "0",
    mcp_spans: cols.mcpMethod ? count(MCP_CALL) : "0",
    skill_ok: cols.skillName ? count(all(skillLoadSql(cols), ok)) : "0",
    mcp_ok: cols.mcpMethod ? count(all(MCP_CALL, ok)) : "0",
  };
  const perTrace = Object.entries(per).map(([alias, expr]) => `${expr} AS ${alias}`);
  const inTraces = (kind: "skill" | "mcp") => [
    `SUM(CASE WHEN ${kind}_ok > 0 THEN 1 ELSE 0 END) AS ${kind}_traces`,
    `SUM(CASE WHEN ${kind}_ok > 0 THEN tokens ELSE 0 END) AS ${kind}_tokens`,
    `SUM(CASE WHEN ${kind}_ok > 0 AND tokens > 0 THEN 1 ELSE 0 END) AS ${kind}_token_traces`,
  ];
  return (
    `SELECT COUNT(*) AS traces, SUM(tokens) AS tokens, ` +
    `SUM(CASE WHEN tokens > 0 THEN 1 ELSE 0 END) AS token_traces, SUM(tool_spans) AS tool_spans, ` +
    `SUM(skill_spans) AS skill_spans, SUM(skill_other) AS skill_other, ` +
    `SUM(mcp_spans) AS mcp_spans, ${[...inTraces("skill"), ...inTraces("mcp")].join(", ")} FROM (` +
    `SELECT trace_id, ${traceUsageSum("gen_ai_usage_total_tokens")} AS tokens, ` +
    `${perTrace.join(", ")} FROM ${quoteStream(stream)}` +
    `${where(scope)} GROUP BY trace_id)`
  );
}

/** The row a drill starts from: only the fields its dimension uses are read. */
export interface UsageRowKey {
  skill?: string;
  server?: string;
  tool?: string;
}

/** Every span the row counts, whatever its outcome: loads and calls, and a skill's resource reads. */
export function usageSpanSql(dim: UsageDim, row: UsageRowKey, cols: UsageColumns): string {
  if (dim === "skill") {
    return all(skillSpanSql(cols), `gen_ai_skill_name = ${sqlLiteral(row.skill ?? "")}`);
  }
  return all(
    MCP_CALL,
    `${serverSql(cols)} = ${sqlLiteral(row.server ?? "")}`,
    ...(dim === "mcpTool" ? [`${toolSql(cols)} = ${sqlLiteral(row.tool ?? "")}`] : []),
  );
}

export interface UsageRow extends UsageRowKey {
  calls: number;
  failed: number;
  reads: number;
  traces: number;
  tokens: number;
  /** Successful traces that reported token usage; 0 means tokens are unknown, fewer than `traces` means a lower bound. */
  tokenTraces: number;
  /** One source for the name; more than one means the name is shared. */
  sourceUri: string;
  sourceUris: number;
}

const num = (value: unknown) => Number(value) || 0;

/** `tokens` is only meaningful when `tokenTraces` is above 0. */
export function toUsageRows(
  hits: Array<Record<string, unknown>>,
  dim: UsageDim,
): { rows: UsageRow[]; more: boolean } {
  return {
    rows: hits.slice(0, USAGE_ROWS).map((h) => ({
      ...(dim === "skill" ? { skill: String(h.skill ?? "") } : { server: String(h.server ?? "") }),
      ...(dim === "mcpTool" ? { tool: String(h.tool ?? "") } : {}),
      calls: num(h.calls),
      failed: num(h.failed),
      reads: num(h.reads),
      traces: num(h.traces),
      tokens: num(h.tokens),
      tokenTraces: num(h.token_traces),
      sourceUri: String(h.source_uri ?? ""),
      sourceUris: num(h.source_uris),
    })),
    more: hits.length > USAGE_ROWS,
  };
}

export interface UsageCoverage {
  traces: number;
  tokens: number;
  /** Traces whose usage was reported at all; 0 means no token telemetry in the window. */
  tokenTraces: number;
  toolSpans: number;
  skillSpans: number;
  skillOther: number;
  mcpSpans: number;
  skillTraces: number;
  skillTokens: number;
  skillTokenTraces: number;
  mcpTraces: number;
  mcpTokens: number;
  mcpTokenTraces: number;
}

export function toUsageCoverage(hit: Record<string, unknown> | undefined): UsageCoverage | null {
  if (!hit) return null;
  return {
    traces: num(hit.traces),
    tokens: num(hit.tokens),
    tokenTraces: num(hit.token_traces),
    toolSpans: num(hit.tool_spans),
    skillSpans: num(hit.skill_spans),
    skillOther: num(hit.skill_other),
    mcpSpans: num(hit.mcp_spans),
    skillTraces: num(hit.skill_traces),
    skillTokens: num(hit.skill_tokens),
    skillTokenTraces: num(hit.skill_token_traces),
    mcpTraces: num(hit.mcp_traces),
    mcpTokens: num(hit.mcp_tokens),
    mcpTokenTraces: num(hit.mcp_token_traces),
  };
}
