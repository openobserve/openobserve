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

import { fromZonedTime, toZonedTime } from "date-fns-tz";
import type { EChartsOption } from "echarts";
import { chartColor, chartGridLine, chartTextColor, dataZoomBrushStyle } from "@/utils/chartTheme";
import { escapeHtml } from "@/utils/html";
import { formatCountAxisLabel } from "@/utils/logs/convertLogData";
import type { TimeRange } from "./logSearch";
import type { VolumeBar, VolumeMark } from "./logVolume";

/** The chart palette has twelve series tokens. */
const SERIES_SLOTS = 12;

export interface VolumeChartWords {
  lines: string;
  errors: string;
  /** The tooltip's first line: when the bar starts and ends. */
  span: (bar: VolumeBar) => string;
  /** One tooltip line per alert that fired within the bar. */
  firings: (bar: VolumeBar) => { text: string; series: number }[];
}

export interface VolumeChartInput {
  bars: readonly VolumeBar[];
  /** Microseconds a bar covers. */
  width: number;
  marks: readonly VolumeMark[];
  /** The alerts in colour order. */
  alerts: readonly string[];
  range: TimeRange;
  selection: TimeRange | null;
  /** A line the pointer is on; its bar is marked. */
  hovered: number | null;
  showErrors: boolean;
  zone: string;
  words: VolumeChartWords;
}

export const seriesSlot = (index: number) => (Math.max(0, index) % SERIES_SLOTS) + 1;

/** The chart draws the browser's clock, so a moment is moved to where that clock reads the zone's time. */
export const toChartTime = (us: number, zone: string) => toZonedTime(us / 1000, zone).getTime();
export const fromChartTime = (ms: number, zone: string) =>
  fromZonedTime(new Date(ms), zone).getTime() * 1000;

const swatch = (color: string) =>
  `<span class="me-1 inline-block size-2 rounded-xs" style="background-color:${color}"></span>`;

const tooltipHtml = (bar: VolumeBar, { words, showErrors }: VolumeChartInput) => {
  const rows = [
    `<b>${escapeHtml(words.span(bar))}</b>`,
    `${swatch(chartColor("--color-accent"))}${escapeHtml(words.lines)}: ${bar.lines.toLocaleString()}`,
  ];
  if (showErrors)
    rows.push(
      `${swatch(chartColor("--color-severity-error-color"))}${escapeHtml(words.errors)}: ${bar.errors.toLocaleString()}`,
    );
  for (const { text, series } of words.firings(bar))
    rows.push(`${swatch(chartColor(`--color-chart-series-${series}`))}${escapeHtml(text)}`);
  return rows.join("<br/>");
};

const band = (from: number, to: number, zone: string, opacity: number, edge: boolean) => {
  const color = chartColor("--color-accent");
  return [
    {
      xAxis: toChartTime(from, zone),
      itemStyle: { color, opacity, borderColor: color, borderWidth: edge ? 1 : 0 },
    },
    { xAxis: toChartTime(to, zone) },
  ];
};

export function volumeChart(input: VolumeChartInput): EChartsOption {
  const { bars, width, marks, alerts, range, selection, hovered, showErrors, zone } = input;
  const at = (bar: VolumeBar) => toChartTime(bar.at + width / 2, zone);
  const hoveredBar =
    hovered === null ? undefined : bars.find((b) => hovered >= b.at && hovered < b.at + width);
  const areas = [
    ...(selection ? [band(selection.startTime, selection.endTime, zone, 0.15, true)] : []),
    ...(hoveredBar ? [band(hoveredBar.at, hoveredBar.at + width, zone, 0.25, false)] : []),
  ];
  const text = chartTextColor();
  const grid = chartGridLine();
  const bar = (name: string, color: string, value: (b: VolumeBar) => number) => ({
    name,
    type: "bar" as const,
    stack: "lines",
    barWidth: "85%",
    itemStyle: { color },
    data: bars.map((b) => [at(b), value(b)]),
  });
  const option = {
    backgroundColor: "transparent",
    animation: false,
    grid: { containLabel: true, left: 8, right: 12, top: 14, bottom: 4 },
    legend: { show: false },
    tooltip: {
      trigger: "axis",
      appendToBody: true,
      axisPointer: { type: "shadow" },
      textStyle: { fontSize: 12 },
      formatter: (params: { dataIndex: number }[] | { dataIndex: number }) => {
        const first = Array.isArray(params) ? params[0] : params;
        const hit = first && bars[first.dataIndex];
        return hit ? tooltipHtml(hit, input) : "";
      },
    },
    xAxis: {
      type: "time",
      min: toChartTime(Math.min(range.startTime, bars[0]?.at ?? range.startTime), zone),
      max: toChartTime(range.endTime, zone),
      axisLabel: {
        color: text,
        fontSize: 10,
        hideOverlap: true,
        formatter: {
          year: "{yyyy}",
          month: "{MMM} {yyyy}",
          day: "{MMM} {d}",
          hour: "{HH}:{mm}",
          minute: "{HH}:{mm}",
          second: "{HH}:{mm}:{ss}",
          millisecond: "{HH}:{mm}:{ss}",
        },
      },
      axisLine: { lineStyle: { color: grid } },
      axisTick: { show: false },
      splitLine: { show: false },
    },
    yAxis: {
      type: "value",
      minInterval: 1,
      splitNumber: 3,
      axisLabel: { color: text, fontSize: 10, formatter: formatCountAxisLabel },
      splitLine: { lineStyle: { color: grid } },
    },
    toolbox: {
      show: true,
      showTitle: false,
      itemSize: 0,
      itemGap: 0,
      bottom: "100%",
      feature: {
        dataZoom: { show: true, yAxisIndex: "none", brushStyle: dataZoomBrushStyle() },
      },
    },
    series: [
      {
        ...bar(input.words.lines, chartColor("--color-accent"), (b) =>
          showErrors ? b.lines - b.errors : b.lines,
        ),
        markArea: { silent: true, data: areas },
        markLine: {
          silent: true,
          symbol: ["none", "triangle"],
          symbolSize: 7,
          symbolRotate: 180,
          label: { show: false },
          data: marks.map((mark) => ({
            xAxis: toChartTime(mark.at, zone),
            lineStyle: {
              color: chartColor(`--color-chart-series-${seriesSlot(alerts.indexOf(mark.alertId))}`),
              type: "dashed",
              width: 1,
            },
          })),
        },
      },
      ...(showErrors
        ? [bar(input.words.errors, chartColor("--color-severity-error-color"), (b) => b.errors)]
        : []),
    ],
  };
  return option as EChartsOption;
}
