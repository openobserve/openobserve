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

import { computed, watch } from "vue";
import { useQuery, useQueryClient } from "@tanstack/vue-query";
import { useOrgId } from "@/composables/query";
import type { AdvisorStreamType } from "@/services/telemetry_advisor";
import { advisorValueFieldsQuery } from "@/services/telemetry_advisor.queries";
import { telemetryAdvisorKeys } from "@/services/telemetry_advisor.querykeys";
import {
  ANALYSE_WAIT_MS,
  analyseKey,
  analyseNoSample,
  analysing,
} from "@/components/telemetry_advisor/advisorAnalyse";

const POLL_MS = 15_000;

/** The stream's latest sample; while an Analyse runs it polls until a newer sample lands. */
export function useStreamSample(type: () => AdvisorStreamType, stream: () => string) {
  const orgId = useOrgId();
  const client = useQueryClient();
  const key = computed(() => analyseKey(orgId.value, type(), stream()));
  const sampleQuery = useQuery(() =>
    Object.assign(advisorValueFieldsQuery(orgId.value, type(), stream()), {
      enabled: !!orgId.value && type() !== "traces",
      refetchInterval: analysing.has(key.value) ? POLL_MS : false,
    }),
  );
  const sample = computed(() => sampleQuery.data.value?.sample ?? null);
  watch(sample, (next) => {
    const startedAt = analysing.get(key.value);
    if (!next || startedAt === undefined || next.measured_at / 1000 < startedAt - 3_600_000) return;
    analysing.delete(key.value);
    void client.invalidateQueries({
      queryKey: telemetryAdvisorKeys.stream(orgId.value, type(), stream()),
    });
  });
  watch(sampleQuery.dataUpdatedAt, (at) => {
    const startedAt = analysing.get(key.value);
    if (startedAt === undefined || at - startedAt < ANALYSE_WAIT_MS) return;
    analysing.delete(key.value);
    analyseNoSample.add(key.value);
  });
  return {
    sampleQuery,
    sample,
    sampled: computed(() => sampleQuery.data.value?.sampled === true),
    loading: sampleQuery.isPending,
  };
}
