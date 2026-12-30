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
// helpers (`splitNumberWithUnit`, etc.) are tested in
// `llmInsightsDashboard.utils.spec.ts`; the composable's fetch flow is
// tested in `composables/useLLMInsights.spec.ts`. This file pins the
// thin glue that lives in the SFC.

// ---------------------------------------------------------------------------
// vi.mock() calls — hoisted above imports.
// ---------------------------------------------------------------------------

// Like the real composable: resolves to this call's snapshot (the KPI cache stores it).
const fetchKpis = async (...args: unknown[]) => {
  landKpis((args[6] as { view: InsightsView }).view);
  return { kpi: {}, sparklines: {}, taskDurationGap: mockTaskDurationGap.value };
};
const mockFetchAll = vi.fn(fetchKpis);
const mockCancelAll = vi.fn();
const mockRestore = vi.fn((snap: { view: InsightsView }) => landKpis(snap.view));
const mockGetStreams = vi.fn().mockResolvedValue({
  list: [
    { name: "default", settings: { is_llm_stream: true } },
    { name: "other", settings: { is_llm_stream: false } },
  ],
});
const mockGetStream = vi.fn();
const mockRouterPush = vi.fn();
const mockRouterReplace = vi.fn(() => Promise.resolve());
const mockListAgents = vi.fn();
const mockListVersionsForCompare = vi.fn();
const mockRouterResolve = vi.fn(() => ({ href: "/traces" }));
// Mutable per test; the default (set in beforeEach) is `?type=stream`.
const mockRouteQuery: Record<string, string> = {};

import { defineComponent, reactive, ref } from "vue";
import type { DataHealthResponse } from "@/services/gen-ai-data-health.service";
import type { LLMKPI, TaskDurationGap } from "./composables/useLLMInsights";
import type { GenAiAgentListItem } from "@/services/gen-ai-agent-mapping.service";

const mockStoreState = reactive({ selectedOrganization: { identifier: "test-org" } });

// Reactive refs the composable mock returns — tests can read these
// after asserting on fetch behaviour.
const mockKpi = ref<LLMKPI>({
  requestCount: 0,
  traceCount: 0,
  errorCount: 0,
  totalTokens: 0,
  totalCost: 0,
});
const mockSparklines = ref({
  cost: [],
  tokens: [],
  traces: [],
  p95Micros: [],
  errorRate: [],
  ttftMicros: [],
});
const mockLoading = ref(false);
const mockTaskDurationLoading = ref(false);
const mockTaskDurationGap = ref<TaskDurationGap | null>(null);
const mockPartialReasons = ref<string[] | null>(null);
const mockError = ref<string | null>(null);
const mockLastRunAt = ref<number | null>(null);
const mockKpiView = ref<InsightsView | null>(null);
/** The KPIs of `asked` land; a window a test gave them stays. */
function landKpis(asked: InsightsView) {
  mockKpiView.value = { ...asked, ...mockKpiView.value, key: asked.key };
}
const mockAvailableStreams = ref<string[]>([]);
const mockStreamsLoaded = ref(false);
const mockHealth = ref<DataHealthResponse | null>(null);
const mockHealthCancel = vi.fn();
// The panels' own queries (failing tools, cost attribution) and their unmount cancel.
const mockPanelQuery = vi.fn<(sql: string, ...args: unknown[]) => Promise<unknown[]>>(
  async () => [],
);
const mockPanelCancelAll = vi.fn();
const mockCompareLoadingA = ref(false);
const mockCompareCancel = vi.fn(() => {
  mockCompareLoadingA.value = false;
});

vi.mock("./composables/useLLMInsights", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./composables/useLLMInsights")>()),
  useLLMInsights: () => ({
    kpi: mockKpi,
    sparklines: mockSparklines,
    loading: mockLoading,
    taskDurationLoading: mockTaskDurationLoading,
    taskDurationGap: mockTaskDurationGap,
    partialReasons: mockPartialReasons,
    view: mockKpiView,
    error: mockError,
    lastRunAt: mockLastRunAt,
    availableStreams: mockAvailableStreams,
    streamsLoaded: mockStreamsLoaded,
    fetchAll: mockFetchAll,
    restore: mockRestore,
    cancelAll: mockCancelAll,
    clear: () => {
      mockCancelAll();
      mockKpiView.value = null;
      mockError.value = null;
    },
  }),
}));

