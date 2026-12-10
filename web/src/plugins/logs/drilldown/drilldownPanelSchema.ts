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

import { chartColor, chartTextColor } from "@/utils/chartTheme";
import { calculateWidthText } from "@/utils/dashboard/chartDimensionUtils";
import { escapeHtml } from "@/utils/html";
import type { DrillDownRange } from "./types";

/** Aliases the dashboard SQL converter reads off each injected row. */
export const X_ALIAS = "x_axis_1";
export const BASELINE_ALIAS = "y_axis_1";
export const SELECTION_ALIAS = "y_axis_2";

export type DrilldownPanelType = "h-bar" | "bar";

/** Results handed to PanelSchemaRenderer in the shape its SQL loader keeps, so the panel fires no query. */
export interface DrilldownInjectedData {
  data: Record<string, string | number>[][];
  metadata: {
    queries: {
      query: string;
      startTime: number;
      endTime: number;
      timeRangeGap: { seconds: number; periodAsStr: string };
      panelQueryIndex: number;
    }[];
  };
  resultMetaData: Record<string, number>[][];
}

export interface SideSeries {
  /** Legend and tooltip name of each side. */
  baseline: string;
  selection: string;
  baselineColor: string;
  selectionColor: string;
}

interface SchemaOptions {
  id: string;
  type: DrilldownPanelType;
  sides: SideSeries;
  /** Without a comparison only the selection series is drawn, in the baseline colour. */
  comparing: boolean;
  showLegend?: boolean;
  /** Fixed bar thickness in pixels, the unit ECharts takes. */
  barWidth?: number;
  /** Off while a menu opened from a bar is showing, so the hover tooltip cannot cover it. */
  hideTooltip?: boolean;
  /** Formats share values (in percent) the same on the value axis, tooltip and pointer label. */
  formatShare?: (percent: number) => string;
  /** Category labels a horizontal chart writes beside its bars. */
  labels?: string[];
  /** Each side's row count per category, already formatted; null where it is unknown. */
  counts?: { baseline: (string | null)[]; selection: (string | null)[] };
}

/** Widest rendered label: the longest string is not the widest ("UNSET" vs "ERROR"), so each one is measured. */
export const widestLabelWidth = (labels: string[]): number =>
  labels.reduce((widest, label) => Math.max(widest, calculateWidthText(label)), 0);

// A multi-line value would stack its label lines over the next category's, and the axis hides overlaps.
const singleLine = (label: string): string => label.replace(/\s+/g, " ").trim();

// The converter's own width follows the longest string, which cuts a wider one of equal length.
const categoryLabelWidth = (options: SchemaOptions) =>
  options.type === "h-bar" && options.labels && options.labels.length > 0
    ? { category_label_width: widestLabelWidth(options.labels.map(singleLine)) + 2 }
    : {};

const field = (alias: string, label: string) => ({ label, alias, column: alias, args: [] });

interface TooltipParam {
  name?: string;
  seriesName?: string;
  marker?: string;
  value?: unknown;
  dataIndex?: number;
}

/** Marks a tooltip with its panel and category, so a click that lands on it can act as a click on that bar. */
export const TOOLTIP_PANEL_ATTR = "data-drilldown-tip";
export const TOOLTIP_INDEX_ATTR = "data-drilldown-tip-index";

const countOf = (options: SchemaOptions, item: TooltipParam): string | null => {
  const index = item.dataIndex ?? -1;
  if (item.seriesName === options.sides.selection) return options.counts?.selection[index] ?? null;
  if (item.seriesName === options.sides.baseline) return options.counts?.baseline[index] ?? null;
  return null;
};

// Category in full (an axis label may be cut), then each side's share and its row count.
const shareTooltip = (
  params: unknown,
  fmt: (percent: number) => string,
  options: SchemaOptions,
): string => {
  const id = options.id;
  const list = (Array.isArray(params) ? params : [params]) as TooltipParam[];
  const lines = list
    .filter((item) => typeof item?.value === "number")
    .map((item) => {
      const count = countOf(options, item);
      const suffix = count === null ? "" : ` (${escapeHtml(count)})`;
      return `${item.marker ?? ""} ${escapeHtml(item.seriesName ?? "")}: <b>${fmt(item.value as number)}</b>${suffix}`;
    });
  const body = [escapeHtml(list[0]?.name ?? ""), ...lines].join("<br/>");
  const index = list[0]?.dataIndex ?? -1;
  return `<div ${TOOLTIP_PANEL_ATTR}="${escapeHtml(id)}" ${TOOLTIP_INDEX_ATTR}="${index}">${body}</div>`;
};

type Point = [number, number];

// Tooltip offset from the pointer, in the pixels ECharts positions with.
const TOOLTIP_GAP = 12;

