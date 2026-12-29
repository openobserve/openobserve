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

import { MAX_CHART_POINTS } from "@/composables/assistant/pure";
import { getColorPalette, getDistinctSeriesColors } from "@/utils/dashboard/colorPalette";
import { uiIntlLocale } from "@/utils/formatters";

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

const MAX_DECIMALS = 21;

const seriesField = (index: number): string => `s${index}`;

const field = (alias: string, label: string) => ({ alias, column: alias, color: null, label });

// The renderer names a series by its y label, so two equal labels would merge in the legend and tooltip.
function uniqueLabels(chart: ChartSeries): string[] {
  const used = new Set(chart.series.map((line) => seriesLabel(line.name)));
  const emitted = new Set<string>();
  return chart.series.map((line) => {
    const label = seriesLabel(line.name);
    let unique = label;
    // A suffix skips any label another series really carries, or the legend would merge them.
    for (let n = 2; emitted.has(unique) || (unique !== label && used.has(unique)); n++)
      unique = `${label} (${n})`;
    emitted.add(unique);
    return unique;
  });
}

// Tooltips round to this, so counts need no decimals and small rates need enough to stay non-zero.
// The cap only keeps the formatter's precision sane; anything above 1e-20 still reads non-zero.
export function chartDecimals(chart: ChartSeries): number {
  const values = chart.series.flatMap((line) => line.points.map(([, y]) => y));
  const finite = values.filter((y): y is number => typeof y === "number" && Number.isFinite(y));
  if (finite.every(Number.isInteger)) return 0;
  const smallest = Math.min(...finite.filter((y) => y !== 0).map(Math.abs));
  return Math.min(MAX_DECIMALS, Math.max(2, Math.ceil(-Math.log10(smallest)) + 1));
}

/** Each series' legend label and newest value, as text the canvas legend cannot give assistive tech. */
export function chartSummary(chart: ChartSeries): { label: string; value: string }[] {
  const labels = uniqueLabels(chart);
  const format = new Intl.NumberFormat(uiIntlLocale(), {
    maximumFractionDigits: chartDecimals(chart),
  });
  return chart.series.map((line, index) => {
    const value = line.points.at(-1)?.[1];
    return {
      label: labels[index],
      value: typeof value === "number" && Number.isFinite(value) ? format.format(value) : "—",
    };
  });
}

/** A line panel fed by injected data, so it never runs a query; the title is only its accessible name. */
export function chartPanelSchema(chart: ChartSeries, title = ""): Record<string, unknown> {
  const labels = uniqueLabels(chart);
  // Name hashes collide, and without a breakdown the converter does not set the colours apart.
  const colors = getDistinctSeriesColors(labels, getColorPalette());
  return {
    version: 2,
    id: "assistant-chart",
    title,
    description: "",
    type: "line",
    queryType: "sql",
    queries: [
      {
        query: "",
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
      decimals: chartDecimals(chart),
      show_symbol: false,
      line_thickness: 1.5,
      connect_nulls: true,
      no_value_replacement: "",
      axis_border_show: true,
      mark_line: [],
      drilldown: [],
      color: {
        mode: "palette-classic-by-series",
        seriesBy: "last",
        colorBySeries: labels.map((label) => ({ value: label, color: colors.get(label) })),
      },
      // Drag-to-zoom has no handler here, so the chart would snap back after every drag.
      custom_chart_options: { toolbox: { show: false } },
    },
  };
}

/** One row per timestamp; a series without a point there reads null, and the line connects over it. */
export function chartInjectedData(
  chart: ChartSeries,
  range?: { from?: number; to?: number } | null,
): ChartInjectedData {
  const rows = new Map<number, ChartPanelRow[]>();
  chart.series.forEach((line, index) => {
    const key = seriesField(index);
    for (const [x, y] of line.points) {
      const atX = rows.get(x) ?? [];
      // Raw rows can repeat a timestamp; a second sample gets its own row so a spike is not overwritten.
      let row = atX.find((free) => !(key in free));
      if (!row) atX.push((row = { [CHART_X_FIELD]: x }));
      row[key] = y;
      rows.set(x, atX);
    }
  });
  const ordered = [...rows.keys()]
    .sort((a, b) => a - b)
    .flatMap((x) => rows.get(x) as ChartPanelRow[]);
  ordered.forEach((row) => chart.series.forEach((_, index) => (row[seriesField(index)] ??= null)));
  // The axis step and label format follow this start/end span, so it covers the query window (ms) as on dashboards.
  const first = ordered[0]?.[CHART_X_FIELD] ?? 0;
  const last = ordered.at(-1)?.[CHART_X_FIELD] ?? 0;
  // The server keeps only the newest points of a capped series, so the window's start would draw as empty.
  const capped = chart.series.some((line) => line.points.length >= MAX_CHART_POINTS);
  const from = range?.from && !capped ? range.from * 1000 : first;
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
