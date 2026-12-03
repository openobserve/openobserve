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

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { createI18n } from "vue-i18n";
import TelemetryCorrelationDashboard from "./TelemetryCorrelationDashboard.vue";
import store from "@/test/unit/helpers/store";
import { nextTick } from "vue";

const mockFetchQueryDataWithHttpStream = vi.fn();
const mockCancelStreamQueryBasedOnRequestId = vi.fn();

vi.mock("@/composables/useStreamingSearch", () => ({
  default: () => ({
    fetchQueryDataWithHttpStream: mockFetchQueryDataWithHttpStream,
    cancelStreamQueryBasedOnRequestId: mockCancelStreamQueryBasedOnRequestId,
  }),
}));

// Mock composables
vi.mock("@/composables/useNotifications", () => ({
  default: vi.fn(() => ({
    showErrorNotification: vi.fn(),
    showSuccessNotification: vi.fn(),
  })),
}));

vi.mock("@/composables/useTraces", () => ({
  default: vi.fn(() => ({
    formatTracesMetaData: vi.fn((traces: any[]) => traces),
  })),
}));

vi.mock("@/composables/useMetricsCorrelationDashboard", () => ({
  metricWhereConditions: vi.fn(() => ""),
  useMetricsCorrelationDashboard: vi.fn(() => ({
    generateDashboard: vi.fn(() => ({ title: "Test Dashboard", panels: [] })),
    generateLogsDashboard: vi.fn(() => ({ title: "Logs Dashboard", panels: [] })),
  })),
}));

vi.mock("@/composables/useServiceCorrelation", () => ({
  useServiceCorrelation: vi.fn(() => ({
    semanticGroups: { value: [] },
    loadSemanticGroups: vi.fn(),
  })),
}));

vi.mock("@/utils/metrics/metricGrouping", async (importOriginal) => {
  const actual = (await importOriginal()) as any;
  return {
    ...actual,
    groupMetricsByCategory: vi.fn((streams: any[]) => {
      const infraStreams = streams.slice(0, 2);
      return {
        byGroup: { infra: infraStreams, network: [], others: [] },
        groups: [
          {
            id: "infra",
            labelKey: "metrics.groups.compute",
            icon: "computer",
            streams: infraStreams,
          },
          { id: "network", labelKey: "metrics.groups.network", icon: "network_check", streams: [] },
          { id: "others", labelKey: "metrics.groups.others", icon: "category", streams: [] },
        ],
      };
    }),
  };
});

vi.mock("@/services/stream", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      nameList: vi.fn(() => Promise.resolve({ data: { list: [] } })),
    },
  });
});

vi.mock("@/services/search", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      search: vi.fn(() => Promise.resolve({ data: { hits: [], total: 0, took: 0 } })),
      get_traces: vi.fn(() => Promise.resolve({ data: { hits: [], total: 0 } })),
    },
  });
});

vi.mock("@/utils/zincutils", async (importOriginal) => {
  const actual = (await importOriginal()) as any;
  return {
    ...actual,
    b64EncodeUnicode: vi.fn((str: string) => btoa(str)),
  };
});

vi.mock("@/utils/dashboard/constants", () => ({
  SELECT_ALL_VALUE: "*",
}));

// Stub heavy child components
vi.mock("@/plugins/traces/TraceDetails.vue", () => ({
  default: { name: "TraceDetails", template: "<div data-test='trace-details'></div>" },
}));

vi.mock("@/plugins/traces/components/TracesSearchResultList.vue", () => ({
  default: {
    name: "TracesSearchResultList",
    template: "<div data-test='traces-search-result-list'></div>",
  },
}));

vi.mock("@/views/Dashboards/RenderDashboardCharts.vue", () => ({
  default: {
    name: "RenderDashboardCharts",
    template: "<div data-test='render-dashboard-charts'></div>",
  },
}));

const mockTranslations = {
  "correlation.noDataInScope": "No data in this scope",
  "correlation.noDataInScopeReason": "No rows match these filters in this time range.",
  "correlation.allNoDataTitle": "No metric has data in this scope",
  "correlation.allNoDataScope": "{scope}, {window}",
  "correlation.allNoDataAction": "Show metrics without data",
  "correlation.correlatedStreamsFor": "Correlated Streams - {service}",
  "correlation.noMetricStreamsFor": "No metric streams found for this {kind}",
  "correlation.filters": "Filters",
  "correlation.all": "All",
  "correlation.currentValueOption": "{value} (current)",
  "correlation.timeRangeWithDuration": "{start} - {end} ({minutes} min)",
  "correlation.loadingLogs": "Loading logs...",
  "correlation.loadingMetrics": "Loading metrics...",
  "correlation.loadingTraces": "Loading traces...",
  "correlation.noLogsFound": "No logs found",
  "correlation.noLogsDescription": "No matching logs",
  "correlation.noMetrics": "No metrics",
  "correlation.noMetricsDescription": "No matching metrics",
  "correlation.noTracesFound": "No traces found",
  "correlation.noTracesDescription": "No matching traces",
  "correlation.correlatedTraces": "Correlated Traces",
  "correlation.correlatedTracesFor": "Correlated traces for {service}",
  "correlation.metricsError": "Metrics Error",
  "correlation.metricsErrorDetails": "Failed to load metrics",
  "correlation.tracesError": "Traces Error",
  "correlation.tracesErrorDetails": "Failed to load traces",
  "correlation.retryButton": "Retry",
  "correlation.dimensionBasedCorrelation": "Dimension-based correlation",
  "correlation.tracesFromService": "Traces from {service}",
  "correlation.viewInTraces": "View in Traces",
  "correlation.selectMetrics": "Select Metrics",
  "common.logs": "Logs",
  "common.apply": "Apply",
  "common.refresh": "Refresh",
  "search.metrics": "Metrics",
  "search.searchField": "Search",
  "search.noResult": "No results",
  "menu.traces": "Traces",
};

