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
const cancelAll = vi.fn();

vi.mock("./composables/useLLMStreamQuery", () => ({
  useLLMStreamQuery: () => ({ executeQuery, cancelAll }),
}));

vi.mock("@/enterprise/composables/useAiCancelView", () => ({ useAiOnCancel: () => {} }));

vi.mock("vuex", () => ({ useStore: () => ({ state: { timezone: "UTC" } }) }));

vi.mock("vue-i18n", () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key}${JSON.stringify(params)}` : key,
  }),
}));

vi.mock("./LLMPanelCard.vue", () => ({
  default: { name: "LLMPanelCard", template: `<div><slot name="actions" /><slot /></div>` },
}));

vi.mock("@/lib/core/Table/cells/OTimeCell.vue", () => ({ default: { template: "<span />" } }));

// Renders each row and its tree children, with the cells the component fills.
vi.mock("@/lib/core/Table/OTable.vue", () => ({
  default: {
    name: "OTable",
    props: ["data", "columns", "emptyMessage"],
    emits: ["row-click"],
    template: `<div>
      <span v-for="c in columns" :key="c.id" :data-test="'header-' + c.id">{{ c.header }}</span>
      <div v-if="!data.length" data-test="empty">{{ emptyMessage }}</div>
      <template v-for="row in data" :key="row.key">
        <div :data-test="'row-' + row.key" @click="$emit('row-click', row)">
          <slot name="cell-name" :row="row" />
          <span data-test="tokens"><slot name="cell-tokens" :row="row" /></span>
          <span data-test="p95"><slot name="cell-p95" :row="row" /></span>
        </div>
        <div v-for="child in row.children ?? []" :key="child.key" :data-test="'row-' + child.key"
          @click="$emit('row-click', child)"><slot name="cell-name" :row="child" /></div>
      </template></div>`,
  },
}));

import { describe, it, expect, vi, beforeEach } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import LLMUsageRanking from "./LLMUsageRanking.vue";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import { usageColumns, usageFailureSql, usageSpanSql } from "./llmSkillMcpUsage";

const COLS = usageColumns(
  [
    "gen_ai_skill_name",
    "gen_ai_skill_resource_name",
    "mcp_method_name",
    "gen_ai_tool_name",
    "server_address",
    "error_type",
  ].map((name) => ({ name })),
);
const ALPHA = {
  skill: "alpha",
  calls: 3,
  failed: 0,
  reads: 1,
  traces: 2,
  tokens: 400,
  token_traces: 2,
};

/** Answers by query shape: the stats queries carry percentiles or only `last_seen`. */
function respond(answers: { ranked?: unknown[]; tools?: unknown[]; stats?: unknown[] }) {
  executeQuery.mockImplementation(async (sql: string) => {
    if (
      sql.includes("approx_percentile_cont") ||
      sql.startsWith("SELECT gen_ai_skill_name AS skill, MAX")
    )
      return answers.stats ?? [];
    if (sql.includes("AS tool,") || sql.includes("AS tool FROM")) return answers.tools ?? [];
    return answers.ranked ?? [];
  });
}

async function mountRanking(kind: "mcp" | "skills", props: Record<string, unknown> = {}) {
  const wrapper = mount(LLMUsageRanking, {
    props: { kind, stream: "llm", scope: "", startTime: 1, endTime: 2, cols: COLS, ...props },
  });
  await flushPromises();
  return wrapper;
}

beforeEach(() => {
  vi.clearAllMocks();
  respond({ ranked: [ALPHA, { skill: "beta", calls: 0, failed: 2, traces: 0 }] });
});

describe("LLMUsageRanking skills", () => {
  it("shows an em dash, not 0, for tokens where no load succeeded", async () => {
    const wrapper = await mountRanking("skills");
    expect(wrapper.find('[data-test="row-alpha||"] [data-test="tokens"]').text()).toBe("400");
    expect(wrapper.find('[data-test="row-beta||"] [data-test="tokens"]').text()).toBe("—");
  });

  // formatTokens rounds 1,051 up to 1.1K, which would claim more than the data shows.
  it("shows a partial token count as an exact lower bound", async () => {
    respond({ ranked: [{ skill: "delta", calls: 2, traces: 2, tokens: 1051, token_traces: 1 }] });
    const wrapper = await mountRanking("skills");
    expect(wrapper.find('[data-test="row-delta||"] [data-test="tokens"]').text()).toBe(
      'llmSkillMcpUsage.tokensAtLeast{"tokens":"1,051"}',
    );
  });

  it("says when more rows exist than the 20 shown", async () => {
    respond({ ranked: Array.from({ length: 21 }, (_, i) => ({ skill: `s${i}`, calls: 1 })) });
    const wrapper = await mountRanking("skills");
    expect(wrapper.findAll('[data-test^="row-"]')).toHaveLength(20);
    expect(wrapper.find('[data-test="llm-usage-ranking-skills-more"]').exists()).toBe(true);
  });

  it("re-ranks by tokens when the sort changes, and cancels the superseded searches", async () => {
    const wrapper = await mountRanking("skills");
    executeQuery.mockClear();
    cancelAll.mockClear();
    wrapper.findComponent(OToggleGroup).vm.$emit("update:modelValue", "tokens");
    await flushPromises();
    expect(executeQuery.mock.calls[0][0]).toContain("ORDER BY tokens DESC NULLS LAST");
    expect(cancelAll).toHaveBeenCalledTimes(1);
    expect(wrapper.emitted("update:sort")).toEqual([["tokens"]]);
  });

  it("emits the row's span predicate and a title", async () => {
    const wrapper = await mountRanking("skills");
    await wrapper.find('[data-test="row-alpha||"]').trigger("click");
    expect(wrapper.emitted("drill")).toEqual([
      [
        {
          spanSql: usageSpanSql("skill", { skill: "alpha" }, COLS),
          spanErrorSql: usageFailureSql(COLS),
          title:
            'llmSkillMcpUsage.drill.skill{"skill":"alpha","server":"llmSkillMcpUsage.notReported","tool":"llmSkillMcpUsage.notReported"}',
        },
      ],
    ]);
  });

  it("drops a late answer for a scope the user has left", async () => {
    const wrapper = await mountRanking("skills");
    const late = Promise.withResolvers<unknown[]>();
    executeQuery.mockReturnValue(late.promise);
    await wrapper.setProps({ scope: "gen_ai_agent_name = 'x'" });
    respond({ ranked: [{ ...ALPHA, skill: "fresh" }] });
    await wrapper.setProps({ scope: "gen_ai_agent_name = 'y'" });
    late.resolve([{ ...ALPHA, skill: "stale" }]);
    await flushPromises();
    expect(wrapper.text()).toContain("fresh");
    expect(wrapper.text()).not.toContain("stale");
  });

  it("says the load failed", async () => {
    executeQuery.mockRejectedValue(new Error("boom"));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const wrapper = await mountRanking("skills");
    expect(wrapper.find('[data-test="empty"]').text()).toBe("llmSkillMcpUsage.loadFailed");
    error.mockRestore();
  });
});

describe("LLMUsageRanking MCP", () => {
  beforeEach(() =>
    respond({
      ranked: [
        { server: "h:1", calls: 4, failed: 1, traces: 2, tokens: 200, token_traces: 2 },
        { server: "", calls: 1, traces: 1 },
      ],
      tools: [{ server: "h:1", tool: "search", calls: 4, traces: 2, tokens: 200, token_traces: 2 }],
      stats: [{ server: "h:1", p50: 120, p95: 1800, tools: 1, last_seen: 9 }],
    }),
  );

  it("nests the tools under their server, and keeps an unreported server visible", async () => {
    const wrapper = await mountRanking("mcp");
    expect(wrapper.find('[data-test="row-|h:1|search"]').text()).toBe("search");
    expect(wrapper.find('[data-test="row-||"]').text()).toContain("llmSkillMcpUsage.notReported");
    expect(wrapper.find('[data-test="row-|h:1|"] [data-test="p95"]').text()).toBe("1.8 s");
    expect(wrapper.find('[data-test="row-||"] [data-test="p95"]').text()).toBe("—");
  });

  it("drills a server row by its server and a tool row by server and tool", async () => {
    const wrapper = await mountRanking("mcp");
    await wrapper.find('[data-test="row-||"]').trigger("click");
    await wrapper.find('[data-test="row-|h:1|search"]').trigger("click");
    const [[server], [tool]] = wrapper.emitted("drill") as Array<[{ spanSql: string }]>;
    expect(server.spanSql).toContain("ELSE '' END = ''");
    expect(server.spanSql).not.toContain("gen_ai_tool_name");
    expect(tool.spanSql).toContain("COALESCE(gen_ai_tool_name, '') = 'search'");
  });
});
