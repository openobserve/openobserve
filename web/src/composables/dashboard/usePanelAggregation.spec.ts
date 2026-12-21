import { describe, it, expect, beforeEach, vi } from "vitest";
import { nextTick, reactive } from "vue";
import {
  defaultFlameGraphPanelQuery,
  defaultLogsPanelQuery,
  isPanelStarterQuery,
  markPanelStarterQuery,
  orderLogsStarter,
  usePanelAggregation,
} from "./usePanelAggregation";
import { hasTypedChanges, panelPayloadSignature } from "./usePanelLivePreview";

const DEFAULT_CUSTOM_CHART_TEXT = "option = {};";
const getDefaultCustomChartText = vi.fn(() => DEFAULT_CUSTOM_CHART_TEXT);

const makeDefaultQuery = (overrides: any = {}) => ({
  query: "",
  customQuery: false,
  fields: {
    stream: "test_stream",
    stream_type: "logs",
    x: [] as any[],
    y: [] as any[],
    z: [] as any[],
    breakdown: [] as any[],
    filter: { filterType: "group", logicalOperator: "AND", conditions: [] },
    latitude: null,
    longitude: null,
    weight: null,
    name: null,
    value_for_maps: null,
    source: null,
    target: null,
    value: null,
    promql_labels: [],
  },
  config: {
    time_shift: [],
    limit: 0,
  },
  ...overrides,
});

const makePanelData = (type = "bar", queryType = "sql") =>
  reactive({
    data: {
      type,
      queryType,
      htmlContent: "html",
      markdownContent: "markdown",
      customChartContent: "custom",
      queries: [makeDefaultQuery()],
    },
    layout: {
      currentQueryIndex: 0,
    },
  });

const makeAggregation = (panelData: any) =>
  usePanelAggregation({
    dashboardPanelData: panelData,
    getDefaultQueries: () => [makeDefaultQuery()],
    getDefaultCustomChartText,
  });

