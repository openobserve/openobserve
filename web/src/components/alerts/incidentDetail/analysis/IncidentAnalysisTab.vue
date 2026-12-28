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

<template>
  <div class="flex min-h-0 flex-1 flex-col">
    <IncidentRCAAnalysis
      ref="analysisView"
      :view="shownView"
      :org-id="orgId"
      :incident-id="incident.id"
      :incident-title="incident.title || ''"
      :rca="rca.summary"
      :report-run="rca.reportRun"
      :viewed-run="rca.viewedRun"
      :history="rca.history"
      :stale="rca.stale"
      :error="rca.currentError"
      :report-text="rca.reportText"
      :report-verdict="rca.reportVerdict"
      :report-loading="rca.reportLoading"
      :report-failed="rca.reportFailed"
      :thread-run-id="rca.threadRunId"
      :thread-live="rca.threadLive"
      :thread-run-is-v1="rca.threadRunIsV1"
      :thread="rca.thread"
      :thread-status="rca.threadStatus"
      :run-summary="rca.runSummary"
      :run-summary-status="rca.runSummaryStatus"
      :steering="rca.steering"
      :steering-status="rca.steeringStatus"
      :triggering="rca.triggering"
      :cancelling="rca.cancelling"
      :resume-run-id="rca.resumeRunId"
      :resuming="rca.resuming"
      :refusal="rca.refusal"
      :analyze-credit-cost="analysis.nextRunCost"
      :reanalyze-credit-cost="analysis.creditCosts?.incident_reanalysis ?? null"
      :firings="analysis.firings"
      :alerts-now="analysis.caseId ? null : live.alertsNow"
      :incident-events="analysis.ownEvents"
      :from-case="analysis.fromCase"
      :linked-cases="linkedCases"
      :autoresolve-compose="autoresolveCompose"
      hide-thread
      :thread-open="threadOpen"
      :dimensions="dimensions"
      :service-map="serviceMap"
      :seen-before="seenBefore"
      @trigger-rca="start"
      @cancel-rca="rca.cancel"
      @view-run="rca.viewRun"
      @retry-live="rca.retryLive"
      @resume-rca="rca.resume"
      @ask-ai="$emit('ask-ai', $event)"
      @open-report="view = 'report'"
      @open-analysis="view = 'analysis'"
      @retry-report="rca.retryReport"
      @retry-case="analysis.retrySource"
      @focus-thread="$emit('focus-thread', $event)"
      @open-page="$emit('open-tab', $event === 'firings' ? 'alertTriggers' : 'serviceGraph')"
    >
      <template #view-switch>
        <OToggleGroup
          type="single"
          class="shrink-0"
          :model-value="view"
          :aria-label="t('alerts.incidents.v8.analysis.viewLabel')"
          data-test="incident-analysis-view"
          @update:model-value="selectView"
        >
          <OToggleGroupItem value="analysis" size="sm" data-test="incident-analysis-view-analysis">
            {{ t("alerts.incidents.v8.analysis.viewAnalysis") }}
          </OToggleGroupItem>
          <OToggleGroupItem value="report" size="sm" data-test="incident-analysis-view-report">
            {{ t("alerts.incidents.reportTab") }}
          </OToggleGroupItem>
        </OToggleGroup>
      </template>
      <template v-if="ownAlerts.length > 0" #runbooks>
        <IncidentRunbooks class="mb-3" :org-id="orgId" :alerts="ownAlerts" />
      </template>
    </IncidentRCAAnalysis>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, ref } from "vue";
import IncidentRCAAnalysis from "@/components/alerts/IncidentRCAAnalysis.vue";
import { useMapIncidentNav } from "@/components/alerts/incidentMap/useMapIncidentNav";
import type { RcaFromCase, RcaIncidentDimension } from "@/components/alerts/rca/rcaLight";
import type { RcaThreadTarget } from "@/components/alerts/rca/useRcaThreadView";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import type { IncidentWithAlerts } from "@/services/incidents";
import { useI18nTyped } from "@/types/i18n";
import { dimensionDisplay, orderedDimensionKeys } from "@/utils/incidents/findingDimensions";
import type { RcaAskPayload } from "@/utils/incidents/rcaAskAttachment";
import type { IncidentAnalysisState } from "../composables/useIncidentAnalysis";
import type { IncidentLiveView } from "../composables/useIncidentLive";
import type { AnalysisView } from "../incidentTabs";
import IncidentRunbooks from "../overview/IncidentRunbooks.vue";
import type { OpenTabEmits } from "../types";

const props = withDefaults(
  defineProps<{
    orgId: string;
    incident: IncidentWithAlerts;
    analysis: IncidentAnalysisState;
    live: IncidentLiveView;
    linkedCases?: RcaFromCase[];
    /** Goes up once per request to open the AutoResolve new-run box. */
    autoresolveCompose?: number;
    /** The page's investigation thread shows now, beside the tab or over it. */
    threadOpen?: boolean;
  }>(),
  { linkedCases: () => [], autoresolveCompose: 0, threadOpen: false },
);

const view = defineModel<AnalysisView>("view", { required: true });

const emit = defineEmits<
  OpenTabEmits & {
    /** Open the page's new-run box. */
    reanalyze: [];
    "ask-ai": [payload: RcaAskPayload];
    /** Bring this part of the page's thread forward. */
    "focus-thread": [target: RcaThreadTarget];
  }
>();

const { t } = useI18nTyped();
const rca = computed(() => props.analysis.rca);
const { mapBuilt } = useMapIncidentNav();

// The switch between the views comes with the first run, so without one only the analysis shows.
const shownView = computed<AnalysisView>(() => (rca.value.summary ? view.value : "analysis"));
const start = (options: { buildOnPrevious: boolean; guidance?: string }) => {
  // Where another run costs credits, the new-run box shows the cost and asks first.
  if (rca.value.summary && props.analysis.nextRunCost && !rca.value.refusal)
    return emit("reanalyze");
  // The first run arrives in the view it was started from.
  if (!rca.value.summary) view.value = "analysis";
  return rca.value.trigger(options);
};

/** Labels beside the affected services; the rest are on Overview. */
const SHOWN_DIMENSIONS = 3;
// A case's analysis is about the case, so this incident's own labels and map do not explain it.
const dimensions = computed<RcaIncidentDimension[]>(() => {
  if (props.analysis.fromCase) return [];
  const { group_values: values, triggers } = props.incident;
  return orderedDimensionKeys(values, triggers)
    .filter((key) => key !== "service" && !!values?.[key])
    .slice(0, SHOWN_DIMENSIONS)
    .map((key) => {
      const value = values?.[key] ?? "";
      const shown = dimensionDisplay(t, values, key, value, triggers);
      return { key, label: shown.label ?? key, value: shown.value };
    });
});
const serviceMap = computed(() => mapBuilt && !props.analysis.fromCase);
const seenBefore = computed(() => {
  const repeat = props.incident.repeat;
  return repeat ? repeat.position - 1 : null;
});

const ownAlerts = computed(() => props.incident.alerts ?? []);
const analysisView = ref<InstanceType<typeof IncidentRCAAnalysis> | null>(null);

const selectView = (value: unknown) => {
  if (value === "analysis" || value === "report") view.value = value;
};

/** Shows one evidence entry of the record, whichever view is open. */
const openEvidence = async (number: number) => {
  view.value = "analysis";
  await nextTick();
  await analysisView.value?.openEvidence(number);
};

defineExpose({ openEvidence });
</script>
