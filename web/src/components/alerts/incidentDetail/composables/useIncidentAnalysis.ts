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

import { computed, onMounted, reactive, ref, watch, type Ref } from "vue";
import { useQuery } from "@tanstack/vue-query";
import config from "@/aws-exports";
import type { RcaFromCase } from "@/components/alerts/rca/rcaLight";
import { useRcaThreadView } from "@/components/alerts/rca/useRcaThreadView";
import { useIncidentRca } from "@/composables/useIncidentRca";
import BillingService, { type AiCreditCounts } from "@/services/billings";
import incidentsService, {
  type IncidentAlert,
  type IncidentWithAlerts,
} from "@/services/incidents";
import { incidentEventsQuery } from "@/services/incidents.queries";
import { analysisSource } from "@/utils/security/caseGrouping";

export interface IncidentAnalysisInput {
  org: Ref<string>;
  incident: Ref<IncidentWithAlerts | null>;
  triggers: Ref<IncidentAlert[]>;
  /** The run's live stream stays open while this is true: the analysis or its thread shows. */
  streamWanted: Ref<boolean>;
}

/** The incident's AI analysis; one opened by a case's escalation has no alerts and shows the case's. */
export function useIncidentAnalysis({
  org,
  incident,
  triggers,
  streamWanted,
}: IncidentAnalysisInput) {
  // One read with the Alert Graph's: both use the same query key.
  const events = useQuery(() =>
    Object.assign(incidentEventsQuery(org.value, incident.value?.id ?? ""), {
      enabled: !!org.value && !!incident.value?.id,
    }),
  );
  const source = computed(() =>
    analysisSource(events.data.value, events.isError.value, !!incident.value?.linked_ids?.length),
  );
  const caseId = computed(() => (typeof source.value === "object" ? source.value.caseId : null));
  const caseRecord = ref<IncidentWithAlerts | null>(null);
  const caseFailed = ref(false);

  const loadCase = async () => {
    const id = caseId.value;
    caseRecord.value = null;
    caseFailed.value = false;
    if (!id) return;
    try {
      const response = await incidentsService.get(org.value, id);
      if (caseId.value === id) caseRecord.value = response.data;
    } catch (error) {
      console.error("Failed to load the case of an escalated incident:", error);
      if (caseId.value === id) caseFailed.value = true;
    }
  };
  watch(caseId, () => void loadCase(), { immediate: true });
  const retrySource = () => void (source.value === "failed" ? events.refetch() : loadCase());

  // An empty id means the opening case is not known yet, so no analysis shows.
  const fromCase = computed<RcaFromCase | null>(() => {
    const from = source.value;
    if (from === "own") return null;
    if (typeof from === "string") return { id: "", title: null, state: from };
    if (caseFailed.value) return { id: from.caseId, title: null, state: "failed" };
    const record = caseRecord.value;
    return record
      ? { id: from.caseId, title: record.title || null, state: "ready" }
      : { id: from.caseId, title: null, state: "loading" };
  });
  const record = computed(() => (source.value === "own" ? incident.value : caseRecord.value));

  const run = useIncidentRca(org, record, streamWanted);
  const threadView = useRcaThreadView(
    reactive({
      orgId: org,
      incidentId: computed(() => incident.value?.id ?? ""),
      rca: run.summary,
      viewedRun: run.viewedRun,
      history: run.history,
      threadRunId: run.threadRunId,
      threadLive: run.threadLive,
      threadRunIsV1: run.threadRunIsV1,
      thread: run.thread,
      threadStatus: run.threadStatus,
      runSummary: run.runSummary,
      steering: run.steering,
      steeringStatus: run.steeringStatus,
      triggering: run.triggering,
      resuming: run.resuming,
      resumeRunId: run.resumeRunId,
      fromCase,
    }),
  );

  // Credit costs label the analysis actions; without them the actions show no cost.
  const creditCosts = ref<AiCreditCounts | null>(null);
  const creditsRemaining = ref<number | null>(null);
  onMounted(async () => {
    if (config.isCloud !== "true") return;
    try {
      const usage = (await BillingService.get_ai_usage(org.value)).data;
      creditCosts.value = usage.costs ?? null;
      creditsRemaining.value = usage.credits_remaining ?? null;
    } catch (error) {
      console.warn("Failed to load the AI credit costs:", error);
    }
  });

  /** What the next run costs; the server counts it as a re-analysis once any run completed. */
  const nextRunCost = computed(
    () =>
      (run.reportRun.value
        ? creditCosts.value?.incident_reanalysis
        : creditCosts.value?.incident) ?? null,
  );

  return reactive({
    rca: run,
    /** What `IncidentThreadPanel` shows. */
    threadView,
    record,
    fromCase,
    retrySource,
    creditCosts,
    creditsRemaining,
    nextRunCost,
    /** The analysed record's own firings and events; a case's events are not read here. */
    firings: computed(() =>
      caseRecord.value ? (caseRecord.value.triggers ?? []) : triggers.value,
    ),
    ownEvents: computed(() => (caseId.value ? null : (events.data.value ?? null))),
    caseId,
  });
}

export type IncidentAnalysisState = ReturnType<typeof useIncidentAnalysis>;
