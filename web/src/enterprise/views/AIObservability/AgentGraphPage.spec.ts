// Copyright 2026 OpenObserve Inc.
//
// @vitest-environment jsdom
//
// Regression tests for the Agent Graph page's stream-gating logic.
//
// The bug: in "agent" mode the page fell back to the `default` trace stream
// whenever no agent was selected (e.g. no agents in the time window, or before
// loadAgents() resolved). ServiceGraph loads on mount, so it queried `default`
// and rendered that whole stream's service topology instead of an agent graph —
// the wrong graph that "only a refresh fixed". These tests pin the corrected
// behavior: ServiceGraph mounts ONLY once a real agent stream is resolved, and a
// "no agents" empty state renders otherwise — never the default-stream graph.

// ---------------------------------------------------------------------------
// vi.mock() calls MUST be hoisted above imports.
// ---------------------------------------------------------------------------
import { reactive } from "vue";

const mockListAgents = vi.fn();
const mockGetStreams = vi.fn();
const mockRouteQuery: Record<string, string> = {};
const mockRouterReplace = vi.fn(() => Promise.resolve());
const mockRouterResolve = vi.fn((location: { query: Record<string, string> }) => ({
  href: `/traces?${new URLSearchParams(location.query)}`,
}));

// Module-scoped traces store singleton (mirrors useTraces()).
const mockSearchObj = reactive({
  data: {
    datetime: {
      type: "relative",
      relativeTimePeriod: "15m",
      startTime: 0,
      endTime: 0,
    },
    stream: { selectedStream: { value: "" } },
  },
  meta: {
    serviceGraphVisualizationType: "tree",
    serviceGraphLayoutType: "horizontal",
  },
});

// The agents API is Enterprise/Cloud-only; CI has no .env to turn it on.
vi.mock("@/aws-exports", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@/aws-exports")>();
  return { default: { ...mod.default, isEnterprise: "true" } };
});

vi.mock("@/services/gen-ai-agent-mapping.service", () => ({
  default: {
    listAgents: (...args: any[]) => mockListAgents(...args),
  },
}));

vi.mock("@/composables/useTraces", () => ({
  default: vi.fn(() => ({ searchObj: mockSearchObj })),
}));

vi.mock("vuex", () => ({
  useStore: vi.fn(() => ({
    state: { selectedOrganization: { identifier: "test-org" } },
  })),
}));
// The saved AI scope is stamped with the app store's org; vuex is mocked here, so the store is too.
vi.mock("@/stores", () => ({
  default: { state: { selectedOrganization: { identifier: "test-org" } } },
}));

vi.mock("@/composables/useStreams", () => ({
  default: () => ({ getStreams: (...args: any[]) => mockGetStreams(...args) }),
}));

vi.mock("vue-router", () => ({
  useRoute: () => ({ query: mockRouteQuery }),
  useRouter: () => ({ replace: mockRouterReplace, resolve: mockRouterResolve }),
}));

vi.mock("@/enterprise/components/AIObservability/AiNoAgentIdentityBanner.vue", () => ({
  default: { name: "AiNoAgentIdentityBanner", template: `<div />` },
}));

vi.mock("vue-i18n", () => ({
  useI18n: vi.fn(() => ({
    t: (key: string) => key,
  })),
}));

// Only relative-time resolution is exercised; return a fixed window.
vi.mock("@/utils/date", () => ({
  getConsumableRelativeTime: vi.fn(() => ({ startTime: 100, endTime: 200 })),
}));

// ServiceGraph is loaded via defineAsyncComponent(() => import(...)). Under
// jsdom that async wrapper doesn't resolve into the DOM when gated behind a
// v-if that flips true only after mount (which is exactly our case). Replace
// defineAsyncComponent with a synchronous stub so we can assert (a) whether the
// graph mounted at all and (b) which stream/viz/layout it was handed.
vi.mock("vue", async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    defineAsyncComponent: () =>
      actual.defineComponent({
        name: "ServiceGraphStub",
        props: ["streamFilter", "vizType", "layoutType", "hideStreamSelector", "agentHighlight"],
        template: `<div data-test="service-graph-stub" :data-stream="streamFilter" :data-viz="vizType" :data-layout="layoutType" />`,
      }),
  };
});

