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

import { describe, expect, it } from "vitest";
import { raw } from "@/types/i18n";
import type { GenAiAgentListItem } from "@/services/gen-ai-agent-mapping.service";
import { ALL_AGENTS_VALUE } from "@/plugins/traces/llmAgentFilter";
import {
  UNSET,
  agentStreamFor,
  defaultStreamFor,
  scopeControls,
  type ScopeSelection,
} from "./aiScopeOptions";

const labels = {
  allAgents: raw("All agents"),
  allEnvs: raw("All envs"),
  allVersions: raw("All"),
  noEnv: raw("(No env)"),
  noVersion: raw("(No version)"),
};

function agent(over: Partial<GenAiAgentListItem> & { name: string }): GenAiAgentListItem {
  return {
    source_stream: "default",
    source_stream_type: "traces",
    env: null,
    version: null,
    last_seen: 1,
    ...over,
  } as GenAiAgentListItem;
}

const NONE: ScopeSelection = { env: ALL_AGENTS_VALUE, agentName: "", agentStream: "" };

const names = (agents: GenAiAgentListItem[], sel: ScopeSelection = NONE) =>
  scopeControls(agents, sel, labels)
    .agentOptions.slice(1)
    .map((o) => o.value);

describe("scopeControls: shapes of customer data", () => {
  it("(a) readable names: newest first, one option each, no Env/Version", () => {
    const agents = [
      agent({ name: "billing-bot", last_seen: 10 }),
      agent({ name: "Support Assistant", last_seen: 30 }),
      agent({ name: "research", last_seen: 20 }),
    ];
    const c = scopeControls(agents, NONE, labels);
    expect(c.agentOptions[0].value).toBe(ALL_AGENTS_VALUE);
    expect(names(agents)).toEqual(["Support Assistant", "research", "billing-bot"]);
    expect(c.showEnv).toBe(false);
    expect(c.showVersion).toBe(false);
  });

  it("(b) generated ids are listed like any name, never grouped by shape", () => {
    const agents = [
      agent({ name: "a1b2c3d4e5f6a7b8c9d0", last_seen: 5 }),
      agent({ name: "550e8400-e29b-41d4-a716-446655440000", last_seen: 9 }),
      agent({ name: "planner", last_seen: 7 }),
    ];
    const c = scopeControls(agents, NONE, labels);
    expect(c.agentOptions.some((o) => o.header)).toBe(false);
    expect(names(agents)).toEqual([
      "550e8400-e29b-41d4-a716-446655440000",
      "planner",
      "a1b2c3d4e5f6a7b8c9d0",
    ]);
    expect(c.agentOptions.slice(1).map((o) => String(o.label))).toEqual(names(agents));
  });

  it("(c) three envs: Env shows, sorted with no-env last, and never narrows the agent list before it", () => {
    const agents = [
      agent({ name: "triage", env: "prod", last_seen: 3 }),
      agent({ name: "triage", env: "staging", last_seen: 2 }),
      agent({ name: "drafts", env: "dev", last_seen: 4 }),
      agent({ name: "legacy", env: null, last_seen: 1 }),
    ];
    const c = scopeControls(agents, NONE, labels);
    expect(c.showEnv).toBe(true);
    expect(c.envOptions.map((o) => o.value)).toEqual([
      ALL_AGENTS_VALUE,
      "dev",
      "prod",
      "staging",
      UNSET,
    ]);
    expect(names(agents, { ...NONE, env: "prod" })).toEqual(["drafts", "triage", "legacy"]);
  });

  it("(c) a picked agent's Env lists only its envs, with no All", () => {
    const agents = [
      agent({ name: "triage", env: "prod", last_seen: 3 }),
      agent({ name: "triage", env: "staging", last_seen: 2 }),
      agent({ name: "drafts", env: "dev", last_seen: 4 }),
    ];
    const c = scopeControls(agents, { ...NONE, agentName: "triage", env: "prod" }, labels);
    expect(c.envOptions.map((o) => o.value)).toEqual(["prod", "staging"]);
    expect(c.showEnv).toBe(true);
  });

  it("(f) the Agent list holds only the chosen stream's agents, so a pick never moves the stream", () => {
    const agents = [
      agent({ name: "router", source_stream: "prod_traces", env: "prod", last_seen: 5 }),
      agent({ name: "summarizer", source_stream: "batch", env: "dev", last_seen: 6 }),
    ];
    const sel = { ...NONE, agentStream: "prod_traces" };
    expect(names(agents, sel)).toEqual(["router"]);
    expect(scopeControls(agents, sel, labels).envOptions.map((o) => o.value)).toEqual([
      ALL_AGENTS_VALUE,
      "prod",
    ]);
  });

  it("(c) independent levels (Quality) leave out the no-env bucket", () => {
    const agents = [agent({ name: "x", env: "prod" }), agent({ name: "y", env: null })];
    const c = scopeControls(agents, { ...NONE, independentLevels: true }, labels);
    expect(c.envOptions.map((o) => o.value)).toEqual([ALL_AGENTS_VALUE, "prod"]);
  });

  it("(d) one agent with four versions: Version shows for the picked agent, newest first", () => {
    const agents = ["v1", "v2", "v3", "v4"].map((version, i) =>
      agent({ name: "coder", version, last_seen: i + 1 }),
    );
    expect(scopeControls(agents, NONE, labels).showVersion).toBe(false);
    const picked = scopeControls(
      agents,
      { ...NONE, agentName: "coder", agentStream: "default" },
      labels,
    );
    expect(picked.showVersion).toBe(true);
    expect(picked.versionOptions.map((o) => o.value)).toEqual([
      ALL_AGENTS_VALUE,
      "v4",
      "v3",
      "v2",
      "v1",
    ]);
    expect(names(agents)).toEqual(["coder"]);
  });

  it("(d) a single version hides Version", () => {
    const agents = [agent({ name: "coder", version: "v1" })];
    const c = scopeControls(
      agents,
      { ...NONE, agentName: "coder", agentStream: "default" },
      labels,
    );
    expect(c.showVersion).toBe(false);
  });

  it("(e) registered ids ride on the name as a sub label, like main", () => {
    const agents = [
      agent({ name: "a", id: "id-1" }),
      agent({ name: "a", id: "id-2", env: "prod" }),
      agent({ name: "b", id: "b" }),
    ];
    const opts = scopeControls(agents, NONE, labels).agentOptions.slice(1);
    expect(opts.map((o) => [o.value, o.agentIds, o.subLabel && String(o.subLabel)])).toEqual([
      ["a", ["id-1", "id-2"], "id-1, id-2"],
      ["b", undefined, undefined],
    ]);
  });

  it("(f) many streams: one option per name, whatever streams it reports on", () => {
    const agents = [
      agent({ name: "router", source_stream: "prod_traces", last_seen: 5 }),
      agent({ name: "router", source_stream: "eu_traces", last_seen: 8 }),
      agent({ name: "summarizer", source_stream: "batch", last_seen: 6 }),
    ];
    expect(names(agents)).toEqual(["router", "summarizer"]);
  });

  it("(f) a picked agent keeps the current stream when it reports there, else opens its newest", () => {
    const agents = [
      agent({ name: "router", source_stream: "prod_traces", last_seen: 5 }),
      agent({ name: "router", source_stream: "eu_traces", last_seen: 8 }),
    ];
    expect(agentStreamFor(agents, "router", "prod_traces")).toBe("prod_traces");
    expect(agentStreamFor(agents, "router", "batch")).toBe("eu_traces");
    expect(agentStreamFor(agents, "missing", "batch")).toBe("batch");
  });

  it("(g) no agents: only All agents, no Env or Version", () => {
    const c = scopeControls([], NONE, labels);
    expect(c.agentOptions.map((o) => o.value)).toEqual([ALL_AGENTS_VALUE]);
    expect(c.showEnv).toBe(false);
    expect(c.showVersion).toBe(false);
  });

  it("(h) agents only on log or metric streams, or internal streams, are not offered", () => {
    const agents = [
      agent({ name: "log-agent", source_stream: "app_logs", source_stream_type: "logs" }),
      agent({ name: "metric-agent", source_stream: "m", source_stream_type: "metrics" }),
      agent({ name: "judge", source_stream: "_evaluator" }),
    ];
    const c = scopeControls(agents, NONE, labels);
    expect(c.agentOptions.map((o) => o.value)).toEqual([ALL_AGENTS_VALUE]);
  });
});

