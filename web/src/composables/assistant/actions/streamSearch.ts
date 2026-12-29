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

import type useHttpStreaming from "@/composables/useStreamingSearch";
import type { StreamEnd } from "@/composables/useStreamingSearch";
import { b64EncodeUnicode } from "@/utils/zincutils";
import { createStreamingHits } from "@/utils/traces/streamingHits";

import type { SearchRequest } from "./registry";

export type SearchStream = Pick<
  ReturnType<typeof useHttpStreaming>,
  "fetchQueryDataWithHttpStream" | "cancelStreamQueryBasedOnRequestId"
>;

interface StreamFrame {
  type?: string;
  content?: { results?: unknown } & Record<string, unknown>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const numberOr = (value: unknown, fallback: number): number =>
  typeof value === "number" && Number.isFinite(value) ? value : fallback;

/** `insights` makes the server check the Insights permission instead of Search, as main's Insights panels do. */
export type StreamSearchType = "ui" | "insights" | "dashboards";

export interface StreamSearchRequest extends SearchRequest {
  searchType?: StreamSearchType;
  /** Query-string ids the server records with the search, e.g. `dashboard_id`. */
  meta?: Record<string, unknown>;
  /** Keeps every hit the server sends, for SQL whose own LIMIT may exceed `size`. */
  keepAllHits?: boolean;
}

/** One SQL search over `_search_stream`, folded into the one-shot response shape; rejects like axios (`response.status`, `response.data`). A size of 0 or less keeps every hit. */
export function streamSearch(
  stream: SearchStream,
  request: StreamSearchRequest,
  traceId: string,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const aborted = () => reject(new DOMException("Aborted", "AbortError"));
    if (request.signal.aborted) return aborted();
    const hits: Record<string, unknown>[] = [];
    const cap = request.size > 0 && !request.keepAllHits ? request.size : Infinity;
    const hitsStep = createStreamingHits();
    // A partitioned stream sends metadata per partition; Logs sums them the same way.
    const totals = { total: 0, took: 0, scan_size: 0, seen: false };
    let histogramInterval: number | null = null;
    let settled = false;
    const finish = (settle: () => void) => {
      if (settled) return;
      settled = true;
      request.signal.removeEventListener("abort", onAbort);
      settle();
    };
    const onAbort = () => {
      stream.cancelStreamQueryBasedOnRequestId({ trace_id: traceId, org_id: request.org });
      finish(aborted);
    };
    request.signal.addEventListener("abort", onAbort);
    void stream.fetchQueryDataWithHttpStream(
      {
        queryReq: {
          query: {
            sql: b64EncodeUnicode(request.sql),
            start_time: request.startTime,
            end_time: request.endTime,
            from: 0,
            size: request.size,
            quick_mode: false,
          },
          encoding: "base64",
        },
        type: "search",
        traceId,
        org_id: request.org,
        pageType: request.streamType,
        searchType: request.searchType ?? "ui",
        ...(request.meta ? { meta: request.meta } : {}),
      },
      {
        data: (_request: unknown, frame: StreamFrame) => {
          const results = frame.content?.results;
          if (settled || !isRecord(results) || !frame.type?.startsWith("search_response")) return;
          // Under streaming_aggs each partition and each total is the whole answer so far, as in Logs.
          if (hitsStep(frame) === "replace") hits.length = 0;
          if (frame.type === "search_response_metadata") {
            totals.seen = true;
            const total = numberOr(results.total, 0);
            totals.total = frame.content?.streaming_aggs ? total : totals.total + total;
            totals.took += numberOr(results.took, 0);
            totals.scan_size += numberOr(results.scan_size, 0);
            histogramInterval ??= numberOr(results.histogram_interval, NaN) || null;
          }
          if (!Array.isArray(results.hits)) return;
          if (hits.length < cap)
            hits.push(...results.hits.filter(isRecord).slice(0, cap - hits.length));
        },
        error: (_request: unknown, frame: StreamFrame) => {
          const { trace_id: _trace, ...data } = frame?.content ?? {};
          const status = numberOr(data.status, numberOr(data.code, 0)) || undefined;
          finish(() => reject({ response: { status, data } }));
        },
        complete: (_request: unknown, end?: StreamEnd) => {
          const { seen, ...sums } = totals;
          const interval =
            histogramInterval === null ? {} : { histogram_interval: histogramInterval };
          // A stream cut before `[[DONE]]` holds only part of the result.
          const interrupted = end?.partial ? { interrupted: true } : {};
          finish(() =>
            resolve({
              hits,
              ...(seen ? sums : { total: hits.length }),
              ...interval,
              ...interrupted,
            }),
          );
        },
      },
    );
  });
}
