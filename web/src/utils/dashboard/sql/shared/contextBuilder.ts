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

import { formatUnitValue, getUnitValue } from "../../convertDataIntoUnitValue";
import { formatAxisTickValue } from "../../axisTickFormat";
import {
  calculateWidthText,
  calculateDynamicNameGap,
  calculateNiceTickValues,
  calculateRotatedLabelBottomSpace,
  X_AXIS_TICK_LABEL_BAND,
} from "../../chartDimensionUtils";
import { ColorModeWithoutMinMax, getSQLMinMaxValue, getGridLineStyle } from "../../colorPalette";
import { getDataValue } from "../../aliasUtils";
import { getAxisLabel } from "../../fieldLabel";
import {
  createBaseLegendConfig,
  getChartDimensions,
  calculateChartDimensions,
  calculatePieChartRadius,
} from "../../legendConfiguration";
import {
  chartAxisLine,
  chartAxisTextColor,
  chartColor,
  dataZoomBrushStyle,
} from "@/utils/chartTheme";
import { getPropsByChartTypeForSeries } from "../../sqlChartSeriesProps";
import {
  NULL_BREAKDOWN_VALUE,
  breakdownValueLabel,
  categoryAxisLabel,
  processData,
} from "../../sqlProcessData";
import { isTimeSeries, isTimeStamp } from "../../dateTimeUtils";
import { fillMissingValues } from "../../sqlMissingValueFiller";
import { buildDataLookupMap, createSeriesBuilders } from "./seriesBuilder";
import { createTrellisHelpers } from "./trellisConfig";
import { type SQLContext } from "./types";
import { escapeHtml } from "@/utils/html";
import { createSeriesOverrideLookup } from "../../seriesOverrides";
import { sortTooltipParams } from "../../tooltipSort";
import { tooltipPointValue } from "../../cartesianOptions";
import { stackTotalRows } from "../../stackTotals";

/**
 * Finds the largest label in the given data array.
 */
export const largestLabel = (data: any) => {
  const largestlabel = data.reduce((largest: any, label: any) => {
    return label?.toString().length > largest?.toString().length ? label : largest;
  }, "");

  return largestlabel;
};

/**
 * Builds the complete SQLContext for a given set of raw inputs — axis-key
 * extraction, data processing, base-options construction, and helper-function
 * creation.
 *
 * @returns The fully populated SQLContext, or `null` if the input is invalid.
 */
