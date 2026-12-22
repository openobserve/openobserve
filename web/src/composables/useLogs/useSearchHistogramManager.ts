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

import { splitTrailingOffset } from "@/utils/logs/sqlOffset";
import { b64DecodeUnicode, b64EncodeUnicode } from "@/utils/zincutils";
import { isExplainQuery } from "@/utils/query/sqlUtils";
import { searchState } from "@/composables/useLogs/searchState";
import type { TranslateFn } from "@/types/i18n";
import { logsUtils } from "@/composables/useLogs/logsUtils";
import { useHistogram } from "@/composables/useLogs/useHistogram";
import { SearchRequestPayload } from "@/ts/interfaces/query";

export const useSearchHistogramManager = (t: TranslateFn) => {
  const {
    fnParsedSQL,
    isDistinctQuery,
    isWithQuery,
    isLimitQuery,
    addTraceId,
    isNonAggregatedSQLMode,
  } = logsUtils();

  const { resetHistogramWithError, generateHistogramSkeleton, isHistogramEnabled } = useHistogram();

  const { searchObj, searchObjDebug, resetHistogramError } = searchState();

  const shouldShowHistogram = (parsedSQL: any) => {
    // The histogram endpoint rejects an EXPLAIN statement as "not a query".
    if (searchObj.meta.sqlMode && isExplainQuery(searchObj.data.query)) return false;
    return (
      ((isHistogramDataMissing(searchObj) &&
        isHistogramEnabled(searchObj) &&
        (!searchObj.meta.sqlMode || isNonAggregatedSQLMode(searchObj, parsedSQL))) ||
        (isHistogramEnabled(searchObj) && !searchObj.meta.sqlMode)) &&
      searchObj.data.stream.selectedStream.length === 1
    );
  };

  const processHistogramRequest = async (
    queryReq: SearchRequestPayload,
    buildWebSocketPayload: Function,
    initializeSearchConnection: Function,
    callbacks?: {
      onData: (payload: any, response: any) => void;
      onError: (payload: any, error: any) => void;
      onComplete: (payload: any, response: any) => void;
    },
    meta?: {
      clear_cache?: Boolean;
      generationId?: number;
    },
  ) => {
    const parsedSQL: any = fnParsedSQL();
    const generationId = meta?.generationId;

    if (searchObj.data.stream.selectedStream.length > 1) {
      const errMsg = t("search.histogramUnavailableForQueries");
      resetHistogramWithError(errMsg, -1);
    }

    if (!searchObj.data.queryResults?.hits?.length) {
      return;
    }

    const isFromZero = queryReq.query.from == 0 && searchObj.data.queryResults.hits?.length > 0;

    const _shouldShowHistogram = shouldShowHistogram(parsedSQL);

    searchObj.data.queryResults.aggs = [];
    searchObj.data.queryResults.histogram_interval = 0;

    if (_shouldShowHistogram) {
      searchObj.meta.refreshHistogram = false;
      if (searchObj.data.queryResults.hits?.length > 0) {
        searchObjDebug["histogramStartTime"] = performance.now();
        resetHistogramError();

        searchObj.loadingHistogram = true;
        searchObj.loadingHistogramProgressPercentage = 0;

        await generateHistogramSkeleton();

        const payload = buildWebSocketPayload(
          searchObj.data.histogramQuery,
          false,
          "histogram",
          {},
          meta?.clear_cache,
        );

        if (callbacks) {
          payload.onData = callbacks.onData;
          payload.onError = callbacks.onError;
          payload.onComplete = callbacks.onComplete;
        }

        payload.queryReq.query.sql = searchObj.data.histogramQuery.query.sql.replace(
          "[INTERVAL]",
          searchObj.meta.resultGrid.chartInterval,
        );

        payload.meta = {
          isHistogramOnly: searchObj.meta.histogramDirtyFlag,
          is_ui_histogram: true,
        };
        if (generationId !== null && generationId !== undefined)
          payload.generationId = generationId;

        initializeSearchConnection(payload);

        addTraceId(payload.traceId);
      }
    } else if (searchObj.meta.sqlMode && isLimitQuery(parsedSQL)) {
      resetHistogramWithError(t("search.histogramUnavailableForQueries"), -1);
      searchObj.meta.histogramDirtyFlag = false;
    } else if (
      searchObj.meta.sqlMode &&
      (isDistinctQuery(parsedSQL) ||
        isWithQuery(parsedSQL) ||
        !searchObj.data.queryResults.is_histogram_eligible)
    ) {
      if (shouldGetPageCount(queryReq, parsedSQL) && isFromZero) {
        // Set now, not in the deferred call, so the interim page total never reads as final.
        searchObj.loadingHistogram = true;
        setTimeout(async () => {
          searchObjDebug["pagecountStartTime"] = performance.now();
          getPageCountThroughSocket(
            queryReq,
            buildWebSocketPayload,
            initializeSearchConnection,
            callbacks,
            generationId,
          );
          searchObjDebug["pagecountEndTime"] = performance.now();
        }, 0);
      }
      if (isWithQuery(parsedSQL) || !searchObj.data.queryResults.is_histogram_eligible) {
        resetHistogramWithError(t("search.histogramUnavailableForQueries"), -1);
        searchObj.meta.histogramDirtyFlag = false;
      } else {
        resetHistogramWithError(t("search.histogramUnavailableForQueries"), -1);
      }
      searchObj.meta.histogramDirtyFlag = false;
    } else {
      if (shouldGetPageCount(queryReq, parsedSQL) && isFromZero) {
        searchObj.loadingHistogram = true;
        setTimeout(async () => {
          searchObjDebug["pagecountStartTime"] = performance.now();
          getPageCountThroughSocket(
            queryReq,
            buildWebSocketPayload,
            initializeSearchConnection,
            callbacks,
            generationId,
          );
          searchObjDebug["pagecountEndTime"] = performance.now();
        }, 0);
      }
    }
  };

  // The server skips the single count row when the SQL has an OFFSET, so the offset is applied to the total instead.
  const dropOffsetFromRequest = (queryReq: any): number => {
    if (typeof queryReq.query.sql !== "string") return 0;
    const base64 = queryReq.encoding === "base64";
    const split = splitTrailingOffset(
      base64 ? b64DecodeUnicode(queryReq.query.sql) : queryReq.query.sql,
    );
    if (split.offset > 0) {
      queryReq.query.sql = base64 ? b64EncodeUnicode(split.sql) : split.sql;
    }
    return split.offset;
  };

  const getPageCountThroughSocket = async (
    queryReq: any,
    buildWebSocketPayload: Function,
    initializeSearchConnection: Function,
    callbacks?: {
      onData: (payload: any, response: any) => void;
      onError: (payload: any, error: any) => void;
      onComplete: (payload: any, response: any) => void;
    },
    generationId?: number,
  ) => {
    if (searchObj.data.queryResults.total > queryReq.query.from + queryReq.query.size) {
      searchObj.loadingHistogram = false;
      return;
    }

    // The caller already set loadingHistogram, so a throw here must clear it or the status row stays busy.
    try {
      searchObj.data.countErrorMsg = "";
      const rowOffset = dropOffsetFromRequest(queryReq);
      queryReq.query.size = 0;
      delete queryReq.query.from;
      delete queryReq.query.quick_mode;
      // The VRL is written for log rows, so it could drop or change the count row.
      delete queryReq.query.query_fn;
      if (queryReq.query.action_id) delete queryReq.query.action_id;

      queryReq.query.track_total_hits = true;

      if (
        searchObj.data?.queryResults?.time_offset?.start_time &&
        searchObj.data?.queryResults?.time_offset?.end_time
      ) {
        queryReq.query.start_time = searchObj.data.queryResults.time_offset.start_time;
        queryReq.query.end_time = searchObj.data.queryResults.time_offset.end_time;
      }

      const payload = buildWebSocketPayload(queryReq, false, "pageCount");
      if (rowOffset > 0) payload.meta = { ...payload.meta, rowOffset };
      if (generationId !== null && generationId !== undefined) payload.generationId = generationId;

      if (callbacks) {
        payload.onData = callbacks.onData;
        payload.onError = callbacks.onError;
        payload.onComplete = callbacks.onComplete;
      }

      searchObj.loadingHistogram = true;
      searchObj.loadingHistogramProgressPercentage = 0;

      initializeSearchConnection(payload);

      addTraceId(payload.traceId);
    } catch (e) {
      searchObj.loadingHistogram = false;
      console.error("Error while requesting the page count", e);
    }
  };

  const isHistogramDataMissing = (searchObj: any) => {
    return !searchObj.data.queryResults?.aggs?.length;
  };

  const shouldGetPageCount = (queryReq: any, parsedSQL: any): boolean => {
    // The count request would re-run an EXPLAIN ANALYZE scan.
    if (searchObj.meta.sqlMode && isExplainQuery(searchObj.data.query)) return false;
    return shouldShowHistogram(parsedSQL) || (searchObj.meta.sqlMode && isLimitQuery(parsedSQL))
      ? false
      : true;
  };

  return {
    shouldShowHistogram,
    processHistogramRequest,
    isHistogramDataMissing,
    shouldGetPageCount,
    getPageCountThroughSocket,
  };
};

export default useSearchHistogramManager;
