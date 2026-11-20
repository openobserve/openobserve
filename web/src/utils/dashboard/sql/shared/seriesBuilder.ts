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

import { getDataValue } from "../../aliasUtils";
import {
  getSeriesColor,
  getAreaStyleOverride,
  getColorPalette,
  createDistinctSeriesColor,
} from "../../colorPalette";
import { getFieldLabel } from "../../fieldLabel";
import { NULL_BREAKDOWN_VALUE, breakdownValueLabel } from "../../sqlProcessData";
import { getAnnotationsData } from "@/utils/dashboard/getAnnotationsData";
import { ANNOTATION_MARK_AREA_Z } from "@/utils/dashboard/constants";
import { type SeriesObject } from "@/ts/interfaces/dashboard";
import { chartColor, CHART_SELECTION_FILL } from "@/utils/chartTheme";

export interface SeriesDeps {
  options: any;
  panelSchema: any;
  store: any;
  missingValueData: any[];
  xAxisKeys: string[];
  yAxisKeys: string[];
  breakDownKeys: string[];
  defaultSeriesProps: any;
  chartMin: any;
  chartMax: any;
  dataLookupMap: Map<string, any>;
  annotations: any;
  getMarkLineData: (arg0: any) => any[];
  getAxisDataFromKey: (arg0: string) => any[];
  /** Per-row x values with NULL as its stand-in, aligned with getAxisDataFromKey of the first x key. */
  getXAxisCategoryKeys?: () => unknown[];
}

/**
 * Builds a lookup map ONCE for O(1) access during series generation.
 * Key: "breakdownValue||xAxisValue", Value: data row.
 * This prevents nested O(n┬▓) loops in getSeriesData.
 */
export function buildDataLookupMap(
  missingValueData: any[],
  breakDownKeys: string[],
  xAxisKeys: string[],
): Map<string, any> {
  const dataMap = new Map<string, any>();

  if (!breakDownKeys.length || !xAxisKeys.length) {
    return dataMap;
  }

  const breakdownKey = breakDownKeys[0];
  const xAxisKey = xAxisKeys[0];

  for (const item of missingValueData) {
    const breakdownValue = getDataValue(item, breakdownKey);
    const xValue = getDataValue(item, xAxisKey);
    // Keyed by raw value, not label, so a real "(null)" or "(empty)" never collides with NULL or "".
    const xCategory = xValue === null || xValue === undefined ? NULL_BREAKDOWN_VALUE : xValue;
    const key = `${breakdownValue}||${xCategory}`;

    // Only set if NOT already present (keeps FIRST occurrence)
    if (!dataMap.has(key)) {
      dataMap.set(key, item);
    }
  }

  return dataMap;
}

/**
 * Creates all series-building helper functions.
 * All functions close over `deps`.
 */
