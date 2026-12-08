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

/**
 * Converts SQL data into a format suitable for rendering a chart.
 *
 * @param {any} panelSchema - the panel schema object
 * @param {any} searchQueryData - the search query data
 * @param {any} store - the store object
 * @return {Object} - the options object for rendering the chart
 */
import { convertSQLChartData } from "./sql";
import { applySeriesColorMappings } from "./chartColorUtils";
import { getSeriesItemOpacity, getShiftedLineStyle } from "./promqlChartSeriesProps";
import { layoutMetricGrid } from "./metricGrid";
import {
  calculateGridPositions,
  getTrellisGrid,
  type TrellisGrid,
} from "./calculateGridForSubPlot";
import { formatUnitValue, getUnitValue } from "./convertDataIntoUnitValue";
import { escapeHtml } from "@/utils/html";
import { applyGaugeSeriesThresholds, applyLineAreaThresholds } from "./thresholds";
import {
  alignGaugeValueFonts,
  gaugeAutoRange,
  sizeGaugeDial,
  type GaugeDialSeries,
} from "./gaugeDial";
import { applySeriesOverrides } from "./seriesOverrides";
import { applyChartStyleOptions } from "./seriesStyleOverrides";
import {
  HEATMAP_MAX_CELLS,
  addHeatmapWarning,
  heatmapColorRange,
  heatmapColorScale,
} from "./heatmapDefaults";
import { sharedHeatmapTimeAxis } from "./heatmapTimeAxis";
import { applyPieDonutLegendLayout } from "./legendConfiguration";
import { isTimeSeries, isTimeStamp } from "./dateTimeUtils";
import { fitStackedAxisBounds } from "./stackTotals";
import { mergeBarTrackMax, pinBarTrackAxesPerCell } from "./barTrack";
import { breakdownValueLabel, categoryAxisLabel } from "./sqlProcessData";
import { createDistinctSeriesColor, getAreaStyleOverride } from "./colorPalette";
import {
  TRELLIS_VALUE_LABEL_ROW_PX,
  echartsDefaultAxisLabel,
  fitTrellisCellAxis,
  isIndependentTrellisYAxis,
  seriesValueExtent,
  isTrellisValueAxisEdge,
  trellisCellSplitNumber,
  trellisIndependentAxisLabel,
  trellisCellLabelRoom,
  trellisTickLabelWidth,
  type TrellisValueAxis,
  type TrellisCellExtent,
} from "./trellisValueAxis";
import type { SeriesLimitInfo } from "./panelDiagnostics";
import { gt } from "@/types/i18n";
import { addCommasToNumber } from "@/utils/formatters";

/**
 * Re-applies trellis layout on merged multi-query data.
 * Groups series by breakdown value (originalSeriesName) so that series from
 * different queries sharing the same breakdown category share a subplot.
 *
 * Mirrors the logic in trellisConfig.ts → updateTrellisConfig(), including
 * column-mode handling (vertical / custom / auto) and selective axis-label
 * visibility (only first-column y-labels, only last-row x-labels).
 */
