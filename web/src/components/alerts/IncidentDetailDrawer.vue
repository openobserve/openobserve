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
  <div class="rounded-default p-0" data-test="incident-detail-page">
    <OPageLayout
      :back="{
        onClick: close,
        label: t('alerts.incidents.goBack'),
        dataTest: 'incident-detail-back-btn',
      }"
      :subtitle="t('alerts.incidents.incident')"
      title-overflow="visible"
      trail-in-title
      wrap-below-xl
      tabs-below
      bleed
    >
      <template #title>
        <OInlineEdit
          v-if="incidentDetails"
          :model-value="incidentDetails.title ?? ''"
          data-test="incident-detail-title"
          :aria-label="t('alerts.incidents.title_field')"
          :edit-hint="t('alerts.incidents.editIncidentTitleTooltip')"
          @edit-start="isEditingTitle = true"
          @commit="saveTitleEdit"
          @cancel="isEditingTitle = false"
        />
      </template>
      <template #title-trail>
        <IncidentTitleTrail
          v-if="incidentDetails && !isEditingTitle"
          :incident="incidentDetails"
          :triggers="triggers"
          :finding-badge="finding.badge"
          :updating="updating"
          @change-severity="updateSeverity"
        />
      </template>
      <template v-if="incidentDetails" #subtitle>
        <IncidentHeaderFacts :incident="incidentDetails" :triggers="triggers" :live="live" />
      </template>
      <template #actions>
        <IncidentHeaderActions
          v-if="incidentDetails"
          ref="headerActions"
          :org-id="incidentOrgId"
          :incident="incidentDetails"
          :updating="updating"
          :thread-open="threadOpen"
          :can-triage="autoResolve.shown"
          :triage-run-live="!!autoResolve.liveRunId"
          :from-case="!!analysis.fromCase"
          @toggle-thread="threadOpen = !threadOpen"
          @triage="autoResolve.triage"
          @acknowledge="acknowledgeIncident"
          @resolve="resolveIncident"
          @reopen="reopenIncident"
          @unacknowledge="reopenIncident"
          @owner="detail.setOwner"
          @reanalyze="openGuidance('')"
          @changed="timelineRefreshTrigger++"
        />
      </template>

      <template #header-tabs>
        <div class="flex items-center">
          <OTabs
            :model-value="activeTab"
            align="left"
            class="min-w-0 flex-1"
            mobile-arrows
            :breakpoint="0"
            reorderable
            @update:model-value="onTabSelected"
            @reorder="onTabReorder"
          >
            <OTab
              v-for="tab in shownTabs"
              :key="tab"
              :name="tab"
              class="max-md:shrink-0"
              :label="tab === 'alertTriggers' ? undefined : tabLabels[tab]"
              :data-test="TAB_TEST_IDS[tab]"
              :suffix-icon="isCorrelationTab(tab) && correlation.locked ? 'lock' : undefined"
              :tooltip="
                isCorrelationTab(tab) && correlation.locked ? correlation.lockedReason : undefined
              "
            >
              <template v-if="tab === 'alertTriggers'" #default>
                <div class="flex items-center gap-1.5">
                  <span>{{ tabLabels.alertTriggers }}</span>
                  <OTag
                    v-if="ready"
                    type="countChip"
                    value="neutral"
                    data-test="incident-alert-triggers-count"
                    >{{ alertCount }}</OTag
                  >
                </div>
              </template>
            </OTab>
          </OTabs>
        </div>
      </template>

      <div
        v-if="ready && incidentDetails"
        class="bg-card-glass-bg flex min-h-0 flex-1 flex-col overflow-hidden"
      >
        <!-- A phone header shows no subtitle, so the facts move below it. -->
        <IncidentHeaderFacts
          v-if="isMobile"
          class="px-3 pt-2"
          :incident="incidentDetails"
          :triggers="triggers"
          :live="live"
        />
        <IncidentMutedBanner
          :org-id="incidentOrgId"
          :downtime-id="incidentDetails.muted_by_downtime_id"
          :zone="live.zone"
          :now="live.now"
        />
        <div class="flex min-h-0 flex-1 overflow-hidden">
          <div class="flex min-w-0 flex-1 flex-col overflow-hidden">
            <!-- Their filters and picked firing survive a look at another tab. -->
            <KeepAlive :include="['IncidentActivityTab', 'IncidentAlertsTab']">
              <IncidentOverviewTab
                v-if="activeTab === 'overview'"
                :org-id="incidentOrgId"
                :incident="incidentDetails"
                :triggers="triggers"
                :semantic-groups="semanticGroups"
                :time-range="correlation.timeRange"
                :live="live"
                :on-call="onCall"
                :finding="finding"
                :analysis="analysis"
                :correlation="correlation"
                @reanalyze="openGuidance('')"
                @open-tab="openTab"
              />
              <IncidentAnalysisTab
                v-else-if="activeTab === 'incidentAnalysis'"
                ref="analysisTab"
                v-model:view="analysisView"
                :org-id="incidentOrgId"
                :incident="incidentDetails"
                :analysis="analysis"
                :live="live"
                :linked-cases="autoResolve.linkedCases"
                :autoresolve-compose="autoResolve.compose"
                :thread-open="threadOpen"
                @ask-ai="emit('sendToAiChat', $event)"
                @focus-thread="threadPanel?.focus($event)"
                @reanalyze="openGuidance('')"
                @open-tab="openTab"
              />
              <IncidentAlertsTab
                v-else-if="activeTab === 'alertTriggers'"
                :incident="incidentDetails"
                :triggers="triggers"
                :alerts="alerts"
                :finding="finding"
                :live="live"
                :on-call="onCall"
                :anchor="tabAnchor"
                @open-tab="openTab"
              />
              <IncidentActivityTab
                v-else-if="activeTab === 'activity'"
                :org-id="incidentOrgId"
                :incident="incidentDetails"
                :triggers="triggers"
                :live="live"
                :on-call="onCall"
                :refresh-trigger="timelineRefreshTrigger"
                :anchor="tabAnchor"
                @open-tab="openTab"
              />
              <div v-else-if="activeTab === 'serviceGraph'" class="relative flex-1">
                <div class="absolute inset-0 flex flex-col">
                  <IncidentServiceMapTab :key="incidentDetails.id" :incident="incidentDetails" />
                </div>
              </div>
              <IncidentLogsTab
                v-else-if="activeTab === 'logs'"
                :incident="incidentDetails"
                :correlation="correlation"
                :finding="finding"
                :anchor="tabAnchor"
                @open-tab="openTab"
              />
              <IncidentMetricsTab
                v-else-if="activeTab === 'metrics'"
                :incident="incidentDetails"
                :correlation="correlation"
                :analysis="analysis"
                @open-tab="openTab"
              />
              <IncidentTracesTab
                v-else-if="activeTab === 'traces'"
                :incident="incidentDetails"
                :correlation="correlation"
                @open-tab="openTab"
              />
            </KeepAlive>
          </div>
          <IncidentThreadPanel
            ref="threadPanel"
            v-model:open="threadOpen"
            :view="analysis.threadView"
            @retry="analysis.rca.retryLive"
            @open-evidence="openEvidence"
            @reanalyze-with="openGuidance"
            @open-case="analysis.threadView.openCase"
            @closed="headerActions?.focusThreadToggle()"
          />
        </div>
        <RcaGuidanceDialog
          v-model:open="guidanceOpen"
          :initial-guidance="guidanceText"
          :can-build-on-previous="!!analysis.rca.reportRun"
          :triggering="analysis.rca.triggering || analysis.rca.resuming"
          :latest-run-id="analysis.rca.summary?.run_id ?? null"
          :credit-cost="analysis.nextRunCost"
          :credits-remaining="analysis.creditsRemaining"
          new-run
          @start="analysis.rca.trigger"
        />
      </div>
      <IncidentLoadState
        v-else
        :error="loadError"
        :license-denied="licenseDenied"
        @retry="detail.reload"
        @back="close"
      />
    </OPageLayout>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import { useQueryClient } from "@tanstack/vue-query";
