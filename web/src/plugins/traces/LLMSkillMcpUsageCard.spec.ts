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

vi.mock("@/composables/useStreams", () => ({
  default: () => ({ getStream }),
}));

vi.mock("vue-i18n", () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key}${JSON.stringify(params)}` : key,
  }),
}));

vi.mock("./LLMPanelCard.vue", () => ({
  default: {
    name: "LLMPanelCard",
    template: `<div><slot name="actions" /><slot /></div>`,
  },
}));

vi.mock("@/lib/core/Table/OTable.vue", () => ({
  default: {
    name: "OTable",
    props: ["data", "columns", "emptyMessage"],
    emits: ["row-click"],
    template: `<div>
      <span v-for="c in columns" :key="c.id" :data-test="'header-' + c.id">{{ c.header }}</span>
      <div v-if="!data.length" data-test="empty">{{ emptyMessage }}</div>
      <div v-for="row in data" :key="row.key" :data-test="'row-' + row.key" @click="$emit('row-click', row)">
        <slot name="cell-skill" :row="row" /><slot name="cell-server" :row="row" />
        <slot name="cell-tool" :row="row" /><span data-test="tokens"><slot name="cell-tokens" :row="row" /></span>
      </div></div>`,
  },
}));

import { describe, it, expect, vi, beforeEach } from "vitest";
import { mount, flushPromises, type VueWrapper } from "@vue/test-utils";
import LLMSkillMcpUsage from "./LLMSkillMcpUsage.vue";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import { usageColumns, usageFailureSql, usageSpanSql } from "./llmSkillMcpUsage";
import { IncompleteSearchError } from "@/utils/searchComplete";

const SCHEMA = [
  "gen_ai_skill_name",
  "gen_ai_skill_resource_name",
  "gen_ai_skill_source_uri",
  "mcp_method_name",
  "gen_ai_tool_name",
  "server_address",
  "server_port",
  "error_type",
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
const ALPHA = {
  skill: "alpha",
  calls: 3,
  failed: 0,
  reads: 1,
  traces: 2,
  tokens: 400,
  token_traces: 2,
};
const ONLY_FAILED = { skill: "beta", calls: 0, failed: 2, reads: 0, traces: 0 };

function respond(rows: unknown[], coverage: unknown = COVERAGE) {
  executeQuery.mockImplementation(async (sql: string) =>
    sql.startsWith("SELECT COUNT(*) AS traces") ? [coverage] : rows,
  );
}
const withSchema = (names: string[]) =>
  getStream.mockResolvedValue({ schema: names.map((name) => ({ name })) });
const toggles = (w: VueWrapper) => w.findAllComponents(OToggleGroup);
const pick = async (w: VueWrapper, group: 0 | 1, value: string) => {
  toggles(w)[group].vm.$emit("update:modelValue", value);
  await flushPromises();
};

async function mountCard(props: Partial<{ scope: string }> = {}) {
  const wrapper = mount(LLMSkillMcpUsage, {
    props: { stream: "llm", scope: "", startTime: 1, endTime: 2, refreshKey: 0, ...props },
  });
  await flushPromises();
  return wrapper;
}

beforeEach(() => {
  vi.clearAllMocks();
  withSchema(SCHEMA);
  respond([ALPHA, ONLY_FAILED]);
});

describe("LLMSkillMcpUsage column missing", () => {
  it("names the attribute and sends no query when the stream lacks the column", async () => {
    withSchema(["mcp_method_name"]);
    const wrapper = await mountCard();

    expect(wrapper.find('[data-test="llm-skill-mcp-usage-unset"]').text()).toBe(
      'llmSkillMcpUsage.unset{"attribute":"gen_ai.skill.name"}',
    );
    expect(wrapper.find('[data-test="llm-skill-mcp-usage-table"]').exists()).toBe(false);
    expect(executeQuery).not.toHaveBeenCalled();
  });

  it("asks for mcp.method.name on the MCP views, and queries once the column exists", async () => {
    withSchema(["gen_ai_skill_name"]);
    const wrapper = await mountCard();
    expect(executeQuery).toHaveBeenCalledTimes(2);
    executeQuery.mockClear();

    await pick(wrapper, 1, "mcpServer");
    expect(wrapper.find('[data-test="llm-skill-mcp-usage-unset"]').text()).toContain(
      "mcp.method.name",
    );
    expect(executeQuery).not.toHaveBeenCalled();
  });

  // A schema that could not be read says nothing about the stream's instrumentation.
  it("reports a failed schema fetch as a load failure, not as missing instrumentation", async () => {
    getStream.mockRejectedValue(new Error("down"));
    const wrapper = await mountCard();

    expect(wrapper.find('[data-test="llm-skill-mcp-usage-unset"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="empty"]').text()).toBe("llmSkillMcpUsage.loadFailed");
    expect(executeQuery).not.toHaveBeenCalled();
  });

  it("retries the schema on the next selection after a failure", async () => {
    getStream.mockRejectedValueOnce(new Error("down"));
    const wrapper = await mountCard();
    await pick(wrapper, 0, "tokens");

    expect(wrapper.find('[data-test="row-alpha||"]').exists()).toBe(true);
    expect(getStream).toHaveBeenCalledTimes(2);
  });
});

describe("LLMSkillMcpUsage rows", () => {
  it("lists the rows and shows an em dash, not 0, for tokens where no call succeeded", async () => {
    const wrapper = await mountCard();

    expect(wrapper.find('[data-test="row-alpha||"]').text()).toContain("alpha");
    expect(wrapper.find('[data-test="row-alpha||"] [data-test="tokens"]').text()).toBe("400");
    expect(wrapper.find('[data-test="row-beta||"] [data-test="tokens"]').text()).toBe("—");
  });

  it("labels tokens as association: loaded for skills, called for MCP", async () => {
    const wrapper = await mountCard();
    expect(wrapper.find('[data-test="header-tokens"]').text()).toBe(
      "llmSkillMcpUsage.columns.tokensSkill",
    );
    expect(wrapper.find('[data-test="header-reads"]').exists()).toBe(true);

    respond([{ server: "", tool: "fmt", calls: 1, traces: 1, tokens: 200, token_traces: 1 }]);
    await pick(wrapper, 1, "mcpTool");
    expect(wrapper.find('[data-test="header-tokens"]').text()).toBe(
      "llmSkillMcpUsage.columns.tokensMcp",
    );
    expect(wrapper.find('[data-test="header-reads"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="header-server"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="header-tool"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="row-||fmt"]').exists()).toBe(true);
    expect(wrapper.text()).toContain("llmSkillMcpUsage.notReported");
  });

  it("re-queries by tokens when the sort changes", async () => {
    const wrapper = await mountCard();
    executeQuery.mockClear();
    await pick(wrapper, 0, "tokens");
    expect(executeQuery.mock.calls[0][0]).toContain("ORDER BY tokens DESC NULLS LAST");
    expect(executeQuery).toHaveBeenCalledTimes(1);
  });

  it("passes the page scope to both queries", async () => {
    await mountCard({ scope: "gen_ai_agent_name = 'a'" });
    for (const [sql] of executeQuery.mock.calls) expect(sql).toContain("gen_ai_agent_name = 'a'");
    expect(executeQuery).toHaveBeenCalledTimes(2);
  });

  it("says when more rows exist than the 20 shown", async () => {
    respond(Array.from({ length: 21 }, (_, i) => ({ skill: `s${i}`, calls: 1, traces: 1 })));
    const wrapper = await mountCard();
    expect(wrapper.findAll('[data-test^="row-"]')).toHaveLength(20);
    expect(wrapper.find('[data-test="llm-skill-mcp-usage-more"]').text()).toBe(
      'llmSkillMcpUsage.more{"n":20}',
    );
  });
});

describe("LLMSkillMcpUsage coverage", () => {
  it("states how much of the window the rows cover, and that rows overlap", async () => {
    const wrapper = await mountCard();
    expect(wrapper.find('[data-test="llm-skill-mcp-usage-coverage"]').text()).toBe(
      [
        'llmSkillMcpUsage.coverage.skillSpans{"spans":"6","tools":"11"}',
        'llmSkillMcpUsage.coverage.skillTraces{"traces":"2","total":"4"}',
        'llmSkillMcpUsage.coverage.tokens{"tokens":"400","all":"1,000"}',
      ].join(" · "),
    );
    expect(wrapper.find('[data-test="llm-skill-mcp-usage-overlap"]').text()).toBe(
      "llmSkillMcpUsage.overlap",
    );

    await pick(wrapper, 1, "mcpServer");
    expect(wrapper.find('[data-test="llm-skill-mcp-usage-coverage"]').text()).toBe(
      [
        'llmSkillMcpUsage.coverage.mcpSpans{"spans":"3","tools":"11"}',
        'llmSkillMcpUsage.coverage.mcpTraces{"traces":"1","total":"4"}',
        'llmSkillMcpUsage.coverage.tokens{"tokens":"200","all":"1,000"}',
      ].join(" · "),
    );
    await wrapper.setProps({ endTime: 3 });
    await flushPromises();
    expect(
      executeQuery.mock.calls.filter(([sql]) => sql.startsWith("SELECT COUNT(*) AS traces")),
    ).toHaveLength(2);
  });

  it("notes spans that name a skill but are not loads", async () => {
    respond([ALPHA], { ...COVERAGE, skill_other: 2 });
    const wrapper = await mountCard();
    expect(wrapper.find('[data-test="llm-skill-mcp-usage-other"]').text()).toBe(
      'llmSkillMcpUsage.skillOther{"n":"2"}',
    );
  });
});

describe("LLMSkillMcpUsage empty window", () => {
  it("shows the empty text and still the coverage line when the column exists", async () => {
    respond([]);
    const wrapper = await mountCard();

    expect(wrapper.find('[data-test="empty"]').text()).toBe("llmSkillMcpUsage.emptySkill");
    expect(wrapper.find('[data-test="llm-skill-mcp-usage-coverage"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="llm-skill-mcp-usage-unset"]').exists()).toBe(false);
  });

  it("has no coverage line when the window has no traces at all", async () => {
    respond([], { ...COVERAGE, traces: 0, tokens: 0 });
    const wrapper = await mountCard();
    expect(wrapper.find('[data-test="empty"]').text()).toBe("llmSkillMcpUsage.emptySkill");
    expect(wrapper.find('[data-test="llm-skill-mcp-usage-coverage"]').exists()).toBe(false);
  });
});

describe("LLMSkillMcpUsage load failure", () => {
  it("says the load failed and shows no rows or coverage", async () => {
    executeQuery.mockRejectedValue(new Error("boom"));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const wrapper = await mountCard();

    expect(wrapper.find('[data-test="empty"]').text()).toBe("llmSkillMcpUsage.loadFailed");
    expect(wrapper.find('[data-test="llm-skill-mcp-usage-coverage"]').exists()).toBe(false);
    error.mockRestore();
  });

  it("does not display a ranking when coverage for the selected window was incomplete", async () => {
    executeQuery.mockImplementation(async (sql: string, _start, _end, _type, options) => {
      if (sql.startsWith("SELECT COUNT(*) AS traces") && options?.rejectIncomplete) {
        throw new IncompleteSearchError();
      }
      return [ALPHA];
    });
    const wrapper = await mountCard();
    expect(wrapper.find('[data-test="empty"]').text()).toBe("llmSkillMcpUsage.incomplete");
    expect(wrapper.find('[data-test="row-alpha||"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="llm-skill-mcp-usage-coverage"]').exists()).toBe(false);
  });

  it("drops a late answer for a selection the user has left", async () => {
    const wrapper = await mountCard();
    const late = Promise.withResolvers<unknown[]>();
    executeQuery.mockReturnValue(late.promise);
    await pick(wrapper, 1, "mcpServer");
    respond([{ server: "h:1", calls: 1, traces: 1, tokens: 5 }]);
    await pick(wrapper, 1, "mcpTool");
    late.resolve([{ server: "stale", calls: 9, traces: 1 }]);
    await flushPromises();

    expect(wrapper.text()).not.toContain("stale");
  });
});

describe("LLMSkillMcpUsage drill", () => {
  it("emits the row's span predicate and a title", async () => {
    const wrapper = await mountCard();
    await wrapper.find('[data-test="row-alpha||"]').trigger("click");

    expect(wrapper.emitted("drill")).toEqual([
      [
        {
          spanSql: usageSpanSql(
            "skill",
            { skill: "alpha" },
            usageColumns(SCHEMA.map((name) => ({ name }))),
          ),
          spanErrorSql: usageFailureSql(usageColumns(SCHEMA.map((name) => ({ name })))),
          title:
            'llmSkillMcpUsage.drill.skill{"skill":"alpha","server":"llmSkillMcpUsage.notReported","tool":"llmSkillMcpUsage.notReported"}',
        },
      ],
    ]);
  });

  it("drills the not-reported server by the empty key", async () => {
    respond([{ server: "", calls: 1, traces: 1, tokens: 200, token_traces: 1 }]);
    const wrapper = await mountCard();
    await pick(wrapper, 1, "mcpServer");
    await wrapper.find('[data-test="row-||"]').trigger("click");

    const [[drill]] = wrapper.emitted("drill") as Array<[{ spanSql: string }]>;
    expect(drill.spanSql).toContain("ELSE '' END = ''");
    expect(drill.spanSql).toContain("mcp_method_name = 'tools/call'");
  });
});

describe("LLMSkillMcpUsage token telemetry", () => {
  const row = (wrapper: VueWrapper, key: string) =>
    wrapper.find(`[data-test="row-${key}"] [data-test="tokens"]`).text();

  it("shows an em dash, not 0, when no successful trace reported token usage", async () => {
    respond([{ skill: "delta", calls: 1, traces: 1, tokens: 0, token_traces: 0 }]);
    const wrapper = await mountCard();
    expect(row(wrapper, "delta||")).toBe("—");
  });

  it("shows a lower bound when only some of the successful traces reported usage", async () => {
    respond([{ skill: "delta", calls: 3, traces: 3, tokens: 400, token_traces: 1 }]);
    const wrapper = await mountCard();
    expect(row(wrapper, "delta||")).toBe('llmSkillMcpUsage.tokensAtLeast{"tokens":"400"}');
  });

  it("says no trace reported token usage instead of 0 of 0 tokens", async () => {
    respond([ALPHA], { ...COVERAGE, tokens: 0, token_traces: 0 });
    const wrapper = await mountCard();
    const text = wrapper.find('[data-test="llm-skill-mcp-usage-coverage"]').text();
    expect(text).toContain("llmSkillMcpUsage.coverage.noTokensWindow");
    expect(text).not.toContain("coverage.tokens");
  });

  it("says when none of the traces that used one reported token usage", async () => {
    respond([ALPHA], { ...COVERAGE, skill_tokens: 0, skill_token_traces: 0 });
    const wrapper = await mountCard();
    expect(wrapper.find('[data-test="llm-skill-mcp-usage-coverage"]').text()).toContain(
      "llmSkillMcpUsage.coverage.noTokensRows",
    );
  });
});

describe("LLMSkillMcpUsage selection changes", () => {
  const skillSchema = { schema: [{ name: "gen_ai_skill_name" }] };

  it("loads newly instrumented rows on Refresh even when the selected time range stays fixed", async () => {
    withSchema([]);
    const wrapper = await mountCard();
    expect(wrapper.find('[data-test="llm-skill-mcp-usage-unset"]').exists()).toBe(true);
    getStream.mockImplementation(async (_name, _type, _schema, force) =>
      force ? skillSchema : { schema: [] },
    );
    await wrapper.setProps({ refreshKey: 1 });
    await flushPromises();
    expect(wrapper.find('[data-test="row-alpha||"]').exists()).toBe(true);

    respond([{ ...ALPHA, skill: "gamma" }]);
    await wrapper.setProps({ refreshKey: 2 });
    await flushPromises();
    expect(wrapper.find('[data-test="row-gamma||"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="row-alpha||"]').exists()).toBe(false);
  });

  it("ignores a late schema for a stream the user has left", async () => {
    const lateA = Promise.withResolvers<unknown>();
    getStream.mockImplementation((stream: string) =>
      stream === "a" ? lateA.promise : Promise.resolve(skillSchema),
    );
    const wrapper = mount(LLMSkillMcpUsage, {
      props: { stream: "a", scope: "", startTime: 1, endTime: 2, refreshKey: 0 },
    });
    await flushPromises();
    await wrapper.setProps({ stream: "b" });
    await flushPromises();
    expect(executeQuery).toHaveBeenCalledTimes(2);

    // Stream A has the resource column and B does not: A's flags must not reach B's queries.
    lateA.resolve({ schema: SCHEMA.map((name) => ({ name })) });
    await flushPromises();

    expect(executeQuery).toHaveBeenCalledTimes(2);
    for (const [sql] of executeQuery.mock.calls) {
      expect(sql).toContain('FROM "b"');
      expect(sql).not.toContain("gen_ai_skill_resource_name");
    }
    expect(wrapper.find('[data-test="llm-skill-mcp-usage-unset"]').exists()).toBe(false);
  });

  it("sends no query for a stream until its own schema arrives", async () => {
    const lateB = Promise.withResolvers<unknown>();
    getStream.mockImplementation((stream: string) =>
      stream === "b"
        ? lateB.promise
        : Promise.resolve({ schema: SCHEMA.map((name) => ({ name })) }),
    );
    const wrapper = await mountCard();
    executeQuery.mockClear();

    await wrapper.setProps({ stream: "b" });
    await wrapper.setProps({ scope: "gen_ai_agent_name = 'x'" });
    await flushPromises();
    expect(executeQuery).not.toHaveBeenCalled();
    expect(wrapper.find('[data-test="row-alpha||"]').exists()).toBe(false);

    lateB.resolve(skillSchema);
    await flushPromises();
    for (const [sql] of executeQuery.mock.calls) expect(sql).toContain('FROM "b"');
    expect(executeQuery).toHaveBeenCalledTimes(2);
  });

  it("clears the rows as soon as the selection changes, so none can be drilled under the new scope", async () => {
    const wrapper = await mountCard();
    executeQuery.mockReturnValue(new Promise(() => {}));
    await wrapper.setProps({ scope: "gen_ai_agent_name = 'x'" });

    expect(wrapper.find('[data-test="row-alpha||"]').exists()).toBe(false);
    expect(wrapper.emitted("drill")).toBeUndefined();
  });

  it("cancels the superseded searches when the selection changes", async () => {
    const wrapper = await mountCard();
    cancelAll.mockClear();
    await pick(wrapper, 0, "tokens");
    expect(cancelAll).toHaveBeenCalledTimes(1);
  });

  it("cancels its searches when it unmounts, and starts none after a pending schema lands", async () => {
    const late = Promise.withResolvers<unknown>();
    getStream.mockReturnValue(late.promise);
    const wrapper = mount(LLMSkillMcpUsage, {
      props: { stream: "llm", scope: "", startTime: 1, endTime: 2, refreshKey: 0 },
    });
    cancelAll.mockClear();

    wrapper.unmount();
    expect(cancelAll).toHaveBeenCalledTimes(1);
    late.resolve({ schema: SCHEMA.map((name) => ({ name })) });
    await flushPromises();
    expect(executeQuery).not.toHaveBeenCalled();
  });
});

describe("LLMSkillMcpUsage selection ownership", () => {
  it("opens on the dimension and sort its parent holds, and reports changes", async () => {
    const wrapper = mount(LLMSkillMcpUsage, {
      props: {
        stream: "llm",
        scope: "",
        startTime: 1,
        endTime: 2,
        refreshKey: 0,
        dim: "mcpTool",
        sort: "tokens",
      },
    });
    await flushPromises();
    expect(executeQuery.mock.calls[0][0]).toContain("AS tool");
    expect(executeQuery.mock.calls[0][0]).toContain("ORDER BY tokens DESC NULLS LAST");

    await pick(wrapper, 1, "mcpServer");
    await pick(wrapper, 0, "calls");
    expect(wrapper.emitted("update:dim")).toEqual([["mcpServer"]]);
    expect(wrapper.emitted("update:sort")).toEqual([["calls"]]);
  });
});

describe("LLMSkillMcpUsage lower bound", () => {
  // formatTokens rounds 1,051 up to 1.1K, which would claim more than the data shows.
  it("shows the exact count, not a rounded one", async () => {
    respond([{ skill: "delta", calls: 2, traces: 2, tokens: 1051, token_traces: 1 }]);
    const wrapper = await mountCard();
    expect(wrapper.find('[data-test="row-delta||"] [data-test="tokens"]').text()).toBe(
      'llmSkillMcpUsage.tokensAtLeast{"tokens":"1,051"}',
    );
  });
});
