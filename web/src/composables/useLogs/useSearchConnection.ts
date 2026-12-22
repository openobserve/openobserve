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

import { isOffsetOnlyLimit } from "@/utils/logs/sqlOffset";
import { isExplainQuery } from "@/utils/query/sqlUtils";
import { searchState } from "@/composables/useLogs/searchState";
import type { TranslateFn } from "@/types/i18n";
import { logsUtils } from "@/composables/useLogs/logsUtils";
import { useHistogram } from "@/composables/useLogs/useHistogram";
import useNotifications from "@/composables/useNotifications";
import useSearchWebSocket from "@/composables/useSearchWebSocket";
import useStreamingSearch from "@/composables/useStreamingSearch";
import { useStore } from "vuex";
import {
  SearchRequestPayload,
  WebSocketSearchPayload,
  WebSocketSearchResponse,
  WebSocketErrorResponse,
} from "@/ts/interfaces/query";
import { generateTraceContext } from "@/utils/zincutils";
import { raw } from "@/types/i18n";
import { setAutoRunTransport, useLogsAutoRun } from "@/composables/useLogs/logsAutoRun";
import searchService from "@/services/search";
import { failPendingPageNavigation, notePageRequest } from "@/composables/useLogs/logsRowNav";
import type { PageRequest, PendingPageSelection } from "@/utils/pageCrossing";

interface ReplacedSearchState {
  lastSearchTraceId: string;
  page?: { before: PageRequestNote; after: PageRequestNote };
}

interface PageRequestNote {
  pageRequest: PageRequest | null;
  pending: PendingPageSelection | null;
}

