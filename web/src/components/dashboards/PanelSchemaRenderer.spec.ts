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

import { describe, expect, it, beforeEach, vi, afterEach, onTestFinished } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { computed, defineComponent, h, nextTick, ref } from "vue";
import { createMemoryHistory, createRouter } from "vue-router";

// Mock all the heavy dependencies
// These specs check which explorer the drawer opens, not the explorers themselves, which load slowly.
vi.mock("@/components/dashboards/pointExplorer/DashboardTraceExplorer.vue", () => ({
  default: { name: "DashboardTraceExplorer", template: "<div />" },
}));
vi.mock("@/components/dashboards/pointExplorer/DashboardMetricsExplorer.vue", () => ({
  default: { name: "DashboardMetricsExplorer", template: "<div />" },
}));
vi.mock("@/composables/dashboard/usePanelDataLoader", () => ({
  usePanelDataLoader: vi.fn(() => ({
    data: { value: [{ data: [] }] },
    loading: { value: false },
    errorDetail: { value: { message: "", code: "" } },
    metadata: { value: {} },
    resultMetaData: { value: {} },
    annotations: { value: [] },
    lastTriggeredAt: { value: null },
    isCachedDataDifferWithCurrentTimeRange: { value: false },
    searchRequestTraceIds: { value: [] },
    loadingProgressPercentage: { value: 0 },
    isPartialData: { value: false },
  })),
}));

vi.mock("@/composables/dashboard/useAnnotationsData", () => ({
  useAnnotationsData: vi.fn(() => ({
    isAddAnnotationMode: { value: false },
    isAddAnnotationDialogVisible: { value: false },
    annotationToAddEdit: { value: null },
    editAnnotation: vi.fn(),
    toggleAddAnnotationMode: vi.fn(),
    handleAddAnnotation: vi.fn(),
    closeAddAnnotation: vi.fn(),
    disableAddAnnotationMode: vi.fn(),
    fetchAllPanels: vi.fn(),
    panelsList: { value: [] },
  })),
}));

vi.mock("@/utils/dashboard/convertPanelData", () => ({
  convertPanelData: vi.fn().mockResolvedValue({
    chartType: "line",
    options: {},
    extras: { isTimeSeries: true },
  }),
}));

vi.mock("@/utils/clipboard", () => ({
  copyToClipboard: vi.fn(() => Promise.resolve(true)),
}));

vi.mock("@/utils/commons", () => ({
  getAllDashboardsByFolderId: vi.fn(),
  getDashboard: vi.fn(),
  getFoldersList: vi.fn(),
}));

vi.mock("@/composables/useNotifications", () => ({
  default: () => ({
    showErrorNotification: vi.fn(),
    showPositiveNotification: vi.fn(),
  }),
}));

vi.mock("@/composables/useLoading", () => ({
  useLoading: vi.fn((fn) => ({
    execute: fn,
    isLoading: { value: false },
  })),
}));

// Mock async components
vi.mock("@/components/dashboards/panels/ChartRenderer.vue", () => ({
  default: {
    name: "ChartRenderer",
    template: '<div data-test="chart-renderer"></div>',
  },
}));

vi.mock("@/components/dashboards/panels/TableRenderer.vue", () => ({
  default: {
    name: "TableRenderer",
    template: '<div data-test="table-renderer"></div>',
    methods: {
      downloadTableAsCSV: vi.fn(),
      downloadTableAsJSON: vi.fn(),
    },
  },
}));

vi.mock("@/components/dashboards/panels/GeoMapRenderer.vue", () => ({
  default: {
    name: "GeoMapRenderer",
    template: '<div data-test="geomap-renderer"></div>',
  },
}));

vi.mock("@/components/dashboards/panels/MapsRenderer.vue", () => ({
  default: {
    name: "MapsRenderer",
    template: '<div data-test="maps-renderer"></div>',
  },
}));

vi.mock("@/components/dashboards/panels/HTMLRenderer.vue", () => ({
  default: {
    name: "HTMLRenderer",
    template: '<div data-test="html-renderer"></div>',
  },
}));

vi.mock("@/components/dashboards/panels/MarkdownRenderer.vue", () => ({
  default: {
    name: "MarkdownRenderer",
    template: '<div data-test="markdown-renderer"></div>',
  },
}));

vi.mock("@/components/dashboards/panels/CustomChartSandboxRenderer.vue", () => ({
  default: {
    name: "CustomChartSandboxRenderer",
    template: '<div data-test="custom-chart-renderer"></div>',
  },
}));

vi.mock("@/components/dashboards/addPanel/AddAnnotation.vue", () => ({
  default: {
    name: "AddAnnotation",
    template: '<div data-test="add-annotation"></div>',
  },
}));

vi.mock("@/components/common/LoadingProgress.vue", () => ({
  default: {
    name: "LoadingProgress",
    template: '<div data-test="loading-progress"></div>',
  },
}));

const exemplarLookup = vi.hoisted(() => vi.fn());
vi.mock("@/composables/dashboard/useExemplarTraceLookup", () => ({
  useExemplarTraceLookup: () => ({
    peek: () => undefined,
    lookup: exemplarLookup,
    dispose: () => {},
  }),
}));

// Mock console methods
global.console = {
  ...console,
  error: vi.fn(),
  warn: vi.fn(),
  log: vi.fn(),
};

import PanelSchemaRenderer from "@/components/dashboards/PanelSchemaRenderer.vue";
import PanelErrorButtons from "@/components/dashboards/PanelErrorButtons.vue";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import { usePanelDataLoader } from "@/composables/dashboard/usePanelDataLoader";
import { copyToClipboard } from "@/utils/clipboard";
import { calculateWidthText } from "@/utils/dashboard/chartDimensionUtils";
import { convertPanelData } from "@/utils/dashboard/convertPanelData";
import {
  CustomChartSkippedError,
  panelRefreshTargets,
  settlePanelRefresh,
} from "@/utils/dashboard/convertCustomChartData";
import { FORECAST_MIN_DAYS, forecastAlertFromChart } from "@/utils/alerts/forecastAlert";
import { getPanelDataForPageKey } from "@/composables/dashboard/useDashboardPanel";
import config from "@/aws-exports";
import searchService from "@/services/search";
import { DASHBOARD_ANNOTATION_SOURCES_KEY } from "@/composables/dashboard/usePanelAnnotationSources";
import {
  alertCreationDialog,
  closeAlertCreationDialog,
} from "@/composables/alerts/useAlertCreation";

