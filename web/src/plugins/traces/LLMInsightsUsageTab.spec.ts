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

const executeQuery = vi.fn();
const getStream = vi.fn();
const cancelAll = vi.fn();

vi.mock("./composables/useLLMStreamQuery", () => ({
  useLLMStreamQuery: () => ({ executeQuery, cancelAll }),
}));

vi.mock("@/composables/useStreams", () => ({ default: () => ({ getStream }) }));

vi.mock("vuex", () => ({ useStore: () => ({ state: { timezone: "UTC" } }) }));

vi.mock("vue-i18n", () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key}${JSON.stringify(params)}` : key,
  }),
}));

vi.mock("./LLMUsageRanking.vue", () => ({
  default: { name: "LLMUsageRanking", template: '<div data-test="ranking" />' },
}));
vi.mock("./LLMSchemaPanel.vue", () => ({
  default: {
    name: "LLMSchemaPanel",
    props: ["panel"],
    template: '<div data-test="chart" :data-id="panel.id" />',
  },
}));
vi.mock("./LLMTabTable.vue", () => ({
  default: {
    name: "LLMTabTable",
    props: ["sql", "dataTest"],
    template: '<div data-test="tab-table" />',
  },
}));
vi.mock("./LLMTabState.vue", () => ({
  default: {
    name: "LLMTabState",
    props: ["kind", "attributes"],
    emits: ["retry"],
    template: '<div :data-test="`state-${kind}`">{{ attributes }}</div>',
  },
}));

import { describe, it, expect, vi, beforeEach } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import LLMInsightsUsageTab from "./LLMInsightsUsageTab.vue";

const SCHEMA = [
  "gen_ai_skill_name",
  "gen_ai_skill_resource_name",
  "mcp_method_name",
  "gen_ai_tool_name",
  "server_address",
  "error_type",
  "gen_ai_agent_name",
];
const COVERAGE = {
  traces: 4,
  tokens: 1000,
  token_traces: 4,
  tool_spans: 11,
  skill_spans: 6,
  skill_other: 0,
  mcp_spans: 3,
  skill_traces: 2,
  skill_tokens: 400,
  skill_token_traces: 2,
  mcp_traces: 1,
  mcp_tokens: 200,
  mcp_token_traces: 1,
};

const withSchema = (names: string[]) =>
  getStream.mockResolvedValue({ schema: names.map((name) => ({ name })) });

async function mountTab(kind: "mcp" | "skills", props: Record<string, unknown> = {}) {
  const wrapper = mount(LLMInsightsUsageTab, {
    props: {
      kind,
      stream: "llm",
      scope: "",
      startTime: 1,
      endTime: 2,
      refreshKey: 0,
      dashboardId: "d",
      folderId: "f",
      ...props,
    },
  });
  await flushPromises();
  return wrapper;
}

beforeEach(() => {
  vi.clearAllMocks();
  withSchema(SCHEMA);
  executeQuery.mockResolvedValue([COVERAGE]);
});

describe("LLMInsightsUsageTab states", () => {
  it("is not instrumented, and sends no query, when the stream lacks the attribute", async () => {
    withSchema(["gen_ai_skill_name"]);
    const wrapper = await mountTab("mcp");
    expect(wrapper.find('[data-test="state-unset"]').text()).toBe("mcp.method.name");
    expect(executeQuery).not.toHaveBeenCalled();
  });

  // A schema that could not be read says nothing about the stream's instrumentation.
  it("reports a failed schema fetch as a load failure, and retries it", async () => {
    getStream.mockRejectedValueOnce(new Error("down"));
    const wrapper = await mountTab("skills");
    expect(wrapper.find('[data-test="state-failed"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="state-unset"]').exists()).toBe(false);

    wrapper.findComponent('[data-test="state-failed"]').vm.$emit("retry");
    await flushPromises();
    expect(wrapper.find('[data-test="ranking"]').exists()).toBe(true);
  });

  it("is empty when the window has no span of its kind", async () => {
    executeQuery.mockResolvedValue([{ ...COVERAGE, mcp_spans: 0 }]);
    const wrapper = await mountTab("mcp");
    expect(wrapper.find('[data-test="state-empty"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="ranking"]').exists()).toBe(false);
  });

  it("reports a failed coverage query as a load failure", async () => {
    executeQuery.mockRejectedValue(new Error("boom"));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const wrapper = await mountTab("mcp");
    expect(wrapper.find('[data-test="state-failed"]').exists()).toBe(true);
    error.mockRestore();
  });
});

describe("LLMInsightsUsageTab content", () => {
  it("states the MCP coverage, and lays out the ranking, charts and failures", async () => {
    const wrapper = await mountTab("mcp");
    expect(wrapper.find('[data-test="llm-usage-coverage"]').text()).toBe(
      [
        'llmSkillMcpUsage.coverage.mcpSpans{"spans":"3","tools":"11"}',
        'llmSkillMcpUsage.coverage.mcpTraces{"traces":"1","total":"4"}',
        'llmSkillMcpUsage.coverage.tokens{"tokens":"200","all":"1,000"}',
      ].join(" · "),
    );
    expect(wrapper.find('[data-test="ranking"]').exists()).toBe(true);
    expect(wrapper.findAll('[data-test="chart"]').map((c) => c.attributes("data-id"))).toEqual([
      "mcp-calls",
      "mcp-p95",
    ]);
    expect(wrapper.findAll('[data-test="tab-table"]')).toHaveLength(1);
  });

  it("says no trace reported token usage instead of 0 of 0 tokens", async () => {
    executeQuery.mockResolvedValue([{ ...COVERAGE, tokens: 0, token_traces: 0 }]);
    const wrapper = await mountTab("skills");
    const text = wrapper.find('[data-test="llm-usage-coverage"]').text();
    expect(text).toContain("llmSkillMcpUsage.coverage.noTokensWindow");
    expect(text).not.toContain("coverage.tokens");
  });

  it("lists skills by agent in stream mode only", async () => {
    let wrapper = await mountTab("skills");
    expect(wrapper.findAll('[data-test="tab-table"]')).toHaveLength(3);
    wrapper.unmount();
    wrapper = await mountTab("skills", { agentMode: true });
    expect(wrapper.findAll('[data-test="tab-table"]')).toHaveLength(2);
  });

  it("re-reads the schema on Refresh, so newly ingested attributes appear", async () => {
    withSchema([]);
    const wrapper = await mountTab("skills");
    expect(wrapper.find('[data-test="state-unset"]').exists()).toBe(true);
    getStream.mockImplementation(async (_n, _t, _s, force) => ({
      schema: force ? [{ name: "gen_ai_skill_name" }] : [],
    }));
    await wrapper.setProps({ refreshKey: 1 });
    await flushPromises();
    expect(wrapper.find('[data-test="ranking"]').exists()).toBe(true);
  });

  it("ignores a late schema for a stream the user has left", async () => {
    const lateA = Promise.withResolvers<unknown>();
    getStream.mockImplementation((stream: string) =>
      stream === "a" ? lateA.promise : Promise.resolve({ schema: [{ name: "mcp_method_name" }] }),
    );
    const wrapper = await mountTab("mcp", { stream: "a" });
    await wrapper.setProps({ stream: "b" });
    await flushPromises();
    lateA.resolve({ schema: SCHEMA.map((name) => ({ name })) });
    await flushPromises();
    for (const [sql] of executeQuery.mock.calls) {
      expect(sql).toContain('FROM "b"');
      expect(sql).not.toContain("server_address");
    }
  });
});
