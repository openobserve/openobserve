// Copyright 2026 OpenObserve Inc.

import { describe, it, expect } from "vitest";
import {
  ALL_AGENTS_VALUE,
  agentHealthScope,
  agentOptionKey,
  buildAgentSessionFilter,
  buildAgentTraceFilter,
} from "./llmAgentFilter";
import type { GenAiAgentListItem } from "@/services/gen-ai-agent-mapping.service";

const agentWithId: GenAiAgentListItem = {
  name: "support-agent",
  id: "agent-123",
  source_stream: "prod_traces",
  source_stream_type: "traces",
};

describe("llmAgentFilter", () => {
  // The filter scopes by name, so an option keyed by id would show the same data twice.
  it("keys agent options by stream + name, so two ids under one name are one option", () => {
    expect(agentOptionKey(agentWithId)).toBe("traces/prod_traces/support-agent//");
    expect(agentOptionKey({ ...agentWithId, id: "agent-456" })).toBe(agentOptionKey(agentWithId));
    expect(buildAgentTraceFilter({ ...agentWithId, id: "agent-456" }, "s")).toBe(
      buildAgentTraceFilter(agentWithId, "s"),
    );
  });

  it("returns an empty predicate for no agent / All Agents", () => {
    expect(buildAgentTraceFilter(null, "default")).toBe("");
    expect(buildAgentTraceFilter(undefined, "default")).toBe("");
  });

  it("returns an empty predicate when no stream is given", () => {
    expect(buildAgentTraceFilter(agentWithId, "")).toBe("");
  });

  // agentWithId has no env: it is the env-less variant.
  const ENV_LESS = "(gen_ai_agent_env IS NULL OR gen_ai_agent_env = '')";
  const byName = (v: string) =>
    `(gen_ai_agent_name = ${v} OR ((gen_ai_agent_name IS NULL OR gen_ai_agent_name = '') AND gen_ai_agent_id = ${v}))`;

  it("scopes by the name the picker shows, not the id, so a renamed agent's other name stays out", () => {
    expect(buildAgentTraceFilter(agentWithId, "default")).toBe(
      `${byName("'support-agent'")} AND ${ENV_LESS}`,
    );
  });

  // The agents list names an id-only agent by its id, and its spans carry no name.
  it("falls back to the id column for spans without a name", () => {
    const idOnly = { ...agentWithId, name: "a23ca1dd38a1ff350", id: "a23ca1dd38a1ff350" };
    expect(buildAgentTraceFilter(idOnly, "default")).toBe(
      `${byName("'a23ca1dd38a1ff350'")} AND ${ENV_LESS}`,
    );
  });

  it("scopes an agent with no id by its name (§6.3)", () => {
    expect(buildAgentTraceFilter({ ...agentWithId, id: null }, "default")).toBe(
      `${byName("'support-agent'")} AND ${ENV_LESS}`,
    );
  });

  it("selects a named agent together with its subagents when the stream stores the root agent", () => {
    const agent = { ...agentWithId, id: null, tracks_subagents: true };
    const byName =
      "(gen_ai_agent_name = 'support-agent' OR ((gen_ai_agent_name IS NULL OR gen_ai_agent_name = '') " +
      "AND gen_ai_agent_id = 'support-agent'))";
    const rolledUp = `(gen_ai_root_agent_name = 'support-agent' OR (gen_ai_root_agent_name IS NULL AND ${byName}))`;
    expect(buildAgentTraceFilter(agent, "default")).toBe(`${rolledUp} AND ${ENV_LESS}`);
    // Each optional column is tracked on its own: no owner column drops only the name fallback.
    expect(buildAgentTraceFilter({ ...agent, has_owner_column: false }, "default")).toBe(
      `gen_ai_root_agent_name = 'support-agent' AND ${ENV_LESS}`,
    );
    // No env column drops only the env-less clause and keeps the legacy name fallback.
    expect(buildAgentTraceFilter({ ...agent, has_env_column: false }, "default")).toBe(rolledUp);
    // Neither column: the root alone.
    expect(
      buildAgentTraceFilter(
        { ...agent, has_owner_column: false, has_env_column: false },
        "default",
      ),
    ).toBe("gen_ai_root_agent_name = 'support-agent'");
    // Agents scope by name, so one with an id rolls up the same way.
    expect(buildAgentTraceFilter({ ...agentWithId, tracks_subagents: true }, "default")).toBe(
      `${rolledUp} AND ${ENV_LESS}`,
    );
  });

  it("escapes single quotes in the agent value", () => {
    expect(
      buildAgentTraceFilter({ ...agentWithId, id: null, name: "o'brien" }, "default"),
    ).toContain(byName("'o''brien'"));
  });

  it("adds a version predicate when the agent has a version", () => {
    const where = buildAgentTraceFilter({ ...agentWithId, version: "1.3.0" }, "default");
    expect(where).toContain("gen_ai_agent_name = 'support-agent'");
    expect(where).toContain("gen_ai_agent_version = '1.3.0'");
  });

  it("leaves env open when the agent is scoped to All envs", () => {
    const where = buildAgentTraceFilter({ ...agentWithId, env: ALL_AGENTS_VALUE }, "default");
    expect(where).toContain("gen_ai_agent_name = 'support-agent'");
    expect(where).not.toContain("gen_ai_agent_env");
  });

  it("adds an env predicate when the agent has an env", () => {
    const where = buildAgentTraceFilter({ ...agentWithId, env: "production" }, "default");
    expect(where).toContain("gen_ai_agent_env = 'production'");
    expect(where).not.toContain(ENV_LESS);
  });

  it("scopes an env-less agent row to spans without an env, not every env", () => {
    const where = buildAgentTraceFilter({ ...agentWithId, env: null, version: "2.0" }, "default");
    expect(where).toContain(ENV_LESS);
    expect(where).not.toContain("gen_ai_agent_env = 'production'");
  });

  it("builds a direct agent predicate for session selection", () => {
    expect(buildAgentSessionFilter(agentWithId, "default")).toBe(
      buildAgentTraceFilter(agentWithId, "default"),
    );
  });

  it("keeps the same predicate when the backend uses a custom session field", () => {
    expect(buildAgentSessionFilter(agentWithId, "default", "llm_session_id")).toBe(
      buildAgentTraceFilter(agentWithId, "default"),
    );
  });

  it("returns an empty session predicate when no agent / stream / session field is given", () => {
    expect(buildAgentSessionFilter(null, "default")).toBe("");
    expect(buildAgentSessionFilter(agentWithId, "")).toBe("");
    expect(buildAgentSessionFilter(agentWithId, "default", "")).toBe("");
  });

  it("scopes health by id only for an id-only agent, else by name", () => {
    expect(agentHealthScope(null)).toEqual({});
    expect(agentHealthScope(agentWithId)).toEqual({ agent: "support-agent" });
    expect(agentHealthScope({ ...agentWithId, id: null })).toEqual({ agent: "support-agent" });
    expect(agentHealthScope({ ...agentWithId, name: "a1", id: "a1" })).toEqual({
      agent: "a1",
      agent_id: "a1",
    });
  });

  it("exposes the All Agents sentinel", () => {
    expect(ALL_AGENTS_VALUE).toBe("__all__");
  });
});
