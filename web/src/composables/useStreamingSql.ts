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

import useHttpStreaming from "@/composables/useStreamingSearch";
import { generateTraceContext } from "@/utils/zincutils";

export interface StreamSqlRequest {
  orgId: string;
  sql: string;
  startTime: number;
  endTime: number;
  from?: number;
  size?: number;
  pageType?: string;
  searchType?: string;
  useCache?: boolean;
  queryFn?: string;
  regions?: string[];
  clusters?: string[];
  signal?: AbortSignal;
}

const abortError = () => {
  const err = new Error("Aborted");
  err.name = "AbortError";
  return err;
};

/** Runs a SQL search over `_search_stream` with optional AbortSignal cancellation. */
export function streamSqlQuery<T = Record<string, any>>(req: StreamSqlRequest): Promise<T[]> {
  if (req.signal?.aborted) return Promise.reject(abortError());
  const { fetchQueryDataWithHttpStream, cancelStreamQueryBasedOnRequestId } = useHttpStreaming();
  const { traceId } = generateTraceContext();

  return new Promise<T[]>((resolve, reject) => {
    let settled = false;
    let streamingAggs = false;
    let hits: T[] = [];
    const metadataHits: T[] = [];

    const cleanup = () => {
      req.signal?.removeEventListener("abort", onAbort);
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      cancelStreamQueryBasedOnRequestId({ trace_id: traceId, org_id: req.orgId });
      reject(abortError());
    };

    req.signal?.addEventListener("abort", onAbort, { once: true });

    fetchQueryDataWithHttpStream(
      {
        queryReq: {
          query: {
            sql: req.sql,
            start_time: req.startTime,
            end_time: req.endTime,
            from: req.from ?? 0,
            size: req.size ?? 100,
            ...(req.queryFn ? { query_fn: req.queryFn } : {}),
          },
          ...(req.regions?.length ? { regions: req.regions } : {}),
          ...(req.clusters?.length ? { clusters: req.clusters } : {}),
        },
        type: "search",
        pageType: req.pageType ?? "logs",
        searchType: req.searchType ?? "ui",
        traceId,
        org_id: req.orgId,
        use_cache: req.useCache,
      },
      {
        data: (_payload: unknown, response: any) => {
          if (settled) return;
          const content = response?.content ?? {};
          const results = content.results ?? {};
          if (response?.type === "search_response_metadata") {
            streamingAggs ||= Boolean(results.streaming_aggs ?? content.streaming_aggs);
            if (Array.isArray(results.hits)) metadataHits.push(...results.hits);
            return;
          }
          if (response?.type !== "search_response_hits") return;
          const chunk: T[] = results.hits ?? content.hits ?? [];
          if (!Array.isArray(chunk) || !chunk.length) return;
          hits = streamingAggs ? [...chunk] : [...hits, ...chunk];
        },
        error: (_payload: unknown, response: any) => {
          if (settled) return;
          settled = true;
          cleanup();
          const body = response?.content ?? response ?? {};
          if (body instanceof Error) {
            reject(body);
            return;
          }
          const error: any = new Error(
            String(body.message ?? body.error ?? body.error_detail ?? "Search failed"),
          );
          error.status = body.status;
          error.code = body.code;
          error.response = { status: body.status, data: body };
          reject(error);
        },
        complete: () => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(hits.length ? hits : metadataHits);
        },
      },
    );
  });
}
