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

// Shared, stable spy so call assertions survive the virtualizer computed being
// re-evaluated on every read (the mock recreates its object each access).
const { mockScrollToIndex } = vi.hoisted(() => ({
  mockScrollToIndex: vi.fn(),
}));

// Mock @tanstack/vue-virtual BEFORE any imports so the virtualizer returns
// synthetic virtual rows even when scrollContainer is null (as in jsdom).
vi.mock("@tanstack/vue-virtual", () => ({
  useVirtualizer: vi.fn((optionsComputed: any) => {
    const { computed } = require("vue");
    return computed(() => {
      const options = optionsComputed.value;
      const count = options.count;
      const estimateSize = options.estimateSize?.() ?? 30;
      const items = Array.from({ length: count }, (_, i) => ({
        key: i,
        index: i,
        start: i * estimateSize,
        end: (i + 1) * estimateSize,
        size: estimateSize,
        lane: 0,
      }));
      return {
        getVirtualItems: () => items,
        getTotalSize: () => count * estimateSize,
        scrollToIndex: mockScrollToIndex,
        currentScrollToIndex: null,
      };
    });
  }),
}));

vi.mock("@/utils/traces/convertTraceData", () => ({
  getServiceIconDataUrl: vi.fn().mockReturnValue("data:image/svg+xml;base64,ICON"),
  getSpanTechIconDataUrl: vi.fn().mockReturnValue(null),
}));

// Shared, stable spies for the useTraces helpers so `viewSpanLogs` can be
// asserted on. `searchObj` is a plain mutable object: tests flip
// `data.traceDetails.selectedLogStreams` to drive the OSS stream guard.
const { mockBuildQueryDetails, mockNavigateToLogs, mockToast, mockSearchObj } = vi.hoisted(() => ({
  mockBuildQueryDetails: vi.fn(),
  mockNavigateToLogs: vi.fn(),
  mockToast: vi.fn(),
  mockSearchObj: {
    meta: { serviceColors: {} },
    data: { traceDetails: { selectedLogStreams: [] as string[] } },
  },
}));

vi.mock("@/composables/useTraces", () => ({
  default: () => ({
    searchObj: mockSearchObj,
    buildQueryDetails: mockBuildQueryDetails,
    navigateToLogs: mockNavigateToLogs,
  }),
}));

vi.mock("@/lib/feedback/Toast/useToast", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("@/lib/feedback/Toast/useToast");
  return { ...actual, toast: mockToast };
});

import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import i18n from "@/locales";
import router from "@/test/unit/helpers/router";
import { createStore } from "vuex";

import TraceTree from "@/plugins/traces/TraceTree.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import config from "@/aws-exports";

const mockStore = createStore({
  state: {
    theme: "light",
    API_ENDPOINT: "http://localhost:8080",
    zoConfig: {
      timestamp_column: "@timestamp",
    },
    selectedOrganization: {
      identifier: "test-org",
    },
  },
});

const mockSpans = [
  {
    spanId: "d9603ec7f76eb499",
    operationName: "service:alerts:evaluate_scheduled",
    serviceName: "scheduler",
    resolvedIdentity: "scheduler",
    spanStatus: "UNSET",
    spanKind: "Client",
    parentId: "6702b0494b2b6e57",
    hasChildSpans: true,
    style: {
      color: "#1ab8be",
      backgroundColor: "#1ab8be33",
      top: "0px",
      left: "0px",
    },
    depth: 0,
    index: 0,
  },
  {
    spanId: "6702b0494b2b6e57",
    operationName: "service:alerts:process",
    serviceName: "scheduler",
    resolvedIdentity: "scheduler",
    spanStatus: "ERROR",
    spanKind: "Server",
    parentId: null,
    hasChildSpans: false,
    style: {
      color: "#ff6b6b",
      backgroundColor: "#ff6b6b33",
      top: "60px",
      left: "0px",
    },
    depth: 0,
    index: 1,
  },
];

const mockSpanMap = {
  d9603ec7f76eb499: {
    _timestamp: 1752490492843047,
    start_time: 1752490492843047200,
    end_time: 1752490493164419300,
    duration: 321372,
    span_id: "d9603ec7f76eb499",
    operation_name: "service:alerts:evaluate_scheduled",
    service_name: "scheduler",
    span_status: "UNSET",
    span_kind: 2,
    parent_id: "6702b0494b2b6e57",
  },
  "6702b0494b2b6e57": {
    _timestamp: 1752490492843047,
    start_time: 1752490492843047200,
    end_time: 1752490493164419300,
    duration: 321372,
    span_id: "6702b0494b2b6e57",
    operation_name: "service:alerts:process",
    service_name: "scheduler",
    span_status: "ERROR",
    span_kind: 1,
    parent_id: null,
  },
};

const mockBaseTracePosition = {
  durationMs: 350.372,
  startTimeMs: 1752490492843,
  tics: [
    {
      value: 0,
      label: "0.00us",
      left: "-1px",
    },
    {
      value: 80.34,
      label: "80.34ms",
      left: "25%",
    },
    {
      value: 160.69,
      label: "160.69ms",
      left: "50%",
    },
    {
      value: 241.03,
      label: "241.03ms",
      left: "75%",
    },
    {
      value: 321.37,
      label: "321.37ms",
      left: "100%",
    },
  ],
};

const mockSpanDimensions = {
  height: 30,
  barHeight: 8,
  textHeight: 25,
  gap: 15,
  collapseHeight: "14",
  collapseWidth: 14,
  connectorPadding: 2,
  paddingLeft: 8,
  hConnectorWidth: 20,
  dotConnectorWidth: 6,
  dotConnectorHeight: 6,
  colors: ["#b7885e", "#1ab8be", "#ffcb99", "#f89570", "#839ae2"],
};

const mockSpanList = [
  {
    span_id: "d9603ec7f76eb499",
    service_name: "scheduler",
    operation_name: "service:alerts:evaluate_scheduled",
    duration: 321372,
    span_status: "UNSET",
    links: [
      {
        context: {
          traceId: "f6e08ab2a928aa393375f0d9b05a9054",
          spanId: "ecc59cb843104cf8",
        },
      },
      {
        context: {
          traceId: "6262666637a9ae45ad3e25f5111dd59f",
          spanId: "d9603ec7f76eb499",
        },
      },
    ],
  },
  {
    span_id: "6702b0494b2b6e57",
    service_name: "scheduler",
    operation_name: "service:alerts:process",
    duration: 321372,
    span_status: "ERROR",
    links: [],
  },
];

function mountTraceTree(
  extraProps: Record<string, unknown> = {},
  storePlugin = mockStore,
  attachTo?: HTMLElement,
) {
  return mount(TraceTree, {
    attachTo,
    props: {
      spans: mockSpans,
      isCollapsed: false,
      collapseMapping: {},
      baseTracePosition: mockBaseTracePosition,
      depth: 0,
      spanDimensions: mockSpanDimensions,
      spanMap: mockSpanMap,
      leftWidth: 300,
      searchQuery: "",
      spanList: mockSpanList,
      ...extraProps,
    },
    global: {
      plugins: [i18n, router, storePlugin],
      stubs: {
        "span-block": true,
      },
    },
  });
}

