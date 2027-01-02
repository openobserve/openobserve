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

import { computed, reactive, type Ref } from "vue";
import { useQuery } from "@tanstack/vue-query";
import { LIVE_STALE_TIME } from "@/composables/query/cachePolicy";
import { orgKey } from "@/composables/query/keys";
import { StreamSearchError, streamTraceRows } from "@/plugins/correlation/correlationStream";
import { mapWithConcurrency } from "@/utils/rum/batching";
import type { LogSearch, TimeRange } from "./logSearch";
import {
  levelField,
  volumeBars,
  volumeSql,
  volumeStep,
  type VolumeBar,
  type VolumeRow,
} from "./logVolume";
import type { StreamColumns } from "./telemetryScope";

const SEARCHES_AT_ONCE = 4;
const MAX_ROWS = 200;

export interface LogVolumeInput {
  org: Ref<string>;
  searches: Ref<LogSearch[]>;
  range: Ref<TimeRange>;
  columns: Ref<StreamColumns>;
  /** The streams' fields are still loading, so the error count isn't known to be possible yet. */
  columnsPending: Ref<boolean>;
  timestampColumn: Ref<string>;
}

interface LogVolume {
  bars: VolumeBar[];
  /** Streams that couldn't be counted while others could. */
  failed: string[];
}

export const isRefused = (error: unknown) =>
  error instanceof StreamSearchError && error.status === 403;

/** The lines of the incident's streams over its whole range, added up per bar. */
export function useLogVolume(input: LogVolumeInput) {
  const step = computed(() => volumeStep(input.range.value));
  const plans = computed(() =>
    input.searches.value.map((search) => ({
      ...search,
      level: levelField(input.columns.value.get(search.stream)),
    })),
  );

  // The query's signal is aborted when the last reader leaves or asks something else.
  const query = useQuery(() => ({
    queryKey: orgKey(input.org.value, "incidents", "logVolume", plans.value, input.range.value),
    enabled: !!input.org.value && plans.value.length > 0 && !input.columnsPending.value,
    staleTime: LIVE_STALE_TIME,
    // A failed count waits for the Retry button; each try searches every stream again.
    retry: false,
    queryFn: async ({ signal }: { signal: AbortSignal }): Promise<LogVolume> => {
      const failed: string[] = [];
      let firstError: unknown;
      const range = input.range.value;
      const width = step.value;
      const answers = await mapWithConcurrency(plans.value, SEARCHES_AT_ONCE, async (plan) => {
        try {
          return await streamTraceRows<VolumeRow>({
            org: input.org.value,
            sql: volumeSql(plan, width, plan.level, input.timestampColumn.value),
            startTime: range.startTime,
            endTime: range.endTime,
            size: MAX_ROWS,
            signal,
            streamType: "logs",
          });
        } catch (error) {
          if (signal.aborted) throw error;
          failed.push(plan.stream);
          firstError ??= error;
          return [];
        }
      });
      if (failed.length === answers.length) throw firstError;
      return { bars: volumeBars(answers, range, width), failed };
    },
  }));

  const leveled = computed(() => plans.value.filter((plan) => plan.level).length);
  return reactive({
    step,
    bars: computed(() => query.data.value?.bars ?? []),
    failed: computed(() => query.data.value?.failed ?? []),
    loading: computed(() => input.columnsPending.value || query.isLoading.value),
    error: computed(() => query.error.value),
    refused: computed(() => isRefused(query.error.value)),
    retry: () => void query.refetch(),
    /** Whether errors can be counted in all, some or none of the streams. */
    errorsKnown: computed(() =>
      leveled.value === 0 ? "none" : leveled.value === plans.value.length ? "all" : "some",
    ),
  });
}
