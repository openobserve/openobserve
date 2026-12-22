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
import { defineComponent, h, nextTick, reactive } from "vue";
import ServiceGraph from "./ServiceGraph.vue";
import { dedupeHoverEdges, hoverLinks } from "./composables/useGraphEdgeHover";
import { QUIET_EDGE_OPACITY } from "@/utils/traces/convertTraceData";
import i18n from "@/locales";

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

// Mock dependencies
vi.mock("@/services/service_graph", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      getCurrentTopology: vi.fn(),
    },
  });
});

const getStreams = vi.hoisted(() =>
  vi.fn().mockResolvedValue({
    list: [{ name: "default" }, { name: "stream1" }, { name: "stream2" }],
  }),
);
vi.mock("@/composables/useStreams", () => ({
  default: () => ({ getStreams }),
}));

const breakpoint = vi.hoisted(() => ({ xl2Up: null as { value: boolean } | null }));
vi.mock("@/composables/useBreakpoint", async (importOriginal) => {
  const { ref } = await import("vue");
  const actual = await importOriginal<typeof import("@/composables/useBreakpoint")>();
  breakpoint.xl2Up = ref(true);
  return {
    default: () => ({ ...actual.default(), xl2Up: breakpoint.xl2Up }),
  };
});

vi.mock("@/composables/useTraces", () => ({
  default: () => ({ searchObj: mockSearchObj }),
}));