export function buildSQLContext(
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
): SQLContext | null {
  // Set gridlines visibility based on config.show_gridlines (default: true)
  const showGridlines =
    panelSchema?.config?.show_gridlines !== undefined ? panelSchema.config.show_gridlines : true;
  const gridLineStyle = getGridLineStyle(store.state.theme);
  const extras: any = {};

  // if no data than return it
  if (
    !Array.isArray(searchQueryData) ||
    searchQueryData.length === 0 ||
    !searchQueryData[0] ||
    !panelSchema.queries[0].fields.x ||
    !panelSchema.queries[0].fields.y
  ) {
    return null;
  }

  // get the x axis key
  const getXAxisKeys = () => {
    return panelSchema?.queries[0]?.fields?.x?.length
      ? panelSchema?.queries[0]?.fields?.x.map((it: any) => it.alias)
      : [];
  };

  // get the y axis key
  const getYAxisKeys = () => {
    return panelSchema?.queries[0]?.fields?.y?.length
      ? panelSchema?.queries[0]?.fields?.y.map((it: any) => it.alias)
      : [];
  };

  // get the z axis key
  const getZAxisKeys = () => {
    return panelSchema?.queries[0]?.fields?.z?.length
      ? panelSchema?.queries[0]?.fields?.z.map((it: any) => it.alias)
      : [];
  };

  // get the breakdown key
  const getBreakDownKeys = () => {
    return panelSchema?.queries[0]?.fields?.breakdown?.length
      ? panelSchema?.queries[0]?.fields?.breakdown.map((it: any) => it.alias)
      : [];
  };

  // Step 1: Get the X-Axis key
  const xAxisKeys = getXAxisKeys();

  // Step 2: Get the Y-Axis key
  const yAxisKeys = getYAxisKeys();

  const zAxisKeys = getZAxisKeys();

  const breakDownKeys = getBreakDownKeys();

  const getMarkLineData = (panelSchema: any) => {
    return (
      panelSchema?.config?.mark_line?.map((markLine: any) => {
        return {
          name: markLine.name,
          type: markLine.type,
          xAxis: markLine.type == "xAxis" ? markLine.value : null,
          yAxis: markLine.type == "yAxis" ? markLine.value : null,
          label: {
            // The alert preview passes show_label:false — its lines are
            // colour-coded, and a text label clips at the chart top.
            show: markLine.show_label !== false,
            formatter: markLine.label_formatter ?? (markLine.name ? "{b}:{c}" : "{c}"),
            position: "insideEndTop",
          },
          ...(markLine.color ? { lineStyle: { color: markLine.color } } : {}),
        };
      }) ?? []
    );
  };

  const noValueConfigOption = panelSchema?.config?.no_value_replacement ?? "";

  const processedData = processData(
    searchQueryData,
    panelSchema,
    store,
    yAxisKeys,
    breakDownKeys,
    xAxisKeys,
    extras,
  );

  const missingValueData = fillMissingValues(
    processedData,
    panelSchema,
    resultMetaData,
    metadata,
    xAxisKeys,
    yAxisKeys,
    zAxisKeys,
    breakDownKeys,
    noValueConfigOption,
    loading,
  );

  const hasTimestampField = panelSchema.queries[0].fields?.x?.some(
    (it: { args?: { value?: { field?: string } }[]; aggregationFunction?: string }) =>
      it?.args?.[0]?.value?.field === store.state?.zoConfig?.timestamp_column ||
      ["histogram", "date_bin"].includes(it.aggregationFunction ?? ""),
  );

  const isMissing = (value: unknown) => value === null || value === undefined;

  const timeLikeXSample = (missingValueData ?? [])
    .map((item: Record<string, unknown>) => getDataValue(item, xAxisKeys[0]))
    .filter((value: unknown) => !isMissing(value))
    .slice(0, 20);

  // A time axis has no NULL bucket, and an x column empty in every row is a wrong alias, not a NULL group.
  const keepNullXRows =
    !hasTimestampField &&
    timeLikeXSample.length > 0 &&
    !isTimeSeries(timeLikeXSample) &&
    !isTimeStamp(timeLikeXSample, null);

  const xAxisCategoryKey = (value: unknown) => (isMissing(value) ? NULL_BREAKDOWN_VALUE : value);

  const xAxisCategory = categoryAxisLabel;

  const getAxisRows = (): Record<string, unknown>[] =>
    missingValueData?.filter((item: Record<string, unknown>) => {
      return (
        (keepNullXRows || xAxisKeys.every((key: string) => !isMissing(getDataValue(item, key)))) &&
        // some, not every: one null y must not erase the row, its x category and the other series
        (!yAxisKeys.length ||
          yAxisKeys.some((key: string) => !isMissing(getDataValue(item, key)))) &&
        breakDownKeys.every((key: string) => !isMissing(getDataValue(item, key)))
      );
    }) || [];

  // Read every row, since a row with a NULL x value may omit the key that the first row is read for.
  const getRawAxisDataFromKey = (key: string | undefined): unknown[] =>
    key === undefined || key === null
      ? []
      : getAxisRows().map((obj: Record<string, unknown>) => getDataValue(obj, key));

  // get the axis data using key
  const getAxisDataFromKey = (key: string) => {
    const result = getRawAxisDataFromKey(key);
    return xAxisKeys.includes(key) ? result.map(xAxisCategory) : result;
  };

  const getXAxisCategoryKeys = () =>
    getAxisRows().map((row: Record<string, unknown>) =>
      xAxisCategoryKey(getDataValue(row, xAxisKeys[0])),
    );

  const convertedTimeStampToDataFormat = new Date(
    annotations?.value?.[0]?.start_time / 1000,
  ).toString();

  /**
   * Returns the pie chart radius that accounts for legend space
   * @param {any[]} seriesData - The series data for legend calculation
   * @returns {number} - the radius percentage
   */
  const getPieChartRadius = (seriesData: any[] = []) => {
    // Get chart dimensions from chartPanelRef
    const dimensions = getChartDimensions(chartPanelRef);

    // Calculate available dimensions using our centralized helper function
    const chartDimensions = calculateChartDimensions(
      panelSchema,
      dimensions.chartWidth,
      dimensions.chartHeight,
      seriesData,
    );

    // Use the optimized pie chart radius calculation
    const radius = calculatePieChartRadius(
      panelSchema,
      chartDimensions.availableWidth,
      chartDimensions.availableHeight,
      dimensions.chartWidth,
      dimensions.chartHeight,
    );

    return radius;
  };

  const legendConfig = createBaseLegendConfig(panelSchema, hoveredSeriesState);

  const seriesOverrides = createSeriesOverrideLookup(panelSchema?.config, () => options.series);

  const isHorizontalChart = panelSchema.type === "h-bar" || panelSchema.type === "h-stacked";

  const defaultGrid = {
    containLabel: true,
    left: "10%",
    right: "10%",
    top: "15%",
    bottom: "15%",
  };

  const [min, max] = getSQLMinMaxValue(yAxisKeys, missingValueData);

  // Predict the exact y-axis ticks (mirrors ECharts' nice-interval algo) to
  // measure the widest label and extend decimals when ticks would collide.
  const getYAxisTickInfo = (): {
    decimals: number;
    widestLabelWidth: number;
    step?: number;
  } => {
    const configured = panelSchema?.config?.decimals ?? 2;
    const format = (v: number, decimals: number) =>
      formatUnitValue(
        getUnitValue(v, panelSchema?.config?.unit, panelSchema?.config?.unit_custom, decimals),
      );
    try {
      const usesStackExtent =
        (panelSchema?.type === "stacked" || panelSchema?.type === "area-stacked") &&
        (breakDownKeys?.length ?? 0) > 0;
      // stacked extent = the largest per-bucket SUM (what ECharts stacks to),
      // not the sum of per-series maxima that peak in different buckets
      let hi = Number.isFinite(max) ? max : 0;
      if (usesStackExtent) {
        const sums: Record<string, number> = {};
        for (const row of missingValueData ?? []) {
          const bucket = String(getDataValue(row, xAxisKeys[0]));
          const v = Number(getDataValue(row, yAxisKeys[0]));
          if (Number.isFinite(v)) sums[bucket] = (sums[bucket] ?? 0) + v;
        }
        for (const k in sums) if (sums[k] > hi) hi = sums[k];
      }
      const cfgMin = panelSchema?.config?.y_axis_min;
      const cfgMax = panelSchema?.config?.y_axis_max;
      const hasCfgMin = cfgMin !== null && cfgMin !== undefined;
      const hasCfgMax = cfgMax !== null && cfgMax !== undefined;
      const dataMin = Number.isFinite(min) ? min : 0;
      const lo = hasCfgMin ? Math.min(cfgMin, dataMin) : Math.min(0, dataMin);
      hi = hasCfgMax ? Math.max(cfgMax, hi) : Math.max(0, hi);

      const minInterval = Number(panelSchema?.config?.y_axis_min_interval);
      const ticks = calculateNiceTickValues(
        lo,
        hi,
        5,
        Number.isFinite(minInterval) && !isHorizontalChart ? minInterval : 0,
      );
      if (!ticks?.length) throw new Error("no ticks");

      let decimals = configured;
      if (ticks.length > 1) {
        const toDisplay = (v: number) => {
          const u = getUnitValue(v, panelSchema?.config?.unit, panelSchema?.config?.unit_custom, 8);
          return { n: parseFloat(u?.value), unit: u?.unit };
        };
        const a = toDisplay(ticks[ticks.length - 2]);
        const b = toDisplay(ticks[ticks.length - 1]);
        // different unit tiers (e.g. KB vs MB) — precision analysis n/a
        if (a?.unit === b?.unit) {
          const interval = Math.abs(b.n - a.n);
          if (Number.isFinite(interval) && interval > 0) {
            decimals = Math.min(Math.max(configured, Math.ceil(-Math.log10(interval))), 8);
          }
        }
      }

      // include one extra interval tick — if the extent estimate runs a
      // hair short, ECharts' real top tick is still measured
      const interval = ticks.length > 1 ? ticks[1] - ticks[0] : 0;
      const candidates = interval > 0 ? [...ticks, ticks[ticks.length - 1] + interval] : ticks;
      const widestLabelWidth = Math.max(
        ...candidates.map((v: number) => calculateWidthText(format(v, decimals))),
      );
      // A log axis ticks by powers, so this linear step says nothing about it.
      const isLog = panelSchema?.config?.y_axis_scale === "log";
      return { decimals, widestLabelWidth, step: interval > 0 && !isLog ? interval : undefined };
    } catch {
      return {
        decimals: configured,
        widestLabelWidth: calculateWidthText(format(Number.isFinite(max) ? max : 0, configured)),
      };
    }
  };
  const {
    decimals: yAxisTickDecimals,
    widestLabelWidth: widestYAxisTickLabel,
    step: yAxisTickStep,
  } = getYAxisTickInfo();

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

  // Drop the x-axis name on panels too short to fit labels + name + plot.
  const panelHeightPx = chartPanelRef?.value?.offsetHeight ?? 0;
  const xAxisNameFits = !panelHeightPx || panelHeightPx >= 150;

  const axisLabelOf = (field: any) => getAxisLabel(field, panelSchema?.config);

  const hasXAxisName = xAxisNameFits && axisLabelOf(panelSchema?.queries?.[0]?.fields?.x?.[0]);

  // Drop the y-axis name on panels too narrow for name inset (36) + labels +
  // right margin (20) + a usable plot (~84); below that ECharts squeezes the
  // labels over the name regardless of nameGap.
  const panelWidthPx = chartPanelRef?.value?.offsetWidth ?? 0;
  const yAxisNameFits = !panelWidthPx || panelWidthPx >= widestYAxisTickLabel + 140;

  const hasYAxisName =
    yAxisNameFits &&
    panelSchema?.queries?.[0]?.fields?.y?.length == 1 &&
    axisLabelOf(panelSchema?.queries?.[0]?.fields?.y?.[0]);

  // Calculate additional spacing needed for rotated labels
  // Skip rotation for time-based x-axis and horizontal chart types (h-bar, h-stacked)
  // For horizontal charts, labels should always be at 0 degrees (not rotated)
  let labelRotation =
    hasTimestampField || isHorizontalChart ? 0 : panelSchema.config?.axis_label_rotate || 0;
  let labelWidth =
    hasTimestampField || isHorizontalChart ? 0 : panelSchema.config?.axis_label_truncate_width || 0;

  // If truncate width is not set and not time-based/horizontal, calculate the actual max width from data
  if (!hasTimestampField && !isHorizontalChart && labelWidth === 0 && xAxisKeys.length > 0) {
    const longestLabelStr = largestLabel(getAxisDataFromKey(xAxisKeys[0]));
    // eslint-disable-next-line local/no-hardcoded-px -- must match `labelFontSize` below, which ECharts paints axis labels at as a literal CSS px that never scales with the root; rem here would over-reserve nameGap
    labelWidth = calculateWidthText(longestLabelStr, "12px");
  } else if (!hasTimestampField && !isHorizontalChart && labelWidth === 0) {
    labelWidth = 120; // Fallback
  }

  const labelFontSize = 12;
  const labelMargin = 10;

  // Calculate the section height (nameGap) upfront so we can use it for bottom spacing
  // Skip rotation-based calculations for horizontal charts and time-based axes.
  // nameGap is the distance from the axis line to the (middle-anchored) axis name.
  // The tick labels occupy ~22px below the axis line (labelMargin 10 + fontSize 12),
  // so a gap of 25 placed the bold axis name on top of the labels (and, with a bottom
  // legend, on top of the legend). Use 35 so the name sits clearly below the labels —
  // matching `calculateDynamicNameGap`'s own formula (labelHeight + margin + buffer).
  const dynamicXAxisNameGap =
    hasTimestampField || isHorizontalChart
      ? 35
      : calculateDynamicNameGap(labelRotation, labelWidth, labelFontSize, 25, labelMargin);

  // Additional bottom space is only needed for non-horizontal, non-time-based charts
  const additionalBottomSpace =
    hasTimestampField || isHorizontalChart
      ? 0
      : calculateRotatedLabelBottomSpace(
          labelRotation,
          labelWidth,
          labelFontSize,
          !!hasXAxisName,
          dynamicXAxisNameGap,
        );

  const axisWidth = panelSchema.config?.axis_width;
  const axisWidthSet = axisWidth !== null && axisWidth !== undefined;
  const reserveYLabelLeft = !isHorizontalChart && !hasYAxisName && !axisWidthSet;

  // Without containLabel the tick-label band only covers one unrotated line, so a rotated
  // label's extra height is reserved here or it runs into a bottom legend.
  const rotatedLabelExtraSpace =
    reserveYLabelLeft && !hasXAxisName && labelRotation !== 0 && xAxisKeys.length > 0
      ? (() => {
          const rotationInRadians = (Math.abs(labelRotation) * Math.PI) / 180;
          // eslint-disable-next-line local/no-hardcoded-px -- must match `labelFontSize`, which ECharts paints axis labels at as a literal CSS px
          const labelFont = "12px";
          const measured = calculateWidthText(
            largestLabel(getAxisDataFromKey(xAxisKeys[0])),
            labelFont,
          );
          const rotatedHeight =
            Math.min(labelWidth, measured, 120) * Math.sin(rotationInRadians) +
            labelFontSize * Math.cos(rotationInRadians);
          return Math.max(0, Math.ceil(rotatedHeight - labelFontSize));
        })()
      : 0;

  const horizontalCategoryLabelWidth = isHorizontalChart
    ? Math.min(calculateWidthText(largestLabel(getAxisDataFromKey(xAxisKeys?.[0]))), 120)
    : 0;
  const reserveHorizontalYName = isHorizontalChart && !!hasXAxisName && !axisWidthSet;

  const options: any = {
    backgroundColor: "transparent",
    legend: legendConfig,
    grid: {
      containLabel:
        reserveYLabelLeft || reserveHorizontalYName ? false : axisWidthSet ? false : true,
      left: reserveYLabelLeft
        ? widestYAxisTickLabel + 12
        : reserveHorizontalYName
          ? horizontalCategoryLabelWidth + 26
          : isHorizontalChart
            ? (axisWidth ?? 15)
            : hasYAxisName
              ? (axisWidth ?? 30)
              : 5,
      right: 20,
      top: 12,
      bottom:
        (hasXAxisName
          ? (() => {
              // Reserve enough vertical space below the plot for the tick labels, the
              // axis name (`nameGap` 35) and — when a horizontal legend is shown — the
              // legend row beneath it. Measured ideal is roughly `nameGap + 20` for the
              // containLabel case (labels are reserved inside the grid box, so only the
              // name needs to clear the bottom-anchored legend); the earlier values left
              // the name overlapping the legend, and over-padding leaves a visible gap.
              const baseBottom =
                legendConfig.orient === "horizontal" && panelSchema.config?.show_legends
                  ? panelSchema.config?.axis_width == null
                    ? 55
                    : 75
                  : panelSchema.config?.axis_width == null
                    ? 30
                    : 50;
              // When an x-axis name is present, `nameGap` already reserves space
              // between rotated labels and the axis name. Adding `additionalBottomSpace`
              // here causes double-counting and extra blank space beneath the axis
              // name. Only return the base bottom in this case.
              return baseBottom;
            })()
          : (() => {
              // A bottom legend needs its row reserved even without an
              // x-axis name, or it draws over the plot and tick labels.
              const baseBottom =
                legendConfig.orient === "horizontal" && panelSchema.config?.show_legends
                  ? 30
                  : legendConfig.orient === "vertical" && panelSchema.config?.show_legends
                    ? 0
                    : breakDownKeys.length > 0
                      ? 25
                      : 0;
              return baseBottom + additionalBottomSpace + rotatedLabelExtraSpace;
            })()) + (reserveYLabelLeft || reserveHorizontalYName ? X_AXIS_TICK_LABEL_BAND : 0),
    },
    tooltip: {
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
        "max-height: 200px; overflow: auto; max-width: 400px; user-select: text; scrollbar-width: thin; scrollbar-color: rgba(128,128,128,0.5) transparent; border-radius: 8px !important; box-shadow: 0 4px 16px rgba(0,0,0,0.12) !important;",
      axisPointer: {
        type: "cross",
        label: {
          show: true,
          fontsize: 12,
          precision: panelSchema.config?.decimals,
          backgroundColor: chartColor("--color-chart-crosshair-bg"),
          formatter: function (params: any) {
            try {
              let lineBreaks = "";
              if (panelSchema.type === "h-bar" || panelSchema.type === "h-stacked") {
                if (params?.axisDimension == "x")
                  return formatUnitValue(
                    getUnitValue(
                      params?.value,
                      panelSchema.config?.unit,
                      panelSchema.config?.unit_custom,
                      panelSchema.config?.decimals,
                    ),
                  );

                //we does not required any linebreaks for h-stacked because we only use one x axis
                if (panelSchema.type === "h-stacked") return params?.value?.toString();
                for (
                  let i = 0;
                  i < xAxisKeys.length + breakDownKeys.length - params?.axisIndex - 1;
                  i++
                ) {
                  lineBreaks += " \n \n";
                }
                params.value = params?.value?.toString();
                return `${lineBreaks}  ${params?.value}`;
              }
              if (params?.axisDimension == "y")
                return formatUnitValue(
                  getUnitValue(
                    params?.value,
                    panelSchema.config?.unit,
                    panelSchema.config?.unit_custom,
                    panelSchema.config?.decimals,
                  ),
                );
              for (
                let i = 0;
                i < xAxisKeys.length + breakDownKeys.length - params?.axisIndex - 1;
                i++
              ) {
                lineBreaks += " \n \n";
              }
              params.value = params?.value?.toString();
              return `${lineBreaks}  ${params?.value}`;
            } catch (error) {
              return params?.value?.toString() ?? "";
            }
          },
        },
      },
      formatter: function (name: any) {
        try {
          // show tooltip for hovered panel only for other we only need axis so just return empty string
          if (
            hoveredSeriesState?.value &&
            panelSchema.id &&
            hoveredSeriesState?.value?.panelId != panelSchema.id
          )
            return "";
          if (name?.length == 0) return "";

          sortTooltipParams(name, panelSchema?.config, (it: any) => tooltipPointValue(it.value));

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
            // if value is not null, show in tooltip
            if (it.value != null) {
              // check if the series is the current series being hovered
              // if have than bold it
              if (it?.seriesName == hoveredSeriesState?.value?.hoveredSeriesName)
                hoverText.push(
                  `<strong>${it.marker} ${escapeHtml(seriesOverrides.displayName(it.seriesName))} : ${escapeHtml(
                    seriesOverrides.formatValue(tooltipPointValue(it.value), it.seriesName),
                  )} </strong>`,
                );
              // else normal text
              else
                hoverText.push(
                  `${it.marker} ${escapeHtml(seriesOverrides.displayName(it.seriesName))} : ${escapeHtml(
                    seriesOverrides.formatValue(tooltipPointValue(it.value), it.seriesName),
                  )}`,
                );
            }
          });

          const totals = stackTotalRows(
            panelSchema.type,
            name,
            options.series,
            seriesOverrides,
            (it: any) => it.value,
          );
          return `${escapeHtml(name?.[0]?.name)} <br/> ${[...totals, ...hoverText].join("<br/>")}`;
        } catch (error) {
          return "";
        }
      },
    },
    xAxis: [...xAxisKeys, ...breakDownKeys]?.map((key: any, index: number) => {
      const data =
        index < xAxisKeys.length
          ? getAxisDataFromKey(key)
          : (getAxisDataFromKey(key) as string[]).map(breakdownValueLabel);

      //unique value index array
      const arr: any = [];
      for (let i = 0; i < data.length; i++) {
        if (i == 0 || data[i] != data[i - 1]) arr.push(i);
      }

      // Breakdowns repeat each x value per group, breaking ECharts' auto
      // interval — show every K-th unique value with a measured pixel gap.
      const xPlotWidthPx = Math.max(80, panelWidthPx - 80);
      const sampleXLabel = String(data?.[arr?.[arr.length - 1]] ?? "");
      const xLabelPxWithGap = calculateWidthText(sampleXLabel) + 8;
      const showEveryKthLabel = Math.max(
        1,
        Math.ceil(xLabelPxWithGap / (xPlotWidthPx / Math.max(1, arr.length))),
      );
      const shownLabelIndexes = new Set(
        arr.filter((_: any, j: number) => j % showEveryKthLabel === 0),
      );

      // Use 0 for rotation and width if time-based field or horizontal chart
      const labelRotation =
        hasTimestampField || isHorizontalChart ? 0 : panelSchema.config?.axis_label_rotate || 0;
      // A panel that measured its own labels passes the width; the longest string is not always the widest.
      const labelWidth = isHorizontalChart
        ? Math.min(
            panelSchema.config?.category_label_width ?? calculateWidthText(largestLabel(data)) + 2,
            120,
          )
        : hasTimestampField
          ? 120
          : panelSchema.config?.axis_label_truncate_width || 120;
      const labelMargin = 10;

      return {
        type: "category",
        position: panelSchema.type == "h-bar" ? "left" : "bottom",
        // inverse data for h-stacked and h-bar
        inverse: ["h-stacked", "h-bar"].includes(panelSchema.type),
        name: index == 0 ? hasXAxisName || "" : "",
        label: {
          show: panelSchema.config?.label_option?.position != null,
          position: panelSchema.config?.label_option?.position || "None",
          rotate: panelSchema.config?.label_option?.rotate || 0,
        },
        nameLocation: "middle",
        nameGap: dynamicXAxisNameGap,
        nameTextStyle: {
          color: chartAxisTextColor(),
          fontWeight: "bold",
          fontSize: 14,
        },
        axisLabel: {
          color: chartAxisTextColor(),
          fontSize: 12,
          interval:
            panelSchema.type == "h-stacked"
              ? "auto"
              : index == xAxisKeys.length + breakDownKeys.length - 1
                ? panelSchema.config?.axis_label_show_all
                  ? 0
                  : "auto"
                : function (i: any) {
                    return shownLabelIndexes.has(i);
                  },
          overflow: index == xAxisKeys.length + breakDownKeys.length - 1 ? "none" : "truncate",
          // hide axis label if overlaps
          hideOverlap: true,
          width: labelWidth,
          margin: labelMargin,
          rotate: labelRotation,
        },
        splitLine: {
          show: false,
          lineStyle: gridLineStyle,
        },
        axisLine: {
          show: searchQueryData?.every((it: any) => it.length == 0)
            ? true
            : (panelSchema.config?.axis_border_show ?? true),
          lineStyle: { color: chartAxisLine() },
        },
        axisTick: {
          show: xAxisKeys.length + breakDownKeys.length == 1 ? false : true,
          align: "left",
          alignWithLabel: false,
          length: 5,
          interval:
            panelSchema.type == "h-stacked"
              ? "auto"
              : function (i: any) {
                  return shownLabelIndexes.has(i);
                },
        },
        data: data,
      };
    }),
    yAxis: {
      type: "value",
      name: hasYAxisName || "",
      nameLocation: "middle",
      min: getFinalAxisValue(panelSchema.config.y_axis_min, min, true),
      max: getFinalAxisValue(panelSchema.config.y_axis_max, max, false),
      nameGap: (isHorizontalChart ? horizontalCategoryLabelWidth : widestYAxisTickLabel) + 10,
      nameTextStyle: {
        color: chartAxisTextColor(),
        fontWeight: "bold",
        fontSize: 14,
      },
      nameTruncate: {
        maxWidth: chartPanelRef?.value?.offsetHeight
          ? Math.max(30, chartPanelRef.value.offsetHeight - 60)
          : 1000,
        ellipsis: "..",
      },
      axisLabel: {
        color: chartAxisTextColor(),
        fontSize: 12,
        hideOverlap: true,
        formatter: function (value: any) {
          try {
            return formatAxisTickValue(
              value,
              panelSchema?.config?.unit,
              panelSchema?.config?.unit_custom,
              yAxisTickDecimals,
              yAxisTickStep,
            );
          } catch (error) {
            return "";
          }
        },
      },
      splitLine: {
        show: showGridlines,
        lineStyle: gridLineStyle,
      },
      axisLine: {
        show: searchQueryData?.every((it: any) => it.length == 0)
          ? true
          : (panelSchema.config?.axis_border_show ?? false),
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
          yAxisIndex:
            panelSchema.config?.dataZoom &&
            Object.prototype.hasOwnProperty.call(panelSchema.config.dataZoom, "yAxisIndex")
              ? panelSchema.config?.dataZoom.yAxisIndex
              : "none",
        },
      },
    },
    series: [],
  };

  // Ensure gridlines visibility is set for all xAxis and yAxis (handles both array and object cases)
  if (options.xAxis) {
    (Array.isArray(options.xAxis) ? options.xAxis : [options.xAxis]).forEach(
      (axis: { splitLine: { show: boolean; lineStyle: unknown } }) => {
        // Gridlines run along the value axis only; the category axis draws none.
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

  const defaultSeriesProps = getPropsByChartTypeForSeries(panelSchema);

  // if color type is shades, continuous then required to calculate min and max for chart.
  let chartMin: any = Infinity;
  let chartMax: any = -Infinity;
  if (!Object.values(ColorModeWithoutMinMax).includes(panelSchema.config?.color?.mode)) {
    // if heatmap then get min and max from z axis sql data
    if (panelSchema.type == "heatmap") {
      // NOTE: Currently we do not support color options for heatmap
      // [chartMin, chartMax] = getSQLMinMaxValue(zAxisKeys, searchQueryData);
      chartMin = null;
      chartMax = null;
    } else {
      [chartMin, chartMax] = getSQLMinMaxValue(yAxisKeys, missingValueData);
    }
  }

  // Build the lookup map once for O(1) series data access
  const dataLookupMap = buildDataLookupMap(missingValueData, breakDownKeys, xAxisKeys);

  // Build series helpers (they close over options, missingValueData, etc.)
  const seriesHelpers = createSeriesBuilders({
    options,
    panelSchema,
    store,
    missingValueData,
    xAxisKeys,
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
  });

  // Build trellis helpers (they close over options, chartPanelRef, etc.)
  const trellisHelpers = createTrellisHelpers({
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
    getAnnotationMarkLine: seriesHelpers.getAnnotationMarkLine,
    getSeriesMarkArea: seriesHelpers.getSeriesMarkArea,
    largestLabel,
  });

  const ctx: SQLContext = {
    // Raw inputs
    panelSchema,
    searchQueryData,
    store,
    chartPanelRef,
    hoveredSeriesState,
    chartPanelStyle,
    annotations,
    metadata,
    resultMetaData,
    // Axis keys
    xAxisKeys,
    yAxisKeys,
    zAxisKeys,
    breakDownKeys,
    // Processed data
    missingValueData,
    extras,
    // Derived scalars
    showGridlines,
    hasTimestampField,
    isHorizontalChart,
    dynamicXAxisNameGap,
    convertedTimeStampToDataFormat,
    defaultSeriesProps,
    chartMin,
    chartMax,
    defaultGrid,
    // Mutable ECharts options
    options,
    // Closure-based helpers
    getAxisDataFromKey,
    getRawAxisDataFromKey,
    getSeries: seriesHelpers.getSeries,
    getAnnotationMarkLine: seriesHelpers.getAnnotationMarkLine,
    getSeriesMarkArea: seriesHelpers.getSeriesMarkArea,
    getPieChartRadius,
    updateTrellisConfig: trellisHelpers.updateTrellisConfig,
  };

  return ctx;
}
