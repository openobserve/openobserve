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

import { DEFAULT_Y_AXIS_LOG_BASE, tooltipPointValue } from "./cartesianOptions";
import { calculateNiceTickValues, calculateWidthText } from "./chartDimensionUtils";
import type { TrellisGrid } from "./calculateGridForSubPlot";

export interface TrellisCellExtent {
  min: number;
  max: number;
}

/** The panel config keys the trellis value axis reads. */
export interface TrellisAxisConfig {
  trellis?: { y_axis_mode?: unknown } | null;
  y_axis_min?: unknown;
  y_axis_max?: unknown;
  y_axis_hard_min?: unknown;
  y_axis_hard_max?: unknown;
  y_axis_scale?: unknown;
  y_axis_log_base?: unknown;
}

export interface TrellisSeries {
  data?: unknown;
  xAxisIndex?: number;
  yAxisIndex?: number;
}

export interface TrellisValueAxis {
  min?: unknown;
  max?: unknown;
  splitNumber?: number;
  name?: string;
  nameGap?: number;
  nameTextStyle?: Record<string, unknown>;
  axisLabel?: Record<string, unknown>;
  axisTick?: { length?: number };
}

// Room for one row of value labels under an h-bar cell: font size plus label margin.
export const TRELLIS_VALUE_LABEL_ROW_PX = 20;

const LABEL_MARGIN_PX = 5;
// Label margin plus a little slack, so the widest label never touches the cell on its left.
const LABEL_ROOM_PADDING_PX = 8;
const COMPACT_LABEL_FONT_SIZE = 10;
const MIN_CELL_TICKS = 2;
const MAX_CELL_TICKS = 5;
const MAX_LOG_TICKS = 64;

/** Only "independent" opts in; an absent, null or unknown mode renders as shared. */
export const isIndependentTrellisYAxis = (config: TrellisAxisConfig | null | undefined): boolean =>
  config?.trellis?.y_axis_mode === "independent";

/** Whether a cell sits on the edge that carries the shared value axis: first column, or last row for h-bar. */
export const isTrellisValueAxisEdge = (
  index: number,
  cellCount: number,
  columns: number,
  isHorizontal: boolean,
): boolean => (isHorizontal ? cellCount - columns <= index : index % columns === 0);

const toFiniteNumber = (value: unknown): number | null => {
  if (value === null || value === undefined || value === "" || value === "-") return null;
  const numeric = typeof value === "number" ? value : Number(value);
  return Number.isFinite(numeric) ? numeric : null;
};

/** Min and max of the plotted values of some series; null when none of them has a number. */
export const seriesValueExtent = (series: readonly TrellisSeries[]): TrellisCellExtent | null => {
  let min = Infinity;
  let max = -Infinity;
  for (const s of series ?? []) {
    if (!Array.isArray(s?.data)) continue;
    for (const point of s.data) {
      const value = toFiniteNumber(tooltipPointValue(point));
      if (value === null) continue;
      min = Math.min(min, value);
      max = Math.max(max, value);
    }
  }
  return Number.isFinite(min) ? { min, max } : null;
};

/** Value extent of the series bound to one trellis cell. */
export const trellisCellExtent = (
  series: readonly TrellisSeries[],
  axisIndexKey: "xAxisIndex" | "yAxisIndex",
  cellIndex: number,
): TrellisCellExtent | null =>
  seriesValueExtent((series ?? []).filter((s) => (s?.[axisIndexKey] ?? 0) === cellIndex));

const softBound = (configValue: unknown, dataValue: number | undefined, isMin: boolean) => {
  const bound = toFiniteNumber(configValue);
  if (bound === null) return undefined;
  if (dataValue === undefined) return bound;
  return isMin ? Math.min(bound, dataValue) : Math.max(bound, dataValue);
};

const cleanFloat = (value: number) => parseFloat(value.toPrecision(12));

const logTicks = (extent: TrellisCellExtent, config: TrellisAxisConfig | undefined): number[] => {
  const base = Number(config?.y_axis_log_base) === 2 ? 2 : DEFAULT_Y_AXIS_LOG_BASE;
  const positive = [extent.min, extent.max].filter((v) => v > 0);
  if (!positive.length) return [];
  const exponent = (v: number) => Math.log(v) / Math.log(base);
  const from = Math.floor(exponent(Math.min(...positive)));
  const to = Math.min(Math.ceil(exponent(Math.max(...positive))), from + MAX_LOG_TICKS);
  return Array.from({ length: to - from + 1 }, (_, i) => base ** (from + i));
};

