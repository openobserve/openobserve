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

import { ref } from "vue";
import { gt } from "@/types/i18n";
import type { SearchRequestPayload } from "@/ts/interfaces";
import authService from "@/services/auth";
import store from "@/stores";
import { getUUID } from "@/utils/zincutils";
import { expireSession } from "@/utils/sessionServices";
import { attemptTokenRefresh, endSession, notifyAuthzUnavailable } from "@/services/http";
import { isAuthzOutage } from "@/utils/authzOutage";
import { patchLargeNumbersInJson } from "@/utils/nsFieldsPatch";
import { isNetworkFailure } from "@/utils/networkFailure";
import { endedByUnauthorized } from "@/utils/supportSession";

const NOT_JSON = Symbol("not-json");

// Create and manage stream workers
let streamWorker: Worker | null = null;
const createStreamWorker = () => {
  if (!streamWorker && window.Worker) {
    streamWorker = new Worker(new URL("../workers/streamWorker.js", import.meta.url), {
      type: "module",
    });
  }
  return streamWorker;
};

// Status and message sit on prototypes of a Response or Error, which the error spread would drop.
const withErrorFields = (error: unknown): unknown =>
  error instanceof Response
    ? { status: error.status, message: error.statusText || `HTTP ${error.status}` }
    : error instanceof Error
      ? { ...error, message: error.message }
      : error;

// Type definitions similar to WebSocket but for HTTP/2 streaming
type StreamHandler = (data: any, traceId: string) => void;
type ErrorHandler = (error: any, traceId: string) => void;
// `partial` is true when the body ended without the server's `[[DONE]]`, e.g. a proxy cut it short.
export type StreamEnd = { type: "end"; traceId: string; partial: boolean };
type CompleteHandler = (end: StreamEnd) => void;
type ActivityHandler = () => void;

type TraceRecord = {
  data: StreamHandler[];
  error: ErrorHandler[];
  complete: CompleteHandler[];
  activity: ActivityHandler[];
  isInitiated: boolean;
  // One per request, unlike the trace id, which a retry can reuse. The worker keys its state by it.
  streamId: string | null;
  abortController: AbortController | null;
  requestData: any;
};

const traceMap = ref<Record<string, TraceRecord>>({});
const activeStreamId = ref<string | null>(null);
const streamConnections = ref<Record<string, ReadableStreamDefaultReader<Uint8Array>>>({});
const abortControllers = ref<Record<string, AbortController>>({});
const errorOccurred = ref(false);
let lastStreamNumber = 0;

type StreamResponseType =
  | "search_response_metadata"
  | "search_response_hits"
  | "progress"
  | "error"
  | "end"
  | "promql_response"
  | "promql_metadata";

