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

import { time as echartsTime } from "echarts/core";
import { calculateWidthText, calculateDynamicNameGap } from "../../chartDimensionUtils";
import { formatUnitValue, getUnitValue } from "../../convertDataIntoUnitValue";
import { formatAxisTickValue } from "../../axisTickFormat";
import { resolveNoDataText } from "../../noDataText";
import { replacesValueAxisMax } from "../../cartesianOptions";
import { getTrellisGrid, type TrellisGrid } from "../../calculateGridForSubPlot";
import { breakdownValueLabel } from "../../sqlProcessData";
import { deepCopy } from "@/utils/zincutils";
import { chartAxisTextColor, chartBg } from "@/utils/chartTheme";
import { gt } from "@/types/i18n";
import {
  TRELLIS_MIN_PLOT_WIDTH_PX,
  TRELLIS_VALUE_LABEL_ROW_PX,
  compactTrellisTickLabel,
  fitTrellisCellAxis,
  isIndependentTrellisYAxis,
  isTrellisValueAxisEdge,
  seriesValueExtent,
  sharedTrellisMin,
  trellisAxisTickStep,
  trellisCellExtent,
  trellisCellLabelRoom,
  trellisCellSplitNumber,
  trellisIndependentAxisLabel,
  trellisTickLabelWidth,
  trellisTitleShift,
  type TrellisSeries,
  type TrellisValueAxis,
} from "../../trellisValueAxis";

export interface TrellisDeps {
  options: any;
  panelSchema: any;
  chartPanelRef: any;
  chartPanelStyle: any;
  yAxisKeys: string[];
  xAxisKeys: string[];
  isHorizontalChart: boolean;
  convertedTimeStampToDataFormat: string;
  defaultGrid: any;
  getAxisDataFromKey: (key: string) => any[];
  getAnnotationMarkLine: () => any;
  getSeriesMarkArea: () => any;
  largestLabel: (data: any) => any;
}

// ECharts' default tick count hint for a value axis that sets none.
const ECHARTS_SPLIT_NUMBER = 5;
const SERIES_ZLEVEL = 2;

// ECharts' default time label per tick unit; a label formatter function returns the template it fills.
const TIME_LABEL_TEMPLATES: Record<string, string> = {
  year: "{yyyy}",
  month: "{MMM}",
  day: "{d}",
  hour: "{HH}:{mm}",
  minute: "{HH}:{mm}",
  second: "{HH}:{mm}:{ss}",
  millisecond: "{HH}:{mm}:{ss} {SSS}",
};

type TickFormat = (value: number, step?: number) => string;

// Value labels sit beside the plot, full or compact, or inside it once compact ones would squeeze it.
type TrellisLabelFit = "full" | "compact" | "inside";

interface TrellisCellLayout {
  gridData: TrellisGrid;
  labelGap: number;
  tickFormat: TickFormat;
  fit: TrellisLabelFit;
  // A shared label column widened past main's narrows every plot, so neighbouring time labels can meet.
  narrowedPlots?: boolean;
}

// How far a cell's time labels may reach past its plot: not at all, or half the gap to a neighbour.
type TimeLabelFit = "none" | "plot" | "gap";

// Room past each plot edge, in px.
interface PlotOverhang {
  left: number;
  right: number;
}

// The tick ECharts passes a time axis label formatter; a level above 0 is drawn bold.
interface TimeLabelTick {
  time?: { level: number; lowerTimeUnit: string };
}

/** The message centred in a cell whose series hold no number, over the same span as its title. */
const noDataTitle = (
  text: string,
  cell: TrellisGrid["gridArray"][number],
  shift: number,
  panelWidth: number,
) => ({
  text,
  left: `${parseFloat(cell.left) + parseFloat(cell.width) / 2 - (shift / panelWidth) * 50}%`,
  top: `${parseFloat(cell.top) + parseFloat(cell.height) / 2}%`,
  textAlign: "center",
  textVerticalAlign: "middle",
  textStyle: {
    fontSize: 12,
    fontWeight: "normal",
    color: chartAxisTextColor(),
    width: (parseFloat(cell.width) * panelWidth) / 100 + shift,
    overflow: "truncate",
  },
});