vi.mock("./composables/useLLMDataHealth", () => ({
  useLLMDataHealth: () => ({
    health: mockHealth,
    checkedWindow: ref(null),
    checkedStream: ref("default"),
    loading: ref(false),
    error: ref(false),
    samples: ref(null),
    samplesLoading: ref(false),
    fetchHealth: vi.fn(),
    fetchSamples: vi.fn(),
    reset: vi.fn(),
    cancel: mockHealthCancel,
    keepOfNumbers: vi.fn(),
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
    getStream: mockGetStream,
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
import { mount, flushPromises, enableAutoUnmount, config as vtuConfig } from "@vue/test-utils";
import { createStore } from "vuex";
import LLMInsightsDashboard from "./LLMInsightsDashboard.vue";
import AiCancelView from "@/enterprise/components/AIObservability/AiCancelView.vue";
import { useAiCancelViewState } from "@/enterprise/composables/useAiCancelView";
import { LLM_INSIGHTS_PANELS } from "./config/llmInsightsPanels";
import { MAX_INLINE_TRACE_IDS } from "./llmInsightsDrill";
import config from "@/aws-exports";
import { b64DecodeUnicode } from "@/utils/zincutils";
// The KPI cache is a module singleton (survives remounts in the app); clear it
// between tests so a warmed entry from one mount doesn't suppress the fetch in
// the next.
import { clearInsightsCaches } from "./llmInsightsCache";
import type { InsightsView } from "./composables/useInsightsLoad";
import { ALL_AGENTS_VALUE } from "./llmAgentFilter";
import { queryClient } from "@/composables/query/queryClient";
import { rememberScope, storedScope } from "@/enterprise/composables/useAgentScope";

// The stream each panel mount was given, in mount order — a remount (which
// cancels the panel's in-flight query) shows up as a second entry.
let panelMounts: string[] = [];

// Earlier tests' dashboards would otherwise stay mounted and react to the shared mock refs.
enableAutoUnmount(afterEach);

/** What a clicked result was asked for: another stream and window than the page's own. */
const SHOWN: InsightsView = {
  key: "shown",
  cacheKey: "shown",
  stream: "shown-stream",
  scope: "tenant_id = 'globex'",
  rawScope: "tenant_id = 'globex'",
  startTime: 1_600_000_000_000_000,
  endTime: 1_600_001_000_000_000,
  refreshKey: 0,
};

/** Mount the dashboard with default props that satisfy the loadInsights guard. */
let cancelView: ReturnType<typeof useAiCancelViewState> = null;
const CancelViewProbe = defineComponent({
  setup() {
    cancelView = useAiCancelViewState();
    return () => null;
  },
});
// The dashboard as the page renders it: inside the shell's Cancel rule (useAiCancelView).
const InCancelView = defineComponent({
  components: { AiCancelView, LLMInsightsDashboard, CancelViewProbe },
  inheritAttrs: false,
  props: { viewKey: { type: String, default: "" } },
  emits: ["refresh"],
  setup() {
    const dash = ref<{ loading: boolean } | null>(null);
    return { dash };
  },
  template: `<AiCancelView :is-loading="dash?.loading === true" :view-key="viewKey" @refresh="$emit('refresh')">
    <LLMInsightsDashboard ref="dash" v-bind="$attrs" /><CancelViewProbe />
  </AiCancelView>`,
});

function mountDashboard(
  propsOverrides: Partial<{ streamName: string; startTime: number; endTime: number }> = {},
  { inCancelView = false } = {},
) {
  return mount(inCancelView ? InCancelView : LLMInsightsDashboard, {
    props: {
      streamName: "default",
      startTime: 1_700_000_000_000_000,
      endTime: 1_700_001_000_000_000,
      ...propsOverrides,
    },
    global: {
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
          props: ["view"],
          template: '<div data-test="llm-top-errors" />',
          mounted(this: { view: InsightsView }) {
            panelMounts.push(this.view.stream);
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
          template: "<button @click=\"$emit('click', $event)\"><slot /></button>",
          emits: ["click"],
        },
        VersionCompareView: {
          name: "VersionCompareView",
          emits: ["run"],
          template: '<div data-test="llm-insights-compare-view" />',
        },
      },
    },
  });
}

beforeEach(() => {
  // Fresh mock state for every test.
  vi.clearAllMocks();
  clearInsightsCaches();
  queryClient.clear();
  mockTaskDurationGap.value = null;
  mockGetStream.mockResolvedValue({ schema: [{ name: "_timestamp" }] });
  mockPartialReasons.value = null;
  mockPanelQuery.mockImplementation(async () => []);
  mockCompareLoadingA.value = false;
  panelMounts = [];
  for (const k of Object.keys(mockRouteQuery)) delete mockRouteQuery[k];
  mockRouteQuery.type = "stream";
  mockListAgents.mockResolvedValue({ agents: [] });
  mockListVersionsForCompare.mockResolvedValue([]);
  mockStoreState.selectedOrganization = { identifier: "test-org" };
  mockKpi.value = {
    // A window with no LLM call at all reads as "no data".
    requestCount: 1,
    traceCount: 0,
    errorCount: 0,
    totalTokens: 0,
    totalCost: 0,
  };
  mockSparklines.value = {
    cost: [],
    tokens: [],
    traces: [],
    p95Micros: [],
    errorRate: [],
    ttftMicros: [],
  };
  mockLoading.value = false;
  mockTaskDurationLoading.value = false;
  mockError.value = null;
  mockKpiView.value = null;
  mockLastRunAt.value = null;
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
    expect(mockFetchAll).toHaveBeenCalledWith(
      "default",
      123,
      456,
      null,
      "",
      false,
      expect.anything(),
    );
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
      false,
      expect.anything(),
    );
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

  it("does not cache a load whose task duration is missing, so a return asks for it again", async () => {
    const wrapper = mountDashboard();
    await flushPromises();
    mockTaskDurationGap.value = "notLoaded";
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
    expect(mockFetchAll).toHaveBeenCalledWith(
      "default",
      999,
      1999,
      null,
      "",
      false,
      expect.anything(),
    );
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
      false,
      expect.anything(),
    );
  });
});

// ===========================================================================
// onStreamChange — the OSelect v-model handler
// ===========================================================================

describe("LLMInsightsDashboard — onStreamChange", () => {
  // Stream-selector change → fetch with the new stream + current props.
  it("fetches with the new active stream", async () => {
    mockGetStreams.mockResolvedValue({
      list: [
        { name: "default", settings: { is_llm_stream: true } },
        { name: "other", settings: { is_llm_stream: true } },
      ],
    });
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
      false,
      expect.anything(),
    );
  });

  // Stream is an identity dimension: the compare A/B pair belongs to the OLD
  // stream's agents, so switching stream must exit compare mode (otherwise the
  // comparison lingers on agents that may not exist in the new stream).
  it("names the compared pair for the page header, with no exit button of its own", async () => {
    const previous = config.isEnterprise;
    config.isEnterprise = "true";
    try {
      const wrapper = mountDashboard();
      await flushPromises();
      const vm = wrapper.vm as unknown as {
        compareMode: boolean;
        comparePair: { a: string; b: string } | null;
        exitCompareMode: () => void;
      };
      vm.compareMode = true;
      await flushPromises();
      const view = wrapper.findComponent({ name: "VersionCompareView" });
      view.vm.$emit("run", {
        a: { version: "2.1.341" },
        b: { version: "2.1.345" },
        align: "sinceRollout",
      });
      await flushPromises();
      expect(vm.comparePair).toEqual({ a: "2.1.341", b: "2.1.345" });
      expect(wrapper.find('[data-test="llm-insights-compare-exit"]').exists()).toBe(false);

      vm.exitCompareMode();
      await flushPromises();
      expect(vm.compareMode).toBe(false);
      expect(vm.comparePair).toBeNull();
    } finally {
      config.isEnterprise = previous;
    }
  });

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

  // The scope picked on another AI page carries over when the URL has none.
  it("uses the stream carried over from another AI page when it's in the available list", async () => {
    delete mockRouteQuery.type;
    rememberScope({ stream: "kept", agent: "", env: "", version: "" });
    mockGetStreams.mockResolvedValue({
      list: [
        { name: "default", settings: { is_llm_stream: true } },
        { name: "kept", settings: { is_llm_stream: true } },
      ],
    });
    const wrapper = mountDashboard();
    await flushPromises();
    expect((wrapper.vm as unknown as { activeStream: string }).activeStream).toBe("kept");
  });

  // A deleted stream would leave an unselectable picker and an empty page.
  it("clamps to an available stream when the carried-over stream is stale", async () => {
    delete mockRouteQuery.type;
    rememberScope({ stream: "deleted-stream", agent: "", env: "", version: "" });
    mockGetStreams.mockResolvedValue({
      list: [{ name: "alive", settings: { is_llm_stream: true } }],
    });
    const wrapper = mountDashboard();
    await flushPromises();
    expect((wrapper.vm as unknown as { activeStream: string }).activeStream).toBe("alive");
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
    comparePair: { a: string; b: string } | null;
    exitCompareMode: () => void;
  };

  beforeEach(() => {
    // Like the real cancelAll: it ends the KPI load and the task duration one.
    mockCancelAll.mockImplementation(() => {
      mockLoading.value = false;
      mockTaskDurationLoading.value = false;
    });
  });

  /** Mounts inside the page's Cancel rule; the dashboard's own vm drives the loads. */
  function mountInView() {
    const wrapper = mountDashboard({}, { inCancelView: true });
    const vm = wrapper.findComponent(LLMInsightsDashboard).vm as unknown as ExposedVm;
    return { wrapper, vm };
  }

  /** The header's Cancel, as AiRefreshControls sends it: the rule first, then the page. */
  function headerCancel(vm: ExposedVm) {
    cancelView?.onCancel();
    vm.cancel();
  }

  /** The header's Refresh, as AiRefreshControls sends it. */
  function headerRefresh(vm: ExposedVm) {
    cancelView?.onRefresh();
    return vm.refresh();
  }

  afterEach(() => {
    mockCancelAll.mockReset();
    config.isEnterprise = originalIsEnterprise;
  });

  /** Mounts with a load in flight: the summary still out, or landed with only the task duration out. */
  async function mountMidLoad(summaryOut: boolean) {
    // A cancelled load resolves to null, which the default mock's return type leaves out.
    const kpiFetch = Promise.withResolvers<null>();
    mockFetchAll.mockImplementationOnce((...args) => {
      if (!summaryOut) landKpis((args[6] as { view: InsightsView }).view);
      mockLoading.value = summaryOut;
      mockTaskDurationLoading.value = !summaryOut;
      return kpiFetch.promise as never;
    });
    const { wrapper, vm } = mountInView();
    // The page's first load, not the header's Refresh.
    const pending = vm.refresh();
    await flushPromises();
    async function cancel() {
      headerCancel(vm);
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
    // The health strip keeps its last check, not the cancelled one's.
    expect(mockHealthCancel).toHaveBeenCalled();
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

  it("keeps the KPIs that landed when only the task duration was still out, and stops the panels' queries so none fills in", async () => {
    mockKpi.value = { ...mockKpi.value, requestCount: 10, traceCount: 5 };
    const toolsQuery = Promise.withResolvers<unknown[]>();
    mockPanelQuery.mockImplementation(() => toolsQuery.promise);
    const { wrapper, cancel } = await mountMidLoad(false);
    expect(wrapper.find('[data-test="llm-failing-tools"]').exists()).toBe(true);
    expect(mockPanelQuery).toHaveBeenCalled();

    await cancel();

    expect(mockPanelCancelAll).toHaveBeenCalled();
    toolsQuery.resolve([{ tool: "search", calls: 4, failures: 2 }]);
    await flushPromises();
    expect(wrapper.find('[data-test="llm-insights-cancelled"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="llm-insights-kpi-value"]').exists()).toBe(true);
    const tools = wrapper.find('[data-test="llm-failing-tools"]').text();
    expect(tools).toContain("emptyState.searchCancelled.title");
    expect(tools).not.toContain("search ");
  });

  it("shows the cancelled state, not the previous window's totals, on leaving a compare whose main load was cancelled", async () => {
    mockKpi.value = { ...mockKpi.value, requestCount: 10, traceCount: 5 };
    const { wrapper, vm } = mountInView();
    await headerRefresh(vm);
    await flushPromises();
    vm.compareMode = true;
    const kpiFetch = Promise.withResolvers<null>();
    mockFetchAll.mockImplementationOnce(() => {
      mockLoading.value = true;
      return kpiFetch.promise as never;
    });
    // The compare run's new window is a view change.
    await wrapper.setProps({ viewKey: "next-window" });
    const pending = vm.refresh(1_700_002_000_000_000, 1_700_003_000_000_000);
    await flushPromises();

    headerCancel(vm);
    kpiFetch.resolve(null);
    await pending;
    vm.exitCompareMode();
    await flushPromises();

    expect(wrapper.find('[data-test="llm-insights-cancelled"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="llm-insights-kpi-value"]').exists()).toBe(false);
  });

  it("shows the dashboard, not a cancelled state, on leaving a compare that was cancelled", async () => {
    const { wrapper, vm } = mountInView();
    await headerRefresh(vm);
    await flushPromises();
    vm.compareMode = true;
    await flushPromises();
    expect(wrapper.find('[data-test="llm-top-errors"]').exists()).toBe(false);

    headerCancel(vm);
    vm.exitCompareMode();
    await flushPromises();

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

  it("reads as loading through the task duration and a compare run after the summary lands", async () => {
    const kpiFetch = Promise.withResolvers<null>();
    mockFetchAll.mockImplementationOnce(() => {
      mockLoading.value = true;
      return kpiFetch.promise as never;
    });
    const wrapper = mountDashboard();
    const vm = wrapper.vm as unknown as ExposedVm;
    const pending = vm.refresh();
    await flushPromises();
    expect(vm.loading).toBe(true);

    mockLoading.value = false;
    mockTaskDurationLoading.value = true;
    expect(vm.loading).toBe(true);

    mockTaskDurationLoading.value = false;
    kpiFetch.resolve(null);
    await pending;
    expect(vm.loading).toBe(false);

    vm.compareMode = true;
    mockCompareLoadingA.value = true;
    expect(vm.loading).toBe(true);
    vm.cancel();
    expect(mockCompareCancel).toHaveBeenCalled();
    expect(vm.loading).toBe(false);
  });

  it("starts no query when cancelled while the agents list is still loading", async () => {
    config.isEnterprise = "true";
    // Agent mode needs the agents list before any query.
    mockRouteQuery.type = "agent";
    const agentsResult = Promise.withResolvers<{ agents: GenAiAgentListItem[] }>();
    mockListAgents.mockReturnValue(agentsResult.promise);
    const { wrapper, vm } = mountInView();
    const pending = vm.refresh();
    await flushPromises();
    expect(wrapper.find('[data-test="llm-insights-skeleton"]').exists()).toBe(true);

    headerCancel(vm);
    agentsResult.resolve({ agents: [agentAt("omp", "s1", "production", "1")] });
    await pending;
    await flushPromises();

    expect(mockFetchAll).not.toHaveBeenCalled();
    expect(wrapper.find('[data-test="llm-insights-cancelled"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="llm-insights-skeleton"]').exists()).toBe(false);
  });

  it("keeps the agents list and the pick when the cancelled window's agents land late", async () => {
    config.isEnterprise = "true";
    mockRouteQuery.type = "agent";
    const omp = agentAt("omp", "default", "production", "1");
    const pi = agentAt("pi", "default", "production", "1");
    mockListAgents.mockResolvedValue({ agents: [omp, pi] });
    const { wrapper, vm } = mountInView();
    const page = wrapper.findComponent(LLMInsightsDashboard).vm as any;
    await vm.refresh();
    page.selectedAgentName = "pi";
    await flushPromises();

    const late = Promise.withResolvers<{ agents: GenAiAgentListItem[] }>();
    mockListAgents.mockReturnValue(late.promise);
    const pending = page.refresh(1_700_002_000_000_000, 1_700_003_000_000_000);
    await flushPromises();
    headerCancel(vm);
    late.resolve({ agents: [omp] });
    await pending;
    await flushPromises();
    expect(page.agents).toEqual([omp, pi]);
    expect(page.selectedAgentName).toBe("pi");

    // The dropped request does not block the next load, which takes its answer.
    await page.refresh(1_700_002_000_000_000, 1_700_003_000_000_000);
    await flushPromises();
    expect(page.agents).toEqual([omp]);
    expect(page.selectedAgentName).toBe("omp");
  });
});

describe("LLMInsightsDashboard — opening a trace", () => {
  it("opens the trace over the window its list was asked for, without leaving the page", async () => {
    const wrapper = mountDashboard();
    await flushPromises();
    mockRouterPush.mockClear();
    const state = (wrapper.vm as any).$.setupState;
    state.openTrace("", SHOWN);
    expect(state.traceDrawerOpen).toBe(false);
    state.openTrace("trace-123", SHOWN);
    expect(mockRouterPush).not.toHaveBeenCalled();
    expect(state.traceDrawerOpen).toBe(true);
    expect(state.drawerTrace).toEqual({
      traceId: "trace-123",
      stream: "shown-stream",
      startTime: SHOWN.startTime,
      endTime: SHOWN.endTime,
    });
  });
});

describe("LLMInsightsDashboard — OSS builds (neither isEnterprise nor isCloud is 'true')", () => {
  const originalIsEnterprise = config.isEnterprise;
  const originalIsCloud = config.isCloud;

  afterEach(() => {
    config.isEnterprise = originalIsEnterprise;
    config.isCloud = originalIsCloud;
  });

  it("omits the Stream/Agent toggle and the Compare entry, locked or not — both need the enterprise-only agent-mapping API", async () => {
    config.isEnterprise = "false";
    const wrapper = mountDashboard();
    await (wrapper.vm as any).refresh();
    await flushPromises();
    expect(wrapper.find("[data-test='llm-insights-filter-mode']").exists()).toBe(false);
    expect(wrapper.find("[data-test='llm-insights-compare-entry']").exists()).toBe(false);
    expect(wrapper.find("[data-test='llm-insights-compare-locked']").exists()).toBe(false);
  });

  // The license lock reads the injected store: the spec's vuex mock cannot reach its preloaded module.
  const withLockedLicense = async (run: () => Promise<void>) => {
    const saved = vtuConfig.global.plugins;
    vtuConfig.global.plugins = [
      ...saved,
      createStore({ state: { zoConfig: { features: { ai_observability: "locked" } } } }),
    ];
    try {
      await run();
    } finally {
      vtuConfig.global.plugins = saved;
    }
  };

  it("omits the license-locked Compare entry although the OSS backend reports AI Observability locked", async () => {
    config.isEnterprise = "false";
    await withLockedLicense(async () => {
      const wrapper = mountDashboard();
      await (wrapper.vm as any).refresh();
      await flushPromises();
      expect(wrapper.find("[data-test='llm-insights-compare-license-locked']").exists()).toBe(
        false,
      );
    });
  });

  it("shows the license-locked Compare entry on an Enterprise build whose license locks AI Observability", async () => {
    config.isEnterprise = "true";
    await withLockedLicense(async () => {
      const wrapper = mountDashboard();
      await (wrapper.vm as any).refresh();
      await flushPromises();
      expect(wrapper.find("[data-test='llm-insights-compare-license-locked']").exists()).toBe(true);
    });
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
    mockGetStreams.mockResolvedValue({
      list: ["default", "s1", "s_hash", "s_staging", "s_prod"].map((name) => ({
        name,
        settings: { is_llm_stream: true },
      })),
    });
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
      false,
      expect.anything(),
    );
    expect(wrapper.find("[data-test='llm-insights-no-agent-identity']").exists()).toBe(true);
    // The default mode stays out of the URL.
    const lastQuery = (mockRouterReplace.mock.calls.at(-1) as any[])[0].query;
    expect(lastQuery.type).toBeUndefined();
    expect(lastQuery.stream).toBe("default");
  });

  it("opens in Agent mode when the window has agents", async () => {
    mockListAgents.mockResolvedValue({ agents: [agentAt("omp", "s1", "production", "1")] });

    const wrapper = await mountAndEnter();

    expect((wrapper.vm as unknown as { filterMode: string }).filterMode).toBe("agent");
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

  it("decides an auto mode again when the user picks a window with no agents", async () => {
    mockListAgents.mockResolvedValue({ agents: [agentAt("omp", "s1", "production", "1")] });
    const wrapper = await mountAndEnter();
    const vm = wrapper.vm as unknown as {
      filterMode: string;
      refresh: (s?: number, e?: number, force?: boolean, picked?: boolean) => Promise<void>;
    };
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
  });

  it("opens in Agent mode when the URL asks for it", async () => {
    mockRouteQuery.type = "agent";
    mockListAgents.mockResolvedValue({ agents: [agentAt("omp", "s1", "production", "1")] });

    const wrapper = await mountAndEnter();

    const vm = wrapper.vm as unknown as { filterMode: string; selectedAgentName: string };
    expect([vm.filterMode, vm.selectedAgentName]).toEqual(["agent", "omp"]);
    expect(mockFetchAll).toHaveBeenCalledWith(
      "s1",
      1_700_000_000_000_000,
      1_700_001_000_000_000,
      expect.objectContaining({ name: "omp" }),
      "",
      false,
      expect.anything(),
    );
  });

  it("opens the agent scope carried over from another AI page", async () => {
    rememberScope({ stream: "s_prod", agent: "omp", env: "production", version: "2" });
    mockListAgents.mockResolvedValue({
      agents: [
        agentAt("omp", "s_staging", "staging", "1"),
        agentAt("omp", "s_prod", "production", "2"),
      ],
    });

    const wrapper = await mountAndEnter();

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

  it("keeps the URL's Agent choice even when the window has no agents", async () => {
    mockRouteQuery.type = "agent";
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

  it.each([
    { query: { env: "production" }, version: ALL_AGENTS_VALUE },
    { query: { version: "2" }, version: "2" },
  ])(
    "keeps an env/version-only URL scope over the carried-over Stream scope: $query",
    async ({ query, version }) => {
      rememberScope({ stream: "default", agent: "", env: "", version: "" });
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
        version,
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

  it("takes an agent picked in the scope bar as explicit, keeps it for the other AI pages and writes it to the URL", async () => {
    mockListAgents.mockResolvedValue({
      agents: [
        agentAt("scout", "default", "production", "3"),
        agentAt("omp", "default", "production", "1"),
      ],
    });
    const wrapper = await mountAndEnter();

    wrapper
      .findComponent("[data-test='llm-insights-cascade-agent']")
      .vm.$emit("update:modelValue", "omp");
    await flushPromises();

    expect((wrapper.vm as unknown as { filterMode: string }).filterMode).toBe("agent");
    expect(storedScope()).toEqual({
      stream: "default",
      agent: "omp",
      env: "production",
      version: "",
    });
    expect(mockRouterReplace).toHaveBeenLastCalledWith({
      query: expect.objectContaining({ type: "agent", agent: "omp" }),
    });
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
    mockRouteQuery.type = "agent";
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

  it("stays on All agents (Stream) when the user picks a window with agents", async () => {
    mockListAgents.mockResolvedValue({ agents: [] });
    const wrapper = await mountAndEnter();
    const vm = wrapper.vm as unknown as {
      filterMode: string;
      refresh: (start?: number, end?: number, force?: boolean) => Promise<void>;
    };

    mockListAgents.mockResolvedValue({ agents: [agentAt("omp", "default", "production", "1")] });
    await vm.refresh(1_500_000_000_000_000, 1_500_001_000_000_000, true);
    await flushPromises();
    expect(vm.filterMode).toBe("stream");
    expect(mockFetchAll.mock.calls.at(-1)).toEqual([
      "default",
      1_500_000_000_000_000,
      1_500_001_000_000_000,
      null,
      "",
      false,
      expect.anything(),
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
    mockRouteQuery.type = "agent";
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
      false,
      expect.any(AbortSignal),
    );
    const card = wrapper.find("[data-test='release-watch']");
    expect(card.exists()).toBe(true);
    // One entry per version, at its rollout (earliest first_seen).
    expect(card.attributes("data-versions")).toBe("2@200,1@100");
  });

  it("does not mount panels or query KPIs when the selected agent stream is excluded", async () => {
    mockRouteQuery.type = "agent";
    mockGetStreams.mockResolvedValue({
      list: [
        { name: "default", settings: { is_llm_stream: true } },
        { name: "excluded", settings: { is_llm_stream: false } },
      ],
    });
    mockListAgents.mockResolvedValue({ agents: [agentAt("omp", "excluded", "production", "1")] });

    const wrapper = await mountAndEnter();

    expect(mockFetchAll).not.toHaveBeenCalled();
    expect(panelMounts).toEqual([]);
    expect(wrapper.find("[data-test='llm-insights-empty']").exists()).toBe(true);
  });
});

describe("LLMInsightsDashboard — forced refresh", () => {
  const agent = (name: string, stream = "default") =>
    ({ name, env: "prod", version: "1", source_stream: stream }) as unknown as GenAiAgentListItem;
  const edition = config.isEnterprise;

  beforeEach(() => {
    config.isEnterprise = "true";
  });
  afterEach(() => {
    config.isEnterprise = edition;
    mockFetchAll.mockImplementation(fetchKpis);
  });

  it("keeps the picked agent when a second refresh supersedes one still loading the agents", async () => {
    delete mockRouteQuery.type;
    mockListAgents.mockResolvedValue({ agents: [agent("first"), agent("picked")] });
    const wrapper = mountDashboard();
    await flushPromises();
    await (wrapper.vm as any).refresh(undefined, undefined, false);
    await flushPromises();
    (wrapper.vm as any).selectedAgentName = "picked";
    await flushPromises();

    const slow = Promise.withResolvers<{ agents: GenAiAgentListItem[] }>();
    mockListAgents.mockReturnValueOnce(slow.promise);
    const older = (wrapper.vm as any).refresh(1_700_002_000_000_000, 1_700_003_000_000_000);
    await flushPromises();
    const newer = (wrapper.vm as any).refresh(1_700_004_000_000_000, 1_700_005_000_000_000);
    await flushPromises();
    slow.resolve({ agents: [agent("first")] });
    await Promise.all([older, newer]);
    await flushPromises();

    expect((wrapper.vm as any).selectedAgentName).toBe("picked");
    expect((mockFetchAll.mock.calls.at(-1) as unknown[])[1]).toBe(1_700_004_000_000_000);
    expect((mockFetchAll.mock.calls.at(-1) as any[])[3]).toMatchObject({ name: "picked" });
  });

  it("loads a pick made while an older window's agents are still out", async () => {
    delete mockRouteQuery.type;
    mockListAgents.mockResolvedValue({ agents: [agent("first"), agent("picked")] });
    const wrapper = mountDashboard();
    await flushPromises();
    const vm = wrapper.vm as any;
    await vm.refresh(undefined, undefined, false);
    await flushPromises();

    const slow = Promise.withResolvers<{ agents: GenAiAgentListItem[] }>();
    mockListAgents.mockReturnValueOnce(slow.promise);
    const older = vm.refresh(1_700_002_000_000_000, 1_700_003_000_000_000, false);
    await flushPromises();
    await vm.refresh(1_700_004_000_000_000, 1_700_005_000_000_000, false);
    await flushPromises();
    mockFetchAll.mockClear();

    vm.selectedAgentName = "picked";
    await flushPromises();
    expect(mockFetchAll).toHaveBeenCalledTimes(1);
    expect((mockFetchAll.mock.calls[0] as any[])[3]).toMatchObject({ name: "picked" });

    slow.resolve({ agents: [agent("first")] });
    await older;
    await flushPromises();
    expect(vm.selectedAgentName).toBe("picked");
    expect(mockFetchAll).toHaveBeenCalledTimes(1);
  });

  it("loads an agent whose stream appeared after the page opened", async () => {
    delete mockRouteQuery.type;
    mockListAgents.mockResolvedValue({ agents: [agent("a", "default")] });
    const wrapper = mountDashboard();
    await flushPromises();
    await (wrapper.vm as any).refresh(undefined, undefined, false);
    await flushPromises();

    mockListAgents.mockResolvedValue({ agents: [agent("b", "late")] });
    mockFetchAll.mockClear();
    await (wrapper.vm as any).refresh();
    await flushPromises();

    expect((mockFetchAll.mock.calls.at(-1) as unknown[])?.[0]).toBe("late");
    expect(wrapper.find('[data-test="llm-insights-empty"]').exists()).toBe(false);
  });

  it("loads only the newest window when the stream, window and org change mid-load", async () => {
    mockGetStreams.mockResolvedValue({
      list: ["default", "other"].map((name) => ({ name, settings: { is_llm_stream: true } })),
    });
    const wrapper = mountDashboard();
    await flushPromises();
    const landings: Array<() => void> = [];
    mockFetchAll.mockImplementation(
      () =>
        new Promise((resolve) => {
          const n = landings.length;
          landings.push(() => resolve({ kpi: { n }, sparklines: {} } as any));
        }),
    );
    void (wrapper.vm as any).refresh(1_700_002_000_000_000, 1_700_003_000_000_000, false);
    await flushPromises();
    (wrapper.vm as any).activeStream = "other";
    await flushPromises();
    void (wrapper.vm as any).refresh(1_700_004_000_000_000, 1_700_005_000_000_000, false);
    await flushPromises();
    mockStoreState.selectedOrganization = { identifier: "org-b" };
    void (wrapper.vm as any).refresh(1_700_004_000_000_000, 1_700_005_000_000_000, false);
    await flushPromises();
    // The oldest lands last.
    for (const land of [...landings].reverse()) land();
    await flushPromises();
    mockFetchAll.mockClear();

    await (wrapper.vm as any).refresh(1_700_004_000_000_000, 1_700_005_000_000_000, false);
    expect(mockFetchAll).not.toHaveBeenCalled();
    expect(mockRestore).toHaveBeenLastCalledWith(expect.objectContaining({ kpi: { n: 2 } }));

    // Neither superseded load left an entry behind.
    mockStoreState.selectedOrganization = { identifier: "test-org" };
    void (wrapper.vm as any).refresh(1_700_004_000_000_000, 1_700_005_000_000_000, false);
    await flushPromises();
    expect(mockFetchAll).toHaveBeenCalledTimes(1);
  });
});

describe("LLMInsightsDashboard — search filter", () => {
  it("resolves search trace IDs once, narrows fetchAll with IN list, and keeps q in the URL", async () => {
    const wrapper = mountDashboard();
    await flushPromises();
    mockFetchAll.mockClear();
    mockPanelQuery.mockImplementation(async (sql: string) =>
      sql.includes("SELECT DISTINCT trace_id") ? [{ trace_id: "t1" }, { trace_id: "t2" }] : [],
    );
    const state = (wrapper.vm as any).$.setupState;
    await state.applySearch("gen_ai_response_model = 'm'");
    await flushPromises();
    expect(mockFetchAll).toHaveBeenLastCalledWith(
      "default",
      1_700_000_000_000_000,
      1_700_001_000_000_000,
      null,
      "trace_id IN ('t1','t2')",
      false,
      expect.anything(),
    );
    expect((mockRouterReplace.mock.calls.at(-1) as any[])[0].query.q).toBe(
      "gen_ai_response_model = 'm'",
    );
  });

  it("falls back to the subquery when matching trace IDs exceed MAX_INLINE_TRACE_IDS", async () => {
    const wrapper = mountDashboard();
    await flushPromises();
    mockFetchAll.mockClear();
    const overCap = Array.from({ length: MAX_INLINE_TRACE_IDS + 1 }, (_, i) => ({
      trace_id: `t${i}`,
    }));
    mockPanelQuery.mockImplementation(async (sql: string) =>
      sql.includes("SELECT DISTINCT trace_id") ? overCap : [],
    );
    const state = (wrapper.vm as any).$.setupState;
    await state.applySearch("gen_ai_response_model = 'm'");
    await flushPromises();
    expect(mockFetchAll).toHaveBeenLastCalledWith(
      "default",
      1_700_000_000_000_000,
      1_700_001_000_000_000,
      null,
      `trace_id IN (SELECT trace_id FROM "default" WHERE (gen_ai_response_model = 'm'))`,
      false,
      expect.anything(),
    );
  });

  it("keeps panel instances mounted across filter changes instead of remounting all 6 panels", async () => {
    const wrapper = await mountAndEnter();
    expect(panelMounts).toEqual(["default"]);
    const schemaPanelsBefore = wrapper
      .findAll('[data-test="llm-schema-panel"]')
      .map((w) => w.element);
    expect(schemaPanelsBefore.length).toBeGreaterThan(0);

    mockPanelQuery.mockImplementation(async (sql: string) =>
      sql.includes("SELECT DISTINCT trace_id") ? [{ trace_id: "t1" }] : [],
    );
    const state = (wrapper.vm as any).$.setupState;
    await state.applySearch("user_id = 'u1'");
    await flushPromises();
    await state.applySearch("user_id = 'u2'");
    await flushPromises();
    await state.applySearch("");
    await flushPromises();

    expect(panelMounts).toEqual(["default"]);
    const schemaPanelsAfter = wrapper
      .findAll('[data-test="llm-schema-panel"]')
      .map((w) => w.element);
    expect(schemaPanelsAfter).toEqual(schemaPanelsBefore);
  });

  it("freezes panel props while q resolves on refresh and commits window, scope, and refreshKey atomically", async () => {
    mockRouteQuery.q = "user_id = 'u1'";
    mockPanelQuery.mockImplementation(async (sql: string) =>
      sql.includes("SELECT DISTINCT trace_id") ? [{ trace_id: "t1" }] : [],
    );
    const wrapper = await mountAndEnter();
    const state = (wrapper.vm as any).$.setupState;
    expect(state.committed).toMatchObject({
      startTime: 1_700_000_000_000_000,
      endTime: 1_700_001_000_000_000,
      scope: "trace_id IN ('t1')",
      refreshKey: 0,
    });

    const nextLookup = Promise.withResolvers<unknown[]>();
    mockPanelQuery.mockImplementation(async (sql: string) =>
      sql.includes("SELECT DISTINCT trace_id") ? nextLookup.promise : [],
    );
    // Parent may bump props.refreshKey alongside refresh(): it must not leak before resolution settles.
    await wrapper.setProps({ refreshKey: 1 } as any);
    const pending = (wrapper.vm as any).refresh(1_700_002_000_000_000, 1_700_003_000_000_000, true);
    await flushPromises();

    // Panels must stay on the prior committed snapshot until trace_id lookup settles.
    expect(state.committed).toMatchObject({
      startTime: 1_700_000_000_000_000,
      endTime: 1_700_001_000_000_000,
      scope: "trace_id IN ('t1')",
      refreshKey: 0,
    });
    expect(state.committed.scope).not.toContain("SELECT trace_id");

    nextLookup.resolve([{ trace_id: "t2" }]);
    await pending;
    await flushPromises();

    expect(state.committed).toMatchObject({
      startTime: 1_700_002_000_000_000,
      endTime: 1_700_003_000_000_000,
      scope: "trace_id IN ('t2')",
      refreshKey: 1,
    });
  });

  it("runs DISTINCT lookup only once on applySearch even when resolution fails and never leaks intermediate query", async () => {
    const wrapper = await mountAndEnter();
    const state = (wrapper.vm as any).$.setupState;
    const held = Promise.withResolvers<unknown[]>();
    let distinctCalls = 0;
    mockPanelQuery.mockImplementation(async (sql: string) => {
      if (sql.includes("SELECT DISTINCT trace_id")) {
        distinctCalls++;
        return held.promise;
      }
      return [];
    });

    await state.applySearch("user_id = 'u9'");
    await flushPromises();
    // While DISTINCT lookup is in flight, the committed view still has the prior empty scope.
    expect(distinctCalls).toBe(1);
    expect(state.committed.scope).toBe("");

    held.reject(new Error("transient 500"));
    await flushPromises();
    expect(distinctCalls).toBe(1);
    expect(state.committed.scope).toBe(
      `trace_id IN (SELECT trace_id FROM "default" WHERE (user_id = 'u9'))`,
    );
  });

  it("keeps the committed view on cancel during search resolution", async () => {
    mockRouteQuery.q = "user_id = 'u1'";
    mockPanelQuery.mockImplementation(async (sql: string) =>
      sql.includes("SELECT DISTINCT trace_id") ? [{ trace_id: "t1" }] : [],
    );
    const wrapper = await mountAndEnter();
    const state = (wrapper.vm as any).$.setupState;

    const heldLookup = Promise.withResolvers<unknown[]>();
    mockPanelQuery.mockImplementation(async (sql: string) =>
      sql.includes("SELECT DISTINCT trace_id") ? heldLookup.promise : [],
    );
    const pending = (wrapper.vm as any).refresh(1_700_002_000_000_000, 1_700_003_000_000_000, true);
    await flushPromises();

    (wrapper.vm as any).cancel();
    heldLookup.resolve([{ trace_id: "t2" }]);
    await pending;
    await flushPromises();

    // A cancelled refresh must not commit the cancelled window.
    expect(state.committed).toMatchObject({
      startTime: 1_700_000_000_000_000,
      endTime: 1_700_001_000_000_000,
      scope: "trace_id IN ('t1')",
    });
  });

  it("does not reuse minute-rounded KPI cache when q is active and window shifts by 1 second", async () => {
    mockRouteQuery.q = "user_id = 'u1'";
    mockPanelQuery.mockImplementation(async (sql: string) =>
      sql.includes("SELECT DISTINCT trace_id") ? [{ trace_id: "t1" }] : [],
    );
    const wrapper = await mountAndEnter();
    mockFetchAll.mockClear();
    mockRestore.mockClear();

    // Shift by 1 second inside the same 1-minute bucket: must miss filtered KPI cache and refetch.
    await (wrapper.vm as any).loadInsights(1_700_000_001_000_000, 1_700_001_001_000_000);
    await flushPromises();
    expect(mockRestore).not.toHaveBeenCalled();
    expect(mockFetchAll).toHaveBeenCalledTimes(1);
  });

  it("stops the filter lookup on Cancel, and asks it again on the next load", async () => {
    mockRouteQuery.q = "user_id = 'u1'";
    const signals: AbortSignal[] = [];
    mockPanelQuery.mockImplementation((sql: string, ...args: unknown[]) => {
      if (!sql.includes("SELECT DISTINCT trace_id")) return Promise.resolve([]);
      const { signal } = args[3] as { signal: AbortSignal };
      signals.push(signal);
      return new Promise((_, reject) =>
        signal.addEventListener("abort", () => reject(new DOMException("", "AbortError"))),
      );
    });
    const wrapper = mountDashboard();
    await flushPromises();
    const load = () =>
      (wrapper.vm as any).refresh(1_700_000_000_000_000, 1_700_001_000_000_000, false);
    const pending = load();
    await flushPromises();
    (wrapper.vm as any).cancel();
    await pending;
    expect(signals.map((signal) => signal.aborted)).toEqual([true]);
    expect(mockFetchAll).not.toHaveBeenCalled();

    load();
    await flushPromises();
    expect(signals.map((signal) => signal.aborted)).toEqual([true, false]);
  });

  it("drills into the shown view's window and raw filter during a pending or cancelled search", async () => {
    mockRouteQuery.q = "user_id = 'u1'";
    mockPanelQuery.mockImplementation(async (sql: string) =>
      sql.includes("SELECT DISTINCT trace_id") ? [{ trace_id: "t1" }] : [],
    );
    const wrapper = await mountAndEnter();
    const state = (wrapper.vm as any).$.setupState;

    const held = Promise.withResolvers<unknown[]>();
    mockPanelQuery.mockImplementation(async (sql: string) =>
      sql.includes("SELECT DISTINCT trace_id") ? held.promise : [],
    );
    await state.applySearch("user_id = 'u2'");
    await flushPromises();
    (wrapper.vm as any).cancel();
    held.resolve([{ trace_id: "t2" }]);
    await flushPromises();

    // Narrowed drill and Open in Traces must still reflect the shown u1, not the cancelled u2.
    const costPanel = LLM_INSIGHTS_PANELS.find((p) => p.id === "cost-trend");
    state.onDrill({
      ...{ panel: costPanel, series: "gpt-4o", atMicros: 1_700_000_500_000_000 },
      view: state.committed,
    });
    expect(state.traceListScope).toBe(
      `trace_id IN (SELECT trace_id FROM "default" WHERE (user_id = 'u1'))`,
    );

    const open = vi.spyOn(window, "open").mockReturnValue(null);
    state.openTraceListInTraces();
    const query = (mockRouterResolve.mock.calls.at(-1) as any[])[0].query.query;
    expect(b64DecodeUnicode(query)).toContain("WHERE (user_id = 'u1')");
    expect(b64DecodeUnicode(query)).not.toContain("user_id = 'u2'");
    open.mockRestore();
  });

  it("opens trace details using the trace-list drawer's captured stream and window after a later commit", async () => {
    const wrapper = await mountAndEnter();
    const state = (wrapper.vm as any).$.setupState;
    const errorsPanel = LLM_INSIGHTS_PANELS.find((p) => p.id === "top-errors");
    state.onDrill({
      ...{ panel: errorsPanel, series: "timeout", atMicros: null },
      view: state.committed,
    });

    // Commit a newer window while the trace-list drawer stays open.
    await (wrapper.vm as any).refresh(1_700_005_000_000_000, 1_700_006_000_000_000, true);
    await flushPromises();

    state.openTrace("trace-123", state.traceListView);
    expect(state.drawerTrace).toEqual({
      traceId: "trace-123",
      stream: "default",
      startTime: 1_700_000_000_000_000,
      endTime: 1_700_001_000_000_000,
    });
  });

  it("opens a bucket's trace over the page's window, which holds the whole trace", async () => {
    const wrapper = await mountAndEnter();
    const state = (wrapper.vm as any).$.setupState;
    const costPanel = LLM_INSIGHTS_PANELS.find((p) => p.id === "cost-trend");
    state.onDrill({
      ...{ panel: costPanel, series: "gpt-4o", atMicros: 1_700_000_500_000_000 },
      view: state.committed,
    });
    expect(state.traceListSelection.endTime - state.traceListSelection.startTime).toBeLessThan(
      1_000_000_000,
    );

    state.openTrace("trace-123", state.traceListView);
    expect(state.drawerTrace).toMatchObject({
      startTime: 1_700_000_000_000_000,
      endTime: 1_700_001_000_000_000,
    });
  });

  it("uses rawScopeClause for narrowed bucket drills and resolved trace_id IN for whole-window drills", async () => {
    mockRouteQuery.q = "user_id = 'u1'";
    mockPanelQuery.mockImplementation(async (sql: string) =>
      sql.includes("SELECT DISTINCT trace_id") ? [{ trace_id: "t1" }] : [],
    );
    const wrapper = await mountAndEnter();
    const state = (wrapper.vm as any).$.setupState;

    const costPanel = LLM_INSIGHTS_PANELS.find((p) => p.id === "cost-trend");
    state.onDrill({
      ...{ panel: costPanel, series: "gpt-4o", atMicros: 1_700_000_500_000_000 },
      view: state.committed,
    });
    expect(state.traceListScope).toBe(
      `trace_id IN (SELECT trace_id FROM "default" WHERE (user_id = 'u1'))`,
    );

    const errorsPanel = LLM_INSIGHTS_PANELS.find((p) => p.id === "top-errors");
    state.onDrill({
      ...{ panel: errorsPanel, series: "timeout", atMicros: null },
      view: state.committed,
    });
    expect(state.traceListScope).toBe("trace_id IN ('t1')");
  });

  it("adds a clicked value to the search instead of replacing it", async () => {
    mockRouteQuery.q = "user_id = 'u1'";
    const wrapper = mountDashboard();
    await flushPromises();
    const state = (wrapper.vm as any).$.setupState;
    state.setFilter("model", "m");
    await flushPromises();
    expect(state.searchQuery).toBe("user_id = 'u1' and gen_ai_response_model = 'm'");
  });

  type SearchState = {
    applySearch: (q: string) => Promise<void>;
    searchQuery: string;
    searchError: string;
    rejectedSearch: string;
  };
  const searchState = (w: ReturnType<typeof mountDashboard>) =>
    (w.vm as unknown as { $: { setupState: SearchState } }).$.setupState;
  /** Loads the page once more with the strip's queries failing; `check` answers the filter check that follows. */
  const failLoad = (w: ReturnType<typeof mountDashboard>, check: () => Promise<unknown[]>) => {
    mockPanelQuery.mockImplementation((async (sql: string) =>
      sql.endsWith("LIMIT 1") ? check() : []) as never);
    mockFetchAll.mockImplementationOnce((async () => {
      mockError.value = "query failed";
      return null;
    }) as never);
    void (w.vm as unknown as { refresh: () => Promise<void> }).refresh();
    return flushPromises();
  };
  const refusal = { response: { status: 400, data: { message: "unknown field 'gen_ai'" } } };

  it("keeps a filter the stream refuses off the page and tells the bar why", async () => {
    const wrapper = mountDashboard();
    await flushPromises();
    mockFetchAll.mockClear();
    mockPanelQuery.mockRejectedValueOnce(refusal);
    const state = searchState(wrapper);
    await state.applySearch("gen_ai.x = 1");
    expect(state.searchQuery).toBe("");
    expect(state.searchError).toBe("unknown field 'gen_ai'");
    expect(mockFetchAll).not.toHaveBeenCalled();
  });

  it("applies the filter anyway when the check fails for a reason other than the filter", async () => {
    const wrapper = mountDashboard();
    await flushPromises();
    mockPanelQuery.mockRejectedValueOnce({ response: { status: 503 } });
    const state = searchState(wrapper);
    await state.applySearch("model = 'm'");
    expect(state.searchQuery).toBe("model = 'm'");
    expect(state.searchError).toBe("");
  });

  it("hands a refused filter from the link back to the bar and reloads without it", async () => {
    mockRouteQuery.q = "gen_ai.x = 1";
    const wrapper = mountDashboard();
    await flushPromises();
    mockFetchAll.mockClear();
    await failLoad(wrapper, () => Promise.reject(refusal));
    const state = searchState(wrapper);
    expect(state.searchQuery).toBe("");
    expect(state.rejectedSearch).toBe("gen_ai.x = 1");
    expect(state.searchError).toBe("unknown field 'gen_ai'");
    expect(mockFetchAll).toHaveBeenCalledTimes(2);
  });

  it.each([429, 403, 408])("keeps the link's filter when its check gets a %i", async (status) => {
    mockRouteQuery.q = "model = 'm'";
    const wrapper = mountDashboard();
    await flushPromises();
    mockFetchAll.mockClear();
    await failLoad(wrapper, () =>
      Promise.reject({ response: { status, data: { message: "busy" } } }),
    );
    const state = searchState(wrapper);
    expect(state.searchQuery).toBe("model = 'm'");
    expect(state.rejectedSearch).toBe("");
    expect(state.searchError).toBe("");
    expect(mockFetchAll).toHaveBeenCalledTimes(1);
  });

  type CheckState = SearchState & { checkingFilter: boolean };
  const checkState = (w: ReturnType<typeof mountDashboard>) =>
    (w.vm as unknown as { $: { setupState: CheckState } }).$.setupState;

  it("streams the link's filter check and stops it with Cancel, keeping the filter", async () => {
    mockRouteQuery.q = "gen_ai.x = 1";
    const wrapper = mountDashboard();
    await flushPromises();
    const check = Promise.withResolvers<unknown[]>();
    mockPanelCancelAll.mockClear();
    await failLoad(wrapper, () => check.promise);
    const state = checkState(wrapper);
    expect(mockPanelQuery.mock.calls.map(([sql]: unknown[]) => sql)).toContainEqual(
      expect.stringContaining("WHERE (gen_ai.x = 1) LIMIT 1"),
    );
    expect(state.checkingFilter).toBe(true);

    (wrapper.vm as unknown as { cancel: () => void }).cancel();
    expect(mockPanelCancelAll).toHaveBeenCalled();
    expect(state.checkingFilter).toBe(false);

    check.reject(refusal);
    await flushPromises();
    expect(state.searchQuery).toBe("gen_ai.x = 1");
    expect(state.rejectedSearch).toBe("");
  });

  it("keeps the filter-check overlay up while a newer check still runs", async () => {
    mockRouteQuery.q = "gen_ai.x = 1";
    const wrapper = mountDashboard();
    await flushPromises();
    const first = Promise.withResolvers<unknown[]>();
    const second = Promise.withResolvers<unknown[]>();
    await failLoad(wrapper, () => first.promise);
    await failLoad(wrapper, () => second.promise);
    const state = checkState(wrapper);

    first.resolve([]);
    await flushPromises();
    expect(state.checkingFilter).toBe(true);
    second.resolve([]);
    await flushPromises();
    expect(state.checkingFilter).toBe(false);
  });

  it("a new load ends the check of a failed one, which then takes no filter off the page", async () => {
    mockRouteQuery.q = "gen_ai.x = 1";
    const wrapper = mountDashboard();
    await flushPromises();
    const check = Promise.withResolvers<unknown[]>();
    await failLoad(wrapper, () => check.promise);
    const state = checkState(wrapper);
    expect(state.checkingFilter).toBe(true);

    mockError.value = null;
    void (wrapper.vm as unknown as { refresh: () => Promise<void> }).refresh();
    await flushPromises();
    expect(state.checkingFilter).toBe(false);
    mockFetchAll.mockClear();
    check.reject(refusal);
    await flushPromises();
    expect(state.searchQuery).toBe("gen_ai.x = 1");
    expect(state.rejectedSearch).toBe("");
    expect(mockFetchAll).not.toHaveBeenCalled();
  });

  it("still applies the filter the user picked when the page is refreshed during its check", async () => {
    const wrapper = mountDashboard();
    await flushPromises();
    const check = Promise.withResolvers<unknown[]>();
    mockPanelQuery.mockImplementationOnce(() => check.promise);
    const state = searchState(wrapper);
    const applied = state.applySearch("model = 'm'");
    await (wrapper.vm as unknown as { refresh: () => Promise<void> }).refresh();
    mockFetchAll.mockClear();
    check.resolve([]);
    await applied;
    await flushPromises();
    expect(state.searchQuery).toBe("model = 'm'");
    expect(mockFetchAll).toHaveBeenCalledTimes(1);
  });

  it("stops a running filter check when the page goes away", async () => {
    const wrapper = mountDashboard();
    await flushPromises();
    mockPanelCancelAll.mockClear();
    wrapper.unmount();
    expect(mockPanelCancelAll).toHaveBeenCalled();
  });

  it("carries the scope and window its list was asked for into Open in Traces", async () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    const wrapper = mountDashboard();
    await flushPromises();
    const state = (wrapper.vm as any).$.setupState;
    state.openTraceList(
      { seriesSql: "gen_ai_tool_name", seriesValue: "web_search", errored: true },
      "Failing tools",
      SHOWN,
    );
    state.openTraceListInTraces();

    const { query } = (mockRouterResolve.mock.calls.at(-1) as any[])[0];
    expect(query).toMatchObject({
      stream: "shown-stream",
      from: String(SHOWN.startTime),
      to: String(SHOWN.endTime),
    });
    expect(b64DecodeUnicode(query.query)).toBe(
      "tenant_id = 'globex' AND gen_ai_tool_name = 'web_search' AND span_status = 'ERROR'",
    );
    expect(open).toHaveBeenCalledWith("/traces", "_blank");
    open.mockRestore();
  });

  // The Traces link filters on one span, so it carries what the panel counted: LLM spans only.
  it("opens only LLM spans from a panel that counts them", async () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    const wrapper = mountDashboard();
    await flushPromises();
    const state = (wrapper.vm as any).$.setupState;
    const opened = (selection: Record<string, unknown>) => {
      state.openTraceList(selection, "Panel", { ...SHOWN, scope: "", rawScope: "" });
      state.openTraceListInTraces();
      return b64DecodeUnicode((mockRouterResolve.mock.calls.at(-1) as any[])[0].query.query);
    };

    const llm = "gen_ai_operation_name IS NOT NULL";
    expect(opened({ llmSpans: true })).toBe(llm);
    expect(opened({ llmSpans: true, errored: false })).toBe(llm);
    // An errored child span of an agent trace carries the agent attributes, so it is an LLM span.
    expect(opened({ llmSpans: true, errored: true })).toBe(`span_status = 'ERROR' AND ${llm}`);
    // A Top errors row counted errored LLM spans with that message.
    expect(
      opened({ llmSpans: true, errored: true, seriesSql: "msg", seriesValue: "timeout" }),
    ).toBe(`msg = 'timeout' AND span_status = 'ERROR' AND ${llm}`);
    // A failing tool or a model selects its own spans.
    expect(opened({ errored: true, seriesSql: "tool", seriesValue: "grep" })).toBe(
      "tool = 'grep' AND span_status = 'ERROR'",
    );
    expect(opened({ agentOnly: true })).toBe("gen_ai_operation_name = 'invoke_agent'");
    open.mockRestore();
  });
});

describe("LLMInsightsDashboard — traces chart drill", () => {
  it("lists the traces that start in the clicked bucket, judged over the whole window", async () => {
    const wrapper = mountDashboard();
    await flushPromises();
    const state = (
      wrapper.vm as unknown as {
        $: { setupState: Record<string, unknown> & { onDrill: (d: unknown) => void } };
      }
    ).$.setupState;
    const panel = LLM_INSIGHTS_PANELS.find((p) => p.id === "traces-over-time");
    const at = 1_600_000_500_000_000;
    state.onDrill({
      panel,
      series: "aiObservability.panels.tracesOverTime.errored",
      atMicros: at,
      view: SHOWN,
    });
    expect(state.traceListSelection).toMatchObject({
      startTime: SHOWN.startTime,
      endTime: SHOWN.endTime,
      startedFrom: at,
      errored: true,
      llmSpans: true,
    });
    expect((state.traceListSelection as { startedTo: number }).startedTo).toBeGreaterThan(at);
  });

  // The row counts errored LLM spans; a failing tool's row counts its own spans.
  it("lists a Top errors row by its LLM spans, and a failing tool by its own", async () => {
    const wrapper = mountDashboard();
    await flushPromises();
    const state = (
      wrapper.vm as unknown as {
        $: { setupState: Record<string, unknown> & { onDrill: (d: unknown) => void } };
      }
    ).$.setupState;
    const drill = (id: string, seriesSql?: string, seriesLabel?: string) => {
      const panel = LLM_INSIGHTS_PANELS.find((p) => p.id === id);
      state.onDrill({
        panel,
        series: "timeout",
        atMicros: null,
        seriesSql,
        seriesLabel,
        view: SHOWN,
      });
      return state.traceListSelection;
    };
    // The table grouped by an expression built from the stream's columns; the list filters on that one.
    expect(drill("top-errors", "msg_expr")).toMatchObject({
      seriesSql: "msg_expr",
      seriesValue: "timeout",
      llmSpans: true,
    });
    expect(drill("failing-tools")).toMatchObject({
      seriesSql: "gen_ai_tool_name",
      seriesValue: "timeout",
      llmSpans: undefined,
    });
  });

  // A row with no error text filters on its span name but must not be titled as if that were the error.
  it("titles the drawer with the row's label and filters on its value", async () => {
    const wrapper = mountDashboard();
    await flushPromises();
    const state = (
      wrapper.vm as unknown as {
        $: { setupState: Record<string, unknown> & { onDrill: (d: unknown) => void } };
      }
    ).$.setupState;
    const panel = LLM_INSIGHTS_PANELS.find((p) => p.id === "top-errors");
    state.onDrill({
      panel,
      series: "execute_tool grep",
      atMicros: null,
      seriesSql: "msg_expr",
      seriesLabel: "execute_tool grep failed (no error text)",
      view: SHOWN,
    });
    expect(state.traceListSelection).toMatchObject({ seriesValue: "execute_tool grep" });
    expect(state.traceListTitle).toContain('"series":"execute_tool grep failed (no error text)"');
  });
});

describe("LLMInsightsDashboard — latency tiles", () => {
  async function mountTiles(kpi: Partial<LLMKPI> = {}) {
    mockKpi.value = { ...mockKpi.value, requestCount: 10, traceCount: 5, ...kpi };
    mockKpiView.value = SHOWN;
    const wrapper = mountDashboard();
    await (wrapper.vm as any).refresh(undefined, undefined, false);
    await flushPromises();
    const read = (id: string) => {
      const tile = wrapper.find(`[data-test="llm-insights-kpi-${id}"]`);
      const text = (name: string) =>
        tile.find(`[data-test="${name}"]`).exists()
          ? tile.find(`[data-test="${name}"]`).text()
          : "";
      return {
        value: text("llm-insights-kpi-value"),
        p95: text(`llm-insights-kpi-${id}-p95`),
        why: text(`llm-insights-kpi-${id}-no-value`),
      };
    };
    return { wrapper, read };
  }

  it("shows the median with its P95 under it", async () => {
    const { read } = await mountTiles({
      ttft: { p50: 250_000, p95: 1_500_000 },
      taskDuration: { p50: 3_000_000, p95: 90_000_000, of: "runs" },
    });
    expect(read("ttft")).toMatchObject({ value: expect.stringMatching(/^250\s*ms$/), why: "" });
    expect(read("ttft").p95).toContain("p95SubValue");
    expect(read("task-duration").value).toMatch(/^3(\.0+)?\s*s$/);
    expect(read("task-duration").p95).toContain("p95SubValue");
  });

  it.each([
    { of: "runs" as const, told: "taskDurationRunsTooltip" },
    { of: "traces" as const, told: "taskDurationTracesTooltip" },
  ])("says what the task duration measures: $of", async ({ of, told }) => {
    const { wrapper } = await mountTiles({ taskDuration: { p50: 1, p95: 2, of } });
    const tips = wrapper
      .findAllComponents({ name: "OTooltip" })
      .map((tip) => String(tip.props("content")))
      .filter((content) => /taskDuration/.test(content));
    expect(tips).toEqual([expect.stringContaining(told)]);
  });

  it("describes the tile's button by what the tile measures, and shows that on keyboard focus", async () => {
    const { wrapper } = await mountTiles({ taskDuration: { p50: 1, p95: 2, of: "traces" } });
    const button = wrapper.find('[data-test="llm-insights-kpi-task-duration-open"]');
    const told = wrapper.find(`#${button.attributes("aria-describedby")}`);
    expect(told.text()).toContain("taskDurationTracesTooltip");
    const openTips = () =>
      wrapper
        .findAllComponents({ name: "OTooltip" })
        .filter((tip) => tip.props("open"))
        .map((tip) => String(tip.props("content")));
    expect(openTips()).toEqual([]);
    const keyboard = vi.spyOn(button.element, "matches").mockReturnValue(true);
    await button.trigger("focus");
    expect(openTips()).toEqual([expect.stringContaining("taskDurationTracesTooltip")]);
    await button.trigger("blur");
    expect(openTips()).toEqual([]);
    await button.trigger("focus");
    await flushPromises();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await flushPromises();
    expect(openTips()).toEqual([]);
    // A click focuses the button too, but the pointer already has the hover.
    keyboard.mockReturnValue(false);
    await button.trigger("focus");
    expect(openTips()).toEqual([]);
    const plain = wrapper.find('[data-test="llm-insights-kpi-traces-open"]');
    expect(plain.attributes("aria-describedby")).toBeUndefined();
  });

  it.each([
    { name: "a whole answer", partial: null, why: "timeToFirstTokenNoData" },
    { name: "a partial answer", partial: [], why: "latencyPartial" },
  ])("says why there is no time to first token: $name", async ({ partial, why }) => {
    mockPartialReasons.value = partial;
    const { read } = await mountTiles({ ttft: null });
    expect(read("ttft").value).toMatch(/^—/);
    expect(read("ttft").why).toContain(why);
    expect(read("ttft").p95).toBe("");
  });

  it("says that the task duration was not loaded only when it is missing", async () => {
    expect((await mountTiles({ taskDuration: null })).read("task-duration").why).toBe("");
    mockTaskDurationGap.value = "notLoaded";
    const { wrapper, read } = await mountTiles({ taskDuration: null });
    expect(read("task-duration").why).toContain("taskDurationNotLoaded");
    // Nobody knows then what it would measure, so the tile does not claim one of the two.
    const button = wrapper.find('[data-test="llm-insights-kpi-task-duration-open"]');
    expect(button.attributes("aria-describedby")).toBeUndefined();
  });

  it("holds only the task duration's place while the traces are timed", async () => {
    mockTaskDurationLoading.value = true;
    mockTaskDurationGap.value = "notLoaded";
    const { read } = await mountTiles({ ttft: { p50: 250_000, p95: 1_500_000 } });
    expect(read("task-duration")).toEqual({ value: "", p95: "", why: "" });
    expect(read("ttft").value).toContain("250");
    expect(read("traces").value).toContain("5");
  });

  it.each([
    { schema: ["gen_ai_root_agent_name"], latency: { ttft: false, rootAgent: false } },
    {
      schema: [
        "gen_ai_response_time_to_first_chunk",
        "gen_ai_root_agent_name",
        "gen_ai_agent_name",
      ],
      latency: { ttft: true, rootAgent: true },
    },
  ])("asks only for the latency columns in the schema: $schema", async ({ schema, latency }) => {
    mockGetStream.mockResolvedValue({ schema: schema.map((name) => ({ name })) });
    await mountTiles();
    expect(mockFetchAll.mock.lastCall![6]).toMatchObject({ latency });
  });

  it.each([
    { name: "failed", answer: () => Promise.reject(new Error("schema")) },
    { name: "came without a list of columns", answer: async () => ({}) },
    { name: "came with an empty list", answer: async () => ({ schema: [] }) },
    { name: "came with something else than a list", answer: async () => ({ schema: { a: 1 } }) },
  ])(
    "lets the query find out about the column when the schema $name, and keeps no cache of that",
    async ({ answer }) => {
      mockGetStream.mockImplementation(answer);
      const { wrapper } = await mountTiles();
      expect(mockFetchAll.mock.lastCall![6]).toMatchObject({
        latency: { ttft: true, rootAgent: undefined },
      });
      mockFetchAll.mockClear();
      await (wrapper.vm as any).loadInsights();
      expect(mockFetchAll).toHaveBeenCalledTimes(1);
    },
  );
});

describe("LLMInsightsDashboard — Total Cost tile", () => {
  async function mountCostTile(
    cost: number,
    tokens: number,
    unpricedTokens: number,
    healthLoaded = true,
  ) {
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
        : healthLoaded
          ? { checked_at: 1, checks: [] }
          : null;
    mockKpiView.value = SHOWN;
    const wrapper = mountDashboard();
    await (wrapper.vm as any).refresh(undefined, undefined, false);
    await flushPromises();
    return wrapper;
  }

  async function costTileText(cost: number, tokens: number, unpricedTokens: number) {
    const wrapper = await mountCostTile(cost, tokens, unpricedTokens);
    return wrapper
      .find("[data-test='llm-insights-kpi-cost'] [data-test='llm-insights-kpi-value']")
      .text();
  }

  it("reads '—' with an Add pricing note when none of the tokens were priced", async () => {
    const wrapper = await mountCostTile(0, 1000, 1000);
    const text = wrapper
      .find("[data-test='llm-insights-kpi-cost'] [data-test='llm-insights-kpi-value']")
      .text();
    expect(text).toBe("—");
    expect(wrapper.find("[data-test='llm-insights-cost-unpriced']").text()).toBe(
      "llmDataTrust.tile.addPricing",
    );
  });

  it("opens the trace list from a native button and the pricing note outside it", async () => {
    const wrapper = await mountCostTile(0, 1000, 1000);
    mockRouterPush.mockClear();
    const tile = wrapper.find("[data-test='llm-insights-kpi-cost']");
    const open = wrapper.find("[data-test='llm-insights-kpi-cost-open']");
    const note = wrapper.find("[data-test='llm-insights-cost-unpriced']");
    const listOpen = () =>
      (wrapper.vm as unknown as { $: { setupState: { traceListOpen: boolean } } }).$.setupState
        .traceListOpen;
    expect(tile.attributes("role")).toBeUndefined();
    expect(tile.attributes("tabindex")).toBeUndefined();
    expect(open.element.tagName).toBe("BUTTON");
    expect(open.attributes("type")).toBe("button");
    expect(open.element.contains(note.element)).toBe(false);
    const names = (open.attributes("aria-labelledby") ?? "")
      .split(" ")
      .map((id) => wrapper.find(`#${id}`).text());
    expect(names.join(" ")).toContain(
      wrapper
        .find("[data-test='llm-insights-kpi-cost'] [data-test='llm-insights-kpi-value']")
        .text(),
    );

    await note.trigger("click");
    expect(mockRouterPush).toHaveBeenCalledTimes(1);
    expect(listOpen()).toBe(false);
    await open.trigger("click");
    expect(listOpen()).toBe(true);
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
    expect(text).not.toContain("—");
    expect(text).not.toContain("≥");
    expect(text).toContain("0.05");
  });

  it("under a filter, still reads '—' when nothing was priced", async () => {
    mockRouteQuery.q = "feature_name = 'reply-draft'";
    const text = await costTileText(0, 463_000, 1_500_000);
    expect(text).toBe("—");
  });

  // No usage in scope: a price would not change the number, so no pricing note.
  it("under a filter that matches no tokens, reads '—' without a pricing note", async () => {
    mockRouteQuery.q = "tenant_id = 'nope'";
    const wrapper = await mountCostTile(0, 0, 1_300_000);
    expect(
      wrapper
        .find("[data-test='llm-insights-kpi-cost'] [data-test='llm-insights-kpi-value']")
        .text(),
    ).toBe("—");
    expect(wrapper.find("[data-test='llm-insights-cost-unpriced']").exists()).toBe(false);
    expect(wrapper.find("[data-test='llm-insights-cost-add-pricing']").exists()).toBe(false);
  });

  // A pending or failed health check cannot rule out unpriced tokens.
  it("reads '—' with no pricing note, not $0.00, while the health check has no answer", async () => {
    mockKpi.value = { ...mockKpi.value, costStatusTracked: true };
    const wrapper = await mountCostTile(0, 1000, 0, false);
    expect(
      wrapper
        .find("[data-test='llm-insights-kpi-cost'] [data-test='llm-insights-kpi-value']")
        .text(),
    ).toBe("—");
    expect(wrapper.find("[data-test='llm-insights-cost-add-pricing']").exists()).toBe(false);
  });

  it("reads $0.00 as free once the health check finds nothing unpriced", async () => {
    mockKpi.value = { ...mockKpi.value, costStatusTracked: true };
    const text = await costTileText(0, 1000, 0);
    expect(text).toContain("0.00");
  });

  it("reads a recorded cost as a lower bound while the health check has no answer", async () => {
    const wrapper = await mountCostTile(1.5, 1000, 0, false);
    const text = wrapper
      .find("[data-test='llm-insights-kpi-cost'] [data-test='llm-insights-kpi-value']")
      .text();
    expect(text).toContain("≥");
    expect(text).toContain("1.50");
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
    const wrapper = mountDashboard();
    // Exposed by the component for tests; the cast names only the method used here.
    const vm = wrapper.vm as unknown as { refresh: (...args: unknown[]) => Promise<void> };
    await vm.refresh(undefined, undefined, false);
    await flushPromises();
    expect(
      wrapper
        .find("[data-test='llm-insights-kpi-cost'] [data-test='llm-insights-kpi-value']")
        .text(),
    ).toBe("—");
    // The tooltip names the listed models as the top ones of all 25.
    const tooltip = wrapper
      .find("[data-test='llm-insights-cost-unpriced']")
      .findComponent({ name: "OTooltip" })
      .props("content");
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

  it("shows the notice, not the failure of the selection before it", async () => {
    mockGetStreams.mockResolvedValue({ list: [bigStream(300 * 1024)] });
    mockError.value = "query failed";
    const wrapper = mountDashboard({ streamName: "big" });
    await flushPromises();
    await (wrapper.vm as any).refresh(START, END, false);
    await flushPromises();

    expect(wrapper.find('[data-test="llm-insights-empty-error"]').exists()).toBe(false);
    expect(wrapper.findAll('[data-test="llm-insights-not-run"]').length).toBeGreaterThan(0);
  });

  it("keeps the large-stream hold active until applySearch finishes resolving trace IDs", async () => {
    mockGetStreams.mockResolvedValue({ list: [bigStream(300 * 1024)] });
    const wrapper = mountDashboard({ streamName: "big" });
    await flushPromises();
    await (wrapper.vm as any).refresh(START, END, false);
    await flushPromises();

    const held = Promise.withResolvers<unknown[]>();
    mockPanelQuery.mockImplementation(async (sql: string) =>
      sql.includes("SELECT DISTINCT trace_id") ? held.promise : [],
    );
    const state = (wrapper.vm as any).$.setupState;
    await state.applySearch("user_id = 'u1'");
    await flushPromises();

    // Panels must stay unmounted behind the large-stream hold until DISTINCT resolves.
    expect(wrapper.find('[data-test="llm-insights-large-stream-notice"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="llm-schema-panel"]').exists()).toBe(false);
    expect(panelMounts).toEqual([]);

    held.resolve([{ trace_id: "t1" }]);
    await flushPromises();

    expect(wrapper.find('[data-test="llm-insights-large-stream-notice"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="llm-schema-panel"]').exists()).toBe(true);
    expect(state.committed.scope).toBe("trace_id IN ('t1')");
  });

  it("keeps the large-stream hold active when switching to a smaller stream while q is still resolving", async () => {
    mockGetStreams.mockResolvedValue({
      list: [bigStream(300 * 1024), { name: "small", stats: { storage_size: 100 } }],
    });
    const wrapper = mountDashboard({ streamName: "big" });
    await flushPromises();
    await (wrapper.vm as any).refresh(START, END, false);
    await flushPromises();

    const held = Promise.withResolvers<unknown[]>();
    mockPanelQuery.mockImplementation(async (sql: string) =>
      sql.includes("SELECT DISTINCT trace_id") ? held.promise : [],
    );
    const state = (wrapper.vm as any).$.setupState;
    await state.applySearch("user_id = 'u1'");
    await flushPromises();

    // Switching activeStream to a small stream while big's lookup is still pending must keep hold on big.
    (wrapper.vm as any).activeStream = "small";
    await flushPromises();
    expect(wrapper.find('[data-test="llm-insights-large-stream-notice"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="llm-schema-panel"]').exists()).toBe(false);
  });

  it("runs the page and remembers the choice after Run anyway", async () => {
    mockGetStreams.mockResolvedValue({ list: [bigStream(300 * 1024)] });
    const wrapper = mountDashboard({ streamName: "big" });
    await flushPromises();
    await (wrapper.vm as any).refresh(START, END, false);
    await flushPromises();

    await wrapper.find('[data-test="llm-insights-large-stream-run"]').trigger("click");
    await flushPromises();

    expect(mockFetchAll).toHaveBeenCalledWith(
      "big",
      START,
      END,
      null,
      "",
      false,
      expect.anything(),
    );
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

describe("LLMInsightsDashboard — failed load", () => {
  it("offers Retry as an action card, as Logs' failed states do", async () => {
    const wrapper = mountDashboard();
    await flushPromises();
    await (
      wrapper.vm as unknown as {
        refresh: (from: number, to: number, force: boolean) => Promise<void>;
      }
    ).refresh(1_700_000_000_000_000, 1_700_001_000_000_000, false);
    await flushPromises();
    mockError.value = "boom";
    await flushPromises();

    const retry = wrapper.find(
      '[data-test="llm-insights-empty-error"] [data-test="o2-empty-state-action-retry"]',
    );
    expect(retry.exists()).toBe(true);
    expect(retry.classes()).not.toContain("o-button");
    // A failed load leaves nothing cached for its view, so Retry reads again.
    clearInsightsCaches();
    mockFetchAll.mockClear();
    await retry.trigger("click");
    await flushPromises();
    expect(mockFetchAll).toHaveBeenCalled();
  });

  it("shows Retry on an initial non-schema error while keeping the empty state for missing gen_ai fields", async () => {
    const wrapper = mountDashboard();
    await flushPromises();
    await (
      wrapper.vm as unknown as {
        refresh: (from: number, to: number, force: boolean) => Promise<void>;
      }
    ).refresh(1_700_000_000_000_000, 1_700_001_000_000_000, false);
    await flushPromises();

    mockError.value = "Incomplete stream search";
    await flushPromises();

    expect(wrapper.find('[data-test="llm-insights-empty-error"]').exists()).toBe(true);
    expect(
      wrapper
        .find('[data-test="llm-insights-empty-error"] [data-test="o2-empty-state-action-retry"]')
        .exists(),
    ).toBe(true);
    expect(wrapper.find('[data-test="llm-insights-empty"]').exists()).toBe(false);

    mockError.value = "Schema error: No field named gen_ai_operation_name";
    await flushPromises();

    expect(wrapper.find('[data-test="llm-insights-empty-error"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="llm-insights-empty"]').exists()).toBe(true);
  });
});
