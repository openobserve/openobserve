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

import { computed, onScopeDispose, ref, shallowRef } from "vue";
import useHttpStreaming from "@/composables/useStreamingSearch";
import { b64EncodeUnicode, generateTraceContext } from "@/utils/zincutils";
import {
  groupSql,
  keepTop,
  READ_CAP,
  toGroups,
  type LiveGroup,
} from "@/components/telemetry_advisor/advisorFormat";

export type { LiveGroup };

const DAY_MICROS = 86_400_000_000;
export const VALUES_DAYS = 7;
const TOP_VALUES = 20;
const TOP_SERVICES = 200;

export type LiveState = "idle" | "running" | "done" | "error";

/** One live panel's GROUP BY over the last `days` (default 1), cut to its `keep` largest groups. */
export interface LiveSearch {
  streamType: "logs" | "traces";
  stream: string;
  column: string;
  errors: boolean;
  keep: number;
  days?: number;
}

/** One aggregate search the Advisor runs on `_search_stream` between two times. */
export interface AdvisorSearch {
  streamType: "logs" | "metrics" | "traces";
  sql: string;
  startTime: number;
  endTime: number;
  /** Plain rows, not an aggregate: pages append and the list is cut to this many. */
  rows?: number;
}

export const valuesSearch = (stream: string, field: string): LiveSearch => ({
  streamType: "logs",
  stream,
  column: field,
  errors: false,
  keep: TOP_VALUES,
  days: VALUES_DAYS,
});

export const traceVolumeSearch = (stream: string): LiveSearch => ({
  streamType: "traces",
  stream,
  column: "service_name",
  errors: true,
  keep: TOP_SERVICES,
});

/** Runs one Advisor aggregate search at a time; a new run or leaving the page cancels the last. */
export function useAdvisorSearch(org: () => string) {
  const { fetchQueryDataWithHttpStream, cancelStreamQueryBasedOnRequestId } = useHttpStreaming();
  const hits = shallowRef<Record<string, unknown>[]>([]);
  const state = ref<LiveState>("idle");
  const partial = ref(false);
  const error = ref("");
  let running = "";

  const cancel = () => {
    if (!running) return;
    cancelStreamQueryBasedOnRequestId({ trace_id: running, org_id: org() });
    running = "";
    state.value = "idle";
  };

  const run = (search: AdvisorSearch) => {
    cancel();
    const traceId = generateTraceContext()?.traceId ?? "";
    running = traceId;
    hits.value = [];
    partial.value = false;
    error.value = "";
    state.value = "running";
    const mine = () => running === traceId;
    fetchQueryDataWithHttpStream(
      {
        queryReq: {
          query: {
            sql: b64EncodeUnicode(search.sql),
            start_time: search.startTime,
            end_time: search.endTime,
            from: 0,
            size: search.rows ?? READ_CAP,
          },
          encoding: "base64",
        },
        type: "search",
        traceId,
        org_id: org(),
        pageType: search.streamType,
        // The Advisor leaves its own searches out of query history, so a look is not a use.
        searchType: "telemetry_advisor",
      },
      {
        data: (_request, response) => {
          if (!mine()) return;
          const results = response.content?.results;
          if (results?.is_partial) partial.value = true;
          if (response.type !== "search_response_hits") return;
          if (search.rows) {
            hits.value = [...hits.value, ...(results?.hits ?? [])].slice(0, search.rows);
            return;
          }
          // Every aggregate page holds all groups so far, so the newest one replaces the last.
          hits.value = results?.hits ?? [];
          if (hits.value.length >= READ_CAP) partial.value = true;
        },
        error: (_request, response) => {
          if (!mine()) return;
          error.value = String(response?.content?.message ?? response?.message ?? "");
          state.value = "error";
          running = "";
        },
        complete: (_request, end) => {
          if (!mine()) return;
          if (end.partial) partial.value = true;
          state.value = "done";
          running = "";
        },
      },
    );
  };

  onScopeDispose(cancel);
  return { hits, state, partial, error, run, cancel };
}

/** A value or service ranking over the search's window, kept to its largest groups. */
export function useAdvisorLiveSearch(org: () => string) {
  const search = useAdvisorSearch(org);
  const keep = ref(TOP_VALUES);
  const groups = computed(() => keepTop(toGroups(search.hits.value), keep.value));
  const run = (live: LiveSearch) => {
    keep.value = live.keep;
    const end = Date.now() * 1000;
    search.run({
      streamType: live.streamType,
      sql: groupSql(live.stream, live.column, live.errors),
      startTime: end - (live.days ?? 1) * DAY_MICROS,
      endTime: end,
    });
  };
  return {
    groups,
    state: search.state,
    partial: search.partial,
    error: search.error,
    run,
    cancel: search.cancel,
  };
}
