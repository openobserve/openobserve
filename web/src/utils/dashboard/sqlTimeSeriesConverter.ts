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

import { toZonedTime } from "date-fns-tz";
import { formatUnitValue, getUnitValue } from "./convertDataIntoUnitValue";
import { calculateDynamicNameGap } from "./chartDimensionUtils";
import {
  bucketFormat,
  FULL_TIME_FORMAT,
  formatBucketPointer,
  formatBucketTime,
  formatDate,
  isTimeSeries,
  isTimeStamp,
  namesBucketTimes,
  type BucketFormat,
  type BucketWidth,
} from "./dateTimeUtils";
import { chartColor } from "../chartTheme";
import { escapeHtml } from "@/utils/html";
import { createSeriesOverrideLookup } from "./seriesOverrides";
import { sortTooltipParams } from "./tooltipSort";
import { stackTotalRows } from "./stackTotals";
import { isTrellisActive } from "./chartTypeGroups";
import {
  histogramKeyToChartDate,
  histogramReferenceMs,
  histogramTimeZone,
  histogramWidth,
  zoneOffsetMs,
} from "./histogramTimeZone";

type TimeAxisValue = Date | number;

/** An x value's chart date, and its bucket start as the bucket's zone reads it, written as UTC ms. */
type BucketStart = { chart: Date; wallMs: number };

/** A chart's time format, held so a multi-query merge can replace it after the formatters are built. */
export type BucketLabel = { format: BucketFormat };

// A histogram bucket is keyed at the rounded-down start, so it can sit before the query start.
const earlierAxisBound = (
  queryStart: TimeAxisValue,
  series: { data?: unknown[] }[] | undefined,
): TimeAxisValue => {
  let earliest = queryStart;
  let earliestMs = new Date(queryStart).getTime();
  series?.forEach((seriesObj) => {
    seriesObj?.data?.forEach((point) => {
      if (!Array.isArray(point) || point[1] === null || point[1] === undefined) return;
      const x: unknown = point[0];
      if (!(x instanceof Date) && typeof x !== "number") return;
      const xMs = new Date(x).getTime();
      if (Number.isFinite(xMs) && xMs < earliestMs) {
        earliest = x;
        earliestMs = xMs;
      }
    });
  });
  return earliest;
};

// A histogram key is the bucket start on its zone's clock.
const histogramStart = (
  key: string,
  bucketZone: string | null,
  viewerZone: string,
  gapMs: number,
  referenceMs: number,
): BucketStart => ({
  chart: histogramKeyToChartDate(key, bucketZone, viewerZone, gapMs, referenceMs),
  wallMs: new Date(key + "Z").getTime() + gapMs,
});

// A raw timestamp names no zone, so its bucket start is read in UTC.
const timestampStart = (
  micros: number | string,
  viewerZone: string,
  timeGap: number,
): BucketStart => {
  const ms = (new Date(micros).getTime() + timeGap) / 1000;
  return { chart: toZonedTime(ms, viewerZone), wallMs: ms };
};

// A single-mode tooltip triggers on items, so ECharts does not snap its crosshair to a point.
const crosshairSnaps = (panelSchema: { config?: { tooltip_mode?: string } }): boolean =>
  panelSchema?.config?.tooltip_mode !== "single";

// histogramKeyToChartDate shifts every key by the zone's offset at one instant, so days and the grid are read with it.
const bucketStartsFormat = (
  starts: BucketStart[],
  widthMs: BucketWidth,
  viewerZone: string,
  bucketZone: string | null,
  referenceMs: number,
): BucketFormat => {
  const wallMs = starts.map((it) => it.wallMs);
  const bucketOffsetMs =
    bucketZone === null ? 0 : zoneOffsetMs(bucketZone, referenceMs || wallMs[0] || 0);
  const clock = { viewerZone, bucketOffsetMs };
  return bucketFormat(wallMs, widthMs, clock, (wallMs[0] ?? 0) - bucketOffsetMs);
};

/**
 * Handles auto SQL time series conversion.
 * Detects histogram / timestamp x-axis fields and converts series data and
 * chart options (xAxis, tooltip, axisPointer) to time-series format.
 *
 * @param options            - The mutable ECharts options object.
 * @param panelSchema        - The panel schema object.
 * @param store              - The Vuex store object.
 * @param metadata           - Query metadata (startTime, endTime, queries, timeRangeGap ΓÇª).
 * @param hoveredSeriesState - Ref tracking the currently-hovered series.
 * @param onBucketLabel      - Receives the chart's time format, which a multi-query merge may replace.
 * @param autoTooltipTimeFormat - Names an unset tooltip time by its bucket; only dashboard panels set it.
 * @returns {boolean}        - true if time-series mode was activated, false otherwise.
 */
