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

import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { mount, flushPromises, config } from "@vue/test-utils";
import i18n from "@/locales";
import FlameGraphView from "@/components/traces/FlameGraphView.vue";
import { SEVERITY_MARKER_TOKEN } from "@/composables/traces/useSpanEvents";
import { createStore } from "vuex";

// The component reads the stream's configured timestamp column off the store so
// its event markers agree with the waterfall's.
const mockStore = createStore({
  state: {
    theme: "light",
    zoConfig: { timestamp_column: "@timestamp" },
  },
});

config.global.plugins = [...(config.global.plugins ?? []), i18n, mockStore];

// Stub ChartRenderer globally so defineAsyncComponent resolves synchronously
const ChartRendererStub = {
  name: "ChartRenderer",
  props: ["data"],
  emits: ["click"],
  template: '<div class="chart-renderer-stub"></div>',
};

// Stub TraceDetailsSidebar so defineAsyncComponent resolves
const TraceDetailsSidebarStub = {
  name: "TraceDetailsSidebar",
  props: [
    "span",
    "baseTracePosition",
    "searchQuery",
    "streamName",
    "serviceStreamsEnabled",
    "parentMode",
    "activeTab",
  ],
  emits: [
    "view-logs",
    "close",
    "select-span",
    "open-trace",
    "add-filter",
    "apply-filter-immediately",
    "update:activeTab",
  ],
  template: '<div class="trace-details-sidebar-stub"></div>',
};

// Mock serviceColorRegistry so getOrSetServiceColor returns predictable colors
vi.mock("@/utils/traces/serviceColorRegistry", () => ({
  getOrSetServiceColor: vi.fn((name: string) => {
    const colorMap: Record<string, string> = {
      "service-1": "#4caf50",
      "service-2": "#2196f3",
      "service-3": "#ff9800",
      "lime-service": "#84cc16",
      "violet-service": "#7c3aed",
    };
    return colorMap[name] || "#9CA3AF";
  }),
}));

// Mock useTraces composable
const mockSearchObj = {
  meta: {
    serviceColors: {
      "service-1": "#4caf50",
      "service-2": "#2196f3",
      "service-3": "#ff9800",
    },
  },
  data: {
    traceDetails: {
      selectedSpanId: null as string | null,
    },
  },
};

vi.mock("@/composables/useTraces", () => ({
  default: () => ({
    searchObj: mockSearchObj,
  }),
}));

// Mock formatDuration utility
vi.mock("@/composables/traces/useTraceProcessing", () => ({
  formatDuration: vi.fn((ms: number) => {
    if (ms < 1) return `${(ms * 1000).toFixed(2)}µs`;
    if (ms < 1000) return `${ms.toFixed(2)}ms`;
    return `${(ms / 1000).toFixed(2)}s`;
  }),
}));

// Mock span data
const createMockSpan = (overrides = {}) => ({
  span_id: "span-1",
  operationName: "GET /api/users",
  serviceName: "service-1",
  resolvedIdentity: "service-1",
  startOffsetMs: 0,
  durationMs: 100,
  depth: 0,
  hasError: false,
  ...overrides,
});