export function createSeriesBuilders(deps: SeriesDeps) {
  const {
    options,
    panelSchema,
    store,
    missingValueData,
    yAxisKeys,
    breakDownKeys,
    defaultSeriesProps,
    chartMin,
    chartMax,
    dataLookupMap,
    annotations,
    getMarkLineData,
    getAxisDataFromKey,
    getXAxisCategoryKeys,
  } = deps;

  const { markLines, markAreas } = getAnnotationsData(annotations, store.state.timezone);

  const getSeriesLabel = () => {
    return {
      show: panelSchema.config?.label_option?.position != null,
      position: panelSchema.config?.label_option?.position || "None",
      rotate: panelSchema.config?.label_option?.rotate || 0,
    };
  };

  const getSeriesMarkLine = () => {
    return {
      silent: true,
      animation: false,
      data: getMarkLineData(panelSchema),
      lineStyle: {
        color: "#8B5A2B",
        type: [8, 4],
        width: 2,
        shadowColor: chartColor("--color-chart-markline-shadow"),
        shadowBlur: 2,
      },
    };
  };

  const getAnnotationMarkLine = () => {
    return {
      itemStyle: {
        color: "rgba(108, 122, 125, 1)",
      },
      silent: false,
      animation: false,
      data: markLines,
      z: 10,
      zlevel: 1,
    };
  };

  const getSeriesMarkArea = () => {
    return {
      itemStyle: {
        color: CHART_SELECTION_FILL,
      },
      // ECharts draws markArea at z 1, under bars (z 2) and line/area fills (z 3); bands must sit on top.
      z: ANNOTATION_MARK_AREA_Z,
      data: markAreas,
    };
  };

  /**
   * Retrieves unique values for the second x-axis key in a stacked chart.
   * Assumes the first value in breakDownKeys corresponds to the second x-axis key.
   */
  function getUniqueStackedXAxisValues(breakDownKey: string): any[] {
    // Check if there's a second x-axis key in breakDownKeys
    if (!breakDownKey) return [];

    // Extract unique values for the second x-axis key
    // NOTE: while filter, we can't compare type as well because set will have string values
    const uniqueValues = [
      ...Array.from(new Set(missingValueData.map((obj: any) => getDataValue(obj, breakDownKey)))),
    ].filter((value: any) => value != null || value != undefined);

    return uniqueValues;
  }

  // A deduplicated axis is rebuilt from raw values, since NULL and a real "(null)" share a label.
  const alignXAxisCategories = (): unknown[] => {
    const axisData: unknown[] = options.xAxis[0].data;
    if (!getXAxisCategoryKeys) return axisData;
    const rowKeys = getXAxisCategoryKeys();
    if (rowKeys.length === axisData.length) return rowKeys;
    const keys = Array.from(new Set(rowKeys));
    options.xAxis[0].data = keys.map((key) => breakdownValueLabel(key as string));
    return keys;
  };

  const getSeriesData = (
    breakdownKey: string,
    yAxisKey: string,
    xAxisKey: string,
    xCategoryKeys: unknown[],
  ) => {
    if (!(breakdownKey !== null && yAxisKey !== null && xAxisKey !== null)) return [];

    // Use the pre-built lookup map for O(1) access instead of O(n) filter + find
    // xAxisKey parameter is the breakdown value passed from getSeries()
    const seriesData = xCategoryKeys.map((xValue: unknown) => {
      const lookupKey = `${xAxisKey}||${xValue}`;
      const dataRow = dataLookupMap.get(lookupKey);
      return dataRow ? (getDataValue(dataRow, yAxisKey) ?? null) : null;
    });

    return seriesData;
  };

  const getSeriesObj = (
    yAxisName: string,
    seriesData: Array<number> = [],
    seriesConfig: Record<string, any>,
    seriesName: string,
    onlySeries = false,
    distinctColor?: (name: string) => string | undefined,
  ): SeriesObject => {
    const colorCfg = panelSchema?.config?.color;
    // A lone series gets the first palette colour, not whatever its name hashes to.
    const useFirstColor =
      onlySeries &&
      (!colorCfg?.mode || colorCfg.mode === "palette-classic-by-series") &&
      !colorCfg?.colorBySeries?.some((m: any) => m?.value === yAxisName && m?.color);
    const seriesColor = useFirstColor
      ? getColorPalette(store.state.theme)[0]
      : (distinctColor?.(yAxisName) ??
        getSeriesColor(
          panelSchema.config.color,
          yAxisName,
          seriesData,
          chartMin,
          chartMax,
          store.state.theme,
          panelSchema?.config?.color?.colorBySeries,
          panelSchema?.config,
        ) ??
        null);

    const areaStyle = getAreaStyleOverride(
      panelSchema.type,
      defaultSeriesProps?.areaStyle,
      seriesColor,
      yAxisName,
      store.state.theme,
      panelSchema?.config,
    );

    const label = getSeriesLabel();

    return {
      //only append if yaxiskeys length is more than 1
      name: yAxisName?.toString(),
      ...defaultSeriesProps,
      ...areaStyle,
      label,
      // Without large mode every label draws, so a dense series would print one unreadable band.
      ...(label.show && { labelLayout: { hideOverlap: true } }),
      originalSeriesName: seriesName,
      // markLine if exist
      markLine: getSeriesMarkLine(),
      // markArea: getSeriesMarkArea(),
      // config to connect null values
      connectNulls: panelSchema.config?.connect_nulls ?? false,
      // Large mode draws a bar or scatter series as one path, which drops value labels past its threshold.
      large: !label.show,
      color: seriesColor,
      data: seriesData,
      ...seriesConfig,
    };
  };

  const getYAxisLabel = (yAxisKey: string, xAXisKey: string = "") => {
    const label = getFieldLabel(
      panelSchema?.queries[0]?.fields?.y.find((it: any) => it.alias == yAxisKey),
      panelSchema?.config,
      panelSchema?.queries[0]?.customQuery,
    );

    if (
      (panelSchema.type == "area-stacked" ||
        panelSchema.type == "line" ||
        panelSchema.type == "area" ||
        panelSchema.type == "scatter" ||
        panelSchema.type == "bar" ||
        panelSchema.type == "h-bar" ||
        panelSchema.type == "stacked" ||
        panelSchema.type == "h-stacked") &&
      panelSchema.queries[0].fields.breakdown?.length
    ) {
      const displayKey = breakdownValueLabel(xAXisKey);
      return yAxisKeys.length === 1 ? displayKey : `${displayKey} (${label})`;
    }

    return label;
  };

  const getSeries = (seriesConfig: Record<string, any> = {}) => {
    let stackedXAxisUniqueValue: any[] = [];
    let breakdownKey = "";

    // Area-stacked, stacked, h-stacked and trellis needs breakdown field
    if (breakDownKeys?.length) {
      breakdownKey = breakDownKeys[0];
      // get the unique value of the second xAxis's key
      stackedXAxisUniqueValue = getUniqueStackedXAxisValues(breakdownKey);
    }
    const onlySeries =
      yAxisKeys.length === 1 && (!breakDownKeys?.length || stackedXAxisUniqueValue.length === 1);
    const xCategoryKeys = breakDownKeys?.length ? alignXAxisCategories() : [];

    // Name hashes can collide, so breakdown series in one chart get palette colours set apart.
    const distinctColor = createDistinctSeriesColor(
      breakDownKeys.length
        ? yAxisKeys.flatMap((yAxis: string) =>
            stackedXAxisUniqueValue.map((key: string) => String(getYAxisLabel(yAxis, key))),
          )
        : [],
      panelSchema?.config?.color,
      store.state.theme,
    );

    return (
      yAxisKeys
        .map((yAxis: any, index: number) => {
          let yAxisName = getYAxisLabel(yAxis);

          if (breakDownKeys.length) {
            return stackedXAxisUniqueValue?.map((key: any) => {
              // queryData who has the xaxis[1] key as well from xAxisUniqueValue.
              yAxisName = getYAxisLabel(yAxis, key);

              const seriesData = getSeriesData(breakdownKey, yAxis, key, xCategoryKeys);
              // Add stack property for stacked charts
              const updatedSeriesConfig = {
                ...seriesConfig,
                // Only add stack property for stacked or h-stacked chart types
                ...(["stacked", "h-stacked"].includes(panelSchema.type) && {
                  stack: `stack-${index}`,
                }),
                yAxisGroup: index,
              };
              // Can create different method to get series
              return getSeriesObj(
                yAxisName,
                seriesData,
                updatedSeriesConfig,
                key,
                onlySeries,
                distinctColor,
              );
            });
          } else {
            const seriesData = getAxisDataFromKey(yAxis);
            const updatedSeriesConfig = {
              ...seriesConfig,
              yAxisGroup: index,
            };
            return getSeriesObj(
              yAxisName,
              seriesData,
              updatedSeriesConfig,
              "",
              onlySeries,
              distinctColor,
            );
          }
        })
        .flat() || []
    );
  };

  return {
    getSeries,
    getSeriesData,
    getSeriesObj,
    getYAxisLabel,
    getSeriesLabel,
    getSeriesMarkLine,
    getAnnotationMarkLine,
    getSeriesMarkArea,
    getUniqueStackedXAxisValues,
  };
}