describe("usePanelAggregation", () => {
  describe("resetAggregationFunction", () => {
    it("returns early without changes when queryType is promql", () => {
      const panelData = makePanelData("bar", "promql");
      panelData.data.htmlContent = "some html";
      const { resetAggregationFunction } = makeAggregation(panelData);
      resetAggregationFunction();
      // no mutation should have happened
      expect(panelData.data.htmlContent).toBe("some html");
    });

    describe("trellis layout", () => {
      it.each([
        ["pie", "sql"],
        ["stacked", "sql"],
        ["donut", "promql"],
      ])("turns trellis off when switching to %s (%s)", (type, queryType) => {
        const panelData: any = makePanelData(type, queryType);
        panelData.data.config = { trellis: { layout: "auto", num_of_columns: 2 } };
        makeAggregation(panelData).resetAggregationFunction();
        expect(panelData.data.config.trellis).toEqual({ layout: null, num_of_columns: 2 });
      });

      it("keeps trellis on when switching between trellis types", () => {
        const panelData: any = makePanelData("line");
        panelData.data.config = { trellis: { layout: "auto" } };
        makeAggregation(panelData).resetAggregationFunction();
        expect(panelData.data.config.trellis.layout).toBe("auto");
      });
    });

    describe("state-timeline chart type", () => {
      it("drops a count y and keeps only the first other y, read with max", () => {
        const panelData = makePanelData("state-timeline");
        panelData.data.queries[0].fields.y = [
          { functionName: "count", args: [{ type: "field" }] },
          { functionName: null, args: [{ type: "field" }, { type: "extra" }] },
          { functionName: "min", args: [{ type: "field" }] },
        ];
        panelData.data.queries[0].config.time_shift = [{ offSet: "1h" }] as any;
        const { resetAggregationFunction } = makeAggregation(panelData);
        resetAggregationFunction();
        const y = panelData.data.queries[0].fields.y;
        expect(y.map((item: any) => item.functionName)).toEqual(["max"]);
        expect(y[0].args).toHaveLength(1);
        expect(panelData.data.queries[0].config.time_shift).toEqual([]);
      });

      it("clears PromQL time shifts too, though PromQL keeps its fields", () => {
        const panelData = makePanelData("state-timeline", "promql");
        panelData.data.queries[0].config.time_shift = [{ offSet: "1h" }] as any;
        const { resetAggregationFunction } = makeAggregation(panelData);
        resetAggregationFunction();
        expect(panelData.data.queries[0].config.time_shift).toEqual([]);
      });
    });

    describe("hostmap chart type", () => {
      it("drops a time-bucket entity, keeps one value and two group levels", () => {
        const panelData: any = makePanelData("hostmap");
        panelData.data.config = { color: { mode: "palette-classic-by-series", fixedColor: [] } };
        const query = panelData.data.queries[0];
        query.fields.x = [{ functionName: "histogram" }, { functionName: null, alias: "gpu" }];
        query.fields.y = [
          { functionName: null, args: [{ type: "field" }, { type: "extra" }] },
          { functionName: "avg", args: [{ type: "field" }] },
        ];
        query.fields.breakdown = [{ alias: "a" }, { alias: "b" }, { alias: "c" }];
        query.config.time_shift = [{ offSet: "1h" }];
        makeAggregation(panelData).resetAggregationFunction();
        expect(query.fields.x).toEqual([{ functionName: null, alias: "gpu" }]);
        expect(query.fields.y.map((item: any) => item.functionName)).toEqual(["count"]);
        expect(query.fields.breakdown.map((item: any) => item.alias)).toEqual(["a", "b"]);
        expect(query.config.time_shift).toEqual([]);
        expect(panelData.data.config.color.mode).toBe("continuous-green-yellow-red");
      });

      it("keeps a value scale the panel already chose, and PromQL fields untouched", () => {
        const panelData: any = makePanelData("hostmap", "promql");
        panelData.data.config = { color: { mode: "continuous-temperature", fixedColor: ["#fff"] } };
        panelData.data.queries[0].fields.y = [{ functionName: "avg", args: [] }];
        makeAggregation(panelData).resetAggregationFunction();
        expect(panelData.data.config.color.mode).toBe("continuous-temperature");
        expect(panelData.data.queries[0].fields.y).toHaveLength(1);
      });

      describe.each(["sql", "promql"])("leaving the host map (%s)", (queryType) => {
        const switchTo = (panelData: any, reset: () => void, type: string) => {
          panelData.data.type = type;
          reset();
        };

        it("gives back the palette and per-series colours the host map replaced", () => {
          const panelData: any = makePanelData("line", queryType);
          const colorBySeries = [{ value: "api", color: "#ff0000" }];
          panelData.data.config = {
            color: { mode: "palette-classic", fixedColor: [], seriesBy: "last", colorBySeries },
          };
          const { resetAggregationFunction } = makeAggregation(panelData);
          switchTo(panelData, resetAggregationFunction, "hostmap");
          expect(panelData.data.config.color.mode).toBe("continuous-green-yellow-red");
          switchTo(panelData, resetAggregationFunction, "line");
          expect(panelData.data.config.color).toEqual({
            mode: "palette-classic",
            fixedColor: [],
            seriesBy: "last",
            colorBySeries,
          });
        });

        it("falls back to the by-series palette when the host map had replaced nothing", () => {
          const panelData: any = makePanelData("line", queryType);
          panelData.data.config = {};
          const { resetAggregationFunction } = makeAggregation(panelData);
          switchTo(panelData, resetAggregationFunction, "hostmap");
          switchTo(panelData, resetAggregationFunction, "bar");
          expect(panelData.data.config.color.mode).toBe("palette-classic-by-series");
        });

        it("drops the host map default of a saved host map panel", () => {
          const panelData: any = makePanelData("hostmap", queryType);
          panelData.data.config = {
            color: {
              mode: "continuous-green-yellow-red",
              fixedColor: ["green", "yellow", "red"],
              seriesBy: "last",
            },
          };
          const { resetAggregationFunction } = makeAggregation(panelData);
          switchTo(panelData, resetAggregationFunction, "line");
          expect(panelData.data.config.color.mode).toBe("palette-classic-by-series");
        });

        it("keeps a scale the user picked while on the host map", () => {
          const panelData: any = makePanelData("line", queryType);
          panelData.data.config = { color: { mode: "palette-classic-by-series", fixedColor: [] } };
          const { resetAggregationFunction } = makeAggregation(panelData);
          switchTo(panelData, resetAggregationFunction, "hostmap");
          panelData.data.config.color.mode = "continuous-temperature";
          switchTo(panelData, resetAggregationFunction, "bar");
          expect(panelData.data.config.color.mode).toBe("continuous-temperature");
        });

        it("keeps a by-value scale that the host map never replaced", () => {
          const panelData: any = makePanelData("heatmap", queryType);
          panelData.data.config = {
            color: { mode: "continuous-temperature", fixedColor: ["#fff"], seriesBy: "last" },
          };
          const { resetAggregationFunction } = makeAggregation(panelData);
          switchTo(panelData, resetAggregationFunction, "hostmap");
          switchTo(panelData, resetAggregationFunction, "line");
          expect(panelData.data.config.color.mode).toBe("continuous-temperature");
        });

        it("leaves the colours alone when the host map is picked again", () => {
          const panelData: any = makePanelData("line", queryType);
          panelData.data.config = { color: { mode: "palette-classic-by-series", fixedColor: [] } };
          const { resetAggregationFunction } = makeAggregation(panelData);
          switchTo(panelData, resetAggregationFunction, "hostmap");
          resetAggregationFunction();
          expect(panelData.data.config.color.mode).toBe("continuous-green-yellow-red");
          switchTo(panelData, resetAggregationFunction, "area");
          expect(panelData.data.config.color.mode).toBe("palette-classic-by-series");
        });
      });
    });

    // ── heatmap ──────────────────────────────────────────────────────────

    describe("heatmap chart type", () => {
      let panelData: ReturnType<typeof makePanelData>;

      beforeEach(() => {
        panelData = makePanelData("heatmap");
        panelData.data.queries[0].fields.y = [
          { functionName: "count", args: [{ type: "field" }, { type: "extra" }] },
        ];
        panelData.data.queries[0].fields.breakdown = [{ alias: "bd1" }];
      });

      it("sets y functionName to null", () => {
        const { resetAggregationFunction } = makeAggregation(panelData);
        resetAggregationFunction();
        expect(panelData.data.queries[0].fields.y[0].functionName).toBeNull();
      });

      it("trims y args to first element only", () => {
        const { resetAggregationFunction } = makeAggregation(panelData);
        resetAggregationFunction();
        expect(panelData.data.queries[0].fields.y[0].args).toHaveLength(1);
      });

      it("clears breakdown array", () => {
        const { resetAggregationFunction } = makeAggregation(panelData);
        resetAggregationFunction();
        expect(panelData.data.queries[0].fields.breakdown).toHaveLength(0);
      });

      it("resets y functionName and clears breakdown on all queries in sql multi-query mode", () => {
        const q2 = makeDefaultQuery();
        q2.fields.y = [{ functionName: "sum", args: [{ type: "field" }] }];
        q2.fields.breakdown = [{ alias: "bd1" }];
        panelData.data.queries.push(q2);
        const { resetAggregationFunction } = makeAggregation(panelData);
        resetAggregationFunction();
        expect(panelData.data.queries).toHaveLength(2);
        expect(panelData.data.queries[1].fields.y[0].functionName).toBeNull();
        expect(panelData.data.queries[1].fields.breakdown).toHaveLength(0);
      });

      it("clears htmlContent and markdownContent", () => {
        const { resetAggregationFunction } = makeAggregation(panelData);
        resetAggregationFunction();
        expect(panelData.data.htmlContent).toBe("");
        expect(panelData.data.markdownContent).toBe("");
      });

      it("resets customChartContent to default text", () => {
        const { resetAggregationFunction } = makeAggregation(panelData);
        resetAggregationFunction();
        expect(panelData.data.customChartContent).toBe(DEFAULT_CUSTOM_CHART_TEXT);
      });

      it("limits x and y to one field each", () => {
        panelData.data.queries[0].fields.x = [{ alias: "x1" }, { alias: "x2" }];
        panelData.data.queries[0].fields.y = [
          { functionName: null, args: [] },
          { functionName: null, args: [] },
        ];
        const { resetAggregationFunction } = makeAggregation(panelData);
        resetAggregationFunction();
        expect(panelData.data.queries[0].fields.x).toHaveLength(1);
        expect(panelData.data.queries[0].fields.y).toHaveLength(1);
      });

      it("clears geo/map fields in all queries", () => {
        const { resetAggregationFunction } = makeAggregation(panelData);
        resetAggregationFunction();
        const q = panelData.data.queries[0];
        expect(q.fields.latitude).toBeNull();
        expect(q.fields.longitude).toBeNull();
        expect(q.fields.weight).toBeNull();
      });
    });

    // ── bar / line / area / scatter / stacked variants ────────────────────

    describe.each([
      "bar",
      "line",
      "area",
      "scatter",
      "area-stacked",
      "stacked",
      "h-stacked",
      "h-bar",
    ])("%s chart type", (chartType) => {
      let panelData: ReturnType<typeof makePanelData>;

      beforeEach(() => {
        panelData = makePanelData(chartType);
        panelData.data.queries[0].fields.y = [
          { functionName: null, isDerived: false, args: [{ type: "field" }] },
        ];
      });

      it("sets y functionName to count when null and not derived", () => {
        const { resetAggregationFunction } = makeAggregation(panelData);
        resetAggregationFunction();
        expect(panelData.data.queries[0].fields.y[0].functionName).toBe("count");
      });

      it("clears z axis", () => {
        panelData.data.queries[0].fields.z = [{ alias: "z1" }];
        const { resetAggregationFunction } = makeAggregation(panelData);
        resetAggregationFunction();
        expect(panelData.data.queries[0].fields.z).toHaveLength(0);
      });

      it("moves second x field to breakdown when breakdown is empty", () => {
        panelData.data.queries[0].fields.x = [{ alias: "x1" }, { alias: "x2" }];
        const { resetAggregationFunction } = makeAggregation(panelData);
        resetAggregationFunction();
        expect(panelData.data.queries[0].fields.x).toHaveLength(1);
        expect(panelData.data.queries[0].fields.breakdown).toHaveLength(1);
      });

      it("keeps existing breakdown and just truncates x when breakdown is non-empty", () => {
        panelData.data.queries[0].fields.x = [{ alias: "x1" }, { alias: "x2" }];
        panelData.data.queries[0].fields.breakdown = [{ alias: "bd1" }];
        const { resetAggregationFunction } = makeAggregation(panelData);
        resetAggregationFunction();
        expect(panelData.data.queries[0].fields.x).toHaveLength(1);
        expect(panelData.data.queries[0].fields.breakdown).toHaveLength(1);
      });

      it("does not change y functionName if already set", () => {
        panelData.data.queries[0].fields.y[0].functionName = "sum";
        const { resetAggregationFunction } = makeAggregation(panelData);
        resetAggregationFunction();
        expect(panelData.data.queries[0].fields.y[0].functionName).toBe("sum");
      });

      it("resets y functionName and clears z on all queries in sql multi-query mode", () => {
        const q2 = makeDefaultQuery();
        q2.fields.y = [{ functionName: null, isDerived: false, args: [{ type: "field" }] }];
        q2.fields.z = [{ alias: "z1" }];
        panelData.data.queries.push(q2);
        const { resetAggregationFunction } = makeAggregation(panelData);
        resetAggregationFunction();
        expect(panelData.data.queries).toHaveLength(2);
        expect(panelData.data.queries[1].fields.y[0].functionName).toBe("count");
        expect(panelData.data.queries[1].fields.z).toHaveLength(0);
      });
    });

    // ── table ─────────────────────────────────────────────────────────────

    describe("table chart type", () => {
      let panelData: ReturnType<typeof makePanelData>;

      beforeEach(() => {
        panelData = makePanelData("table");
        panelData.data.queries[0].fields.y = [
          { functionName: null, isDerived: false, args: [{ type: "field" }] },
        ];
      });

      it("sets y functionName to count when null and not derived", () => {
        const { resetAggregationFunction } = makeAggregation(panelData);
        resetAggregationFunction();
        expect(panelData.data.queries[0].fields.y[0].functionName).toBe("count");
      });

      it("clears z field but preserves breakdown fields for pivot table mode", () => {
        panelData.data.queries[0].fields.z = [{ alias: "z1" }];
        panelData.data.queries[0].fields.breakdown = [{ alias: "bd1" }];
        const { resetAggregationFunction } = makeAggregation(panelData);
        resetAggregationFunction();
        expect(panelData.data.queries[0].fields.z).toHaveLength(0);
        // breakdown is intentionally preserved for table type (used in pivot table mode)
        expect(panelData.data.queries[0].fields.breakdown).toHaveLength(1);
      });

      it("resets y functionName and clears z on all queries in sql multi-query mode", () => {
        const q2 = makeDefaultQuery();
        q2.fields.y = [{ functionName: null, isDerived: false, args: [{ type: "field" }] }];
        q2.fields.z = [{ alias: "z1" }];
        panelData.data.queries.push(q2);
        const { resetAggregationFunction } = makeAggregation(panelData);
        resetAggregationFunction();
        expect(panelData.data.queries).toHaveLength(2);
        expect(panelData.data.queries[1].fields.y[0].functionName).toBe("count");
        expect(panelData.data.queries[1].fields.z).toHaveLength(0);
      });
    });

    // ── pie / donut / gauge ────────────────────────────────────────────────

    describe.each(["pie", "donut", "gauge"])("%s chart type", (chartType) => {
      let panelData: ReturnType<typeof makePanelData>;

      beforeEach(() => {
        panelData = makePanelData(chartType);
        panelData.data.queries[0].fields.y = [
          { functionName: null, isDerived: false, args: [{ type: "field" }] },
        ];
      });

      it("sets y functionName to count when null and not derived", () => {
        const { resetAggregationFunction } = makeAggregation(panelData);
        resetAggregationFunction();
        expect(panelData.data.queries[0].fields.y[0].functionName).toBe("count");
      });

      it("clears breakdown and z", () => {
        panelData.data.queries[0].fields.breakdown = [{ alias: "bd1" }];
        panelData.data.queries[0].fields.z = [{ alias: "z1" }];
        const { resetAggregationFunction } = makeAggregation(panelData);
        resetAggregationFunction();
        expect(panelData.data.queries[0].fields.breakdown).toHaveLength(0);
        expect(panelData.data.queries[0].fields.z).toHaveLength(0);
      });

      it("limits x and y to single field", () => {
        panelData.data.queries[0].fields.x = [{ alias: "x1" }, { alias: "x2" }];
        panelData.data.queries[0].fields.y = [
          { functionName: null, isDerived: false, args: [] },
          { functionName: null, isDerived: false, args: [] },
        ];
        const { resetAggregationFunction } = makeAggregation(panelData);
        resetAggregationFunction();
        expect(panelData.data.queries[0].fields.x).toHaveLength(1);
        expect(panelData.data.queries[0].fields.y).toHaveLength(1);
      });

      it("resets y functionName, clears z and breakdown on all queries in sql multi-query mode", () => {
        const q2 = makeDefaultQuery();
        q2.fields.y = [{ functionName: null, isDerived: false, args: [{ type: "field" }] }];
        q2.fields.z = [{ alias: "z1" }];
        q2.fields.breakdown = [{ alias: "bd1" }];
        panelData.data.queries.push(q2);
        const { resetAggregationFunction } = makeAggregation(panelData);
        resetAggregationFunction();
        expect(panelData.data.queries).toHaveLength(2);
        expect(panelData.data.queries[1].fields.y[0].functionName).toBe("count");
        expect(panelData.data.queries[1].fields.z).toHaveLength(0);
        expect(panelData.data.queries[1].fields.breakdown).toHaveLength(0);
      });
    });

    // ── metric ─────────────────────────────────────────────────────────────

    describe("metric chart type", () => {
      let panelData: ReturnType<typeof makePanelData>;

      beforeEach(() => {
        panelData = makePanelData("metric");
        panelData.data.queries[0].fields.x = [{ alias: "x1" }, { alias: "x2" }];
        panelData.data.queries[0].fields.y = [
          { functionName: null, isDerived: false, args: [] },
          { functionName: null, isDerived: false, args: [] },
        ];
      });

      it("removes all x axis fields", () => {
        const { resetAggregationFunction } = makeAggregation(panelData);
        resetAggregationFunction();
        expect(panelData.data.queries[0].fields.x).toHaveLength(0);
      });

      it("limits y to single field", () => {
        const { resetAggregationFunction } = makeAggregation(panelData);
        resetAggregationFunction();
        expect(panelData.data.queries[0].fields.y).toHaveLength(1);
      });

      it("resets y functionName, clears z and breakdown on all queries in sql multi-query mode", () => {
        const q2 = makeDefaultQuery();
        q2.fields.y = [{ functionName: null, isDerived: false, args: [{ type: "field" }] }];
        q2.fields.z = [{ alias: "z1" }];
        q2.fields.breakdown = [{ alias: "bd1" }];
        panelData.data.queries.push(q2);
        const { resetAggregationFunction } = makeAggregation(panelData);
        resetAggregationFunction();
        expect(panelData.data.queries).toHaveLength(2);
        expect(panelData.data.queries[1].fields.y[0].functionName).toBe("count");
        expect(panelData.data.queries[1].fields.z).toHaveLength(0);
        expect(panelData.data.queries[1].fields.breakdown).toHaveLength(0);
      });
    });

    // ── geomap ─────────────────────────────────────────────────────────────

    describe("geomap chart type", () => {
      it("clears x, y, z, breakdown, and map-specific fields", () => {
        const panelData = makePanelData("geomap");
        panelData.data.queries[0].fields.x = [{ alias: "x1" }];
        panelData.data.queries[0].fields.y = [{ functionName: "count", args: [] }];
        const { resetAggregationFunction } = makeAggregation(panelData);
        resetAggregationFunction();
        expect(panelData.data.queries[0].fields.x).toHaveLength(0);
        expect(panelData.data.queries[0].fields.y).toHaveLength(0);
        expect(panelData.data.queries[0].fields.z).toHaveLength(0);
        expect(panelData.data.queries[0].fields.breakdown).toHaveLength(0);
      });
    });

    // ── html / markdown / custom_chart ─────────────────────────────────────

    describe.each(["html", "markdown", "custom_chart"])("%s chart type", (chartType) => {
      it("preserves stream and stream_type, resets queries to default", () => {
        const panelData = makePanelData(chartType);
        panelData.data.queries[0].fields.stream = "keep_stream";
        panelData.data.queries[0].fields.stream_type = "metrics";
        const { resetAggregationFunction } = makeAggregation(panelData);
        resetAggregationFunction();
        expect(panelData.data.queries[0].fields.stream).toBe("keep_stream");
        expect(panelData.data.queries[0].fields.stream_type).toBe("metrics");
      });

      it("sets queryType to empty string", () => {
        const panelData = makePanelData(chartType);
        const { resetAggregationFunction } = makeAggregation(panelData);
        resetAggregationFunction();
        expect(panelData.data.queryType).toBe("");
      });

      it("resets currentQueryIndex to 0 (and preserves the active query's stream) when collapsing a multi-query layout", () => {
        // Reproduces the crash: on a multi-query chart with the SECOND tab
        // active, switching to a single-query type collapses queries via
        // getDefaultQueries(); the previously-active index (1) would then be
        // out of bounds and queries[currentQueryIndex] reads would throw.
        const panelData = makePanelData(chartType);
        panelData.data.queries = [makeDefaultQuery(), makeDefaultQuery()];
        panelData.data.queries[0].fields.stream = "first";
        panelData.data.queries[1].fields.stream = "second";
        panelData.data.queries[1].fields.stream_type = "metrics";
        panelData.layout.currentQueryIndex = 1;

        const { resetAggregationFunction } = makeAggregation(panelData);
        expect(() => resetAggregationFunction()).not.toThrow();

        expect(panelData.layout.currentQueryIndex).toBe(0);
        expect(panelData.data.queries).toHaveLength(1);
        // the active query's stream/type are carried onto the single query
        expect(panelData.data.queries[0].fields.stream).toBe("second");
        expect(panelData.data.queries[0].fields.stream_type).toBe("metrics");
      });
    });

    // custom_chart always uses a hand-written (custom) query, so resetting to it
    // must put the query in custom mode (otherwise the query editor is read-only).
    describe("custom_chart custom-query mode", () => {
      it("sets the query to custom mode (customQuery=true)", () => {
        const panelData = makePanelData("custom_chart");
        panelData.data.queries[0].customQuery = false;
        const { resetAggregationFunction } = makeAggregation(panelData);
        resetAggregationFunction();
        expect(panelData.data.queries[0].customQuery).toBe(true);
      });
    });

    // ── maps ───────────────────────────────────────────────────────────────

    describe("maps chart type", () => {
      it("clears x, y, z, breakdown and geo fields", () => {
        const panelData = makePanelData("maps");
        panelData.data.queries[0].fields.x = [{ alias: "x1" }];
        panelData.data.queries[0].fields.y = [{ functionName: "count", args: [] }];
        const { resetAggregationFunction } = makeAggregation(panelData);
        resetAggregationFunction();
        expect(panelData.data.queries[0].fields.x).toHaveLength(0);
        expect(panelData.data.queries[0].fields.y).toHaveLength(0);
        expect(panelData.data.queries[0].fields.latitude).toBeNull();
        expect(panelData.data.queries[0].fields.longitude).toBeNull();
        expect(panelData.data.queries[0].fields.weight).toBeNull();
      });
    });

    // ── sankey ─────────────────────────────────────────────────────────────

    describe("sankey chart type", () => {
      it("clears x, y, z, breakdown and resets filter", () => {
        const panelData = makePanelData("sankey");
        panelData.data.queries[0].fields.x = [{ alias: "x1" }];
        panelData.data.queries[0].fields.source = { alias: "src" };
        const { resetAggregationFunction } = makeAggregation(panelData);
        resetAggregationFunction();
        expect(panelData.data.queries[0].fields.x).toHaveLength(0);
        expect(panelData.data.queries[0].fields.filter.conditions).toHaveLength(0);
      });

      it("node graph clears the x/y slots like a sankey", () => {
        const panelData = makePanelData("node-graph");
        const fields = panelData.data.queries[0].fields;
        fields.x = [{ alias: "x1" }];
        fields.y = [{ alias: "y1", functionName: "count" }];
        makeAggregation(panelData).resetAggregationFunction();
        expect(fields.x).toEqual([]);
        expect(fields.y).toEqual([]);
      });
    });

    describe("bar gauge chart type", () => {
      const yField = (functionName: string | null) => ({
        functionName,
        args: [{ type: "field" }, { type: "extra" }],
      });

      it("resets like a gauge", () => {
        const panelData = makePanelData("bar-gauge");
        const fields = panelData.data.queries[0].fields;
        fields.x = [{ alias: "x1" }, { alias: "x2" }];
        fields.y = [yField("avg"), yField("sum")];
        fields.breakdown = [{ alias: "b1" }];
        makeAggregation(panelData).resetAggregationFunction();
        expect(fields.x).toHaveLength(1);
        expect(fields.y).toHaveLength(1);
        expect(fields.breakdown).toEqual([]);
      });
    });
    describe("distribution", () => {
      const yField = (functionName: string | null) => ({
        functionName,
        args: [{ type: "field" }, { type: "extra" }],
      });

      it("drops aggregation, the x fields and extra breakdowns", () => {
        const panelData = makePanelData("distribution");
        const fields = panelData.data.queries[0].fields;
        fields.x = [{ alias: "x" }];
        fields.y = [yField("count"), yField("avg")];
        fields.breakdown = [{ alias: "b1" }, { alias: "b2" }];
        panelData.data.queries[0].config.time_shift = [{ offSet: "1h" }] as any;
        makeAggregation(panelData).resetAggregationFunction();
        expect(fields.x).toEqual([]);
        expect(fields.y.map((item: any) => item.functionName)).toEqual([null, null]);
        expect(fields.y[0].args).toHaveLength(1);
        expect(fields.breakdown).toEqual([{ alias: "b1" }]);
        expect(panelData.data.queries[0].config.time_shift).toEqual([]);
      });

      it("clears y HAVING filters left over from the previous chart type", () => {
        const panelData = makePanelData("distribution");
        const fields = panelData.data.queries[0].fields;
        fields.y = [{ ...yField("count"), havingConditions: [{ operator: ">", value: 5 }] }];
        makeAggregation(panelData).resetAggregationFunction();
        expect(fields.y[0].havingConditions).toEqual([]);
      });

      it("never keeps a timestamp y, and falls back to a numeric column", () => {
        const panelData: any = makePanelData("distribution");
        panelData.meta = {
          streamFields: {
            groupedFields: [
              {
                name: "demo_app",
                schema: [
                  { name: "_timestamp", type: "Int64" },
                  { name: "host", type: "Utf8" },
                  { name: "cpu_pct", type: "Float64" },
                ],
              },
            ],
          },
        };
        const fields = panelData.data.queries[0].fields;
        fields.stream = "demo_app";
        fields.x = [{ alias: "x_axis_1", column: "_timestamp", functionName: "histogram" }];
        fields.y = [
          {
            alias: "y_axis_1",
            column: "_timestamp",
            functionName: "count",
            args: [{ type: "field", value: { field: "_timestamp" } }],
          },
        ];
        makeAggregation(panelData).resetAggregationFunction();
        expect(fields.y).toHaveLength(1);
        expect(fields.y[0]).toMatchObject({ column: "cpu_pct", functionName: null });
      });

      it("keeps a numeric y and leaves y empty when the stream has no numeric column", () => {
        const kept = makePanelData("distribution");
        kept.data.queries[0].fields.y = [
          { functionName: "avg", args: [{ type: "field", value: { field: "latency_ms" } }] },
        ];
        makeAggregation(kept).resetAggregationFunction();
        expect(kept.data.queries[0].fields.y[0].args[0].value.field).toBe("latency_ms");

        const empty = makePanelData("distribution");
        empty.data.queries[0].fields.y = [
          { functionName: "count", args: [{ type: "field", value: { field: "_timestamp" } }] },
        ];
        makeAggregation(empty).resetAggregationFunction();
        expect(empty.data.queries[0].fields.y).toEqual([]);
      });
    });
    describe("treemap chart type", () => {
      const yField = (functionName: string | null) => ({
        functionName,
        args: [{ type: "field" }, { type: "extra" }],
      });

      it("keeps every group level, one y counted and one breakdown", () => {
        const panelData = makePanelData("treemap");
        const fields = panelData.data.queries[0].fields;
        fields.x = [{ alias: "x1" }, { alias: "x2" }];
        fields.y = [yField(null), yField("sum")];
        fields.breakdown = [{ alias: "b1" }, { alias: "b2" }];
        makeAggregation(panelData).resetAggregationFunction();
        expect(fields.x).toEqual([{ alias: "x1" }, { alias: "x2" }]);
        expect(fields.y.map((item: any) => item.functionName)).toEqual(["count"]);
        expect(fields.breakdown).toEqual([{ alias: "b1" }]);
      });

      it("drops a time bucket from the group levels", () => {
        const panelData = makePanelData("treemap");
        const fields = panelData.data.queries[0].fields;
        fields.x = [
          { alias: "x_axis_1", column: "_timestamp", functionName: "histogram" },
          { alias: "x_axis_2", functionName: null },
        ];
        fields.y = [yField("count")];
        makeAggregation(panelData).resetAggregationFunction();
        expect(fields.x).toEqual([{ alias: "x_axis_2", functionName: null }]);
      });

      it("turns a size a parent tile cannot add up into a count, and keeps a sum", () => {
        const panelData = makePanelData("treemap");
        const fields = panelData.data.queries[0].fields;
        fields.x = [{ alias: "x1" }];
        fields.y = [yField("avg")];
        makeAggregation(panelData).resetAggregationFunction();
        expect(fields.y[0].functionName).toBe("count");
        expect(fields.y[0].args).toEqual([{ type: "field" }]);

        fields.y = [yField("sum")];
        makeAggregation(panelData).resetAggregationFunction();
        expect(fields.y[0].functionName).toBe("sum");
      });

      it("trims to five levels, dropping the breakdown before a group field", () => {
        const panelData = makePanelData("treemap");
        const fields = panelData.data.queries[0].fields;
        fields.x = ["x1", "x2", "x3", "x4", "x5", "x6"].map((alias) => ({ alias }));
        fields.y = [yField("count")];
        fields.breakdown = [{ alias: "b1" }];
        makeAggregation(panelData).resetAggregationFunction();
        expect(fields.x.map((item: any) => item.alias)).toEqual(["x1", "x2", "x3", "x4", "x5"]);
        expect(fields.breakdown).toEqual([]);
      });

      it("keeps the count of rows as the tile size instead of a raw column", () => {
        const panelData = makePanelData("treemap");
        const fields = panelData.data.queries[0].fields;
        const countRows = {
          alias: "y_axis_1",
          functionName: "count",
          args: [{ type: "field", value: { field: "_timestamp" } }],
          isDerived: false,
        };
        fields.y = [countRows];
        panelData.meta = {
          streamFields: {
            groupedFields: [{ name: "test_stream", schema: [{ name: "bytes", type: "Int64" }] }],
          },
        };
        makeAggregation(panelData).resetAggregationFunction();
        expect(fields.y).toEqual([countRows]);
      });
    });
    describe("sunburst chart type", () => {
      const yField = (functionName: string | null) => ({
        functionName,
        args: [{ type: "field" }, { type: "extra" }],
      });

      it("drops a time bucket from the rings", () => {
        const sunburst = makePanelData("sunburst");
        const ring = sunburst.data.queries[0].fields;
        ring.x = [{ alias: "x_axis_1", column: "_timestamp", functionName: "histogram" }];
        ring.y = [yField("count")];
        makeAggregation(sunburst).resetAggregationFunction();
        expect(ring.x).toEqual([]);
      });

      it("keeps every x ring, one y counted and one breakdown", () => {
        const sunburst = makePanelData("sunburst");
        const ring = sunburst.data.queries[0].fields;
        ring.x = [{ alias: "x1" }, { alias: "x2" }];
        ring.y = [yField(null), yField("sum")];
        ring.breakdown = [{ alias: "b1" }, { alias: "b2" }];
        makeAggregation(sunburst).resetAggregationFunction();
        expect(ring.x).toEqual([{ alias: "x1" }, { alias: "x2" }]);
        expect(ring.y.map((item: any) => item.functionName)).toEqual(["count"]);
        expect(ring.breakdown).toEqual([{ alias: "b1" }]);
      });

      it("turns a size the rings cannot add up into a count and keeps a sum", () => {
        const sunburst = makePanelData("sunburst");
        const ring = sunburst.data.queries[0].fields;
        ring.x = [{ alias: "x1" }];
        ring.y = [yField("avg")];
        makeAggregation(sunburst).resetAggregationFunction();
        expect(ring.y[0].functionName).toBe("count");
        ring.y = [yField("sum")];
        makeAggregation(sunburst).resetAggregationFunction();
        expect(ring.y[0].functionName).toBe("sum");
      });

      it("trims to five rings, dropping the breakdown when the x fields fill them", () => {
        const sunburst = makePanelData("sunburst");
        const ring = sunburst.data.queries[0].fields;
        ring.x = Array.from({ length: 6 }, (_, i) => ({ alias: `x${i + 1}` }));
        ring.y = [yField(null)];
        ring.breakdown = [{ alias: "b1" }];
        makeAggregation(sunburst).resetAggregationFunction();
        expect(ring.x.map((item: any) => item.alias)).toEqual(["x1", "x2", "x3", "x4", "x5"]);
        expect(ring.breakdown).toEqual([]);
      });

      it("keeps the default count of the timestamp as the size, never a raw field", () => {
        const sunburst = makePanelData("sunburst");
        sunburst.meta = {
          streamFields: {
            groupedFields: [{ name: "s", schema: [{ name: "bytes", type: "Int64" }] }],
          },
        };
        const ring = sunburst.data.queries[0].fields;
        ring.y = [
          {
            alias: "y_axis_1",
            column: "_timestamp",
            functionName: "count",
            args: [{ type: "field", value: { field: "_timestamp" } }],
          },
        ];
        makeAggregation(sunburst).resetAggregationFunction();
        expect(ring.y).toHaveLength(1);
        expect(ring.y[0].functionName).toBe("count");
        expect(ring.y[0].args[0].value.field).toBe("_timestamp");
      });
    });
    describe("box plot chart type", () => {
      const yField = (functionName: string | null) => ({
        functionName,
        args: [{ type: "field" }, { type: "extra" }],
      });

      it("drops aggregation and keeps one x, one y and no breakdown", () => {
        const panelData = makePanelData("boxplot");
        const fields = panelData.data.queries[0].fields;
        fields.x = [{ alias: "x1" }, { alias: "x2" }];
        fields.y = [yField("avg"), yField("sum")];
        fields.breakdown = [{ alias: "b1" }];
        panelData.data.queries[0].config.time_shift = [{ offSet: "1h" }] as any;
        makeAggregation(panelData).resetAggregationFunction();
        expect(fields.x).toEqual([{ alias: "x1" }]);
        expect(fields.y.map((item: any) => item.functionName)).toEqual([null]);
        expect(fields.y[0].args).toHaveLength(1);
        expect(fields.breakdown).toEqual([]);
        expect(panelData.data.queries[0].config.time_shift).toEqual([]);
      });

      it("never keeps a timestamp y, and falls back to a numeric column", () => {
        const panelData: any = makePanelData("boxplot");
        panelData.meta = {
          streamFields: {
            groupedFields: [
              {
                name: "demo_app",
                schema: [
                  { name: "_timestamp", type: "Int64" },
                  { name: "host", type: "Utf8" },
                  { name: "cpu_pct", type: "Float64" },
                ],
              },
            ],
          },
        };
        const fields = panelData.data.queries[0].fields;
        fields.stream = "demo_app";
        fields.x = [{ alias: "x_axis_1", column: "_timestamp", functionName: "histogram" }];
        fields.y = [
          {
            alias: "y_axis_1",
            column: "_timestamp",
            functionName: "count",
            args: [{ type: "field", value: { field: "_timestamp" } }],
          },
        ];
        makeAggregation(panelData).resetAggregationFunction();
        expect(fields.y).toHaveLength(1);
        expect(fields.y[0]).toMatchObject({ column: "cpu_pct", functionName: null });
      });

      it("keeps a numeric y and leaves y empty when the stream has no numeric column", () => {
        const kept = makePanelData("boxplot");
        kept.data.queries[0].fields.y = [
          { functionName: "avg", args: [{ type: "field", value: { field: "latency_ms" } }] },
        ];
        makeAggregation(kept).resetAggregationFunction();
        expect(kept.data.queries[0].fields.y[0].args[0].value.field).toBe("latency_ms");

        const empty = makePanelData("boxplot");
        empty.data.queries[0].fields.y = [
          { functionName: "count", args: [{ type: "field", value: { field: "_timestamp" } }] },
        ];
        makeAggregation(empty).resetAggregationFunction();
        expect(empty.data.queries[0].fields.y).toEqual([]);
      });
    });
    describe("funnel chart type", () => {
      const yField = (functionName: string | null) => ({
        functionName,
        args: [{ type: "field" }, { type: "extra" }],
      });

      it("funnel resets like a pie", () => {
        const funnel = makePanelData("funnel");
        const stages = funnel.data.queries[0].fields;
        stages.x = [{ alias: "x1" }, { alias: "x2" }];
        stages.y = [yField(null), yField("sum")];
        stages.breakdown = [{ alias: "b1" }];
        makeAggregation(funnel).resetAggregationFunction();
        expect(stages.x).toHaveLength(1);
        expect(stages.y.map((item: any) => item.functionName)).toEqual(["count"]);
        expect(stages.breakdown).toEqual([]);
      });

      it("drops a time bucket from the stage field, keeping a plain one", () => {
        const bucket = { alias: "x_axis_1", column: "_timestamp", functionName: "histogram" };
        const plain = { alias: "x_axis_2", functionName: null };
        const funnel = makePanelData("funnel");
        const stages = funnel.data.queries[0].fields;
        stages.x = [bucket];
        stages.y = [yField("count")];
        makeAggregation(funnel).resetAggregationFunction();
        expect(stages.x).toEqual([]);

        stages.x = [bucket, plain];
        makeAggregation(funnel).resetAggregationFunction();
        expect(stages.x).toEqual([plain]);
      });

      const funnelSettings = {
        unit: "bytes",
        funnel_sort: "none",
        funnel_orient: "horizontal",
        funnel_show_percent: true,
      };

      it.each(["bar", "pie", "table"])(
        "drops the funnel settings once the panel's type is %s",
        (type) => {
          const panelData: any = makePanelData(type);
          panelData.data.config = { ...funnelSettings };
          makeAggregation(panelData).resetAggregationFunction();
          expect(panelData.data.config).toEqual({ unit: "bytes" });
        },
      );

      it("keeps the funnel settings on a funnel", () => {
        const panelData: any = makePanelData("funnel");
        panelData.data.config = { ...funnelSettings };
        makeAggregation(panelData).resetAggregationFunction();
        expect(panelData.data.config).toEqual(funnelSettings);
      });
    });

    describe("flame graph and starter queries", () => {
      const twoQueries = (type: string) => {
        const panelData = makePanelData(type);
        panelData.data.queries.push(makeDefaultQuery({ query: "SELECT 2" }));
        panelData.layout.currentQueryIndex = 1;
        panelData.data.queries[1].fields.stream = "demo_app";
        panelData.data.queries[1].config.time_shift = [{ offSet: "1h" }] as any;
        return panelData;
      };

      it("flame graph resets to a starter custom SQL query on the chosen stream", () => {
        const panelData = twoQueries("flame-graph");
        makeAggregation(panelData).resetAggregationFunction();
        expect(panelData.data.queries).toHaveLength(1);
        expect(panelData.data.queries[0]).toMatchObject({
          customQuery: true,
          query:
            'SELECT "stack", count(*) AS value FROM "demo_app" GROUP BY "stack" ORDER BY value DESC',
        });
        expect(panelData.data.queries[0].config.time_shift).toEqual([]);
        expect(panelData.data.queryType).toBe("sql");
        expect((panelData.layout as any).showQueryBar).toBe(true);
        expect(defaultFlameGraphPanelQuery("")).toBe("");
      });

      it("orders the starter's stacks by value, largest first, with no LIMIT to hide the row cap", () => {
        const sql = defaultFlameGraphPanelQuery("demo_app");
        expect(sql).toMatch(/ ORDER BY value DESC$/);
        expect(sql).not.toMatch(/\bLIMIT\b/i);
      });

      const starterFor = (stack: string, value: string) =>
        `SELECT "${stack}", ${value} AS value FROM "s" GROUP BY "${stack}" ORDER BY value DESC`;

      it.each([
        [
          "a stack-like text column and a value-like number column",
          [
            { name: "_timestamp", type: "Int64" },
            { name: "count", type: "Int64" },
            { name: "stacktrace", type: "Utf8" },
          ],
          starterFor("stacktrace", 'sum("count")'),
        ],
        [
          "the stack placeholder when no text column is named like a stack, as on a logs stream",
          [
            { name: "_timestamp", type: "Int64" },
            { name: "body", type: "Utf8" },
            { name: "severity", type: "Utf8" },
            { name: "code", type: "Int64" },
          ],
          starterFor("stack", "count(*)"),
        ],
        [
          "a stack-like column rather than an earlier free-text column",
          [
            { name: "body", type: "Utf8" },
            { name: "frames", type: "Utf8" },
          ],
          starterFor("frames", "count(*)"),
        ],
        [
          "a row count when the value-like column holds text",
          [
            { name: "samples", type: "Utf8" },
            { name: "stack", type: "Utf8" },
          ],
          starterFor("stack", "count(*)"),
        ],
        [
          "text typed as Utf8View or string",
          [
            { name: "frames", type: "Utf8View" },
            { name: "samples", type: "Int64" },
          ],
          starterFor("frames", 'sum("samples")'),
        ],
        ["a string column", [{ name: "folded", type: "string" }], starterFor("folded", "count(*)")],
      ])("builds the starter from %s", (_case, schema, expected) => {
        expect(defaultFlameGraphPanelQuery("s", schema)).toBe(expected);
      });

      const seededFlame = () => {
        const panelData: any = makePanelData("flame-graph");
        panelData.meta = { streamFields: { groupedFields: [] } };
        makeAggregation(panelData).resetAggregationFunction();
        return panelData;
      };
      const flameSchema = [
        { name: "samples", type: "Int64" },
        { name: "stack", type: "Utf8" },
      ];

      it("reseeds an untouched starter once its own stream's fields load", async () => {
        const panelData = seededFlame();
        expect(panelData.data.queries[0].query).toBe(defaultFlameGraphPanelQuery("test_stream"));
        panelData.meta.streamFields.groupedFields = [{ name: "other", schema: flameSchema }];
        await nextTick();
        expect(panelData.data.queries[0].query).toBe(defaultFlameGraphPanelQuery("test_stream"));
        panelData.meta.streamFields.groupedFields = [{ name: "test_stream", schema: flameSchema }];
        await nextTick();
        expect(panelData.data.queries[0].query).toBe(
          'SELECT "stack", sum("samples") AS value FROM "test_stream" GROUP BY "stack" ORDER BY value DESC',
        );
        expect(isPanelStarterQuery(panelData.data.queries[0])).toBe(true);
      });

      it("never reseeds SQL the user edited when the fields load", async () => {
        const panelData = seededFlame();
        panelData.data.queries[0].query = 'SELECT stack, 1 AS value FROM "test_stream"';
        panelData.meta.streamFields.groupedFields = [{ name: "test_stream", schema: flameSchema }];
        await nextTick();
        expect(panelData.data.queries[0].query).toBe('SELECT stack, 1 AS value FROM "test_stream"');
      });

      it("keeps hand-written SQL on a switch to flame graph", () => {
        const typed = makePanelData("flame-graph");
        Object.assign(typed.data.queries[0], {
          customQuery: true,
          query: 'SELECT stack, count(*) AS value FROM "test_stream" GROUP BY stack',
        });
        makeAggregation(typed).resetAggregationFunction();
        expect(typed.data.queries[0]).toMatchObject({
          customQuery: true,
          query: 'SELECT stack, count(*) AS value FROM "test_stream" GROUP BY stack',
        });
      });

      it.each(["flame-graph", "logs"])(
        "returns an empty SQL tab with no builder fields to the builder on a switch from %s to a line chart",
        (type) => {
          const panelData = makePanelData(type);
          const { resetAggregationFunction } = makeAggregation(panelData);
          resetAggregationFunction();
          panelData.data.queries.push(makeDefaultQuery({ customQuery: true, query: "" }));
          panelData.data.queries.push(
            makeDefaultQuery({
              customQuery: true,
              query: "",
              fields: { ...makeDefaultQuery().fields, x: [{ alias: "x_axis_1" }] },
            }),
          );
          panelData.data.type = "line";
          resetAggregationFunction();
          const [, added, toggled] = panelData.data.queries;
          expect(added.customQuery).toBe(false);
          expect(added.fields.y.map((field: any) => field.functionName)).toEqual(["count"]);
          expect(toggled.customQuery).toBe(true);
        },
      );

      it("keeps an empty custom SQL tab in custom mode on a switch from a bar to a line chart", () => {
        const panelData = makePanelData("bar");
        Object.assign(panelData.data.queries[0], { customQuery: true, query: "" });
        const { resetAggregationFunction } = makeAggregation(panelData);
        panelData.data.type = "line";
        resetAggregationFunction();
        expect(panelData.data.queries[0]).toMatchObject({ customQuery: true, query: "" });
      });

      it("keeps a later empty custom SQL tab in custom mode when the line chart is picked again", () => {
        const panelData = makePanelData("flame-graph");
        const { resetAggregationFunction } = makeAggregation(panelData);
        resetAggregationFunction();
        panelData.data.type = "line";
        resetAggregationFunction();
        panelData.data.queries.push(makeDefaultQuery({ customQuery: true, query: "" }));
        resetAggregationFunction();
        expect(panelData.data.queries[1]).toMatchObject({ customQuery: true, query: "" });
      });

      it("returns an untouched flame graph starter to the builder on a switch to a line chart", () => {
        const panelData = makePanelData("flame-graph");
        panelData.data.queries[0].fields.stream = "test_stream";
        makeAggregation(panelData).resetAggregationFunction();
        expect(panelData.data.queries[0].query).toBe(defaultFlameGraphPanelQuery("test_stream"));
        expect(isPanelStarterQuery(panelData.data.queries[0])).toBe(true);
        panelData.data.type = "line";
        makeAggregation(panelData).resetAggregationFunction();
        const [query] = panelData.data.queries;
        expect(query.customQuery).toBe(false);
        expect(query.query).toBe("");
        expect(query.fields.x.map((field: any) => field.alias)).toEqual(["x_axis_1"]);
        expect(query.fields.y.map((field: any) => field.functionName)).toEqual(["count"]);
      });

      it("leaves hand-written SQL in custom mode on a switch to a builder chart", () => {
        const panelData = makePanelData("state-timeline");
        Object.assign(panelData.data.queries[0], {
          customQuery: true,
          query: 'SELECT histogram(_timestamp) AS x, count(*) AS y FROM "test_stream" GROUP BY x',
        });
        makeAggregation(panelData).resetAggregationFunction();
        expect(panelData.data.queries[0].customQuery).toBe(true);
        expect(panelData.data.queries[0].query).toContain("histogram(_timestamp)");
      });
    });

    describe("alert list", () => {
      const twoQueries = (type: string) => {
        const panelData = makePanelData(type);
        panelData.data.queries.push(makeDefaultQuery({ query: "SELECT 2" }));
        panelData.layout.currentQueryIndex = 1;
        panelData.data.queries[1].fields.stream = "demo_app";
        panelData.data.queries[1].config.time_shift = [{ offSet: "1h" }] as any;
        return panelData;
      };

      it("keeps one empty builder query and no query type", () => {
        const panelData = twoQueries("alert-list");
        makeAggregation(panelData).resetAggregationFunction();
        expect(panelData.data.queries).toHaveLength(1);
        expect(panelData.data.queries[0]).toMatchObject({ customQuery: false, query: "" });
        expect(panelData.data.queries[0].fields.stream).toBe("demo_app");
        expect(panelData.data.queryType).toBe("");
      });
    });

    describe("logs", () => {
      it("logs resets to one custom SQL query on the chosen stream, newest rows first", () => {
        const panelData = makePanelData("logs");
        panelData.data.queries.push(makeDefaultQuery({ query: "SELECT 2" }));
        panelData.layout.currentQueryIndex = 1;
        panelData.data.queries[1].fields.stream = "demo_app";
        panelData.data.queries[1].config.time_shift = [{ offSet: "1h" }] as any;
        usePanelAggregation({
          dashboardPanelData: panelData,
          getDefaultQueries: () => [makeDefaultQuery()],
          getDefaultCustomChartText,
          getTimestampColumn: () => "ts",
        }).resetAggregationFunction();
        expect(panelData.data.queries).toHaveLength(1);
        expect(panelData.layout.currentQueryIndex).toBe(0);
        const [query] = panelData.data.queries;
        expect(query.customQuery).toBe(true);
        expect(query.fields.stream).toBe("demo_app");
        expect(query.query).toBe('SELECT * FROM "demo_app" ORDER BY ts DESC LIMIT 100');
        expect(query.config.time_shift).toEqual([]);
        expect(panelData.data.queryType).toBe("sql");
        expect((panelData.layout as any).showQueryBar).toBe(true);
        expect(panelData.data.htmlContent).toBe("");
        expect(panelData.data.markdownContent).toBe("");
      });

      it("keeps hand-written SQL on a switch to logs", () => {
        const typed = makePanelData("logs");
        Object.assign(typed.data.queries[0], {
          customQuery: true,
          query: "SELECT host, message FROM \"test_stream\" WHERE level = 'error'",
        });
        makeAggregation(typed).resetAggregationFunction();
        expect(typed.data.queries[0]).toMatchObject({
          customQuery: true,
          query: "SELECT host, message FROM \"test_stream\" WHERE level = 'error'",
        });
      });

      it("returns an untouched logs starter to the builder on a switch to a line chart", () => {
        const panelData = makePanelData("logs");
        panelData.data.queries[0].fields.stream = "test_stream";
        makeAggregation(panelData).resetAggregationFunction();
        expect(isPanelStarterQuery(panelData.data.queries[0])).toBe(true);
        panelData.data.type = "line";
        makeAggregation(panelData).resetAggregationFunction();
        const [query] = panelData.data.queries;
        expect(query.customQuery).toBe(false);
        expect(query.query).toBe("");
        expect(query.fields.x.map((field: any) => field.alias)).toEqual(["x_axis_1"]);
        expect(query.fields.y.map((field: any) => field.functionName)).toEqual(["count"]);
      });

      it("keeps hand-written SQL that looks like the starter on a switch to a builder chart", () => {
        const panelData = makePanelData("line");
        Object.assign(panelData.data.queries[0], {
          customQuery: true,
          query: 'SELECT * FROM "default" ORDER BY _timestamp DESC LIMIT 100',
        });
        makeAggregation(panelData).resetAggregationFunction();
        expect(panelData.data.queries[0]).toMatchObject({
          customQuery: true,
          query: 'SELECT * FROM "default" ORDER BY _timestamp DESC LIMIT 100',
        });
      });

      it("keeps hand-written SQL on another stream when a table switches to logs", () => {
        const panelData = makePanelData("logs");
        Object.assign(panelData.data.queries[0], {
          customQuery: true,
          query: 'SELECT * FROM "other_stream" ORDER BY _timestamp DESC LIMIT 100',
        });
        panelData.data.queries[0].fields.stream = "test_stream";
        makeAggregation(panelData).resetAggregationFunction();
        expect(panelData.data.queries[0].query).toBe(
          'SELECT * FROM "other_stream" ORDER BY _timestamp DESC LIMIT 100',
        );
        expect(isPanelStarterQuery(panelData.data.queries[0])).toBe(false);
      });

      it("orders the logs starter oldest first by fetching the earliest rows", () => {
        const oldest = defaultLogsPanelQuery("s", "_timestamp", "oldest");
        expect(oldest).toBe('SELECT * FROM "s" ORDER BY _timestamp ASC LIMIT 100');
        const query = { query: defaultLogsPanelQuery("s", "_timestamp") };
        markPanelStarterQuery(query);
        orderLogsStarter(query, "oldest");
        expect(query.query).toBe(oldest);
        expect(isPanelStarterQuery(query)).toBe(true);
        orderLogsStarter(query, "newest");
        expect(query.query).toBe(defaultLogsPanelQuery("s", "_timestamp"));
        const typed = { query: defaultLogsPanelQuery("s", "_timestamp") };
        orderLogsStarter(typed, "oldest");
        expect(typed.query).toBe(defaultLogsPanelQuery("s", "_timestamp"));
      });
    });
  });
  describe("stream change on an untouched starter", () => {
    const seeded = (type: string) => {
      const panelData = makePanelData(type);
      makeAggregation(panelData).resetAggregationFunction();
      return panelData;
    };

    it("rebuilds the logs starter for the new stream and runs it as a builder edit", async () => {
      const panelData = seeded("logs");
      const applied = JSON.parse(JSON.stringify(panelData.data));
      panelData.data.queries[0].fields.stream = "other_stream";
      await nextTick();

      const [query] = panelData.data.queries;
      expect(query.query).toBe(defaultLogsPanelQuery("other_stream", "_timestamp"));
      expect(isPanelStarterQuery(query)).toBe(true);
      expect(hasTypedChanges(panelData.data, applied)).toBe(false);
      expect(panelPayloadSignature(panelData.data)).not.toBe(panelPayloadSignature(applied));
    });

    it("keeps the stored oldest-first order", async () => {
      const panelData = seeded("logs");
      (panelData.data as any).config = { logs_order: "oldest" };
      panelData.data.queries[0].fields.stream = "other_stream";
      await nextTick();
      expect(panelData.data.queries[0].query).toBe(
        defaultLogsPanelQuery("other_stream", "_timestamp", "oldest"),
      );
    });

    it("rebuilds the flame graph starter for the new stream", async () => {
      const panelData = seeded("flame-graph");
      panelData.data.queries[0].fields.stream = "profiles";
      await nextTick();
      expect(panelData.data.queries[0].query).toBe(defaultFlameGraphPanelQuery("profiles"));
    });

    it("never touches SQL the user edited", async () => {
      const panelData = seeded("logs");
      const typed = 'SELECT message FROM "test_stream" LIMIT 10';
      panelData.data.queries[0].query = typed;
      panelData.data.queries[0].fields.stream = "other_stream";
      await nextTick();
      expect(panelData.data.queries[0].query).toBe(typed);
    });

    it("leaves builder queries alone", async () => {
      const panelData = makePanelData("bar");
      makeAggregation(panelData);
      panelData.data.queries[0].query = 'SELECT * FROM "test_stream"';
      markPanelStarterQuery(panelData.data.queries[0]);
      panelData.data.queries[0].fields.stream = "other_stream";
      await nextTick();
      expect(panelData.data.queries[0].query).toBe('SELECT * FROM "test_stream"');
    });
  });
});
