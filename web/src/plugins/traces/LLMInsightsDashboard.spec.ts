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
// Focused tests for `LLMInsightsDashboard.vue` — covers the dashboard's
// single fetch entry point (`loadInsights`), the wrapper exposed for
// the parent (`refresh`), and the stream-change handler. The pure
// helpers (`computeTrend`, `splitNumberWithUnit`, etc.) are tested in
// `llmInsightsDashboard.utils.spec.ts`; the composable's fetch flow is
// tested in `composables/useLLMInsights.spec.ts`. This file pins the
// thin glue that lives in the SFC.

// ---------------------------------------------------------------------------
// vi.mock() calls — hoisted above imports.
// ---------------------------------------------------------------------------

// Like the real composable: resolves to this call's snapshot (the KPI cache stores it).
const mockFetchAll = vi.fn(async () => ({ kpi: {}, sparklines: {} }));
const mockCancelAll = vi.fn();
const mockRestore = vi.fn();
const mockGetStreams = vi.fn().mockResolvedValue({
  list: [
    { name: "default", settings: { is_llm_stream: true } },
    { name: "other", settings: { is_llm_stream: false } },
  ],
});
const mockRouterPush = vi.fn();
const mockRouterReplace = vi.fn(() => Promise.resolve());
const mockListAgents = vi.fn();
const mockListVersionsForCompare = vi.fn();
const mockRouterResolve = vi.fn(() => ({ href: "/traces" }));
// Mutable per test; the default (set in beforeEach) is `?type=stream`.
const mockRouteQuery: Record<string, string> = {};

import { reactive, ref } from "vue";
import type { DataHealthResponse } from "@/services/gen-ai-data-health.service";
import type { GenAiAgentListItem } from "@/services/gen-ai-agent-mapping.service";

const mockStoreState = reactive({ selectedOrganization: { identifier: "test-org" } });

// Reactive refs the composable mock returns — tests can read these
// after asserting on fetch behaviour.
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
const mockP95Unavailable = ref(false);
const mockError = ref<string | null>(null);
const mockHasLoadedOnce = ref(false);
const mockAvailableStreams = ref<string[]>([]);
const mockStreamsLoaded = ref(false);
const mockHealth = ref<DataHealthResponse | null>(null);
// The panels' own queries (failing tools, cost attribution) and their unmount cancel.
const mockPanelQuery = vi.fn(async (): Promise<unknown[]> => []);
const mockPanelCancelAll = vi.fn();
const mockCompareLoadingA = ref(false);
const mockCompareCancel = vi.fn(() => {
  mockCompareLoadingA.value = false;
});

vi.mock("./composables/useLLMInsights", () => ({
  useLLMInsights: () => ({
    kpi: mockKpi,
    sparklines: mockSparklines,
    loading: mockLoading,
    p95Loading: mockP95Loading,
    p95Unavailable: mockP95Unavailable,
    error: mockError,
    hasLoadedOnce: mockHasLoadedOnce,
    availableStreams: mockAvailableStreams,
    streamsLoaded: mockStreamsLoaded,
    fetchAll: mockFetchAll,
    restore: mockRestore,
    cancelAll: mockCancelAll,
  }),
}));

vi.mock("./composables/useLLMDataHealth", () => ({
  useLLMDataHealth: () => ({
    health: mockHealth,
    loading: ref(false),
    error: ref(false),
    samples: ref(null),
    samplesLoading: ref(false),
    fetchHealth: vi.fn(),
    fetchSamples: vi.fn(),
    reset: vi.fn(),
  }),
}));

vi.mock("./composables/useLLMStreamQuery", () => ({
  useLLMStreamQuery: () => ({
    executeQuery: mockPanelQuery,
    executeQueryOnce: mockPanelQuery,
    cancelAll: mockPanelCancelAll,
  }),
}));

vi.mock("./composables/useVersionCompare", () => ({
  useVersionCompare: () => ({
    loadingA: mockCompareLoadingA,
    loadingB: ref(false),
    cancel: mockCompareCancel,
    windows: ref(null),
    result: ref(null),
    errorDiff: ref(null),
    sparklinesA: ref(null),
    sparklinesB: ref(null),
    sampledNote: ref(null),
    align: ref("sinceRollout"),
    errorA: ref(null),
    errorB: ref(null),
    setPair: vi.fn(),
    run: vi.fn(),
  }),
}));

vi.mock("@/composables/useStreams", () => ({
  default: () => ({
    getStreams: mockGetStreams,
  }),
}));

vi.mock("vue-i18n", () => ({
  useI18n: vi.fn(() => ({
    t: (key: string, params?: Record<string, any>) => (params ? key + JSON.stringify(params) : key),
  })),
}));

vi.mock("vue-router", () => ({
  useRouter: () => ({
    push: mockRouterPush,
    replace: mockRouterReplace,
    resolve: mockRouterResolve,
  }),
  // Most of this suite exercises the stream-mode paths, driven through the URL
  // (`?type=stream`) the way the component reads it; scope tests override it.
  useRoute: () => ({ name: "aiLLMInsights", query: mockRouteQuery }),
}));

vi.mock("@/services/gen-ai-agent-mapping.service", () => ({
  default: {
    listAgents: (...args: any[]) => mockListAgents(...args),
    listVersionsForCompare: (...args: any[]) => mockListVersionsForCompare(...args),
  },
}));

// Partial-mock vuex so `createStore` (used by `src/stores/index.ts`)
// stays intact while we override `useStore` for the component under test.
vi.mock("vuex", async (importOriginal) => {
  const actual = (await importOriginal()) as any;
  return {
    ...actual,
    useStore: () => ({ state: mockStoreState }),
  };
});

// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mount, flushPromises, enableAutoUnmount } from "@vue/test-utils";
import LLMInsightsDashboard from "./LLMInsightsDashboard.vue";
import config from "@/aws-exports";
import { useHideEnterpriseFeatures } from "@/utils/hideEnterpriseFeatures";
import { b64DecodeUnicode } from "@/utils/zincutils";
// The KPI cache is a module singleton (survives remounts in the app); clear it
// between tests so a warmed entry from one mount doesn't suppress the fetch in
// the next.
import { kpiCache } from "./llmInsightsCache";
import { queryClient } from "@/composables/query/queryClient";
import { SCOPE_MODE_CHOICE_LS_KEY } from "@/enterprise/composables/useAgentScope";

const STREAM_LS_KEY = "llmInsights_streamFilter";

// The stream each panel mount was given, in mount order — a remount (which
// cancels the panel's in-flight query) shows up as a second entry.
let panelMounts: string[] = [];

// Earlier tests' dashboards would otherwise stay mounted and react to the shared mock refs.
enableAutoUnmount(afterEach);

