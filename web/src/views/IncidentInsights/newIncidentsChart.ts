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

import { formatUtcDay } from "@/components/telemetry_advisor/advisorFormat";
import type { TranslateFn } from "@/types/i18n";
import { formatCount } from "@/utils/formatters";
import type { NewIncidentsPoint } from "./insightsModel";

/** Colours as literals, because ECharts draws on a canvas. */
export interface NewIncidentsChartColors {
  bar: string;
  text: string;
  label: string;
  line: string;
  tooltipBg: string;
  tooltipBorder: string;
}

/** Above this many columns a number on each one no longer has room. */
const MAX_LABELLED = 13;

/** "Dec 10" for a day, "Week from Dec 10" for a week. */
export const pointName = (t: TranslateFn, point: NewIncidentsPoint, weekly: boolean): string =>
  weekly
    ? t("alerts.incidents.v8.insights.weekFrom", { day: formatUtcDay(point.start) })
    : formatUtcDay(point.start);

export const newIncidentsOption = (
  t: TranslateFn,
  points: readonly NewIncidentsPoint[],
  weekly: boolean,
  colors: NewIncidentsChartColors,
) => ({
  animation: false,
  // The dark chart theme paints its own background over the card.
  backgroundColor: "transparent",
  grid: { left: 4, right: 4, top: 20, bottom: 8, containLabel: true },
  tooltip: {
    trigger: "axis",
    axisPointer: { type: "shadow" },
    backgroundColor: colors.tooltipBg,
    borderColor: colors.tooltipBorder,
    textStyle: { color: colors.label },
    formatter: ([hovered]: { dataIndex: number }[]) => {
      const point = points[hovered?.dataIndex ?? -1];
      if (!point) return "";
      const count = t(
        "alerts.incidents.v8.insights.newCount",
        {
          count: formatCount(point.count),
        },
        point.count,
      );
      return `${pointName(t, point, weekly)}<br/>${count}`;
    },
  },
  xAxis: {
    type: "category",
    data: points.map((point) => formatUtcDay(point.start)),
    axisTick: { show: false },
    axisLine: { lineStyle: { color: colors.line } },
    axisLabel: { color: colors.text, hideOverlap: true },
  },
  yAxis: {
    type: "value",
    minInterval: 1,
    splitNumber: 3,
    axisLabel: { color: colors.text, formatter: (value: number) => formatCount(value) },
    splitLine: { lineStyle: { color: colors.line } },
  },
  series: [
    {
      type: "bar",
      data: points.map((point) => point.count),
      barMaxWidth: 24,
      itemStyle: { color: colors.bar, borderRadius: [4, 4, 0, 0] },
      label: {
        show: points.length <= MAX_LABELLED,
        position: "top",
        color: colors.label,
        // A zero has no column to sit on, so its number would float over the axis.
        formatter: ({ value }: { value: number }) => (value ? formatCount(value) : ""),
      },
    },
  ],
});
