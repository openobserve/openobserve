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

import { onScopeDispose, ref, shallowRef } from "vue";
import useHttpStreaming from "@/composables/useStreamingSearch";
import { generateTraceContext } from "@/utils/zincutils";
import { toGroups, type LiveGroup } from "@/components/telemetry_advisor/advisorFormat";

export type { LiveGroup };

export type LiveState = "idle" | "running" | "done" | "error";

/** Runs one Advisor live search at a time; a new run or leaving the page cancels the last. */
export function useAdvisorLiveSearch(org: () => string) {
  const { fetchQueryDataWithHttpStream, cancelStreamQueryBasedOnRequestId } = useHttpStreaming();
  const groups = shallowRef<LiveGroup[]>([]);
  const state = ref<LiveState>("idle");
  const partial = ref(false);
  const error = ref("");
  let running = "";

  const cancel = () => {
    if (!running) return;
    cancelStreamQueryBasedOnRequestId({ trace_id: running, org_id: org() });
    running = "";
  };

  const run = (path: string) => {
    cancel();
    const traceId = generateTraceContext()?.traceId ?? "";
    running = traceId;
    groups.value = [];
    partial.value = false;
    error.value = "";
    state.value = "running";
    const mine = () => running === traceId;
    fetchQueryDataWithHttpStream(
      { queryReq: { path }, type: "advisor", traceId, org_id: org() },
      {
        data: (_request, response) => {
          if (!mine()) return;
          const results = response.content?.results;
          if (results?.is_partial) partial.value = true;
          // Every aggregate page holds all groups so far, so the newest one replaces the last.
          if (response.type === "search_response_hits")
            groups.value = toGroups(results?.hits ?? []);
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
  return { groups, state, partial, error, run, cancel };
}