/** Mount the dashboard with default props that satisfy the loadInsights guard. */
function mountDashboard(
  propsOverrides: Partial<{ streamName: string; startTime: number; endTime: number }> = {},
  provide: Record<string, unknown> = {},
) {
  return mount(LLMInsightsDashboard, {
    props: {
      streamName: "default",
      startTime: 1_700_000_000_000_000,
      endTime: 1_700_001_000_000_000,
      ...propsOverrides,
    },
    global: {
      provide,
      stubs: {
        // Children — all stubbed so we don't try to render echarts /
        // sparkline math during dashboard-level tests.
        LLMSchemaPanel: { template: '<div data-test="llm-schema-panel" />' },
        LLMInsightsSearchBar: {
          props: ["applied"],
          emits: ["apply"],
          template: '<div data-test="llm-insights-search" />',
        },
        LLMTopErrorsTable: {
          props: ["streamName"],
          template: '<div data-test="llm-top-errors" />',
          mounted(this: { streamName: string }) {
            panelMounts.push(this.streamName);
          },
        },
        KpiSparkline: { template: '<div data-test="kpi-sparkline" />' },
        LLMDataHealthStrip: { template: '<div data-test="llm-data-health-strip" />' },
        LLMInsightsSkeleton: { template: '<div data-test="llm-insights-skeleton" />' },
        ReleaseWatchCard: {
          props: ["variants"],
          template:
            '<div data-test="release-watch" :data-versions="variants.map((v) => `${v.version}@${v.first_seen}`).join()" />',
        },
        OButton: {
          template: "<button @click=\"$emit('click')\"><slot /></button>",
          emits: ["click"],
        },
      },
    },
  });
}

beforeEach(() => {
  // Fresh mock state for every test.
  vi.clearAllMocks();
  kpiCache.clear();
  queryClient.clear();
  mockP95Unavailable.value = false;
  mockPanelQuery.mockImplementation(async () => []);
  mockCompareLoadingA.value = false;
  panelMounts = [];
  for (const k of Object.keys(mockRouteQuery)) delete mockRouteQuery[k];
  mockRouteQuery.type = "stream";
  mockListAgents.mockResolvedValue({ agents: [] });
  mockListVersionsForCompare.mockResolvedValue([]);
  mockStoreState.selectedOrganization = { identifier: "test-org" };
  mockKpi.value = {
    requestCount: 0,
    traceCount: 0,
    errorCount: 0,
    totalTokens: 0,
    totalCost: 0,
    p95DurationMicros: 0,
  };
  mockSparklines.value = {
    cost: [],
    tokens: [],
    traces: [],
    p95Micros: [],
    errorRate: [],
  };
  mockLoading.value = false;
  mockP95Loading.value = false;
  mockError.value = null;
  mockHasLoadedOnce.value = false;
  mockAvailableStreams.value = [];
  mockStreamsLoaded.value = false;
  mockHealth.value = null;
  // Reset localStorage between tests so the dashboard's stream
  // initialisation doesn't bleed across cases.
  localStorage.clear();
  // Stream mode is opted into via `?type=stream` in the useRoute mock above
  // (the dashboard no longer reads a saved mode preference on init).
  // Default streams response.
  mockGetStreams.mockResolvedValue({
    list: [
      { name: "default", settings: { is_llm_stream: true } },
      { name: "other", settings: { is_llm_stream: false } },
    ],
  });
});

afterEach(() => {
  localStorage.clear();
});

// ===========================================================================
// loadInsights — the dashboard's single fetch entry point
// ===========================================================================

describe("LLMInsightsDashboard — loadInsights guards", () => {
  // Bails when stream selector is empty — otherwise we'd hit the server
  // with `FROM ""` which is a parse error. The guard also covers the
  // race during initial mount before loadTraceStreams resolves.
  it("does not call fetchAll when activeStream is empty", async () => {
    const wrapper = mountDashboard();
    await flushPromises();
    // Manually clear activeStream (loadTraceStreams may have set it).
    (wrapper.vm as any).activeStream = "";
    mockFetchAll.mockClear();
    await (wrapper.vm as any).loadInsights();
    expect(mockFetchAll).not.toHaveBeenCalled();
  });

  // The dashboard accepts startTime / endTime as props. Parent passes
  // them as part of its time-range computation. When either is 0 the
  // dashboard is in a "bootstrap" state — bail without firing SQL.
  it("does not call fetchAll when start is missing", async () => {
    const wrapper = mountDashboard({ startTime: 0 });
    await flushPromises();
    mockFetchAll.mockClear();
    await (wrapper.vm as any).loadInsights();
    expect(mockFetchAll).not.toHaveBeenCalled();
  });

  it("does not call fetchAll when end is missing", async () => {
    const wrapper = mountDashboard({ endTime: 0 });
    await flushPromises();
    mockFetchAll.mockClear();
    await (wrapper.vm as any).loadInsights();
    expect(mockFetchAll).not.toHaveBeenCalled();
  });

  // Explicit args override prop defaults — that's the path the parent
  // uses on Refresh to side-step Vue's next-tick prop propagation lag.
  it("accepts explicit start/end args overriding props", async () => {
    const wrapper = mountDashboard();
    await flushPromises();
    mockFetchAll.mockClear();
    await (wrapper.vm as any).loadInsights(123, 456);
    // 4th arg is the selected agent (null = All Agents).
    expect(mockFetchAll).toHaveBeenCalledWith("default", 123, 456, null, "");
  });

  // Default path — no args means use props. `force` bypasses the in-memory KPI
  // cache that onMounted already warmed for this window (a same-window reload is
  // otherwise served from the snapshot — see the caching tests).
  it("falls back to props when no args passed", async () => {
    const wrapper = mountDashboard();
    await flushPromises();
    mockFetchAll.mockClear();
    await (wrapper.vm as any).loadInsights(undefined, undefined, { force: true });
    expect(mockFetchAll).toHaveBeenCalledWith(
      "default",
      1_700_000_000_000_000,
      1_700_001_000_000_000,
      null,
      "",
    );
  });

  // Persists the user's stream choice so reopening the dashboard later
  // restores it. The localStorage write happens BEFORE fetchAll —
  // verify both ordering and content. (`force` to bypass the warm KPI cache.)
  it("writes the active stream to localStorage before fetching", async () => {
    const wrapper = mountDashboard();
    await flushPromises();
    localStorage.clear();
    mockFetchAll.mockClear();
    await (wrapper.vm as any).loadInsights(undefined, undefined, { force: true });
    expect(localStorage.getItem(STREAM_LS_KEY)).toBe("default");
    expect(mockFetchAll).toHaveBeenCalled();
  });

  // The KPI cache: a same-window reload of the same selection is served from the
  // snapshot (no refetch); `force` and a new window both bypass it.
  it("restores KPI from cache on a same-window reload (no refetch)", async () => {
    const wrapper = mountDashboard();
    await flushPromises();
    // The insights fetch is parent-driven — trigger the first fetch via the
    // exposed refresh(), which populates the KPI cache for this window.
    await (wrapper.vm as any).refresh();
    await flushPromises();
    expect(mockFetchAll).toHaveBeenCalledTimes(1);
    mockFetchAll.mockClear();
    // Non-forced reload is served from the cache via `restore`.
    await (wrapper.vm as any).loadInsights();
    expect(mockFetchAll).not.toHaveBeenCalled();
    expect(mockRestore).toHaveBeenCalledWith(expect.objectContaining({ kpi: {}, sparklines: {} }));
  });

  it("does not cache a load whose P95 query failed, so a return asks for it again", async () => {
    const wrapper = mountDashboard();
    await flushPromises();
    mockP95Unavailable.value = true;
    await (wrapper.vm as any).refresh();
    await flushPromises();
    mockFetchAll.mockClear();
    await (wrapper.vm as any).loadInsights();
    expect(mockFetchAll).toHaveBeenCalledTimes(1);
    expect(mockRestore).not.toHaveBeenCalled();
  });

  it("does not serve another org's KPI snapshot for the same stream and window", async () => {
    const wrapper = mountDashboard();
    await flushPromises();
    await (wrapper.vm as any).refresh();
    await flushPromises();
    expect(mockFetchAll).toHaveBeenCalledTimes(1);
    mockFetchAll.mockClear();
    // An org switch keeps the module-level cache; only the org differs.
    mockStoreState.selectedOrganization = { identifier: "other-org" };
    await (wrapper.vm as any).loadInsights();
    expect(mockFetchAll).toHaveBeenCalledTimes(1);
  });

  it("refetches KPI after the time window changes", async () => {
    const wrapper = mountDashboard();
    await flushPromises();
    mockFetchAll.mockClear();
    await (wrapper.vm as any).loadInsights(2_000_000_000_000_000, 2_000_001_000_000_000);
    expect(mockFetchAll).toHaveBeenCalledTimes(1);
  });
});

