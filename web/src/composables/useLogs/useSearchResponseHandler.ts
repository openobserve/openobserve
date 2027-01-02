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

import { shallowReactive } from "vue";
import { searchState } from "@/composables/useLogs/searchState";
import { logsUtils } from "@/composables/useLogs/logsUtils";
import useStreamFields from "@/composables/useLogs/useStreamFields";
import { useHistogram } from "@/composables/useLogs/useHistogram";
import useSearchPagination from "@/composables/useLogs/useSearchPagination";
import { useStore } from "vuex";
import {
  SearchRequestPayload,
  WebSocketSearchPayload,
  WebSocketSearchResponse,
  WebSocketErrorResponse,
} from "@/ts/interfaces/query";
import { logsErrorMessage } from "@/utils/common";
import { getFunctionErrorMessage } from "@/utils/zincutils";
import { useI18nTyped, raw, type I18nText } from "@/types/i18n";
import { DateTime } from "luxon";
import { useLogsHighlighter } from "@/composables/useLogsHighlighter";
import { rangesFromServerError } from "@/utils/query/sqlDiagnostics";
import { useLogsAutoRun } from "@/composables/useLogs/logsAutoRun";
import { notePageLoad } from "@/composables/useLogs/logsRowNav";
import { droppedRowCount, searchFoundRows } from "@/utils/logs/searchOutcome";

