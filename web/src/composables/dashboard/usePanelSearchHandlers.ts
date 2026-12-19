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

import { toRaw, markRaw } from "vue";
import { gt } from "@/types/i18n";
import {
  detectChunkingDirection,
  mergeHitsChunk,
  shouldPrependChunk,
} from "@/utils/dashboard/chunkingDirection";

// The hits of one partition's result still waiting for the next flush.
interface HitsSegment {
  chunks: any[][];
  streamingAggs: boolean;
  orderAsc: boolean;
  isLTR: boolean;
  // Rows its result already has in state.data when the segment opened.
  openRows: number;
}

const FRAME_MS = 16;

const appendsRows = (merge: { streamingAggs: boolean; isLTR: boolean; orderAsc: boolean }) =>
  !merge.streamingAggs && !shouldPrependChunk(merge.isLTR, merge.orderAsc);

/**
 * Composable that encapsulates all streaming search response event handlers
 * for histogram / SQL panel queries.
 *
 * All handlers receive `state` by reference (the same reactive object created
 * in usePanelDataLoader), so mutations here update the caller's state directly.
 */
export const usePanelSearchHandlers = ({
  state,
  processApiError,
  saveCurrentStateToCache,
  loadData,
  removeTraceId,
}: {
  state: any;
  processApiError: (error: any, type: any) => void;
  saveCurrentStateToCache: () => void;
  loadData: () => void;
  removeTraceId: (traceId: string) => void;
}) => {
  // Track chunking direction per query index.
  // LTR: first chunk starts at user's start → data arrives left-to-right.
  // RTL: first chunk ends at user's end → data arrives right-to-left.
  const chunkingLeftToRight: Map<number, boolean> = new Map();
  // The server splits each partition's result into the hits events after its metadata event.
  const resultStarts: Set<number> = new Set();
  // Rows the query's open result has in state.data: its next chunk continues them, and a
  // prepended partition grows behind them.
  const openResultRows: Map<number, number> = new Map();

  // Buffers search_response_hits per query and writes them to state.data at most once per frame
  // interval, so a burst of streamed events costs one chart conversion instead of one per worker message.
  // Partitions stay separate so each merges in order, as if it had been written on arrival.
  const hitsBuffer: Map<number, HitsSegment[]> = new Map();
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingProgressPercent: number | null = null;

  // A timer per panel, not requestAnimationFrame: all frame callbacks share one task, so every
  // panel's conversion and draw would add up to one long task.
  function scheduleFlush() {
    flushTimer ??= setTimeout(flushHitsBuffer, FRAME_MS);
  }

  function cancelScheduledFlush() {
    clearTimeout(flushTimer);
    flushTimer = undefined;
  }

  function flushHitsBuffer() {
    cancelScheduledFlush();

    for (const [queryIndex, segments] of hitsBuffer) {
      if (segments.length === 0) continue;

      let rows = toRaw(state.data[queryIndex] ?? []);
      for (const segment of segments) {
        const chunk = segment.chunks.flat();
        const { openRows } = segment;
        rows =
          openRows > 0 &&
          !segment.streamingAggs &&
          shouldPrependChunk(segment.isLTR, segment.orderAsc)
            ? [...rows.slice(0, openRows), ...chunk, ...rows.slice(openRows)]
            : mergeHitsChunk(rows, chunk, { ...segment, continuesResult: openRows > 0 });
        // An empty first chunk keeps the old result, which the result's next chunk must not extend.
        openResultRows.set(queryIndex, openRows + chunk.length);
      }
      state.data[queryIndex] = markRaw(rows);
      segments.length = 0;
    }

    if (pendingProgressPercent !== null) {
      state.loadingProgressPercentage = pendingProgressPercent;
      state.isPartialData = true;
      pendingProgressPercent = null;
    }
  }

  function clearHitsBuffer() {
    hitsBuffer.clear();
    chunkingLeftToRight.clear();
    resultStarts.clear();
    openResultRows.clear();
    cancelScheduledFlush();
    pendingProgressPercent = null;
  }

  // A finished, failed or cancelled stream writes its buffered hits before loading turns false.
  function flushAndClearHitsBuffer() {
    flushHitsBuffer();
    clearHitsBuffer();
  }

  // Low-level streaming event handlers

  const handleHistogramResponse = async (payload: any, searchRes: any) => {
    // remove past error detail
    state.errorDetail = {
      message: "",
      code: "",
    };

    // is streaming aggs
    const streaming_aggs = searchRes?.content?.streaming_aggs ?? false;

    const queryIndex = payload?.meta?.currentQueryIndex;

    // Initialize data array if not exists
    if (!state.data[queryIndex]) {
      state.data[queryIndex] = [];
    }

    // Initialize metadata array if not exists (mirrors the data init above).
    // The push() below assumes this slot is an array; don't rely on the caller
    // having pre-initialized it.
    if (!state.resultMetaData[queryIndex]) {
      state.resultMetaData[queryIndex] = [];
    }

    // Detect chunking direction on first chunk for this query
    if (!state.resultMetaData[queryIndex] || state.resultMetaData[queryIndex].length === 0) {
      // time_offset may be at content.results.time_offset (search_response)
      // or at content.time_offset (search_response_metadata format)
      const direction = detectChunkingDirection(
        searchRes?.content?.results?.time_offset?.start_time ??
          searchRes?.content?.time_offset?.start_time ??
          0,
        searchRes?.content?.results?.time_offset?.end_time ??
          searchRes?.content?.time_offset?.end_time ??
          0,
        state.metadata?.queries?.[queryIndex]?.startTime ??
          state.metadata?.queries?.[0]?.startTime ??
          0,
        state.metadata?.queries?.[queryIndex]?.endTime ??
          state.metadata?.queries?.[0]?.endTime ??
          0,
      );
      if (direction !== null) {
        chunkingLeftToRight.set(queryIndex, direction);
      }
    }

    const isLTR = chunkingLeftToRight.get(queryIndex) ?? false;
    const orderAsc = searchRes?.content?.results?.order_by?.toLowerCase() === "asc";
    const shouldPrepend = shouldPrependChunk(isLTR, orderAsc);

    // if streaming aggs, replace the state data
    if (streaming_aggs) {
      state.data[queryIndex] = markRaw([...(searchRes?.content?.results?.hits ?? {})]);
      // This response is a whole result: buffered chunks of an older one are stale, later chunks append.
      hitsBuffer.delete(queryIndex);
      resultStarts.delete(queryIndex);
      openResultRows.set(queryIndex, state.data[queryIndex].length);
    } else if (shouldPrepend) {
      state.data[queryIndex] = markRaw([
        ...(searchRes?.content?.results?.hits ?? {}),
        ...toRaw(state.data[queryIndex] ?? []),
      ]);
    } else {
      state.data[queryIndex] = markRaw([
        ...toRaw(state.data[queryIndex] ?? []),
        ...(searchRes?.content?.results?.hits ?? {}),
      ]);
    }

    // Push metadata for each partition
    state.resultMetaData[queryIndex].push(searchRes?.content?.results ?? {});

    // If we have data and loading is complete, set isPartialData to false
    if (state.data[queryIndex]?.length > 0 && !state.loading) {
      state.isPartialData = false;
    }
  };

  const handleStreamingHistogramMetadata = (payload: any, searchRes: any) => {
    // Use currentQueryIndex from payload meta
    const currentQueryIndex = payload?.meta?.currentQueryIndex;

    // Initialize metadata array if not exists
    if (!state.resultMetaData[currentQueryIndex]) {
      state.resultMetaData[currentQueryIndex] = [];
    }

    // Detect chunking direction from the first metadata entry for this query
    if (state.resultMetaData[currentQueryIndex].length === 0) {
      const metaContent = {
        ...(searchRes?.content ?? {}),
        ...(searchRes?.content?.results ?? {}),
      };
      const direction = detectChunkingDirection(
        metaContent?.time_offset?.start_time ?? 0,
        metaContent?.time_offset?.end_time ?? 0,
        state.metadata?.queries?.[currentQueryIndex]?.startTime ??
          state.metadata?.queries?.[0]?.startTime ??
          0,
        state.metadata?.queries?.[currentQueryIndex]?.endTime ??
          state.metadata?.queries?.[0]?.endTime ??
          0,
      );
      if (direction !== null) {
        chunkingLeftToRight.set(currentQueryIndex, direction);
      }
    }

    resultStarts.add(currentQueryIndex);
    openResultRows.delete(currentQueryIndex);

    // Push metadata for each partition
    state.resultMetaData[currentQueryIndex].push({
      ...(searchRes?.content ?? {}),
      ...(searchRes?.content?.results ?? {}),
    });
  };

  const handleStreamingHistogramHits = (payload: any, searchRes: any) => {
    // remove past error detail
    state.errorDetail = {
      message: "",
      code: "",
    };

    const queryIndex = payload?.meta?.currentQueryIndex;

    // Initialize data array if not exists
    if (!state.data[queryIndex]) {
      state.data[queryIndex] = [];
    }

    const lastPartitionIndex = Math.max((state?.resultMetaData?.[queryIndex]?.length ?? 0) - 1, 0);
    // is streaming aggs
    const streaming_aggs =
      state?.resultMetaData?.[queryIndex]?.[lastPartitionIndex]?.streaming_aggs ?? false;
    const orderAsc =
      state?.resultMetaData?.[queryIndex]?.[lastPartitionIndex]?.order_by?.toLowerCase() === "asc";

    const hits = searchRes?.content?.results?.hits ?? [];

    // update result metadata - update the first partition result
    if (state.resultMetaData[queryIndex]?.[lastPartitionIndex]) {
      state.resultMetaData[queryIndex][lastPartitionIndex].hits = hits;
    }

    // Buffer hits for batched state.data mutation
    const merge = {
      streamingAggs: streaming_aggs,
      orderAsc,
      isLTR: chunkingLeftToRight.get(queryIndex) ?? false,
    };
    const segments = hitsBuffer.get(queryIndex) ?? [];
    hitsBuffer.set(queryIndex, segments);
    const startsResult = resultStarts.delete(queryIndex);
    let segment = segments[segments.length - 1];
    // Appended partitions keep arrival order in one segment, which spares a copy of the held rows each.
    if (!segment || (startsResult && !(appendsRows(segment) && appendsRows(merge)))) {
      segment = {
        ...merge,
        chunks: [],
        openRows: startsResult ? 0 : (openResultRows.get(queryIndex) ?? 0),
      };
      segments.push(segment);
    }
    segment.chunks.push(hits);

    scheduleFlush();
  };

  // Top-level dispatch handler

  // Limit, aggregation, vrl function, pagination, function error and query error
  const handleSearchResponse = (payload: any, response: any) => {
    try {
      if (response.type === "search_response_metadata") {
        handleStreamingHistogramMetadata(payload, response);
      }

      if (response.type === "search_response_hits") {
        handleStreamingHistogramHits(payload, response);
      }

      if (response.type === "search_response") {
        handleHistogramResponse(payload, response);
      }

      if (response.type === "error") {
        flushAndClearHitsBuffer();
        state.loading = false;
        state.loadingTotal = 0;
        state.loadingCompleted = 0;
        state.loadingProgressPercentage = 0;
        state.isOperationCancelled = false;
        state.isPartialData = false;
        processApiError(response?.content, "sql");
      }

      if (response.type === "end") {
        // Flush any pending buffered hits before marking complete
        flushHitsBuffer();

        state.loading = false;
        state.loadingTotal = 0;
        state.loadingCompleted = 0;
        state.loadingProgressPercentage = 100; // Set to 100% when complete
        state.isOperationCancelled = false;
        state.isPartialData = false; // Explicitly set to false when complete
        saveCurrentStateToCache();
      }

      if (response.type === "event_progress") {
        pendingProgressPercent = response?.content?.percent ?? 0;
        scheduleFlush();
      }
    } catch (error: any) {
      clearHitsBuffer();
      state.loading = false;
      state.isOperationCancelled = false;
      state.loadingTotal = 0;
      state.loadingCompleted = 0;
      state.loadingProgressPercentage = 0;
      state.isPartialData = false;
      state.errorDetail = {
        message: error?.message || gt("dashboard.unknownErrorInSearchResponse"),
        code: error?.code ?? "",
      };
    }
  };

  // Connection lifecycle handlers

  const handleSearchClose = (payload: any, response: any) => {
    flushAndClearHitsBuffer();
    removeTraceId(payload?.traceId);

    if (response.type === "error") {
      processApiError(response?.content, "sql");
    }

    const errorCodes = [1001, 1006, 1010, 1011, 1012, 1013];

    if (errorCodes.includes(response.code)) {
      handleSearchError(payload, {
        content: {
          message: gt("dashboard.websocketConnectionTerminated"),
          trace_id: payload.traceId,
          code: response.code,
          error_detail: "",
        },
      });
    }

    state.loading = false;
    state.isOperationCancelled = false;

    // A stream cut before `[[DONE]]` holds only part of the result, so it must neither read as complete nor be cached.
    if (response?.partial === true) {
      state.isPartialData = true;
      return;
    }

    state.isPartialData = false;
    // save current state to cache
    // this is async task, which will be executed in background(await is not required)
    saveCurrentStateToCache();
  };

  const handleSearchReset = () => {
    // Save current state to cache
    saveCurrentStateToCache();
    loadData();
  };

  const handleSearchError = (payload: any, response: any) => {
    flushAndClearHitsBuffer();
    removeTraceId(payload.traceId);

    // set loading to false
    state.loading = false;
    state.loadingTotal = 0;
    state.loadingCompleted = 0;
    state.loadingProgressPercentage = 0;
    state.isOperationCancelled = false;
    state.isPartialData = false;

    processApiError(response?.content, "sql");
  };

  return {
    handleHistogramResponse,
    handleStreamingHistogramMetadata,
    handleStreamingHistogramHits,
    handleSearchResponse,
    handleSearchClose,
    handleSearchReset,
    handleSearchError,
    clearHitsBuffer,
    flushHitsBuffer,
  };
};
