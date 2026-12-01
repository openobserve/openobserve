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
  <div
    id="incident-investigate"
    role="tabpanel"
    aria-labelledby="incident-investigate-tab"
    data-test="incident-investigate-view"
    class="min-w-0"
    :class="
      hasRun
        ? 'grid min-h-0 flex-1 grid-cols-[minmax(0,41fr)_minmax(0,59fr)] max-md:flex max-md:shrink-0 max-md:flex-col'
        : 'grid shrink-0 grid-cols-[minmax(0,41fr)_minmax(0,59fr)] max-md:flex max-md:flex-col'
    "
  >
    <section class="border-border-default flex min-h-0 min-w-0 flex-col md:border-e">
      <RunBar
        v-if="hasRun || rca.runListError.value"
        :runs="rca.history.value"
        :skipped-pages="rca.skippedPages.value"
        :selected="selectedRun"
        :grade="selectedGrade"
        :grade-author="gradeAuthor"
        :compare-with="comparisonRun"
        :timezone="timezone"
        :name-of="nameOf"
        :live="rca.live.value"
        :can-start="canStart"
        :start-locked-reason="startLockedReason"
        :can-resume="canResume"
        :security-case="
          incident.security_case &&
          selectedRun?.run_id === runId &&
          rca.threadRunContext.value?.history_reads_allowed === false
        "
        :triggering="rca.triggering.value"
        :steps="stepCount"
        :load-error="rca.runListError.value"
        :has-older-runs="rca.hasOlderRuns.value"
        :loading-older-runs="rca.loadingOlderRuns.value"
        :older-runs-error="rca.olderRunsError.value"
        @load-older="rca.loadOlderRuns()"
        @select="selectRun"
        @compare="compareOpen = true"
        @retry="rca.retryRunList()"
        @rerun="startRun({ buildOnPrevious: false })"
        @guidance="openGuidance()"
        @resume="resumeRun"
        @cancel="requestCancel"
      />

      <div
        v-if="!hasRun"
        class="border-border-default flex flex-wrap items-center gap-2 border-b px-3.5 py-2.5"
      >
        <OSkeleton v-if="rca.runListLoading.value" class="h-6 w-36" />
        <template v-else>
          <OButton
            variant="primary"
            size="sm"
            icon-left="auto-awesome"
            :disabled="!canStart"
            :loading="rca.triggering.value"
            @click="startRun({ buildOnPrevious: false })"
          >
            {{ t("alerts.incidents.investigate.runAnalysis") }}
          </OButton>
          <span
            v-if="costs?.incident && canStart"
            data-test="rca-credit-cost"
            class="text-text-secondary text-xs"
          >
            {{ t("alerts.incidents.rcaCreditCost", { cost: costs.incident }, costs.incident) }}
          </span>
          <p v-if="rca.refusal.value" role="alert" class="text-text-secondary text-xs">
            {{ rca.refusal.value.reason }}
          </p>
        </template>
      </div>

      <div
        v-else
        class="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-3.5 py-3 max-md:overflow-visible"
      >
        <div v-if="loading" class="flex flex-col gap-3" aria-busy="true">
          <OSkeleton class="h-40 w-full" />
          <OSkeleton class="h-24 w-full" />
        </div>
        <div
          v-else-if="rca.requestedRunError.value || summaryUnavailable"
          class="text-text-secondary flex flex-wrap items-center gap-2 text-xs"
          role="status"
        >
          {{ t("alerts.incidents.investigate.summaryUnavailable") }}
          <OButton
            v-if="rca.requestedRunError.value"
            variant="link"
            size="xs"
            @click="selectRun(null)"
            >{{ t("alerts.incidents.investigate.latestRun") }}</OButton
          >
          <OButton v-else variant="link" size="xs" @click="rca.retryLive()">{{
            t("common.retry")
          }}</OButton>
        </div>

        <RcaVerdictCard
          v-if="
            selectedRun && !loading && (!summaryUnavailable || selectedRun.state !== 'completed')
          "
          :card-state="cardState"
          :run-id="selectedRun.run_id"
          :summary="summary"
          :org="org"
          :timezone="timezone"
          :error="selectedRun.state === 'failed' ? runError : null"
          :refusal="rca.refusal.value"
          :waiting-input="selectedRun.state === 'waiting_input'"
          :paused-question="rca.steering.value?.open_question?.question"
          :deadline-text="deadline"
          :stage="currentRun?.stage"
          :stage-index="currentRun?.stage_index"
          :stale="rca.threadLive.value && rca.stale.value"
          :can-steer="canSteer"
          :can-resume="canResume"
          :has-earlier-report="!!rca.reportRun.value"
          :reanalyze-credit-cost="costs?.incident_reanalysis"
          :triggering="rca.triggering.value"
          :resuming="rca.resuming.value"
          :start-locked-reason="startLockedReason"
          @resume="resumeRun"
          @retry="startRun"
          @cancel="requestCancel"
          @tell-agent="composer?.focus()"
        >
          <template v-if="gradedSummary && !rca.refusal.value" #overview="{ headline }">
            <section
              class="border-border-default border-s-ai-accent bg-surface-base rounded-surface flex flex-col gap-2.5 border border-s-3 p-3"
              data-test="incident-investigate-verdict"
            >
              <div class="flex flex-wrap items-center justify-between gap-2">
                <RespondAiBadge :label="verdictLabel" />
                <OButton
                  v-if="comparisonRun"
                  data-test="incident-run-compare"
                  variant="ghost"
                  size="xs"
                  icon-left="swap-horiz"
                  @click="compareOpen = true"
                >
                  {{
                    t("alerts.incidents.investigate.compareWith", {
                      run: runName(comparisonRun, timezone, t),
                    })
                  }}
                </OButton>
              </div>
              <p
                class="text-text-heading text-compact font-semibold wrap-anywhere"
                :class="{ 'line-through': runFeedback?.verdict === 'wrong' }"
              >
                <RcaInlineText :text="headline" />
              </p>
              <p
                v-if="runFeedback?.verdict === 'wrong' && runFeedback.actual_cause"
                class="text-text-body text-xs"
              >
                {{
                  t("alerts.incidents.investigate.correctedCause", {
                    cause: runFeedback.actual_cause,
                  })
                }}
              </p>
              <p
                v-if="gradedSummary.card.confidence?.evidence_reason"
                class="text-text-secondary text-xs"
              >
                <strong class="text-text-heading">{{
                  t("alerts.incidents.investigate.why", { band: bandLabel })
                }}</strong>
                {{ gradedSummary.card.confidence.evidence_reason }}
              </p>
              <template v-if="gradedSummary.card.confidence?.caps.length">
                <p
                  v-for="cap in gradedSummary.card.confidence.caps"
                  :key="cap"
                  class="text-text-secondary text-xs"
                >
                  {{ cap }}
                </p>
              </template>
              <p v-if="leadingDoubt" class="text-text-secondary text-xs">
                <strong>{{ t("alerts.incidents.v2.respond.cause.doubt") }}</strong>
                {{ leadingDoubt }}
              </p>
              <div class="border-border-subtle flex flex-col gap-2 border-t pt-2.5">
                <div class="flex flex-wrap items-center justify-between gap-2">
                  <span class="text-text-heading text-compact font-medium">{{
                    t("alerts.incidents.investigate.wasThisTheCause")
                  }}</span>
                  <OToggleGroup
                    type="single"
                    role="radiogroup"
                    :aria-label="t('alerts.incidents.investigate.wasThisTheCause')"
                    :model-value="selectedVerdict"
                    class="gap-2 border-none bg-transparent p-0"
                    @update:model-value="chooseVerdict"
                  >
                    <OToggleGroupItem
                      v-for="verdict in verdicts"
                      :key="verdict"
                      :value="verdict"
                      role="radio"
                      :aria-checked="selectedVerdict === verdict"
                      :data-test="`incident-run-verdict-${verdict}`"
                      :disabled="saving"
                      :icon-left="
                        verdict === 'correct' ? 'check' : verdict === 'wrong' ? 'close' : undefined
                      "
                      class="rounded-default border-border-control border"
                      size="sm"
                      >{{ t(`alerts.incidents.investigate.verdict.${verdict}`) }}</OToggleGroupItem
                    >
                  </OToggleGroup>
                </div>
                <div class="flex flex-wrap items-center justify-end gap-2">
                  <p v-if="reviewed" class="text-text-secondary text-xs">{{ reviewed }}</p>
                  <OButton
                    v-if="
                      gradedSummary.card.headline ||
                      gradedSummary.card.leading?.statement ||
                      runFeedback?.actual_cause
                    "
                    data-test="incident-confirm-cause-btn"
                    variant="outline"
                    size="sm"
                    :disabled="saving"
                    @click="openConfirm"
                    >{{ t("alerts.incidents.investigate.confirmCause") }}</OButton
                  >
                </div>
              </div>
            </section>
          </template>
        </RcaVerdictCard>

        <p v-if="error && !feedbackMode" role="alert" class="text-status-error-text text-xs">
          {{ error }}
        </p>

        <template v-if="summary && !summary.legacy">
          <InvestigateHypotheses
            :summary="summary"
            :selected="hypothesis?.id"
            :org="org"
            :timezone="timezone"
            :feedback="myFeedback"
            :finished="finished"
            :saving="saving"
            :can-steer="canSteer"
            :steering="steerSending"
            :pending="pendingActions"
            @select="selectHypothesis"
            @inspect="inspect"
            @steer="steerHypothesis"
            @grade="gradeHypothesis"
          />
          <RcaWhatHappened
            v-if="summary.timeline.length"
            :timeline="summary.timeline"
            :evidence="summary.evidence"
            :hypotheses="summary.hypotheses"
            :org="org"
            :timezone="timezone"
            :live="rca.threadLive.value"
            :firings="incident.triggers"
            investigate
            @open-hypothesis="selectHypothesis"
            @open-evidence="inspectNumber"
          />
          <RcaBlindSpots
            v-if="summary.blind_spots.length"
            :blind-spots="summary.blind_spots"
            :org="org"
            :live="rca.threadLive.value"
            :can-resume="canResume"
            :resuming="rca.resuming.value"
            :triggering="rca.triggering.value"
            @resume="resumeRun"
          />
        </template>
      </div>
      <div
        v-if="hasRun && selectedRun"
        class="border-border-default bg-surface-base shrink-0 border-t px-3.5 py-2.5"
      >
        <RcaSteerComposer
          v-if="canSteer"
          ref="composer"
          :run-id="selectedRun.run_id"
          :waiting-input="selectedRun.state === 'waiting_input'"
          :open-question="rca.steering.value?.open_question"
          :sending="steerSending"
          :send="sendMessage"
        />
        <div
          v-else-if="selectedRun.state !== 'running' && selectedRun.state !== 'waiting_input'"
          class="border-border-control rounded-default text-text-secondary flex items-center gap-2 border px-2.5 py-2 text-xs"
        >
          <OIcon name="lock" size="sm" />
          {{ t("alerts.incidents.investigate.finished") }}
        </div>
      </div>
    </section>

    <section class="bg-surface-subtle dark:bg-surface-base flex min-h-0 min-w-0 flex-col">
      <div class="border-border-default bg-surface-base shrink-0 overflow-x-auto border-b px-3.5">
        <OTabs
          :model-value="tab"
          :aria-label="t('alerts.incidents.investigate.tabsLabel')"
          @update:model-value="selectTab"
        >
          <OTab v-for="item in availableTabs" :key="item" :name="item" :aria-controls="panelId">
            <span class="flex items-center gap-1.5 whitespace-nowrap">
              {{ t(`alerts.incidents.investigate.tabs.${item}`) }}
              <OBadge v-if="tabCount(item) !== undefined" size="sm" variant="default-soft">{{
                tabCount(item)
              }}</OBadge>
            </span>
          </OTab>
        </OTabs>
      </div>
      <div
        :id="panelId"
        role="tabpanel"
        :aria-labelledby="`tab-${tab}`"
        class="min-h-0 min-w-0 flex-1 overflow-y-auto p-3.5 max-md:overflow-visible"
      >
        <template v-if="tab === 'evidence'">
          <div v-if="loading" class="flex flex-col gap-3" aria-busy="true">
            <OSkeleton class="h-28 w-full" />
            <OSkeleton class="h-28 w-full" />
          </div>
          <InvestigateEvidence
            v-else-if="summary"
            :key="summary.run_id"
            :summary="summary"
            :hypothesis="hypothesis"
            :org="org"
            :incident="incident.id"
            :timezone="timezone"
            :fallback-window="inferredWindow"
            :feedback="myFeedback"
            :finished="finished"
            :saving="saving"
            @inspect="inspect"
            @grade="gradeEvidence"
          />
          <p v-else class="text-text-secondary text-xs">
            {{ t("alerts.incidents.rcaSummary.noEvidence") }}
          </p>
        </template>
        <RcaThreadColumn
          v-else-if="tab === 'thread'"
          :thread="rca.thread.value"
          :status="rca.threadStatus.value"
          :run-live="rca.threadLive.value"
          :run-state="selectedRun?.state ?? null"
          :can-resume="canResume"
          :can-reanalyze="canStart && !rca.live.value"
          :no-transcript="rca.threadRunIsV1.value"
          investigate
          :steering="rca.steering.value"
          :steering-status="rca.steeringStatus.value"
          :timezone="timezone"
          :evidence-numbers="evidenceNumbers"
          :run-stats="currentRun?.stats"
          :context-used="rca.threadRunContext.value"
          @retry="rca.retryLive()"
          @open-evidence="inspectNumber"
          @reanalyze-with="openGuidance"
        />
        <template v-else-if="tab === 'run_report'">
          <div v-if="report" class="flex flex-wrap justify-end gap-2 pb-3">
            <OButton variant="outline" size="sm" icon-left="content-copy" @click="copyReport">{{
              t("alerts.incidents.rcaCopy")
            }}</OButton>
            <OButton variant="outline" size="sm" icon-left="download" @click="downloadReport">{{
              t("alerts.incidents.investigate.downloadReport")
            }}</OButton>
          </div>
          <RcaReportContent v-if="report" :html="renderRcaReport(report)" :is-dark-mode="dark" />
          <OSkeleton v-else-if="rca.reportLoading.value" class="h-36 w-full" />
          <div v-else class="text-text-secondary flex flex-wrap items-center gap-2 text-xs">
            {{ t("alerts.incidents.investigate.reportUnavailable") }}
            <OButton
              v-if="rca.reportFailed.value"
              variant="link"
              size="xs"
              @click="rca.retryReport()"
              >{{ t("common.retry") }}</OButton
            >
          </div>
        </template>
        <InvestigateAlerts
          v-else-if="tab === 'alerts'"
          :incident="incident"
          :org="org"
          :dark="dark"
          :timezone="timezone"
          :name-of="nameOf"
          :merges="merges ?? []"
          :team-name="moveTeamName"
          :unmerging="unmerging"
          :focus-move="focusMove"
          :owner-team="splitOwner"
          :split-from="splitFrom"
          @split="emit('split', $event)"
          @unmerge="emit('unmerge', $event)"
          @focused="emit('move-focused')"
        />
        <InvestigateTelemetry v-else :org="org" :incident="incident" :impact-start="impactStart" />
      </div>
    </section>

    <RcaCancelRunDialog
      v-if="cancelOpen"
      v-model:open="cancelOpen"
      :incident-number="incidentDisplayId(incident)"
      :cancelling="rca.cancelling.value"
      @confirm="confirmCancel"
    />
    <RcaGuidanceDialog
      v-if="guidanceOpen"
      v-model:open="guidanceOpen"
      :initial-guidance="guidance"
      :can-build-on-previous="!!rca.reportRun.value"
      :triggering="rca.triggering.value"
      :latest-run-id="rca.summary.value?.run_id"
      :credit-cost="costs?.incident_reanalysis"
      @start="startRun"
    />
    <RunFeedbackDialog
      v-if="feedbackMode"
      :key="runId ?? ''"
      :mode="feedbackMode"
      :verdict="draftVerdict"
      :cause-class="draftClass"
      :text="draftText"
      :phone="phone"
      :busy="saving"
      :error="error"
      :can-rerun="canStart && !rca.live.value"
      @close="feedbackMode = undefined"
      @save="saveRunFeedback"
      @confirm="confirmCause"
    />
    <ODialog
      v-if="compareOpen && comparisonRun"
      open
      :bottom-sheet="phone"
      size="wide"
      :title="
        t('alerts.incidents.investigate.compareWith', { run: runName(comparisonRun, timezone, t) })
      "
      @update:open="compareOpen = $event"
    >
      <OSkeleton v-if="comparison.isLoading.value" class="h-28 w-full" />
      <p v-else-if="!difference" class="text-text-secondary text-xs">
        {{ t("alerts.incidents.investigate.compareUnavailable") }}
      </p>
      <div v-else class="flex flex-col gap-3">
        <div
          v-if="
            difference.before.card.headline !== difference.after.card.headline ||
            difference.before.card.band !== difference.after.card.band
          "
          class="grid grid-cols-2 gap-3 max-sm:grid-cols-1"
        >
          <div
            v-for="item in difference.verdicts"
            :key="item.summary.run_id"
            class="rounded-surface border-border-default border p-3"
          >
            <p class="text-text-heading text-compact font-semibold">
              {{ item.label }} · {{ rcaBandLabel(item.summary.card.band) }}
            </p>
            <p class="text-text-body text-compact">{{ item.summary.card.headline }}</p>
          </div>
        </div>
        <template v-for="group in difference.groups" :key="group.title">
          <section v-if="group.items.length" class="text-compact">
            <h3 class="text-text-heading font-semibold">{{ group.title }}</h3>
            <ul class="list-disc ps-5">
              <li v-for="(item, index) in group.items" :key="index">{{ item }}</li>
            </ul>
          </section>
        </template>
        <p v-if="difference.same" class="text-text-secondary text-xs">
          {{ t("alerts.incidents.investigate.compareSame") }}
        </p>
      </div>
    </ODialog>
  </div>
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { useStore } from "vuex";
import { useQuery, useQueryClient } from "@tanstack/vue-query";
import type { useIncidentRca, RcaTriggerRequest } from "@/composables/useIncidentRca";
import { useTheme } from "@/composables/useTheme";
import { useRcaSteering } from "@/composables/useRcaSteering";
import RcaBlindSpots from "@/components/alerts/rca/RcaBlindSpots.vue";
import RcaCancelRunDialog from "@/components/alerts/rca/RcaCancelRunDialog.vue";
import RcaGuidanceDialog from "@/components/alerts/rca/RcaGuidanceDialog.vue";
import RcaInlineText from "@/components/alerts/rca/RcaInlineText.vue";
import RcaSteerComposer from "@/components/alerts/rca/RcaSteerComposer.vue";
import RcaVerdictCard from "@/components/alerts/rca/RcaVerdictCard.vue";
import RcaWhatHappened from "@/components/alerts/rca/RcaWhatHappened.vue";
import OBadge from "@/lib/core/Badge/OBadge.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTabs from "@/lib/navigation/Tabs/OTabs.vue";
import OTab from "@/lib/navigation/Tabs/OTab.vue";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import config from "@/aws-exports";
import incidents, {
  incidentRequestError,
  type IncidentCauseRequest,
  type IncidentWithAlerts,
  type IncidentLink,
  type RcaEvidenceVerdict,
  type RcaFeedbackRequest,
  type RcaHypothesisVerdict,
  type RcaRunFeedback,
  type RcaRunSummary,
  type RcaRunVerdict,
  type RcaSteerAction,
  type ResolutionCause,
} from "@/services/incidents";
import BillingService from "@/services/billings";
import { incidentKeys } from "@/services/incidents.querykeys";
import { incidentRcaRunQuery } from "@/services/incidents.queries";
import type { IncidentGrade } from "@/ts/interfaces/incidentFieldsSurface";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { copyToClipboard } from "@/utils/clipboard";
import { incidentDisplayId } from "@/utils/incidents/incidentNumber";
import { respondTime } from "@/utils/incidents/respondAdapter";
import { strongestDoubt } from "@/utils/incidents/respondCause";
import { formatRespondMessage } from "@/utils/incidents/respondRules";
import { rcaPendingHypothesisActions } from "@/utils/incidents/rcaSteering";
import {
  rcaBandLabel,
  rcaEvidenceClaim,
  rcaEvidenceNumbers,
  rcaHypothesisStatusLabel,
} from "@/utils/incidents/rcaSummary";
import { finishedStepCount, type RcaCardState } from "@/utils/incidents/rcaThread";
import {
  rcaRenumberCitations,
  rcaReportExecutiveFirst,
  renderRcaReport,
} from "@/utils/incidents/rcaReportMarkdown";
import { parseIncidentUrl, replaceIncidentSubState } from "../incidentPageState";
import RespondAiBadge from "../respond/RespondAiBadge.vue";
import type { MoveIncident } from "@/utils/incidents/incidentMoves";
import InvestigateAlerts from "./InvestigateAlerts.vue";
import InvestigateEvidence from "./InvestigateEvidence.vue";
import InvestigateHypotheses from "./InvestigateHypotheses.vue";
import RunBar from "./RunBar.vue";
import { compareRunSummaries, hypothesisLedger, runName } from "./investigatePresentation";

