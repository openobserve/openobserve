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

import { b64EncodeUnicode, generateTraceContext } from "@/utils/zincutils";
import { gt } from "@/types/i18n";
import useHttpStreaming from "@/composables/useStreamingSearch";
import searchService from "@/services/search";
import { useStore } from "vuex";
import config from "@/aws-exports";
import { createStreamingHits, mergeHits } from "@/utils/traces/streamingHits";
import { IncompleteSearchError, failureReasons, searchFailed } from "@/utils/searchComplete";
import type { StreamEnd } from "@/composables/useStreamingSearch";
import type { TracesAnswer } from "@/utils/traces/tracesRunNotice";

interface StreamErrorBody {
  message?: string;
  error?: string;
  error_detail?: string;
  status?: number;
  code?: number;
}

export type StreamQueryError = Error & { status?: number; code?: number; raw: unknown };

/** Unwraps useStreamingSearch's `{ content: { ...errorBody, trace_id } }` into an Error with the server message. */
export function streamQueryError(
  response: { content?: StreamErrorBody } | StreamErrorBody | undefined,
): StreamQueryError {
  const outer = (response ?? {}) as StreamErrorBody & { content?: StreamErrorBody };
  const body = outer.content ?? outer;
  const message =
    body.message ||
    body.error ||
    body.error_detail ||
    outer.message ||
    gt("traces.failedToFetchQueryData");
  return Object.assign(new Error(message), {
    status: body.status ?? outer.status,
    code: body.code ?? outer.code,
    raw: response,
  });
}

/** Stops queries on the server by trace id; only enterprise builds run the query manager, as in Logs. */
export function cancelQueriesOnServer(orgId: string, traceIds: string[]) {
  if (traceIds.length === 0 || config.isEnterprise !== "true") return;
  searchService.delete_running_queries(orgId, traceIds).catch(() => {});
}

export { isCancelledRequest } from "@/utils/isCancelledRequest";

/** Rows asked for when the SQL has no LIMIT. The server sends no notice when it cuts rows off at this size. */
export const DEFAULT_QUERY_ROWS = 1000;