function reapplyTrellisLayout(
  opts: any,
  panelSchema: any,
  chartPanelRef: any,
  chartPanelStyle: any,
) {
  try {
    const trellisConfig = panelSchema.config.trellis;
    const isHorizontalChart = panelSchema.type === "h-bar" || panelSchema.type === "h-stacked";

    // Column logic — matches trellisConfig.ts
    let customCols = -1;
    if (trellisConfig.layout === "custom" && trellisConfig.num_of_columns > 0) {
      customCols = trellisConfig.num_of_columns;
    }
    if (trellisConfig.layout === "vertical") {
      customCols = 1;
    }

    // Filter out annotation/markArea helper series
    const realSeries = (opts.series || []).filter((s: any) => !(s.zlevel === 1 && s.markArea));
    if (realSeries.length === 0) return;

    // Group series by breakdown value so multiple queries sharing the same
    // breakdown category land in the same subplot.
    const groups = new Map<string, any[]>();
    realSeries.forEach((series: any) => {
      const key = series.originalSeriesName || series.name || "";
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(series);
    });

    const numGrids = groups.size;

    // Deep-clone helper (axis objects have nested axisLabel / nameTextStyle)
    const cloneObj = (o: any) => JSON.parse(JSON.stringify(o));

    // Capture base axis templates
    const baseXAxis = cloneObj(Array.isArray(opts.xAxis) ? opts.xAxis[0] : opts.xAxis);
    const baseYAxis = cloneObj(
      Array.isArray(opts.yAxis) ? (opts.yAxis[0] ?? opts.yAxis) : opts.yAxis,
    );

    // The per-query h-bar conversion has already swapped axes, so its value axis is the x axis.
    const independent = isIndependentTrellisYAxis(panelSchema.config);
    const cellExtents = independent
      ? Array.from(groups.values()).map((seriesList) => seriesValueExtent(seriesList))
      : [];
    // The cloned axes lose their formatter, so the drawn text is ECharts' default.
    const valueLabelWidth = independent
      ? trellisTickLabelWidth(cellExtents, panelSchema.config, echartsDefaultAxisLabel)
      : 0;
    const cellLabelRoom = !independent
      ? {}
      : isHorizontalChart
        ? { bottom: TRELLIS_VALUE_LABEL_ROW_PX }
        : { left: valueLabelWidth };

    const gridData = getTrellisGrid(
      chartPanelRef.value.offsetWidth,
      chartPanelRef.value.offsetHeight,
      numGrids,
      independent && !isHorizontalChart ? valueLabelWidth : 0,
      customCols,
      panelSchema.config?.axis_width,
      cellLabelRoom,
    );

    const gridNoOfCol = gridData.gridNoOfCol ?? 1;

    // Rebuild grid, axes, titles, series
    opts.grid = gridData.gridArray;
    opts.xAxis = [];
    opts.yAxis = [];
    opts.title = [];
    opts.series = [];

    const fitIndependentCellAxis = (
      axis: TrellisValueAxis,
      extent: TrellisCellExtent | null,
      cellIndex: number,
    ) => {
      fitTrellisCellAxis(axis, panelSchema.config, extent);
      const cell: TrellisGrid["gridArray"][number] | undefined = gridData.gridArray[cellIndex];
      const cellLengthPx = isHorizontalChart
        ? (parseFloat(cell?.width ?? "0") * chartPanelRef.value.offsetWidth) / 100
        : (parseFloat(cell?.height ?? "0") * (gridData.panelHeight ?? 0)) / 100;
      axis.splitNumber = trellisCellSplitNumber(cellLengthPx, isHorizontalChart ? 70 : 30);
      axis.axisLabel = {
        ...axis.axisLabel,
        ...trellisIndependentAxisLabel(
          isHorizontalChart,
          valueLabelWidth,
          trellisCellLabelRoom(gridData, cellIndex),
        ),
      };
      if (axis.axisTick) axis.axisTick.length = 5;
    };

    let gridIdx = 0;
    groups.forEach((seriesList: any[], groupName: string) => {
      // Data series — all queries for this breakdown value share the subplot
      seriesList.forEach((series: any) => {
        opts.series.push({
          ...series,
          gridIndex: gridIdx,
          xAxisIndex: gridIdx,
          yAxisIndex: gridIdx,
          zlevel: 2,
        });
      });

      // Annotation placeholder
      opts.series.push({
        type: "line",
        xAxisIndex: gridIdx,
        yAxisIndex: gridIdx,
        gridIndex: gridIdx,
        data: [],
        zlevel: 1,
      });

      // --- xAxis for this subplot ---
      const xAxis = cloneObj(baseXAxis);
      xAxis.gridIndex = gridIdx;
      // Show x-axis labels only on the bottom row (or first column for h-charts)
      const showXLabel = isHorizontalChart
        ? gridIdx % gridNoOfCol === 0
        : gridIdx >= numGrids - gridNoOfCol;
      if (xAxis.axisLabel) xAxis.axisLabel.show = showXLabel;
      if (xAxis.axisTick) xAxis.axisTick.length = showXLabel ? 5 : 0;
      if (!showXLabel) {
        xAxis.name = "";
        xAxis.nameGap = 0;
      }
      if (independent && isHorizontalChart) {
        fitIndependentCellAxis(xAxis, cellExtents[gridIdx], gridIdx);
      }
      opts.xAxis.push(xAxis);

      // --- yAxis for this subplot ---
      const yAxis = cloneObj(baseYAxis);
      yAxis.gridIndex = gridIdx;
      // Show y-axis labels only on the first column (or bottom row for h-charts)
      const showYLabel = isTrellisValueAxisEdge(gridIdx, numGrids, gridNoOfCol, isHorizontalChart);
      if (yAxis.axisLabel) {
        yAxis.axisLabel.show = showYLabel;
        yAxis.axisLabel.margin = showYLabel ? 5 : 0;
      }
      if (!showYLabel) {
        yAxis.name = "";
        yAxis.nameGap = 0;
      }
      if (independent && !isHorizontalChart) {
        fitIndependentCellAxis(yAxis, cellExtents[gridIdx], gridIdx);
      }
      opts.yAxis.push(yAxis);

      // --- Title label above this subplot ---
      if (gridData.gridArray[gridIdx]) {
        opts.title.push({
          text: breakdownValueLabel(groupName),
          textStyle: {
            fontSize: 12,
            width:
              parseFloat(gridData.gridArray[gridIdx].width) *
                (chartPanelRef.value.offsetWidth / 100) -
              8,
            overflow: "truncate",
            ellipsis: "...",
          },
          top:
            parseFloat(gridData.gridArray[gridIdx].top) -
            (20 / ((gridData.panelHeight as number) || 1)) * 100 +
            "%",
          left: gridData.gridArray[gridIdx].left,
        });
      }

      gridIdx++;
    });

    // The merged track max was pinned before the layout; an independent cell tracks its own max instead.
    if (independent && isHorizontalChart && panelSchema.config?.show_bar_track) {
      pinBarTrackAxesPerCell(opts.xAxis, opts.series, panelSchema.config?.y_axis_max);
    }

    // Update panel height to fit all subplots
    if (gridData.panelHeight && chartPanelStyle) {
      chartPanelStyle.height = gridData.panelHeight + "px";
    }

    // Hide legend — trellis uses per-subplot titles
    if (opts.legend) {
      opts.legend.show = false;
    }
  } catch (err: any) {
    console.error("Trellis re-application on merged data failed:", err?.message);
  }
}