const RcaThreadColumn = defineAsyncComponent(
  () => import("@/components/alerts/rca/RcaThreadColumn.vue"),
);
const RcaReportContent = defineAsyncComponent(
  () => import("@/components/alerts/rca/RcaReportContent.vue"),
);
const InvestigateTelemetry = defineAsyncComponent(() => import("./InvestigateTelemetry.vue"));
const RunFeedbackDialog = defineAsyncComponent(() => import("./RunFeedbackDialog.vue"));

const props = defineProps<{
  org: string;
  incident: IncidentWithAlerts;
  rca: ReturnType<typeof useIncidentRca>;
  hasRun: boolean;
  timezone: string;
  phone: boolean;
  impactStart: number;
  viewer?: string;
  nameOf: (email: string) => string;
  feedbackKey: (run?: string) => unknown[];
  merges?: readonly { link: IncidentLink; incident?: MoveIncident }[];
  moveTeamName?: (id: string) => string;
  unmerging?: boolean;
  focusMove?: "split" | "unmerge";
  splitOwner?: string;
  splitFrom?: Pick<MoveIncident, "id" | "number">;
}>();
const emit = defineEmits<{
  confirmed: [];
  feedback: [run: string, rows: RcaRunFeedback[]];
  inspect: [id: string, rerun?: boolean, run?: string];
  split: [id: string];
  unmerge: [source: string];
  "move-focused": [];
}>();

