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

import { createDistinctSeriesColor, getSeriesColor } from "../../colorPalette";
import { createSeriesOverrideLookup } from "../../seriesOverrides";
import { chartColor } from "@/utils/chartTheme";
import {
  getChartDimensions,
  applyPieDonutChartAlignment,
  applyPieDonutCenterAdjustment,
  calculatePieChartContainer,
  createPieSlicePercent,
  piePercentPrecision,
} from "../../legendConfiguration";
import { type SQLContext } from "../shared/types";
import { escapeHtml } from "@/utils/html";
import { toZonedTime } from "date-fns-tz";
import { formatDate, isTimeSeries, isTimeStamp } from "../../dateTimeUtils";

// Time-bucket slice names in the user's timezone, as the time axis on other charts shows them.
function localizeTimeBucketNames(ctx: SQLContext, names: any[]): any[] {
  const { panelSchema, store, metadata } = ctx;
  const timestampColumn = store.state?.zoConfig?.timestamp_column;
  const x = panelSchema.queries[0]?.fields?.x ?? [];
  const isAuto = panelSchema.queries[0]?.customQuery == false;
  const autoHistogram =
    isAuto &&
    x.some(
      (it: any) => it.functionName == "histogram" && it?.args?.[0]?.value?.field == timestampColumn,
    );
  const autoRawTimestamp =
    isAuto &&
    x.some((it: any) => !it.functionName && it?.args?.[0]?.value?.field == timestampColumn);
  const sample = names.slice(0, 20);
  const isIso = autoHistogram || (!isAuto && names.length > 0 && isTimeSeries(sample));
  const isMicros = autoRawTimestamp || (!isAuto && names.length > 0 && isTimeStamp(sample, null));
  if (!isIso && !isMicros) return names;

  const gap = metadata?.queries?.[0]?.timeRangeGap?.seconds ?? 0;
  return names.map((name) => {
    const ms = isIso ? new Date(name + "Z").getTime() : Number(name) / 1000;
    if (Number.isNaN(ms)) return name;
    return formatDate(toZonedTime(ms + gap, store.state.timezone));
  });
}

/**
 * Applies chart-specific options for: pie AND donut
 *
 * Mutates `ctx.options` in place.
 */