/** SQL over the streaming search for the AI pages; `cancelAll` stops every query this instance started without a signal of its own, in the query manager too with `cancelOnServer`. */
export function useLLMStreamQuery(opts: { cancelOnServer?: boolean } = {}) {
  const store = useStore();
  const { fetchQueryDataWithHttpStream, cancelStreamQueryBasedOnRequestId } = useHttpStreaming();

  const activeTraceIds = new Set<string>();
  const activeRequests = new Map<string, { controller: AbortController; onServer: boolean }>();

  function cancelAll() {
    const orgId = store.state.selectedOrganization.identifier;
    const traceIds = [...activeTraceIds];
    activeTraceIds.forEach((id) => {
      cancelStreamQueryBasedOnRequestId({ trace_id: id, org_id: orgId });
    });
    activeTraceIds.clear();
    activeRequests.forEach(({ controller, onServer }, id) => {
      controller.abort();
      if (onServer) traceIds.push(id);
    });
    activeRequests.clear();
    if (opts.cancelOnServer) cancelQueriesOnServer(orgId, traceIds);
  }

  /** Runs a one-shot request under `cancelAll`; `onServer` marks requests the query manager knows by their traceparent. */
  async function runCancellable<T>(
    request: (ctx: { signal: AbortSignal; traceparent: string }) => Promise<T>,
    { onServer = false, signal }: { onServer?: boolean; signal?: AbortSignal } = {},
  ): Promise<T> {
    const { traceId, traceparent } = generateTraceContext();
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (signal?.aborted) abort();
    signal?.addEventListener("abort", abort, { once: true });
    activeRequests.set(traceId, { controller, onServer });
    try {
      return await request({ signal: controller.signal, traceparent });
    } finally {
      activeRequests.delete(traceId);
      signal?.removeEventListener("abort", abort);
    }
  }

  function querySize(sql: string): number {
    const limitMatch = sql.match(/\bLIMIT\s+(\d+)\b/i);
    return limitMatch ? parseInt(limitMatch[1], 10) : DEFAULT_QUERY_ROWS;
  }

  /**
   * Execute one full-range search without time-slice streaming.
   *
   * Window functions such as ROW_NUMBER() must see the complete selected time
   * range to choose a single latest record. The streaming endpoint evaluates
   * non-streamable SQL independently for each time slice, which can reintroduce
   * duplicates and can reduce a histogram to only its final slice. Use this
   * path for queries whose correctness depends on a global window.
   */
  async function executeQueryOnce(
    sql: string,
    startTime: number,
    endTime: number,
    pageType: "traces" | "logs" | "metrics" = "traces",
    signal?: AbortSignal,
  ): Promise<any[]> {
    const useBase64 = store.state.zoConfig?.sql_base64_enabled;
    const response = await runCancellable(
      (ctx) =>
        searchService.search({
          org_identifier: store.state.selectedOrganization.identifier,
          query: {
            query: {
              sql: useBase64 ? b64EncodeUnicode(sql) : sql,
              start_time: startTime,
              end_time: endTime,
              from: 0,
              size: querySize(sql),
            },
            ...(useBase64 ? { encoding: "base64" } : {}),
          },
          page_type: pageType,
          traceparent: ctx.traceparent,
          cancel_by_traceparent: true,
          signal: ctx.signal,
        }),
      { onServer: true, signal },
    );

    return response?.data?.hits ?? response?.data?.results?.hits ?? [];
  }

  function executeQuery(
    sql: string,
    startTime: number,
    endTime: number,
    /** Stream type to scope the search against. Defaults to `"traces"` for
     * backwards compatibility with LLM Insights; pass `"logs"` for log streams
     * (e.g. `_llm_scores`), `"metrics"` for metric streams, etc. */
    pageType: "traces" | "logs" | "metrics" = "traces",
    /** `rejectIncomplete`: a partial or errored answer rejects with `IncompleteSearchError` instead of resolving.
     * `onAnswer`: receives each answer's results, for a caller that shows partial rows and their reason.
     * `onIncomplete`: called with the server's reasons just before such an answer resolves with the rows it has.
     * `signal`: cancels only this query, which then rejects; `cancelAll` leaves it running.
     * `orgId`: the org a caller's work started in, when the selected one can change before this query. */
    queryOpts: {
      rejectIncomplete?: boolean;
      onAnswer?: (results: TracesAnswer) => void;
      onIncomplete?: (reasons: string[]) => void;
      signal?: AbortSignal;
      orgId?: string;
    } = {},
  ): Promise<any[]> {
    return new Promise((resolve, reject) => {
      if (queryOpts.signal?.aborted) {
        reject(new DOMException("Aborted", "AbortError"));
        return;
      }
      const orgId = queryOpts.orgId ?? store.state.selectedOrganization.identifier;
      const traceId = generateTraceContext().traceId;
      // Another view can share a query that has a signal, so only that signal ends it, not `cancelAll`.
      if (!queryOpts.signal) activeTraceIds.add(traceId);
      let settled = false;
      let incomplete = false;
      const reasons = new Set<string>();
      let accumulated: any[] = [];
      const metadataHits: any[] = [];
      const step = createStreamingHits();

      const onAbort = () => {
        if (settled) return;
        settled = true;
        cancelStreamQueryBasedOnRequestId({ trace_id: traceId, org_id: orgId });
        if (opts.cancelOnServer) cancelQueriesOnServer(orgId, [traceId]);
        reject(new DOMException("Aborted", "AbortError"));
      };
      queryOpts.signal?.addEventListener("abort", onAbort, { once: true });
      const cleanup = () => {
        settled = true;
        activeTraceIds.delete(traceId);
        queryOpts.signal?.removeEventListener("abort", onAbort);
      };

      // SQL's own LIMIT becomes `size` so the backend doesn't scan more rows than needed.
      const size = querySize(sql);

      // Match the rest of the codebase: only base64-encode when the
      // org/instance has sql_base64_enabled. Plain SQL is fine otherwise.
      const useBase64 = store.state.zoConfig?.sql_base64_enabled;
      fetchQueryDataWithHttpStream(
        {
          queryReq: {
            query: {
              sql: useBase64 ? b64EncodeUnicode(sql) : sql,
              start_time: startTime,
              end_time: endTime,
              from: 0,
              size,
            },
            ...(useBase64 ? { encoding: "base64" } : {}),
          },
          type: "search",
          pageType,
          searchType: "ui",
          traceId,
          org_id: orgId,
        },
        {
          data: (_payload: any, response: any) => {
            if (settled) return;
            // Hits arrive on `search_response_hits` events; the preceding
            // `search_response_metadata` event can carry the same hits again
            // (e.g. cached results). Accumulating from both duplicates every
            // row — the dashboard SQL executor appends only on hits events.
            // Metadata hits are kept separately as a fallback for responses
            // that never emit a hits event.
            const hits: any[] = response.content?.results?.hits || [];
            if (searchFailed(response.content?.results)) {
              incomplete = true;
              failureReasons(response.content?.results).forEach((reason) => reasons.add(reason));
            }
            queryOpts.onAnswer?.(response.content?.results ?? {});
            const merge = step(response);
            if (hits.length === 0) return;
            if (response.type === "search_response_hits") {
              accumulated = mergeHits(accumulated, hits, merge);
            } else {
              metadataHits.push(...hits);
            }
          },
          error: (_payload: any, response: any) => {
            if (settled) return;
            cleanup();
            reject(streamQueryError(response));
          },
          complete: (_payload: any, end?: StreamEnd) => {
            if (settled) return;
            cleanup();
            const rows = accumulated.length > 0 ? accumulated : metadataHits;
            if (incomplete || end?.partial === true) {
              if (queryOpts.rejectIncomplete) {
                reject(new IncompleteSearchError("Incomplete stream search", rows));
                return;
              }
              queryOpts.onIncomplete?.([...reasons]);
            }
            resolve(rows);
          },
          reset: () => {},
        },
      );
    });
  }

  return { executeQuery, executeQueryOnce, runCancellable, cancelAll };
}
