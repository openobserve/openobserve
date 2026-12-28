import { mount, flushPromises } from "@vue/test-utils";
import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";
import DashboardQueryBuilder from "./DashboardQueryBuilder.vue";
import { createI18n } from "vue-i18n";
import { reactive } from "vue";

// Mock composables
const mockUseDashboardPanelData = {
  dashboardPanelData: {
    data: {
      type: "bar",
      id: "test-id",
      queryType: "sql",
      queries: [
        {
          customQuery: false,
          fields: {
            x: [
              {
                type: "build",
                label: "Field 1",
                functionName: "histogram",
                treatAsNonTimestamp: false,
                args: [
                  { value: "5m" },
                  {
                    type: "field",
                    value: { field: "field1", streamAlias: "" },
                  },
                ],
                isDerived: false,
                havingConditions: [],
              },
            ],
            y: [
              {
                type: "build",
                label: "Field 2",
                functionName: "sum",
                args: [
                  {
                    type: "field",
                    value: { field: "field2", streamAlias: "" },
                  },
                ],
                color: "#ff0000",
                treatAsNonTimestamp: false,
                isDerived: false,
                havingConditions: [],
              },
            ],
            z: [
              {
                type: "build",
                label: "Field 3",
                functionName: "avg",
                args: [
                  {
                    type: "field",
                    value: { field: "field3", streamAlias: "" },
                  },
                ],
                color: "#00ff00",
                isDerived: false,
                havingConditions: [],
              },
            ],
            breakdown: [
              {
                type: "build",
                label: "Field 4",
                functionName: "count",
                args: [
                  {
                    type: "field",
                    value: { field: "field4", streamAlias: "" },
                  },
                ],
                isDerived: false,
                havingConditions: [],
              },
            ],
          },
        },
      ],
    },
    layout: {
      currentQueryIndex: 0,
    },
    meta: {
      dragAndDrop: {
        dragging: false,
        dragSource: null,
        dragSourceIndex: -1,
        dragElement: null,
        targetDragIndex: -1,
        currentDragArea: null,
      },
      stream: {
        customQueryFields: [],
      },
    },
  },
  addXAxisItem: vi.fn(),
  addYAxisItem: vi.fn(),
  addZAxisItem: vi.fn(),
  addBreakDownAxisItem: vi.fn(),
  removeXAxisItem: vi.fn(),
  removeYAxisItem: vi.fn(),
  removeZAxisItem: vi.fn(),
  removeBreakdownItem: vi.fn(),
  addFilteredItem: vi.fn(),
  promqlMode: false,
  updateArrayAlias: vi.fn(),
  isAddXAxisNotAllowed: { value: false },
  isAddYAxisNotAllowed: { value: false },
  isAddZAxisNotAllowed: { value: false },
  isAddBreakdownNotAllowed: { value: false },
  unsupportedAxes: { value: { x: false, y: false, z: false, breakdown: false } },
  isPivotMode: { value: false },
  cleanupDraggingFields: vi.fn(),
  getCustomQueryColumnError: vi.fn((_field?: any) => ""),
  selectedStreamFieldsBasedOnUserDefinedSchema: {
    value: [
      { name: "field1", type: "text" },
      { name: "field2", type: "number" },
      { name: "field3", type: "number" },
      { name: "field4", type: "text" },
    ],
  },
};

const mockUseNotifications = {
  showErrorNotification: vi.fn(),
};

const mockStore = {
  state: {
    zoConfig: {
      timestamp_column: "_timestamp",
    },
  },
};

vi.mock("../../../composables/dashboard/useDashboardPanel", () => ({
  default: () => mockUseDashboardPanelData,
}));

vi.mock("@/composables/useNotifications", () => ({
  default: () => mockUseNotifications,
}));

vi.mock("vuex", async (importOriginal) => ({
  ...(await importOriginal<typeof import("vuex")>()),
  useStore: () => mockStore,
}));

// Mock child components
vi.mock("./DashboardGeoMapsQueryBuilder.vue", () => ({
  default: { name: "DashboardGeoMapsQueryBuilder", template: "<div></div>" },
}));

vi.mock("./DashboardMapsQueryBuilder.vue", () => ({
  default: { name: "DashboardMapsQueryBuilder", template: "<div></div>" },
}));

vi.mock("./DashboardSankeyChartBuilder.vue", () => ({
  default: { name: "DashboardSankeyChartBuilder", template: "<div></div>" },
}));

vi.mock("./SortByBtnGrp.vue", () => ({
  default: { name: "SortByBtnGrp", template: "<div></div>" },
}));

