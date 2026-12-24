// @vitest-environment jsdom
import { afterEach, describe, it, expect, vi } from "vitest";
import { defineComponent, h } from "vue";
import { flushPromises, mount } from "@vue/test-utils";
import { createStore } from "vuex";
import { createMemoryHistory, createRouter } from "vue-router";
import i18n from "@/locales";
import {
  CALLER_EXPR,
  buildAgentClimbFilter,
  costTracesSql,
  errorDetailExpr,
  failureErrorsSql,
  failureTracesSql,
  loopTracesSql,
} from "./agentClimbFilter";
import { explainSignalPrompt } from "./agentSignalPrompt";
import { UNSET } from "@/enterprise/composables/useAgentScope";

const mockSearch = vi.fn();
const mockDeleteRunning = vi.fn().mockResolvedValue({});
// The agents API is Enterprise/Cloud-only; CI has no .env to turn it on.
vi.mock("@/aws-exports", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@/aws-exports")>();
  return { default: { ...mod.default, isEnterprise: "true" } };
});

vi.mock("@/services/search", () => ({
  default: {
    search: (...args: unknown[]) => mockSearch(...args),
    delete_running_queries: (...args: unknown[]) => mockDeleteRunning(...args),
  },
}));
vi.mock("@/composables/useStreams", () => ({ default: () => ({ getStream: vi.fn() }) }));
import AgentSignalDetailPanel from "./AgentSignalDetailPanel.vue";

describe("AgentSignalDetailPanel trace links", () => {
  const OTableStub = {
    props: ["data"],
    emits: ["row-click"],
    template: `<div><div v-for="row in data" :key="row.trace_id" data-test="row" @click="$emit('row-click', row)"><slot name="cell-trace_id" :row="row" /></div></div>`,
  };

  const mountPanel = async (features: Record<string, string>) => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: "/traces/details", name: "traceDetails", component: { template: "<div />" } },
      ],
    });
    const wrapper = mount(AgentSignalDetailPanel, {
      props: { open: false, row: null, sourceStream: "default", startTime: 1, endTime: 2 },
      global: {
        plugins: [i18n, router, createStore({ state: { zoConfig: { features } } })],
        stubs: {
          ODrawer: { template: "<div><slot /></div>" },
          OTable: OTableStub,
          OAgentBadges: true,
        },
      },
    });
    (wrapper.vm as any).$.setupState.traceRows = [{ trace_id: "t-1" }];
    await flushPromises();
    return wrapper;
  };

  afterEach(() => vi.restoreAllMocks());

  it("shows a lock and opens nothing while the traces license is locked", async () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    const wrapper = await mountPanel({ traces: "locked" });

    expect(wrapper.find('[data-test="agent-signal-detail-trace-lock"]').exists()).toBe(true);
    await wrapper.find('[data-test="row"]').trigger("click");
    expect(open).not.toHaveBeenCalled();
  });

  it("opens the trace in a new tab when the license enables traces", async () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    const wrapper = await mountPanel({ traces: "enabled" });

    expect(wrapper.find('[data-test="agent-signal-detail-trace-lock"]').exists()).toBe(false);
    await wrapper.find('[data-test="row"]').trigger("click");
    expect(open).toHaveBeenCalledWith(
      expect.stringContaining("trace_id=t-1"),
      "_blank",
      expect.any(String),
    );
  });
});

describe("buildAgentClimbFilter", () => {
  it("adds env and version clauses when both are provided", () => {
    const sql = buildAgentClimbFilter(CALLER_EXPR, "my-agent", {
      env: "prod",
      version: "2.1",
    });
    expect(sql).toContain("c.gen_ai_agent_env = 'prod'");
    expect(sql).toContain("c.gen_ai_agent_version = '2.1'");
  });

  it("is byte-identical to the agent-only predicate when env/version are absent (agent set)", () => {
    const sql = buildAgentClimbFilter(CALLER_EXPR, "my-agent", {});
    expect(sql).toBe(`${CALLER_EXPR} = 'my-agent'`);
  });

  it("is byte-identical to the agent-only predicate when agent, env, version are all absent", () => {
    const sql = buildAgentClimbFilter(CALLER_EXPR, undefined, {});
    expect(sql).toBe("1=1");
  });

  it("escapes single quotes in env/version", () => {
    const sql = buildAgentClimbFilter(CALLER_EXPR, undefined, {
      env: "o'reilly",
      version: "1'0",
    });
    expect(sql).toContain("c.gen_ai_agent_env = 'o''reilly'");
    expect(sql).toContain("c.gen_ai_agent_version = '1''0'");
  });

  it("pins a variant's missing env to not set, beside its version", () => {
    const sql = buildAgentClimbFilter(CALLER_EXPR, "research-agent", {
      env: UNSET,
      version: "2.3.0",
    });
    expect(sql).toBe(
      `${CALLER_EXPR} = 'research-agent' AND c.gen_ai_agent_version = '2.3.0' AND (c.gen_ai_agent_env IS NULL OR c.gen_ai_agent_env = '')`,
    );
  });
});

