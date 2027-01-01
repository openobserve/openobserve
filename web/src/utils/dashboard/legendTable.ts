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

import { isPercentStack } from "@/utils/dashboard/cartesianOptions";
import { isTrellisActive } from "@/utils/dashboard/chartTypeGroups";
import { clampDecimals } from "@/utils/dashboard/convertDataIntoUnitValue";
import { createSeriesOverrideLookup } from "@/utils/dashboard/seriesOverrides";

/** The per-series values a line, area or bar legend can list, in display order. */
export const LEGEND_TABLE_KEYS = ["min", "max", "mean", "last"] as const;
const LEGEND_TABLE_TYPES = ["line", "area", "area-stacked", "bar", "stacked"];

export type LegendTableKey = (typeof LEGEND_TABLE_KEYS)[number];

interface LegendTablePanel {
  type?: string;
  config?: Record<string, any> | null;
}

export interface LegendTableRow extends Record<LegendTableKey, number | undefined> {
  /** The name ECharts knows the series by, which the legend toggles on. */
  name: string;
  label: string;
  color?: string;
  text: Record<LegendTableKey, string>;
}

interface SeriesTotals {
  color?: string;
  min: number;
  max: number;
  sum: number;
  count: number;
  last?: number;
  lastTime?: string | number | Date;
}

export const supportsLegendTable = (type: unknown): boolean =>
  LEGEND_TABLE_TYPES.includes(String(type ?? ""));

/** The values this panel's legend table lists; empty when the panel keeps its plain legend. */
export const legendTableKeys = (panel: LegendTablePanel | null | undefined): LegendTableKey[] => {
  const selected = panel?.config?.legend_values;
  if (!supportsLegendTable(panel?.type) || !panel?.config?.show_legends) return [];
  if (!Array.isArray(selected) || isTrellisActive(panel)) return [];
  return LEGEND_TABLE_KEYS.filter((key) => selected.includes(key));
};

/** The panel as the chart should draw it: the table replaces the legend ECharts would reserve room for. */
export const withoutChartLegend = <T extends LegendTablePanel>(panel: T): T =>
  legendTableKeys(panel).length
    ? { ...panel, config: { ...panel.config, show_legends: false } }
    : panel;

const pointValue = (point: any): number | null => {
  const datum = point && typeof point === "object" && !Array.isArray(point) ? point.value : point;
  const raw = Array.isArray(datum) ? datum[1] : datum;
  if (raw === null || raw === undefined || raw === "") return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
};

const pointX = (point: any): any => {
  const datum = Array.isArray(point) ? point : point?.value;
  return Array.isArray(datum) ? datum[0] : undefined;
};

const addPoints = (
  totals: SeriesTotals,
  data: readonly unknown[],
  { mirrored, timed }: { mirrored: boolean; timed: boolean },
): void => {
  for (const point of data) {
    const drawn = pointValue(point);
    if (drawn === null) continue;
    const value = mirrored ? Math.abs(drawn) : drawn;
    totals.min = Math.min(totals.min, value);
    totals.max = Math.max(totals.max, value);
    totals.sum += value;
    totals.count += 1;
    // One chart writes all its times the same way, as dates or ISO text, so they compare unparsed.
    const time = timed ? pointX(point) : undefined;
    if (totals.lastTime !== undefined && time < totals.lastTime) continue;
    totals.last = value;
    totals.lastTime = time;
  }
};

/** One row per legend entry, with its values over the points the chart was given to draw. */
export const buildLegendTableRows = (
  options: any,
  panel: LegendTablePanel | null | undefined,
): LegendTableRow[] => {
  const series: any[] = Array.isArray(options?.series) ? options.series : [];
  const listed = Array.isArray(options?.legend?.data)
    ? new Set(options.legend.data.map((entry: any) => String(entry?.name ?? entry)))
    : null;
  const lookup = createSeriesOverrideLookup(panel?.config, () => series);
  const decimals = clampDecimals(panel?.config?.decimals);
  const format = isPercentStack(panel)
    ? (value: number) => `${value.toFixed(decimals)}%`
    : lookup.formatValue;
  const xAxes: any[] = [options?.xAxis ?? []].flat();
  const totalsByName = new Map<string, SeriesTotals>();
  for (const entry of series) {
    const name = String(entry?.name ?? "");
    if (!name || entry._hiddenFromLegend || entry._legendFollows !== undefined) continue;
    if ((listed && !listed.has(name)) || !Array.isArray(entry.data)) continue;
    let totals = totalsByName.get(name);
    if (!totals) {
      const color = entry.itemStyle?.color ?? entry.lineStyle?.color ?? entry.color;
      totals = {
        color: typeof color === "string" ? color : undefined,
        min: Infinity,
        max: -Infinity,
        sum: 0,
        count: 0,
      };
      totalsByName.set(name, totals);
    }
    // A mirrored series is drawn below zero but reads as its magnitudes, so min and max must too.
    addPoints(totals, entry._dataBeforeLog ?? entry.data, {
      mirrored: lookup.get(name)?.style?.transform === "negative_y",
      timed: xAxes[entry.xAxisIndex ?? 0]?.type === "time",
    });
  }

  return [...totalsByName].map(([name, totals]) => {
    const values: Record<LegendTableKey, number | undefined> = totals.count
      ? {
          min: totals.min,
          max: totals.max,
          mean: totals.sum / totals.count,
          last: totals.last,
        }
      : { min: undefined, max: undefined, mean: undefined, last: undefined };
    const shown = (value: number | undefined) => (value === undefined ? "-" : format(value, name));
    const text: Record<LegendTableKey, string> = {
      min: shown(values.min),
      max: shown(values.max),
      mean: shown(values.mean),
      last: shown(values.last),
    };
    return { name, label: String(lookup.displayName(name)), color: totals.color, ...values, text };
  });
};