interface QueryChartResult {
  extras?: { seriesLimit?: SeriesLimitInfo };
  options?: { series?: { name?: string }[] };
}

interface QuerySeriesNames {
  panelQueryIndex: number;
  labelled: boolean;
  names: string[];
}

const querySeriesKey = (panelQueryIndex: number, name: string) => `${panelQueryIndex}\u0000${name}`;

// The label field fills in "{field_name}" on focus; a lone placeholder renders the name unchanged.
const renamesSeries = (label: unknown): boolean =>
  typeof label === "string" && label !== "" && !/^\{[^}]+\}$/.test(label);

/** Series of a later, unlabelled query named like an earlier query's; the legend would merge them. */
const collidingQuerySeries = (results: QuerySeriesNames[]): Set<string> => {
  const firstQueryOf = new Map<string, number>();
  const colliding = new Set<string>();
  for (const { panelQueryIndex, labelled, names } of results) {
    for (const name of names) {
      const first = firstQueryOf.get(name);
      if (first === undefined) firstQueryOf.set(name, panelQueryIndex);
      else if (first !== panelQueryIndex && !labelled) {
        colliding.add(querySeriesKey(panelQueryIndex, name));
      }
    }
  }
  return colliding;
};

/** One series-cap notice over every run's drawn series; null when no run dropped any. */
const mergeSeriesLimits = (
  options: QueryChartResult[],
  maxSeries: number,
  panelQueryIndexes: number[],
): { seriesLimit: SeriesLimitInfo; limitNumberOfSeriesWarningMessage: string } | null => {
  if (!options.some((opt) => opt?.extras?.seriesLimit)) return null;
  // Time-shift runs are copies of one panel query that the chart draws side by side, each up to the cap.
  const perQuery = new Set(panelQueryIndexes).size > 1;
  const seriesLimit: SeriesLimitInfo = {
    shown: 0,
    total: 0,
    cap: perQuery ? maxSeries : maxSeries * options.length,
    ...(perQuery && { perQuery }),
  };
  options.forEach((opt) => {
    const limit = opt?.extras?.seriesLimit;
    // An uncapped query draws all of its series; unnamed ones are annotations.
    const drawn = limit ? 0 : (opt?.options?.series ?? []).filter((series) => series?.name).length;
    seriesLimit.shown += limit ? limit.shown : drawn;
    seriesLimit.total += limit ? limit.total : drawn;
  });
  return {
    seriesLimit,
    limitNumberOfSeriesWarningMessage: gt("dashboard.utils.seriesLimitWarningCounts", {
      shown: addCommasToNumber(seriesLimit.shown),
      total: addCommasToNumber(seriesLimit.total),
    }),
  };
};

const ISO_DATE = /^\d{4}-\d{2}-\d{2}/;

