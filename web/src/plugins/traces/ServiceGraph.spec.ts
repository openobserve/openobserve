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

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mount, VueWrapper, flushPromises } from "@vue/test-utils";
import { defineComponent, h, KeepAlive, nextTick, reactive, ref, watch } from "vue";
import * as echarts from "echarts";
import { createMemoryHistory, createRouter, type Router } from "vue-router";
import ServiceGraph from "./ServiceGraph.vue";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import i18n from "@/locales";
import {
  findSeriesNode,
  restoreFocusLabels,
  showFocusLabels,
} from "@/utils/traces/serviceGraphSelection";

// Labels measure alike in every run, so overlap hiding picks the same winners.
(echarts as any).setPlatformAPI({
  measureText: (text: string) => ({ width: text === "国" ? 12 : String(text ?? "").length * 7 }),
});

// Stub for the in-house ODialog that mirrors its public surface
// (v-model:open + click:primary/secondary emits). Renders default slot when
// open so we can assert dialog body content without exercising reka-ui.
const ODialogStub = defineComponent({
  name: "ODialog",
  inheritAttrs: false,
  props: {
    open: { type: Boolean, default: false },
    title: String,
    subTitle: String,
    size: String,
    persistent: Boolean,
    showClose: { type: Boolean, default: true },
    width: [String, Number],
    primaryButtonLabel: String,
    secondaryButtonLabel: String,
    neutralButtonLabel: String,
    primaryButtonVariant: String,
    secondaryButtonVariant: String,
    neutralButtonVariant: String,
    primaryButtonDisabled: Boolean,
    secondaryButtonDisabled: Boolean,
    neutralButtonDisabled: Boolean,
    primaryButtonLoading: Boolean,
    secondaryButtonLoading: Boolean,
    neutralButtonLoading: Boolean,
  },
  emits: ["update:open", "click:primary", "click:secondary", "click:neutral"],
  setup(props, { slots }) {
    return () =>
      props.open
        ? h("div", { "data-test": "o-dialog-stub", "data-title": props.title }, slots.default?.())
        : null;
  },
});

// Create a persistent mock for router push
const mockRouterPush = vi.fn();
const mockRouterReplace = vi.fn();
const mockRoute = reactive({ query: {} as Record<string, string> });

// Shared reactive searchObj so Vue watchers inside the component fire when
// tests mutate datetime or meta fields directly.
const mockSearchObj = reactive({
  meta: {
    serviceGraphVisualizationType: "tree",
    serviceGraphLayoutType: "horizontal",
  },
  data: {
    datetime: {
      startTime: Date.now() - 3600000,
      endTime: Date.now(),
      relativeTimePeriod: "15m",
      type: "relative",
    },
    stream: {
      selectedStream: { label: "", value: "" },
    },
  },
});

const iconListeners = vi.hoisted(() => new Set<() => void>());
// SVG URL -> the bitmap URL a test says has landed.
const landedRasters = vi.hoisted(() => new Map<string, string>());
vi.mock("@/utils/traces/serviceIconRaster", () => ({
  rasterIconUrl: (url: string) => landedRasters.get(url) ?? url,
  onIconsRasterized: (listener: () => void) => {
    iconListeners.add(listener);
    return () => iconListeners.delete(listener);
  },
}));

// The real focus pass, observable from tests.
vi.mock("@/utils/traces/serviceGraphSelection", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/utils/traces/serviceGraphSelection")>();
  return {
    ...actual,
    restoreFocusLabels: vi.fn(actual.restoreFocusLabels),
    showFocusLabels: vi.fn(actual.showFocusLabels),
  };
});

// Mock dependencies
vi.mock("@/services/service_graph", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      getCurrentTopology: vi.fn(),
    },
  });
});

vi.mock("@/composables/useStreams", () => ({
  default: () => ({
    getStreams: vi.fn().mockResolvedValue({
      list: [{ name: "default" }, { name: "stream1" }, { name: "stream2" }],
    }),
  }),
}));

vi.mock("@/composables/useTraces", () => ({
  default: () => ({ searchObj: mockSearchObj }),
}));

// Tests that need Back and Forward install a real router here; the rest use the mocks.
const realRouter = vi.hoisted(() => ({ current: null as Router | null }));
vi.mock("vue-router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("vue-router")>();
  return {
    ...actual,
    useRoute: () => (realRouter.current ? actual.useRoute() : mockRoute),
    useRouter: () =>
      realRouter.current ?? {
        // A real router always settles, whatever a test's implementation returns.
        push: (...args: unknown[]) => Promise.resolve(mockRouterPush(...args)),
        replace: (...args: unknown[]) => Promise.resolve(mockRouterReplace(...args)),
      },
  };
});

// fetchDatabaseEdges (called inside loadServiceGraph) hits streamService.schema
// and searchService.search. Mock them so the call completes quickly without real
// HTTP requests that never resolve in the test environment.
vi.mock("@/services/stream", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      schema: vi.fn().mockRejectedValue(new Error("No MSW handler for schema")),
    },
  });
});

vi.mock("@/services/search", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      search: vi.fn().mockResolvedValue({ data: { hits: [] } }),
    },
  });
});

// Mock @/utils/date so getEffectiveTimeRange returns deterministic values.
// Must be declared before the component import so Vitest hoisting applies.
const mockStartTime = 1000000;
const mockEndTime = 2000000;

// Smart default: absolute type passes through actual dt values; relative returns mocked constants.
const mockGetEffectiveTimeRange = vi.fn((dt: any) => {
  if (dt?.type !== "relative") {
    return { startTime: dt?.startTime ?? mockStartTime, endTime: dt?.endTime ?? mockEndTime };
  }
  return { startTime: mockStartTime, endTime: mockEndTime };
});

vi.mock("@/utils/date", () => ({
  getEffectiveTimeRange: (...args: any[]) => mockGetEffectiveTimeRange(...args),
}));

import serviceGraphService from "@/services/service_graph";
import searchService from "@/services/search";
import streamService from "@/services/stream";

// Mock store
const createMockStore = (overrides = {}) => ({
  state: {
    theme: "dark",
    selectedOrganization: {
      identifier: "test-org",
    },
    ...overrides,
  },
  dispatch: vi.fn(),
  commit: vi.fn(),
});