vi.mock("vue-router", () => ({
  useRoute: () => mockRoute,
  useRouter: () => ({
    push: mockRouterPush,
    replace: mockRouterReplace,
  }),
}));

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

  const createWrapper = (storeOverrides = {}, props = {}, stubs = {}) => {
    mockStore = createMockStore(storeOverrides);

    return mount(ServiceGraph, {
      props,
      global: {
        plugins: [i18n],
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
          ...stubs,
        },
      },
    });
  };

  beforeEach(() => {
    vi.clearAllMocks();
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
      const count = () => wrapper.find('[data-test="service-graph-density-btn"]').text();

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

    it("explains the dashed ring in a legend inside the graph canvas", async () => {
      wrapper = createWrapper();
      await flushPromises();

      const row = wrapper.find('[data-test="sg-legend-inferred-dependency"]');
      expect(row.exists()).toBe(true);
      expect(row.text()).toBe("Dashed ring: inferred dependency");
      expect(row.find("span").classes()).toContain("border-dashed");
      const container = wrapper.find('[data-test="service-graph-container"]');
      expect(container.find('[data-test="service-graph-legend"]').exists()).toBe(true);
    });

    it("keeps the legend out of the toolbar, and no node size row, since every node is one size", async () => {
      mockSearchObj.meta.serviceGraphVisualizationType = "graph";
      wrapper = createWrapper();
      await flushPromises();

      const toolbar = wrapper.find('[data-test="service-graph-toolbar"]');
      expect(toolbar.find('[data-test="sg-legend-inferred-dependency"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="sg-node-size-info"]').exists()).toBe(false);

      const graphToolbar = toolbar.html();
      mockSearchObj.meta.serviceGraphVisualizationType = "tree";
      await flushPromises();
      expect(wrapper.find('[data-test="service-graph-toolbar"]').html()).toBe(graphToolbar);
    });

    it("has one entities control labelled with the total, and no read-only count", async () => {
      wrapper = createWrapper();
      await flushPromises();

      expect(wrapper.find('[data-test="service-graph-entity-count"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="service-graph-density-btn"]').text()).toContain(
        `${wrapper.vm.kindCounts.total} entities`,
      );
    });
  });

  describe("Health filter", () => {
    const healthGraph = {
      nodes: [
        { id: "api", label: "api", requests: 100, errors: 0 },
        { id: "db", label: "db", requests: 100, errors: 50, service_type: "database" },
        { id: "web", label: "web", requests: 100, errors: 7 },
        { id: "lonely", label: "lonely", requests: 100, errors: 20 },
        {
          id: "__group_external",
          label: "External (5)",
          requests: 5,
          errors: 5,
          is_group: true,
        },
      ],
      edges: [
        { from: "api", to: "db" },
        { from: "web", to: "api" },
      ],
    };

    it("renders one chip per tier with live counts and no All chip", async () => {
      wrapper = createWrapper();
      await flushPromises();
      wrapper.vm.graphData = healthGraph;
      await flushPromises();

      const chip = (key: string) => wrapper.find(`[data-test="service-graph-health-${key}"]`);
      expect(chip("all").exists()).toBe(false);
      expect(chip("healthy").text()).toContain("1");
      expect(chip("degraded").text()).toContain("0");
      expect(chip("warning").text()).toContain("1");
      expect(chip("critical").text()).toContain("2");
    });

    it("filters the graph to the selected tiers; none selected shows every node", async () => {
      wrapper = createWrapper();
      await flushPromises();
      wrapper.vm.graphData = healthGraph;
      wrapper.vm.applyFilters();

      wrapper.vm.onHealthFiltersUpdate(["critical"]);
      const ids = () => wrapper.vm.filteredGraphData.nodes.map((n: any) => n.id).sort();
      expect(ids()).toEqual(["api", "db", "lonely"]);

      wrapper.vm.searchFilter = "web";
      wrapper.vm.onHealthFiltersUpdate(["critical", "warning"]);
      expect(ids()).toEqual(["api", "web"]);

      wrapper.vm.searchFilter = "";
      await flushPromises();
      await wrapper.find('[data-test="service-graph-health-critical"]').trigger("click");
      await wrapper.find('[data-test="service-graph-health-warning"]').trigger("click");
      expect(wrapper.vm.healthFilters).toEqual([]);
      expect(ids()).toEqual(["__group_external", "api", "db", "lonely", "web"]);
    });
  });

  describe("Filters that match nothing", () => {
    const topology = {
      nodes: [
        { id: "api", label: "api", requests: 100, errors: 0, error_rate: 0 },
        { id: "web", label: "web", requests: 100, errors: 0, error_rate: 0 },
        {
          id: "db",
          label: "db",
          requests: 100,
          errors: 0,
          error_rate: 0,
          service_type: "database",
        },
      ],
      edges: [
        { from: "web", to: "api", total_requests: 100, failed_requests: 0 },
        { from: "api", to: "db", total_requests: 100, failed_requests: 0 },
      ],
    };
    const emptyState = '[data-test="service-graph-filter-empty"]';
    const chart = '[data-test="service-graph-chart"]';
    const countText = () => wrapper.find('[data-test="service-graph-density-btn"]').text();
    const search = async (text: string) => {
      wrapper.vm.searchFilter = text;
      wrapper.vm.applyFilters();
      await flushPromises();
    };

    const mountGraph = async (data: object = topology) => {
      vi.mocked(serviceGraphService.getCurrentTopology).mockResolvedValue({ data } as any);
      wrapper = createWrapper();
      await flushPromises();
    };

    it("shows the filtered empty state when a search matches nothing", async () => {
      await mountGraph();
      expect(wrapper.find(emptyState).exists()).toBe(false);

      await search("no-such-service");

      expect(wrapper.find(emptyState).text()).toContain("No services found");
      expect(wrapper.find('[data-test="service-graph-legend"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="service-graph-no-data-state"]').exists()).toBe(false);
    });

    it("keeps the same chart mounted, so its hover handlers outlive the empty state", async () => {
      await mountGraph();
      const before = wrapper.find(chart).element;
      await search("no-such-service");
      await search("");

      expect(wrapper.find(chart).element).toBe(before);
    });

    it("shows the filtered empty state when a health chip matches nothing", async () => {
      await mountGraph();
      await wrapper.find('[data-test="service-graph-health-critical"]').trigger("click");

      expect(wrapper.find(emptyState).exists()).toBe(true);
    });

    it("clears the search, health chips and hidden types together", async () => {
      await mountGraph();
      wrapper.vm.toggleKindVisibility("database");
      await wrapper.find('[data-test="service-graph-health-critical"]').trigger("click");
      await search("no-such-service");

      await wrapper.find('[data-test="o2-empty-state-action-clear-filters"]').trigger("click");
      await flushPromises();

      expect(
        wrapper.find('[data-test="service-graph-search-input"] input').element as HTMLInputElement,
      ).toHaveProperty("value", "");
      expect(wrapper.vm.healthFilters).toEqual([]);
      expect(wrapper.vm.hiddenKinds.size).toBe(0);
      expect(wrapper.vm.filteredGraphData.nodes).toHaveLength(3);
      expect(wrapper.find(emptyState).exists()).toBe(false);
      expect(wrapper.find(chart).exists()).toBe(true);
    });

    it("keeps an open node panel when the filters match nothing", async () => {
      await mountGraph();
      wrapper.vm.selectedNode = wrapper.vm.graphData.nodes[0];
      wrapper.vm.showSidePanel = true;
      await search("no-such-service");

      expect(wrapper.findComponent({ name: "ServiceGraphSidePanel" }).exists()).toBe(true);
    });

    it("counts shown entities out of the total only while a filter is active", async () => {
      await mountGraph();
      expect(countText()).toBe("3 entities");

      await search("web");
      expect(countText()).toBe("2 of 3 entities");

      await search("no-such-service");
      expect(countText()).toBe("0 of 3 entities");

      await search("");
      wrapper.vm.toggleKindVisibility("database");
      await flushPromises();
      expect(countText()).toBe("2 of 3 entities");
    });

    it("counts the members of a collapsed group, not the group", async () => {
      await mountGraph();
      wrapper.vm.setCollapseMode("collapsed");
      await search("api");

      expect(wrapper.vm.filteredGraphData.nodes.some((n: any) => n.is_group)).toBe(true);
      expect(countText()).toBe("3 of 3 entities");
    });

    it("keeps the no-data state for an empty graph while a filter is active", async () => {
      await mountGraph({ nodes: [], edges: [] });
      await search("no-such-service");

      expect(wrapper.find('[data-test="service-graph-no-data-state"]').exists()).toBe(true);
      expect(wrapper.find(emptyState).exists()).toBe(false);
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

  describe("Container resize", () => {
    let resize: ResizeObserverCallback = () => {};
    const observe = vi.fn();
    const disconnect = vi.fn();

    // Restored by hand: unstubAllGlobals would also drop the setup file's global stubs.
    const original = globalThis.ResizeObserver;

    beforeEach(() => {
      observe.mockClear();
      disconnect.mockClear();
      globalThis.ResizeObserver = class {
        constructor(cb: ResizeObserverCallback) {
          resize = cb;
        }
        observe = observe;
        unobserve = vi.fn();
        disconnect = disconnect;
      };
      // Two roots over two levels, so the tree's left inset is computed from the canvas width.
      vi.mocked(searchService.search).mockResolvedValue({
        data: {
          hits: [
            { client: null, server: "service-a", total_requests: 1000, errors: 0 },
            { client: null, server: "service-c", total_requests: 1000, errors: 0 },
            { client: "service-a", server: "service-b", total_requests: 1000, errors: 0 },
            { client: "service-c", server: "service-b", total_requests: 1000, errors: 0 },
          ],
        },
      } as any);
      const edge = mockApiResponse.data.edges[0];
      vi.mocked(serviceGraphService.getCurrentTopology).mockResolvedValue({
        data: {
          ...mockApiResponse.data,
          nodes: [
            ...mockApiResponse.data.nodes,
            { ...mockApiResponse.data.nodes[0], id: "service-c", label: "service-c" },
          ],
          edges: [edge, { ...edge, from: "service-c" }],
        },
      });
    });

    afterEach(() => {
      globalThis.ResizeObserver = original;
    });

    const resizeTo = async (width: number) => {
      const el: HTMLElement = wrapper.vm.graphContainerRef;
      Object.defineProperty(el, "clientWidth", { configurable: true, value: width });
      resize([], {} as ResizeObserver);
      await flushPromises();
    };
    const treeSeries = () => wrapper.vm.chartData.options.series[0];

    it("rebuilds the tree layout for the new container width", async () => {
      wrapper = createWrapper();
      await flushPromises();
      expect(observe).toHaveBeenCalledWith(wrapper.vm.graphContainerRef);

      await resizeTo(800);
      const narrowLeft = treeSeries().left;
      expect(typeof narrowLeft).toBe("number");

      await resizeTo(1600);
      expect(treeSeries().left).not.toBe(narrowLeft);
    });

    it("ignores sub-pixel resizes, so dragging does not rebuild on every fraction", async () => {
      wrapper = createWrapper();
      await flushPromises();
      await resizeTo(800);
      const before = wrapper.vm.chartData;

      await resizeTo(800.3);
      expect(wrapper.vm.chartData).toBe(before);
    });

    it("stops observing on unmount", async () => {
      wrapper = createWrapper();
      await flushPromises();
      wrapper.unmount();
      expect(disconnect).toHaveBeenCalled();
      wrapper = undefined as unknown as VueWrapper<any>;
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
      // chartData series uses adaptive layout:none for tree
      expect(wrapper.vm.chartData.options.series[0].layout).toBe("none");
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

    it("should use adaptive layout:none in tree mode", async () => {
      // beforeEach sets visualizationType = "tree" on mockSearchObj.meta
      wrapper = createWrapper();
      await flushPromises();

      const chartData = wrapper.vm.chartData;
      expect(chartData.options).toBeDefined();
      expect(chartData.options.series[0].layout).toBe("none");
    });

    it("aligns the toolbar to the page edge on a full-bleed page, and pads it inside a tab otherwise", async () => {
      wrapper = createWrapper({}, { pageEdge: true });
      await flushPromises();
      expect(wrapper.find('[data-test="service-graph-toolbar"]').classes()).toContain(
        "px-page-edge",
      );
      wrapper.unmount();

      wrapper = createWrapper();
      await flushPromises();
      const toolbar = wrapper.find('[data-test="service-graph-toolbar"]').classes();
      expect(toolbar).not.toContain("px-page-edge");
      expect(toolbar).toContain("p-1.5");
    });

    it("should set tree bounds for horizontal layout", async () => {
      // beforeEach sets layoutType = "horizontal" on mockSearchObj.meta
      wrapper = createWrapper();
      await flushPromises();

      const series = wrapper.vm.chartData.options.series[0];
      expect(series.left).toBe("3%");
      expect(series.right).toEqual(expect.any(Number));
      expect(series.top).toBe("2%");
      expect(series.bottom).toBe(48);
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

    describe("hover over the rendered tree", () => {
      type Node = { name: string; x: number; y: number };
      type Curve = { x1: number; y1: number; x2: number; y2: number; opacity: number };

      // A stand-in for the ECharts tree: node elements share a group with the curve group.
      const makeTreeChart = (state: { nodes: Node[]; curves: Curve[] }) => {
        const handlers: Record<string, Array<(e?: any) => void>> = {};
        const zrHandlers: Record<string, (e: any) => void> = {};
        const identity = (x: number, y: number) => [x, y];
        const dom = document.createElement("div");
        const curveGroup = {
          type: "group",
          children: () =>
            state.curves.map((c) => ({
              type: "bezier-curve",
              shape: {
                x1: c.x1,
                y1: c.y1,
                x2: c.x2,
                y2: c.y2,
                cpx1: c.x1,
                cpy1: c.y1,
                cpx2: c.x2,
                cpy2: c.y2,
              },
              style: { opacity: c.opacity },
            })),
          transformCoordToLocal: identity,
        };
        const seriesGroup: any = { type: "group", transformCoordToLocal: identity };
        const nodeEl = { type: "group", parent: seriesGroup };
        seriesGroup.children = () => (state.curves.length ? [nodeEl, curveGroup] : [nodeEl]);
        const data = {
          count: () => state.nodes.length,
          getItemLayout: (i: number) => state.nodes[i],
          getName: (i: number) => state.nodes[i].name,
          get: () => 1000,
          getItemGraphicEl: () => nodeEl,
        };
        const chart = {
          getZr: () => ({
            on: (name: string, fn: (e: any) => void) => (zrHandlers[name] = fn),
            off: vi.fn(),
            storage: { getRoots: () => [] },
          }),
          getDom: () => dom,
          getModel: () => ({ getSeriesByIndex: () => ({ getData: () => data }) }),
          on: (name: string, fn: () => void) => (handlers[name] ||= []).push(fn),
          off: vi.fn(),
          dispatchAction: vi.fn(),
        };
        const fire = (name: string) => (handlers[name] || []).forEach((fn) => fn());
        const hover = (x: number, y: number) => zrHandlers.mousemove({ offsetX: x, offsetY: y });
        return { chart, dom, fire, hover };
      };

      const mountWithChart = async ({ chart, dom }: ReturnType<typeof makeTreeChart>) => {
        wrapper = createWrapper(
          {},
          {},
          {
            ChartRenderer: defineComponent({
              setup(_, { expose }) {
                expose({ chart });
                return () => h("div");
              },
            }),
          },
        );
        await flushPromises();
        wrapper.vm.chartKey++;
        await flushPromises();
        await new Promise((r) => setTimeout(r, 400));
        return dom.lastElementChild as HTMLElement;
      };

      it("shows the node tooltip when every line is a hidden wrapper line", async () => {
        const tree = makeTreeChart({
          nodes: [
            { name: "Services", x: 0, y: 200 },
            { name: "service-a", x: 200, y: 100 },
            { name: "service-b", x: 200, y: 300 },
          ],
          curves: [
            { x1: 0, y1: 200, x2: 200, y2: 100, opacity: 0 },
            { x1: 0, y1: 200, x2: 200, y2: 300, opacity: 0 },
          ],
        });
        const tooltip = await mountWithChart(tree);

        tree.hover(200, 100);

        expect(tooltip.style.display).toBe("block");
        expect(tooltip.innerHTML).toContain("service-a");
      });

      it("drops the old line cache when the new tree has no lines", async () => {
        const state = {
          nodes: [
            { name: "service-a", x: 0, y: 100 },
            { name: "service-b", x: 400, y: 100 },
          ],
          curves: [{ x1: 0, y1: 100, x2: 400, y2: 100, opacity: 1 }],
        };
        const tree = makeTreeChart(state);
        const tooltip = await mountWithChart(tree);
        tree.hover(200, 100);
        expect(tooltip.style.display).toBe("block");
        tree.hover(200, 500);
        await new Promise((r) => setTimeout(r, 150));
        expect(tooltip.style.display).toBe("none");

        state.nodes = [{ name: "service-a", x: 0, y: 100 }];
        state.curves = [];
        tree.fire("finished");
        await new Promise((r) => setTimeout(r, 250));
        tree.hover(200, 100);

        expect(tooltip.style.display).toBe("none");
      });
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
        host: 0,
        managed_db: 0,
        pod: 0,
        workload: 0,
        k8s_node: 0,
        net_device: 0,
        total: 3,
      });
    });

    it("sums every kind into the entity total for the Show types control", async () => {
      const wrapper = createWrapper();
      await flushPromises();
      wrapper.vm.graphData = {
        nodes: [
          { id: "a", label: "a", requests: 1, errors: 0 },
          { id: "b", label: "b", requests: 1, errors: 0, service_type: "database" },
          { id: "c", label: "c", requests: 1, errors: 0, service_type: "external" },
          { id: "d", label: "d", requests: 1, errors: 0, service_type: "queue" },
          { id: "e", label: "e", requests: 1, errors: 0, service_type: "agent" },
          { id: "f", label: "f", requests: 1, errors: 0, service_type: "tool" },
          { id: "g", label: "g", requests: 1, errors: 0, service_type: "model" },
          // group nodes stand for many members, so they are not counted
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
      expect(wrapper.vm.kindCounts.total).toBe(7);
      const rowSum = wrapper.vm.kindRows.reduce((sum: number, r: any) => sum + r.count, 0);
      expect(rowSum).toBe(7);
      expect(wrapper.vm.entityCountLabel).toBe("7 entities");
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

  describe("chart event cost", () => {
    const frame = () => new Promise((r) => setTimeout(r, 40));

    // A stand-in ECharts instance: graph nodes keep [x, y] layouts, tree nodes {x, y}.
    const makeChart = (layouts: Array<[number, number] | { x: number; y: number }>) => {
      const handlers: Record<string, Array<(p?: any) => void>> = {};
      const zrHandlers: Record<string, (e: any) => void> = {};
      const identity = (x: number, y: number) => [x, y];
      const dom = document.createElement("div");
      const seriesGroup: any = {
        type: "group",
        transformCoordToLocal: identity,
        children: () => [],
      };
      const nodeEl = { type: "group", parent: seriesGroup };
      const getItemLayout = vi.fn((i: number) => layouts[i]);
      const data = {
        count: () => layouts.length,
        getItemLayout,
        getName: (i: number) => ["service-a", "service-b"][i],
        get: () => 1000,
        getItemGraphicEl: () => nodeEl,
      };
      const chart = {
        getZr: () => ({
          on: (name: string, fn: (e: any) => void) => (zrHandlers[name] = fn),
          off: vi.fn(),
          storage: { getRoots: () => [] },
        }),
        getDom: () => dom,
        getModel: () => ({ getSeriesByIndex: () => ({ getData: () => data }) }),
        on: (name: string, fn: () => void) => (handlers[name] ||= []).push(fn),
        off: (name: string, fn: () => void) =>
          (handlers[name] = (handlers[name] || []).filter((h) => h !== fn)),
        dispatchAction: vi.fn(),
        setOption: vi.fn(),
      };
      const fire = (name: string, payload?: any) =>
        (handlers[name] || []).forEach((fn) => fn(payload));
      const move = (x: number, y: number) => zrHandlers.mousemove({ offsetX: x, offsetY: y });
      return { chart, dom, fire, move, getItemLayout };
    };

    // A prop, not the shared store, so instances other tests left mounted do not re-render.
    const mountWith = async (chart: any, props = {}) => {
      wrapper = createWrapper({}, props, {
        ChartRenderer: defineComponent({
          setup(_, { expose }) {
            expose({ chart });
            return () => h("div");
          },
        }),
      });
      await flushPromises();
      wrapper.vm.chartKey++;
      await flushPromises();
      await new Promise((r) => setTimeout(r, 400));
    };

    it("clears the pan-blocking cursor when it is armed, not on every render", async () => {
      const fake = makeChart([]);
      await mountWith(fake.chart);
      const cursorCalls = () =>
        fake.chart.dispatchAction.mock.calls.filter(([a]) => a.type === "takeGlobalCursor");
      const before = cursorCalls().length;

      fake.fire("finished");
      fake.fire("globalcursortaken", { key: "dataZoomSelect", dataZoomSelectActive: false });
      expect(cursorCalls()).toHaveLength(before);

      fake.fire("globalcursortaken", { key: "dataZoomSelect", dataZoomSelectActive: true });
      expect(cursorCalls()).toHaveLength(before + 1);
      expect(cursorCalls().at(-1)![0]).toEqual({
        type: "takeGlobalCursor",
        key: "dataZoomSelect",
        dataZoomSelectActive: false,
      });
    });

    it("hands a hover the call-edge links alone, reading no drawn link, outside an incident view", async () => {
      const fake = makeChart([
        [0, 0],
        [100, 0],
      ]);
      await mountWith(fake.chart, { vizType: "graph" });
      const series = wrapper.vm.chartData.options.series[0];
      const drawn = series.links;
      let reads = 0;
      Object.defineProperty(series, "links", {
        configurable: true,
        get: () => {
          reads++;
          return drawn;
        },
      });
      fake.chart.setOption.mockClear();

      fake.fire("mouseover", { dataType: "node", data: { id: "service-a" } });
      await frame();

      expect(wrapper.vm.chartData.options.series[0]).toBe(series);
      expect(reads).toBe(0);
      expect(fake.chart.setOption.mock.calls[0][0].series[0].links).toEqual(
        hoverLinks(dedupeHoverEdges(wrapper.vm.filteredGraphData.edges), "service-a"),
      );
    });

    it("applies one edge restyle per dispatch and skips the node already shown", async () => {
      const fake = makeChart([
        [0, 0],
        [100, 0],
      ]);
      await mountWith(fake.chart, { vizType: "graph" });
      fake.chart.setOption.mockClear();

      fake.fire("mouseover", { dataType: "node", data: { id: "service-a" } });
      fake.fire("mouseout", { dataType: "node" });
      fake.fire("mouseover", { dataType: "node", data: { id: "service-b" } });
      await frame();

      expect(fake.chart.setOption).toHaveBeenCalledTimes(1);
      const [option, flags] = fake.chart.setOption.mock.calls[0];
      expect(flags).toEqual({ notMerge: false, lazyUpdate: false });
      expect(option.series[0].links).toEqual([
        {
          source: "service-a",
          target: "service-b",
          tooltip: { show: false },
          lineStyle: { width: 2, type: "dashed", opacity: 1 },
        },
      ]);

      fake.fire("mouseout", { dataType: "node" });
      fake.fire("mouseover", { dataType: "node", data: { id: "service-b" } });
      await frame();
      expect(fake.chart.setOption).toHaveBeenCalledTimes(1);
    });

    it("hides a graph edge tooltip on mouse move without hit-testing the nodes", async () => {
      const fake = makeChart([
        [0, 0],
        [100, 0],
      ]);
      await mountWith(fake.chart, { vizType: "graph" });
      const tooltip = fake.dom.lastElementChild as HTMLElement;

      fake.fire("mouseover", {
        dataType: "edge",
        data: { source: "service-a", target: "service-b" },
        event: { offsetX: 50, offsetY: 0 },
      });
      expect(tooltip.style.display).toBe("block");

      fake.move(50, 0);
      await new Promise((r) => setTimeout(r, 150));
      expect(tooltip.style.display).toBe("none");
      expect(fake.getItemLayout).not.toHaveBeenCalled();
    });

    it("keeps the tree tooltip content while the pointer stays on one node", async () => {
      const fake = makeChart([
        { x: 0, y: 0 },
        { x: 400, y: 0 },
      ]);
      await mountWith(fake.chart);
      const tooltip = fake.dom.lastElementChild as HTMLElement;

      fake.move(0, 0);
      const content = tooltip.firstChild;
      expect(tooltip.innerHTML).toContain("service-a");
      await frame();
      fake.move(5, 5);
      await frame();

      expect(tooltip.style.display).toBe("block");
      expect(tooltip.firstChild).toBe(content);
    });

    it("does not refetch when the picker re-stamps the same relative window", async () => {
      wrapper = createWrapper();
      await flushPromises();
      const loadedKey = wrapper.vm.chartKey;

      mockSearchObj.data.datetime.startTime = Date.now() - 3500000;
      mockSearchObj.data.datetime.endTime = Date.now();
      await flushPromises();
      expect(wrapper.vm.chartKey).toBe(loadedKey);

      mockSearchObj.data.datetime.relativeTimePeriod = "1h";
      await flushPromises();
      expect(wrapper.vm.chartKey).toBe(loadedKey + 1);
    });
  });

  describe("incident views", () => {
    const topologyResponse = {
      nodes: [
        { id: "web", label: "web", requests: 100, errors: 0, error_rate: 0 },
        { id: "payments", label: "payments", requests: 10, errors: 4, error_rate: 40 },
        { id: "search", label: "search", requests: 3, errors: 0 },
        { id: "ledger", label: "ledger", no_traffic: true },
      ],
      edges: [
        { from: "web", to: "payments", total_requests: 10 },
        { from: "web", to: "search", total_requests: 3 },
        { from: "payments", to: "ledger", no_traffic: true },
      ],
      meta: { neighbourhood: "ok" },
    };
    const respondWith = (data: unknown) =>
      vi.mocked(serviceGraphService.getCurrentTopology).mockResolvedValue({ data } as any);
    const sent = () => vi.mocked(serviceGraphService.getCurrentTopology).mock.calls.at(-1)![1]!;

    it("asks the Traces graph for neither incidents nor a narrowed read", async () => {
      wrapper = createWrapper();
      await flushPromises();

      expect(sent()).toMatchObject({ incidents: false, aroundIncidents: false });
      expect(sent().around).toEqual([]);
    });

    it("asks the Incident Map for incidents around them, and a tab for its own services", async () => {
      wrapper = createWrapper({}, { incidents: true, aroundIncidents: true, streamFilter: "all" });
      await flushPromises();
      expect(sent()).toMatchObject({
        incidents: true,
        aroundIncidents: true,
        streamName: undefined,
      });
      wrapper.unmount();

      wrapper = createWrapper({}, { incidents: true, around: ["payments", "checkout"] });
      await flushPromises();
      expect(sent()).toMatchObject({
        incidents: true,
        aroundIncidents: false,
        around: ["payments", "checkout"],
      });
    });

    // Other tests' instances also follow the shared stream, so the call log cannot be counted.
    it("keeps reading every stream when the Traces tab picks one", async () => {
      wrapper = createWrapper({}, { incidents: true, aroundIncidents: true, streamFilter: "all" });
      await flushPromises();

      mockSearchObj.data.stream.selectedStream.value = "stream2";
      await flushPromises();
      expect(wrapper.vm.selectedStreamFilter).toBe("all");

      await wrapper.vm.loadServiceGraph();
      expect(sent().streamName).toBeUndefined();
    });

    it("requests no stream list, which only the Traces graph's picker reads", async () => {
      wrapper = createWrapper({}, { incidents: true, aroundIncidents: true, streamFilter: "all" });
      await flushPromises();
      expect(getStreams).not.toHaveBeenCalled();
      expect(sent()).toMatchObject({ incidents: true });
      wrapper.unmount();

      wrapper = createWrapper();
      await flushPromises();
      expect(getStreams).toHaveBeenCalledWith("traces", false, false);
    });

    it("reloads when the services it is limited to change", async () => {
      wrapper = createWrapper({}, { incidents: true, around: ["payments"] });
      await flushPromises();
      const calls = vi.mocked(serviceGraphService.getCurrentTopology).mock.calls.length;

      await wrapper.setProps({ around: ["payments", "ledger"] });
      await flushPromises();

      expect(vi.mocked(serviceGraphService.getCurrentTopology).mock.calls.length).toBe(calls + 1);
      expect(sent().around).toEqual(["payments", "ledger"]);
    });

    it("does not reload when its parent passes an equal list in a new array", async () => {
      wrapper = createWrapper({}, { incidents: true, aroundIncidents: true, around: [] });
      await flushPromises();
      const calls = vi.mocked(serviceGraphService.getCurrentTopology).mock.calls.length;

      await wrapper.setProps({ around: [] });
      await wrapper.setProps({ around: [] });
      await flushPromises();

      expect(vi.mocked(serviceGraphService.getCurrentTopology).mock.calls.length).toBe(calls);
    });

    it("keeps the no-traffic mark on the loaded nodes and edges", async () => {
      respondWith(topologyResponse);
      wrapper = createWrapper({}, { incidents: true, around: ["payments"] });
      await flushPromises();

      expect(wrapper.vm.graphData.nodes.find((n: any) => n.id === "ledger").no_traffic).toBe(true);
      expect(wrapper.vm.graphData.edges.find((e: any) => e.to === "ledger").no_traffic).toBe(true);
      expect(wrapper.vm.graphData.nodes.find((n: any) => n.id === "web")).not.toHaveProperty(
        "no_traffic",
      );
    });

    it("leaves a no-traffic node out of the health counts", async () => {
      respondWith(topologyResponse);
      wrapper = createWrapper({}, { incidents: true, around: ["payments"] });
      await flushPromises();

      expect(wrapper.vm.healthStats.find((s: any) => s.key === "healthy").value).toBe(2);
    });

    describe("infrastructure entities", () => {
      const infraResponse = {
        ...topologyResponse,
        incidents: {
          incidents: [
            {
              id: "disk",
              status: "open",
              severity: "P1",
              anchors: ["host:db-1"],
              first_alert_at: 1,
              last_alert_at: 2,
            },
          ],
          more: 0,
          links: [],
          not_on_graph: [],
          infra: {
            nodes: [
              {
                id: "host:db-1",
                kind: "host",
                label: "db-1",
                state: "failing",
                suspect: false,
                reasons: [],
              },
            ],
            edges: [{ from: "payments", to: "host:db-1", kind: "runs_on" }],
            named: {},
          },
        },
      };
      const mountMap = async (props = {}) => {
        mockSearchObj.meta.serviceGraphVisualizationType = "graph";
        respondWith(infraResponse);
        wrapper = createWrapper(
          {},
          { incidents: true, vizType: "graph", layoutType: "layered", ...props },
        );
        await flushPromises();
      };

      it("sends the subject incident, and none when no subject is given", async () => {
        await mountMap({ subject: "disk", around: [] });
        expect(sent()).toMatchObject({ incidents: true, subject: "disk" });
        wrapper.unmount();

        await mountMap();
        expect(sent().subject).toBeUndefined();
        wrapper.unmount();

        wrapper = createWrapper({}, { subject: "disk" });
        await flushPromises();
        expect(sent().subject).toBeUndefined();
      });

      it("reloads when the subject incident changes, and swaps the entity in the graph data and the overlay", async () => {
        const forSubject = (host: string, severity: string) => ({
          ...infraResponse,
          incidents: {
            ...infraResponse.incidents,
            incidents: [{ ...infraResponse.incidents.incidents[0], anchors: [host], severity }],
            infra: {
              ...infraResponse.incidents.infra,
              nodes: [{ ...infraResponse.incidents.infra.nodes[0], id: host, label: host }],
              edges: [{ from: "payments", to: host, kind: "runs_on" }],
            },
          },
        });
        vi.mocked(serviceGraphService.getCurrentTopology).mockImplementation(
          async (_org, options) =>
            ({
              data:
                options?.subject === "cpu"
                  ? forSubject("host:cpu-1", "P2")
                  : forSubject("host:db-1", "P1"),
            }) as any,
        );
        mockSearchObj.meta.serviceGraphVisualizationType = "graph";
        wrapper = createWrapper(
          {},
          { incidents: true, vizType: "graph", layoutType: "layered", subject: "disk" },
        );
        await flushPromises();
        const ids = () => wrapper.vm.graphData.nodes.map((n: any) => n.id);
        expect(ids()).toContain("host:db-1");

        await wrapper.setProps({ subject: "cpu" });
        await flushPromises();

        expect(sent().subject).toBe("cpu");
        expect(ids()).toContain("host:cpu-1");
        expect(ids()).not.toContain("host:db-1");
        expect(wrapper.vm.incidentOverlay.incidents[0]).toMatchObject({
          anchors: ["host:cpu-1"],
          severity: "P2",
        });
      });

      it("draws the entity beside the graph's nodes and counts it as its own kind, not a health tier", async () => {
        await mountMap();

        expect(wrapper.vm.graphData.nodes.map((n: any) => n.id)).toContain("host:db-1");
        expect(wrapper.vm.kindCounts).toMatchObject({ host: 1, managed_db: 0, service: 4 });
        expect(wrapper.vm.healthStats.reduce((sum: number, s: any) => sum + s.value, 0)).toBe(3);
        const host = wrapper.vm.chartData.options.series[0].data.find(
          (n: any) => n.id === "host:db-1",
        );
        expect(host.is_entity).toBe(true);
      });

      it("lists the entity kinds in the Show types control only where incidents are read", async () => {
        await mountMap();
        expect(wrapper.vm.kindRows.map((r: any) => r.key)).toEqual(
          expect.arrayContaining([
            "host",
            "managed_db",
            "pod",
            "workload",
            "k8s_node",
            "net_device",
          ]),
        );
        wrapper.unmount();

        wrapper = createWrapper();
        await flushPromises();
        const keys = wrapper.vm.kindRows.map((r: any) => r.key);
        for (const kind of ["host", "managed_db", "pod", "workload", "k8s_node", "net_device"]) {
          expect(keys).not.toContain(kind);
        }
      });

      it("labels and counts the Kubernetes kinds, each one a toggle", async () => {
        await mountMap();
        wrapper.vm.graphData = {
          nodes: [
            { id: "a", label: "a", requests: 1, errors: 0 },
            { id: "p1", label: "p1", service_type: "pod", entity: {} },
            { id: "p2", label: "p2", service_type: "pod", entity: {} },
            { id: "w", label: "w", service_type: "workload", entity: {} },
            { id: "n", label: "n", service_type: "k8s_node", entity: {} },
          ],
          edges: [],
        };
        await flushPromises();

        const row = (key: string) => wrapper.vm.kindRows.find((r: any) => r.key === key);

        expect(row("pod")).toMatchObject({ label: "Pods", count: 2, toggleable: true });
        expect(row("workload")).toMatchObject({ label: "Workloads", count: 1, toggleable: true });
        expect(row("k8s_node")).toMatchObject({
          label: "Kubernetes nodes",
          count: 1,
          toggleable: true,
        });
      });

      it("labels and counts network devices, a toggle like the other entity kinds", async () => {
        await mountMap();
        wrapper.vm.graphData = {
          nodes: [
            { id: "a", label: "a", requests: 1, errors: 0 },
            { id: "net:leaf-1", label: "leaf-1", service_type: "net_device", entity: {} },
            { id: "net:spine-1", label: "spine-1", service_type: "net_device", entity: {} },
          ],
          edges: [],
        };
        await flushPromises();

        expect(wrapper.vm.kindRows.find((r: any) => r.key === "net_device")).toMatchObject({
          label: "Network devices",
          count: 2,
          toggleable: true,
        });
      });

      it("opens nothing when an entity is clicked, and a service still opens its panel", async () => {
        await mountMap();
        const data = wrapper.vm.chartData.options.series[0].data;

        wrapper.vm.handleNodeClick({
          dataType: "node",
          data: data.find((n: any) => n.id === "host:db-1"),
        });
        expect(wrapper.vm.showSidePanel).toBe(false);
        expect(wrapper.vm.selectedNode).toBeNull();

        wrapper.vm.handleNodeClick({
          dataType: "node",
          data: data.find((n: any) => n.id === "payments"),
        });
        expect(wrapper.vm.showSidePanel).toBe(true);
      });

      // jsdom has no layout: the 1200 fallback width, less the 36% panel of an incident view.
      const lastColumn = () =>
        Math.max(...wrapper.vm.chartData.options.series[0].data.map((n: any) => n.x));

      it("centres on an entity without opening a panel or giving up chart width", async () => {
        await mountMap({ focusNode: "host:db-1" });

        expect(wrapper.vm.showSidePanel).toBe(false);
        expect(wrapper.vm.selectedNode).toBeNull();
        expect(lastColumn()).toBeGreaterThan(1200 * (1 - 0.36));
      });

      it("hands the side panel call edges only, never an entity edge", async () => {
        await mountMap();
        expect(wrapper.vm.graphData.edges.some((e: any) => e.edge_kind)).toBe(true);

        wrapper.vm.handleNodeClick({
          dataType: "node",
          data: wrapper.vm.graphData.nodes.find((n: any) => n.id === "payments"),
        });
        await flushPromises();

        const { edges, nodes } = wrapper
          .findComponent({ name: "ServiceGraphSidePanel" })
          .props("graphData");
        expect(edges.length).toBeGreaterThan(0);
        expect(edges.some((e: any) => e.edge_kind)).toBe(false);
        expect(nodes).toBe(wrapper.vm.graphData.nodes);
      });

      it("closes the panel an earlier focus opened when the focus moves to an entity", async () => {
        await mountMap({ focusNode: "payments" });
        expect(wrapper.vm.showSidePanel).toBe(true);
        mockRouterReplace.mockClear();

        await wrapper.setProps({ focusNode: "host:db-1" });
        await flushPromises();

        expect(wrapper.vm.showSidePanel).toBe(false);
        const full = 1200;
        const last = Math.max(...wrapper.vm.chartData.options.series[0].data.map((n: any) => n.x));
        expect(last).toBeGreaterThan(full * (1 - 0.36));
      });

      it("opens no panel for a link that names an entity", async () => {
        mockRoute.query = { panel: "operations", panelSvc: "db-1", panelKind: "host" };
        await mountMap();

        expect(wrapper.vm.showSidePanel).toBe(false);
        expect(wrapper.vm.selectedNode).toBeNull();
      });

      it("keeps a level-6 anchor, a served dependency and the walk drawn through collapse and fold", async () => {
        const dbs = Array.from({ length: 45 }, (_, i) => `db${i}`);
        const placed = {
          id: "q",
          status: "open",
          severity: "P1",
          anchors: ["db3"],
          first_alert_at: 1,
          last_alert_at: 2,
        };
        respondWith({
          nodes: [
            { id: "web", label: "web", requests: 10, errors: 0 },
            ...dbs.map((id) => ({
              id,
              label: id,
              requests: 1,
              errors: 0,
              service_type: "database",
            })),
          ],
          edges: dbs.map((to) => ({ from: "web", to, total_requests: 1 })),
          incidents: {
            incidents: [placed],
            more: 0,
            links: [],
            not_on_graph: [],
            walk: ["db5"],
            infra: {
              nodes: [
                {
                  id: "aws-rds:us-east-1/o",
                  kind: "managed_db",
                  label: "o",
                  suspect: false,
                  reasons: [],
                },
              ],
              edges: [{ from: "db7", to: "aws-rds:us-east-1/o", kind: "served_by" }],
              named: {},
            },
          },
        });
        mockSearchObj.meta.serviceGraphVisualizationType = "graph";
        wrapper = createWrapper({}, { incidents: true, vizType: "graph", layoutType: "layered" });
        await flushPromises();

        const drawn = wrapper.vm.filteredGraphData.nodes.map((n: any) => n.id);
        expect(drawn).toEqual(expect.arrayContaining(["db3", "db5", "db7", "aws-rds:us-east-1/o"]));
        expect(drawn).not.toContain("db10");
        expect(drawn).toContain("__group_database__web");
        const edges = wrapper.vm.filteredGraphData.edges.map((e: any) => `${e.from}>${e.to}`);
        expect(edges).toContain("db7>aws-rds:us-east-1/o");
        expect(edges).toContain("web>db3");
      });

      it("focuses the service, not a host that shares its name", async () => {
        const clash = JSON.parse(JSON.stringify(infraResponse));
        clash.incidents.infra.nodes.push({
          id: "a-host:payments",
          kind: "host",
          label: "payments",
          suspect: false,
          reasons: [],
        });
        respondWith(clash);
        mockSearchObj.meta.serviceGraphVisualizationType = "graph";
        wrapper = createWrapper(
          {},
          { incidents: true, vizType: "graph", layoutType: "layered", focusNode: "payments" },
        );
        await flushPromises();

        expect(wrapper.vm.selectedNode.id).toBe("payments");
        expect(wrapper.vm.showSidePanel).toBe(true);
        expect(lastColumn()).toBeLessThan(1200 * (1 - 0.36));
      });

      it("still opens a service's panel for a focus, and lays the graph out beside it", async () => {
        await mountMap({ focusNode: "payments" });

        expect(wrapper.vm.showSidePanel).toBe(true);
        expect(lastColumn()).toBeLessThan(1200 * (1 - 0.36));
      });
    });

    describe("incident overlay", () => {
      const incident = (id: string, service: string, severity = "P2") => ({
        id,
        title: id,
        status: "open",
        severity,
        service,
        first_alert_at: 1,
        last_alert_at: 2,
      });
      const incidents = {
        incidents: [
          incident("a", "payments", "P1"),
          incident("b", "web"),
          incident("c", "payments"),
        ],
        more: 3,
        links: [
          { from: "a", to: "b", kind: "likely_cause", path: [], updated_at: 1 },
          { from: "b", to: "c", kind: "possibly_related", path: [], updated_at: 1 },
        ],
        not_on_graph: [{ incident: incident("d", "elsewhere"), reason: "not_in_graph" }],
      };

      const graphOptions = () => wrapper.vm.chartData.options.series[0];

      it("hands the incidents block to its parent and keeps it for the badges", async () => {
        mockSearchObj.meta.serviceGraphVisualizationType = "graph";
        respondWith({ ...topologyResponse, incidents });
        wrapper = createWrapper({}, { incidents: true, vizType: "graph", layoutType: "layered" });
        await flushPromises();

        expect(wrapper.emitted("incidents-loaded")![0][0]).toEqual(incidents);
        expect(wrapper.emitted("incidents-loaded")![0][1]).toEqual({ neighbourhood: "ok" });
        expect(wrapper.vm.incidentOverlay).toEqual(incidents);
        const payments = graphOptions().data.find((n: any) => n.id === "payments");
        expect(atob(payments.symbol.split(",")[1])).toContain(">P1<");
        const arrows = graphOptions().links.filter((l: any) => l.is_incident_link);
        expect(arrows.map((l: any) => `${l.source}>${l.target}`)).toEqual([
          "payments>web",
          "web>payments",
        ]);
      });

      describe("the node panel's width", () => {
        const panelWidth = async (withOverlay: boolean, xl2Up: boolean) => {
          breakpoint.xl2Up!.value = xl2Up;
          respondWith(withOverlay ? { ...topologyResponse, incidents } : topologyResponse);
          wrapper = createWrapper(
            {},
            {
              vizType: "graph",
              layoutType: "layered",
              ...(withOverlay ? { incidents: true } : {}),
            },
          );
          await flushPromises();
          wrapper.vm.handleNodeClick({
            dataType: "node",
            data: wrapper.vm.graphData.nodes[0],
          });
          await flushPromises();
          return wrapper.findComponent({ name: "ServiceGraphSidePanel" }).props("width");
        };

        afterEach(() => {
          breakpoint.xl2Up!.value = true;
        });

        it("is 36 with the overlay at or above 2xl", async () => {
          expect(await panelWidth(true, true)).toBe(36);
        });

        it("is 60 with the overlay below 2xl", async () => {
          expect(await panelWidth(true, false)).toBe(60);
        });

        it("is 60 without the overlay at or above 2xl", async () => {
          expect(await panelWidth(false, true)).toBe(60);
        });

        it("is 60 without the overlay below 2xl", async () => {
          expect(await panelWidth(false, false)).toBe(60);
        });
      });

      it("takes the badges and arrows of a node folded into a group to the group", async () => {
        const externals = Array.from({ length: 45 }, (_, i) => `ext${i + 1}`).map((id) => ({
          id,
          label: id,
          requests: 2,
          errors: 0,
          service_type: "external",
        }));
        respondWith({
          nodes: [{ id: "web", label: "web", requests: 9, errors: 0 }, ...externals],
          edges: externals.map((e) => ({ from: "web", to: e.id, total_requests: 2 })),
          incidents: {
            incidents: [
              incident("x", "ext1", "P3"),
              incident("y", "ext2", "P1"),
              incident("w", "web"),
            ],
            more: 0,
            links: [{ from: "x", to: "w", kind: "likely_cause", path: [], updated_at: 1 }],
            not_on_graph: [],
          },
        });
        wrapper = createWrapper({}, { incidents: true, vizType: "graph", layoutType: "layered" });
        await flushPromises();
        const group = graphOptions().data.find((n: any) => n.id === "__group_external__web");
        expect(group).toBeTruthy();
        expect(atob(group.symbol.split(",")[1])).toContain(">P1<");
        const arrows = graphOptions().links.filter((l: any) => l.is_incident_link);
        expect(arrows.map((l: any) => `${l.source}>${l.target}`)).toEqual([
          "__group_external__web>web",
        ]);
      });

      it("draws no incident mark in tree view, nor when the view asks for none", async () => {
        respondWith({ ...topologyResponse, incidents });
        wrapper = createWrapper({}, { incidents: true });
        await flushPromises();
        expect(wrapper.vm.chartData.options.series[0].type).toBe("tree");
        expect(JSON.stringify(wrapper.vm.chartData.options)).not.toContain("is_incident_link");
        wrapper.unmount();

        mockSearchObj.meta.serviceGraphVisualizationType = "graph";
        wrapper = createWrapper();
        await flushPromises();
        expect(wrapper.vm.incidentOverlay).toBeNull();
        expect(wrapper.emitted("incidents-loaded")![0][0]).toBeNull();
      });
    });

    describe("folding around incidents", () => {
      const SHARED = '__group_fold__shared__["mon","sess"]';
      const CALLERS = '__group_fold__callers__["mon"]';
      const plain = (id: string) => ({ id, label: id, requests: 10, errors: 0 });
      const call = (from: string, to: string) => ({ from, to, total_requests: 10 });
      const onService = (id: string, service: string) => ({
        id,
        title: id,
        status: "open",
        severity: "P2",
        service,
        first_alert_at: 1,
        last_alert_at: 2,
      });
      const topology = (withIncidents = true) => ({
        nodes: ["c1", "c2", "mon", "s1", "s2", "s3", "sess"].map(plain),
        edges: [
          call("c1", "mon"),
          call("c2", "mon"),
          ...["s1", "s2", "s3"].flatMap((s) => [call("mon", s), call("sess", s)]),
        ],
        ...(withIncidents
          ? {
              incidents: {
                incidents: [onService("a", "mon"), onService("b", "sess")],
                more: 0,
                links: [],
                not_on_graph: [],
              },
            }
          : {}),
      });
      const shownIds = () => wrapper.vm.filteredGraphData.nodes.map((n: any) => n.id);
      const mountView = async (props: Record<string, unknown> = {}, withIncidents = true) => {
        respondWith(topology(withIncidents));
        wrapper = createWrapper(
          {},
          { incidents: true, vizType: "graph", layoutType: "layered", ...props },
        );
        await flushPromises();
      };

      it("folds the neighbours of the incidents' services into counts", async () => {
        await mountView();
        expect(shownIds()).toEqual([CALLERS, "mon", SHARED, "sess"]);
        const fold = wrapper.vm.chartData.options.series[0].data.find((n: any) => n.id === SHARED);
        expect(fold.name).toBe("3 shared services ▸");
        expect(wrapper.vm.kindCounts.total).toBe(7);
      });

      it("folds nothing without incidents, nor on a graph that asks for none", async () => {
        await mountView({}, false);
        expect(shownIds()).toEqual(["c1", "c2", "mon", "s1", "s2", "s3", "sess"]);
        wrapper.unmount();

        respondWith(topology());
        wrapper = createWrapper({}, { vizType: "graph", layoutType: "layered" });
        await flushPromises();
        expect(shownIds()).toEqual(["c1", "c2", "mon", "s1", "s2", "s3", "sess"]);
      });

      it("opens a fold on a click without opening a panel, and folds it on the next", async () => {
        await mountView();
        const click = () =>
          wrapper.vm.handleNodeClick({ dataType: "node", data: { id: SHARED, is_group: true } });
        click();
        await flushPromises();
        expect(shownIds()).toEqual([CALLERS, "mon", SHARED, "s1", "s2", "s3", "sess"]);
        expect(wrapper.vm.showSidePanel).toBe(false);
        click();
        await flushPromises();
        expect(shownIds()).toEqual([CALLERS, "mon", SHARED, "sess"]);
      });

      it("turns folding off in the expanded mode and forgets the folds opened before", async () => {
        await mountView();
        wrapper.vm.toggleGroupExpansion(SHARED);
        wrapper.vm.setCollapseMode("expanded");
        await flushPromises();
        expect(shownIds()).toEqual(["c1", "c2", "mon", "s1", "s2", "s3", "sess"]);
        expect(wrapper.vm.expandedGroups.has(SHARED)).toBe(false);
        wrapper.vm.setCollapseMode("auto");
        await flushPromises();
        expect(shownIds()).toEqual([CALLERS, "mon", SHARED, "sess"]);
      });

      it("keeps opened folds open between the auto and collapsed modes", async () => {
        await mountView();
        wrapper.vm.toggleGroupExpansion(SHARED);
        await flushPromises();
        for (const mode of ["collapsed", "auto"]) {
          wrapper.vm.setCollapseMode(mode);
          await flushPromises();
          expect(wrapper.vm.expandedGroups.has(SHARED)).toBe(true);
          expect(shownIds()).toEqual([CALLERS, "mon", SHARED, "s1", "s2", "s3", "sess"]);
        }
      });

      it("leaves the focus, the panel's node and search matches out of every fold", async () => {
        await mountView({ focusNode: "s1" });
        expect(shownIds()).toContain("s1");
        expect(shownIds()).not.toContain("c1");

        wrapper.vm.selectedNode = wrapper.vm.graphData.nodes.find((n: any) => n.id === "c1");
        await flushPromises();
        expect(shownIds()).toContain("c1");

        wrapper.vm.setSearchFilter("s3");
        await flushPromises();
        expect(shownIds()).toEqual(["mon", "s3", "sess"]);
      });
    });

    describe("empty graph", () => {
      it("draws a parent's empty slot in place of the span-metrics state", async () => {
        respondWith({ nodes: [], edges: [] });
        wrapper = createWrapper(
          {},
          { incidents: true },
          {
            ServiceGraphNoDataState: {
              template: '<div data-test="service-graph-no-data-state" />',
            },
          },
        );
        await flushPromises();
        expect(wrapper.find('[data-test="service-graph-no-data-state"]').exists()).toBe(true);
        wrapper.unmount();

        wrapper = mount(ServiceGraph, {
          props: { incidents: true },
          slots: { empty: '<div data-test="parent-empty" />' },
          global: {
            plugins: [i18n],
            provide: { store: createMockStore() },
            stubs: {
              ChartRenderer: true,
              ODialog: ODialogStub,
              ServiceGraphNoDataState: {
                template: '<div data-test="service-graph-no-data-state" />',
              },
            },
          },
        });
        await flushPromises();

        expect(wrapper.find('[data-test="parent-empty"]').exists()).toBe(true);
        expect(wrapper.find('[data-test="service-graph-no-data-state"]').exists()).toBe(false);
      });
    });

    describe("a failed load", () => {
      it("tells its parent the HTTP status, so a 403 can be told from any other failure", async () => {
        vi.mocked(serviceGraphService.getCurrentTopology).mockRejectedValue({
          response: { status: 403 },
        });
        wrapper = createWrapper();
        await flushPromises();

        expect(wrapper.emitted("load-failed")![0]).toEqual([403]);
        expect(wrapper.emitted("incidents-loaded")).toBeUndefined();
      });
    });

    describe("a load already in flight", () => {
      it("reruns for services the view was limited to while it ran", async () => {
        let settle!: (value: unknown) => void;
        vi.mocked(serviceGraphService.getCurrentTopology).mockImplementationOnce(
          () => new Promise((resolve) => (settle = resolve)) as any,
        );
        wrapper = createWrapper({}, { incidents: true, around: ["payments"] });
        await flushPromises();
        await wrapper.setProps({ around: ["payments", "ledger"] });

        settle({ data: topologyResponse });
        await flushPromises();

        const calls = vi.mocked(serviceGraphService.getCurrentTopology).mock.calls;
        expect(calls).toHaveLength(2);
        expect(sent().around).toEqual(["payments", "ledger"]);
      });

      it("reruns when the incident flags changed while it ran", async () => {
        let settle!: (value: unknown) => void;
        vi.mocked(serviceGraphService.getCurrentTopology).mockImplementationOnce(
          () => new Promise((resolve) => (settle = resolve)) as any,
        );
        wrapper = createWrapper({}, { incidents: true, aroundIncidents: false });
        await flushPromises();
        await wrapper.setProps({ aroundIncidents: true });

        settle({ data: topologyResponse });
        await flushPromises();

        expect(vi.mocked(serviceGraphService.getCurrentTopology).mock.calls).toHaveLength(2);
        expect(sent().aroundIncidents).toBe(true);
      });
    });

    describe("a link between incidents", () => {
      type Handler = (params?: any) => void;
      const mountWithChart = async (props = {}, data: unknown = topologyResponse) => {
        const handlers: Record<string, Handler[]> = {};
        const dom = document.createElement("div");
        const chart = {
          getZr: () => ({ on: vi.fn(), off: vi.fn(), storage: { getRoots: () => [] } }),
          getDom: () => dom,
          getModel: () => ({ getSeriesByIndex: () => ({ getData: () => ({ count: () => 0 }) }) }),
          on: (name: string, fn: Handler) => (handlers[name] ||= []).push(fn),
          off: vi.fn(),
          dispatchAction: vi.fn(),
          setOption: vi.fn(),
        };
        respondWith(data);
        wrapper = createWrapper(
          {},
          { vizType: "graph", layoutType: "layered", ...props },
          {
            ChartRenderer: defineComponent({
              setup(_, { expose }) {
                expose({ chart });
                return () => h("div");
              },
            }),
          },
        );
        await flushPromises();
        wrapper.vm.chartKey++;
        await flushPromises();
        await new Promise((r) => setTimeout(r, 400));
        const fire = (name: string, params: unknown) =>
          (handlers[name] || []).forEach((fn) => fn(params));
        const hover = (data: Record<string, unknown>) =>
          fire("mouseover", { dataType: "edge", data, event: {} });
        return { tooltip: dom.lastElementChild as HTMLElement, hover, fire, chart };
      };

      it("shows no call stats of an unrelated edge under its arrow", async () => {
        const { tooltip, hover } = await mountWithChart();

        // Only web calls search, so the stats lookup would fall back to that edge.
        hover({ source: "payments", target: "search", is_incident_link: true });

        expect(tooltip.style.display).not.toBe("block");
        expect(tooltip.innerHTML).toBe("");
      });

      it("still shows the call stats of a call edge", async () => {
        const { tooltip, hover } = await mountWithChart();

        hover({ source: "web", target: "payments" });

        expect(tooltip.style.display).toBe("block");
      });

      it("shows only the reason over a call with no traffic in the window", async () => {
        const { tooltip, hover } = await mountWithChart();

        hover({ source: "payments", target: "ledger" });

        expect(tooltip.style.display).toBe("block");
        expect(tooltip.textContent).toBe("No traffic in the window");
      });

      const onPayments = {
        incidents: [
          {
            id: "a",
            title: "a",
            status: "open",
            severity: "P2",
            service: "payments",
            first_alert_at: 1,
            last_alert_at: 2,
          },
        ],
        more: 0,
        links: [],
        not_on_graph: [],
      };

      it("returns quiet edges to their faint opacity when a node hover ends", async () => {
        const { chart, fire } = await mountWithChart(
          { incidents: true },
          { ...topologyResponse, incidents: onPayments },
        );
        fire("mouseover", { dataType: "node", data: { id: "payments" } });
        await flushPromises();
        chart.setOption.mockClear();

        fire("mouseout", { dataType: "node" });
        await flushPromises();

        const links = chart.setOption.mock.calls.at(-1)![0].series[0].links;
        const opacity = (from: string, to: string) =>
          links.find((l: any) => l.source === from && l.target === to).lineStyle.opacity;
        expect(opacity("web", "search")).toBe(QUIET_EDGE_OPACITY);
        expect(opacity("web", "payments")).toBe(0.6);
        expect(opacity("payments", "ledger")).toBe(0.6);
      });

      it("sums a fold edge's calls, and leaves a kind boundary's edge to the raw lookup", async () => {
        const plain = (id: string) => ({ id, label: id, requests: 10, errors: 0 });
        const { tooltip, hover } = await mountWithChart(
          { incidents: true },
          {
            nodes: [
              ...topologyResponse.nodes,
              plain("c1"),
              plain("c2"),
              { ...plain("pg"), service_type: "database" },
            ],
            edges: [
              ...topologyResponse.edges,
              { from: "c1", to: "payments", total_requests: 100, failed_requests: 3 },
              { from: "c2", to: "payments", total_requests: 200, failed_requests: 4 },
              { from: "payments", to: "pg", total_requests: 5 },
            ],
            incidents: onPayments,
          },
        );
        wrapper.vm.setCollapseMode("collapsed");
        await flushPromises();
        const fold = '__group_fold__callers__["payments"]';
        const boundary = "__group_database__payments";
        expect(wrapper.vm.filteredGraphData.nodes.map((n: any) => n.id)).toEqual(
          expect.arrayContaining([fold, boundary]),
        );

        hover({ source: fold, target: "payments" });
        expect(tooltip.style.display).toBe("block");
        // web's 10 calls join c1's and c2's: 7 failed of 310.
        expect(tooltip.innerHTML).toContain("7 (2.26%)");

        hover({ source: "payments", target: boundary });
        expect(tooltip.style.display).not.toBe("block");
      });

      it("stays drawn as it was when a node hover restyles the call edges", async () => {
        const placed = (id: string, service: string) => ({
          id,
          title: id,
          status: "open",
          severity: "P2",
          service,
          first_alert_at: 1,
          last_alert_at: 2,
        });
        const incidents = {
          incidents: [placed("a", "payments"), placed("b", "web")],
          more: 0,
          links: [{ from: "a", to: "b", kind: "possibly_related", path: [], updated_at: 1 }],
          not_on_graph: [],
        };
        const { chart, fire } = await mountWithChart(
          { incidents: true },
          { ...topologyResponse, incidents },
        );
        const drawn = wrapper.vm.chartData.options.series[0].links.filter(
          (l: any) => l.is_incident_link,
        );
        chart.setOption.mockClear();

        fire("mouseover", { dataType: "node", data: { id: "payments" } });
        await flushPromises();

        const links = chart.setOption.mock.calls.at(-1)![0].series[0].links;
        expect(drawn).toHaveLength(1);
        expect(links.filter((l: any) => l.is_incident_link)).toEqual(drawn);
        expect(links.filter((l: any) => l.lineStyle.type === "dashed")).toHaveLength(2);
      });

      it("keeps each infra edge's drawn bend when a node hover restyles the edges", async () => {
        const workload = (id: string) => ({
          id,
          kind: "workload",
          label: id,
          suspect: false,
          reasons: [],
        });
        const incidents = {
          incidents: [],
          more: 0,
          links: [],
          not_on_graph: [],
          infra: {
            nodes: [workload("k8s:workload:a"), workload("k8s:workload:b")],
            edges: [
              { from: "payments", to: "k8s:workload:a", kind: "runs_on" },
              { from: "k8s:workload:a", to: "k8s:workload:b", kind: "flow" },
            ],
            named: {},
          },
        };
        const { chart, fire } = await mountWithChart(
          { incidents: true },
          { ...topologyResponse, incidents },
        );
        const bendOf = (links: any[], from: string, to: string) =>
          links.find((l) => l.source === from && l.target === to)?.lineStyle.curveness;
        const drawn = wrapper.vm.chartData.options.series[0].links;
        chart.setOption.mockClear();

        fire("mouseover", { dataType: "node", data: { id: "payments" } });
        await flushPromises();

        const links = chart.setOption.mock.calls.at(-1)![0].series[0].links;
        expect(bendOf(drawn, "k8s:workload:a", "k8s:workload:b")).toBeGreaterThan(0);
        for (const [from, to] of [
          ["payments", "k8s:workload:a"],
          ["k8s:workload:a", "k8s:workload:b"],
        ]) {
          expect(bendOf(links, from, to)).toBe(bendOf(drawn, from, to));
        }
      });
    });

    describe("a focused node", () => {
      it("opens its panel by replacing the route entry, not adding one", async () => {
        respondWith(topologyResponse);
        wrapper = createWrapper({}, { focusNode: "payments" });
        await flushPromises();

        expect(wrapper.vm.showSidePanel).toBe(true);
        expect(mockRouterReplace).toHaveBeenCalledWith({
          query: expect.objectContaining({ panelSvc: "payments", panel: "operations" }),
        });
        expect(mockRouterPush).not.toHaveBeenCalled();
      });

      it("leaves a panel the URL already names, so a reload keeps the user's own", async () => {
        mockRoute.query = { panel: "operations", panelSvc: "web" };
        respondWith(topologyResponse);
        wrapper = createWrapper({}, { focusNode: "payments" });
        await flushPromises();

        expect(wrapper.vm.selectedNode.id).toBe("web");
        expect(mockRouterReplace).not.toHaveBeenCalledWith({
          query: expect.objectContaining({ panelSvc: "payments" }),
        });
      });

      it("moves an open panel to a different focus", async () => {
        mockRoute.query = { panel: "operations", panelSvc: "payments" };
        respondWith(topologyResponse);
        wrapper = createWrapper({}, { focusNode: "payments" });
        await flushPromises();
        expect(wrapper.vm.selectedNode.id).toBe("payments");

        await wrapper.setProps({ focusNode: "web" });
        await flushPromises();

        expect(wrapper.vm.selectedNode.id).toBe("web");
        expect(mockRouterReplace).toHaveBeenCalledWith({
          query: expect.objectContaining({ panelSvc: "web" }),
        });
      });

      it("opens a clicked node's panel as a new entry", async () => {
        respondWith(topologyResponse);
        wrapper = createWrapper();
        await flushPromises();

        wrapper.vm.handleNodeClick({ dataType: "node", data: { id: "web", name: "web" } });

        expect(mockRouterPush).toHaveBeenCalledTimes(1);
      });

      it("does not let a closed panel's delayed clear unmount the next focus's panel", async () => {
        respondWith(topologyResponse);
        wrapper = createWrapper({}, { focusNode: "payments", incidents: true });
        await flushPromises();
        expect(wrapper.vm.selectedNode.id).toBe("payments");

        vi.useFakeTimers();
        try {
          wrapper.vm.handleCloseSidePanel();
          await wrapper.setProps({ focusNode: "web" });
          await flushPromises();
          vi.advanceTimersByTime(400);
        } finally {
          vi.useRealTimers();
        }

        expect(wrapper.vm.selectedNode?.id).toBe("web");
        expect(wrapper.vm.showSidePanel).toBe(true);
      });

      describe("the panel's Traces action", () => {
        const panelProps = async (props: Record<string, unknown>) => {
          respondWith(topologyResponse);
          wrapper = createWrapper({}, { focusNode: "payments", ...props });
          await flushPromises();
          return wrapper.findComponent({ name: "ServiceGraphSidePanel" }).props();
        };

        it("is off in an incident view, which handles no view-traces", async () => {
          expect((await panelProps({ incidents: true })).tracesNavigable).toBe(false);
        });

        it("is on elsewhere", async () => {
          expect((await panelProps({})).tracesNavigable).toBe(true);
        });
      });

      it("lays a focus view out in the width beside its panel, and reuses no layout of another width", async () => {
        const chain = ["edge", "web", "cart", "orders", "payments", "fraud", "ledger", "audit"];
        respondWith({
          nodes: chain.map((id) => ({ id, label: id, requests: 10, errors: 0 })),
          edges: chain.slice(1).map((to, i) => ({ from: chain[i], to, total_requests: 10 })),
          meta: { neighbourhood: "ok" },
        });
        wrapper = createWrapper(
          {},
          { focusNode: "payments", vizType: "graph", layoutType: "layered" },
        );
        await flushPromises();
        const drawn = () =>
          wrapper.findComponent({ name: "ChartRenderer" }).props("data").options.series[0];
        const xs = () => drawn().data.map((n: any) => n.x);
        // jsdom has no layout: the 1200 fallback width, less the 60% panel outside incident views.
        const free = 1200 * (1 - 0.6);

        expect(xs()).toHaveLength(chain.length);
        for (const x of xs()) {
          expect(x).toBeGreaterThan(0);
          expect(x).toBeLessThan(free);
        }
        // Drawn in the chart's free left share, so a redraw keeps it beside the panel.
        expect(parseFloat(drawn().right)).toBeGreaterThanOrEqual(60);

        await wrapper.setProps({ focusNode: undefined });
        await flushPromises();
        expect(Math.max(...xs())).toBeGreaterThan(free);
      });
    });
  });
});
