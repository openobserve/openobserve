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

import { describe, it, expect, vi, beforeEach, afterEach, onTestFinished } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { createI18n } from "vue-i18n";
import TelemetryCorrelationDashboard from "./TelemetryCorrelationDashboard.vue";
import CorrelationEventHeader from "./CorrelationEventHeader.vue";
import store from "@/test/unit/helpers/store";
import {
  metricWhereConditions,
  useMetricsCorrelationDashboard,
} from "@/composables/useMetricsCorrelationDashboard";
import { nextTick } from "vue";
import { groupMetricsByCategory } from "@/utils/metrics/metricGrouping";

const mockFetchQueryDataWithHttpStream = vi.fn();
const mockCancelStreamQueryBasedOnRequestId = vi.fn();

vi.mock("@/composables/useStreamingSearch", () => ({
  default: () => ({
    fetchQueryDataWithHttpStream: mockFetchQueryDataWithHttpStream,
    cancelStreamQueryBasedOnRequestId: mockCancelStreamQueryBasedOnRequestId,
  }),
}));

const mockResolveTraceLocationsBulk = vi.fn();
const mockCancelTraceLocator = vi.fn();
const mockGetStreams = vi.fn();

vi.mock("@/composables/rum/useCorrelatedTracesStream", () => ({
  default: () => ({
    resolveTraceLocationsBulk: mockResolveTraceLocationsBulk,
    cancel: mockCancelTraceLocator,
  }),
}));

vi.mock("@/composables/useStreams", () => ({
  default: () => ({ getStreams: mockGetStreams }),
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
    generateDashboard: vi.fn(() => ({
      title: "Test Dashboard",
      panels: [],
      tabs: [{ panels: [{ id: "panel" }] }],
    })),
    generateLogsDashboard: vi.fn(() => ({ title: "Logs Dashboard", panels: [] })),
  })),
}));

vi.mock("@/composables/useServiceCorrelation", async () => {
  const { ref } = await import("vue");
  return {
    useServiceCorrelation: vi.fn(() => ({
      semanticGroups: ref([]),
      loadSemanticGroups: vi.fn(),
    })),
  };
});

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

