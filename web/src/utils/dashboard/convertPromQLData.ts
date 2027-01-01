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

import { gt } from "@/types/i18n";
import echartsTokens from "echarts/lib/visual/tokens.js";

import { formatUnitValue, getUnitValue } from "./convertDataIntoUnitValue";
import { formatAxisTickValue } from "./axisTickFormat";
import { applySeriesColorMappings, getContrastColor } from "./chartColorUtils";
import { isTrellisActive } from "./chartTypeGroups";
import { FULL_TIME_FORMAT, formatBucketTime } from "./dateTimeUtils";
import { toZonedTime } from "date-fns-tz";
import { calculateGridPositions } from "./calculateGridForSubPlot";
import {
  ColorModeWithoutMinMax,
  getMetricMinMaxValue,
  getSeriesColor,
  getAreaStyleOverride,
  getGridLineStyle,
} from "./colorPalette";
import { getAnnotationsData } from "@/utils/dashboard/getAnnotationsData";
import { ANNOTATION_MARK_AREA_Z } from "@/utils/dashboard/constants";
import { escapeHtml } from "@/utils/html";
import { addCommasToNumber } from "@/utils/formatters";
import {
  chartAxisLine,
  chartAxisTextColor,
  chartColor,
  chartNumber,
  dataZoomBrushStyle,
  CHART_SELECTION_FILL,
} from "@/utils/chartTheme";
import { calculateBottomLegendHeight, calculateRightLegendWidth } from "./legendConfiguration";
import { convertPromQLChartData } from "./promql/convertPromQLChartData";
import { PROMQL_MODULAR_CHART_TYPES } from "./promql/shared/types";
import {
  calculateMetricFontSize,
  buildMetricSparkline,
  type MetricSparkline,
  type SparklineConfig,
} from "./sql/charts/convertSQLMetricChart";
import { layoutMetricGrid, metricCellsThatFit } from "./metricGrid";
import { applyAggregation } from "./promql/shared/dataProcessor";
import {
  buildValueMappingCache,
  lookupDisplayedValueMapping,
  resolveMetricValueStyle,
  showsMissingValue,
} from "./tableConfigUtils";
import {
  alignGaugeValueFonts,
  gaugeAutoRange,
  gaugeColorDomain,
  gaugeEndLabels,
  gaugeValueText,
  isGaugeAutoRange,
  promqlGaugeValue,
  sizeGaugeDial,
  type GaugeQueryConfig,
  type PromQLGaugeSeries,
} from "./gaugeDial";
import {
  applyGaugeThresholds,
  applyLineAreaThresholds,
  gaugeDialRange,
  echartsPaletteColor,
  getSeriesThresholds,
} from "./thresholds";
import {
  applySeriesOverrides,
  createSeriesOverrideLookup,
  gaugeOverrideTooltip,
} from "./seriesOverrides";
import { applyChartStyleOptions } from "./seriesStyleOverrides";
import {
  buildPromqlSeriesNames,
  getLegendPosition,
  labelFreeName,
} from "./promql/shared/legendBuilder";
import { getCachedSemanticGroups } from "@/utils/semanticGroupsCache";
import {
  getPropsByChartTypeForSeries,
  getSeriesItemOpacity,
  getShiftedLineStyle,
} from "./promqlChartSeriesProps";
import { applyMeasuredYAxisLeftInset } from "./chartDimensionUtils";
import { buildSeriesMarkLine } from "./promql/shared/markLines";
import { legendExprOf, legendFallbackOf } from "@/utils/dashboard/promql/formula";
import { sortTooltipParams } from "./tooltipSort";
import { fitStackedAxisBounds, stackTotalRows } from "./stackTotals";

/** Rows a tooltip will list before it collapses the rest into a "+N more". */
const TOOLTIP_MAX_SERIES = 10;

/** Upper bound even on a huge panel, so a label-less query like `up` cannot build thousands of overlays. */
export const METRIC_MAX_CELLS = 50;

let moment: any;
let momentInitialized = false;

interface PromQLMetricResult {
  metric?: Record<string, string>;
  value?: [number, string];
  values?: [number, string][];
}

interface MetricPanelSchema {
  config?: {
    aggregation?: string;
    mappings?: unknown;
    no_value_replacement?: string | null;
    background?: { value?: { color?: string } } | null;
    sparkline?: SparklineConfig | null;
  };
}

interface MetricCellColors {
  accent: string;
  text: string;
  contrastThreshold: number;
}

interface MetricRenderParams {
  coordSys: { cx: number; cy: number };
}

interface PromQLMetricCell {
  type: "custom";
  coordinateSystem: "polar";
  z: number;
  _metricText: string;
  _metricFillColor: string;
  _metricBgColor: string;
  _metricLabel: string;
  _metricName: string;
  _metricRaw: string | number | null;
  _metricRawValue: string | number | null;
  _metricStatName: string;
  _metricSparkData: number[] | null;
  _metricSparkConfig: MetricSparkline["resolved"] | null;
  _queryIndex?: number;
  _panelQueryIndex?: number;
  renderItem?: (params: MetricRenderParams) => unknown;
  _metricLayout?: Record<string, number | boolean>;
}

const importMoment = async () => {
  if (!momentInitialized) {
    const momentModule: any = await import("moment");
    moment = momentModule.default;
    momentInitialized = true;
  }

  return moment;
};

export type SeriesRole = "primary" | "shifted" | "forecast";

const labelSetKey = (metric: Record<string, string> = {}) =>
  JSON.stringify(Object.entries(metric).sort(([a], [b]) => a.localeCompare(b)));

/** The fit starts at the range end, usually after the last sample: without this a gap opens between them. */
const closeForecastSeam = (twin: any, from: number) => {
  const first: number = twin._fitStartIndex;
  const next = twin.data.findIndex((point: any, i: number) => i > first && point[1] != null);
  if (from < 0 || first <= from || next < 0) return;
  const times: number[] = twin._timestamps;
  const start = Number(twin.data[first][1]);
  const slope = (Number(twin.data[next][1]) - start) / (times[next] - times[first]);
  for (let i = from; i < first; i++) {
    twin.data[i] = [twin.data[i][0], start + slope * (times[i] - times[first])];
  }
};

const buildPromQLMetricCell = (
  metric: PromQLMetricResult,
  name: string,
  panelSchema: MetricPanelSchema,
  seriesOverrides: ReturnType<typeof createSeriesOverrideLookup>,
  colors: MetricCellColors,
  expr?: string,
): { cell: PromQLMetricCell; sparkline: MetricSparkline | null } => {
  const values = [...(metric?.values ?? (metric?.value ? [metric.value] : []))].sort(
    (a, b) => a[0] - b[0],
  );
  // An instant sample has nothing to reduce, and the editor hides the reducer for it.
  const aggregation = metric?.values ? panelSchema.config?.aggregation || "last" : "last";
  // "last" keeps the sample string, so a value mapping on "NaN" or "+Inf" still matches it.
  const reduced =
    aggregation === "last"
      ? (values[values.length - 1]?.[1] ?? (showsMissingValue(panelSchema.config) ? null : 0))
      : applyAggregation(values, aggregation);
  const noFiniteSample = typeof reduced === "number" && !Number.isFinite(reduced);
  const value = noFiniteSample ? null : reduced;
  const unitArgs = seriesOverrides.unitArgs(name);
  const label = seriesOverrides.get(name)?.displayName ?? name;
  const style = resolveMetricValueStyle(value, {
    mappings: panelSchema.config?.mappings,
    unit: unitArgs.unit,
    customUnit: unitArgs.unitCustom,
    decimals: unitArgs.decimals,
    // An override colour stands in for the panel Background of this value; mappings and steps still win.
    panelBackground:
      seriesOverrides.get(name)?.color ?? panelSchema.config?.background?.value?.color ?? "",
    thresholds: getSeriesThresholds(panelSchema?.config, name),
    missingValue: panelSchema.config?.no_value_replacement,
  });
  const sparkline = panelSchema.config?.sparkline?.enabled
    ? buildMetricSparkline(
        values.map((v) => Number(v?.[1])),
        panelSchema.config.sparkline,
        colors.accent,
      )
    : null;
  return {
    sparkline,
    cell: {
      type: "custom",
      coordinateSystem: "polar",
      z: 2,
      _metricText: noFiniteSample && !showsMissingValue(panelSchema.config) ? "-" : style.text,
      // An explicit mapping text colour wins; otherwise the text contrasts with its background.
      _metricFillColor:
        style.textColor ?? getContrastColor(style.bgColor, colors.text, colors.contrastThreshold),
      _metricBgColor: style.bgColor,
      _metricLabel: label,
      _metricName: name,
      _metricRaw: value,
      _metricRawValue: values.length > 0 ? value : null,
      // A label-less result is named by "{}" or its query text; under a single
      // stat value that repeats the query, so it is left unnamed.
      _metricStatName:
        label === "{}" || (label === name && name === labelFreeName(metric?.metric, expr))
          ? ""
          : label,
      _metricSparkData: sparkline?.data ?? null,
      _metricSparkConfig: sparkline?.resolved ?? null,
    },
  };
};

