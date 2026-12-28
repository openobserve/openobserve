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

import { describe, expect, it, vi } from "vitest";
import { nextTick } from "vue";
import type { TranslateFn } from "@/types/i18n";

// The agents API is Enterprise/Cloud-only; CI has no .env to turn it on.
vi.mock("@/aws-exports", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@/aws-exports")>();
  return { default: { ...mod.default, isEnterprise: "true" } };
});

vi.mock("vuex", () => ({
  useStore: () => ({ state: { selectedOrganization: { identifier: "default" } } }),
}));

vi.mock("@/composables/useStreams", () => ({
  default: () => ({
    getStreams: async () => ({ list: [{ name: "agents_stream" }, { name: "other_stream" }] }),
  }),
}));

vi.mock("@/services/gen-ai-agent-mapping.service", () => ({
  default: {
    listAgents: async () => ({
      agents: [
        { name: "omp", source_stream: "agents_stream", env: "staging" },
        { name: "claude-code", source_stream: "agents_stream", tracks_subagents: true },
        { name: "shared", source_stream: "agents_stream", env: "prod" },
        { name: "shared", source_stream: "other_stream", env: "prod" },
      ],
    }),
  },
}));

import { useLlmPageScope } from "./useLlmPageScope";
import { ALL_AGENTS_VALUE } from "@/plugins/traces/llmAgentFilter";

describe("useLlmPageScope", () => {
  async function loaded() {
    // Labels are never read here; an identity function stands in for i18n.
    const scope = useLlmPageScope(((key: string) => key) as unknown as TranslateFn);
    await scope.load(1, 2);
    expect(scope.stream.value).toBe("agents_stream");
    return scope;
  }

  // Before, the agent stayed picked and scoped the new stream's query to no rows.
  it("drops the agent when the new stream does not have it", async () => {
    const { stream, agentName, scope } = await loaded();
    agentName.value = "omp";
    stream.value = "other_stream";
    await nextTick();
    expect(agentName.value).toBeNull();
    expect(scope.value).toBe("");
  });

  // Before, Users and Budgets scoped by gen_ai_agent_name alone and missed subagent spend.
  it("includes the picked agent's subagents when its stream stores the root agent", async () => {
    const { agentName, scope } = await loaded();
    agentName.value = "claude-code";
    expect(scope.value).toContain("gen_ai_root_agent_name = 'claude-code'");
    agentName.value = "omp";
    expect(scope.value).not.toContain("gen_ai_root_agent_name");
    expect(scope.value).toContain("gen_ai_agent_name = 'omp'");
  });

  it("keeps the agent when the new stream has it too", async () => {
    const { stream, agentName } = await loaded();
    agentName.value = "shared";
    stream.value = "other_stream";
    await nextTick();
    expect(agentName.value).toBe("shared");
  });

  // Before, the env stayed in the SQL with no env picker on the new stream to clear it.
  it("drops an env the new stream's agents never report", async () => {
    const { stream, env, scope } = await loaded();
    env.value = "staging";
    stream.value = "other_stream";
    await nextTick();
    expect(env.value).toBe(ALL_AGENTS_VALUE);
    expect(scope.value).toBe("");
  });

  it("keeps an env the new stream reports too", async () => {
    const { stream, env } = await loaded();
    env.value = "prod";
    stream.value = "other_stream";
    await nextTick();
    expect(env.value).toBe("prod");
  });

  it("drops a carried-over env the loaded stream never reports", async () => {
    const scope = useLlmPageScope(((key: string) => key) as unknown as TranslateFn);
    scope.env.value = "gone";
    await scope.load(1, 2);
    expect(scope.env.value).toBe(ALL_AGENTS_VALUE);
  });
});
