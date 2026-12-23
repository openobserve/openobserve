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

// @vitest-environment jsdom
//
// Focused tests for the version-compare wiring in `LLMInsightsDashboard.vue`
// (Task 11): entering/exiting compare mode, the entry button's disabled
// state, and the date-picker disabled contract exposed to the parent page.
// Mirrors `LLMInsightsDashboard.spec.ts`'s mount/mock pattern.

// ---------------------------------------------------------------------------
// vi.mock() calls — hoisted above imports.
// ---------------------------------------------------------------------------

// Like the real composable: resolves to this call's snapshot.
const mockFetchAll = vi.fn(async () => ({ kpi: {}, sparklines: {} }));
const mockCancelAll = vi.fn();
const mockGetStreams = vi.fn().mockResolvedValue({
  list: [{ name: "default", settings: { is_llm_stream: true } }],
});
const mockListAgents = vi.fn();
const mockListVersionsForCompare = vi.fn();
// Sketch-merge compare endpoint: default to no data so run() uses the
// raw-sample fallback. Individual tests can override the resolved value.
const mockCompareAgentVersions = vi.fn().mockResolvedValue({ data: null });
const mockRouterPush = vi.fn();

import { ref } from "vue";

const mockKpi = ref({
  requestCount: 0,
  traceCount: 0,
  errorCount: 0,
  totalTokens: 0,
  totalCost: 0,
  p95DurationMicros: 0,
});
const mockSparklines = ref({
  cost: [],
  tokens: [],
  traces: [],
  p95Micros: [],
  errorRate: [],
});
const mockLoading = ref(false);
const mockP95Loading = ref(false);
const mockError = ref<string | null>(null);
const mockAvailableStreams = ref<string[]>([]);
const mockStreamsLoaded = ref(false);

vi.mock("./composables/useLLMInsights", () => ({
  useLLMInsights: () => ({
    kpi: mockKpi,
    sparklines: mockSparklines,
    loading: mockLoading,
    p95Loading: mockP95Loading,
    view: ref(null),
    p95Unavailable: ref(false),
    partialReasons: ref(null),
    error: mockError,
    lastRunAt: ref(null),
    availableStreams: mockAvailableStreams,
    streamsLoaded: mockStreamsLoaded,
    fetchAll: mockFetchAll,
    restore: vi.fn(),
    cancelAll: mockCancelAll,
    clear: vi.fn(),
  }),
}));

vi.mock("@/composables/useStreams", () => ({
  default: () => ({
    getStreams: mockGetStreams,
    getStream: async () => ({ schema: [] }),
  }),
}));

// useVersionCompare's raw-sample query runner rides fetchQueryDataWithHttpStream
// directly (same transport as useLLMInsights, but not through the mocked
// composable) — stub it to resolve with a spread of raw-sample hits so `run()`
// completes without a real streaming client AND the overlay chart has >=2
// plottable points per series (a single bucket renders the low-res placeholder
// instead of the chart). Each hit carries the `duration`/`cost` fields
// fetchRawSample reads.
const RAW_SAMPLE_HITS = Array.from({ length: 50 }, (_, i) => ({
  duration: 1000 + i * 100,
  cost: 0.01 + i * 0.001,
}));
vi.mock("@/composables/useStreamingSearch", () => ({
  default: () => ({
    fetchQueryDataWithHttpStream: (_req: any, handlers: any) => {
      handlers.data?.({}, { content: { results: { hits: RAW_SAMPLE_HITS } } });
      handlers.complete?.();
    },
    cancelStreamQueryBasedOnRequestId: vi.fn(),
  }),
}));

vi.mock("@/services/gen-ai-agent-mapping.service", () => ({
  default: {
    listAgents: (...args: any[]) => mockListAgents(...args),
    listVersionsForCompare: (...args: any[]) => mockListVersionsForCompare(...args),
  },
  // Named export used directly by useVersionCompare.run(). Resolve with no data
  // so the sketch-merge endpoint is judged insufficient and `run()` falls back
  // to the raw-sample path (stubbed above to complete with zero hits), which
  // still builds a CompareResult — the delta strip renders off that.
  compareAgentVersions: (...args: any[]) => mockCompareAgentVersions(...args),
}));

