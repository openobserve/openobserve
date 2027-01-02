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

import { computed, type Ref } from "vue";
import { useQuery } from "@tanstack/vue-query";
import { LIVE_STALE_TIME } from "@/composables/query/cachePolicy";
import { incidentKeys } from "@/services/incidents.querykeys";
import http from "@/services/http";
import type { Incident, RcaEvidenceEntry, RcaRunSummary } from "@/services/incidents";
import type { IncidentAnalysisState } from "../composables/useIncidentAnalysis";

/** Quoted values can hold anything, so no name is read from them. */
const unquoted = (query: string) =>
  query.replace(/"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'/g, " ");

/** Table names are quoted in SQL, so they are read from their FROM and JOIN. */
const sqlTables = (sql: string) =>
  [...sql.matchAll(/\b(?:from|join)\s+(?:"([^"]+)"|`([^`]+)`|([\w:.-]+))/gi)].map(
    (match) => match[1] ?? match[2] ?? match[3],
  );

/** Every metric the run's queries read, matched against the names that exist. */
export function aiMetricNames(
  evidence: readonly RcaEvidenceEntry[],
  metrics: ReadonlySet<string>,
): string[] {
  const used = new Set<string>();
  for (const { link } of evidence) {
    if (link?.signal !== "metrics" && !link?.promql) continue;
    const named = [
      ...(link.streams ?? []),
      ...(link.sql ? sqlTables(link.sql) : []),
      ...(link.promql ? (unquoted(link.promql).match(/[a-zA-Z_:][\w:]*/g) ?? []) : []),
    ];
    for (const name of named) if (metrics.has(name)) used.add(name);
  }
  return [...used];
}

export interface AiMetricsInput {
  org: Ref<string>;
  incident: Ref<Incident>;
  /** The page's analysis; without it the latest run is read here. */
  analysis: Ref<IncidentAnalysisState | undefined>;
  metrics: Ref<ReadonlySet<string>>;
}

/** The metrics the latest analysis looked at; none while there is no run or it can't be read. */
export function useAiMetrics({ org, incident, analysis, metrics }: AiMetricsInput) {
  // An incident escalated from a security case shows the case's analysis.
  const analysed = computed(() => (analysis.value ? analysis.value.record : incident.value));
  const run = computed(() => analysed.value?.rca ?? null);
  // The page only holds the run's record while the analysis or its thread is open.
  const held = computed(() => {
    const summary = analysis.value?.rca.runSummary;
    return summary && summary.run_id === run.value?.run_id ? summary : null;
  });
  const read = useQuery(() => {
    const id = analysed.value?.id ?? "";
    const runId = run.value?.run_id ?? "";
    return {
      queryKey: [...incidentKeys.detail(org.value, id), "runSummary", runId, run.value?.state],
      enabled: !!org.value && !!id && !!runId && !held.value,
      staleTime: LIVE_STALE_TIME,
      retry: false,
      queryFn: async ({ signal }: { signal: AbortSignal }) =>
        (
          await http().get<RcaRunSummary>(
            `/api/v2/${org.value}/alerts/incidents/${id}/rca/runs/${runId}/summary`,
            { signal, silentForbidden: true },
          )
        ).data,
    };
  });
  return computed(() =>
    aiMetricNames((held.value ?? read.data.value)?.evidence ?? [], metrics.value),
  );
}
