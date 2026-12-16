// Copyright 2026 OpenObserve Inc.
//
// @vitest-environment jsdom
//
// Scope resolution on the Agent Behavior page: the URL's agent/env/version win
// over the first-agent default, an org with LLM spans but no agent identity
// opens in Stream mode with the no-agent-identity banner, and a new date window
// settles the scope again.

import { ref } from "vue";

const mockListAgents = vi.fn();
const mockGetStreams = vi.fn();
const mockRouteQuery: Record<string, string> = {};
const mockRouterReplace = vi.fn(() => Promise.resolve());
const mockTimeRange = ref({ startTime: 1_700_000_000_000_000, endTime: 1_700_000_900_000_000 });

// The agents API is Enterprise/Cloud-only; CI has no .env to turn it on.
vi.mock("@/aws-exports", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@/aws-exports")>();
  return { default: { ...mod.default, isEnterprise: "true" } };
});

vi.mock("@/services/gen-ai-agent-mapping.service", () => ({
  default: { listAgents: (...args: any[]) => mockListAgents(...args) },
}));

vi.mock("@/composables/useStreams", () => ({
  default: () => ({ getStreams: (...args: any[]) => mockGetStreams(...args) }),
}));

vi.mock("vue-router", () => ({
  useRoute: () => ({ query: mockRouteQuery }),
  useRouter: () => ({ replace: mockRouterReplace }),
}));

vi.mock("vuex", () => ({
  useStore: () => ({ state: { selectedOrganization: { identifier: "test-org" } } }),
}));
// The saved AI scope is stamped with the app store's org; vuex is mocked here, so the store is too.
vi.mock("@/stores", () => ({
  default: { state: { selectedOrganization: { identifier: "test-org" } } },
}));

vi.mock("vue-i18n", () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

vi.mock("@/enterprise/composables/useAiDateController", () => ({
  useAiDateController: () => ({
    dateState: ref({ valueType: "relative", relativeTimePeriod: "15m" }),
    timeRange: mockTimeRange,
    applyRelative: vi.fn(),
    onDateChange: vi.fn(),
    DEFAULT_RELATIVE: "15m",
  }),
}));

vi.mock("@/enterprise/composables/useChildRefresh", () => ({
  useChildRefresh: () => ({ lastRunAt: ref(null), isLoading: ref(false), refresh: vi.fn() }),
}));

vi.mock("@/enterprise/components/AIObservability/AiPageShell.vue", () => ({
  default: { name: "AiPageShell", template: `<div><slot name="subnav" /><slot /></div>` },
}));

vi.mock("@/enterprise/components/AIObservability/AiScopeBar.vue", () => ({
  default: { name: "AiScopeBar", template: `<div />` },
}));

vi.mock("@/enterprise/components/AIObservability/AiNoAgentIdentityBanner.vue", () => ({
  default: { name: "AiNoAgentIdentityBanner", template: `<div />` },
}));

vi.mock("./AgentBehaviorPanel.vue", () => ({
  default: {
    name: "AgentBehaviorPanel",
    props: ["sourceStream", "agentFilter", "agentEnv", "agentVersion", "scopeReady"],
    template: `<div />`,
  },
}));

import { describe, it, expect, vi, beforeEach } from "vitest";
import { mount, flushPromises, enableAutoUnmount } from "@vue/test-utils";
import { afterEach } from "vitest";
import AgentBehaviorPage from "./AgentBehaviorPage.vue";
import { queryClient } from "@/composables/query/queryClient";

enableAutoUnmount(afterEach);

const at = (name: string, stream: string, env: string, version: string) => ({
  name,
  id: `id-${name}-${env}`,
  source_stream: stream,
  source_stream_type: "traces",
  env,
  version,
});

// The default stream is picked from a separate 24 h agents read; these count the page window's reads.
const windowAgentReads = () =>
  mockListAgents.mock.calls.filter(([, start]) => start === mockTimeRange.value.startTime).length;

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  queryClient.clear();
  for (const k of Object.keys(mockRouteQuery)) delete mockRouteQuery[k];
  mockTimeRange.value = { startTime: 1_700_000_000_000_000, endTime: 1_700_000_900_000_000 };
  mockGetStreams.mockResolvedValue({
    list: [{ name: "llm_traces", settings: { is_llm_stream: true } }],
  });
});