describe("FlameGraphView", () => {
  let wrapper: any;
  const mockSpans = [
    createMockSpan({
      span_id: "span-1",
      operationName: "GET /api/users",
      serviceName: "service-1",
      startOffsetMs: 0,
      durationMs: 100,
      depth: 0,
      hasError: false,
    }),
    createMockSpan({
      span_id: "span-2",
      operationName: "Database Query",
      serviceName: "service-2",
      startOffsetMs: 10,
      durationMs: 50,
      depth: 1,
      hasError: false,
    }),
    createMockSpan({
      span_id: "span-3",
      operationName: "External API Call",
      serviceName: "service-3",
      startOffsetMs: 70,
      durationMs: 20,
      depth: 1,
      hasError: true,
    }),
  ];

  beforeEach(() => {
    vi.clearAllMocks();
    config.global.stubs = {
      ChartRenderer: ChartRendererStub,
      TraceDetailsSidebar: TraceDetailsSidebarStub,
    };
    // Reset store state between tests
    mockSearchObj.data.traceDetails.selectedSpanId = null;
  });

  afterEach(() => {
    config.global.stubs = {};
    if (wrapper) {
      wrapper.unmount();
    }
  });

  describe("Component Mounting & Initialization", () => {
    it("should mount the component successfully", () => {
      wrapper = mount(FlameGraphView, {
        props: {
          spans: mockSpans,
          traceDuration: 100,
          selectedSpanId: null,
        },
      });

      expect(wrapper.exists()).toBe(true);
      expect(wrapper.find(".flame-graph-view").exists()).toBe(true);
    });

    it("should render ChartRenderer when data exists", async () => {
      wrapper = mount(FlameGraphView, {
        props: {
          spans: mockSpans,
          traceDuration: 100,
          selectedSpanId: null,
        },
      });

      await flushPromises();
      await wrapper.vm.$nextTick();

      expect(wrapper.find(".chart-renderer-stub").exists()).toBe(true);
    });

    it("should not render ChartRenderer when no data", async () => {
      wrapper = mount(FlameGraphView, {
        props: {
          spans: [],
          traceDuration: 0,
          selectedSpanId: null,
        },
      });

      await flushPromises();
      await wrapper.vm.$nextTick();

      expect(wrapper.find(".chart-renderer-stub").exists()).toBe(false);
    });
  });

  describe("Computed Properties", () => {
    it("should calculate total spans correctly", () => {
      wrapper = mount(FlameGraphView, {
        props: {
          spans: mockSpans,
          traceDuration: 100,
          selectedSpanId: null,
        },
      });

      expect(wrapper.vm.totalSpans).toBe(3);
    });

    it("should calculate depth correctly", () => {
      wrapper = mount(FlameGraphView, {
        props: {
          spans: mockSpans,
          traceDuration: 100,
          selectedSpanId: null,
        },
      });

      expect(wrapper.vm.maxDepth).toBe(1);
    });

    it("should return 0 for depth when no spans", () => {
      wrapper = mount(FlameGraphView, {
        props: {
          spans: [],
          traceDuration: 100,
          selectedSpanId: null,
        },
      });

      expect(wrapper.vm.maxDepth).toBe(0);
    });

    it("should determine hasData correctly with valid data", () => {
      wrapper = mount(FlameGraphView, {
        props: {
          spans: mockSpans,
          traceDuration: 100,
          selectedSpanId: null,
        },
      });

      expect(wrapper.vm.hasData).toBe(true);
    });

    it("should determine hasData as false with no spans", () => {
      wrapper = mount(FlameGraphView, {
        props: {
          spans: [],
          traceDuration: 100,
          selectedSpanId: null,
        },
      });

      expect(wrapper.vm.hasData).toBe(false);
    });

    it("should determine hasData as false with zero duration", () => {
      wrapper = mount(FlameGraphView, {
        props: {
          spans: mockSpans,
          traceDuration: 0,
          selectedSpanId: null,
        },
      });

      expect(wrapper.vm.hasData).toBe(false);
    });
  });

  describe("Display & UI", () => {
    it("should display total spans count", () => {
      wrapper = mount(FlameGraphView, {
        props: {
          spans: mockSpans,
          traceDuration: 100,
          selectedSpanId: null,
        },
      });

      expect(wrapper.text()).toContain("3");
      expect(wrapper.text()).toContain("spans");
    });

    it("should display depth", () => {
      wrapper = mount(FlameGraphView, {
        props: {
          spans: mockSpans,
          traceDuration: 100,
          selectedSpanId: null,
        },
      });

      expect(wrapper.text()).toContain("1");
      expect(wrapper.text()).toContain("depth");
    });

    it("should show empty state when no data", () => {
      wrapper = mount(FlameGraphView, {
        props: {
          spans: [],
          traceDuration: 0,
          selectedSpanId: null,
        },
      });

      expect(wrapper.text()).toContain("No spans to display");
    });

    it("should not show empty state when data exists", () => {
      wrapper = mount(FlameGraphView, {
        props: {
          spans: mockSpans,
          traceDuration: 100,
          selectedSpanId: null,
        },
      });

      expect(wrapper.text()).not.toContain("No spans to display");
    });

    it("should render chart container", () => {
      wrapper = mount(FlameGraphView, {
        props: {
          spans: mockSpans,
          traceDuration: 100,
          selectedSpanId: null,
        },
      });

      expect(wrapper.find(".flex-1").exists()).toBe(true);
    });
  });

  describe("Flame Graph Data Building", () => {
    it("should build flame graph data from spans", async () => {
      wrapper = mount(FlameGraphView, {
        props: {
          spans: mockSpans,
          traceDuration: 100,
          selectedSpanId: null,
        },
      });

      await flushPromises();
      await wrapper.vm.$nextTick();

      const { data } = wrapper.vm.flameGraphDataAndDepth;
      expect(data).toBeDefined();
      expect(Array.isArray(data)).toBe(true);
    });

    it("should calculate percentage position correctly", async () => {
      wrapper = mount(FlameGraphView, {
        props: {
          spans: mockSpans,
          traceDuration: 100,
          selectedSpanId: null,
        },
      });

      await wrapper.vm.$nextTick();

      const { data } = wrapper.vm.flameGraphDataAndDepth;

      // First span: starts at 0, duration 100ms out of 100ms total = 100%
      expect(data[0].value[0]).toBe(0); // start at 0%
      expect(data[0].value[2]).toBe(100); // width 100%
    });

    it("should include span data in flame graph nodes", async () => {
      wrapper = mount(FlameGraphView, {
        props: {
          spans: mockSpans,
          traceDuration: 100,
          selectedSpanId: null,
        },
      });

      await wrapper.vm.$nextTick();

      const { data } = wrapper.vm.flameGraphDataAndDepth;

      expect(data[0].spanData).toBeDefined();
      expect(data[0].spanData.operationName).toBe("GET /api/users");
    });

    it("should apply service colors from searchObj", async () => {
      wrapper = mount(FlameGraphView, {
        props: {
          spans: mockSpans,
          traceDuration: 100,
          selectedSpanId: null,
        },
      });

      await wrapper.vm.$nextTick();

      const { data } = wrapper.vm.flameGraphDataAndDepth;

      expect(data[0].itemStyle.color).toBe("#4caf50"); // service-1 color
    });

    it("should use default color for unknown services", async () => {
      const unknownServiceSpan = [
        createMockSpan({
          serviceName: "unknown-service",
          resolvedIdentity: "unknown-service",
        }),
      ];

      wrapper = mount(FlameGraphView, {
        props: {
          spans: unknownServiceSpan,
          traceDuration: 100,
          selectedSpanId: null,
        },
      });

      await wrapper.vm.$nextTick();

      const { data } = wrapper.vm.flameGraphDataAndDepth;

      expect(data[0].itemStyle.color).toBe("#9CA3AF"); // default color
    });

    it("should highlight error spans with red border", async () => {
      wrapper = mount(FlameGraphView, {
        props: {
          spans: mockSpans,
          traceDuration: 100,
          selectedSpanId: null,
        },
      });

      await wrapper.vm.$nextTick();

      const { data } = wrapper.vm.flameGraphDataAndDepth;
      const errorSpan = data.find((d: any) => d.spanData.span_id === "span-3");

      expect(errorSpan.itemStyle.borderColor).toBe("#EF4444"); // red for errors
      expect(errorSpan.itemStyle.borderWidth).toBe(2);
    });

    it("should use white border for normal spans", async () => {
      wrapper = mount(FlameGraphView, {
        props: {
          spans: mockSpans,
          traceDuration: 100,
          selectedSpanId: null,
        },
      });

      await wrapper.vm.$nextTick();

      const { data } = wrapper.vm.flameGraphDataAndDepth;
      const normalSpan = data.find((d: any) => d.spanData.span_id === "span-1");

      expect(normalSpan.itemStyle.borderColor).toBe("#ffffff");
      expect(normalSpan.itemStyle.borderWidth).toBe(1);
    });

    it("should include spans with tiny duration using minimum 0.1% width", async () => {
      const tinySpan = [
        createMockSpan({
          span_id: "tiny",
          durationMs: 0.01, // Very small duration: 0.01/10000 * 100 = 0.00001%
          startOffsetMs: 0,
        }),
      ];

      wrapper = mount(FlameGraphView, {
        props: {
          spans: tinySpan,
          traceDuration: 10000, // Large total duration
          selectedSpanId: null,
        },
      });

      await wrapper.vm.$nextTick();

      const { data } = wrapper.vm.flameGraphDataAndDepth;

      // Tiny spans are included with a minimum 0.1% width so they remain visible
      expect(data.length).toBe(1);
      expect(data[0].value[2]).toBe(0.1);
    });
  });

  describe("Chart Interaction", () => {
    it("should open bottom panel and set selectedSpanId when span is clicked", async () => {
      wrapper = mount(FlameGraphView, {
        props: {
          spans: mockSpans,
          traceDuration: 100,
          selectedSpanId: null,
        },
      });

      await flushPromises();
      await wrapper.vm.$nextTick();

      // Sidebar should not be visible initially
      expect(wrapper.vm.sidebarVisible).toBe(false);

      // Click a span
      wrapper.vm.handleChartClick({
        data: {
          spanData: {
            span_id: "span-1",
          },
        },
      });

      await flushPromises();
      await wrapper.vm.$nextTick();

      // Should open the bottom panel
      expect(wrapper.vm.sidebarVisible).toBe(true);
      // Should emit select-span with the span id
      expect(wrapper.emitted("select-span")).toBeTruthy();
      expect(wrapper.emitted("select-span")[0]).toEqual(["span-1"]);
    });

    it("should not open bottom panel when clicking without span data", async () => {
      wrapper = mount(FlameGraphView, {
        props: {
          spans: mockSpans,
          traceDuration: 100,
          selectedSpanId: null,
        },
      });

      await flushPromises();
      await wrapper.vm.$nextTick();

      // Click without span data
      wrapper.vm.handleChartClick({ data: null });

      expect(wrapper.vm.sidebarVisible).toBe(false);
    });

    it("should render TraceDetailsSidebar when bottom panel is open", async () => {
      wrapper = mount(FlameGraphView, {
        props: {
          spans: mockSpans,
          traceDuration: 100,
          selectedSpanId: null,
        },
      });

      await flushPromises();
      await wrapper.vm.$nextTick();

      // Sidebar should not be rendered initially
      expect(wrapper.find(".trace-details-sidebar-stub").exists()).toBe(false);

      // Click a span to open the panel
      wrapper.vm.handleChartClick({
        data: {
          spanData: {
            span_id: "span-1",
          },
        },
      });
      await wrapper.vm.$nextTick();

      // Sidebar should now be rendered
      expect(wrapper.find(".trace-details-sidebar-stub").exists()).toBe(true);
    });
  });

  describe("Bottom Panel Behavior", () => {
    it("should close sidebar and emit close event", async () => {
      wrapper = mount(FlameGraphView, {
        props: {
          spans: mockSpans,
          traceDuration: 100,
          selectedSpanId: null,
        },
      });

      // Open sidebar first
      wrapper.vm.sidebarVisible = true;
      await wrapper.vm.$nextTick();

      // Close sidebar
      wrapper.vm.closeSidebar();

      expect(wrapper.vm.sidebarVisible).toBe(false);
      expect(wrapper.emitted("close")).toBeTruthy();
    });

    it("should close sidebar when selectedSpanId prop becomes null", async () => {
      wrapper = mount(FlameGraphView, {
        props: {
          spans: mockSpans,
          traceDuration: 100,
          selectedSpanId: "span-1",
        },
      });

      // Open sidebar
      wrapper.vm.sidebarVisible = true;
      await wrapper.vm.$nextTick();

      // Change prop to null (simulating parent clearing selection)
      await wrapper.setProps({ selectedSpanId: null });
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.sidebarVisible).toBe(false);
    });

    it("should emit select-span when handleSelectSpan is called", async () => {
      wrapper = mount(FlameGraphView, {
        props: {
          spans: mockSpans,
          traceDuration: 100,
          selectedSpanId: null,
        },
      });

      wrapper.vm.handleSelectSpan("span-2");

      expect(wrapper.emitted("select-span")).toBeTruthy();
      expect(wrapper.emitted("select-span")[0]).toEqual(["span-2"]);
    });

    it("should set sidebarActiveTab default to attributes", () => {
      wrapper = mount(FlameGraphView, {
        props: {
          spans: mockSpans,
          traceDuration: 100,
          selectedSpanId: null,
        },
      });

      expect(wrapper.vm.sidebarActiveTab).toBe("attributes");
    });
  });

  describe("New Props", () => {
    it("should accept spanMap prop and compute selectedSpan", async () => {
      const spanMap = {
        "span-1": createMockSpan({ span_id: "span-1" }),
        "span-2": createMockSpan({ span_id: "span-2" }),
      };

      wrapper = mount(FlameGraphView, {
        props: {
          spans: mockSpans,
          traceDuration: 100,
          selectedSpanId: "span-1",
          spanMap,
        },
      });

      await wrapper.vm.$nextTick();

      expect(wrapper.vm.selectedSpan).toEqual(spanMap["span-1"]);
    });

    it("should return null from selectedSpan when spanId not in spanMap", () => {
      wrapper = mount(FlameGraphView, {
        props: {
          spans: mockSpans,
          traceDuration: 100,
          selectedSpanId: "nonexistent",
          spanMap: {},
        },
      });

      expect(wrapper.vm.selectedSpan).toBeNull();
    });

    it("should accept streamName and parentMode props", () => {
      wrapper = mount(FlameGraphView, {
        props: {
          spans: mockSpans,
          traceDuration: 100,
          selectedSpanId: null,
          streamName: "test-stream",
          parentMode: "embedded",
        },
      });

      expect(wrapper.props("streamName")).toBe("test-stream");
      expect(wrapper.props("parentMode")).toBe("embedded");
    });
  });

  describe("Chart Updates", () => {
    it("should update flame graph data when spans change", async () => {
      wrapper = mount(FlameGraphView, {
        props: {
          spans: mockSpans,
          traceDuration: 100,
          selectedSpanId: null,
        },
      });

      await flushPromises();
      await wrapper.vm.$nextTick();

      const newSpans = [
        createMockSpan({
          span_id: "new-span",
          operationName: "New Operation",
        }),
      ];

      await wrapper.setProps({ spans: newSpans });
      await wrapper.vm.$nextTick();

      const { data } = wrapper.vm.flameGraphDataAndDepth;
      expect(data[0].spanData.operationName).toBe("New Operation");
    });

    it("should update flame graph data when traceDuration changes", async () => {
      wrapper = mount(FlameGraphView, {
        props: {
          spans: mockSpans,
          traceDuration: 100,
          selectedSpanId: null,
        },
      });

      await flushPromises();
      await wrapper.vm.$nextTick();

      const { data: dataBefore } = wrapper.vm.flameGraphDataAndDepth;
      const widthBefore = dataBefore[0].value[2]; // width percentage

      await wrapper.setProps({ traceDuration: 200 });
      await wrapper.vm.$nextTick();

      const { data: dataAfter } = wrapper.vm.flameGraphDataAndDepth;
      const widthAfter = dataAfter[0].value[2];

      // Same 100ms span over 200ms trace = 50% (was 100% over 100ms)
      expect(widthAfter).toBeLessThan(widthBefore);
    });

    it("should apply selection highlight when selectedSpanId changes", async () => {
      wrapper = mount(FlameGraphView, {
        props: {
          spans: mockSpans,
          traceDuration: 100,
          selectedSpanId: null,
        },
      });

      await flushPromises();
      await wrapper.vm.$nextTick();

      await wrapper.setProps({ selectedSpanId: "span-1" });
      await wrapper.vm.$nextTick();

      const { data } = wrapper.vm.flameGraphDataAndDepth;
      const selectedItem = data.find((d: any) => d.spanData.span_id === "span-1");
      expect(selectedItem.itemStyle.borderColor).toBe("#2563EB");
      expect(selectedItem.itemStyle.borderWidth).toBe(3);
    });
  });

  describe("Resize Handling", () => {
    it("should compute correct chartContentHeight for given spans", async () => {
      wrapper = mount(FlameGraphView, {
        props: {
          spans: mockSpans,
          traceDuration: 100,
          selectedSpanId: null,
        },
      });

      await wrapper.vm.$nextTick();

      // chartContentHeight must be a positive number
      expect(wrapper.vm.chartContentHeight).toBeGreaterThan(0);
    });

    it("should not error when mouse cursor moves over an empty chart", () => {
      wrapper = mount(FlameGraphView, {
        props: {
          spans: [],
          traceDuration: 0,
          selectedSpanId: null,
        },
      });

      const mockEvent = {
        clientX: 50,
        currentTarget: {
          getBoundingClientRect: () => ({ left: 0, width: 500 }),
        },
      } as unknown as MouseEvent;

      // handleChartMouseMove returns early when !hasData — should not throw
      expect(() => wrapper.vm.handleChartMouseMove(mockEvent)).not.toThrow();
    });
  });

  describe("Cleanup", () => {
    it("should unmount cleanly when chart is rendered", async () => {
      wrapper = mount(FlameGraphView, {
        props: {
          spans: mockSpans,
          traceDuration: 100,
          selectedSpanId: null,
        },
      });

      await flushPromises();
      await wrapper.vm.$nextTick();

      expect(() => wrapper.unmount()).not.toThrow();
    });

    it("should not error on unmount when chart was never rendered", () => {
      wrapper = mount(FlameGraphView, {
        props: {
          spans: [],
          traceDuration: 0,
          selectedSpanId: null,
        },
      });

      expect(() => wrapper.unmount()).not.toThrow();
    });
  });

  describe("Edge Cases", () => {
    it("should handle single span correctly", () => {
      const singleSpan = [createMockSpan()];

      wrapper = mount(FlameGraphView, {
        props: {
          spans: singleSpan,
          traceDuration: 100,
          selectedSpanId: null,
        },
      });

      expect(wrapper.vm.totalSpans).toBe(1);
      expect(wrapper.vm.maxDepth).toBe(0);
      expect(wrapper.vm.hasData).toBe(true);
    });

    it("computes the max depth of 200,000 spans without a RangeError", () => {
      // A parent chain keeps row placement linear, so the test measures maxDepth, not layout.
      const spans = Array.from({ length: 200_000 }, (_, i) =>
        createMockSpan({
          span_id: `span-${i}`,
          parent_span_id: i === 0 ? "" : `span-${i - 1}`,
          depth: i % 13,
          startOffsetMs: 0,
          durationMs: 1,
        }),
      );
      wrapper = mount(FlameGraphView, {
        props: { spans, traceDuration: 100, selectedSpanId: null },
      });
      expect(wrapper.vm.maxDepth).toBe(12);
    }, 60_000);

    it("places a 20,000-level parent chain on 20,000 rows", () => {
      const chain = Array.from({ length: 20_000 }, (_, i) =>
        createMockSpan({
          span_id: `span-${i}`,
          parent_span_id: i === 0 ? "" : `span-${i - 1}`,
          depth: i,
          startOffsetMs: i * 0.001,
          durationMs: 100 - i * 0.002,
        }),
      );
      wrapper = mount(FlameGraphView, {
        props: { spans: chain, traceDuration: 100, selectedSpanId: null },
      });
      const { rowMap, maxRow } = wrapper.vm.visualLayout;
      expect(rowMap.size).toBe(20_000);
      expect(maxRow).toBe(19_999);
      expect(rowMap.get("span-12345")).toBe(12_345);
    });

    it("keeps the pre-order row placement of a branching tree", () => {
      const tree = [
        createMockSpan({ span_id: "a", depth: 0, startOffsetMs: 0, durationMs: 100 }),
        createMockSpan({
          span_id: "b",
          parent_span_id: "a",
          depth: 1,
          startOffsetMs: 0,
          durationMs: 50,
        }),
        createMockSpan({
          span_id: "c",
          parent_span_id: "a",
          depth: 1,
          startOffsetMs: 10,
          durationMs: 50,
        }),
        createMockSpan({
          span_id: "d",
          parent_span_id: "b",
          depth: 2,
          startOffsetMs: 5,
          durationMs: 25,
        }),
      ];
      wrapper = mount(FlameGraphView, {
        props: { spans: tree, traceDuration: 100, selectedSpanId: null },
      });
      const { rowMap, maxRow } = wrapper.vm.visualLayout;
      expect(Object.fromEntries(rowMap)).toEqual({ a: 0, b: 1, d: 2, c: 3 });
      expect(maxRow).toBe(3);
    });

    it("lays out a root whose parent is in the trace, as in a loop of parents, clear of the other root", () => {
      const span = (span_id: string, parent_span_id: string, depth: number) =>
        createMockSpan({ span_id, parent_span_id, depth, startOffsetMs: 0, durationMs: 100 });
      wrapper = mount(FlameGraphView, {
        props: {
          spans: [span("root", "", 0), span("a", "b", 0), span("b", "a", 1)],
          traceDuration: 100,
          selectedSpanId: null,
        },
      });
      const { rowMap } = wrapper.vm.visualLayout;
      expect([rowMap.get("root"), rowMap.get("a"), rowMap.get("b")]).toEqual([0, 1, 2]);
    });

    it("should handle very deep trace (many depth levels)", () => {
      const deepSpans = Array.from({ length: 10 }, (_, i) =>
        createMockSpan({
          span_id: `span-${i}`,
          depth: i,
          durationMs: 10,
          startOffsetMs: i * 10,
        }),
      );

      wrapper = mount(FlameGraphView, {
        props: {
          spans: deepSpans,
          traceDuration: 100,
          selectedSpanId: null,
        },
      });

      expect(wrapper.vm.maxDepth).toBe(9);
    });

    it("should handle spans with zero duration", async () => {
      const zeroDurationSpan = [
        createMockSpan({
          durationMs: 0,
        }),
      ];

      wrapper = mount(FlameGraphView, {
        props: {
          spans: zeroDurationSpan,
          traceDuration: 100,
          selectedSpanId: null,
        },
      });

      await wrapper.vm.$nextTick();

      const { data } = wrapper.vm.flameGraphDataAndDepth;

      // Zero-duration spans are included with the minimum 0.1% width
      expect(data.length).toBe(1);
      expect(data[0].value[2]).toBe(0.1);
    });

    it("should handle negative start offset gracefully", async () => {
      const negativeOffsetSpan = [
        createMockSpan({
          startOffsetMs: -10, // Invalid negative offset
          durationMs: 50,
        }),
      ];

      wrapper = mount(FlameGraphView, {
        props: {
          spans: negativeOffsetSpan,
          traceDuration: 100,
          selectedSpanId: null,
        },
      });

      await wrapper.vm.$nextTick();

      // Should not throw error when accessing computed
      expect(() => wrapper.vm.flameGraphDataAndDepth).not.toThrow();
    });

    it("should handle very large trace duration", async () => {
      wrapper = mount(FlameGraphView, {
        props: {
          spans: mockSpans,
          traceDuration: 1000000, // Very large duration
          selectedSpanId: null,
        },
      });

      await wrapper.vm.$nextTick();

      const { data } = wrapper.vm.flameGraphDataAndDepth;

      // All spans are included; each gets the minimum 0.1% width since their natural
      // percentage is far below the threshold against a 1,000,000ms trace duration
      expect(data.length).toBe(mockSpans.length);
      data.forEach((d: any) => expect(d.value[2]).toBe(0.1));
    });

    it("should treat undefined selectedSpanId as null and return null selectedSpan", () => {
      wrapper = mount(FlameGraphView, {
        props: {
          spans: mockSpans,
          traceDuration: 100,
          selectedSpanId: undefined,
        },
      });

      // withDefaults maps undefined → null; selectedSpan must also be null
      expect(wrapper.props("selectedSpanId")).toBeNull();
      expect(wrapper.vm.selectedSpan).toBeNull();
    });
  });

  describe("Props Validation", () => {
    it("should accept valid props", () => {
      wrapper = mount(FlameGraphView, {
        props: {
          spans: mockSpans,
          traceDuration: 100,
          selectedSpanId: "span-1",
        },
      });

      expect(wrapper.props("spans")).toEqual(mockSpans);
      expect(wrapper.props("traceDuration")).toBe(100);
      expect(wrapper.props("selectedSpanId")).toBe("span-1");
    });

    it("should use default null for selectedSpanId", () => {
      wrapper = mount(FlameGraphView, {
        props: {
          spans: mockSpans,
          traceDuration: 100,
        },
      });

      expect(wrapper.props("selectedSpanId")).toBeNull();
    });
  });

  describe("Tooltip Formatter", () => {
    const getFormatter = (w: any) => w.vm.chartOptions.tooltip.formatter;

    it("should format tooltip with span information", async () => {
      wrapper = mount(FlameGraphView, {
        props: {
          spans: mockSpans,
          traceDuration: 100,
          selectedSpanId: null,
        },
      });

      await wrapper.vm.$nextTick();

      const formatter = getFormatter(wrapper);
      const result = formatter({
        data: {
          spanData: {
            operationName: "GET /api/users",
            serviceName: "service-1",
            durationMs: 100,
            hasError: false,
          },
        },
      });

      expect(result).toContain("GET /api/users");
      expect(result).toContain("service-1");
      expect(result).toContain("100.00%");
      expect(result).toContain("Service:");
      expect(result).toContain("Duration:");
      expect(result).toContain("% of trace:");
    });

    it("should show error indicator in tooltip for error spans", async () => {
      wrapper = mount(FlameGraphView, {
        props: {
          spans: mockSpans,
          traceDuration: 100,
          selectedSpanId: null,
        },
      });

      await wrapper.vm.$nextTick();

      const result = getFormatter(wrapper)({
        data: {
          spanData: {
            operationName: "Failed Operation",
            serviceName: "service-error",
            durationMs: 50,
            hasError: true,
          },
        },
      });

      expect(result).toContain("⚠ Has errors");
      expect(result).toContain('class="text-flame-tooltip-error mt-1"');
    });

    it("should not show error indicator for normal spans", async () => {
      wrapper = mount(FlameGraphView, {
        props: {
          spans: mockSpans,
          traceDuration: 100,
          selectedSpanId: null,
        },
      });

      await wrapper.vm.$nextTick();

      const result = getFormatter(wrapper)({
        data: {
          spanData: {
            operationName: "Normal Operation",
            serviceName: "service-normal",
            durationMs: 50,
            hasError: false,
          },
        },
      });

      expect(result).not.toContain("⚠ Has errors");
    });

    it("should calculate percentage correctly in tooltip", async () => {
      wrapper = mount(FlameGraphView, {
        props: {
          spans: mockSpans,
          traceDuration: 200,
          selectedSpanId: null,
        },
      });

      await wrapper.vm.$nextTick();

      const result = getFormatter(wrapper)({
        data: {
          spanData: {
            operationName: "Test Operation",
            serviceName: "test-service",
            durationMs: 50, // 50ms out of 200ms = 25%
            hasError: false,
          },
        },
      });

      expect(result).toContain("25.00%");
    });

    it("should call formatDuration utility for duration display", async () => {
      wrapper = mount(FlameGraphView, {
        props: {
          spans: mockSpans,
          traceDuration: 100,
          selectedSpanId: null,
        },
      });

      await wrapper.vm.$nextTick();

      const { formatDuration } = await import("@/composables/traces/useTraceProcessing");

      getFormatter(wrapper)({
        data: {
          spanData: {
            operationName: "Test",
            serviceName: "test",
            durationMs: 1500,
            hasError: false,
          },
        },
      });

      expect(formatDuration).toHaveBeenCalledWith(1500);
    });

    it("should include proper HTML structure and styling", async () => {
      wrapper = mount(FlameGraphView, {
        props: {
          spans: mockSpans,
          traceDuration: 100,
          selectedSpanId: null,
        },
      });

      await wrapper.vm.$nextTick();

      const result = getFormatter(wrapper)({
        data: {
          spanData: {
            operationName: "Test",
            serviceName: "test",
            durationMs: 100,
            hasError: false,
          },
        },
      });

      expect(result).toContain("<div");
      expect(result).toContain("font-weight: bold");
      expect(result).toContain("font-size: var(--text-2xs)");
      expect(result).toContain("display: flex");
      expect(result).toContain("justify-content: space-between");
      expect(result).toContain('class="text-flame-tooltip-label"');
    });

    it("should handle very small percentages correctly", async () => {
      wrapper = mount(FlameGraphView, {
        props: {
          spans: mockSpans,
          traceDuration: 10000,
          selectedSpanId: null,
        },
      });

      await wrapper.vm.$nextTick();

      const result = getFormatter(wrapper)({
        data: {
          spanData: {
            operationName: "Tiny Span",
            serviceName: "test",
            durationMs: 1, // 1ms out of 10000ms = 0.01%
            hasError: false,
          },
        },
      });

      expect(result).toContain("0.01%");
    });

    it("should escape HTML special characters in tooltip to prevent XSS", async () => {
      wrapper = mount(FlameGraphView, {
        props: {
          spans: mockSpans,
          traceDuration: 100,
          selectedSpanId: null,
        },
      });

      await wrapper.vm.$nextTick();

      const result = getFormatter(wrapper)({
        data: {
          spanData: {
            operationName: "<script>alert('xss')</script>",
            serviceName: "<img src=x onerror=alert('xss')>",
            durationMs: 100,
            hasError: false,
          },
        },
      });

      // Raw tags must not appear in the output
      expect(result).not.toContain("<script>");
      expect(result).not.toContain("<img");
      // Escaped entities must be present instead (single quotes are not escaped)
      expect(result).toContain("&lt;script&gt;alert('xss')&lt;/script&gt;");
      expect(result).toContain("&lt;img src=x onerror=alert('xss')&gt;");
    });
  });

  describe("timelineTicks computed", () => {
    it("should return 5 ticks", () => {
      wrapper = mount(FlameGraphView, {
        props: { spans: mockSpans, traceDuration: 1000, selectedSpanId: null },
      });
      expect(wrapper.vm.timelineTicks).toHaveLength(5);
    });

    it("should have label, left, and transform on each tick", () => {
      wrapper = mount(FlameGraphView, {
        props: { spans: mockSpans, traceDuration: 1000, selectedSpanId: null },
      });
      const ticks = wrapper.vm.timelineTicks;
      ticks.forEach((tick: any) => {
        expect(tick).toHaveProperty("label");
        expect(tick).toHaveProperty("left");
        expect(tick).toHaveProperty("transform");
      });
    });

    it("should use translateX(-100%) for the last tick", () => {
      wrapper = mount(FlameGraphView, {
        props: { spans: mockSpans, traceDuration: 1000, selectedSpanId: null },
      });
      const ticks = wrapper.vm.timelineTicks;
      const lastTick = ticks[ticks.length - 1];
      expect(lastTick.transform).toContain("translateX(-100%)");
    });

    it("should use translateY(-50%) for non-last ticks", () => {
      wrapper = mount(FlameGraphView, {
        props: { spans: mockSpans, traceDuration: 1000, selectedSpanId: null },
      });
      const ticks = wrapper.vm.timelineTicks;
      // First tick should be translateY(-50%) only
      expect(ticks[0].transform).toBe("translateY(-50%)");
    });

    it("should return 5 ticks when traceDuration is 0", () => {
      wrapper = mount(FlameGraphView, {
        props: { spans: [], traceDuration: 0, selectedSpanId: null },
      });
      expect(wrapper.vm.timelineTicks).toHaveLength(5);
    });
  });

  describe("cursor state", () => {
    it("should initialize cursorVisible as false", () => {
      wrapper = mount(FlameGraphView, {
        props: { spans: mockSpans, traceDuration: 100, selectedSpanId: null },
      });
      expect(wrapper.vm.cursorVisible).toBe(false);
    });

    it("should set cursorVisible to false on mouseleave", async () => {
      wrapper = mount(FlameGraphView, {
        props: { spans: mockSpans, traceDuration: 100, selectedSpanId: null },
      });
      // Put cursor in visible state first via the public mousemove handler
      wrapper.vm.handleChartMouseMove({
        clientX: 60,
        currentTarget: { getBoundingClientRect: () => ({ left: 10, width: 500 }) },
      });
      expect(wrapper.vm.cursorVisible).toBe(true);
      // Trigger mouseleave on the chart wrapper div
      const chartWrapper = wrapper.find('[data-test="flame-graph-view-chart-wrapper"]');
      expect(chartWrapper.exists()).toBe(true);
      await chartWrapper.trigger("mouseleave");
      expect(wrapper.vm.cursorVisible).toBe(false);
    });

    it("should not update cursor when hasData is false", () => {
      wrapper = mount(FlameGraphView, {
        props: { spans: [], traceDuration: 0, selectedSpanId: null },
      });
      // handleChartMouseMove returns early when !hasData
      const mockEvent = {
        clientX: 50,
        currentTarget: {
          getBoundingClientRect: () => ({
            left: 0,
            width: 500,
          }),
        },
      } as unknown as MouseEvent;
      wrapper.vm.handleChartMouseMove(mockEvent);
      expect(wrapper.vm.cursorVisible).toBe(false);
    });

    it("should update cursorX and cursorVisible when hasData is true", () => {
      wrapper = mount(FlameGraphView, {
        props: { spans: mockSpans, traceDuration: 100, selectedSpanId: null },
      });
      const mockEvent = {
        clientX: 60,
        currentTarget: {
          getBoundingClientRect: () => ({ left: 10, width: 500 }),
        },
      } as unknown as MouseEvent;
      wrapper.vm.handleChartMouseMove(mockEvent);
      expect(wrapper.vm.cursorVisible).toBe(true);
      expect(wrapper.vm.cursorX).toBe(50); // clientX - rect.left
    });

    it("should update cursorTimeLabel on mouse move", () => {
      wrapper = mount(FlameGraphView, {
        props: { spans: mockSpans, traceDuration: 100, selectedSpanId: null },
      });
      // clientX=60, rect.left=10 → offsetX=50; gridWidth=500-10-10=480
      // fraction = (50-10)/480 ≈ 0.0833; time = 0.0833 * 100 ≈ 8.33ms → "8.33ms" via mock
      const mockEvent = {
        clientX: 60,
        currentTarget: {
          getBoundingClientRect: () => ({ left: 10, width: 500 }),
        },
      } as unknown as MouseEvent;
      wrapper.vm.handleChartMouseMove(mockEvent);
      // The mocked formatDuration returns "<value>ms" for values in [1, 1000)
      expect(wrapper.vm.cursorTimeLabel).toMatch(/^\d+\.\d+ms$/);
    });
  });
});