describe("errorDetailExpr", () => {
  it("coalesces only the error-detail columns the stream has", () => {
    const expr = errorDetailExpr(new Set(["status_message", "exception_message", "span_id"]));
    expect(expr).toBe("COALESCE(NULLIF(c.status_message, ''), NULLIF(c.exception_message, ''))");
    expect(expr).not.toContain("error_message");
  });

  it("is null when the stream has none, so no query names a missing column", () => {
    expect(errorDetailExpr(new Set(["span_id"]))).toBeNull();
  });
});

const bot = { name: "bot" };

describe("failure drill-down SQL", () => {
  const detail = "COALESCE(NULLIF(c.status_message, ''))";

  it("counts distinct error spans per message, not joined rows", () => {
    const sql = failureErrorsSql("s", bot, detail);
    expect(sql).toContain("COUNT(DISTINCT c.span_id) AS occurrences");
    expect(sql).not.toContain("COUNT(*)");
  });

  it("counts distinct error spans per trace, not joined rows", () => {
    const sql = failureTracesSql("s", bot);
    expect(sql).toContain("COUNT(DISTINCT c.span_id) AS spans");
    expect(sql).not.toContain("COUNT(*)");
  });

  it("counts a loop's distinct tool spans per trace, so a re-exported trace is not multiplied", () => {
    const sql = loopTracesSql("s", bot, "o'k");
    expect(sql).toContain("COUNT(DISTINCT c.span_id) AS repeats");
    expect(sql).toContain("c.gen_ai_tool_name = 'o''k'");
    expect(sql).not.toContain("COUNT(*)");
  });
});

describe("drill-down ancestor climb", () => {
  const detail = "COALESCE(NULLIF(c.status_message, ''))";
  const scoped = { ...bot, env: "prod", version: UNSET };
  const queries = {
    errors: failureErrorsSql("llm", bot, detail),
    traces: failureTracesSql("llm", bot),
    loop: loopTracesSql("llm", bot, "search"),
  };

  it("resolves the owning agent over four ancestors, then the service", () => {
    expect(CALLER_EXPR).toBe(
      "COALESCE(c.gen_ai_agent_name, p1.gen_ai_agent_name, p2.gen_ai_agent_name, p3.gen_ai_agent_name, p4.gen_ai_agent_name, c.service_name)",
    );
  });

  it.each(Object.entries(queries))(
    "reads the %s query's ancestors once from the listed traces, not the stream per level",
    (_, sql) => {
      expect(sql).not.toMatch(/JOIN "llm" AS p\d/);
      expect(sql.match(/LEFT JOIN "llm_spans" AS p\d/g)).toHaveLength(4);
      expect(sql).toContain(
        'LEFT JOIN "llm_spans" AS p1 ON c.reference_parent_span_id = p1.span_id AND c.trace_id = p1.trace_id',
      );
      expect(sql).toContain(
        'LEFT JOIN "llm_spans" AS p4 ON p3.reference_parent_span_id = p4.span_id AND c.trace_id = p4.trace_id',
      );
      expect(sql).not.toMatch(/p\d\.trace_id = p\d\.trace_id/);
      // The spans stay on the left: the server can keep one right-hand row per join key.
      expect(sql).toMatch(
        /FROM "llm" AS s JOIN \(SELECT c\.trace_id FROM "llm" AS c WHERE .+ GROUP BY c\.trace_id\) AS t ON s\.trace_id = t\.trace_id\) SELECT/,
      );
      // The listed spans, their traces and those traces' spans: three reads of the stream.
      expect(sql.match(/(FROM|JOIN) "llm" /g)).toHaveLength(3);
    },
  );

  it.each(Object.entries(queries))("copies the %s query's ancestor strings to Utf8", (_, sql) => {
    for (const column of ["trace_id", "span_id", "reference_parent_span_id", "gen_ai_agent_name"])
      expect(sql).toContain(`arrow_cast(s.${column}, 'Utf8') AS ${column}`);
    expect(sql.match(/arrow_cast\(/g)).toHaveLength(4);
  });

  it.each([
    [queries.errors, "c.span_status = 'ERROR'"],
    [queries.traces, "c.span_status = 'ERROR'"],
    [queries.loop, "c.gen_ai_tool_name = 'search' AND c.gen_ai_operation_name = 'execute_tool'"],
  ])("narrows the traces to listed spans without an own agent (%#)", (sql, listed) => {
    expect(sql).toContain(
      `WHERE ${listed} AND c.gen_ai_agent_name IS NULL GROUP BY c.trace_id) AS t`,
    );
    expect(sql).toContain(`FROM "llm" AS c WHERE ${listed}) AS c LEFT JOIN "llm_spans" AS p1`);
    expect(sql).toContain(`c.trace_id = p4.trace_id WHERE ${CALLER_EXPR} = 'bot'`);
  });

  // Without the DISTINCT the server keeps all ancestors in memory for the first join, not these spans.
  it.each([
    ["errors", queries.errors, `, ${detail} AS message`],
    ["traces", queries.traces, ""],
    ["loop", queries.loop, ""],
  ])("joins the ancestors to the distinct listed spans in the %s query", (_, sql, message) => {
    if (message) expect(sql).toMatch(/SELECT c\.message AS message, .+ GROUP BY c\.message ORDER/);
    expect(sql).toContain(
      `FROM (SELECT DISTINCT c.trace_id, c.span_id, c.reference_parent_span_id, c.gen_ai_agent_name, c.service_name${message} FROM "llm" AS c WHERE `,
    );
  });

  it.each([
    ["errors", failureErrorsSql("llm", scoped, detail)],
    ["traces", failureTracesSql("llm", scoped)],
    ["loop", loopTracesSql("llm", scoped, "search")],
  ])(
    "scopes the %s query's trace ids to the variant and leaves the ancestors unscoped",
    (_, sql) => {
      const variant =
        "(c.gen_ai_agent_version IS NULL OR c.gen_ai_agent_version = '') AND c.gen_ai_agent_env = 'prod'";
      const [cte, outer] = sql.split(" AS t ON ");
      expect(cte).toContain(`${variant} AND c.gen_ai_agent_name IS NULL GROUP BY c.trace_id)`);
      expect(outer).toContain(`${variant}) AS c LEFT JOIN`);
      expect(sql).not.toMatch(/\b[sp]\d?\.gen_ai_agent_(version|env)/);
    },
  );
});