// ===========================================================================
// refresh — the parent-facing entry exposed via defineExpose
// ===========================================================================

describe("LLMInsightsDashboard — refresh (parent entry point)", () => {
  // The parent passes the freshly computed start/end because Vue's
  // prop propagation lags by a tick — without explicit args we'd
  // fetch with the previous window. Verify the args reach fetchAll.
  it("forwards explicit start/end through to fetchAll", async () => {
    const wrapper = mountDashboard();
    await flushPromises();
    mockFetchAll.mockClear();
    await (wrapper.vm as any).refresh(999, 1999);
    expect(mockFetchAll).toHaveBeenCalledWith("default", 999, 1999, null, "");
  });

  // No args → behaves like a normal loadInsights (falls back to props).
  it("falls back to props when called with no args", async () => {
    const wrapper = mountDashboard();
    await flushPromises();
    mockFetchAll.mockClear();
    await (wrapper.vm as any).refresh();
    expect(mockFetchAll).toHaveBeenCalledWith(
      "default",
      1_700_000_000_000_000,
      1_700_001_000_000_000,
      null,
      "",
    );
  });
});

// ===========================================================================
// onStreamChange — the OSelect v-model handler
// ===========================================================================

describe("LLMInsightsDashboard — onStreamChange", () => {
  // Stream-selector change → fetch with the new stream + current props.
  // Persists to localStorage as a side-effect of loadInsights.
  it("fetches with the new active stream", async () => {
    const wrapper = mountDashboard();
    await flushPromises();
    mockFetchAll.mockClear();
    (wrapper.vm as any).activeStream = "other";
    (wrapper.vm as any).onStreamChange();
    await flushPromises();
    expect(mockFetchAll).toHaveBeenCalledWith(
      "other",
      1_700_000_000_000_000,
      1_700_001_000_000_000,
      null,
      "",
    );
    expect(localStorage.getItem(STREAM_LS_KEY)).toBe("other");
  });

  // Stream is an identity dimension: the compare A/B pair belongs to the OLD
  // stream's agents, so switching stream must exit compare mode (otherwise the
  // comparison lingers on agents that may not exist in the new stream).
  it("exits compare mode when the active stream changes (stream mode)", async () => {
    const wrapper = mountDashboard();
    await flushPromises();
    // Stream mode: effectiveStream follows the page stream picker (activeStream).
    // (In agent mode effectiveStream follows the agent's source_stream, which the
    // selectedAgentName watcher already covers.)
    (wrapper.vm as any).filterMode = "stream";
    (wrapper.vm as any).activeStream = "start-stream";
    await wrapper.vm.$nextTick();
    await flushPromises();
    // Enter compare AFTER the mode/stream have settled, so the identity watcher
    // isn't fired by the setup itself.
    (wrapper.vm as any).compareMode = true;
    await wrapper.vm.$nextTick();
    expect((wrapper.vm as any).compareMode).toBe(true);

    // Now the real action: switch stream → compare mode must exit.
    (wrapper.vm as any).activeStream = "another-stream";
    await wrapper.vm.$nextTick();
    await flushPromises();

    expect((wrapper.vm as any).compareMode).toBe(false);
  });
});

// ===========================================================================
// onMounted — the initial-load flow
// ===========================================================================

describe("LLMInsightsDashboard — onMounted", () => {
  // First-time visit: onMounted loads the stream list ONLY — the insights
  // fetch is owned by the parent (via the exposed refresh()), so we don't
  // double-fetch on load. Mount discovers streams; the parent's refresh()
  // is what fires fetchAll.
  it("loads streams on mount but leaves the insights fetch to the parent", async () => {
    const wrapper = mountDashboard();
    await flushPromises();
    expect(mockGetStreams).toHaveBeenCalled();
    // Mount alone must NOT fetch — that's the parent's job.
    expect(mockFetchAll).not.toHaveBeenCalled();
    // Parent-driven fetch.
    await (wrapper.vm as any).refresh();
    await flushPromises();
    expect(mockFetchAll).toHaveBeenCalled();
  });

  // Filters out streams with `is_llm_stream === false` explicitly.
  // Streams without the flag (legacy) are kept — see
  // `loadTraceStreams` policy comment.
  it("excludes streams with is_llm_stream === false", async () => {
    mockGetStreams.mockResolvedValue({
      list: [
        { name: "a", settings: { is_llm_stream: true } },
        { name: "b", settings: { is_llm_stream: false } },
        { name: "c", settings: {} }, // no flag → kept (legacy)
      ],
    });
    const wrapper = mountDashboard();
    await flushPromises();
    expect((wrapper.vm as any).availableStreams).toEqual(["a", "c"]);
  });

  // localStorage value is honoured on mount when it's still a valid
  // option after the streams list resolves.
  it("uses localStorage stream when it's in the available list", async () => {
    localStorage.setItem(STREAM_LS_KEY, "default");
    mockGetStreams.mockResolvedValue({
      list: [{ name: "default", settings: { is_llm_stream: true } }],
    });
    const wrapper = mountDashboard();
    await flushPromises();
    expect((wrapper.vm as any).activeStream).toBe("default");
  });

  // Stale localStorage value (stream no longer exists) → clamp to the
  // first available option. Prevents the dashboard from rendering a
  // broken empty state for an unselectable stream.
  it("clamps to the first available stream when localStorage value is stale", async () => {
    localStorage.setItem(STREAM_LS_KEY, "deleted-stream");
    mockGetStreams.mockResolvedValue({
      list: [{ name: "alive", settings: { is_llm_stream: true } }],
    });
    const wrapper = mountDashboard();
    await flushPromises();
    expect((wrapper.vm as any).activeStream).toBe("alive");
  });

  // Cleanly handles a getStreams failure — empty list, no crash.
  it("falls back to empty stream list when getStreams rejects", async () => {
    mockGetStreams.mockRejectedValueOnce(new Error("boom"));
    const wrapper = mountDashboard();
    await flushPromises();
    expect((wrapper.vm as any).availableStreams).toEqual([]);
    expect((wrapper.vm as any).activeStream).toBe("");
    // No fetchAll because no active stream.
    expect(mockFetchAll).not.toHaveBeenCalled();
  });
});

// ===========================================================================
// onUnmounted — cancellation on tab/page navigation away
// ===========================================================================

describe("LLMInsightsDashboard — onUnmounted", () => {
  // The spy count depends on mocks, so assert only that cancelling happens.
  it("calls cancelAll on unmount", async () => {
    const wrapper = mountDashboard();
    await flushPromises();
    mockCancelAll.mockClear();
    wrapper.unmount();
    expect(mockCancelAll).toHaveBeenCalled();
  });
});