const i18n = createI18n({
  locale: "en",
  legacy: false,
  messages: { en: mockTranslations },
});

// ---------------------------------------------------------------------------
// ODrawer stub — the dialog-mode overlay.
// Renders header/default/footer slots and exposes migrated props/emits so we
// can assert wiring without going through the real Reka portal/teleport.
// ---------------------------------------------------------------------------
const ODrawerStub = {
  name: "ODrawer",
  inheritAttrs: false,
  props: [
    "open",
    "side",
    "persistent",
    "size",
    "width",
    "title",
    "subTitle",
    "showClose",
    "seamless",
    "primaryButtonLabel",
    "secondaryButtonLabel",
    "neutralButtonLabel",
    "primaryButtonVariant",
    "secondaryButtonVariant",
    "neutralButtonVariant",
    "primaryButtonDisabled",
    "secondaryButtonDisabled",
    "neutralButtonDisabled",
    "primaryButtonLoading",
    "secondaryButtonLoading",
    "neutralButtonLoading",
  ],
  emits: ["update:open", "click:primary", "click:secondary", "click:neutral"],
  template: `
    <div
      data-test="o-drawer-stub"
      :data-open="String(open)"
      :data-side="side"
      :data-width="width"
      :data-title="title"
      :data-sub-title="subTitle"
    >
      <slot name="header-left" />
      <slot name="header" />
      <slot />
      <slot name="footer" />
    </div>
  `,
};

// ---------------------------------------------------------------------------
// ODialog stub — the metric selector dialog.
// ---------------------------------------------------------------------------
const ODialogStub = {
  name: "ODialog",
  inheritAttrs: false,
  props: [
    "open",
    "size",
    "title",
    "subTitle",
    "persistent",
    "showClose",
    "width",
    "primaryButtonLabel",
    "secondaryButtonLabel",
    "neutralButtonLabel",
    "primaryButtonVariant",
    "secondaryButtonVariant",
    "neutralButtonVariant",
    "primaryButtonDisabled",
    "secondaryButtonDisabled",
    "neutralButtonDisabled",
    "primaryButtonLoading",
    "secondaryButtonLoading",
    "neutralButtonLoading",
  ],
  emits: ["update:open", "click:primary", "click:secondary", "click:neutral"],
  template: `
    <div
      data-test="o-dialog-stub"
      :data-open="String(open)"
      :data-size="size"
      :data-title="title"
    >
      <slot name="header" />
      <slot />
      <slot name="footer" />
    </div>
  `,
};

const SOURCE_TS = 1704110400000000;
const FIVE_MIN_US = 5 * 60 * 1000 * 1000;

const mockMetricStreams = [
  { stream_name: "cpu_usage", stream_type: "metrics", filters: { service: "api" } },
  { stream_name: "memory_usage", stream_type: "metrics", filters: { service: "api" } },
  { stream_name: "disk_io", stream_type: "metrics", filters: { service: "api" } },
];

