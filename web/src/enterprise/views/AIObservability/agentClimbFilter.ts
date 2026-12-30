import { sqlLiteral } from "@/utils/query/sqlFilterBuilder";
import { UNSET } from "@/enterprise/composables/useAgentScope";

interface AgentVariant {
  env?: string | null;
  version?: string | null;
}

/** The listed span's own env and version; UNSET pins "not set". */
const variantClauses = (variant: AgentVariant): string[] => {
  const clauses: string[] = [];
  const pin = (column: string, value?: string | null) => {
    if (value === UNSET) clauses.push(`(${column} IS NULL OR ${column} = '')`);
    else if (value) clauses.push(`${column} = ${sqlLiteral(value)}`);
  };
  pin("c.gen_ai_agent_version", variant.version);
  pin("c.gen_ai_agent_env", variant.env);
  return clauses;
};

/** Without env and version the output is byte-identical to the old agent-only predicate. */
export const buildAgentClimbFilter = (
  callerExpr: string,
  agent: string | undefined,
  variant: AgentVariant = {},
): string =>
  [agent ? `${callerExpr} = ${sqlLiteral(agent)}` : "1=1", ...variantClauses(variant)].join(
    " AND ",
  );

/** Mirrors the rollup's default `error_detail_fields` (o2-enterprise agent_signals_taxonomy.json). */
export const ERROR_DETAIL_FIELDS = [
  "status_message",
  "error_message",
  "error_type",
  "exception_message",
  "exception_type",
];

/** Only columns the stream has are coalesced, since naming a missing column fails the query. */
export const errorDetailExpr = (columns: ReadonlySet<string>): string | null => {
  const parts = ERROR_DETAIL_FIELDS.filter((f) => columns.has(f)).map((f) => `NULLIF(c.${f}, '')`);
  return parts.length ? `COALESCE(${parts.join(", ")})` : null;
};

/** Levels climbed to a span's owning agent; MUST match the backend rollup (AGENT_INHERIT_DEPTH in processor.rs). */
const AGENT_INHERIT_DEPTH = 4;
const LEVELS = Array.from({ length: AGENT_INHERIT_DEPTH }, (_, i) => i + 1);

/** The nearest agent name up the parent chain, else the service name. Mirrors sql.rs::agent_coalesce. */
export const CALLER_EXPR = `COALESCE(c.gen_ai_agent_name, ${LEVELS.map((k) => `p${k}.gen_ai_agent_name`).join(", ")}, c.service_name)`;

/** The signal's agent, `name` unset when the rollup knows none, and the variant the drawer is scoped to. */
export interface AgentScope extends AgentVariant {
  name?: string;
}

/** The ancestor LEFT JOINs (p1 on c, p2 on p1, …) out of `source`. */
const ancestorJoins = (source: string, traceOf: (previous: string) => string) =>
  LEVELS.map((k) => {
    const previous = k === 1 ? "c" : `p${k - 1}`;
    return `LEFT JOIN "${source}" AS p${k} ON ${previous}.reference_parent_span_id = p${k}.span_id AND ${traceOf(previous)}.trace_id = p${k}.trace_id`;
  }).join(" ");

/** The listed spans `c`, with their ancestors p1 to p4 only when a named agent has to be matched. */
const listedSpans = (stream: string, spans: string, agent: AgentScope, message?: string) => {
  const listed = [spans, ...variantClauses(agent)].join(" AND ");
  // A stream can lack the agent column, so a query for no agent must not name it.
  if (!agent.name) return { cte: "", from: `FROM "${stream}" AS c WHERE ${listed}`, message };
  const link = ["trace_id", "span_id", "reference_parent_span_id", "gen_ai_agent_name"];
  // Utf8 copies the strings, where the scan's string views would keep its whole buffers in memory.
  const ancestors = link.map((name) => `arrow_cast(s.${name}, 'Utf8') AS ${name}`).join(", ");
  const own = [...link, "service_name"].map((name) => `c.${name}`);
  if (message) own.push(`${message} AS message`);
  return {
    // A span naming its own agent needs no ancestor, and an ancestor can be of another variant than the span.
    // The server can keep one right-hand row per join key, so that side holds trace ids and never the spans.
    cte:
      `WITH "${stream}_spans" AS (SELECT ${ancestors} FROM "${stream}" AS s ` +
      `JOIN (SELECT c.trace_id FROM "${stream}" AS c WHERE ${listed} AND c.gen_ai_agent_name IS NULL GROUP BY c.trace_id) AS t ` +
      `ON s.trace_id = t.trace_id) `,
    // DISTINCT adds a left-side aggregate, preventing JoinReorderRule's aggregate-based swap, which can exceed the server's memory limit.
    // Joined on c's trace, not the previous level's: rows without a parent would all hash to one partition on NULL.
    from:
      `FROM (SELECT DISTINCT ${own.join(", ")} FROM "${stream}" AS c WHERE ${listed}) AS c ` +
      `${ancestorJoins(`${stream}_spans`, () => "c")} WHERE ${CALLER_EXPR} = ${sqlLiteral(agent.name)}`,
    message: "c.message",
  };
};

const FAILED = "c.span_status = 'ERROR'";

/** Counts distinct spans, because the ancestor LEFT JOINs repeat a child row per duplicate parent. */
export const failureErrorsSql = (stream: string, agent: AgentScope, detail: string): string => {
  const { cte, from, message } = listedSpans(stream, FAILED, agent, detail);
  return `${cte}SELECT ${message} AS message, COUNT(DISTINCT c.span_id) AS occurrences, approx_distinct(c.trace_id) AS traces ${from} AND ${message} IS NOT NULL GROUP BY ${message} ORDER BY occurrences DESC LIMIT 20`;
};

export const failureTracesSql = (stream: string, agent: AgentScope): string => {
  const { cte, from } = listedSpans(stream, FAILED, agent);
  return `${cte}SELECT c.trace_id AS trace_id, COUNT(DISTINCT c.span_id) AS spans ${from} GROUP BY c.trace_id ORDER BY spans DESC LIMIT 50`;
};

/** Distinct span ids, so duplicated traces or ancestors do not multiply the repeats. */
export const loopTracesSql = (stream: string, agent: AgentScope, tool: string): string => {
  const calls = `c.gen_ai_tool_name = ${sqlLiteral(tool)} AND c.gen_ai_operation_name = 'execute_tool'`;
  const { cte, from } = listedSpans(stream, calls, agent);
  return `${cte}SELECT c.trace_id AS trace_id, COUNT(DISTINCT c.span_id) AS repeats ${from} GROUP BY c.trace_id ORDER BY repeats DESC LIMIT 50`;
};

/** The traces driving the agent's spend. Its sum repeats a span's cost per duplicate ancestor. */
export const costTracesSql = (stream: string, agent: AgentScope): string =>
  `SELECT c.trace_id AS trace_id, ROUND(SUM(c.gen_ai_usage_cost), 4) AS cost, SUM(c.gen_ai_usage_total_tokens) AS tokens FROM "${stream}" AS c ${ancestorJoins(stream, (previous) => previous)} WHERE ${buildAgentClimbFilter(CALLER_EXPR, agent.name, agent)} AND c.gen_ai_usage_cost IS NOT NULL GROUP BY c.trace_id ORDER BY cost DESC LIMIT 50`;