describe("LLMInsightsDashboard — cancel (the header's Cancel)", () => {
  const originalIsEnterprise = config.isEnterprise;
  // Vue Test Utils omits the script-setup members from its public-instance type.
  type ExposedVm = {
    refresh: () => Promise<void>;
    cancel: () => void;
    lastRunAt: number | null;
    loading: boolean;
    compareMode: boolean;
  };

  beforeEach(() => {
    // Like the real cancelAll: it ends the KPI load and the P95 one.
    mockCancelAll.mockImplementation(() => {
      mockLoading.value = false;
      mockP95Loading.value = false;
    });
  });

  afterEach(() => {
    mockCancelAll.mockReset();
    config.isEnterprise = originalIsEnterprise;
  });

  /** Mounts with a load in flight: the summary still out, or landed with only P95 out. */
  async function mountMidLoad(summaryOut: boolean) {
    // A cancelled load resolves to null, which the default mock's return type leaves out.
    const kpiFetch = Promise.withResolvers<null>();
    mockFetchAll.mockImplementationOnce(() => {
      mockLoading.value = summaryOut;
      mockP95Loading.value = true;
      return kpiFetch.promise as never;
    });
    const wrapper = mountDashboard();
    const vm = wrapper.vm as unknown as ExposedVm;
    const pending = vm.refresh();
    await flushPromises();
    async function cancel() {
      vm.cancel();
      // The real cancelAll settles the cancelled queries, so the load returns.
      kpiFetch.resolve(null);
      await pending;
      await flushPromises();
    }
    return { wrapper, vm, cancel };
  }

  it("shows a cancelled state, not a skeleton, stamps no run, and loads again on the next refresh", async () => {
    const { wrapper, vm, cancel } = await mountMidLoad(true);
    expect(wrapper.find('[data-test="llm-top-errors"]').exists()).toBe(true);

    await cancel();

    expect(vm.lastRunAt).toBeNull();
    expect(wrapper.find('[data-test="llm-insights-cancelled"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="llm-insights-skeleton"]').exists()).toBe(false);
    // Unmounted, which stops the panels' own queries.
    expect(wrapper.find('[data-test="llm-top-errors"]').exists()).toBe(false);

    mockFetchAll.mockClear();
    await vm.refresh();
    await flushPromises();
    expect(mockFetchAll).toHaveBeenCalledTimes(1);
    expect(wrapper.find('[data-test="llm-insights-cancelled"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="llm-top-errors"]').exists()).toBe(true);
  });

  it("shows the cancelled state when only P95 was still out, stopping the panels' queries so none fills in", async () => {
    mockKpi.value = { ...mockKpi.value, requestCount: 10, traceCount: 5 };
    mockHasLoadedOnce.value = true;
    const toolsQuery = Promise.withResolvers<unknown[]>();
    mockPanelQuery.mockImplementation(() => toolsQuery.promise);
    const { wrapper, cancel } = await mountMidLoad(false);
    expect(wrapper.find('[data-test="llm-failing-tools"]').exists()).toBe(true);
    expect(mockPanelQuery).toHaveBeenCalled();

    await cancel();

    expect(mockPanelCancelAll).toHaveBeenCalled();
    expect(wrapper.find('[data-test="llm-insights-cancelled"]').exists()).toBe(true);
    toolsQuery.resolve([{ tool: "search", calls: 4, failures: 2 }]);
    await flushPromises();
    expect(wrapper.find('[data-test="llm-insights-cancelled"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="llm-failing-tools"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="llm-insights-kpi-value"]').exists()).toBe(false);
  });

  it("shows the cancelled state, not the previous window's totals, on leaving a compare whose main load was cancelled", async () => {
    mockKpi.value = { ...mockKpi.value, requestCount: 10, traceCount: 5 };
    mockHasLoadedOnce.value = true;
    const wrapper = mountDashboard();
    const vm = wrapper.vm as unknown as ExposedVm;
    await vm.refresh();
    await flushPromises();
    vm.compareMode = true;
    const kpiFetch = Promise.withResolvers<null>();
    mockFetchAll.mockImplementationOnce(() => {
      mockLoading.value = true;
      return kpiFetch.promise as never;
    });
    const pending = vm.refresh(1_700_002_000_000_000, 1_700_003_000_000_000);
    await flushPromises();

    vm.cancel();
    kpiFetch.resolve(null);
    await pending;
    await wrapper.find('[data-test="llm-insights-compare-exit"]').trigger("click");

    expect(wrapper.find('[data-test="llm-insights-cancelled"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="llm-insights-kpi-value"]').exists()).toBe(false);
  });

  it("shows the dashboard, not a cancelled state, on leaving a compare that was cancelled", async () => {
    const wrapper = mountDashboard();
    const vm = wrapper.vm as unknown as ExposedVm;
    await vm.refresh();
    await flushPromises();
    vm.compareMode = true;
    await flushPromises();
    expect(wrapper.find('[data-test="llm-top-errors"]').exists()).toBe(false);

    vm.cancel();
    await wrapper.find('[data-test="llm-insights-compare-exit"]').trigger("click");

    expect(wrapper.find('[data-test="llm-insights-cancelled"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="llm-top-errors"]').exists()).toBe(true);
  });

  it("hands the cancelled state's Refresh to the page, which re-anchors the window, instead of reloading the old one", async () => {
    const { wrapper, cancel } = await mountMidLoad(true);
    await cancel();
    mockFetchAll.mockClear();

    await wrapper.find('[data-test="o2-empty-state-action-refresh"]').trigger("click");
    await flushPromises();

    expect(wrapper.emitted("refresh")).toHaveLength(1);
    expect(mockFetchAll).not.toHaveBeenCalled();
  });

  it("reads as loading through P95 and a compare run after the summary lands, stamping the run when the summary settles", async () => {
    const kpiFetch = Promise.withResolvers<null>();
    mockFetchAll.mockImplementationOnce(() => {
      mockLoading.value = true;
      mockP95Loading.value = true;
      return kpiFetch.promise as never;
    });
    const wrapper = mountDashboard();
    const vm = wrapper.vm as unknown as ExposedVm;
    const pending = vm.refresh();
    await flushPromises();
    expect(vm.loading).toBe(true);

    mockLoading.value = false;
    const stamp = vm.lastRunAt;
    expect(stamp).not.toBeNull();
    expect(vm.loading).toBe(true);

    mockP95Loading.value = false;
    kpiFetch.resolve(null);
    await pending;
    expect(vm.loading).toBe(false);
    expect(vm.lastRunAt).toBe(stamp);

    vm.compareMode = true;
    mockCompareLoadingA.value = true;
    expect(vm.loading).toBe(true);
    vm.cancel();
    expect(mockCompareCancel).toHaveBeenCalled();
    expect(vm.loading).toBe(false);
  });

  it("starts no query when cancelled while the agents list is still loading", async () => {
    config.isEnterprise = "true";
    // No explicit mode: the load waits for the agents list to pick one.
    delete mockRouteQuery.type;
    const agentsResult = Promise.withResolvers<{ agents: GenAiAgentListItem[] }>();
    mockListAgents.mockReturnValue(agentsResult.promise);
    const wrapper = mountDashboard();
    const vm = wrapper.vm as unknown as ExposedVm;
    const pending = vm.refresh();
    await flushPromises();
    expect(wrapper.find('[data-test="llm-insights-skeleton"]').exists()).toBe(true);

    vm.cancel();
    agentsResult.resolve({ agents: [agentAt("omp", "s1", "production", "1")] });
    await pending;
    await flushPromises();

    expect(mockFetchAll).not.toHaveBeenCalled();
    expect(wrapper.find('[data-test="llm-insights-cancelled"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="llm-insights-skeleton"]').exists()).toBe(false);
  });
});

