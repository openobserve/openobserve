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

// The point menu on SQL metric, gauge and bar gauge panels, drawn by the real converters.
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { gt } from "@/types/i18n";
import searchService from "@/services/search";
import { convertPanelData } from "@/utils/dashboard/convertPanelData";
import { filtersWhere } from "@/utils/dashboard/chartPointExplore";
import { usePanelDrilldown } from "./usePanelDrilldown";

vi.mock("@/aws-exports", () => ({ default: { isEnterprise: "false" } }));

const START_US = 1704067200000000;
const END_US = 1704068400000000;

const store = {
  state: {
    theme: "light",
    timezone: "UTC",
    selectedOrganization: { identifier: "default" },
    zoConfig: { timestamp_column: "_timestamp", max_dashboard_series: 100, features: {} },
  },
  dispatch: vi.fn(),
};

const service = {
  label: "service",
  alias: "x_axis_1",
  column: "service",
  args: [{ type: "field", value: { field: "service" } }],
};
const count = {
  label: "Requests",
  alias: "y_axis_1",
  column: "_timestamp",
  functionName: "count",
  aggregationFunction: "count",
  args: [{ type: "field", value: { field: "_timestamp" } }],
};

const queryOn = (stream: string, x: any[], hide: boolean) => ({
  query: `SELECT count(_timestamp) AS y_axis_1 FROM "${stream}" WHERE ${stream}_only = 1`,
  customQuery: false,
  fields: { stream, stream_type: "logs", x, y: [count], z: [], breakdown: [] },
  config: { min: 0, max: 100, hide },
  joins: [],
});

// Converts only the shown queries, each with metadata pointing into them, as the renderer does.
const drawn = async (
  type: string,
  streams: string[],
  data: any[][],
  { x = [], hidden = [] }: { x?: any[]; hidden?: number[] } = {},
) => {
  const schema = {
    id: "p",
    type,
    queryType: "sql",
    config: { drilldown: [], unit: "default", decimals: 0 },
    queries: streams.map((stream, i) => queryOn(stream, x, hidden.includes(i))),
  };
  const metadata = {
    queries: streams.map((stream, panelQueryIndex) => ({
      query: schema.queries[panelQueryIndex].query,
      startTime: START_US,
      endTime: END_US,
      timeRangeGap: { seconds: 0, periodAsStr: "" },
      panelQueryIndex,
    })),
  };
  const kept = streams.map((_, i) => i).filter((i) => !hidden.includes(i));
  const shownData = kept.map((i) => data[i]);
  const result: any = await convertPanelData(
    { ...schema, queries: kept.map((i) => schema.queries[i]) },
    shownData,
    store,
    { value: { offsetWidth: 800, offsetHeight: 400 } },
    { value: null },
    { value: shownData.map(() => []) },
    { queries: kept.map((i, shown) => ({ ...metadata.queries[i], panelQueryIndex: shown })) },
    { height: "400px" },
    { value: [] },
    false,
  );
  const api = usePanelDrilldown({
    panelSchema: { value: schema },
    variablesData: { value: { values: [] } },
    selectedTimeObj: { value: { start_time: new Date(START_US), end_time: new Date(END_US) } },
    metadata: { value: metadata },
    data: { value: data },
    panelData: { value: result },
    filteredData: { value: shownData },
    resultMetaData: { value: data.map(() => []) },
    store,
    route: { query: {} },
    router: { push: vi.fn(), resolve: vi.fn(() => ({ href: "" })) },
    emit: vi.fn(),
    allowAnnotationsAdd: { value: false },
    isAddAnnotationMode: { value: false },
    editAnnotation: vi.fn(),
    handleAddAnnotation: vi.fn(),
    chartPanelRef: { value: { offsetHeight: 400, offsetWidth: 800 } },
    drilldownPopUpRef: { value: { style: {}, offsetHeight: 20, offsetWidth: 40 } },
    annotationPopupRef: { value: { style: {}, offsetHeight: 20, offsetWidth: 40 } },
    selectedAnnotationData: { value: null },
    isCursorOverPanel: { value: true },
    showErrorNotification: vi.fn(),
    t: gt,
    onExemplarClick: vi.fn(),
    findRelatedTelemetry: vi.fn(),
    allowPointExplore: { value: true },
    sqlResultIndex: (position: number) => kept[position],
  } as any);
  return { api, series: result.options.series as any[] };
};

// What ECharts reports for a right-click on the value drawn for `value` (a metric cell, a dial, a bar).
const pointAt = (type: string, series: any[], value: number) => {
  if (type === "metric") {
    const seriesIndex = series.findIndex((s) => s._metricRaw === value);
    return { componentType: "series", seriesType: "custom", seriesIndex };
  }
  if (type === "gauge") {
    const seriesIndex = series.findIndex((s) => s.type === "gauge" && s.data?.[0]?.value === value);
    const data = series[seriesIndex].data[0];
    return { componentType: "series", seriesType: "gauge", seriesIndex, name: data.name, data };
  }
  const seriesIndex = series.findIndex((s) => s.type === "bar" && !s.silent);
  const dataIndex = series[seriesIndex].data.findIndex((d: any) => d.rawValue === value);
  const data = series[seriesIndex].data[dataIndex];
  return {
    componentType: "series",
    seriesType: "bar",
    seriesIndex,
    dataIndex,
    name: data.name,
    data,
  };
};