// Held still while the pointer stays on one category, beside it along that category, so a short move enters it to scroll.
const stickyTooltipPosition = (horizontal: boolean) => {
  let anchor: { index: number; at: Point } | null = null;
  return (
    point: Point,
    params: unknown,
    _dom: unknown,
    _rect: unknown,
    size: { contentSize: Point; viewSize: Point },
  ): Point => {
    const first = (Array.isArray(params) ? params[0] : params) as
      { dataIndex?: number } | undefined;
    const index = first?.dataIndex ?? -1;
    if (anchor?.index === index) return anchor.at;
    const [width, height] = size.contentSize;
    const [viewWidth, viewHeight] = size.viewSize;
    const at: Point = horizontal
      ? [
          point[0] + TOOLTIP_GAP + width > viewWidth
            ? point[0] - TOOLTIP_GAP - width
            : point[0] + TOOLTIP_GAP,
          point[1] - TOOLTIP_GAP,
        ]
      : [
          point[0] - TOOLTIP_GAP,
          point[1] + TOOLTIP_GAP + height > viewHeight
            ? point[1] - TOOLTIP_GAP - height
            : point[1] + TOOLTIP_GAP,
        ];
    anchor = { index, at };
    return at;
  };
};

// The converter merges these over its own options; only the value axis of a vertical chart is a plain object.
const customChartOptions = (options: SchemaOptions) => {
  const custom: Record<string, Record<string, unknown>> = {};
  if (options.hideTooltip) custom.tooltip = { show: false };
  const fmt = options.formatShare;
  if (fmt) {
    const label = (value: unknown) => (typeof value === "number" ? fmt(value) : String(value));
    custom.tooltip = {
      ...custom.tooltip,
      formatter: (params: unknown) => shareTooltip(params, fmt, options),
      position: stickyTooltipPosition(options.type === "h-bar"),
      axisPointer: {
        type: "shadow",
        label: {
          show: true,
          backgroundColor: chartColor("--color-chart-crosshair-bg"),
          formatter: (p: { value?: unknown }) => label(p?.value),
        },
      },
    };
    // The converter's value axis is a plain object (x after h-bar swaps axes); its label is replaced whole.
    custom[options.type === "h-bar" ? "xAxis" : "yAxis"] = {
      ...custom[options.type === "h-bar" ? "xAxis" : "yAxis"],
      axisLabel: { color: chartTextColor(), fontSize: 12, hideOverlap: true, formatter: label },
    };
  }
  return Object.keys(custom).length > 0 ? { custom_chart_options: custom } : {};
};

export const sidesPanelSchema = (options: SchemaOptions) => {
  const { sides, comparing } = options;
  const y = comparing
    ? [field(BASELINE_ALIAS, sides.baseline), field(SELECTION_ALIAS, sides.selection)]
    : [field(SELECTION_ALIAS, sides.selection)];
  return {
    id: options.id,
    title: "",
    type: options.type,
    queryType: "sql",
    queries: [
      {
        query: "",
        customQuery: true,
        fields: {
          stream: "",
          stream_type: "logs",
          x: [field(X_ALIAS, "")],
          y,
          z: [],
          breakdown: [],
          filter: { conditions: [] },
        },
        config: {},
      },
    ],
    config: {
      unit: "percent",
      decimals: 1,
      show_legends: options.showLegend ?? comparing,
      legends_position: "bottom",
      show_gridlines: true,
      axis_label_mode: "hide",
      ...(options.type === "h-bar" ? { axis_label_show_all: true } : {}),
      ...(options.barWidth ? { bar_width: options.barWidth } : {}),
      ...categoryLabelWidth(options),
      ...customChartOptions(options),
      color: {
        mode: "palette-classic-by-series",
        colorBySeries: comparing
          ? [
              { value: sides.baseline, color: sides.baselineColor },
              { value: sides.selection, color: sides.selectionColor },
            ]
          : [{ value: sides.selection, color: sides.baselineColor }],
      },
    },
  };
};

export interface SideRow {
  label: string;
  /** Shares of each side's rows, 0..1. */
  baseline: number;
  selection: number;
}

// Keeps float noise (0.03 * 100) out of tooltips and labels.
const round = (value: number): number => Math.round(value * 1e4) / 1e4;

/** One row per category, in the order the panel draws them; shares become percentages. */
export const sidesInjectedData = (
  rows: SideRow[],
  range: DrillDownRange,
  scale = 100,
): DrilldownInjectedData => ({
  data: [
    rows.map((row) => ({
      [X_ALIAS]: singleLine(row.label),
      [BASELINE_ALIAS]: round(row.baseline * scale),
      [SELECTION_ALIAS]: round(row.selection * scale),
    })),
  ],
  metadata: {
    queries: [
      {
        query: "",
        startTime: range.start,
        endTime: range.end,
        timeRangeGap: { seconds: 0, periodAsStr: "" },
        panelQueryIndex: 0,
      },
    ],
  },
  resultMetaData: [[]],
});
