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

import type { ByState, GpuState } from "@/services/ai_factory";
import { escapeHtml } from "@/utils/html";

/** The theme colours a chart needs, resolved to literals because ECharts is a canvas. */
export interface AiFactoryChartTheme {
  states: Record<GpuState, string>;
  series: string[];
  axisLabel: string;
  splitLine: string;
  tooltipBg: string;
  tooltipBorder: string;
  tooltipText: string;
  cell: string;
}

export interface RackCell {
  rack: string;
  state: GpuState;
  gpuCount: number;
}

const tooltipOf = (theme: AiFactoryChartTheme) => ({
  backgroundColor: theme.tooltipBg,
  borderColor: theme.tooltipBorder,
  textStyle: { color: theme.tooltipText },
});

/** Columns for a roughly 2:1 grid of `count` cells. */
export const gridColumns = (count: number): number =>
  Math.max(1, Math.ceil(Math.sqrt(Math.max(count, 1) * 2)));

/**
 * One cell per rack, coloured by its worst state. The datum carries the rack
 * name so a click maps straight back to the entity. `tooltip` gets the rack
 * name HTML-escaped, because ECharts renders the tooltip as HTML.
 */
export const rackGridOption = (
  cells: RackCell[],
  theme: AiFactoryChartTheme,
  tooltip: (cell: RackCell) => string,
) => {
  const cols = gridColumns(cells.length);
  const rows = Math.max(1, Math.ceil(cells.length / cols));
  return {
    animation: false,
    grid: { left: 4, right: 4, top: 4, bottom: 4 },
    tooltip: {
      ...tooltipOf(theme),
      formatter: (params: { data?: { cell?: RackCell } }) =>
        params.data?.cell
          ? tooltip({ ...params.data.cell, rack: escapeHtml(params.data.cell.rack) })
          : "",
    },
    xAxis: { type: "category", show: false, data: Array.from({ length: cols }, (_, i) => i) },
    yAxis: {
      type: "category",
      show: false,
      inverse: true,
      data: Array.from({ length: rows }, (_, i) => i),
    },
    series: [
      {
        type: "custom",
        data: cells.map((cell, i) => ({
          name: cell.rack,
          value: [i % cols, Math.floor(i / cols), cell.gpuCount],
          cell,
          itemStyle: { color: theme.states[cell.state] },
        })),
        renderItem: (
          params: { dataIndex: number },
          api: {
            value: (dim: number) => number;
            coord: (point: number[]) => number[];
            size: (extent: number[]) => number[];
          },
        ) => {
          const cell = cells[params.dataIndex];
          const [x, y] = api.coord([api.value(0), api.value(1)]);
          const [w, h] = api.size([1, 1]);
          return {
            type: "rect",
            shape: { x: x - w / 2 + 1, y: y - h / 2 + 1, width: w - 2, height: h - 2, r: 4 },
            style: { fill: cell ? theme.states[cell.state] : theme.cell },
            textContent: {
              style: { text: cell?.rack ?? "", fill: theme.cell, fontSize: 11 },
            },
            textConfig: { position: "inside" },
          };
        },
      },
    ],
  };
};

export interface LineSeries {
  name: string;
  /** `null` is a gap, never a zero. */
  points: [number, number | null][];
  color: string;
  area?: boolean;
  stack?: string;
  /** Series in a different unit go on the right axis. */
  axis?: "right";
}

/** 0–1 activity ratios to percent; `null` stays a gap. */
export const toPercentPoints = (points: [number, number | null][]): [number, number | null][] =>
  points.map(([ts, value]) => [ts, value === null ? null : value * 100]);

/** A time-axis line/area chart; timestamps arrive in microseconds. */
export const timeSeriesOption = (
  series: LineSeries[],
  theme: AiFactoryChartTheme,
  yAxisFormatter?: (value: number) => string,
  rightAxisFormatter?: (value: number) => string,
) => {
  const yAxis = (formatter: ((value: number) => string) | undefined, split: boolean) => ({
    type: "value",
    axisLabel: { color: theme.axisLabel, formatter },
    splitLine: { show: split, lineStyle: { color: theme.splitLine } },
  });
  const hasRight = series.some((s) => s.axis === "right");
  return {
    animation: false,
    color: series.map((s) => s.color),
    grid: { left: 56, right: hasRight ? 56 : 12, top: 28, bottom: 24 },
    legend: { top: 0, textStyle: { color: theme.axisLabel }, data: series.map((s) => s.name) },
    tooltip: { trigger: "axis", ...tooltipOf(theme) },
    xAxis: {
      type: "time",
      axisLabel: { color: theme.axisLabel },
      splitLine: { show: false },
    },
    yAxis: hasRight
      ? [yAxis(yAxisFormatter, true), yAxis(rightAxisFormatter, false)]
      : yAxis(yAxisFormatter, true),
    series: series.map((s) => ({
      name: s.name,
      type: "line",
      yAxisIndex: s.axis === "right" ? 1 : 0,
      showSymbol: s.points.length === 1,
      connectNulls: false,
      stack: s.stack,
      areaStyle: s.area ? { opacity: 0.35 } : undefined,
      lineStyle: { width: 2, color: s.color },
      itemStyle: { color: s.color },
      data: s.points.map(([ts, value]) => [ts / 1000, value]),
    })),
  };
};

/** One stacked series per GPU state, worst first, from a `by_state_gpus` timeseries. */
export const stateSeries = (
  points: { ts: number; by_state_gpus: ByState }[],
  states: readonly GpuState[],
  names: Record<GpuState, string>,
  theme: AiFactoryChartTheme,
): LineSeries[] =>
  [...states].reverse().map((state) => ({
    name: names[state],
    color: theme.states[state],
    area: true,
    stack: "gpus",
    points: points.map((p) => [p.ts, p.by_state_gpus?.[state] ?? null]),
  }));