describe("LLMInsightsDashboard — onViewTrace", () => {
  it("opens the trace drawer with the current window, without leaving the page", async () => {
    const wrapper = mountDashboard();
    await flushPromises();
    mockRouterPush.mockClear();
    const state = (wrapper.vm as any).$.setupState;
    state.onViewTrace("trace-123");
    expect(mockRouterPush).not.toHaveBeenCalled();
    expect(state.traceDrawerOpen).toBe(true);
    expect(state.drawerTrace).toEqual({
      traceId: "trace-123",
      stream: "default",
      startTime: 1_700_000_000_000_000,
      endTime: 1_700_001_000_000_000,
    });
  });

  // Empty / missing trace_id is a no-op — defensive against the
  // "view-link" column receiving a row without a trace_id field.
  it("does nothing when traceId is empty", async () => {
    const wrapper = mountDashboard();
    await flushPromises();
    mockRouterPush.mockClear();
    (wrapper.vm as any).onViewTrace("");
    expect(mockRouterPush).not.toHaveBeenCalled();
  });
});

describe("LLMInsightsDashboard — OSS builds (neither isEnterprise nor isCloud is 'true')", () => {
  const originalIsEnterprise = config.isEnterprise;
  const originalIsCloud = config.isCloud;

  afterEach(() => {
    config.isEnterprise = originalIsEnterprise;
    config.isCloud = originalIsCloud;
  });

  it("keeps the Stream/Agent toggle (Agent locked) and hides the Compare entry — both need the enterprise-only agent-mapping API", async () => {
    config.isEnterprise = "false";
    const wrapper = mountDashboard();
    await (wrapper.vm as any).refresh();
    await flushPromises();
    expect(wrapper.find("[data-test='llm-insights-filter-mode']").exists()).toBe(true);
    expect(wrapper.find("[data-test='llm-insights-compare-entry']").exists()).toBe(false);
  });

  it("still shows the toggle on a cloud build (isCloud true) even with isEnterprise false — cloud registers the same enterprise route/backend", async () => {
    config.isEnterprise = "false";
    config.isCloud = "true";
    const wrapper = mountDashboard();
    await (wrapper.vm as any).refresh();
    await flushPromises();
    expect(wrapper.find("[data-test='llm-insights-filter-mode']").exists()).toBe(true);
  });
});

describe("LLMInsightsDashboard — hiding Enterprise features", () => {
  const originalIsEnterprise = config.isEnterprise;
  const originalIsCloud = config.isCloud;

  beforeEach(() => {
    localStorage.clear();
    useHideEnterpriseFeatures().setHidden(false);
    config.isEnterprise = "false";
    config.isCloud = "false";
  });

  afterEach(() => {
    useHideEnterpriseFeatures().setHidden(false);
    config.isEnterprise = originalIsEnterprise;
    config.isCloud = originalIsCloud;
  });

  const mountLoaded = async () => {
    const wrapper = mountDashboard();
    await (wrapper.vm as any).refresh();
    await flushPromises();
    return wrapper;
  };

  it("keeps the locked Compare entry and the Agent toggle on OSS when not hidden", async () => {
    const wrapper = await mountLoaded();
    expect(wrapper.find("[data-test='llm-insights-compare-locked']").exists()).toBe(true);
    expect(wrapper.find("[data-test='llm-insights-filter-mode']").exists()).toBe(true);
  });

  it("drops the locked Compare entry and the locked Agent toggle on OSS when hidden", async () => {
    useHideEnterpriseFeatures().setHidden(true);
    const wrapper = await mountLoaded();
    expect(wrapper.find("[data-test='llm-insights-compare-locked']").exists()).toBe(false);
    expect(wrapper.find("[data-test='llm-insights-filter-mode']").exists()).toBe(false);
  });

  it("drops the locked entries when the switch flips after mount", async () => {
    const wrapper = await mountLoaded();
    expect(wrapper.find("[data-test='llm-insights-filter-mode']").exists()).toBe(true);
    useHideEnterpriseFeatures().setHidden(true);
    await flushPromises();
    expect(wrapper.find("[data-test='llm-insights-compare-locked']").exists()).toBe(false);
    expect(wrapper.find("[data-test='llm-insights-filter-mode']").exists()).toBe(false);
  });

  it("ignores the flag on a cloud build", async () => {
    useHideEnterpriseFeatures().setHidden(true);
    config.isCloud = "true";
    const wrapper = await mountLoaded();
    expect(wrapper.find("[data-test='llm-insights-filter-mode']").exists()).toBe(true);
  });

  describe("with the license map locking AI Observability", () => {
    // The license lock reads the real vuex injection, which the file-level useStore mock does not reach.
    const mountLocked = async () => {
      const wrapper = mountDashboard(
        {},
        {
          store: {
            state: {
              ...mockStoreState,
              zoConfig: { features: { ai_observability: "locked", ai_assistant: "locked" } },
            },
          },
        },
      );
      await (wrapper.vm as any).refresh();
      await flushPromises();
      return wrapper;
    };

    it("shows the license-locked Compare button when not hidden", async () => {
      const wrapper = await mountLocked();
      expect(wrapper.find("[data-test='llm-insights-compare-license-locked']").exists()).toBe(true);
    });

    it("drops the license-locked Compare button on OSS when hidden", async () => {
      useHideEnterpriseFeatures().setHidden(true);
      const wrapper = await mountLocked();
      expect(wrapper.find("[data-test='llm-insights-compare-license-locked']").exists()).toBe(
        false,
      );
      expect(wrapper.find("[data-test='llm-insights-compare-locked']").exists()).toBe(false);
    });

    it("keeps the license-locked Compare button on an Enterprise build when hidden", async () => {
      useHideEnterpriseFeatures().setHidden(true);
      config.isEnterprise = "true";
      const wrapper = await mountLocked();
      expect(wrapper.find("[data-test='llm-insights-compare-license-locked']").exists()).toBe(true);
    });
  });
});

const agentAt = (name: string, stream: string, env: string, version: string) => ({
  name,
  id: `id-${name}`,
  source_stream: stream,
  source_stream_type: "traces",
  env,
  version,
});

/** Mount and run the parent's mount-time load (DateTime's window replay: no force). */
async function mountAndEnter() {
  const wrapper = mountDashboard();
  await (wrapper.vm as any).refresh(undefined, undefined, false);
  await flushPromises();
  return wrapper;
}