// Round-robin share of `cap` cells across queries so a large first query cannot hide later ones.
const allocateMetricCells = (counts: number[], cap: number): number[] => {
  const alloc = counts.map(() => 0);
  let remaining = Math.max(0, cap);
  while (remaining > 0) {
    let progressed = false;
    for (let i = 0; i < counts.length && remaining > 0; i++) {
      if (alloc[i] < counts[i]) {
        alloc[i]++;
        remaining--;
        progressed = true;
      }
    }
    if (!progressed) break;
  }
  return alloc;
};

const layoutPromQLMetric = (
  options: Record<string, unknown>,
  built: { cell: PromQLMetricCell; sparkline: MetricSparkline | null }[],
  panelSchema: MetricPanelSchema,
  panelEl: HTMLElement | null | undefined,
): unknown[] => {
  options.dataset = { source: [[]] };
  options.tooltip = { show: false };
  options.angleAxis = { show: false };
  options.radiusAxis = { show: false };
  options.polar = {};
  options.xAxis = [];
  options.yAxis = [];
  if (built.length !== 1) {
    const cells = built.map(({ cell }) => cell);
    if (cells.length && panelEl) {
      layoutMetricGrid(
        cells,
        panelSchema.config?.sparkline,
        panelEl.offsetWidth,
        panelEl.offsetHeight,
      );
    }
    options.backgroundColor = panelSchema.config?.background?.value?.color ?? "";
    return cells;
  }
  const [{ cell, sparkline }] = built;
  const text = cell._metricText;
  options.backgroundColor = cell._metricBgColor;
  cell.renderItem = (params: MetricRenderParams) => ({
    type: "text",
    style: {
      text,
      fontSize: calculateMetricFontSize(text, params?.coordSys?.cx * 2, params?.coordSys?.cy * 2),
      fontWeight: 500,
      align: "center",
      verticalAlign: "middle",
      x: params?.coordSys?.cx,
      y: params?.coordSys?.cy,
      fill: cell._metricFillColor,
    },
  });
  if (panelEl) {
    const w = panelEl.offsetWidth;
    const h = panelEl.offsetHeight;
    const valueH = sparkline ? h * sparkline.valueBandFactor : h;
    cell._metricLayout = {
      left: 0,
      top: 0,
      width: w,
      height: valueH,
      cx: w / 2,
      cy: sparkline ? h * sparkline.valueCenterFactor : h / 2,
      fontSize: calculateMetricFontSize(text, w, valueH),
    };
  }
  if (!sparkline) return [cell];
  options.polar = { center: ["50%", sparkline.polarCenterY], radius: 0 };
  options.grid = sparkline.grid;
  options.xAxis = sparkline.xAxis;
  options.yAxis = sparkline.yAxis;
  return [cell, sparkline.series];
};

/** Snaps shifted results onto the step grid and their primaries' series; read config via `parentQueryIndex`. */
export const alignShiftedPromQLResults = (
  data: any[],
  metadata: any,
  resultMetaData?: any,
): {
  data: any[];
  parentQueryIndex: number[];
  nameSuffixes: string[];
  seriesRoles: SeriesRole[];
} => {
  const metas = metadata?.queries ?? [];
  const gapMsOf = (i: number) => Number(metas[i]?.timeRangeGap?.seconds) || 0;
  const seriesRoles: SeriesRole[] = data.map((_, i) =>
    metas[i]?.seriesRole === "forecast" ? "forecast" : gapMsOf(i) ? "shifted" : "primary",
  );
  const parentQueryIndex = data.map((_, i) => metas[i]?.panelQueryIndex ?? i);
  // A non-empty suffix is what marks an overlay to the series budget, so a forecast always has one.
  const nameSuffixes = data.map((_, i) =>
    seriesRoles[i] === "primary"
      ? ""
      : metas[i]?.timeRangeGap?.periodAsStr || (seriesRoles[i] === "forecast" ? "forecast" : ""),
  );

  const primaryAt = new Map<number, number>();
  data.forEach((_, i) => {
    if (seriesRoles[i] === "primary" && !primaryAt.has(parentQueryIndex[i])) {
      primaryAt.set(parentQueryIndex[i], i);
    }
  });

  const aligned = data.map((entry, i) => {
    const gapMs = gapMsOf(i);
    if (seriesRoles[i] === "primary" || !Array.isArray(entry?.result)) return entry;

    const p = primaryAt.get(parentQueryIndex[i]);
    const primarySeries: any[] = (p === undefined ? undefined : data[p]?.result) ?? [];
    // predict_linear drops __name__, so a forecast matches its primary on the other labels.
    const keyOf = (metric: Record<string, string> = {}) => {
      if (seriesRoles[i] !== "forecast") return labelSetKey(metric);
      const { __name__: _name, ...labels } = metric;
      return labelSetKey(labels);
    };
    const primaryByLabels = new Map(primarySeries.map((m: any) => [keyOf(m?.metric), m]));

    // Units: timeRangeGap ms, sample timestamps s, metadata times and step µs.
    const gapS = gapMs / 1000;
    const stepS =
      Number(resultMetaData?.[i]?.[0]?.step ?? resultMetaData?.[p ?? -1]?.[0]?.step) / 1e6;
    const anchorS =
      primarySeries.find((m: any) => m?.values?.length)?.values[0][0] ??
      Number(metas[i]?.startTime) / 1e6 + gapS;
    // A forecast's own times lie past the range end, so they are kept as they are.
    const snap = (ts: number) =>
      seriesRoles[i] === "forecast"
        ? ts
        : stepS > 0 && Number.isFinite(anchorS)
          ? anchorS + Math.round((ts + gapS - anchorS) / stepS) * stepS
          : ts + gapS;

    const result = entry.result
      .map((m: any) => {
        const primary = primaryByLabels.get(keyOf(m?.metric));
        // A forecast continues a drawn series; a past period may stand alone when the current one is empty.
        if ((primarySeries.length || seriesRoles[i] === "forecast") && !primary) return null;
        return {
          ...m,
          metric: primary?.metric ?? m.metric,
          ...(m.values && { values: m.values.map(([ts, v]: [number, string]) => [snap(ts), v]) }),
          ...(m.value && { value: [snap(m.value[0]), m.value[1]] }),
        };
      })
      .filter(Boolean);

    return { ...entry, result };
  });

  return { data: aligned, parentQueryIndex, nameSuffixes, seriesRoles };
};

/**
 * Converts PromQL data into a format suitable for rendering a chart.
 *
 * @param {any} panelSchema - the panel schema object
 * @param {any} searchQueryData - the search query data
 * @param {any} store - the store object
 * @return {Object} - the option object for rendering the chart
 */