// An empty cell draws no gridlines under its message, whatever bounds are set.
const hideEmptyCellGridlines = (axis: TrellisValueAxis) => {
  axis.splitLine = { ...axis.splitLine, show: false };
};

// An independent empty cell's labels scale nothing else, so they go too.
const hideEmptyCellAxis = (axis: TrellisValueAxis) => {
  axis.axisLabel = { ...axis.axisLabel, show: false };
  hideEmptyCellGridlines(axis);
};

// A raised cell axis's gridlines, drawn under the series on its ticks by alignTicks. Fixed bounds
// keep this data-less scale drawn; with no type, the value-axis passes (log, hard range) skip it.
const gridlineAxis = (splitLine: TrellisValueAxis["splitLine"], gridIndex: number) => ({
  gridIndex,
  alignTicks: true,
  min: 0,
  max: 1,
  axisLine: { show: false },
  axisTick: { show: false },
  axisLabel: { show: false },
  axisPointer: { show: false },
  splitLine,
});

// The span a cell's time axis draws: its pinned bounds, else its series' first and last times.
const timeAxisExtent = (axis: any, series: any[]): [number, number] => {
  let [lo, hi] = [Infinity, -Infinity];
  series.forEach((item) =>
    item.data?.forEach((point: unknown) => {
      const ms = Array.isArray(point) && point[0] != null ? new Date(point[0]).getTime() : NaN;
      if (!Number.isFinite(ms)) return;
      lo = Math.min(lo, ms);
      hi = Math.max(hi, ms);
    }),
  );
  const bound = (value: unknown, fallback: number) =>
    value == null ? fallback : new Date(value as Date).getTime();
  return [bound(axis.min, lo), bound(axis.max, hi)];
};

// Keeps a label only where it fits the plot and its overhang. Bars widen the drawn span, which only
// moves ticks away from the edges, so a kept label still fits.
const fitTimeLabel =
  (
    lo: number,
    hi: number,
    plotWidth: number,
    fontSize: number,
    overhang: PlotOverhang = { left: 0, right: 0 },
  ) =>
  (value: number, _index: number, tick?: TimeLabelTick) => {
    const template =
      TIME_LABEL_TEMPLATES[tick?.time?.lowerTimeUnit ?? ""] ?? TIME_LABEL_TEMPLATES.minute;
    const primary = (tick?.time?.level ?? 0) > 0;
    const text = echartsTime.format(value, template, false);
    const half = calculateWidthText(text, `${fontSize}px`, primary ? "bold" : undefined) / 2;
    const x = ((value - lo) / (hi - lo)) * plotWidth;
    if (x - half < -overhang.left || x + half > plotWidth + overhang.right) return "";
    return primary ? `{primary|${template}}` : template;
  };

/**
 * Creates the trellis-layout helper functions.
 * All functions close over `deps`.
 */
