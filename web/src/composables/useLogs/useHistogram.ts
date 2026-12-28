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

import { useStore } from "vuex";

import { searchState, type HistogramTitleParts } from "@/composables/useLogs/searchState";

import { BREAKDOWN_EMPTY_VALUE, INTERVAL_MAP, type IntervalMapKey } from "@/utils/logs/constants";

import { compareBreakdownCategories } from "@/utils/logs/breakdownOrder";

import { formatSizeFromMB, histogramDateTimezone } from "@/utils/zincutils";
import { formatLargeNumber } from "@/utils/formatters";

import { logsUtils } from "@/composables/useLogs/logsUtils";

import { raw, useI18nTyped, type I18nText } from "@/types/i18n";

export const useHistogram = () => {
  const store = useStore();
  const { t } = useI18nTyped();
  let { searchObj, notificationMsg, histogramMappedData, histogramResults, searchAggData } =
    searchState();

  const { fnParsedSQL, hasAggregation } = logsUtils();

  /**
   * The values behind the histogram summary. Single source for BOTH the title
   * sentence and SearchResult's result chips — the chips must never be derived
   * by parsing the rendered title, which breaks in any non-English locale.
   */
  const getHistogramTitleParts = (): HistogramTitleParts | null => {
    try {
      const currentPage = searchObj.data.resultGrid.currentPage - 1 || 0;
      const startCount = currentPage * searchObj.meta.resultGrid.rowsPerPage + 1;
      let endCount;

      let totalCount = Math.max(
        searchObj.data.queryResults.hits?.length,
        searchObj.data.queryResults.total,
      );

      if (!searchObj.meta.resultGrid.showPagination) {
        endCount = searchObj.data.queryResults.hits?.length;
        totalCount = searchObj.data.queryResults.hits?.length;
      } else {
        endCount = searchObj.meta.resultGrid.rowsPerPage * (currentPage + 1);
        if (
          currentPage >=
          (searchObj.communicationMethod === "streaming" || searchObj.meta.jobId != ""
            ? searchObj.data.queryResults?.pagination?.length
            : searchObj.data.queryResults.partitionDetail?.paginations?.length || 0) -
            1
        ) {
          endCount = Math.min(startCount + searchObj.meta.resultGrid.rowsPerPage - 1, totalCount);
        } else {
          endCount = searchObj.meta.resultGrid.rowsPerPage * (currentPage + 1);
        }
      }

      if (searchObj.meta.sqlMode && searchAggData.hasAggregation) {
        totalCount = searchAggData.total;
      }

      if (isNaN(totalCount)) {
        totalCount = 0;
      }

      if (isNaN(endCount)) {
        endCount = 0;
      }

      let plusSign: string = "";
      if (
        searchObj.data.queryResults?.partitionDetail?.partitions?.length > 1 &&
        endCount < totalCount &&
        searchObj.meta.showHistogram == false
      ) {
        plusSign = "+";
      }

      if (
        searchObj.communicationMethod === "streaming" &&
        endCount < totalCount &&
        !searchObj.meta.showHistogram
      ) {
        plusSign = "+";
      }

      // Live ticks fetch only the newest page and no count, so a full page means more events exist.
      if (
        Number(searchObj.meta.refreshInterval ?? 0) > 0 &&
        !searchObj.data.queryResults.aggs?.length &&
        (searchObj.data.queryResults.hits?.length ?? 0) >= searchObj.meta.resultGrid.rowsPerPage
      ) {
        plusSign = "+";
      }

      // A failed histogram leaves only the rows probe's page-plus-one total; code -1 means unavailable, not failed.
      if (
        searchObj.meta.showHistogram &&
        searchObj.data.histogram?.errorMsg &&
        searchObj.data.histogram?.errorCode !== -1 &&
        !searchObj.data.queryResults.aggs?.length &&
        endCount < totalCount
      ) {
        totalCount = endCount;
        plusSign = "+";
      }

      const scanSizeLabel =
        searchObj.data.queryResults.result_cache_ratio !== undefined &&
        searchObj.data.queryResults.result_cache_ratio > 0
          ? t("search.deltaScanSize")
          : t("search.scanSize");

      // `plusSign` is a data suffix ("1.2K+"), not copy, so it rides with the value.
      const parts: HistogramTitleParts = {
        start: startCount,
        end: endCount,
        total: formatLargeNumber(totalCount) + plusSign,
        took: searchObj.data.queryResults.took,
      };

      if (totalCount >= 1000) parts.totalExact = totalCount.toLocaleString() + plusSign;

      if (searchObj.meta.logsVisualizeToggle === "logs") {
        parts.scanLabel = scanSizeLabel;
        parts.scanSize = formatSizeFromMB(searchObj.data.queryResults.scan_size) + plusSign;
      }

      return parts;
    } catch (e: any) {
      console.error("Error while generating histogram title", e);
      return null;
    }
  };

  const getHistogramTitle = (): I18nText => {
    const parts = getHistogramTitleParts();
    if (!parts) {
      notificationMsg.value = t("search.histogramTitleError");
      return raw("");
    }

    const { start, end, total, took } = parts;
    if (parts.scanLabel !== undefined) {
      return t("search.histogramTitleWithScan", {
        start,
        end,
        total,
        took,
        scanLabel: parts.scanLabel,
        scanSize: parts.scanSize,
      });
    }
    return t("search.histogramTitle", { start, end, total, took });
  };

  const generateHistogramData = () => {
    try {
      const unparsed_x_data: any[] = [];
      const xData: number[] = [];
      const yData: number[] = [];

      const parsedSQL: any = fnParsedSQL();
      if (searchObj.meta.sqlMode && Object.prototype.hasOwnProperty.call(parsedSQL, "columns")) {
        hasAggregation(parsedSQL.columns);
      }

      if (
        Object.prototype.hasOwnProperty.call(searchObj.data.queryResults, "aggs") &&
        searchObj.data.queryResults.aggs
      ) {
        // Read the breakdown field returned by the backend.
        // When present, the histogram is rendered as a stacked bar chart grouped
        // by this field (e.g. "severity"). When absent, falls through to the
        // flat single-series path below.
        const breakdownField: string | null =
          searchObj.data.queryResults.histogram_breakdown_field ?? null;

        const hasBreakdown = !!breakdownField;

        if (hasBreakdown) {
          // --- Stacked breakdown path ---
          // Uses a composite key "timestamp|||category" so that the same
          // (timestamp, category) pair from different pages is merged correctly.
          const breakdownMap = new Map<
            string,
            { zo_sql_key: string; zo_sql_breakdown: string; zo_sql_num: number }
          >();

          // Collect every timestamp we know about — including zero-filled
          // skeleton entries that have no breakdown — so the x-axis matches
          // the full query range from the first render. Without this the chart
          // would appear to grow outward from the center as partitions stream in.
          const timestampSet = new Set<string>();

          // histogramResults holds only the zero-fill rows, which add timestamps and never a category
          histogramResults.value.forEach((item: any) => {
            if (item.zo_sql_key !== undefined && item.zo_sql_key !== null) {
              timestampSet.add(item.zo_sql_key);
            }
          });

          // Merge current page aggs into the map.
          searchObj.data.queryResults.aggs.forEach((item: any) => {
            if (item.zo_sql_key !== undefined && item.zo_sql_key !== null) {
              timestampSet.add(item.zo_sql_key);
            }
            // missing key, null and "" are all the NULL group; the two backend paths return it differently
            const cat = String(item.zo_sql_breakdown ?? BREAKDOWN_EMPTY_VALUE);
            const key = `${item.zo_sql_key}|||${cat}`;
            if (breakdownMap.has(key)) {
              breakdownMap.get(key)!.zo_sql_num += parseInt(item.zo_sql_num, 10);
            } else {
              breakdownMap.set(key, {
                ...item,
                zo_sql_breakdown: cat,
                zo_sql_num: parseInt(item.zo_sql_num, 10),
              });
            }
          });

          // Sorted unique timestamps (ISO strings sort lexicographically = chronologically)
          const allTimestamps = [...timestampSet].sort();

          const rawCategories = [
            ...new Set([...breakdownMap.values()].map((r) => r.zo_sql_breakdown)),
          ];

          const allCategories = rawCategories.sort(compareBreakdownCategories);

          // Build per-category count arrays, each aligned to allTimestamps indices
          const seriesMap = new Map<string, number[]>();
          allCategories.forEach((cat) =>
            seriesMap.set(cat, new Array(allTimestamps.length).fill(0)),
          );

          // Fast timestamp → index lookup to avoid repeated indexOf calls
          const tsIndex = new Map<string, number>(allTimestamps.map((ts, i) => [ts, i]));

          breakdownMap.forEach((row) => {
            const idx = tsIndex.get(row.zo_sql_key);
            if (idx === undefined) return;
            const bucket = seriesMap.get(row.zo_sql_breakdown);
            if (bucket) bucket[idx] += row.zo_sql_num;
          });

          allTimestamps.forEach((ts) => {
            unparsed_x_data.push(ts);
            xData.push(histogramDateTimezone(ts, store.state.timezone));
          });

          // yData holds per-bucket totals (sum across all categories).
          // Used only for the histogram title count, not for chart rendering.
          allTimestamps.forEach((_, i) => {
            yData.push([...seriesMap.values()].reduce((sum, arr) => sum + arr[i], 0));
          });

          searchObj.data.queryResults.total = yData.reduce((a, b) => a + b, 0);

          searchObj.data.histogram = {
            xData,
            yData,
            breakdownField, // field name used for grouping
            breakdownSeries: seriesMap, // Map<category, counts[]> for stacked chart
            chartParams: {
              title: getHistogramTitle(),
              titleParts: getHistogramTitleParts(),
              unparsed_x_data,
              timezone: store.state.timezone,
            },
            errorCode: 0,
            errorMsg: "",
            errorDetail: "",
          };
        } else {
          // --- Single-series (flat) path ---
          histogramMappedData = new Map(
            histogramResults.value.map((item: any) => [
              item.zo_sql_key,
              JSON.parse(JSON.stringify(item)),
            ]),
          );

          searchObj.data.queryResults.aggs.forEach((item: any) => {
            if (histogramMappedData.has(item.zo_sql_key)) {
              histogramMappedData.get(item.zo_sql_key).zo_sql_num += item.zo_sql_num;
            } else {
              histogramMappedData.set(item.zo_sql_key, item);
            }
          });

          let num_records = 0;
          const mergedData: any = Array.from(histogramMappedData.values());
          mergedData.forEach(
            (bucket: { zo_sql_key: string | number | Date; zo_sql_num: string }) => {
              num_records = num_records + parseInt(bucket.zo_sql_num, 10);
              unparsed_x_data.push(bucket.zo_sql_key);
              xData.push(histogramDateTimezone(bucket.zo_sql_key, store.state.timezone));
              yData.push(parseInt(bucket.zo_sql_num, 10));
            },
          );

          searchObj.data.queryResults.total = num_records;

          searchObj.data.histogram = {
            xData,
            yData,
            breakdownField: null, // no breakdown — plain bar chart
            breakdownSeries: null, // no breakdown — plain bar chart
            chartParams: {
              title: getHistogramTitle(),
              titleParts: getHistogramTitleParts(),
              unparsed_x_data,
              timezone: store.state.timezone,
            },
            errorCode: 0,
            errorMsg: "",
            errorDetail: "",
          };
        }
      }
    } catch (e: any) {
      console.error("Error while generating histogram data", e);
      notificationMsg.value = t("search.errorWhileGeneratingHistogramData");
    }
  };

  const resetHistogramWithError = (errorMsg: string, errorCode: number = 0) => {
    searchObj.data.histogram = {
      xData: [],
      yData: [],
      breakdownField: null,
      breakdownSeries: null,
      chartParams: {
        title: getHistogramTitle(),
        titleParts: getHistogramTitleParts(),
        unparsed_x_data: [],
        timezone: "",
      },
      errorCode,
      errorMsg,
      errorDetail: "",
    };
  };

  const generateHistogramSkeleton = () => {
    // A held or empty run builds no request, which leaves no time range to lay the skeleton on.
    const startTime = searchObj.data.customDownloadQueryObj?.query?.start_time;
    if (startTime === undefined) return;
    if (
      Object.prototype.hasOwnProperty.call(searchObj.data.queryResults, "aggs") &&
      searchObj.data.queryResults.aggs
    ) {
      histogramResults.value = [];
      histogramMappedData = [];
      const intervalMs: number =
        INTERVAL_MAP[searchObj.meta.resultGrid.chartInterval as IntervalMapKey];
      if (!intervalMs) {
        throw new Error("Invalid interval");
      }
      searchObj.data.histogramInterval = searchObj.data.queryResults.histogram_interval
        ? searchObj.data.queryResults.histogram_interval * 1000000
        : intervalMs;
      const startTimeDate = new Date(startTime / 1000); // Convert microseconds to milliseconds
      if (searchObj.meta.resultGrid.chartInterval.includes("second")) {
        startTimeDate.setSeconds(startTimeDate.getSeconds() > 30 ? 30 : 0, 0); // Round to the nearest whole minute
      } else if (searchObj.meta.resultGrid.chartInterval.includes("1 minute")) {
        startTimeDate.setSeconds(0, 0); // Round to the nearest whole minute
        // startTimeDate.setMinutes(0, 0); // Round to the nearest whole minute
      } else if (searchObj.meta.resultGrid.chartInterval.includes("minute")) {
        // startTimeDate.setSeconds(0, 0); // Round to the nearest whole minute
        startTimeDate.setMinutes(
          parseInt(searchObj.meta.resultGrid.chartInterval.replace(" minute", "")),
          0,
        ); // Round to the nearest whole minute
      } else if (searchObj.meta.resultGrid.chartInterval.includes("hour")) {
        startTimeDate.setHours(startTimeDate.getHours() + 1);
        startTimeDate.setUTCMinutes(0, 0); // Round to the nearest whole minute
      } else {
        startTimeDate.setMinutes(0, 0); // Round to the nearest whole minute
        startTimeDate.setUTCHours(0, 0, 0); // Round to the nearest whole minute
        startTimeDate.setDate(startTimeDate.getDate() + 1);
      }
    }
  };

  // Bhargav Todo: duplicate function in index.vue
  const isHistogramEnabled = (searchObj: any) => {
    return (
      searchObj.meta.refreshHistogram && !searchObj.loadingHistogram && searchObj.meta.showHistogram
    );
  };

  return {
    getHistogramTitle,
    getHistogramTitleParts,
    generateHistogramData,
    resetHistogramWithError,
    generateHistogramSkeleton,
    isHistogramEnabled,
  };
};

export default useHistogram;