const numericKey = (v: unknown): number | null => {
  if (typeof v !== "number" && typeof v !== "string") return null;
  if (typeof v === "string" && v.trim() === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

const dateKey = (v: unknown): number | null => {
  if (typeof v !== "string" || !ISO_DATE.test(v)) return null;
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? ms : null;
};

// Later queries' categories join query 1's order in place when that order is a sort, else they trail it.
const sortedLikeFirstQuery = (
  union: unknown[],
  firstQuery: unknown[],
  isEmptyBucket: (v: unknown) => boolean,
): unknown[] => {
  const filled = union.filter((v) => !isEmptyBucket(v));
  const key = [numericKey, dateKey].find((k) => filled.every((v) => k(v) !== null));
  if (!key || firstQuery.length < 2) return union;
  const keys = firstQuery.map((v) => key(v) as number);
  const rising = keys.every((k, i) => i === 0 || keys[i - 1] <= k);
  const falling = keys.every((k, i) => i === 0 || keys[i - 1] >= k);
  if (!rising && !falling) return union;
  const sign = rising ? 1 : -1;
  return [
    ...filled.sort((a, b) => sign * ((key(a) as number) - (key(b) as number))),
    ...union.filter(isEmptyBucket),
  ];
};

export const convertMultiSQLData = async (
  panelSchema: any,
  searchQueryData: any,
  store: any,
  chartPanelRef: any,
  hoveredSeriesState: any,
  resultMetaData: any,
  metadata: any,
  chartPanelStyle: any,
  annotations: any,
  loading?: any,
  // Metric sparkline: per-query histogram hits (aligned with searchQueryData).
  sparklineData?: any,
) => {
  if (!Array.isArray(searchQueryData) || searchQueryData.length === 0) {
    // this sets a blank object until it loads
    // because of this, it will go to UI and draw something, even 0 or a blank chart
    // this will give a sence of progress to the user
    searchQueryData = [[]];
  }

  // C1: loop on all search query data with per-query schema
  const options: any = [];
  const isMultiQuery = searchQueryData.length > 1;
  // Trellis is only valid when EVERY query has a breakdown field — each
  // breakdown value becomes a subplot, so a query without a breakdown can't be
  // split into subplots and would break the shared grid/axis layout.
  const isTrellis =
    !!panelSchema.config?.trellis?.layout &&
    (panelSchema.queries?.length ?? 0) > 0 &&
    panelSchema.queries.every((q: any) => (q?.fields?.breakdown?.length ?? 0) > 0);

  for (let i = 0; i < searchQueryData.length; i++) {
    // Get the original query index from metadata (handling time-shifts gracefully)
    const panelQueryIndex = metadata?.queries?.[i]?.panelQueryIndex ?? i;

    // Create a per-query schema view: set queries[0] to the current query
    // so contextBuilder.ts reads the correct query's fields.
    // When multi-query, always disable trellis for individual conversions:
    // - If all queries have breakdown (isTrellis), it will be re-applied on
    //   the merged result to avoid grid/axis conflicts.
    // - If NOT all queries have breakdown (!isTrellis), trellis must not be
    //   applied at all — otherwise queries with breakdown get trellis grids
    //   while queries without don't, causing mismatched axes on merge.
    if (!panelSchema.queries[panelQueryIndex]) continue;
    const querySchema = {
      ...panelSchema,
      queries: [panelSchema.queries[panelQueryIndex]],
      ...(isMultiQuery ? { config: { ...panelSchema.config, trellis: undefined } } : {}),
      // Heatmap tiles draw side by side in one panel, so they split its cell budget.
      ...(isMultiQuery && panelSchema.type === "heatmap"
        ? { heatmapCellBudget: Math.floor(HEATMAP_MAX_CELLS / searchQueryData.length) }
        : {}),
    };

    options.push(
      await convertSQLData(
        querySchema,
        [searchQueryData[i]],
        store,
        chartPanelRef,
        hoveredSeriesState,
        resultMetaData.value?.[i] ?? [],
        { queries: [metadata?.queries?.[i]] },
        chartPanelStyle,
        annotations,
        loading,
        Array.isArray(sparklineData) ? sparklineData[i] : undefined,
      ),
    );
    // A bar gauge labels and orders each bar by the query it came from, after the dials are merged.
    if (panelSchema.type === "gauge") {
      options.at(-1)?.options?.series?.forEach((gauge: { _queryIndex?: number }) => {
        gauge._queryIndex = panelQueryIndex;
      });
    }
  }

  const isAnnotationSeries = (series: any) => {
    // check if series name is available
    // if series name is not available then that is anotation series
    if (!series.name) return true;
    return undefined;
  };

  const chartType = panelSchema.type;

  // Helper: build labeled name with promql_legend template + time shift suffix
  const buildLabeledName = (
    name: string,
    queryConfig: any,
    queryIndex: number,
    periodAsStr?: string,
  ) => {
    let labeled = name;

    // Apply template replacement if query_label is provided
    if (queryConfig?.query_label) {
      // Replace any {placeholder} with the generated series name
      labeled = queryConfig.query_label.replace(/\{[^}]+\}/g, name);
    }

    return periodAsStr ? `${labeled} (${periodAsStr})` : labeled;
  };

  // C5: Pie/Donut — merge data arrays into single series (not series concat)
  if ((chartType === "pie" || chartType === "donut") && options.length > 1) {
    const mergedData: any[] = [];

    options.forEach((opt: any, execIndex: number) => {
      const panelQueryIndex = metadata?.queries?.[execIndex]?.panelQueryIndex ?? execIndex;
      const queryConfig = panelSchema.queries[panelQueryIndex]?.config;

      opt?.options?.series?.[0]?.data?.forEach((d: any) => {
        const labeledName = buildLabeledName(d.name, queryConfig, execIndex);
        mergedData.push({ ...d, name: labeledName });
      });
    });

    const merged = options[0]?.options;
    if (merged?.series?.[0]) {
      merged.series[0].data = mergedData;
      // Query 0 sized the legend and placed the pie from its own slices; size them for every query's.
      if (merged.legend?.show) applyPieDonutLegendLayout(panelSchema, merged, chartPanelRef);
    }

    applySeriesColorMappings(
      options[0]?.options?.series,
      panelSchema?.config?.color?.colorBySeries,
      store.state.theme,
    );
    applySeriesOverrides(options[0]?.options, panelSchema, store.state.theme);
    return options[0];
  }

  // C6: Metric — build grid so each query value occupies its own cell
  if (chartType === "metric" && options.length > 1) {
    if (!chartPanelRef?.value) return options[0];
    const allMetricSeries: any[] = [];
    options.forEach((opt: any) => {
      if (opt?.options?.series?.[0]) {
        allMetricSeries.push(opt.options.series[0]);
      }
    });

    layoutMetricGrid(
      allMetricSeries,
      panelSchema?.config?.sparkline,
      chartPanelRef?.value?.offsetWidth ?? 0,
      chartPanelRef?.value?.offsetHeight ?? 0,
    );

    // Canvas base = panel background; each cell paints its own mapped background.
    options[0].options.backgroundColor = panelSchema?.config?.background?.value?.color ?? "";
    options[0].options.series = allMetricSeries;
    return options[0];
  }

  // C6: Gauge — collect all dials and recalculate grid positions
  if (chartType === "gauge" && options.length > 1) {
    if (!chartPanelRef?.value) return options[0];
    const allSeries: any[] = [];
    options.forEach((opt: any) => {
      if (opt?.options?.series) {
        allSeries.push(...opt.options.series);
      }
    });
    const gridDataForGauge = calculateGridPositions(
      chartPanelRef.value.offsetWidth,
      chartPanelRef.value.offsetHeight,
      allSeries.length,
    );
    const minDim = Math.min(gridDataForGauge.gridWidth, gridDataForGauge.gridHeight);
    const autoRange = gaugeAutoRange(allSeries.map((s: GaugeDialSeries) => s?.data?.[0]?.value));

    allSeries.forEach((s: any, idx: number) => {
      const cell = gridDataForGauge.gridArray[idx];
      s.gridIndex = idx;
      s.center = [
        `${parseFloat(cell.left) + parseFloat(cell.width) / 2}%`,
        `${parseFloat(cell.top) + parseFloat(cell.height) / 2}%`,
      ];
      if (s._autoRange && autoRange) Object.assign(s, autoRange);
      sizeGaugeDial(s, minDim, gridDataForGauge.gridWidth);
    });
    alignGaugeValueFonts(allSeries, minDim);
    options[0].options.series = allSeries;
    applySeriesColorMappings(
      options[0].options.series,
      panelSchema?.config?.color?.colorBySeries,
      store.state.theme,
    );
    applyGaugeSeriesThresholds(allSeries, panelSchema?.config);
    applySeriesOverrides(options[0].options, panelSchema, store.state.theme);
    return options[0];
  }

  // C7: Heatmap — render each query as an independent heatmap in its own grid cell
  if (chartType === "heatmap" && options.length > 1) {
    if (!chartPanelRef?.value) return options[0];
    // Reserve space at the bottom for the visualMap colour scale and legend.
    const VISUAL_MAP_HEIGHT = 80;
    const LEGEND_BOTTOM = 5;
    const VISUAL_MAP_BOTTOM = 38;
    const TITLE_HEIGHT_PX = 20;
    const containerHeight = chartPanelRef.value.offsetHeight;
    const usableHeight = Math.max(containerHeight - VISUAL_MAP_HEIGHT, 1);
    // Scale vertically so grid cells stay above the reserved bottom area.
    const heightScale = usableHeight / containerHeight;
    const titleHeightPct = (TITLE_HEIGHT_PX / containerHeight) * 100;

    const gridDataForHeatmap = calculateGridPositions(
      chartPanelRef.value.offsetWidth,
      usableHeight,
      options.length,
    );

    const allGrids: any[] = [];
    const allXAxes: any[] = [];
    const allYAxes: any[] = [];
    const allSeries: any[] = [];
    const allTitles: any[] = [];
    let globalMin = Infinity;
    let globalMax = -Infinity;

    // Gap between adjacent cells and horizontal padding from the container edge.
    const GAP = 1.5;
    const H_PAD = 2;

    options.forEach((opt: any, i: number) => {
      const cell = gridDataForHeatmap.gridArray[i];
      const left = H_PAD + (parseFloat(cell.left) / 100) * (100 - 2 * H_PAD);
      const rawTop = parseFloat(cell.top) * heightScale;
      const width = (parseFloat(cell.width) / 100) * (100 - 2 * H_PAD) - GAP;
      const height = parseFloat(cell.height) * heightScale - GAP;

      // containLabel keeps axis labels inside the cell boundary.
      allGrids.push({
        containLabel: true,
        left: `${left}%`,
        top: `${rawTop + titleHeightPct}%`,
        width: `${width}%`,
        height: `${Math.max(height - titleHeightPct, 1)}%`,
      });

      // xAxis is always an array in the single-query heatmap output.
      const srcXAxis = opt?.options?.xAxis?.[0];
      if (srcXAxis) allXAxes.push({ ...srcXAxis, gridIndex: i });

      // yAxis is always a plain object in the single-query heatmap output.
      const srcYAxis = opt?.options?.yAxis;
      if (srcYAxis) allYAxes.push({ ...srcYAxis, gridIndex: i });

      const srcSeries = opt?.options?.series?.[0];
      if (srcSeries) {
        const panelQueryIndex = metadata?.queries?.[i]?.panelQueryIndex ?? i;
        const queryConfig = panelSchema.queries[panelQueryIndex]?.config;
        const periodAsStr = metadata?.queries[i]?.timeRangeGap?.periodAsStr || "";
        const labeledName = buildLabeledName(
          srcSeries.name,
          queryConfig,
          panelQueryIndex,
          periodAsStr,
        );

        allSeries.push({ ...srcSeries, xAxisIndex: i, yAxisIndex: i, name: labeledName });

        allTitles.push({
          text: labeledName,
          textStyle: {
            fontSize: 12,
            fontWeight: "bold",
            overflow: "truncate",
            ellipsis: "...",
            width: (width / 100) * chartPanelRef.value.offsetWidth - 8,
          },
          top: `${rawTop}%`,
          left: `${left}%`,
        });
      }

      const vm = opt?.options?.visualMap;
      if (vm) {
        if (typeof vm.min === "number") globalMin = Math.min(globalMin, vm.min);
        if (typeof vm.max === "number") globalMax = Math.max(globalMax, vm.max);
      }
    });

    // Each tile reports its own cell-limit and duplicate warnings; only options[0] reaches the panel.
    options.slice(1).forEach((opt: any) => {
      const message = opt?.extras?.limitNumberOfSeriesWarningMessage;
      if (message) {
        options[0].extras = options[0].extras ?? {};
        addHeatmapWarning(options[0].extras, message);
      }
    });

    options[0].extras = options[0].extras ?? {};
    options[0].extras.heatmapRowValues = options.map(
      (opt: any) => opt?.extras?.heatmapRowValues?.[0] ?? null,
    );

    // One zoom box or hovered time maps through a single column list, so tiles must share it.
    if (
      options[0].extras?.heatmapTimeAxis &&
      !sharedHeatmapTimeAxis(options.map((opt: any) => opt?.extras?.heatmapTimeAxis))
    ) {
      delete options[0].extras.heatmapTimeAxis;
      options[0].extras.isTimeSeries = false;
      if (options[0].options.toolbox) options[0].options.toolbox.show = false;
    }

    options[0].options.grid = allGrids;
    options[0].options.xAxis = allXAxes;
    options[0].options.yAxis = allYAxes;
    options[0].options.series = allSeries;
    options[0].options.title = allTitles;

    // The single-query tooltip formatter closes over yAxis as a plain object;
    // in multi-query mode yAxis is an array, so we replace the formatter.
    options[0].options.tooltip = {
      ...(options[0].options.tooltip ?? {}),
      trigger: "item",
      formatter: (params: any) => {
        try {
          // An empty tile keeps its axis but loses its series, so series and axis indices can differ.
          const yAxis = allYAxes[allSeries[params.seriesIndex]?.yAxisIndex];
          const yLabel = yAxis?.data?.[params?.value?.[1]] ?? params?.seriesName ?? "";
          const rawVal = params?.value?.[2];
          const formatted =
            formatUnitValue(
              getUnitValue(
                rawVal,
                panelSchema?.config?.unit,
                panelSchema?.config?.unit_custom,
                panelSchema?.config?.decimals,
              ),
            ) || rawVal;
          return `${escapeHtml(yLabel)} <br/> ${params?.marker ?? ""} ${escapeHtml(params?.name ?? "")} : ${escapeHtml(formatted)}`;
        } catch {
          return "";
        }
      },
    };

    if (options[0].options.visualMap) {
      // Re-resolved over the shared range: a pin one query rejected may still hold for the panel.
      const { color, ...sharedRange } = heatmapColorScale(
        panelSchema?.config,
        heatmapColorRange(panelSchema?.config, {
          min: isFinite(globalMin) ? globalMin : 0,
          max: isFinite(globalMax) ? globalMax : 0,
        }),
        allSeries.map((series: any) => series.data ?? []),
      );
      Object.assign(options[0].options.visualMap, sharedRange);
      options[0].options.visualMap.inRange = { color };
      options[0].options.visualMap.bottom = VISUAL_MAP_BOTTOM;
    }

    if (options[0].options.legend) {
      options[0].options.legend.show = true;
      options[0].options.legend.bottom = LEGEND_BOTTOM;
    }

    return options[0];
  }

  // Each query caps its own series, and the panel reads only options[0]'s extras.
  const mergedSeriesLimit =
    options.length > 1
      ? mergeSeriesLimits(
          options,
          store.state?.zoConfig?.max_dashboard_series ?? 100,
          options.map((_: unknown, i: number) => metadata?.queries?.[i]?.panelQueryIndex ?? i),
        )
      : null;

  // An empty query 1 builds a category axis; take the chart frame from the first query that has rows.
  const baseIdx = options.findIndex((opt: any) =>
    opt?.options?.series?.some((s: any) => Array.isArray(s.data) && s.data.length > 0),
  );
  if (baseIdx > 0 && options[0]?.options) {
    // The frame keeps its own object: its tooltip formatters read the drawn series through it.
    const frame = options[baseIdx].options;
    options[baseIdx] = { ...options[baseIdx], options: { ...frame } };
    frame.series = options[0].options.series;
    options[0] = { ...options[baseIdx], options: frame };
  }
  if (mergedSeriesLimit && options[0]) {
    options[0].extras = { ...options[0].extras, ...mergedSeriesLimit };
  }

  // C3: X-axis merge + reindex for time-series charts
  const isHorizontal = chartType === "h-bar" || chartType === "h-stacked";
  const categoryAxis = isHorizontal ? "yAxis" : "xAxis";
  const horizontalCategories = isHorizontal ? options[0]?.options?.yAxis : null;
  const timeSample = horizontalCategories?.[0]?.data?.slice(0, 20) ?? [];
  // An h-bar breakdown adds a per-row second axis, and time rows of a shifted twin pair up by position.
  const mergeableHorizontal =
    horizontalCategories?.length === 1 &&
    !(timeSample.length && (isTimeSeries(timeSample) || isTimeStamp(timeSample, null)));
  const needsXAxisMerge =
    options.length > 1 &&
    options[0]?.options?.[categoryAxis]?.[0]?.data &&
    (!isHorizontal || mergeableHorizontal) &&
    !["pie", "donut", "metric", "gauge", "heatmap"].includes(chartType);

  if (needsXAxisMerge) {
    // Save each query's original xAxis BEFORE merging
    const originalXAxes = options.map((opt: any) => [
      ...(opt?.options?.[categoryAxis]?.[0]?.data || []),
    ]);

    // Build merged xAxis (union of all queries' values)
    const mergedXAxisSet = new Set<any>();
    originalXAxes.forEach((xData: any[]) => {
      xData.forEach((v: any) => mergedXAxisSet.add(v));
    });

    // Categories keep query 1's ORDER BY order; only time buckets from later queries need re-sorting into place.
    const unionXAxis = Array.from(mergedXAxisSet);
    // A NULL or "" bucket must not hide that the rest of the axis is time.
    const emptyBucketLabels = [categoryAxisLabel(null), categoryAxisLabel("")];
    const isEmptyBucket = (v: unknown) =>
      v === null || v === undefined || v === "" || emptyBucketLabels.includes(v as string);
    const filledXAxis = unionXAxis.filter((v: unknown) => !isEmptyBucket(v));
    const isTimeAxis =
      !isHorizontal &&
      filledXAxis.length > 0 &&
      (isTimeSeries(filledXAxis) || isTimeStamp(filledXAxis, null));
    const mergedXAxis = isTimeAxis
      ? [
          ...filledXAxis.sort((a: any, b: any) =>
            typeof a === "number" ? a - b : String(a).localeCompare(String(b)),
          ),
          ...unionXAxis.filter(isEmptyBucket),
        ]
      : isHorizontal
        ? unionXAxis
        : sortedLikeFirstQuery(
            unionXAxis,
            originalXAxes[0].filter((v: unknown) => !isEmptyBucket(v)),
            isEmptyBucket,
          );

    // Optimization: skip reindexing if merged === original Q1 xAxis
    const q1Unchanged =
      mergedXAxis.length === originalXAxes[0].length &&
      mergedXAxis.every((v: any, idx: number) => v === originalXAxes[0][idx]);

    // Apply merged xAxis to result
    options[0].options[categoryAxis][0].data = mergedXAxis;

    // Reindex every query's series data to align with merged xAxis
    options.forEach((opt: any, queryIdx: number) => {
      if (queryIdx === 0 && q1Unchanged) return;

      const originalXAxis = originalXAxes[queryIdx];
      if (!originalXAxis?.length) return;

      // Build value→mergedIndex lookup
      const valueToMergedIdx = new Map<any, number>();
      mergedXAxis.forEach((val: any, idx: number) => valueToMergedIdx.set(val, idx));

      // Reindex each series' data array
      opt?.options?.series?.forEach((series: any) => {
        if (!Array.isArray(series.data)) return;
        const newData = new Array(mergedXAxis.length).fill(null);
        series.data.forEach((val: any, origIdx: number) => {
          const mergedIdx = valueToMergedIdx.get(originalXAxis[origIdx]);
          if (mergedIdx !== undefined) newData[mergedIdx] = val;
        });
        series.data = newData;
      });
    });
  }

  // C2: Series labeling + C4: Stack collision fix — apply to ALL queries when multi-query
  if (options && options.length > 1 && options[0]?.options) {
    // A right-clicked series alerts on its own panel query, a shifted one on its parent's.
    const seriesRoleAt = (i: number) =>
      Number(metadata?.queries?.[i]?.timeRangeGap?.seconds) ? "shifted" : "primary";
    // As in PromQL, a shifted series keeps its primary's colour and is told apart by its style.
    const roleStyle = (
      it: { lineStyle?: Record<string, unknown>; itemStyle?: Record<string, unknown> },
      i: number,
    ) =>
      seriesRoleAt(i) === "shifted"
        ? {
            lineStyle: getShiftedLineStyle(it.lineStyle),
            itemStyle: {
              ...it.itemStyle,
              ...getSeriesItemOpacity(chartType, panelSchema?.config, true),
            },
          }
        : {};

    const resultQueryIndex = (i: number) => metadata?.queries?.[i]?.panelQueryIndex ?? i;
    const resultSeries = (i: number) =>
      (options[i]?.options?.series ?? []).filter((it: any) => !isAnnotationSeries(it));
    const baseName = (it: any, i: number) =>
      buildLabeledName(
        it.name,
        panelSchema.queries[resultQueryIndex(i)]?.config,
        resultQueryIndex(i),
      );
    const colliding = collidingQuerySeries(
      options.map((_: unknown, i: number) => ({
        panelQueryIndex: resultQueryIndex(i),
        labelled: renamesSeries(panelSchema.queries[resultQueryIndex(i)]?.config?.query_label),
        names: resultSeries(i).map((it: any) => baseName(it, i)),
      })),
    );
    const isColliding = (it: any, i: number) =>
      colliding.has(querySeriesKey(resultQueryIndex(i), baseName(it, i)));
    const queryName = (it: any, i: number) =>
      gt("dashboard.utils.querySeriesName", {
        name: baseName(it, i),
        index: (panelSchema.panelQueryIndexes?.[resultQueryIndex(i)] ?? resultQueryIndex(i)) + 1,
      });
    const withPeriod = (name: string, i: number) => {
      const periodAsStr = metadata?.queries?.[i]?.timeRangeGap?.periodAsStr || "";
      return periodAsStr ? `${name} (${periodAsStr})` : name;
    };
    const mappedNames = new Set(
      (panelSchema?.config?.color?.colorBySeries ?? [])
        .filter((mapping: any) => mapping?.color)
        .map((mapping: any) => mapping.value),
    );
    const isRecoloured = (it: any, i: number) =>
      isColliding(it, i) &&
      ![queryName(it, i), baseName(it, i)].some((name) => mappedNames.has(withPeriod(name, i)));
    // Time-shifted twins carry the same name, so they take the same colour.
    const queryColor = createDistinctSeriesColor(
      options.flatMap((_: unknown, i: number) =>
        resultSeries(i)
          .filter((it: any) => isRecoloured(it, i))
          .map((it: any) => queryName(it, i)),
      ),
      panelSchema?.config?.color,
      store.state.theme,
      options.flatMap((_: unknown, i: number) =>
        resultSeries(i)
          .filter((it: any) => !isRecoloured(it, i) && typeof it.color === "string")
          .map((it: any) => it.color),
      ),
    );
    const labelSeries = (it: any, i: number) => {
      if (!isColliding(it, i)) return { name: withPeriod(baseName(it, i), i) };
      const name = queryName(it, i);
      const color = isRecoloured(it, i) ? queryColor(name) : undefined;
      return {
        name: withPeriod(name, i),
        // Saved colours, overrides and drilldowns still match the name it had before its query number.
        _matchName: withPeriod(baseName(it, i), i),
        ...(color && {
          color,
          ...getAreaStyleOverride(
            chartType,
            it.areaStyle,
            color,
            name,
            store.state.theme,
            panelSchema?.config,
          ),
        }),
      };
    };

    // Label Q1 series
    if (options[0].options.series) {
      const pIdx0 = metadata?.queries?.[0]?.panelQueryIndex ?? 0;

      options[0].options.series = options[0].options.series.map((it: any) => {
        if (isAnnotationSeries(it)) return it;
        return {
          ...it,
          ...labelSeries(it, 0),
          _queryIndex: 0,
          _panelQueryIndex: pIdx0,
          _seriesRole: seriesRoleAt(0),
          ...roleStyle(it, 0),
        };
      });
    }

    // Label + merge Q2+ series
    for (let i = 1; i < options.length; i++) {
      if (options[i]?.options?.series) {
        const panelQueryIndex = metadata?.queries?.[i]?.panelQueryIndex ?? i;

        options[0].options.series = [
          ...options[0].options.series,
          ...options[i].options.series.map((it: any) => {
            if (isAnnotationSeries(it)) return it;
            return {
              ...it,
              ...labelSeries(it, i),
              _queryIndex: i,
              _panelQueryIndex: panelQueryIndex,
              _seriesRole: seriesRoleAt(i),
              ...roleStyle(it, i),
              // C4: prefix stack names to prevent cross-query stacking
              stack: it.stack ? `q${i}-${it.stack}` : it.stack,
            };
          }),
        ];
      }
    }
  } else if (options && options[0] && options[0].options) {
    // Tagged like the multi-result series, so the host can map its drawn position to the query.
    options[0].options.series = options[0].options.series?.map((it: Record<string, unknown>) =>
      isAnnotationSeries(it) ? it : { ...it, _queryIndex: 0 },
    );
    // Single query with time shift: preserve existing time shift naming
    for (let i = 1; i < options.length; i++) {
      if (options[i] && options[i].options && options[i].options.series) {
        options[0].options.series = [
          ...options[0].options.series,
          ...options[i].options.series.map((it: any) => {
            if (isAnnotationSeries(it)) return it;
            return {
              ...it,
              name: metadata?.queries[i]?.timeRangeGap?.periodAsStr
                ? `${it.name} (${metadata?.queries[i]?.timeRangeGap.periodAsStr})`
                : it.name,
            };
          }),
        ];
      }
    }
  }

  if (isMultiQuery && chartType === "h-bar" && panelSchema?.config?.show_bar_track) {
    mergeBarTrackMax(options[0]?.options, options);
  }

  // Re-apply color mappings on the fully merged+renamed series
  if (options[0]?.options?.series) {
    applySeriesColorMappings(
      options[0].options.series,
      panelSchema?.config?.color?.colorBySeries,
      store.state.theme,
    );
  }

  // When multi-query + trellis: per-query conversions had trellis stripped
  // to avoid grid/axis index conflicts. Re-apply trellis on the merged
  // result, grouping series by breakdown value (originalSeriesName) so
  // series from different queries share the same subplot.
  if (isMultiQuery && isTrellis && options[0]?.options && chartPanelRef?.value) {
    reapplyTrellisLayout(options[0].options, panelSchema, chartPanelRef, chartPanelStyle);
  }

  if (options[0]?.options) {
    if (chartType === "gauge") {
      applyGaugeSeriesThresholds(options[0].options.series ?? [], panelSchema?.config);
    }
    // Override colours first: a threshold step outranks them and recolours on top.
    applySeriesOverrides(options[0].options, panelSchema, store.state.theme);
    applyChartStyleOptions(options[0].options, panelSchema);
    fitStackedAxisBounds(chartType, options[0].options);
    applyLineAreaThresholds(options[0].options, panelSchema);
  }

  return options[0];
};

export const convertSQLData = async (
  panelSchema: any,
  searchQueryData: any,
  store: any,
  chartPanelRef: any,
  hoveredSeriesState: any,
  resultMetaData: any,
  metadata: any,
  chartPanelStyle: any,
  annotations: any,
  loading?: any,
  // Metric sparkline: histogram hits for this query (fed to the sparkline trend).
  sparklineData?: any,
) => {
  return convertSQLChartData(
    panelSchema,
    searchQueryData,
    store,
    chartPanelRef,
    hoveredSeriesState,
    resultMetaData,
    metadata,
    chartPanelStyle,
    annotations,
    loading,
    sparklineData,
  );
};