vi.mock("@/services/product_analytics", () => ({ default: { track: vi.fn() } }));

// Version Compare is Agent-mode-only, enterprise-only — independent of
// whatever a developer's local .env happens to set.
vi.mock("@/aws-exports", () => ({
  default: {
    isEnterprise: "true",
    isCloud: "false",
  },
}));

vi.mock("vue-i18n", () => ({
  useI18n: vi.fn(() => ({
    t: (key: string, params?: Record<string, any>) => (params ? key + JSON.stringify(params) : key),
  })),
}));

vi.mock("vue-router", () => ({
  useRouter: () => ({ push: mockRouterPush, replace: vi.fn(() => Promise.resolve()) }),
  // Compare is Agent-mode-only and the page opens on All agents unless the URL asks for an agent.
  useRoute: () => ({ name: "aiLLMInsights", query: { type: "agent" } }),
}));

vi.mock("vuex", async (importOriginal) => {
  const actual = (await importOriginal()) as any;
  return {
    ...actual,
    useStore: () => ({
      state: {
        selectedOrganization: { identifier: "test-org" },
      },
    }),
  };
});

// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import LLMInsightsDashboard from "./LLMInsightsDashboard.vue";
import { clearInsightsCaches } from "./llmInsightsCache";
import analytics from "@/services/product_analytics";

const AGENT_V15 = {
  name: "checkout-agent",
  id: "a1",
  source_stream: "default",
  source_stream_type: "traces",
  env: "prod",
  version: "1.5.0",
  first_seen: 1_700_000_000_000_000,
  last_seen: 1_700_100_000_000_000,
};
const AGENT_V14 = {
  ...AGENT_V15,
  id: "a2",
  version: "1.4.0",
  first_seen: 1_699_000_000_000_000,
  last_seen: 1_699_500_000_000_000,
};