describe("ServiceGraph.vue - Cache Invalidation & Data Refresh", () => {
  let wrapper: VueWrapper<any>;
  let mockStore: any;

  const mockApiResponse = {
    data: {
      nodes: [
        {
          id: "service-a",
          label: "service-a",
          requests: 1000,
          errors: 10,
          error_rate: 1.0,
          is_virtual: false,
        },
        {
          id: "service-b",
          label: "service-b",
          requests: 2000,
          errors: 20,
          error_rate: 1.0,
          is_virtual: false,
        },
      ],
      edges: [
        {
          from: "service-a",
          to: "service-b",
          total_requests: 1000,
          failed_requests: 10,
          error_rate: 1.0,
          p50_latency_ns: 50000000,
          p95_latency_ns: 100000000,
          p99_latency_ns: 150000000,
        },
      ],
      availableStreams: ["default", "stream1", "stream2"],
    },
  };

  const createWrapper = (
    storeOverrides = {},
    props = {},
    { component = ServiceGraph as any, plugins = [] as any[] } = {},
  ) => {
    mockStore = createMockStore(storeOverrides);

    return mount(component, {
      props,
      global: {
        plugins: [i18n, ...plugins],
        mocks: {
          $store: mockStore,
        },
        provide: {
          store: mockStore,
        },
        stubs: {
          AppTabs: true,
          ChartRenderer: true,
          ServiceGraphSidePanel: true,
          ODialog: ODialogStub,
          ServiceGraphNoDataState: {
            template: '<div data-test="service-graph-no-data-state" />',
          },
        },
      },
    });
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockRouterPush.mockReset();
    mockRouterReplace.mockReset();
    mockRoute.query = {};
    // Clear persisted stream filter so localStorage does not bleed between tests.
    // Without this, a previous test that wrote "stream2" to localStorage causes
    // the next component instance to initialise streamFilter = "stream2", which
    // makes the watch guard (newStream !== streamFilter.value) skip the update.
    localStorage.removeItem("serviceGraph_streamFilter");
    // Reset shared reactive searchObj to baseline before every test so watcher
    // state does not bleed between tests.
    mockSearchObj.meta.serviceGraphVisualizationType = "tree";
    mockSearchObj.meta.serviceGraphLayoutType = "horizontal";
    mockSearchObj.data.datetime.startTime = Date.now() - 3600000;
    mockSearchObj.data.datetime.endTime = Date.now();
    mockSearchObj.data.datetime.relativeTimePeriod = "15m";
    mockSearchObj.data.datetime.type = "relative";
    mockSearchObj.data.stream.selectedStream.value = "";
    vi.mocked(serviceGraphService.getCurrentTopology).mockResolvedValue(mockApiResponse);
    // Topology now comes from the raw traces query (searchService.search), with
    // getCurrentTopology supplying only edge latency metrics. Default the traces
    // service-edge query to the same service-a→service-b topology the tests
    // expect, so graphData is populated through the new two-call path.
    vi.mocked(streamService.schema).mockResolvedValue({
      data: { schema: [] },
    } as any);
    vi.mocked(searchService.search).mockResolvedValue({
      data: {
        hits: [
          {
            client: null,
            server: "service-a",
            total_requests: 1000,
            errors: 10,
          },
          {
            client: "service-a",
            server: "service-b",
            total_requests: 1000,
            errors: 10,
          },
        ],
      },
    } as any);
    // Reset to smart-default implementation for each test.
    mockGetEffectiveTimeRange.mockImplementation((dt: any) => {
      if (dt?.type !== "relative") {
        return { startTime: dt?.startTime ?? mockStartTime, endTime: dt?.endTime ?? mockEndTime };
      }
      return { startTime: mockStartTime, endTime: mockEndTime };
    });
  });

  afterEach(() => {
    if (wrapper) {
      wrapper.unmount();
    }
  });

  describe("Initialization", () => {
    it("should load service graph data on mount", async () => {
      wrapper = createWrapper();
      await flushPromises();

      expect(serviceGraphService.getCurrentTopology).toHaveBeenCalledWith(
        "test-org",
        expect.objectContaining({
          startTime: expect.any(Number),
          endTime: expect.any(Number),
        }),
      );
    });

    it("shows the loading state, not the no-data state, before the first load settles", async () => {
      wrapper = createWrapper();
      await nextTick();

      expect(wrapper.find('[data-test="service-graph-loading"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="service-graph-no-data-state"]').exists()).toBe(false);
    });

    it("shows no entity count until the first load settles", async () => {
      vi.mocked(serviceGraphService.getCurrentTopology).mockResolvedValue({
        data: { nodes: [], edges: [] },
      } as any);
      wrapper = createWrapper();
      await nextTick();
      const count = () => wrapper.find('[data-test="service-graph-entity-count"]').text();

      expect(count()).not.toMatch(/\d/);

      await flushPromises();
      expect(count()).toMatch(/^0/);
    });

    it("shows the no-data state once the first load settles empty, after loading once", async () => {
      vi.mocked(serviceGraphService.getCurrentTopology).mockResolvedValue({
        data: { nodes: [], edges: [] },
      } as any);
      wrapper = createWrapper();
      await flushPromises();

      expect(serviceGraphService.getCurrentTopology).toHaveBeenCalledTimes(1);
      expect(wrapper.find('[data-test="service-graph-loading"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="service-graph-no-data-state"]').exists()).toBe(true);
    });

    it("shows the error, not the loading state, when the first load fails", async () => {
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
      vi.mocked(serviceGraphService.getCurrentTopology).mockRejectedValue(new Error("API Error"));
      try {
        wrapper = createWrapper();
        await flushPromises();

        expect(wrapper.vm.lastRunAt).toBeNull();
        expect(wrapper.find('[data-test="service-graph-loading"]').exists()).toBe(false);
        expect(wrapper.text()).toContain("API Error");
      } finally {
        consoleError.mockRestore();
      }
    });

    it("keeps the last successful run time when a reload fails", async () => {
      vi.mocked(serviceGraphService.getCurrentTopology).mockResolvedValue({
        data: { nodes: [], edges: [] },
      } as any);
      wrapper = createWrapper();
      await flushPromises();
      const lastGood = wrapper.vm.lastRunAt;
      expect(lastGood).toEqual(expect.any(Number));

      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
      vi.mocked(serviceGraphService.getCurrentTopology).mockRejectedValue(new Error("API Error"));
      const now = vi.spyOn(Date, "now").mockReturnValue(lastGood + 60_000);
      try {
        await wrapper.vm.loadServiceGraph();
        await flushPromises();

        expect(wrapper.vm.error).toBeTruthy();
        expect(wrapper.vm.lastRunAt).toBe(lastGood);
      } finally {
        now.mockRestore();
        consoleError.mockRestore();
      }
    });
  });

  describe("Toolbar Layout", () => {
    it("should render stream-selector and search-input in the top toolbar row (outside graph container)", async () => {
      wrapper = createWrapper();
      await flushPromises();

      const streamSelector = wrapper.find('[data-test="service-graph-stream-selector"]');
      const searchInput = wrapper.find('[data-test="service-graph-search-input"]');
      const graphContainer = wrapper.find('[data-test="service-graph-container"]');

      expect(streamSelector.exists()).toBe(true);
      expect(searchInput.exists()).toBe(true);
      expect(graphContainer.exists()).toBe(true);

      // Stream selector and search input must NOT be descendants of the graph container
      const streamSelectorInsideContainer = graphContainer.find(
        '[data-test="service-graph-stream-selector"]',
      );
      const searchInputInsideContainer = graphContainer.find(
        '[data-test="service-graph-search-input"]',
      );

      expect(streamSelectorInsideContainer.exists()).toBe(false);
      expect(searchInputInsideContainer.exists()).toBe(false);
    });

    it("explains the dashed ring on inferred dependency nodes in the legend", async () => {
      wrapper = createWrapper();
      await flushPromises();

      const row = wrapper.find('[data-test="sg-legend-inferred-dependency"]');
      expect(row.exists()).toBe(true);
      expect(row.text()).toBe("Dashed ring: inferred dependency");
      expect(row.find("span").classes()).toContain("border-dashed");
    });
  });

  describe("Cache Invalidation on Stream Filter Change", () => {
    // onStreamFilterChange now only emits "request:stream-change" to the parent.
    // The parent is responsible for updating the global stream, which then flows
    // back via the watch on searchObj.data.stream.selectedStream.value.

    it("should emit request:stream-change with the selected stream value", async () => {
      wrapper = createWrapper();
      await flushPromises();

      wrapper.vm.onStreamFilterChange("stream1");

      expect(wrapper.emitted("request:stream-change")).toBeTruthy();
      expect(wrapper.emitted("request:stream-change")![0]).toEqual(["stream1"]);
    });

    it("should NOT update streamFilter immediately when a new stream is selected", async () => {
      wrapper = createWrapper();
      await flushPromises();

      const initialStreamFilter = wrapper.vm.selectedStreamFilter;

      wrapper.vm.onStreamFilterChange("stream1");
      await flushPromises();

      // streamFilter stays unchanged — the parent must confirm the change first
      expect(wrapper.vm.selectedStreamFilter).toBe(initialStreamFilter);
    });

    it("should NOT call loadServiceGraph when onStreamFilterChange is invoked", async () => {
      wrapper = createWrapper();
      await flushPromises();

      vi.mocked(serviceGraphService.getCurrentTopology).mockClear();

      wrapper.vm.onStreamFilterChange("stream1");
      await flushPromises();

      expect(serviceGraphService.getCurrentTopology).not.toHaveBeenCalled();
    });

    it("should NOT write to localStorage when onStreamFilterChange is invoked", async () => {
      const setItemSpy = vi.spyOn(Storage.prototype, "setItem");
      wrapper = createWrapper();
      await flushPromises();

      setItemSpy.mockClear();

      wrapper.vm.onStreamFilterChange("stream1");
      await flushPromises();

      expect(setItemSpy).not.toHaveBeenCalledWith("serviceGraph_streamFilter", "stream1");

      setItemSpy.mockRestore();
    });

    it("should emit request:stream-change even when 'all' is selected", async () => {
      wrapper = createWrapper();
      await flushPromises();

      wrapper.vm.onStreamFilterChange("all");

      expect(wrapper.emitted("request:stream-change")).toBeTruthy();
      expect(wrapper.emitted("request:stream-change")![0]).toEqual(["all"]);
    });
  });

  describe("Parent-driven streamFilter prop (Agent Graph page)", () => {
    afterEach(() => {
      if (wrapper) wrapper.unmount();
    });

    it("reloads the graph when the streamFilter prop changes", async () => {
      vi.mocked(serviceGraphService.getCurrentTopology).mockResolvedValue({
        data: { nodes: [], edges: [] },
      } as any);
      wrapper = createWrapper({}, { streamFilter: "stream-a" });
      await flushPromises();
      vi.mocked(serviceGraphService.getCurrentTopology).mockClear();

      // Parent selects a different agent → its source_stream flows in as the prop.
      await wrapper.setProps({ streamFilter: "stream-b" });
      await flushPromises();

      // Regression: previously the prop watcher only synced the ref and never
      // refetched, so the graph never refreshed on agent change.
      expect(serviceGraphService.getCurrentTopology).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ streamName: "stream-b" }),
      );
    });

    it("does not reload when the streamFilter prop is unchanged", async () => {
      vi.mocked(serviceGraphService.getCurrentTopology).mockResolvedValue({
        data: { nodes: [], edges: [] },
      } as any);
      wrapper = createWrapper({}, { streamFilter: "stream-a" });
      await flushPromises();
      vi.mocked(serviceGraphService.getCurrentTopology).mockClear();

      await wrapper.setProps({ streamFilter: "stream-a" });
      await flushPromises();

      expect(serviceGraphService.getCurrentTopology).not.toHaveBeenCalled();
    });

    // Both graph pages read /topology/current (the rollup metrics), never raw traces.
    it("reads the persisted /current topology on the Agent Graph page (agentHighlight)", async () => {
      wrapper = createWrapper({}, { streamFilter: "fw_crewai", agentHighlight: true });
      await flushPromises();

      expect(serviceGraphService.getCurrentTopology).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ streamName: "fw_crewai" }),
      );
    });
  });

  describe("Global Stream Watch — bidirectional stream sync", () => {
    beforeEach(() => {
      // Ensure selectedStream starts empty so watcher fires when we set a value
      mockSearchObj.data.stream.selectedStream.value = "";
    });

    afterEach(() => {
      mockSearchObj.data.stream.selectedStream.value = "";
    });

    it("should update streamFilter when global selectedStream changes", async () => {
      wrapper = createWrapper();
      await flushPromises();

      // Confirm initial state
      const initialStreamFilter = wrapper.vm.selectedStreamFilter;

      // Simulate Traces/Spans tab changing the global stream
      mockSearchObj.data.stream.selectedStream.value = "stream2";
      await flushPromises();

      expect(wrapper.vm.selectedStreamFilter).toBe("stream2");
      expect(wrapper.vm.selectedStreamFilter).not.toBe(initialStreamFilter);
    });

    it("should call loadServiceGraph when global selectedStream changes", async () => {
      wrapper = createWrapper();
      await flushPromises();

      vi.mocked(serviceGraphService.getCurrentTopology).mockClear();

      mockSearchObj.data.stream.selectedStream.value = "stream2";
      await flushPromises();

      expect(serviceGraphService.getCurrentTopology).toHaveBeenCalledTimes(1);
    });

    it("should persist the new stream to localStorage when global selectedStream changes", async () => {
      const setItemSpy = vi.spyOn(Storage.prototype, "setItem");
      wrapper = createWrapper();
      await flushPromises();

      setItemSpy.mockClear();

      mockSearchObj.data.stream.selectedStream.value = "stream2";
      await flushPromises();

      expect(setItemSpy).toHaveBeenCalledWith("serviceGraph_streamFilter", "stream2");

      setItemSpy.mockRestore();
    });

    it("should NOT reload when global selectedStream changes to the same value as current streamFilter", async () => {
      wrapper = createWrapper();
      await flushPromises();

      // Set streamFilter to "stream1" first via the global watch
      mockSearchObj.data.stream.selectedStream.value = "stream1";
      await flushPromises();

      vi.mocked(serviceGraphService.getCurrentTopology).mockClear();

      // Setting the same value again — the watch guard (newStream !== streamFilter.value) prevents a reload
      mockSearchObj.data.stream.selectedStream.value = "stream1";
      await flushPromises();

      expect(serviceGraphService.getCurrentTopology).not.toHaveBeenCalled();
    });

    it("should NOT react when global selectedStream changes to an empty string", async () => {
      wrapper = createWrapper();
      await flushPromises();

      vi.mocked(serviceGraphService.getCurrentTopology).mockClear();

      // Empty string is falsy — the watch guard skips the update
      mockSearchObj.data.stream.selectedStream.value = "";
      await flushPromises();

      expect(serviceGraphService.getCurrentTopology).not.toHaveBeenCalled();
    });

    it("should call loadServiceGraph with the new stream name after global stream sync", async () => {
      wrapper = createWrapper();
      await flushPromises();

      vi.mocked(serviceGraphService.getCurrentTopology).mockClear();

      mockSearchObj.data.stream.selectedStream.value = "stream2";
      await flushPromises();

      expect(serviceGraphService.getCurrentTopology).toHaveBeenCalledWith(
        "test-org",
        expect.objectContaining({
          streamName: "stream2",
        }),
      );
    });
  });

  describe("Cache Invalidation on Refresh Button Click", () => {
    it("should invalidate cache when refresh button is clicked", async () => {
      wrapper = createWrapper();
      await flushPromises();

      const initialChartKey = wrapper.vm.chartKey;

      // Click refresh button
      await wrapper.vm.loadServiceGraph();
      await flushPromises();

      // Verify chartKey was incremented (which invalidates any cached data)
      // This forces chart to regenerate with fresh data
      expect(wrapper.vm.chartKey).toBeGreaterThan(initialChartKey);
    });

    it("should increment chartKey when refresh button is clicked", async () => {
      wrapper = createWrapper();
      await flushPromises();

      const initialChartKey = wrapper.vm.chartKey;

      // Click refresh button
      await wrapper.vm.loadServiceGraph();
      await flushPromises();

      // Verify chartKey was incremented
      expect(wrapper.vm.chartKey).toBe(initialChartKey + 1);
    });

    it("does a full-replace render for graph view (so the tree→graph series swap takes)", async () => {
      // Tree uses a `type:"tree"` series and Graph uses `type:"graph"`. ECharts
      // can't swap series types via a merge, so graph must render notMerge:true
      // or Graph View stays blank after a tree→graph switch. (chartKey is NOT
      // bumped — that would replay the tree animation; the swap comes from the
      // full replace instead.)
      mockSearchObj.meta.serviceGraphVisualizationType = "graph";
      wrapper = createWrapper();
      await flushPromises();

      // Freshly-mounted in graph mode → the render is a full replace.
      expect(wrapper.vm.chartData.notMerge).toBe(true);
    });

    it("invalidates the cached chart options when the viz type changes", async () => {
      // The viz-type watcher must clear lastChartOptions so the next render
      // recomputes with the correct series type instead of reusing a stale
      // (wrong-type) cached option set.
      wrapper = createWrapper();
      await flushPromises();

      const keyBefore = wrapper.vm.chartKey;
      mockSearchObj.meta.serviceGraphVisualizationType = "graph";
      await flushPromises();

      // chartKey stays put (no ChartRenderer recreation → no tree animation replay).
      expect(wrapper.vm.chartKey).toBe(keyBefore);
    });

    it("should call API to get fresh data", async () => {
      wrapper = createWrapper();
      await flushPromises();

      vi.mocked(serviceGraphService.getCurrentTopology).mockClear();

      // Click refresh button
      await wrapper.vm.loadServiceGraph();
      await flushPromises();

      // Verify API was called
      expect(serviceGraphService.getCurrentTopology).toHaveBeenCalledTimes(1);
    });

    it("should update graphData with fresh data from API", async () => {
      wrapper = createWrapper();
      await flushPromises();

      // Topology comes from getCurrentTopology now; return a single service-d node.
      vi.mocked(serviceGraphService.getCurrentTopology).mockResolvedValue({
        data: {
          nodes: [
            {
              id: "service-d",
              label: "service-d",
              requests: 4000,
              errors: 40,
              error_rate: 1.0,
            },
          ],
          edges: [],
        },
      } as any);

      // Click refresh button
      await wrapper.vm.loadServiceGraph();
      await flushPromises();

      // Verify graphData was updated with new data
      expect(wrapper.vm.graphData.nodes).toHaveLength(1);
      expect(wrapper.vm.graphData.nodes[0].id).toBe("service-d");
    });

    it("should show loading state during refresh", async () => {
      wrapper = createWrapper();
      await flushPromises();

      let resolvePromise: any;
      vi.mocked(serviceGraphService.getCurrentTopology).mockImplementation(
        () =>
          new Promise((resolve) => {
            resolvePromise = () => resolve(mockApiResponse);
          }),
      );

      // Start refresh
      const loadPromise = wrapper.vm.loadServiceGraph();
      await nextTick();

      // Verify loading state is true
      expect(wrapper.vm.loading).toBe(true);

      // Resolve the API call
      resolvePromise();
      await loadPromise;
      await flushPromises();

      // Verify loading state is false
      expect(wrapper.vm.loading).toBe(false);
    });

    it("should handle API errors gracefully", async () => {
      wrapper = createWrapper();
      await flushPromises();

      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
      // Topology comes from getCurrentTopology; its rejection surfaces to the
      // try/catch and sets error state.
      vi.mocked(serviceGraphService.getCurrentTopology).mockRejectedValue(new Error("API Error"));

      await wrapper.vm.loadServiceGraph();
      await flushPromises();

      // Verify error state is set
      expect(wrapper.vm.error).toBeTruthy();
      expect(wrapper.vm.loading).toBe(false);

      consoleError.mockRestore();
    });
  });

  describe("Cache Invalidation on Time Range Change", () => {
    it("should invalidate cache when time range changes", async () => {
      wrapper = createWrapper();
      await flushPromises();

      const initialChartKey = wrapper.vm.chartKey;

      // Time range changes are driven by mutating the shared searchObj datetime.
      // The component watches searchObj.data.datetime (deep) and calls loadServiceGraph.
      wrapper.vm.searchObj.data.datetime.startTime = Date.now() - 7200000;
      wrapper.vm.searchObj.data.datetime.endTime = Date.now();
      wrapper.vm.searchObj.data.datetime.relativeTimePeriod = "30m";
      await flushPromises();

      // Verify chartKey was incremented (which invalidates any cached data)
      expect(wrapper.vm.chartKey).toBeGreaterThan(initialChartKey);
    });

    it("should increment chartKey when time range changes", async () => {
      wrapper = createWrapper();
      await flushPromises();

      const initialChartKey = wrapper.vm.chartKey;

      wrapper.vm.searchObj.data.datetime.startTime = Date.now() - 7200000;
      wrapper.vm.searchObj.data.datetime.endTime = Date.now();
      wrapper.vm.searchObj.data.datetime.relativeTimePeriod = "30m";
      await flushPromises();

      // chartKey increments once for the watcher-triggered loadServiceGraph
      expect(wrapper.vm.chartKey).toBe(initialChartKey + 1);
    });

    it("should call API with new time range parameters", async () => {
      wrapper = createWrapper();
      await flushPromises();

      vi.mocked(serviceGraphService.getCurrentTopology).mockClear();

      const newStartTime = Date.now() - 7200000;
      const newEndTime = Date.now();

      // Use type "absolute" so getEffectiveTimeRange passes through dt.startTime/dt.endTime.
      wrapper.vm.searchObj.data.datetime.type = "absolute";
      wrapper.vm.searchObj.data.datetime.startTime = newStartTime;
      wrapper.vm.searchObj.data.datetime.endTime = newEndTime;
      wrapper.vm.searchObj.data.datetime.relativeTimePeriod = "30m";
      await flushPromises();

      expect(serviceGraphService.getCurrentTopology).toHaveBeenCalledWith(
        "test-org",
        expect.objectContaining({
          startTime: newStartTime,
          endTime: newEndTime,
        }),
      );
    });

    it("should reflect new datetime values on searchObj after mutation", async () => {
      wrapper = createWrapper();
      await flushPromises();

      const newStartTime = Date.now() - 7200000;
      const newEndTime = Date.now();

      wrapper.vm.searchObj.data.datetime.startTime = newStartTime;
      wrapper.vm.searchObj.data.datetime.endTime = newEndTime;
      wrapper.vm.searchObj.data.datetime.relativeTimePeriod = "30m";
      await nextTick();

      expect(wrapper.vm.searchObj.data.datetime.startTime).toBe(newStartTime);
      expect(wrapper.vm.searchObj.data.datetime.endTime).toBe(newEndTime);
      expect(wrapper.vm.searchObj.data.datetime.relativeTimePeriod).toBe("30m");
    });

    it("should update graphData with data from new time range", async () => {
      wrapper = createWrapper();
      await flushPromises();

      // Topology now comes from getCurrentTopology — inject a single service-e node.
      vi.mocked(serviceGraphService.getCurrentTopology).mockResolvedValue({
        data: {
          nodes: [
            {
              id: "service-e",
              label: "service-e",
              requests: 5000,
              errors: 50,
              error_rate: 1.0,
            },
          ],
          edges: [],
        },
      } as any);

      wrapper.vm.searchObj.data.datetime.startTime = Date.now() - 7200000;
      wrapper.vm.searchObj.data.datetime.endTime = Date.now();
      wrapper.vm.searchObj.data.datetime.relativeTimePeriod = "30m";
      await flushPromises();

      expect(wrapper.vm.graphData.nodes).toHaveLength(1);
      expect(wrapper.vm.graphData.nodes[0].id).toBe("service-e");
    });
  });

  describe("Chart Re-rendering", () => {
    it("should trigger chart re-render when chartKey changes via global stream sync", async () => {
      mockSearchObj.data.stream.selectedStream.value = "";
      wrapper = createWrapper();
      await flushPromises();

      const initialChartKey = wrapper.vm.chartKey;

      // Stream change flows through the global watch — chartKey increments via loadServiceGraph
      mockSearchObj.data.stream.selectedStream.value = "stream1";
      await flushPromises();

      // Verify chartKey changed
      expect(wrapper.vm.chartKey).not.toBe(initialChartKey);

      mockSearchObj.data.stream.selectedStream.value = "";
    });

    it("should regenerate chartData computed property after chartKey is incremented", async () => {
      wrapper = createWrapper();
      await flushPromises();
      await nextTick();

      const initialKey = wrapper.vm.chartKey;

      // Increment chartKey directly — loadServiceGraph also does this on each call
      wrapper.vm.chartKey++;
      await nextTick();
      await flushPromises();

      // Verify chartKey changed (which forces chart to regenerate with fresh data)
      expect(wrapper.vm.chartKey).toBe(initialKey + 1);
      expect(wrapper.vm.chartData).toBeDefined();
    });
  });

  describe("Multiple Sequential Changes", () => {
    beforeEach(() => {
      mockSearchObj.data.stream.selectedStream.value = "";
    });

    afterEach(() => {
      mockSearchObj.data.stream.selectedStream.value = "";
    });

    it("should handle multiple global stream changes in sequence via watch", async () => {
      wrapper = createWrapper();
      await flushPromises();

      const initialChartKey = wrapper.vm.chartKey;

      // Three distinct stream values — each triggers the global watch
      mockSearchObj.data.stream.selectedStream.value = "stream1";
      await flushPromises();

      mockSearchObj.data.stream.selectedStream.value = "stream2";
      await flushPromises();

      mockSearchObj.data.stream.selectedStream.value = "default";
      await flushPromises();

      // chartKey increments once per loadServiceGraph call (once per stream change)
      expect(wrapper.vm.chartKey).toBe(initialChartKey + 3);
    });

    it("should handle global stream change followed by explicit refresh", async () => {
      wrapper = createWrapper();
      await flushPromises();

      const initialChartKey = wrapper.vm.chartKey;

      // Global stream change — increments chartKey once
      mockSearchObj.data.stream.selectedStream.value = "stream1";
      await flushPromises();

      // Explicit refresh — increments chartKey again
      await wrapper.vm.loadServiceGraph();
      await flushPromises();

      expect(wrapper.vm.chartKey).toBe(initialChartKey + 2);
    });

    it("should handle time range change followed by global stream change", async () => {
      wrapper = createWrapper();
      await flushPromises();

      vi.mocked(serviceGraphService.getCurrentTopology).mockClear();

      // Time range change triggers the deep watcher on searchObj.data.datetime
      wrapper.vm.searchObj.data.datetime.startTime = Date.now() - 7200000;
      wrapper.vm.searchObj.data.datetime.endTime = Date.now();
      wrapper.vm.searchObj.data.datetime.relativeTimePeriod = "30m";
      await flushPromises();

      // Then a global stream change via the selectedStream watch
      mockSearchObj.data.stream.selectedStream.value = "stream1";
      await flushPromises();

      // API called once for time range change, once for stream change
      expect(serviceGraphService.getCurrentTopology).toHaveBeenCalledTimes(2);
    });
  });

  describe("Edge Cases", () => {
    it("should handle empty API response", async () => {
      wrapper = createWrapper();

      // Empty topology now means getCurrentTopology returns empty nodes/edges.
      vi.mocked(serviceGraphService.getCurrentTopology).mockResolvedValue({
        data: { nodes: [], edges: [] },
      } as any);

      await wrapper.vm.loadServiceGraph();
      await flushPromises();

      expect(wrapper.vm.graphData.nodes).toHaveLength(0);
      expect(wrapper.vm.graphData.edges).toHaveLength(0);
    });

    it("should handle missing organization identifier", async () => {
      wrapper = createWrapper({
        selectedOrganization: {
          identifier: "",
        },
      });

      await wrapper.vm.loadServiceGraph();
      await flushPromises();

      // Verify error state is set
      expect(wrapper.vm.error).toBeTruthy();
    });

    it("should not produce edges with dangling node references", async () => {
      wrapper = createWrapper();

      // The loader filters edges to those whose endpoints exist as nodes, so an
      // edge can never point at a missing node. Provide both endpoints as nodes.
      vi.mocked(serviceGraphService.getCurrentTopology).mockResolvedValue({
        data: {
          nodes: [
            { id: "service-a", label: "service-a", requests: 100, errors: 0 },
            { id: "service-b", label: "service-b", requests: 100, errors: 0 },
          ],
          edges: [
            {
              from: "service-a",
              to: "service-b",
              total_requests: 100,
              failed_requests: 0,
              error_rate: 0,
              p50_latency_ns: 0,
              p95_latency_ns: 0,
              p99_latency_ns: 0,
            },
          ],
        },
      } as any);

      await wrapper.vm.loadServiceGraph();
      await flushPromises();

      const nodeIds = new Set(wrapper.vm.graphData.nodes.map((n: any) => n.id));
      // One edge, both endpoints materialised as nodes.
      expect(wrapper.vm.graphData.edges).toHaveLength(1);
      wrapper.vm.graphData.edges.forEach((e: any) => {
        expect(nodeIds.has(e.from)).toBe(true);
        expect(nodeIds.has(e.to)).toBe(true);
      });
    });

    it("should handle rapid consecutive refreshes", async () => {
      wrapper = createWrapper();
      await flushPromises();

      // Trigger multiple refreshes rapidly
      const promises = [
        wrapper.vm.loadServiceGraph(),
        wrapper.vm.loadServiceGraph(),
        wrapper.vm.loadServiceGraph(),
      ];

      await Promise.all(promises);
      await flushPromises();

      // Verify component is in a valid state
      expect(wrapper.vm.loading).toBe(false);
      expect(wrapper.vm.graphData).toBeTruthy();
    });
  });

  describe("Data Persistence", () => {
    it("should restore stream filter from localStorage on mount", () => {
      const getItemSpy = vi.spyOn(Storage.prototype, "getItem").mockReturnValue("stream1");

      wrapper = createWrapper();

      expect(wrapper.vm.selectedStreamFilter).toBe("stream1");

      getItemSpy.mockRestore();
    });
  });

  describe("Error filters", () => {
    const legend = (key: string) => wrapper.get(`[data-test="sg-legend-${key}"]`);
    const visibleIds = () => wrapper.vm.filteredGraphData.nodes.map((n: any) => n.id);

    it.each(["tree", "graph"])(
      "filters %s locally by error bands and restores the full chart",
      async (vizType) => {
        vi.mocked(serviceGraphService.getCurrentTopology).mockResolvedValueOnce({
          data: {
            nodes: [0, 0.5, 1, 5, 10, 11].map((rate, i) => ({
              id: `n${i}`,
              requests: 1000,
              errors: rate * 10,
              error_rate: i === 1 ? undefined : rate,
            })),
            edges: [
              { from: "n0", to: "n5" },
              { from: "n4", to: "n5" },
            ],
          },
        } as any);
        wrapper = createWrapper({}, { vizType });
        await flushPromises();
        const series = () => wrapper.vm.chartData.options.series[0];
        await legend("critical").trigger("click");
        expect(legend("critical").attributes("aria-pressed")).toBe("true");
        expect(visibleIds()).toEqual(["n5"]);
        expect(series().data.map((n: any) => n.id)).toEqual(["n5"]);
        expect(wrapper.vm.filteredGraphData.edges).toHaveLength(0);
        await legend("warning").trigger("click");
        expect(visibleIds()).toEqual(["n4", "n5"]);
        expect(wrapper.vm.filteredGraphData.edges).toMatchObject([{ from: "n4", to: "n5" }]);
        await legend("degraded").trigger("click");
        expect(visibleIds()).toEqual(["n2", "n3", "n4", "n5"]);
        await legend("clear").trigger("click");
        await legend("errors-only").trigger("click");
        expect(visibleIds()).toEqual(["n1", "n2", "n3", "n4", "n5"]);
        await legend("healthy").trigger("click");
        expect(visibleIds()).toEqual(["n1"]);
        await legend("clear").trigger("click");
        expect(visibleIds()).toHaveLength(6);
        if (vizType === "graph") expect(series().data).toHaveLength(6);
        expect(serviceGraphService.getCurrentTopology).toHaveBeenCalledTimes(1);
      },
    );

    it("clears the old ECharts tree in place when filters remove or restore branches", async () => {
      wrapper = createWrapper();
      await flushPromises();
      const element = () => wrapper.get('[data-test="service-graph-chart"]').element;
      const original = element();
      const keyBefore = wrapper.vm.chartKey;
      const chart = { clear: vi.fn() };
      wrapper.vm.chartRendererRef = { chart };
      await legend("critical").trigger("click");
      expect(chart.clear).toHaveBeenCalledTimes(1);
      // The template ref rebinds to the stub on re-render.
      wrapper.vm.chartRendererRef = { chart };
      await legend("clear").trigger("click");
      expect(chart.clear).toHaveBeenCalledTimes(2);
      expect(wrapper.vm.chartKey).toBe(keyBefore);
      expect(element()).toBe(original);
    });

    it.each(["tree", "graph"])(
      "keeps the chosen %s layout mode while filtering",
      async (vizType) => {
        vi.mocked(serviceGraphService.getCurrentTopology).mockResolvedValueOnce({
          data: {
            nodes: [
              { id: "caller", error_rate: 20 },
              { id: "db1", service_type: "database", error_rate: 20 },
              { id: "db2", service_type: "database", error_rate: 20 },
              { id: "ok" },
            ],
            edges: [
              { from: "caller", to: "db1" },
              { from: "caller", to: "db2" },
              { from: "caller", to: "ok" },
            ],
          },
        } as any);
        wrapper = createWrapper({}, { vizType });
        await flushPromises();
        wrapper.vm.setCollapseMode("collapsed");
        await legend("critical").trigger("click");
        expect(wrapper.vm.collapseMode).toBe("collapsed");
        expect(visibleIds()).toEqual(["caller", "__group_database__caller"]);
      },
    );

    it("filters without remounting or rebuilding the chart instance", async () => {
      wrapper = createWrapper({}, { vizType: "graph" });
      await flushPromises();
      const keyBefore = wrapper.vm.chartKey;
      const dataBefore = wrapper.vm.chartData;
      await legend("critical").trigger("click");
      wrapper.vm.setSearchFilter("service");
      await legend("clear").trigger("click");
      expect(wrapper.vm.chartKey).toBe(keyBefore);
      expect(wrapper.vm.chartData).not.toBe(dataBefore);
    });

    it("clears every filter with a single filter pass", async () => {
      wrapper = createWrapper();
      await flushPromises();
      wrapper.vm.setSearchFilter("service-a");
      wrapper.vm.toggleKindVisibility("database");
      await legend("critical").trigger("click");
      const hidden = wrapper.vm.hiddenKinds;
      const passes: unknown[] = [];
      const stop = watch(
        () => wrapper.vm.filteredGraphData,
        (value) => passes.push(value),
        { flush: "sync" },
      );
      wrapper.vm.clearFilters();
      await flushPromises();
      stop();
      expect(passes).toHaveLength(1);
      expect(wrapper.vm.hiddenKinds).not.toBe(hidden);
      expect(wrapper.vm.hiddenKinds.size).toBe(0);
      expect(wrapper.vm.selectedHealth).toEqual([]);
      expect(wrapper.vm.errorsOnly).toBe(false);
      expect(wrapper.vm.filteredGraphData.nodes).toHaveLength(2);
    });
    it("keeps individual matches through search and collapse, and recovers from an empty filter", async () => {
      vi.mocked(serviceGraphService.getCurrentTopology).mockResolvedValueOnce({
        data: {
          nodes: [{ id: "caller" }, { id: "db", service_type: "database", error_rate: 15 }],
          edges: [{ from: "caller", to: "db" }],
        },
      } as any);
      wrapper = createWrapper();
      await flushPromises();
      wrapper.vm.setCollapseMode("collapsed");
      wrapper.vm.setSearchFilter("db");
      await legend("critical").trigger("click");
      expect(visibleIds()).toEqual(["db"]);
      expect(wrapper.vm.kindCounts.database).toBe(1);
      wrapper.vm.toggleKindVisibility("database");
      await nextTick();
      expect(wrapper.find('[data-test="service-graph-no-matches"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="service-graph-no-data-state"]').exists()).toBe(false);
      await wrapper.get('[data-test="o2-empty-state-action-clear-filters"]').trigger("click");
      expect(wrapper.vm.searchFilter).toBe("");
      expect(wrapper.vm.hiddenKinds.size).toBe(0);
      expect(visibleIds()).toEqual(["caller", "__group_database__caller"]);
      expect(wrapper.find('[data-test="service-graph-no-matches"]').exists()).toBe(false);
    });
  });

  describe("Node icons and selection", () => {
    const decode = (symbol: string) =>
      atob(symbol.replace("image://", "").replace("data:image/svg+xml;base64,", ""));
    const realChart = () =>
      echarts.init(null as any, null, { renderer: "svg", ssr: true, width: 1200, height: 700 });
    const nodeLabel = (chart: any, id: string) => {
      const data = chart.getModel().getSeriesByIndex(0).getData();
      for (let i = 0; i < data.count(); i++) {
        if (data.getRawDataItem(i)?.id === id)
          return data.getItemGraphicEl(i).getSymbolPath().getTextContent();
      }
    };

    const symbolPath = (chart: any, id: string) => {
      const data = chart.getModel().getSeriesByIndex(0).getData();
      for (let i = 0; i < data.count(); i++) {
        if (data.getRawDataItem(i)?.id === id) return data.getItemGraphicEl(i).getSymbolPath();
      }
    };

    it("swaps rasterized icons into the drawn chart without a setOption, and stops listening on unmount", async () => {
      wrapper = createWrapper({}, { vizType: "graph" });
      await flushPromises();
      const chart = realChart();
      try {
        chart.setOption(wrapper.vm.chartData.options, { notMerge: true });
        chart.renderToSVGString();
        const setOption = vi.spyOn(chart, "setOption");
        wrapper.vm.chartRendererRef = { chart };
        const before = wrapper.vm.chartData;
        const svgOf = (id: string) =>
          findSeriesNode(before.options.series[0].data, id)!.symbol.replace("image://", "");
        landedRasters.set(svgOf("service-a"), "blob:service-a");
        expect(iconListeners.size).toBe(1);
        for (const listener of iconListeners) listener();
        await nextTick();
        expect(wrapper.vm.chartData).toBe(before);
        expect(setOption).not.toHaveBeenCalled();
        expect(symbolPath(chart, "service-a").style.image).toBe("blob:service-a");
        // Nodes that share an icon share its bitmap.
        expect(symbolPath(chart, "service-b").style.image).toBe(
          landedRasters.get(svgOf("service-b")) ?? svgOf("service-b"),
        );
        wrapper.unmount();
        expect(iconListeners.size).toBe(0);
      } finally {
        landedRasters.clear();
        chart.dispose();
      }
    });

    it.each(["tree", "graph"])(
      "keeps the user's %s zoom on click and rings the node with its label shown, without a setOption",
      async (vizType) => {
        wrapper = createWrapper({}, { vizType });
        await flushPromises();
        const chart = realChart();
        try {
          chart.setOption(wrapper.vm.chartData.options, { notMerge: true });
          chart.renderToSVGString();
          wrapper.vm.chartRendererRef = { chart };
          const series = () => chart.getModel().getSeriesByIndex(0) as any;
          chart.dispatchAction({
            type: `${vizType}Roam`,
            seriesIndex: 0,
            zoom: 1.5,
            originX: 600,
            originY: 350,
          });
          expect(series().option.zoom).toBeCloseTo(1.5);
          const setOption = vi.spyOn(chart, "setOption");
          const options = wrapper.vm.chartData;
          const node = wrapper.vm.graphData.nodes.find((n: any) => n.id === "service-a");
          wrapper.vm.handleNodeClick({ dataType: "node", data: node });
          await nextTick();
          expect(wrapper.vm.chartData).toBe(options);
          expect(setOption).not.toHaveBeenCalled();
          expect(series().option.zoom).toBeCloseTo(1.5);
          const path = symbolPath(chart, "service-a");
          expect(path.currentStates).toContain("sgRing");
          expect(decode(path.style.image)).toContain('r="26.75"');
          expect(nodeLabel(chart, "service-a").ignore).toBe(false);
          // The template ref rebinds to the stub on re-render.
          wrapper.vm.chartRendererRef = { chart };
          wrapper.vm.handleNodeClick({ dataType: "node", data: node });
          await nextTick();
          expect(path.currentStates).not.toContain("sgRing");
          expect(decode(path.style.image)).not.toContain('r="26.75"');
          expect(series().option.zoom).toBeCloseTo(1.5);
          expect(setOption).not.toHaveBeenCalled();
        } finally {
          chart.dispose();
        }
      },
    );

    it.each(["tree", "graph"])(
      "deselects the %s node when the empty canvas is clicked, but not when a pan ends",
      async (vizType) => {
        mockRouterPush.mockImplementation(({ query }: { query: Record<string, string> }) => {
          mockRoute.query = query;
        });
        mockRouterReplace.mockImplementation(({ query }: { query: Record<string, string> }) => {
          mockRoute.query = query;
        });
        wrapper = createWrapper({}, { vizType });
        await flushPromises();
        // The canvas listeners need a chart with a DOM.
        const chart = echarts.init(document.createElement("div"), null, {
          renderer: "svg",
          width: 1200,
          height: 700,
        });
        try {
          chart.setOption(wrapper.vm.chartData.options, { notMerge: true });
          wrapper.vm.chartRendererRef = { chart };
          await nextTick();
          wrapper.vm.onChartFinished();
          const node = wrapper.vm.graphData.nodes.find((n: any) => n.id === "service-a");
          wrapper.vm.handleNodeClick({ dataType: "node", data: node });
          await flushPromises();
          expect(mockRoute.query).toMatchObject({ panelSvc: "service-a" });
          // The template ref rebinds to the stub on re-render, which drops the canvas listeners.
          wrapper.vm.chartRendererRef = { chart };
          await nextTick();
          wrapper.vm.onChartFinished();
          const zr = chart.getZr();
          const press = (x: number, y: number) =>
            zr.trigger("mousedown", { offsetX: x, offsetY: y });
          const click = (x: number, y: number, target?: unknown) =>
            zr.trigger("click", { offsetX: x, offsetY: y, target });
          press(5, 5);
          click(5, 5, symbolPath(chart, "service-b"));
          press(5, 5);
          click(60, 5);
          await flushPromises();
          expect(wrapper.vm.selectedNode?.id).toBe("service-a");
          expect(symbolPath(chart, "service-a").currentStates).toContain("sgRing");
          // A pan that comes back to where it started still ends in a click.
          press(5, 5);
          const drag = (x: number) =>
            zr.trigger("mousemove", {
              offsetX: x,
              offsetY: 5,
              event: { buttons: 1, preventDefault: () => {}, stopPropagation: () => {} },
            });
          drag(50);
          drag(6);
          click(6, 5);
          await flushPromises();
          expect(wrapper.vm.selectedNode?.id).toBe("service-a");
          press(5, 5);
          click(6, 5);
          await flushPromises();
          expect(wrapper.vm.selectedNode).toBeNull();
          expect(wrapper.vm.showSidePanel).toBe(false);
          expect(mockRoute.query).not.toHaveProperty("panelSvc");
          expect(symbolPath(chart, "service-a").currentStates).not.toContain("sgRing");
        } finally {
          chart.dispose();
        }
      },
    );

    describe("a selection the graph stops drawing", () => {
      const settle = () => new Promise((resolve) => setTimeout(resolve, 320));
      beforeEach(() => {
        const follow = ({ query }: { query: Record<string, string> }) => {
          mockRoute.query = query;
        };
        mockRouterPush.mockImplementation(follow);
        mockRouterReplace.mockImplementation(follow);
      });
      const select = async (id: string) => {
        const node = wrapper.vm.graphData.nodes.find((n: any) => n.id === id);
        wrapper.vm.handleNodeClick({ dataType: "node", data: node });
        await flushPromises();
        expect(wrapper.vm.showSidePanel).toBe(true);
      };
      const expectClosed = async () => {
        expect(wrapper.vm.showSidePanel).toBe(false);
        expect(mockRoute.query).not.toHaveProperty("panelSvc");
        await settle();
        expect(wrapper.vm.selectedNode).toBeNull();
      };

      it("closes for good when a filter hides the node, so clearing it does not reopen the panel", async () => {
        wrapper = createWrapper({}, { vizType: "graph" });
        await flushPromises();
        await select("service-a");
        await wrapper.get('[data-test="sg-legend-critical"]').trigger("click");
        await flushPromises();
        await expectClosed();
        await wrapper.get('[data-test="sg-legend-clear"]').trigger("click");
        await flushPromises();
        expect(wrapper.vm.showSidePanel).toBe(false);
      });

      it("closes when Back leaves the panel entry", async () => {
        wrapper = createWrapper({}, { vizType: "graph" });
        await flushPromises();
        await select("service-a");
        mockRoute.query = {};
        await flushPromises();
        await expectClosed();
      });

      const withDatabase = () =>
        vi.mocked(serviceGraphService.getCurrentTopology).mockResolvedValueOnce({
          data: {
            nodes: [
              { id: "caller" },
              { id: "db1", service_type: "database" },
              { id: "db2", service_type: "database" },
            ],
            edges: [
              { from: "caller", to: "db1" },
              { from: "caller", to: "db2" },
            ],
          },
        } as any);

      it("closes instead of moving to a namesake when a filter hides the selected spelling", async () => {
        vi.mocked(serviceGraphService.getCurrentTopology).mockResolvedValueOnce({
          data: {
            nodes: [
              { id: "checkout", error_rate: 20 },
              { id: "Checkout", error_rate: 0 },
            ],
            edges: [{ from: "checkout", to: "Checkout" }],
          },
        } as any);
        wrapper = createWrapper({}, { vizType: "graph" });
        await flushPromises();
        await select("checkout");
        expect(mockRoute.query).toMatchObject({ panelSvc: "checkout" });
        await wrapper.get('[data-test="sg-legend-healthy"]').trigger("click");
        await flushPromises();
        expect(wrapper.vm.filteredGraphData.nodes.map((n: any) => n.id)).toEqual(["Checkout"]);
        await expectClosed();
      });

      it("closes when Show types hides the node's kind", async () => {
        withDatabase();
        wrapper = createWrapper({}, { vizType: "graph" });
        await flushPromises();
        wrapper.vm.setCollapseMode("expanded");
        await select("db1");
        wrapper.vm.toggleKindVisibility("database");
        await flushPromises();
        await expectClosed();
      });

      it("closes when the node folds into a collapsed group", async () => {
        withDatabase();
        wrapper = createWrapper({}, { vizType: "graph" });
        await flushPromises();
        wrapper.vm.setCollapseMode("expanded");
        await select("db1");
        wrapper.vm.setCollapseMode("collapsed");
        await flushPromises();
        await expectClosed();
      });
    });

    it("counts matched entities against the whole inventory, whatever the collapse state", async () => {
      vi.mocked(serviceGraphService.getCurrentTopology).mockResolvedValueOnce({
        data: {
          nodes: [
            { id: "caller", error_rate: 20 },
            { id: "db1", service_type: "database", error_rate: 20 },
            { id: "db2", service_type: "database", error_rate: 20 },
            { id: "ok" },
          ],
          edges: [
            { from: "caller", to: "db1" },
            { from: "caller", to: "db2" },
            { from: "caller", to: "ok" },
          ],
        },
      } as any);
      wrapper = createWrapper({}, { vizType: "graph" });
      await flushPromises();
      const chip = () => wrapper.get('[data-test="service-graph-entity-count"]').text();
      wrapper.vm.setCollapseMode("collapsed");
      await wrapper.get('[data-test="sg-legend-critical"]').trigger("click");
      expect(wrapper.vm.filteredGraphData.nodes).toHaveLength(2);
      expect(chip()).toContain("3 / 4");
      wrapper.vm.setCollapseMode("expanded");
      await nextTick();
      expect(wrapper.vm.filteredGraphData.nodes).toHaveLength(3);
      expect(chip()).toContain("3 / 4");
    });
  });

  // A real router on /traces with a second page, for history and page changes.
  const withRouter = async (run: (router: Router) => Promise<void>) => {
    const page = { render: () => null };
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: "/traces", component: page },
        { path: "/logs", component: page },
      ],
    });
    realRouter.current = router;
    try {
      await router.push("/traces");
      await run(router);
    } finally {
      realRouter.current = null;
    }
  };
  const pause = () => new Promise((resolve) => setTimeout(resolve, 320));

  describe("Filters in the URL", () => {
    const lastQuery = () => mockRouterReplace.mock.calls.at(-1)?.[0]?.query;

    it("keeps a filter that hides the open panel's node, writing both in one query", async () => {
      await withRouter(async (router) => {
        wrapper = createWrapper({}, { vizType: "graph" }, { plugins: [router] });
        await flushPromises();
        const node = wrapper.vm.graphData.nodes.find((n: any) => n.id === "service-a");
        wrapper.vm.handleNodeClick({ dataType: "node", data: node });
        await flushPromises();
        expect(router.currentRoute.value.query).toMatchObject({ panelSvc: "service-a" });
        await wrapper.get('[data-test="sg-legend-critical"]').trigger("click");
        await flushPromises();
        expect(router.currentRoute.value.query).toEqual({ sgHealth: "critical" });
        expect(wrapper.vm.showSidePanel).toBe(false);
      });
    });

    it("restores valid filters from the URL and drops invalid values", async () => {
      mockRoute.query = {
        sgHealth: "critical,bogus,critical",
        sgErrorsOnly: "yes",
        sgSearch: " service-a ",
        stream: "default",
      };
      wrapper = createWrapper();
      await flushPromises();
      expect(wrapper.vm.selectedHealth).toEqual(["critical"]);
      expect(wrapper.vm.errorsOnly).toBe(false);
      expect(wrapper.vm.searchFilter).toBe("service-a");
      expect(lastQuery()).toEqual({
        sgHealth: "critical",
        sgSearch: "service-a",
        stream: "default",
      });
      expect(wrapper.vm.filteredGraphData.nodes).toHaveLength(0);
    });

    it("writes filter changes to the URL with replace and removes them when cleared", async () => {
      mockRoute.query = { stream: "default" };
      wrapper = createWrapper();
      await flushPromises();
      expect(mockRouterReplace).not.toHaveBeenCalled();
      await wrapper.get('[data-test="sg-legend-errors-only"]').trigger("click");
      await wrapper.get('[data-test="sg-legend-warning"]').trigger("click");
      await flushPromises();
      expect(lastQuery()).toEqual({ stream: "default", sgHealth: "warning", sgErrorsOnly: "true" });
      expect(mockRouterPush).not.toHaveBeenCalled();
      mockRoute.query = lastQuery();
      wrapper.vm.clearFilters();
      await flushPromises();
      expect(lastQuery()).toEqual({ stream: "default" });
    });

    it("rewrites invalid values the graph dropped, even when the filters already match", async () => {
      mockRoute.query = { sgHealth: "healthy" };
      wrapper = createWrapper();
      await flushPromises();
      mockRouterReplace.mockClear();
      mockRoute.query = { sgHealth: "healthy,bogus", stream: "default" };
      await flushPromises();
      expect(lastQuery()).toEqual({ sgHealth: "healthy", stream: "default" });
    });

    it("reads a repeated key by its first value, the same way the link copy does", async () => {
      mockRoute.query = { sgSearch: "db,api" };
      wrapper = createWrapper();
      await flushPromises();
      expect(wrapper.vm.searchFilter).toBe("db,api");
      mockRoute.query = { sgSearch: ["db", "api"] } as any;
      await flushPromises();
      expect(wrapper.vm.searchFilter).toBe("db");
      expect(wrapper.vm.searchInput).toBe("db");
      expect(lastQuery()).toEqual({ sgSearch: "db" });
    });

    it("follows Back and Forward through filter and panel history entries", async () => {
      const router = createRouter({
        history: createMemoryHistory(),
        routes: [{ path: "/", component: { render: () => null } }],
      });
      realRouter.current = router;
      try {
        await router.push("/");
        wrapper = createWrapper({}, { vizType: "graph" }, { plugins: [router] });
        await flushPromises();
        const node = wrapper.vm.graphData.nodes.find((n: any) => n.id === "service-a");
        wrapper.vm.handleNodeClick({ dataType: "node", data: node });
        await flushPromises();
        await wrapper.get('[data-test="sg-legend-errors-only"]').trigger("click");
        await flushPromises();
        expect(router.currentRoute.value.query).toMatchObject({
          panelSvc: "service-a",
          sgErrorsOnly: "true",
        });
        const replaced = vi.spyOn(router, "replace");

        router.back();
        await flushPromises();
        expect(router.currentRoute.value.query.sgErrorsOnly).toBeUndefined();
        expect(wrapper.vm.errorsOnly).toBe(false);
        expect(wrapper.vm.showSidePanel).toBe(false);

        router.forward();
        await flushPromises();
        expect(wrapper.vm.errorsOnly).toBe(true);
        expect(wrapper.vm.showSidePanel).toBe(true);
        expect(replaced).not.toHaveBeenCalled();
      } finally {
        realRouter.current = null;
      }
    });
  });

  describe("Search box", () => {
    const type = (value: string) =>
      wrapper
        .get('[data-test="service-graph-search-input"]')
        .findComponent(OSearchInput)
        .vm.$emit("update:modelValue", value);

    it("applies a search once typing pauses and never rebuilds for the same text again", async () => {
      wrapper = createWrapper({}, { vizType: "graph" });
      await flushPromises();
      const passes: unknown[] = [];
      const stop = watch(
        () => wrapper.vm.filteredGraphData,
        (value) => passes.push(value),
        { flush: "sync" },
      );
      vi.useFakeTimers();
      try {
        type("service");
        expect(passes).toHaveLength(0);
        vi.advanceTimersByTime(300);
        expect(passes).toHaveLength(1);
        // A blur or a re-typed value repeats the text the graph already shows.
        type("service");
        type("service ");
        vi.advanceTimersByTime(300);
        expect(passes).toHaveLength(1);
        type("");
        expect(passes).toHaveLength(2);
      } finally {
        vi.useRealTimers();
        stop();
      }
    });

    it("keeps a typed search through the graph's own health write and commits both", async () => {
      await withRouter(async (router) => {
        wrapper = createWrapper({}, { vizType: "graph" }, { plugins: [router] });
        await flushPromises();
        type("service-a");
        await wrapper.get('[data-test="sg-legend-degraded"]').trigger("click");
        await flushPromises();
        expect(wrapper.vm.searchInput).toBe("service-a");
        await pause();
        await flushPromises();
        expect(router.currentRoute.value.query).toEqual({
          sgHealth: "degraded",
          sgSearch: "service-a",
        });
        expect(wrapper.vm.searchFilter).toBe("service-a");
      });
    });

    it("writes a typed search into the entry it was typed on before a node click pushes the panel", async () => {
      await withRouter(async (router) => {
        wrapper = createWrapper({}, { vizType: "graph" }, { plugins: [router] });
        await flushPromises();
        type("service");
        const node = wrapper.vm.graphData.nodes.find((n: any) => n.id === "service-a");
        wrapper.vm.handleNodeClick({ dataType: "node", data: node });
        await flushPromises();
        expect(router.currentRoute.value.query).toMatchObject({
          panelSvc: "service-a",
          sgSearch: "service",
        });
        expect(wrapper.vm.showSidePanel).toBe(true);
        router.back();
        await flushPromises();
        expect(router.currentRoute.value.query).toEqual({ sgSearch: "service" });
      });
    });

    it("drops a pending search on Back between entries with the same filters", async () => {
      await withRouter(async (router) => {
        wrapper = createWrapper({}, { vizType: "graph" }, { plugins: [router] });
        await flushPromises();
        const node = wrapper.vm.graphData.nodes.find((n: any) => n.id === "service-a");
        wrapper.vm.handleNodeClick({ dataType: "node", data: node });
        await flushPromises();
        type("abandoned");
        router.back();
        await flushPromises();
        expect(wrapper.vm.searchInput).toBe("");
        await pause();
        await flushPromises();
        expect(router.currentRoute.value.query).toEqual({});
        expect(wrapper.vm.searchFilter).toBe("");
      });
    });

    it("never writes a pending search or panel change into another page's URL", async () => {
      await withRouter(async (router) => {
        wrapper = createWrapper({}, { vizType: "graph" }, { plugins: [router] });
        await flushPromises();
        type("service-a");
        await router.push("/logs?panel=operations&panelSvc=ghost");
        await pause();
        await flushPromises();
        expect(router.currentRoute.value.fullPath).toBe("/logs?panel=operations&panelSvc=ghost");
      });
    });

    it("drops a pending search when the cached graph is deactivated", async () => {
      const shown = ref(true);
      const Host = defineComponent({
        setup: () => () =>
          h(KeepAlive, null, [shown.value ? h(ServiceGraph, { vizType: "graph" }) : h("div")]),
      });
      wrapper = createWrapper({}, {}, { component: Host });
      await flushPromises();
      wrapper
        .findComponent(ServiceGraph)
        .get('[data-test="service-graph-search-input"]')
        .findComponent(OSearchInput)
        .vm.$emit("update:modelValue", "service-a");
      shown.value = false;
      await nextTick();
      await pause();
      await flushPromises();
      const written = mockRouterReplace.mock.calls.map(([arg]) => arg?.query?.sgSearch);
      expect(written).not.toContain("service-a");
    });

    it("drops a search still waiting for its pause when Back changes the URL", async () => {
      wrapper = createWrapper({}, { vizType: "graph" });
      await flushPromises();
      vi.useFakeTimers();
      try {
        type("abandoned");
        mockRoute.query = { sgHealth: "critical" };
        await nextTick();
        vi.advanceTimersByTime(300);
        expect(wrapper.vm.searchFilter).toBe("");
        expect(wrapper.vm.searchInput).toBe("");
        expect(wrapper.vm.selectedHealth).toEqual(["critical"]);
        const written = mockRouterReplace.mock.calls.map(([arg]) => arg?.query?.sgSearch);
        expect(written).not.toContain("abandoned");
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("Search Filtering", () => {
    it("should filter nodes by search term", async () => {
      wrapper = createWrapper();
      await flushPromises();

      // Node labels now come from the traces topology (label === id, e.g.
      // "service-a"), so search for the actual node id.
      wrapper.vm.searchFilter = "service-a";
      wrapper.vm.applyFilters();

      // Verify filtered nodes
      expect(wrapper.vm.filteredGraphData.nodes.length).toBeGreaterThan(0);
      expect(
        wrapper.vm.filteredGraphData.nodes.some((n: any) =>
          n.label.toLowerCase().includes("service-a"),
        ),
      ).toBe(true);
    });

    it("should filter edges connected to matching nodes", async () => {
      wrapper = createWrapper();
      await flushPromises();

      wrapper.vm.searchFilter = "service-a";
      wrapper.vm.applyFilters();

      // Verify all edges are connected to filtered nodes
      const nodeIds = new Set(wrapper.vm.filteredGraphData.nodes.map((n: any) => n.id));
      wrapper.vm.filteredGraphData.edges.forEach((edge: any) => {
        expect(nodeIds.has(edge.from) || nodeIds.has(edge.to)).toBe(true);
      });
    });

    it("should handle case-insensitive search", async () => {
      wrapper = createWrapper();
      await flushPromises();

      // Search with different case - should still find "service-a"
      wrapper.vm.searchFilter = "SERVICE-A";
      wrapper.vm.applyFilters();

      expect(wrapper.vm.filteredGraphData.nodes.length).toBeGreaterThan(0);
    });

    it("should trim search filter whitespace", async () => {
      wrapper = createWrapper();
      await flushPromises();

      // Search with whitespace - should trim and find "service-a"
      wrapper.vm.searchFilter = "  service-a  ";
      wrapper.vm.applyFilters();

      expect(wrapper.vm.filteredGraphData.nodes.length).toBeGreaterThan(0);
    });

    it("should show all nodes when search is empty", async () => {
      wrapper = createWrapper();
      await flushPromises();

      const allNodes = wrapper.vm.graphData.nodes.length;

      wrapper.vm.searchFilter = "";
      wrapper.vm.applyFilters();

      expect(wrapper.vm.filteredGraphData.nodes.length).toBe(allNodes);
    });

    it("should handle search with no matches", async () => {
      wrapper = createWrapper();
      await flushPromises();

      wrapper.vm.searchFilter = "nonexistent-service";
      wrapper.vm.applyFilters();

      expect(wrapper.vm.filteredGraphData.nodes.length).toBe(0);
      expect(wrapper.vm.filteredGraphData.edges.length).toBe(0);
    });
  });

  describe("Layout and Visualization Changes", () => {
    // Layout type and visualization type are now driven externally by the SearchBar
    // toolbar via the shared useTraces composable (searchObj.meta). The ServiceGraph
    // component watches searchObj.meta fields and reacts accordingly — it no longer
    // exposes setLayout / setVisualizationType methods.

    it("should increment chartKey when layout type changes on searchObj.meta", async () => {
      wrapper = createWrapper();
      await flushPromises();

      const initialChartKey = wrapper.vm.chartKey;

      // Simulate SearchBar changing layout type
      wrapper.vm.searchObj.meta.serviceGraphLayoutType = "circular";
      await flushPromises();

      expect(wrapper.vm.chartKey).toBe(initialChartKey + 1);
    });

    it("should reflect current layout type from searchObj.meta in chartData", async () => {
      wrapper = createWrapper();
      await flushPromises();

      // Default layout is horizontal (set in beforeEach)
      expect(wrapper.vm.searchObj.meta.serviceGraphLayoutType).toBe("horizontal");
    });

    it("should reflect current visualization type from searchObj.meta in chartData", async () => {
      wrapper = createWrapper();
      await flushPromises();

      // Default viz type is tree (set in beforeEach)
      expect(wrapper.vm.searchObj.meta.serviceGraphVisualizationType).toBe("tree");
    });

    it("should NOT increment chartKey when visualization type changes (prevents tree animation replay)", async () => {
      wrapper = createWrapper();
      await flushPromises();

      const initialChartKey = wrapper.vm.chartKey;

      // Simulate SearchBar switching viz type — the watcher only clears lastChartOptions,
      // does NOT increment chartKey, to avoid replaying the tree expand animation.
      wrapper.vm.searchObj.meta.serviceGraphVisualizationType = "graph";
      await flushPromises();

      // chartKey must stay the same after a viz-type-only change
      expect(wrapper.vm.chartKey).toBe(initialChartKey);
    });
  });

  describe("Node and Edge Click Handling", () => {
    it("should open side panel when node is clicked", async () => {
      wrapper = createWrapper();
      await flushPromises();

      const nodeData = wrapper.vm.graphData.nodes[0];

      wrapper.vm.handleNodeClick({
        dataType: "node",
        data: nodeData,
      });

      expect(wrapper.vm.showSidePanel).toBe(true);
      expect(wrapper.vm.selectedNode).toEqual(nodeData);
    });

    it("should close side panel when same node is clicked twice", async () => {
      wrapper = createWrapper();
      await flushPromises();

      const nodeData = wrapper.vm.graphData.nodes[0];

      // First click - open panel
      wrapper.vm.handleNodeClick({
        dataType: "node",
        data: nodeData,
      });

      expect(wrapper.vm.showSidePanel).toBe(true);

      // Second click - close panel
      wrapper.vm.handleNodeClick({
        dataType: "node",
        data: nodeData,
      });

      expect(wrapper.vm.showSidePanel).toBe(false);
    });

    it("should not open any panel when edge is clicked (tooltip handles interaction)", async () => {
      wrapper = createWrapper();
      await flushPromises();

      const edgeData = wrapper.vm.graphData.edges[0];

      wrapper.vm.handleNodeClick({
        dataType: "edge",
        data: {
          source: edgeData.from,
          target: edgeData.to,
        },
      });

      // Edge panel was removed; edges are handled via hover tooltip only
      expect(wrapper.vm.showSidePanel).toBe(false);
    });

    it("should handle tree node click", async () => {
      wrapper = createWrapper();
      await flushPromises();

      const nodeData = wrapper.vm.graphData.nodes[0];

      wrapper.vm.handleNodeClick({
        componentType: "series",
        data: { name: nodeData.label },
      });

      expect(wrapper.vm.showSidePanel).toBe(true);
      expect(wrapper.vm.selectedNode?.id).toBe(nodeData.id);
    });

    it("should ignore invalid click events", async () => {
      wrapper = createWrapper();
      await flushPromises();

      wrapper.vm.handleNodeClick({
        dataType: "unknown",
        data: null,
      });

      // Invalid clicks are ignored — the side panel must not open.
      expect(wrapper.vm.showSidePanel).toBe(false);
    });

    it("should silently ignore edge clicks for nonexistent edges", async () => {
      wrapper = createWrapper();
      await flushPromises();

      // Edge clicks no longer open a panel or warn — tooltip handles interaction
      wrapper.vm.handleNodeClick({
        dataType: "edge",
        data: {
          source: "nonexistent",
          target: "nonexistent",
        },
      });

      expect(wrapper.vm.showSidePanel).toBe(false);
    });
  });

  describe("Side Panel Operations", () => {
    it("should close side panel", async () => {
      wrapper = createWrapper();
      await flushPromises();

      wrapper.vm.showSidePanel = true;
      wrapper.vm.selectedNode = wrapper.vm.graphData.nodes[0];

      wrapper.vm.handleCloseSidePanel();

      expect(wrapper.vm.showSidePanel).toBe(false);
    });

    it("should clear selectedNode after animation delay", async () => {
      vi.useFakeTimers();
      wrapper = createWrapper();
      await flushPromises();

      wrapper.vm.selectedNode = wrapper.vm.graphData.nodes[0];
      wrapper.vm.handleCloseSidePanel();

      expect(wrapper.vm.selectedNode).toBeTruthy();

      vi.advanceTimersByTime(300);

      expect(wrapper.vm.selectedNode).toBeNull();

      vi.useRealTimers();
    });

    // Edge panel was removed — edges are handled via hover tooltip.
    // handleCloseEdgePanel, showEdgePanel, and selectedEdge no longer exist.
  });

  // View Logs and Traces Navigation — removed in favor of consolidated
  // "Show telemetry" button in side panel (ServiceGraphSidePanel.vue)

  describe("Utility Functions", () => {
    it("should format large numbers with M suffix", () => {
      wrapper = createWrapper();

      expect(wrapper.vm.formatNumber(1000000)).toBe("1.0M");
      expect(wrapper.vm.formatNumber(2500000)).toBe("2.5M");
      expect(wrapper.vm.formatNumber(10000000)).toBe("10.0M");
    });

    it("should format medium numbers with K suffix", () => {
      wrapper = createWrapper();

      expect(wrapper.vm.formatNumber(1000)).toBe("1.0K");
      expect(wrapper.vm.formatNumber(1500)).toBe("1.5K");
      expect(wrapper.vm.formatNumber(999999)).toBe("1000.0K");
    });

    it("should format small numbers as-is", () => {
      wrapper = createWrapper();

      expect(wrapper.vm.formatNumber(0)).toBe("0");
      expect(wrapper.vm.formatNumber(100)).toBe("100");
      expect(wrapper.vm.formatNumber(999)).toBe("999");
    });
  });

  describe("Stats Calculation", () => {
    it("should calculate total services count", async () => {
      wrapper = createWrapper();
      await flushPromises();

      expect(wrapper.vm.stats?.services).toBe(mockApiResponse.data.nodes.length);
    });

    it("should calculate total connections count", async () => {
      wrapper = createWrapper();
      await flushPromises();

      // The default topology has a single edge (service-a→service-b).
      expect(wrapper.vm.stats?.connections).toBe(1);
    });

    it("should calculate total requests", async () => {
      wrapper = createWrapper();
      await flushPromises();

      // Stats sum edge.total_requests: single edge with 1000.
      expect(wrapper.vm.stats?.totalRequests).toBe(1000);
    });

    it("should calculate total errors", async () => {
      wrapper = createWrapper();
      await flushPromises();

      // Stats sum edge.failed_requests: single edge with 10.
      expect(wrapper.vm.stats?.totalErrors).toBe(10);
    });

    it("should calculate error rate", async () => {
      wrapper = createWrapper();
      await flushPromises();

      // totalErrors / totalRequests * 100 = 20 / 2000 * 100 = 1.0
      expect(wrapper.vm.stats?.errorRate).toBe(1.0);
    });

    it("should handle zero requests for error rate", async () => {
      // No edges → totalRequests is 0 → errorRate falls back to 0.
      vi.mocked(serviceGraphService.getCurrentTopology).mockResolvedValue({
        data: { nodes: [], edges: [] },
      } as any);

      wrapper = createWrapper();
      await flushPromises();

      expect(wrapper.vm.stats?.errorRate).toBe(0);
    });
  });

  describe("Settings", () => {
    it("should reset settings", async () => {
      wrapper = createWrapper();
      await flushPromises();

      wrapper.vm.showSettings = true;
      wrapper.vm.resetSettings();

      expect(wrapper.vm.showSettings).toBe(false);
    });

    it("should render the ODialog stub only when showSettings is true", async () => {
      wrapper = createWrapper();
      await flushPromises();

      // Dialog closed by default — stub renders nothing
      expect(wrapper.find('[data-test="o-dialog-stub"]').exists()).toBe(false);

      wrapper.vm.showSettings = true;
      await nextTick();

      const dialog = wrapper.find('[data-test="o-dialog-stub"]');
      expect(dialog.exists()).toBe(true);
      // Title prop is forwarded to the in-house ODialog
      expect(dialog.attributes("data-title")).toBe("Service Graph Settings");
    });

    it("should close the dialog when ODialog emits click:secondary (Close)", async () => {
      wrapper = createWrapper();
      await flushPromises();

      wrapper.vm.showSettings = true;
      await nextTick();

      const dialog = wrapper.findComponent(ODialogStub);
      expect(dialog.exists()).toBe(true);

      // Migrated handler: @click:secondary="showSettings = false"
      dialog.vm.$emit("click:secondary");
      await nextTick();

      expect(wrapper.vm.showSettings).toBe(false);
    });

    it("should reset settings when ODialog emits click:primary (Reset)", async () => {
      wrapper = createWrapper();
      await flushPromises();

      wrapper.vm.showSettings = true;
      await nextTick();

      const dialog = wrapper.findComponent(ODialogStub);
      expect(dialog.exists()).toBe(true);

      // Migrated handler: @click:primary="resetSettings"
      dialog.vm.$emit("click:primary");
      await nextTick();

      // resetSettings closes the dialog
      expect(wrapper.vm.showSettings).toBe(false);
    });

    it("should sync showSettings when ODialog emits update:open via v-model:open", async () => {
      wrapper = createWrapper();
      await flushPromises();

      wrapper.vm.showSettings = true;
      await nextTick();

      const dialog = wrapper.findComponent(ODialogStub);
      // v-model:open wires update:open back to showSettings
      dialog.vm.$emit("update:open", false);
      await nextTick();

      expect(wrapper.vm.showSettings).toBe(false);
    });
  });

  describe("Error Handling", () => {
    // The topology comes from getCurrentTopology; its rejection surfaces to
    // loadServiceGraph's catch and sets error.value. beforeEach installs a
    // resolving mock, so each test overrides it with a rejecting one BEFORE
    // createWrapper().
    it.each([
      ["404", { response: { status: 404 } }, "API endpoint not found"],
      ["403", { response: { status: 403 } }, "Access denied"],
      ["500", { response: { status: 500 } }, "Server error"],
      ["timeout", { message: "Request timeout" }, "timed out"],
      ["network", { message: "Network Error" }, "Network error"],
      [
        "418 with a server message",
        { response: { status: 418, data: { message: "Teapot refuses to brew" } } },
        "Teapot refuses to brew",
      ],
    ])("should set error state on %s", async (_name, props, expected) => {
      vi.mocked(serviceGraphService.getCurrentTopology).mockRejectedValue(
        Object.assign(new Error((props as any).message ?? "fail"), props),
      );

      wrapper = createWrapper();
      await flushPromises();

      expect(wrapper.vm.error).toContain(expected);
    });
  });

  describe("Graph Data Validation", () => {
    it("should ensure all nodes have required fields", async () => {
      wrapper = createWrapper();
      await flushPromises();

      // Traces-derived nodes carry id/label/requests/errors (and optionally
      // service_type). error_rate now lives on edges, not nodes.
      wrapper.vm.graphData.nodes.forEach((node: any) => {
        expect(node).toHaveProperty("id");
        expect(node).toHaveProperty("label");
        expect(node).toHaveProperty("requests");
        expect(node).toHaveProperty("errors");
      });
    });

    it("should ensure all edges have required fields", async () => {
      wrapper = createWrapper();
      await flushPromises();

      wrapper.vm.graphData.edges.forEach((edge: any) => {
        expect(edge).toHaveProperty("from");
        expect(edge).toHaveProperty("to");
        expect(edge).toHaveProperty("total_requests");
        expect(edge).toHaveProperty("failed_requests");
      });
    });

    it("materialises a node for every edge endpoint (no dangling edges)", async () => {
      // The loader keeps only edges whose endpoints exist as nodes, so edges can
      // never reference a missing node. Provide 3 nodes (a, b, c) and 2 edges.
      vi.mocked(serviceGraphService.getCurrentTopology).mockResolvedValue({
        data: {
          nodes: [
            { id: "a", label: "a", requests: 200, errors: 0 },
            { id: "b", label: "b", requests: 100, errors: 0 },
            { id: "c", label: "c", requests: 100, errors: 0 },
          ],
          edges: [
            {
              from: "a",
              to: "b",
              total_requests: 100,
              failed_requests: 0,
              error_rate: 0,
              p50_latency_ns: 0,
              p95_latency_ns: 0,
              p99_latency_ns: 0,
            },
            {
              from: "c",
              to: "a",
              total_requests: 100,
              failed_requests: 0,
              error_rate: 0,
              p50_latency_ns: 0,
              p95_latency_ns: 0,
              p99_latency_ns: 0,
            },
          ],
        },
      } as any);

      wrapper = createWrapper();
      await flushPromises();

      const nodeIds = new Set(wrapper.vm.graphData.nodes.map((n: any) => n.id));
      // 3 distinct nodes (a, b, c), 2 edges — all endpoints exist as nodes.
      expect(nodeIds.size).toBe(3);
      expect(wrapper.vm.graphData.edges.length).toBe(2);
      wrapper.vm.graphData.edges.forEach((e: any) => {
        expect(nodeIds.has(e.from)).toBe(true);
        expect(nodeIds.has(e.to)).toBe(true);
      });
    });
  });

  describe("Tree View Custom Tooltips", () => {
    it("should initialize in tree mode when searchObj.meta specifies tree", async () => {
      // beforeEach sets visualizationType = "tree" on mockSearchObj.meta
      wrapper = createWrapper();
      await flushPromises();

      // Component reads visualizationType from searchObj.meta — confirm it's accessible
      expect(wrapper.vm.searchObj.meta.serviceGraphVisualizationType).toBe("tree");
      expect(wrapper.vm.chartData.options.series[0].layout).toBe("orthogonal");
    });

    it("should handle tree mode with empty graph data", async () => {
      // Empty topology now means getCurrentTopology returns empty nodes/edges.
      vi.mocked(serviceGraphService.getCurrentTopology).mockResolvedValue({
        data: { nodes: [], edges: [] },
      } as any);

      // beforeEach already sets visualizationType = "tree"
      wrapper = createWrapper();
      await flushPromises();

      expect(wrapper.vm.graphData.nodes.length).toBe(0);
      expect(wrapper.vm.graphData.edges.length).toBe(0);
    });

    it("should handle switching from tree to graph mode via searchObj.meta", async () => {
      wrapper = createWrapper();
      await flushPromises();

      // Confirm starting in tree mode
      expect(wrapper.vm.searchObj.meta.serviceGraphVisualizationType).toBe("tree");

      // Simulate SearchBar switching to graph mode
      wrapper.vm.searchObj.meta.serviceGraphVisualizationType = "graph";
      await nextTick();

      expect(wrapper.vm.searchObj.meta.serviceGraphVisualizationType).toBe("graph");
    });

    it("skips tooltip hit testing while panning and reuses tree geometry across roam events", async () => {
      wrapper = createWrapper();
      await flushPromises();
      const renderer = wrapper.getComponent({ name: "ChartRenderer" });
      expect(renderer.props("selectDataZoom")).toBe(false);
      const dom = document.createElement("div");
      const zr = { on: vi.fn(), off: vi.fn() };
      const group = {
        transformCoordToLocal: vi.fn((x, y) => [x, y]),
        children: () => [
          {
            type: "bezier-curve",
            shape: { x1: 0, y1: 0, x2: 200, y2: 0, cpx1: 80, cpy1: 0, cpx2: 120, cpy2: 0 },
          },
        ],
      };
      const data = {
        hostModel: { get: () => ({ hideOverlap: true }) },
        count: () => 2,
        getItemLayout: vi.fn((i) => ({ x: 200 * i, y: 0 })),
        getName: (i: number) => (i ? "service-b" : "service-a"),
        getRawDataItem: (i: number) => mockApiResponse.data.nodes[i],
        get: () => 1000,
        getItemGraphicEl: () => ({ parent: group }),
      };
      const chart = {
        getDom: () => dom,
        getModel: () => ({ getSeriesByIndex: () => ({ getData: () => data }) }),
        updateLabelLayout: vi.fn(),
        getZr: () => zr,
        on: vi.fn(),
        off: vi.fn(),
        dispatchAction: vi.fn(),
      };
      wrapper.vm.chartRendererRef = { chart };
      renderer.vm.$emit("finished");
      renderer.vm.$emit("finished");
      expect(chart.dispatchAction).not.toHaveBeenCalled();
      expect(data.getItemLayout).toHaveBeenCalledTimes(2);
      // The tree tooltip's move handler comes after the pan tracker's.
      const move = zr.on.mock.calls.findLast(([event]) => event === "mousemove")![1];
      move({ offsetX: 100, offsetY: 0, event: { buttons: 1 } });
      expect(group.transformCoordToLocal).not.toHaveBeenCalled();
      move({ offsetX: 100, offsetY: 0, event: { buttons: 0 } });
      expect(dom.textContent).toContain("50.00ms");
      move({ offsetX: 200, offsetY: 0, event: { buttons: 0 } });
      expect(dom.textContent).toContain("service-b");
      const roam = chart.on.mock.calls.find(([event]) => event === "treeroam")![1];
      vi.useFakeTimers();
      try {
        roam({ dx: 5, dy: 10 });
        vi.runOnlyPendingTimers();
        expect(chart.updateLabelLayout).not.toHaveBeenCalled();
        roam({ zoom: 1.1 });
        roam({ zoom: 1.2 });
        vi.runOnlyPendingTimers();
        expect(chart.updateLabelLayout).toHaveBeenCalledTimes(1);
        roam({ zoom: 1.3 });
        wrapper.unmount();
        vi.runOnlyPendingTimers();
        expect(chart.updateLabelLayout).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
      expect(zr.off).toHaveBeenCalledWith("mousemove", move);
      expect(dom.children).toHaveLength(0);
    });

    it("renders on canvas at every size, including the Agent Graph", async () => {
      const nodes = Array.from({ length: 250 }, (_, i) => ({ id: String(i), label: String(i) }));
      vi.mocked(serviceGraphService.getCurrentTopology).mockResolvedValue({
        data: { nodes, edges: [] },
      } as any);
      wrapper = createWrapper();
      await flushPromises();
      const renderer = () => wrapper.getComponent({ name: "ChartRenderer" }).props("renderType");
      expect(renderer()).toBe("canvas");
      await wrapper.setProps({ agentHighlight: true });
      expect(renderer()).toBe("canvas");
      wrapper.vm.setSearchFilter("249");
      await nextTick();
      expect(renderer()).toBe("canvas");
    });

    it("restyles hovered links from the rendered options, keeping their curvature", async () => {
      vi.mocked(serviceGraphService.getCurrentTopology).mockResolvedValue({
        data: {
          nodes: [{ id: "a" }, { id: "b" }, { id: "c" }],
          edges: [
            { from: "a", to: "b" },
            { from: "b", to: "a" },
            { from: "b", to: "c" },
          ],
        },
      } as any);
      wrapper = createWrapper({}, { vizType: "graph" });
      await flushPromises();
      const zr = { on: vi.fn(), off: vi.fn() };
      const chart = {
        getDom: () => document.createElement("div"),
        getZr: () => zr,
        on: vi.fn(),
        off: vi.fn(),
        setOption: vi.fn(),
      };
      wrapper.vm.chartRendererRef = { chart };
      wrapper.getComponent({ name: "ChartRenderer" }).vm.$emit("finished");
      const over = chart.on.mock.calls.filter(([event]) => event === "mouseover");
      for (const [, handler] of over) handler({ dataType: "node", data: { id: "c" } });
      const links = chart.setOption.mock.calls.at(-1)[0].series[0].links;
      const style = (from: string, to: string) =>
        links.find((link: any) => link.source === from && link.target === to).lineStyle;
      expect(style("b", "c")).toMatchObject({ type: "dashed", opacity: 1 });
      expect(style("a", "b")).toMatchObject({ type: "solid", opacity: 0.15 });
      expect(Math.abs(style("a", "b").curveness)).toBe(0.2);
    });

    it("pauses graph label overlap while zooming and settles it once the wheel stops", async () => {
      const nodes = Array.from({ length: 40 }, (_, i) => ({ id: `n${i}`, requests: 1 }));
      const edges = nodes.slice(1).map((n) => ({ from: "n0", to: n.id }));
      vi.mocked(serviceGraphService.getCurrentTopology).mockResolvedValue({
        data: { nodes, edges },
      } as any);
      mockSearchObj.meta.serviceGraphLayoutType = "force";
      wrapper = createWrapper({}, { vizType: "graph" });
      await flushPromises();
      const zr = { on: vi.fn(), off: vi.fn() };
      const chart = {
        getDom: () => document.createElement("div"),
        getZr: () => zr,
        on: vi.fn(),
        off: vi.fn(),
        setOption: vi.fn(),
        updateLabelLayout: vi.fn(),
      };
      wrapper.vm.chartRendererRef = { chart };
      vi.useFakeTimers();
      try {
        wrapper.getComponent({ name: "ChartRenderer" }).vm.$emit("finished");
        const roam = chart.on.mock.calls.find(([event]) => event === "graphroam")?.[1];
        const layout = wrapper.vm.chartData.options.series[0].labelLayout;
        expect(layout()).toEqual({ hideOverlap: true });
        roam({ zoom: 1.2 });
        roam({ zoom: 1.2 });
        expect(layout()).toEqual({});
        expect(chart.updateLabelLayout).not.toHaveBeenCalled();
        vi.advanceTimersByTime(100);
        expect(layout()).toEqual({ hideOverlap: true });
        expect(chart.updateLabelLayout).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    describe("label overlap during graph zoom", () => {
      const denseGraph = () => {
        const nodes = Array.from({ length: 40 }, (_, i) => ({ id: `n${i}`, requests: 1 }));
        const edges = nodes.slice(1).map((n) => ({ from: "n0", to: n.id }));
        vi.mocked(serviceGraphService.getCurrentTopology).mockResolvedValue({
          data: { nodes, edges },
        } as any);
        mockSearchObj.meta.serviceGraphLayoutType = "force";
      };
      const mockChart = () => ({
        getDom: () => document.createElement("div"),
        getZr: () => ({ on: vi.fn(), off: vi.fn() }),
        on: vi.fn(),
        off: vi.fn(),
        setOption: vi.fn(),
        dispatchAction: vi.fn(),
        updateLabelLayout: vi.fn(),
        isDisposed: vi.fn(() => false),
      });
      const roamOf = (chart: ReturnType<typeof mockChart>) =>
        chart.on.mock.calls.find(([event]) => event === "graphroam")![1];

      it("pauses overlap hiding through ECharts' own roam action and settles it after", async () => {
        denseGraph();
        wrapper = createWrapper({}, { vizType: "graph" });
        await flushPromises();
        const chart = echarts.init(null as any, null, {
          renderer: "svg",
          ssr: true,
          width: 1200,
          height: 700,
        });
        vi.useFakeTimers();
        try {
          const series = wrapper.vm.chartData.options.series[0];
          const layout = vi.fn(series.labelLayout);
          chart.setOption({
            ...wrapper.vm.chartData.options,
            series: [{ ...series, labelLayout: layout }],
          });
          // SSR charts have no DOM for the hover tooltip to attach to.
          vi.spyOn(chart, "getDom").mockReturnValue(document.createElement("div"));
          wrapper.vm.chartRendererRef = { chart };
          wrapper.getComponent({ name: "ChartRenderer" }).vm.$emit("finished");
          const relayout = vi.spyOn(chart, "updateLabelLayout");
          const zoom = () =>
            chart.dispatchAction({
              type: "graphRoam",
              seriesIndex: 0,
              zoom: 1.1,
              originX: 600,
              originY: 350,
            });
          zoom();
          layout.mockClear();
          zoom();
          expect(layout).toHaveBeenCalled();
          expect(layout.mock.results.every(({ value }) => Object.keys(value).length === 0)).toBe(
            true,
          );
          expect(relayout).not.toHaveBeenCalled();
          vi.advanceTimersByTime(100);
          expect(relayout).toHaveBeenCalledTimes(1);
          expect(layout.mock.results.at(-1)?.value).toEqual({ hideOverlap: true });
        } finally {
          vi.useRealTimers();
          chart.dispose();
        }
      });

      it("pauses the gate of the current options after a rebuild that keeps the chart", async () => {
        denseGraph();
        wrapper = createWrapper({}, { vizType: "graph" });
        await flushPromises();
        const chart = mockChart();
        wrapper.vm.chartRendererRef = { chart };
        wrapper.getComponent({ name: "ChartRenderer" }).vm.$emit("finished");
        await wrapper.setProps({ agentHighlight: true });
        const layout = wrapper.vm.chartData.options.series[0].labelLayout;
        vi.useFakeTimers();
        try {
          roamOf(chart)({ zoom: 1.2 });
          expect(layout()).toEqual({});
          vi.advanceTimersByTime(100);
          expect(layout()).toEqual({ hideOverlap: true });
        } finally {
          vi.useRealTimers();
        }
      });

      it("re-runs the focus label pass after zoom on a sparse graph with no overlap gate", async () => {
        wrapper = createWrapper({}, { vizType: "graph" });
        await flushPromises();
        expect(wrapper.vm.chartData.labelOverlap).toBeUndefined();
        const chart = mockChart();
        wrapper.vm.chartRendererRef = { chart };
        wrapper.getComponent({ name: "ChartRenderer" }).vm.$emit("finished");
        vi.mocked(restoreFocusLabels).mockClear();
        vi.mocked(showFocusLabels).mockClear();
        vi.useFakeTimers();
        try {
          roamOf(chart)({ zoom: 1.5 });
          expect(showFocusLabels).not.toHaveBeenCalled();
          vi.advanceTimersByTime(100);
          expect(restoreFocusLabels).toHaveBeenCalledTimes(1);
          expect(showFocusLabels).toHaveBeenCalledTimes(1);
          expect(chart.updateLabelLayout).not.toHaveBeenCalled();
        } finally {
          vi.useRealTimers();
        }
      });

      it("keeps the labels the focus pass hid across a resize, so the next pass puts them back", async () => {
        wrapper = createWrapper({}, { vizType: "graph" });
        await flushPromises();
        const chart = { ...mockChart(), getWidth: vi.fn(() => 800), getHeight: () => 600 };
        wrapper.vm.chartRendererRef = { chart };
        const label = { attr: vi.fn() };
        vi.mocked(showFocusLabels).mockImplementationOnce((_chart, _focus, labels) => {
          labels.hidden.add(label);
        });
        const emitFinished = () =>
          wrapper.getComponent({ name: "ChartRenderer" }).vm.$emit("finished");
        emitFinished();
        chart.getWidth.mockReturnValue(900);
        emitFinished();
        expect(label.attr).toHaveBeenCalledWith("ignore", false);
      });

      it("drops pending label work when the chart is deactivated or disposed", async () => {
        denseGraph();
        const shown = ref(true);
        const Host = defineComponent({
          setup: () => () =>
            h(KeepAlive, null, [shown.value ? h(ServiceGraph, { vizType: "graph" }) : h("div")]),
        });
        wrapper = createWrapper({}, {}, { component: Host });
        await flushPromises();
        const graph = wrapper.findComponent(ServiceGraph);
        const emitFinished = () =>
          graph.getComponent({ name: "ChartRenderer" }).vm.$emit("finished");
        vi.useFakeTimers();
        try {
          const chart = mockChart();
          (graph.vm as any).chartRendererRef = { chart };
          emitFinished();
          roamOf(chart)({ zoom: 1.2 });
          shown.value = false;
          await nextTick();
          vi.advanceTimersByTime(100);
          expect(chart.updateLabelLayout).not.toHaveBeenCalled();

          shown.value = true;
          await nextTick();
          const next = mockChart();
          (graph.vm as any).chartRendererRef = { chart: next };
          emitFinished();
          roamOf(next)({ zoom: 1.2 });
          next.isDisposed.mockReturnValue(true);
          vi.advanceTimersByTime(100);
          expect(next.updateLabelLayout).not.toHaveBeenCalled();
        } finally {
          vi.useRealTimers();
        }
      });
    });

    it("leaves large graph hover to the click focus, without dimming or replacing links", async () => {
      const nodes = Array.from({ length: 201 }, (_, i) => ({
        id: String(i),
        label: String(i),
        requests: 1,
        errors: 0,
      }));
      const edges = nodes
        .slice(1)
        .map((n) => ({ from: "0", to: n.id, total_requests: 1, failed_requests: 0 }));
      vi.mocked(serviceGraphService.getCurrentTopology).mockResolvedValue({
        data: { nodes, edges },
      } as any);
      wrapper = createWrapper({}, { vizType: "graph" });
      await flushPromises();
      const renderer = wrapper.getComponent({ name: "ChartRenderer" });
      const zr = { on: vi.fn(), off: vi.fn() };
      const chart = {
        getDom: () => document.createElement("div"),
        getZr: () => zr,
        on: vi.fn(),
        off: vi.fn(),
        setOption: vi.fn(),
      };
      wrapper.vm.chartRendererRef = { chart };
      renderer.vm.$emit("finished");
      expect(wrapper.vm.chartData.options.series[0].emphasis.focus).toBe("none");
      const handlers = chart.on.mock.calls.filter(([event]) => event === "mouseover");
      expect(handlers.length).toBeGreaterThan(0);
      for (const [, handler] of handlers) handler({ dataType: "node", data: nodes[0] });
      expect(chart.setOption).not.toHaveBeenCalled();
    });

    it("should cleanup tooltip handlers when switching modes via searchObj.meta", async () => {
      wrapper = createWrapper();
      await flushPromises();

      const initialKey = wrapper.vm.chartKey;
      wrapper.vm.chartKey++;
      await nextTick();

      expect(wrapper.vm.chartKey).toBe(initialKey + 1);

      // Switch back to graph via shared meta
      wrapper.vm.searchObj.meta.serviceGraphVisualizationType = "graph";
      await nextTick();

      // Verify mode switched without errors
      expect(wrapper.vm.searchObj.meta.serviceGraphVisualizationType).toBe("graph");
    });

    it("should handle node click in tree mode to open side panel", async () => {
      // beforeEach sets visualizationType = "tree" via mockSearchObj.meta
      wrapper = createWrapper();
      await flushPromises();

      // Tree node clicks use params.componentType === "series". Node labels now
      // come from the traces topology (label === id, e.g. "service-a").
      const nodeClickParams = {
        componentType: "series",
        data: {
          name: wrapper.vm.graphData.nodes[0].label,
        },
      };

      wrapper.vm.handleNodeClick(nodeClickParams);
      await nextTick();

      expect(wrapper.vm.showSidePanel).toBe(true);
      expect(wrapper.vm.selectedNode).toBeTruthy();
    });

    it("should close side panel when clicking same node twice in tree mode", async () => {
      // beforeEach sets visualizationType = "tree" via mockSearchObj.meta
      wrapper = createWrapper();
      await flushPromises();

      const nodeData = wrapper.vm.graphData.nodes[0];

      // First click - opens panel
      wrapper.vm.selectedNode = nodeData;
      wrapper.vm.showSidePanel = true;

      // Second click - closes panel
      const nodeClickParams = {
        componentType: "series",
        data: { name: nodeData.label },
      };

      wrapper.vm.handleNodeClick(nodeClickParams);
      await nextTick();

      expect(wrapper.vm.showSidePanel).toBe(false);
      expect(wrapper.vm.selectedNode).toBeNull();
    });

    it("should handle node click with missing node data in tree mode", async () => {
      // beforeEach sets visualizationType = "tree" via mockSearchObj.meta
      wrapper = createWrapper();
      await flushPromises();

      const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});

      // Click with a name that doesn't exist in graphData
      const nodeClickParams = {
        componentType: "series",
        data: { name: "non-existent-service" },
      };

      wrapper.vm.handleNodeClick(nodeClickParams);
      await nextTick();

      expect(consoleWarn).toHaveBeenCalledWith(
        "[ServiceGraph] Could not find node data for:",
        "non-existent-service",
      );

      consoleWarn.mockRestore();
    });

    it("should use the orthogonal layout in tree mode", async () => {
      // beforeEach sets visualizationType = "tree" on mockSearchObj.meta
      wrapper = createWrapper();
      await flushPromises();

      const chartData = wrapper.vm.chartData;
      expect(chartData.options).toBeDefined();
      expect(chartData.options.series[0].layout).toBe("orthogonal");
    });

    it("should set tree bounds for horizontal layout", async () => {
      // beforeEach sets layoutType = "horizontal" on mockSearchObj.meta
      wrapper = createWrapper();
      await flushPromises();

      const series = wrapper.vm.chartData.options.series[0];
      expect(series.left).toBe("3%");
      expect(series.right).toBe("20%");
      expect(series.top).toBe("2%");
      expect(series.bottom).toBe("2%");
    });

    it("should set tree bounds for vertical layout", async () => {
      // Mutate searchObj.meta before mount so chartData computed uses vertical bounds
      mockSearchObj.meta.serviceGraphLayoutType = "vertical";

      wrapper = createWrapper();
      await flushPromises();

      const series = wrapper.vm.chartData.options.series[0];
      expect(series.left).toBe("2%");
      expect(series.right).toBe("2%");
      expect(series.top).toBe("8%");
      expect(series.bottom).toBe("8%");
    });

    it("should use right label positioning for tree nodes in horizontal layout", async () => {
      // beforeEach sets visualizationType = "tree", layoutType = "horizontal"
      wrapper = createWrapper();
      await flushPromises();

      const series = wrapper.vm.chartData.options.series[0];
      expect(series.label.position).toBe("right");
    });
  });

  describe("widen-range emit and live time range fix", () => {
    it("should use fresh timestamps from getEffectiveTimeRange for relative ranges", async () => {
      wrapper = createWrapper();
      await flushPromises();

      vi.mocked(serviceGraphService.getCurrentTopology).mockClear();

      const freshStart = 9999;
      const freshEnd = 9999 + 900;
      mockGetEffectiveTimeRange.mockReturnValueOnce({
        startTime: freshStart,
        endTime: freshEnd,
      });

      wrapper.vm.searchObj.data.datetime.type = "relative";
      wrapper.vm.searchObj.data.datetime.relativeTimePeriod = "15m";

      await wrapper.vm.loadServiceGraph();
      await flushPromises();

      expect(mockGetEffectiveTimeRange).toHaveBeenCalledWith(
        expect.objectContaining({ type: "relative", relativeTimePeriod: "15m" }),
      );
      expect(serviceGraphService.getCurrentTopology).toHaveBeenCalledWith(
        "test-org",
        expect.objectContaining({
          startTime: freshStart,
          endTime: freshEnd,
        }),
      );
    });

    it("should pass absolute dt.startTime/endTime through getEffectiveTimeRange", async () => {
      wrapper = createWrapper();
      await flushPromises();

      vi.mocked(serviceGraphService.getCurrentTopology).mockClear();

      wrapper.vm.searchObj.data.datetime.type = "absolute";
      wrapper.vm.searchObj.data.datetime.startTime = 1111;
      wrapper.vm.searchObj.data.datetime.endTime = 2222;

      await wrapper.vm.loadServiceGraph();
      await flushPromises();

      expect(mockGetEffectiveTimeRange).toHaveBeenCalledWith(
        expect.objectContaining({ type: "absolute", startTime: 1111, endTime: 2222 }),
      );
      expect(serviceGraphService.getCurrentTopology).toHaveBeenCalledWith(
        "test-org",
        expect.objectContaining({
          startTime: 1111,
          endTime: 2222,
        }),
      );
    });
  });

  describe("Live Time Range Computation", () => {
    it("should use getEffectiveTimeRange when datetime type is relative", async () => {
      wrapper = createWrapper();
      await flushPromises();
      vi.mocked(serviceGraphService.getCurrentTopology).mockClear();
      mockGetEffectiveTimeRange.mockReturnValueOnce({
        startTime: 111111,
        endTime: 222222,
      });

      mockSearchObj.data.datetime.relativeTimePeriod = "7d";
      mockSearchObj.data.datetime.type = "relative";
      await flushPromises();

      expect(mockGetEffectiveTimeRange).toHaveBeenCalledWith(
        expect.objectContaining({ relativeTimePeriod: "7d" }),
      );
      expect(serviceGraphService.getCurrentTopology).toHaveBeenCalledWith(
        "test-org",
        expect.objectContaining({ startTime: 111111, endTime: 222222 }),
      );
    });

    it("should use whatever getEffectiveTimeRange returns (fallback logic is inside utility)", async () => {
      wrapper = createWrapper();
      await flushPromises();
      vi.mocked(serviceGraphService.getCurrentTopology).mockClear();

      const fallbackStart = 555;
      const fallbackEnd = 666;
      mockGetEffectiveTimeRange.mockReturnValueOnce({
        startTime: fallbackStart,
        endTime: fallbackEnd,
      });

      mockSearchObj.data.datetime.relativeTimePeriod = "1h";
      await flushPromises();

      expect(serviceGraphService.getCurrentTopology).toHaveBeenCalledWith(
        "test-org",
        expect.objectContaining({
          startTime: fallbackStart,
          endTime: fallbackEnd,
        }),
      );
    });

    it("should pass absolute dt values through getEffectiveTimeRange", async () => {
      wrapper = createWrapper();
      await flushPromises();
      vi.mocked(serviceGraphService.getCurrentTopology).mockClear();

      const absStart = 86400000;
      const absEnd = 86400000 + 3600000;
      mockSearchObj.data.datetime.type = "absolute";
      mockSearchObj.data.datetime.startTime = absStart;
      mockSearchObj.data.datetime.endTime = absEnd;
      await flushPromises();

      expect(serviceGraphService.getCurrentTopology).toHaveBeenCalledWith(
        "test-org",
        expect.objectContaining({ startTime: absStart, endTime: absEnd }),
      );
    });
  });

  describe("legend kind counts", () => {
    it("counts the RAW topology by kind (not the collapsed view)", async () => {
      const wrapper = createWrapper();
      await flushPromises();
      // kindCounts reads graphData (the true backend topology), and skips
      // boundary/group nodes, so the legend is stable regardless of collapse.
      wrapper.vm.graphData = {
        nodes: [
          { id: "a", label: "a", requests: 1, errors: 0 },
          { id: "b", label: "b", requests: 1, errors: 0, service_type: "database" },
          { id: "c", label: "c", requests: 1, errors: 0, service_type: "external" },
          // a collapsed boundary node must NOT be counted as one database
          {
            id: "__group_database",
            label: "Database (3)",
            requests: 3,
            errors: 0,
            service_type: "database",
            is_group: true,
            member_count: 3,
          },
        ],
        edges: [],
      };
      await flushPromises();
      expect(wrapper.vm.kindCounts).toEqual({
        service: 1,
        database: 1,
        queue: 0,
        external: 1,
        rpc: 0,
        agent: 0,
        tool: 0,
        model: 0,
      });
    });

    it("shows health matches against the full inventory including agents, tools and models", async () => {
      vi.mocked(serviceGraphService.getCurrentTopology).mockResolvedValueOnce({
        data: {
          nodes: [
            { id: "api" },
            { id: "agent", service_type: "agent" },
            { id: "tool", service_type: "tool", error_rate: 20 },
            { id: "model", service_type: "model" },
          ],
          edges: [],
        },
      } as any);
      wrapper = createWrapper();
      await flushPromises();
      const count = wrapper.get('[data-test="service-graph-entity-count"]');
      expect(count.text()).toMatch(/^4/);
      await wrapper.get('[data-test="sg-legend-critical"]').trigger("click");
      expect(count.text()).toMatch(/^1 \/ 4/);
      expect(wrapper.vm.totalEntities).toBe(4);
    });

    it("sums every kind into totalEntities for the header inventory chip", async () => {
      const wrapper = createWrapper();
      await flushPromises();
      wrapper.vm.graphData = {
        nodes: [
          { id: "a", label: "a", requests: 1, errors: 0 },
          { id: "b", label: "b", requests: 1, errors: 0, service_type: "database" },
          { id: "c", label: "c", requests: 1, errors: 0, service_type: "external" },
          { id: "d", label: "d", requests: 1, errors: 0, service_type: "queue" },
          // group nodes are excluded (kindCounts skips them), so total = 4
          {
            id: "__group_external",
            label: "External (5)",
            requests: 5,
            errors: 0,
            service_type: "external",
            is_group: true,
            member_count: 5,
          },
        ],
        edges: [],
      };
      await flushPromises();
      expect(wrapper.vm.totalEntities).toBe(4);
    });

    it("exposes kindRows with counts; only dependency kinds are toggleable", async () => {
      const wrapper = createWrapper();
      await flushPromises();
      wrapper.vm.graphData = {
        nodes: [
          { id: "a", label: "a", requests: 1, errors: 0 },
          { id: "b", label: "b", requests: 1, errors: 0, service_type: "database" },
        ],
        edges: [],
      };
      await flushPromises();
      const rows = wrapper.vm.kindRows;
      const service = rows.find((r: any) => r.key === "service");
      const database = rows.find((r: any) => r.key === "database");
      // Services are the graph spine — always shown, never a toggle.
      expect(service).toMatchObject({ label: "Services", count: 1, toggleable: false });
      // Dependency kinds carry a live count and can be hidden.
      expect(database).toMatchObject({ label: "Datastores", count: 1, toggleable: true });
    });
  });

  describe("topology from traces", () => {
    it("sorts nodes + edges deterministically at ingest (same topology → same graph)", async () => {
      // The backend does not guarantee node/edge order, and the layouts are
      // order-sensitive — so ingest must sort, or the same topology renders a
      // different graph each fetch. Feed an UNSORTED topology and assert the
      // stored graphData comes out in a stable, sorted order.
      vi.mocked(serviceGraphService.getCurrentTopology).mockResolvedValue({
        data: {
          nodes: [
            { id: "gamma", label: "gamma", requests: 1, errors: 0 },
            { id: "alpha", label: "alpha", requests: 1, errors: 0 },
            { id: "beta", label: "beta", requests: 1, errors: 0 },
          ],
          edges: [
            { from: "gamma", to: "alpha", total_requests: 1, failed_requests: 0 },
            { from: "alpha", to: "beta", total_requests: 1, failed_requests: 0 },
            { from: "alpha", to: "gamma", total_requests: 1, failed_requests: 0 },
          ],
        },
      } as any);

      const wrapper = createWrapper();
      await flushPromises();
      await wrapper.vm.loadServiceGraph();
      await flushPromises();

      // Nodes sorted by id.
      expect(wrapper.vm.graphData.nodes.map((n: any) => n.id)).toEqual(["alpha", "beta", "gamma"]);
      // Edges sorted by (from, to).
      expect(wrapper.vm.graphData.edges.map((e: any) => `${e.from}->${e.to}`)).toEqual([
        "alpha->beta",
        "alpha->gamma",
        "gamma->alpha",
      ]);
    });

    it("builds a typed inferred node from the traces queries", async () => {
      // The backend now returns a fully classified topology; a database-typed
      // node arrives with service_type set and is used directly.
      vi.mocked(serviceGraphService.getCurrentTopology).mockResolvedValue({
        data: {
          nodes: [
            { id: "cart", label: "cart", requests: 10, errors: 0 },
            {
              id: "valkey",
              label: "valkey",
              requests: 10,
              errors: 0,
              service_type: "database",
            },
          ],
          edges: [
            {
              from: "cart",
              to: "valkey",
              total_requests: 10,
              failed_requests: 0,
              error_rate: 0,
              p50_latency_ns: 0,
              p95_latency_ns: 0,
              p99_latency_ns: 0,
              connection_type: "database",
            },
          ],
        },
      } as any);

      const wrapper = createWrapper();
      await flushPromises();
      // Force a fresh load now that mocks are in place (mount may have run first).
      await wrapper.vm.loadServiceGraph();
      await flushPromises();

      const valkey = wrapper.vm.graphData.nodes.find((n: any) => n.id === "valkey");
      expect(valkey).toBeTruthy();
      expect(valkey.service_type).toBe("database");
    });
  });

  describe("adaptive collapse", () => {
    it("collapses inferred deps when node count exceeds threshold", async () => {
      const wrapper = createWrapper();
      await flushPromises();
      const exts = Array.from({ length: 8 }, (_, i) => ({
        id: `ext${i}`,
        label: `ext${i}`,
        requests: 1,
        errors: 0,
        service_type: "external",
      }));
      vi.mocked(serviceGraphService.getCurrentTopology).mockResolvedValue({
        data: {
          nodes: [{ id: "svc", label: "svc", requests: 1, errors: 0 }, ...exts],
          edges: exts.map((e) => ({
            from: "svc",
            to: e.id,
            total_requests: 1,
            failed_requests: 0,
          })),
        },
      } as any);
      wrapper.vm.collapseThreshold = 5; // force collapse
      await wrapper.vm.loadServiceGraph();
      await flushPromises();
      const ids = wrapper.vm.filteredGraphData.nodes.map((n: any) => n.id);
      // Per-caller boundary node: svc's externals collapse into svc's own group.
      expect(ids).toContain("__group_external__svc");
      expect(ids).not.toContain("ext0");
    });

    it("expands ONLY the clicked group (by boundary id) via toggleGroupExpansion", async () => {
      const wrapper = createWrapper();
      await flushPromises();
      // Per-group: the FULL boundary id is toggled, not the kind — so one
      // caller's group expands without expanding every group of that kind.
      wrapper.vm.toggleGroupExpansion("__group_external__payment");
      await flushPromises();
      expect(wrapper.vm.expandedGroups.has("__group_external__payment")).toBe(true);
      // A different caller's external group stays untouched.
      expect(wrapper.vm.expandedGroups.has("__group_external__product")).toBe(false);
      wrapper.vm.toggleGroupExpansion("__group_external__payment");
      expect(wrapper.vm.expandedGroups.has("__group_external__payment")).toBe(false);
    });

    it("clicking a collapsed boundary node toggles that specific group (graph params)", async () => {
      const wrapper = createWrapper();
      await flushPromises();
      // ECharts graph-view click: data has the full boundary id + is_group.
      wrapper.vm.handleNodeClick({
        dataType: "node",
        data: {
          id: "__group_external__payment",
          is_group: true,
          service_type: "external",
        },
      });
      expect(wrapper.vm.expandedGroups.has("__group_external__payment")).toBe(true);
      // Side panel must NOT open for a group node.
      expect(wrapper.vm.showSidePanel).toBe(false);
    });

    it("clicking a collapsed boundary node toggles that specific group (tree params)", async () => {
      const wrapper = createWrapper();
      await flushPromises();
      // ECharts tree-view click: data carries id (name is the label).
      wrapper.vm.handleNodeClick({
        componentType: "series",
        data: {
          id: "__group_rpc__api-gateway",
          name: "Rpc (3)",
          is_group: true,
          service_type: "rpc",
        },
      });
      expect(wrapper.vm.expandedGroups.has("__group_rpc__api-gateway")).toBe(true);
    });

    it("switches collapse mode", async () => {
      const wrapper = createWrapper();
      await flushPromises();
      wrapper.vm.setCollapseMode("expanded");
      expect(wrapper.vm.collapseMode).toBe("expanded");
    });

    it("zoom in/out adjust the series zoom from the CURRENT level; fit recreates", async () => {
      const wrapper = createWrapper();
      await flushPromises();

      // Stub an ECharts instance whose live zoom is read via getOption and
      // written via setOption. The buttons read the current zoom first so they
      // stay in sync with wheel zoom.
      let liveZoom = 1;
      const setOptionCalls: any[] = [];
      (wrapper.vm as any).chartRendererRef = {
        chart: {
          getOption: () => ({ series: [{ zoom: liveZoom }] }),
          setOption: (opt: any) => {
            setOptionCalls.push(opt);
            liveZoom = opt.series[0].zoom; // reflect the write back
          },
        },
      };

      // Zoom in → series zoom increases above 1.
      wrapper.vm.zoomIn();
      expect(setOptionCalls.at(-1).series[0].zoom).toBeGreaterThan(1);
      const afterIn = setOptionCalls.at(-1).series[0].zoom;

      // Zoom out → adjusts from the (now zoomed-in) live level, so it decreases.
      wrapper.vm.zoomOut();
      expect(setOptionCalls.at(-1).series[0].zoom).toBeLessThan(afterIn);

      // Zoom is clamped — many zoom-outs never go below the floor.
      for (let i = 0; i < 30; i++) wrapper.vm.zoomOut();
      expect(setOptionCalls.at(-1).series[0].zoom).toBeGreaterThanOrEqual(0.4);

      // Fit-to-screen recreates the chart (bumps chartKey) to re-fit at zoom 1.
      const keyBefore = wrapper.vm.chartKey;
      wrapper.vm.fitToScreen();
      expect(wrapper.vm.chartKey).toBeGreaterThan(keyBefore);
    });

    it("hides a kind via the visibility toggle", async () => {
      const wrapper = createWrapper();
      await flushPromises();
      wrapper.vm.toggleKindVisibility("external");
      expect(wrapper.vm.hiddenKinds.has("external")).toBe(true);
    });

    it("shows a filter-active dot on the Show types button when any type is hidden", async () => {
      const wrapper = createWrapper();
      await flushPromises();

      const dotSelector = '[data-test="service-graph-active-filter-indicator"]';

      // No types hidden → no dot, count 0.
      expect(wrapper.vm.activeFilterCount).toBe(0);
      expect(wrapper.find(dotSelector).exists()).toBe(false);

      // Hide a type → dot appears so the user knows the graph is filtered
      // (entities withheld) rather than simply empty. A plain dot (not a count)
      // avoids the "N shown vs N hidden" ambiguity.
      wrapper.vm.toggleKindVisibility("external");
      await flushPromises();

      expect(wrapper.vm.activeFilterCount).toBe(1);
      expect(wrapper.find(dotSelector).exists()).toBe(true);

      // Un-hide → dot disappears.
      wrapper.vm.toggleKindVisibility("external");
      await flushPromises();
      expect(wrapper.vm.activeFilterCount).toBe(0);
      expect(wrapper.find(dotSelector).exists()).toBe(false);
    });

    it("renders the compact Density dropdown trigger", async () => {
      const wrapper = createWrapper();
      await flushPromises();
      // The controls live inside a dropdown; only the trigger is always in the
      // toolbar (keeps it compact). The mode/kind setters are covered above.
      expect(wrapper.find('[data-test="service-graph-density-btn"]').exists()).toBe(true);
    });
  });

  describe("node side panel time range", () => {
    const MINUTE = 60 * 1000;
    const windowEndingAt = (iso: string, minutes = 15) => ({
      startTime: Date.parse(iso) - minutes * MINUTE,
      endTime: Date.parse(iso),
    });
    const panelRange = () =>
      wrapper.findComponent({ name: "ServiceGraphSidePanel" }).props("timeRange");
    const openFirstNode = async () => {
      wrapper.vm.handleNodeClick({ dataType: "node", data: wrapper.vm.graphData.nodes[0] });
      await flushPromises();
    };
    const holdNextTopologyCall = () => {
      let settle!: (v: unknown) => void;
      vi.mocked(serviceGraphService.getCurrentTopology).mockImplementationOnce(
        () => new Promise((resolve) => (settle = resolve)) as any,
      );
      return () => settle(mockApiResponse);
    };

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-11-19T10:00:00Z"));
      mockGetEffectiveTimeRange.mockImplementation((dt: any) =>
        dt?.type === "relative"
          ? {
              startTime: Date.now() - (dt.relativeTimePeriod === "1h" ? 60 : 15) * MINUTE,
              endTime: Date.now(),
            }
          : { startTime: dt.startTime, endTime: dt.endTime },
      );
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it("gives the panel the graph's load window even after time has passed", async () => {
      wrapper = createWrapper();
      await flushPromises();

      vi.setSystemTime(new Date("2026-11-19T10:10:00Z"));
      await openFirstNode();

      expect(panelRange()).toEqual(windowEndingAt("2026-11-19T10:00:00Z"));
    });

    it("moves graph and panel together on a refresh and on a range change", async () => {
      wrapper = createWrapper();
      await flushPromises();
      await openFirstNode();

      vi.setSystemTime(new Date("2026-11-19T10:05:00Z"));
      vi.mocked(serviceGraphService.getCurrentTopology).mockClear();
      await wrapper.vm.loadServiceGraph();
      expect(serviceGraphService.getCurrentTopology).toHaveBeenCalledWith(
        "test-org",
        expect.objectContaining(windowEndingAt("2026-11-19T10:05:00Z")),
      );
      expect(panelRange()).toEqual(windowEndingAt("2026-11-19T10:05:00Z"));

      vi.setSystemTime(new Date("2026-11-19T10:07:00Z"));
      mockSearchObj.data.datetime.relativeTimePeriod = "1h";
      await flushPromises();
      expect(serviceGraphService.getCurrentTopology).toHaveBeenCalledWith(
        "test-org",
        expect.objectContaining(windowEndingAt("2026-11-19T10:07:00Z", 60)),
      );
      expect(panelRange()).toEqual(windowEndingAt("2026-11-19T10:07:00Z", 60));
    });

    it("moves graph and panel together when the embedding page changes its range", async () => {
      wrapper = createWrapper({}, { timeRange: { startTime: 5000000, endTime: 9000000 } });
      await flushPromises();
      await openFirstNode();

      const nextRange = { startTime: 6000000, endTime: 9500000 };
      await wrapper.setProps({ timeRange: nextRange });
      await flushPromises();

      expect(serviceGraphService.getCurrentTopology).toHaveBeenLastCalledWith(
        "test-org",
        expect.objectContaining(nextRange),
      );
      expect(panelRange()).toEqual(nextRange);
    });

    it("reloads once a load settles when its inputs changed during it", async () => {
      wrapper = createWrapper();
      await flushPromises();
      await openFirstNode();

      vi.mocked(serviceGraphService.getCurrentTopology).mockClear();
      const settleFirst = holdNextTopologyCall();
      vi.setSystemTime(new Date("2026-11-19T10:05:00Z"));
      const firstLoad = wrapper.vm.loadServiceGraph();
      await flushPromises();

      vi.setSystemTime(new Date("2026-11-19T10:06:00Z"));
      await wrapper.setProps({ streamFilter: "stream2" });
      await flushPromises();
      expect(serviceGraphService.getCurrentTopology).toHaveBeenCalledTimes(1);

      settleFirst();
      await firstLoad;
      await flushPromises();

      expect(serviceGraphService.getCurrentTopology).toHaveBeenCalledTimes(2);
      expect(serviceGraphService.getCurrentTopology).toHaveBeenLastCalledWith(
        "test-org",
        expect.objectContaining({
          streamName: "stream2",
          ...windowEndingAt("2026-11-19T10:06:00Z"),
        }),
      );
      expect(panelRange()).toEqual(windowEndingAt("2026-11-19T10:06:00Z"));
    });

    it("folds a refresh made during a load into that load when nothing changed", async () => {
      wrapper = createWrapper();
      await flushPromises();

      vi.mocked(serviceGraphService.getCurrentTopology).mockClear();
      const settleFirst = holdNextTopologyCall();
      const firstLoad = wrapper.vm.loadServiceGraph();
      await flushPromises();
      await wrapper.vm.loadServiceGraph();

      settleFirst();
      await firstLoad;
      await flushPromises();

      expect(serviceGraphService.getCurrentTopology).toHaveBeenCalledTimes(1);
    });

    it("does not start another load after it unmounts", async () => {
      wrapper = createWrapper();
      await flushPromises();

      vi.mocked(serviceGraphService.getCurrentTopology).mockClear();
      const settleFirst = holdNextTopologyCall();
      const firstLoad = wrapper.vm.loadServiceGraph();
      await flushPromises();
      await wrapper.setProps({ streamFilter: "stream2" });
      wrapper.unmount();

      settleFirst();
      await firstLoad;
      await flushPromises();

      expect(serviceGraphService.getCurrentTopology).toHaveBeenCalledTimes(1);
      wrapper = undefined as any;
    });

    it("keeps the last loaded window for the panel when a reload fails", async () => {
      wrapper = createWrapper();
      await flushPromises();

      vi.mocked(serviceGraphService.getCurrentTopology).mockRejectedValueOnce(new Error("boom"));
      vi.setSystemTime(new Date("2026-11-19T10:05:00Z"));
      await wrapper.vm.loadServiceGraph();

      // The panel is not rendered while the error state shows, so read the window it will reopen with.
      expect(wrapper.vm.error).toBeTruthy();
      expect(wrapper.vm.sidePanelTimeRange).toEqual(windowEndingAt("2026-11-19T10:00:00Z"));
    });

    it("passes an absolute range through unchanged", async () => {
      mockSearchObj.data.datetime.type = "absolute";
      mockSearchObj.data.datetime.startTime = 1000;
      mockSearchObj.data.datetime.endTime = 2000;
      wrapper = createWrapper();
      await flushPromises();

      wrapper.vm.handleNodeClick({ dataType: "node", data: wrapper.vm.graphData.nodes[0] });
      await flushPromises();

      const panel = wrapper.findComponent({ name: "ServiceGraphSidePanel" });
      expect(panel.props("timeRange")).toEqual({ startTime: 1000, endTime: 2000 });
    });

    it("uses the embedding page's timeRange over the traces datetime", async () => {
      const pageRange = { startTime: 5000000, endTime: 9000000 };
      wrapper = createWrapper({}, { timeRange: pageRange });
      await flushPromises();

      wrapper.vm.handleNodeClick({ dataType: "node", data: wrapper.vm.graphData.nodes[0] });
      await flushPromises();

      const panel = wrapper.findComponent({ name: "ServiceGraphSidePanel" });
      expect(panel.props("timeRange")).toEqual(pageRange);
    });
  });

  describe("node side panel after a reload", () => {
    const topologyWith = (nodes: Record<string, unknown>[]) =>
      ({ data: { nodes, edges: [] } }) as any;

    // A node click opens the panel through the route, so the route must carry what the router was given.
    beforeEach(() => {
      const follow = ({ query }: { query: Record<string, string> }) => {
        mockRoute.query = query;
      };
      mockRouterPush.mockImplementation(follow);
      mockRouterReplace.mockImplementation(follow);
    });

    it("gives the open panel the refreshed node instead of the click-time snapshot", async () => {
      wrapper = createWrapper();
      await flushPromises();
      wrapper.vm.handleNodeClick({
        dataType: "node",
        data: { id: "service-a", name: "service-a", value: 1000, errors: 10 },
      });
      await flushPromises();

      vi.mocked(serviceGraphService.getCurrentTopology).mockResolvedValue(
        topologyWith([
          { id: "service-a", label: "service-a", requests: 1000, errors: 200, error_rate: 20 },
        ]),
      );
      await wrapper.vm.loadServiceGraph();
      await flushPromises();

      expect(wrapper.vm.showSidePanel).toBe(true);
      const panel = wrapper.findComponent({ name: "ServiceGraphSidePanel" });
      expect(panel.props("selectedNode")).toMatchObject({
        id: "service-a",
        errors: 200,
        error_rate: 20,
      });
    });

    it("closes the panel when the reload no longer returns the node", async () => {
      wrapper = createWrapper();
      await flushPromises();
      wrapper.vm.handleNodeClick({ dataType: "node", data: wrapper.vm.graphData.nodes[0] });
      expect(wrapper.vm.showSidePanel).toBe(true);

      vi.mocked(serviceGraphService.getCurrentTopology).mockResolvedValue(
        topologyWith([{ id: "service-z", label: "service-z", requests: 5, errors: 0 }]),
      );
      await wrapper.vm.loadServiceGraph();
      await flushPromises();

      expect(wrapper.vm.showSidePanel).toBe(false);
    });
  });

  describe("panel deep link", () => {
    const deferTopology = () => {
      const pending: Array<() => void> = [];
      const hits = {
        data: {
          hits: [
            { client: null, server: "service-a", total_requests: 1000, errors: 10 },
            { client: "service-a", server: "service-b", total_requests: 1000, errors: 10 },
          ],
        },
      };
      vi.mocked(searchService.search).mockImplementation(
        () => new Promise((resolve) => pending.push(() => resolve(hits as any))) as any,
      );
      vi.mocked(serviceGraphService.getCurrentTopology).mockImplementation(
        () => new Promise((resolve) => pending.push(() => resolve(mockApiResponse as any))) as any,
      );
      return () => pending.splice(0).forEach((release) => release());
    };

    it("opens the panel from a refreshed panel=versions link once the nodes load", async () => {
      mockRoute.query = { panel: "versions", panelSvc: "service-b", panelWhere: "k8s:c1/shop" };
      const release = deferTopology();
      wrapper = createWrapper();
      await flushPromises();
      expect(wrapper.vm.graphData.nodes).toEqual([]);
      expect(wrapper.vm.showSidePanel).toBe(false);

      release();
      await flushPromises();
      release();
      await flushPromises();

      expect(wrapper.vm.showSidePanel).toBe(true);
      expect(wrapper.vm.selectedNode.id).toBe("service-b");
      expect(wrapper.findComponent({ name: "ServiceGraphSidePanel" }).props("visible")).toBe(true);
    });

    it.each([
      { link: "checkout.service", opens: "checkout.service" },
      { link: "Checkout", opens: "Checkout" },
      // No node carries the linked spelling, so the first folded one stands in.
      { link: "CHECKOUT", opens: "Checkout" },
    ])("opens the node a $link link names, before any other spelling", async (c) => {
      mockRoute.query = { panel: "operations", panelSvc: c.link, panelWhere: "" };
      vi.mocked(serviceGraphService.getCurrentTopology).mockResolvedValue({
        data: {
          nodes: ["Checkout", "checkout.service"].map((id) => ({
            id,
            label: id,
            requests: 1,
            errors: 0,
          })),
          edges: [],
        },
      } as any);
      wrapper = createWrapper();
      await flushPromises();
      expect(wrapper.vm.selectedNode.id).toBe(c.opens);
    });

    it("closes the panel route when the open node is clicked again, so a reload keeps it closed", async () => {
      mockRouterReplace.mockImplementation(({ query }: { query: Record<string, string> }) => {
        mockRoute.query = query;
      });
      mockRoute.query = { panel: "versions", panelSvc: "service-b", tab: "service-graph" };
      wrapper = createWrapper();
      await flushPromises();
      const node = wrapper.vm.selectedNode;

      wrapper.vm.handleNodeClick({ dataType: "node", data: node });
      await flushPromises();
      expect(mockRoute.query).toEqual({ tab: "service-graph" });

      wrapper.vm.graphData = { nodes: [...wrapper.vm.graphData.nodes], edges: [] };
      await flushPromises();
      expect(wrapper.vm.showSidePanel).toBe(false);
    });

    it("puts a dependency node's kind in the route, so a reload reopens that datastore", async () => {
      mockRouterPush.mockImplementation(({ query }: { query: Record<string, string> }) => {
        mockRoute.query = query;
      });
      vi.mocked(serviceGraphService.getCurrentTopology).mockResolvedValue({
        data: {
          nodes: [
            { id: "valkey", label: "valkey", requests: 1, errors: 0, service_type: "database" },
          ],
          edges: [],
        },
      } as any);
      wrapper = createWrapper();
      await flushPromises();
      wrapper.vm.handleNodeClick({ dataType: "node", data: wrapper.vm.graphData.nodes[0] });
      await flushPromises();
      expect(mockRoute.query).toMatchObject({ panelSvc: "valkey", panelKind: "database" });

      wrapper.unmount();
      wrapper = createWrapper();
      await flushPromises();
      expect(wrapper.vm.showSidePanel).toBe(true);
      expect(wrapper.vm.selectedNode.service_type).toBe("database");
    });
  });
});