// Agent mode needs the enterprise-only agent-mapping API, so these run as an
// enterprise build regardless of the local `.env` (CI has none, so it is OSS).
describe("LLMInsightsDashboard — scope resolution", () => {
  const originalIsEnterprise = config.isEnterprise;

  beforeEach(() => {
    config.isEnterprise = "true";
    delete mockRouteQuery.type;
  });

  afterEach(() => {
    config.isEnterprise = originalIsEnterprise;
  });

  it("opens in Stream mode with the 'No agent identity found' banner when the window has no agents but an LLM stream exists", async () => {
    mockListAgents.mockResolvedValue({ agents: [] });

    const wrapper = await mountAndEnter();

    expect((wrapper.vm as any).filterMode).toBe("stream");
    expect(mockFetchAll).toHaveBeenCalledWith(
      "default",
      1_700_000_000_000_000,
      1_700_001_000_000_000,
      null,
      "",
    );
    expect(wrapper.find("[data-test='llm-insights-no-agent-identity']").exists()).toBe(true);
    // The auto-picked mode stays out of the URL, so a reload re-decides.
    const lastQuery = (mockRouterReplace.mock.calls.at(-1) as any[])[0].query;
    expect(lastQuery.type).toBeUndefined();
    expect(lastQuery.stream).toBe("default");
  });

  it("opens in Agent mode when the window has agents", async () => {
    mockListAgents.mockResolvedValue({ agents: [agentAt("omp", "s1", "production", "1")] });

    const wrapper = await mountAndEnter();

    expect((wrapper.vm as any).filterMode).toBe("agent");
    // A write that changes nothing is skipped, so the URL may still be the route's own query.
    const lastReplace = mockRouterReplace.mock.calls.at(-1) as unknown as
      [{ query: Record<string, unknown> }] | undefined;
    const lastQuery: Record<string, unknown> = lastReplace?.[0].query ?? mockRouteQuery;
    expect([lastQuery.type, lastQuery.agent, lastQuery.env, lastQuery.version]).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
    expect(wrapper.find("[data-test='llm-insights-no-agent-identity']").exists()).toBe(false);
  });

  it("mounts the panels once, with the final scope — never the first agent then the linked one", async () => {
    Object.assign(mockRouteQuery, { agent: "omp", env: "production", version: "2" });
    mockListAgents.mockResolvedValue({
      agents: [
        agentAt("a23ca1dd38a1ff350", "s_hash", "staging", "1"),
        agentAt("omp", "s_staging", "staging", "2"),
        agentAt("omp", "s_prod", "production", "2"),
      ],
    });

    const wrapper = await mountAndEnter();

    const vm = wrapper.vm as any;
    expect([vm.filterMode, vm.selectedEnv, vm.selectedAgentName, vm.selectedVersion]).toEqual([
      "agent",
      "production",
      "omp",
      "2",
    ]);
    expect(panelMounts).toEqual(["s_prod"]);
    expect(mockFetchAll).toHaveBeenCalledTimes(1);
  });

  it("keeps a remembered explicit Agent choice even when the window has no agents", async () => {
    localStorage.setItem(SCOPE_MODE_CHOICE_LS_KEY, "agent");
    mockListAgents.mockResolvedValue({ agents: [] });

    const wrapper = await mountAndEnter();

    expect((wrapper.vm as any).filterMode).toBe("agent");
    expect(wrapper.find("[data-test='llm-insights-agent-empty']").exists()).toBe(true);
  });

  it("keeps the URL's explicit Stream choice even when the window has agents", async () => {
    mockRouteQuery.type = "stream";
    mockListAgents.mockResolvedValue({ agents: [agentAt("omp", "s1", "production", "1")] });

    const wrapper = await mountAndEnter();

    expect((wrapper.vm as any).filterMode).toBe("stream");
  });

  it.each([{ env: "production" }, { version: "2" }])(
    "keeps an env/version-only URL scope over the remembered Stream choice: %o",
    async (query) => {
      localStorage.setItem(SCOPE_MODE_CHOICE_LS_KEY, "stream");
      Object.assign(mockRouteQuery, query);
      mockListAgents.mockResolvedValue({
        agents: [
          agentAt("first", "s_staging", "staging", "1"),
          agentAt("linked", "s_prod", "production", "2"),
        ],
      });
      const wrapper = await mountAndEnter();
      // Vue Test Utils omits script-setup state from its public-instance type.
      const vm = wrapper.vm as unknown as {
        filterMode: string;
        selectedEnv: string;
        selectedVersion: string;
      };
      expect([vm.filterMode, vm.selectedEnv, vm.selectedVersion]).toEqual([
        "agent",
        "production",
        "2",
      ]);
      expect(panelMounts).toEqual(["s_prod"]);
      expect(mockRouterReplace).toHaveBeenLastCalledWith({
        query: expect.objectContaining(query),
      });
    },
  );

  it("shows explicit Stream panels while the agents registry is still pending", async () => {
    mockRouteQuery.type = "stream";
    const agentsResult = Promise.withResolvers<{ agents: GenAiAgentListItem[] }>();
    mockListAgents.mockReturnValue(agentsResult.promise);
    const wrapper = mountDashboard();
    // Vue Test Utils omits the script-setup method from its public-instance type.
    const vm = wrapper.vm as unknown as {
      refresh: (start?: number, end?: number, force?: boolean) => Promise<void>;
    };
    const pending = vm.refresh(undefined, undefined, false);
    await flushPromises();
    expect(panelMounts).toEqual(["default"]);
    agentsResult.resolve({ agents: [agentAt("omp", "s1", "production", "1")] });
    await pending;
    await flushPromises();
    expect(panelMounts).toEqual(["default"]);
  });

  it("remembers a toggle click as the explicit choice and writes it to the URL", async () => {
    mockListAgents.mockResolvedValue({ agents: [] });
    const wrapper = await mountAndEnter();

    (wrapper.vm as any).onFilterModeChange("agent");
    await flushPromises();

    expect(localStorage.getItem(SCOPE_MODE_CHOICE_LS_KEY)).toBe("agent");
    expect((mockRouterReplace.mock.calls.at(-1) as any[])[0].query.type).toBe("agent");
  });

  it("fetches gen_ai/agents once per view across mount replays and mode toggles", async () => {
    mockListAgents.mockResolvedValue({ agents: [agentAt("omp", "s1", "production", "1")] });
    const wrapper = mountDashboard();
    const vm = wrapper.vm as any;
    // DateTime may replay its window more than once on mount, concurrently.
    await Promise.all([
      vm.refresh(undefined, undefined, false),
      vm.refresh(undefined, undefined, false),
    ]);
    await flushPromises();
    vm.onFilterModeChange("stream");
    await flushPromises();
    vm.onFilterModeChange("agent");
    await flushPromises();

    expect(mockListAgents).toHaveBeenCalledTimes(1);
  });

  it("a superseded load whose agents list lands late never fetches the tiles", async () => {
    mockListAgents.mockResolvedValue({ agents: [agentAt("omp", "s1", "production", "1")] });
    const wrapper = await mountAndEnter();
    const vm = wrapper.vm as unknown as {
      refresh: (start?: number, end?: number, force?: boolean) => Promise<void>;
    };
    const held = Promise.withResolvers<{ agents: GenAiAgentListItem[] }>();
    mockListAgents.mockReturnValueOnce(held.promise);
    mockFetchAll.mockClear();
    // Pick 12 h (its agents request is slow), then 1 h.
    const older = vm.refresh(1_500_000_000_000_000, 1_500_043_200_000_000);
    await flushPromises();
    await vm.refresh(1_500_039_600_000_000, 1_500_043_200_000_000);
    held.resolve({ agents: [agentAt("omp", "s1", "production", "1")] });
    await older;
    await flushPromises();
    expect(mockFetchAll.mock.calls.map((c) => [c[1], c[2]])).toEqual([
      [1_500_039_600_000_000, 1_500_043_200_000_000],
    ]);
  });

  it("decides an auto mode again when the user picks a window with no agents", async () => {
    mockListAgents.mockResolvedValue({ agents: [agentAt("omp", "s1", "production", "1")] });
    const wrapper = await mountAndEnter();
    const vm = wrapper.vm as any;
    expect(vm.filterMode).toBe("agent");

    // A mount-time replay of another window decides nothing.
    mockListAgents.mockResolvedValue({ agents: [] });
    await vm.refresh(1_600_000_000_000_000, 1_600_001_000_000_000, false);
    await flushPromises();
    expect(vm.filterMode).toBe("agent");

    // The user's own pick does: the new window has no agents, so Stream.
    await vm.refresh(1_500_000_000_000_000, 1_500_001_000_000_000, true, true);
    await flushPromises();
    expect(vm.filterMode).toBe("stream");
    expect(mockFetchAll.mock.calls.at(-1)).toEqual([
      "default",
      1_500_000_000_000_000,
      1_500_001_000_000_000,
      null,
      "",
    ]);
  });

  it("keeps an explicit Agent choice when the user picks a window with no agents", async () => {
    mockRouteQuery.type = "agent";
    mockListAgents.mockResolvedValue({ agents: [agentAt("omp", "s1", "production", "1")] });
    const wrapper = await mountAndEnter();
    const vm = wrapper.vm as any;

    mockListAgents.mockResolvedValue({ agents: [] });
    await vm.refresh(1_500_000_000_000_000, 1_500_001_000_000_000, true, true);
    await flushPromises();
    expect(vm.filterMode).toBe("agent");
  });

  // Right after a rollout the previous version has no spans in a short window.
  it("pairs the release watch from the agent's wide-window versions, not the page window", async () => {
    mockListAgents.mockResolvedValue({ agents: [agentAt("omp", "s1", "production", "2")] });
    const seen = (version: string, stream: string, first_seen: number) => ({
      ...agentAt("omp", stream, "production", version),
      first_seen,
    });
    mockListVersionsForCompare.mockResolvedValue([
      seen("2", "s1", 300),
      seen("1", "s1", 100),
      // One row per version per time bucket.
      seen("2", "s1", 200),
      // Another stream's version is not this card's.
      seen("0", "s2", 50),
    ]);

    const wrapper = await mountAndEnter();

    expect(mockListVersionsForCompare).toHaveBeenLastCalledWith(
      "test-org",
      "omp",
      "production",
      expect.any(Number),
      1_700_000_000_000_000,
    );
    const card = wrapper.find("[data-test='release-watch']");
    expect(card.exists()).toBe(true);
    // One entry per version, at its rollout (earliest first_seen).
    expect(card.attributes("data-versions")).toBe("2@200,1@100");
  });
});