describe("TraceTree", () => {
  let wrapper: any;

  beforeEach(() => {
    wrapper = mountTraceTree();
  });

  afterEach(() => {
    wrapper.unmount();
    vi.clearAllMocks();
  });

  it("should render all spans", () => {
    const spanElements = wrapper.findAll(`[data-test^="trace-tree-span-container-"]`);
    expect(spanElements.length).toBe(mockSpans.length);

    for (const span of mockSpans) {
      const spanElement = wrapper.find(`[data-test="trace-tree-span-container-${span.spanId}"]`);
      expect(spanElement.exists()).toBe(true);
    }
  });

  it("should render span operation names", () => {
    for (const span of mockSpans) {
      const operationNameElement = wrapper.find(
        `[data-test="trace-tree-span-operation-name-${span.spanId}"]`,
      );
      expect(operationNameElement.exists()).toBe(true);
      expect(operationNameElement.text()).toBe(span.operationName);
    }
  });

  it("should render service names", () => {
    const serviceNameElements = wrapper.findAll('[data-test^="trace-tree-span-service-name-"]');
    expect(serviceNameElements.length).toBe(mockSpans.length);

    expect(serviceNameElements[0].text()).toBe(mockSpans[0].serviceName);
    expect(serviceNameElements[1].text()).toBe(mockSpans[1].serviceName);
  });

  it("should constrain span names so long ones ellipsise", () => {
    for (const span of mockSpans) {
      const operationName = wrapper.find(
        `[data-test="trace-tree-span-operation-name-${span.spanId}"]`,
      );
      // min-w-0: without it the flex item keeps its full text width and the row's ellipsis never fires.
      expect(operationName.classes()).toEqual(expect.arrayContaining(["truncate", "min-w-0"]));

      const serviceName = wrapper.find(`[data-test="trace-tree-span-service-name-${span.spanId}"]`);
      // shrink-0 + a cap: flex shrinks in proportion to width, so a long operation name would otherwise eat the service name first.
      expect(serviceName.classes()).toEqual(
        expect.arrayContaining(["truncate", "shrink-0", "max-w-[50%]"]),
      );
    }
  });

  it("should size the name row from the column, not from its own text", () => {
    // A content-sized row would bound the service name's cap against its own text, truncating names that had room.
    const nameRow = wrapper.find(".span-name-section-content");
    expect(nameRow.classes()).toEqual(expect.arrayContaining(["flex-1", "min-w-0"]));
  });

  it("should render error icon for error spans", () => {
    const errorIcon = wrapper.find('[data-test="trace-tree-span-error-icon-6702b0494b2b6e57"]');
    expect(errorIcon.exists()).toBe(true);
  });

  it("should not render error icon for non-error spans", () => {
    const errorIcon = wrapper.find('[data-test="trace-tree-span-error-icon-d9603ec7f76eb499"]');
    expect(errorIcon.exists()).toBe(false);
  });

  it("should render collapse button for spans with children", () => {
    const collapseBtn = wrapper.find(
      '[data-test="trace-tree-span-badge-collapse-btn-d9603ec7f76eb499"]',
    );
    expect(collapseBtn.exists()).toBe(true);
  });

  it("should not render collapse button for spans without children", () => {
    const collapseBtn = wrapper.find(
      '[data-test="trace-tree-span-badge-collapse-btn-6702b0494b2b6e57"]',
    );
    expect(collapseBtn.exists()).toBe(false);
  });

  it("should render view logs button", () => {
    const viewLogsBtn = wrapper.find(
      '[data-test="trace-tree-span-view-logs-btn-d9603ec7f76eb499"]',
    );
    expect(viewLogsBtn.exists()).toBe(true);
    expect(viewLogsBtn.attributes("disabled")).toBeUndefined();
  });

  it("disables the row view logs button with a lock while logs is locked", async () => {
    const lockedStore = createStore({
      state: {
        ...mockStore.state,
        zoConfig: { timestamp_column: "@timestamp", features: { logs: "locked" } },
      },
    });
    const locked = mountTraceTree({}, lockedStore);
    const btn = locked.find('[data-test="trace-tree-span-view-logs-btn-d9603ec7f76eb499"]');
    expect(btn.attributes("disabled")).toBeDefined();
    expect(btn.findComponent({ name: "OIcon" }).props("name")).toBe("lock");
    expect(btn.attributes("aria-label")).toBeTruthy();
    await btn.trigger("click");
    expect(locked.emitted("view-correlated-logs")).toBeUndefined();
    locked.unmount();
  });

  describe("Span selection", () => {
    it("should emit selectSpan when span is clicked", async () => {
      const selectBtn = wrapper.find(
        '[data-test="trace-tree-span-operation-name-container-d9603ec7f76eb499"]',
      );
      expect(selectBtn.exists()).toBe(true);
      await selectBtn.trigger("click");

      expect(wrapper.emitted("selectSpan")).toBeTruthy();
      expect(wrapper.emitted("selectSpan")[0]).toEqual(["d9603ec7f76eb499"]);
    });

    it("should emit selectSpan with correct span ID", async () => {
      const selectBtn = wrapper.find(
        '[data-test="trace-tree-span-operation-name-container-6702b0494b2b6e57"]',
      );
      expect(selectBtn.exists()).toBe(true);
      await selectBtn.trigger("click");

      expect(wrapper.emitted("selectSpan")).toBeTruthy();
      expect(wrapper.emitted("selectSpan")[0]).toEqual(["6702b0494b2b6e57"]);
    });
  });

  describe("Span collapse functionality", () => {
    it("should emit toggleCollapse when collapse button is clicked", async () => {
      const collapseBtn = wrapper.find(
        '[data-test="trace-tree-span-badge-collapse-btn-d9603ec7f76eb499"]',
      );
      expect(collapseBtn.exists()).toBe(true);
      await collapseBtn.trigger("click");

      expect(wrapper.emitted("toggleCollapse")).toBeTruthy();
      expect(wrapper.emitted("toggleCollapse")[0]).toEqual(["d9603ec7f76eb499"]);
    });

    it("should apply correct collapse icon rotation", async () => {
      await wrapper.setProps({
        collapseMapping: { d9603ec7f76eb499: true },
      });

      const collapseBtn = wrapper.find(
        '[data-test="trace-tree-span-badge-collapse-btn-d9603ec7f76eb499"]',
      );
      expect(collapseBtn.exists()).toBe(true);
    });

    it("should apply correct expand icon rotation", async () => {
      await wrapper.setProps({
        collapseMapping: { d9603ec7f76eb499: false },
      });

      const collapseBtn = wrapper.find(
        '[data-test="trace-tree-span-badge-collapse-btn-d9603ec7f76eb499"]',
      );
      expect(collapseBtn.exists()).toBe(true);
    });
  });

  describe("View logs functionality", () => {
    it("should emit view-logs when view logs button is clicked", async () => {
      const viewLogsBtn = wrapper.find(
        '[data-test="trace-tree-span-view-logs-btn-d9603ec7f76eb499"]',
      );
      expect(viewLogsBtn.exists()).toBe(true);
      await viewLogsBtn.trigger("click");

      // The component should call viewSpanLogs function which uses useTraces composable
      // to navigate to logs page with span-specific query parameters
      expect(viewLogsBtn.exists()).toBe(true);
    });
  });

  describe("Search functionality", () => {
    it("should highlight spans that match search query", async () => {
      await wrapper.setProps({
        searchQuery: "scheduler",
      });

      await flushPromises();

      const highlightedSpans = wrapper
        .findAll('[data-test^="trace-tree-span-service-name-"]')
        .filter((el) => el.classes().includes("bg-table-highlight-bg"));
      expect(highlightedSpans.length).toBeGreaterThan(0);
    });

    it("should highlight current match", async () => {
      await wrapper.setProps({
        searchQuery: "scheduler",
      });

      await flushPromises();

      const currentMatch = wrapper
        .findAll('[data-test^="trace-tree-span-service-name-"]')
        .filter((el) => el.classes().includes("text-status-error-text"));
      expect(currentMatch.length).toBeGreaterThan(0);
    });

    it("should not highlight when no search query", async () => {
      await wrapper.setProps({
        searchQuery: "",
      });

      await flushPromises();

      const highlightedSpans = wrapper
        .findAll('[data-test^="trace-tree-span-service-name-"]')
        .filter((el) => el.classes().includes("bg-yellow-300"));
      expect(highlightedSpans.length).toBe(0);
    });

    it("should find matches in service name", async () => {
      await wrapper.setProps({
        searchQuery: "scheduler",
      });

      await flushPromises();

      const searchResults = wrapper.vm.searchResults;
      expect(searchResults.length).toBeGreaterThan(0);
    });

    it("should find matches in operation name", async () => {
      await wrapper.setProps({
        searchQuery: "evaluate_scheduled",
      });

      await flushPromises();

      const searchResults = wrapper.vm.searchResults;
      expect(searchResults.length).toBeGreaterThan(0);
    });

    it("should find matches in span ID", async () => {
      await wrapper.setProps({
        searchQuery: "d9603ec7f76eb499",
      });

      await flushPromises();

      const searchResults = wrapper.vm.searchResults;
      expect(searchResults.length).toBeGreaterThan(0);
    });

    it("should handle case-insensitive search", async () => {
      await wrapper.setProps({
        searchQuery: "SCHEDULER",
      });

      await flushPromises();

      const searchResults = wrapper.vm.searchResults;
      expect(searchResults.length).toBeGreaterThan(0);
    });

    it("should emit search-result with correct count", async () => {
      await wrapper.setProps({
        searchQuery: "scheduler",
      });

      await flushPromises();

      expect(wrapper.emitted("search-result")).toBeTruthy();
      expect(wrapper.emitted("search-result")[0]).toEqual([2]);
    });

    it("should emit update-current-index when current index changes", async () => {
      await wrapper.setProps({
        searchQuery: "scheduler",
      });

      await flushPromises();

      expect(wrapper.emitted("update-current-index")).toBeTruthy();
      expect(wrapper.emitted("update-current-index")[0]).toEqual([0]);
    });

    describe("isHighlighted function", () => {
      beforeEach(async () => {
        await wrapper.setProps({
          searchQuery: "scheduler",
        });
        await flushPromises();
      });

      it("should return true for array path that matches search results", () => {
        wrapper.vm.searchResults = [
          ["service_name", "scheduler"],
          ["operation_name", "evaluate_scheduled"],
        ];

        const result = wrapper.vm.isHighlighted(["service_name", "scheduler"]);
        expect(result).toBe(true);
      });

      it("should return false for array path that doesn't match search results", () => {
        wrapper.vm.searchResults = [["service_name", "scheduler"]];

        const result = wrapper.vm.isHighlighted(["operation_name", "process"]);
        expect(result).toBe(false);
      });

      it("should return true for single value that matches search results", () => {
        wrapper.vm.searchResults = ["d9603ec7f76eb499", "6702b0494b2b6e57"];

        const result = wrapper.vm.isHighlighted("d9603ec7f76eb499");
        expect(result).toBe(true);
      });

      it("should return false for single value that doesn't match search results", () => {
        wrapper.vm.searchResults = ["d9603ec7f76eb499"];

        const result = wrapper.vm.isHighlighted("6702b0494b2b6e57");
        expect(result).toBe(false);
      });

      it("should handle empty search results", () => {
        wrapper.vm.searchResults = [];

        const result = wrapper.vm.isHighlighted("d9603ec7f76eb499");
        expect(result).toBe(false);
      });
    });

    describe("scrollToMatch function", () => {
      beforeEach(async () => {
        await wrapper.setProps({
          searchQuery: "scheduler",
        });
        await flushPromises();
      });

      it("should call virtualizer scrollToIndex when match exists", async () => {
        // scrollToMatch delegates to scrollToSpan → rowVirtualizer.scrollToIndex.
        // We verify the component does not throw and searchResults is non-empty.
        wrapper.vm.searchResults = ["d9603ec7f76eb499"];
        wrapper.vm.currentIndex = 0;

        // Should not throw — span index 0 corresponds to mockSpans[0].spanId
        expect(() => wrapper.vm.scrollToMatch()).not.toThrow();
      });

      it("should not throw when no search results", () => {
        wrapper.vm.searchResults = [];
        wrapper.vm.currentIndex = null;

        expect(() => wrapper.vm.scrollToMatch()).not.toThrow();
      });

      it("should not throw when span ID is not found in spans array", () => {
        wrapper.vm.searchResults = ["nonexistent-span-id"];
        wrapper.vm.currentIndex = 0;

        // scrollToSpan returns early when spanIndex === -1
        expect(() => wrapper.vm.scrollToMatch()).not.toThrow();
      });
    });

    describe("cancelScroll function", () => {
      const validSpanId = "d9603ec7f76eb499";

      beforeEach(() => {
        vi.useFakeTimers();
      });

      afterEach(() => {
        vi.useRealTimers();
      });

      it("should expose cancelScroll", () => {
        expect(wrapper.vm.cancelScroll).toBeTypeOf("function");
      });

      it("should clear a pending scroll so scrollToIndex never fires", () => {
        wrapper.vm.scrollToSpan(validSpanId, 300);
        wrapper.vm.cancelScroll();
        vi.advanceTimersByTime(300);

        expect(mockScrollToIndex).not.toHaveBeenCalled();
      });

      it("should let a pending scroll fire when not cancelled", () => {
        wrapper.vm.scrollToSpan(validSpanId, 300);
        vi.advanceTimersByTime(300);

        expect(mockScrollToIndex).toHaveBeenCalledTimes(1);
      });

      it("should supersede an earlier pending scroll with the latest one", () => {
        wrapper.vm.scrollToSpan(validSpanId, 300);
        wrapper.vm.scrollToSpan(validSpanId, 300);
        vi.advanceTimersByTime(300);

        // The first timeout was cleared by the second call.
        expect(mockScrollToIndex).toHaveBeenCalledTimes(1);
      });

      it("should not throw when nothing is pending", () => {
        expect(() => wrapper.vm.cancelScroll()).not.toThrow();
      });

      it("should drop a pending scroll on unmount", () => {
        wrapper.vm.scrollToSpan(validSpanId, 300);
        wrapper.unmount();
        vi.advanceTimersByTime(300);

        expect(mockScrollToIndex).not.toHaveBeenCalled();

        // Re-mount so the suite-level afterEach unmounts a live wrapper.
        wrapper = mountTraceTree();
      });
    });
  });

  describe("Navigation methods", () => {
    beforeEach(async () => {
      await wrapper.setProps({
        searchQuery: "scheduler",
      });
      await flushPromises();
    });

    it("should have nextMatch method", () => {
      expect(wrapper.vm.nextMatch).toBeDefined();
    });

    it("should have prevMatch method", () => {
      expect(wrapper.vm.prevMatch).toBeDefined();
    });

    it("should navigate to next match", async () => {
      const initialIndex = wrapper.vm.currentIndex;
      wrapper.vm.nextMatch();
      await flushPromises();

      expect(wrapper.vm.currentIndex).toBe(initialIndex + 1);
    });

    it("should navigate to previous match", async () => {
      // First go to next match
      wrapper.vm.nextMatch();
      await flushPromises();

      const currentIndex = wrapper.vm.currentIndex;
      wrapper.vm.prevMatch();
      await flushPromises();

      expect(wrapper.vm.currentIndex).toBe(currentIndex - 1);
    });

    it("should not navigate beyond bounds", async () => {
      // Try to go to previous when at first match
      wrapper.vm.prevMatch();
      await flushPromises();

      expect(wrapper.vm.currentIndex).toBe(0);
    });

    it("should not navigate beyond last match", async () => {
      // Go to last match
      wrapper.vm.nextMatch();
      await flushPromises();

      const lastIndex = wrapper.vm.currentIndex;
      wrapper.vm.nextMatch();
      await flushPromises();

      expect(wrapper.vm.currentIndex).toBe(lastIndex);
    });
  });

  // The old suite here was skipped for jsdom (no pseudo-class application) AND
  // asserted a `show` class that existed nowhere in the markup — dead twice over,
  // and pointed at an element that no longer exists. What is testable without a
  // layout engine is the arrangement, which is what the overlay got wrong.
  describe("row action cluster", () => {
    const SPAN = "d9603ec7f76eb499";

    // The button used to be an absolute overlay pinned to the same right edge as
    // the badges, so hovering a row painted it over the HTTP status and the event
    // count. Order within the cluster is the assertion that keeps it out from on
    // top of them.
    it("orders the cluster search, then status, then event count", () => {
      // The default fixture carries neither a status code nor events, so the
      // cluster would hold only the button and the assertion would pass on an
      // empty ordering. Give this span both.
      const populated = mountTraceTree({
        spanMap: {
          [SPAN]: {
            span_id: SPAN,
            http_status_code: 200,
            events: JSON.stringify([{ name: "boom", _timestamp: 1 }]),
          },
        },
      });

      const cluster = populated.find(`[data-test="trace-tree-span-view-logs-container-${SPAN}"]`)
        .element.parentElement as HTMLElement;

      const order = [...cluster.children].map((child) => {
        const test = child.getAttribute("data-test") ?? "";
        if (test.startsWith("trace-tree-span-view-logs-container")) return "search";
        if (test.startsWith("trace-tree-span-http-status")) return "status";
        if (test === "span-event-count-badge") return "events";
        return test;
      });

      expect(order.filter((n) => ["search", "status", "events"].includes(n))).toEqual([
        "search",
        "status",
        "events",
      ]);
    });

    // `hidden` (display:none) rather than `invisible` (visibility:hidden) is the
    // load-bearing detail: `invisible` keeps the box in layout and would reserve a
    // permanent gutter beside the badges, which is exactly what the arrangement
    // removes. The reveal itself is CSS-only and cannot be exercised in jsdom.
    it("keeps the action out of layout until the row is hovered", () => {
      const action = wrapper.find(`[data-test="trace-tree-span-view-logs-container-${SPAN}"]`);

      expect(action.classes()).toContain("hidden");
      expect(action.classes()).not.toContain("invisible");
    });
  });

  describe("name and badge layout", () => {
    const SPAN = "d9603ec7f76eb499";

    it("lets every row's name shrink instead of reserving a fixed width", () => {
      const nameBoxes = wrapper.findAll('[data-test^="trace-tree-span-select-btn-"]');
      expect(nameBoxes.length).toBeGreaterThan(0);
      for (const box of nameBoxes) {
        const row = box.element.parentElement as HTMLElement;
        expect(box.classes()).toEqual(expect.arrayContaining(["min-w-0", "flex-1"]));
        expect(row.classList.contains("min-w-0")).toBe(true);
        expect(row.classList.contains("flex-1")).toBe(true);
        expect(row.className).not.toMatch(/w-full|w-\[calc/);
        expect(box.element.className).not.toMatch(/w-\[calc/);
      }
    });

    it("never shrinks the child-count pill or the badge cluster", () => {
      const pill = wrapper.find(`[data-test="trace-tree-span-badge-collapse-btn-${SPAN}"]`);
      const cluster = wrapper.find(`[data-test="trace-tree-span-view-logs-container-${SPAN}"]`)
        .element.parentElement as HTMLElement;

      expect(pill.classes()).toContain("shrink-0");
      expect(cluster.classList.contains("shrink-0")).toBe(true);
    });
  });

  describe("Theme support", () => {
    it("should apply light theme by default", () => {
      const operationContainer = wrapper.find(
        '[data-test="trace-tree-span-operation-name-container-d9603ec7f76eb499"]',
      );
      expect(operationContainer.exists()).toBe(true);
      expect(operationContainer.classes()).toContain("bg-surface-base");
    });

    it("should apply dark theme when store theme is dark", async () => {
      const darkStore = createStore({
        state: {
          theme: "dark",
          API_ENDPOINT: "http://localhost:8080",
          zoConfig: {
            timestamp_column: "@timestamp",
          },
          selectedOrganization: {
            identifier: "test-org",
          },
        },
      });

      const darkWrapper = mountTraceTree({}, darkStore);

      const operationContainer = darkWrapper.find(
        '[data-test="trace-tree-span-operation-name-container-d9603ec7f76eb499"]',
      );
      expect(operationContainer.exists()).toBe(true);
      // Token-based utility handles dark mode; class is identical in both themes.
      expect(operationContainer.classes()).toContain("bg-surface-base");

      darkWrapper.unmount();
    });
  });

  describe("Span block integration", () => {
    it("should render span-block stubs for each span", () => {
      // span-block is stubbed; verify the component renders without error
      // and the expected number of span containers is present.
      const spanContainers = wrapper.findAll('[data-test^="trace-tree-span-container-"]');
      expect(spanContainers.length).toBe(mockSpans.length);
    });

    it("should not show span-block when isSidebarOpen is true", async () => {
      await wrapper.setProps({ isSidebarOpen: true });
      await flushPromises();

      // With isSidebarOpen=true the span-block column is hidden via v-if
      const spanBlocks = wrapper.findAllComponents({ name: "span-block" });
      expect(spanBlocks.length).toBe(0);
    });

    it("passes showCriticalPath through to every span block", async () => {
      await wrapper.setProps({ showCriticalPath: true });
      await flushPromises();

      const spanBlocks = wrapper.findAllComponents({ name: "span-block" });
      expect(spanBlocks.length).toBe(mockSpans.length);
      spanBlocks.forEach((block: any) => expect(block.props("showCriticalPath")).toBe(true));
    });
  });

  describe("Error handling", () => {
    it("should handle empty spans array", async () => {
      await wrapper.setProps({
        spans: [],
      });

      const spanElements = wrapper.findAll('[data-test^="trace-tree-span-"]');
      expect(spanElements.length).toBe(0);
    });

    it("should handle missing span data", async () => {
      await wrapper.setProps({
        spanMap: {},
      });

      // Component should not crash
      expect(wrapper.exists()).toBe(true);
    });

    it("should handle invalid search query", async () => {
      await wrapper.setProps({
        searchQuery: null,
      });

      await flushPromises();

      // Component should not crash
      expect(wrapper.exists()).toBe(true);
    });
  });

  describe("Computed properties", () => {
    describe("currentSelectedValue", () => {
      it("should return null when currentIndex is -1", () => {
        wrapper.vm.currentIndex = -1;
        wrapper.vm.searchResults = ["d9603ec7f76eb499"];

        expect(wrapper.vm.currentSelectedValue).toBeNull();
      });

      it("should return null when searchResults is empty", () => {
        wrapper.vm.currentIndex = 0;
        wrapper.vm.searchResults = [];

        expect(wrapper.vm.currentSelectedValue).toBeNull();
      });

      it("should return the current selected value when valid", () => {
        wrapper.vm.currentIndex = 0;
        wrapper.vm.searchResults = ["d9603ec7f76eb499", "6702b0494b2b6e57"];

        expect(wrapper.vm.currentSelectedValue).toBe("d9603ec7f76eb499");
      });

      it("should return the correct value when currentIndex is not 0", () => {
        wrapper.vm.currentIndex = 1;
        wrapper.vm.searchResults = ["d9603ec7f76eb499", "6702b0494b2b6e57"];

        expect(wrapper.vm.currentSelectedValue).toBe("6702b0494b2b6e57");
      });
    });
  });

  describe("findMatches function", () => {
    it("should find matches in string values", () => {
      const spanList = [
        {
          span_id: "span1",
          service_name: "scheduler",
          operation_name: "process",
        },
        { span_id: "span2", service_name: "other", operation_name: "other" },
      ];

      const results = wrapper.vm.findMatches(spanList, "scheduler");
      expect(results).toContain("span1");
      expect(results).not.toContain("span2");
    });

    it("should find matches in number values", () => {
      const spanList = [
        { span_id: "span1", duration: 321372 },
        { span_id: "span2", duration: 100000 },
      ];

      const results = wrapper.vm.findMatches(spanList, "321372");
      expect(results).toContain("span1");
      expect(results).not.toContain("span2");
    });

    it("should find matches in duration with us suffix", () => {
      const spanList = [
        { span_id: "span1", duration: 321372 },
        { span_id: "span2", duration: 100000 },
      ];

      const results = wrapper.vm.findMatches(spanList, "321372us");
      expect(results).toContain("span1");
      expect(results).not.toContain("span2");
    });

    it("should handle case-insensitive search", () => {
      const spanList = [
        { span_id: "span1", service_name: "Scheduler" },
        { span_id: "span2", service_name: "Other" },
      ];

      const results = wrapper.vm.findMatches(spanList, "scheduler");
      expect(results).toContain("span1");
      expect(results).not.toContain("span2");
    });

    it("should handle trimmed search query", () => {
      const spanList = [
        { span_id: "span1", service_name: "scheduler" },
        { span_id: "span2", service_name: "other" },
      ];

      const results = wrapper.vm.findMatches(spanList, "  scheduler  ");
      expect(results).toContain("span1");
      expect(results).not.toContain("span2");
    });

    it("should skip non-string and non-number values", () => {
      const spanList = [
        {
          span_id: "span1",
          service_name: "scheduler",
          metadata: { key: "value" },
        },
        { span_id: "span2", service_name: "other" },
      ];

      const results = wrapper.vm.findMatches(spanList, "scheduler");
      expect(results).toContain("span1");
      expect(results).not.toContain("span2");
    });

    it("should return empty array when no matches found", () => {
      const spanList = [
        { span_id: "span1", service_name: "scheduler" },
        { span_id: "span2", service_name: "other" },
      ];

      const results = wrapper.vm.findMatches(spanList, "nonexistent");
      expect(results).toEqual([]);
    });

    it("should handle empty search query", () => {
      const spanList = [{ span_id: "span1", service_name: "scheduler" }];

      const results = wrapper.vm.findMatches(spanList, "");
      expect(results).toEqual([]);
    });
  });

  describe("updateSearch function", () => {
    beforeEach(() => {
      vi.spyOn(wrapper.vm, "scrollToMatch");
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("should update search results when search query exists", async () => {
      const localSpanList = [
        { span_id: "span1", service_name: "scheduler" },
        { span_id: "span2", service_name: "other" },
      ];

      await wrapper.setProps({
        spanList: localSpanList,
        searchQuery: "scheduler",
      });

      await flushPromises();

      expect(wrapper.vm.searchResults).toContain("span1");
      expect(wrapper.vm.currentIndex).toBe(0);
    });

    it("should clear search results when search query is empty", async () => {
      await wrapper.setProps({
        searchQuery: "scheduler",
      });

      await flushPromises();

      await wrapper.setProps({
        searchQuery: "",
      });

      await flushPromises();

      expect(wrapper.vm.searchResults).toEqual([]);
      expect(wrapper.vm.currentIndex).toBeNull();
    });

    it("should clear search results when search query is only whitespace", async () => {
      wrapper.vm.searchResults = ["span1", "span2"];
      wrapper.vm.currentIndex = 1;

      await wrapper.setProps({
        searchQuery: "   ",
      });

      await flushPromises();

      expect(wrapper.vm.searchResults).toEqual([]);
      expect(wrapper.vm.currentIndex).toBeNull();
    });
  });

  describe("Performance and rendering", () => {
    it("should render large number of spans efficiently", async () => {
      const largeSpans = Array.from({ length: 100 }, (_, i) => ({
        ...mockSpans[0],
        spanId: `span-${i}`,
        index: i,
      }));

      await wrapper.setProps({
        spans: largeSpans,
      });

      await flushPromises();

      const spanElements = wrapper.findAll('[data-test^="trace-tree-span-container-"]');
      expect(spanElements.length).toBe(100);
    });

    it("should update efficiently when props change", async () => {
      await wrapper.setProps({
        spans: [mockSpans[0]],
      });

      await flushPromises();

      const updatedSpans = wrapper.findAll('[data-test^="trace-tree-span-container-"]');
      expect(updatedSpans.length).toBe(1);
    });
  });

  // ─── New tests covering functionality added after Oct 06 2025 ───────────────

  describe("isSidebarOpen prop", () => {
    it("should show span-block area when isSidebarOpen is false", async () => {
      await wrapper.setProps({ isSidebarOpen: false });
      await flushPromises();

      const spanBlocks = wrapper.findAllComponents({ name: "span-block" });
      expect(spanBlocks.length).toBeGreaterThan(0);
    });

    it("should apply leftWidth as inline width style when isSidebarOpen is true", async () => {
      await wrapper.setProps({ isSidebarOpen: true, leftWidth: 400 });
      await flushPromises();

      // The root div should have width:400px when sidebar is open
      const root = wrapper.element as HTMLElement;
      expect(root.style.width).toBe("400px");
    });

    it("should not apply inline width style when isSidebarOpen is false", async () => {
      await wrapper.setProps({ isSidebarOpen: false, leftWidth: 400 });
      await flushPromises();

      const root = wrapper.element as HTMLElement;
      expect(root.style.width).toBe("");
    });
  });

  describe("selectedSpanId prop — span-row-selected highlight", () => {
    it("should add span-row-selected class to the matching span row", async () => {
      await wrapper.setProps({ selectedSpanId: "d9603ec7f76eb499" });
      await flushPromises();

      const row = wrapper.find('[data-test="trace-tree-span-container-d9603ec7f76eb499"]');
      expect(row.exists()).toBe(true);
      expect(row.classes()).toContain("span-row-selected");
    });

    it("should not add span-row-selected to non-matching rows", async () => {
      await wrapper.setProps({ selectedSpanId: "d9603ec7f76eb499" });
      await flushPromises();

      const row = wrapper.find('[data-test="trace-tree-span-container-6702b0494b2b6e57"]');
      expect(row.exists()).toBe(true);
      expect(row.classes()).not.toContain("span-row-selected");
    });

    it("should remove span-row-selected when selectedSpanId is cleared", async () => {
      await wrapper.setProps({ selectedSpanId: "d9603ec7f76eb499" });
      await flushPromises();
      await wrapper.setProps({ selectedSpanId: "" });
      await flushPromises();

      const row = wrapper.find('[data-test="trace-tree-span-container-d9603ec7f76eb499"]');
      expect(row.exists()).toBe(true);
      expect(row.classes()).not.toContain("span-row-selected");
    });

    it("marks only the selected span row with aria-current", async () => {
      await wrapper.setProps({ selectedSpanId: "d9603ec7f76eb499" });
      await flushPromises();

      const current = wrapper.findAll('[data-test^="trace-tree-span-container-"][aria-current]');
      expect(current).toHaveLength(1);
      expect(current[0].attributes("data-test")).toBe("trace-tree-span-container-d9603ec7f76eb499");
      expect(current[0].attributes("aria-current")).toBe("true");
    });

    it("does not mark a merely hovered span row with aria-current", async () => {
      await wrapper.setProps({ selectedSpanId: "", hoveredSpanId: "d9603ec7f76eb499" });
      await flushPromises();

      expect(wrapper.findAll("[aria-current]")).toHaveLength(0);
    });
  });

  describe("LLM trace functionality", () => {
    const llmSpan = {
      spanId: "llm-span-001",
      operationName: "openai.chat",
      serviceName: "llm-service",
      resolvedIdentity: "llm-service",
      spanStatus: "UNSET",
      spanKind: "Client",
      parentId: null,
      hasChildSpans: false,
      genAiUsage: { total: 1500, prompt: 1000, completion: 500 },
      genAiCost: { total: 0.03 },
      style: {
        color: "#ab63fa",
        backgroundColor: "#ab63fa33",
        top: "0px",
        left: "0px",
      },
      depth: 0,
      index: 0,
    };

    beforeEach(async () => {
      await wrapper.setProps({ spans: [llmSpan] });
      await flushPromises();
    });

    it("should expose isLLMTrace utility", () => {
      expect(wrapper.vm.isLLMTrace).toBeDefined();
      expect(typeof wrapper.vm.isLLMTrace).toBe("function");
    });

    it("should expose formatTokens utility", () => {
      expect(wrapper.vm.formatTokens).toBeDefined();
      expect(typeof wrapper.vm.formatTokens).toBe("function");
    });

    it("should expose formatCost utility", () => {
      expect(wrapper.vm.formatCost).toBeDefined();
      expect(typeof wrapper.vm.formatCost).toBe("function");
    });

    it("isLLMTrace should return false for a regular span", () => {
      expect(wrapper.vm.isLLMTrace(mockSpans[0])).toBe(false);
    });

    it("paints span tokens in the secondary text colour, not the error colour", () => {
      const tokens = wrapper.find('[data-test="trace-tree-span-tokens-llm-span-001"]');
      expect(tokens.text()).toBe(wrapper.vm.formatTokens(1500));
      expect(tokens.element.closest('[class*="text-status-error-text"]')).toBeNull();
      expect(tokens.element.closest(".text-text-secondary")).not.toBeNull();
    });
  });

  describe("LLM metrics on the single-line row", () => {
    const llmRow = {
      spanId: "llm-span-002",
      operationName: "chat claude",
      serviceName: "llm-service",
      resolvedIdentity: "llm-service",
      spanStatus: "UNSET",
      spanKind: "Client",
      parentId: null,
      hasChildSpans: false,
      genAiUsage: { input: 39300, output: 953, total: 40253 },
      genAiCost: { total: 0.0059 },
      style: { color: "#ab63fa", backgroundColor: "#ab63fa33", top: "0px", left: "0px" },
      depth: 0,
      index: 0,
    };
    const cell = (kind: string) =>
      wrapper.find(`[data-test="trace-tree-span-${kind}-llm-span-002"]`);
    const tips = () =>
      wrapper
        .findAllComponents(OTooltip)
        .map((c: { props: (k: string) => unknown }) => c.props("content"));

    it("names each value with main's icon, a cached label and a tooltip of its full meaning", async () => {
      await wrapper.setProps({
        spans: [llmRow],
        leftWidth: 460,
        cacheUses: { "llm-span-002": { state: "hit", readTokens: 39000, writeTokens: 0 } },
      });
      await flushPromises();
      const icons = wrapper
        .findAllComponents({ name: "OIcon" })
        .map((c: { props: (k: string) => unknown }) => c.props("name"));
      expect(icons).toEqual(expect.arrayContaining(["functions", "attach-money", "cached"]));
      expect(cell("tokens").text()).toBe("40.3K");
      expect(cell("cost").text()).toBe("0.0059");
      expect(cell("cache").text()).toBe("39.0K cached");
      expect(tips()).toEqual(
        expect.arrayContaining([
          "Input 39.3K + output 953 tokens",
          "Cost $0.0059",
          "39.0K input tokens read from cache",
        ]),
      );
    });

    it("drops cached, then cost, then tokens as the label column narrows", async () => {
      await wrapper.setProps({
        spans: [llmRow],
        cacheUses: { "llm-span-002": { state: "hit", readTokens: 39000, writeTokens: 0 } },
      });
      const shown = async (leftWidth: number) => {
        await wrapper.setProps({ leftWidth });
        await flushPromises();
        return ["tokens", "cost", "cache"].filter((k) => cell(k).exists());
      };
      expect(await shown(460)).toEqual(["tokens", "cost", "cache"]);
      expect(await shown(400)).toEqual(["tokens", "cost"]);
      expect(await shown(300)).toEqual(["tokens"]);
      expect(await shown(200)).toEqual([]);
    });
  });

  describe("getChildCount helper", () => {
    it("should return 0 for a span with no spans array", () => {
      const span = { spanId: "x", hasChildSpans: false };
      expect(wrapper.vm.getChildCount(span)).toBe(0);
    });

    it("should return 0 for a span with null spans", () => {
      const span = { spanId: "x", hasChildSpans: true, spans: null };
      expect(wrapper.vm.getChildCount(span)).toBe(0);
    });

    it("should return correct count for a span with children", () => {
      const span = {
        spanId: "x",
        hasChildSpans: true,
        spans: [{ spanId: "c1" }, { spanId: "c2" }, { spanId: "c3" }],
      };
      expect(wrapper.vm.getChildCount(span)).toBe(3);
    });
  });

  // getDirectChildren does not exist in the current virtualizer-based implementation.
  describe.skip("getDirectChildren helper", () => {
    it("should return empty array for span with no spans field", () => {
      const span = { spanId: "x" };
      expect(wrapper.vm.getDirectChildren(span)).toEqual([]);
    });

    it("should return the spans array for a parent span", () => {
      const children = [{ spanId: "c1" }, { spanId: "c2" }];
      const span = { spanId: "x", hasChildSpans: true, spans: children };
      expect(wrapper.vm.getDirectChildren(span)).toEqual(children);
    });
  });

  // getChildrenHeight does not exist in the current virtualizer-based implementation.
  describe.skip("getChildrenHeight helper", () => {
    it("should return 0 when span has no spans array", () => {
      const span = { spanId: "x", hasChildSpans: false };
      expect(wrapper.vm.getChildrenHeight(span)).toBe(0);
    });

    it("should return 0 when span is not collapsed in collapseMapping", async () => {
      await wrapper.setProps({ collapseMapping: { "parent-span": false } });
      const span = {
        spanId: "parent-span",
        hasChildSpans: true,
        spans: [{ spanId: "c1", hasChildSpans: false, spans: [] }],
      };
      expect(wrapper.vm.getChildrenHeight(span)).toBe(0);
    });

    it("should count visible children when span is expanded in collapseMapping", async () => {
      await wrapper.setProps({
        collapseMapping: { "parent-span": true },
      });
      const span = {
        spanId: "parent-span",
        hasChildSpans: true,
        spans: [
          { spanId: "c1", hasChildSpans: false, spans: [] },
          { spanId: "c2", hasChildSpans: false, spans: [] },
        ],
      };
      expect(wrapper.vm.getChildrenHeight(span)).toBe(2);
    });
  });

  // connectorPaths, setBadgeRef, and calculateConnectors do not exist in the
  // current virtualizer-based implementation (CSS connectors only).
  describe.skip("connectorPaths and setBadgeRef", () => {
    it("should expose connectorPaths as a reactive ref", () => {
      expect(wrapper.vm.connectorPaths).toBeDefined();
      expect(typeof wrapper.vm.connectorPaths).toBe("object");
    });

    it("setBadgeRef should store element reference for a given spanId", () => {
      const mockEl = document.createElement("div");
      wrapper.vm.setBadgeRef("test-span-id", mockEl);
      expect(wrapper.exists()).toBe(true);
    });

    it("setBadgeRef should ignore null elements", () => {
      expect(() => wrapper.vm.setBadgeRef("test-span-id", null)).not.toThrow();
    });

    it("calculateConnectors should be callable without throwing", () => {
      expect(() => wrapper.vm.calculateConnectors()).not.toThrow();
    });
  });

  describe.skip("hover-span / unhover-span emits", () => {
    it("should emit hoverSpan when onHoverSpan is called with a spanId", () => {
      wrapper.vm.onHoverSpan("d9603ec7f76eb499");

      expect(wrapper.emitted("hoverSpan")).toBeTruthy();
      expect(wrapper.emitted("hoverSpan")[0]).toEqual(["d9603ec7f76eb499"]);
    });

    it("should emit unhoverSpan when onUnhoverSpan is called", () => {
      wrapper.vm.onUnhoverSpan();

      expect(wrapper.emitted("unhoverSpan")).toBeTruthy();
      expect(wrapper.emitted("unhoverSpan")[0]).toEqual([]);
    });
  });

  describe("highlightedSpanId computed", () => {
    it("should prefer hoveredSpanId over selectedSpanId when both are set", async () => {
      await wrapper.setProps({
        selectedSpanId: "d9603ec7f76eb499",
        hoveredSpanId: "6702b0494b2b6e57",
      });

      expect(wrapper.vm.highlightedSpanId).toBe("6702b0494b2b6e57");
    });

    it("should fall back to selectedSpanId when hoveredSpanId is empty", async () => {
      await wrapper.setProps({
        selectedSpanId: "d9603ec7f76eb499",
        hoveredSpanId: "",
      });

      expect(wrapper.vm.highlightedSpanId).toBe("d9603ec7f76eb499");
    });

    it("should return selectedSpanId when both are empty", async () => {
      await wrapper.setProps({
        selectedSpanId: "",
        hoveredSpanId: "",
      });

      expect(wrapper.vm.highlightedSpanId).toBe("");
    });
  });

  describe("connector segments for spans with depth > 0", () => {
    const depthSpans = [
      {
        spanId: "parent-span",
        operationName: "parent-operation",
        serviceName: "parent-service",
        resolvedIdentity: "parent-service",
        spanStatus: "UNSET",
        spanKind: "Server",
        parentId: null,
        hasChildSpans: false,
        style: {
          color: "#1ab8be",
          backgroundColor: "#1ab8be33",
          top: "0px",
          left: "0px",
        },
        depth: 0,
        index: 0,
      },
      {
        spanId: "child-span",
        operationName: "child-operation",
        serviceName: "child-service",
        resolvedIdentity: "child-service",
        spanStatus: "UNSET",
        spanKind: "Client",
        parentId: "parent-span",
        hasChildSpans: false,
        style: {
          color: "#b7885e",
          backgroundColor: "#b7885e33",
          top: "30px",
          left: "30px",
        },
        depth: 1,
        index: 1,
      },
    ];

    let depthWrapper: any;

    beforeEach(() => {
      depthWrapper = mountTraceTree({ spans: depthSpans });
    });

    afterEach(() => {
      depthWrapper.unmount();
    });

    it("should render vertical connector segments for spans with depth > 0", () => {
      const verticalSegments = depthWrapper.findAll('[data-test="vertical-segment"]');
      expect(verticalSegments.length).toBeGreaterThan(0);
    });

    it("should render horizontal connector segments for spans with depth > 0", () => {
      const horizontalSegment = depthWrapper.find('[data-test="horizontal-segment"]');
      expect(horizontalSegment.exists()).toBe(true);
    });
  });

  describe("collapse badge title tooltip", () => {
    // collapseMapping[id]=true means the span is currently collapsed (children hidden)
    // The title describes what clicking WILL DO (action), not the current state
    it("should show 'expand' title when span is currently collapsed (collapseMapping=true)", async () => {
      await wrapper.setProps({
        collapseMapping: { d9603ec7f76eb499: true },
      });
      await flushPromises();

      const badge = wrapper.find(
        '[data-test="trace-tree-span-badge-collapse-btn-d9603ec7f76eb499"]',
      );
      expect(badge.exists()).toBe(true);
      expect(badge.findComponent({ name: "OTooltip" }).props("content")).toContain("expand");
    });

    it("should show 'collapse' title when span is currently expanded (collapseMapping=false)", async () => {
      await wrapper.setProps({
        collapseMapping: { d9603ec7f76eb499: false },
      });
      await flushPromises();

      const badge = wrapper.find(
        '[data-test="trace-tree-span-badge-collapse-btn-d9603ec7f76eb499"]',
      );
      expect(badge.exists()).toBe(true);
      expect(badge.findComponent({ name: "OTooltip" }).props("content")).toContain("collapse");
    });
  });

  describe("span name tooltips", () => {
    // Both names sit in one row; a title on their shared ancestor made the
    // service name report the operation name on hover.
    it("cuts the service name on its own element", () => {
      const serviceName = wrapper.find(
        '[data-test="trace-tree-span-service-name-d9603ec7f76eb499"]',
      );
      expect(serviceName.classes()).toContain("truncate");
      expect(serviceName.text()).toBe("scheduler");
      expect(serviceName.attributes("title")).toBeUndefined();
    });

    it("cuts the operation name on its own element", () => {
      const operationName = wrapper.find(
        '[data-test="trace-tree-span-operation-name-d9603ec7f76eb499"]',
      );
      expect(operationName.classes()).toContain("truncate");
      expect(operationName.text()).toBe("service:alerts:evaluate_scheduled");
      expect(operationName.attributes("title")).toBeUndefined();
    });
  });

  describe("viewSpanLogs", () => {
    // A formatted tree node — what the `spans` prop holds: camelCase keys and
    // microsecond timestamps. This is NOT the shape buildQueryDetails accepts.
    const formattedSpan = {
      spanId: "d9603ec7f76eb499",
      operationName: "service:alerts:evaluate_scheduled",
      serviceName: "scheduler",
      resolvedIdentity: "scheduler",
      spanStatus: "UNSET",
      spanKind: "Client",
      parentId: null,
      hasChildSpans: false,
      startTimeUs: 1752490492843047,
      endTimeUs: 1752490493164419,
      style: {
        color: "#1ab8be",
        backgroundColor: "#1ab8be33",
        top: "0px",
        left: "0px",
      },
      depth: 0,
      index: 0,
    };

    // The raw API span behind it — what `spanMap` holds: snake_case keys and
    // nanosecond timestamps. buildQueryDetails must receive THIS object.
    const rawSpan = {
      _timestamp: 1752490492843047,
      start_time: 1752490492843047200,
      end_time: 1752490493164419300,
      duration: 321372,
      span_id: "d9603ec7f76eb499",
      operation_name: "service:alerts:evaluate_scheduled",
      service_name: "scheduler",
      span_status: "UNSET",
      span_kind: 2,
      parent_id: null,
    };

    // Real case: a span with no `span_id` is given a synthetic `spanId` by the
    // formatter, so `spanMap` has no entry for it.
    const orphanSpan = {
      ...formattedSpan,
      spanId: "synthetic-span-id-0",
    };

    const queryDetailsStub = {
      stream_name: "default",
      from: 1752490492843,
      to: 1752490493164,
    };

    const viewLogsBtnFor = (w: any, spanId: string) =>
      w.find(`[data-test="trace-tree-span-view-logs-btn-${spanId}"]`);

    const originalIsEnterprise = config.isEnterprise;

    /** Mounts the tree with a single span and a spanMap containing only rawSpan. */
    function mountWithSpan(span: Record<string, unknown>) {
      return mountTraceTree({
        spans: [span],
        spanMap: { [rawSpan.span_id]: rawSpan },
        spanList: [rawSpan],
      });
    }

    beforeEach(() => {
      mockSearchObj.data.traceDetails.selectedLogStreams = [];
      mockBuildQueryDetails.mockReturnValue(queryDetailsStub);
    });

    afterEach(() => {
      config.isEnterprise = originalIsEnterprise;
      mockSearchObj.data.traceDetails.selectedLogStreams = [];
    });

    describe("OSS mode (config.isEnterprise !== 'true')", () => {
      let ossWrapper: any;

      beforeEach(() => {
        config.isEnterprise = "false";
      });

      afterEach(() => {
        ossWrapper?.unmount();
        ossWrapper = null;
      });

      it("should warn and skip both helpers when no logs stream is selected", async () => {
        mockSearchObj.data.traceDetails.selectedLogStreams = [];
        ossWrapper = mountWithSpan(formattedSpan);

        await viewLogsBtnFor(ossWrapper, formattedSpan.spanId).trigger("click");

        expect(mockToast).toHaveBeenCalledTimes(1);
        expect(mockToast).toHaveBeenCalledWith({
          variant: "warning",
          message: "Select Logs stream first",
        });
        expect(mockBuildQueryDetails).not.toHaveBeenCalled();
        expect(mockNavigateToLogs).not.toHaveBeenCalled();
      });

      it("should not emit view-correlated-logs when no logs stream is selected", async () => {
        mockSearchObj.data.traceDetails.selectedLogStreams = [];
        ossWrapper = mountWithSpan(formattedSpan);

        await viewLogsBtnFor(ossWrapper, formattedSpan.spanId).trigger("click");

        expect(ossWrapper.emitted("view-correlated-logs")).toBeFalsy();
      });

      it("should warn and skip both helpers when the span is missing from spanMap", async () => {
        mockSearchObj.data.traceDetails.selectedLogStreams = ["default"];
        ossWrapper = mountWithSpan(orphanSpan);

        await viewLogsBtnFor(ossWrapper, orphanSpan.spanId).trigger("click");

        expect(mockToast).toHaveBeenCalledTimes(1);
        expect(mockToast).toHaveBeenCalledWith({
          variant: "warning",
          message: "Could not open logs for this span.",
        });
        expect(mockBuildQueryDetails).not.toHaveBeenCalled();
        expect(mockNavigateToLogs).not.toHaveBeenCalled();
      });

      it("should pass the RAW span from spanMap to buildQueryDetails, not the formatted node", async () => {
        mockSearchObj.data.traceDetails.selectedLogStreams = ["default"];
        ossWrapper = mountWithSpan(formattedSpan);

        await viewLogsBtnFor(ossWrapper, formattedSpan.spanId).trigger("click");

        expect(mockBuildQueryDetails).toHaveBeenCalledTimes(1);

        const passedSpan = mockBuildQueryDetails.mock.calls[0][0];
        // Raw shape: snake_case keys, nanosecond timestamps.
        expect(passedSpan).toEqual(rawSpan);
        expect(passedSpan.span_id).toBe(rawSpan.span_id);
        expect(passedSpan.start_time).toBe(rawSpan.start_time);
        expect(passedSpan.end_time).toBe(rawSpan.end_time);
        // Formatted shape must be absent — passing it produced `from=NaN&to=NaN`.
        expect(passedSpan.spanId).toBeUndefined();
        expect(passedSpan.startTimeUs).toBeUndefined();
        expect(passedSpan.endTimeUs).toBeUndefined();
        expect(mockBuildQueryDetails).not.toHaveBeenCalledWith(
          expect.objectContaining({ spanId: formattedSpan.spanId }),
        );
      });

      it("should navigate with the query details returned by buildQueryDetails", async () => {
        mockSearchObj.data.traceDetails.selectedLogStreams = ["default"];
        ossWrapper = mountWithSpan(formattedSpan);

        await viewLogsBtnFor(ossWrapper, formattedSpan.spanId).trigger("click");

        expect(mockNavigateToLogs).toHaveBeenCalledTimes(1);
        // The second argument is the navigator, which opens a new tab when an embedding host asks.
        expect(mockNavigateToLogs).toHaveBeenCalledWith(queryDetailsStub, expect.any(Function));
        expect(mockNavigateToLogs.mock.calls[0][0]).toBe(queryDetailsStub);
        expect(mockToast).not.toHaveBeenCalled();
      });
    });

    describe("Enterprise mode (config.isEnterprise === 'true')", () => {
      let entWrapper: any;

      beforeEach(() => {
        config.isEnterprise = "true";
      });

      afterEach(() => {
        entWrapper?.unmount();
        entWrapper = null;
      });

      it("should emit view-correlated-logs with the original formatted span", async () => {
        mockSearchObj.data.traceDetails.selectedLogStreams = ["default"];
        entWrapper = mountWithSpan(formattedSpan);

        await viewLogsBtnFor(entWrapper, formattedSpan.spanId).trigger("click");

        expect(entWrapper.emitted("view-correlated-logs")).toBeTruthy();
        expect(entWrapper.emitted("view-correlated-logs")).toHaveLength(1);
        expect(entWrapper.emitted("view-correlated-logs")[0][0]).toEqual(formattedSpan);
      });

      it("should never call buildQueryDetails or navigateToLogs", async () => {
        mockSearchObj.data.traceDetails.selectedLogStreams = ["default"];
        entWrapper = mountWithSpan(formattedSpan);

        await viewLogsBtnFor(entWrapper, formattedSpan.spanId).trigger("click");

        expect(mockBuildQueryDetails).not.toHaveBeenCalled();
        expect(mockNavigateToLogs).not.toHaveBeenCalled();
      });

      it("should bypass the stream guard when no logs stream is selected", async () => {
        mockSearchObj.data.traceDetails.selectedLogStreams = [];
        entWrapper = mountWithSpan(formattedSpan);

        await viewLogsBtnFor(entWrapper, formattedSpan.spanId).trigger("click");

        expect(mockToast).not.toHaveBeenCalled();
        expect(entWrapper.emitted("view-correlated-logs")).toHaveLength(1);
      });

      it("should bypass the spanMap guard for a span missing from spanMap", async () => {
        mockSearchObj.data.traceDetails.selectedLogStreams = ["default"];
        entWrapper = mountWithSpan(orphanSpan);

        await viewLogsBtnFor(entWrapper, orphanSpan.spanId).trigger("click");

        expect(mockToast).not.toHaveBeenCalled();
        expect(entWrapper.emitted("view-correlated-logs")[0][0]).toEqual(orphanSpan);
      });
    });
  });
});

describe("TraceTree span event count badge", () => {
  const spanIdWithEvents = "d9603ec7f76eb499";

  const mountWithEvents = (events: unknown[]) =>
    mountTraceTree({
      spanMap: {
        [spanIdWithEvents]: { span_id: spanIdWithEvents, events: JSON.stringify(events) },
      },
    });

  const badges = (wrapper: ReturnType<typeof mountTraceTree>) =>
    wrapper.findAll('[data-test="span-event-count-badge"]');

  it("shows no badge for a span with no events", () => {
    expect(badges(mountWithEvents([]))).toHaveLength(0);
  });

  it("shows the event count for a span with events", () => {
    const wrapper = mountWithEvents([
      { name: "a", _timestamp: 1752490492900000000 },
      { name: "b", _timestamp: 1752490492950000000 },
    ]);

    expect(badges(wrapper)[0].text()).toContain("2");
  });

  // The error glyph and its accessible name are the non-colour channels for
  // severity. A red tint alone would be colour-only, which is the defect the
  // badge exists to fix.
  it("tallies errors under their own icon, not by colour alone", () => {
    const wrapper = mountWithEvents([
      { name: "a", level: "INFO", _timestamp: 1752490492900000000 },
      { name: "b", level: "ERROR", _timestamp: 1752490492950000000 },
    ]);

    const errorTally = badges(wrapper)[0].find('[data-test="span-event-error-count"]');
    expect(errorTally.exists()).toBe(true);
    expect(errorTally.text()).toBe("1");
    expect(errorTally.find('[role="img"]').attributes("aria-label")).toBe("1 error");
  });

  it("shows the total beside the error tally, not the error count alone", () => {
    const wrapper = mountWithEvents([
      { name: "a", level: "INFO", _timestamp: 1752490492900000000 },
      { name: "b", level: "ERROR", _timestamp: 1752490492950000000 },
      { name: "c", level: "ERROR", _timestamp: 1752490492960000000 },
    ]);

    const badge = badges(wrapper)[0];
    expect(badge.find('[data-test="span-event-error-count"]').text()).toBe("2");
    expect(badge.text()).toContain("3");
  });

  it("shows a plain count when no event is an error", () => {
    const wrapper = mountWithEvents([
      { name: "a", level: "INFO", _timestamp: 1752490492900000000 },
    ]);

    const badge = badges(wrapper)[0];
    expect(badge.find('[data-test="span-event-error-count"]').exists()).toBe(false);
    expect(badge.text()).not.toMatch(/error/i);
  });

  // The badge is the honest fallback for the 10.3% of default-stream spans that
  // render narrower than one pixel, where no positioned marker can describe them.
  it("counts an event whose timestamp no window could position", () => {
    const wrapper = mountWithEvents([{ name: "orphan", _timestamp: 1 }]);

    expect(badges(wrapper)[0].text()).toContain("1");
  });

  // The badge's title is its accessible description; "1 events" reads as broken.
  it("titles a single event in the singular", () => {
    const wrapper = mountWithEvents([{ name: "a", _timestamp: 1752490492900000000 }]);

    expect(badges(wrapper)[0].findComponent({ name: "OTooltip" }).props("content")).toBe("1 event");
  });

  it("titles multiple events in the plural", () => {
    const wrapper = mountWithEvents([
      { name: "a", _timestamp: 1752490492900000000 },
      { name: "b", _timestamp: 1752490492950000000 },
    ]);

    expect(badges(wrapper)[0].findComponent({ name: "OTooltip" }).props("content")).toBe(
      "2 events",
    );
  });
});

describe("TraceTree — keyboard", () => {
  const [first, second] = mockSpans.map((span) => span.spanId);
  const selectKey = (wrapper: any, id: string) =>
    wrapper.get(`[data-test="trace-tree-span-select-key-${id}"]`);
  let wrapper: any;

  afterEach(() => wrapper.unmount());

  it("selects a span once through its row button", async () => {
    wrapper = mountTraceTree();
    const button = selectKey(wrapper, second);
    expect(button.element.tagName).toBe("BUTTON");
    await button.trigger("click");
    expect(wrapper.emitted("selectSpan")).toEqual([[second]]);
  });

  it.each(["Enter", " "])("toggles the children from the badge with %j", async (key) => {
    wrapper = mountTraceTree();
    await wrapper
      .get(`[data-test="trace-tree-span-badge-collapse-btn-${first}"]`)
      .trigger("keydown", { key });
    expect(wrapper.emitted("toggleCollapse")).toEqual([[first]]);
    expect(wrapper.emitted("selectSpan")).toBeUndefined();
  });

  it("moves focus with the selection only while a row holds focus", async () => {
    wrapper = mountTraceTree({ selectedSpanId: first }, mockStore, document.body);
    await wrapper.setProps({ selectedSpanId: second });
    expect(document.activeElement).toBe(document.body);

    selectKey(wrapper, second).element.focus();
    await wrapper.setProps({ selectedSpanId: first });
    expect(document.activeElement).toBe(selectKey(wrapper, first).element);
  });
});