export const useSearchResponseHandler = () => {
  const { t } = useI18nTyped();

  // showCancelSearchNotification is defined in logsUtils, not useNotifications
  const {
    fnParsedSQL,
    hasAggregation,
    removeTraceId,
    updateUrlQueryParams,
    showCancelSearchNotification,
  } = logsUtils();

  const { getHistogramTitle, getHistogramTitleParts, generateHistogramData } = useHistogram();

  const { refreshPagination, sortResponse } = useSearchPagination(t);

  const { clearCache } = useLogsHighlighter(t);

  const store = useStore();

  const {
    searchObj,
    searchObjDebug,
    searchAggData,
    notificationMsg,
    searchPartitionMap,
    histogramResults,
  } = searchState();

  // Streaming aggs empty the buckets every partition; the zero-fill must still run once per run.
  let zeroFilledTraceId: string | undefined;

  const {
    updateFieldValues,
    extractFields,
    updateGridColumns,
    filterHitsColumns,
    resetFieldValues,
  } = useStreamFields();

  const handleSearchResponse = (
    payload: WebSocketSearchPayload,
    response: WebSocketSearchResponse,
  ) => {
    // Backend streaming progress (already mapped from "progress" to
    // "event_progress" by useStreamingSearch). Drives the top progress bar
    // while results stream in. Mirrors the dashboard panel handling. The
    // histogram runs as a separate stream, so its progress is tracked on a
    // dedicated field to avoid clobbering the results progress (they can run
    // concurrently).
    if (response?.type === "event_progress") {
      const percent = response?.content?.percent ?? 0;
      if (payload.type === "histogram" || payload.type === "pageCount") {
        searchObj.loadingHistogramProgressPercentage = percent;
      } else {
        searchObj.loadingProgressPercentage = percent;
      }
      return;
    }

    if (payload.type === "search" && response?.type === "search_response_hits") {
      searchPartitionMap[payload.traceId].chunks[searchPartitionMap[payload.traceId].partition]++;

      const isChunkedHits =
        searchPartitionMap[payload.traceId].chunks[searchPartitionMap[payload.traceId].partition] >
        1;
      // Streaming aggs send the whole result for each partition, a large one in several chunks.
      const addsToEarlierPartitions =
        searchPartitionMap[payload.traceId].partition > 1 &&
        !(
          searchPartitionMap[payload.traceId].streamingAggs &&
          response.content?.results?.hits?.length
        );

      handleStreamingHits(
        payload,
        response,
        payload.isPagination,
        isChunkedHits || addsToEarlierPartitions,
      );
      return;
    }

    if (payload.type === "search" && response?.type === "search_response_metadata") {
      searchPartitionMap[payload.traceId] = searchPartitionMap[payload.traceId]
        ? searchPartitionMap[payload.traceId]
        : {
            partition: 0,
            chunks: {},
          };

      const isStreamingAggs = response.content?.streaming_aggs;
      const shouldAppendStreamingResults = isStreamingAggs
        ? !response.content?.results?.hits?.length
        : true;

      // Kept per search, because the count query of a page can stream aggs while its rows do not.
      searchPartitionMap[payload.traceId].streamingAggs = isStreamingAggs;
      searchPartitionMap[payload.traceId].partition++;
      searchPartitionMap[payload.traceId].chunks[searchPartitionMap[payload.traceId].partition] = 0;

      handleStreamingMetadata(
        payload,
        response,
        payload.isPagination,
        shouldAppendStreamingResults && searchPartitionMap[payload.traceId].partition > 1,
      );
      return;
    }

    if (payload.type === "histogram" && response?.type === "search_response_hits") {
      handleHistogramStreamingHits(payload, response);
      return;
    }

    if (payload.type === "histogram" && response?.type === "search_response_metadata") {
      handleHistogramStreamingMetadata(payload, response);
      return;
    }

    if (payload.type === "pageCount" && response?.type === "search_response_hits") {
      handlePageCountStreamingHits(payload, response);
      return;
    }

    if (payload.type === "pageCount" && response?.type === "search_response_metadata") {
      handlePageCountStreamingMetadata(payload, response);
      return;
    }

    if (response.type === "cancel_response") {
      searchObj.loading = false;
      searchObj.loadingHistogram = false;
      // Clear streaming progress so a re-run after cancel starts from 0.
      searchObj.loadingProgressPercentage = 0;
      searchObj.loadingHistogramProgressPercentage = 0;
      searchObj.data.isOperationCancelled = false;

      showCancelSearchNotification(t);
      setCancelSearchError();
    }
  };

  const handleStreamingHits = async (
    payload: WebSocketSearchPayload,
    response: WebSocketSearchResponse,
    isPagination: boolean,
    appendResult: boolean = false,
  ) => {
    const hits = response.content?.results?.hits || [];

    if (!appendResult) {
      clearCache();
      // Rows are read-only, so only the array is reactive; a deep proxy per row slows large results.
      searchObj.data.queryResults.hits = shallowReactive(hits);
    } else {
      searchObj.data.queryResults.hits.push(...hits);
    }

    if (
      searchObj.data.queryResults.hits.length > 0 &&
      store.state.zoConfig.timestamp_column != "" &&
      Object.prototype.hasOwnProperty.call(searchObj.data.queryResults, "order_by_metadata") &&
      searchObj.data.queryResults.order_by_metadata.length > 0
    ) {
      sortResponse(
        searchObj.data.queryResults.hits,
        store.state.zoConfig.timestamp_column,
        searchObj.data.queryResults.order_by_metadata,
      );
    }

    refreshPagination(true);
    // An executed query page reuses the schema loaded for its first page.
    await processPostPaginationData(
      isPagination || !!(payload as { reuseSchema?: boolean }).reuseSchema,
    );
  };

  const processPostPaginationData = async (reuseLoadedSchema = false) => {
    updateFieldValues();
    await extractFields({ reuseLoadedSchema });
    updateGridColumns();
    await filterHitsColumns();
    searchObj.data.histogram.chartParams.title = getHistogramTitle();
    searchObj.data.histogram.chartParams.titleParts = getHistogramTitleParts();
  };

  // Carries histogram-owned fields through the streaming_aggs reassignment below, which otherwise drops them when a concurrent search run overlaps the still-streaming histogram (see histogramStreamCapture.spec.ts).
  const preserveHistogramFields = () => ({
    aggs: searchObj.data?.queryResults?.aggs,
    order_by: searchObj.data?.queryResults?.order_by,
    histogram_interval: searchObj.data?.queryResults?.histogram_interval,
    visualization_histogram_interval:
      searchObj.data?.queryResults?.visualization_histogram_interval,
    histogram_breakdown_field: searchObj.data?.queryResults?.histogram_breakdown_field,
    converted_histogram_query: searchObj.data?.queryResults?.converted_histogram_query,
  });

  const handleStreamingMetadata = (
    payload: WebSocketSearchPayload,
    response: WebSocketSearchResponse,
    isPagination: boolean,
    appendResult: boolean = false,
  ) => {
    handleFunctionError(payload.queryReq, response, (payload as any).generationId);
    handleAggregation();
    resetFieldValues();

    if (!Object.prototype.hasOwnProperty.call(payload.queryReq.query, "track_total_hits")) {
      delete response.content.total;
    }

    if (appendResult) {
      searchObj.data.queryResults.total += response.content.results.total;
      searchObj.data.queryResults.took += response.content.results.took;
      searchObj.data.queryResults.scan_size += response.content.results.scan_size;
    } else {
      if (isPagination && response.content?.streaming_aggs) {
        searchObj.data.queryResults.from = response.content.results.from;
        searchObj.data.queryResults.scan_size = response.content.results.scan_size;
        searchObj.data.queryResults.took = response.content.results.took;
      } else if (response.content?.streaming_aggs) {
        searchObj.data.queryResults = {
          ...response.content.results,
          took: (searchObj.data?.queryResults?.took || 0) + response.content.results.took,
          scan_size:
            (searchObj.data?.queryResults?.scan_size || 0) + response.content.results.scan_size,
          hits: searchObj.data?.queryResults?.hits || [],
          ...preserveHistogramFields(),
        };
      } else if (isPagination) {
        searchObj.data.queryResults.from = response.content.results.from;
        searchObj.data.queryResults.scan_size = response.content.results.scan_size;
        searchObj.data.queryResults.took = response.content.results.took;
        searchObj.data.queryResults.total = response.content.results.total;
      } else {
        searchObj.data.queryResults = response.content.results;
      }
    }

    if (Object.prototype.hasOwnProperty.call(response.content.results, "is_histogram_eligible")) {
      searchObj.data.queryResults.is_histogram_eligible =
        response.content.results.is_histogram_eligible;
    }

    if (searchObj.data.queryResults) {
      const {
        from,
        size,
        total,
        fetched_rows: fetchedRows,
        null_rows: nullRows,
      } = response.content.results;
      const asked = payload.queryReq.query;

      // A LIMIT the SQL parser cannot read replaces the requested page, so there is no next one.
      if ((from ?? asked.from) !== asked.from || (size ?? asked.size) !== asked.size) {
        searchObj.meta.resultGrid.showPagination = false;
        searchObj.data.resultGrid.currentPage = 1;
      }

      const earlier =
        appendResult && !response.content?.streaming_aggs ? searchObj.data.queryResults : {};
      searchObj.data.queryResults.fetched_rows = (earlier.fetched_rows ?? 0) + (fetchedRows ?? 0);
      searchObj.data.queryResults.null_rows = (earlier.null_rows ?? 0) + (nullRows ?? 0);
      searchObj.data.queryResults.dropped_rows =
        (earlier.dropped_rows ?? 0) + droppedRowCount(asked.query_fn, response.content.results);

      // The empty hits that follow are appended, so they do not replace the earlier rows.
      if (response.content?.streaming_aggs && total === 0) {
        searchObj.data.queryResults.hits = [];
      }

      searchObj.data.queryResults.time_offset = response.content?.time_offset;
    }

    if (!isPagination) {
      searchObj.data.queryResults.pagination = [];
    }

    if (isPagination) refreshPagination(true);
  };

  const handleHistogramStreamingHits = (
    payload: WebSocketSearchPayload,
    response: WebSocketSearchResponse,
  ) => {
    searchObj.loading = false;

    if (!searchObj.data.queryResults.aggs) {
      searchObj.data.queryResults.aggs = [];
    }

    const range = searchObj.data.customDownloadQueryObj?.query;
    if (
      range &&
      searchObj.data.queryResults.aggs.length == 0 &&
      response.content.results.hits.length > 0 &&
      payload.traceId !== zeroFilledTraceId
    ) {
      if (!searchObj.data.histogramInterval) {
        console.error("Error processing histogram data:", "histogramInterval is not set");
        searchObj.loadingHistogram = false;
        return;
      }

      histogramResults.value.push(
        ...buildHistogramZeroFill(
          response.content.results.hits[0].zo_sql_key,
          range.start_time / 1000,
          range.end_time / 1000,
          searchObj.data.histogramInterval / 1000,
        ),
      );
      zeroFilledTraceId = payload.traceId;
    }

    if (searchObj.data.queryResults.order_by?.toLowerCase() === "desc") {
      searchObj.data.queryResults.aggs.push(...response.content.results.hits);
    } else {
      searchObj.data.queryResults.aggs.unshift(...response.content.results.hits);
    }

    (async () => {
      try {
        generateHistogramData();
        if (!payload.meta?.isHistogramOnly) refreshPagination(true);
      } catch (error) {
        console.error("Error processing histogram data:", error);
        searchObj.loadingHistogram = false;
      }
    })();

    if (!payload.meta?.isHistogramOnly)
      searchObj.data.histogram.chartParams.title = getHistogramTitle();
    searchObj.data.histogram.chartParams.titleParts = getHistogramTitleParts();

    searchObjDebug["histogramProcessingEndTime"] = performance.now();
    searchObjDebug["histogramEndTime"] = performance.now();
  };

  const handleHistogramStreamingMetadata = (
    payload: WebSocketSearchPayload,
    response: WebSocketSearchResponse,
  ) => {
    searchObjDebug["histogramProcessingStartTime"] = performance.now();

    // Under streaming_aggs each partition carries every bucket merged so far, and its hits
    // may come in several chunks after this metadata, so drop the held buckets here.
    if (response.content?.streaming_aggs) searchObj.data.queryResults.aggs = [];

    searchObj.data.queryResults.scan_size += response.content.results.scan_size;
    searchObj.data.queryResults.took += response.content.results.took;
    searchObj.data.queryResults.result_cache_ratio += response.content.results.result_cache_ratio;
    searchObj.data.queryResults.histogram_interval = response.content.results.histogram_interval;

    if (searchObj.data.queryResults.histogram_interval)
      searchObj.data.histogramInterval = searchObj.data.queryResults.histogram_interval * 1000000;

    searchObj.data.queryResults.order_by = response?.content?.results?.order_by ?? "desc";

    searchObj.data.queryResults.converted_histogram_query =
      response?.content?.results?.converted_histogram_query ?? "";

    searchObj.data.queryResults.histogram_breakdown_field =
      response?.content?.results?.histogram_breakdown_field ?? null;

    if (
      !searchObj.data.queryResults.visualization_histogram_interval &&
      response.content?.results?.histogram_interval
    ) {
      searchObj.data.queryResults.visualization_histogram_interval =
        response.content?.results?.histogram_interval;
    }
  };

  const handlePageCountStreamingHits = (
    payload: WebSocketSearchPayload,
    response: WebSocketSearchResponse,
  ) => {
    let regeratePaginationFlag = false;
    if (response.content.results.hits.length != searchObj.meta.resultGrid.rowsPerPage) {
      regeratePaginationFlag = true;
    }

    searchObj.data.queryResults.aggs.push(...response.content.results.hits);

    refreshPagination(regeratePaginationFlag);
    searchObj.data.histogram.chartParams.title = getHistogramTitle();
    searchObj.data.histogram.chartParams.titleParts = getHistogramTitleParts();
  };

  const handlePageCountStreamingMetadata = (
    payload: WebSocketSearchPayload,
    response: WebSocketSearchResponse,
  ) => {
    removeTraceId(response.content.trace_id ?? "");

    // Under streaming_aggs each partition carries the whole count so far.
    if (searchObj.data.queryResults.aggs == null || response.content?.streaming_aggs) {
      searchObj.data.queryResults.aggs = [];
    }

    searchObj.data.queryResults.scan_size += response.content.results.scan_size;
    searchObj.data.queryResults.took += response.content.results.took;
  };

  const handleFunctionError = (
    queryReq: SearchRequestPayload,
    response: any,
    generationId?: number,
  ) => {
    if (
      Object.prototype.hasOwnProperty.call(response.content.results, "function_error") &&
      response.content.results.function_error != ""
    ) {
      searchObj.data.functionError = response.content.results.function_error;
    }

    if (
      Object.prototype.hasOwnProperty.call(response.content.results, "function_error") &&
      response.content.results.function_error != "" &&
      Object.prototype.hasOwnProperty.call(response.content.results, "new_start_time") &&
      Object.prototype.hasOwnProperty.call(response.content.results, "new_end_time")
    ) {
      response.content.results.function_error = getFunctionErrorMessage(
        response.content.results.function_error,
        response.content.results.new_start_time,
        response.content.results.new_end_time,
        store.state.timezone,
      );
      searchObj.data.datetime.startTime = response.content.results.new_start_time;
      searchObj.data.datetime.endTime = response.content.results.new_end_time;
      searchObj.data.datetime.type = "absolute";
      queryReq.query.start_time = response.content.results.new_start_time;
      queryReq.query.end_time = response.content.results.new_end_time;
      searchObj.data.histogramQuery.query.start_time = response.content.results.new_start_time;
      searchObj.data.histogramQuery.query.end_time = response.content.results.new_end_time;
      useLogsAutoRun().recordWindowMove(generationId, {
        startUs: Number(response.content.results.new_start_time),
        endUs: Number(response.content.results.new_end_time),
      });

      updateUrlQueryParams(null, null, "replace");
    }
  };

  const handleAggregation = () => {
    const parsedSQL = fnParsedSQL();

    if (searchObj.meta.sqlMode) {
      if (hasAggregation(parsedSQL?.columns) || parsedSQL.groupby != null) {
        searchAggData.hasAggregation = true;
        searchObj.meta.resultGrid.showPagination = false;
      }
    }
  };

  const handleSearchError = async (request: any, err: WebSocketErrorResponse) => {
    searchObj.loading = false;
    searchObj.loadingHistogram = false;
    // Clear streaming progress so the next search starts from 0, not a stale value.
    searchObj.loadingProgressPercentage = 0;
    searchObj.loadingHistogramProgressPercentage = 0;

    const { message, trace_id, code, error_detail, error } = err.content;

    if (request.type === "search" && request.isPagination && request.traceId) {
      notePageLoad(searchObj, request.traceId, code === 20009 ? "cancelled" : "error");
    }

    if (code === 20009) {
      showCancelSearchNotification(t);
      setCancelSearchError();
    } else if (request.type === "search" && !searchObj.data.queryResults?.hits?.length) {
      // The count of an earlier page says nothing about the page that failed.
      delete searchObj.data.queryResults?.fetched_rows;
    }

    if (trace_id) removeTraceId(trace_id);

    let errorMsg = constructErrorMessage({
      message,
      code,
      trace_id,
      defaultMessage: t("search.errorWhileProcessingRequest"),
    });

    if (error === "rate_limit_exceeded") {
      errorMsg = message;
    }

    if (request.type === "pageCount") {
      searchObj.data.countErrorMsg = t("search.errorWhileRetrievingTotalEvents");
      if (trace_id) searchObj.data.countErrorMsg += " TraceID: " + trace_id;
      notificationMsg.value = searchObj.data.countErrorMsg;
    } else if (request.type === "histogram") {
      searchObj.data.histogram.errorMsg = errorMsg;
      searchObj.data.histogram.errorCode = code || 0;
      searchObj.data.histogram.errorDetail = error_detail || "";
      notificationMsg.value = errorMsg;
      searchObj.data.histogram.chartParams.titleParts = getHistogramTitleParts();
    } else {
      // Known codes swap the message for generic text; keep the original, it names the stream or field.
      searchObj.data.errorDetail =
        error_detail || (logsErrorMessage(code || 0) && message ? message : "");
      searchObj.data.errorMsg = errorMsg;
      searchObj.data.errorCode = code || 0;
      notificationMsg.value = errorMsg;

      // Surface backend query errors as Monaco squiggles. rangesFromServerError
      // handles every locatable code centrally:
      //   • 20001 syntax          → sqlparser line/column (SQL) or reconstructed
      //                             filter parse (non-SQL).
      //   • 20002/4/5/7/8 semantic → locate the offending identifier (unknown
      //                             field/function/stream, GROUP BY, ambiguous)
      //                             in the query text and squiggle each occurrence.
      const ranges = await rangesFromServerError({
        code,
        message,
        errorDetail: error_detail,
        sqlMode: searchObj.meta.sqlMode,
        query: searchObj.data.query,
        streamName: searchObj.data.stream.selectedStream?.[0],
      });
      if (ranges.length > 0) searchObj.data.sqlSyntaxErrorRanges = ranges;
    }
  };

  const constructErrorMessage = ({
    message,
    code,
    trace_id,
    defaultMessage,
  }: {
    message?: I18nText;
    code?: number;
    trace_id?: string;
    defaultMessage: string;
  }): string => {
    let errorMsg = message || defaultMessage;

    const customMessage = logsErrorMessage(code || 0);
    if (customMessage) {
      errorMsg = t(customMessage);
    }

    if (trace_id) {
      // Not translated: useQueryError re-extracts the id with /TraceID:\s*([a-f0-9A-F-]+)/i
      // from this same string, so the marker has to stay this exact English token.
      errorMsg += raw(` <br><span class='text-subtitle1'>TraceID: ${trace_id}</span>`);
    }

    return errorMsg;
  };

  const setCancelSearchError = () => {
    if (!Object.prototype.hasOwnProperty.call(searchObj.data?.queryResults, "hits")) {
      searchObj.data.queryResults.hits = [];
    }

    if (!searchObj.data?.queryResults?.hits?.length) {
      searchObj.data.errorMsg = "";
      searchObj.data.errorCode = 0;
    }

    if (searchFoundRows(searchObj) && !searchObj.data.queryResults?.aggs?.length) {
      searchObj.data.histogram.errorMsg = t("search.histogramSearchQueryCancelled");
    }
  };

  return {
    handleSearchResponse,
    handleStreamingHits,
    handleStreamingMetadata,
    handleHistogramStreamingHits,
    handleHistogramStreamingMetadata,
    handlePageCountStreamingHits,
    handlePageCountStreamingMetadata,
    handleFunctionError,
    handleAggregation,
    handleSearchError,
    constructErrorMessage,
    setCancelSearchError,
  };
};

// Steps from a real bucket key so the fill keeps the backend's bucket alignment;
// the first bucket is the one containing startMs, the last one starts before endMs.
function buildHistogramZeroFill(
  bucketKey: string,
  startMs: number,
  endMs: number,
  intervalMs: number,
): { zo_sql_key: string; zo_sql_num: number }[] {
  const anchorMs = DateTime.fromISO(bucketKey, { zone: "UTC" }).toMillis();
  if (!Number.isFinite(anchorMs) || !(intervalMs > 0)) return [];

  const buckets: { zo_sql_key: string; zo_sql_num: number }[] = [];
  const firstMs = anchorMs - Math.ceil((anchorMs - startMs) / intervalMs) * intervalMs;
  for (let t = firstMs; t < endMs; t += intervalMs) {
    buckets.push({ zo_sql_key: new Date(t).toISOString().slice(0, 19), zo_sql_num: 0 });
  }

  return buckets;
}

export default useSearchResponseHandler;