function mountDashboard(
  propsOverrides: Partial<{ streamName: string; startTime: number; endTime: number }> = {},
) {
  return mount(LLMInsightsDashboard, {
    props: {
      streamName: "default",
      startTime: 1_700_000_000_000_000,
      endTime: 1_700_001_000_000_000,
      ...propsOverrides,
    },
    global: {
      stubs: {
        LLMSchemaPanel: { template: '<div data-test="llm-schema-panel" />' },
        LLMInsightsSearchBar: {
          props: ["applied"],
          emits: ["apply"],
          template: '<div data-test="llm-insights-search" />',
        },
        LLMTopErrorsTable: { template: '<div data-test="llm-top-errors" />' },
        KpiSparkline: { template: '<div data-test="kpi-sparkline" />' },
        LLMInsightsSkeleton: { template: '<div data-test="llm-insights-skeleton" />' },
        // Compare-mode surfaces stubbed with a distinguishing data-test each,
        // so we can assert presence/absence without mounting echarts/reka-ui.
        VersionCompareBar: { template: '<div data-test="version-compare-bar" />' },
        VersionCompareBanner: { template: '<div data-test="version-compare-banner" />' },
        VersionWindowCard: {
          props: ["arm"],
          template: '<div :data-test="`version-window-card-${arm}`" />',
        },
        VersionDeltaStrip: { template: '<div data-test="version-delta-strip" />' },
        VersionOverlayChart: { template: '<div data-test="version-overlay-chart" />' },
        ReleaseWatchCard: { name: "ReleaseWatchCard", template: "<div />" },
        OButton: {
          props: ["disabled"],
          template: '<button :disabled="disabled" @click="$emit(\'click\')"><slot /></button>',
          emits: ["click"],
        },
      },
    },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  clearInsightsCaches();
  mockLoading.value = false;
  mockP95Loading.value = false;
  mockError.value = null;
  mockAvailableStreams.value = [];
  mockStreamsLoaded.value = false;
  localStorage.clear();
  // Two versions of one agent, so canCompare resolves true in most tests.
  mockGetStreams.mockResolvedValue({
    list: [{ name: "default", settings: { is_llm_stream: true } }],
  });
  mockListAgents.mockResolvedValue({ agents: [AGENT_V15, AGENT_V14] });
  mockListVersionsForCompare.mockResolvedValue([AGENT_V15, AGENT_V14]);
});

afterEach(() => {
  localStorage.clear();
});

// Every test mounts the full page; on a loaded CI runner one mount can exceed the 5s default.
vi.setConfig({ testTimeout: 20000 });

describe("LLMInsightsDashboard — version compare entry", () => {
  it("enables the compare entry when the agent has >= 2 versions", async () => {
    const wrapper = mountDashboard();
    await flushPromises();
    await flushPromises();
    await (wrapper.vm as any).loadInsights();
    await flushPromises();
    const btn = wrapper.find('[data-test="llm-insights-compare-entry"]');
    expect(btn.exists()).toBe(true);
    expect(btn.attributes("disabled")).toBeFalsy();
  });

  it("hides the compare entry when the agent has only 1 version (no greyed-out button)", async () => {
    mockListAgents.mockResolvedValue({ agents: [AGENT_V15] });
    mockListVersionsForCompare.mockResolvedValue([AGENT_V15]);
    const wrapper = mountDashboard();
    await flushPromises();
    await flushPromises();
    await (wrapper.vm as any).loadInsights();
    await flushPromises();
    // A disabled button reads as broken; the affordance is HIDDEN instead.
    const btn = wrapper.find('[data-test="llm-insights-compare-entry"]');
    expect(btn.exists()).toBe(false);
  });

  it("hides the compare entry when the other version is only in another stream", async () => {
    const elsewhere = { ...AGENT_V14, id: "x2", source_stream: "other" };
    mockListAgents.mockResolvedValue({ agents: [AGENT_V15, elsewhere] });
    const wrapper = mountDashboard();
    await flushPromises();
    await flushPromises();
    await (wrapper.vm as any).loadInsights();
    await flushPromises();
    expect(wrapper.find('[data-test="llm-insights-compare-entry"]').exists()).toBe(false);
  });

  it("passes the page start to the compare version list so it is never narrower than the page", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:10Z"));
    try {
      const wrapper = mountDashboard();
      await flushPromises();
      await flushPromises();
      await (wrapper.vm as any).loadInsights();
      await flushPromises();
      // The release watch reads the same list on load; entering compare mode reuses it.
      expect(mockListVersionsForCompare).toHaveBeenCalledTimes(1);
      expect(mockListVersionsForCompare.mock.calls[0][4]).toBe(1_700_000_000_000_000);
      await wrapper.find('[data-test="llm-insights-compare-entry"]').trigger("click");
      await flushPromises();
      expect(mockListVersionsForCompare).toHaveBeenCalledTimes(1);

      vi.setSystemTime(new Date("2026-01-01T00:06:00Z"));
      (wrapper.vm as any).exitCompareMode();
      await flushPromises();
      await wrapper.find('[data-test="llm-insights-compare-entry"]').trigger("click");
      await flushPromises();
      expect(mockListVersionsForCompare).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("opens Release watch's pair, listing only the effective stream's versions", async () => {
    const OTHER_STREAM = { ...AGENT_V15, id: "x1", version: "9.9.9", source_stream: "other" };
    // Data in the window, so the dashboard body (and the card) renders.
    const emptyKpi = mockKpi.value;
    mockKpi.value = { ...emptyKpi, requestCount: 5, traceCount: 5 };
    mockListVersionsForCompare.mockResolvedValue([OTHER_STREAM, AGENT_V15, AGENT_V14]);
    const wrapper = mountDashboard();
    await flushPromises();
    await flushPromises();
    await (wrapper.vm as any).loadInsights();
    await flushPromises();
    mockKpi.value = emptyKpi;
    wrapper
      .findComponent({ name: "ReleaseWatchCard" })
      .vm.$emit("open-compare", { next: AGENT_V15, prev: AGENT_V14 });
    await flushPromises();
    const view = wrapper.findComponent({ name: "VersionCompareView" });
    // A = previous (baseline), B = the new version: the compare reads A → B.
    expect(view.props("initialPair")).toEqual({ a: AGENT_V14.version, b: AGENT_V15.version });
    expect(view.props("versionList").map((v: any) => v.version)).toEqual([
      AGENT_V15.version,
      AGENT_V14.version,
    ]);
  });

  it("opens the card's pair when the previous version has no spans in the page window", async () => {
    mockListAgents.mockResolvedValue({ agents: [AGENT_V15] });
    const emptyKpi = mockKpi.value;
    mockKpi.value = { ...emptyKpi, requestCount: 5, traceCount: 5 };
    const wrapper = mountDashboard();
    await flushPromises();
    await flushPromises();
    await (wrapper.vm as any).loadInsights();
    await flushPromises();
    mockKpi.value = emptyKpi;
    expect(wrapper.find('[data-test="llm-insights-compare-entry"]').exists()).toBe(false);
    wrapper
      .findComponent({ name: "ReleaseWatchCard" })
      .vm.$emit("open-compare", { next: AGENT_V15, prev: AGENT_V14 });
    await flushPromises();
    const view = wrapper.findComponent({ name: "VersionCompareView" });
    expect(view.exists()).toBe(true);
    expect(view.props("initialPair")).toEqual({ a: AGENT_V14.version, b: AGENT_V15.version });
  });

  it("compares only env-less variants when the selected env is (No env)", async () => {
    const NOENV_V2 = { ...AGENT_V15, id: "n2", env: null, version: "2.0" };
    const NOENV_V1 = { ...AGENT_V14, id: "n1", env: null, version: "1.0" };
    const PROD_V2 = { ...AGENT_V15, id: "p2", env: "production", version: "2.0" };
    mockListAgents.mockResolvedValue({ agents: [NOENV_V2, NOENV_V1] });
    // The service reads a null env as "any env": production rows come back too.
    mockListVersionsForCompare.mockResolvedValue([PROD_V2, NOENV_V2, NOENV_V1]);
    const emptyKpi = mockKpi.value;
    mockKpi.value = { ...emptyKpi, requestCount: 5, traceCount: 5 };
    const wrapper = mountDashboard();
    await flushPromises();
    await flushPromises();
    await (wrapper.vm as any).loadInsights();
    await flushPromises();
    mockKpi.value = emptyKpi;
    wrapper
      .findComponent({ name: "ReleaseWatchCard" })
      .vm.$emit("open-compare", { next: NOENV_V2, prev: NOENV_V1 });
    await flushPromises();
    const list = wrapper.findComponent({ name: "VersionCompareView" }).props("versionList");
    expect(list.map((v: { id: string }) => v.id)).toEqual(["n2", "n1"]);
  });
});

describe("LLMInsightsDashboard — compare mode surfaces", () => {
  it("entering compare mode renders the 5 compare surfaces and hides the single-select body; exit restores it", async () => {
    // The overlay chart needs >=2 points per arm series or it renders the
    // low-resolution placeholder instead of the chart. Both arms share the
    // mocked useLLMInsights sparklines ref, so seed it with a multi-point cost
    // series (that's what toOverlayPoints reads) to exercise the real chart.
    mockSparklines.value = {
      cost: [1, 2, 3, 4],
      tokens: [10, 20, 30, 40],
      traces: [1, 1, 1, 1],
      p95Micros: [100, 200, 300, 400],
      errorRate: [0, 0, 0, 0],
    };
    const wrapper = mountDashboard();
    await flushPromises();
    await flushPromises();
    await (wrapper.vm as any).loadInsights();
    await flushPromises();

    // Single-select body present before entering compare mode.
    expect(wrapper.find('[data-test="llm-insights-compare-view"]').exists()).toBe(false);

    const btn = wrapper.find('[data-test="llm-insights-compare-entry"]');
    await btn.trigger("click");
    await flushPromises();
    await flushPromises();

    const compareView = wrapper.find('[data-test="llm-insights-compare-view"]');
    expect(compareView.exists()).toBe(true);
    expect(compareView.find('[data-test="version-compare-bar"]').exists()).toBe(true);
    expect(compareView.find('[data-test="version-compare-banner"]').exists()).toBe(true);
    expect(compareView.find('[data-test="version-window-card-a"]').exists()).toBe(true);
    expect(compareView.find('[data-test="version-window-card-b"]').exists()).toBe(true);
    expect(compareView.find('[data-test="version-delta-strip"]').exists()).toBe(true);
    expect(compareView.find('[data-test="version-overlay-chart"]').exists()).toBe(true);

    // Single-select body hidden while compare mode is on.
    expect(wrapper.find('[data-test="llm-insights-skeleton"]').exists()).toBe(false);

    // Exit restores the single-select body — emit VersionCompareView's real
    // @exit event directly (equivalent to clicking VersionCompareBar's exit
    // button, which is covered by VersionCompareBar's own component spec).
    mockCancelAll.mockClear();
    await wrapper.findComponent({ name: "VersionCompareView" }).vm.$emit("exit");
    await flushPromises();

    expect(wrapper.find('[data-test="llm-insights-compare-view"]').exists()).toBe(false);
    // Exit cancels both arms' queries, so a run in flight cannot write into the next compare; the third
    // is the page's own: it never loaded, so it loads now.
    expect(mockCancelAll).toHaveBeenCalledTimes(3);
  });

  it("auto-exits compare mode when the agent name changes — no stale comparison lingers", async () => {
    // Two DISTINCT agent names so the reconciler keeps the switched-to value
    // (an invalid name would be reset, defeating the assertion).
    const OTHER_AGENT = { ...AGENT_V15, name: "search-agent", id: "b1", version: "2.0.0" };
    mockListAgents.mockResolvedValue({ agents: [AGENT_V15, AGENT_V14, OTHER_AGENT] });
    mockListVersionsForCompare.mockResolvedValue([AGENT_V15, AGENT_V14]);

    const wrapper = mountDashboard();
    await flushPromises();
    await flushPromises();
    await (wrapper.vm as any).loadInsights();
    await flushPromises();

    await wrapper.find('[data-test="llm-insights-compare-entry"]').trigger("click");
    await flushPromises();
    await flushPromises();
    expect((wrapper.vm as any).compareMode).toBe(true);
    expect(wrapper.find('[data-test="llm-insights-compare-view"]').exists()).toBe(true);

    // Switch to a different, VALID agent — the old A/B pair belongs to the old agent.
    (wrapper.vm as any).selectedAgentName = "search-agent";
    await flushPromises();
    await flushPromises();

    expect((wrapper.vm as any).compareMode).toBe(false);
    expect(wrapper.find('[data-test="llm-insights-compare-view"]').exists()).toBe(false);
  });
});

describe("LLMInsightsDashboard — compare after a refresh", () => {
  const LAST_SEEN = AGENT_V15.last_seen + 3_600_000_000;
  // Compare skips P95, so its fetches are told from the page's own.
  const compareRuns = () =>
    (mockFetchAll.mock.calls as any[][]).filter((call) => call[6]?.includeLatency === false);
  const refreshInCompare = async () => {
    const wrapper = mountDashboard();
    await flushPromises();
    await (wrapper.vm as any).loadInsights();
    await flushPromises();
    await wrapper.find('[data-test="llm-insights-compare-entry"]').trigger("click");
    await flushPromises();
    const view = wrapper.findComponent({ name: "VersionCompareView" });
    expect(view.props("result")).not.toBeNull();
    mockFetchAll.mockClear();
    return {
      wrapper,
      view,
      refresh: async () => {
        await (wrapper.vm as any).refresh();
        await flushPromises();
      },
    };
  };

  it("compares up to when each version was last seen now, keeping the result meanwhile", async () => {
    const { view, refresh } = await refreshInCompare();
    mockListVersionsForCompare.mockResolvedValue([
      { ...AGENT_V15, last_seen: LAST_SEEN },
      AGENT_V14,
    ]);
    const shown: unknown[] = [];
    mockFetchAll.mockImplementation(async () => {
      shown.push(view.props("result"));
      return { kpi: {}, sparklines: {} };
    });
    await refresh();
    expect(compareRuns()).toHaveLength(2);
    expect(compareRuns().map((call) => call[3].last_seen)).toContain(LAST_SEEN);
    expect(shown).not.toContain(null);
  });

  it("keeps the versions compared when the refreshed list fails", async () => {
    const { view, refresh } = await refreshInCompare();
    const listed = view.props("versionList");
    mockListVersionsForCompare.mockRejectedValue(new Error("boom"));
    await refresh();
    expect(view.props("versionList")).toEqual(listed);
    expect(view.props("result")).not.toBeNull();
    expect(compareRuns()).toHaveLength(0);
  });

  it("compares nothing again when the refreshed list lands after Cancel, only on the next refresh", async () => {
    const { wrapper, view, refresh } = await refreshInCompare();
    const listed = view.props("versionList");
    const moved = [{ ...AGENT_V15, last_seen: LAST_SEEN }, AGENT_V14];
    let answer!: (list: unknown[]) => void;
    mockListVersionsForCompare.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    await refresh();
    (wrapper.vm as any).cancel();
    answer(moved);
    await flushPromises();
    expect(view.props("versionList")).toEqual(listed);
    expect(compareRuns()).toHaveLength(0);

    mockListVersionsForCompare.mockResolvedValue(moved);
    await refresh();
    expect(view.props("versionList")).toEqual(moved);
    expect(compareRuns()).toHaveLength(2);
  });
});

describe("LLMInsightsDashboard — sameWallClock shared window (C1)", () => {
  it("passes the page window as sharedWindow and re-runs on date-picker change while in sameWallClock", async () => {
    const wrapper = mountDashboard();
    await flushPromises();
    await flushPromises();
    await (wrapper.vm as any).loadInsights();
    await flushPromises();

    const btn = wrapper.find('[data-test="llm-insights-compare-entry"]');
    await btn.trigger("click");
    await flushPromises();
    await flushPromises();

    const compareView = wrapper.findComponent({ name: "VersionCompareView" });
    await compareView.vm.$emit("run", {
      a: AGENT_V15,
      b: AGENT_V14,
      align: "sameWallClock",
    });
    await flushPromises();
    await flushPromises();

    expect((wrapper.vm as any).versionCompare.windows.value).not.toBeNull();
    const callsBefore = mockFetchAll.mock.calls.length;

    await wrapper.setProps({ startTime: 1_700_000_500_000_000, endTime: 1_700_001_500_000_000 });
    await flushPromises();
    await flushPromises();

    expect(mockFetchAll.mock.calls.length).toBeGreaterThan(callsBefore);
  });

  it("does NOT re-run on date-picker change when align is sinceRollout", async () => {
    const wrapper = mountDashboard();
    await flushPromises();
    await flushPromises();
    await (wrapper.vm as any).loadInsights();
    await flushPromises();

    const btn = wrapper.find('[data-test="llm-insights-compare-entry"]');
    await btn.trigger("click");
    await flushPromises();
    await flushPromises();

    const compareView = wrapper.findComponent({ name: "VersionCompareView" });
    await compareView.vm.$emit("run", {
      a: AGENT_V15,
      b: AGENT_V14,
      align: "sinceRollout",
    });
    await flushPromises();
    await flushPromises();

    const callsBefore = mockFetchAll.mock.calls.length;

    await wrapper.setProps({ startTime: 1_700_000_500_000_000, endTime: 1_700_001_500_000_000 });
    await flushPromises();
    await flushPromises();

    expect(mockFetchAll.mock.calls.length).toBe(callsBefore);
  });
});

describe("LLMInsightsDashboard — date-picker disabled contract (compareDateDisabled)", () => {
  it("is false before entering compare mode", async () => {
    const wrapper = mountDashboard();
    await flushPromises();
    await flushPromises();
    expect((wrapper.vm as any).compareDateDisabled).toBe(false);
  });

  it("is true by default once compare mode is entered (sinceRollout)", async () => {
    const wrapper = mountDashboard();
    await flushPromises();
    await flushPromises();
    await (wrapper.vm as any).loadInsights();
    await flushPromises();
    const btn = wrapper.find('[data-test="llm-insights-compare-entry"]');
    await btn.trigger("click");
    await flushPromises();
    await flushPromises();
    expect((wrapper.vm as any).compareDateDisabled).toBe(true);
  });
});

describe("LLMInsightsDashboard — agent variant restore", () => {
  it("restores the persisted env+version, not the first same-named variant", async () => {
    localStorage.setItem("llmInsights_agentFilter", "checkout-agent");
    localStorage.setItem("llmInsights_envFilter", "prod");
    localStorage.setItem("llmInsights_versionFilter", "1.4.0");
    const wrapper = mountDashboard();
    await flushPromises();
    await (wrapper.vm as any).loadInsights();
    await flushPromises();
    expect((wrapper.vm as any).selectedVersion).toBe("1.4.0");
    expect(localStorage.getItem("llmInsights_versionFilter")).toBe("1.4.0");
  });

  it("falls back to All versions when the persisted version is gone", async () => {
    localStorage.setItem("llmInsights_agentFilter", "checkout-agent");
    localStorage.setItem("llmInsights_envFilter", "prod");
    localStorage.setItem("llmInsights_versionFilter", "9.9.9");
    const wrapper = mountDashboard();
    await flushPromises();
    await (wrapper.vm as any).loadInsights();
    await flushPromises();
    expect((wrapper.vm as unknown as { selectedVersion: string }).selectedVersion).toBe("__all__");
  });
});

describe("LLMInsightsDashboard — filter mode change", () => {
  it("reloads KPIs when the scope bar goes back to All agents (Agent → Stream)", async () => {
    mockAvailableStreams.value = ["default"];
    mockStreamsLoaded.value = true;
    const wrapper = mountDashboard();
    await flushPromises();
    await (wrapper.vm as any).loadInsights();
    await flushPromises();
    mockFetchAll.mockClear();
    const bar = wrapper.findComponent({ name: "AiScopeBar" });
    bar.vm.$emit("update:filterMode", "stream");
    bar.vm.$emit("filter-mode-change", "stream");
    await flushPromises();
    expect((wrapper.vm as any).filterMode).toBe("stream");
    expect(mockFetchAll).toHaveBeenCalledWith(
      "default",
      expect.any(Number),
      expect.any(Number),
      null,
      "",
      false,
      expect.anything(),
    );
  });
});

describe("LLMInsightsDashboard — per-variant KPI cache", () => {
  it("refetches KPIs when switching to another version of the same agent", async () => {
    const wrapper = mountDashboard();
    await flushPromises();
    await (wrapper.vm as any).loadInsights();
    await flushPromises();
    expect((wrapper.vm as unknown as { selectedVersion: string }).selectedVersion).toBe("__all__");
    mockFetchAll.mockClear();
    (wrapper.vm as any).selectedVersion = "1.4.0";
    await flushPromises();
    expect(mockFetchAll).toHaveBeenCalledWith(
      "default",
      expect.any(Number),
      expect.any(Number),
      expect.objectContaining({ version: "1.4.0" }),
      "",
      false,
      expect.anything(),
    );
  });
});

describe("LLMInsightsDashboard — product analytics", () => {
  async function runCompare() {
    const wrapper = mountDashboard();
    await flushPromises();
    await flushPromises();
    await (wrapper.vm as any).loadInsights();
    await flushPromises();
    await wrapper.find('[data-test="llm-insights-compare-entry"]').trigger("click");
    await flushPromises();
    await flushPromises();
    vi.mocked(analytics.track).mockClear();
    return wrapper;
  }

  it("tracks agent_version_compare_completed when the compare run succeeds", async () => {
    const wrapper = await runCompare();
    await wrapper
      .findComponent({ name: "VersionCompareView" })
      .vm.$emit("run", { a: AGENT_V15, b: AGENT_V14, align: "sinceRollout" });
    await flushPromises();
    await flushPromises();

    expect(analytics.track).toHaveBeenCalledWith("agent_version_compare_completed", {
      align: "sinceRollout",
    });
  });

  it("does not track agent_version_compare_completed when an arm fetch fails", async () => {
    const wrapper = await runCompare();
    mockFetchAll.mockRejectedValueOnce(new Error("boom")).mockRejectedValueOnce(new Error("boom"));
    await wrapper
      .findComponent({ name: "VersionCompareView" })
      .vm.$emit("run", { a: AGENT_V15, b: AGENT_V14, align: "sinceRollout" });
    await flushPromises();
    await flushPromises();

    expect((wrapper.vm as any).versionCompare.errorA.value).toBe("boom");
    expect(analytics.track).not.toHaveBeenCalledWith(
      "agent_version_compare_completed",
      expect.anything(),
    );
  });
});