import { useRouter } from "vue-router";
import { useOrgId } from "@/composables/query";
import useBreakpoint from "@/composables/useBreakpoint";
import OTag from "@/lib/core/Badge/OTag.vue";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import OInlineEdit from "@/lib/forms/InlineEdit/OInlineEdit.vue";
import OTab from "@/lib/navigation/Tabs/OTab.vue";
import OTabs from "@/lib/navigation/Tabs/OTabs.vue";
import { getIntlLocale } from "@/locales";
import { incidentKeys } from "@/services/incidents.querykeys";
import { useI18nTyped } from "@/types/i18n";
import type { RcaAskPayload } from "@/utils/incidents/rcaAskAttachment";
import IncidentActivityTab from "./incidentDetail/activity/IncidentActivityTab.vue";
import IncidentAlertsTab from "./incidentDetail/alerts/IncidentAlertsTab.vue";
import IncidentAnalysisTab from "./incidentDetail/analysis/IncidentAnalysisTab.vue";
import { useEscapeToLeave } from "./incidentDetail/composables/useEscapeToLeave";
import { useIncidentActions } from "./incidentDetail/composables/useIncidentActions";
import { useIncidentAiContext } from "./incidentDetail/composables/useIncidentAiContext";
import { useIncidentAnalysis } from "./incidentDetail/composables/useIncidentAnalysis";
import { useIncidentAutoResolve } from "./incidentDetail/composables/useIncidentAutoResolve";
import { useIncidentAutoRefresh } from "./incidentDetail/composables/useIncidentAutoRefresh";
import { useIncidentCorrelation } from "./incidentDetail/composables/useIncidentCorrelation";
import { useIncidentDetail } from "./incidentDetail/composables/useIncidentDetail";
import { useIncidentFinding } from "./incidentDetail/composables/useIncidentFinding";
import { useIncidentLive } from "./incidentDetail/composables/useIncidentLive";
import { useIncidentOnCall } from "./incidentDetail/composables/useIncidentOnCall";
import { useIncidentTabs } from "./incidentDetail/composables/useIncidentTabs";
import { useIncidentThreadOpen } from "./incidentDetail/composables/useIncidentThreadOpen";
import IncidentHeaderFacts from "./incidentDetail/header/IncidentHeaderFacts.vue";
import IncidentHeaderActions from "./incidentDetail/IncidentHeaderActions.vue";
import IncidentLoadState from "./incidentDetail/IncidentLoadState.vue";
import IncidentMutedBanner from "./incidentDetail/IncidentMutedBanner.vue";
import {
  isCorrelationTab,
  resolveTabParam,
  TAB_TEST_IDS,
  tabParamOf,
} from "./incidentDetail/incidentTabs";
import IncidentThreadPanel from "./incidentDetail/IncidentThreadPanel.vue";
import IncidentTitleTrail from "./incidentDetail/IncidentTitleTrail.vue";
import IncidentOverviewTab from "./incidentDetail/overview/IncidentOverviewTab.vue";
import IncidentLogsTab from "./incidentDetail/telemetry/IncidentLogsTab.vue";
import IncidentMetricsTab from "./incidentDetail/telemetry/IncidentMetricsTab.vue";
import IncidentTracesTab from "./incidentDetail/telemetry/IncidentTracesTab.vue";
import IncidentServiceMapTab from "./incidentMap/IncidentServiceMapTab.vue";
import { useMapIncidentNav } from "./incidentMap/useMapIncidentNav";
import RcaGuidanceDialog from "./rca/RcaGuidanceDialog.vue";