export const applyAutoSQLTimeSeries = (
  options: any,
  panelSchema: any,
  store: any,
  metadata: any,
  hoveredSeriesState: any,
  onBucketLabel?: (label: BucketLabel) => void,
  autoTooltipTimeFormat = false,
): boolean => {
  // auto SQL: if x axis has time series
  if (
    panelSchema.type != "h-bar" &&
    panelSchema.type != "h-stacked" &&
    panelSchema.type != "heatmap" &&
    panelSchema.type != "metric" &&
    panelSchema.type != "pie" &&
    panelSchema.type != "donut" &&
    panelSchema?.queries[0]?.customQuery == false &&
    Array.isArray(options.xAxis) &&
    options.xAxis.length > 0 &&
    options.xAxis[0].data.length > 0
  ) {
    // auto SQL: if x axis has time series(aggregation function is histogram)
    const field = panelSchema.queries[0].fields?.x.find(
      (it: any) =>
        it.functionName == "histogram" &&
        it?.args?.[0]?.value?.field == store.state?.zoConfig?.timestamp_column,
    );

    const timestampField = panelSchema.queries[0].fields?.x.find(
      (it: any) =>
        !it.functionName && it?.args?.[0]?.value?.field == store.state?.zoConfig?.timestamp_column,
    );

    //if x axis has time series
    if (field || timestampField) {
      const bucketZone = field
        ? histogramTimeZone(
            field.alias,
            metadata?.queries?.[0]?.query,
            panelSchema.queries[0].query,
          )
        : null;
      const referenceMs = histogramReferenceMs(metadata?.queries?.[0]);
      const timeGap = metadata?.queries?.[0]?.timeRangeGap?.seconds ?? 0;
      const xStarts: BucketStart[] = options.xAxis[0].data.map((key: string | number) =>
        field
          ? histogramStart(String(key), bucketZone, store.state.timezone, timeGap, referenceMs)
          : timestampStart(key, store.state.timezone, timeGap),
      );
      options?.series?.forEach((seriesObj: any) => {
        // if value field is not present in the data than use null
        seriesObj.data = seriesObj?.data?.map((it: any, index: any) => [
          xStarts[index]?.chart,
          it ?? null,
        ]);
      });
      const bucketLabel: BucketLabel = {
        format: namesBucketTimes(panelSchema.config, autoTooltipTimeFormat)
          ? bucketStartsFormat(
              xStarts,
              field
                ? histogramWidth(
                    field.alias,
                    metadata?.queries?.[0]?.query,
                    panelSchema.queries[0].query,
                  )
                : null,
              store.state.timezone,
              bucketZone,
              referenceMs,
            )
          : FULL_TIME_FORMAT,
      };
      onBucketLabel?.(bucketLabel);
      const snapped = crosshairSnaps(panelSchema);

      // Trellis has multiple x axis
      if (isTrellisActive(panelSchema)) {
        options.xAxis.forEach((axis: any) => {
          axis.type = "time";
          // For time-based x-axis, reset axis label rotation and truncation
          if (axis.axisLabel) {
            axis.axisLabel.rotate = 0;
            axis.axisLabel.overflow = "none";
            axis.axisLabel.width = undefined;
            // time ticks render at fixed intervals regardless of panel
            // width — cull colliding labels instead of letting them abut
            axis.axisLabel.hideOverlap = true;
          }
          // Recalculate nameGap with 0 rotation for time-based axis
          if (axis.name) {
            axis.nameGap = calculateDynamicNameGap(0, 120, 12, 25, 10);
          }
        });
      } else {
        options.xAxis[0].type = "time";
        // For time-based x-axis, reset axis label rotation and truncation
        if (options.xAxis[0].axisLabel) {
          options.xAxis[0].axisLabel.rotate = 0;
          options.xAxis[0].axisLabel.overflow = "none";
          options.xAxis[0].axisLabel.width = undefined;
          // time ticks render at fixed intervals regardless of panel
          // width — cull colliding labels instead of letting them abut
          options.xAxis[0].axisLabel.hideOverlap = true;
        }
        // Recalculate nameGap with 0 rotation for time-based axis
        if (options.xAxis[0].name) {
          options.xAxis[0].nameGap = calculateDynamicNameGap(0, 120, 12, 25, 10);
        }
      }

      options.xAxis[0].data = [];

      // Pin x-axis range to the user's full query range so anchors are unnecessary.
      // queryStartMs is the query start in ms (past start for comparison queries).
      // timeGap is already in ms — adding it shifts the past range to the current period.
      const queryStartMs = parseInt(metadata?.queries[0]?.startTime?.toString() ?? "0") / 1000;
      const queryEndMs = parseInt(metadata?.queries[0]?.endTime?.toString() ?? "0") / 1000;
      if (queryStartMs > 0 && queryEndMs > 0) {
        options.xAxis[0].min = earlierAxisBound(
          toZonedTime(queryStartMs + timeGap, store.state.timezone),
          options.series,
        );
        options.xAxis[0].max = toZonedTime(queryEndMs + timeGap, store.state.timezone);
      }

      const seriesOverrides = createSeriesOverrideLookup(panelSchema?.config, () => options.series);
      options.tooltip.formatter = function (name: any) {
        // show tooltip for hovered panel only for other we only need axis so just return empty string

        // if (
        //   showTrellisConfig(panelSchema.type) &&
        //   panelSchema.config.trellis?.layout &&
        //   breakDownKeys.length
        // )
        //   name = [name[0]];

        if (
          hoveredSeriesState?.value &&
          panelSchema.id &&
          hoveredSeriesState?.value?.panelId != panelSchema.id
        )
          return "";
        if (name.length == 0) return "";

        const date = new Date(name[0].data[0]);

        sortTooltipParams(name, panelSchema?.config, (it: any) => it.value[1]);

        // if hovered series name is not null then move it to first position
        if (hoveredSeriesState?.value?.hoveredSeriesName) {
          // get the current series index from name
          const currentSeriesIndex = name.findIndex(
            (it: any) => it.seriesName == hoveredSeriesState?.value?.hoveredSeriesName,
          );

          // if hovered series index is not -1 then take it to very first position
          if (currentSeriesIndex != -1) {
            // shift all series to next position and place current series at first position
            const temp = name[currentSeriesIndex];
            for (let i = currentSeriesIndex; i > 0; i--) {
              name[i] = name[i - 1];
            }
            name[0] = temp;
          }
        }

        const hoverText: string[] = [];

        name.forEach((it: any) => {
          if (it.data[1] != null) {
            // check if the series is the current series being hovered
            // if have than bold it
            if (it?.seriesName == hoveredSeriesState?.value?.hoveredSeriesName)
              hoverText.push(
                `<strong>${it.marker} ${escapeHtml(seriesOverrides.displayName(it.seriesName))} : ${escapeHtml(
                  seriesOverrides.formatValue(it.data[1], it.seriesName),
                )} </strong>`,
              );
            // else normal text
            else
              hoverText.push(
                `${it.marker} ${escapeHtml(seriesOverrides.displayName(it.seriesName))} : ${escapeHtml(
                  seriesOverrides.formatValue(it.data[1], it.seriesName),
                )}`,
              );
          }
        });

        const totals = stackTotalRows(
          panelSchema.type,
          name,
          options.series,
          seriesOverrides,
          (it: any) => it.data?.[1],
        );
        return `${formatBucketTime(bucketLabel.format, date, panelSchema?.config)} <br/> ${[...totals, ...hoverText].join("<br/>")}`;
      };

      options.tooltip.axisPointer = {
        type: "cross",
        label: {
          fontsize: 12,
          precision: panelSchema.config?.decimals,
          backgroundColor: chartColor("--color-chart-crosshair-bg"),
          formatter: function (params: any) {
            try {
              if (params?.axisDimension == "y")
                return formatUnitValue(
                  getUnitValue(
                    params?.value,
                    panelSchema.config?.unit,
                    panelSchema.config?.unit_custom,
                    panelSchema.config?.decimals,
                  ),
                );
              return Number.isInteger(params?.value)
                ? formatBucketPointer(
                    bucketLabel.format,
                    params?.value,
                    snapped,
                    panelSchema?.config,
                  )
                : params?.value;
            } catch (error) {
              return params?.value ?? "";
            }
          },
        },
        formatter: function (params: any) {
          try {
            const date = new Date(params?.[0]?.value?.[0]);
            return formatDate(date)?.toString() ?? "";
          } catch (error) {
            return "";
          }
        },
      };

      // set timeseries flag as a true
      return true;
    }
  }

  return false;
};