export const convertPromQLData = async (
  panelSchema: any,
  searchQueryData: any,
  store: any,
  chartPanelRef: any,
  hoveredSeriesState: any,
  annotations: any,
  metadata: any = null,
  resultMetaData?: any,
  loading?: any,
) => {
  // Set gridlines visibility based on config.show_gridlines (default: true)
  const showGridlines =
    panelSchema?.config?.show_gridlines !== undefined ? panelSchema.config.show_gridlines : true;
  const gridLineStyle = getGridLineStyle(store.state.theme);

  await importMoment();

  // if no data than return it; with a time shift only a previous period may have data
  if (!Array.isArray(searchQueryData) || !searchQueryData.some(Boolean) || !panelSchema) {
    // console.timeEnd("convertPromQLData");
    return { options: null };
  }

  const alignment = alignShiftedPromQLResults(searchQueryData, metadata, resultMetaData);
  searchQueryData = alignment.data;
  const { parentQueryIndex, nameSuffixes, seriesRoles } = alignment;
  // Set by the Metrics Explorer, whose overlays are styled, keyed and hovered apart from a dashboard's time shift.
  const explorerOverlays = !!panelSchema?.config?.explorer_overlays;
  const stepSeconds = Number(resultMetaData?.[0]?.[0]?.step) / 1e6;
  // Overlay grids interleave with the primary's, so a hover between two samples reads the nearest within a step.
  const nearestSample = (data: any[] | undefined, index: number) => {
    const at = xAxisData[index]?.[0];
    if (!data || !(stepSeconds > 0) || at === undefined) return null;
    let best: any = null;
    let bestGap = Infinity;
    for (const direction of [-1, 1]) {
      for (let i = index + direction; i >= 0 && i < data.length; i += direction) {
        const gap = Math.abs(xAxisData[i][0] - at);
        if (gap > stepSeconds) break;
        if (data[i]?.[1] != null) {
          if (gap < bestGap) [best, bestGap] = [data[i][1], gap];
          break;
        }
      }
    }
    return best;
  };
  const nameOf = (names: Map<any, string>, metric: any, index: number) => {
    const name = names.get(metric) ?? "";
    return nameSuffixes[index] ? `${name} (${nameSuffixes[index]})` : name;
  };

  // ========== NEW MODULAR CHART SYSTEM ==========
  // Delegate to new modular converter for newly supported chart types
  if (PROMQL_MODULAR_CHART_TYPES.includes(panelSchema.type)) {
    try {
      const result = await convertPromQLChartData(searchQueryData, {
        panelSchema,
        store,
        chartPanelRef,
        hoveredSeriesState,
        annotations,
        metadata,
        parentQueryIndex,
        nameSuffixes,
        stepSeconds,
      });

      if (result.options) applySeriesOverrides(result.options, panelSchema, store.state.theme);
      if (result.options) applyChartStyleOptions(result.options, panelSchema);
      if (result.options) fitStackedAxisBounds(panelSchema.type, result.options);
      if (result.options) applyLineAreaThresholds(result.options, panelSchema);

      return result;
    } catch (error) {
      console.error(`Error converting ${panelSchema.type} chart:`, error);
      console.error("Error stack:", error);
      // Fall back to legacy system if new system fails
      console.warn(`Falling back to legacy converter for ${panelSchema.type}`);
    }
  }
  // ========== END NEW MODULAR CHART SYSTEM ==========

  // Initialize extras object
  let extras: any = {};

  // get the limit series from the config
  const maxSeries = store.state?.zoConfig?.max_dashboard_series ?? 100;

  // get the total series
  let totalSeries = 0;
  searchQueryData.forEach((queryData: any) => {
    if (queryData && queryData.result) {
      totalSeries += queryData.result.length || 0;
    }
  });

  // For multiple queries (multi y-axis equivalent), divide the limit equally; a shifted window is not one
  const numberOfQueries = searchQueryData.filter(
    (q: any, i: number) => !nameSuffixes[i] && q?.result?.length > 0,
  ).length;
  const limitPerQuery = numberOfQueries > 1 ? Math.floor(maxSeries / numberOfQueries) : maxSeries;

  // Limit number of series to limitPerQuery per query
  const primaryMetrics = (data: any[]) =>
    new Set(
      data.flatMap((q: any, i: number) =>
        (nameSuffixes[i] ? [] : (q?.result ?? [])).map((m: any) => m.metric),
      ),
    );
  const allPrimaryMetrics = primaryMetrics(searchQueryData);
  const limitedPrimaries = searchQueryData.map((queryData: any, i: number) =>
    nameSuffixes[i] || !queryData?.result
      ? queryData
      : { ...queryData, result: queryData.result.slice(0, limitPerQuery) },
  );
  const keptPrimaryMetrics = primaryMetrics(limitedPrimaries);
  // A shifted series shares its primary's metric object, so it goes when its primary does.
  const limitedSearchQueryData = limitedPrimaries.map((queryData: any, i: number) =>
    !nameSuffixes[i] || !queryData?.result
      ? queryData
      : {
          ...queryData,
          result: queryData.result
            .filter(
              (m: any) => !allPrimaryMetrics.has(m.metric) || keptPrimaryMetrics.has(m.metric),
            )
            .slice(0, limitPerQuery),
        },
  );

  // Add warning if total number of series exceeds limit
  // Check if series limiting info is available from data loader (PromQL streaming)
  const setSeriesLimit = (shown: number, total: number, cap: number) => {
    extras.seriesLimit = { shown, total, cap };
    extras.limitNumberOfSeriesWarningMessage = gt("dashboard.utils.seriesLimitWarningCounts", {
      shown: addCommasToNumber(shown),
      total: addCommasToNumber(total),
    });
  };
  if (metadata?.seriesLimiting) {
    const { uniqueSeriesSeen, metricsStored } = metadata.seriesLimiting;
    // Streaming re-delivers the same series in every chunk, so only distinct-series
    // count proves a drop; comparing arrivals warned whenever a panel had 2+ chunks.
    if ((uniqueSeriesSeen ?? metricsStored) > metricsStored) {
      setSeriesLimit(
        metricsStored,
        uniqueSeriesSeen ?? metricsStored,
        metadata.seriesLimiting.maxSeries ?? maxSeries,
      );
    }
  } else if (totalSeries > (store.state?.zoConfig?.max_dashboard_series ?? 100)) {
    // Fallback: Series limiting happens here (for non-streaming queries)
    const keptSeries = limitedSearchQueryData.reduce(
      (total: number, queryData: any) => total + (queryData?.result?.length ?? 0),
      0,
    );
    setSeriesLimit(keptSeries, totalSeries, maxSeries);
  }

  // flag to check if the data is time seriesc
  let isTimeSeriesFlag = true;

  const legendPosition = getLegendPosition(panelSchema?.config?.legends_position);

  // get the x axis key which will be timestamp
  let xAxisData: any = new Set();

  // add all series timestamp
  limitedSearchQueryData.forEach((queryData: any) => {
    if (queryData && queryData.result) {
      queryData.result.forEach((result: any) => {
        if (result.values) {
          result.values.forEach((value: any) => xAxisData.add(value[0]));
        } else if (result.value) {
          xAxisData.add(result.value[0]);
        }
      });
    }
  });

  // sort the timestamp and make an array
  xAxisData = Array.from(xAxisData).sort();

  // Fill missing timestamps from queryStart to queryEnd using PromQL step.
  // Only on final render (loading=false) — during streaming, overlay handles gaps.
  // This ensures cancelled queries show the full time range with nulls.
  if (
    !loading &&
    xAxisData.length >= 2 &&
    metadata?.queries?.[0]?.startTime &&
    metadata?.queries?.[0]?.endTime
  ) {
    const metaStep = resultMetaData?.[0]?.[0]?.step;
    const stepSeconds = metaStep
      ? metaStep / 1_000_000
      : (xAxisData[1] as number) - (xAxisData[0] as number);

    if (stepSeconds > 0) {
      const queryStartSec = parseInt(metadata.queries[0].startTime) / 1_000_000;
      const queryEndSec = parseInt(metadata.queries[0].endTime) / 1_000_000;

      // Anchor to actual data grid — query range has fractional seconds
      // but PromQL data uses integer timestamps. Snap to the data's grid.
      const anchor = xAxisData[0] as number;
      const gridStart = anchor - Math.ceil((anchor - queryStartSec) / stepSeconds) * stepSeconds;
      const gridEnd = anchor + Math.ceil((queryEndSec - anchor) / stepSeconds) * stepSeconds;

      const existingTimestamps = new Set(xAxisData);
      for (let t = gridStart; t <= gridEnd; t += stepSeconds) {
        if (!existingTimestamps.has(t)) {
          xAxisData.push(t);
        }
      }
      xAxisData.sort((a: number, b: number) => a - b);
    }
  }

  // convert timestamp to specified timezone time
  xAxisData.forEach((value: number, index: number) => {
    // we need both milliseconds and date (object or string)
    xAxisData[index] = [
      value,
      store.state.timezone != "UTC"
        ? toZonedTime(value * 1000, store.state.timezone)
        : new Date(value * 1000).toISOString().slice(0, -1),
    ];
  });

  const legendConfig: any = {
    show: panelSchema.config?.show_legends,
    type: panelSchema.config?.legends_type === "plain" ? "plain" : "scroll",
    orient: legendPosition,
    padding: [10, 20, 10, 10],
    tooltip: {
      show: true,
      padding: 10,
      textStyle: {
        fontSize: 12,
      },
      formatter: (params: any) => {
        hoveredSeriesState?.value?.setHoveredSeriesName(params?.name);
        return escapeHtml(params?.name);
      },
    },
    textStyle: {
      width: 150,
      overflow: "truncate",
      rich: {
        a: {
          fontWeight: "bold",
        },
        b: {
          fontStyle: "normal",
        },
      },
    },
    formatter: (name: any) => {
      return name == hoveredSeriesState?.value?.hoveredSeriesName
        ? "{a|" + name + "}"
        : "{b|" + name + "}";
    },
  };

  // Additional logic to adjust the legend position
  if (legendPosition === "vertical") {
    legendConfig.left = null; // Remove left positioning
    legendConfig.right = 0; // Apply right positioning
    legendConfig.top = "center"; // Apply bottom positioning
  } else {
    legendConfig.left = "0"; // Apply left positioning
    legendConfig.top = "bottom"; // Apply bottom positioning
  }

  const { markLines, markAreas } = getAnnotationsData(annotations, store.state.timezone);

  const seriesOverrides = createSeriesOverrideLookup(panelSchema?.config);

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

  const [min, max] = getMetricMinMaxValue(limitedSearchQueryData);

  const getFinalAxisValue = (
    configValue: number | null | undefined,
    dataValue: number,
    isMin: boolean,
  ) => {
    if (configValue === null || configValue === undefined) {
      return undefined;
    }
    return isMin ? Math.min(configValue, dataValue) : Math.max(configValue, dataValue);
  };

  // For PromQL, xAxis type is always "time" (time-series data)
  // Skip rotation and truncation for time-based x-axis
  // PromQL always uses time-series data, so no rotation/truncation calculations needed
  const additionalBottomSpace = 0;
  // nameGap is the distance from the axis line to the middle-anchored axis name.
  // The time tick labels occupy ~22px below the axis line (margin + fontSize), so a
  // gap of 25 placed the bold axis name on top of the labels (and, with a bottom
  // legend, on top of the legend). 35 lets the name sit clearly below the labels.
  const dynamicXAxisNameGap = 35;
  const hasXAxisName = !!panelSchema.queries?.[0]?.fields?.x?.[0]?.label;

  const options: any = {
    backgroundColor: "transparent",
    legend: legendConfig,
    grid: {
      containLabel: panelSchema.config?.axis_width == null ? true : false,
      //based on config width set grid
      left: panelSchema.config?.axis_width ?? 5,
      right: 20,
      top: 16,
      bottom: (() => {
        // Reserve space below the plot for: tick labels, the axis name (when present)
        // and — for a horizontal bottom legend — the legend row. Without the axis name
        // the original tight values are kept; with it we add ~25px so "Time" clears
        // both the labels above and the legend below it.
        const nameReserve = hasXAxisName ? 25 : 0;
        const baseBottom =
          legendConfig.orient === "horizontal" && panelSchema.config?.show_legends
            ? panelSchema.config?.axis_width == null
              ? 30
              : 50
            : panelSchema.config?.axis_width == null
              ? 5
              : 25;
        return baseBottom + additionalBottomSpace + nameReserve;
      })(),
    },
    tooltip: {
      show: true,
      trigger: "axis",
      appendToBody: true,
      className: "o2-echarts-tooltip",
      textStyle: {
        color: chartColor("--color-tooltip-text"),
        fontSize: 12,
      },
      enterable: true,
      backgroundColor: chartColor("--color-tooltip-bg"),
      borderColor: chartColor("--color-tooltip-border"),
      borderWidth: 1,
      padding: [8, 12],
      extraCssText:
        // eslint-disable-next-line local/no-hardcoded-px -- ECharts serialises this into its own container — no CSS cascade resolves rem
        "max-height: 200px; overflow: auto; max-width: 500px; user-select: text; scrollbar-width: thin; scrollbar-color: rgba(128,128,128,0.5) transparent; border-radius: 8px !important; box-shadow: 0 4px 16px rgba(0,0,0,0.12) !important;",
      formatter: function (name: any) {
        // show tooltip for hovered panel only for other we only need axis so just return empty string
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
        const rowPoints: any[] = [];
        name.forEach((it: any) => {
          if (explorerOverlays && it.data[1] == null) {
            const near = nearestSample(options.series?.[it.seriesIndex]?.data, it.dataIndex);
            if (near != null) it = { ...it, data: [it.data[0], near] };
          }
          rowPoints.push(it);
          // if data is not null than show in tooltip
          if (it.data[1] != null) {
            // check if the series is the current series being hovered
            // if have than bold it
            // A forecast point is the fit, which can differ from the sample drawn at the same time.
            const fitted =
              options.series?.[it.seriesIndex]?._seriesRole === "forecast"
                ? ` (${gt("dashboard.utils.fitted")})`
                : "";
            const row = `${it.marker} ${escapeHtml(seriesOverrides.displayName(it.seriesName))} : ${escapeHtml(
              seriesOverrides.formatValue(it.data[1], it.seriesName),
            )}${escapeHtml(fitted)}`;
            hoverText.push(
              it?.seriesName == hoveredSeriesState?.value?.hoveredSeriesName
                ? `<strong>${row} </strong>`
                : row,
            );
          }
        });

        // Overlays add x values where no series has a sample; a timestamp alone says nothing.
        if (explorerOverlays && !hoverText.length) return "";

        // A query fanning out to dozens of series makes an unreadable wall of
        // rows; the list is already sorted by value with the hovered series
        // hoisted first, so the cap keeps what the reader came for.
        const shown = hoverText.slice(0, TOOLTIP_MAX_SERIES);
        if (hoverText.length > shown.length) {
          shown.push(`+${hoverText.length - shown.length} more`);
        }

        const totals = stackTotalRows(
          panelSchema.type,
          rowPoints,
          options.series,
          seriesOverrides,
          (it: any) => it.data?.[1],
        );
        return `${formatBucketTime(FULL_TIME_FORMAT, date, panelSchema?.config)} <br/> ${[...totals, ...shown].join("<br/>")}`;
      },
      axisPointer: {
        show: true,
        type: "cross",
        label: {
          fontSize: 12,
          precision: panelSchema.config?.decimals,
          show: true,
          backgroundColor: chartColor("--color-chart-crosshair-bg"),
          formatter: function (name: any) {
            if (name.axisDimension == "y")
              return formatUnitValue(
                getUnitValue(
                  name.value,
                  panelSchema.config?.unit,
                  panelSchema.config?.unit_custom,
                  panelSchema.config?.decimals,
                ),
              );
            return formatBucketTime(FULL_TIME_FORMAT, name.value, panelSchema?.config);
          },
        },
      },
    },
    xAxis: {
      type: "time",
      name: panelSchema.queries[0]?.fields?.x?.[0]?.label || "",
      nameLocation: "middle",
      nameGap: dynamicXAxisNameGap,
      nameTextStyle: {
        color: chartAxisTextColor(),
        fontWeight: "bold",
        fontSize: 14,
      },
      axisLine: {
        show: searchQueryData?.every((it: any) => it && it.result && it.result.length == 0)
          ? true
          : (panelSchema.config?.axis_border_show ?? true),
        lineStyle: { color: chartAxisLine() },
      },
      splitLine: {
        show: false,
        lineStyle: gridLineStyle,
      },
      axisLabel: {
        color: chartAxisTextColor(),
        fontSize: 12,
        // hide axis label if overlaps
        hideOverlap: true,
        // For time-based x-axis (type: "time"), rotation and truncation are not applicable
        rotate: 0,
        overflow: "none",
        width: undefined,
        margin: 10,
      },
    },
    yAxis: {
      type: "value",
      min: getFinalAxisValue(panelSchema.config.y_axis_min, min, true),
      max: getFinalAxisValue(panelSchema.config.y_axis_max, max, false),
      axisLabel: {
        color: chartAxisTextColor(),
        fontSize: 12,
        // hide colliding tick labels instead of drawing them on top of each
        // other (short panels fit fewer labels than ECharts offers)
        hideOverlap: true,
        formatter: function (name: any) {
          return formatAxisTickValue(
            name,
            panelSchema.config?.unit,
            panelSchema.config?.unit_custom,
            panelSchema.config?.decimals,
          );
        },
      },
      axisLine: {
        show: searchQueryData?.every((it: any) => it && it.result && it.result.length == 0)
          ? true
          : (panelSchema.config?.axis_border_show ?? false),
      },
      splitLine: {
        show: showGridlines,
        lineStyle: gridLineStyle,
      },
    },
    toolbox: {
      orient: "vertical",
      show: !["pie", "donut", "metric", "gauge"].includes(panelSchema.type),
      showTitle: false,
      tooltip: {
        show: false,
      },
      itemSize: 0,
      itemGap: 0,
      // it is used to hide toolbox buttons
      bottom: "100%",
      feature: {
        dataZoom: {
          brushStyle: dataZoomBrushStyle(),
          filterMode: "none",
          yAxisIndex: "none",
        },
      },
    },
    series: [],
  };
  // Pin x-axis range during streaming to prevent chart shifting as
  // chunks arrive. On final render the data is complete so ECharts
  // can auto-range with its natural padding (avoids bar clipping at
  // the y-axis edge where gap-filled data can extend beyond the query
  // start).
  const pinXAxis = loading || panelSchema?.config?.pin_x_axis_to_range === true;
  if (pinXAxis && metadata?.queries?.[0]?.startTime && metadata?.queries?.[0]?.endTime) {
    const queryStartMs = metadata.queries[0].startTime / 1000; // µs to ms
    const queryEndMs = metadata.queries[0].endTime / 1000;

    // Add half-step padding so edge bars aren't clipped during streaming.
    // ECharts centers bars on their timestamp, so without padding the
    // leftmost bar's left half extends beyond the plot boundary.
    const metaStep = resultMetaData?.[0]?.[0]?.step; // µs
    const halfStepMs = metaStep ? metaStep / 2000 : 0; // half step in ms

    options.xAxis.min =
      store.state.timezone !== "UTC"
        ? toZonedTime(queryStartMs - halfStepMs, store.state.timezone)
        : new Date(queryStartMs - halfStepMs).toISOString().slice(0, -1);
    options.xAxis.max =
      store.state.timezone !== "UTC"
        ? toZonedTime(queryEndMs + halfStepMs, store.state.timezone)
        : new Date(queryEndMs + halfStepMs).toISOString().slice(0, -1);
  }

  // to pass grid index in gauge chart
  let gaugeIndex = 0;

  // for gauge chart we need total no. of gauge to calculate grid positions
  let totalLength = 0;
  // for gauge chart, it contains grid array, single chart height and width, no. of charts per row and no. of columns
  let gridDataForGauge: any = {};
  // Dial range shared by every query in auto range mode; null when none uses it.
  let gaugeRange: { min: number; max: number } | null = null;
  // Each series is reduced once here, for the auto range, the colour domain and its dial.
  const gaugeValues = new Map<PromQLGaugeSeries, number | null>();
  const gaugeMappingCache =
    panelSchema.type === "gauge" ? buildValueMappingCache(panelSchema.config?.mappings) : null;

  // Ensure gridlines visibility is set for all xAxis and yAxis (handles both array and object cases)
  if (options.xAxis) {
    (Array.isArray(options.xAxis) ? options.xAxis : [options.xAxis]).forEach(
      (axis: { splitLine: { show: boolean; lineStyle: unknown } }) => {
        // Gridlines are horizontal only: the time axis draws none.
        axis.splitLine.show = false;
        axis.splitLine.lineStyle = gridLineStyle;
      },
    );
  }
  if (options.yAxis) {
    (Array.isArray(options.yAxis) ? options.yAxis : [options.yAxis]).forEach(
      (axis: { splitLine: { show: boolean; lineStyle: unknown } }) => {
        // if (!axis.splitLine) axis.splitLine = {};
        axis.splitLine.show = showGridlines;
        axis.splitLine.lineStyle = gridLineStyle;
      },
    );
  }

  if (panelSchema.type === "gauge") {
    // calculate total length of all metrics
    limitedSearchQueryData.forEach((metric: any) => {
      // A query that failed or has not answered yet leaves an undefined slot.
      if (Array.isArray(metric?.result)) {
        totalLength += metric.result.length;
      }
    });

    // create grid array based on chart panel width, height and total no. of gauge
    gridDataForGauge = calculateGridPositions(
      chartPanelRef.value.offsetWidth,
      chartPanelRef.value.offsetHeight,
      totalLength,
    );

    //assign grid array to gauge chart options
    options.grid = gridDataForGauge.gridArray;

    for (const it of limitedSearchQueryData) {
      for (const metric of it?.result ?? []) {
        gaugeValues.set(metric, promqlGaugeValue(metric, panelSchema.config?.aggregation));
      }
    }
    if (
      panelSchema.queries?.some((query: { config?: GaugeQueryConfig }) =>
        isGaugeAutoRange(query?.config),
      )
    ) {
      gaugeRange = gaugeAutoRange(
        [...gaugeValues.values()],
        [...gaugeValues.keys()].flatMap((metric) =>
          (metric?.values ?? []).map((point) => point[1]),
        ),
      );
    }
  }

  const seriesPropsBasedOnChartType = getPropsByChartTypeForSeries(
    panelSchema.type,
    panelSchema.config,
  );

  // if color type is shades, continuous then required to calculate min and max for chart.
  let chartMin: any = Infinity;
  let chartMax: any = -Infinity;

  if (!Object.values(ColorModeWithoutMinMax).includes(panelSchema.config?.color?.mode)) {
    [chartMin, chartMax] =
      panelSchema.type === "gauge"
        ? gaugeColorDomain([...gaugeValues.values()])
        : getMetricMinMaxValue(limitedSearchQueryData);
  }

  // Series names come from the label vocabulary itself, so a chart neither waits
  // on nor fires a request. The org's semantic groups only REFINE the result and
  // only if some other view has already loaded them — the endpoint they come
  // from is enterprise-only, and a chart must render the same on OSS.
  //
  // Consequence worth knowing: on enterprise the refinement is therefore
  // order-dependent. A dashboard opened before anything has fetched the groups
  // names purely from the static vocabulary; opened after, a group can veto or
  // promote a label and shift the names. Both are readable; they are not always
  // identical within one session.
  const seriesNames = buildPromqlSeriesNames(
    (limitedSearchQueryData ?? []).map((it: any, index: number) => ({
      metrics: (it?.result ?? []).map((m: any) => m?.metric).filter(Boolean),
      template: panelSchema.queries?.[parentQueryIndex[index]]?.config?.promql_legend,
      fallback: legendFallbackOf(panelSchema.queries, parentQueryIndex[index]),
      expr: legendExprOf(panelSchema.queries, metadata, parentQueryIndex[index]),
    })),
    getCachedSemanticGroups(store?.state?.selectedOrganization?.identifier ?? "") ?? [],
  );

  const primaryByMetric = new Map<any, any>();
  const shiftedTwins: [any, any][] = [];
  // Metric cells past the cap are counted for the notice but never built.
  let metricCellsSeen = 0;
  const metricCounts =
    panelSchema.type === "metric"
      ? limitedSearchQueryData.map((it: any) =>
          it?.resultType === "vector" || it?.resultType === "matrix"
            ? (it?.result?.length ?? 0)
            : 0,
        )
      : [];
  const hasMetricSparkData =
    panelSchema.type === "metric" &&
    !!panelSchema.config?.sparkline?.enabled &&
    panelSchema.config?.sparkline?.layout !== "background" &&
    limitedSearchQueryData.some(
      (it: any) =>
        it?.resultType === "matrix" &&
        (it?.result ?? []).some((m: PromQLMetricResult) => (m?.values?.length ?? 0) >= 2),
    );
  const metricCellCap =
    panelSchema.type === "metric" && chartPanelRef?.value
      ? metricCellsThatFit(
          chartPanelRef.value.offsetWidth,
          chartPanelRef.value.offsetHeight,
          METRIC_MAX_CELLS,
          hasMetricSparkData,
        )
      : METRIC_MAX_CELLS;
  const metricCellAllocs =
    panelSchema.type === "metric" ? allocateMetricCells(metricCounts, metricCellCap) : [];
  const metricColors: MetricCellColors =
    panelSchema.type === "metric"
      ? {
          accent: chartColor("--color-accent"),
          text: chartColor("--color-chart-metric-text"),
          contrastThreshold: chartNumber("--chart-metric-contrast-threshold", 0.5),
        }
      : { accent: "", text: "", contrastThreshold: 0.5 };

  options.series = limitedSearchQueryData.map((it: any, index: number) => {
    // A stream that has not delivered yet is an undefined slot; the gauge fall-through would make it an undefined series.
    if (!it) return [];
    switch (panelSchema.type) {
      case "bar":
      case "line":
      case "area":
      case "scatter":
      case "area-stacked": {
        switch (it?.resultType) {
          case "matrix": {
            const seriesObj = it?.result?.map((metric: any) => {
              // Now, we are using xaxisData which will be sorted by the timestamp
              // const values = metric.values.sort(
              //   (a: any, b: any) => a[0] - b[0]
              // );

              // object, which will have timestamp as key and value as value
              const seriesDataObj: any = {};
              metric.values.forEach((value: any) => {
                seriesDataObj[value[0]] = value[1];
              });

              const seriesName = nameOf(seriesNames, metric.metric, index);
              // Both periods of one series must share a colour to read as the same series.
              const colorName = nameSuffixes[index]
                ? (seriesNames.get(metric.metric) ?? "")
                : seriesName;

              const resolvedSeriesColor = (() => {
                try {
                  return getSeriesColor(
                    panelSchema?.config?.color,
                    colorName,
                    metric.values.map((value: any) => value[1]),
                    chartMin,
                    chartMax,
                    store.state.theme,
                    panelSchema?.config?.color?.colorBySeries,
                    panelSchema?.config,
                  );
                } catch (error) {
                  console.warn("Failed to get series color:", error);
                  return undefined; // fallback to default color
                }
              })();

              const seriesObject = {
                name: seriesName,
                // Position among the rendered queries; exemplar markers take the colour of their query's first series.
                // A shifted series is never a query's first series.
                ...(nameSuffixes[index] ? {} : { _queryIndex: index }),
                // The executed result it came from, shifted ones included: its time range and expression.
                _resultIndex: index,
                _panelQueryIndex: parentQueryIndex[index],
                _seriesRole: seriesRoles[index],
                // The point menu scopes a click to the series by its labels.
                _labels: metric.metric,
                // A right-click on a forecast needs the clicked point's time, which `data` holds only formatted.
                ...(seriesRoles[index] === "forecast"
                  ? { _timestamps: xAxisData.map((value: any) => value[0]) }
                  : {}),
                label: {
                  show: panelSchema.config?.label_option?.position != null,
                  position: panelSchema.config?.label_option?.position || "None",
                  rotate: panelSchema.config?.label_option?.rotate || 0,
                },
                smooth:
                  panelSchema.config?.line_interpolation === "smooth" ||
                  panelSchema.config?.line_interpolation == null,
                step: ["step-start", "step-end", "step-middle"].includes(
                  panelSchema.config?.line_interpolation,
                )
                  ? // TODO: replace this with type integrations
                    panelSchema.config.line_interpolation.replace("step-", "")
                  : false,
                showSymbol: panelSchema.config?.show_symbol ?? false,
                itemStyle: {
                  color: resolvedSeriesColor,
                  // Bars and points have no line to dash, so a twin is faded instead.
                  ...getSeriesItemOpacity(
                    panelSchema.type,
                    panelSchema.config,
                    !!nameSuffixes[index],
                  ),
                },
                // if utc then simply return the values by removing z from string
                // else convert time from utc to zoned
                // used slice to remove Z from isostring to pass as a utc
                data: xAxisData.map((value: any) => [
                  // value will be an array [milliseconds, date object or date string]
                  value[1],
                  seriesDataObj[value[0]] ?? null,
                ]),
                ...seriesPropsBasedOnChartType,
                // A past period stacks on its own, or it would add to the current totals.
                ...(nameSuffixes[index] && seriesPropsBasedOnChartType?.stack
                  ? { stack: `${seriesPropsBasedOnChartType.stack} (${nameSuffixes[index]})` }
                  : {}),
                // Twins share their primary's colour, so the line style is what tells them apart.
                ...(nameSuffixes[index]
                  ? {
                      lineStyle: getShiftedLineStyle(
                        seriesPropsBasedOnChartType?.lineStyle,
                        explorerOverlays && seriesRoles[index] !== "forecast" ? "dotted" : "dashed",
                      ),
                    }
                  : {}),
                ...getAreaStyleOverride(
                  panelSchema.type,
                  seriesPropsBasedOnChartType?.areaStyle,
                  resolvedSeriesColor,
                  colorName,
                  store.state.theme,
                  panelSchema?.config,
                ),
                // markLine if exist
                markLine: buildSeriesMarkLine(panelSchema),
                connectNulls: panelSchema.config?.connect_nulls ?? false,
              };
              if (nameSuffixes[index]) shiftedTwins.push([seriesObject, metric.metric]);
              else primaryByMetric.set(metric.metric, seriesObject);
              return seriesObject;
            });

            return seriesObj;
          }
          case "vector": {
            const seriesObj = it?.result?.map((metric: any) => {
              const values = [metric.value];

              const seriesName = nameOf(seriesNames, metric.metric, index);

              const resolvedVectorColor = (() => {
                try {
                  return getSeriesColor(
                    panelSchema?.config?.color,
                    seriesName,
                    values.map((value: any) => value[1]),
                    chartMin,
                    chartMax,
                    store.state.theme,
                    panelSchema?.config?.color?.colorBySeries,
                    panelSchema?.config,
                  );
                } catch (error) {
                  console.warn("Failed to get series color:", error);
                  return undefined;
                }
              })();

              return {
                name: seriesName,
                _panelQueryIndex: parentQueryIndex[index],
                _seriesRole: seriesRoles[index],
                _labels: metric.metric,
                label: {
                  show: panelSchema.config?.label_option?.position != null,
                  position: panelSchema.config?.label_option?.position || "None",
                  rotate: panelSchema.config?.label_option?.rotate || 0,
                },
                smooth:
                  panelSchema.config?.line_interpolation === "smooth" ||
                  panelSchema.config?.line_interpolation == null,
                step: ["step-start", "step-end", "step-middle"].includes(
                  panelSchema.config?.line_interpolation,
                )
                  ? panelSchema.config.line_interpolation.replace("step-", "")
                  : false,
                showSymbol: panelSchema.config?.show_symbol ?? false,
                itemStyle: {
                  color: resolvedVectorColor,
                  ...getSeriesItemOpacity(panelSchema.type, panelSchema.config, false),
                },
                data: values.map((value: any) => [
                  store.state.timezone != "UTC"
                    ? toZonedTime(value[0] * 1000, store.state.timezone)
                    : new Date(value[0] * 1000).toISOString().slice(0, -1),
                  value[1],
                ]),
                ...seriesPropsBasedOnChartType,
                ...getAreaStyleOverride(
                  panelSchema.type,
                  seriesPropsBasedOnChartType?.areaStyle,
                  resolvedVectorColor,
                  seriesName,
                  store.state.theme,
                  panelSchema?.config,
                ),
                markLine: buildSeriesMarkLine(panelSchema),
                connectNulls: panelSchema.config?.connect_nulls ?? false,
              };
            });
            return seriesObj;
          }
        }
      }
      // falls through — unknown resultType has no series to build
      case "gauge": {
        // we doesnt required to hover timeseries for gauge chart
        isTimeSeriesFlag = false;
        const queryConfig = panelSchema?.queries[parentQueryIndex[index]]?.config;
        // Rows left over from a SQL query hold no `result`; a missing series would break the font pass.
        const series = (Array.isArray(it?.result) ? it.result : []).map((metric: any) => {
          const gaugeValue = gaugeValues.has(metric)
            ? (gaugeValues.get(metric) ?? null)
            : promqlGaugeValue(metric, panelSchema.config?.aggregation);
          gaugeIndex++;

          const seriesName = nameOf(seriesNames, metric.metric, index);
          const unit = seriesOverrides.unitArgs(seriesName);
          const mapping = lookupDisplayedValueMapping(gaugeValue, gaugeMappingCache, unit.decimals);

          const gauge: any = {
            ...getPropsByChartTypeForSeries(panelSchema.type),
            ...((isGaugeAutoRange(queryConfig) && gaugeRange) ||
              gaugeDialRange(queryConfig?.min, queryConfig?.max, unit.unit)),
            ...gaugeEndLabels(panelSchema.config?.show_gauge_end_labels, unit),
            _mappedColor: mapping?.color || undefined,
            //which grid will be used
            gridIndex: gaugeIndex - 1,
            center: [
              `${parseFloat(options.grid[gaugeIndex - 1].left) + parseFloat(options.grid[gaugeIndex - 1].width) / 2}%`,
              `${parseFloat(options.grid[gaugeIndex - 1].top) + parseFloat(options.grid[gaugeIndex - 1].height) / 2}%`,
            ],
            data: [
              {
                name: seriesName,
                // A series without points has no value, which ECharts draws as an empty dial.
                value: gaugeValue,
                detail: {
                  formatter: (value: unknown) => gaugeValueText(value, mapping, unit),
                  ...(mapping?.textColor ? { color: mapping.textColor } : {}),
                },
                itemStyle: {
                  color: (() => {
                    const defaultColor = null;
                    if (mapping?.color) return mapping.color;
                    const overrideColor = seriesOverrides.get(seriesName)?.color;
                    if (overrideColor) return overrideColor;
                    if (gaugeValue === null) return defaultColor;
                    return (
                      getSeriesColor(
                        panelSchema?.config?.color,
                        seriesName,
                        [gaugeValue],
                        chartMin,
                        chartMax,
                        store.state.theme,
                        panelSchema?.config?.color?.colorBySeries,
                        panelSchema?.config,
                      ) ?? defaultColor
                    );
                  })(),
                },
              },
            ],
            detail: {
              // A counting label keeps animating after a same-value re-render snaps the dial, so a throttled tab freezes it on a stale number.
              valueAnimation: false,
              offsetCenter: [0, 0],
            },
            ...gaugeOverrideTooltip(seriesOverrides, seriesName),
          };
          sizeGaugeDial(
            gauge,
            Math.min(gridDataForGauge.gridWidth, gridDataForGauge.gridHeight),
            gridDataForGauge.gridWidth,
          );
          const thresholds = getSeriesThresholds(panelSchema?.config, seriesName);
          if (thresholds)
            applyGaugeThresholds(gauge, thresholds, echartsPaletteColor(gaugeIndex - 1));
          return gauge;
        });

        options.dataset = { source: [[]] };
        options.tooltip = {
          show: true,
          trigger: "item",
          textStyle: {
            color: chartColor("--color-tooltip-text"),
            fontSize: 12,
          },
          valueFormatter: (value: any) => {
            return formatUnitValue(
              getUnitValue(
                value,
                panelSchema.config?.unit,
                panelSchema.config?.unit_custom,
                panelSchema.config?.decimals,
              ),
            );
          },
          enterable: true,
          backgroundColor: chartColor("--color-tooltip-bg"),
          borderColor: chartColor("--color-tooltip-border"),
          borderWidth: 1,
          padding: [8, 12],
          extraCssText:
            // eslint-disable-next-line local/no-hardcoded-px -- ECharts serialises this into its own container — no CSS cascade resolves rem
            "max-height: 200px; overflow: auto; max-width: 500px; user-select: text; scrollbar-width: thin; scrollbar-color: rgba(128,128,128,0.5) transparent; border-radius: 8px !important; box-shadow: 0 4px 16px rgba(0,0,0,0.12) !important;",
        };

        // Set coordinate system options
        options.xAxis = [{ type: "value", show: false }];
        options.yAxis = [{ type: "value", show: false }];
        options.angleAxis = {
          show: false,
        };
        options.radiusAxis = {
          show: false,
        };
        options.polar = {};
        return series;
      }
      case "metric": {
        isTimeSeriesFlag = false;
        // An instant query returns a "vector" (one `value` per series), a range query a "matrix".
        if (it?.resultType !== "vector" && it?.resultType !== "matrix") return [];
        const room = metricCellAllocs[index] ?? 0;
        metricCellsSeen += it?.result?.length ?? 0;
        return (it?.result ?? []).slice(0, room).map((metric: PromQLMetricResult) => {
          const built = buildPromQLMetricCell(
            metric,
            nameOf(seriesNames, metric.metric, index),
            panelSchema,
            seriesOverrides,
            metricColors,
            legendExprOf(panelSchema.queries, metadata, parentQueryIndex[index]),
          );
          if (!nameSuffixes[index]) built.cell._queryIndex = index;
          built.cell._panelQueryIndex = parentQueryIndex[index];
          return built;
        });
      }
      default: {
        return [];
      }
    }
  });

  const convertedTimeStampToDataFormat = new Date(
    annotations?.value?.[0]?.start_time / 1000,
  ).toString();

  // mark line and mark area will be added only for time series chart
  // with specific chart type
  if (
    ["area", "area-stacked", "bar", "h-bar", "line", "scatter", "stacked", "h-stacked"].includes(
      panelSchema.type,
    ) &&
    isTimeSeriesFlag &&
    !isTrellisActive(panelSchema)
  ) {
    options.series.push({
      type: "line",
      data: [[convertedTimeStampToDataFormat, null]],
      markLine: {
        itemStyle: {
          color: "rgba(108, 122, 125, 1)",
        },
        silent: false,
        animation: false,
        data: markLines,
      },
      markArea: getSeriesMarkArea(),
      zlevel: 2,
    });
  }

  if (panelSchema.type === "metric") {
    const built = options.series.flat();
    // With no series at all, a configured no-value text or null mapping still needs a cell to show on.
    if (built.length === 0 && showsMissingValue(panelSchema.config)) {
      built.push(buildPromQLMetricCell({}, "", panelSchema, seriesOverrides, metricColors));
    }
    if (totalSeries > metricCellCap || metricCellsSeen > metricCellCap) {
      setSeriesLimit(
        built.length,
        extras.seriesLimit?.total ?? Math.max(totalSeries, metricCellsSeen),
        metricCellCap,
      );
    }
    options.series = layoutPromQLMetric(options, built, panelSchema, chartPanelRef?.value);
  }

  options.series = options.series.flat();
  if (panelSchema.type === "gauge") {
    alignGaugeValueFonts(
      options.series,
      Math.min(gridDataForGauge.gridWidth, gridDataForGauge.gridHeight),
    );
  }

  // Apply series color mappings via reusable helper
  applySeriesColorMappings(
    options.series,
    panelSchema?.config?.color?.colorBySeries,
    store.state.theme,
  );
  // Mapped and value-based colours are final only now, and a mapping would otherwise recolour a twin.
  const colorBySeries = panelSchema?.config?.color?.colorBySeries;
  const mappedNames = new Set(
    (Array.isArray(colorBySeries) ? colorBySeries : [])
      .filter((mapping: any) => mapping?.value && mapping?.color)
      .map((mapping: any) => String(mapping.value)),
  );
  // ECharts gives each name the next theme colour, so a twin would take the next series' colour; pin the primaries' own.
  if (explorerOverlays && panelSchema?.config?.color?.mode === "palette-classic") {
    const palette: string[] = echartsTokens.color.theme;
    [...primaryByMetric.entries()].forEach(([metric, primary], position) => {
      if (primary.itemStyle.color) return;
      primary.itemStyle.color = palette[position % palette.length];
      Object.assign(
        primary,
        getAreaStyleOverride(
          panelSchema.type,
          seriesPropsBasedOnChartType?.areaStyle,
          primary.itemStyle.color,
          seriesNames.get(metric) ?? "",
          store.state.theme,
          panelSchema?.config,
        ),
      );
    });
  }
  for (const [twin, metric] of shiftedTwins) {
    if (twin._seriesRole === "forecast") {
      const drawn: any[] = primaryByMetric.get(metric)?.data ?? [];
      const last = drawn.findLastIndex((point: any) => point[1] != null);
      // The series' own value at the range end; a forecast alert's direction is judged against it.
      twin._rangeEndValue = last >= 0 ? Number(drawn[last][1]) : undefined;
      twin._fitStartIndex = twin.data.findIndex((point: any) => point[1] != null);
      closeForecastSeam(twin, last);
    }
    // A mapping on the twin's own name is the user's choice and outranks the primary's colour.
    if (!mappedNames.has(twin.name)) {
      const color = primaryByMetric.get(metric)?.itemStyle?.color;
      if (color) twin.itemStyle.color = color;
    }
    // The fill was built from the colour before this override, so the line and fill would disagree.
    Object.assign(
      twin,
      getAreaStyleOverride(
        panelSchema.type,
        seriesPropsBasedOnChartType?.areaStyle,
        twin.itemStyle.color,
        seriesNames.get(metric) ?? "",
        store.state.theme,
        panelSchema?.config,
      ),
    );
  }

  // A twin is drawn in its primary's colour and named in the Explorer's key, so its legend entry would repeat the primary's.
  if (explorerOverlays && shiftedTwins.length) {
    // A past period drawn without a current series has no entry to follow, so it keeps its own.
    const followers = shiftedTwins.filter(([, metric]) => primaryByMetric.has(metric));
    for (const [twin, metric] of followers) twin._legendFollows = primaryByMetric.get(metric).name;
    const twins = new Set(followers.map(([twin]) => twin));
    legendConfig.data = options.series
      .filter((series: any) => series?.name && !twins.has(series))
      .map((series: any) => series.name);
  }

  //from this maxValue want to set the width of the chart based on max value is greater than 30% than give default legend width other wise based on max value get legend width
  //only check for vertical side only
  if (
    legendConfig.orient == "vertical" &&
    panelSchema.config?.show_legends &&
    panelSchema.type != "gauge" &&
    panelSchema.type != "metric" &&
    panelSchema?.config?.legends_position == "right" &&
    (panelSchema?.config?.legends_type == null ||
      panelSchema?.config?.legends_type === "plain" ||
      panelSchema?.config?.legends_type === "scroll")
  ) {
    let legendWidth;

    if (
      panelSchema.config.legend_width &&
      !isNaN(parseFloat(panelSchema.config.legend_width.value))
      // ["px", "%"].includes(panelSchema.config.legend_width.unit)
    ) {
      legendWidth =
        panelSchema.config.legend_width.unit === "%"
          ? (chartPanelRef.value?.offsetWidth || 0) * (panelSchema.config.legend_width.value / 100)
          : panelSchema.config.legend_width.value;
    } else {
      // Dynamically compute width to ensure legends do not overlap the chart
      legendWidth = calculateRightLegendWidth(
        options.series?.length || 0,
        chartPanelRef.value?.offsetWidth || 800,
        chartPanelRef.value?.offsetHeight || 400,
        options.series || [],
        panelSchema?.config?.legends_type === "scroll" || panelSchema?.config?.legends_type == null,
      );
    }

    // Reserve space on the right so that the plot shrinks horizontally
    options.grid.right = legendWidth;
    // Constrain legend text to the reserved space to avoid overflow
    options.legend.textStyle.width = Math.max(legendWidth - 55, 60);
    // Explicitly bound the legend area to the reserved right-side width
    const containerWidth = chartPanelRef.value?.offsetWidth || 0;
    const legendLeftPx = Math.max(containerWidth - legendWidth, 0);
    options.legend.left = legendLeftPx;
    options.legend.right = 0;
  }

  //check if is there any data else filter out axis or series data
  if (!options?.series?.length && !options?.xAxis?.length) {
    // console.timeEnd("convertPromQLData");
    return {
      options: {
        series: [],
        xAxis: [],
      },
    };
  }

  moment = null;

  // allowed to zoom, only if timeseries
  options.toolbox.show = options.toolbox.show && isTimeSeriesFlag;
  // Apply dynamic legend height for bottom legends if conditions are met
  if (
    panelSchema?.config?.show_legends &&
    (panelSchema?.config?.legends_type === "plain" ||
      (panelSchema.config.legend_height &&
        !isNaN(parseFloat(panelSchema.config.legend_height.value)))) &&
    (panelSchema?.config?.legends_position === "bottom" ||
      panelSchema?.config?.legends_position === null) // Handle null/undefined as auto
  ) {
    // Get chart dimensions from chartPanelRef
    const chartWidth = chartPanelRef.value?.offsetWidth || 800;
    const chartHeight = chartPanelRef.value?.offsetHeight || 400;
    // Count legend items from series data
    const legendCount = options.series?.length || 0;

    // Apply 80% height constraint for plain legends with bottom or auto position
    const maxHeight =
      panelSchema?.config?.legends_position === "bottom" ||
      panelSchema?.config?.legends_position === null
        ? chartHeight
        : undefined;

    // Calculate and configure bottom legend positioning to prevent overflow to top
    // Prefer explicit legend height if provided in config
    if (
      panelSchema.config.legend_height &&
      !isNaN(parseFloat(panelSchema.config.legend_height.value))
    ) {
      const legendHeight =
        panelSchema.config.legend_height.unit === "%"
          ? chartHeight * (panelSchema.config.legend_height.value / 100)
          : panelSchema.config.legend_height.value;

      // Apply the configured height using the same approach as calculateBottomLegendHeight
      if (options.grid) {
        options.grid.bottom = legendHeight;
      }

      const legendTopPosition = chartHeight - legendHeight + 10; // 10px padding from bottom
      options.legend.top = legendTopPosition;
      options.legend.height = legendHeight - 20; // Constrain height within allocated space
    } else {
      // Dynamically compute height to ensure legends do not overlap the chart
      calculateBottomLegendHeight(
        legendCount,
        chartWidth,
        options.series || [],
        maxHeight,
        options.legend,
        options.grid,
        chartHeight,
      );
    }
  }

  // Apply legend height for scroll/auto legends at bottom position
  if (
    panelSchema?.config?.show_legends &&
    (panelSchema?.config?.legends_type === "scroll" || panelSchema?.config?.legends_type == null) && // null means auto, which can be scroll
    (panelSchema?.config?.legends_position === "bottom" ||
      panelSchema?.config?.legends_position === null) &&
    panelSchema.config.legend_height &&
    !isNaN(parseFloat(panelSchema.config.legend_height.value))
  ) {
    // Get chart dimensions from chartPanelRef
    const chartHeight = chartPanelRef.value?.offsetHeight || 400;

    // Apply explicit legend height for scroll/auto legends
    const legendHeight =
      panelSchema.config.legend_height.unit === "%"
        ? chartHeight * (panelSchema.config.legend_height.value / 100)
        : panelSchema.config.legend_height.value;

    // Apply the configured height using the same approach as calculateBottomLegendHeight
    if (options.grid) {
      options.grid.bottom = legendHeight;
    }

    const legendTopPosition = chartHeight - legendHeight + 10; // 10px padding from bottom
    options.legend.top = legendTopPosition;
    options.legend.height = legendHeight - 20; // Constrain height within allocated space
  }

  // promql query will be always timeseries except gauge and metric text chart.
  // console.timeEnd("convertPromQLData");
  // Override colours first: a threshold step outranks them and recolours on top.
  applySeriesOverrides(options, panelSchema, store.state.theme);
  applyChartStyleOptions(options, panelSchema);
  fitStackedAxisBounds(panelSchema.type, options);
  applyLineAreaThresholds(options, panelSchema);
  // Reserve measured left space so wide y-axis labels don't clip.
  applyMeasuredYAxisLeftInset(options);
  return {
    options,
    extras: {
      ...extras,
      panelId: panelSchema?.id,
      isTimeSeries: isTimeSeriesFlag,
    },
  };
};