describe("LLMInsightsDashboard — search filter", () => {
  it("narrows the strip to the traces the search matches and keeps it in the URL", async () => {
    const wrapper = mountDashboard();
    await flushPromises();
    mockFetchAll.mockClear();
    const state = (wrapper.vm as any).$.setupState;
    state.applySearch("gen_ai_response_model = 'm'");
    await flushPromises();
    expect(mockFetchAll).toHaveBeenLastCalledWith(
      "default",
      1_700_000_000_000_000,
      1_700_001_000_000_000,
      null,
      `trace_id IN (SELECT trace_id FROM "default" WHERE (gen_ai_response_model = 'm'))`,
    );
    expect((mockRouterReplace.mock.calls.at(-1) as any[])[0].query.q).toBe(
      "gen_ai_response_model = 'm'",
    );
  });

  it("adds a clicked value to the search instead of replacing it", async () => {
    mockRouteQuery.q = "user_id = 'u1'";
    const wrapper = mountDashboard();
    await flushPromises();
    const state = (wrapper.vm as any).$.setupState;
    state.setFilter("model", "m");
    expect(state.searchQuery).toBe("user_id = 'u1' and gen_ai_response_model = 'm'");
  });

  // The drawer lists traces under the page search; Traces must search the same.
  it("carries the page search into Open in Traces", async () => {
    mockRouteQuery.q = "tenant_id = 'globex'";
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    const wrapper = mountDashboard();
    await flushPromises();
    const state = (wrapper.vm as any).$.setupState;
    state.traceListSelection = {
      startTime: 1,
      endTime: 2,
      seriesSql: "gen_ai_tool_name",
      seriesValue: "web_search",
      errored: true,
    };
    state.openTraceListInTraces();

    const query = (mockRouterResolve.mock.calls.at(-1) as any[])[0].query.query;
    expect(b64DecodeUnicode(query)).toBe(
      `trace_id IN (SELECT trace_id FROM "default" WHERE (tenant_id = 'globex')) AND ` +
        `gen_ai_tool_name = 'web_search' AND span_status = 'ERROR'`,
    );
    expect(open).toHaveBeenCalledWith("/traces", "_blank");
    open.mockRestore();
  });
});

describe("LLMInsightsDashboard — Total Cost tile", () => {
  async function costTileText(cost: number, tokens: number, unpricedTokens: number) {
    // A window with requests, so the tiles render rather than the empty state.
    mockKpi.value = {
      ...mockKpi.value,
      requestCount: 10,
      traceCount: 5,
      totalCost: cost,
      totalTokens: tokens,
    };
    mockHealth.value =
      unpricedTokens > 0
        ? {
            checked_at: 1,
            checks: [
              {
                id: "unpriced_models",
                status: "warning",
                affected: 3,
                total: 10,
                models: [{ model: "mystery-model", spans: 3, tokens: unpricedTokens }],
              },
            ],
          }
        : null;
    mockHasLoadedOnce.value = true;
    const wrapper = mountDashboard();
    await (wrapper.vm as any).refresh(undefined, undefined, false);
    await flushPromises();
    return wrapper
      .find("[data-test='llm-insights-kpi-cost'] [data-test='llm-insights-kpi-value']")
      .text();
  }

  it("reads 'cost unknown' when none of the tokens were priced", async () => {
    const text = await costTileText(0, 1000, 1000);
    expect(text).toContain("llmDataTrust.cost.unknown");
    expect(text).not.toContain("≥");
    expect(text).not.toContain("0.00");
  });

  it("reads as a lower bound when some tokens were priced", async () => {
    const text = await costTileText(1.5, 1000, 400);
    expect(text).toContain("≥");
    expect(text).toContain("1.50");
  });

  it("reads plain when every token was priced", async () => {
    const text = await costTileText(1.5, 1000, 0);
    expect(text).not.toContain("≥");
    expect(text).toContain("1.50");
  });

  it("under a filter, shows the recorded cost, not the whole window's unpriced count", async () => {
    mockRouteQuery.q = "feature_name = 'reply-draft'";
    const text = await costTileText(0.05, 463_000, 1_500_000);
    expect(text).not.toContain("llmDataTrust.cost.unknown");
    expect(text).not.toContain("≥");
    expect(text).toContain("0.05");
  });

  it("under a filter, still reads 'cost unknown' when nothing was priced", async () => {
    mockRouteQuery.q = "feature_name = 'reply-draft'";
    const text = await costTileText(0, 463_000, 1_500_000);
    expect(text).toContain("llmDataTrust.cost.unknown");
  });

  it("under a filter that matches no tokens, reads $0.00, not 'cost unknown'", async () => {
    mockRouteQuery.q = "tenant_id = 'nope'";
    const text = await costTileText(0, 0, 1_300_000);
    expect(text).not.toContain("llmDataTrust.cost.unknown");
    expect(text).toContain("$0.00");
  });

  it("shows sub-cent spend with LLM precision, not $0.00", async () => {
    const text = await costTileText(0.00063, 1000, 0);
    expect(text).toContain("$0.0006");
  });

  it("reads the server's uncapped unpriced tokens, not the sum of the listed models", async () => {
    mockKpi.value = {
      ...mockKpi.value,
      requestCount: 10,
      traceCount: 5,
      totalCost: 1.5,
      totalTokens: 1000,
    };
    // The listed top models hold 400 tokens; models past the list cap hold the other 600.
    mockHealth.value = {
      checked_at: 1,
      checks: [
        {
          id: "unpriced_models",
          status: "warning",
          affected: 30,
          total: 40,
          models: [{ model: "mystery-model", spans: 3, tokens: 400 }],
          model_count: 25,
          unpriced_tokens: 1000,
          models_truncated: true,
        },
      ],
    };
    mockHasLoadedOnce.value = true;
    const wrapper = mountDashboard();
    // Exposed by the component for tests; the cast names only the method used here.
    const vm = wrapper.vm as unknown as { refresh: (...args: unknown[]) => Promise<void> };
    await vm.refresh(undefined, undefined, false);
    await flushPromises();
    expect(
      wrapper
        .find("[data-test='llm-insights-kpi-cost'] [data-test='llm-insights-kpi-value']")
        .text(),
    ).toContain("llmDataTrust.cost.unknown");
    // The tooltip names the listed models as the top ones of all 25.
    const tooltip = wrapper.find("[data-test='llm-insights-cost-unpriced']").attributes("title");
    expect(tooltip).toContain("llmDataTrust.topModels");
    expect(tooltip).toContain('\\"shown\\":1,\\"total\\":\\"25\\"');
  });
});

