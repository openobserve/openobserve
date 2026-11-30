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

import { tooltipPointValue } from "./cartesianOptions";
import { calculateWidthText } from "./chartDimensionUtils";

export interface TrellisCellExtent {
  min: number;
  max: number;
}

// Room for one row of value labels under an h-bar cell: font size plus label margin.
export const TRELLIS_VALUE_LABEL_ROW_PX = 20;

const LABEL_MARGIN_PX = 5;
const COMPACT_LABEL_FONT_SIZE = 10;
const MIN_CELL_TICKS = 2;
const MAX_CELL_TICKS = 5;

/** Only "independent" opts in; an absent, null or unknown mode renders as shared. */
export const isIndependentTrellisYAxis = (config: any): boolean =>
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
export const seriesValueExtent = (series: any[]): TrellisCellExtent | null => {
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
  series: any[],
  axisIndexKey: "xAxisIndex" | "yAxisIndex",
  cellIndex: number,
): TrellisCellExtent | null =>
  seriesValueExtent((series ?? []).filter((s: any) => (s?.[axisIndexKey] ?? 0) === cellIndex));

/** Widest formatted value label over the cell extents, plus the label margin. */
export const trellisValueLabelWidth = (
  extents: (TrellisCellExtent | null)[],
  formatter: unknown,
): number => {
  const format = typeof formatter === "function" ? formatter : (value: number) => String(value);
  let widest = 0;
  for (const extent of extents) {
    if (!extent) continue;
    for (const value of [extent.min, extent.max]) {
      widest = Math.max(widest, calculateWidthText(String(format(value))));
    }
  }
  return widest + 8;
};

const softBound = (configValue: unknown, dataValue: number | undefined, isMin: boolean) => {
  const bound = toFiniteNumber(configValue);
  if (bound === null) return undefined;
  if (dataValue === undefined) return bound;
  return isMin ? Math.min(bound, dataValue) : Math.max(bound, dataValue);
};

/** Fits a cell's value axis to its own data; unset soft bounds stay undefined so ECharts autoscales. */
export const fitTrellisCellAxis = (
  axis: any,
  config: any,
  extent: TrellisCellExtent | null,
): void => {
  axis.min = softBound(config?.y_axis_min, extent?.min, true);
  axis.max = softBound(config?.y_axis_max, extent?.max, false);
};

/** Value-axis label options for an independent cell; end labels stay inside the cell so neighbours never touch. */
export const trellisIndependentAxisLabel = (
  isHorizontal: boolean,
  labelWidth: number,
  labelRoom?: number,
): Record<string, unknown> => ({
  show: true,
  margin: LABEL_MARGIN_PX,
  hideOverlap: true,
  ...(isHorizontal
    ? { alignMinLabel: "left", alignMaxLabel: "right" }
    : { verticalAlignMinLabel: "bottom", verticalAlignMaxLabel: "top" }),
  // The grid capped the room, so the label shrinks and truncates instead of reaching the next cell.
  ...(!isHorizontal && labelRoom !== undefined && labelRoom < labelWidth
    ? {
        fontSize: COMPACT_LABEL_FONT_SIZE,
        width: Math.max(labelRoom - LABEL_MARGIN_PX, 0),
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