vi.mock("./CorrelationAlertChart.vue", () => ({
  default: {
    name: "CorrelationAlertChart",
    emits: ["empty"],
    template: "<div data-test='alert-chart'></div>",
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
  "correlation.alertQueryFailed": "Couldn't load {stream}",
  "correlation.alertQueryFailedMore": "Couldn't load {stream} and {count} more",
  "correlation.alertQueryFailedIn": "The query of {alerts} in the {group} tab failed: {error}",
  "metrics.groups.memory": "Memory",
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
  "correlation.streamsSelectedCount": "{selected} of {total} selected",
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
    servedTimeRange: { startTime: SOURCE_TS - FIVE_MIN_US, endTime: SOURCE_TS + FIVE_MIN_US },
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

  it("narrows an incident's charts to every matched dimension", async () => {
    wrapper = createWrapper({ externalActiveTab: "metrics" });
    await flushPromises();
    const { generateDashboard } = vi.mocked(useMetricsCorrelationDashboard).mock.results[0].value;
    expect(generateDashboard.mock.lastCall[1].userEdits).toMatchObject(
      defaultProps.matchedDimensions,
    );
  });

  it("hands charts the values the user changed, never the record's own", async () => {
    wrapper = createWrapper({
      ownFiltersOnly: true,
      externalActiveTab: "metrics",
      matchedSetId: "k8s",
      chipDimensions: { "k8s-pod-name": "pod-a", "k8s-node-name": "node-a" },
      metricStreams: ["k8s_pod_cpu", "k8s_node_cpu"].map((stream_name) => ({
        stream_name,
        stream_type: "metrics",
        filters: {},
      })),
    });
    await flushPromises();
    const chartEdits = () =>
      vi.mocked(useMetricsCorrelationDashboard).mock.results[0].value.generateDashboard.mock
        .lastCall[1].userEdits;
    expect(chartEdits()).toEqual({});

    wrapper.vm.handleDimensionUpdate({ key: "env", value: "dev" });
    wrapper.vm.pickOuterTab("nodes");
    await flushPromises();
    expect(chartEdits()).toEqual({ env: "dev", "k8s-node-name": "node-a" });
    expect(wrapper.vm.outerTabResourceName).toEqual({ pods: undefined, nodes: "node-a" });

    wrapper.vm.pickOuterTab("pods");
    await flushPromises();
    expect(chartEdits()).toEqual({ env: "dev" });
    expect(wrapper.vm.outerTabResourceName).toEqual({ pods: undefined, nodes: undefined });
  });

  it.each([
    {
      tab: "pods",
      listed: [
        "container_cpu_usage_seconds_total",
        "envoy_cluster_upstream_rq_total",
        "k8s_pod_cpu_time",
        "k8s_volume_available",
      ],
      footer: "1 of 4 selected",
    },
    { tab: "nodes", listed: ["k8s_node_cpu_time"], footer: "1 of 1 selected" },
  ])(
    "lists every non-node stream on Pods, ticks only pod streams, and counts the $tab tab alone",
    async ({ tab, listed, footer }) => {
      wrapper = createWrapper({
        externalActiveTab: "metrics",
        matchedSetId: "k8s",
        metricStreams: [
          "k8s_pod_cpu_time",
          "container_cpu_usage_seconds_total",
          "k8s_volume_available",
          "envoy_cluster_upstream_rq_total",
          "k8s_node_cpu_time",
        ].map((stream_name) => ({ stream_name, stream_type: "metrics", filters: {} })),
      });
      await flushPromises();
      const selected = () => wrapper.vm.selectedMetricStreams.map((s: any) => s.stream_name);
      expect(selected()).toEqual(["k8s_pod_cpu_time"]);

      wrapper.vm.pickOuterTab(tab);
      await flushPromises();
      const scoped = wrapper.vm.applyScopeFilter(wrapper.vm.uniqueMetricStreams);
      expect(scoped.map((s: any) => s.stream_name)).toEqual(listed);

      wrapper.vm.selectedMetricStreams = wrapper.vm.uniqueMetricStreams.filter((s: any) =>
        ["k8s_pod_cpu_time", "k8s_node_cpu_time"].includes(s.stream_name),
      );
      await nextTick();
      expect(wrapper.text()).toMatch(new RegExp(`(^|\\D)${footer}`));
    },
  );

  it.each([
    { alert: "k8s_node_cpu_time", tab: "nodes" },
    { alert: "k8s_pod_cpu_time", tab: "pods" },
    { alert: undefined, tab: "pods" },
  ])("opens on the $tab tab when the alert watches $alert", async ({ alert, tab }) => {
    const alertRef = { id: "a1", name: "CPU high", query_type: "promql" };
    wrapper = createWrapper({
      externalActiveTab: "metrics",
      matchedSetId: "k8s",
      metricStreams: ["k8s_pod_cpu_time", "k8s_node_cpu_time"].map((stream_name) => ({
        stream_name,
        stream_type: "metrics",
        filters: {},
        ...(stream_name === alert ? { alerts: [alertRef] } : {}),
      })),
    });
    await flushPromises();
    expect(wrapper.vm.activeOuterTab).toBe(tab);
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
      const result = await wrapper.vm.fetchTracesByDimensions(new AbortController().signal);
      expect(result).toEqual([]);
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

      await wrapper.vm.fetchTracesByDimensions(new AbortController().signal);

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

      await wrapper.vm.fetchTracesByDimensions(new AbortController().signal);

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

      await wrapper.vm.fetchTracesByDimensions(new AbortController().signal);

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

      await wrapper.vm.fetchTracesByDimensions(new AbortController().signal);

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

      const result = await wrapper.vm.fetchTracesByDimensions(new AbortController().signal);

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
      wrapper.vm.fetchTracesByDimensions(new AbortController().signal);
      // Second call — should cancel first before starting
      await wrapper.vm.fetchTracesByDimensions(new AbortController().signal);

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

  describe("loadCorrelatedTraces by the record's trace id", () => {
    const TRACE_ID = "01a250bd061b79628139f3e77b253d38";
    const WITH_ID = { body: `query done [trace_id ${TRACE_ID}]` };
    const UUID_ID = "550e8400-e29b-41d4-a716-446655440000";
    const SPAN = { span_id: "s1", trace_id: TRACE_ID, start_time: 1e18 };
    // A time-sorted latest_stream stops at the newest partition holding the trace (LATER);
    // a duration-sorted one summarises the whole window (WHOLE) for a trace in two partitions.
    const LATER = { trace_id: "any", start_time: 1e18, end_time: 1e18 + 1e9 };
    const WHOLE = { trace_id: "any", start_time: 1e18 - 6e10, end_time: 1e18 + 1e9 };

    // `holds` lists the streams whose latest_stream and span reads find the trace.
    const serveStreams = (
      holds: string[],
      {
        spansFail = false,
        boundsPartial = false,
        boundsCut = false,
        twoPartitions = false,
        spansPartial = undefined as "empty" | "with rows" | undefined,
      } = {},
    ) =>
      mockFetchQueryDataWithHttpStream.mockImplementation((payload: any, handlers: any) => {
        const req = payload.queryReq;
        const partial = {
          type: "search_response_metadata",
          content: { results: { hits: [], is_partial: true } },
        };
        if (payload.type === "traces" && req.filter?.startsWith("trace_id=")) {
          if (boundsPartial) handlers.data(payload, partial);
          if (holds.includes(req.stream_name)) {
            const hit = twoPartitions && req.sort_by === "duration" ? WHOLE : LATER;
            handlers.data(payload, { content: { results: { hits: [hit] } } });
          }
          if (boundsCut) return handlers.complete(payload, { type: "end", partial: true });
        } else if (payload.type === "search" && payload.pageType === "traces") {
          if (spansFail) return handlers.error(payload, new Error("span read failed"));
          if (spansPartial) handlers.data(payload, partial);
          const stream = /FROM "([^"]+)"/.exec(req.query.sql)?.[1] ?? "";
          if (holds.includes(stream) && spansPartial !== "empty") {
            handlers.data(payload, {
              type: "search_response_hits",
              content: { results: { hits: [SPAN] } },
            });
          }
        }
        handlers.complete();
      });

    const locate = (stream: string | null, failed = false) =>
      mockResolveTraceLocationsBulk.mockImplementation(
        async (ids: string[], _s: number, _e: number, outcome: any) => {
          if (outcome) outcome.failed = failed;
          return stream ? { [ids[0]]: { stream } } : {};
        },
      );

    const streamingCalls = (type: string) =>
      mockFetchQueryDataWithHttpStream.mock.calls
        .map((c: any[]) => c[0])
        .filter((p: any) => p.type === type && (type === "traces" || p.pageType === "traces"));

    beforeEach(() => {
      mockFetchQueryDataWithHttpStream.mockReset();
      mockResolveTraceLocationsBulk.mockReset();
      mockGetStreams.mockReset();
      mockGetStreams.mockResolvedValue({ list: [{ name: "default" }, { name: "otel" }] });
    });

    it.each([
      {
        name: "no correlated stream: reads the trace from the stream the locator finds",
        traceStreams: [],
        record: WITH_ID,
        holds: ["otel"],
        located: "otel",
        want: { mode: "direct", stream: "otel", error: false, locator: true },
      },
      {
        name: "the correlated stream holds the id: it is read first, without the locator",
        traceStreams: [{ stream_name: "traces", stream_type: "traces", filters: {} }],
        record: WITH_ID,
        holds: ["traces", "otel"],
        located: "otel",
        want: { mode: "direct", stream: "traces", error: false, locator: false },
      },
      {
        name: "the correlated stream misses: a fresh search finds the trace in another stream",
        traceStreams: [{ stream_name: "traces", stream_type: "traces", filters: {} }],
        record: WITH_ID,
        holds: ["otel"],
        located: "otel",
        want: { mode: "direct", stream: "otel", error: false, locator: true },
      },
      {
        name: "a UUID id is searched in the spelling it was extracted in",
        traceId: UUID_ID,
        traceStreams: [],
        record: { trace_id: UUID_ID },
        holds: ["otel"],
        located: "otel",
        want: { mode: "direct", stream: "otel", error: false, locator: true },
      },
      {
        name: "an id padded with whitespace is trimmed before every search",
        traceStreams: [],
        record: { trace_id: ` ${TRACE_ID}\t` },
        holds: ["otel"],
        located: "otel",
        want: { mode: "direct", stream: "otel", error: false, locator: true },
      },
      {
        name: "found nowhere: falls back to the dimension list and its empty state",
        traceStreams: [{ stream_name: "traces", stream_type: "traces", filters: {} }],
        record: WITH_ID,
        holds: [],
        located: null,
        want: { mode: "dimension-based", stream: null, error: false, locator: true },
      },
      {
        name: "a failed lookup shows the error state, not an empty one",
        traceStreams: [],
        record: WITH_ID,
        holds: [],
        located: null,
        locatorFails: true,
        want: { mode: "direct", stream: null, error: true, locator: true },
      },
      {
        name: "a failed span read shows the error state, not an empty one",
        traceStreams: [],
        record: WITH_ID,
        holds: ["otel"],
        located: "otel",
        spansFail: true,
        want: { mode: "direct", stream: null, error: true, locator: true },
      },
      {
        name: "an incomplete bounds read that found nothing shows the error state, not the dimension list",
        traceStreams: [{ stream_name: "traces", stream_type: "traces", filters: {} }],
        record: WITH_ID,
        holds: [],
        located: null,
        boundsPartial: true,
        want: { mode: "direct", stream: null, error: true, locator: false },
      },
      {
        name: "an incomplete span read that found nothing shows the error state, not the dimension list",
        traceStreams: [],
        record: WITH_ID,
        holds: ["otel"],
        located: "otel",
        spansPartial: "empty" as const,
        want: { mode: "direct", stream: null, error: true, locator: true },
      },
      {
        name: "an incomplete span read that found spans shows them with the partial warning",
        traceStreams: [],
        record: WITH_ID,
        holds: ["otel"],
        located: "otel",
        spansPartial: "with rows" as const,
        want: { mode: "direct", stream: "otel", error: false, locator: true, partial: true },
      },
      {
        name: "incomplete bounds with a hit show the trace with the partial warning",
        traceStreams: [],
        record: WITH_ID,
        holds: ["otel"],
        located: "otel",
        boundsPartial: true,
        want: { mode: "direct", stream: "otel", error: false, locator: true, partial: true },
      },
      {
        name: "a trace in two partitions reads spans over its whole-window bounds",
        traceStreams: [],
        record: WITH_ID,
        holds: ["otel"],
        located: "otel",
        twoPartitions: true,
        want: { mode: "direct", stream: "otel", error: false, locator: true },
      },
      {
        name: "a bounds read cut short that found nothing shows the error state",
        traceStreams: [{ stream_name: "traces", stream_type: "traces", filters: {} }],
        record: WITH_ID,
        holds: [],
        located: null,
        boundsCut: true,
        want: { mode: "direct", stream: null, error: true, locator: false },
      },
      {
        name: "no trace id in the record: dimension list, no lookup",
        traceStreams: [{ stream_name: "traces", stream_type: "traces", filters: {} }],
        record: { body: "no id here" },
        holds: ["otel"],
        located: "otel",
        want: { mode: "dimension-based", stream: null, error: false, locator: false },
      },
    ])("$name", async (row) => {
      const id = row.traceId ?? TRACE_ID;
      serveStreams(row.holds, row);
      locate(row.located, row.locatorFails);
      wrapper = createWrapper({
        externalActiveTab: "traces",
        traceStreams: row.traceStreams,
        availableDimensions: row.record,
      });
      await flushPromises();

      const vm = wrapper.vm;
      expect(vm.tracesLoading).toBe(false);
      expect(vm.traceCorrelationMode).toBe(row.want.mode);
      expect(Boolean(vm.tracesError)).toBe(row.want.error);
      expect(vm.foundTraceStream).toBe(row.want.stream);
      expect(mockResolveTraceLocationsBulk).toHaveBeenCalledTimes(row.want.locator ? 1 : 0);
      if (row.want.locator) {
        // Exact: no cached or guessed stream stands in for a search of this window.
        const [ids, , , , , options] = mockResolveTraceLocationsBulk.mock.calls[0];
        expect([ids, options]).toEqual([[id], { exact: true }]);
      }
      const details = wrapper.findComponent({ name: "TraceDetails" });
      if (row.want.stream) {
        expect(vm.traceSpanList).toEqual([SPAN]);
        expect(details.attributes("stream-name-prop")).toBe(row.want.stream);
        expect(details.attributes("partial-prop")).toBe(String(Boolean(row.want.partial)));
        // Bounds come from latest_stream and spans from _search_stream, never the one-shot APIs.
        const lookup = streamingCalls("traces").find(
          (p: any) => p.queryReq.stream_name === row.want.stream,
        );
        expect(lookup.queryReq).toMatchObject({ filter: `trace_id='${id}'`, size: 1 });
        const spans = streamingCalls("search").map((p: any) => p.queryReq.query);
        expect(spans.map((q: any) => q.sql)).toContain(
          `SELECT * FROM "${row.want.stream}" WHERE trace_id = '${id}' ORDER BY start_time`,
        );
        const bounds = row.twoPartitions ? WHOLE : LATER;
        expect([spans.at(-1).start_time, spans.at(-1).end_time]).toEqual([
          Math.floor(bounds.start_time / 1000) - 10000,
          Math.ceil(bounds.end_time / 1000) + 10000,
        ]);
      } else {
        expect(details.exists()).toBe(false);
      }
      const emptyState = wrapper.find('[data-test="correlation-no-traces-state"]');
      expect(emptyState.exists()).toBe(row.want.mode === "dimension-based");
    });

    it("drops the older load's answer when a newer load starts first", async () => {
      serveStreams(["first", "second"]);
      let answerFirst: (found: Record<string, { stream: string }>) => void = () => {};
      mockResolveTraceLocationsBulk
        .mockImplementationOnce(() => new Promise((resolve) => (answerFirst = resolve)))
        .mockImplementationOnce(async (ids: string[]) => ({ [ids[0]]: { stream: "second" } }));
      wrapper = createWrapper({ traceStreams: [], availableDimensions: WITH_ID });
      await flushPromises();

      const older = wrapper.vm.loadCorrelatedTraces();
      await flushPromises();
      await wrapper.vm.loadCorrelatedTraces();
      answerFirst({ [TRACE_ID]: { stream: "first" } });
      await older;
      await flushPromises();

      expect(wrapper.vm.foundTraceStream).toBe("second");
      expect(wrapper.vm.tracesLoading).toBe(false);
      expect(wrapper.vm.tracesError).toBeNull();
      const readStreams = streamingCalls("traces").map((p: any) => p.queryReq.stream_name);
      expect(readStreams).not.toContain("first");

      // A restart also cancels a dimension search the older load left running.
      const served = mockFetchQueryDataWithHttpStream.getMockImplementation()!;
      mockFetchQueryDataWithHttpStream.mockImplementation((payload: any, handlers: any) =>
        payload.type === "traces" && !payload.queryReq.filter?.startsWith("trace_id=")
          ? undefined
          : served(payload, handlers),
      );
      locate("second");
      await wrapper.setProps({
        traceStreams: [{ stream_name: "traces", stream_type: "traces", filters: {} }],
        availableDimensions: { body: "no id here" },
      });
      void wrapper.vm.loadCorrelatedTraces();
      await flushPromises();
      const dimensionSearch = streamingCalls("traces").at(-1);
      expect(dimensionSearch.queryReq.filter).not.toMatch(/^trace_id=/);
      await wrapper.setProps({ availableDimensions: WITH_ID });
      await flushPromises();
      expect(mockCancelStreamQueryBasedOnRequestId).toHaveBeenCalledWith(
        expect.objectContaining({ trace_id: dimensionSearch.traceId }),
      );
      expect(wrapper.vm.foundTraceStream).toBe("second");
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

    it("asks the server once the metrics tab shows, the streams on screen first and the rest after", async () => {
      const answers = withData([true, false, false]);
      let answerRest = () => {};
      const checkMetricData = vi.fn((_range: unknown, names: string[]) => {
        const answer = answers.map((s) =>
          names.includes(s.stream_name) ? s : { ...s, has_data: undefined },
        );
        if (!names.includes("disk_io")) return Promise.resolve(answer);
        return new Promise((resolve) => (answerRest = () => resolve(answer)));
      });
      wrapper = createWrapper({ externalActiveTab: "traces", checkMetricData });
      await flushPromises();
      expect(checkMetricData).not.toHaveBeenCalled();
      wrapper.vm.selectedMetricStreams = mockMetricStreams.slice(0, 2);

      // A kept-alive host mounts the metrics tab before the user opens it.
      await wrapper.setProps({ externalActiveTab: "metrics", shown: false });
      await flushPromises();
      expect(checkMetricData).not.toHaveBeenCalled();

      await wrapper.setProps({ shown: true });
      await flushPromises();
      expect(checkMetricData.mock.calls).toEqual([
        [defaultProps.timeRange, ["cpu_usage", "memory_usage"], expect.any(AbortSignal)],
        [defaultProps.timeRange, ["disk_io"], expect.any(AbortSignal)],
      ]);
      expect([...wrapper.vm.noDataStreamNames]).toEqual(["memory_usage"]);
      const checking = () => wrapper.find('[data-test="telemetry-correlation-checking-data"]');
      expect(checking().exists()).toBe(true);

      answerRest();
      await flushPromises();
      expect([...wrapper.vm.noDataStreamNames].sort()).toEqual(["disk_io", "memory_usage"]);
      expect(checking().exists()).toBe(false);
      const probes = mockFetchQueryDataWithHttpStream.mock.calls.filter((c: any[]) =>
        c[0]?.queryReq?.query?.sql?.startsWith("SELECT _timestamp"),
      );
      expect(probes).toHaveLength(0);
    });

    it("says it is still checking, not that nothing is selected, while the rest is unanswered", async () => {
      let answerRest = () => {};
      const checkMetricData = vi.fn((_range: unknown, names: string[]) => {
        const answer = withData([false, false, true]);
        if (!names.includes("disk_io")) return Promise.resolve(answer);
        return new Promise((resolve) => (answerRest = () => resolve(answer)));
      });
      wrapper = createWrapper({ externalActiveTab: "traces", checkMetricData });
      await flushPromises();
      wrapper.vm.selectedMetricStreams = mockMetricStreams.slice(0, 2);
      await wrapper.setProps({ externalActiveTab: "metrics" });
      await flushPromises();

      expect(wrapper.vm.selectedMetricStreams).toEqual([]);
      const checking = () => wrapper.find('[data-test="telemetry-correlation-checking-metrics"]');
      expect(checking().exists()).toBe(true);
      expect(wrapper.text()).not.toContain("No metrics");

      answerRest();
      await flushPromises();
      expect(checking().exists()).toBe(false);
    });

    it("never asks for the rest once the tab is gone before the streams on screen are answered", async () => {
      let answerShown = () => {};
      const checkMetricData = vi.fn(
        () => new Promise<any[]>((resolve) => (answerShown = () => resolve(withData([true])))),
      );
      wrapper = createWrapper({ externalActiveTab: "traces", checkMetricData });
      await flushPromises();
      wrapper.vm.selectedMetricStreams = mockMetricStreams.slice(0, 1);
      await wrapper.setProps({ externalActiveTab: "metrics" });
      await flushPromises();
      expect(checkMetricData.mock.calls).toEqual([
        [defaultProps.timeRange, ["cpu_usage"], expect.any(AbortSignal)],
      ]);

      wrapper.unmount();
      wrapper = null;
      answerShown();
      await flushPromises();
      expect(checkMetricData).toHaveBeenCalledTimes(1);
    });

    it.each([
      { action: "the tab hides", act: (w: any) => w.setProps({ shown: false }) },
      {
        // An equal answer asks the same question, so the old check must end before it can be joined.
        action: "an equal answer arrives",
        act: (w: any) => w.setProps({ metricStreams: [...mockMetricStreams] }),
        replaces: true,
      },
      {
        action: "a place is picked",
        act: (w: any) =>
          w
            .findComponent(CorrelationEventHeader)
            .props("placeScope")
            .choose({ "k8s-cluster": "c1" }),
      },
      { action: "the view closes", act: (w: any) => w.unmount() },
    ])(
      "stops the background check it already sent when $action, leaving its streams unknown",
      async ({ action, act, replaces }) => {
        const signals: AbortSignal[] = [];
        const oldEndedWhenAsked: boolean[] = [];
        const checkMetricData = vi.fn((_range: unknown, names: string[], signal: AbortSignal) => {
          if (signals.length >= 2) oldEndedWhenAsked.push(signals[1].aborted);
          signals.push(signal);
          if (!names.includes("disk_io"))
            return Promise.resolve(withData([true, false, undefined]));
          return new Promise<any[]>((_resolve, reject) =>
            signal.addEventListener("abort", () =>
              reject(new DOMException("aborted", "AbortError")),
            ),
          );
        });
        const choose = vi.fn();
        const places = [{ "k8s-cluster": "c1" }, { "k8s-cluster": "c2" }];
        wrapper = createWrapper({
          externalActiveTab: "traces",
          checkMetricData,
          placeScope: { service: "svc", places, chosen: null, key: "", choose },
        });
        await flushPromises();
        wrapper.vm.selectedMetricStreams = mockMetricStreams.slice(0, 2);
        await wrapper.setProps({ externalActiveTab: "metrics" });
        await flushPromises();
        const background = signals[1];
        expect(background.aborted).toBe(false);

        await act(wrapper);
        await flushPromises();
        expect(background.aborted).toBe(true);
        if (action === "the view closes") {
          wrapper = null;
          return;
        }
        if (action === "a place is picked") expect(choose).toHaveBeenCalledWith(places[0]);
        if (replaces) expect(oldEndedWhenAsked).toEqual([true, true]);
        expect([...wrapper.vm.noDataStreamNames]).not.toContain("disk_io");
      },
    );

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

    it("probes only the streams on screen without has_data, over the streaming endpoint", async () => {
      answerProbes(() => "empty");
      wrapper = createWrapper({
        externalActiveTab: "traces",
        metricStreams: withData([true, undefined, undefined]),
      });
      await flushPromises();
      wrapper.vm.selectedMetricStreams = mockMetricStreams.slice(0, 2);
      await wrapper.setProps({ externalActiveTab: "metrics" });
      await flushPromises();

      const probed = mockFetchQueryDataWithHttpStream.mock.calls
        .map((c: any[]) => c[0]?.queryReq?.query?.sql)
        .filter((q: string) => q?.startsWith("SELECT _timestamp"));
      expect(probed).toEqual(['SELECT _timestamp FROM "memory_usage" LIMIT 1']);
      expect([...wrapper.vm.noDataStreamNames]).toEqual(["memory_usage"]);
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

    it("asks again when a picked place finds nothing and the old answer stays", async () => {
      const checkMetricData = vi.fn(async () => withData([true, true, true]));
      const places = [{ "k8s-cluster": "c1" }, { "k8s-cluster": "c2" }];
      const choose = vi.fn(async () => {});
      wrapper = createWrapper({
        externalActiveTab: "metrics",
        checkMetricData,
        placeScope: { service: "svc", places, chosen: null, key: "", choose },
      });
      await flushPromises();
      const asked = checkMetricData.mock.calls.length;

      await wrapper.findComponent(CorrelationEventHeader).props("placeScope").choose(places[0]);
      await flushPromises();
      expect(choose).toHaveBeenCalledWith(places[0]);
      expect(checkMetricData.mock.calls.length).toBeGreaterThan(asked);
    });

    it("counts only listed streams in the footer total", async () => {
      wrapper = createWrapper({
        externalActiveTab: "metrics",
        metricStreams: withData([true, true, false]),
      });
      await flushPromises();

      expect(wrapper.vm.scopedListedNames.size).toBe(2);
      expect(wrapper.vm.scopedSelectedCount).toBe(wrapper.vm.selectedMetricStreams.length);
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

    const alertRef = { id: "a1", name: "CPU high", query_type: "promql", query: "cpu > 90" };
    const alerting = (stream: any) => ({ ...stream, alerts: [alertRef] });

    it.each([
      {
        check: "a probe",
        streams: [mockMetricStreams[0], mockMetricStreams[1], alerting(mockMetricStreams[2])],
        props: {},
        noData: ["cpu_usage"],
      },
      {
        check: "the served answer",
        streams: [
          { ...mockMetricStreams[0], has_data: true },
          { ...mockMetricStreams[1], has_data: false },
          { ...alerting(mockMetricStreams[2]), has_data: false },
        ],
        props: { trustServerDataCheck: true },
        noData: ["memory_usage"],
      },
    ])(
      "ticks the alert stream first and keeps it ticked when $check finds no data",
      async ({ streams, props, noData }) => {
        answerProbes(() => "empty");
        wrapper = createWrapper({ externalActiveTab: "metrics", metricStreams: streams, ...props });
        await flushPromises();

        expect(wrapper.vm.selectedMetricStreams[0].stream_name).toBe("disk_io");
        expect([...wrapper.vm.noDataStreamNames].sort()).toEqual(noData);
        const probed = mockFetchQueryDataWithHttpStream.mock.calls
          .map((c: any[]) => c[0]?.queryReq?.query?.sql ?? "")
          .filter((q: string) => q.startsWith("SELECT _timestamp"));
        expect(probed.filter((q: string) => q.includes("disk_io"))).toEqual([]);
        if (props.trustServerDataCheck) expect(probed).toEqual([]);

        answerProbes(() => "rows");
        await wrapper.setProps({
          timeRange: { startTime: SOURCE_TS - 2 * FIVE_MIN_US, endTime: SOURCE_TS + FIVE_MIN_US },
        });
        await flushPromises();
        expect(wrapper.vm.noDataStreamNames.size).toBe(0);

        await wrapper.setProps({ metricStreams: streams.map((s: any) => ({ ...s })) });
        await flushPromises();
        expect(wrapper.vm.noDataStreamNames.size).toBe(0);
      },
    );

    it("notes a group whose automatic picks all had no data, until the user changes the picks", async () => {
      wrapper = createWrapper({
        externalActiveTab: "metrics",
        metricGroupDefinitions: [{ id: "infra", labelKey: "metrics.groups.compute", icon: "cpu" }],
        metricStreams: [
          { ...alerting(mockMetricStreams[2]), has_data: true },
          { ...mockMetricStreams[0], has_data: false },
          { ...mockMetricStreams[1], has_data: false },
        ],
      });
      await flushPromises();
      const note = () => wrapper.find('[data-test="telemetry-correlation-group-no-data"]');
      expect(wrapper.find('[data-test="telemetry-correlation-all-no-data"]').exists()).toBe(false);
      expect(wrapper.findAll('[data-test="alert-chart"]')).toHaveLength(1);
      expect(note().exists()).toBe(true);

      wrapper.vm.toggleMetricStream(mockMetricStreams[0]);
      wrapper.vm.toggleMetricStream(mockMetricStreams[0]);
      await flushPromises();
      expect(note().exists()).toBe(false);
    });

    it("widens the note's scope by dropping the last chip, and asks again under it", async () => {
      const { useServiceCorrelation } = await import("@/composables/useServiceCorrelation");
      const { ref } = await import("vue");
      vi.mocked(useServiceCorrelation).mockReturnValueOnce({
        semanticGroups: ref([
          { id: "k8s-namespace", display: "K8s Namespace", fields: ["k8s_namespace_name"] },
          { id: "k8s-deployment", display: "K8s Deployment", fields: ["k8s_deployment_name"] },
        ]),
        loadSemanticGroups: vi.fn(),
      } as any);
      const actual = await vi.importActual<any>("@/composables/useMetricsCorrelationDashboard");
      vi.mocked(metricWhereConditions).mockImplementation(actual.metricWhereConditions);
      onTestFinished(() => vi.mocked(metricWhereConditions).mockImplementation(() => ""));
      const schema = {
        metrics_meta: {},
        schema: [{ name: "k8s_namespace_name" }, { name: "k8s_deployment_name" }],
      };
      const cached = store.state.streams.metrics;
      store.state.streams.metrics = { cpu_usage: schema, disk_io: schema };
      onTestFinished(() => void (store.state.streams.metrics = cached));
      answerProbes(() => "rows");
      const filters = { k8s_namespace_name: "shop", k8s_deployment_name: "cart" };
      wrapper = createWrapper({
        externalActiveTab: "metrics",
        matchedDimensions: { "k8s-namespace": "shop", "k8s-deployment": "cart" },
        additionalDimensions: {},
        chipDimensions: filters,
        trustServerDataCheck: true,
        metricGroupDefinitions: [{ id: "infra", labelKey: "metrics.groups.compute", icon: "cpu" }],
        metricStreams: [
          { ...alerting(mockMetricStreams[2]), filters, has_data: true },
          { ...mockMetricStreams[0], filters, has_data: false },
        ],
      });
      await flushPromises();
      const widen = () => wrapper.find('[data-test="telemetry-correlation-group-no-data-widen"]');
      const chips = () => wrapper.vm.activeChips.map((chip: any) => chip.key);
      expect(chips()).toEqual(["k8s_namespace_name", "k8s_deployment_name"]);
      // A pick shown first under another outer tab was never on screen, so no check hid it.
      wrapper.vm.autoHiddenStreams.clear();

      await widen().trigger("click");
      await flushPromises();
      const probed = mockFetchQueryDataWithHttpStream.mock.calls
        .map((c: any[]) => c[0]?.queryReq?.query?.sql ?? "")
        .filter((q: string) => q.startsWith("SELECT _timestamp"));
      expect(chips()).toEqual(["k8s_namespace_name"]);
      expect(probed).toHaveLength(1);
      expect(probed[0]).toContain("cpu_usage");
      expect(probed[0]).not.toContain("cart");
      expect(selectedNames()).toEqual(["cpu_usage", "disk_io"]);
      expect(wrapper.vm.activeAlertCharts[0].stream.filters).toEqual({
        k8s_namespace_name: "shop",
      });
      expect(wrapper.find('[data-test="telemetry-correlation-group-no-data"]').exists()).toBe(
        false,
      );

      wrapper.vm.pendingDimensions["k8s-namespace"] = "checkout";
      wrapper.vm.applyDimensionChanges();
      await flushPromises();
      expect(wrapper.vm.activeAlertCharts[0].stream.filters).toEqual({
        k8s_namespace_name: "checkout",
      });
    });

    it.each([
      { charts: "memory found nothing", cpuError: "", memoryError: "", failed: "" },
      {
        charts: "memory failed",
        cpuError: "",
        memoryError: "unknown label",
        failed: "Couldn't load memory_usage",
      },
      {
        charts: "memory failed, then the user picks None",
        cpuError: "",
        memoryError: "unknown label",
        failed: "Couldn't load memory_usage",
        none: true,
      },
      {
        charts: "both failed",
        cpuError: "timeout",
        memoryError: "unknown label",
        failed: "Couldn't load memory_usage and 1 more",
      },
    ])(
      "calls the whole tab empty only when every alert chart found nothing, else names a hidden failure ($charts)",
      async ({ cpuError, memoryError, failed, none }: any) => {
        const original = vi.mocked(groupMetricsByCategory).getMockImplementation()!;
        onTestFinished(() => {
          vi.mocked(groupMetricsByCategory).mockImplementation(original);
        });
        vi.mocked(groupMetricsByCategory).mockImplementation((streams: any[]) => {
          const cpu = streams.filter((st) => st.stream_name === "cpu_usage");
          const rest = streams.filter((st) => st.stream_name !== "cpu_usage");
          return { byGroup: { compute: cpu, memory: rest }, groups: [] } as any;
        });
        wrapper = createWrapper({
          externalActiveTab: "metrics",
          metricGroupDefinitions: [
            { id: "compute", labelKey: "metrics.groups.compute", icon: "cpu" },
            { id: "memory", labelKey: "metrics.groups.memory", icon: "memory" },
          ],
          metricStreams: [
            { ...alerting(mockMetricStreams[0]), has_data: false },
            { ...alerting(mockMetricStreams[1]), has_data: false },
            { ...mockMetricStreams[2], has_data: false },
          ],
        });
        await flushPromises();
        const whole = () => wrapper.find('[data-test="telemetry-correlation-all-no-data"]');
        const chart = (stream: string) =>
          wrapper
            .findAllComponents({ name: "CorrelationAlertChart" })
            .find((c: any) => c.vm.$attrs.stream?.stream_name === stream);
        const hidden = (stream: string) => !!chart(stream).element.closest(".hidden");
        expect(whole().exists()).toBe(false);
        expect([hidden("cpu_usage"), hidden("memory_usage")]).toEqual([false, true]);

        const failure = () => wrapper.find('[data-test="telemetry-correlation-alert-failed"]');
        chart("cpu_usage").vm.$emit("empty", !cpuError, cpuError);
        await flushPromises();
        expect(whole().exists()).toBe(false);

        chart("memory_usage").vm.$emit("empty", !memoryError, memoryError);
        await flushPromises();
        expect(whole().exists()).toBe(!failed);
        expect(failure().exists()).toBe(!!failed);
        if (!failed) return;
        expect(failure().text()).toContain(failed);
        expect(failure().text()).toContain(
          "The query of CPU high in the Memory tab failed: unknown label",
        );

        expect(chart("memory_usage")).toBeUndefined();
        if (none) {
          for (const s of [...wrapper.vm.selectedMetricStreams]) wrapper.vm.toggleMetricStream(s);
          await flushPromises();
          expect([failure().exists(), whole().exists()]).toEqual([false, false]);
          expect(wrapper.text()).toContain("No metrics");
          return;
        }
        await failure()
          .get('[data-test="telemetry-correlation-alert-failed-retry"]')
          .trigger("click");
        await flushPromises();
        expect(failure().exists()).toBe(false);
        expect(hidden("memory_usage")).toBe(true);
      },
    );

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