describe("FlameGraphView span event markers", () => {
  // start_time is nanoseconds; durationMs is milliseconds. The two events land
  // at 0% and 40% of the block. Omitting start_time makes the builder return []
  // and every assertion below would fail for the wrong reason.
  const spanStartNs = 1752490492843000000;
  const spanWithEvents = {
    span_id: "s1",
    operationName: "op",
    serviceName: "svc",
    resolvedIdentity: "svc",
    start_time: spanStartNs,
    startOffsetMs: 0,
    durationMs: 100,
    depth: 0,
    hasError: false,
    events: [
      { name: "a", _timestamp: spanStartNs },
      { name: "b", _timestamp: spanStartNs + 40_000_000 },
    ],
  };

  const mountView = () =>
    mount(FlameGraphView, {
      props: { spans: [spanWithEvents], traceDuration: 100, selectedSpanId: null },
    });

  it("builds marker children for a span with events", () => {
    const markers = mountView().vm.buildSpanEventMarkers(spanWithEvents, 400);

    expect(markers).toHaveLength(2);
  });

  it("returns no markers for a span with no events", () => {
    const markers = mountView().vm.buildSpanEventMarkers({ ...spanWithEvents, events: [] }, 400);

    expect(markers).toEqual([]);
  });

  // Below the legibility floor, positioning inside a block whose width is
  // already floored at 0.1% would be an invented position.
  it("collapses to a single leading-edge flag on a narrow block", () => {
    const markers = mountView().vm.buildSpanEventMarkers(spanWithEvents, 10);

    expect(markers).toHaveLength(1);
    expect(markers[0].isFlag).toBe(true);
    expect(markers[0].count).toBe(2);
  });

  // renderItem is where markers actually reach the canvas: they must be
  // children of the block's group so they share its coordinate system.
  const renderBlock = (wrapper: any, blockWidth: number) => {
    const renderItem = wrapper.vm.chartOptions.series[0].renderItem;
    const api = {
      value: (i: number) => [0, 0, blockWidth, 100][i],
      coord: ([xPct]: number[]) => [xPct * 10, 0],
      style: (s: any) => s,
    };
    return renderItem({ dataIndex: 0 }, api);
  };

  it("returns the block and its markers as one group", () => {
    const result = renderBlock(mountView(), 100);

    expect(result.type).toBe("group");
    expect(result.children[0].type).toBe("rect");
    expect(result.children.length).toBeGreaterThan(1);
  });

  it("leaves markers silent so hover and click stay on the block", () => {
    const result = renderBlock(mountView(), 100);

    expect(result.children.slice(1).every((c: any) => c.silent)).toBe(true);
  });

  it.each([
    ["lime-service", "#000000"],
    ["violet-service", "#ffffff"],
  ])("picks a label colour that contrasts with the %s bar", (service, expected) => {
    const wrapper = mount(FlameGraphView, {
      props: {
        spans: [{ ...spanWithEvents, resolvedIdentity: service, events: [] }],
        traceDuration: 100,
        selectedSpanId: null,
      },
    });

    expect(renderBlock(wrapper, 100).textContent.style.fill).toBe(expected);
  });

  it("returns a bare rect for a span with no events", () => {
    const wrapper = mount(FlameGraphView, {
      props: {
        spans: [{ ...spanWithEvents, events: [] }],
        traceDuration: 100,
        selectedSpanId: null,
      },
    });

    expect(renderBlock(wrapper, 100).type).toBe("rect");
  });

  it("gives the flag the highest severity present", () => {
    const withError = {
      ...spanWithEvents,
      events: [
        { name: "a", level: "INFO", _timestamp: spanStartNs },
        { name: "b", level: "ERROR", _timestamp: spanStartNs + 40_000_000 },
      ],
    };

    expect(mountView().vm.buildSpanEventMarkers(withError, 10)[0].severity).toBe("error");
  });

  // Regression: this surface read the events payload with no timestamp column,
  // so it saw only `_timestamp`. The waterfall and the sidebar both pass the
  // configured column, and an event carrying only that column was silently
  // dropped here while showing up on the other two.
  it("reads events through the configured timestamp column", () => {
    const configuredColumnOnly = {
      ...spanWithEvents,
      events: [{ name: "a", "@timestamp": spanStartNs + 40_000_000 }],
    };

    expect(mountView().vm.buildSpanEventMarkers(configuredColumnOnly, 400)).toHaveLength(1);
  });

  const mountWithErrorEvent = () =>
    mount(FlameGraphView, {
      props: {
        spans: [
          {
            ...spanWithEvents,
            events: [{ name: "boom", level: "ERROR", _timestamp: spanStartNs + 40_000_000 }],
          },
        ],
        traceDuration: 100,
        selectedSpanId: null,
      },
    });

  // No tier carries a halo on any surface — a ring was 40% of a 3px tick's width
  // and out-shouted the fill. This surface must agree, or the canvas and the DOM
  // drift the way a hardcoded #ffffff once made them drift. Both tiers are
  // checked because the halo previously applied to error but not info.
  it("strokes no marker on any tier", () => {
    for (const wrapper of [mountView(), mountWithErrorEvent()]) {
      const marker = renderBlock(wrapper, 100).children[1];

      expect(marker.style.fill).toBeDefined();
      expect(marker.style.stroke).toBeUndefined();
      expect(marker.style.lineWidth).toBeUndefined();
    }
  });

  // 3px matches the DOM surfaces' `w-0.75`; a canvas cannot take the class, so
  // the number is restated there and must not drift from it.
  //
  // NOTE on the argument: renderBlock's second parameter is the series' width
  // *percentage*, which the api stub's `coord` scales by 10 to reach pixels. So
  // `2` is a 20px block — under MARKER_LEGIBILITY_FLOOR_PX (24), which is what
  // collapses the markers to a single leading-edge flag — while `100` is 1000px.
  it("draws positioned markers at the shared 3px width and the flag wider", () => {
    const positioned = renderBlock(mountView(), 100).children[1];
    expect(positioned.shape.width).toBe(3);

    const flag = renderBlock(mountView(), 2).children[1];
    expect(flag.shape.width).toBe(4);
  });

  // Markers used to sit inset inside the block, which left them wholly on an
  // arbitrary service colour with no outline and no overhang — this was the one
  // surface carrying neither channel the marker vocabulary relies on. They now
  // overhang by 1px on each side, exactly as the waterfall tick overhangs its
  // bar, so part of every mark lands on the chart background.
  it("overhangs its block by 1px top and bottom", () => {
    const group = renderBlock(mountView(), 100);
    const block = group.children[0];
    const marker = group.children[1];

    expect(marker.shape.y).toBe(block.shape.y - 1);
    expect(marker.shape.y + marker.shape.height).toBe(block.shape.y + block.shape.height + 1);
  });

  // The overhang has to fit the gutter it borrows from. Rows are pitched
  // BLOCK_HEIGHT + BLOCK_PADDING apart, so a 1px overhang on each side leaves
  // 1px of the 2px gutter clear and never reaches the neighbouring block.
  it("keeps the overhang inside the inter-row gutter", () => {
    const group = renderBlock(mountView(), 100);
    const marker = group.children[1];
    const block = group.children[0];
    const rowPitch = 24 + 2;

    const overhangEachSide = (marker.shape.height - block.shape.height) / 2;
    expect(overhangEachSide * 2).toBeLessThan(rowPitch - block.shape.height + 1);
  });

  // The root row sits at depth 0. Without a row origin offset its top overhang
  // would land at canvas y = -1 — off the top edge, and the custom series sets
  // no `clip`, so nothing would catch it.
  it("keeps the root row's overhang on the canvas", () => {
    const marker = renderBlock(mountView(), 100).children[1];

    expect(marker.shape.y).toBeGreaterThanOrEqual(0);
  });
});

