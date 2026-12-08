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

import type { TranslateFn } from "@/types/i18n";

// One entry per UTC day of the current month; `value` is in MB.
export interface IngestionHistoryEntry {
  ts: string;
  value: number;
}

export interface IngestionChartAxisColors {
  line: string;
  label: string;
  split: string;
}

// Builds the ChartRenderer data for zoConfig.ingestion_history; null when there is no history.
// Without axisColors the axes take the chart theme's colours.
export const buildIngestionUsageChart = (
  ingestionHistory: IngestionHistoryEntry[] | undefined | null,
  limitGB: number | null,
  t: TranslateFn,
  axisColors?: IngestionChartAxisColors,
) => {
  if (!ingestionHistory || ingestionHistory.length === 0) return null;

  // The ts has no zone, so it parses as local midnight and getDate() is the backend's UTC day.
  const sortedHistory = [...ingestionHistory].sort(
    (a, b) => new Date(a.ts).getTime() - new Date(b.ts).getTime(),
  );

  const maxValueMB = Math.max(...sortedHistory.map((item) => item.value));
  let dataUnit = "MB";
  let unitDivisor = 1;
  if (maxValueMB >= 1024 * 1024) {
    dataUnit = "TB";
    unitDivisor = 1024 * 1024;
  } else if (maxValueMB >= 1024) {
    dataUnit = "GB";
    unitDivisor = 1024;
  }

  const dates = sortedHistory.map((item) => `${new Date(item.ts).getDate()}`);
  const values = sortedHistory.map((item) => item.value / unitDivisor);

  let thresholdInDataUnit = 0;
  if (limitGB && limitGB > 0) {
    if (dataUnit === "TB") thresholdInDataUnit = limitGB / 1024;
    else if (dataUnit === "GB") thresholdInDataUnit = limitGB;
    else thresholdInDataUnit = limitGB * 1024;
  }

  const maxDataValue = Math.max(...values);
  const yAxisMax =
    thresholdInDataUnit > 0
      ? Math.max(thresholdInDataUnit * 1.2, maxDataValue * 1.2)
      : maxDataValue * 1.2;

  // Round to a 1/2/5 step so the axis shows about four grid lines.
  const calculateInterval = (max: number) => {
    const rawInterval = max / 4;
    const magnitude = Math.pow(10, Math.floor(Math.log10(rawInterval)));
    const normalized = rawInterval / magnitude;
    if (normalized <= 1) return magnitude;
    if (normalized <= 2) return 2 * magnitude;
    if (normalized <= 5) return 5 * magnitude;
    return 10 * magnitude;
  };
  const yAxisInterval = yAxisMax > 0 ? calculateInterval(yAxisMax) : undefined;

  const markLine: any =
    thresholdInDataUnit > 0
      ? {
          silent: true,
          symbol: "none",
          label: { show: false },
          lineStyle: { color: "#FF0000", width: 2, type: "solid" },
          data: [{ yAxis: thresholdInDataUnit }],
        }
      : undefined;

  const axisLine = axisColors ? { lineStyle: { color: axisColors.line } } : {};
  const axisLabelColor = axisColors ? { color: axisColors.label } : {};
  const splitLineColor = axisColors ? { color: axisColors.split } : {};

  return {
    options: {
      backgroundColor: "transparent",
      grid: { left: "10%", right: "5%", top: "10%", bottom: "15%", containLabel: true },
      xAxis: {
        type: "category",
        data: dates,
        axisLine: { show: true, ...axisLine },
        axisTick: { show: true, ...axisLine },
        axisLabel: {
          show: true,
          ...axisLabelColor,
          fontSize: 10,
          interval: Math.floor(dates.length / 6),
        },
      },
      yAxis: {
        type: "value",
        min: 0,
        max: yAxisMax,
        interval: yAxisInterval,
        axisLine: { show: true, ...axisLine },
        axisTick: { show: true, ...axisLine },
        axisLabel: {
          show: true,
          ...axisLabelColor,
          fontSize: 10,
          formatter: (value: number) => value.toFixed(0) + dataUnit,
        },
        splitLine: { show: true, lineStyle: { ...splitLineColor, type: "dashed" } },
      },
      series: [
        {
          type: "bar",
          data: values.map((value) => ({
            value,
            itemStyle: {
              color: thresholdInDataUnit > 0 && value > thresholdInDataUnit ? "#FF6B6B" : "#22c55e",
            },
          })),
          barWidth: "60%",
          markLine,
        },
      ],
      tooltip: {
        show: true,
        trigger: "axis",
        backgroundColor: "rgba(0, 0, 0, 0.8)",
        borderColor: "rgba(255, 255, 255, 0.2)",
        borderWidth: 1,
        textStyle: { color: "#fff", fontSize: 12 },
        formatter: (params: any) => {
          const dayNum = params[0].name;
          const usageLine = t("about.usageChartUsage", {
            value: params[0].value.toFixed(2) + " " + dataUnit,
          });
          const matchingEntry = sortedHistory.find(
            (item) => new Date(item.ts).getDate() === parseInt(dayNum),
          );
          // Each line is a whole translated sentence, so the <br/> never lives in a message.
          if (matchingEntry) {
            const month = new Date(matchingEntry.ts).toLocaleString("default", { month: "short" });
            return `${t("about.usageChartDate", { month, day: dayNum })}<br/>${usageLine}`;
          }
          return `${t("about.usageChartDay", { day: dayNum })}<br/>${usageLine}`;
        },
      },
      animation: true,
    },
  };
};