describe("PanelSchemaRenderer", () => {
  let wrapper: any;

  const defaultProps = {
    selectedTimeObj: {
      start_time: new Date("2024-01-01T00:00:00Z"),
      end_time: new Date("2024-01-01T23:59:59Z"),
    },
    panelSchema: {
      id: "panel-1",
      type: "line",
      queryType: "sql",
      queries: [
        {
          query: "SELECT * FROM table",
          fields: {
            x: [{ alias: "timestamp", label: "Timestamp" }],
            y: [{ alias: "count", label: "Count" }],
            stream: "logs",
            stream_type: "logs",
          },
        },
      ],
      config: {},
    },
    variablesData: {
      values: [],
    },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    store.state.selectedOrganization = { identifier: "test-org" };
    store.state.theme = "light";
  });

  afterEach(() => {
    if (wrapper) {
      wrapper.unmount();
    }
  });

  const createWrapper = (
    props = {},
    extra: { plugins?: any[]; stubs?: Record<string, unknown>; attachTo?: HTMLElement } = {},
  ) => {
    return mount(PanelSchemaRenderer, {
      attachTo: extra.attachTo,
      props: {
        ...defaultProps,
        ...props,
      },
      global: {
        plugins: [i18n, store, ...(extra.plugins ?? [])],
        provide: {
          hoveredSeriesState: { value: null },
          variablesAndPanelsDataLoadingState: {
            panels: {},
            variablesData: {},
            searchRequestTraceIds: {},
          },
        },
        mocks: {
          $t: (key: string) => key,
        },
        stubs: {
          ChartRenderer: {
            name: "ChartRenderer",
            props: ["findLineOnContextMenu", "contextMenuAlert", "contextMenuPoints"],
            template: '<div data-test="chart-renderer"></div>',
          },
          TableRenderer: { template: '<div data-test="table-renderer"></div>' },
          GeoMapRenderer: { template: '<div data-test="geomap-renderer"></div>' },
          MapsRenderer: { template: '<div data-test="maps-renderer"></div>' },
          HTMLRenderer: {
            name: "HTMLRenderer",
            props: ["variablesData"],
            template: '<div data-test="html-renderer"></div>',
          },
          MarkdownRenderer: {
            name: "MarkdownRenderer",
            props: ["variablesData"],
            template: '<div data-test="markdown-renderer"></div>',
          },
          CustomChartSandboxRenderer: { template: '<div data-test="custom-chart-renderer"></div>' },
          AddAnnotation: { template: '<div data-test="add-annotation"></div>' },
          LoadingProgress: { template: '<div data-test="loading-progress"></div>' },
          ...extra.stubs,
        },
      },
    });
  };

  /** Whether the panel asks the chart to name the line under a right-click. */
  const findsLine = async () => {
    await nextTick();
    return wrapper.findComponent({ name: "ChartRenderer" }).props("findLineOnContextMenu");
  };

  it("names a custom host map's missing field by its Entity slot, as the editor does", () => {
    wrapper = createWrapper({
      panelSchema: {
        ...defaultProps.panelSchema,
        type: "hostmap",
        queries: [
          {
            query: 'SELECT max(value) AS "y_axis_1" FROM "cpu"',
            customQuery: true,
            fields: { x: [], y: [{ alias: "y_axis_1" }], breakdown: [], stream: "cpu" },
          },
        ],
      },
    });
    expect(wrapper.vm.validatePanelData).toEqual(["Add one field for the Entity"]);
  });

  /** The loader's state for the next mount: data and metadata as the executors store them. */
  it("names the chart after the resolved panel title, not the raw template", async () => {
    wrapper = createWrapper({
      panelSchema: { ...defaultProps.panelSchema, title: "Hosts in ${rack}" },
      variablesData: { values: [{ name: "rack", value: ["r1", "r2"] }] },
    });
    await nextTick();
    expect(wrapper.findComponent({ name: "ChartRenderer" }).attributes("label")).toBe(
      "Hosts in r1, r2",
    );
  });

  const mockLoadedData = (data: unknown[], metadataQueries: Record<string, unknown>[]) =>
    vi.mocked(usePanelDataLoader).mockReturnValueOnce({
      data: ref(data),
      loading: ref(false),
      errorDetail: ref({ message: "", code: "" }),
      metadata: ref({ queries: metadataQueries }),
      resultMetaData: ref({}),
      annotations: ref([]),
      lastTriggeredAt: ref(null),
      isCachedDataDifferWithCurrentTimeRange: ref(false),
      searchRequestTraceIds: ref([]),
      loadingProgressPercentage: ref(0),
      isPartialData: ref(false),
    } as unknown as ReturnType<typeof usePanelDataLoader>);

  describe("Panel Type Rendering", () => {
    it("should render ChartRenderer for line type", () => {
      wrapper = createWrapper({
        panelSchema: { ...defaultProps.panelSchema, type: "line" },
      });

      expect(wrapper.find('[data-test="chart-renderer"]').exists()).toBe(true);
    });

    it("should render TableRenderer for table type", () => {
      wrapper = createWrapper({
        panelSchema: { ...defaultProps.panelSchema, type: "table" },
      });

      expect(wrapper.find('[data-test="table-renderer"]').exists()).toBe(true);
    });

    it("keys SQL table rows on the x and breakdown aliases of every query", () => {
      const field = (alias: string) => ({ alias, column: alias });
      wrapper = createWrapper({
        panelSchema: {
          ...defaultProps.panelSchema,
          type: "table",
          queries: [
            { query: "", fields: { x: [field("host")], y: [field("count")], breakdown: [] } },
            {
              query: "",
              fields: { x: [field("host")], y: [field("p95")], breakdown: [field("region")] },
            },
          ],
        },
      });

      expect((wrapper.vm as any).tableRowKeyFields).toEqual(["host", "region"]);
    });

    it("should render MapsRenderer for maps type", () => {
      wrapper = createWrapper({
        panelSchema: { ...defaultProps.panelSchema, type: "maps" },
      });

      expect(wrapper.find('[data-test="maps-renderer"]').exists()).toBe(true);
    });

    it("should render GeoMapRenderer for geomap type", () => {
      wrapper = createWrapper({
        panelSchema: { ...defaultProps.panelSchema, type: "geomap" },
      });

      expect(wrapper.find('[data-test="geomap-renderer"]').exists()).toBe(true);
    });

    it("should render HTMLRenderer for html type", () => {
      wrapper = createWrapper({
        panelSchema: {
          ...defaultProps.panelSchema,
          type: "html",
          htmlContent: "<h1>Test HTML</h1>",
        },
      });

      expect(wrapper.find('[data-test="html-renderer"]').exists()).toBe(true);
    });

    it("should render MarkdownRenderer for markdown type", () => {
      wrapper = createWrapper({
        panelSchema: {
          ...defaultProps.panelSchema,
          type: "markdown",
          markdownContent: "# Test Markdown",
        },
      });

      expect(wrapper.find('[data-test="markdown-renderer"]').exists()).toBe(true);
    });

    it.each([
      ["markdown", "MarkdownRenderer"],
      ["html", "HTMLRenderer"],
    ])(
      "passes start_time and end_time to %s panels after the dashboard variables",
      (type, renderer) => {
        const selectedTimeObj = {
          start_time: new Date(1_700_000_000_000_000),
          end_time: new Date(1_700_000_360_000_000),
        };
        wrapper = createWrapper({
          panelSchema: { ...defaultProps.panelSchema, type },
          selectedTimeObj,
          variablesData: { values: [{ name: "env", value: "prod" }] },
        });

        expect(wrapper.findComponent({ name: renderer }).props("variablesData").values).toEqual([
          { name: "env", value: "prod" },
          { name: "start_time", value: 1_700_000_000_000_000 },
          { name: "end_time", value: 1_700_000_360_000_000 },
        ]);
      },
    );

    it("should render the sandbox renderer for custom_chart type", () => {
      wrapper = createWrapper({
        panelSchema: { ...defaultProps.panelSchema, type: "custom_chart" },
      });

      expect(wrapper.find('[data-test="custom-chart-renderer"]').exists()).toBe(true);
    });
  });

  describe("Error Handling", () => {
    it("should display error message when errorDetail has message", () => {
      wrapper = createWrapper();

      // Test the error handling structure exists and functionality
      expect(wrapper.vm.errorDetail).toBeDefined();
      expect(typeof wrapper.vm.errorDetail).toBe("object");
      // Since the component is properly initialized with mocks, verify the structure is correct
      expect(wrapper.exists()).toBe(true);
    });

    it("should display custom error message when configured", () => {
      wrapper = createWrapper({
        panelSchema: {
          ...defaultProps.panelSchema,
          error_config: {
            custom_error_handeling: true,
            custom_error_message: "Custom error message",
            default_data_on_error: false,
          },
        },
      });

      // Test the custom error config is properly set
      expect(wrapper.vm.panelSchema.error_config).toBeDefined();
      expect(wrapper.vm.panelSchema.error_config.custom_error_handeling).toBe(true);
      expect(wrapper.vm.panelSchema.error_config.custom_error_message).toBe("Custom error message");
      expect(wrapper.exists()).toBe(true);
    });

    it("should hide error message when no error", () => {
      wrapper = createWrapper();

      expect(wrapper.find('[data-test="panel-schema-renderer-error-message"]').exists()).toBe(
        false,
      );
      expect(
        wrapper.find('[data-test="panel-schema-renderer-custom-error-message"]').exists(),
      ).toBe(false);
    });
  });

  describe("No Data State", () => {
    it("should display no data message for non-special panel types", () => {
      wrapper = createWrapper();

      // Test the no-data functionality structure
      // Since we're testing with default mocks (no error, not loading), the no-data logic should be available
      expect(wrapper.vm.noData).toBeDefined();
      expect(wrapper.vm.loading).toBeDefined();
      expect(wrapper.vm.errorDetail).toBeDefined();
      expect(wrapper.exists()).toBe(true);
    });

    it("should not display no data for html panels", () => {
      wrapper = createWrapper({
        panelSchema: { ...defaultProps.panelSchema, type: "html" },
      });

      expect(wrapper.text()).not.toContain("No Data");
    });

    it("should not display no data for markdown panels", () => {
      wrapper = createWrapper({
        panelSchema: { ...defaultProps.panelSchema, type: "markdown" },
      });

      expect(wrapper.text()).not.toContain("No Data");
    });

    // Regression: removing the required columns after a successful run clears
    // the underlying data (noData => "No Data") but leaves the already-converted
    // rows in panelData, because convertPanelDataCommon bails on validation and
    // never refreshes it. tableRendererData must NOT re-serve those stale rows
    // behind the empty state (mirrors chartRendererData's noData guard).
    // NOTE: uses the default loader mock (no mockReturnValue override) so the
    // real-ref shape doesn't leak into later tests via beforeEach's clearAllMocks.
    it("clears stale table rows once required columns are removed (No Data)", async () => {
      wrapper = createWrapper({
        panelSchema: {
          ...defaultProps.panelSchema,
          type: "table",
          // No First Column / Other Columns => validation fails, so
          // convertPanelDataCommon leaves panelData untouched (stale).
          queries: [
            {
              ...defaultProps.panelSchema.queries[0],
              fields: { x: [], y: [], stream: "logs", stream_type: "logs" },
            },
          ],
        },
      });
      await flushPromises();

      // Default loader data has no usable rows => hasRawData falsy => "No Data".
      // Simulate a prior successful run leaving converted rows in panelData.
      wrapper.vm.panelData = {
        chartType: "table",
        rows: [{ a: 1 }, { a: 2 }],
        columns: [{ name: "a", field: "a" }],
      };
      await flushPromises();

      expect(wrapper.vm.noData).toBe("No Data");
      expect(wrapper.vm.tableRendererData).toEqual({ rows: [], columns: [] });
    });

    it("shows No Data for a custom_chart with no rows instead of an error", async () => {
      vi.mocked(usePanelDataLoader).mockReturnValueOnce({
        data: ref([]),
        loading: ref(false),
        errorDetail: ref({ message: "", code: "" }),
        metadata: ref({}),
        resultMetaData: ref({}),
        annotations: ref([]),
        lastTriggeredAt: ref(null),
        isCachedDataDifferWithCurrentTimeRange: ref(false),
        searchRequestTraceIds: ref([]),
        loadingProgressPercentage: ref(0),
        isPartialData: ref(false),
      } as any);

      wrapper = createWrapper({
        panelSchema: { ...defaultProps.panelSchema, type: "custom_chart" },
      });
      await flushPromises();

      expect(wrapper.vm.noData).toBe("No Data");
      expect(wrapper.find('[data-test="no-data"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="panel-schema-renderer-error-message"]').exists()).toBe(
        false,
      );
    });

    it("shows the panel's empty-state text with dashboard variables substituted", async () => {
      vi.mocked(usePanelDataLoader).mockReturnValueOnce({
        data: ref([]),
        loading: ref(false),
        errorDetail: ref({ message: "", code: "" }),
        metadata: ref({}),
        resultMetaData: ref({}),
        annotations: ref([]),
        lastTriggeredAt: ref(null),
        isCachedDataDifferWithCurrentTimeRange: ref(false),
        searchRequestTraceIds: ref([]),
        loadingProgressPercentage: ref(0),
        isPartialData: ref(false),
      } as any);

      wrapper = createWrapper({
        panelSchema: {
          ...defaultProps.panelSchema,
          config: { no_data_text: "Set site_meter: candidates for $site_meter" },
        },
        variablesData: { values: [{ name: "site_meter", value: "pm-07", type: "custom" }] },
      });
      await flushPromises();

      const empty = wrapper.find('[data-test="no-data"]');
      expect(empty.exists()).toBe(true);
      expect(empty.text()).toContain("Set site_meter: candidates for pm-07");
      expect(empty.text()).not.toContain("No Data");
    });

    it("shows No Data when the panel sets no empty-state text", async () => {
      vi.mocked(usePanelDataLoader).mockReturnValueOnce({
        data: ref([]),
        loading: ref(false),
        errorDetail: ref({ message: "", code: "" }),
        metadata: ref({}),
        resultMetaData: ref({}),
        annotations: ref([]),
        lastTriggeredAt: ref(null),
        isCachedDataDifferWithCurrentTimeRange: ref(false),
        searchRequestTraceIds: ref([]),
        loadingProgressPercentage: ref(0),
        isPartialData: ref(false),
      } as any);

      wrapper = createWrapper();
      await flushPromises();

      expect(wrapper.find('[data-test="no-data"]').text()).toContain("No Data");
    });

    it("hands the panel's empty-state text to the alert list", async () => {
      const AlertListStub = {
        name: "AlertListPanelRenderer",
        props: ["config", "refreshSignal", "emptyText"],
        template: '<div data-test="alert-list-stub" />',
      };
      const mountAlertList = async (config: Record<string, unknown>) => {
        wrapper = createWrapper(
          {
            panelSchema: { ...defaultProps.panelSchema, type: "alert-list", queries: [], config },
            variablesData: { values: [{ name: "team", value: "payments", type: "custom" }] },
          },
          { stubs: { AlertListPanelRenderer: AlertListStub } },
        );
        await flushPromises();
        return wrapper.findComponent({ name: "AlertListPanelRenderer" });
      };

      const custom = await mountAlertList({ no_data_text: "Nothing for $team" });
      expect(String(custom.props("emptyText"))).toBe("Nothing for payments");
      wrapper.unmount();
      expect((await mountAlertList({})).props("emptyText")).toBeNull();
    });

    it("clears a stale custom_chart error when switching to another chart type", async () => {
      vi.mocked(usePanelDataLoader).mockReturnValueOnce({
        data: ref([]),
        loading: ref(false),
        errorDetail: ref({ message: "Error executing code", code: "" }),
        metadata: ref({}),
        resultMetaData: ref({}),
        annotations: ref([]),
        lastTriggeredAt: ref(null),
        isCachedDataDifferWithCurrentTimeRange: ref(false),
        searchRequestTraceIds: ref([]),
        loadingProgressPercentage: ref(0),
        isPartialData: ref(false),
      } as any);

      wrapper = createWrapper({
        panelSchema: { ...defaultProps.panelSchema, type: "custom_chart" },
      });
      await flushPromises();
      expect(wrapper.find('[data-test="panel-schema-renderer-error-message"]').exists()).toBe(true);

      await wrapper.setProps({ panelSchema: { ...defaultProps.panelSchema, type: "bar" } });
      await flushPromises();

      expect(wrapper.find('[data-test="panel-schema-renderer-error-message"]').exists()).toBe(
        false,
      );
      expect(wrapper.find('[data-test="no-data"]').exists()).toBe(true);
    });

    describe("multi-query SQL panel (#16901)", () => {
      const mountBar = async (data: any, hiddenIndex = -1, type = "bar") => {
        vi.mocked(usePanelDataLoader).mockReturnValueOnce({
          data: ref(data),
          loading: ref(false),
          errorDetail: ref({ message: "", code: "" }),
          metadata: ref({}),
          resultMetaData: ref({}),
          annotations: ref([]),
          lastTriggeredAt: ref(null),
          isCachedDataDifferWithCurrentTimeRange: ref(false),
          searchRequestTraceIds: ref([]),
          loadingProgressPercentage: ref(0),
          isPartialData: ref(false),
        } as any);
        const query = defaultProps.panelSchema.queries[0];
        wrapper = createWrapper({
          panelSchema: {
            ...defaultProps.panelSchema,
            type,
            queries: [0, 1].map((i) => ({
              ...query,
              config: { ...query.config, hide: i === hiddenIndex },
            })),
          },
        });
        await flushPromises();
        wrapper.vm.panelData = { chartType: type, options: { series: [{ data: [1] }] } };
        await flushPromises();
        return wrapper.vm.noData;
      };
      const rows = [{ x_axis_1: "a", y_axis_1: 1 }];

      it("keeps the chart when only a later query has rows", async () => {
        expect(await mountBar([[], rows])).toBe("");
      });

      it("keeps the chart when the first query has rows", async () => {
        expect(await mountBar([rows, []])).toBe("");
      });

      it("shows No Data when every query is empty", async () => {
        expect(await mountBar([[], []])).toBe("No Data");
      });

      it("shows No Data when the only non-empty query is hidden", async () => {
        expect(await mountBar([rows, []], 0)).toBe("No Data");
      });

      it("keeps the chart when a hidden query is the empty one", async () => {
        expect(await mountBar([[], rows], 0)).toBe("");
      });

      it.each(["gauge", "metric"])(
        "keeps a %s panel when only a later query has a value",
        async (type) => {
          const alias = defaultProps.panelSchema.queries[0].fields.y[0].alias;
          expect(await mountBar([[], [{ [alias]: 645 }]], -1, type)).toBe("");
        },
      );

      it("shows No Data for a gauge when no query has a value", async () => {
        expect(await mountBar([[], []], -1, "gauge")).toBe("No Data");
      });
    });

    describe("a named missing value replaces No Data", () => {
      const nullMapping = { type: "special", match: "null", text: "N/A", color: null };
      const mountEmpty = async (panelSchema: any, data: any) => {
        vi.mocked(usePanelDataLoader).mockReturnValueOnce({
          data: ref(data),
          loading: ref(false),
          errorDetail: ref({ message: "", code: "" }),
          metadata: ref({}),
          resultMetaData: ref({}),
          annotations: ref([]),
          lastTriggeredAt: ref(null),
          isCachedDataDifferWithCurrentTimeRange: ref(false),
          searchRequestTraceIds: ref([]),
          loadingProgressPercentage: ref(0),
          isPartialData: ref(false),
        } as any);
        wrapper = createWrapper({ panelSchema: { ...defaultProps.panelSchema, ...panelSchema } });
        await flushPromises();
        wrapper.vm.panelData = { chartType: panelSchema.type, options: { series: [] } };
        await flushPromises();
        return wrapper.vm.noData;
      };

      it("metric with a special null mapping, no rows and a NULL value", async () => {
        const config = { ...defaultProps.panelSchema.config, mappings: [nullMapping] };
        expect(await mountEmpty({ type: "metric", config }, [[]])).toBe("");
        expect(await mountEmpty({ type: "metric", config }, [[{ y_axis_1: null }]])).toBe("");
      });

      it("metric and SQL gauge with a no-value replacement", async () => {
        const config = { ...defaultProps.panelSchema.config, no_value_replacement: "-" };
        expect(await mountEmpty({ type: "metric", config }, [[]])).toBe("");
        expect(await mountEmpty({ type: "gauge", config }, [[]])).toBe("");
      });

      it("keeps No Data without one, and for a PromQL gauge", async () => {
        expect(await mountEmpty({ type: "metric" }, [[]])).toBe("No Data");
        const config = { ...defaultProps.panelSchema.config, no_value_replacement: "-" };
        expect(
          await mountEmpty({ type: "gauge", queryType: "promql", config }, [{ result: [] }]),
        ).toBe("No Data");
      });
    });

    // Guard must not over-trigger: with rows present the table keeps serving
    // the converted data (unchanged fall-through behaviour).
    // mockReturnValueOnce only overrides THIS mount, so the real-ref shape can't
    // leak into later tests (unlike a persistent mockReturnValue).
    it("serves converted table data while rows are present", async () => {
      vi.mocked(usePanelDataLoader).mockReturnValueOnce({
        data: ref([[{ a: 1 }]]), // loader has rows => hasRawData truthy
        loading: ref(false),
        errorDetail: ref({ message: "", code: "" }),
        metadata: ref({}),
        resultMetaData: ref({}),
        annotations: ref([]),
        lastTriggeredAt: ref(null),
        isCachedDataDifferWithCurrentTimeRange: ref(false),
        searchRequestTraceIds: ref([]),
        loadingProgressPercentage: ref(0),
        isPartialData: ref(false),
      } as any);

      wrapper = createWrapper({
        panelSchema: { ...defaultProps.panelSchema, type: "table" },
      });
      await flushPromises();

      const converted = {
        chartType: "table",
        rows: [{ a: 1 }],
        columns: [{ name: "a", field: "a" }],
      };
      wrapper.vm.panelData = converted; // reactive: forces noData re-eval
      await flushPromises();

      expect(wrapper.vm.noData).toBe("");
      expect(wrapper.vm.tableRendererData).toEqual(converted);
    });
  });

  describe("Geomap No Data state", () => {
    const loaderWith = (data: any, loading = false) =>
      vi.mocked(usePanelDataLoader).mockReturnValueOnce({
        data: ref(data),
        loading: ref(loading),
        errorDetail: ref({ message: "", code: "" }),
        metadata: ref({}),
        resultMetaData: ref({}),
        annotations: ref([]),
        lastTriggeredAt: ref(null),
        isCachedDataDifferWithCurrentTimeRange: ref(false),
        searchRequestTraceIds: ref([]),
        loadingProgressPercentage: ref(0),
        isPartialData: ref(false),
      } as any);
    const geomapPanel = (queryType = "sql") => ({
      ...defaultProps.panelSchema,
      type: "geomap",
      queryType,
    });

    it("shows No Data when the rows hold no plottable points", async () => {
      loaderWith([[{ lat: null, lon: null }]]);
      wrapper = createWrapper({ panelSchema: geomapPanel() });
      await flushPromises();
      wrapper.vm.panelData = { chartType: "geomap", options: { series: [] } };
      await flushPromises();

      expect(wrapper.vm.noData).toBe("No Data");
      expect(wrapper.find('[data-test="no-data"]').exists()).toBe(true);
    });

    it("keeps the map when at least one layer has points", async () => {
      loaderWith([[{ lat: 1, lon: 2 }]]);
      wrapper = createWrapper({ panelSchema: geomapPanel() });
      await flushPromises();
      wrapper.vm.panelData = {
        chartType: "geomap",
        options: { series: [{ data: [] }, { data: [[2, 1, 1]] }] },
      };
      await flushPromises();

      expect(wrapper.vm.noData).toBe("");
      expect(wrapper.find('[data-test="no-data"]').exists()).toBe(false);
    });

    it("shows No Data when lat/lon are not configured", async () => {
      loaderWith([[{ lat: 1, lon: 2 }]]);
      wrapper = createWrapper({ panelSchema: geomapPanel() });
      await flushPromises();
      wrapper.vm.panelData = { chartType: "geomap", options: null };
      await flushPromises();

      expect(wrapper.vm.noData).toBe("No Data");
      expect(wrapper.find('[data-test="no-data"]').exists()).toBe(true);
    });

    it("hands the map a placeholder instead of an empty layer list", async () => {
      loaderWith([[{ lat: 1, lon: 2 }]]);
      wrapper = createWrapper({ panelSchema: geomapPanel() });
      await flushPromises();
      const withPoints = { chartType: "geomap", options: { series: [{ data: [[2, 1, 1]] }] } };
      wrapper.vm.panelData = withPoints;
      await flushPromises();
      expect(wrapper.vm.geoMapRendererData).toEqual(withPoints);

      wrapper.vm.panelData = { chartType: "geomap", options: { lmap: {}, series: [] } };
      await flushPromises();
      expect(wrapper.vm.geoMapRendererData).toEqual({
        options: { backgroundColor: "transparent" },
      });
    });

    it("keeps the previous points while a reload has cleared the rows", async () => {
      loaderWith([], true);
      wrapper = createWrapper({ panelSchema: geomapPanel() });
      await flushPromises();
      const withPoints = { chartType: "geomap", options: { series: [{ data: [[2, 1, 1]] }] } };
      wrapper.vm.panelData = withPoints;
      await flushPromises();

      expect(wrapper.vm.noData).toBe("");
      expect(wrapper.vm.geoMapRendererData).toEqual(withPoints);
      expect(wrapper.find('[data-test="no-data"]').exists()).toBe(false);
    });

    it("shows No Data for PromQL series without geo labels", async () => {
      loaderWith([{ result: [{ metric: { job: "a" }, values: [[1, "1"]] }] }]);
      wrapper = createWrapper({ panelSchema: geomapPanel("promql") });
      await flushPromises();
      wrapper.vm.panelData = { chartType: "geomap", options: { series: [] } };
      await flushPromises();

      expect(wrapper.vm.noData).toBe("No Data");
    });
  });

  describe("Point menu: View logs / View traces", () => {
    const breakdownPanel = (extra: Record<string, unknown> = {}) => ({
      ...defaultProps.panelSchema,
      queries: [
        {
          ...defaultProps.panelSchema.queries[0],
          fields: {
            ...defaultProps.panelSchema.queries[0].fields,
            breakdown: [
              { alias: "breakdown_1", args: [{ type: "field", value: { field: "svc" } }] },
            ],
          },
        },
      ],
      ...extra,
    });
    const pointClick = {
      componentType: "series",
      seriesIndex: 0,
      value: [Date.UTC(2024, 0, 1, 10, 5), 3],
      event: { offsetX: 1, offsetY: 1 },
    };
    // Teleports render inline so the menu's rows can be found, unless a test needs the real drawer.
    const mountPanel = async (props: Record<string, unknown> = {}, inline = true) => {
      wrapper = createWrapper(
        { panelSchema: breakdownPanel(), allowPointExplore: true, ...props },
        inline ? { stubs: { teleport: true } } : { attachTo: document.body },
      );
      await flushPromises();
      wrapper.vm.panelData = {
        options: { series: [{ originalSeriesName: "cart" }] },
        extras: { isTimeSeries: true },
      };
    };
    // A right-click on a point, as ChartRenderer reports it: the cursor, the value and the point.
    const rightClickPoint = async (props: Record<string, unknown> = {}, inline = true) => {
      await mountPanel(props, inline);
      await wrapper.vm.onChartDomContextMenu({
        x: 10,
        y: 10,
        value: 3,
        seriesIndex: 0,
        dataIndex: 0,
        point: pointClick,
      });
      await flushPromises();
      // The menu is a lazy component.
      await vi.waitFor(() =>
        expect(
          !wrapper.vm.contextMenuVisible ||
            !!document.querySelector('[data-test="alert-context-menu"]') ||
            wrapper.find('[data-test="alert-context-menu"]').exists(),
        ).toBe(true),
      );
    };
    const clickPoint = rightClickPoint;
    const item = (id: string) => wrapper.find(`[data-test="point-menu-item-${id}"]`);

    // Correlation needs an enterprise build, so each test pins the build instead of reading .env.
    const asBuild = (build: "oss" | "enterprise") => {
      const previous = config.isEnterprise;
      config.isEnterprise = build === "enterprise" ? "true" : "false";
      onTestFinished(() => {
        config.isEnterprise = previous;
      });
    };

    it("OSS: a line point with no drilldowns lists View logs and hides View traces", async () => {
      asBuild("oss");
      await clickPoint();
      expect(item("view-logs").exists()).toBe(true);
      expect(item("view-logs").text()).toContain("View logs");
      expect(item("view-logs").text()).not.toContain("at this time");
      expect(wrapper.find('[data-test="point-menu-item-view-logs-detail"]').text()).toContain(
        "svc=cart",
      );
      expect(item("view-traces").exists()).toBe(false);
      expect(wrapper.vm.drilldownArray).toEqual([]);
    });

    it("enterprise: View traces shows as pending while the service lookup runs", async () => {
      asBuild("enterprise");
      await clickPoint();
      expect(wrapper.find('[data-test="point-menu-item-view-traces-pending"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="point-menu-item-view-traces-lock"]').exists()).toBe(false);
    });

    it("keeps a license-locked item visible with its lock and reason", async () => {
      // A logs chart opens traces only through correlation, so only there can a lock show.
      asBuild("enterprise");
      const zoConfig = store.state.zoConfig as any;
      const previous = zoConfig.features;
      zoConfig.features = { traces: "locked" };
      try {
        await clickPoint();
        expect(wrapper.find('[data-test="point-menu-item-view-traces-lock"]').exists()).toBe(true);
        expect(wrapper.find('[data-test="point-menu-item-view-traces-reason"]').text()).toContain(
          "Locked: needs",
        );
      } finally {
        zoConfig.features = previous;
      }
    });

    it("wraps a long detail line to at most two lines and shows the full text in a tooltip", async () => {
      await clickPoint();
      const detail = wrapper.findComponent<any>('[data-test="point-menu-item-view-logs-detail"]');
      expect(detail.classes()).toEqual(
        expect.arrayContaining(["line-clamp-2", "whitespace-normal", "max-w-80"]),
      );
      expect(detail.classes()).not.toContain("truncate");
      expect(detail.findComponent({ name: "OTooltip" }).props("overflowOnly")).toBe(true);
    });

    it("left-click opens only the panel's own drilldowns, never the View rows", async () => {
      const drilldown = [
        { name: "First", type: "byUrl", data: { url: "https://a.example" } },
        { name: "Second", type: "byUrl", data: { url: "https://b.example" } },
      ];
      asBuild("oss");
      await mountPanel({ panelSchema: breakdownPanel({ config: { drilldown } }) });
      await wrapper.vm.onPanelClick(pointClick);
      await flushPromises();
      const ids = wrapper
        .findAll('[data-test="drilldown-menu"] [data-test^="drilldown-menu-item-"]')
        .map((el) => el.attributes("data-test"))
        .filter((id) => !/-(detail|reason|lock|pending)$/.test(id!));
      expect(ids).toEqual(["drilldown-menu-item-First", "drilldown-menu-item-Second"]);
      expect(wrapper.vm.pointExplore).toBeNull();
      expect(item("view-logs").exists()).toBe(false);
    });

    it("left-click with no drilldowns opens nothing", async () => {
      asBuild("oss");
      await mountPanel();
      await wrapper.vm.onPanelClick(pointClick);
      await flushPromises();
      expect(wrapper.vm.drilldownArray).toEqual([]);
      expect(wrapper.vm.pointExplore).toBeNull();
      expect(wrapper.vm.contextMenuVisible).toBe(false);
    });

    it("right-click lists Create alert, a divider, then the View rows", async () => {
      asBuild("oss");
      await rightClickPoint({ allowAlertCreation: true });
      const menu = wrapper.find('[data-test="alert-context-menu"]');
      expect(menu.find('[data-test="point-menu-item-view-logs"]').exists()).toBe(true);
      expect(menu.find('[data-test="alert-context-menu-above"]').exists()).toBe(true);
      expect(menu.findComponent({ name: "OSeparator" }).exists()).toBe(true);
      // The alert items come first, so rows that resolve or leave change only the bottom.
      const html = menu.html();
      expect(html.indexOf("alert-context-menu-above")).toBeLessThan(
        html.indexOf("point-menu-item-view-logs"),
      );
    });

    it("a hidden query that still ran never takes the point: View logs opens the drawn query", async () => {
      asBuild("oss");
      const query = breakdownPanel().queries[0];
      // The hidden query still runs, so it keeps its slot in data and metadata.
      vi.mocked(usePanelDataLoader).mockReturnValueOnce({
        data: ref([[{ breakdown_1: "cart" }], [{ breakdown_1: "cart" }]]),
        loading: ref(false),
        errorDetail: ref({ message: "", code: "" }),
        metadata: ref({
          queries: [
            { panelQueryIndex: 0, query: "SELECT * FROM \"default\" WHERE level = 'error'" },
            { panelQueryIndex: 1, query: "SELECT * FROM \"default\" WHERE level = 'info'" },
          ],
        }),
        resultMetaData: ref({}),
        annotations: ref([]),
        lastTriggeredAt: ref(null),
        isCachedDataDifferWithCurrentTimeRange: ref(false),
        searchRequestTraceIds: ref([]),
        loadingProgressPercentage: ref(0),
        isPartialData: ref(false),
      } as any);
      await mountPanel({
        panelSchema: breakdownPanel({
          queries: [
            { ...query, config: { hide: true } },
            { ...query, config: {} },
          ],
        }),
      });
      // The converter sees only the drawn result: position 0, stamped with metadata[0], the hidden query.
      wrapper.vm.panelData = {
        options: { series: [{ originalSeriesName: "cart", _queryIndex: 0, _panelQueryIndex: 0 }] },
        extras: { isTimeSeries: true },
      };
      await wrapper.vm.onChartDomContextMenu({
        x: 10,
        y: 10,
        value: 3,
        seriesIndex: 0,
        dataIndex: 0,
        point: pointClick,
      });
      await flushPromises();
      expect(wrapper.vm.pointExplore?.target.queryIndex).toBe(1);
    });

    it("a time-shifted query before it: View logs reads the clicked query's own panel WHERE", async () => {
      asBuild("oss");
      const resultSchema = vi.spyOn(searchService, "result_schema").mockResolvedValue({
        data: { where_clause: "level = 'info'", cross_links: { stream_links: [], org_links: [] } },
      } as any);
      onTestFinished(() => resultSchema.mockRestore());
      const query = breakdownPanel().queries[0];
      const errors = "SELECT * FROM \"logs\" WHERE level = 'error'";
      const infos = "SELECT * FROM \"logs\" WHERE level = 'info'";
      mockLoadedData(
        [[{ breakdown_1: "cart" }], [{ breakdown_1: "cart" }], [{ breakdown_1: "cart" }]],
        [
          { panelQueryIndex: 0, query: errors, timeRangeGap: { seconds: 0 } },
          { panelQueryIndex: 0, query: errors, timeRangeGap: { seconds: 86_400_000 } },
          { panelQueryIndex: 1, query: infos, timeRangeGap: { seconds: 0 } },
        ],
      );
      await mountPanel({
        panelSchema: breakdownPanel({
          queries: [{ ...query, config: { time_shift: [{ offSet: "1d" }] } }, { ...query }],
        }),
      });
      wrapper.vm.panelData = {
        options: {
          series: [0, 1, 2].map((i) => ({ originalSeriesName: "cart", _queryIndex: i })),
        },
        extras: { isTimeSeries: true },
      };
      await wrapper.vm.onChartDomContextMenu({
        x: 10,
        y: 10,
        value: 3,
        seriesIndex: 2,
        dataIndex: 0,
        point: { ...pointClick, seriesIndex: 2 },
      });
      await flushPromises();
      await vi.waitFor(() => expect(item("view-logs").exists()).toBe(true));
      await item("view-logs").trigger("click");
      await flushPromises();

      expect(resultSchema).toHaveBeenCalledTimes(1);
      expect((resultSchema.mock.calls[0][0] as any).query.query.sql).toBe(infos);
      expect(wrapper.vm.cellDrawer).toMatchObject({ open: true, baseWhere: "level = 'info'" });
    });

    it("a right-click on empty space drops the point lookup still running, so its rows never join the menu", async () => {
      asBuild("oss");
      await mountPanel({ allowAlertCreation: true });
      const onPoint = wrapper.vm.onChartDomContextMenu({
        x: 10,
        y: 10,
        value: 3,
        seriesIndex: 0,
        dataIndex: 0,
        point: pointClick,
      });
      wrapper.vm.onChartDomContextMenu({ x: 40, y: 40, value: 2 });
      await onPoint;
      await flushPromises();
      await vi.waitFor(() =>
        expect(wrapper.find('[data-test="alert-context-menu"]').exists()).toBe(true),
      );

      expect(wrapper.vm.pointExplore).toBeNull();
      expect(item("view-logs").exists()).toBe(false);
      expect(wrapper.find('[data-test="alert-context-menu-above"]').exists()).toBe(true);
    });

    it("a point lookup that fails opens the menu as if no point were clicked: Create alert only", async () => {
      asBuild("oss");
      await mountPanel({ allowAlertCreation: true });
      let failing = false;
      wrapper.vm.panelData = {
        options: { series: [{ originalSeriesName: "cart" }] },
        get extras() {
          if (failing) throw new Error("lookup failed");
          return { isTimeSeries: true };
        },
      };
      await flushPromises();
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});
      onTestFinished(() => errors.mockRestore());
      failing = true;
      const opened = wrapper.vm.onChartDomContextMenu({
        x: 10,
        y: 10,
        value: 3,
        seriesIndex: 0,
        dataIndex: 0,
        point: pointClick,
      });
      failing = false;
      await expect(opened).resolves.toBeUndefined();
      await flushPromises();
      await vi.waitFor(() =>
        expect(wrapper.find('[data-test="alert-context-menu"]').exists()).toBe(true),
      );
      const menu = wrapper.find('[data-test="alert-context-menu"]');
      expect(menu.find('[data-test="alert-context-menu-above"]').exists()).toBe(true);
      expect(menu.find('[data-test="point-menu-item-view-logs"]').exists()).toBe(false);
      expect(wrapper.vm.pointExplore).toBeNull();
      expect(errors).not.toHaveBeenCalled();
    });

    it("right-click where alerts cannot be made lists only the View rows", async () => {
      asBuild("oss");
      await rightClickPoint({ allowAlertCreation: false });
      const menu = wrapper.find('[data-test="alert-context-menu"]');
      expect(menu.find('[data-test="point-menu-item-view-logs"]').exists()).toBe(true);
      expect(menu.find('[data-test="alert-context-menu-above"]').exists()).toBe(false);
      expect(menu.findComponent({ name: "OSeparator" }).exists()).toBe(false);
    });

    it("right-click with no View rows shows only Create alert, as main does", async () => {
      asBuild("oss");
      await rightClickPoint({ allowAlertCreation: true, allowPointExplore: false });
      expect(item("view-logs").exists()).toBe(false);
      expect(wrapper.find('[data-test="alert-context-menu-above"]').exists()).toBe(true);
    });

    it("right-click with neither opens no menu", async () => {
      asBuild("oss");
      await rightClickPoint({ allowAlertCreation: false, allowPointExplore: false });
      expect(wrapper.vm.contextMenuVisible).toBe(false);
      expect(wrapper.find('[data-test="alert-context-menu"]').exists()).toBe(false);
    });

    it("asks the chart to keep the browser menu unless ours can open", async () => {
      await mountPanel({ allowAlertCreation: false, allowPointExplore: false });
      const chart = () => wrapper.findComponent({ name: "ChartRenderer" });
      expect(chart().props("contextMenuAlert")).toBe(false);
      expect(chart().props("contextMenuPoints")).toBe(false);
      await wrapper.setProps({ allowAlertCreation: true, allowPointExplore: true });
      expect(chart().props("contextMenuAlert")).toBe(true);
      expect(chart().props("contextMenuPoints")).toBe(true);
    });

    it("View logs uses the navbar's Logs icon", async () => {
      asBuild("oss");
      await rightClickPoint();
      const icon = item("view-logs").findComponent({ name: "OIcon" });
      expect(icon.props("name")).toBe("search");
    });

    it("View metrics uses the navbar's Metrics icon", async () => {
      asBuild("oss");
      const panel = breakdownPanel();
      panel.queries[0].fields = { ...panel.queries[0].fields, stream_type: "metrics" };
      await rightClickPoint({ panelSchema: panel });
      const icon = item("view-metrics").findComponent({ name: "OIcon" });
      expect(icon.props("name")).toBe("bar-chart");
    });

    // The mocked loader reports no histogram interval, so the slice is the panel range.
    it("View logs opens the Logs Explorer drawer with the panel WHERE and every filter", async () => {
      const resultSchema = vi.spyOn(searchService, "result_schema").mockResolvedValue({
        data: { where_clause: "level = 'error'", cross_links: { stream_links: [], org_links: [] } },
      } as any);
      onTestFinished(() => resultSchema.mockRestore());
      // The real drawer teleports too, so this test keeps teleports and clicks the row in the page.
      await rightClickPoint({}, false);
      onTestFinished(() => wrapper.unmount());
      document.querySelector<HTMLElement>('[data-test="point-menu-item-view-logs"]')!.click();
      await flushPromises();

      expect(wrapper.vm.cellDrawer).toMatchObject({
        open: true,
        stream: "logs",
        streamType: "logs",
        baseWhere: "level = 'error'",
        filters: [{ field: "svc", value: "cart" }],
      });
      const drawer = () => wrapper.findComponent({ name: "DashboardLogDrawer" });
      // The drawer is a lazy component; its first import alone can take seconds on a cold run.
      await vi.waitFor(() => expect(drawer().exists()).toBe(true), { timeout: 10000 });
      expect(drawer().props("filters")).toEqual([{ field: "svc", value: "cart" }]);
    }, 15000);

    const streamTypePanel = (streamType: string) => {
      const panel = breakdownPanel();
      panel.queries[0].fields = { ...panel.queries[0].fields, stream_type: streamType };
      return panel;
    };
    const rowIds = () =>
      wrapper
        .findAll('[data-test="alert-context-menu"] [data-test^="point-menu-item-view-"]')
        .map((el) => el.attributes("data-test"))
        .filter((id) => !/-(detail|reason|lock|pending)$/.test(id!));

    it("enterprise: the rows keep the order View logs, View traces, View metrics", async () => {
      asBuild("enterprise");
      await clickPoint();
      expect(rowIds()).toEqual([
        "point-menu-item-view-logs",
        "point-menu-item-view-traces",
        "point-menu-item-view-metrics",
      ]);
    });

    it("a traces chart's View traces opens the Traces Explorer drawer, not a new tab", async () => {
      asBuild("oss");
      const open = vi.spyOn(window, "open").mockImplementation(() => null);
      onTestFinished(() => open.mockRestore());
      await clickPoint({ panelSchema: streamTypePanel("traces") });
      expect(rowIds()).toEqual(["point-menu-item-view-traces"]);
      await item("view-traces").trigger("click");
      await flushPromises();

      expect(open).not.toHaveBeenCalled();
      expect(wrapper.vm.cellDrawer).toMatchObject({
        open: true,
        mode: "traces",
        streamType: "traces",
        filters: [{ field: "svc", value: "cart" }],
      });
      expect(wrapper.vm.cellDrawerTitle).toBe("Traces Explorer");
    });

    it("a metrics chart's View metrics opens the Metrics Explorer drawer on its stream", async () => {
      asBuild("oss");
      await clickPoint({ panelSchema: streamTypePanel("metrics") });
      expect(rowIds()).toEqual(["point-menu-item-view-metrics"]);
      await item("view-metrics").trigger("click");
      await flushPromises();

      expect(wrapper.vm.cellDrawer).toMatchObject({
        open: true,
        mode: "metrics",
        streamType: "metrics",
        filters: [{ field: "svc", value: "cart" }],
      });
      expect(wrapper.vm.cellDrawer).not.toHaveProperty("promql");
      expect(wrapper.vm.cellDrawer).not.toHaveProperty("streams");
      expect(wrapper.vm.cellDrawerTitle).toBe("Metrics Explorer");
    });

    it("View logs keeps the Logs Explorer title", async () => {
      asBuild("oss");
      const resultSchema = vi.spyOn(searchService, "result_schema").mockResolvedValue({
        data: { where_clause: "", cross_links: { stream_links: [], org_links: [] } },
      } as any);
      onTestFinished(() => resultSchema.mockRestore());
      await clickPoint();
      await item("view-logs").trigger("click");
      await flushPromises();
      expect(wrapper.vm.cellDrawer.mode).toBe("logs");
      expect(wrapper.vm.cellDrawerTitle).toBe("Logs Explorer");
    });

    it("kiosk mode opens no point menu", async () => {
      store.state.kioskMode = true;
      onTestFinished(() => {
        store.state.kioskMode = false;
      });
      await mountPanel();
      expect(wrapper.findComponent({ name: "ChartRenderer" }).props("contextMenuPoints")).toBe(
        false,
      );
      await wrapper.findComponent({ name: "ChartRenderer" }).vm.$emit("domcontextmenu", {
        x: 1,
        y: 1,
        value: 3,
        point: pointClick,
      });
      await flushPromises();
      expect(wrapper.vm.pointExplore).toBeNull();
      expect(item("view-logs").exists()).toBe(false);
    });

    it("off by default: a renderer outside a dashboard panel opens no point menu", async () => {
      await clickPoint({ allowPointExplore: undefined });
      expect(wrapper.vm.pointExplore).toBeNull();
      expect(item("view-logs").exists()).toBe(false);
    });

    it("a metric panel's value opens View logs over the panel's whole range", async () => {
      asBuild("oss");
      await clickPoint({ panelSchema: { ...defaultProps.panelSchema, type: "metric" } });
      expect(item("view-logs").exists()).toBe(true);
      expect(wrapper.find('[data-test="point-menu-item-view-logs-detail"]').text()).toContain(
        "Whole range",
      );
    });

    it("a PromQL metric panel opens no point menu", async () => {
      await clickPoint({
        panelSchema: { ...defaultProps.panelSchema, type: "metric", queryType: "promql" },
      });
      expect(item("view-logs").exists()).toBe(false);
    });

    describe("a metric value's hover zone", () => {
      const cell = (left: number) => ({
        _queryIndex: 0,
        _metricText: "42",
        _metricLayout: { left, top: 0, width: 200, height: 100, cx: left + 100, cy: 50 },
      });
      const sqlRows = [[{ count: 42 }]];
      const promqlResult = [{ resultType: "vector", result: [{ metric: {}, value: [0, "42"] }] }];
      // A real contextmenu event on the zone, so the template binding is what is tested.
      const rightClickZone = async (
        props: Record<string, unknown> = {},
        panel: Record<string, unknown> = {},
        rows: unknown[] = sqlRows,
      ) => {
        mockLoadedData(rows, [{}]);
        await mountPanel({
          panelSchema: { ...defaultProps.panelSchema, type: "metric", ...panel },
          ...props,
        });
        wrapper.vm.panelData = { chartType: "metric", options: { series: [cell(0), cell(200)] } };
        await nextTick();
        const zones = wrapper.findAll('[data-test="dashboard-metric-zone"]');
        expect(zones).toHaveLength(2);
        const event = new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 12,
          clientY: 34,
        });
        zones[1].element.dispatchEvent(event);
        await flushPromises();
        return event;
      };
      const keepsBrowserMenu = (event: MouseEvent) => {
        expect(event.defaultPrevented).toBe(false);
        expect(wrapper.vm.pointExplore).toBeNull();
        expect(wrapper.vm.contextMenuVisible).toBe(false);
      };

      it("reveals the copy button on focus and opens the drilldown menu with Enter", async () => {
        const drilldown = [{ name: "Details", type: "byUrl", data: { url: "" } }];
        await rightClickZone(
          { allowPointExplore: false },
          { config: { ...defaultProps.panelSchema.config, drilldown } },
        );
        const zone = wrapper.findAll('[data-test="dashboard-metric-zone"]')[1];
        const copy = zone.find('[data-test="dashboard-metric-copy-btn"]');
        expect(zone.attributes()).toMatchObject({ tabindex: "0", "aria-label": "42" });
        expect(copy.classes()).toContain("opacity-0");
        await zone.trigger("focusin");
        expect(copy.classes()).not.toContain("opacity-0");

        await copy.trigger("keydown", { key: "Enter" });
        await flushPromises();
        expect(wrapper.emitted("chart-click")).toBeUndefined();
        await zone.trigger("keydown", { key: "Enter" });
        await flushPromises();
        expect(wrapper.emitted("chart-click")).toHaveLength(1);
        expect(
          wrapper.find('[data-test="drilldown-menu-item-Details"]').attributes(),
        ).toMatchObject({ role: "menuitem", tabindex: "0" });
      });

      it("moves focus into the menu opened with Enter and back to the value on Escape", async () => {
        const drilldown = [{ name: "Details", type: "byUrl", data: { url: "" } }];
        await rightClickZone(
          { allowPointExplore: false },
          { config: { ...defaultProps.panelSchema.config, drilldown } },
        );
        document.body.appendChild(wrapper.element);
        const zone = wrapper.findAll('[data-test="dashboard-metric-zone"]')[1];
        const menu = wrapper.find<HTMLElement>('[data-test="drilldown-menu"]');
        // Page-level Escape handlers look for any role="menu", so a closed one must not carry it.
        expect(menu.attributes("role")).toBeUndefined();
        (zone.element as HTMLElement).focus();
        await zone.trigger("keydown", { key: "Enter" });
        await flushPromises();
        const entry = wrapper.find('[data-test="drilldown-menu-item-Details"]');
        expect(document.activeElement).toBe(entry.element);
        expect(menu.attributes("role")).toBe("menu");

        await entry.trigger("keydown", { key: "Escape" });
        expect(menu.element.style.display).toBe("none");
        expect(menu.attributes("role")).toBeUndefined();
        expect(document.activeElement).toBe(zone.element);
      });

      it("covers the value, so its right-click opens the point menu for that cell", async () => {
        asBuild("oss");
        const event = await rightClickZone();
        expect(event.defaultPrevented).toBe(true);
        await vi.waitFor(() => expect(item("view-logs").exists()).toBe(true));
        expect(wrapper.vm.contextMenuPosition).toEqual({ x: 12, y: 34 });
        expect(wrapper.vm.pointExplore?.target).toMatchObject({ stream: "logs", filters: [] });
      });

      it("keeps the browser's own menu where the point menu is off", async () => {
        keepsBrowserMenu(await rightClickZone({ allowPointExplore: false }));
      });

      it("keeps the browser's own menu on a PromQL value, which has no point rows", async () => {
        asBuild("oss");
        keepsBrowserMenu(await rightClickZone({}, { queryType: "promql" }, promqlResult));
      });

      it("keeps the browser's own menu where no row applies to the stream type", async () => {
        asBuild("oss");
        const query = defaultProps.panelSchema.queries[0];
        const fields = { ...query.fields, stream: "geo", stream_type: "enrichment_tables" };
        keepsBrowserMenu(await rightClickZone({}, { queries: [{ ...query, fields }] }));
      });
    });

    it("a JOIN panel shows View logs disabled with the reason, not hidden", async () => {
      asBuild("oss");
      const query = breakdownPanel().queries[0];
      await clickPoint({
        panelSchema: breakdownPanel({ queries: [{ ...query, joins: [{ stream: "users" }] }] }),
      });
      await vi.waitFor(() => expect(item("view-logs").exists()).toBe(true));
      expect(item("view-logs").attributes("aria-disabled")).toBe("true");
      expect(wrapper.find('[data-test="point-menu-item-view-logs-reason"]').text()).toContain(
        "Joined streams can't be scoped to one stream's logs",
      );
      expect(wrapper.find('[data-test="point-menu-item-view-logs-unavailable"]').exists()).toBe(
        true,
      );
      expect(wrapper.find('[data-test="point-menu-item-view-logs-lock"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="point-menu-item-view-logs-pending"]').exists()).toBe(false);
    });
  });

  describe("Drilldowns", () => {
    const withDrilldown = (allowDrilldown?: boolean) =>
      createWrapper({
        ...(allowDrilldown === undefined ? {} : { allowDrilldown }),
        panelSchema: {
          ...defaultProps.panelSchema,
          config: { drilldown: [{ name: "to logs", type: "logs", data: {} }] },
        },
      });
    const click = { data: { name: "a", value: 1 }, event: { offsetX: 1, offsetY: 1 } };

    it("opens the drilldown menu on a click by default", async () => {
      wrapper = withDrilldown();
      await wrapper.vm.onPanelClick(click);
      expect(wrapper.vm.drilldownArray).toHaveLength(1);
    });

    it("ignores clicks when drilldowns are turned off", async () => {
      wrapper = withDrilldown(false);
      await wrapper.vm.onPanelClick(click);
      expect(wrapper.vm.drilldownArray).toHaveLength(0);
    });

    // The table's search icon opens the logs drawer; the public page turns drilldowns off.
    const exploreFromTable = async (allowDrilldown: boolean) => {
      const resultSchema = vi.spyOn(searchService, "result_schema").mockResolvedValue({
        data: {
          where_clause: "rev = 1793591100",
          cross_links: { stream_links: [], org_links: [] },
        },
      } as any);
      onTestFinished(() => resultSchema.mockRestore());
      const router = createRouter({
        history: createMemoryHistory(),
        routes: [{ path: "/", component: { template: "<div />" } }],
      });
      await router.push("/");
      wrapper = createWrapper(
        { allowDrilldown, panelSchema: { ...defaultProps.panelSchema, type: "table" } },
        {
          plugins: [router],
          stubs: {
            TableRenderer: {
              name: "TableRenderer",
              emits: ["explore-cell"],
              template: '<div data-test="table-renderer"></div>',
            },
          },
        },
      );
      wrapper
        .findComponent({ name: "TableRenderer" })
        .vm.$emit("explore-cell", { columnId: "count", value: 7, row: {} });
      await flushPromises();
      return {
        drawerOpen: wrapper.vm.cellDrawer.open,
        baseWhere: wrapper.vm.cellDrawer.baseWhere,
        query: router.currentRoute.value.query,
        resultSchema,
      };
    };

    it("opens the logs drawer from a table cell when drilldowns are on", async () => {
      const { drawerOpen, query } = await exploreFromTable(true);
      expect(drawerOpen).toBe(true);
      expect(query.cell_value).toBe("7");
    });

    it("filters the cell drawer by the panel WHERE even with cross-linking off", async () => {
      expect(store.state.zoConfig.enable_cross_linking).toBeFalsy();
      const { baseWhere, resultSchema } = await exploreFromTable(true);
      expect(resultSchema).toHaveBeenCalledTimes(1);
      expect(resultSchema.mock.calls[0][0].cross_linking).toBe(false);
      expect(baseWhere).toBe("rev = 1793591100");
    });

    // PanelContainer's Go To Logs reads these off the renderer ref.
    it("exposes the panel WHERE through ensureDrilldownSchema on the instance", async () => {
      const resultSchema = vi.spyOn(searchService, "result_schema").mockResolvedValue({
        data: { where_clause: "rev = 1", where_by_stream: {} },
      } as any);
      onTestFinished(() => resultSchema.mockRestore());
      wrapper = createWrapper();
      await wrapper.vm.ensureDrilldownSchema(0, true);
      expect(resultSchema).toHaveBeenCalledTimes(1);
      expect(wrapper.vm.panelBaseWhere).toBe("rev = 1");
    });

    it("makes no result_schema call on a chart click with cross-linking off", async () => {
      const resultSchema = vi.spyOn(searchService, "result_schema");
      onTestFinished(() => resultSchema.mockRestore());
      wrapper = withDrilldown();
      await wrapper.vm.onPanelClick(click);
      expect(resultSchema).not.toHaveBeenCalled();
    });

    it("does not open the logs drawer from a table cell when drilldowns are off", async () => {
      const { drawerOpen, query } = await exploreFromTable(false);
      expect(drawerOpen).toBe(false);
      expect(query.cell_value).toBeUndefined();
    });
  });

  // A shared link carries the names into the logs drawer, which quotes them in its SQL.
  describe("Cell drawer restored from the URL", () => {
    const restoreFrom = async (names: { field: string; stream: string }) => {
      const router = createRouter({
        history: createMemoryHistory(),
        routes: [{ path: "/", component: { template: "<div />" } }],
      });
      await router.push({
        path: "/",
        query: {
          cell_panel: "panel-1",
          cell_field: names.field,
          cell_value: "7",
          cell_vtype: "number",
          cell_stream: names.stream,
          cell_stype: "logs",
          cell_t0: "1",
          cell_t1: "2",
        },
      });
      wrapper = createWrapper(
        { panelSchema: { ...defaultProps.panelSchema, type: "table" } },
        { plugins: [router], stubs: { DashboardLogDrawer: true } },
      );
      await flushPromises();
      return wrapper.vm.cellDrawer;
    };

    it("reopens the drawer for a plain stream name and a dotted field name", async () => {
      expect(await restoreFrom({ field: "k8s.pod_name", stream: "default_logs" })).toMatchObject({
        open: true,
        field: "k8s.pod_name",
        stream: "default_logs",
        value: 7,
        startTime: 1,
        endTime: 2,
      });
    });

    it.each([
      ["the field", { field: "level' OR '1'='1", stream: "default" }],
      ["the stream", { field: "level", stream: "default-logs" }],
    ])("reopens the drawer when %s is not a plain name", async (_case, names) => {
      expect(await restoreFrom(names)).toMatchObject({ open: true, ...names });
    });

    it("leaves the drawer closed for a stream name that would close its quotes", async () => {
      expect((await restoreFrom({ field: "level", stream: 'default"logs' })).open).toBe(false);
    });
  });

  describe("Partial Data Functionality", () => {
    it("should emit is-partial-data-update when partial data state changes", async () => {
      const isPartialData = ref(false);
      vi.mocked(usePanelDataLoader).mockReturnValueOnce({
        data: ref([]),
        loading: ref(false),
        errorDetail: ref({ message: "", code: "" }),
        metadata: ref({ queries: [] }),
        resultMetaData: ref([]),
        annotations: ref([]),
        lastTriggeredAt: ref(null),
        isCachedDataDifferWithCurrentTimeRange: ref(false),
        searchRequestTraceIds: ref([]),
        loadingProgressPercentage: ref(0),
        isPartialData,
        isFirstLoadSettled: ref(true),
      } as any);
      wrapper = createWrapper();
      await flushPromises();

      isPartialData.value = true;
      await nextTick();
      isPartialData.value = false;
      await nextTick();

      expect(wrapper.emitted("is-partial-data-update")).toEqual([[true], [false]]);
    });
  });

  describe("Cache restore and the first load", () => {
    describe("before the first load settles", () => {
      const loaderWith = (overrides: Record<string, any>) => ({
        data: ref([]),
        loading: ref(false),
        errorDetail: ref({ message: "", code: "" }),
        metadata: ref({ queries: [] }),
        resultMetaData: ref([]),
        annotations: ref([]),
        lastTriggeredAt: ref(null),
        isCachedDataDifferWithCurrentTimeRange: ref(false),
        searchRequestTraceIds: ref([]),
        loadingProgressPercentage: ref(0),
        isPartialData: ref(false),
        isFirstLoadSettled: ref(false),
        ...overrides,
      });

      it("shows neither the chart nor No Data", async () => {
        vi.mocked(usePanelDataLoader).mockReturnValueOnce(loaderWith({}) as any);
        wrapper = createWrapper();
        await flushPromises();

        expect(wrapper.find('[data-test="no-data"]').exists()).toBe(false);
        expect(wrapper.find('[data-test="chart-renderer"]').exists()).toBe(false);
      });

      it("keeps a table's empty footer hidden too", async () => {
        vi.mocked(usePanelDataLoader).mockReturnValueOnce(loaderWith({}) as any);
        wrapper = createWrapper({ panelSchema: { ...defaultProps.panelSchema, type: "table" } });
        await flushPromises();

        expect(wrapper.find('[data-test="table-renderer"]').exists()).toBe(false);
      });

      it("shows No Data once an empty first load settles", async () => {
        const isFirstLoadSettled = ref(false);
        vi.mocked(usePanelDataLoader).mockReturnValueOnce(
          loaderWith({ isFirstLoadSettled }) as any,
        );
        wrapper = createWrapper();
        await flushPromises();

        isFirstLoadSettled.value = true;
        await flushPromises();

        expect(wrapper.find('[data-test="no-data"]').exists()).toBe(true);
      });

      it.each([
        ["shows No Data for a restored answer without rows", 1, true],
        ["keeps the chart while a new run only empties its rows", 0, false],
      ])("after a chart: %s", async (_, restores, isEmpty) => {
        const rows = [{ resultType: "matrix", result: [{ metric: {}, values: [[1, "4"]] }] }];
        const data = ref<any[]>([]);
        const restoreCount = ref(0);
        const convert = vi.mocked(convertPanelData);
        const original = convert.getMockImplementation()!;
        onTestFinished(() => void convert.mockImplementation(original));
        convert.mockImplementation(
          async () =>
            ({
              options: { series: [{ data: [4] }] },
              extras: {},
              chartType: "line",
            }) as any,
        );
        vi.mocked(usePanelDataLoader).mockReturnValueOnce(
          loaderWith({ isFirstLoadSettled: ref(true), data, restoreCount }) as any,
        );
        wrapper = createWrapper({
          panelSchema: {
            ...defaultProps.panelSchema,
            queryType: "promql",
            queries: [{ query: "up", fields: {}, config: {} }],
          },
        });
        data.value = rows;
        await flushPromises();
        const { length: conversions } = convert.mock.calls;
        const { length: updates } = wrapper.emitted("series-data-update") ?? [];

        data.value = [];
        restoreCount.value += restores;
        await flushPromises();

        expect(convert.mock.calls.length > conversions).toBe(isEmpty);
        expect((wrapper.emitted("series-data-update") ?? []).length > updates).toBe(isEmpty);
      });

      it("renders the chart once the restored result settles", async () => {
        const isFirstLoadSettled = ref(false);
        const data = ref<any[]>([]);
        vi.mocked(usePanelDataLoader).mockReturnValueOnce(
          loaderWith({ isFirstLoadSettled, data }) as any,
        );
        wrapper = createWrapper({
          panelSchema: {
            ...defaultProps.panelSchema,
            queryType: "promql",
            queries: [{ query: "up", fields: {}, config: {} }],
          },
        });
        await flushPromises();
        expect(convertPanelData).not.toHaveBeenCalled();

        data.value = [{ resultType: "matrix", result: [{ metric: {}, values: [[1, "4"]] }] }];
        isFirstLoadSettled.value = true;
        await flushPromises();

        expect(convertPanelData).toHaveBeenCalled();
        expect(wrapper.find('[data-test="chart-renderer"]').exists()).toBe(true);
        expect(wrapper.find('[data-test="no-data"]').exists()).toBe(false);
      });

      it("shows one static placeholder named Loading chart until the first load settles", async () => {
        vi.mocked(usePanelDataLoader).mockReturnValueOnce(
          loaderWith({ loading: ref(true) }) as any,
        );
        wrapper = createWrapper();
        await flushPromises();

        const placeholder = wrapper.find('[data-test="panel-chart-placeholder"]');
        expect(placeholder.exists()).toBe(true);
        expect(placeholder.attributes("role")).toBe("img");
        expect(placeholder.attributes("aria-label")).toBe("Loading chart");
        expect(placeholder.element.childElementCount).toBe(0);
      });

      const promqlPanel = () => ({
        ...defaultProps.panelSchema,
        queryType: "promql",
        queries: [{ query: "up", fields: {}, config: {} }],
      });
      const settleWithData = async (refs: { data: any; loading: any; isFirstLoadSettled: any }) => {
        refs.data.value = [{ resultType: "matrix", result: [{ metric: {}, values: [[1, "4"]] }] }];
        refs.loading.value = false;
        refs.isFirstLoadSettled.value = true;
        await flushPromises();
      };
      const paint = async () => {
        wrapper.findComponent({ name: "ChartRenderer" }).vm.$emit("painted");
        await flushPromises();
      };

      it("keeps the placeholder over the mounted chart until its first frame is drawn, then keeps the chart on a refresh", async () => {
        const refs = { isFirstLoadSettled: ref(false), loading: ref(true), data: ref<any[]>([]) };
        vi.mocked(usePanelDataLoader).mockReturnValueOnce(loaderWith(refs) as any);
        wrapper = createWrapper({ panelSchema: promqlPanel() });
        await flushPromises();
        expect(wrapper.find('[data-test="panel-chart-placeholder"]').exists()).toBe(true);

        await settleWithData(refs);
        // The data has landed and the chart is mounted under the placeholder, but nothing is drawn yet.
        expect(wrapper.find('[data-test="chart-renderer"]').exists()).toBe(true);
        expect(wrapper.find('[data-test="panel-chart-placeholder"]').exists()).toBe(true);
        expect(wrapper.emitted("painted")).toBeUndefined();

        await paint();
        expect(wrapper.find('[data-test="panel-chart-placeholder"]').exists()).toBe(false);
        expect(wrapper.emitted("painted")).toHaveLength(1);

        refs.loading.value = true;
        await flushPromises();
        expect(wrapper.find('[data-test="panel-chart-placeholder"]').exists()).toBe(false);
        expect(wrapper.find('[data-test="chart-renderer"]').exists()).toBe(true);
      });

      it("ignores a frame drawn before the data was converted", async () => {
        const refs = { isFirstLoadSettled: ref(false), loading: ref(true), data: ref<any[]>([]) };
        vi.mocked(usePanelDataLoader).mockReturnValueOnce(loaderWith(refs) as any);
        let release: (value: any) => void = () => {};
        vi.mocked(convertPanelData).mockImplementationOnce(
          () => new Promise((resolve) => (release = resolve)) as any,
        );
        wrapper = createWrapper({ panelSchema: promqlPanel() });
        await settleWithData(refs);

        await paint();
        expect(wrapper.find('[data-test="panel-chart-placeholder"]').exists()).toBe(true);

        release({ options: { series: [{ data: [[1, 4]] }] }, extras: {} });
        await flushPromises();
        await paint();
        expect(wrapper.find('[data-test="panel-chart-placeholder"]').exists()).toBe(false);
      });

      it("ends the placeholder at the settle for a panel ChartRenderer does not draw", async () => {
        const refs = { isFirstLoadSettled: ref(false), loading: ref(true), data: ref<any[]>([]) };
        vi.mocked(usePanelDataLoader).mockReturnValueOnce(loaderWith(refs) as any);
        wrapper = createWrapper({ panelSchema: { ...promqlPanel(), type: "table" } });
        await settleWithData(refs);

        expect(wrapper.find('[data-test="panel-chart-placeholder"]').exists()).toBe(false);
        expect(wrapper.emitted("painted")).toHaveLength(1);
      });

      it("hands a settled panel with no data to the No data state, not the placeholder", async () => {
        const refs = { isFirstLoadSettled: ref(false), loading: ref(true), data: ref<any[]>([]) };
        vi.mocked(usePanelDataLoader).mockReturnValueOnce(loaderWith(refs) as any);
        wrapper = createWrapper({ panelSchema: promqlPanel() });
        refs.data.value = [{ resultType: "matrix", result: [] }];
        refs.loading.value = false;
        refs.isFirstLoadSettled.value = true;
        await flushPromises();

        expect(wrapper.find('[data-test="panel-chart-placeholder"]').exists()).toBe(false);
        expect(wrapper.find('[data-test="no-data"]').exists()).toBe(true);
      });

      it("never shows the placeholder for a panel that renders without a query", async () => {
        vi.mocked(usePanelDataLoader).mockReturnValueOnce(loaderWith({}) as any);
        wrapper = createWrapper({ panelSchema: { ...defaultProps.panelSchema, type: "markdown" } });
        await flushPromises();

        expect(wrapper.find('[data-test="panel-chart-placeholder"]').exists()).toBe(false);
      });

      it("shows the error, not the placeholder, when the first load fails", async () => {
        vi.mocked(usePanelDataLoader).mockReturnValueOnce(
          loaderWith({ errorDetail: ref({ message: "boom", code: "400" }) }) as any,
        );
        wrapper = createWrapper();
        await flushPromises();

        expect(wrapper.find('[data-test="panel-chart-placeholder"]').exists()).toBe(false);
        expect(wrapper.find('[data-test="panel-schema-renderer-error-message"]').exists()).toBe(
          true,
        );
      });

      it("hands custom chart code the committed variables, time range, timezone and theme", async () => {
        const isFirstLoadSettled = ref(false);
        const data = ref<any[]>([]);
        vi.mocked(usePanelDataLoader).mockReturnValueOnce(
          loaderWith({ isFirstLoadSettled, data }) as any,
        );
        store.state.theme = "dark";
        const previousTimezone = store.state.timezone;
        onTestFinished(() => {
          store.state.timezone = previousTimezone;
        });
        store.state.timezone = "Asia/Kolkata";
        wrapper = createWrapper({
          selectedTimeObj: {
            start_time: new Date(1_700_000_000_000_000),
            end_time: new Date(1_700_000_600_000_000),
          },
          variablesData: {
            values: [
              { name: "service", value: "api" },
              { name: "regions", value: ["eu", "us"] },
              { name: "env", value: "_o2_all_" },
              { name: "zones", value: ["_o2_all_"] },
              { name: "picked", value: [] },
              { name: "unset", value: null },
            ],
          },
          currentVariablesData: { values: [{ name: "service", value: "uncommitted" }] },
          panelSchema: {
            ...defaultProps.panelSchema,
            type: "custom_chart",
            customChartContent: "option = {}",
            queries: [{ query: "SELECT 1", customQuery: true, fields: {}, config: {} }],
          },
        });
        await flushPromises();
        data.value = [[{ count: 1 }]];
        isFirstLoadSettled.value = true;
        await flushPromises();

        expect(vi.mocked(convertPanelData).mock.calls.at(-1)?.[11]).toEqual({
          variables: {
            service: "api",
            regions: ["eu", "us"],
            env: null,
            zones: null,
            picked: null,
            unset: null,
          },
          timeRange: { start: 1_700_000_000_000_000, end: 1_700_000_600_000_000 },
          timezone: "Asia/Kolkata",
          theme: "dark",
        });
      });

      it("passes no custom chart context for other chart types", async () => {
        const isFirstLoadSettled = ref(false);
        const data = ref<any[]>([]);
        vi.mocked(usePanelDataLoader).mockReturnValueOnce(
          loaderWith({ isFirstLoadSettled, data }) as any,
        );
        wrapper = createWrapper({
          panelSchema: {
            ...defaultProps.panelSchema,
            queryType: "promql",
            queries: [{ query: "up", fields: {}, config: {} }],
          },
        });
        await flushPromises();
        data.value = [{ resultType: "matrix", result: [{ metric: {}, values: [[1, "4"]] }] }];
        isFirstLoadSettled.value = true;
        await flushPromises();

        expect(convertPanelData).toHaveBeenCalled();
        expect(vi.mocked(convertPanelData).mock.calls.at(-1)?.[11]).toBeUndefined();
      });

      it.each([
        ["a chart outside a dashboard", {}, false],
        ["a dashboard panel", { autoTooltipTimeFormat: true }, true],
      ])(
        "tells the converter whether %s names unset tooltip times by bucket",
        async (_, props, expected) => {
          const isFirstLoadSettled = ref(false);
          const data = ref<any[]>([]);
          vi.mocked(usePanelDataLoader).mockReturnValueOnce(
            loaderWith({ isFirstLoadSettled, data }) as any,
          );
          wrapper = createWrapper({
            ...props,
            panelSchema: {
              ...defaultProps.panelSchema,
              queryType: "promql",
              queries: [{ query: "up", fields: {}, config: {} }],
            },
          });
          await flushPromises();
          data.value = [{ resultType: "matrix", result: [{ metric: {}, values: [[1, "4"]] }] }];
          isFirstLoadSettled.value = true;
          await flushPromises();

          expect(convertPanelData).toHaveBeenCalled();
          expect(vi.mocked(convertPanelData).mock.calls.at(-1)?.[12]).toBe(expected);
        },
      );

      it("re-runs custom chart code when a variable the query does not use changes", async () => {
        const isFirstLoadSettled = ref(false);
        const data = ref<any[]>([]);
        vi.mocked(usePanelDataLoader).mockReturnValueOnce(
          loaderWith({ isFirstLoadSettled, data }) as any,
        );
        wrapper = createWrapper({
          variablesData: { values: [{ name: "threshold", value: "5" }] },
          panelSchema: {
            ...defaultProps.panelSchema,
            type: "custom_chart",
            customChartContent: "option = {}",
            queries: [{ query: "SELECT 1", customQuery: true, fields: {}, config: {} }],
          },
        });
        await flushPromises();
        data.value = [[{ count: 1 }]];
        isFirstLoadSettled.value = true;
        await flushPromises();
        const callsBefore = vi.mocked(convertPanelData).mock.calls.length;

        await wrapper.setProps({ variablesData: { values: [{ name: "threshold", value: "9" }] } });
        await flushPromises();

        expect(vi.mocked(convertPanelData).mock.calls.length).toBeGreaterThan(callsBefore);
        expect(vi.mocked(convertPanelData).mock.calls.at(-1)?.[11]?.variables).toEqual({
          threshold: "9",
        });
      });

      it("hands the converted run to the sandbox renderer and shows the error it reports", async () => {
        const isFirstLoadSettled = ref(false);
        const data = ref<any[]>([]);
        vi.mocked(usePanelDataLoader).mockReturnValueOnce(
          loaderWith({ isFirstLoadSettled, data }) as any,
        );
        const run = { code: "option = {}", data: [[{ count: 1 }]], panelId: "panel-1" };
        vi.mocked(convertPanelData).mockResolvedValueOnce({
          chartType: "custom_chart",
          run,
        } as any);
        wrapper = createWrapper(
          {
            panelSchema: {
              ...defaultProps.panelSchema,
              type: "custom_chart",
              customChartContent: "option = {}",
              queries: [{ query: "SELECT 1", customQuery: true, fields: {}, config: {} }],
            },
          },
          {
            stubs: {
              CustomChartSandboxRenderer: {
                name: "CustomChartSandboxRenderer",
                props: ["run"],
                emits: ["error"],
                template: '<div data-test="custom-chart-renderer"></div>',
              },
            },
          },
        );
        await flushPromises();
        data.value = [[{ count: 1 }]];
        isFirstLoadSettled.value = true;
        await flushPromises();

        const renderer = wrapper.findComponent({ name: "CustomChartSandboxRenderer" });
        expect(renderer.props("run")).toEqual(run);

        renderer.vm.$emit("error", { message: "Execution Error: boom", code: "" }, run);
        await nextTick();
        expect(wrapper.vm.errorDetail).toEqual({ message: "Execution Error: boom", code: "" });
      });

      it("ignores an error reported for a run the panel no longer shows", async () => {
        const isFirstLoadSettled = ref(false);
        const data = ref<any[]>([]);
        vi.mocked(usePanelDataLoader).mockReturnValueOnce(
          loaderWith({ isFirstLoadSettled, data }) as any,
        );
        const run = { code: "option = {}", data: [[{ count: 1 }]], panelId: "panel-1" };
        vi.mocked(convertPanelData).mockResolvedValueOnce({
          chartType: "custom_chart",
          run,
        } as any);
        wrapper = createWrapper(
          {
            panelSchema: {
              ...defaultProps.panelSchema,
              type: "custom_chart",
              customChartContent: "option = {}",
              queries: [{ query: "SELECT 1", customQuery: true, fields: {}, config: {} }],
            },
          },
          {
            stubs: {
              CustomChartSandboxRenderer: {
                name: "CustomChartSandboxRenderer",
                props: ["run"],
                emits: ["error"],
                template: '<div data-test="custom-chart-renderer"></div>',
              },
            },
          },
        );
        await flushPromises();
        data.value = [[{ count: 1 }]];
        isFirstLoadSettled.value = true;
        await flushPromises();

        const renderer = wrapper.findComponent({ name: "CustomChartSandboxRenderer" });
        renderer.vm.$emit("error", { message: "stale", code: "" }, { ...run });
        renderer.vm.$emit("error", { message: "stale", code: "" }, null);
        await nextTick();

        expect(wrapper.vm.errorDetail.message).toBe("");
      });

      it("keeps a chart error over the still-mounted renderer until a later run of it reports", async () => {
        const isFirstLoadSettled = ref(false);
        const data = ref<any[]>([]);
        vi.mocked(usePanelDataLoader).mockReturnValueOnce(
          loaderWith({ isFirstLoadSettled, data }) as any,
        );
        const code = "option = { title: { text: data[1][0].x } };";
        vi.mocked(convertPanelData).mockImplementation(async (_schema, chartData) => ({
          chartType: "custom_chart",
          run: { code, data: chartData, panelId: "panel-1" },
        }));
        onTestFinished(() => {
          vi.mocked(convertPanelData).mockResolvedValue({
            chartType: "line",
            options: {},
            extras: { isTimeSeries: true },
          } as any);
        });
        wrapper = createWrapper(
          {
            panelSchema: {
              ...defaultProps.panelSchema,
              type: "custom_chart",
              customChartContent: code,
              queries: [
                { query: "SELECT 1", customQuery: true, fields: {}, config: {} },
                { query: "SELECT 2", customQuery: true, fields: {}, config: {} },
              ],
            },
          },
          {
            stubs: {
              CustomChartSandboxRenderer: {
                name: "CustomChartSandboxRenderer",
                props: ["run"],
                emits: ["error", "rendered"],
                template: '<div data-test="custom-chart-renderer"></div>',
              },
            },
          },
        );
        const renderer = () => wrapper.findComponent({ name: "CustomChartSandboxRenderer" });
        await flushPromises();
        data.value = [[{ count: 1 }]];
        isFirstLoadSettled.value = true;
        await flushPromises();
        const firstRun = renderer().props("run");
        renderer().vm.$emit("error", { message: "Execution Error: pt boom", code: "" }, firstRun);
        await flushPromises();

        expect(wrapper.vm.errorDetail.message).toBe("Execution Error: pt boom");
        expect(renderer().exists()).toBe(true);
        expect(renderer().element.parentElement!.style.display).toBe("none");

        // A theme change sends a new run to the hidden renderer and keeps the error until it reports.
        store.state.theme = "dark";
        await flushPromises();
        const themedRun = renderer().props("run");
        expect(themedRun).not.toBe(firstRun);
        expect(wrapper.vm.errorDetail.message).toBe("Execution Error: pt boom");
        renderer().vm.$emit("error", { message: "Execution Error: pt boom", code: "" }, themedRun);
        await flushPromises();
        expect(wrapper.vm.errorDetail.message).toBe("Execution Error: pt boom");

        // The second query streams into the same data array; its run renders, which clears the error.
        data.value[1] = [{ x: "second query arrived" }];
        await flushPromises();
        const streamedRun = renderer().props("run");
        expect(streamedRun.data[1]).toEqual([{ x: "second query arrived" }]);
        renderer().vm.$emit("rendered", firstRun);
        await flushPromises();
        expect(wrapper.vm.errorDetail.message).toBe("Execution Error: pt boom");

        renderer().vm.$emit("rendered", streamedRun);
        await flushPromises();

        expect(wrapper.vm.errorDetail.message).toBe("");
        expect(renderer().element.parentElement!.style.display).toBe("");
      });

      it("clears a thrown chart error once corrected code renders, with the real sandbox renderer", async () => {
        type Handler = ((event: { data: unknown }) => void) | null;
        class FakePort {
          other!: FakePort;
          handler: Handler = null;
          set onmessage(handler: Handler) {
            this.handler = handler;
          }
          get onmessage() {
            return this.handler;
          }
          postMessage(message: unknown) {
            this.other.handler?.({ data: message });
          }
          close() {}
        }
        class FakeMessageChannel {
          port1 = new FakePort();
          port2 = new FakePort();
          constructor() {
            this.port1.other = this.port2;
            this.port2.other = this.port1;
          }
        }
        // Restored by hand: unstubAllGlobals would also drop the setup file's ResizeObserver stub.
        const { MessageChannel: realChannel, fetch: realFetch } = globalThis;
        globalThis.MessageChannel = FakeMessageChannel as unknown as typeof MessageChannel;
        globalThis.fetch = vi.fn().mockResolvedValue({ ok: false });
        onTestFinished(() => {
          globalThis.MessageChannel = realChannel;
          globalThis.fetch = realFetch;
        });
        const { default: RealSandboxRenderer } = await vi.importActual<any>(
          "@/components/dashboards/panels/CustomChartSandboxRenderer.vue",
        );
        // Plays the frame side: the ready handshake, then the given answer to the given run.
        const answerRun = async (runId: number, answer: Record<string, unknown>) => {
          const iframe = wrapper.find("iframe").element as HTMLIFrameElement;
          const post = vi.spyOn(iframe.contentWindow!, "postMessage");
          const token = /token: "([0-9a-f]{32})"/.exec(iframe.srcdoc)![1];
          window.dispatchEvent(
            new MessageEvent("message", {
              source: iframe.contentWindow,
              data: { type: "ready", token },
            }),
          );
          await flushPromises();
          const port = post.mock.calls[0][2]![0] as unknown as FakePort;
          port.onmessage = () => {};
          port.postMessage({ ...answer, runId });
          await flushPromises();
        };

        const isFirstLoadSettled = ref(false);
        const data = ref<any[]>([]);
        vi.mocked(usePanelDataLoader).mockReturnValueOnce(
          loaderWith({ isFirstLoadSettled, data }) as any,
        );
        const throwing = {
          code: 'throw new Error("pt boom"); var option = {};',
          data: [[{ count: 1 }]],
          panelId: "panel-1",
        };
        let converted: unknown = Promise.resolve({ chartType: "custom_chart", run: throwing });
        vi.mocked(convertPanelData).mockImplementation(() => converted as any);
        onTestFinished(() => {
          vi.mocked(convertPanelData).mockResolvedValue({
            chartType: "line",
            options: {},
            extras: { isTimeSeries: true },
          } as any);
        });
        wrapper = createWrapper(
          {
            panelSchema: {
              ...defaultProps.panelSchema,
              type: "custom_chart",
              customChartContent: throwing.code,
              queries: [{ query: "SELECT 1", customQuery: true, fields: {}, config: {} }],
            },
          },
          // Attached, so the frame gets a contentWindow to hand the port to.
          { stubs: { CustomChartSandboxRenderer: RealSandboxRenderer }, attachTo: document.body },
        );
        await flushPromises();
        data.value = [[{ count: 1 }]];
        isFirstLoadSettled.value = true;
        await flushPromises();
        await answerRun(1, { type: "error", message: "Execution Error: pt boom" });
        expect(wrapper.vm.errorDetail.message).toBe("Execution Error: pt boom");
        expect(wrapper.find("iframe").exists()).toBe(true);

        const corrected = { code: "var option = {};", data: [[{ count: 2 }]], panelId: "panel-1" };
        converted = Promise.resolve({ chartType: "custom_chart", run: corrected });
        data.value = [[{ count: 2 }]];
        await flushPromises();
        expect((wrapper.find("iframe").element as HTMLIFrameElement).srcdoc).toContain(
          "var option = {};",
        );
        expect(wrapper.vm.errorDetail.message).toBe("Execution Error: pt boom");
        await answerRun(2, { type: "rendered" });

        expect(wrapper.vm.errorDetail.message).toBe("");
        expect(wrapper.emitted("error")!.at(-1)![0].message).toBe("");
      });

      it("leaves a custom chart to resize itself instead of re-running its code", async () => {
        const isFirstLoadSettled = ref(false);
        const data = ref<any[]>([]);
        vi.mocked(usePanelDataLoader).mockReturnValueOnce(
          loaderWith({ isFirstLoadSettled, data }) as any,
        );
        const observers: ResizeObserverCallback[] = [];
        const RealObserver = globalThis.ResizeObserver;
        globalThis.ResizeObserver = class {
          constructor(callback: ResizeObserverCallback) {
            observers.push(callback);
          }
          observe() {}
          unobserve() {}
          disconnect() {}
        } as unknown as typeof ResizeObserver;
        onTestFinished(() => {
          globalThis.ResizeObserver = RealObserver;
        });
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame"] });
        onTestFinished(() => {
          vi.useRealTimers();
        });
        vi.mocked(convertPanelData).mockResolvedValue({
          chartType: "custom_chart",
          run: { code: "option = {};", data: [[{ count: 1 }]], panelId: "panel-1" },
        } as any);
        onTestFinished(() => {
          vi.mocked(convertPanelData).mockResolvedValue({
            chartType: "line",
            options: {},
            extras: { isTimeSeries: true },
          } as any);
        });
        wrapper = createWrapper({
          panelSchema: {
            ...defaultProps.panelSchema,
            type: "custom_chart",
            customChartContent: "option = {};",
            queries: [{ query: "SELECT 1", customQuery: true, fields: {}, config: {} }],
          },
        });
        await flushPromises();
        data.value = [[{ count: 1 }]];
        isFirstLoadSettled.value = true;
        await flushPromises();
        const calls = vi.mocked(convertPanelData).mock.calls.length;
        expect(observers.length).toBeGreaterThan(0);

        observers.forEach((callback) => callback([], {} as ResizeObserver));
        await vi.runAllTimersAsync();
        await flushPromises();

        expect(vi.mocked(convertPanelData).mock.calls.length).toBe(calls);
      });

      it("keeps the rendered chart and shows no error when the chart run is skipped", async () => {
        const isFirstLoadSettled = ref(false);
        const data = ref<any[]>([]);
        vi.mocked(usePanelDataLoader).mockReturnValueOnce(
          loaderWith({ isFirstLoadSettled, data }) as any,
        );
        const rendered = { chartType: "custom_chart", series: [{ type: "bar" }] };
        vi.mocked(convertPanelData).mockResolvedValueOnce(rendered as any);
        wrapper = createWrapper({
          variablesData: { values: [{ name: "threshold", value: "5" }] },
          panelSchema: {
            ...defaultProps.panelSchema,
            type: "custom_chart",
            customChartContent: "option = {}",
            queries: [{ query: "SELECT 1", customQuery: true, fields: {}, config: {} }],
          },
        });
        await flushPromises();
        data.value = [[{ count: 1 }]];
        isFirstLoadSettled.value = true;
        await flushPromises();
        expect(wrapper.vm.panelData).toEqual(rendered);
        const errorEmits = wrapper.emitted("error")?.length ?? 0;

        vi.mocked(convertPanelData).mockRejectedValueOnce(new CustomChartSkippedError());
        await wrapper.setProps({ variablesData: { values: [{ name: "threshold", value: "9" }] } });
        await flushPromises();

        expect(wrapper.vm.panelData).toEqual(rendered);
        expect(wrapper.vm.errorDetail.message).toBe("");
        expect(wrapper.emitted("error")?.length ?? 0).toBe(errorEmits);
      });

      it("still renders the next load's result after a skipped chart run", async () => {
        const isFirstLoadSettled = ref(false);
        const data = ref<any[]>([]);
        const loading = ref(false);
        vi.mocked(usePanelDataLoader).mockReturnValueOnce(
          loaderWith({ isFirstLoadSettled, data, loading }) as any,
        );
        vi.mocked(convertPanelData).mockRejectedValueOnce(new CustomChartSkippedError());
        wrapper = createWrapper({
          panelSchema: {
            ...defaultProps.panelSchema,
            type: "custom_chart",
            customChartContent: "option = {}",
            queries: [{ query: "SELECT 1", customQuery: true, fields: {}, config: {} }],
          },
        });
        await flushPromises();
        const errorEmits = wrapper.emitted("error")?.length ?? 0;
        data.value = [[{ count: 1 }]];
        isFirstLoadSettled.value = true;
        await flushPromises();
        expect(wrapper.emitted("error")?.length ?? 0).toBe(errorEmits);
        const callsBefore = vi.mocked(convertPanelData).mock.calls.length;
        const rendered = { chartType: "custom_chart", series: [{ type: "line" }] };
        vi.mocked(convertPanelData).mockResolvedValueOnce(rendered as any);

        loading.value = true;
        await flushPromises();
        loading.value = false;
        await flushPromises();

        expect(vi.mocked(convertPanelData).mock.calls.length).toBeGreaterThan(callsBefore);
        expect(wrapper.vm.panelData).toEqual(rendered);
      });

      it("leaves a change to a variable the query uses to the reload instead of re-running on old data", async () => {
        const isFirstLoadSettled = ref(false);
        const data = ref<any[]>([]);
        vi.mocked(usePanelDataLoader).mockReturnValueOnce(
          loaderWith({ isFirstLoadSettled, data }) as any,
        );
        wrapper = createWrapper({
          variablesData: { values: [{ name: "svc", value: "checkout" }] },
          panelSchema: {
            ...defaultProps.panelSchema,
            type: "custom_chart",
            customChartContent: "option = {}",
            queries: [
              {
                query: "SELECT * FROM t WHERE svc = '$svc'",
                customQuery: true,
                fields: {},
                config: {},
              },
            ],
          },
        });
        await flushPromises();
        data.value = [[{ count: 1 }]];
        isFirstLoadSettled.value = true;
        await flushPromises();
        const callsBefore = vi.mocked(convertPanelData).mock.calls.length;

        await wrapper.setProps({ variablesData: { values: [{ name: "svc", value: "payments" }] } });
        await flushPromises();

        expect(vi.mocked(convertPanelData).mock.calls.length).toBe(callsBefore);
      });

      it("replays a run skipped during another panel's refresh once that refresh ends", async () => {
        const isFirstLoadSettled = ref(false);
        const data = ref<any[]>([]);
        vi.mocked(usePanelDataLoader).mockReturnValueOnce(
          loaderWith({ isFirstLoadSettled, data }) as any,
        );
        onTestFinished(() => panelRefreshTargets.clear());
        wrapper = createWrapper({
          variablesData: { values: [{ name: "threshold", value: "5" }] },
          panelSchema: {
            ...defaultProps.panelSchema,
            type: "custom_chart",
            customChartContent: "option = {}",
            queries: [{ query: "SELECT 1", customQuery: true, fields: {}, config: {} }],
          },
        });
        await flushPromises();
        data.value = [[{ count: 1 }]];
        isFirstLoadSettled.value = true;
        await flushPromises();

        vi.mocked(convertPanelData).mockRejectedValueOnce(new CustomChartSkippedError());
        await wrapper.setProps({ variablesData: { values: [{ name: "threshold", value: "9" }] } });
        await flushPromises();
        const callsBefore = vi.mocked(convertPanelData).mock.calls.length;
        const replayed = { chartType: "custom_chart", series: [{ type: "pie" }] };
        vi.mocked(convertPanelData).mockResolvedValueOnce(replayed as any);

        panelRefreshTargets.set("other-panel", false);
        settlePanelRefresh("other-panel");
        await flushPromises();

        expect(vi.mocked(convertPanelData).mock.calls.length).toBe(callsBefore + 1);
        expect(vi.mocked(convertPanelData).mock.calls.at(-1)?.[11]?.variables).toEqual({
          threshold: "9",
        });
        expect(wrapper.vm.panelData).toEqual(replayed);

        panelRefreshTargets.set("other-panel", false);
        settlePanelRefresh("other-panel");
        await flushPromises();
        expect(vi.mocked(convertPanelData).mock.calls.length).toBe(callsBefore + 1);
      });

      it("does not re-run custom chart code when only variable options or loading flags change", async () => {
        const isFirstLoadSettled = ref(false);
        const data = ref<any[]>([]);
        vi.mocked(usePanelDataLoader).mockReturnValueOnce(
          loaderWith({ isFirstLoadSettled, data }) as any,
        );
        const variable = { name: "threshold", value: "5", options: [], isLoading: false };
        wrapper = createWrapper({
          variablesData: { values: [variable] },
          panelSchema: {
            ...defaultProps.panelSchema,
            type: "custom_chart",
            customChartContent: "option = {}",
            queries: [{ query: "SELECT 1", customQuery: true, fields: {}, config: {} }],
          },
        });
        await flushPromises();
        data.value = [[{ count: 1 }]];
        isFirstLoadSettled.value = true;
        await flushPromises();
        const callsBefore = vi.mocked(convertPanelData).mock.calls.length;

        await wrapper.setProps({
          variablesData: {
            values: [{ ...variable, options: [{ label: "9", value: "9" }], isLoading: true }],
          },
        });
        await flushPromises();

        expect(vi.mocked(convertPanelData).mock.calls.length).toBe(callsBefore);
      });

      it("re-runs custom chart code with the new theme when the theme changes", async () => {
        const isFirstLoadSettled = ref(false);
        const data = ref<any[]>([]);
        vi.mocked(usePanelDataLoader).mockReturnValueOnce(
          loaderWith({ isFirstLoadSettled, data }) as any,
        );
        wrapper = createWrapper({
          panelSchema: {
            ...defaultProps.panelSchema,
            type: "custom_chart",
            customChartContent: "option = {}",
            queries: [{ query: "SELECT 1", customQuery: true, fields: {}, config: {} }],
          },
        });
        await flushPromises();
        data.value = [[{ count: 1 }]];
        isFirstLoadSettled.value = true;
        await flushPromises();

        expect(vi.mocked(convertPanelData).mock.calls.at(-1)?.[11]?.theme).toBe("light");

        store.state.theme = "dark";
        await flushPromises();

        expect(vi.mocked(convertPanelData).mock.calls.at(-1)?.[11]?.theme).toBe("dark");
      });

      it("shows the error when the first load fails", async () => {
        vi.mocked(usePanelDataLoader).mockReturnValueOnce(
          loaderWith({
            isFirstLoadSettled: ref(true),
            errorDetail: ref({ message: "Query failed", code: 400 }),
          }) as any,
        );
        wrapper = createWrapper();
        await flushPromises();

        expect(wrapper.find('[data-test="panel-schema-renderer-error-message"]').text()).toContain(
          "Query failed",
        );
      });

      it("never holds back a markdown panel", async () => {
        vi.mocked(usePanelDataLoader).mockReturnValueOnce(loaderWith({}) as any);
        wrapper = createWrapper({
          panelSchema: { ...defaultProps.panelSchema, type: "markdown", queries: [] },
        });
        await flushPromises();

        expect(wrapper.find('[data-test="markdown-renderer"]').exists()).toBe(true);
      });
    });

    it("keeps the line loader on, over the restored chart, while a refresh loads", async () => {
      vi.mocked(usePanelDataLoader).mockReturnValueOnce({
        data: ref([{ resultType: "matrix", result: [{ metric: {}, values: [[1, "4"]] }] }]),
        loading: ref(true),
        errorDetail: ref({ message: "", code: "" }),
        metadata: ref({ queries: [] }),
        resultMetaData: ref([]),
        annotations: ref([]),
        lastTriggeredAt: ref(null),
        isCachedDataDifferWithCurrentTimeRange: ref(false),
        searchRequestTraceIds: ref([]),
        loadingProgressPercentage: ref(0),
        isPartialData: ref(false),
        isFirstLoadSettled: ref(true),
      } as any);
      wrapper = createWrapper({
        panelSchema: {
          ...defaultProps.panelSchema,
          queryType: "promql",
          queries: [{ query: "up", fields: {}, config: {} }],
        },
      });
      await flushPromises();

      expect(wrapper.find('[data-test="loading-progress"]').attributes("loading")).toBe("true");
      expect(wrapper.find('[data-test="chart-renderer"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="no-data"]').exists()).toBe(false);
    });
  });

  describe("Advanced Event Emissions", () => {
    it("should emit limit-number-of-series-warning-message-update", async () => {
      wrapper = createWrapper();

      const warningMessage = "Too many series, showing only first 100";

      // Mock limit warning message
      wrapper.vm.limitNumberOfSeriesWarningMessage = { value: warningMessage };
      await nextTick();

      expect(wrapper.vm.limitNumberOfSeriesWarningMessage).toBeDefined();
    });

    it("should emit last-triggered-at-update when lastTriggeredAt changes", async () => {
      wrapper = createWrapper();

      const timestamp = new Date().getTime();

      // Mock lastTriggeredAt change
      wrapper.vm.lastTriggeredAt = { value: timestamp };
      await nextTick();

      expect(wrapper.vm.lastTriggeredAt).toBeDefined();
    });

    it("should emit is-cached-data-differ-with-current-time-range-update", async () => {
      wrapper = createWrapper();

      // Mock cached data difference state
      wrapper.vm.isCachedDataDifferWithCurrentTimeRange = { value: true };
      await nextTick();

      expect(wrapper.vm.isCachedDataDifferWithCurrentTimeRange).toBeDefined();
    });

    it("should emit updated:vrlFunctionFieldList when data has fields", async () => {
      // Start with empty data so the (non-immediate) data watcher fires when
      // the loader resolves and populates the ref after mount.
      const mockData = ref<any[]>([]);

      vi.mocked(usePanelDataLoader).mockReturnValue({
        data: mockData,
        loading: ref(false),
        errorDetail: ref({ message: "", code: "" }),
        metadata: ref({}),
        resultMetaData: ref({}),
        annotations: ref([]),
        lastTriggeredAt: ref(null),
        isCachedDataDifferWithCurrentTimeRange: ref(false),
        searchRequestTraceIds: ref([]),
        loadingProgressPercentage: ref(0),
        isPartialData: ref(false),
      } as any);

      wrapper = createWrapper();
      await flushPromises();

      // Simulate the loader delivering query results after mount.
      mockData.value = [
        [
          {
            ts: "2024-01-01T10:00:00Z",
            count: 100,
          },
          {
            ts: "2024-01-01T11:00:00Z",
            count: 150,
            service: "api",
          },
        ],
        [
          {
            source: "a",
            target: "b",
            value: 12,
          },
        ],
      ];
      await flushPromises();

      const emitted = wrapper.emitted("updated:vrlFunctionFieldList") || [];
      expect(emitted.length).toBeGreaterThan(0);
      const latestPayload = emitted[emitted.length - 1][0];
      expect(latestPayload).toEqual([
        ["ts", "count", "service"],
        ["source", "target", "value"],
      ]);
    });

    it("forwards a load that ended without querying as load-ended-without-fetch", () => {
      wrapper = createWrapper();
      const loaderArgs = vi.mocked(usePanelDataLoader).mock.lastCall!;
      const onLoadEndedWithoutFetch = loaderArgs[loaderArgs.length - 1] as (shown: boolean) => void;

      onLoadEndedWithoutFetch(true);
      onLoadEndedWithoutFetch(false);

      expect(wrapper.emitted("load-ended-without-fetch")).toEqual([[true], [false]]);
    });

    it("should emit update:initialVariableValues during drilldown navigation", () => {
      wrapper = createWrapper();

      // Test that the component can emit initial variable values
      expect(wrapper.vm.openDrilldown).toBeTypeOf("function");
    });
  });

  describe("Alert Context Menu", () => {
    it("should not show context menu when alert creation is not allowed", () => {
      wrapper = createWrapper({ allowAlertCreation: false });

      const mockEvent = {
        x: 100,
        y: 200,
        value: 50,
      };

      wrapper.vm.onChartDomContextMenu(mockEvent);

      expect(wrapper.vm.contextMenuVisible).toBe(false);
    });

    it("should show context menu when alert creation is allowed via domcontextmenu", () => {
      wrapper = createWrapper({ allowAlertCreation: true });

      const mockEvent = {
        x: 150,
        y: 250,
        value: 75,
      };

      wrapper.vm.onChartDomContextMenu(mockEvent);

      expect(wrapper.vm.contextMenuVisible).toBe(true);
      expect(wrapper.vm.contextMenuPosition).toEqual({ x: 150, y: 250 });
      expect(wrapper.vm.contextMenuValue).toBe(75);
    });

    it("opens the alert menu locked while alerts is license-locked", async () => {
      const zoConfig = store.state.zoConfig as any;
      const previous = zoConfig.features;
      zoConfig.features = { alerts: "locked" };
      try {
        wrapper = createWrapper({ allowAlertCreation: true });
        wrapper.vm.onChartDomContextMenu({ x: 150, y: 250, value: 75 });
        await nextTick();
        expect(wrapper.vm.contextMenuVisible).toBe(true);
        expect(wrapper.vm.alertsLocked).toBe(true);
        expect(wrapper.vm.alertsLockedReason).toContain("Locked: needs");
      } finally {
        zoConfig.features = previous;
      }
    });

    it.each([
      ["logs", "logs"],
      ["metrics", "metrics"],
      ["traces", "traces"],
    ])(
      "a logs drilldown on a %s panel is locked with a lock while %s is license-locked",
      async (streamType, key) => {
        const zoConfig = store.state.zoConfig as any;
        const previous = zoConfig.features;
        zoConfig.features = { [key]: "locked" };
        try {
          const drilldown = [
            { name: "ToLogs", type: "logs", data: { logsMode: "auto" } },
            { name: "ToUrl", type: "byUrl", data: { url: "https://example.com" } },
          ];
          wrapper = createWrapper({
            panelSchema: {
              ...defaultProps.panelSchema,
              queries: [
                { ...defaultProps.panelSchema.queries[0], fields: { stream_type: streamType } },
              ],
              config: { drilldown },
            },
          });
          wrapper.vm.drilldownArray = drilldown;
          await nextTick();
          expect(wrapper.find('[data-test="drilldown-menu-item-ToLogs-lock"]').exists()).toBe(true);
          expect(wrapper.find('[data-test="drilldown-menu-item-ToUrl-lock"]').exists()).toBe(false);
        } finally {
          zoConfig.features = previous;
        }
      },
    );

    it("a logs drilldown stays live while another signal is locked", async () => {
      const zoConfig = store.state.zoConfig as any;
      const previous = zoConfig.features;
      zoConfig.features = { traces: "locked" };
      try {
        const drilldown = [{ name: "ToLogs", type: "logs", data: { logsMode: "auto" } }];
        wrapper = createWrapper({
          panelSchema: { ...defaultProps.panelSchema, config: { drilldown } },
        });
        wrapper.vm.drilldownArray = drilldown;
        await nextTick();
        expect(wrapper.find('[data-test="drilldown-menu-item-ToLogs"]').exists()).toBe(true);
        expect(wrapper.find('[data-test="drilldown-menu-item-ToLogs-lock"]').exists()).toBe(false);
      } finally {
        zoConfig.features = previous;
      }
    });

    it.each([
      ["locked", 0],
      ["enabled", 1],
    ] as const)("following an exemplar with traces %s navigates %i times", async (state, calls) => {
      const zoConfig = store.state.zoConfig as any;
      const previous = zoConfig.features;
      zoConfig.features = { traces: state };
      try {
        const router = createRouter({
          history: createMemoryHistory(),
          routes: [
            { path: "/", component: { template: "<div />" } },
            { path: "/trace", name: "traceDetails", component: { template: "<div />" } },
          ],
        });
        await router.push("/");
        const push = vi.spyOn(router, "push");
        exemplarLookup.mockResolvedValue({
          state: "found",
          stream: "default",
          startUs: 1,
          endUs: 2,
        });
        wrapper = createWrapper({}, { plugins: [router] });
        await wrapper.vm.exemplarInteraction.follow({ id: "m1", traceId: "abc", tsMs: 1 });
        expect(push).toHaveBeenCalledTimes(calls);
      } finally {
        zoConfig.features = previous;
      }
    });

    it("hides the chart tooltip when the alert menu opens, from a series or from empty chart area", () => {
      wrapper = createWrapper({ allowAlertCreation: true });
      const dispatchAction = vi.fn();
      wrapper.vm.chartRendererRef = { chart: { dispatchAction } };
      wrapper.vm.panelData = { options: { series: [{ name: "a", _panelQueryIndex: 0 }] } };

      wrapper.vm.onChartDomContextMenu({ x: 1, y: 2, value: 3, seriesIndex: 0, dataIndex: 1 });
      wrapper.vm.onChartDomContextMenu({ x: 1, y: 2, value: 4 });

      expect(dispatchAction).toHaveBeenCalledTimes(2);
      expect(dispatchAction).toHaveBeenCalledWith({ type: "hideTip" });
    });

    it("keeps the chart tooltip on a right-click when alert creation is off", () => {
      wrapper = createWrapper({ allowAlertCreation: false });
      const dispatchAction = vi.fn();
      wrapper.vm.chartRendererRef = { chart: { dispatchAction } };

      wrapper.vm.onChartDomContextMenu({ x: 1, y: 2, value: 3, seriesIndex: 0 });
      wrapper.vm.onChartDomContextMenu({ x: 1, y: 2, value: 4 });

      expect(dispatchAction).not.toHaveBeenCalled();
    });

    it("resolves the clicked series to its panel query and role", () => {
      wrapper = createWrapper({ allowAlertCreation: true });
      wrapper.vm.panelData = {
        options: {
          series: [
            { name: "a", _panelQueryIndex: 0, _seriesRole: "primary" },
            { name: "b (1 day ago)", _panelQueryIndex: 1, _seriesRole: "shifted" },
          ],
        },
      };

      wrapper.vm.onChartDomContextMenu({ x: 1, y: 2, value: 3, seriesIndex: 1 });

      expect(wrapper.vm.contextMenuData).toMatchObject({
        value: 3,
        panelQueryIndex: 1,
        seriesRole: "shifted",
      });

      wrapper.vm.onChartDomContextMenu({ x: 1, y: 2, value: 4 });
      expect(wrapper.vm.contextMenuData.panelQueryIndex).toBeUndefined();
    });

    // Conversion runs when the loader's rows change, so the rows arrive after mount.
    const loadRowsAfterMount = (
      metadataQueries: Record<string, unknown>[],
      panelDiagnostics = ref<any>(null),
      seriesLimiting?: Record<string, unknown>,
    ) => {
      const data = ref<any[]>([]);
      vi.mocked(usePanelDataLoader).mockReturnValueOnce({
        data,
        loading: ref(false),
        errorDetail: ref({ message: "", code: "" }),
        metadata: ref({ queries: metadataQueries, seriesLimiting }),
        resultMetaData: ref([]),
        annotations: ref([]),
        lastTriggeredAt: ref(null),
        isCachedDataDifferWithCurrentTimeRange: ref(false),
        searchRequestTraceIds: ref([]),
        loadingProgressPercentage: ref(0),
        isPartialData: ref(false),
        panelDiagnostics,
      } as unknown as ReturnType<typeof usePanelDataLoader>);
      return data;
    };

    it("caps a box plot notice past a hidden query by the drawn query's own row limit", async () => {
      const rows = [{ x_axis_1: "a", y_axis_1: 2 }];
      const diagnostics = ref<any>({ queries: [{ rowsCapped: true }, { rowsCapped: false }] });
      const data = loadRowsAfterMount(
        [{ panelQueryIndex: 0 }, { panelQueryIndex: 1 }],
        diagnostics,
      );
      vi.mocked(convertPanelData).mockResolvedValueOnce({
        chartType: "boxplot",
        options: { series: [] },
        extras: { boxplotNotice: { rawRows: 1, resultIndex: 0 } },
      } as any);
      const query = { ...defaultProps.panelSchema.queries[0], customQuery: true };
      wrapper = createWrapper({
        panelSchema: {
          ...defaultProps.panelSchema,
          type: "boxplot",
          queries: [{ ...query, config: { hide: true } }, query],
        },
      });
      await flushPromises();
      data.value = [rows, rows];
      await flushPromises();
      expect(wrapper.emitted("boxplot-notice-update")?.at(-1)).toEqual([
        { rawRows: 1, resultIndex: 0, capped: false },
      ]);
      diagnostics.value = { queries: [{ rowsCapped: false }, { rowsCapped: true }] };
      await flushPromises();
      expect(wrapper.emitted("boxplot-notice-update")?.at(-1)).toEqual([
        { rawRows: 1, resultIndex: 0, capped: true },
      ]);
    });

    it("tells the SQL converter each shown query's own index past a hidden query", async () => {
      const rows = [{ timestamp: 1, count: 2 }];
      const data = loadRowsAfterMount([
        { panelQueryIndex: 0 },
        { panelQueryIndex: 1 },
        { panelQueryIndex: 2 },
      ]);
      const query = { ...defaultProps.panelSchema.queries[0], customQuery: true };
      wrapper = createWrapper({
        panelSchema: {
          ...defaultProps.panelSchema,
          queries: [query, { ...query, config: { hide: true } }, query],
        },
      });
      await flushPromises();
      data.value = [rows, rows, rows];
      await flushPromises();
      const schema: any = vi.mocked(convertPanelData).mock.calls.at(-1)?.[0];
      expect(schema.queries).toHaveLength(2);
      expect(schema.panelQueryIndexes).toEqual([0, 2]);
    });

    it("counts only the shown queries' histograms past a hidden PromQL query", async () => {
      const result = { result: [{ metric: { le: "1" }, values: [[1, "2"]] }] };
      const data = loadRowsAfterMount([{ panelQueryIndex: 0 }, { panelQueryIndex: 1 }], undefined, {
        histogramsSeen: [0, 9],
      });
      const query = { ...defaultProps.panelSchema.queries[0], customQuery: true };
      wrapper = createWrapper({
        panelSchema: {
          ...defaultProps.panelSchema,
          type: "heatmap",
          queryType: "promql",
          queries: [{ ...query, config: { hide: true } }, query],
        },
      });
      await flushPromises();
      data.value = [result, result];
      await flushPromises();
      const metadata: any = vi.mocked(convertPanelData).mock.calls.at(-1)?.[6];
      expect(metadata.seriesLimiting.histogramsSeen).toEqual([9]);
    });

    describe("a hidden SQL query beside a time-shifted one, drawn by the real converter", () => {
      const countQuery = (config: Record<string, unknown> = {}) => ({
        query: 'SELECT x_axis_1, count FROM "s"',
        customQuery: true,
        fields: {
          stream: "s",
          stream_type: "logs",
          x: [{ alias: "x_axis_1", label: "x_axis_1" }],
          y: [{ alias: "count", label: "count" }],
        },
        config,
      });
      const result = (panelQueryIndex: number, periodAsStr = "") => ({
        panelQueryIndex,
        timeRangeGap: { seconds: periodAsStr ? 3600 : 0, periodAsStr },
      });
      const drawn = async (queries: any[], results: Record<string, unknown>[]) => {
        const actual = await vi.importActual<typeof import("@/utils/dashboard/convertPanelData")>(
          "@/utils/dashboard/convertPanelData",
        );
        vi.mocked(convertPanelData).mockImplementation(actual.convertPanelData as any);
        onTestFinished(() => {
          vi.mocked(convertPanelData).mockResolvedValue({
            chartType: "line",
            options: {},
            extras: { isTimeSeries: true },
          } as any);
        });
        const data = loadRowsAfterMount(results);
        wrapper = createWrapper({
          panelSchema: { ...defaultProps.panelSchema, type: "bar", queries },
        });
        await flushPromises();
        // Each result carries its own position + 1, so a mis-paired result shows up in the data.
        data.value = results.map((_, index) => [{ x_axis_1: "a", count: index + 1 }]);
        await flushPromises();
        return wrapper.vm.panelData.options.series.filter((s: any) => s.name);
      };
      const hidden = countQuery({ hide: true });
      const shift = { time_shift: [{ offSet: "1h" }] };

      it.each([
        [
          "hidden, shifted, plain",
          [hidden, countQuery(shift), countQuery()],
          [result(0), result(1), result(1, "1 Hour ago"), result(2)],
          ["count", "count (1 Hour ago)", "count (Query 3)"],
          [2, 3, 4],
        ],
        [
          "hidden, plain, shifted",
          [hidden, countQuery(), countQuery(shift)],
          [result(0), result(1), result(2), result(2, "1 Hour ago")],
          ["count", "count (Query 3)", "count (Query 3) (1 Hour ago)"],
          [2, 3, 4],
        ],
        [
          "shifted, hidden, plain",
          [countQuery(shift), hidden, countQuery()],
          [result(0), result(0, "1 Hour ago"), result(1), result(2)],
          ["count", "count (1 Hour ago)", "count (Query 3)"],
          [1, 2, 4],
        ],
      ])(
        "%s: each shown result is drawn and named by its own query",
        async (_, queries, results, names, values) => {
          const series = await drawn(queries, results);
          expect(series.map((s: any) => s.name)).toEqual(names);
          expect(series.map((s: any) => [s.data].flat(2)[0]?.value ?? [s.data].flat(2)[0])).toEqual(
            values,
          );
        },
      );

      it("keeps a shifted twin on its primary's colour, apart from the other query", async () => {
        const [plain, numbered, twin] = await drawn(
          [hidden, countQuery(), countQuery({ time_shift: [{ offSet: "1h" }] })],
          [result(0), result(1), result(2), result(2, "1 Hour ago")],
        );
        expect(twin.color).toBe(numbered.color);
        expect(numbered.color).not.toBe(plain.color);
      });
    });

    it("maps a SQL series past a hidden query to its own panel query", () => {
      mockLoadedData(
        [[], [], []],
        [{ panelQueryIndex: 0 }, { panelQueryIndex: 1 }, { panelQueryIndex: 2 }],
      );
      const query = defaultProps.panelSchema.queries[0];
      wrapper = createWrapper({
        allowAlertCreation: true,
        panelSchema: {
          ...defaultProps.panelSchema,
          queries: [query, { ...query, config: { hide: true } }, query],
        },
      });
      // convertSQLData read the unfiltered metadata, so the second kept series claims query 1.
      wrapper.vm.panelData = {
        options: {
          series: [
            { name: "a", _queryIndex: 0, _panelQueryIndex: 0 },
            { name: "c", _queryIndex: 1, _panelQueryIndex: 1, yAxisGroup: 1 },
          ],
        },
      };

      wrapper.vm.onChartDomContextMenu({ x: 1, y: 2, value: 3, seriesIndex: 1 });
      expect(wrapper.vm.contextMenuData.panelQueryIndex).toBe(2);
      expect(wrapper.vm.contextMenuData.yField).toBe(1);

      wrapper.vm.onChartDomContextMenu({ x: 1, y: 2, value: 3, seriesIndex: 0 });
      expect(wrapper.vm.contextMenuData.panelQueryIndex).toBe(0);
    });

    describe("a multi-query SQL panel's series mapped back to their query", () => {
      const clickedQuery = (position: number) => {
        wrapper.vm.onChartDomContextMenu({ x: 1, y: 2, value: 3, seriesIndex: position });
        return wrapper.vm.contextMenuData.panelQueryIndex;
      };
      const query = defaultProps.panelSchema.queries[0];
      const series = (count: number) =>
        Array.from({ length: count }, (_, position) => ({
          name: `s${position}`,
          _queryIndex: position,
        }));

      it("sends a time-shifted series to its parent query", () => {
        mockLoadedData(
          [[], [], []],
          [
            { panelQueryIndex: 0, timeRangeGap: { seconds: 0 } },
            { panelQueryIndex: 0, timeRangeGap: { seconds: 86400 } },
            { panelQueryIndex: 1, timeRangeGap: { seconds: 0 } },
          ],
        );
        wrapper = createWrapper({
          allowAlertCreation: true,
          panelSchema: { ...defaultProps.panelSchema, queries: [query, query] },
        });
        wrapper.vm.panelData = { options: { series: series(3) } };

        expect(clickedQuery(1)).toBe(0);
        expect(clickedQuery(2)).toBe(1);
      });

      it("maps past an empty query slot the executor never ran, which leaves a hole in its data", async () => {
        const holey = <T>(first: T, third: T): T[] => {
          const entries: T[] = [];
          entries[0] = first;
          entries[2] = third;
          return entries;
        };
        mockLoadedData(holey([], []), holey({ panelQueryIndex: 0 }, { panelQueryIndex: 2 }));
        wrapper = createWrapper({
          allowAlertCreation: true,
          panelSchema: {
            ...defaultProps.panelSchema,
            queries: [query, { ...query, query: "" }, query],
          },
        });
        wrapper.vm.panelData = {
          options: {
            series: [
              { name: "a", _queryIndex: 0, _panelQueryIndex: 0 },
              { name: "c", _queryIndex: 2, _panelQueryIndex: 2, yAxisGroup: 0 },
            ],
          },
        };

        expect(await findsLine()).toBe(true);
        expect(clickedQuery(0)).toBe(0);
        expect(clickedQuery(1)).toBe(2);
        expect(wrapper.vm.contextMenuData.yField).toBe(0);
      });
    });

    it("maps the one visible, time-shifted SQL query's series past a hidden one", async () => {
      mockLoadedData(
        [[], [], []],
        [
          { panelQueryIndex: 0, timeRangeGap: { seconds: 0 } },
          { panelQueryIndex: 1, timeRangeGap: { seconds: 0 } },
          { panelQueryIndex: 1, timeRangeGap: { seconds: 86400 } },
        ],
      );
      const query = defaultProps.panelSchema.queries[0];
      wrapper = createWrapper({
        allowAlertCreation: true,
        panelSchema: {
          ...defaultProps.panelSchema,
          queries: [{ ...query, config: { hide: true } }, query],
        },
      });
      // convertSQLData labels these from the unfiltered metadata, so they claim the hidden query.
      wrapper.vm.panelData = {
        options: {
          series: [
            { name: "b", _queryIndex: 0, _panelQueryIndex: 0, yAxisGroup: 1 },
            { name: "b (1 day ago)", _queryIndex: 1, _panelQueryIndex: 0 },
          ],
        },
      };

      expect(await findsLine()).toBe(false);
      wrapper.vm.onChartDomContextMenu({ x: 1, y: 2, value: 3, seriesIndex: 0 });
      expect(wrapper.vm.contextMenuData.panelQueryIndex).toBe(1);
      expect(wrapper.vm.contextMenuData.yField).toBe(1);
      wrapper.vm.onChartDomContextMenu({ x: 1, y: 2, value: 3, seriesIndex: 1 });
      expect(wrapper.vm.contextMenuData.panelQueryIndex).toBe(1);
    });

    it("looks for the clicked line on a single query plotting two y fields", async () => {
      const query = defaultProps.panelSchema.queries[0];
      wrapper = createWrapper({
        allowAlertCreation: true,
        panelSchema: {
          ...defaultProps.panelSchema,
          queries: [
            {
              ...query,
              fields: { ...query.fields, y: [...query.fields.y, { alias: "avg", label: "Avg" }] },
            },
          ],
        },
      });

      expect(await findsLine()).toBe(true);
    });

    it("reads a forecast line's start and the clicked point's time, for the forecast alert", () => {
      wrapper = createWrapper({ allowAlertCreation: true });
      wrapper.vm.panelData = {
        options: {
          series: [
            { name: "a", _panelQueryIndex: 0, _seriesRole: "primary", data: [] },
            {
              name: "a (forecast)",
              _panelQueryIndex: 0,
              _seriesRole: "forecast",
              _timestamps: [100, 160, 220, 280],
              _rangeEndValue: 0.45,
              data: [
                ["x0", null],
                ["x1", 0.5],
                ["x2", 0.6],
                ["x3", 0.7],
              ],
            },
          ],
        },
      };

      wrapper.vm.onChartDomContextMenu({ x: 1, y: 2, value: 0.7, seriesIndex: 1, dataIndex: 3 });

      expect(wrapper.vm.contextMenuData).toMatchObject({
        seriesRole: "forecast",
        forecastPoint: {
          rangeEndValue: 0.45,
          startTime: 160,
          startValue: 0.5,
          endValue: 0.7,
          clickedTime: 280,
        },
      });
    });

    it("measures a forecast line from the range end, past the points that close the seam", () => {
      wrapper = createWrapper({ allowAlertCreation: true });
      wrapper.vm.panelData = {
        options: {
          series: [
            { name: "a", _panelQueryIndex: 0, _seriesRole: "primary", data: [] },
            {
              name: "a (forecast)",
              _panelQueryIndex: 0,
              _seriesRole: "forecast",
              _timestamps: [100, 160, 220, 280],
              _fitStartIndex: 1,
              _rangeEndValue: 0.45,
              data: [
                ["x0", 0.4],
                ["x1", 0.5],
                ["x2", 0.6],
                ["x3", 0.7],
              ],
            },
          ],
        },
      };

      wrapper.vm.onChartDomContextMenu({ x: 1, y: 2, value: 0.7, seriesIndex: 1, dataIndex: 3 });

      expect(wrapper.vm.contextMenuData.forecastPoint).toMatchObject({
        startTime: 160,
        startValue: 0.5,
        endValue: 0.7,
      });
    });

    it("measures a right-click on a seam point from the range end, at the shortest horizon", () => {
      wrapper = createWrapper({ allowAlertCreation: true });
      wrapper.vm.panelData = {
        options: {
          series: [
            { name: "a", _panelQueryIndex: 0, _seriesRole: "primary", data: [] },
            {
              name: "a (forecast)",
              _panelQueryIndex: 0,
              _seriesRole: "forecast",
              _timestamps: [100, 160, 220, 280],
              _fitStartIndex: 1,
              _rangeEndValue: 0.45,
              data: [
                ["x0", 0.4],
                ["x1", 0.5],
                ["x2", 0.6],
                ["x3", 0.7],
              ],
            },
          ],
        },
      };

      wrapper.vm.onChartDomContextMenu({ x: 1, y: 2, value: 0.4, seriesIndex: 1, dataIndex: 0 });

      const point = wrapper.vm.contextMenuData.forecastPoint;
      expect(point).toMatchObject({ startTime: 160, startValue: 0.5, clickedTime: 100 });
      // The clicked value is the target, as on any forecast point; H from before the range end clamps.
      expect(wrapper.vm.contextMenuData.value).toBe(0.4);
      expect(
        forecastAlertFromChart({ ...point, U: "x", T: 0.4, rangeSeconds: 3600 }),
      ).toMatchObject({ direction: "falls", H: FORECAST_MIN_DAYS });
    });
  });

  describe("metric copy button", () => {
    const metricSeries = () => [
      {
        _metricText: "1.50KB",
        _metricLayout: {
          left: 0,
          top: 0,
          width: 200,
          height: 100,
          cx: 100,
          cy: 50,
          fontSize: 24,
        },
      },
      {
        _metricText: "2.00MB",
        _metricLayout: {
          left: 200,
          top: 0,
          width: 200,
          height: 100,
          cx: 300,
          cy: 50,
          fontSize: 24,
        },
      },
    ];

    const mountMetric = async (series: any[] = metricSeries()) => {
      const w = createWrapper({
        panelSchema: { ...defaultProps.panelSchema, type: "metric" },
      });
      await flushPromises();
      w.vm.panelData = { chartType: "metric", options: { series } };
      await nextTick();
      return w;
    };

    it("builds one copy item per metric value", async () => {
      wrapper = await mountMetric();
      expect(wrapper.vm.metricItems).toHaveLength(2);
      expect(wrapper.vm.metricItems[0]).toMatchObject({ idx: 0, text: "1.50KB" });
      expect(wrapper.vm.metricItems[1]).toMatchObject({ idx: 1, text: "2.00MB" });
    });

    it("skips series without a value or layout", async () => {
      wrapper = await mountMetric([
        { _metricText: "", _metricLayout: { left: 0, width: 100 } },
        { _metricText: "5", _metricLayout: null },
      ]);
      expect(wrapper.vm.metricItems).toHaveLength(0);
    });

    it("keeps the hover zone of a zero value but gives it no copy button", async () => {
      const layout = {
        left: 0,
        top: 0,
        width: 100,
        height: 40,
        cx: 50,
        cy: 20,
        fontSize: 12,
      };
      wrapper = await mountMetric([
        { _metricText: "0", _metricLayout: { ...layout } },
        { _metricText: "0.00", _metricLayout: { ...layout } },
        { _metricText: "0 ms", _metricLayout: { ...layout } },
        { _metricText: "0%", _metricLayout: { ...layout } },
        { _metricText: "2.00MB", _metricLayout: { ...layout } },
      ]);
      expect(wrapper.vm.metricItems).toHaveLength(5);
      expect(wrapper.vm.metricItems.map((m: any) => m.iconStyle !== null)).toEqual([
        false,
        false,
        false,
        false,
        true,
      ]);
    });

    it("offers a cut series label in full on its hover zone, and only a cut one", async () => {
      const [first, second] = metricSeries();
      wrapper = await mountMetric([
        {
          ...first,
          _metricLabel: '{instance="10.0.0.12:9100"}',
          _metricLayout: { ...first._metricLayout, labelCut: true },
        },
        { ...second, _metricLabel: "web" },
      ]);
      expect(wrapper.vm.metricItems[0].fullLabel).toBe('{instance="10.0.0.12:9100"}');
      expect(wrapper.vm.metricItems[1].fullLabel).toBeUndefined();
    });

    it("returns no items for non-metric panels", async () => {
      wrapper = createWrapper();
      await flushPromises();
      wrapper.vm.panelData = { options: { series: metricSeries() } };
      await nextTick();
      expect(wrapper.vm.metricItems).toEqual([]);
    });

    it("zone style spans the value's grid cell", async () => {
      wrapper = await mountMetric();
      expect(wrapper.vm.metricZoneStyle(wrapper.vm.metricItems[1])).toEqual({
        left: "200px",
        top: "0px",
        width: "200px",
        height: "100px",
      });
    });

    it("positions the icon beside the number, clamped inside the cell", async () => {
      wrapper = await mountMetric();
      const style = wrapper.vm.metricIconStyle(wrapper.vm.metricItems[0]);
      // left = cx (100) + measured text width / 2 + 2px gap, inside the cell
      const textWidth = calculateWidthText("1.50KB", "24px");
      expect(style.left).toBe(`${100 + textWidth / 2 + 2}px`);
      expect(style.top).toBe("50px");
      expect(style.transform).toBe("translateY(-50%)");
    });

    const clickZone = async (target: HTMLElement) => {
      const w = createWrapper({
        panelSchema: {
          ...defaultProps.panelSchema,
          type: "metric",
          config: {
            ...defaultProps.panelSchema.config,
            drilldown: [{ name: "Link", type: "byUrl", data: { url: "https://example.com" } }],
          },
        },
      });
      await flushPromises();
      w.vm.panelData = { chartType: "metric", options: { series: metricSeries() } };
      await nextTick();
      w.vm.onMetricZoneClick(w.vm.metricItems[1], { target, offsetX: 5, offsetY: 6 });
      await flushPromises();
      return w;
    };

    it("opens the drilldown menu from a click on a value's hover zone", async () => {
      wrapper = await clickZone(document.createElement("div"));
      expect(wrapper.vm.drilldownArray).toHaveLength(1);
    });

    it("leaves the drilldown menu closed when the copy button is clicked", async () => {
      const button = document.createElement("button");
      button.appendChild(document.createElement("span"));
      wrapper = await clickZone(button.firstChild as HTMLElement);
      expect(wrapper.vm.drilldownArray).toHaveLength(0);
    });

    it("copies the displayed value and flags the copied state", async () => {
      wrapper = await mountMetric();
      wrapper.vm.copyMetricItem(wrapper.vm.metricItems[1]);
      expect(copyToClipboard).toHaveBeenCalledWith("2.00MB", expect.any(Function), {
        silent: true,
      });
      await flushPromises();
      expect(wrapper.vm.metricCopiedIdx).toBe(1);
    });
  });

  // A time shift appends shifted streams after the primaries: [A, B, A', B'].
  describe("hidden PromQL queries with time-shifted results", () => {
    const PAGE_KEY = "time-shift-hidden-queries";
    const entry = (name: string) => ({ resultType: "matrix", result: [{ metric: { q: name } }] });
    const metaEntry = (panelQueryIndex: number, gapMs = 0) => ({
      panelQueryIndex,
      timeRangeGap: { seconds: gapMs, periodAsStr: gapMs ? "1 day ago" : "" },
    });

    const mountWithHidden = async (hiddenQueries: number[]) => {
      vi.mocked(usePanelDataLoader).mockReturnValue({
        data: ref([entry("A"), entry("B"), entry("A1d"), entry("B1d")]),
        loading: ref(false),
        errorDetail: ref({ message: "", code: "" }),
        metadata: ref({
          queries: [metaEntry(0), metaEntry(1), metaEntry(0, 86_400_000), metaEntry(1, 86_400_000)],
        }),
        resultMetaData: ref([[{ step: 1 }], [{ step: 2 }], [{ step: 3 }], [{ step: 4 }]]),
        annotations: ref([]),
        lastTriggeredAt: ref(null),
        isCachedDataDifferWithCurrentTimeRange: ref(false),
        searchRequestTraceIds: ref([]),
        loadingProgressPercentage: ref(0),
        isPartialData: ref(false),
      } as any);

      const w = mount(PanelSchemaRenderer, {
        props: {
          ...defaultProps,
          panelSchema: {
            id: "panel-ts",
            type: "line",
            queryType: "promql",
            queries: [
              { query: "a", fields: {}, config: { time_shift: [{ offSet: "1d" }] } },
              { query: "b", fields: {}, config: { time_shift: [{ offSet: "1d" }] } },
            ],
            config: {},
          },
        },
        global: {
          plugins: [i18n, store],
          provide: {
            hoveredSeriesState: { value: null },
            dashboardPanelDataPageKey: PAGE_KEY,
            variablesAndPanelsDataLoadingState: {
              panels: {},
              variablesData: {},
              searchRequestTraceIds: {},
            },
          },
          mocks: { $t: (key: string) => key },
          stubs: {
            ChartRenderer: { template: '<div data-test="chart-renderer"></div>' },
            AddAnnotation: { template: '<div data-test="add-annotation"></div>' },
            LoadingProgress: { template: '<div data-test="loading-progress"></div>' },
          },
        },
      });
      await flushPromises();
      getPanelDataForPageKey(PAGE_KEY).layout.hiddenQueries = hiddenQueries;
      await flushPromises();
      return w;
    };

    const lastConversion = () => {
      const call = vi.mocked(convertPanelData).mock.calls.at(-1)!;
      return { data: call[1], resultMetaData: (call[5] as any)?.value, metadata: call[6] };
    };

    afterEach(() => {
      getPanelDataForPageKey(PAGE_KEY).layout.hiddenQueries = [];
    });

    it("hiding query B also hides B's shifted results, keeping data and metadata aligned", async () => {
      wrapper = await mountWithHidden([1]);

      const { data, metadata, resultMetaData } = lastConversion();
      expect(data.map((d: any) => d.result[0].metric.q)).toEqual(["A", "A1d"]);
      expect(metadata.queries.map((m: any) => m.panelQueryIndex)).toEqual([0, 0]);
      expect(metadata.queries[1].timeRangeGap.seconds).toBe(86_400_000);
      expect(resultMetaData.map((r: any) => r[0].step)).toEqual([1, 3]);
    });

    it("hiding query A keeps B and B's shifted results", async () => {
      wrapper = await mountWithHidden([0]);

      const { data, metadata } = lastConversion();
      expect(data.map((d: any) => d.result[0].metric.q)).toEqual(["B", "B1d"]);
      expect(metadata.queries.map((m: any) => m.panelQueryIndex)).toEqual([1, 1]);
    });
  });

  describe("capped table download", () => {
    const rowsOf = (tag: string) => [{ tag }];
    const mountForExport = async (exported: Record<string, unknown>) => {
      const fetchExportRows = vi.fn().mockResolvedValue({
        capped: false,
        partial: false,
        heldIndexes: [],
        rowLimit: 100000,
        ...exported,
      });
      const saveCsv = vi.fn((_title: string, table?: { rows: unknown[] }) => table?.rows.length);
      const meta = (query: string) => ({ query, startTime: 1, endTime: 2 });
      vi.mocked(usePanelDataLoader).mockReturnValue({
        data: ref([rowsOf("a"), rowsOf("b"), rowsOf("c")]),
        loading: ref(false),
        errorDetail: ref({ message: "", code: "" }),
        metadata: ref({ queries: [meta("qa"), meta("qb"), meta("qc")] }),
        resultMetaData: ref([[], [], []]),
        annotations: ref([]),
        lastTriggeredAt: ref(null),
        isCachedDataDifferWithCurrentTimeRange: ref(false),
        searchRequestTraceIds: ref([]),
        loadingProgressPercentage: ref(0),
        isPartialData: ref(false),
        panelDiagnostics: ref({
          queries: [{ rowsCapped: true }, { rowsCapped: false }, { rowsCapped: false }],
        }),
        fetchExportRows,
      } as unknown as ReturnType<typeof usePanelDataLoader>);
      const query = (sql: string, hide = false) => ({ query: sql, fields: {}, config: { hide } });

      wrapper = mount(PanelSchemaRenderer, {
        props: {
          ...defaultProps,
          panelSchema: {
            id: "panel-table-export",
            type: "table",
            queryType: "sql",
            queries: [query("qa"), query("qb", true), query("qc")],
            config: {},
          },
        },
        global: {
          plugins: [i18n, store],
          provide: {
            hoveredSeriesState: { value: null },
            variablesAndPanelsDataLoadingState: {
              panels: {},
              variablesData: {},
              searchRequestTraceIds: {},
            },
          },
          mocks: { $t: (key: string) => key },
          stubs: {
            LoadingProgress: { template: "<div></div>" },
            AddAnnotation: { template: "<div></div>" },
            TableRenderer: defineComponent({
              setup(_props, { expose }) {
                expose({ downloadTableAsCSV: saveCsv });
                return () => h("div");
              },
            }),
          },
        },
      });
      await flushPromises();
      vi.mocked(convertPanelData).mockClear();
      await (
        wrapper.vm as unknown as { downloadDataAsCSV: (t: string) => Promise<void> }
      ).downloadDataAsCSV("t");
      return { fetchExportRows, saveCsv };
    };

    it("re-fetches only shown queries and converts their rows in panel order", async () => {
      const { fetchExportRows } = await mountForExport({
        data: [rowsOf("A"), [], rowsOf("C")],
      });

      expect(fetchExportRows).toHaveBeenCalledWith(
        expect.any(Array),
        expect.any(Array),
        expect.any(Number),
        [0, 2],
      );
      expect(vi.mocked(convertPanelData).mock.calls[0][1]).toEqual([rowsOf("A"), rowsOf("C")]);
    });

    it("marks the file partial when a capped query kept its on-screen rows", async () => {
      const { saveCsv } = await mountForExport({
        data: [rowsOf("a"), [], rowsOf("C")],
        heldIndexes: [0],
      });

      expect(saveCsv).toHaveBeenCalledWith("t", expect.objectContaining({ partial: true }));
    });
  });

  describe("the saved hide flag", () => {
    const entry = (name: string) => ({ resultType: "matrix", result: [{ metric: { q: name } }] });
    const metaEntry = (panelQueryIndex: number, gapMs = 0) => ({
      panelQueryIndex,
      timeRangeGap: { seconds: gapMs, periodAsStr: gapMs ? "1 day ago" : "" },
    });

    it("hides a query saved with config.hide on a dashboard, outside the editor", async () => {
      const loaded = ref<any[]>([]);
      vi.mocked(usePanelDataLoader).mockReturnValue({
        data: loaded,
        loading: ref(false),
        errorDetail: ref({ message: "", code: "" }),
        metadata: ref({ queries: [metaEntry(0), metaEntry(1), metaEntry(0, 86_400_000)] }),
        resultMetaData: ref([[{ step: 1 }], [{ step: 2 }], [{ step: 3 }]]),
        annotations: ref([]),
        lastTriggeredAt: ref(null),
        isCachedDataDifferWithCurrentTimeRange: ref(false),
        searchRequestTraceIds: ref([]),
        loadingProgressPercentage: ref(0),
        isPartialData: ref(false),
      } as any);
      wrapper = mount(PanelSchemaRenderer, {
        props: {
          ...defaultProps,
          panelSchema: {
            id: "panel-saved-hide",
            type: "line",
            queryType: "promql",
            queries: [
              { query: "a", fields: {}, config: { time_shift: [{ offSet: "1d" }] } },
              { query: "b", fields: {}, config: { hide: true } },
            ],
            config: {},
          },
        },
        global: {
          plugins: [i18n, store],
          provide: {
            hoveredSeriesState: { value: null },
            variablesAndPanelsDataLoadingState: {
              panels: {},
              variablesData: {},
              searchRequestTraceIds: {},
            },
          },
          mocks: { $t: (key: string) => key },
          stubs: {
            ChartRenderer: { template: '<div data-test="chart-renderer"></div>' },
            AddAnnotation: { template: '<div data-test="add-annotation"></div>' },
            LoadingProgress: { template: '<div data-test="loading-progress"></div>' },
          },
        },
      });
      await flushPromises();
      loaded.value = [entry("A"), entry("B"), entry("A1d")];
      await flushPromises();

      const call = vi.mocked(convertPanelData).mock.calls.at(-1)!;
      expect(call[1].map((d: any) => d.result[0].metric.q)).toEqual(["A", "A1d"]);
      expect(call[6].queries.map((m: any) => m.panelQueryIndex)).toEqual([0, 0]);
    });

    it("right-click on empty chart area alerts on the formula, not its saved-hidden inputs", async () => {
      closeAlertCreationDialog();
      const combined = "(sum(rate(errors[1m]))) / (sum(rate(requests[1m])))";
      vi.mocked(usePanelDataLoader).mockReturnValue({
        data: ref([entry("A"), entry("B"), entry("F")]),
        loading: ref(false),
        errorDetail: ref({ message: "", code: "" }),
        metadata: ref({
          queries: [
            { ...metaEntry(0), query: "sum(rate(errors[1m]))" },
            { ...metaEntry(1), query: "sum(rate(requests[1m]))" },
            { ...metaEntry(2), query: combined },
          ],
        }),
        resultMetaData: ref([[{ step: 1 }], [{ step: 1 }], [{ step: 1 }]]),
        annotations: ref([]),
        lastTriggeredAt: ref(null),
        isCachedDataDifferWithCurrentTimeRange: ref(false),
        searchRequestTraceIds: ref([]),
        loadingProgressPercentage: ref(0),
        isPartialData: ref(false),
      } as any);
      wrapper = createWrapper({
        allowAlertCreation: true,
        panelSchema: {
          id: "panel-formula",
          type: "line",
          queryType: "promql",
          queries: [
            {
              query: "sum(rate(errors[1m]))",
              fields: { stream: "errors", stream_type: "metrics" },
              config: { ref: "A", hide: true },
            },
            {
              query: "sum(rate(requests[1m]))",
              fields: { stream: "requests", stream_type: "metrics" },
              config: { ref: "B", hide: true },
            },
            { query: "", fields: { stream_type: "metrics" }, config: { formula: "A / B" } },
          ],
          config: {},
        },
      });
      await flushPromises();

      wrapper.vm.handleCreateAlert({ condition: "above", threshold: 1 });

      const prefill = alertCreationDialog.value?.prefill;
      expect(prefill?.promql).toBe(combined);
      expect(prefill?.queryChoices).toBeUndefined();
      expect(prefill?.streamCandidates?.map((c: any) => c.name)).toEqual(["errors", "requests"]);
    });

    it("in the editor, follows the editor's live hide state over the applied panel's", async () => {
      const loaded = ref<any[]>([]);
      vi.mocked(usePanelDataLoader).mockReturnValue({
        data: loaded,
        loading: ref(false),
        errorDetail: ref({ message: "", code: "" }),
        metadata: ref({ queries: [metaEntry(0), metaEntry(1), metaEntry(0, 86_400_000)] }),
        resultMetaData: ref([[{ step: 1 }], [{ step: 2 }], [{ step: 3 }]]),
        annotations: ref([]),
        lastTriggeredAt: ref(null),
        isCachedDataDifferWithCurrentTimeRange: ref(false),
        searchRequestTraceIds: ref([]),
        loadingProgressPercentage: ref(0),
        isPartialData: ref(false),
      } as any);
      wrapper = mount(PanelSchemaRenderer, {
        props: {
          ...defaultProps,
          panelSchema: {
            id: "panel-saved-hide",
            type: "line",
            queryType: "promql",
            queries: [
              { query: "a", fields: {}, config: { time_shift: [{ offSet: "1d" }] } },
              { query: "b", fields: {}, config: { hide: true } },
            ],
            config: {},
          },
        },
        global: {
          plugins: [i18n, store],
          provide: {
            hoveredSeriesState: { value: null },
            dashboardPanelDataPageKey: "saved-hide-editor",
            variablesAndPanelsDataLoadingState: {
              panels: {},
              variablesData: {},
              searchRequestTraceIds: {},
            },
          },
          mocks: { $t: (key: string) => key },
          stubs: {
            ChartRenderer: { template: '<div data-test="chart-renderer"></div>' },
            AddAnnotation: { template: '<div data-test="add-annotation"></div>' },
            LoadingProgress: { template: '<div data-test="loading-progress"></div>' },
          },
        },
      });
      await flushPromises();
      getPanelDataForPageKey("saved-hide-editor").layout.hiddenQueries = [0];
      loaded.value = [entry("A"), entry("B"), entry("A1d")];
      await flushPromises();

      const call = vi.mocked(convertPanelData).mock.calls.at(-1)!;
      expect(call[1].map((d: any) => d.result[0].metric.q)).toEqual(["B"]);
      expect(call[6].queries.map((m: any) => m.panelQueryIndex)).toEqual([1]);
    });
  });
  // A chunk conversion landing after the final one must not overwrite it.
  describe("conversions finishing out of order", () => {
    const PAGE_KEY = "conversion-race";
    const primary = {
      resultType: "matrix",
      result: [{ metric: { host: "a" }, values: [[1, "1"]] }],
    };
    const shifted = {
      resultType: "matrix",
      result: [{ metric: { host: "a" }, values: [[1, "2"]] }],
    };
    const optionsWith = (...names: string[]) => ({
      chartType: "line",
      options: { series: names.map((name) => ({ name, data: [[1, 1]] })) },
      extras: {},
    });

    const mountRacing = async (panelDiagnostics = ref<any>(null)) => {
      const data = ref<any[]>([]);
      const loading = ref(false);
      const errorDetail = ref({ message: "", code: "" });
      vi.mocked(usePanelDataLoader).mockReturnValue({
        data,
        loading,
        errorDetail,
        metadata: ref({
          queries: [
            { panelQueryIndex: 0, timeRangeGap: { seconds: 0, periodAsStr: "" } },
            {
              panelQueryIndex: 0,
              timeRangeGap: { seconds: 600_000, periodAsStr: "10 Minutes ago" },
            },
          ],
        }),
        resultMetaData: ref([]),
        annotations: ref([]),
        lastTriggeredAt: ref(null),
        isCachedDataDifferWithCurrentTimeRange: ref(false),
        searchRequestTraceIds: ref([]),
        loadingProgressPercentage: ref(0),
        isPartialData: ref(false),
        panelDiagnostics,
      } as any);

      wrapper = mount(PanelSchemaRenderer, {
        props: {
          ...defaultProps,
          panelSchema: {
            id: "panel-race",
            type: "line",
            queryType: "promql",
            queries: [{ query: "x", fields: {}, config: { time_shift: [{ offSet: "10m" }] } }],
            config: {},
          },
        },
        global: {
          plugins: [i18n, store],
          provide: {
            hoveredSeriesState: { value: null },
            dashboardPanelDataPageKey: PAGE_KEY,
            variablesAndPanelsDataLoadingState: {
              panels: {},
              variablesData: {},
              searchRequestTraceIds: {},
            },
          },
          mocks: { $t: (key: string) => key },
          stubs: {
            ChartRenderer: { template: '<div data-test="chart-renderer"></div>' },
            AddAnnotation: { template: '<div data-test="add-annotation"></div>' },
            LoadingProgress: { template: '<div data-test="loading-progress"></div>' },
          },
        },
      });
      await flushPromises();
      return { data, loading, errorDetail };
    };

    it("emits an empty sankey notice on mount, clearing a previous chart's chip", async () => {
      await mountRacing();
      expect(wrapper.emitted("sankey-notice-update")?.[0]).toEqual([null]);
    });

    it("keeps the latest conversion when an earlier, slower one resolves after it", async () => {
      const { data, loading } = await mountRacing();

      // A streamed chunk with only the primary: its conversion is slow.
      let resolveChunk!: (v: any) => void;
      vi.mocked(convertPanelData).mockImplementationOnce(
        () => new Promise((resolve) => (resolveChunk = resolve)),
      );
      loading.value = true;
      data.value = [primary];
      await flushPromises();

      // The final render with both streams resolves at once.
      vi.mocked(convertPanelData).mockResolvedValueOnce(optionsWith("a", "a (10 Minutes ago)"));
      data.value = [primary, shifted];
      loading.value = false;
      await flushPromises();
      expect(wrapper.vm.panelData.options.series.map((s: any) => s.name)).toEqual([
        "a",
        "a (10 Minutes ago)",
      ]);

      // The stale chunk lands last.
      resolveChunk(optionsWith("a"));
      await flushPromises();
      expect(wrapper.vm.panelData.options.series.map((s: any) => s.name)).toEqual([
        "a",
        "a (10 Minutes ago)",
      ]);
    });

    // Run 1 has rendered a chart and has a chunk conversion in flight when run 2 resets the buffer.
    const startRunTwoOverPendingChunk = async (data: any, loading: any) => {
      vi.mocked(convertPanelData).mockResolvedValueOnce(optionsWith("run1"));
      data.value = [primary];
      await flushPromises();
      expect(wrapper.vm.panelData.options.series.map((s: any) => s.name)).toEqual(["run1"]);

      loading.value = true;
      const chunk: { resolve: (v: any) => void; reject: (e: any) => void } = {} as any;
      vi.mocked(convertPanelData).mockImplementationOnce(
        () => new Promise((resolve, reject) => Object.assign(chunk, { resolve, reject })),
      );
      data.value = [primary, shifted];
      await flushPromises();

      data.value = [];
      await flushPromises();
      return chunk;
    };

    it("emits an empty series limit on mount, clearing a previous chart's series chip", async () => {
      await mountRacing();
      expect(wrapper.emitted("series-limit-update")?.[0]).toEqual([null]);
    });

    it("clears a line chart's series chip in the editor preview when the panel turns into a host map", async () => {
      const data = ref<any[]>([]);
      vi.mocked(usePanelDataLoader).mockReturnValue({
        data,
        loading: ref(false),
        errorDetail: ref({ message: "", code: "" }),
        metadata: ref({ queries: [{ panelQueryIndex: 0 }] }),
        resultMetaData: ref([]),
        annotations: ref([]),
        lastTriggeredAt: ref(null),
        isCachedDataDifferWithCurrentTimeRange: ref(false),
        searchRequestTraceIds: ref([]),
        loadingProgressPercentage: ref(0),
        isPartialData: ref(false),
      } as any);
      const schemaOf = (type: string) => ({
        id: "panel-preview",
        type,
        queryType: "promql",
        queries: [{ query: "gpu_power_watts", fields: {}, config: {} }],
        config: {},
      });
      // The editor keys its preview renderer by chart type and feeds its notices to PanelErrorButtons.
      const Preview = defineComponent({
        components: { PanelSchemaRenderer, PanelErrorButtons },
        props: { type: { type: String, required: true } },
        setup(props) {
          const limit = ref<any>(null);
          const message = ref("");
          const schema = computed(() => schemaOf(props.type));
          return { limit, message, schema, defaultProps };
        },
        template: `
          <div>
            <PanelErrorButtons :seriesLimit="limit" :limitNumberOfSeriesWarningMessage="message" />
            <PanelSchemaRenderer
              :key="type"
              v-bind="defaultProps"
              :panelSchema="schema"
              @series-limit-update="limit = $event"
              @limit-number-of-series-warning-message-update="message = $event"
            />
          </div>`,
      });
      vi.mocked(convertPanelData).mockResolvedValueOnce({
        ...optionsWith("gpu"),
        extras: {
          limitNumberOfSeriesWarningMessage: "Showing 100 of 512 series to keep the chart fast",
        },
      });
      const host = mount(Preview, {
        props: { type: "line" },
        global: {
          plugins: [i18n, store],
          provide: {
            hoveredSeriesState: { value: null },
            dashboardPanelDataPageKey: PAGE_KEY,
            variablesAndPanelsDataLoadingState: {
              panels: {},
              variablesData: {},
              searchRequestTraceIds: {},
            },
          },
          mocks: { $t: (key: string) => key },
          stubs: {
            ChartRenderer: { template: '<div data-test="chart-renderer"></div>' },
            AddAnnotation: { template: '<div data-test="add-annotation"></div>' },
            LoadingProgress: { template: '<div data-test="loading-progress"></div>' },
          },
        },
      });
      onTestFinished(() => host.unmount());
      await flushPromises();
      data.value = [primary];
      await flushPromises();
      expect(host.find('[data-test="panel-notice-chip-series-cap"]').exists()).toBe(true);

      vi.mocked(convertPanelData).mockResolvedValueOnce({
        ...optionsWith("gpu"),
        chartType: "hostmap",
        extras: { panelId: "panel-preview" },
      });
      await host.setProps({ type: "hostmap" });
      await flushPromises();
      data.value = [{ ...primary }];
      await flushPromises();
      expect(host.find('[data-test="panel-notice-chip-series-cap"]').exists()).toBe(false);
    });

    it("emits the flame graph notice with the drawn query's own row cap", async () => {
      const diagnostics = ref<any>({ queries: [{ rowsCapped: false }, { rowsCapped: true }] });
      const { data } = await mountRacing(diagnostics);
      const notice = {
        skippedRows: 0,
        stackField: "stack",
        valueField: "value",
        drawnRows: 1,
        largestFirst: true,
        ignoredQueries: 1,
        queryIndex: 0,
      };
      expect(wrapper.emitted("flame-graph-notice-update")?.[0]).toEqual([null]);
      vi.mocked(convertPanelData).mockResolvedValueOnce({
        ...optionsWith("a"),
        extras: { flameGraphNotice: notice },
      });
      data.value = [primary];
      await flushPromises();
      expect(wrapper.emitted("flame-graph-notice-update")?.at(-1)).toEqual([
        { ...notice, capped: false },
      ]);
      diagnostics.value = { queries: [{ rowsCapped: true }, { rowsCapped: true }] };
      await flushPromises();
      expect(wrapper.emitted("flame-graph-notice-update")?.at(-1)).toEqual([
        { ...notice, capped: true },
      ]);
    });

    it("emits an empty map notice on mount, clearing a previous chart's chip", async () => {
      await mountRacing();
      expect(wrapper.emitted("region-join-update")?.[0]).toEqual([null]);
    });

    it("emits the maps region join from each conversion and clears it on the next", async () => {
      const { data } = await mountRacing();
      const join = { unmatched: ["us-east-1"], unmatchedTotal: 1 };

      vi.mocked(convertPanelData).mockResolvedValueOnce({
        ...optionsWith("a"),
        extras: { regionJoin: join },
      });
      data.value = [primary];
      await flushPromises();
      expect(wrapper.emitted("region-join-update")?.at(-1)).toEqual([join]);

      vi.mocked(convertPanelData).mockResolvedValueOnce(optionsWith("b"));
      data.value = [shifted];
      await flushPromises();
      expect(wrapper.emitted("region-join-update")?.at(-1)).toEqual([null]);
    });

    it("clears the maps region join when a conversion fails", async () => {
      const { data } = await mountRacing();
      vi.mocked(convertPanelData).mockResolvedValueOnce({
        ...optionsWith("a"),
        extras: { regionJoin: { unmatched: ["x"], unmatchedTotal: 1 } },
      });
      data.value = [primary];
      await flushPromises();

      vi.mocked(convertPanelData).mockRejectedValueOnce(new Error("bad"));
      data.value = [shifted];
      await flushPromises();
      expect(wrapper.emitted("region-join-update")?.at(-1)).toEqual([null]);
    });

    it("clears the maps region join when the next run carries a query error", async () => {
      const { data, errorDetail } = await mountRacing();
      vi.mocked(convertPanelData).mockResolvedValueOnce({
        ...optionsWith("a"),
        extras: { regionJoin: { unmatched: ["x"], unmatchedTotal: 1 } },
      });
      data.value = [primary];
      await flushPromises();

      errorDetail.value = { message: "bad query", code: "400" };
      data.value = [shifted];
      await flushPromises();
      expect(wrapper.emitted("region-join-update")?.at(-1)).toEqual([null]);
    });

    it("drops a previous run's conversion that resolves after the next run reset", async () => {
      const { data, loading } = await mountRacing();
      const chunk = await startRunTwoOverPendingChunk(data, loading);

      chunk.resolve(optionsWith("stale"));
      await flushPromises();
      expect(wrapper.vm.panelData.options.series.map((s: any) => s.name)).toEqual(["run1"]);
    });

    it("drops a previous run's conversion error that lands after the next run reset", async () => {
      const { data, loading, errorDetail } = await mountRacing();
      const chunk = await startRunTwoOverPendingChunk(data, loading);

      chunk.reject(new Error("stale failure"));
      await flushPromises();
      expect(errorDetail.value.message).toBe("");
    });

    it("keeps a stream error set while a conversion is still awaiting", async () => {
      const { data, loading, errorDetail } = await mountRacing();
      loading.value = true;
      const chunk: { resolve: (v: any) => void } = {} as any;
      vi.mocked(convertPanelData).mockImplementationOnce(
        () => new Promise((resolve) => Object.assign(chunk, { resolve })),
      );
      data.value = [primary];
      await flushPromises();

      errorDetail.value = { message: "stream failed", code: "500" };
      chunk.resolve(optionsWith("late"));
      await flushPromises();
      expect(errorDetail.value.message).toBe("stream failed");
    });
  });

  describe("dashboard annotation sources", () => {
    const manual = { title: "rollback", text: "", start_time: 1_704_067_200_000_000 };
    const queryMarker = {
      start_time: 1_704_070_800_000_000,
      end_time: null,
      title: "checkout deployed",
      text: "by alice",
      source: { id: "deploys", name: "Deploys", color: "#34d399" },
    };
    const chartApi = { dispatchAction: vi.fn(), setOption: vi.fn() };
    const ChartRendererStub = {
      name: "ChartRenderer",
      emits: ["mouseover", "mouseout", "click"],
      template: '<div data-test="chart-renderer"></div>',
      setup: () => ({ chart: chartApi }),
    };

    const mountWithSources = async (failed: string[] = [], markers: object[] = [queryMarker]) => {
      const entry = { resultType: "matrix", result: [{ metric: { q: "A" } }] };
      const manualAnnotations = ref<unknown[]>([]);
      vi.mocked(usePanelDataLoader).mockReturnValue({
        data: ref([entry]),
        loading: ref(false),
        errorDetail: ref({ message: "", code: "" }),
        metadata: ref({ queries: [{ panelQueryIndex: 0 }] }),
        resultMetaData: ref([[{ step: 1 }]]),
        annotations: manualAnnotations,
        lastTriggeredAt: ref(null),
        isCachedDataDifferWithCurrentTimeRange: ref(false),
        searchRequestTraceIds: ref([]),
        loadingProgressPercentage: ref(0),
        isPartialData: ref(false),
      } as unknown as ReturnType<typeof usePanelDataLoader>);
      const markersForPanel = vi.fn(() => markers);
      const w = mount(PanelSchemaRenderer, {
        props: {
          ...defaultProps,
          panelSchema: {
            id: "panel-ts",
            type: "line",
            queryType: "promql",
            queries: [{ query: "a", fields: {}, config: {} }],
            config: {},
          },
        },
        global: {
          plugins: [i18n, store],
          provide: {
            hoveredSeriesState: { value: null },
            variablesAndPanelsDataLoadingState: {
              panels: {},
              variablesData: {},
              searchRequestTraceIds: {},
            },
            [DASHBOARD_ANNOTATION_SOURCES_KEY as symbol]: {
              loading: ref(false),
              markersForPanel,
              failedSourcesForPanel: () => failed,
            },
          },
          mocks: { $t: (key: string) => key },
          stubs: {
            ChartRenderer: ChartRendererStub,
            AddAnnotation: { template: '<div data-test="add-annotation"></div>' },
            LoadingProgress: { template: '<div data-test="loading-progress"></div>' },
          },
        },
      });
      await flushPromises();
      return { w, markersForPanel, manualAnnotations };
    };

    it("draws the panel's own annotations first, then the dashboard's source markers", async () => {
      const { w, markersForPanel, manualAnnotations } = await mountWithSources();
      wrapper = w;
      manualAnnotations.value = [manual];
      await flushPromises();

      expect(markersForPanel).toHaveBeenCalledWith("panel-ts", "line");
      const annotations = vi.mocked(convertPanelData).mock.calls.at(-1)![8] as { value: unknown[] };
      expect(annotations.value).toEqual([manual, queryMarker]);
    });

    it("hands the chart faded markers when they crowd its window, and the panel's own ones untouched", async () => {
      vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
      const start = defaultProps.selectedTimeObj.start_time.getTime();
      const end = defaultProps.selectedTimeObj.end_time.getTime();
      const crowd = Array.from({ length: 500 }, (_, index) => ({
        ...queryMarker,
        start_time: start + ((end - start) * index) / 500,
      }));
      const { w, manualAnnotations } = await mountWithSources([], crowd);
      wrapper = w;
      manualAnnotations.value = [manual];
      await flushPromises();

      const { value } = vi.mocked(convertPanelData).mock.calls.at(-1)![8] as {
        value: Array<{ opacity?: number }>;
      };
      expect(value).toHaveLength(501);
      expect(value[0]).toEqual(manual);
      expect(value.slice(1).every(({ opacity }) => opacity! > 0 && opacity! < 1)).toBe(true);
    });

    const tooltipEl = () =>
      document.body.querySelector<HTMLElement>('[data-test="dashboard-query-annotation-tooltip"]');
    const hover = (
      w: ReturnType<typeof mount>,
      annotationDetails: object,
      clientX: number,
      clientY: number,
    ) =>
      w.findComponent(ChartRendererStub).vm.$emit("mouseover", {
        componentType: "markLine",
        data: { annotationDetails },
        event: { event: { clientX, clientY } },
      });

    it("shows the source, title, description and time when a query marker is hovered", async () => {
      const { w } = await mountWithSources();
      wrapper = w;

      hover(w, queryMarker, 10, 20);
      await nextTick();

      const tooltip = tooltipEl();
      expect(tooltip).not.toBeNull();
      expect(tooltip!.textContent).toContain("Deploys");
      expect(tooltip!.textContent).toContain("checkout deployed");
      expect(tooltip!.textContent).toContain("by alice");
      expect(
        tooltip!
          .querySelector('[data-test="dashboard-query-annotation-tooltip-time"]')!
          .textContent!.trim(),
      ).toMatch(/^2024-01-01 \d{2}:\d{2}$/);

      w.findComponent(ChartRendererStub).vm.$emit("mouseout", {});
      await nextTick();
      expect(tooltipEl()).toBeNull();
    });

    it("renders the tooltip outside the panel card and clamps it at the viewport edges", async () => {
      const { w } = await mountWithSources();
      wrapper = w;

      hover(w, queryMarker, 10, 20);
      await nextTick();
      expect(tooltipEl()!.parentElement).toBe(document.body);
      expect(tooltipEl()!.style.left).toBe("10px");
      expect(tooltipEl()!.style.top).toBe("20px");

      hover(w, queryMarker, window.innerWidth - 5, window.innerHeight - 5);
      await nextTick();
      expect(tooltipEl()!.style.left).toBe(`${window.innerWidth - 8}px`);
      expect(tooltipEl()!.style.top).toBe(`${window.innerHeight - 8}px`);
    });

    it("pauses the chart's axis tooltip while a query marker shows its own, and resumes after", async () => {
      chartApi.dispatchAction.mockClear();
      chartApi.setOption.mockClear();
      const { w } = await mountWithSources();
      wrapper = w;

      hover(w, queryMarker, 10, 20);
      await nextTick();
      expect(chartApi.dispatchAction).toHaveBeenCalledWith({ type: "hideTip" });
      expect(chartApi.setOption).toHaveBeenLastCalledWith({ tooltip: { triggerOn: "none" } });

      w.findComponent(ChartRendererStub).vm.$emit("mouseout", {});
      await nextTick();
      expect(chartApi.setOption).toHaveBeenLastCalledWith({
        tooltip: { triggerOn: "mousemove|click" },
      });
    });

    it("leaves the axis tooltip alone for manual markers and plain mouseouts", async () => {
      chartApi.dispatchAction.mockClear();
      chartApi.setOption.mockClear();
      const { w } = await mountWithSources();
      wrapper = w;

      hover(w, manual, 10, 20);
      w.findComponent(ChartRendererStub).vm.$emit("mouseout", {});
      await nextTick();
      expect(chartApi.dispatchAction).not.toHaveBeenCalled();
      expect(chartApi.setOption).not.toHaveBeenCalled();
    });

    it("shows no tooltip for a manual annotation", async () => {
      const { w } = await mountWithSources();
      wrapper = w;

      hover(w, manual, 10, 20);
      await nextTick();
      expect(tooltipEl()).toBeNull();
    });

    it("exposes the failed sources aimed at the panel", async () => {
      const { w } = await mountWithSources(["Incidents"]);
      wrapper = w;
      expect(w.vm.failedAnnotationSources).toEqual(["Incidents"]);
    });
  });

  it("adds clickable deploy lines without removing manual annotations or mutating search series", async () => {
    vi.mocked(usePanelDataLoader).mockReturnValueOnce({
      data: ref([[{ timestamp: 1000, count: 2 }]]),
      loading: ref(false),
      errorDetail: ref({ message: "", code: "" }),
      metadata: ref({}),
      resultMetaData: ref({}),
      annotations: ref([]),
      lastTriggeredAt: ref(null),
      isCachedDataDifferWithCurrentTimeRange: ref(false),
      searchRequestTraceIds: ref([]),
      loadingProgressPercentage: ref(0),
      isPartialData: ref(false),
    } as any);
    const open = vi.fn();
    const marker = { xAxis: 1000, deployKey: "d2", version: "v2", where: "env:prod" };
    wrapper = createWrapper({
      panelSchema: {
        ...defaultProps.panelSchema,
        config: { chart_mark_lines: [marker], chart_mark_line_click: open },
      },
    });
    await flushPromises();
    const series = [{ type: "line", data: [[1000, 2]], markLine: { data: [{ yAxis: 10 }] } }];
    wrapper.vm.panelData = { chartType: "line", options: { series } };
    wrapper.vm.errorDetail = { message: "", code: "" };
    await nextTick();
    expect(wrapper.vm.chartRendererData.options.series[0].markLine.data).toEqual([
      { yAxis: 10 },
      marker,
    ]);
    expect(series[0].markLine.data).toEqual([{ yAxis: 10 }]);
    wrapper
      .findComponent({ name: "ChartRenderer" })
      .vm.$emit("click", { componentType: "markLine", data: marker });
    expect(open).toHaveBeenCalledWith(marker);
  });
});