// The page also starts the download itself; the stub above stands in for the component.
vi.mock("@/plugins/traces/ServiceGraph.vue", () => ({ default: {} }));

// Design-system stubs — reduced to just the contract these tests read.
vi.mock("@/lib/core/PageLayout/OPageLayout.vue", () => ({
  default: {
    name: "OPageLayout",
    template: `<div class="o-page-layout"><slot name="actions" /><slot name="subnav" /><slot /></div>`,
  },
}));

vi.mock("@/components/DateTime.vue", () => ({
  default: { name: "DateTime", template: `<div class="date-time" />` },
}));

vi.mock("@/lib/forms/Select/OSelect.vue", () => ({
  default: {
    name: "OSelect",
    props: ["modelValue", "options", "label"],
    emits: ["update:model-value"],
    // Expose each option's value so tests can inspect what a select offers.
    template: `<div class="o-select" :data-label="label" :data-value="modelValue">
      <span
        v-for="o in (options || [])"
        :key="o.value ?? o"
        class="o-select-option"
        :data-option="o.value ?? o"
      >{{ o.label ?? o }}</span>
    </div>`,
  },
}));

vi.mock("@/lib/core/ToggleGroup/OToggleGroup.vue", () => ({
  default: {
    name: "OToggleGroup",
    props: ["modelValue"],
    emits: ["update:model-value"],
    template: `<div class="o-toggle-group" :data-value="modelValue"><slot /></div>`,
  },
}));

vi.mock("@/lib/core/ToggleGroup/OToggleGroupItem.vue", () => ({
  default: {
    name: "OToggleGroupItem",
    template: `<button class="o-toggle-item"><slot /></button>`,
  },
}));

vi.mock("@/lib/core/Icon/OIcon.vue", () => ({
  default: {
    name: "OIcon",
    props: ["name", "size"],
    // inheritAttrs (default true) lands data-test on the root <i>; also expose
    // the icon name + slot so the version-agnostic hint (icon + tooltip) is
    // assertable.
    template: `<i class="o-icon" :data-name="name"><slot /></i>`,
  },
}));

vi.mock("@/lib/overlay/Tooltip/OTooltip.vue", () => ({
  default: {
    name: "OTooltip",
    props: ["content", "maxWidth", "side"],
    template: `<span class="o-tooltip" :data-content="content" />`,
  },
}));

vi.mock("@/lib/core/RefreshButton/ORefreshButton.vue", () => ({
  default: { name: "ORefreshButton", template: `<button class="o-refresh" />` },
}));

vi.mock("@/lib/feedback/Spinner/OSpinner.vue", () => ({
  default: { name: "OSpinner", template: `<div class="o-spinner" />` },
}));

vi.mock("@/lib/core/EmptyState/OEmptyState.vue", () => ({
  default: {
    name: "OEmptyState",
    props: ["title", "description", "illustration", "size"],
    template: `<div class="o-empty-state" :data-title="title" />`,
  },
}));

vi.mock("@/components/shared/SkeletonBox.vue", () => ({
  default: { name: "SkeletonBox", template: `<div class="skeleton-box" />` },
}));

import { describe, it, expect, vi, beforeEach } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
vi.mock("@/services/product_analytics", () => ({ default: { track: vi.fn() } }));
import analytics from "@/services/product_analytics";
import AgentGraphPage from "./AgentGraphPage.vue";
import { queryClient } from "@/composables/query/queryClient";
import { b64EncodeUnicode } from "@/utils/zincutils";

const AGENT = {
  name: "sre_agent",
  id: null,
  source_stream: "sre_agent_traces_production",
  source_stream_type: "traces",
};

async function mountPage() {
  const wrapper = mount(AgentGraphPage);
  await flushPromises();
  return wrapper;
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  // The agents query is cached per window bucket; each test brings its own list.
  queryClient.clear();
  for (const k of Object.keys(mockRouteQuery)) delete mockRouteQuery[k];
  mockGetStreams.mockResolvedValue({
    list: [{ name: "llm_traces", settings: { is_llm_stream: true } }],
  });
});