const emit = defineEmits<{ sendToAiChat: [payload: RcaAskPayload] }>();

const { t } = useI18nTyped();
const router = useRouter();
const incidentOrgId = useOrgId();
const { isMobile } = useBreakpoint();
const { mapBuilt } = useMapIncidentNav();

// Another page's `:id` is not an incident, so leaving keeps the last one until this unmounts.
const incidentId = computed<string>((previous) => {
  const { name, params } = router.currentRoute.value;
  if (name !== "incidentDetail") return previous ?? "";
  return typeof params.id === "string" ? params.id.trim() : "";
});

const {
  tabOrder,
  activeTab,
  analysisView,
  tabAnchor,
  tabLabels,
  openTab,
  openFirstTab,
  onTabSelected,
  onTabReorder,
  showOnly,
} = useIncidentTabs();

const detail = useIncidentDetail(incidentOrgId, incidentId);
const {
  incident: incidentDetails,
  triggers,
  alerts,
  semanticGroups,
  loading,
  loadError,
  licenseDenied,
  updating,
} = detail;
const ready = computed(() => !loading.value && !!incidentDetails.value);
const threadOpen = useIncidentThreadOpen(incidentDetails);

const live = useIncidentLive(incidentOrgId, incidentDetails, triggers);
const onCall = useIncidentOnCall(incidentOrgId, incidentDetails);
const finding = useIncidentFinding(incidentOrgId, incidentDetails, triggers);
const correlation = useIncidentCorrelation({
  org: incidentOrgId,
  incident: incidentDetails,
  triggers,
  alerts,
  semanticGroups,
  // Overview says which of these the incident has, so it reads them too.
  wanted: computed(
    () =>
      ready.value &&
      (activeTab.value === "overview" || isCorrelationTab(activeTab.value)) &&
      !finding.logsRoute,
  ),
});
const analysis = useIncidentAnalysis({
  org: incidentOrgId,
  incident: incidentDetails,
  triggers,
  streamWanted: computed(() => threadOpen.value || activeTab.value === "incidentAnalysis"),
});