describe("drill-down for an unknown agent", () => {
  const unknown = { env: "prod", version: "2.3.0" };
  const listed = {
    errors: failureErrorsSql("llm", unknown, "c.status_message"),
    traces: failureTracesSql("llm", unknown),
    loop: loopTracesSql("llm", unknown, "search"),
  };

  it.each(Object.entries(listed))(
    "reads the %s query's spans without ancestors, keeps the variant and never names the agent column",
    (_, sql) => {
      expect(sql).toMatch(/^SELECT /);
      expect(sql).not.toContain("JOIN");
      expect(sql).not.toContain("gen_ai_agent_name");
      expect(sql).toContain("c.gen_ai_agent_version = '2.3.0' AND c.gen_ai_agent_env = 'prod'");
    },
  );
});

describe("cost drill-down SQL", () => {
  // The sum repeats a cost per duplicate ancestor, so the query stays the four direct joins.
  const joins =
    'LEFT JOIN "llm" AS p1 ON c.reference_parent_span_id = p1.span_id AND c.trace_id = p1.trace_id LEFT JOIN "llm" AS p2 ON p1.reference_parent_span_id = p2.span_id AND p1.trace_id = p2.trace_id LEFT JOIN "llm" AS p3 ON p2.reference_parent_span_id = p3.span_id AND p2.trace_id = p3.trace_id LEFT JOIN "llm" AS p4 ON p3.reference_parent_span_id = p4.span_id AND p3.trace_id = p4.trace_id';

  it.each([
    [{ ...bot, version: "2" }, `${CALLER_EXPR} = 'bot' AND c.gen_ai_agent_version = '2'`],
    [{}, "1=1"],
  ])("joins the stream itself once per level (%#)", (agent, where) => {
    expect(costTracesSql("llm", agent)).toBe(
      `SELECT c.trace_id AS trace_id, ROUND(SUM(c.gen_ai_usage_cost), 4) AS cost, SUM(c.gen_ai_usage_total_tokens) AS tokens FROM "llm" AS c ${joins} WHERE ${where} AND c.gen_ai_usage_cost IS NOT NULL GROUP BY c.trace_id ORDER BY cost DESC LIMIT 50`,
    );
  });
});