describe("FlameGraphView zoom", () => {
  const span = (span_id: string, startOffsetMs: number, durationMs: number) =>
    createMockSpan({ span_id, startOffsetMs, durationMs, events: [] });

  beforeEach(() => {
    config.global.stubs = {
      ChartRenderer: ChartRendererStub,
      TraceDetailsSidebar: TraceDetailsSidebarStub,
    };
  });

  afterEach(() => {
    config.global.stubs = {};
  });

  const mountView = () =>
    mount(FlameGraphView, {
      props: {
        spans: [span("left", 0, 5), span("edge", 5, 10), span("middle", 40, 20)],
        traceDuration: 100,
        selectedSpanId: null,
      },
    });

  const xRange = (wrapper: any) => {
    const { min, max } = wrapper.vm.chartOptions.xAxis;
    return [min, max];
  };

  // Mirrors ECharts' value-to-pixel mapping for a 480px plot starting at x = 10.
  const renderAt = (wrapper: any, dataIndex: number) => {
    const [min, max] = xRange(wrapper);
    const coordSys = { x: 10, y: 10, width: 480, height: 100 };
    const item = wrapper.vm.chartOptions.series[0].data[dataIndex];
    const api = {
      value: (i: number) => item.value[i],
      coord: ([xPct]: number[]) => [coordSys.x + ((xPct - min) / (max - min)) * coordSys.width, 0],
      style: (s: any) => s,
    };
    return wrapper.vm.chartOptions.series[0].renderItem({ dataIndex, coordSys }, api);
  };

  it("shows the zoom controls when there is data", () => {
    const wrapper = mountView();
    expect(wrapper.find('[data-test="flame-graph-zoom-controls"]').exists()).toBe(true);
  });

  it("hides the zoom controls without data", () => {
    const wrapper = mount(FlameGraphView, {
      props: { spans: [], traceDuration: 0, selectedSpanId: null },
    });
    expect(wrapper.find('[data-test="flame-graph-zoom-controls"]').exists()).toBe(false);
  });

  it("zoom in narrows the x range around its centre and zoom out widens it", async () => {
    const wrapper = mountView();
    expect(xRange(wrapper)).toEqual([0, 100]);

    await wrapper.find('[data-test="flame-graph-zoom-in"]').trigger("click");
    expect(xRange(wrapper)).toEqual([10, 90]);

    await wrapper.find('[data-test="flame-graph-zoom-out"]').trigger("click");
    const [min, max] = xRange(wrapper);
    expect(min).toBeCloseTo(0);
    expect(max).toBeCloseTo(100);
  });

  it("stops zooming in at a 1% window", async () => {
    const wrapper = mountView();
    for (let i = 0; i < 40; i++) {
      await wrapper.find('[data-test="flame-graph-zoom-in"]').trigger("click");
    }
    const [min, max] = xRange(wrapper);
    expect(max - min).toBeCloseTo(1);
  });

  it("fit resets the x range to the whole trace", async () => {
    const wrapper = mountView();
    await wrapper.find('[data-test="flame-graph-zoom-in"]').trigger("click");
    await wrapper.find('[data-test="flame-graph-fit-screen"]').trigger("click");
    expect(xRange(wrapper)).toEqual([0, 100]);
  });

  it("labels the ruler with the visible window", async () => {
    const wrapper = mountView();
    await wrapper.find('[data-test="flame-graph-zoom-in"]').trigger("click");
    const labels = wrapper.vm.timelineTicks.map((tick: any) => tick.label);
    expect(labels[0]).toBe("10.00ms");
    expect(labels[4]).toBe("90.00ms");
  });

  it("maps the cursor onto the visible window", async () => {
    const wrapper = mountView();
    await wrapper.find('[data-test="flame-graph-zoom-in"]').trigger("click");
    // offsetX 10 is the plot's left edge, so it reads the window start.
    wrapper.vm.handleChartMouseMove({
      clientX: 10,
      currentTarget: { getBoundingClientRect: () => ({ left: 0, width: 500 }) },
    });
    expect(wrapper.vm.cursorTimeLabel).toBe("10.00ms");
  });

  it("hides the time cursor while the pointer is over the zoom controls", async () => {
    const wrapper = mountView();
    const chartWrapper = wrapper.find('[data-test="flame-graph-view-chart-wrapper"]');
    const controls = wrapper.find('[data-test="flame-graph-zoom-controls"]');
    const rect = { left: 0, top: 0, width: 500, height: 300, right: 500, bottom: 300 };
    chartWrapper.element.getBoundingClientRect = () => rect as DOMRect;

    await chartWrapper.trigger("mousemove", { clientX: 100 });
    expect(wrapper.vm.cursorVisible).toBe(true);

    await controls.trigger("mouseenter");
    expect(wrapper.vm.cursorVisible).toBe(false);
    await controls.trigger("mousemove", { clientX: 480 });
    expect(wrapper.vm.cursorVisible).toBe(false);

    await chartWrapper.trigger("mousemove", { clientX: 100 });
    expect(wrapper.vm.cursorVisible).toBe(true);
  });

  it("skips blocks outside the window and cuts blocks at its edge", async () => {
    const wrapper = mountView();
    await wrapper.find('[data-test="flame-graph-zoom-in"]').trigger("click");

    expect(renderAt(wrapper, 0)).toBeNull();

    const edge = renderAt(wrapper, 1);
    expect(edge.shape.x).toBe(10);
    expect(edge.shape.width).toBeCloseTo((5 / 80) * 480);

    const middle = renderAt(wrapper, 2);
    expect(middle.shape.x).toBeCloseTo(10 + (30 / 80) * 480);
    expect(middle.shape.width).toBeCloseTo((20 / 80) * 480);
  });

  const zoomInTimes = async (wrapper: any, times: number) => {
    for (let i = 0; i < times; i++) {
      await wrapper.find('[data-test="flame-graph-zoom-in"]').trigger("click");
    }
  };

  // A 500px scroll area leaves a 480px plot between the 10px grid insets.
  const scrollArea = (wrapper: any) => {
    const area = wrapper.find('[data-test="flame-graph-view-chart-scroll"]');
    Object.defineProperty(area.element, "clientWidth", { configurable: true, value: 500 });
    return area;
  };

  it("pans the zoomed window when the chart is dragged, and not on a click-sized move", async () => {
    const wrapper = mountView();
    await zoomInTimes(wrapper, 1);
    const area = scrollArea(wrapper);

    await area.trigger("mousedown", { button: 0, clientX: 200 });
    window.dispatchEvent(new MouseEvent("mousemove", { clientX: 197 }));
    expect(xRange(wrapper)).toEqual([10, 90]);

    // Dragging left by 48px moves the window right by 48 / 480 of its 80% width.
    window.dispatchEvent(new MouseEvent("mousemove", { clientX: 152 }));
    expect(xRange(wrapper)[0]).toBeCloseTo(18);
    expect(xRange(wrapper)[1]).toBeCloseTo(98);

    window.dispatchEvent(new MouseEvent("mousemove", { clientX: 0 }));
    expect(xRange(wrapper)).toEqual([20, 100]);

    window.dispatchEvent(new MouseEvent("mouseup"));
    window.dispatchEvent(new MouseEvent("mousemove", { clientX: 400 }));
    expect(xRange(wrapper)).toEqual([20, 100]);
  });

  it("pans on horizontal and shift wheel but leaves a vertical wheel to scroll", async () => {
    const wrapper = mountView();
    await zoomInTimes(wrapper, 1);
    const area = scrollArea(wrapper);

    const vertical = new WheelEvent("wheel", { deltaY: 48, cancelable: true });
    area.element.dispatchEvent(vertical);
    expect(vertical.defaultPrevented).toBe(false);
    expect(xRange(wrapper)).toEqual([10, 90]);

    const horizontal = new WheelEvent("wheel", { deltaX: 48, cancelable: true });
    area.element.dispatchEvent(horizontal);
    expect(horizontal.defaultPrevented).toBe(true);
    expect(xRange(wrapper)[0]).toBeCloseTo(18);

    const shifted = new WheelEvent("wheel", { deltaY: -48, shiftKey: true, cancelable: true });
    area.element.dispatchEvent(shifted);
    expect(shifted.defaultPrevented).toBe(true);
    expect(xRange(wrapper)[0]).toBeCloseTo(10);
  });

  it("pans to a span selected from outside the chart when it lies outside the window", async () => {
    const wrapper = mountView();
    await zoomInTimes(wrapper, 10);
    const [min, max] = xRange(wrapper);
    const width = max - min;
    expect(min).toBeGreaterThan(5);

    await wrapper.setProps({ selectedSpanId: "left" });
    expect(xRange(wrapper)[0]).toBeCloseTo(0);
    expect(xRange(wrapper)[1]).toBeCloseTo(width);

    // "middle" (40-60%) is wider than the window, so the window starts at the span.
    await wrapper.setProps({ selectedSpanId: "middle" });
    expect(xRange(wrapper)[0]).toBeCloseTo(40);

    // "edge" (5-15%) no longer overlaps; a span already in view does not move the window.
    await wrapper.setProps({ selectedSpanId: "edge" });
    const afterEdge = xRange(wrapper);
    expect(afterEdge[0]).toBeLessThan(15);
    await wrapper.setProps({ selectedSpanId: "left" });
    expect(xRange(wrapper)).toEqual(afterEdge);
  });

  it("resets to the whole trace when the spans change", async () => {
    const wrapper = mountView();
    await zoomInTimes(wrapper, 2);
    await wrapper.setProps({ spans: [span("other", 0, 50)] });
    expect(xRange(wrapper)).toEqual([0, 100]);

    await zoomInTimes(wrapper, 2);
    await wrapper.setProps({ traceDuration: 200 });
    expect(xRange(wrapper)).toEqual([0, 100]);
  });

  it("keeps the event flag of a narrow block cut at the window's left edge", async () => {
    const startNs = 1752490492843000000;
    const wrapper = mount(FlameGraphView, {
      props: {
        spans: [
          createMockSpan({
            span_id: "cut",
            start_time: startNs,
            startOffsetMs: 8,
            durationMs: 3,
            events: [{ name: "a", _timestamp: startNs }],
          }),
        ],
        traceDuration: 100,
        selectedSpanId: null,
      },
    });
    await zoomInTimes(wrapper, 1);

    const result = renderAt(wrapper, 0);
    expect(result.type).toBe("group");
    const [block, flag] = result.children;
    expect(block.shape.x).toBe(10);
    expect(flag.shape.x).toBe(10);
  });
});