vi.mock("./HistogramIntervalDropDown.vue", () => ({
  default: {
    name: "HistogramIntervalDropDown",
    template: "<div></div>",
    props: ["modelValue"],
    emits: ["update:modelValue"],
  },
}));

vi.mock("./CommonAutoComplete.vue", () => ({
  default: { name: "CommonAutoComplete", template: "<div></div>" },
}));

vi.mock("@/components/SanitizedHtmlRenderer.vue", () => ({
  default: { name: "SanitizedHtmlRenderer", template: "<div></div>" },
}));

vi.mock("@/views/Dashboards/addPanel/DashboardFiltersOption.vue", () => ({
  default: { name: "DashboardFiltersOption", template: "<div></div>" },
}));

vi.mock("@/views/Dashboards/addPanel/DashboardJoinsOption.vue", () => ({
  default: { name: "DashboardJoinsOption", template: "<div></div>" },
}));

vi.mock("@/views/Dashboards/addPanel/DynamicFunctionPopUp.vue", () => ({
  default: { name: "DynamicFunctionPopUp", template: "<div></div>" },
}));

const i18n = createI18n({
  locale: "en",
  messages: {
    en: {
      panel: {
        firstColumn: "First Column",
        otherColumn: "Other Columns",
        yAxis: "Y Axis",
        xAxis: "X Axis",
        zAxis: "Z Axis",
        xAxisShort: "X-Axis",
        yAxisShort: "Y-Axis",
        rowFields: "Row Fields",
        valueFields: "Value Fields",
        breakdown: "Breakdown",
        value: "Value",
        wellGroup: "Group",
        wellSubgroup: "Sub-group",
        wellSize: "Size",
        wellCategory: "Category",
        joins: "Joins",
        addJoin: "Add Join",
      },
      dashboard: {
        count: "Count",
        countDistinct: "Count Distinct",
        sum: "Sum",
        avg: "Average",
        min: "Minimum",
        max: "Maximum",
        p50: "P50",
        p90: "P90",
        p95: "P95",
        p99: "P99",
        histogram: "Histogram",
        oneLabelFieldMessage: "Add one label field here",
        xaxisFieldNAMessage: "X-axis field is not applicable for metric chart",
        oneOrMoreFieldsMessage: "Add one or more fields here",
        twoFieldsMessage: "Add up to two fields here",
        oneFieldMessage: "Add one field here",
        maxtwofieldMessage: "Add maximum two fields here",
        zeroOrOneFieldMessage: "Add zero or one field here",
        oneValueFieldMessage: "Add one value field here",
      },
      common: {
        aggregation: "Aggregation",
        label: "Label",
      },
    },
  },
});