export function createTrellisHelpers(deps: TrellisDeps) {
  const {
    options,
    panelSchema,
    chartPanelRef,
    chartPanelStyle,
    yAxisKeys,
    xAxisKeys,
    isHorizontalChart,
    convertedTimeStampToDataFormat,
    defaultGrid,
    getAxisDataFromKey,
    getAnnotationMarkLine,
    getSeriesMarkArea,
    largestLabel,
  } = deps;

  // The time converter runs after the layout and needs to know how far time labels may leave their plots.
  let timeLabelFit: TimeLabelFit = "none";

  const getYAxisNameGap = () => {
    const yAxisLabel = isHorizontalChart ? xAxisKeys[0] : yAxisKeys[0];

    return (
      calculateWidthText(
        formatUnitValue(
          getUnitValue(
            largestLabel(getAxisDataFromKey(yAxisLabel)),
            panelSchema.config?.unit,
            panelSchema.config?.unit_custom,
            panelSchema.config?.decimals,
          ),
        ),
      ) + 8
    );
  };

  /** Sets each cell's value-axis labels, written by tickFormat with the cell's tick step; independent cells
   * go to updateIndependentYAxisOption, which also places them by fit. */
  const updateYAxisOption = (
    yAxisNameGap: number,
    gridData: null | any = null,
    tickFormat: TickFormat = formatValueTick,
    fit: TrellisLabelFit = "full",
  ) => {
    if (isIndependentTrellisYAxis(panelSchema.config) && gridData) {
      updateIndependentYAxisOption(yAxisNameGap, gridData, tickFormat, fit);
      return;
    }

    const values: number[] = yAxisKeys
      .map((key: any) => getAxisDataFromKey(key))
      .flat()
      .filter((value: any) => typeof value === "number");
    const maxYValue = getUnitValue(
      Math.max(...values),
      "null", // We don't need to add unit, as we are only calculating the max value. Unit will format the value
      panelSchema.config?.unit_custom,
      panelSchema.config?.decimals,
    );

    // Some units, currencies are formatted with , separator, we need to remove it and convert it to valid number
    maxYValue.value = maxYValue.value.replace(",", "");

    const [num, decimals] = maxYValue.value.split(".");

    //  The purpose of addMaxValue is to ensure that the maxYValue.value is in a valid numeric format before updating the yAxis properties. By doing this check, the code ensures that only valid numeric values are used to set the max property of the yAxis, preventing potential errors or invalid configurations.
    // Summary
    // addMaxValue is a boolean that verifies if maxYValue.value is a valid numeric string.
    // It ensures that the max property of the yAxis is only updated with valid numeric values.
    const addMaxValue =
      maxYValue.value === parseInt(num) + (decimals === undefined ? "" : `.${decimals}`);
    const sharedMin = sharedTrellisMin(values);
    const paddedMaxStays = addMaxValue && !replacesValueAxisMax(panelSchema);
    const panelExtent = seriesValueExtent(options.series);
    const isLog = panelSchema.config?.y_axis_scale === "log";

    options.yAxis.forEach((it: any, index: number) => {
      if (addMaxValue) {
        const rounedMaxValue = Math.ceil(parseFloat(maxYValue.value));
        it.max = rounedMaxValue + rounedMaxValue * 0.1; // Add 10% to the max value, to ensure that the max value is not at the top of the chart
      }
      const showAxisLabel = isTrellisValueAxisEdge(
        index,
        options.yAxis.length,
        gridData.gridNoOfCol,
        isHorizontalChart,
      );
      const extent = trellisCellExtent(options.series, "yAxisIndex", index);
      // Without one min each cell picks its own zero line. A soft min already spans every cell.
      if (sharedMin !== undefined && it.min === undefined && extent) {
        it.min = sharedMin;
      }
      // ECharts labels an empty axis only with both bounds set, so an empty edge cell takes its row's
      // floor to keep the row's labels. A log axis has no floor at zero.
      if (!extent && showAxisLabel && it.min === undefined && !isLog) it.min = sharedMin ?? 0;
      const step = trellisAxisTickStep(
        it,
        panelSchema.config,
        extent ?? panelExtent,
        ECHARTS_SPLIT_NUMBER,
      );

      it.axisLabel = {
        color: chartAxisTextColor(),
        formatter: (value: number) => tickFormat(value, step),
        // The max+10% bound carries no data, and on a vertical cell its label runs into the cell title.
        ...(paddedMaxStays && !isHorizontalChart ? { showMaxLabel: false } : {}),
      };

      // Here we are setting the axis label properties, if showAxisLabel is false then we are hiding the axis label
      it.nameGap = showAxisLabel ? (isHorizontalChart ? 25 : yAxisNameGap) : 0;
      it.axisLabel.margin = showAxisLabel ? 5 : 0;
      it.axisLabel.fontSize = showAxisLabel ? 12 : 10;
      it.nameTextStyle.fontSize = 12;
      it.axisLabel.show = showAxisLabel;
      if (!showAxisLabel) it.name = "";
      if (!extent) hideEmptyCellGridlines(it);
    });
  };

  const formatValueTick = (value: number, step?: number): string =>
    String(
      formatAxisTickValue(
        value,
        panelSchema.config?.unit,
        panelSchema.config?.unit_custom,
        panelSchema.config?.decimals,
        step,
      ),
    );

  const formatCompactTick = (value: number, step?: number): string =>
    compactTrellisTickLabel(value, panelSchema.config?.unit, panelSchema.config?.unit_custom, step);

  // Cells are measured as the layout below builds them: one per series, or one per breakdown value when grouped.
  const independentLabelWidth = (groupByYAxis: boolean, tickFormat: TickFormat): number => {
    const series: (TrellisSeries & { originalSeriesName?: unknown })[] = options.series;
    const cells = new Map<unknown, TrellisSeries[]>();
    series.forEach((s, index) => {
      const key = groupByYAxis ? s.originalSeriesName : index;
      cells.set(key, [...(cells.get(key) ?? []), s]);
    });
    const extents = Array.from(cells.values()).map((cell) => seriesValueExtent(cell));
    return trellisTickLabelWidth(extents, panelSchema.config, tickFormat);
  };

  // One label form for every cell keeps neighbouring scales alike, so one squeezed cell moves all of them
  // to compact labels, then into the plots once compact ones would take a plot below the minimum width.
  const layOutCells = (
    numGrids: number,
    customCols: number,
    groupByYAxis: boolean,
    yAxisNameGap: number,
  ): TrellisCellLayout => {
    const independent = isIndependentTrellisYAxis(panelSchema.config);
    const layOut = (labelGap: number, axisWidth = panelSchema.config?.axis_width) =>
      getTrellisGrid(
        chartPanelRef.value.offsetWidth,
        chartPanelRef.value.offsetHeight,
        numGrids,
        labelGap,
        customCols,
        axisWidth,
        !independent
          ? {}
          : isHorizontalChart
            ? { bottom: TRELLIS_VALUE_LABEL_ROW_PX }
            : { left: labelGap, minPlotWidth: TRELLIS_MIN_PLOT_WIDTH_PX },
      );
    const full = (gridData: TrellisGrid, labelGap: number): TrellisCellLayout => ({
      gridData,
      labelGap,
      tickFormat: formatValueTick,
      fit: "full",
    });
    if (isHorizontalChart) return full(layOut(yAxisNameGap), yAxisNameGap);
    if (!independent) {
      const sharedGrid = layOut(yAxisNameGap);
      // ECharts moves a plot whose labels would leave the panel, not the title and message over it, so
      // labels wider than the label column widen it.
      const sharedGap = trellisTickLabelWidth(
        [seriesValueExtent(options.series)],
        panelSchema.config,
        formatValueTick,
      );
      const labelColumnPx =
        (parseFloat(sharedGrid.gridArray[0]?.left ?? "0") * chartPanelRef.value.offsetWidth) / 100;
      return sharedGap <= labelColumnPx
        ? full(sharedGrid, yAxisNameGap)
        : { ...full(layOut(sharedGap), sharedGap), narrowedPlots: true };
    }
    const fits = (gridData: TrellisGrid, labelGap: number) =>
      gridData.gridArray.every(
        (_, index) => (trellisCellLabelRoom(gridData, index) ?? labelGap) >= labelGap,
      );
    // An independent vertical cell draws its own rounded ticks, which can be wider than the raw data.
    const labelGap = Math.max(yAxisNameGap, independentLabelWidth(groupByYAxis, formatValueTick));
    const gridData = layOut(labelGap);
    if (fits(gridData, labelGap)) return full(gridData, labelGap);
    const compactGap = independentLabelWidth(groupByYAxis, formatCompactTick);
    const compactGrid = layOut(compactGap);
    if (fits(compactGrid, compactGap)) {
      return {
        gridData: compactGrid,
        labelGap: compactGap,
        tickFormat: formatCompactTick,
        fit: "compact",
      };
    }
    // Labels inside the plots need no column, so only an axis width the panel sets keeps one.
    return {
      gridData: layOut(0, panelSchema.config?.axis_width ?? null),
      labelGap: compactGap,
      tickFormat: formatCompactTick,
      fit: "inside",
    };
  };

  const updateIndependentYAxisOption = (
    labelWidth: number,
    gridData: TrellisGrid,
    tickFormat: TickFormat,
    fit: TrellisLabelFit,
  ) => {
    const panelWidth = chartPanelRef?.value?.offsetWidth ?? 0;
    const panelHeight = gridData.panelHeight ?? 0;
    const inside = fit === "inside";
    const axes: TrellisValueAxis[] = options.yAxis;
    const gridlineAxes: ReturnType<typeof gridlineAxis>[] = [];
    axes.forEach((it, index) => {
      const extent = trellisCellExtent(options.series, "yAxisIndex", index);
      fitTrellisCellAxis(it, panelSchema.config, extent);

      const cell = gridData.gridArray[index];
      const cellLengthPx = isHorizontalChart
        ? (parseFloat(cell?.width ?? "0") * panelWidth) / 100
        : (parseFloat(cell?.height ?? "0") * panelHeight) / 100;
      it.splitNumber = trellisCellSplitNumber(cellLengthPx, isHorizontalChart ? 70 : 30);
      const step = trellisAxisTickStep(it, panelSchema.config, extent, it.splitNumber);
      // Labels inside a plot may run on into the empty gap before the next column.
      const labelRoom = inside
        ? (parseFloat(cell?.width ?? "0") * panelWidth) / 100 +
          (gridData.valueLabelRoom?.otherColumns ?? 0)
        : trellisCellLabelRoom(gridData, index);

      it.axisLabel = {
        color: chartAxisTextColor(),
        fontSize: 12,
        formatter: (value: number) => tickFormat(value, step),
        ...trellisIndependentAxisLabel(isHorizontalChart, labelWidth, labelRoom, inside),
      };

      // The axis name stays on one edge only, so it does not repeat in every cell.
      const showAxisName = isTrellisValueAxisEdge(
        index,
        axes.length,
        gridData.gridNoOfCol ?? 1,
        isHorizontalChart,
      );
      it.nameGap = showAxisName && !inside ? (isHorizontalChart ? 25 : labelWidth) : 0;
      it.nameTextStyle = { ...it.nameTextStyle, fontSize: 12 };
      if (!showAxisName) it.name = "";
      if (!extent) hideEmptyCellAxis(it);
      // Solid bars would cover labels drawn inside them, so the axis goes above the series with haloed
      // labels. Its gridlines would rise with it, as ECharts draws them on the axis's layer.
      if (inside && panelSchema.type === "bar") {
        gridlineAxes.push(gridlineAxis(it.splitLine, index));
        it.splitLine = { ...it.splitLine, show: false };
        it.zlevel = SERIES_ZLEVEL + 1;
        Object.assign(it.axisLabel, { textBorderColor: chartBg(), textBorderWidth: 3 });
      }
    });
    options.yAxis.push(...gridlineAxes);
  };

  /**
   * This method is used to configure trellis layout for the chart, it will update the xAxis label properties
   * @param yAxisNameGap
   * @param gridData
   */
  const updateXAxisOption = (yAxisNameGap: number, gridData: null | any = null) => {
    // Update xAxis label properties for each chart xAxis based on the grid position
    options.xAxis.forEach((it: any, index: number) => {
      let showAxisLabel = false;

      if (isHorizontalChart) {
        showAxisLabel = index % gridData.gridNoOfCol === 0;
      } else {
        showAxisLabel = options.xAxis.length - gridData.gridNoOfCol <= index;
      }

      // Calculate dynamic nameGap for non-horizontal charts when label rotation is applied
      const axisLabelRotation = it.axisLabel?.rotate || 0;
      const axisLabelWidth = it.axisLabel?.width || 120;
      const axisLabelFontSize = showAxisLabel ? 12 : 10;
      const axisLabelMargin = showAxisLabel ? 8 : 0;

      const dynamicNameGap = isHorizontalChart
        ? yAxisNameGap
        : calculateDynamicNameGap(
            axisLabelRotation,
            axisLabelWidth,
            axisLabelFontSize,
            25,
            axisLabelMargin,
          );

      it.axisTick.length = showAxisLabel ? 5 : 0;
      it.nameGap = showAxisLabel ? dynamicNameGap : 0;
      it.axisLabel.margin = axisLabelMargin;
      it.axisLabel.fontSize = axisLabelFontSize;
      it.nameTextStyle.fontSize = 12;
      it.axisLabel.show = showAxisLabel;

      if (!showAxisLabel) it.name = "";
    });
  };

  const updateTrellisConfig = () => {
    try {
      if (!chartPanelRef?.value) {
        throw new Error("Chart panel reference is not available");
      }

      // Validate panel dimensions
      if (chartPanelRef.value.offsetWidth <= 0 || chartPanelRef.value.offsetHeight <= 0) {
        throw new Error("Invalid panel dimensions");
      }

      if (!options.series?.length) {
        return;
      }

      const yAxisNameGap = getYAxisNameGap();

      // If the trellis layout is custom, we need to calculate the number of columns in panel
      let customCols = -1;
      if (
        panelSchema.config.trellis?.layout === "custom" &&
        panelSchema.config.trellis?.num_of_columns
      ) {
        if (panelSchema.config.trellis.num_of_columns <= 0) {
          throw new Error("Number of columns must be positive");
        }

        customCols = panelSchema.config.trellis?.num_of_columns;
      }

      if (panelSchema.config.trellis?.layout === "vertical") {
        customCols = 1;
      }

      // When group_by_y_axis is enabled, create separate charts for each breakdown category,
      // with each chart containing multiple series (one per y-axis metric)
      const group_by_y_axis = panelSchema.config.trellis?.group_by_y_axis;

      // Calculate grid layout for trellis charts
      const {
        gridData,
        labelGap: valueLabelGap,
        tickFormat,
        fit,
        narrowedPlots,
      } = layOutCells(
        group_by_y_axis
          ? new Set(options.series.map((series: any) => series.originalSeriesName)).size
          : options.series.length,
        customCols,
        Boolean(group_by_y_axis),
        yAxisNameGap,
      );

      options.grid = gridData.gridArray;

      chartPanelStyle.height = gridData.panelHeight + "px";

      // Update axes configuration for trellis layout
      options.xAxis = options.xAxis.slice(0, 1);
      options.yAxis = [options.yAxis];

      options.title = [];

      // A narrow cell's plot alone is too short for its title, so the title also spans the room on its left.
      const titleShifts = gridData.gridArray.map((_, index) =>
        fit === "full"
          ? 0
          : trellisTitleShift(valueLabelGap, trellisCellLabelRoom(gridData, index)),
      );

      // Store original series
      const originalSeries = [...options.series];
      options.series = [];

      let seriesUniqueIndex = 0;

      // Configure each series with its corresponding grid index
      originalSeries.forEach((series: any, index: number) => {
        let gridIndex = index;
        let existingSeriesIndex = -1;
        if (group_by_y_axis) {
          // Find if there's already a series with the same originalSeriesName
          existingSeriesIndex = options.series.findIndex(
            (existingSeries: any) =>
              existingSeries.originalSeriesName === series.originalSeriesName,
          );

          // Use existing gridIndex if found, otherwise use current index
          gridIndex =
            existingSeriesIndex !== -1
              ? options.series[existingSeriesIndex].gridIndex
              : seriesUniqueIndex++;
        }
        // Add the original series
        const updatedSeries = {
          ...series,
          xAxisIndex: gridIndex,
          yAxisIndex: gridIndex,
          gridIndex: gridIndex,
          zlevel: SERIES_ZLEVEL,
        };
        options.series.push(updatedSeries);

        if (existingSeriesIndex === -1) {
          options.series.push({
            type: "line",
            xAxisIndex: gridIndex,
            yAxisIndex: gridIndex,
            gridIndex: gridIndex,
            data: [[convertedTimeStampToDataFormat, null]],
            markArea: getSeriesMarkArea(),
            markLine: getAnnotationMarkLine(),
            zlevel: 1,
          });
        }

        if (gridIndex > 0 && existingSeriesIndex === -1) {
          options.xAxis.push({
            ...deepCopy(options.xAxis[0]),
            gridIndex: gridIndex,
          });
          options.yAxis.push({
            ...deepCopy(options.yAxis[0]),
            gridIndex: gridIndex,
          });
        }

        // Add title for each chart
        if (existingSeriesIndex === -1) {
          const titleShift = titleShifts[gridIndex];
          options.title.push({
            text:
              group_by_y_axis && series.originalSeriesName !== undefined
                ? breakdownValueLabel(series.originalSeriesName)
                : series.name,
            textStyle: {
              fontSize: 12,
              width:
                parseInt(gridData.gridArray[gridIndex].width) *
                  (chartPanelRef.value.offsetWidth / 100) -
                8 +
                titleShift,
              overflow: "truncate",
              ellipsis: "...",
            },
            top:
              parseFloat(gridData.gridArray[gridIndex].top) -
              (20 / (gridData.panelHeight as number)) * 100 +
              "%",
            left: titleShift
              ? `${parseFloat(gridData.gridArray[gridIndex].left) - (titleShift / chartPanelRef.value.offsetWidth) * 100}%`
              : gridData.gridArray[gridIndex].left,
          });
        }
      });

      // The converter gets no variable values, so variables in the panel's empty text stay unresolved.
      const noDataText = resolveNoDataText(panelSchema.config, null) ?? gt("panel.noData");
      gridData.gridArray.forEach((cell, index) => {
        if (!trellisCellExtent(options.series, "yAxisIndex", index)) {
          options.title.push(
            noDataTitle(noDataText, cell, titleShifts[index], chartPanelRef.value.offsetWidth),
          );
        }
      });

      updateYAxisOption(valueLabelGap, gridData, tickFormat, fit);
      updateXAxisOption(yAxisNameGap, gridData);
      timeLabelFit = fit === "inside" ? "plot" : narrowedPlots ? "gap" : "none";

      options.legend.show = false;
    } catch (err: any) {
      console.error("Trellis configuration failed:", {
        error: err?.message,
        code: err?.code,
        details: err?.details,
      }); // Fallback to default single grid configuration
      options.grid = defaultGrid;
      options.xAxis = options.xAxis.slice(0, 1);
      options.yAxis = [options.yAxis];

      // Set default chartPanelStyle height
      chartPanelStyle.height = chartPanelRef.value.offsetHeight + "px";
    }
  };

  // Half the gap to the nearest plot in the same row on each side; a row's outer edges stay unbounded.
  const neighbourOverhang = (index: number, panelWidth: number): PlotOverhang => {
    const cell = options.grid[index];
    const [left, top] = [parseFloat(cell.left), parseFloat(cell.top)];
    const right = left + parseFloat(cell.width);
    const gaps = { left: Infinity, right: Infinity };
    options.grid.forEach((other: any, otherIndex: number) => {
      if (otherIndex === index || Math.abs(parseFloat(other.top) - top) > 0.01) return;
      const otherLeft = parseFloat(other.left);
      const otherRight = otherLeft + parseFloat(other.width);
      if (otherRight <= left) gaps.left = Math.min(gaps.left, left - otherRight);
      if (otherLeft >= right) gaps.right = Math.min(gaps.right, otherLeft - right);
    });
    return { left: (gaps.left * panelWidth) / 200, right: (gaps.right * panelWidth) / 200 };
  };

  // Cells one gap apart let a time label near a cell edge meet the next cell's, so after the time
  // conversion a label shows only within its plot, or its half of the gap in a widened shared layout.
  const fitTimeAxisLabels = () => {
    if (timeLabelFit === "none") return;
    const panelWidth = chartPanelRef.value.offsetWidth;
    options.xAxis.forEach((axis: any, index: number) => {
      if (axis.type !== "time" || !axis.axisLabel?.show || axis.axisLabel.rotate) return;
      const series = options.series.filter((item: any) => item.xAxisIndex === index);
      const [lo, hi] = timeAxisExtent(axis, series);
      if (!(hi > lo)) return;
      const cellIndex = axis.gridIndex ?? index;
      const plotWidth = (parseFloat(options.grid[cellIndex].width) * panelWidth) / 100;
      axis.axisLabel.formatter = fitTimeLabel(
        lo,
        hi,
        plotWidth,
        axis.axisLabel.fontSize ?? 12,
        timeLabelFit === "gap" ? neighbourOverhang(cellIndex, panelWidth) : undefined,
      );
    });
  };

  return {
    updateTrellisConfig,
    getYAxisNameGap,
    updateYAxisOption,
    updateXAxisOption,
    fitTimeAxisLabels,
  };
}