describe("point menu on SQL metric, gauge and bar gauge panels", () => {
  it.each(["metric", "gauge", "bar-gauge"])(
    "%s: View logs opens the query's whole range, with no group-by to filter",
    async (type) => {
      const { api, series } = await drawn(type, ["app"], [[{ y_axis_1: 3 }]]);
      expect(await api.explorePoint(pointAt(type, series, 3))).toBe(true);

      expect(api.pointExplore.value?.target).toMatchObject({
        queryIndex: 0,
        stream: "app",
        streamType: "logs",
        startTime: START_US,
        endTime: END_US,
        timeSlice: "panelRange",
        filters: [],
      });
      expect(api.pointExplore.value?.logs).toEqual({
        state: "enabled",
        detail: "Whole range 00:00–00:20",
      });
    },
  );

  it.each(["metric", "gauge", "bar-gauge"])(
    "%s with two queries: each value opens its own query's stream",
    async (type) => {
      const { api, series } = await drawn(
        type,
        ["app", "db"],
        [[{ y_axis_1: 3 }], [{ y_axis_1: 7 }]],
      );
      await api.explorePoint(pointAt(type, series, 7));
      expect(api.pointExplore.value?.target).toMatchObject({ queryIndex: 1, stream: "db" });

      await api.explorePoint(pointAt(type, series, 3));
      expect(api.pointExplore.value?.target).toMatchObject({ queryIndex: 0, stream: "app" });
    },
  );

  it.each(["gauge", "bar-gauge"])(
    "%s: a label's dial filters its raw value, (null) and (empty) included",
    async (type) => {
      const rows = [
        { x_axis_1: null, y_axis_1: 1 },
        { x_axis_1: "", y_axis_1: 2 },
        { x_axis_1: "checkout", y_axis_1: 3 },
      ];
      const { api, series } = await drawn(type, ["app"], [rows], { x: [service] });
      const where = async (value: number) => {
        await api.explorePoint(pointAt(type, series, value));
        return filtersWhere("", api.pointExplore.value?.target.filters ?? []);
      };

      expect(await where(1)).toBe("service IS NULL");
      expect(await where(2)).toBe("service = ''");
      expect(await where(3)).toBe("service = 'checkout'");
    },
  );

  it.each(["gauge", "bar-gauge"])(
    "%s: a whitespace label drawn as (empty) filters its own value",
    async (type) => {
      const rows = [{ x_axis_1: "  ", y_axis_1: 4 }];
      const { api, series } = await drawn(type, ["app"], [rows], { x: [service] });
      await api.explorePoint(pointAt(type, series, 4));

      expect(api.pointExplore.value?.target.filters).toEqual([{ field: "service", value: "  " }]);
    },
  );

  it.each(["gauge", "bar-gauge"])(
    "%s: a NULL dial and a dial whose value is the text (null) filter apart",
    async (type) => {
      const rows = [
        { x_axis_1: null, y_axis_1: 1 },
        { x_axis_1: "(null)", y_axis_1: 2 },
      ];
      const { api, series } = await drawn(type, ["app"], [rows], { x: [service] });
      const where = async (value: number) => {
        await api.explorePoint(pointAt(type, series, value));
        return filtersWhere("", api.pointExplore.value?.target.filters ?? []);
      };

      expect(await where(1)).toBe("service IS NULL");
      expect(await where(2)).toBe("service = '(null)'");
    },
  );

  it.each(["metric", "gauge", "bar-gauge"])(
    "%s with its first query hidden: the shown value opens its own query and WHERE",
    async (type) => {
      const resultSchema = vi
        .spyOn(searchService, "result_schema")
        .mockImplementation(async (args: any) => {
          const where = String(args.query.query.sql).split(" WHERE ")[1];
          return { data: { where_clause: where, cross_links: {} } } as any;
        });
      onTestFinished(() => resultSchema.mockRestore());
      const { api, series } = await drawn(
        type,
        ["hidden", "shown"],
        [[{ y_axis_1: 3 }], [{ y_axis_1: 7 }]],
        { hidden: [0] },
      );
      expect(await api.explorePoint(pointAt(type, series, 7))).toBe(true);
      const target = api.pointExplore.value!.target;
      expect(target).toMatchObject({ queryIndex: 1, resultIndex: 1, stream: "shown" });

      await api.ensureDrilldownSchema(target.queryIndex, true, target.resultIndex);
      expect(api.panelBaseWhere.value).toBe("shown_only = 1");
    },
  );
});