const { t } = useI18nTyped();
const queryClient = useQueryClient();
const router = useRouter();
const route = useRoute();
const store = useStore();
const state = computed(() => parseIncidentUrl(route.query));
const { isDark: dark } = useTheme();

const tabs = ["evidence", "thread", "run_report", "alerts", "telemetry"] as const;
type Tab = (typeof tabs)[number];
const availableTabs = computed(() =>
  props.hasRun ? tabs : tabs.filter((item) => item !== "thread" && item !== "run_report"),
);
const tab = computed(
  () => availableTabs.value.find((item) => item === state.value.tab) ?? "evidence",
);
const panelId = computed(() => `tab-panel-${tab.value}`);
const selectTab = (value: unknown) => {
  const current = availableTabs.value.find((item) => item === value);
  if (current) void replaceIncidentSubState(router, { tab: current });
};
const runId = computed(() => props.rca.threadRunId.value);
const selectedRun = computed(() => {
  const wanted = state.value.run ?? runId.value;
  return props.rca.history.value.find((run) => run.run_id === wanted);
});
const currentRun = computed(() =>
  selectedRun.value?.run_id === props.rca.currentRun.value?.run_id
    ? props.rca.currentRun.value
    : null,
);
const summary = computed(() => {
  const run = props.rca.runSummary.value;
  return run?.run_id === selectedRun.value?.run_id ? run : null;
});
const finished = computed(() => selectedRun.value?.state === "completed");
const inferredWindow = computed(() => {
  const end_us = selectedRun.value?.ended_at ?? selectedRun.value?.started_at;
  return end_us !== undefined && props.impactStart < end_us
    ? { start_us: props.impactStart, end_us }
    : undefined;
});
const gradedSummary = computed(() =>
  finished.value && summary.value && !summary.value.legacy && summary.value.card.outcome
    ? summary.value
    : null,
);
const loading = computed(
  () =>
    !props.rca.requestedRunError.value &&
    ((!selectedRun.value && props.hasRun) ||
      (props.rca.runSummaryStatus.value === "loading" &&
        !summary.value &&
        !props.rca.threadLive.value)),
);
const summaryUnavailable = computed(
  () =>
    !summary.value &&
    ["unsupported", "unavailable", "missing", "expired", "incomplete"].includes(
      props.rca.runSummaryStatus.value,
    ),
);
const stepCount = computed(() => {
  const thread = props.rca.thread.value;
  if (thread?.run_id === selectedRun.value?.run_id && thread) return finishedStepCount(thread);
  return currentRun.value?.stats?.steps;
});
const runError = computed(
  () =>
    currentRun.value?.error ??
    (selectedRun.value?.error_reason
      ? {
          code: "",
          reason: selectedRun.value.error_reason,
          details: null,
          trigger_type: null,
        }
      : null),
);
const cardState = computed<RcaCardState>(() => {
  const status = selectedRun.value?.state;
  if (status === "failed" || status === "cancelled") return status;
  return finished.value ? "analyzed" : "investigating";
});
const canStart = computed(() => store.state.zoConfig?.incidents_rca_enabled === true);
const startLockedReason = computed(() =>
  canStart.value ? undefined : t("alerts.incidents.investigate.analysisDisabled"),
);
const canResume = computed(
  () =>
    !!(
      canStart.value &&
      !props.rca.live.value &&
      props.rca.resumeRunId.value &&
      selectedRun.value?.run_id === props.rca.summary.value?.run_id
    ),
);
const canSteer = computed(
  () => props.rca.threadLive.value && props.rca.steering.value?.can_steer === true,
);
const composer = ref<InstanceType<typeof RcaSteerComposer>>();
const pendingActions = computed(() =>
  rcaPendingHypothesisActions(props.rca.steering.value?.items ?? []),
);
const { sending: steerSending, send } = useRcaSteering(
  computed(() => props.org),
  computed(() => props.incident.id),
  runId,
);
const sendMessage = (text: string) => send({ kind: "message", text });
const deadline = computed(() => {
  const at = props.rca.steering.value?.open_question?.deadline_at;
  return at ? respondTime(at, props.timezone) : null;
});