describe("TelemetryCorrelationDashboard.vue", () => {
  let wrapper: any;

  const defaultProps = {
    serviceName: "my-service",
    matchedDimensions: { service: "api", env: "prod" },
    additionalDimensions: { pod_id: "pod-123" },
    metricStreams: mockMetricStreams,
    logStreams: [{ stream_name: "default", stream_type: "logs", filters: {} }],
    traceStreams: [{ stream_name: "traces", stream_type: "traces", filters: {} }],
    timeRange: {
      startTime: SOURCE_TS - FIVE_MIN_US,
      endTime: SOURCE_TS + FIVE_MIN_US,
    },
    mode: "embedded-tabs" as const,
    externalActiveTab: "logs",
  };

  const createWrapper = (props = {}) => {
    return mount(TelemetryCorrelationDashboard, {
      props: {
        ...defaultProps,
        ...props,
      },
      global: {
        plugins: [i18n, store],
        stubs: {
          TraceDetails: true,
          TracesSearchResultList: true,
          RenderDashboardCharts: true,
          DimensionFiltersBar: true,
          ODrawer: ODrawerStub,
          ODialog: ODialogStub,
        },
      },
    });
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    if (wrapper) {
      wrapper.unmount();
    }
  });

  describe("Component Mounting", () => {
    it("should mount successfully in embedded-tabs mode", () => {
      wrapper = createWrapper();
      expect(wrapper.exists()).toBe(true);
    });

    it("should mount successfully in dialog mode", () => {
      wrapper = createWrapper({ mode: "dialog" });
      expect(wrapper.exists()).toBe(true);
    });
  });

  describe("isEmbeddedTabs computed", () => {
    it("should be true when mode is embedded-tabs", () => {
      wrapper = createWrapper({ mode: "embedded-tabs" });
      expect(wrapper.vm.isEmbeddedTabs).toBe(true);
    });

    it("should be false when mode is dialog", () => {
      wrapper = createWrapper({ mode: "dialog" });
      expect(wrapper.vm.isEmbeddedTabs).toBe(false);
    });
  });

  describe("activeTab control", () => {
    it("should use externalActiveTab when in embedded-tabs mode", () => {
      wrapper = createWrapper({
        mode: "embedded-tabs",
        externalActiveTab: "metrics",
      });
      expect(wrapper.vm.activeTab).toBe("metrics");
    });

    it("should use internal tab when in dialog mode", () => {
      wrapper = createWrapper({ mode: "dialog" });
      expect(wrapper.vm.activeTab).toBe("logs");
    });

    it("should update activeTab when externalActiveTab changes in embedded mode", async () => {
      wrapper = createWrapper({
        mode: "embedded-tabs",
        externalActiveTab: "logs",
      });

      await wrapper.setProps({ externalActiveTab: "traces" });
      await nextTick();

      expect(wrapper.vm.activeTab).toBe("traces");
    });
  });

  describe("hasPendingChanges computed", () => {
    it("should be false when pendingDimensions matches activeDimensions", () => {
      wrapper = createWrapper();
      // Initially they match
      expect(wrapper.vm.hasPendingChanges).toBe(false);
    });

    it("should be true when pendingDimensions differs from activeDimensions", async () => {
      wrapper = createWrapper();
      wrapper.vm.pendingDimensions = { service: "new-service", env: "dev", pod_id: "pod-456" };
      await nextTick();
      expect(wrapper.vm.hasPendingChanges).toBe(true);
    });

    it("should be false after applyDimensionChanges syncs pending to active", async () => {
      wrapper = createWrapper();
      wrapper.vm.pendingDimensions = { service: "new-service", env: "dev" };
      await nextTick();

      expect(wrapper.vm.hasPendingChanges).toBe(true);

      // After apply, activeDimensions should equal pendingDimensions
      wrapper.vm.activeDimensions = { ...wrapper.vm.pendingDimensions };
      await nextTick();

      expect(wrapper.vm.hasPendingChanges).toBe(false);
    });
  });

  describe("unstableDimensionKeys computed", () => {
    it("should contain keys from additionalDimensions", () => {
      wrapper = createWrapper();
      expect(wrapper.vm.unstableDimensionKeys.has("pod_id")).toBe(true);
    });

    it("should not contain keys from matchedDimensions", () => {
      wrapper = createWrapper();
      expect(wrapper.vm.unstableDimensionKeys.has("service")).toBe(false);
      expect(wrapper.vm.unstableDimensionKeys.has("env")).toBe(false);
    });

    it("should be empty when no additionalDimensions provided", () => {
      wrapper = createWrapper({ additionalDimensions: {} });
      expect(wrapper.vm.unstableDimensionKeys.size).toBe(0);
    });
  });

  describe("getDimensionOptions", () => {
    it("should always include wildcard (SELECT_ALL_VALUE) option", () => {
      wrapper = createWrapper();
      const options = wrapper.vm.getDimensionOptions("service", "api");
      expect(options.some((o: any) => o.value === "*")).toBe(true);
    });

    it("should include original value in options", () => {
      wrapper = createWrapper();
      const options = wrapper.vm.getDimensionOptions("service", "api");
      expect(options.some((o: any) => o.value === "api")).toBe(true);
    });

    it("should include current value if different from original", () => {
      wrapper = createWrapper();
      const options = wrapper.vm.getDimensionOptions("service", "new-api");
      expect(options.some((o: any) => o.value === "new-api")).toBe(true);
    });

    it("should not duplicate values", () => {
      wrapper = createWrapper();
      const options = wrapper.vm.getDimensionOptions("service", "api");
      const values = options.map((o: any) => o.value);
      const uniqueValues = new Set(values);
      expect(values.length).toBe(uniqueValues.size);
    });

    it("should label unstable dimension original value with (current)", () => {
      wrapper = createWrapper();
      const options = wrapper.vm.getDimensionOptions("pod_id", "pod-123");
      const originalOption = options.find((o: any) => o.value === "pod-123");
      expect(originalOption?.label).toContain("current");
    });
  });

  describe("handleDimensionUpdate", () => {
    it("should update pendingDimensions with new value", async () => {
      wrapper = createWrapper();

      wrapper.vm.handleDimensionUpdate({ key: "service", value: "new-api" });
      await nextTick();

      expect(wrapper.vm.pendingDimensions.service).toBe("new-api");
    });

    it("should trigger hasPendingChanges to become true", async () => {
      wrapper = createWrapper();

      wrapper.vm.handleDimensionUpdate({ key: "service", value: "different-service" });
      await nextTick();

      expect(wrapper.vm.hasPendingChanges).toBe(true);
    });

    it("should not change activeDimensions", async () => {
      wrapper = createWrapper();
      const originalActive = { ...wrapper.vm.activeDimensions };

      wrapper.vm.handleDimensionUpdate({ key: "service", value: "new-api" });
      await nextTick();

      expect(wrapper.vm.activeDimensions.service).toBe(originalActive.service);
    });
  });

  describe("getUniqueStreams", () => {
    it("should return unique streams by stream_name", () => {
      wrapper = createWrapper();
      const streams = [
        { stream_name: "cpu", stream_type: "metrics", filters: {} },
        { stream_name: "cpu", stream_type: "metrics", filters: {} }, // duplicate
        { stream_name: "memory", stream_type: "metrics", filters: {} },
      ];
      const result = wrapper.vm.getUniqueStreams(streams);
      expect(result.length).toBe(2);
    });

    it("should preserve first occurrence for duplicates", () => {
      wrapper = createWrapper();
      const streams = [
        { stream_name: "cpu", stream_type: "metrics", filters: { a: "1" } },
        { stream_name: "cpu", stream_type: "metrics", filters: { a: "2" } },
      ];
      const result = wrapper.vm.getUniqueStreams(streams);
      expect(result[0].filters.a).toBe("1");
    });

    it("should handle empty array", () => {
      wrapper = createWrapper();
      const result = wrapper.vm.getUniqueStreams([]);
      expect(result).toEqual([]);
    });
  });

  describe("toggleMetricStream", () => {
    it("should add stream to selectedMetricStreams when not already selected", async () => {
      wrapper = createWrapper({ metricStreams: [] });
      const stream = { stream_name: "new_metric", stream_type: "metrics", filters: {} };

      wrapper.vm.selectedMetricStreams = [];
      wrapper.vm.toggleMetricStream(stream);
      await nextTick();

      expect(
        wrapper.vm.selectedMetricStreams.some((s: any) => s.stream_name === "new_metric"),
      ).toBe(true);
    });

    it("should remove stream when already selected", async () => {
      wrapper = createWrapper();
      const streamName = mockMetricStreams[0].stream_name;

      // Ensure stream is selected first
      wrapper.vm.selectedMetricStreams = [...mockMetricStreams.slice(0, 1)];
      wrapper.vm.toggleMetricStream(mockMetricStreams[0]);
      await nextTick();

      expect(wrapper.vm.selectedMetricStreams.some((s: any) => s.stream_name === streamName)).toBe(
        false,
      );
    });
  });

  describe("clearing the metric selection", () => {
    // Regression (o2-enterprise#2188): deselecting the last checked metric left
    // its chart on screen. Both reload paths were gated on a non-empty
    // selection, so nothing ever tore the rendered dashboard down.
    it("should drop the rendered charts when the last metric is deselected", async () => {
      vi.useFakeTimers();
      try {
        wrapper = createWrapper();

        // Stand in for a loaded dashboard with one metric charted.
        wrapper.vm.initialLoadCompleted = true;
        wrapper.vm.selectedMetricStreams = [...mockMetricStreams.slice(0, 1)];
        await nextTick();
        wrapper.vm.dashboardData = {
          tabs: [{ panels: [{ id: `${mockMetricStreams[0].stream_name}_1` }] }],
        };
        wrapper.vm.groupedDashboardData = {
          compute: { tabs: [{ panels: [{ id: "p1" }] }] },
        };
        await nextTick();

        // Uncheck it — the selection is now empty.
        wrapper.vm.toggleMetricStream(mockMetricStreams[0]);
        await nextTick();
        expect(wrapper.vm.selectedMetricStreams.length).toBe(0);

        // The stream watcher debounces before acting.
        vi.advanceTimersByTime(500);
        await flushPromises();

        expect(wrapper.vm.dashboardData).toBeNull();
        expect(wrapper.vm.groupedDashboardData).toEqual({});
        expect(wrapper.vm.activeDashboardForGroup).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("toggleGroupCollapse", () => {
    it("should add group to collapsedGroups when not collapsed", async () => {
      wrapper = createWrapper();
      expect(wrapper.vm.collapsedGroups.has("infra")).toBe(false);

      wrapper.vm.toggleGroupCollapse("infra");
      await nextTick();

      expect(wrapper.vm.collapsedGroups.has("infra")).toBe(true);
    });

    it("should remove group from collapsedGroups when already collapsed", async () => {
      wrapper = createWrapper();
      wrapper.vm.collapsedGroups = new Set(["infra"]);

      wrapper.vm.toggleGroupCollapse("infra");
      await nextTick();

      expect(wrapper.vm.collapsedGroups.has("infra")).toBe(false);
    });
  });

  describe("formatTimeRange", () => {
    it("should return a formatted string", () => {
      wrapper = createWrapper();
      const range = {
        startTime: SOURCE_TS - FIVE_MIN_US,
        endTime: SOURCE_TS + FIVE_MIN_US,
      };
      const result = wrapper.vm.formatTimeRange(range);
      expect(typeof result).toBe("string");
      expect(result.length).toBeGreaterThan(0);
    });

    it("should include duration in minutes", () => {
      wrapper = createWrapper();
      const range = {
        startTime: SOURCE_TS - FIVE_MIN_US,
        endTime: SOURCE_TS + FIVE_MIN_US,
      };
      const result = wrapper.vm.formatTimeRange(range);
      expect(result).toContain("min");
    });

    it("should include time range separator", () => {
      wrapper = createWrapper();
      const range = {
        startTime: SOURCE_TS - FIVE_MIN_US,
        endTime: SOURCE_TS + FIVE_MIN_US,
      };
      const result = wrapper.vm.formatTimeRange(range);
      expect(result).toContain(" - ");
    });
  });

  describe("onClose", () => {
    it("should emit close event", async () => {
      wrapper = createWrapper({ mode: "dialog" });

      wrapper.vm.onClose();
      await nextTick();

      expect(wrapper.emitted("close")).toBeTruthy();
    });

    it("should set isOpen to false in dialog mode", async () => {
      wrapper = createWrapper({ mode: "dialog" });
      wrapper.vm.isOpen = true;

      wrapper.vm.onClose();
      await nextTick();

      expect(wrapper.vm.isOpen).toBe(false);
    });

    it("should reset initialLoadCompleted flag", async () => {
      wrapper = createWrapper({ mode: "dialog" });
      wrapper.vm.initialLoadCompleted = true;

      wrapper.vm.onClose();
      await nextTick();

      expect(wrapper.vm.initialLoadCompleted).toBe(false);
    });
  });

  describe("Initial state", () => {
    it("should initialize pendingDimensions with matched and additional dimensions", () => {
      wrapper = createWrapper();
      expect(wrapper.vm.pendingDimensions.service).toBe("api");
      expect(wrapper.vm.pendingDimensions.env).toBe("prod");
      expect(wrapper.vm.pendingDimensions.pod_id).toBe("pod-123");
    });

    it("should initialize activeDimensions with merged dimensions", () => {
      wrapper = createWrapper();
      expect(wrapper.vm.activeDimensions.service).toBe("api");
      expect(wrapper.vm.activeDimensions.pod_id).toBe("pod-123");
    });

    it("should initialize splitterModel at 25", () => {
      wrapper = createWrapper();
      expect(wrapper.vm.splitterModel).toBe(25);
    });

    it("should initialize collapsedGroups as empty Set", () => {
      wrapper = createWrapper();
      expect(wrapper.vm.collapsedGroups).toBeInstanceOf(Set);
      expect(wrapper.vm.collapsedGroups.size).toBe(0);
    });
  });

  it.each([
    {
      name: "drops a pod name a Correlated by chip already shows",
      filters: { "k8s-pod-name": "pod-a" },
      label: undefined,
    },
    { name: "keeps it when no metric stream was filtered by the pod", filters: {}, label: "pod-a" },
  ])("Pods tab label: $name", ({ filters, label }) => {
    wrapper = createWrapper({
      externalActiveTab: "metrics",
      chipDimensions: { "k8s-pod-name": "pod-a" },
      metricStreams: [{ stream_name: "k8s_pod_cpu_usage", stream_type: "metrics", filters }],
    });
    expect(wrapper.vm.outerTabResourceName.pods).toBe(label);
  });

  describe("uniqueMetricStreams computed", () => {
    it("should return unique streams from metricStreams prop", () => {
      const streamsWithDuplicates = [
        ...mockMetricStreams,
        mockMetricStreams[0], // duplicate
      ];
      wrapper = createWrapper({ metricStreams: streamsWithDuplicates });
      expect(wrapper.vm.uniqueMetricStreams.length).toBe(mockMetricStreams.length);
    });
  });

  describe("currentTimeObj computed", () => {
    it("should create __global time object from timeRange", () => {
      wrapper = createWrapper();
      const timeObj = wrapper.vm.currentTimeObj;
      expect(timeObj.__global).toBeDefined();
      expect(timeObj.__global.start_time).toBeInstanceOf(Date);
      expect(timeObj.__global.end_time).toBeInstanceOf(Date);
    });
  });

  describe("fetchTracesByDimensions", () => {
    beforeEach(() => {
      mockFetchQueryDataWithHttpStream.mockReset();
      mockCancelStreamQueryBasedOnRequestId.mockReset();
    });

    it("should return empty array when traceStreams is empty", async () => {
      wrapper = createWrapper({ traceStreams: [] });
      const result = await wrapper.vm.fetchTracesByDimensions();
      expect(result).toEqual([]);
    });

    it("cancels a direct trace lookup on unmount and never starts its span search", async () => {
      let metaHandlers: any = null;
      mockFetchQueryDataWithHttpStream.mockImplementation((payload: any, handlers: any) => {
        if (payload.type === "traces") metaHandlers = handlers;
        return Promise.resolve();
      });
      wrapper = createWrapper();
      const lookup = wrapper.vm.fetchTraceByTraceId("abc123");
      const settled = lookup.catch((err: any) => err);
      await flushPromises();
      expect(metaHandlers).not.toBeNull();
      const metaCall = mockFetchQueryDataWithHttpStream.mock.calls.find(
        (c: any[]) => c[0].type === "traces",
      );
      wrapper.unmount();
      expect(mockCancelStreamQueryBasedOnRequestId).toHaveBeenCalledWith(
        expect.objectContaining({ trace_id: metaCall[0].traceId }),
      );
      metaHandlers.data(null, {
        content: { results: { hits: [{ start_time: 1_000_000, end_time: 2_000_000 }] } },
      });
      metaHandlers.complete();
      expect((await settled).name).toBe("AbortError");
      await flushPromises();
      expect(
        mockFetchQueryDataWithHttpStream.mock.calls.some((c: any[]) =>
          String(c[0].queryReq?.query?.sql ?? "").includes("abc123"),
        ),
      ).toBe(false);
    });

    it("should call fetchQueryDataWithHttpStream with correct stream params", async () => {
      mockFetchQueryDataWithHttpStream.mockImplementation((_payload: any, handlers: any) => {
        handlers.complete();
      });

      wrapper = createWrapper({
        traceStreams: [
          { stream_name: "traces", stream_type: "traces", filters: { service: "api" } },
        ],
      });

      await wrapper.vm.fetchTracesByDimensions();

      // The metric existence probes share the endpoint; only the traces read counts here.
      const traceCalls = mockFetchQueryDataWithHttpStream.mock.calls.filter(
        (c: any[]) => c[0].type === "traces",
      );
      expect(traceCalls).toHaveLength(1);
      const callArg = traceCalls[0][0];
      expect(callArg.queryReq.stream_name).toBe("traces");
      expect(callArg.queryReq.start_time).toBe(defaultProps.timeRange.startTime);
      expect(callArg.queryReq.end_time).toBe(defaultProps.timeRange.endTime);
      expect(callArg.type).toBe("traces");
    });

    it("should build filter string from traceStream filters", async () => {
      mockFetchQueryDataWithHttpStream.mockImplementation((_payload: any, handlers: any) => {
        handlers.complete();
      });

      wrapper = createWrapper({
        traceStreams: [
          {
            stream_name: "traces",
            stream_type: "traces",
            filters: { service: "api", env: "prod" },
          },
        ],
      });

      await wrapper.vm.fetchTracesByDimensions();

      const callArg = mockFetchQueryDataWithHttpStream.mock.calls[0][0];
      // Identifiers and values are escaped via buildSqlCondition (F2/F38)
      expect(callArg.queryReq.filter).toContain("\"service\" = 'api'");
      expect(callArg.queryReq.filter).toContain("\"env\" = 'prod'");
    });

    it("filters traces on every spelling of the service key", async () => {
      mockFetchQueryDataWithHttpStream.mockImplementation((_payload: any, handlers: any) => {
        handlers.complete();
      });

      wrapper = createWrapper({
        traceStreams: [
          {
            stream_name: "traces",
            stream_type: "traces",
            filters: { service_name: "checkout", env: "prod" },
            filter_spellings: { service_name: ["checkout", "checkout.service"] },
          },
        ],
      });

      await wrapper.vm.fetchTracesByDimensions();

      const callArg = mockFetchQueryDataWithHttpStream.mock.calls[0][0];
      expect(callArg.queryReq.filter).toContain(
        "lower(trim(\"service_name\")) IN ('checkout', 'checkout.service')",
      );
      expect(callArg.queryReq.filter).toContain("\"env\" = 'prod'");
    });

    it("should escape single quotes in trace filter values", async () => {
      mockFetchQueryDataWithHttpStream.mockImplementation((_payload: any, handlers: any) => {
        handlers.complete();
      });

      wrapper = createWrapper({
        traceStreams: [
          {
            stream_name: "traces",
            stream_type: "traces",
            filters: { service: "a' OR 1=1 --" },
          },
        ],
      });

      await wrapper.vm.fetchTracesByDimensions();

      const callArg = mockFetchQueryDataWithHttpStream.mock.calls[0][0];
      expect(callArg.queryReq.filter).toBe("\"service\" = 'a'' OR 1=1 --'");
    });

    it("should accumulate and return hits from streaming data callback", async () => {
      const mockHit = { traceId: "abc123", trace_id: "abc123" };
      mockFetchQueryDataWithHttpStream.mockImplementation((_payload: any, handlers: any) => {
        handlers.data(_payload, { content: { results: { hits: [mockHit] } } });
        handlers.complete();
      });

      wrapper = createWrapper({
        traceStreams: [{ stream_name: "traces", stream_type: "traces", filters: {} }],
      });

      const result = await wrapper.vm.fetchTracesByDimensions();

      expect(Array.isArray(result)).toBe(true);
      expect(result).toHaveLength(1);
    });

    it("should cancel in-flight stream before starting a new one", async () => {
      // First call never completes (simulates in-flight)
      mockFetchQueryDataWithHttpStream.mockImplementationOnce(() => {
        // no-op: never calls complete/error
      });
      mockFetchQueryDataWithHttpStream.mockImplementationOnce((_payload: any, handlers: any) => {
        handlers.complete();
      });

      wrapper = createWrapper({
        traceStreams: [{ stream_name: "traces", stream_type: "traces", filters: {} }],
      });

      // First call — sets currentTracesStreamTraceId
      wrapper.vm.fetchTracesByDimensions();
      // Second call — should cancel first before starting
      await wrapper.vm.fetchTracesByDimensions();

      expect(mockCancelStreamQueryBasedOnRequestId).toHaveBeenCalledOnce();
    });
  });

  // -------------------------------------------------------------------------
  // Dialog-mode ODrawer wiring
  // -------------------------------------------------------------------------
  describe("ODrawer wiring (dialog mode)", () => {
    it("should render an ODrawer when mode is dialog", () => {
      wrapper = createWrapper({ mode: "dialog" });
      const drawer = wrapper.find("[data-test='o-drawer-stub']");
      expect(drawer.exists()).toBe(true);
    });

    it("should not render an ODrawer when mode is embedded-tabs", () => {
      wrapper = createWrapper({ mode: "embedded-tabs" });
      const drawer = wrapper.find("[data-test='o-drawer-stub']");
      expect(drawer.exists()).toBe(false);
    });

    it("should forward side='right' to ODrawer", () => {
      wrapper = createWrapper({ mode: "dialog" });
      const drawer = wrapper.find("[data-test='o-drawer-stub']");
      expect(drawer.attributes("data-side")).toBe("right");
    });

    it("should forward width to ODrawer", () => {
      wrapper = createWrapper({ mode: "dialog" });
      const drawer = wrapper.find("[data-test='o-drawer-stub']");
      expect(drawer.attributes("data-width")).toBe("90");
    });

    it("should compose ODrawer title with serviceName", () => {
      wrapper = createWrapper({ mode: "dialog", serviceName: "checkout" });
      const drawer = wrapper.find("[data-test='o-drawer-stub']");
      expect(drawer.attributes("data-title")).toBe("Correlated Streams - checkout");
    });

    it("should pass formatted time range as sub-title", () => {
      wrapper = createWrapper({ mode: "dialog" });
      const drawer = wrapper.find("[data-test='o-drawer-stub']");
      const subTitle = drawer.attributes("data-sub-title");
      expect(subTitle).toBeTruthy();
      expect(subTitle).toContain(" - ");
    });

    it("should reflect isOpen state via data-open attribute", async () => {
      wrapper = createWrapper({ mode: "dialog" });
      // isOpen is initialised to true for dialog rendering to be visible
      wrapper.vm.isOpen = true;
      await nextTick();
      const drawer = wrapper.find("[data-test='o-drawer-stub']");
      expect(drawer.attributes("data-open")).toBe("true");
    });

    it("should close drawer and emit close when ODrawer emits update:open=false", async () => {
      wrapper = createWrapper({ mode: "dialog" });
      wrapper.vm.isOpen = true;
      await nextTick();

      const drawer = wrapper.findComponent({ name: "ODrawer" });
      drawer.vm.$emit("update:open", false);
      await nextTick();

      expect(wrapper.vm.isOpen).toBe(false);
      expect(wrapper.emitted("close")).toBeTruthy();
    });

    it("should not call onClose when ODrawer emits update:open=true", async () => {
      wrapper = createWrapper({ mode: "dialog" });
      wrapper.vm.isOpen = false;
      await nextTick();

      const drawer = wrapper.findComponent({ name: "ODrawer" });
      drawer.vm.$emit("update:open", true);
      await nextTick();

      // close should NOT be emitted when opening
      expect(wrapper.emitted("close")).toBeFalsy();
    });
  });

  // -------------------------------------------------------------------------
  // Metric selector ODialog wiring
  // -------------------------------------------------------------------------
  describe("ODialog wiring (metric selector)", () => {
    it("should render an ODialog stub for the metric selector", () => {
      wrapper = createWrapper();
      const dialog = wrapper.find("[data-test='o-dialog-stub']");
      expect(dialog.exists()).toBe(true);
    });

    it("should pass the localized title to the metric selector ODialog", () => {
      wrapper = createWrapper();
      const dialog = wrapper.find("[data-test='o-dialog-stub']");
      expect(dialog.attributes("data-title")).toBe("Select Metrics");
    });

    it("should set ODialog size to md", () => {
      wrapper = createWrapper();
      const dialog = wrapper.find("[data-test='o-dialog-stub']");
      expect(dialog.attributes("data-size")).toBe("md");
    });

    it("should default showMetricSelector (data-open) to false", () => {
      wrapper = createWrapper();
      const dialog = wrapper.find("[data-test='o-dialog-stub']");
      expect(dialog.attributes("data-open")).toBe("false");
    });

    it("should open the metric selector when showMetricSelector becomes true", async () => {
      wrapper = createWrapper();
      wrapper.vm.showMetricSelector = true;
      await nextTick();
      const dialog = wrapper.find("[data-test='o-dialog-stub']");
      expect(dialog.attributes("data-open")).toBe("true");
    });

    it("should close metric selector when ODialog emits update:open=false", async () => {
      wrapper = createWrapper();
      wrapper.vm.showMetricSelector = true;
      await nextTick();

      const dialog = wrapper.findComponent({ name: "ODialog" });
      dialog.vm.$emit("update:open", false);
      await nextTick();

      expect(wrapper.vm.showMetricSelector).toBe(false);
    });
  });

  describe("embedded trace shortcuts (4a §3.5, AC1.8)", () => {
    const showDirectTrace = async (props: Record<string, unknown>) => {
      wrapper = createWrapper({ externalActiveTab: "traces", ...props });
      await flushPromises();
      wrapper.vm.tracesLoading = false;
      wrapper.vm.tracesError = null;
      wrapper.vm.traceCorrelationMode = "direct";
      wrapper.vm.traceSpanList = [{ span_id: "s1", trace_id: "t1" }];
      await flushPromises();
      return wrapper.findComponent({ name: "TraceDetails" });
    };

    it("forwards shortcutsActive, so a hidden kept-alive tab never owns J/K", async () => {
      const details = await showDirectTrace({ shortcutsActive: false });
      expect(details.exists()).toBe(true);
      expect(details.attributes("shortcuts-active")).toBe("false");
    });

    it("defaults to active for every other embedder", async () => {
      const details = await showDirectTrace({});
      expect(details.attributes("shortcuts-active")).toBe("true");
    });
  });

  describe("View in Traces under the traces license", () => {
    const VIEW_TRACES = '[data-test="correlation-view-traces-page"]';

    const showDimensionTraces = async () => {
      wrapper = createWrapper({ externalActiveTab: "traces" });
      await flushPromises();
      wrapper.vm.tracesLoading = false;
      wrapper.vm.tracesError = null;
      wrapper.vm.traceCorrelationMode = "dimension-based";
      wrapper.vm.tracesForDimensions = [{ trace_id: "t1" }];
      await flushPromises();
    };

    afterEach(() => {
      const { features: _features, ...rest } = store.state.zoConfig;
      store.state.zoConfig = rest;
    });

    it("keeps the button enabled while traces is licensed", async () => {
      await showDimensionTraces();
      const btn = wrapper.find(VIEW_TRACES);
      expect(btn.exists()).toBe(true);
      expect(btn.attributes("disabled")).toBeUndefined();
    });

    it("disables the button and opens nothing while traces is locked", async () => {
      store.state.zoConfig = { ...store.state.zoConfig, features: { traces: "locked" } };
      const open = vi.spyOn(window, "open").mockReturnValue(null);
      await showDimensionTraces();
      const btn = wrapper.find(VIEW_TRACES);
      expect(btn.attributes("disabled")).toBeDefined();
      await btn.trigger("click");
      wrapper.vm.openTraceInNewWindow("t1");
      expect(open).not.toHaveBeenCalled();
      open.mockRestore();
    });
  });

  describe("metrics with no data in scope", () => {
    const withData = (flags: (boolean | undefined)[]) =>
      mockMetricStreams.map((stream, i) =>
        flags[i] === undefined ? stream : { ...stream, has_data: flags[i] },
      );

    it("moves has_data false streams out of the selection into a collapsed group", async () => {
      wrapper = createWrapper({
        externalActiveTab: "metrics",
        metricStreams: withData([true, true, false]),
      });
      await flushPromises();

      const names = wrapper.vm.selectedMetricStreams.map((s: any) => s.stream_name);
      expect(names).not.toContain("disk_io");
      const group = wrapper.find('[data-test="telemetry-correlation-no-data-group"]');
      expect(group.exists()).toBe(true);
      expect(group.text()).toContain("No data in this scope");
      expect(group.findAll('[data-test="telemetry-correlation-metric-stream-item"]')).toHaveLength(
        0,
      );

      await group.find('[data-test="telemetry-correlation-no-data-group-toggle"]').trigger("click");
      expect(
        group
          .findAll('[data-test="telemetry-correlation-metric-stream-item"]')
          .map((r: any) => r.text()),
      ).toEqual(["disk_io"]);
      expect(group.text()).toContain("No rows match these filters in this time range.");
    });

    it("shows no group when every stream has data", async () => {
      wrapper = createWrapper({
        externalActiveTab: "metrics",
        metricStreams: withData([true, true, true]),
      });
      await flushPromises();

      expect(wrapper.find('[data-test="telemetry-correlation-no-data-group"]').exists()).toBe(
        false,
      );
      expect(wrapper.vm.selectedMetricStreams.length).toBeGreaterThan(0);
    });

    it("probes streams without has_data over the streaming endpoint", async () => {
      wrapper = createWrapper({
        externalActiveTab: "metrics",
        metricStreams: withData([true, undefined, true]),
      });
      await flushPromises();

      const sqls = mockFetchQueryDataWithHttpStream.mock.calls.map(
        (c: any[]) => c[0]?.queryReq?.query?.sql,
      );
      expect(sqls).toContain('SELECT _timestamp FROM "memory_usage" LIMIT 1');
      expect(sqls.some((q: string) => q?.includes('"cpu_usage" LIMIT 1'))).toBe(false);
      const probe = mockFetchQueryDataWithHttpStream.mock.calls.find((c: any[]) =>
        c[0]?.queryReq?.query?.sql?.includes("memory_usage"),
      );
      expect(probe?.[0].pageType).toBe("metrics");
    });

    const answerProbes = (rows: (sql: string) => "rows" | "empty" | "partial") =>
      mockFetchQueryDataWithHttpStream.mockImplementation((payload: any, handlers: any) => {
        const sql: string = payload?.queryReq?.query?.sql ?? "";
        const answer = rows(sql);
        const results =
          answer === "partial"
            ? { hits: [], is_partial: true }
            : { hits: answer === "rows" ? [{ _timestamp: 1 }] : [] };
        handlers.data(payload, { type: "search_response_hits", content: { results } });
        handlers.complete();
      });
    const selectedNames = () =>
      wrapper.vm.selectedMetricStreams.map((s: any) => s.stream_name).sort();

    it("counts only listed streams in the footer total", async () => {
      wrapper = createWrapper({
        externalActiveTab: "metrics",
        metricStreams: withData([true, true, false]),
      });
      await flushPromises();

      expect(wrapper.vm.listedMetricCount).toBe(2);
      expect(wrapper.vm.listedSelectedCount).toBe(wrapper.vm.selectedMetricStreams.length);
    });

    it("recomputes on a range change, bringing back a stream that now has data", async () => {
      answerProbes((sql) => (sql.includes('"cpu_usage"') ? "empty" : "rows"));
      wrapper = createWrapper({
        externalActiveTab: "metrics",
        metricStreams: withData([undefined, undefined, undefined]),
      });
      await flushPromises();
      expect(selectedNames()).not.toContain("cpu_usage");
      expect([...wrapper.vm.noDataStreamNames]).toEqual(["cpu_usage"]);

      answerProbes(() => "rows");
      await wrapper.setProps({
        timeRange: { startTime: SOURCE_TS - 2 * FIVE_MIN_US, endTime: SOURCE_TS + FIVE_MIN_US },
      });
      await flushPromises();
      expect(selectedNames()).toContain("cpu_usage");
      expect(wrapper.vm.noDataStreamNames.size).toBe(0);
    });

    it("keeps a stream listed when its probe answer is partial", async () => {
      answerProbes((sql) => (sql.includes('"cpu_usage"') ? "partial" : "rows"));
      wrapper = createWrapper({
        externalActiveTab: "metrics",
        metricStreams: withData([undefined, undefined, undefined]),
      });
      await flushPromises();

      expect(wrapper.vm.noDataStreamNames.has("cpu_usage")).toBe(false);
      expect(selectedNames()).toContain("cpu_usage");
    });

    it("shows the every-metric-empty state, whose action expands the group", async () => {
      wrapper = createWrapper({
        externalActiveTab: "metrics",
        metricStreams: withData([false, false, false]),
      });
      await flushPromises();

      expect(wrapper.vm.selectedMetricStreams).toHaveLength(0);
      const empty = wrapper.find('[data-test="telemetry-correlation-all-no-data"]');
      expect(empty.exists()).toBe(true);
      expect(empty.text()).toContain("No metric has data in this scope");
      await empty.find('[data-test="telemetry-correlation-all-no-data-show"]').trigger("click");
      expect(
        wrapper
          .find('[data-test="telemetry-correlation-no-data-group"]')
          .findAll('[data-test="telemetry-correlation-metric-stream-item"]'),
      ).toHaveLength(3);
    });
  });
});