const useHttpStreaming = () => {
  const onData = (traceId: string, type: StreamResponseType | "end", response: any) => {
    if (!traceMap.value[traceId]) return;

    if (response === "end" || response === "[[DONE]]") {
      onEnd(traceId, false);
      return;
    }

    if (typeof response === "string") {
      response = JSON.parse(patchLargeNumbersInJson(response));
    }

    const wsResponse = wsMapper[type as StreamResponseType](traceId, response, type);

    for (const handler of traceMap.value[traceId].data) {
      handler(wsResponse, traceId);
    }
  };

  const onEnd = (traceId: string, partial: boolean) => {
    const trace = traceMap.value[traceId];
    if (!trace) return;

    const end: StreamEnd = { type: "end", traceId, partial };
    try {
      for (const handler of trace.complete) handler(end);
    } finally {
      // A handler may have cancelled this request and started a new one with its id.
      if (traceMap.value[traceId] === trace) cleanUpListeners(traceId);
    }
  };

  const onError = async (traceId: string, error: any) => {
    const trace = traceMap.value[traceId];
    if (!trace) return;

    errorOccurred.value = true;

    const response = convertToWsError(traceId, error);

    try {
      for (const handler of trace.error) handler(response, traceId);
    } finally {
      if (trace.streamId) dropFromWorker(trace.streamId);
      if (traceMap.value[traceId] === trace) cleanUpListeners(traceId);
    }
  };

  const fetchQueryDataWithHttpStream = async (
    data: {
      queryReq: SearchRequestPayload | any;
      type: "search" | "histogram" | "pageCount" | "values" | "promql" | "traces";
      traceId: string;
      org_id: string;
      pageType?: string;
      searchType?: string;
      meta?: any;
      clear_cache?: boolean;
      use_cache?: boolean;
    },
    handlers: {
      data: (data: any, response: any) => void;
      error: (data: any, response: any) => void;
      complete: (data: any, response: StreamEnd) => void;
      // Accepted for caller compatibility only: an HTTP stream never resets, so nothing dispatches it.
      reset?: (data: any, response: any) => void;
      // Fires on every raw chunk read, before any parsing, so a caller can time out a silent stream.
      onActivity?: () => void;
    },
  ) => {
    const { traceId } = data;

    if (!traceMap.value[traceId]) {
      traceMap.value[traceId] = {
        data: [],
        error: [],
        complete: [],
        activity: [],
        isInitiated: false,
        streamId: null,
        abortController: null,
        requestData: { ...data },
      };
    }

    // Register handlers for this trace ID
    traceMap.value[traceId].data.push((res) => handlers.data(data, res));
    traceMap.value[traceId].error.push((err) => handlers.error(data, err));
    traceMap.value[traceId].complete.push((end) => handlers.complete(data, end));
    if (handlers.onActivity) traceMap.value[traceId].activity.push(handlers.onActivity);

    // If the stream connection is already initiated for this trace, exit early
    if (traceMap.value[traceId].isInitiated) {
      return;
    }

    // Mark this trace as initiated
    traceMap.value[traceId].isInitiated = true;

    // Initiate the HTTP/2 stream connection
    initiateStreamConnection(data);
  };

  const initiateStreamConnection = async (data: {
    queryReq: SearchRequestPayload | any;
    type: "search" | "histogram" | "pageCount" | "values" | "promql" | "traces";
    traceId: string;
    org_id: string;
    pageType?: string;
    searchType?: string;
    meta?: any;
    clear_cache?: boolean;
    use_cache?: boolean;
  }) => {
    const { traceId, org_id, type, queryReq, searchType, pageType, meta, clear_cache } = data;
    const abortController = new AbortController();

    // Store the abort controller for this trace
    abortControllers.value[traceId] = abortController;
    traceMap.value[traceId].abortController = abortController;
    const streamId = `${++lastStreamNumber}:${traceId}`;
    traceMap.value[traceId].streamId = streamId;
    const ownsTrace = () => traceMap.value[traceId]?.streamId === streamId;

    // Construct URL based on search type
    let url = "";
    const use_cache =
      data.use_cache ??
      ((window as any).use_cache !== undefined ? (window as any).use_cache : true);

    // Check if this is a multi-stream request (similar to search.ts logic)
    const isMultiStream = typeof queryReq.query?.sql !== "string";

    //TODO OK: Create method to get the url based on the type
    if (type === "search" || type === "histogram" || type === "pageCount") {
      const streamEndpoint = isMultiStream ? "_search_multi_stream" : "_search_stream";

      url = `/${streamEndpoint}?type=${pageType}&search_type=${searchType}&use_cache=${use_cache}`;
      if (meta?.dashboard_id) url += `&dashboard_id=${meta?.dashboard_id}`;
      if (meta?.dashboard_name)
        url += `&dashboard_name=${encodeURIComponent(meta?.dashboard_name)}`;
      if (meta?.folder_id) url += `&folder_id=${meta?.folder_id}`;
      if (meta?.folder_name) url += `&folder_name=${encodeURIComponent(meta?.folder_name)}`;
      if (meta?.panel_id) url += `&panel_id=${meta?.panel_id}`;
      if (meta?.panel_name) url += `&panel_name=${encodeURIComponent(meta?.panel_name)}`;
      if (meta?.run_id) url += `&run_id=${meta?.run_id}`;
      if (meta?.tab_id) url += `&tab_id=${meta?.tab_id}`;
      if (meta?.tab_name) url += `&tab_name=${encodeURIComponent(meta?.tab_name)}`;
      if (meta?.fallback_order_by_col)
        url += `&fallback_order_by_col=${meta?.fallback_order_by_col}`;
      if (clear_cache) url += `&clear_cache=${clear_cache}`;
      if (meta?.security_scope) url += `&security_scope=true`;
      if (meta?.is_ui_histogram) url += `&is_ui_histogram=${meta?.is_ui_histogram}`;
    } else if (type === "values") {
      url = `/_values_stream`;
      if (meta?.keyword) url += `?keyword=${encodeURIComponent(meta.keyword)}`;
    } else if (type === "promql") {
      // PromQL streaming endpoint
      // For instant queries, set start == end to get a single evaluation point
      const queryType = queryReq.query_type || "range";
      const startTime = queryType === "instant" ? queryReq.end_time : queryReq.start_time;
      const endTime = queryReq.end_time;

      // Always use query_range endpoint (returns matrix format)
      url = `/prometheus/api/v1/query_range?use_streaming=true&use_cache=${use_cache}&start=${startTime}&end=${endTime}&step=${queryReq.step}&query=${encodeURIComponent(queryReq.query)}`;

      // Add common metadata parameters
      if (meta?.dashboard_id) url += `&dashboard_id=${meta?.dashboard_id}`;
      if (meta?.dashboard_name)
        url += `&dashboard_name=${encodeURIComponent(meta?.dashboard_name)}`;
      if (meta?.folder_id) url += `&folder_id=${meta?.folder_id}`;
      if (meta?.folder_name) url += `&folder_name=${encodeURIComponent(meta?.folder_name)}`;
      if (meta?.panel_id) url += `&panel_id=${meta?.panel_id}`;
      if (meta?.panel_name) url += `&panel_name=${encodeURIComponent(meta?.panel_name)}`;
      if (meta?.run_id) url += `&run_id=${meta?.run_id}`;
      if (meta?.tab_id) url += `&tab_id=${meta?.tab_id}`;
      if (meta?.tab_name) url += `&tab_name=${encodeURIComponent(meta?.tab_name)}`;
    } else if (type === "traces") {
      // Traces latest_stream endpoint — GET with query params
      const {
        stream_name,
        filter,
        start_time,
        end_time,
        from,
        size,
        timeout,
        sort_by,
        sort_order,
      } = queryReq;
      url = `/${stream_name}/traces/latest_stream?filter=${encodeURIComponent(filter || "")}&start_time=${start_time}&end_time=${end_time}&from=${from ?? 0}&size=${size ?? 25}`;
      if (timeout) url += `&timeout=${timeout}`;
      if (sort_by) url += `&sort_by=${encodeURIComponent(sort_by)}`;
      if (sort_order) url += `&sort_order=${sort_order}`;
    }

    url = `${store.state.API_ENDPOINT}/api/${org_id}` + url;

    try {
      // The worker script loads before this request waits on a connection; slow reads queued later cannot starve it.
      createStreamWorker();
      const spanId = getUUID().replace(/-/g, "").slice(0, 16);
      const traceparent = `00-${traceId}-${spanId}-01`;

      // Make the HTTP/2 streaming request
      const useGetMethod = type === "promql" || type === "traces";
      const fetchOptions: any = {
        method: useGetMethod ? "GET" : "POST",
        credentials: "include",
        headers: {
          traceparent: traceparent,
        },
        signal: abortController.signal,
      };

      // Add Content-Type and body only for POST requests
      if (!useGetMethod) {
        fetchOptions.headers["Content-Type"] = "application/json";
        fetchOptions.body = JSON.stringify(
          isMultiStream && type != "values" ? queryReq.query : queryReq,
        );
      }

      let response = await fetch(url, fetchOptions);
      if (!ownsTrace()) return;

      // Handle 401: attempt SSO token refresh then retry the request once.
      // This mirrors the axios interceptor in http.ts for non-streaming requests.
      if (!response.ok && response.status === 401) {
        if (endedByUnauthorized(store.state.zoConfig)) return cleanUpListeners(traceId);
        let outcome;
        try {
          outcome = await attemptTokenRefresh(url);
        } catch {
          // Refresh failed — logout/reload already handled inside attemptTokenRefresh
          if (ownsTrace()) cleanUpListeners(traceId);
          return;
        }
        if (!ownsTrace()) return;
        response = await fetch(url, fetchOptions);
        if (!ownsTrace()) return;
        if (outcome === "refused" && response.status === 401) await endSession();
      }

      if (!response.ok) {
        const body = await response.json().catch(() => NOT_JSON);
        // A cancel aborts the body read; a dropped trace owes no toast and no error.
        if (!ownsTrace()) return;
        // Native fetch skips the axios interceptor, so the shared outage toast is raised here.
        const outage = isAuthzOutage(response.status, response.headers?.get("x-o2-authz"), body);
        if (outage) notifyAuthzUnavailable();
        if (body === NOT_JSON && !outage) throw response;
        const details = body === NOT_JSON ? withErrorFields(response) : body;
        // A PromQL body carries its own `status: "error"`, which must not hide the HTTP status.
        onError(traceId, {
          ...details,
          status: response.status,
          ...(outage && { error_code: "authz_unavailable" }),
        });
        return;
      }

      // Set up worker for stream processing
      const worker = createStreamWorker();

      if (worker) {
        // Set up worker message handling
        const dispatchWorkerEvent = (type: string, eventStreamId: string, data: any) => {
          const eventTraceId = eventStreamId.slice(eventStreamId.indexOf(":") + 1);
          const trace = traceMap.value[eventTraceId];
          if (trace?.streamId !== eventStreamId) return;
          switch (type) {
            case "search_response_metadata":
              onData(eventTraceId, "search_response_metadata", data);
              break;
            case "search_response_hits":
              onData(eventTraceId, "search_response_hits", data);
              break;
            case "promql_response":
              onData(eventTraceId, "promql_response", data);
              break;
            case "promql_metadata":
              onData(eventTraceId, "promql_metadata", data);
              break;
            case "progress":
              onData(eventTraceId, "progress", data);
              break;
            case "error":
              onError(eventTraceId, data);
              // Such an error ends a search or, for PromQL, results the page no longer reads. After any
              // other one searches still run; aborting cancels them by trace id, and a retry's too.
              if (data?.code !== undefined && data.query_index === undefined)
                trace.abortController?.abort();
              break;
            case "end":
              onEnd(eventTraceId, data?.partial === true);
              break;
          }
        };

        worker.onmessage = (event) => {
          const { type, traceId: eventStreamId, data, events } = event.data;
          if (type === "batch" && events) {
            // Worker sent multiple events from one chunk as a batch.
            // Dispatch all in the same macrotask so microtask batching works.
            for (const evt of events) {
              dispatchWorkerEvent(evt.type, evt.traceId, evt.data);
            }
          } else {
            dispatchWorkerEvent(type, eventStreamId, data);
          }
        };
      } else {
        throw new Error("Worker is not supported");
      }

      // Get the ReadableStream
      const readableStream = response.body;

      if (!readableStream) {
        throw new Error("Response body is null");
      }

      // Start the stream in the worker
      if (worker) {
        // patchNsFields: true for traces streams so the worker can inject exact
        // string shadow fields (_start_time_ns/_end_time_ns) before JSON.parse
        // corrupts 19-digit nanosecond timestamps. Spans mode uses type="search"
        // with pageType="traces"; aggregation mode uses type="traces" directly.
        const patchNsFields = type === "traces" || (type === "search" && pageType === "traces");

        // Initialize the stream in the worker
        worker.postMessage({
          action: "startStream",
          traceId: streamId,
          patchNsFields,
        });

        // For Safari compatibility: manually read the stream and send chunks to worker
        const reader = readableStream.getReader();
        const decoder = new TextDecoder();
        let ended = false;

        (async () => {
          try {
            while (true) {
              // Check if this trace is still active before reading
              if (abortController.signal.aborted) {
                // console.log('Trace no longer active, stopping stream reading for traceId:', traceId);
                break;
              }

              const { done, value } = await reader.read();

              if (ownsTrace()) for (const handler of traceMap.value[traceId].activity) handler();

              if (done) {
                worker.postMessage({
                  action: "endStream",
                  traceId: streamId,
                });
                ended = true;
                break;
              }

              // After an error the rest is read but not used, so the server's other queries can finish.
              if (!ownsTrace()) {
                // console.log('Trace cancelled during processing, skipping chunk for traceId:', traceId);
                continue;
              }

              // Decode and send chunks to the worker
              const chunk = decoder.decode(value, { stream: true });
              worker.postMessage({
                action: "processChunk",
                traceId: streamId,
                chunk,
              });
            }
          } catch (error) {
            if (!ownsTrace()) {
              // The page cancelled or replaced this request. Any other abort is reported below.
            } else if ((error as any).status === 401) {
              try {
                await attemptTokenRefresh(url);
                // Refresh succeeded but stream is broken — signal error so UI can retry
                if (ownsTrace()) {
                  onError(traceId, {
                    status: 401,
                    message: gt("search.sessionRefreshedRetrySearch"),
                  });
                }
              } catch {
                // Refresh failed — logout/reload already handled inside attemptTokenRefresh
                if (ownsTrace()) cleanUpListeners(traceId);
              }
            } else {
              // A dropped connection (offline, sleep, tab freeze) is not an app fault.
              if (isNetworkFailure(error)) console.warn("Error reading stream:", error);
              else console.error("Error reading stream:", error);
              onError(traceId, withErrorFields(error));
            }
          } finally {
            // Without an end the worker would keep the unfinished event for the session.
            if (!ended) dropFromWorker(streamId);
            // Always release the reader lock to prevent resource leaks
            try {
              reader.releaseLock();
            } catch (releaseError) {
              // Ignore errors when releasing lock on already aborted stream
              // console.log('Reader lock already released for traceId:', traceId);
            }
          }
        })();
      } else {
        throw new Error("Worker is not supported");
      }

      // Store reference to abort controller for cancellation
      activeStreamId.value = traceId;
    } catch (error) {
      if (!ownsTrace()) return;
      if ((error as any).status === 401) {
        // A refresh was already attempted in Path 1 (initial fetch 401 handler).
        // Reaching here means the refresh didn't help or json() parsing failed
        // on a 401 response — fall back to logout.
        expireSession(store);
        cleanUpListeners(traceId);
      } else {
        onError(traceId, withErrorFields(error));
      }
    }
  };

  const cancelStreamQueryBasedOnRequestId = (payload: { trace_id: string; org_id: string }) => {
    const { trace_id } = payload;

    // Check if this trace is still active before attempting cancellation
    if (!traceMap.value[trace_id]) {
      // console.log('Trace already cleaned up for traceId:', trace_id);
      return;
    }

    if (abortControllers.value[trace_id]) {
      abortControllers.value[trace_id].abort();
      delete abortControllers.value[trace_id];
    }

    // Also cancel in worker
    dropFromWorker(traceMap.value[trace_id].streamId ?? trace_id);

    cleanUpListeners(trace_id);
  };

  const dropFromWorker = (streamId: string) =>
    streamWorker?.postMessage({ action: "cancelStream", traceId: streamId });

  const cleanUpListeners = (traceId: string) => {
    if (traceMap.value[traceId]) {
      delete traceMap.value[traceId];
    }
    // Also release the controller: leaving it here after a normal completion
    // leaked it (and the panel state its abort listeners hold) for the session.
    if (abortControllers.value[traceId]) {
      delete abortControllers.value[traceId];
    }
  };

  const closeStreamWithError = () => {
    Object.keys(abortControllers.value).forEach((traceId) => {
      abortControllers.value[traceId].abort();
      delete abortControllers.value[traceId];
    });

    // Close all streams in worker
    if (streamWorker) {
      streamWorker.postMessage({
        action: "closeAll",
      });
    }

    Object.keys(traceMap.value).forEach((traceId) => {
      delete traceMap.value[traceId];
    });

    activeStreamId.value = null;
  };

  const closeStream = () => {
    Object.keys(abortControllers.value).forEach((traceId) => {
      abortControllers.value[traceId].abort();
      delete abortControllers.value[traceId];
    });

    // Close all streams in worker
    if (streamWorker) {
      streamWorker.postMessage({
        action: "closeAll",
      });
    }

    Object.keys(traceMap.value).forEach((traceId) => {
      delete traceMap.value[traceId];
    });

    activeStreamId.value = null;
  };

  const resetAuthToken = async () => {
    await authService.refresh_token();
  };

  const convertToWsResponse = (traceId: string, response: any, type: StreamResponseType) => {
    let resp = {
      content: {
        results: response.results || response,
        streaming_aggs: response.streaming_aggs,
        time_offset: response?.time_offset || {},
        trace_id: traceId,
      },
      type: type,
    };
    return resp;
  };

  const convertToWsError = (traceId: string, response: any) => {
    return {
      content: {
        ...response,
        trace_id: traceId,
      },
      type: "error",
    };
  };

  const convertToWsEventProgress = (traceId: string, response: any) => {
    return {
      content: {
        percent: response?.percent,
      },
      type: "event_progress",
    };
  };

  const convertToWsEnd = () => {
    return {
      content: {
        end: true,
      },
      type: "end",
    };
  };

  const convertToPromQLResponse = (traceId: string, response: any) => {
    // Backend sends: PromqlResponse { data: QueryResult { result_type, result } }
    // We need to extract the QueryResult and return it in a format compatible with the old API
    return {
      content: {
        results: response.data || response, // This contains { result_type, result }
        trace_id: traceId,
      },
      type: "promql_response",
    };
  };

  const convertToPromQLMetadata = (traceId: string, response: any) => {
    return {
      content: {
        ...response,
        trace_id: response.trace_id || traceId,
      },
      type: "promql_metadata",
    };
  };

  const wsMapper = {
    search_response_metadata: convertToWsResponse,
    search_response_hits: convertToWsResponse,
    promql_response: convertToPromQLResponse,
    promql_metadata: convertToPromQLMetadata,
    progress: convertToWsEventProgress,
    error: convertToWsError,
    end: convertToWsEnd,
  };

  return {
    fetchQueryDataWithHttpStream,
    cancelStreamQueryBasedOnRequestId,
    closeStreamWithError,
    closeStream,
    resetAuthToken,
    onData,
    onEnd,
    abortControllers,
    traceMap,
    activeStreamId,
    streamConnections,
    errorOccurred,
    convertToWsResponse,
    convertToWsError,
    convertToWsEventProgress,
    convertToWsEnd,
    wsMapper,
    onError,
  };
};

export default useHttpStreaming;
