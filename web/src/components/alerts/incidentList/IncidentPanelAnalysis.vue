<!-- Copyright 2026 OpenObserve Inc.

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

This program is distributed in the hope that it will be useful
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program.  If not, see <http://www.gnu.org/licenses/>.
-->

<!-- One incident's AI analysis in the panel beside the list, read fresh and followed live. -->
<template>
  <p
    v-if="loadState === 'loading'"
    class="text-text-secondary m-0 flex items-center gap-2 px-4 py-3 text-sm"
    data-test="incident-panel-loading"
  >
    <OSpinner size="xs" />
    {{ t("alerts.incidents.rcaRun.fromCase.sourceLoading") }}
  </p>
  <div
    v-else-if="loadState === 'error'"
    class="text-text-secondary flex flex-col items-start gap-2 px-4 py-3 text-sm"
    data-test="incident-panel-error"
  >
    {{ t("alerts.incidents.v8.list.panelFailed") }}
    <OButton
      variant="outline"
      size="sm"
      icon-left="refresh"
      :loading="detail.isFetching.value"
      @click="detail.refetch()"
    >
      {{ t("common.retry") }}
    </OButton>
  </div>
  <IncidentRCAAnalysis
    v-else-if="incident"
    layout="assistant"
    :org-id="org"
    :incident-id="incident.id"
    :rca="analysis.rca.summary"
    :report-run="analysis.rca.reportRun"
    :viewed-run="analysis.rca.viewedRun"
    :history="analysis.rca.history"
    :stale="analysis.rca.stale"
    :error="analysis.rca.currentError"
    :report-text="analysis.rca.reportText"
    :report-verdict="analysis.rca.reportVerdict"
    :report-loading="analysis.rca.reportLoading"
    :thread-run-id="analysis.rca.threadRunId"
    :thread-live="analysis.rca.threadLive"
    :thread-run-is-v1="analysis.rca.threadRunIsV1"
    :thread="analysis.rca.thread"
    :thread-status="analysis.rca.threadStatus"
    :run-summary="analysis.rca.runSummary"
    :run-summary-status="analysis.rca.runSummaryStatus"
    :steering="analysis.rca.steering"
    :steering-status="analysis.rca.steeringStatus"
    :triggering="analysis.rca.triggering"
    :cancelling="analysis.rca.cancelling"
    :resume-run-id="analysis.rca.resumeRunId"
    :resuming="analysis.rca.resuming"
    :incident-title="incident.title ?? ''"
    :refusal="analysis.rca.refusal"
    :report-failed="analysis.rca.reportFailed"
    :analyze-credit-cost="analysis.nextRunCost"
    :reanalyze-credit-cost="analysis.creditCosts?.incident_reanalysis ?? null"
    :firings="analysis.firings"
    :alerts-now="analysis.caseId ? null : live.alertsNow"
    :incident-events="analysis.ownEvents"
    :from-case="analysis.fromCase"
    @trigger-rca="analysis.rca.trigger"
    @cancel-rca="analysis.rca.cancel"
    @view-run="analysis.rca.viewRun"
    @retry-live="analysis.rca.retryLive"
    @resume-rca="analysis.rca.resume"
    @retry-report="analysis.rca.retryReport"
    @retry-case="analysis.retrySource"
    @open-report="emit('open-full', 'report')"
    @ask-ai="ask"
  >
    <template #after-record>
      <OButton
        variant="ghost-primary"
        size="sm"
        icon-right="arrow-forward"
        class="self-start"
        data-test="incident-panel-open-full"
        @click="emit('open-full')"
      >
        {{ t("alerts.incidents.v8.list.openFull") }}
      </OButton>
    </template>
  </IncidentRCAAnalysis>
</template>

<script setup lang="ts">
import { computed, ref, toRef, watch } from "vue";
import { useQuery } from "@tanstack/vue-query";
import { useRouter } from "vue-router";
import { useIncidentAnalysis } from "@/components/alerts/incidentDetail/composables/useIncidentAnalysis";
import { useIncidentLive } from "@/components/alerts/incidentDetail/composables/useIncidentLive";
import IncidentRCAAnalysis from "@/components/alerts/IncidentRCAAnalysis.vue";
import { askOrigin } from "@/composables/assistant/pure";
import OButton from "@/lib/core/Button/OButton.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import type { IncidentWithAlerts } from "@/services/incidents";
import { incidentQuery } from "@/services/incidents.queries";
import { useI18nTyped } from "@/types/i18n";
import type { RcaAskPayload } from "@/utils/incidents/rcaAskAttachment";

const props = defineProps<{ org: string; incidentId: string }>();

const emit = defineEmits<{
  /** Go to the incident's AI analysis tab, or straight to its report. */
  "open-full": [view?: "report"];
}>();

const { t } = useI18nTyped();
const router = useRouter();

const detail = useQuery(() => incidentQuery(props.org, props.incidentId));

// The live stream writes `rca` in place, so it gets its own copy, never the query cache's object.
const incident = ref<IncidentWithAlerts | null>(null);
watch(
  () => detail.data.value,
  (data) => {
    if (data) incident.value = { ...data };
  },
  { immediate: true },
);

const loadState = computed(() => {
  if (incident.value) return "ready";
  return detail.isError.value ? "error" : "loading";
});

const org = toRef(props, "org");
const triggers = computed(() => incident.value?.triggers ?? []);
const analysis = useIncidentAnalysis({ org, incident, triggers, streamWanted: ref(true) });
const live = useIncidentLive(org, incident, triggers);

const ask = (payload: RcaAskPayload) => {
  const origin = askOrigin(router.currentRoute.value);
  // The assistant runtime is built on first use.
  void import("@/composables/assistant").then((m) =>
    m.openAssistant(m.legacyRelayArgs(payload, false, origin)),
  );
};
</script>