describe("AgentGraphPage — agent-mode stream gating", () => {
  it("writes the store's org into the scope URL, not the route's previous org", async () => {
    mockRouteQuery.org_identifier = "old-org";
    mockListAgents.mockResolvedValue({ agents: [AGENT] });
    const wrapper = await mountPage();
    (wrapper.vm as any).onFilterModeChange("agent");
    await flushPromises();
    const queries = mockRouterReplace.mock.calls.map((c: any[]) => c[0].query);
    expect(queries.some((q: any) => q.type === "agent")).toBe(true);
    for (const q of queries) expect(q.org_identifier).toBe("test-org");
  });
  it("mounts ServiceGraph with the SELECTED agent's source_stream (not 'default')", async () => {
    mockListAgents.mockResolvedValue({ agents: [AGENT] });

    const wrapper = await mountPage();

    const sg = wrapper.find('[data-test="service-graph-stub"]');
    expect(sg.exists()).toBe(true);
    expect(sg.attributes("data-stream")).toBe("sre_agent_traces_production");
    // Must never fall back to the default stream.
    expect(sg.attributes("data-stream")).not.toBe("default");
  });

  it("opens in Stream mode on the LLM stream with the no-agent-identity banner when no agents are discovered", async () => {
    mockListAgents.mockResolvedValue({ agents: [] });

    const wrapper = await mountPage();

    // An LLM stream without agent identity is still graphed (never `default`).
    const sg = wrapper.find('[data-test="service-graph-stub"]');
    expect(sg.exists()).toBe(true);
    expect(sg.attributes("data-stream")).toBe("llm_traces");
    expect((wrapper.vm as any).filterMode).toBe("stream");
    expect(wrapper.findComponent({ name: "AiNoAgentIdentityBanner" }).exists()).toBe(true);
  });

  it("shows the 'no agents' empty state — NOT the default service graph — when there are no agents and no LLM stream", async () => {
    mockListAgents.mockResolvedValue({ agents: [] });
    mockGetStreams.mockResolvedValue({ list: [] });

    const wrapper = await mountPage();

    expect(wrapper.find('[data-test="service-graph-stub"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="agent-graph-no-agents"]').exists()).toBe(true);
    // A page-level empty state draws at Logs' page size.
    expect(wrapper.findComponent({ name: "OEmptyState" }).props("size")).toBe("hero");
  });

  it("keeps an explicit Agent choice from the URL even when no agents are discovered", async () => {
    mockRouteQuery.type = "agent";
    mockListAgents.mockResolvedValue({ agents: [] });

    const wrapper = await mountPage();

    expect((wrapper.vm as any).filterMode).toBe("agent");
    expect(wrapper.find('[data-test="service-graph-stub"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="agent-graph-no-agents"]').exists()).toBe(true);
  });

  async function pickWindow(wrapper: any, userChangedValue: boolean, startTime: number) {
    wrapper.findComponent({ name: "AiPageShell" }).vm.$emit("date-change", {
      valueType: "absolute",
      startTime,
      endTime: startTime + 1_000_000,
      userChangedValue,
    });
    await flushPromises();
  }

  it("decides an auto mode again when the user picks a window with no agents", async () => {
    mockListAgents.mockResolvedValue({ agents: [AGENT] });
    const wrapper = await mountPage();
    expect((wrapper.vm as any).filterMode).toBe("agent");

    // A replay (not the user's pick) of a window with no agents decides nothing.
    mockListAgents.mockResolvedValue({ agents: [] });
    await pickWindow(wrapper, false, 1_600_000_000_000_000);
    expect((wrapper.vm as any).filterMode).toBe("agent");

    await pickWindow(wrapper, true, 1_500_000_000_000_000);
    expect((wrapper.vm as any).filterMode).toBe("stream");
  });

  it("keeps an explicit Agent choice when the user picks a window with no agents", async () => {
    mockRouteQuery.type = "agent";
    mockListAgents.mockResolvedValue({ agents: [AGENT] });
    const wrapper = await mountPage();

    mockListAgents.mockResolvedValue({ agents: [] });
    await pickWindow(wrapper, true, 1_500_000_000_000_000);
    expect((wrapper.vm as any).filterMode).toBe("agent");
  });

  it("opens on the agent, env and version named in the URL, not the first agent", async () => {
    mockRouteQuery.agent = "omp";
    mockRouteQuery.env = "production";
    mockRouteQuery.version = "2";
    mockListAgents.mockResolvedValue({
      agents: [
        {
          name: "a23ca1dd38a1ff350",
          id: "a23ca1dd38a1ff350",
          source_stream: "s1",
          source_stream_type: "traces",
          env: "staging",
          version: "1",
        },
        {
          name: "omp",
          id: "agent-omp",
          source_stream: "s_staging",
          source_stream_type: "traces",
          env: "staging",
          version: "2",
        },
        {
          name: "omp",
          id: "agent-omp",
          source_stream: "s_prod",
          source_stream_type: "traces",
          env: "production",
          version: "1",
        },
        {
          name: "omp",
          id: "agent-omp",
          source_stream: "s_prod2",
          source_stream_type: "traces",
          env: "production",
          version: "2",
        },
      ],
    });

    const wrapper = await mountPage();

    const vm = wrapper.vm as any;
    expect(vm.filterMode).toBe("agent");
    expect([vm.selectedEnv, vm.selectedAgentName, vm.selectedVersion]).toEqual([
      "production",
      "omp",
      "2",
    ]);
    expect(wrapper.find('[data-test="service-graph-stub"]').attributes("data-stream")).toBe(
      "s_prod2",
    );
  });

  it("does not render ServiceGraph while agents are still loading", async () => {
    // Never-resolving listAgents keeps agentsLoaded=false.
    mockListAgents.mockReturnValue(new Promise(() => {}));

    const wrapper = mount(AgentGraphPage);
    await flushPromises();

    expect(wrapper.find('[data-test="service-graph-stub"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="agent-graph-no-agents"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="agent-graph-loading"]').exists()).toBe(true);
  });

  it("passes the page's own vizType/layoutType (independent of the traces store) to ServiceGraph", async () => {
    localStorage.setItem("agentGraph_visualizationType", "graph");
    localStorage.setItem("agentGraph_layoutType", "force");
    // Traces store is on tree/horizontal — must NOT leak through.
    mockSearchObj.meta.serviceGraphVisualizationType = "tree";
    mockSearchObj.meta.serviceGraphLayoutType = "horizontal";
    mockListAgents.mockResolvedValue({ agents: [AGENT] });

    const wrapper = await mountPage();

    const sg = wrapper.find('[data-test="service-graph-stub"]');
    expect(sg.attributes("data-viz")).toBe("graph");
    expect(sg.attributes("data-layout")).toBe("force");
  });

  it("tracks a switch between the tree and graph views", async () => {
    mockListAgents.mockResolvedValue({ agents: [AGENT] });
    const wrapper = await mountPage();

    (wrapper.vm as any).$.setupState.onVizTypeChange("tree");

    expect(analytics.track).toHaveBeenCalledWith("llm_agent_graph_view_changed", { view: "tree" });
  });

  it("hides the Version dropdown (version-agnostic) and shows the version-agnostic hint", async () => {
    mockRouteQuery.agent = "sre_agent";
    mockListAgents.mockResolvedValue({
      agents: [
        { ...AGENT, env: "prod", version: "1" },
        { ...AGENT, env: "prod", version: "2" },
        { ...AGENT, env: "staging", version: "1" },
      ],
    });

    const wrapper = await mountPage();

    // Topology is the same across versions, so the Graph never scopes by one.
    expect(wrapper.find('[data-test="agent-graph-cascade-version"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="agent-graph-cascade-env"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="agent-graph-cascade-agent"]').exists()).toBe(true);
    // The version-agnostic hint (info icon + tooltip) rides beside the cascade.
    const hint = wrapper.find('[data-test="agent-graph-version-agnostic-hint"]');
    expect(hint.exists()).toBe(true);
    expect(hint.find(".o-tooltip").attributes("data-content")).toBe(
      "aiObservability.agentGraph.versionAgnosticHint",
    );
  });

  it("Stream picker offers ONLY the distinct source_streams of discovered agents (not agentless streams)", async () => {
    mockRouteQuery.type = "stream";
    // Two agents across two streams; one stream (streamB) appears twice.
    mockListAgents.mockResolvedValue({
      agents: [
        { name: "a1", id: null, source_stream: "streamA", source_stream_type: "traces" },
        { name: "a2", id: null, source_stream: "streamB", source_stream_type: "traces" },
        { name: "a3", id: null, source_stream: "streamB", source_stream_type: "traces" },
      ],
    });

    const wrapper = await mountPage();

    const streamSelect = wrapper
      .findAll(".o-select")
      .find((s) => s.attributes("data-label") === "aiObservability.scope.stream");
    expect(streamSelect).toBeTruthy();

    const opts = streamSelect!.findAll(".o-select-option");
    const values = opts.map((o) => o.attributes("data-option")).sort();
    // Exactly the agent-bearing streams, de-duplicated. No `default`, no
    // agentless stream like `introspection`.
    expect(values).toEqual(["streamA", "streamB"]);

    // The option label is the BARE stream name (the agent count is rendered as
    // a separate badge beside the picker, not crammed into the truncated label).
    const labelByValue = Object.fromEntries(
      opts.map((o) => [o.attributes("data-option"), o.text()]),
    );
    expect(labelByValue["streamA"]).toBe("streamA");
    expect(labelByValue["streamB"]).toBe("streamB");
  });

  it("keeps the chosen LLM stream when the window holds none of its agents, on open and on a window pick", async () => {
    mockRouteQuery.type = "stream";
    mockRouteQuery.stream = "llm_traces";
    mockListAgents.mockResolvedValue({
      agents: [{ name: "a1", id: null, source_stream: "streamA", source_stream_type: "traces" }],
    });
    const wrapper = await mountPage();
    const activeStream = (w: typeof wrapper) =>
      (w.vm as unknown as { activeStream: string }).activeStream;
    expect(activeStream(wrapper)).toBe("llm_traces");

    await pickWindow(wrapper, true, 1_500_000_000_000_000);
    expect(activeStream(wrapper)).toBe("llm_traces");
    expect(wrapper.find('[data-test="service-graph-stub"]').attributes("data-stream")).toBe(
      "llm_traces",
    );
  });

  it("defaults Stream mode to the agent stream with the newest activity, not the first listed", async () => {
    mockListAgents.mockResolvedValue({
      agents: [
        {
          name: "a1",
          id: null,
          source_stream: "streamA",
          source_stream_type: "traces",
          last_seen: 1,
        },
        {
          name: "a2",
          id: null,
          source_stream: "streamB",
          source_stream_type: "traces",
          last_seen: 9,
        },
      ],
    });

    const wrapper = await mountPage();

    expect((wrapper.vm as unknown as { activeStream: string }).activeStream).toBe("streamB");
  });
  it("opens the node's traces in the Traces explorer when the node panel asks to view traces", async () => {
    mockListAgents.mockResolvedValue({ agents: [AGENT] });
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    const wrapper = await mountPage();

    wrapper.findComponent({ name: "ServiceGraphStub" }).vm.$emit("view-traces", {
      stream: "sre_agent_traces_production",
      serviceName: "sre_agent",
      serviceType: "agent",
      identityExpr: "gen_ai_agent_name",
      timeRange: { startTime: 10, endTime: 20 },
      mode: "traces",
    });

    expect(mockRouterResolve).toHaveBeenCalledWith({
      name: "traces",
      query: {
        org_identifier: "test-org",
        stream: "sre_agent_traces_production",
        from: "10",
        to: "20",
        query: b64EncodeUnicode("gen_ai_agent_name = 'sre_agent'"),
        tab: "traces",
      },
    });
    expect(open).toHaveBeenCalledWith(expect.stringContaining("/traces?"), "_blank");
    open.mockRestore();
  });
});