const autoResolve = useIncidentAutoResolve({
  org: incidentOrgId,
  incident: incidentDetails,
  ready,
  openAnalysis: () => openTab("incidentAnalysis"),
});
const { acknowledgeIncident, resolveIncident, reopenIncident, updateSeverity } = useIncidentActions(
  { detail, onCall, analysis },
);

const isEditingTitle = ref(false);
const saveTitleEdit = (value: string) => {
  isEditingTitle.value = false;
  return detail.setTitle(value);
};

const alertCount = computed(() =>
  new Set(triggers.value.map((trigger) => trigger.alert_id)).size.toLocaleString(getIntlLocale()),
);

// Metrics and Traces stay empty for a finding, so only incidents with alerts show them.
const shownTabs = showOnly((tab) => {
  if (tab === "serviceGraph") return mapBuilt;
  if (!finding.isFinding || !isCorrelationTab(tab)) return true;
  return tab === "logs" && !!finding.logsRoute;
});

// The address keeps the open tab, so a reload or a copied address opens it again.
const openTabParam = computed(() => tabParamOf(activeTab.value, analysisView.value));
const writeTab = () => {
  const { name, query } = router.currentRoute.value;
  if (name !== "incidentDetail") return;
  const { tab, autoresolve, ...others } = query;
  // A reader who moved another tab to the front needs Overview named too.
  const plain = openTabParam.value === "overview" && tabOrder.value[0] === "overview";
  const next = plain ? undefined : openTabParam.value;
  if (tab === next && autoresolve === undefined) return;
  void router.replace({ query: next ? { ...others, tab: next } : others });
};

watch(
  incidentId,
  (id, previousId) => {
    if (!id) return;
    // The page is reused across incidents, so another one opens on the first tab.
    if (previousId) {
      openFirstTab();
      isEditingTitle.value = false;
    }
    const { tab, autoresolve } = router.currentRoute.value.query;
    const target = resolveTabParam(tab);
    if (target) openTab(target.tab, target.view);
    if (autoresolve === "new") autoResolve.askCompose();
    writeTab();
  },
  { immediate: true },
);
watch(openTabParam, writeTab);
// A link to this same incident can name another tab.
watch(
  () => router.currentRoute.value.query.tab,
  (tab) => {
    const target = resolveTabParam(tab);
    if (!target || router.currentRoute.value.name !== "incidentDetail") return;
    if (tabParamOf(target.tab, target.view ?? "analysis") !== openTabParam.value)
      openTab(target.tab, target.view);
  },
);

const analysisTab = ref<InstanceType<typeof IncidentAnalysisTab> | null>(null);
const headerActions = ref<InstanceType<typeof IncidentHeaderActions> | null>(null);
const threadPanel = ref<InstanceType<typeof IncidentThreadPanel> | null>(null);
/** From the thread: the evidence entry lives in the analysis, which may not be the open tab. */
const openEvidence = async (number: number) => {
  openTab("incidentAnalysis");
  await nextTick();
  await analysisTab.value?.openEvidence(number);
};
const guidanceOpen = ref(false);
const guidanceText = ref("");
const openGuidance = (text: string) => {
  guidanceText.value = text;
  guidanceOpen.value = true;
};
// Only the analysis tab says why a run was refused, and its retry keeps the guidance.
watch(
  () => analysis.rca.refusal,
  (refusal) => {
    if (!refusal) return;
    guidanceOpen.value = false;
    if (activeTab.value !== "incidentAnalysis") openTab("incidentAnalysis");
  },
);

// Every write, and a run that starts or ends, adds an event to the Activity tab.
const timelineRefreshTrigger = ref(0);
watch(
  [detail.revision, () => analysis.rca.summary?.run_id, () => analysis.rca.summary?.state],
  () => timelineRefreshTrigger.value++,
);

const queryClient = useQueryClient();
useIncidentAutoRefresh(
  () => ready.value && incidentDetails.value?.status !== "resolved",
  () =>
    Promise.all([
      detail.refresh(),
      onCall.refresh(),
      queryClient.invalidateQueries({
        queryKey: incidentKeys.events(incidentOrgId.value, incidentId.value),
      }),
    ]),
);

useIncidentAiContext(incidentDetails, triggers, () => analysis.rca.reportText);

const close = () => {
  // The list gets this route's own query back (its page, its filters).
  const { tab: _tab, ...query } = router.currentRoute.value.query;
  void router.push({
    name: "incidentList",
    query: { ...query, org_identifier: incidentOrgId.value },
  });
};
useEscapeToLeave(close, () => isEditingTitle.value);
</script>
