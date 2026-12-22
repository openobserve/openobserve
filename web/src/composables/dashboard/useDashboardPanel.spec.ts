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
import { nextTick } from "vue";
import useDashboardPanelData from "./useDashboardPanel";
import { gt } from "@/types/i18n";

const addXAxisItemMock = vi.fn();
const addBreakDownAxisItemMock = vi.fn();
const resetAggregationFunctionMock = vi.fn();
const getStreamMock = vi.fn();
const getPromSeriesMock = vi.fn();

// Partial, since the dashboard utils reach @/stores, which calls createStore on load.
vi.mock("vuex", async (importOriginal) => ({
  ...(await importOriginal<typeof import("vuex")>()),
  useStore: () => ({
    state: {
      selectedOrganization: { identifier: "org-1" },
      zoConfig: {
        timestamp_column: "_ts",
        user_defined_schemas_enabled: true,
      },
    },
  }),
}));

vi.mock("../useNotifications", () => ({
  default: () => ({
    showErrorNotification: vi.fn(),
  }),
}));

vi.mock("../useStreams", () => ({
  default: () => ({
    getStreams: vi.fn(),
    getStream: (...args: any[]) => getStreamMock(...args),
  }),
}));

vi.mock("./useValuesWebSocket", () => ({
  default: () => ({
    fetchFieldValues: vi.fn(),
  }),
}));

vi.mock("@/composables/dashboard/usePanelFields", () => ({
  usePanelFields: () => ({
    promqlMode: false,
    isAddXAxisNotAllowed: false,
    isAddBreakdownNotAllowed: false,
    isAddYAxisNotAllowed: false,
    isAddZAxisNotAllowed: false,
    generateLabelFromName: vi.fn(),
    updateArrayAlias: vi.fn(),
    addXAxisItem: (...args: any[]) => addXAxisItemMock(...args),
    addYAxisItem: vi.fn(),
    addZAxisItem: vi.fn(),
    addBreakDownAxisItem: (...args: unknown[]) => addBreakDownAxisItemMock(...args),
    addLatitude: vi.fn(),
    addLongitude: vi.fn(),
    addWeight: vi.fn(),
    addMapName: vi.fn(),
    addMapValue: vi.fn(),
    addSource: vi.fn(),
    addTarget: vi.fn(),
    addValue: vi.fn(),
    removeXAxisItemByIndex: vi.fn(),
    removeYAxisItemByIndex: vi.fn(),
    removeZAxisItemByIndex: vi.fn(),
    removeBreakdownItemByIndex: vi.fn(),
    removeFilterItem: vi.fn(),
    removeLatitude: vi.fn(),
    removeLongitude: vi.fn(),
    removeWeight: vi.fn(),
    removeMapName: vi.fn(),
    removeMapValue: vi.fn(),
    removeSource: vi.fn(),
    removeTarget: vi.fn(),
    removeValue: vi.fn(),
    resetFields: vi.fn(),
    removeXYFilters: vi.fn(),
    setFieldsBasedOnChartTypeValidation: vi.fn(),
  }),
}));

vi.mock("@/composables/dashboard/usePanelAggregation", () => ({
  usePanelAggregation: () => ({
    resetAggregationFunction: (...args: any[]) => resetAggregationFunctionMock(...args),
  }),
}));

vi.mock("../useLogs/logsUtils", () => ({
  default: () => ({
    checkTimestampAlias: vi.fn(),
  }),
}));

vi.mock("@/services/metrics", () => ({
  default: {
    get_promql_series: (...args: any[]) => getPromSeriesMock(...args),
  },
}));