export const useSearchConnection = (t: TranslateFn) => {
  const { showErrorNotification } = useNotifications();
  const { addTraceId, removeTraceId, fnParsedSQL, isLimitQuery, isDistinctQuery, isWithQuery } =
    logsUtils();
  const store = useStore();
  const { searchObj, notificationMsg, searchPartitionMap } = searchState();
  useHistogram();

  const { sendSearchMessageBasedOnRequestId, closeSocketBasedOnRequestId } = useSearchWebSocket();

  const { fetchQueryDataWithHttpStream, cancelStreamQueryBasedOnRequestId } = useStreamingSearch();

  useLogsAutoRun();
  setAutoRunTransport({
    abortTrace: (traceId, orgId) =>
      cancelStreamQueryBasedOnRequestId({ trace_id: traceId, org_id: orgId }),
    serverCancel: (orgId, traceIds) => searchService.delete_running_queries(orgId, traceIds),
  });

  const replacedSearchState = new Map<string, ReplacedSearchState>();

  const readPageRequestNote = (): PageRequestNote => ({
    pageRequest: searchObj.data.resultGrid?.pageRequest ?? null,
    pending: searchObj.meta.resultGrid?.navigation?.pendingPageSelection ?? null,
  });

  const notePagination = (traceId: string): ReplacedSearchState["page"] => {
    const before = readPageRequestNote();
    notePageRequest(searchObj, traceId);
    return { before, after: readPageRequestNote() };
  };

  const buildWebSocketPayload = (
    queryReq: SearchRequestPayload,
    isPagination: boolean,
    type: "search" | "histogram" | "pageCount" | "values",
    meta?: any,
    clear_cache?: boolean,
  ) => {
    const { traceId } = generateTraceContext();
    addTraceId(traceId);

    if (type === "search") {
      const lastSearchTraceId = searchObj.data.lastSearchTraceId ?? "";
      searchObj.data.lastSearchTraceId = traceId;
      const page = isPagination ? notePagination(traceId) : undefined;
      replacedSearchState.set(traceId, { lastSearchTraceId, page });
    }
    if (type === "histogram") {
      searchObj.data.lastHistogramTraceId = traceId;
    }

    const payload: {
      queryReq: SearchRequestPayload;
      type: "search" | "histogram" | "pageCount" | "values";
      isPagination: boolean;
      traceId: string;
      org_id: string;
      meta?: any;
      clear_cache?: boolean;
      onData?: (payload: WebSocketSearchPayload, response: WebSocketSearchResponse) => void;
      onError?: (payload: WebSocketSearchPayload, error: WebSocketErrorResponse) => void;
      onComplete?: (payload: WebSocketSearchPayload, response: unknown) => void;
    } = {
      queryReq,
      type,
      isPagination,
      traceId,
      org_id: searchObj.organizationIdentifier,
      meta,
      clear_cache: clear_cache,
    };

    return payload;
  };

  // Restores only what still holds the rejected request's note, so a later request's state stays.
  const releasePageRequest = (page: NonNullable<ReplacedSearchState["page"]>): void => {
    const grid = searchObj.data.resultGrid;
    if (grid && grid.pageRequest === page.after.pageRequest) {
      grid.pageRequest = page.before.pageRequest;
    }
    const navigation = searchObj.meta.resultGrid?.navigation;
    if (navigation && navigation.pendingPageSelection === page.after.pending) {
      navigation.pendingPageSelection = page.before.pending;
    }
  };

  const releaseRejectedPayload = (payload: any): void => {
    removeTraceId(payload.traceId);
    const replaced = replacedSearchState.get(payload.traceId);
    if (replaced && searchObj.data.lastSearchTraceId === payload.traceId) {
      searchObj.data.lastSearchTraceId = replaced.lastSearchTraceId;
    }
    if (replaced?.page) releasePageRequest(replaced.page);
    replacedSearchState.delete(payload.traceId);
  };

  const initializeSearchConnection = (payload: any): string | Promise<void> | null => {
    if (!useLogsAutoRun().bindPayload(payload)) {
      releaseRejectedPayload(payload);
      if (payload.type === "histogram" || payload.type === "pageCount") {
        searchObj.loadingHistogram = false;
      }
      return null;
    }
    replacedSearchState.delete(payload.traceId);
    payload.searchType = "ui";
    payload.pageType = searchObj.data.stream.streamType;
    return fetchQueryDataWithHttpStream(payload, {
      data: (payload: any, response: any) => {
        if (payload.onData) payload.onData(payload, response);
      },
      error: (payload: any, error: any) => {
        if (payload.onError) payload.onError(payload, error);
      },
      complete: (payload: any, response: any) => {
        if (payload.onComplete) payload.onComplete(payload, response);
      },
    }) as Promise<void>;
  };

  const sendSearchMessage = (queryReq: any) => {
    try {
      if (searchObj.data.isOperationCancelled) {
        closeSocketBasedOnRequestId(queryReq.traceId);
        return;
      }

      const payload = {
        type: "search",
        content: {
          trace_id: queryReq.traceId,
          payload: {
            query: queryReq.queryReq.query,
            ...(store.state.zoConfig.sql_base64_enabled ? { encoding: "base64" } : {}),
          } as SearchRequestPayload,
          stream_type: searchObj.data.stream.streamType,
          search_type: "ui",
          use_cache: (window as any).use_cache ?? true,
          org_id: searchObj.organizationIdentifier,
        },
      };

      if (
        Object.hasOwn(queryReq.queryReq, "regions") &&
        Object.hasOwn(queryReq.queryReq, "clusters")
      ) {
        payload.content.payload["regions"] = queryReq.queryReq.regions;
        payload.content.payload["clusters"] = queryReq.queryReq.clusters;
      }

      sendSearchMessageBasedOnRequestId(payload);
    } catch (e: any) {
      searchObj.loading = false;
      showErrorNotification(
        raw(
          notificationMsg.value ||
            t("toastMessages.useLogs.errorOccurredWhileSendingSocketMessage"),
        ),
      );
      notificationMsg.value = "";
    }
  };

  const getDataThroughStream = (
    queryReq: SearchRequestPayload,
    isPagination: boolean,
    callbacks: {
      onData: (payload: WebSocketSearchPayload, response: any) => void;
      onError: (payload: any, error: any) => void;
      onComplete: (payload: any, response: any) => void;
    },
    generationId?: number,
    options: { reuseSchema?: boolean } = {},
  ) => {
    try {
      if (!queryReq) return;

      if (!isPagination && searchObj.meta.refreshInterval == 0) {
        searchObj.data.queryResults.hits = [];

        // Determine up front whether this query is ineligible for histogram.
        // Checking here — before any async work — prevents the histogram from
        // flashing visible while table data is loading.
        let initialHistogramErrorCode = 0;
        let initialHistogramErrorMsg = "";
        if (searchObj.meta.sqlMode && searchObj.meta.showHistogram) {
          const parsedSQL = fnParsedSQL();
          if (
            isLimitQuery(parsedSQL) ||
            isOffsetOnlyLimit(parsedSQL?.limit) ||
            isDistinctQuery(parsedSQL) ||
            isWithQuery(parsedSQL) ||
            isExplainQuery(searchObj.data.query)
          ) {
            initialHistogramErrorCode = -1;
            initialHistogramErrorMsg = t("search.histogramUnavailableForQueries");
          }
        }

        searchObj.data.histogram = {
          xData: [],
          yData: [],
          breakdownField: null,
          breakdownSeries: null,
          chartParams: {
            title: raw(""),
            titleParts: null,
            unparsed_x_data: [],
            timezone: "",
          },
          errorCode: initialHistogramErrorCode,
          errorMsg: initialHistogramErrorMsg,
          errorDetail: "",
        };
      }

      const payload = buildWebSocketPayload(
        queryReq,
        isPagination,
        "search",
        {},
        searchObj.meta.clearCache,
      );

      if (generationId !== null && generationId !== undefined)
        (payload as { generationId?: number }).generationId = generationId;
      if (options.reuseSchema) (payload as { reuseSchema?: boolean }).reuseSchema = true;

      // Add callbacks to payload
      payload.onData = callbacks.onData;
      payload.onError = callbacks.onError;
      payload.onComplete = callbacks.onComplete;

      // A VRL may drop the extra row, so its absence would not mean there is no next page.
      if (
        shouldGetPageCount(queryReq) &&
        !queryReq.query.query_fn &&
        searchObj.meta.refreshInterval == 0
      ) {
        queryReq.query.size = queryReq.query.size + 1;
      }

      // in case of live refresh, reset from to 0
      if (searchObj.meta.refreshInterval > 0 && window.location.pathname.includes("logs")) {
        queryReq.query.from = 0;
        searchObj.meta.refreshHistogram = false;
      }

      const requestId = initializeSearchConnection(payload);

      if (!requestId) {
        if (
          generationId !== null &&
          generationId !== undefined &&
          !useLogsAutoRun().engine.isCurrent(generationId)
        )
          return;
        throw new Error(`Failed to initialize ${searchObj.communicationMethod} connection`);
      }

      addTraceId(payload.traceId);
    } catch (e: any) {
      console.error(`Error while getting data through ${searchObj.communicationMethod}`, e);
      searchObj.loading = false;
      if (isPagination) failPendingPageNavigation(searchObj, { quiet: true });
      showErrorNotification(
        raw(
          notificationMsg.value || t("toastMessages.useLogs.errorOccurredDuringTheSearchOperation"),
        ),
      );
      notificationMsg.value = "";
    }
  };

  const shouldGetPageCount = (queryReq: SearchRequestPayload): boolean => {
    // This is a simplified version - you may need to import the full logic
    return queryReq.query.size > 0 && !queryReq.query.sql?.includes("LIMIT");
  };

  const cleanupConnection = (traceId: string) => {
    removeTraceId(traceId);
    if (searchPartitionMap[traceId]) {
      delete searchPartitionMap[traceId];
    }
  };

  return {
    buildWebSocketPayload,
    initializeSearchConnection,
    sendSearchMessage,
    getDataThroughStream,
    cleanupConnection,
  };
};

export default useSearchConnection;
