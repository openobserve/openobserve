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

import { onBeforeUnmount, ref } from "vue";
import store from "@/stores";
import useHttpStreaming from "@/composables/useStreamingSearch";
import { isRangeClamp, toMessages } from "@/utils/dashboard/panelDiagnostics";
import { b64EncodeUnicode, generateTraceContext } from "@/utils/zincutils";

export type AlertStreamQueryState = "idle" | "loading" | "ready" | "failed";

export interface AlertStreamQueryRequest {
  sql: string;
  streamType: string;
  startTime: number;
  endTime: number;
  size: number;
}

interface AlertStreamChunk {
  type?: string;
  content?: {
    streaming_aggs?: boolean;
    results?: {
      hits?: Record<string, unknown>[];
      is_partial?: boolean;
      function_error?: unknown;
      new_start_time?: number;
    };
  };
}

/** One SQL search over the streaming endpoint, collecting every chunk of hits; a new run cancels the last. */
export function useAlertStreamQuery() {
  const { fetchQueryDataWithHttpStream, cancelStreamQueryBasedOnRequestId } = useHttpStreaming();
  const state = ref<AlertStreamQueryState>("idle");
  const hits = ref<Record<string, unknown>[]>([]);
  /** The answer covers less than the range asked for. */
  const partial = ref(false);
  /** Where the answer starts (microseconds) when a query range limit is the only thing missing from it. */
  const cutStartUs = ref<number | null>(null);
  let traceId: string | null = null;

  const cancel = () => {
    if (!traceId) return;
    cancelStreamQueryBasedOnRequestId({
      trace_id: traceId,
      org_id: store.state.selectedOrganization.identifier,
    });
    traceId = null;
  };

  const run = (request: AlertStreamQueryRequest) => {
    cancel();
    const mine = generateTraceContext().traceId;
    traceId = mine;
    hits.value = [];
    partial.value = false;
    cutStartUs.value = null;
    state.value = "loading";
    const owns = () => traceId === mine;
    let streamingAggs = false;
    let onlyCut = true;
    fetchQueryDataWithHttpStream(
      {
        queryReq: {
          query: {
            sql: b64EncodeUnicode(request.sql),
            start_time: request.startTime,
            end_time: request.endTime,
            from: 0,
            size: request.size,
          },
          encoding: "base64",
        },
        type: "search",
        traceId: mine,
        org_id: store.state.selectedOrganization.identifier,
        pageType: request.streamType || "logs",
        searchType: "ui",
      },
      {
        data: (_payload: unknown, response: AlertStreamChunk | undefined) => {
          if (!owns()) return;
          // The flag rides on the metadata event; each streaming-aggregation hits batch then carries the whole result.
          if (response?.type === "search_response_metadata") {
            streamingAggs = response.content?.streaming_aggs === true;
            const results = response.content?.results;
            if (results?.is_partial) {
              partial.value = true;
              onlyCut &&= toMessages(results.function_error).every(isRangeClamp);
              cutStartUs.value = onlyCut ? (results.new_start_time ?? null) : null;
            }
            return;
          }
          if (response?.type !== "search_response_hits") return;
          const chunk = response.content?.results?.hits ?? [];
          // An empty streaming-aggregation batch means no change.
          if (streamingAggs && !chunk.length) return;
          hits.value = streamingAggs ? chunk : [...hits.value, ...chunk];
        },
        error: () => {
          if (!owns()) return;
          state.value = "failed";
          traceId = null;
        },
        complete: () => {
          if (!owns()) return;
          state.value = "ready";
          traceId = null;
        },
        reset: () => {},
      },
    );
  };

  onBeforeUnmount(cancel);

  return { state, hits, partial, cutStartUs, run, cancel };
}