describe("explainSignalPrompt failure evidence", () => {
  const evidence = {
    stream: "s",
    errors: [{ message: "boom", occurrences: 3 }],
    traces: [{ trace_id: "t1", measure: "2 error spans" }],
  };

  it("says a failure signal's evidence covers all of the agent's failure classes", () => {
    const prompt = explainSignalPrompt(
      { signalType: "failure", agent: "a", failClass: "unclassified", count: 9 },
      evidence,
    );
    const errorsLine = prompt.split("\n").find((l) => l.includes('"boom"'))!;
    const tracesLine = prompt.split("\n").find((l) => l.includes("t1"))!;
    expect(errorsLine).toMatch(/all of this agent's failure classes/);
    expect(tracesLine).toMatch(/all of this agent's failure classes/);
  });

  it("does not add the all-classes qualifier to other signals", () => {
    const prompt = explainSignalPrompt({ signalType: "cost", agent: "a" }, evidence);
    expect(prompt).not.toMatch(/all of this agent's failure classes/);
  });

  it("names a variant's missing env in the prompt", () => {
    const prompt = explainSignalPrompt(
      { signalType: "loop", agent: "a", tool: "web_search" },
      { ...evidence, env: UNSET, version: "2.3.0" },
    );
    expect(prompt).toContain("Agent no env, version 2.3.0.");
    expect(prompt).not.toContain(UNSET);
  });

  it("counts one trace in the singular", () => {
    const prompt = explainSignalPrompt(
      { signalType: "loop", agent: "a", tool: "t", calls: 12, traces: 1, ratio: 12 },
      evidence,
    );
    expect(prompt).toContain("(12 calls over 1 trace)");
  });
});

describe("AgentSignalDetailPanel — late responses", () => {
  const ODrawer = defineComponent({
    setup:
      (_, { slots }) =>
      () =>
        h("div", slots.default?.()),
  });
  const OButton = defineComponent({
    setup:
      (_, { slots }) =>
      () =>
        h("button", slots.default?.()),
  });
  const loopRow = (agent: string, tool: string, agentRaw: string | null = agent) => ({
    signalType: "loop" as const,
    agent,
    agentRaw,
    tool,
  });
  const hits = (traceId: string) => ({ data: { hits: [{ trace_id: traceId, repeats: 12 }] } });

  it("explains the row it shows when the previous row's traces answer last", async () => {
    const previous = Promise.withResolvers<unknown>();
    const current = Promise.withResolvers<unknown>();
    mockSearch.mockReturnValueOnce(previous.promise).mockReturnValueOnce(current.promise);
    const wrapper = mount(AgentSignalDetailPanel, {
      props: {
        open: false,
        row: null,
        sourceStream: "default",
        explainable: true,
        agentEnv: "prod",
        agentVersion: "2.3.0",
      },
      global: {
        plugins: [
          i18n,
          createRouter({ history: createMemoryHistory(), routes: [] }),
          createStore({ state: { selectedOrganization: { identifier: "test-org" } } }),
        ],
        stubs: {
          ODrawer,
          OButton,
          OIcon: true,
          OTable: true,
          OAgentBadges: true,
          OTruncatedText: true,
        },
      },
    });
    await wrapper.setProps({ open: true, row: loopRow("research-agent", "web_search") });
    await wrapper.setProps({ row: loopRow("support-bot", "lookup_order") });
    // Switching rows cancels the previous row's search on the client and in the query manager.
    const [previousCall] = mockSearch.mock.calls[mockSearch.mock.calls.length - 2];
    expect(previousCall.signal.aborted).toBe(true);
    // The request must keep our traceparent, or the server cancels an id it never saw.
    expect(previousCall.cancel_by_traceparent).toBe(true);
    // The drawer reads the ancestors from the narrowed spans, not from the stream itself.
    expect(previousCall.query.query.sql).toContain('LEFT JOIN "default_spans" AS p1');
    expect(previousCall.query.query.sql).toContain(
      "c.gen_ai_agent_version = '2.3.0' AND c.gen_ai_agent_env = 'prod'",
    );
    const previousTraceId = previousCall.traceparent.split("-")[1];
    expect(mockDeleteRunning).toHaveBeenCalledWith("test-org", [previousTraceId]);
    const explainButton = () => wrapper.find('[data-test="agent-signal-detail-explain"]');

    previous.resolve(hits("research-trace"));
    await flushPromises();
    // The current row is still loading: Explain waits for its evidence.
    expect(explainButton().attributes("disabled")).toBeDefined();

    current.resolve(hits("support-trace"));
    await flushPromises();
    expect(explainButton().attributes("disabled")).toBeUndefined();
    await explainButton().trigger("click");

    const sent = JSON.stringify(wrapper.emitted("sendToAiChat"));
    expect(sent).toContain("support-trace");
    expect(sent).not.toContain("research-trace");
    // The drawer closes so the chat panel beneath it shows the answer.
    expect(wrapper.emitted("update:open")?.at(-1)).toEqual([false]);

    mockSearch.mockResolvedValueOnce(hits("orphan-trace"));
    await wrapper.setProps({ row: loopRow("(unknown agent)", "web_search", null) });
    await flushPromises();
    // No agent to match, so neither the display name nor the agent column reaches the SQL.
    expect(mockSearch.mock.lastCall?.[0].query.query.sql).not.toMatch(
      /unknown agent|gen_ai_agent_name/,
    );
  });
});