const costsQuery = useQuery(() => ({
  queryKey: ["incident-ai-credit-costs", props.org],
  enabled: config.isCloud === "true",
  queryFn: async () => (await BillingService.get_ai_usage(props.org)).data.costs ?? null,
}));
const costs = costsQuery.data;
const feedback = useQuery(() => {
  const selected = selectedRun.value;
  const { org, incident } = props;
  return {
    queryKey: props.feedbackKey(selected?.run_id),
    enabled: !!selected && selected.state === "completed" && selected.report_format !== "v1",
    queryFn: async ({ signal }) =>
      selected
        ? (await incidents.getRunFeedback(org, incident.id, selected.run_id, signal)).data
        : [],
  };
});
const runDetails = useQuery(() => ({
  ...incidentRcaRunQuery(props.org, props.incident.id, selectedRun.value?.run_id ?? ""),
  enabled: !!props.org && selectedRun.value?.state === "completed",
}));
const selectedGrade = computed(() => runDetails.data.value?.grade ?? undefined);
const gradeVerdicts: Partial<Record<IncidentGrade, RcaRunVerdict>> = {
  bullseye: "correct",
  on_target: "partly",
  miss: "wrong",
  excluded: "cannot_tell",
};
const gradeAuthor = computed(() => {
  const grade = selectedGrade.value;
  if (grade?.source !== "person") return undefined;
  const runVotes = (feedback.data.value ?? []).filter(({ target_kind }) => target_kind === "run");
  const [vote] = runVotes;
  if (runVotes.length !== 1 || !vote || vote.verdict !== gradeVerdicts[grade.grade])
    return undefined;
  return props.nameOf(vote.author_email);
});
const myFeedback = computed(() =>
  (feedback.data.value ?? []).filter((item) => item.author_email === props.viewer),
);
const runFeedback = computed(() => myFeedback.value.find((item) => item.target_kind === "run"));
const verdicts = ["correct", "partly", "wrong", "cannot_tell"] as const;
const selectedVerdict = computed(() => draftVerdict.value ?? runFeedback.value?.verdict ?? "");
const bandLabel = computed(() => rcaBandLabel(gradedSummary.value?.card.band));
const verdictLabel = computed(() =>
  t("alerts.incidents.investigate.aiVerdict", { band: bandLabel.value }),
);
const hypothesis = computed(() => {
  const record = summary.value;
  return (
    record?.hypotheses.find((item) => item.id === state.value.hyp) ??
    record?.hypotheses.find(
      (item) => item.id === record.card.leading?.id || item.status === "root_cause",
    ) ??
    record?.hypotheses[0]
  );
});
const leadingDoubt = computed(() => {
  const record = gradedSummary.value;
  if (!record) return undefined;
  const lead = record.hypotheses.find(
    (item) => item.id === record.card.leading?.id || item.status === "root_cause",
  );
  if (!lead) return undefined;
  const doubt = formatRespondMessage(t, strongestDoubt(lead, record.evidence), props.timezone);
  const failed = lead.checks?.find((item) => item.result === "fail");
  const observation =
    failed &&
    record.evidence
      .flatMap((entry) => entry.citations)
      .find(
        (citation) =>
          citation.hypothesis_id === lead.id && failed.evidence_ids.includes(citation.evidence_id),
      )?.observation;
  return observation
    ? t("alerts.incidents.v2.respond.join", { first: doubt, second: observation })
    : doubt;
});
const evidenceNumbers = computed(() => rcaEvidenceNumbers(summary.value));
const reviewed = computed(() => {
  const { cause_reviewed_by: author, cause_reviewed_at: at } = props.incident;
  if (!author || !at) return "";
  return t("alerts.incidents.investigate.reviewed", {
    name: props.nameOf(author),
    time: respondTime(at, props.timezone),
  });
});
const comparisonRun = computed(() => {
  const current = selectedRun.value;
  if (!current?.has_record || current.state !== "completed" || current.report_format === "v1")
    return undefined;
  return props.rca.history.value.find(
    (run) =>
      run.started_at < current.started_at &&
      run.state === "completed" &&
      run.report_format !== "v1",
  );
});
const compareOpen = ref(false);
const comparison = useQuery(() => {
  const before = comparisonRun.value?.run_id ?? "";
  const after = selectedRun.value?.run_id ?? "";
  const { org, incident } = props;
  return {
    queryKey: [...incidentKeys.detail(org, incident.id), "rca-compare", before, after],
    enabled: compareOpen.value && !!before && !!after,
    queryFn: async ({ signal }) => {
      const [previous, selected] = await Promise.all([
        incidents.getRcaRunSummary(org, incident.id, before, signal),
        incidents.getRcaRunSummary(org, incident.id, after, signal),
      ]);
      return { before: previous.data, after: selected.data };
    },
    retry: false,
  };
});
function comparisonLedger(item: RcaRunSummary["hypotheses"][number]) {
  const lines = hypothesisLedger(item, t);
  for (const check of item.checks ?? []) {
    if (check.evidence_ids.length) {
      lines.push(
        t("alerts.incidents.investigate.diff.checkEvidence", {
          check: t(`alerts.incidents.investigate.check.${check.check}`),
          ids: [...check.evidence_ids].sort().join(", "),
        }),
      );
    }
  }
  return lines.join(" · ") || t("alerts.incidents.investigate.diff.noLedger");
}
const difference = computed(() => {
  const pair = comparison.data.value;
  const fromRun = comparisonRun.value;
  const toRun = selectedRun.value;
  if (!pair || !fromRun || !toRun || pair.before.legacy || pair.after.legacy) return undefined;
  const diff = compareRunSummaries(pair.before, pair.after);
  const groups = [
    {
      title: t("alerts.incidents.investigate.diff.hypAdded"),
      items: diff.added.map((item) => item.statement),
    },
    {
      title: t("alerts.incidents.investigate.diff.hypRemoved"),
      items: diff.removed.map((item) => item.statement),
    },
    {
      title: t("alerts.incidents.investigate.diff.hypChanged"),
      items: diff.changed.map((item) =>
        t("alerts.incidents.investigate.diff.statusChange", {
          statement: item.statement,
          before: rcaHypothesisStatusLabel(item.before, pair.before.card.outcome),
          after: rcaHypothesisStatusLabel(item.status, pair.after.card.outcome),
        }),
      ),
    },
    {
      title: t("alerts.incidents.investigate.diff.hypLedgerChanged"),
      items: diff.ledgerChanged.map(({ before, after }) =>
        t("alerts.incidents.investigate.diff.ledgerChange", {
          statement: after.statement,
          before: comparisonLedger(before),
          after: comparisonLedger(after),
        }),
      ),
    },
    {
      title: t("alerts.incidents.investigate.diff.evidenceAdded"),
      items: diff.evidenceAdded.map(rcaEvidenceClaim),
    },
    {
      title: t("alerts.incidents.investigate.diff.evidenceRemoved"),
      items: diff.evidenceRemoved.map(rcaEvidenceClaim),
    },
  ];
  return {
    ...pair,
    verdicts: [
      { label: runName(fromRun, props.timezone, t), summary: pair.before },
      { label: runName(toRun, props.timezone, t), summary: pair.after },
    ],
    groups,
    same:
      pair.before.card.headline === pair.after.card.headline &&
      pair.before.card.band === pair.after.card.band &&
      groups.every((group) => !group.items.length),
  };
});
const guidanceOpen = ref(false);
const guidance = ref("");
const cancelRunId = ref<string>();
const cancelOpen = computed({
  get: () => !!cancelRunId.value,
  set: (open: boolean) => {
    if (!open) cancelRunId.value = undefined;
  },
});
watch(
  [
    () => props.org,
    () => props.incident.id,
    () => props.rca.summary.value?.run_id,
    () => props.rca.live.value,
  ],
  () => {
    cancelRunId.value = undefined;
  },
);
const error = ref<I18nText>();
const saving = ref(false);
const feedbackMode = ref<"feedback" | "confirm">();
const draftVerdict = ref<RcaRunVerdict | null>(null);
const draftClass = ref<ResolutionCause | null>();
const draftText = ref<string | null>();
const report = computed(() => {
  if (!selectedRun.value || props.rca.displayedRunId.value !== selectedRun.value.run_id) return "";
  const text = rcaReportExecutiveFirst(props.rca.reportText.value);
  return rcaRenumberCitations(text, evidenceNumbers.value, () =>
    t("alerts.incidents.rcaLight.notVerifiedCite"),
  );
});

