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
import { createStreamingHits, mergeHits } from "@/utils/traces/streamingHits";
import { IncompleteSearchError, searchFailed } from "@/utils/searchComplete";
import type { StreamEnd } from "@/composables/useStreamingSearch";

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

/**
 * Minimal SQL query runner against the traces stream search endpoint.
 * Used by LLM Insights panels and composables — accumulates hits across
 * streamed pages and resolves once the request completes.
 *
 * Returns:
 *   - `executeQuery(sql, startTime, endTime)` → `Promise<any[]>` of all
 *     hits collected from the streamed response. Rejects with an `Error`
 *     enriched with `.status`, `.code`, `.raw` if the server signals
 *     failure.
 *   - `cancelAll()` → cancels every in-flight query started by this
 *     composable instance (by their generated trace IDs).
 *
 * Uses the org's `sql_base64_enabled` config to decide whether to send
 * SQL as base64 or plain text — matches the convention used elsewhere
 * in the codebase.
 *
 * @example
 *   const { executeQuery, cancelAll } = useLLMStreamQuery();
 *   const rows = await executeQuery(
 *     `SELECT count(*) FROM "default"`,
 *     1700000000000000,
 *     1700001000000000,
 *   );
 *   // ... later, on unmount:
 *   cancelAll();
 */
export function useLLMStreamQuery() {
  const store = useStore();
  const { fetchQueryDataWithHttpStream, cancelStreamQueryBasedOnRequestId } = useHttpStreaming();

  const activeTraceIds = new Set<string>();

  function cancelAll() {
    activeTraceIds.forEach((id) => {
      cancelStreamQueryBasedOnRequestId({
        trace_id: id,
        org_id: store.state.selectedOrganization.identifier,
      });
    });
    activeTraceIds.clear();
  }

  function querySize(sql: string): number {
    const limitMatch = sql.match(/\bLIMIT\s+(\d+)\b/i);
    return limitMatch ? parseInt(limitMatch[1], 10) : 1000;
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
  ): Promise<any[]> {
    const useBase64 = store.state.zoConfig?.sql_base64_enabled;
    const response = await searchService.search({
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
    });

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
    /** `rejectIncomplete`: a partial or errored answer rejects with `IncompleteSearchError` instead of resolving. */
    opts: { rejectIncomplete?: boolean } = {},
  ): Promise<any[]> {
    return new Promise((resolve, reject) => {
      const traceId = generateTraceContext().traceId;
      activeTraceIds.add(traceId);
      let incomplete = false;
      let accumulated: any[] = [];
      const metadataHits: any[] = [];
      const step = createStreamingHits();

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
          org_id: store.state.selectedOrganization.identifier,
        },
        {
          data: (_payload: any, response: any) => {
            // Hits arrive on `search_response_hits` events; the preceding
            // `search_response_metadata` event can carry the same hits again
            // (e.g. cached results). Accumulating from both duplicates every
            // row — the dashboard SQL executor appends only on hits events.
            // Metadata hits are kept separately as a fallback for responses
            // that never emit a hits event.
            const hits: any[] = response.content?.results?.hits || [];
            if (searchFailed(response.content?.results)) incomplete = true;
            const merge = step(response);
            if (hits.length === 0) return;
            if (response.type === "search_response_hits") {
              accumulated = mergeHits(accumulated, hits, merge);
            } else {
              metadataHits.push(...hits);
            }
          },
          error: (_payload: any, response: any) => {
            activeTraceIds.delete(traceId);
            reject(streamQueryError(response));
          },
          complete: (_payload: any, end?: StreamEnd) => {
            activeTraceIds.delete(traceId);
            if (opts.rejectIncomplete && (incomplete || end?.partial === true)) {
              reject(new IncompleteSearchError("Incomplete stream search"));
              return;
            }
            resolve(accumulated.length > 0 ? accumulated : metadataHits);
          },
          reset: () => {},
        },
      );
    });
  }

  return { executeQuery, executeQueryOnce, cancelAll };
}