export function applyPieDonutChart(ctx: SQLContext): void {
  const {
    options,
    panelSchema,
    store,
    yAxisKeys,
    chartMin,
    chartMax,
    chartPanelRef,
    hoveredSeriesState,
    defaultSeriesProps,
    getAxisDataFromKey,
    getRawAxisDataFromKey,
    getPieChartRadius,
    xAxisKeys,
  } = ctx;
  const rawNames = getRawAxisDataFromKey(xAxisKeys?.[0]);
  const categoryNames: any[] = [...(options?.xAxis?.[0]?.data ?? [])];
  if (Array.isArray(options?.xAxis) && options.xAxis[0]?.data?.length) {
    options.xAxis[0].data = localizeTimeBucketNames(ctx, options.xAxis[0].data);
  }
  const sliceData = (key: string) =>
    getAxisDataFromKey(key).map((value: unknown, i: number) => {
      const raw = rawNames[i];
      const name = options?.xAxis[0]?.data[i];
      // A (null) or (empty) slice drills down on the blank value it stands for.
      const blank = raw === null || raw === undefined || raw === "";
      const rawName = blank ? "" : name !== categoryNames[i] ? categoryNames[i] : undefined;
      return { value, name, ...(rawName !== undefined ? { rawName } : {}) };
    });
  const seriesOverrides = createSeriesOverrideLookup(panelSchema?.config);
  const percentDecimals = piePercentPrecision(panelSchema?.config);
  const slicePercent = createPieSlicePercent(panelSchema?.config);
  const distinctColor = createDistinctSeriesColor(
    (options?.xAxis?.[0]?.data ?? []).map(String),
    panelSchema?.config?.color,
    store.state.theme,
  );

  if (panelSchema.type === "pie") {
    // Add more padding for pie chart
    options.grid = {
      containLabel: true,
      left: "15%",
      right: "15%",
      top: "15%",
      bottom: "15%",
    };
    options.tooltip = {
      trigger: "item",
      textStyle: {
        color: chartColor("--color-tooltip-text"),
        fontSize: 12,
      },
      backgroundColor: chartColor("--color-tooltip-bg"),
      formatter: function (name: any) {
        try {
          // show tooltip for hovered panel only for other we only need axis so just return empty string
          if (
            hoveredSeriesState?.value &&
            panelSchema.id &&
            hoveredSeriesState?.value?.panelId != panelSchema.id
          )
            return "";
          return `${name?.marker} ${escapeHtml(seriesOverrides.displayName(name?.name))} : <b>${escapeHtml(
            seriesOverrides.formatValue(name?.value, name?.name),
          )}</b>`;
        } catch (error) {
          return "";
        }
      },
    };
    //generate trace based on the y axis keys
    options.series = yAxisKeys?.map((key: any) => {
      const seriesObj: any = {
        ...defaultSeriesProps,
        data: sliceData(key),
        itemStyle: {
          color: ["palette-classic"].includes(panelSchema.config?.color?.mode)
            ? null
            : (params: any) => {
                return (
                  distinctColor(String(params.name)) ??
                  getSeriesColor(
                    panelSchema?.config?.color,
                    params.name,
                    [params.value],
                    chartMin,
                    chartMax,
                    store.state.theme,
                    panelSchema?.config?.color?.colorBySeries,
                    panelSchema?.config,
                  ) ??
                  null
                );
              },
        },
        label: {
          show: true,
          formatter: (params: { name: string; value?: unknown }) =>
            `${slicePercent(seriesObj, params)}%`,
          position: "inside", // You can adjust the position of the labels
          fontSize: 10,
          // ECharts haloes inside labels in the slice colour, which glares where a label spills onto a dark panel.
          textBorderColor: "transparent",
        },
        // Fixed decimals widen the labels, so colliding ones and slivers are hidden as on a PromQL pie.
        labelLayout: { hideOverlap: true },
        minShowLabelAngle: 3,
        percentPrecision: percentDecimals,
      };
      return seriesObj;
    });

    if (options.series.length > 0) {
      // Get current chart dimensions
      const { chartWidth, chartHeight } = getChartDimensions(chartPanelRef);

      // Calculate responsive radius that accounts for dynamic resizing
      const pieRadius = getPieChartRadius(options.series[0].data);
      options.series[0].radius = `${pieRadius}%`;

      // Apply chart alignment - only when legend position is right and chart_align is explicitly set
      const shouldApplyAlignment =
        panelSchema.config?.show_legends &&
        panelSchema.config?.legends_position === "right" &&
        (panelSchema.config?.legends_type === "plain" ||
          panelSchema.config?.legends_type === "scroll" ||
          panelSchema.config?.legends_type === null) &&
        panelSchema.config?.chart_align; // Only apply when chart_align is explicitly set

      if (shouldApplyAlignment) {
        // Apply chart alignment based on container properties
        const containerProps = calculatePieChartContainer(
          panelSchema,
          chartWidth,
          chartHeight,
          options.series[0].data || [],
        );

        // Apply center positioning based on alignment requirements
        if (containerProps.shouldUseGridAlignment) {
          // Calculate center position for alignment within ONLY the chart area (excluding legend)
          const chartAlign = panelSchema.config?.chart_align;
          const chartAreaWidth = containerProps.availableWidth;

          let centerX = 50; // Default center
          let centerY = 50; // Default center

          // For right legends, adjust horizontal positioning
          const chartAreaRadius = Math.min(chartAreaWidth, chartHeight) * 0.4; // 40% of smaller dimension
          const radiusAsPercentOfTotal = (chartAreaRadius / chartWidth) * 100;
          const minSafeXInChartArea = radiusAsPercentOfTotal + 2; // 2% padding
          switch (chartAlign) {
            case "left": {
              // Position chart to the left within ONLY the chart area
              const leftPositionInChartArea = chartAreaWidth * 0.25; // 25% into chart area
              centerX = Math.max(minSafeXInChartArea, (leftPositionInChartArea / chartWidth) * 100);
              break;
            }
            case "center":
            default: {
              // Center within ONLY the chart area
              const chartAreaCenter = chartAreaWidth / 2;
              centerX = (chartAreaCenter / chartWidth) * 100;
              break;
            }
          }

          const finalCenter = [`${centerX}%`, `${centerY}%`];
          options.series[0].center = finalCenter;
        } else {
          // Fallback to default center when grid alignment is not used
          options.series[0].center = ["50%", "50%"];
        }
      } else {
        applyPieDonutCenterAdjustment(panelSchema, options, chartWidth, chartHeight);
      }
    }

    options.xAxis = [];
    options.yAxis = [];
  } else {
    // donut
    // Add more padding for donut chart
    options.grid = {
      containLabel: true,
      left: "15%",
      right: "15%",
      top: "15%",
      bottom: "15%",
    };
    options.tooltip = {
      trigger: "item",
      textStyle: {
        color: chartColor("--color-tooltip-text"),
        fontSize: 12,
      },
      backgroundColor: chartColor("--color-tooltip-bg"),
      formatter: function (name: any) {
        try {
          // show tooltip for hovered panel only for other we only need axis so just return empty string
          if (
            hoveredSeriesState?.value &&
            panelSchema.id &&
            hoveredSeriesState?.value?.panelId != panelSchema.id
          )
            return "";
          return `${name?.marker} ${escapeHtml(seriesOverrides.displayName(name?.name))} : <b>${escapeHtml(
            seriesOverrides.formatValue(name?.value, name?.name),
          )}</b>`;
        } catch (error) {
          return "";
        }
      },
    };
    //generate trace based on the y axis keys
    options.series = yAxisKeys?.map((key: any) => {
      const seriesObj: any = {
        ...defaultSeriesProps,
        data: sliceData(key),
        itemStyle: {
          color: ["palette-classic"].includes(panelSchema.config?.color?.mode)
            ? null
            : (params: any) => {
                return (
                  distinctColor(String(params.name)) ??
                  getSeriesColor(
                    panelSchema?.config?.color,
                    params.name,
                    [params.value],
                    chartMin,
                    chartMax,
                    store.state.theme,
                    panelSchema?.config?.color?.colorBySeries,
                    panelSchema?.config,
                  ) ??
                  null
                );
              },
        },
        label: {
          show: true,
          formatter: (params: { name: string; value?: unknown }) =>
            `${slicePercent(seriesObj, params)}%`,
          position: "inside", // You can adjust the position of the labels
          fontSize: 10,
          // ECharts haloes inside labels in the slice colour, which glares where a label spills onto a dark panel.
          textBorderColor: "transparent",
        },
        // Fixed decimals widen the labels, so colliding ones and slivers are hidden as on a PromQL pie.
        labelLayout: { hideOverlap: true },
        minShowLabelAngle: 3,
        percentPrecision: percentDecimals,
      };
      return seriesObj;
    });

    if (options.series.length > 0) {
      // Get current chart dimensions
      const { chartWidth, chartHeight } = getChartDimensions(chartPanelRef);

      const outerRadius: number = getPieChartRadius(options.series[0].data);

      // Adjust inner radius based on outer radius size for better proportions
      const thickness = outerRadius > 70 ? 35 : 30;
      const innterRadius = Math.max(outerRadius - thickness, 20); // Ensure minimum inner radius

      options.series[0].radius = [`${innterRadius}%`, `${outerRadius}%`];

      // Apply chart alignment and center positioning using centralized function
      applyPieDonutChartAlignment(panelSchema, options, chartWidth, chartHeight);
    }

    options.xAxis = [];
    options.yAxis = [];
  }
}