/**
 * Handles custom SQL time series conversion.
 * Detects whether the x-axis data is time-series or timestamp-based and
 * converts series data and chart options (xAxis, tooltip, axisPointer) to
 * time-series format.
 *
 * @param options            - The mutable ECharts options object.
 * @param panelSchema        - The panel schema object.
 * @param store              - The Vuex store object.
 * @param metadata           - Query metadata (startTime, endTime, queries, timeRangeGap ΓÇª).
 * @param hoveredSeriesState - Ref tracking the currently-hovered series.
 * @param onBucketLabel      - Receives the chart's time format, which a multi-query merge may replace.
 * @param autoTooltipTimeFormat - Names an unset tooltip time by its bucket; only dashboard panels set it.
 * @returns {boolean}        - true if time-series mode was activated, false otherwise.
 */
export const applyCustomSQLTimeSeries = (
  options: any,
  panelSchema: any,
  store: any,
  metadata: any,
  hoveredSeriesState: any,
  onBucketLabel?: (label: BucketLabel) => void,
  autoTooltipTimeFormat = false,
): boolean => {
  //custom SQL: check if it is timeseries or not
  if (
    panelSchema.type != "h-bar" &&
    panelSchema.type != "h-stacked" &&
    panelSchema.type != "heatmap" &&
    panelSchema.type != "metric" &&
    panelSchema.type != "pie" &&
    panelSchema.type != "donut" &&
    panelSchema?.queries[0]?.customQuery == true &&
    Array.isArray(options.xAxis) &&
    options.xAxis.length > 0 &&
    options.xAxis[0].data.length > 0
  ) {
    const sample = options.xAxis[0].data.slice(0, Math.min(20, options.xAxis[0].data.length));

    const isTimeSeriesData = isTimeSeries(sample);

    const isTimeStampData = isTimeStamp(sample, null);

    if (isTimeSeriesData || isTimeStampData) {
      const bucketZone = histogramTimeZone(
        panelSchema.queries[0].fields?.x?.[0]?.alias,
        metadata?.queries?.[0]?.query,
        panelSchema.queries[0].query,
      );
      const referenceMs = histogramReferenceMs(metadata?.queries?.[0]);
      const timeGap = metadata?.queries?.[0]?.timeRangeGap?.seconds ?? 0;
      const xStarts: BucketStart[] = options.xAxis[0].data.map((key: string | number) =>
        isTimeSeriesData
          ? histogramStart(String(key), bucketZone, store.state.timezone, timeGap, referenceMs)
          : timestampStart(key, store.state.timezone, timeGap),
      );
      options?.series?.forEach((seriesObj: any) => {
        // if value field is not present in the data than use null
        seriesObj.data = seriesObj?.data?.map((it: any, index: any) => [
          xStarts[index]?.chart,
          it ?? null,
        ]);
      });
      const bucketLabel: BucketLabel = {
        format: namesBucketTimes(panelSchema.config, autoTooltipTimeFormat)
          ? bucketStartsFormat(
              xStarts,
              isTimeSeriesData
                ? histogramWidth(
                    panelSchema.queries[0].fields?.x?.[0]?.alias,
                    metadata?.queries?.[0]?.query,
                    panelSchema.queries[0].query,
                  )
                : null,
              store.state.timezone,
              isTimeSeriesData ? bucketZone : null,
              referenceMs,
            )
          : FULL_TIME_FORMAT,
      };
      onBucketLabel?.(bucketLabel);
      const snapped = crosshairSnaps(panelSchema);

      // Trellis has multiple x axis
      if (isTrellisActive(panelSchema)) {
        options.xAxis.forEach((axis: any) => {
          axis.type = "time";
          // For time-based x-axis, reset axis label rotation and truncation
          if (axis.axisLabel) {
            axis.axisLabel.rotate = 0;
            axis.axisLabel.overflow = "none";
            axis.axisLabel.width = undefined;
            // time ticks render at fixed intervals regardless of panel
            // width — cull colliding labels instead of letting them abut
            axis.axisLabel.hideOverlap = true;
          }
          // Recalculate nameGap with 0 rotation for time-based axis
          if (axis.name) {
            axis.nameGap = calculateDynamicNameGap(0, 120, 12, 25, 10);
          }
        });
      } else {
        options.xAxis[0].type = "time";
        // For time-based x-axis, reset axis label rotation and truncation
        if (options.xAxis[0].axisLabel) {
          options.xAxis[0].axisLabel.rotate = 0;
          options.xAxis[0].axisLabel.overflow = "none";
          options.xAxis[0].axisLabel.width = undefined;
          // time ticks render at fixed intervals regardless of panel
          // width — cull colliding labels instead of letting them abut
          options.xAxis[0].axisLabel.hideOverlap = true;
        }
        // Recalculate nameGap with 0 rotation for time-based axis
        if (options.xAxis[0].name) {
          options.xAxis[0].nameGap = calculateDynamicNameGap(0, 120, 12, 25, 10);
        }
      }

      options.xAxis[0].data = [];

      // Pin x-axis range to the user's full query range so anchors are unnecessary.
      // queryStartMs is the query start in ms (past start for comparison queries).
      // timeGap is already in ms — adding it shifts the past range to the current period.
      const queryStartMs = parseInt(metadata?.queries[0]?.startTime?.toString() ?? "0") / 1000;
      const queryEndMs = parseInt(metadata?.queries[0]?.endTime?.toString() ?? "0") / 1000;
      if (queryStartMs > 0 && queryEndMs > 0) {
        options.xAxis[0].min = earlierAxisBound(
          toZonedTime(queryStartMs + timeGap, store.state.timezone),
          options.series,
        );
        options.xAxis[0].max = toZonedTime(queryEndMs + timeGap, store.state.timezone);
      }

      const seriesOverrides = createSeriesOverrideLookup(panelSchema?.config, () => options.series);
      options.tooltip.formatter = function (name: any) {
        try {
          // if (
          //   showTrellisConfig(panelSchema.type) &&
          //   panelSchema.config.trellis?.layout &&
          //   breakDownKeys.length
          // )
          //   name = [name[0]];

          // show tooltip for hovered panel only for other we only need axis so just return empty string
          if (
            hoveredSeriesState?.value &&
            panelSchema.id &&
            hoveredSeriesState?.value?.panelId != panelSchema.id
          )
            return "";
          if (name?.length == 0) return "";

          const date = new Date(name?.[0]?.data?.[0]);

          sortTooltipParams(name, panelSchema?.config, (it: any) => it?.value?.[1]);

          // if hovered series name is not null then move it to first position
          if (hoveredSeriesState?.value?.hoveredSeriesName) {
            // get the current series index from name
            const currentSeriesIndex = name?.findIndex(
              (it: any) => it.seriesName == hoveredSeriesState?.value?.hoveredSeriesName,
            );

            // if hovered series index is not -1 then take it to very first position
            if (currentSeriesIndex != -1) {
              // shift all series to next position and place current series at first position
              const temp = name?.[currentSeriesIndex];
              for (let i = currentSeriesIndex; i > 0; i--) {
                name[i] = name?.[i - 1];
              }
              name[0] = temp;
            }
          }

          const hoverText: string[] = [];
          name?.forEach((it: any) => {
            if (it?.data?.[1] != null) {
              // check if the series is the current series being hovered
              // if have than bold it
              if (it?.seriesName == hoveredSeriesState?.value?.hoveredSeriesName)
                hoverText.push(
                  `<strong>${it?.marker} ${escapeHtml(seriesOverrides.displayName(it?.seriesName))} : ${escapeHtml(
                    seriesOverrides.formatValue(it?.data?.[1], it?.seriesName),
                  )} </strong>`,
                );
              // else normal text
              else
                hoverText.push(
                  `${it.marker} ${escapeHtml(seriesOverrides.displayName(it.seriesName))} : ${escapeHtml(
                    seriesOverrides.formatValue(it?.data?.[1], it.seriesName),
                  )}`,
                );
            }
          });

          const totals = stackTotalRows(
            panelSchema.type,
            name,
            options.series,
            seriesOverrides,
            (it: any) => it?.data?.[1],
          );
          return `${formatBucketTime(bucketLabel.format, date, panelSchema?.config)} <br/> ${[...totals, ...hoverText].join("<br/>")}`;
        } catch (error) {
          return "";
        }
      };
      options.tooltip.axisPointer = {
        type: "cross",
        label: {
          fontsize: 12,
          precision: panelSchema.config?.decimals,
          backgroundColor: chartColor("--color-chart-crosshair-bg"),
          formatter: function (params: any) {
            try {
              if (params?.axisDimension == "y")
                return formatUnitValue(
                  getUnitValue(
                    params?.value,
                    panelSchema.config?.unit,
                    panelSchema.config?.unit_custom,
                    panelSchema.config?.decimals,
                  ),
                );
              return formatBucketPointer(
                bucketLabel.format,
                params?.value,
                snapped,
                panelSchema?.config,
              );
            } catch (error) {
              return params?.value ?? "";
            }
          },
        },
        formatter: function (params: any) {
          try {
            const date = new Date(params?.[0]?.value?.[0]);
            return formatDate(date)?.toString() ?? "";
          } catch (error) {
            return "";
          }
        },
      };

      // set timeseries flag as a true
      return true;
    }
  }

  return false;
};