describe("useDashboardPanel", () => {
  beforeEach(() => {
    vi.clearAllMocks();

    getStreamMock.mockResolvedValue({
      name: "main_stream",
      schema: [{ name: "kubernetes_namespace_name" }],
      settings: {},
    });

    getPromSeriesMock.mockResolvedValue({
      data: {
        data: [
          { __name__: "cpu_usage", pod: "pod-a", region: "us" },
          { __name__: "cpu_usage", pod: "pod-b", region: "eu" },
        ],
      },
    });
  });

  // ── The four PromQL-label tests that were here ─────────────────────────────
  // They drove fetchPromQLLabels through /prometheus/api/v1/series: two on the
  // call itself, one on the time range it was given, one on its failure path.
  // Labels now come from the stream SCHEMA and values one label at a time, so
  // asserting the series call asserts the bug. Their subjects live in
  // useDashboardPanel.promqlLabels.spec.ts, against the sources that serve them.
  //
  // One BEHAVIOUR CHANGE those tests were protecting, recorded rather than
  // dropped: the label list no longer follows the panel's time range, because a
  // schema has no time range. A label whose series went quiet inside the
  // selected window is still offered. For a picker that is the better error —
  // the alternative hides a label the metric really has — and it is why the two
  // range tests could not simply be retargeted.

  it("adds and removes query entries", () => {
    const panel = useDashboardPanelData("dashboard-panel-test-1");

    panel.dashboardPanelData.data.queries[0].fields.stream = "stream-a";
    panel.dashboardPanelData.data.queries[0].fields.stream_type = "logs";

    panel.addQuery();
    expect(panel.dashboardPanelData.data.queries).toHaveLength(2);
    expect(panel.dashboardPanelData.data.queries[1].fields.stream).toBe("stream-a");
    // New query is seeded synchronously with default builder fields so the tab
    // is ready the moment it activates (no async race with stream selection).
    expect(panel.dashboardPanelData.data.queries[1].fields.y).toHaveLength(1);
    expect(panel.dashboardPanelData.data.queries[1].fields.y[0].functionName).toBe("count");

    panel.removeQuery(1);
    expect(panel.dashboardPanelData.data.queries).toHaveLength(1);
  });

  it.each(["flame-graph", "logs", "custom_chart"])(
    "adds an editable custom SQL query to a %s panel",
    (type) => {
      const panel = useDashboardPanelData(`dashboard-panel-test-add-sql-${type}`);
      panel.dashboardPanelData.data.type = type;
      panel.dashboardPanelData.data.queries[0].customQuery = true;
      panel.addQuery();
      expect(panel.dashboardPanelData.data.queries[1].customQuery).toBe(true);
    },
  );

  it("adds a builder query to a builder chart", () => {
    const bar = useDashboardPanelData("dashboard-panel-test-add-sql-bar");
    bar.dashboardPanelData.data.type = "bar";
    bar.addQuery();
    expect(bar.dashboardPanelData.data.queries[1].customQuery).toBe(false);
  });

  it("resets panel data and seeds default histogram x + count y fields", () => {
    const panel = useDashboardPanelData("dashboard-panel-test-2");
    panel.resetDashboardPanelDataAndAddTimeField();

    const fields = panel.dashboardPanelData.data.queries[0].fields;
    expect(fields.x).toHaveLength(1);
    expect(fields.x[0].functionName).toBe("histogram");
    expect(fields.y).toHaveLength(1);
    expect(fields.y[0].functionName).toBe("count");
  });

  it("turns off VRL toggle when query type changes to promql", async () => {
    const panel = useDashboardPanelData("dashboard-panel-test-3");
    panel.dashboardPanelData.layout.vrlFunctionToggle = true;

    panel.dashboardPanelData.data.queryType = "promql";
    await nextTick();

    expect(panel.dashboardPanelData.layout.vrlFunctionToggle).toBe(false);
  });

  it("drops formulas when the panel leaves PromQL", async () => {
    const panel = useDashboardPanelData("dashboard-panel-test-formula");
    panel.dashboardPanelData.data.queryType = "promql";
    panel.addQuery();
    panel.dashboardPanelData.data.queries[1].config.formula = "A * 2";
    await nextTick();

    panel.dashboardPanelData.data.queryType = "sql";
    await nextTick();

    expect(panel.dashboardPanelData.data.queries[1].config).not.toHaveProperty("formula");
  });

  it("rebuilds every other builder tab of a heatmap with its y bucketing, leaving custom SQL alone", () => {
    const panel = useDashboardPanelData("dashboard-panel-test-heatmap-tabs");
    const data = panel.dashboardPanelData;
    data.data.type = "heatmap";
    data.data.queryType = "sql";
    data.data.config.heatmap_y_bucket = { mode: "size", size: 10 };
    data.meta.streamFields.groupedFields = [
      { name: "logs", stream_alias: null, schema: [{ name: "took", type: "Int64" }] },
    ];
    const builderQuery = () => ({
      customQuery: false,
      query: "stale",
      joins: [],
      fields: {
        stream: "logs",
        stream_type: "logs",
        x: [],
        y: [{ alias: "y_axis_1", args: [{ type: "field", value: { field: "took" } }] }],
        z: [],
        breakdown: [],
        filter: { filterType: "group", logicalOperator: "AND", conditions: [] },
      },
      config: {},
    });
    data.data.queries = [builderQuery(), builderQuery(), { ...builderQuery(), customQuery: true }];
    data.layout.currentQueryIndex = 0;

    panel.regenerateOtherBuilderQueries();

    expect(data.data.queries[0].query).toBe("stale");
    expect(data.data.queries[1].query).toContain("floor(CAST(took AS DOUBLE) / 10) * 10");
    expect(data.data.queries[2].query).toBe("stale");
  });

  it("regenerates the other builder tabs of a box plot as raw values", () => {
    const panel = useDashboardPanelData("dashboard-panel-test-boxplot");
    const data = panel.dashboardPanelData;
    data.meta.streamFields.groupedFields = [{ name: "logs", schema: [{ name: "took" }] }];
    data.data.type = "boxplot";
    const builderQuery = () => ({
      query: "stale",
      customQuery: false,
      fields: {
        stream: "logs",
        stream_type: "logs",
        x: [],
        y: [
          {
            alias: "y_axis_1",
            functionName: null,
            args: [{ type: "field", value: { field: "took" } }],
          },
        ],
        z: [],
        breakdown: [],
        filter: { filterType: "group", logicalOperator: "AND", conditions: [] },
      },
      config: {},
    });
    data.data.queries = [builderQuery(), builderQuery()];
    data.layout.currentQueryIndex = 1;

    panel.regenerateOtherBuilderQueries();

    expect(data.data.queries[0].query).toContain("y_axis_1_q1");
    expect(data.data.queries[1].query).toBe("stale");
  });

  describe("switching a builder box plot to custom SQL", () => {
    const switchToCustom = (type: string, columns: string[]) => {
      const panel = useDashboardPanelData(`dashboard-panel-test-boxplot-custom-${type}`);
      const data = panel.dashboardPanelData;
      data.data.type = type;
      data.data.queryType = "sql";
      data.layout.currentQueryIndex = 0;
      data.data.queries[0].customQuery = true;
      data.data.queries[0].fields.x = [
        { alias: "x_axis_1", column: "cat", functionName: null, args: [], isDerived: false },
      ];
      data.data.queries[0].fields.y = [
        {
          alias: "y_axis_1",
          column: "val",
          functionName: null,
          args: [{ type: "field", value: { field: "val" } }],
          isDerived: false,
        },
      ];
      data.data.queries[0].fields.breakdown = [];
      data.data.queries[0].fields.z = [];
      data.meta.stream.customQueryFields = columns.map((name) => ({ name, type: "" }));
      panel.updateXYFieldsForCustomQueryMode();
      return data.data.queries[0].fields;
    };
    const summaryColumns = [
      "x_axis_1",
      "y_axis_1_min",
      "y_axis_1_q1",
      "y_axis_1_median",
      "y_axis_1_q3",
      "y_axis_1_max",
      "y_axis_1_count",
    ];

    it("maps Value to the base alias of the kept summary columns, without throwing", () => {
      const fields = switchToCustom("boxplot", summaryColumns);
      expect(fields.x.map((f: any) => f.alias)).toEqual(["x_axis_1"]);
      expect(fields.y.map((f: any) => f.alias)).toEqual(["y_axis_1"]);
      expect(fields.y[0].column).toBe("y_axis_1");
    });

    it("maps raw-value columns one to one, as before", () => {
      const fields = switchToCustom("boxplot", ["cat", "val"]);
      expect(fields.x[0].alias).toBe("cat");
      expect(fields.y[0].alias).toBe("val");
    });

    it("leaves extra columns of other chart types unmapped instead of throwing", () => {
      const fields = switchToCustom("bar", summaryColumns);
      expect(fields.y.map((f: any) => f.alias)).toEqual(["y_axis_1_min"]);
      expect(fields.z).toEqual([]);
    });
  });

  describe("flagging fields a rewritten custom query no longer returns", () => {
    const setup = (key: string) => {
      const panel = useDashboardPanelData(`dashboard-panel-test-stale-columns-${key}`, gt);
      const data = panel.dashboardPanelData;
      data.data.type = "table";
      data.data.queryType = "sql";
      data.layout.currentQueryIndex = 0;
      data.data.queries[0].customQuery = true;
      data.data.queries[0].fields.x = [{ alias: "x_axis_1", column: "x_axis_1" }];
      data.data.queries[0].fields.y = [{ alias: "y_axis_1", column: "y_axis_1" }];
      data.meta.stream.customQueryFields = [
        { name: "x_axis_1", type: "" },
        { name: "y_axis_1", type: "" },
      ];
      return { panel, data };
    };
    const setColumns = (data: any, names: string[]) => {
      data.meta.stream.customQueryFields = names.map((name) => ({ name, type: "" }));
    };

    it("explains why a field whose column is gone is invalid", () => {
      const { panel, data } = setup("pasted");
      const x = data.data.queries[0].fields.x[0];
      expect(panel.getCustomQueryColumnError(x)).toBe("");

      setColumns(data, ["family", "edits", "net_bytes"]);
      expect(panel.getCustomQueryColumnError(x)).toBe(
        "'x_axis_1' is not a column in the query result. Remove it or pick a column from Query Fields.",
      );
    });

    it("clears once the field is replaced, or the query returns the column again", () => {
      const { panel, data } = setup("cleared");
      setColumns(data, ["family", "edits"]);
      expect(panel.getCustomQueryColumnError({ alias: "family", column: "family" })).toBe("");

      const y = data.data.queries[0].fields.y[0];
      expect(panel.getCustomQueryColumnError(y)).not.toBe("");
      setColumns(data, ["family", "y_axis_1"]);
      expect(panel.getCustomQueryColumnError(y)).toBe("");
    });

    it("still remaps a single renamed column, which then is not flagged", () => {
      const { panel, data } = setup("rename");
      const old = JSON.parse(JSON.stringify(data.meta.stream.customQueryFields));
      setColumns(data, ["x_axis_1", "edits"]);
      panel.updateXYFieldsOnCustomQueryChange(old);
      const y = data.data.queries[0].fields.y[0];
      expect(y.alias).toBe("edits");
      expect(panel.getCustomQueryColumnError(y)).toBe("");
    });

    it("does not flag builder-mode fields, or when the columns are unknown", () => {
      const { panel, data } = setup("builder");
      const x = data.data.queries[0].fields.x[0];
      setColumns(data, ["family"]);
      data.data.queries[0].customQuery = false;
      expect(panel.getCustomQueryColumnError(x)).toBe("");

      data.data.queries[0].customQuery = true;
      setColumns(data, []);
      expect(panel.getCustomQueryColumnError(x)).toBe("");
    });

    it("looks up single-field slots (maps, geo map, sankey) by key", () => {
      const { panel, data } = setup("slot");
      data.data.queries[0].fields.source = { alias: "src", column: "src" };
      setColumns(data, ["src", "dst"]);
      expect(panel.getCustomQueryFieldErrorByKey("source")).toBe("");
      expect(panel.getCustomQueryFieldErrorByKey("target")).toBe("");

      setColumns(data, ["from_node", "dst"]);
      expect(panel.getCustomQueryFieldErrorByKey("source")).toBe(
        "'src' is not a column in the query result. Remove it or pick a column from Query Fields.",
      );
    });
  });

  describe("typing a custom host map query", () => {
    type AxisRow = { alias: string; column: string };
    const typeQuery = async (
      key: string,
      query: string,
      x: AxisRow[] = [],
      breakdown: AxisRow[] = [],
    ) => {
      const panel = useDashboardPanelData(`dashboard-panel-test-hostmap-${key}`);
      const data = panel.dashboardPanelData;
      addXAxisItemMock.mockImplementation(({ name }) =>
        data.data.queries[0].fields.x.push({ alias: name, column: name }),
      );
      addBreakDownAxisItemMock.mockImplementation(({ name }) =>
        data.data.queries[0].fields.breakdown.push({ alias: name, column: name }),
      );
      data.data.type = "hostmap";
      data.data.queryType = "sql";
      data.layout.currentQueryIndex = 0;
      data.data.queries[0].customQuery = true;
      data.data.queries[0].fields.x = x;
      data.data.queries[0].fields.y = [{ alias: "y_axis_1", column: "y_axis_1" }];
      data.data.queries[0].fields.breakdown = breakdown;
      await nextTick();
      data.data.queries[0].query = query;
      await vi.waitFor(() => expect(data.meta.parsedQuery).toBeTruthy());
    };
    const names = (mock: ReturnType<typeof vi.fn>) => mock.mock.calls.map(([row]) => row.name);

    afterEach(() => {
      addXAxisItemMock.mockReset();
      addBreakDownAxisItemMock.mockReset();
    });

    it("maps the first GROUP BY column to Entity and the next two to Group by", async () => {
      await typeQuery(
        "fill",
        'SELECT pod AS "x_axis_1", max(value) AS "y_axis_1", ns AS "breakdown_1", node AS "breakdown_2", zone AS "breakdown_3" FROM "s" GROUP BY x_axis_1, breakdown_1, breakdown_2, breakdown_3',
      );
      expect(names(addXAxisItemMock)).toEqual(["x_axis_1"]);
      expect(names(addBreakDownAxisItemMock)).toEqual(["breakdown_1", "breakdown_2"]);
    });

    it("never makes a time bucket or the timestamp the Entity", async () => {
      await typeQuery(
        "time",
        'SELECT histogram(_ts) AS x_axis_1, _ts, host, rack, max(cpu) AS v FROM "s" GROUP BY x_axis_1, _ts, host, rack',
      );
      expect(names(addXAxisItemMock)).toEqual(["host"]);
      expect(names(addBreakDownAxisItemMock)).toEqual(["rack"]);
    });

    it("leaves an Entity the user already picked", async () => {
      await typeQuery(
        "kept",
        'SELECT pod AS "x_axis_1", max(value) AS "y_axis_1", ns AS "breakdown_1" FROM "s" GROUP BY x_axis_1, breakdown_1',
        [{ alias: "breakdown_1", column: "breakdown_1" }],
      );
      expect(addXAxisItemMock).not.toHaveBeenCalled();
      expect(addBreakDownAxisItemMock).not.toHaveBeenCalled();
    });

    it("keeps the user's Group by when only the Entity is missing", async () => {
      await typeQuery(
        "groups-kept",
        'SELECT pod AS "x_axis_1", max(value) AS "y_axis_1", ns AS "breakdown_1" FROM "s" GROUP BY x_axis_1, breakdown_1',
        [],
        [{ alias: "breakdown_1", column: "breakdown_1" }],
      );
      expect(names(addXAxisItemMock)).toEqual(["x_axis_1"]);
      expect(addBreakDownAxisItemMock).not.toHaveBeenCalled();
    });
  });

  it("escapes stored identifiers, allows only ASC or DESC and caps a box plot's rows", () => {
    const panel = useDashboardPanelData("dashboard-panel-test-boxplot-sql");
    const data = panel.dashboardPanelData;
    data.meta.streamFields.groupedFields = [{ name: "logs", schema: [{ name: "took" }] }];
    data.data.type = "boxplot";
    const fieldOf = (alias: string, column: string, extra = {}) => ({
      alias,
      column,
      functionName: null,
      args: [{ type: "field", value: { field: column } }],
      ...extra,
    });
    const builderQuery = (sortBy: string, limit?: number) => ({
      query: "stale",
      customQuery: false,
      fields: {
        stream: 'lo"gs',
        stream_type: "logs",
        x: [fieldOf('x"; DROP', "host", { sortBy })],
        y: [fieldOf('y"', "took")],
        z: [],
        breakdown: [],
        filter: { filterType: "group", logicalOperator: "AND", conditions: [] },
      },
      config: { limit },
    });
    data.data.queries = [builderQuery("ASC; DROP"), builderQuery("desc", 5), builderQuery("asc")];
    data.layout.currentQueryIndex = 2;

    panel.regenerateOtherBuilderQueries();

    const [injected, limited] = data.data.queries;
    expect(injected.query).toContain('FROM "lo""gs"');
    expect(injected.query).toContain('GROUP BY "x""; DROP"');
    expect(injected.query).toContain('as "y""_q1"');
    expect(injected.query).not.toContain("ORDER BY");
    expect(injected.query).toMatch(/LIMIT 10000$/);
    expect(limited.query).toContain('ORDER BY "x""; DROP" DESC');
    expect(limited.query).toMatch(/LIMIT 5$/);
  });

  it("uses user defined schema when enabled", () => {
    const panel = useDashboardPanelData("dashboard-panel-test-4");

    panel.dashboardPanelData.meta.stream.userDefinedSchema = [{ name: "field_1" }];
    panel.dashboardPanelData.meta.stream.selectedStreamFields = [{ name: "fallback" }];
    panel.dashboardPanelData.meta.stream.useUserDefinedSchemas = "user_defined_schema";

    expect(panel.selectedStreamFieldsBasedOnUserDefinedSchema.value).toEqual([{ name: "field_1" }]);
  });

  it("updates grouped fields for SQL mode with joins", async () => {
    const panel = useDashboardPanelData("dashboard-panel-test-5");

    panel.dashboardPanelData.data.queryType = "sql";
    panel.dashboardPanelData.data.queries[0].fields.stream = "main_stream";
    panel.dashboardPanelData.data.queries[0].joins = [
      { stream: "joined_stream", streamAlias: "j1" },
    ];

    getStreamMock
      .mockResolvedValueOnce({ name: "main_stream", schema: [], settings: {} })
      .mockResolvedValueOnce({ name: "joined_stream", schema: [], settings: {} });

    await panel.updateGroupedFields();

    expect(getStreamMock).toHaveBeenCalledWith("main_stream", "logs", true);
    expect(getStreamMock).toHaveBeenCalledWith("joined_stream", "logs", true);
    expect(panel.dashboardPanelData.meta.streamFields.groupedFields).toEqual([
      { name: "main_stream", schema: [], settings: {}, stream_alias: undefined },
      { name: "joined_stream", schema: [], settings: {}, stream_alias: "j1" },
    ]);
  });
});