describe("AgentBehaviorPage — scope", () => {
  it("writes the store's org into the scope URL, not the route's previous org", async () => {
    mockRouteQuery.org_identifier = "old-org";
    mockListAgents.mockResolvedValue({ agents: [at("omp", "s_prod", "production", "2")] });
    const wrapper = mount(AgentBehaviorPage);
    await flushPromises();
    (wrapper.vm as any).onFilterModeChange("agent");
    await flushPromises();
    const queries = mockRouterReplace.mock.calls.map((c: any[]) => c[0].query);
    expect(queries.some((q: any) => q.type === "agent")).toBe(true);
    for (const q of queries) expect(q.org_identifier).toBe("test-org");
  });
  it("opens on the agent, env and version in the URL, not the first agent", async () => {
    Object.assign(mockRouteQuery, { agent: "omp", env: "production", version: "2" });
    mockListAgents.mockResolvedValue({
      agents: [
        at("a23ca1dd38a1ff350", "s_hash", "staging", "1"),
        at("omp", "s_staging", "staging", "2"),
        at("omp", "s_prod", "production", "2"),
      ],
    });

    const wrapper = mount(AgentBehaviorPage);
    await flushPromises();

    const panel = wrapper.findComponent({ name: "AgentBehaviorPanel" });
    expect(panel.props("agentFilter")).toBe("omp");
    expect(panel.props("agentEnv")).toBe("production");
    expect(panel.props("agentVersion")).toBe("2");
    expect(panel.props("sourceStream")).toBe("s_prod");
    expect(windowAgentReads()).toBe(1);
  });

  it("withholds the stream from the panel until the scope is settled", async () => {
    mockListAgents.mockReturnValue(new Promise(() => {}));
    const wrapper = mount(AgentBehaviorPage);
    await flushPromises();

    const panel = wrapper.findComponent({ name: "AgentBehaviorPanel" });
    expect(panel.props("scopeReady")).toBe(false);
    expect(panel.props("sourceStream")).toBe("");
  });

  it("opens in Stream mode with the no-agent-identity banner when the window has no agents", async () => {
    mockListAgents.mockResolvedValue({ agents: [] });

    const wrapper = mount(AgentBehaviorPage);
    await flushPromises();

    const panel = wrapper.findComponent({ name: "AgentBehaviorPanel" });
    expect(panel.props("sourceStream")).toBe("llm_traces");
    expect(panel.props("agentFilter")).toBe("");
    expect(wrapper.findComponent({ name: "AiNoAgentIdentityBanner" }).exists()).toBe(true);
  });

  it("opens on the window's first agent, and settles the scope again for a picked window without agents", async () => {
    mockListAgents.mockResolvedValue({ agents: [at("omp", "llm_traces", "production", "2")] });
    const wrapper = mount(AgentBehaviorPage);
    await flushPromises();
    const panel = () => wrapper.findComponent({ name: "AgentBehaviorPanel" });
    expect(panel().props("agentFilter")).toBe("omp");
    expect(panel().props("sourceStream")).toBe("llm_traces");
    expect(wrapper.findComponent({ name: "AiNoAgentIdentityBanner" }).exists()).toBe(false);

    // A day earlier: no agents there, so the page falls back to Stream mode.
    mockListAgents.mockResolvedValue({ agents: [] });
    mockTimeRange.value = {
      startTime: 1_699_913_600_000_000,
      endTime: 1_699_914_500_000_000,
    };
    wrapper
      .findComponent({ name: "AiPageShell" })
      .vm.$emit("date-change", { userChangedValue: true });
    await flushPromises();

    expect(windowAgentReads()).toBe(1);
    expect(panel().props("agentFilter")).toBe("");
    expect(panel().props("sourceStream")).toBe("llm_traces");
    expect(wrapper.findComponent({ name: "AiNoAgentIdentityBanner" }).exists()).toBe(true);
  });

  it("does not reload on the window replay the date picker fires on mount", async () => {
    mockListAgents.mockResolvedValue({ agents: [at("omp", "s_prod", "production", "2")] });
    const wrapper = mount(AgentBehaviorPage);
    await flushPromises();
    wrapper
      .findComponent({ name: "AiPageShell" })
      .vm.$emit("date-change", { userChangedValue: false });
    await flushPromises();
    expect(windowAgentReads()).toBe(1);
  });

  // Before, the default stream landing after the read replaced the user's pick.
  it("keeps a stream picked while the default stream is being looked up", async () => {
    mockGetStreams.mockResolvedValue({
      list: [
        { name: "busy", settings: { is_llm_stream: true } },
        { name: "picked", settings: { is_llm_stream: true } },
      ],
    });
    const dayRead = Promise.withResolvers<{ agents: ReturnType<typeof at>[] }>();
    mockListAgents.mockImplementation((_org: string, start: number) =>
      start === mockTimeRange.value.startTime ? Promise.resolve({ agents: [] }) : dayRead.promise,
    );
    const wrapper = mount(AgentBehaviorPage);
    await flushPromises();

    wrapper.findComponent({ name: "AiScopeBar" }).vm.$emit("update:activeStream", "picked");
    dayRead.resolve({ agents: [at("omp", "busy", "production", "2")] });
    await flushPromises();

    expect(wrapper.findComponent({ name: "AgentBehaviorPanel" }).props("sourceStream")).toBe(
      "picked",
    );
  });
});
