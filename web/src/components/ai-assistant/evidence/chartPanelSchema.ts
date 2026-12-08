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

import { seriesLabel, type ChartSeries } from "./chartSeries";

/** One synthetic result row: the x time in microseconds plus one column per series. */
export type ChartPanelRow = Record<string, number | null>;

export interface ChartInjectedData {
  data: ChartPanelRow[][];
  metadata: {
    queries: {
      startTime: number;
      endTime: number;
      timeRangeGap: { seconds: number; periodAsStr: string };
      panelQueryIndex: number;
    }[];
  };
  resultMetaData: unknown[][];
}

/** Column aliases are data accessors, never shown; series names come from the field labels. */
export const CHART_X_FIELD = "ts";

const seriesField = (index: number): string => `s${index}`;

const field = (alias: string, label: string) => ({ alias, column: alias, color: null, label });

// The renderer names a series by its y label, so two equal labels would merge in the legend and tooltip.
function uniqueLabels(chart: ChartSeries): string[] {
  const seen = new Map<string, number>();
  return chart.series.map((line) => {
    const label = seriesLabel(line.name);
    const count = (seen.get(label) ?? 0) + 1;
    seen.set(label, count);
    return count > 1 ? `${label} (${count})` : label;
  });
}

/** A line panel over the answer's static series; the injected data means it never runs a query. */
export function chartPanelSchema(chart: ChartSeries): Record<string, unknown> {
  const labels = uniqueLabels(chart);
  return {
    version: 2,
    id: "assistant-chart",
    title: "",
    description: "",
    type: "line",
    queryType: "sql",
    queries: [
      {
        // Never executed, but the renderer shows its empty state when no query text exists.
        query: "-- injected: assistant chart",
        customQuery: true,
        vrlFunctionQuery: "",
        fields: {
          stream: "",
          stream_type: "logs",
          x: [field(CHART_X_FIELD, "")],
          y: labels.map((label, index) => field(seriesField(index), label)),
          z: [],
          breakdown: [],
          filter: { filterType: "group", logicalOperator: "AND", conditions: [] },
        },
        config: { promql_legend: "", time_shift: [] },
      },
    ],
    config: {
      show_legends: true,
      legends_position: "bottom",
      unit: "default",
      unit_custom: "",
      decimals: 2,
      show_symbol: false,
      line_thickness: 1.5,
      connect_nulls: false,
      no_value_replacement: "",
      axis_border_show: true,
      mark_line: [],
      drilldown: [],
      color: { mode: "palette-classic-by-series", seriesBy: "last" },
    },
  };
}

/** One row per timestamp; a series without a point at that time reads null, so its line breaks. */
export function chartInjectedData(
  chart: ChartSeries,
  range?: { from?: number; to?: number } | null,
): ChartInjectedData {
  const rows = new Map<number, ChartPanelRow>();
  chart.series.forEach((line, index) => {
    for (const [x, y] of line.points) {
      const row = rows.get(x) ?? { [CHART_X_FIELD]: x };
      row[seriesField(index)] = y;
      rows.set(x, row);
    }
  });
  const ordered = [...rows.keys()]
    .sort((a, b) => a - b)
    .map((x) => {
      const row = rows.get(x) as ChartPanelRow;
      chart.series.forEach((_, index) => (row[seriesField(index)] ??= null));
      return row;
    });
  // The axis step and label format follow this start/end span, so it covers the query window (ms) as on dashboards.
  const first = ordered[0]?.[CHART_X_FIELD] ?? 0;
  const last = ordered.at(-1)?.[CHART_X_FIELD] ?? 0;
  const from = range?.from ? range.from * 1000 : first;
  const to = range?.to ? range.to * 1000 : last;
  // The SQL time converter reads timeRangeGap.seconds unguarded and maps each resultMetaData slot.
  return {
    data: [ordered],
    metadata: {
      queries: [
        {
          startTime: ordered.length ? Math.min(from, first) : 0,
          endTime: ordered.length ? Math.max(to, last) : 0,
          timeRangeGap: { seconds: 0, periodAsStr: "" },
          panelQueryIndex: 0,
        },
      ],
    },
    resultMetaData: [[]],
  };
}