describe("defaultStreamFor: which stream a page opens on", () => {
  it("(e) a single stream is the default", () => {
    expect(defaultStreamFor(["only"], [agent({ name: "a", source_stream: "only" })])).toBe("only");
  });

  it("(f) the stream with the newest agent traffic wins, not the biggest", () => {
    const streams = ["big_archive", "edge", "default"];
    const agents = [
      agent({ name: "x", source_stream: "big_archive", last_seen: 100 }),
      agent({ name: "y", source_stream: "edge", last_seen: 900 }),
      agent({ name: "z", source_stream: "default", last_seen: 500 }),
    ];
    expect(defaultStreamFor(streams, agents, { big_archive: 999 })).toBe("edge");
  });

  it("(g) no agents: the streams' own newest traffic decides", () => {
    expect(defaultStreamFor(["a", "b"], [], { a: 1, b: 2 })).toBe("b");
    expect(defaultStreamFor([], [])).toBe("");
  });

  it("(h) agents only on log streams fall back to stream stats", () => {
    const agents = [
      agent({ name: "x", source_stream: "app_logs", source_stream_type: "logs", last_seen: 9 }),
    ];
    expect(defaultStreamFor(["t1", "t2"], agents, { t1: 5, t2: 1 })).toBe("t1");
  });

  it("agents on unlisted streams fall back to stream stats", () => {
    const agents = [agent({ name: "x", source_stream: "gone", last_seen: 9 })];
    expect(defaultStreamFor(["t1", "t2"], agents, { t2: 3 })).toBe("t2");
  });

  it("an internal stream is never the default while a customer stream exists", () => {
    const agents = [agent({ name: "judge", source_stream: "_evaluator", last_seen: 9 })];
    expect(defaultStreamFor(["_evaluator", "app"], agents)).toBe("app");
    expect(defaultStreamFor(["_evaluator"], [])).toBe("_evaluator");
  });
});