// Every tick count a cell may get is tried, since a coarser split can round the top tick further up.
const linearTicks = (extent: TrellisCellExtent, config: TrellisAxisConfig | undefined) => {
  const hardMin = toFiniteNumber(config?.y_axis_hard_min);
  const hardMax = toFiniteNumber(config?.y_axis_hard_max);
  const lo = hardMin ?? softBound(config?.y_axis_min, extent.min, true) ?? Math.min(0, extent.min);
  const hi = hardMax ?? softBound(config?.y_axis_max, extent.max, false) ?? Math.max(0, extent.max);
  const ticks = [lo, hi];
  for (let split = MIN_CELL_TICKS; split <= MAX_CELL_TICKS; split++) {
    const nice = calculateNiceTickValues(lo, hi, split);
    const interval = nice.length > 1 ? nice[1] - nice[0] : 0;
    ticks.push(...nice, cleanFloat(nice[nice.length - 1] + interval));
  }
  return ticks;
};

/** Room a value axis needs on its left: the widest tick label the cells will draw, plus the label margin. */
export const trellisTickLabelWidth = (
  extents: readonly (TrellisCellExtent | null)[],
  config: TrellisAxisConfig | undefined,
  format: (value: number) => string,
): number => {
  const isLog = config?.y_axis_scale === "log";
  let widest = 0;
  for (const extent of extents) {
    if (!extent) continue;
    const ticks = isLog ? logTicks(extent, config) : linearTicks(extent, config);
    for (const tick of ticks) widest = Math.max(widest, calculateWidthText(format(tick)));
  }
  return widest + LABEL_ROOM_PADDING_PX;
};

/** The text ECharts draws for a value tick when the axis has no formatter. */
export const echartsDefaultAxisLabel = (value: number): string => {
  const [integer, fraction] = String(value).split(".");
  return (
    integer.replace(/(\d{1,3})(?=(?:\d{3})+(?!\d))/g, "$1,") + (fraction ? `.${fraction}` : "")
  );
};

/** Fits a cell's value axis to its own data; unset soft bounds stay undefined so ECharts autoscales. */
export const fitTrellisCellAxis = (
  axis: TrellisValueAxis,
  config: TrellisAxisConfig | undefined,
  extent: TrellisCellExtent | null,
): void => {
  axis.min = softBound(config?.y_axis_min, extent?.min, true);
  axis.max = softBound(config?.y_axis_max, extent?.max, false);
};

/** Room left of a cell for its value labels: the panel padding for the first column, else the column gap. */
export const trellisCellLabelRoom = (grid: TrellisGrid, index: number): number | undefined => {
  const room = grid.valueLabelRoom;
  if (!room) return undefined;
  return index % (grid.gridNoOfCol ?? 1) === 0 ? room.firstColumn : room.otherColumns;
};

/** Value-axis label options for an independent cell; end labels stay inside the cell so neighbours never touch. */
export const trellisIndependentAxisLabel = (
  isHorizontal: boolean,
  labelWidth: number,
  availableRoom?: number,
): Record<string, unknown> => ({
  show: true,
  margin: LABEL_MARGIN_PX,
  hideOverlap: true,
  ...(isHorizontal
    ? { alignMinLabel: "left", alignMaxLabel: "right" }
    : { verticalAlignMinLabel: "bottom", verticalAlignMaxLabel: "top" }),
  // Only a cell whose room is too small shrinks and truncates, so the label never reaches the next cell.
  ...(!isHorizontal && availableRoom !== undefined && availableRoom < labelWidth
    ? {
        fontSize: COMPACT_LABEL_FONT_SIZE,
        width: Math.max(availableRoom - LABEL_MARGIN_PX, 0),
        overflow: "truncate",
      }
    : {}),
});

/** Tick count hint that keeps a small cell's value labels from crowding each other. */
export const trellisCellSplitNumber = (cellLengthPx: number, pxPerTick: number): number => {
  const fits = Math.floor(cellLengthPx / pxPerTick);
  if (!Number.isFinite(fits)) return MAX_CELL_TICKS;
  return Math.min(MAX_CELL_TICKS, Math.max(MIN_CELL_TICKS, fits));
};
