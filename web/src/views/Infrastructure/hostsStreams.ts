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

// The Hosts page's streaming requests, each settling once: with the whole answer, an error, or an abort.

import { streamSearch, type SearchStream } from "@/composables/assistant/pure";
import streamService from "@/services/stream";
import { generateTraceContext } from "@/utils/zincutils";
import type { RangeSeries } from "./hostsLoadTrend";
import { LOAD_15M_STREAM } from "./hostsQueries";

type FetchStream = SearchStream["fetchQueryDataWithHttpStream"];

interface StreamWindow {
  orgId: string;
  start: number;
  end: number;
}

export interface StreamedRows<T> {
  hits: T[];
  /** The server read less than the range asked for, so rows may be missing. */
  partial: boolean;
}

type Field = { name: string };

const COLUMNS_TTL_MS = 5 * 60 * 1000;

const columnsByStream = new Map<string, { at: number; columns: Promise<ReadonlySet<string>> }>();

/** Re-read after a few minutes, so a label that starts arriving is picked up. */
export function loadStreamColumns(
  orgId: string,
  streamName = LOAD_15M_STREAM,
): Promise<ReadonlySet<string>> {
  const key = `${orgId}/${streamName}`;
  const cached = columnsByStream.get(key);
  if (cached && Date.now() - cached.at < COLUMNS_TTL_MS) return cached.columns;
  // The list works without any other stream, so a refused read there must not put a notice on the page.
  const quiet = streamName === LOAD_15M_STREAM ? [] : [{ silentForbidden: true }];
  const columns = streamService
    .schema(orgId, streamName, "metrics", ...quiet)
    .then((res: { data?: { schema?: Field[]; uds_schema?: Field[] } }) => {
      // With a user-defined schema set, SQL can name only its fields.
      const { schema = [], uds_schema: uds } = res?.data ?? {};
      return new Set((uds?.length ? uds : schema).map((field) => field.name));
    })
    .catch((error: unknown) => {
      columnsByStream.delete(key);
      throw error;
    });
  columnsByStream.set(key, { at: Date.now(), columns });
  return columns;
}

export async function streamRows<T>(
  stream: SearchStream,
  { orgId, start, end, sql, size }: StreamWindow & { sql: string; size: number },
  signal: AbortSignal,
): Promise<StreamedRows<T>> {
  const request = { org: orgId, sql, startTime: start, endTime: end, size, signal };
  const source = whole(stream);
  let partial = false;
  const fetchQueryDataWithHttpStream: FetchStream = (query, handlers) =>
    source.fetchQueryDataWithHttpStream(query, {
      ...handlers,
      data: (payload, frame) => {
        partial ||= isCut(frame?.content?.results);
        handlers.data(payload, frame);
      },
    });
  const answer = await streamSearch(
    { ...source, fetchQueryDataWithHttpStream },
    { ...request, streamType: "metrics" },
    generateTraceContext().traceId,
  );
  return { hits: answer.hits as T[], partial };
}

export function streamSeries(
  stream: SearchStream,
  { orgId, start, end, query, step }: StreamWindow & { query: string; step: string },
  signal: AbortSignal,
): Promise<RangeSeries[]> {
  const { traceId } = generateTraceContext();
  return new Promise((resolve, reject) => {
    const series: RangeSeries[] = [];
    const onAbort = () => {
      stream.cancelStreamQueryBasedOnRequestId({ trace_id: traceId, org_id: orgId });
      reject(new DOMException("Aborted", "AbortError"));
    };
    if (signal.aborted) return reject(new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    const settle = (done: () => void) => {
      signal.removeEventListener("abort", onAbort);
      done();
    };
    void whole(stream).fetchQueryDataWithHttpStream(
      {
        queryReq: { query, start_time: start, end_time: end, step, query_type: "range" },
        type: "promql",
        traceId,
        org_id: orgId,
      },
      {
        data: (_request, frame) => {
          if (frame?.type === "promql_response")
            series.push(...(frame.content?.results?.result ?? []));
        },
        error: (_request, frame) =>
          settle(() => reject(new Error(frame?.content?.message ?? "stream failed"))),
        complete: () => settle(() => resolve(series)),
      },
    );
  });
}

const isCut = (results?: {
  is_partial?: boolean;
  new_start_time?: number;
  function_error?: string | string[];
}) => !!(results?.is_partial || results?.new_start_time || results?.function_error?.length);

/** A body cut before its end is a failure here: the missing hosts would read as gone. */
function whole(stream: SearchStream): SearchStream {
  const fetchQueryDataWithHttpStream: FetchStream = (request, handlers) =>
    stream.fetchQueryDataWithHttpStream(request, {
      ...handlers,
      complete: (payload, end) =>
        end?.partial
          ? handlers.error(payload, { content: { message: "The answer was cut short" } })
          : handlers.complete(payload, end),
    });
  return { ...stream, fetchQueryDataWithHttpStream };
}