watch(
  () => selectedRun.value?.run_id,
  () => {
    error.value = undefined;
    feedbackMode.value = undefined;
    draftVerdict.value = null;
    compareOpen.value = false;
  },
);
watch(feedbackMode, (open) => {
  if (!open) {
    draftVerdict.value = null;
    error.value = undefined;
  }
});

function tabCount(item: Tab) {
  if (item === "alerts")
    return new Set(props.incident.triggers.map(({ alert_id }) => alert_id)).size;
  if (item === "evidence" && summary.value)
    return summary.value.evidence.length + summary.value.unverified.length;
  return undefined;
}
function selectRun(run: string | null) {
  void replaceIncidentSubState(router, { run, hyp: null, ev: null });
}
function selectHypothesis(id: string) {
  void replaceIncidentSubState(router, { hyp: id, tab: "evidence" });
}
function inspect(id: string, rerun = false) {
  emit("inspect", id, rerun, selectedRun.value?.run_id);
}
function inspectNumber(number: number) {
  const entry = summary.value?.evidence.find((item) => item.number === number);
  if (entry) inspect(entry.ids[0] ?? String(number));
}
async function startRun(options: RcaTriggerRequest) {
  const next = await props.rca.trigger(options);
  if (next) selectRun(props.rca.summary.value?.run_id === next ? null : next);
}
async function resumeRun() {
  const run = props.rca.resumeRunId.value;
  if (!run) return;
  const next = await props.rca.resume(run);
  if (next) selectRun(props.rca.summary.value?.run_id === next ? null : next);
}
function requestCancel() {
  const expected = selectedRun.value?.run_id;
  if (props.rca.live.value && expected === props.rca.summary.value?.run_id) {
    cancelRunId.value = expected;
  }
}
function confirmCancel() {
  if (cancelRunId.value) void props.rca.cancel(cancelRunId.value);
}
function openGuidance(text = "") {
  guidance.value = text;
  guidanceOpen.value = true;
}
async function steerHypothesis(id: string, action: RcaSteerAction) {
  const result = await send({ kind: "hypothesis_action", text: "", hypothesis_id: id, action });
  error.value = result.ok ? undefined : result.message;
}
function chooseVerdict(value: unknown) {
  const verdict = verdicts.find((item) => item === value);
  if (!verdict) return;
  if (verdict === "partly" || verdict === "wrong") {
    draftVerdict.value = verdict;
    draftClass.value = runFeedback.value?.cause_class;
    draftText.value = runFeedback.value?.note ?? runFeedback.value?.actual_cause;
    error.value = undefined;
    feedbackMode.value = "feedback";
  } else {
    void postFeedback({ target_kind: "run", target_id: "", verdict });
  }
}
function openConfirm() {
  draftVerdict.value = null;
  draftClass.value = runFeedback.value?.cause_class ?? gradedSummary.value?.card.cause_class;
  draftText.value =
    runFeedback.value?.actual_cause ??
    gradedSummary.value?.card.headline ??
    gradedSummary.value?.card.leading?.statement;
  error.value = undefined;
  feedbackMode.value = "confirm";
}
async function write(operation: () => Promise<void>) {
  if (saving.value) return false;
  const run = selectedRun.value?.run_id;
  saving.value = true;
  error.value = undefined;
  try {
    await operation();
    return selectedRun.value?.run_id === run;
  } catch (failure) {
    if (selectedRun.value?.run_id === run) {
      const message = incidentRequestError(failure);
      error.value = message ? raw(message) : t("alerts.incidents.investigate.saveFailed");
    }
    return false;
  } finally {
    saving.value = false;
  }
}
async function postFeedback(body: RcaFeedbackRequest) {
  const run = selectedRun.value?.run_id;
  if (!run) return false;
  const { org, incident } = props;
  return write(async () => {
    const response = await incidents.postRunFeedback(org, incident.id, run, body);
    if (props.org === org && props.incident.id === incident.id) {
      emit("feedback", run, response.data);
    }
    if (body.target_kind === "run") {
      void queryClient.invalidateQueries({ queryKey: incidentKeys.rcaRun(org, incident.id, run) });
    }
  });
}
async function saveRunFeedback(value: {
  verdict: RcaRunVerdict;
  causeClass?: ResolutionCause;
  text?: string;
  rerun: boolean;
}) {
  const corrected = value.verdict === "partly" || value.verdict === "wrong";
  const saved = await postFeedback({
    target_kind: "run",
    target_id: "",
    verdict: value.verdict,
    ...(corrected && value.causeClass ? { cause_class: value.causeClass } : {}),
    ...(corrected && value.text ? { actual_cause: value.text, note: value.text } : {}),
  });
  if (!saved) return;
  feedbackMode.value = undefined;
  if (value.rerun && value.text) await startRun({ buildOnPrevious: true, guidance: value.text });
}
function gradeHypothesis(id: string, verdict: RcaHypothesisVerdict) {
  void postFeedback({ target_kind: "hypothesis", target_id: id.toLowerCase(), verdict });
}
function gradeEvidence(id: string, verdict: RcaEvidenceVerdict) {
  void postFeedback({ target_kind: "evidence", target_id: id.toLowerCase(), verdict });
}
async function confirmCause(body: IncidentCauseRequest) {
  const saved = await write(async () => {
    const { org, incident } = props;
    await incidents.confirmCause(org, incident.id, body);
    void queryClient.invalidateQueries({ queryKey: incidentKeys.detail(org, incident.id) });
    emit("confirmed");
  });
  if (saved) feedbackMode.value = undefined;
}
async function copyReport() {
  await copyToClipboard(report.value, t, {
    successMessage: t("alerts.incidents.rcaCopied"),
    errorMessage: t("alerts.incidents.rcaCopyFailed"),
  });
}
function downloadReport() {
  const url = URL.createObjectURL(
    new Blob([report.value], { type: "text/markdown;charset=utf-8" }),
  );
  const link = document.createElement("a");
  link.href = url;
  link.download = `incident-${props.incident.id}-rca-${selectedRun.value?.run_number ?? runId.value}.md`;
  link.click();
  URL.revokeObjectURL(url);
}
</script>
