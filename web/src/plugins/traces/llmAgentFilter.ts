// Copyright 2026 OpenObserve Inc.
//
// Agent filtering for the LLM Insights dashboard.
//
// When an agent is selected on the LLM Insights dashboard, every query against
// the agent's source trace stream can be scoped directly to that agent. Ingest
// writes the canonical gen_ai_agent_id / gen_ai_agent_name fields onto spans, so
// the dashboard does not need to resolve matching trace ids with a subquery.

import type { GenAiAgentListItem } from "@/services/gen-ai-agent-mapping.service";
import { sqlLiteral } from "@/utils/query/sqlFilterBuilder";

/** Sentinel option value for the "All Agents" selection (no filter). */
export const ALL_AGENTS_VALUE = "__all__";

/**
 * Stable identity key for an agent option, scoped by stream. It names the
 * agent by name, as buildAgentTraceFilter scopes by name: two ids under one
 * name are one option, never two that show the same data.
 */
export function agentOptionKey(agent: GenAiAgentListItem): string {
  // env/version are identity dimensions: the same name in the same stream
  // but a different env or version is a distinct, separately selectable option
  // (that is what makes version comparison possible). Keep them in the key.
  return `${agent.source_stream_type}/${agent.source_stream}/${agent.name}/${
    agent.env ?? ""
  }/${agent.version ?? ""}`;
}

/**
 * Build the source-stream agent predicate for LLM Insights queries.
 * Returns the bare predicate (no leading `AND`/`WHERE`) so call sites can splice
 * it where appropriate, or an empty string when no agent is selected.
 *
 *   (gen_ai_agent_name = '<name>' OR ((gen_ai_agent_name IS NULL OR gen_ai_agent_name = '') AND gen_ai_agent_id = '<name>'))
 *
 * An agent whose stream tracks subagents also selects their spans, which name it in
 * gen_ai_root_agent_name; spans stored before that column existed match by name.
 */
export function buildAgentTraceFilter(
  agent: GenAiAgentListItem | null | undefined,
  streamName: string,
): string {
  if (!agent || !streamName || !agent.name) return "";
  const clauses = [buildAgentIdentityFilter(agent.name, agent)];
  // env/version filter on the CANONICAL columns the registry writes back onto
  // every discovered span (gen_ai_agent_env / gen_ai_agent_version) — stable
  // regardless of which source attribute the value came from, mirroring how the
  // agent identity filters on canonical gen_ai_agent_name above.
  if (agent.version) {
    clauses.push(`gen_ai_agent_version = ${sqlLiteral(agent.version)}`);
  }
  // An env-less registry row is its own variant, separate from the same version's env'd rows; "All" envs adds no env clause.
  if (agent.env !== ALL_AGENTS_VALUE) {
    if (agent.env) {
      clauses.push(`gen_ai_agent_env = ${sqlLiteral(agent.env)}`);
    } else if (agent.has_env_column !== false) {
      clauses.push("(gen_ai_agent_env IS NULL OR gen_ai_agent_env = '')");
    }
  }
  return clauses.join(" AND ");
}

/**
 * The agent-name part of buildAgentTraceFilter: the agent's own spans, plus its subagents'
 * when `agent` (the listed agent, when known) says its stream stores the root agent.
 */
export function buildAgentIdentityFilter(
  agentName: string,
  agent?: Pick<GenAiAgentListItem, "tracks_subagents" | "has_owner_column"> | null,
): string {
  // The picker shows names, and one id can carry several (a renamed agent): scoping by id would mix them under one name.
  const name = sqlLiteral(agentName);
  // An id-only agent is listed under its id as the name, and ingest writes no name onto its spans.
  const byName = `(gen_ai_agent_name = ${name} OR ((gen_ai_agent_name IS NULL OR gen_ai_agent_name = '') AND gen_ai_agent_id = ${name}))`;
  if (!agent || agent.tracks_subagents !== true) return byName;
  // A destination holding only subagent spans may have no owner column to name.
  return agent.has_owner_column === false
    ? `gen_ai_root_agent_name = ${name}`
    : `(gen_ai_root_agent_name = ${name} OR (gen_ai_root_agent_name IS NULL AND ${byName}))`;
}

/**
 * The data-health endpoint's agent scope, closest to buildAgentTraceFilter's
 * name-with-id-fallback: the endpoint matches a single column (the id when one
 * is sent), so only an id-only agent, listed under its id, is matched by id.
 */
export function agentHealthScope(agent: GenAiAgentListItem | null | undefined): {
  agent?: string;
  agent_id?: string;
} {
  if (!agent?.name) return {};
  return agent.id && agent.id === agent.name
    ? { agent: agent.name, agent_id: agent.id }
    : { agent: agent.name };
}

/** Spans of one env across every agent; `unset` matches agents that report none. */
export function buildEnvTraceFilter(env: string, unset: string): string {
  return env === unset
    ? "(gen_ai_agent_env IS NULL OR gen_ai_agent_env = '')"
    : `gen_ai_agent_env = ${sqlLiteral(env)}`;
}

/**
 * Build the agent predicate used to select a page of LLM sessions. The backend
 * applies this predicate only while choosing session ids, then runs the final
 * rollup over every span in those sessions. A direct predicate therefore keeps
 * full-conversation totals without the previous session-membership subquery.
 */
export function buildAgentSessionFilter(
  agent: GenAiAgentListItem | null | undefined,
  streamName: string,
  sessionField = "gen_ai_conversation_id",
): string {
  if (!sessionField) return "";
  return buildAgentTraceFilter(agent, streamName);
}
