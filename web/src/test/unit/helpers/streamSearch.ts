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

import { b64DecodeUnicode } from "@/utils/zincutils";

/** One search as `_search_stream` receives it, with its SQL decoded. */
export interface StreamedSearch {
  sql: string;
  startTime: number;
  endTime: number;
  size: number;
  org: string;
  streamType: string;
  searchType: string;
  meta?: Record<string, unknown>;
  traceId: string;
}

type Rows = Record<string, unknown>[];

/** Stands in for `useHttpStreaming()`: `search` answers with rows (`cutShort` once the stream breaks off), or rejects with the server's error text. */
export const streamSearchMock = (
  search: (_request: StreamedSearch) => Promise<Rows | { cutShort: Rows }>,
  cancel: (_request: { trace_id: string; org_id: string }) => void = () => undefined,
) => ({
  fetchQueryDataWithHttpStream: async (payload: any, handlers: any) => {
    const { query } = payload.queryReq;
    try {
      const answer = await search({
        sql: b64DecodeUnicode(query.sql) ?? "",
        startTime: query.start_time,
        endTime: query.end_time,
        size: query.size,
        org: payload.org_id,
        streamType: payload.pageType,
        searchType: payload.searchType,
        meta: payload.meta,
        traceId: payload.traceId,
      });
      const partial = !Array.isArray(answer);
      const hits = Array.isArray(answer) ? answer : answer.cutShort;
      handlers.data(payload, { type: "search_response_hits", content: { results: { hits } } });
      handlers.complete(payload, { type: "end", traceId: payload.traceId, partial });
    } catch (error) {
      handlers.error(payload, { content: { message: (error as Error).message } });
    }
  },
  cancelStreamQueryBasedOnRequestId: cancel,
});