describe("FlameGraphView severity colours", () => {
  // renderItem returns raw ECharts shapes, which cannot take Tailwind classes,
  // so this surface resolves token values at draw time via getComputedStyle.
  // jsdom returns "" for custom properties, so the resolved colour can't be
  // asserted here. Instead this spies on the property lookup itself and
  // asserts severityColor requests the shared token name — proving it reads
  // SEVERITY_MARKER_TOKEN rather than a local, independently-drifting copy.
  const mountView = () =>
    mount(FlameGraphView, {
      props: { spans: [], traceDuration: 100, selectedSpanId: null },
    });

  it("requests the shared info token, not a local literal", () => {
    const spy = vi.spyOn(CSSStyleDeclaration.prototype, "getPropertyValue");
    try {
      mountView().vm.severityColor("info");
      expect(spy).toHaveBeenCalledWith(SEVERITY_MARKER_TOKEN.info);
    } finally {
      spy.mockRestore();
    }
  });

  it("requests the shared error token, not a local literal", () => {
    const spy = vi.spyOn(CSSStyleDeclaration.prototype, "getPropertyValue");
    try {
      mountView().vm.severityColor("error");
      expect(spy).toHaveBeenCalledWith(SEVERITY_MARKER_TOKEN.error);
    } finally {
      spy.mockRestore();
    }
  });
});