// ===========================================================================
// Large-stream notice — the page waits for a choice before any scan
// ===========================================================================

describe("LLMInsightsDashboard — large stream notice", () => {
  const START = 1_700_000_000_000_000;
  const END = 1_700_001_000_000_000;
  const bigStream = (storageMb: number) => ({
    name: "big",
    stats: { storage_size: storageMb, doc_time_min: START, doc_time_max: END },
  });

  beforeEach(() => {
    sessionStorage.clear();
    localStorage.setItem(STREAM_LS_KEY, "big");
  });

  it("shows the notice and does not fetch the KPIs before a choice", async () => {
    mockGetStreams.mockResolvedValue({ list: [bigStream(300 * 1024)] });
    const wrapper = mountDashboard({ streamName: "big" });
    await flushPromises();
    await (wrapper.vm as any).refresh(START, END, false);
    await flushPromises();

    expect(wrapper.find('[data-test="llm-insights-large-stream-notice"]').exists()).toBe(true);
    expect(wrapper.findAll('[data-test="llm-insights-not-run"]').length).toBeGreaterThan(0);
    expect(wrapper.find('[data-test="llm-schema-panel"]').exists()).toBe(false);
    expect(mockFetchAll).not.toHaveBeenCalled();
  });

  it("runs the page and remembers the choice after Run anyway", async () => {
    mockGetStreams.mockResolvedValue({ list: [bigStream(300 * 1024)] });
    const wrapper = mountDashboard({ streamName: "big" });
    await flushPromises();
    await (wrapper.vm as any).refresh(START, END, false);
    await flushPromises();

    await wrapper.find('[data-test="llm-insights-large-stream-run"]').trigger("click");
    await flushPromises();

    expect(mockFetchAll).toHaveBeenCalledWith("big", START, END, null, "");
    expect(wrapper.find('[data-test="llm-insights-large-stream-notice"]').exists()).toBe(false);
    expect(sessionStorage.getItem("llmInsights_runAnyway:test-org:big")).toBe("1");
  });

  it("runs as today below the threshold", async () => {
    mockGetStreams.mockResolvedValue({ list: [bigStream(1024)] });
    const wrapper = mountDashboard({ streamName: "big" });
    await flushPromises();
    await (wrapper.vm as any).refresh(START, END, false);
    await flushPromises();

    expect(wrapper.find('[data-test="llm-insights-large-stream-notice"]').exists()).toBe(false);
    expect(mockFetchAll).toHaveBeenCalled();
  });

  it("runs as today when the stream has no stats", async () => {
    mockGetStreams.mockResolvedValue({ list: [{ name: "big" }] });
    const wrapper = mountDashboard({ streamName: "big" });
    await flushPromises();
    await (wrapper.vm as any).refresh(START, END, false);
    await flushPromises();

    expect(wrapper.find('[data-test="llm-insights-large-stream-notice"]').exists()).toBe(false);
    expect(mockFetchAll).toHaveBeenCalled();
  });

  it("Pick an agent runs nothing until an agent is chosen", async () => {
    const original = { isEnterprise: config.isEnterprise, isCloud: config.isCloud };
    config.isEnterprise = "true";
    config.isCloud = "false";
    try {
      mockGetStreams.mockResolvedValue({ list: [bigStream(300 * 1024)] });
      mockListAgents.mockResolvedValue({
        agents: [
          agentAt("omp", "big", "production", "1"),
          agentAt("bot", "big", "production", "1"),
        ],
      });
      const wrapper = mountDashboard({ streamName: "big" });
      await flushPromises();
      await (wrapper.vm as any).refresh(START, END, false);
      await flushPromises();

      await wrapper.find('[data-test="llm-insights-large-stream-pick-agent"]').trigger("click");
      await flushPromises();
      const vm = wrapper.vm as any;
      expect(vm.filterMode).toBe("agent");
      expect(mockFetchAll).not.toHaveBeenCalled();
      expect(wrapper.find('[data-test="llm-insights-large-stream-notice"]').exists()).toBe(true);

      vm.selectedAgentName = "bot";
      wrapper.findComponent({ name: "AiScopeBar" }).vm.$emit("agent-pick");
      await flushPromises();
      expect(mockFetchAll).toHaveBeenCalledTimes(1);
      expect(wrapper.find('[data-test="llm-insights-large-stream-notice"]').exists()).toBe(false);
    } finally {
      config.isEnterprise = original.isEnterprise;
      config.isCloud = original.isCloud;
    }
  });

  it.each([
    { name: "with agent mapping access", enterprise: "true", lead: "pick-agent" },
    { name: "without agent mapping access", enterprise: "false", lead: "add-filter" },
  ])("leads with the right action $name", async ({ enterprise, lead }) => {
    const original = { isEnterprise: config.isEnterprise, isCloud: config.isCloud };
    config.isEnterprise = enterprise;
    config.isCloud = "false";
    try {
      mockGetStreams.mockResolvedValue({ list: [bigStream(300 * 1024)] });
      const wrapper = mountDashboard({ streamName: "big" });
      await flushPromises();
      await (wrapper.vm as any).refresh(START, END, false);
      await flushPromises();

      const other = lead === "pick-agent" ? "add-filter" : "pick-agent";
      expect(wrapper.find(`[data-test="llm-insights-large-stream-${lead}"]`).exists()).toBe(true);
      expect(wrapper.find(`[data-test="llm-insights-large-stream-${other}"]`).exists()).toBe(false);
      expect(mockFetchAll).not.toHaveBeenCalled();
    } finally {
      config.isEnterprise = original.isEnterprise;
      config.isCloud = original.isCloud;
    }
  });
});