describe("DashboardQueryBuilder", () => {
  let wrapper: any;
  const dashboardData = {
    id: "test-dashboard",
    title: "Test Dashboard",
  };

  const createWrapper = (overrides = {}) => {
    const defaultMockData = JSON.parse(
      JSON.stringify(mockUseDashboardPanelData.dashboardPanelData),
    );

    if (overrides) {
      Object.keys(overrides).forEach((key) => {
        if (key.includes(".")) {
          const keys = key.split(".");
          let target = defaultMockData;
          for (let i = 0; i < keys.length - 1; i++) {
            if (!target[keys[i]]) {
              target[keys[i]] = {};
            }
            target = target[keys[i]];
          }
          target[keys[keys.length - 1]] = overrides[key];
        } else {
          defaultMockData[key] = overrides[key];
        }
      });
    }

    // REACTIVE, as it is in production (`useDashboardPanel` holds a reactive
    // object). A plain clone meant no watcher in the component ever fired for a
    // post-mount mutation, so any test that changes panel state after mounting was
    // quietly asserting against a component that had stopped listening.
    mockUseDashboardPanelData.dashboardPanelData = reactive(defaultMockData);

    return mount(DashboardQueryBuilder, {
      props: {
        dashboardData,
      },
      global: {
        plugins: [i18n],
        provide: {
          dashboardPanelDataPageKey: "dashboard",
        },
        stubs: {
          DashboardGeoMapsQueryBuilder: {
            name: "DashboardGeoMapsQueryBuilder",
            template: "<div data-test='dashboard-geo-maps-builder' class='geo-maps-builder'></div>",
            props: ["dashboardData"],
          },
          DashboardMapsQueryBuilder: {
            name: "DashboardMapsQueryBuilder",
            template: "<div data-test='dashboard-maps-builder' class='maps-builder'></div>",
            props: ["dashboardData"],
          },
          DashboardSankeyChartBuilder: {
            name: "DashboardSankeyChartBuilder",
            template: "<div data-test='dashboard-sankey-builder' class='sankey-builder'></div>",
            props: ["dashboardData"],
          },
          SortByBtnGrp: true,
          HistogramIntervalDropDown: true,
          CommonAutoComplete: true,
          SanitizedHtmlRenderer: true,
          DashboardFiltersOption: {
            name: "DashboardFiltersOption",
            template: "<div data-test='dashboard-filters-option' class='filters-option'></div>",
            props: ["dashboardData"],
          },
          DashboardJoinsOption: {
            name: "DashboardJoinsOption",
            template: "<div data-test='dashboard-joins-option' class='joins-option'></div>",
            props: ["dashboardData"],
          },
          DynamicFunctionPopUp: {
            name: "DynamicFunctionPopUp",
            template:
              "<div data-test='dashboard-dynamic-function-popup' class='dynamic-function-popup'></div>",
          },
        },
      },
    });
  };

  beforeEach(() => {
    vi.clearAllMocks();
    // Reset mock data to initial state
    mockUseDashboardPanelData.dashboardPanelData = {
      data: {
        type: "bar",
        id: "test-id",
        queryType: "sql",
        queries: [
          {
            customQuery: false,
            fields: {
              x: [
                {
                  type: "build",
                  label: "Field 1",
                  functionName: "histogram",
                  treatAsNonTimestamp: false,
                  args: [
                    { value: "5m" },
                    {
                      type: "field",
                      value: { field: "field1", streamAlias: "" },
                    },
                  ],
                  isDerived: false,
                  havingConditions: [],
                },
              ],
              y: [
                {
                  type: "build",
                  label: "Field 2",
                  functionName: "sum",
                  args: [
                    {
                      type: "field",
                      value: { field: "field2", streamAlias: "" },
                    },
                  ],
                  color: "#ff0000",
                  treatAsNonTimestamp: false,
                  isDerived: false,
                  havingConditions: [],
                },
              ],
              z: [
                {
                  type: "build",
                  label: "Field 3",
                  functionName: "avg",
                  args: [
                    {
                      type: "field",
                      value: { field: "field3", streamAlias: "" },
                    },
                  ],
                  color: "#00ff00",
                  isDerived: false,
                  havingConditions: [],
                },
              ],
              breakdown: [
                {
                  type: "build",
                  label: "Field 4",
                  functionName: "count",
                  args: [
                    {
                      type: "field",
                      value: { field: "field4", streamAlias: "" },
                    },
                  ],
                  isDerived: false,
                  havingConditions: [],
                },
              ],
            },
          },
        ],
      },
      layout: {
        currentQueryIndex: 0,
      },
      meta: {
        dragAndDrop: {
          dragging: false,
          dragSource: null,
          dragSourceIndex: -1,
          dragElement: null,
          targetDragIndex: -1,
          currentDragArea: null,
        },
        stream: {
          customQueryFields: [],
        },
      },
    };

    mockUseDashboardPanelData.promqlMode = false;
    mockUseDashboardPanelData.isAddXAxisNotAllowed.value = false;
    mockUseDashboardPanelData.isAddYAxisNotAllowed.value = false;
    mockUseDashboardPanelData.isAddZAxisNotAllowed.value = false;
    mockUseDashboardPanelData.isAddBreakdownNotAllowed.value = false;
  });

  afterEach(() => {
    if (wrapper) {
      wrapper.unmount();
    }
  });

  describe("Component Initialization", () => {
    it("shows the Range/Instant selector for a custom PromQL query", () => {
      mockUseDashboardPanelData.promqlMode = true;
      wrapper = createWrapper({
        "data.queryType": "promql",
        "data.queries": [{ customQuery: true, query: "up", fields: {}, config: {} }],
      });

      expect(wrapper.find('[data-test="dashboard-promql-builder-query-type"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="dashboard-promql-builder-legend"]').exists()).toBe(false);
      mockUseDashboardPanelData.promqlMode = false;
    });

    it("renders no empty options row for a custom PromQL state timeline", () => {
      mockUseDashboardPanelData.promqlMode = true;
      wrapper = createWrapper({
        "data.type": "state-timeline",
        "data.queryType": "promql",
        "data.queries": [{ customQuery: true, query: "up", fields: {}, config: {} }],
      });

      expect(wrapper.find('[data-test="dashboard-promql-builder-query-type"]').exists()).toBe(
        false,
      );
      expect(wrapper.findComponent({ name: "PromQLBuilderOptions" }).exists()).toBe(false);
      mockUseDashboardPanelData.promqlMode = false;
    });

    it("shows no Range/Instant selector for an SQL query", () => {
      wrapper = createWrapper();

      expect(wrapper.find('[data-test="dashboard-promql-builder-query-type"]').exists()).toBe(
        false,
      );
    });

    it("should not render main content for geomap type", () => {
      wrapper = createWrapper({ "data.type": "geomap" });
      // Should render child components like DashboardGeoMapsQueryBuilder
      expect(wrapper.findComponent({ name: "DashboardGeoMapsQueryBuilder" }).exists()).toBe(true);
    });

    it("should not render main content for maps type", () => {
      wrapper = createWrapper({ "data.type": "maps" });
      // Should render child components like DashboardMapsQueryBuilder
      expect(wrapper.findComponent({ name: "DashboardMapsQueryBuilder" }).exists()).toBe(true);
    });

    it("should not render main content for sankey type", () => {
      wrapper = createWrapper({ "data.type": "sankey" });
      // Should render child components like DashboardSankeyChartBuilder
      expect(wrapper.findComponent({ name: "DashboardSankeyChartBuilder" }).exists()).toBe(true);
    });
  });

  describe("X-Axis Configuration", () => {
    beforeEach(() => {
      wrapper = createWrapper();
    });

    it("names the x, y and breakdown wells by chart orientation", () => {
      const wells = (type: string) => {
        wrapper?.unmount();
        wrapper = createWrapper({ "data.type": type });
        return [
          wrapper.vm.currentXLabel,
          wrapper.vm.currentYLabel,
          wrapper.vm.currentBreakdownLabel,
        ];
      };
      expect(wells("sunburst")).toEqual(["Group", "Size", "Sub-group"]);
      expect(wells("bar")).toEqual(["X-Axis", "Y-Axis", "Breakdown"]);
      expect(wells("h-bar")).toEqual(["Y-Axis", "X-Axis", "Breakdown"]);
      wrapper.unmount();
      wrapper = createWrapper({ "data.type": "sunburst" });
      const text = wrapper.text();
      expect(text).toContain("Group");
      expect(text).toContain("Sub-group");
      expect(text).toContain("Size");
      expect(text).not.toContain("X-Axis");
    });

    it("names the treemap wells by their job", () => {
      wrapper?.unmount();
      wrapper = createWrapper({ "data.type": "treemap" });
      expect([
        wrapper.vm.currentXLabel,
        wrapper.vm.currentYLabel,
        wrapper.vm.currentBreakdownLabel,
      ]).toEqual(["Group", "Size", "Sub-group"]);
      const text = wrapper.text();
      expect(text).toContain("Group");
      expect(text).toContain("Sub-group");
      expect(text).toContain("Size");
      expect(text).not.toContain("X-Axis");
    });

    it("names the box plot wells by their job", () => {
      const wells = (type: string) => {
        wrapper?.unmount();
        wrapper = createWrapper({ "data.type": type });
        return [wrapper.vm.currentXLabel, wrapper.vm.currentYLabel];
      };
      expect(wells("boxplot")).toEqual(["Category", "Value"]);
    });
  });

  describe("Breakdown Configuration", () => {
    beforeEach(() => {
      wrapper = createWrapper({ "data.type": "area" });
    });

    it("renders the breakdown slot for a state timeline, where it holds the row field", () => {
      wrapper.unmount();
      wrapper = createWrapper({ "data.type": "state-timeline" });
      expect(wrapper.find('[data-test="dashboard-b-layout"]').exists()).toBe(true);
      wrapper.unmount();
      wrapper = createWrapper({ "data.type": "pie" });
      expect(wrapper.find('[data-test="dashboard-b-layout"]').exists()).toBe(false);
    });
  });

  describe("Drag and Drop Functionality", () => {
    beforeEach(() => {
      wrapper = createWrapper();
    });

    it("should handle drag start for x-axis field", async () => {
      const mockEvent = { preventDefault: vi.fn(), stopPropagation: vi.fn() };

      wrapper.vm.onFieldDragStart(mockEvent, { column: "field1" }, "x", 0);

      expect(wrapper.vm.dashboardPanelData.meta.dragAndDrop.dragging).toBe(true);
      expect(wrapper.vm.dashboardPanelData.meta.dragAndDrop.dragSource).toBe("x");
      expect(wrapper.vm.dashboardPanelData.meta.dragAndDrop.dragSourceIndex).toBe(0);
    });

    it("should handle drag enter", () => {
      const mockEvent = { preventDefault: vi.fn(), stopPropagation: vi.fn() };
      wrapper.vm.onDragEnter(mockEvent, "x", 1);

      expect(wrapper.vm.dashboardPanelData.meta.dragAndDrop.targetDragIndex).toBe(1);
      expect(wrapper.vm.dashboardPanelData.meta.dragAndDrop.currentDragArea).toBe("x");
    });

    it("should handle drop for reordering within same axis", () => {
      mockUseDashboardPanelData.dashboardPanelData.meta.dragAndDrop = {
        dragSource: "x",
        dragSourceIndex: 0,
        dragElement: {
          type: "build",
          functionName: "histogram",
          args: [{ value: "5m" }, { type: "field", value: { field: "field1", streamAlias: "" } }],
        },
      };

      const mockEvent = { preventDefault: vi.fn(), stopPropagation: vi.fn() };
      wrapper.vm.onDrop(mockEvent, "x", 1);

      expect(mockUseDashboardPanelData.cleanupDraggingFields).toHaveBeenCalled();
    });

    it("should handle drop from field list to axis", () => {
      mockUseDashboardPanelData.dashboardPanelData.meta.dragAndDrop = {
        dragSource: "fieldList",
        dragElement: {
          type: "build",
          args: [{ type: "field", value: { field: "newField", streamAlias: "" } }],
        },
      };

      const mockEvent = { preventDefault: vi.fn(), stopPropagation: vi.fn() };
      wrapper.vm.onDrop(mockEvent, "x", 0);

      expect(mockUseDashboardPanelData.addXAxisItem).toHaveBeenCalled();
    });

    it("should show drag indicators during drag", () => {
      wrapper = createWrapper({
        "meta.dragAndDrop.dragging": true,
        "meta.dragAndDrop.currentDragArea": "x",
        "meta.dragAndDrop.targetDragIndex": 0,
      });

      expect(wrapper.find('[data-test="dashboard-query-builder-drag-item"]').exists()).toBe(true);
    });
  });

  describe("Having Conditions", () => {
    beforeEach(() => {
      wrapper = createWrapper();
    });

    it("should not show having conditions for heatmap charts", () => {
      wrapper = createWrapper({ "data.type": "heatmap" });

      expect(wrapper.text()).not.toContain("Having");
    });
  });

  describe("Computed Properties", () => {
    beforeEach(() => {
      wrapper = createWrapper();
    });

    it("should compute xLabel correctly", () => {
      expect(wrapper.vm.xLabel).toEqual(["histogram(field1)"]);
    });

    it("should compute yLabel correctly", () => {
      expect(wrapper.vm.yLabel).toEqual(["sum(field2)"]);
    });

    it("should compute zLabel correctly", () => {
      wrapper = createWrapper({ "data.type": "heatmap" });
      expect(wrapper.vm.zLabel).toEqual(["avg(field3)"]);
    });

    it("should compute bLabel correctly", () => {
      wrapper = createWrapper({ "data.type": "area" });
      expect(wrapper.vm.bLabel).toEqual(["count(field4)"]);
    });

    it("should compute axis hints correctly for different chart types", () => {
      const chartTypes = [
        { type: "pie", xHint: "Add one label field here" },
        {
          type: "metric",
          xHint: "X-axis field is not applicable for metric chart",
        },
        { type: "table", xHint: "Add one or more fields here" },
        { type: "heatmap", xHint: "Add one field here" },
      ];

      chartTypes.forEach(({ type, xHint }) => {
        wrapper.unmount();
        wrapper = createWrapper({ "data.type": type });
        expect(wrapper.vm.xAxisHint).toBe(xHint);
      });
    });
  });

  describe("Trigger Operators", () => {
    beforeEach(() => {
      wrapper = createWrapper();
    });

    it("should provide standard trigger operators", () => {
      const expectedOperators = [
        "count",
        "count-distinct",
        "sum",
        "avg",
        "min",
        "max",
        "p50",
        "p90",
        "p95",
        "p99",
      ];

      expectedOperators.forEach((op) => {
        expect(wrapper.vm.triggerOperators.some((item) => item.value === op)).toBe(true);
      });
    });
  });

  describe("TreatAsNonTimestamp Initialization", () => {
    it("should initialize treatAsNonTimestamp for new panel", async () => {
      wrapper = createWrapper({
        "data.id": null, // New panel
        "data.type": "table",
      });

      await wrapper.vm.$nextTick();

      const xField = wrapper.vm.dashboardPanelData.data.queries[0].fields.x[0];
      const yField = wrapper.vm.dashboardPanelData.data.queries[0].fields.y[0];

      // field1 is not timestamp column, should be true
      expect(xField.treatAsNonTimestamp).toBe(true);
      // field2 is not timestamp column, should be true
      expect(yField.treatAsNonTimestamp).toBe(true);
    });

    it("should preserve treatAsNonTimestamp for existing panel", async () => {
      wrapper = createWrapper({
        "data.id": "existing-panel",
        "data.type": "table",
        "data.queries.0.fields.x.0.treatAsNonTimestamp": true,
        "data.queries.0.fields.y.0.treatAsNonTimestamp": false,
      });

      await wrapper.vm.$nextTick();

      const xField = wrapper.vm.dashboardPanelData.data.queries[0].fields.x[0];
      const yField = wrapper.vm.dashboardPanelData.data.queries[0].fields.y[0];

      expect(xField.treatAsNonTimestamp).toBe(true);
      expect(yField.treatAsNonTimestamp).toBe(false);
    });

    it("should handle timestamp column for new panel", async () => {
      wrapper = createWrapper({
        "data.id": null,
        "data.type": "table",
        "data.queries.0.fields.x.0.column": "_timestamp",
      });

      await wrapper.vm.$nextTick();

      const xField = wrapper.vm.dashboardPanelData.data.queries[0].fields.x[0];
      expect(xField.treatAsNonTimestamp).toBe(false);
    });
  });

  describe("Edge Cases and Error Scenarios", () => {
    beforeEach(() => {
      wrapper = createWrapper();
    });

    it("should handle missing dragElement in onDrop", () => {
      mockUseDashboardPanelData.dashboardPanelData.meta.dragAndDrop = {
        dragSource: "fieldList",
        dragElement: null,
      };

      const mockEvent = { preventDefault: vi.fn(), stopPropagation: vi.fn() };
      wrapper.vm.onDrop(mockEvent, "x", 0);

      expect(mockUseDashboardPanelData.addXAxisItem).not.toHaveBeenCalled();
    });
  });

  describe("Accessibility and UX", () => {
    beforeEach(() => {
      wrapper = createWrapper();
    });

    it("should show appropriate hints for empty axes", () => {
      wrapper = createWrapper({
        "data.queries.0.fields.x": [],
        "data.queries.0.fields.y": [],
        "data.queries.0.fields.breakdown": [],
      });

      expect(wrapper.vm.xAxisHint).toContain("Add");
      expect(wrapper.vm.yAxisHint).toContain("Add");
    });
  });

  describe("a custom query field whose column is not in the query result", () => {
    const MISSING = "'x_axis_1' is not a column in the query result.";
    const customField = (alias: string) => ({
      type: "build",
      alias,
      column: alias,
      label: alias,
      functionName: null,
      args: [{ type: "field", value: { field: alias } }],
      isDerived: false,
      havingConditions: [],
    });

    beforeEach(() => {
      mockUseDashboardPanelData.getCustomQueryColumnError.mockImplementation((field: any) =>
        field?.alias === "x_axis_1" ? MISSING : "",
      );
      wrapper = createWrapper({
        "data.type": "table",
        "data.queries.0.customQuery": true,
        "data.queries.0.fields.x": [customField("x_axis_1")],
        "data.queries.0.fields.y": [customField("edits")],
        "data.queries.0.fields.z": [],
        "data.queries.0.fields.breakdown": [],
      });
    });

    afterEach(() => {
      mockUseDashboardPanelData.getCustomQueryColumnError.mockImplementation(() => "");
    });

    const chipGroup = (dataTest: string) =>
      wrapper.find(`[data-test="${dataTest}"]`).element.closest(".axis-field") as HTMLElement;

    it("gives only that chip the error border", () => {
      expect(chipGroup("dashboard-x-item-x_axis_1").className).toContain(
        "!border-input-border-error",
      );
      expect(chipGroup("dashboard-y-item-edits").className).not.toContain(
        "!border-input-border-error",
      );
    });

    it("explains the error in a tooltip on that chip only", () => {
      const errorTooltips = (dataTest: string) =>
        wrapper
          .find(`[data-test="${dataTest}"]`)
          .findAllComponents({ name: "OTooltip" })
          .filter((tooltip: any) => tooltip.props("content") === MISSING);
      expect(errorTooltips("dashboard-x-item-x_axis_1")).toHaveLength(1);
      expect(errorTooltips("dashboard-y-item-edits")).toHaveLength(0);
    });
  });

  describe("seeding a slot the stream watcher structurally cannot see", () => {
    const METRIC_STREAMS = [
      {
        name: "http_requests_total",
        stream_type: "metrics",
        metrics_meta: {
          metric_type: "Counter",
          metric_family_name: "http_requests_total",
          help: "",
          unit: "",
        },
        stats: { doc_num: 100 },
      },
    ];

    /**
     * NOTE: `createWrapper` deep-CLONES the mock panel data and swaps the clone in,
     * so the object the component mutates is only reachable AFTER mounting — see
     * `live()`. Reading the pre-mount reference asserts against a discarded object.
     */
    const live = () => mockUseDashboardPanelData.dashboardPanelData;

    const promqlPanel = (queries: any[], currentQueryIndex = 0) => {
      const dpd = mockUseDashboardPanelData.dashboardPanelData;
      mockUseDashboardPanelData.promqlMode = true;
      dpd.data.queryType = "promql";
      dpd.data.type = "bar";
      dpd.data.queries = queries;
      dpd.layout.currentQueryIndex = currentQueryIndex;
      dpd.meta.stream.streamResults = METRIC_STREAMS;
      dpd.meta.stream.streamResultsType = "metrics";
      // The PromQL builder's label picker reads this.
      dpd.meta.streamFields = { groupedFields: [] };
      return dpd;
    };

    const slot = (query: string) => ({
      query,
      customQuery: false,
      fields: {
        stream: "http_requests_total",
        stream_type: "metrics",
        x: [],
        y: [],
        z: [],
        breakdown: [],
        promql_labels: [],
        promql_operations: [],
        filter: { filterType: "group", logicalOperator: "AND", conditions: [] },
      },
      config: {},
    });

    afterEach(() => {
      mockUseDashboardPanelData.promqlMode = false;
    });

    it("seeds a NEW query tab, whose cloned stream never fires the stream watcher", async () => {
      // `addQuery` copies `fields.stream` from the current slot, so the value the
      // stream watcher tracks does not change and it never fires. The tab was left
      // with an empty query — which renders as a bare `metric{}`: a raw cumulative
      // counter, exactly what the seeding exists to prevent.
      promqlPanel([slot("sum(rate(http_requests_total{}[5m]))"), slot("")], 1);

      wrapper = createWrapper();
      await flushPromises();

      expect(live().data.queries[1].query).toContain("rate(http_requests_total");
      expect(live().data.queries[1].fields.promql_operations).toEqual([
        { id: "rate", params: ["$__rate_interval"] },
        { id: "sum", params: [[]] },
      ]);
    });

    /**
     * The scalar-math steps were renamed away from the ids panels were saved
     * under. Rendering an old panel correctly is not enough — if the builder
     * kept writing the old id back, the compatibility table could never be
     * retired. Opening the panel has to MIGRATE it.
     */
    describe("a panel saved under the previous scalar-math step ids", () => {
      const savedWithLegacyOps = (ops: any[]) => {
        const s = slot("http_requests_total{} * 8");
        s.fields.promql_operations = ops as any;
        return s;
      };

      it("rewrites the stored ids, so saving the panel migrates it", async () => {
        promqlPanel([
          savedWithLegacyOps([
            { id: "rate", params: ["$__rate_interval"] },
            { id: "__multiply_by", params: [8] },
          ]),
        ]);

        wrapper = createWrapper();
        await flushPromises();

        // The panel now holds the CURRENT id: whatever writes the dashboard next
        // persists `scalar_multiply`, and one more panel stops needing the table.
        expect(live().data.queries[0].fields.promql_operations).toEqual([
          { id: "rate", params: ["$__rate_interval"] },
          { id: "scalar_multiply", params: [8] },
        ]);
      });

      it("renders the same query it rendered before the rename", async () => {
        // The migration must be invisible in the output. If the numbers on the
        // chart move, we have not migrated the panel — we have broken it.
        promqlPanel([savedWithLegacyOps([{ id: "__multiply_by", params: [8] }])]);

        wrapper = createWrapper();
        await flushPromises();

        expect(live().data.queries[0].query).toBe("http_requests_total{} * 8");
      });

      it("migrates EVERY query tab, not just the one on screen", async () => {
        // The builder only loads the tab you are looking at. If migration
        // followed the same rule, a two-tab panel would be saved half-upgraded
        // and whether it migrated would depend on which tabs its author clicked
        // — so the compatibility table could never be retired.
        promqlPanel(
          [
            savedWithLegacyOps([{ id: "__multiply_by", params: [8] }]),
            savedWithLegacyOps([{ id: "__divide_by", params: [1024] }]),
          ],
          0, // tab 2 is never visited
        );

        wrapper = createWrapper();
        await flushPromises();

        expect(live().data.queries[1].fields.promql_operations).toEqual([
          { id: "scalar_divide", params: [1024] },
        ]);
      });

      it("leaves a panel already on the current ids untouched", async () => {
        promqlPanel([savedWithLegacyOps([{ id: "scalar_multiply", params: [8] }])]);

        wrapper = createWrapper();
        await flushPromises();

        expect(live().data.queries[0].fields.promql_operations).toEqual([
          { id: "scalar_multiply", params: [8] },
        ]);
        expect(live().data.queries[0].query).toBe("http_requests_total{} * 8");
      });
    });

    it("keeps a query switched in from code mode until the first builder edit", async () => {
      const text = 'sum by (job)(rate(http_requests_total{code=~"5.."}[5m]))';
      const written = slot(text);
      written.customQuery = true;
      promqlPanel([written]);

      wrapper = createWrapper();
      await flushPromises();
      const query = live().data.queries[0];
      query.fields.promql_labels = [{ label: "code", op: "=~", value: "5.." }] as any;
      query.fields.promql_operations = [
        { id: "rate", params: ["5m"] },
        { id: "sum", params: [["job"]] },
      ] as any;
      query.customQuery = false;
      await flushPromises();

      expect(query.query).toBe(text);

      wrapper.vm.promqlBuilderQuery.operations[1].params = [["job", "instance"]];
      await flushPromises();

      expect(query.query).toBe(
        'sum by (job, instance) (rate(http_requests_total{code=~"5.."}[5m]))',
      );

      try {
        wrapper.unmount();
      } catch {
        // jsdom cannot unmount the builder subtree a post-mount flip renders; not under test.
      }
      wrapper = null as any;
    });

    it("keeps the last query when the labels arrive past the branch cap", async () => {
      const written = slot("rate(http_requests_total{}[5m])");
      written.fields.promql_operations = [{ id: "rate", params: ["5m"] }] as any;
      promqlPanel([written]);

      wrapper = createWrapper();
      await flushPromises();
      const query = live().data.queries[0];
      wrapper.vm.promqlBuilderQuery.labels = Array.from({ length: 17 }, (_, i) => ({
        label: `l${i}`,
        op: "=",
        value: "v",
        group: 1,
        negate: true,
      }));
      await flushPromises();
      expect(query.query).toBe("rate(http_requests_total{}[5m])");

      wrapper.vm.promqlBuilderQuery.labels = [{ label: "code", op: "=", value: "500" }];
      await flushPromises();
      expect(query.query).toBe('rate(http_requests_total{code="500"}[5m])');

      try {
        wrapper.unmount();
      } catch {
        // jsdom cannot unmount the builder subtree a post-mount flip renders; not under test.
      }
      wrapper = null as any;
    });

    it("keeps each tab's switched-in text across tab switches", async () => {
      const text = 'sum by (job)(rate(http_requests_total{code=~"5.."}[5m]))';
      const written = slot(text);
      written.customQuery = true;
      const other = slot("rate(http_requests_total{}[1m])");
      other.fields.promql_operations = [{ id: "rate", params: ["1m"] }] as any;
      promqlPanel([written, other]);

      wrapper = createWrapper();
      await flushPromises();
      const first = live().data.queries[0];
      first.fields.promql_labels = [{ label: "code", op: "=~", value: "5.." }] as any;
      first.fields.promql_operations = [
        { id: "rate", params: ["5m"] },
        { id: "sum", params: [["job"]] },
      ] as any;
      first.customQuery = false;
      await flushPromises();

      live().layout.currentQueryIndex = 1;
      await flushPromises();
      live().layout.currentQueryIndex = 0;
      await flushPromises();

      expect(first.query).toBe(text);

      try {
        wrapper.unmount();
      } catch {
        // jsdom cannot unmount the builder subtree a post-mount flip renders; not under test.
      }
      wrapper = null as any;
    });

    it("never rewrites a tab that already has a query", async () => {
      const written = 'sum(rate(http_requests_total{code="500"}[1h]))';
      promqlPanel([slot("sum(rate(http_requests_total{}[5m]))"), slot(written)], 1);

      wrapper = createWrapper();
      await flushPromises();

      expect(live().data.queries[1].query).toBe(written);
    });

    it("does not write a bare metric{} before the stream list has arrived", async () => {
      // A panel restored from a URL sets `fields.stream` before `getStreams` resolves.
      // Seeding then would fall back to the bare selector and never revisit it.
      const dpd = promqlPanel([slot("")], 0);
      dpd.meta.stream.streamResults = []; // not loaded yet

      wrapper = createWrapper();
      await flushPromises();

      expect(live().data.queries[0].query).not.toBe("http_requests_total{}");

      // ...and once the list lands, the slot gets seeded properly.
      live().meta.stream.streamResults = METRIC_STREAMS;
      await flushPromises();

      expect(live().data.queries[0].query).toContain("rate(http_requests_total");
    });
  });
});
