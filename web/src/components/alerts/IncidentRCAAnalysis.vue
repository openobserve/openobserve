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
  <!-- Nothing ran yet. -->
  <div
    v-if="!rca"
    data-test="rca-analysis-container"
    class="px-page-edge flex min-h-0 flex-1 flex-col gap-3 overflow-auto pt-4 pb-10"
  >
    <RcaCaseBanners
      :org-id="orgId"
      :from-case="fromCase && (view === 'analysis' || fromCase.state !== 'ready') ? fromCase : null"
      :linked-cases="view === 'analysis' ? linkedCases : []"
      @retry-case="$emit('retry-case')"
    />
    <RcaBlockedBanner
      v-if="refusal"
      class="max-w-215"
      :refusal="refusal"
      :retrying="triggering"
      @retry="$emit('trigger-rca', refusal.retry ?? { buildOnPrevious: false })"
    />
    <RcaFailedNotice
      v-if="failedAnalyses && caseReady"
      class="max-w-215"
      :failed="failedAnalyses"
      :timezone="timezone"
      :short="view === 'report'"
      :retrying="triggering"
      :start-locked-reason="startLockedReason"
      @retry="$emit('trigger-rca', { buildOnPrevious: false })"
      @open-analysis="$emit('open-analysis')"
    />
    <section
      v-else-if="caseReady"
      data-test="rca-trigger-section"
      class="rounded-default border-border-default bg-surface-base flex max-w-215 flex-col items-start gap-2 border p-6"
    >
      <h2 class="text-text-heading m-0 text-base font-bold">
        {{ t("alerts.incidents.rcaRun.noAnalysisTitle") }}
      </h2>
      <p class="text-text-body text-compact m-0">
        {{ t("alerts.incidents.rcaRun.noAnalysisText") }}
      </p>
      <div class="flex flex-wrap items-center gap-2">
        <OTooltip :content="startLockedReason" :disabled="canStart" side="right">
          <span class="inline-flex">
            <OButton
              data-test="trigger-rca-btn"
              variant="primary"
              size="sm"
              :icon-left="canStart ? 'auto-awesome' : 'lock'"
              :disabled="!canStart"
              :loading="triggering"
              @click="$emit('trigger-rca', { buildOnPrevious: false })"
            >
              {{ t("alerts.incidents.rcaAnalyzeIncident") }}
            </OButton>
          </span>
        </OTooltip>
        <span
          v-if="analyzeCreditCost && canStart"
          data-test="rca-credit-cost"
          class="text-text-secondary text-xs"
        >
          {{ t("alerts.incidents.rcaCreditCost", { cost: analyzeCreditCost }, analyzeCreditCost) }}
        </span>
      </div>
    </section>
    <IncidentAutoResolve
      v-if="view === 'analysis'"
      :key="incidentId"
      class="max-w-215"
      :org-id="orgId"
      :incident-id="incidentId"
      :compose="autoresolveComposing"
      @composed="autoresolveComposing = false"
    />
  </div>

  <div
    v-else
    :data-test="showsReport ? 'rca-report-container' : 'rca-analysis-container'"
    :data-layout="layout"
    class="flex min-h-0 flex-1 flex-col"
    :class="
      onPage
        ? [
            'overflow-hidden',
            !hideThread &&
              !showsReport &&
              'max-lg:overflow-auto lg:grid lg:grid-cols-[minmax(0,1fr)_25rem] lg:@max-2xl/page:flex lg:@max-2xl/page:overflow-auto',
          ]
        : 'gap-4 overflow-auto'
    "
  >
    <div class="flex min-w-0 flex-col" :class="onPage ? 'min-h-0 flex-1' : 'gap-6 px-4 pt-3'">
      <RcaCaseBanners
        v-if="!onPage"
        :org-id="orgId"
        :from-case="fromCase"
        :linked-cases="linkedCases"
        @retry-case="$emit('retry-case')"
      />
      <RcaAnalysisBar
        :class="{ 'border-border-default px-page-edge flex-none border-b py-2.5': onPage }"
        :runs="history"
        :latest-run-id="rca.run_id"
        :selected-run-id="cardRunId"
        :live="threadView.live"
        :subtitle="subtitle"
        :has-report="!!ownReport"
        :has-thread="!!thread && thread.transcript === 'available'"
        :can-ask="canAsk"
        :cancelling="cancelling"
        :timezone="timezone"
        :run-details="onPage"
        @select-run="$emit('view-run', $event)"
        @cancel="cancelConfirmOpen = true"
        @copy-report="copyReport(false)"
        @download-report="downloadReport"
        @copy-thread="copyThread"
        @ask="ask"
      >
        <template v-if="$slots['view-switch']" #view-switch><slot name="view-switch" /></template>
      </RcaAnalysisBar>

      <!-- In the assistant the panel scrolls as a whole, so this box adds nothing there. -->
      <div
        :class="
          onPage
            ? 'px-page-edge flex min-h-0 flex-1 flex-col gap-3 overflow-auto pt-4 pb-10'
            : 'contents'
        "
      >
        <RcaReportView
          v-if="showsReport"
          :html="formattedReport"
          :loading="ownReportLoading"
          :failed="ownReportFailed"
          :card-state="cardState"
          :waiting-input="waitingInput"
          :failed-analyses="failedAnalyses"
          :timezone="timezone"
          :can-copy-summary="!!summaryText"
          :show-open-thread="!threadRunIsV1 && !(hideThread && threadOpen)"
          :copy-preview="copyPreview"
          @copy-report="copyReport(true)"
          @copy-summary="copySummary"
          @download-report="downloadReport"
          @close-preview="copyPreview = null"
          @open-thread="openThread"
          @open-analysis="$emit('open-analysis')"
          @retry-report="$emit('retry-report')"
        />
        <template v-else>
          <RcaCaseBanners
            v-if="onPage"
            :org-id="orgId"
            :from-case="fromCase"
            :linked-cases="linkedCases"
            @retry-case="$emit('retry-case')"
          />

          <div
            v-if="failedAnalyses && cardState === 'failed' && !recordSummary && !resumeRunId"
            class="grid max-w-215"
          >
            <RcaFailedNotice
              class="col-start-1 row-start-1"
              :class="{ invisible: !!refusal }"
              :inert="!!refusal"
              :failed="failedAnalyses"
              :timezone="timezone"
              :failure="shownFailure"
              :retrying="triggering"
              :start-locked-reason="startLockedReason"
              @retry="$emit('trigger-rca', { buildOnPrevious: false })"
            />
            <RcaBlockedBanner
              v-if="refusal"
              class="col-start-1 row-start-1"
              :refusal="refusal"
              :retrying="triggering"
              @retry="$emit('trigger-rca', refusal.retry ?? { buildOnPrevious: false })"
            />
          </div>
          <RcaVerdictCard
            v-else
            :boxed="onPage"
            :card-state="cardState"
            :run-id="cardRunId"
            :run-span="runSpan"
            :dimensions="dimensions"
            :service-map="serviceMap"
            :seen-before="seenBefore"
            :waiting-input="waitingInput"
            :summary="recordSummary"
            :stale="stale"
            :stale-since="staleSince"
            :stage-index="rca.summary.stage_index"
            :stage="rca.summary.stage"
            :live-mode="threadView.currentRun?.mode ?? null"
            :live-resume-step="liveResumeStep"
            :failed-mode="viewedRun?.mode ?? threadView.currentRun?.mode ?? null"
            :has-earlier-report="hasEarlierReport"
            :error="cardError"
            :failure="shownFailure"
            :verdict-details="ownVerdict"
            :report-text="ownReport"
            :firing-scope="firingScope"
            :alerts-now="alertsNow"
            :timezone="timezone"
            :cancelled-text="cancelledText"
            :triggering="triggering"
            :cancelling="cancelling"
            :can-resume="canStart && !!resumeRunId && !viewedRun"
            :resuming="resuming"
            :org="orgId"
            :can-steer="canSteer"
            :paused-step="pausedStep"
            :paused-question="pausedQuestion"
            :deadline-text="deadlineText"
            :unblocked="unblocked"
            :refusal="refusal"
            :reanalyze-credit-cost="reanalyzeCreditCost"
            :start-locked-reason="startLockedReason"
            :in-thread="!onPage"
            @cancel="cancelConfirmOpen = true"
            @follow-thread="focusThread('latest')"
            @retry="$emit('trigger-rca', $event)"
            @show-unverified="sections?.showUnverified()"
            @show-blind-spots="sections?.showPart('blind-spots')"
            @tell-agent="focusThread('composer')"
            @resume="resumeLatest"
            @open-hypothesis="sections?.showHypothesis($event)"
            @jump="jump"
          >
            <template v-if="onPage && hideThread" #running>
              <p
                v-if="threadOpen"
                data-test="rca-running-thread-hint"
                class="text-text-secondary m-0 text-sm"
              >
                {{ t("alerts.incidents.v8.analysis.runningHint") }}
              </p>
              <OButton
                v-else
                data-test="rca-running-open-thread"
                variant="ghost-primary"
                size="sm"
                icon-left="forum"
                class="self-start"
                @click="focusThread('thread')"
              >
                {{ t("alerts.incidents.v8.header.openThread") }}
              </OButton>
            </template>
          </RcaVerdictCard>

          <!-- One box on the page; it hides itself when neither part has anything to show. -->
          <div
            v-if="!fromCase || showActions"
            :class="
              onPage
                ? 'rounded-default border-border-default bg-surface-base flex flex-none flex-col border empty:hidden'
                : 'contents'
            "
          >
            <RcaProposedActions v-if="showActions" :actions="proposedActions" :boxed="onPage">
              <template v-if="onPage && $slots.runbooks" #before><slot name="runbooks" /></template>
            </RcaProposedActions>
            <IncidentAutoResolve
              v-if="!fromCase"
              :key="incidentId"
              :class="onPage && ['px-4 py-3', showActions && 'border-border-default border-t']"
              :org-id="orgId"
              :incident-id="incidentId"
              :compose="autoresolveComposing"
              @composed="autoresolveComposing = false"
            />
          </div>
          <template v-if="recordSummary">
            <RcaRecordSections
              ref="sections"
              :record="recordSummary"
              :org="orgId"
              :boxed="onPage"
              :live="cardState === 'investigating'"
              :with-events="cardState === 'investigating' || cardState === 'analyzed'"
              :timezone="timezone"
              :firings="firings"
              :can-steer="canSteer"
              :pending="pendingActions"
              :sending="threadView.sending"
              :can-resume="threadView.canResume"
              :resuming="resuming"
              :triggering="triggering"
              @steer-action="sendHypothesisAction"
              @resume="resumeLatest"
            />
            <p
              v-if="showFullReport"
              data-test="rca-full-report"
              class="m-0"
              :class="{ 'border-border-default border-t pt-4': !onPage }"
            >
              <OButton
                data-test="rca-open-report-tab"
                variant="ghost-primary"
                size="sm"
                icon-right="arrow-forward"
                @click="$emit('open-report')"
              >
                {{
                  onPage
                    ? t("alerts.incidents.v8.analysis.readReport")
                    : t("alerts.incidents.rcaRun.readFullReport")
                }}
              </OButton>
            </p>
          </template>
          <p
            v-else-if="runSummaryStatus === 'loading' && !showReport"
            data-test="rca-summary-loading"
            class="text-text-secondary m-0 flex items-center gap-2 text-sm"
          >
            <OSpinner variant="dots" size="xs" />
            {{ t("alerts.incidents.rcaSummary.loading") }}
          </p>

          <template v-if="showReport">
            <p
              v-if="ownReportLoading && !ownReport"
              data-test="rca-report-loading"
              class="text-text-secondary m-0 flex items-center gap-2 text-sm"
            >
              <OSpinner variant="dots" size="xs" />
              {{ t("alerts.incidents.rcaRun.loadingReport") }}
            </p>
            <RcaReportLoadError
              v-else-if="ownReportFailed && !ownReport"
              @retry="$emit('retry-report')"
            />
            <RcaReportContent
              v-else-if="ownReport"
              data-test="rca-existing-container"
              class="max-w-215"
              :html="formattedReport"
              :is-dark-mode="isDark"
            />
          </template>
          <p
            v-if="cardState === 'investigating' && !recordSummary"
            data-test="rca-report-pending"
            class="text-text-secondary text-compact m-0"
          >
            {{ t("alerts.incidents.rcaRun.reportAfterRun") }}
          </p>
          <!-- The case's report leads on an incident its escalation opened; the shared response follows it. -->
          <IncidentAutoResolve
            v-if="fromCase"
            :key="incidentId"
            :org-id="orgId"
            :incident-id="incidentId"
            :compose="autoresolveComposing"
            @composed="autoresolveComposing = false"
          />
          <slot name="after-record" />
        </template>
      </div>
    </div>

    <RcaThreadColumn
      v-if="!hideThread && !showsReport"
      ref="threadColumn"
      v-bind="threadView.column"
      :timezone="timezone"
      :variant="onPage ? 'column' : 'inline'"
      :class="onPage ? '' : 'px-4 pb-4'"
      :composer-dock="composerDock"
      @retry="$emit('retry-live')"
      @open-evidence="openEvidence"
      @reanalyze-with="openGuidance"
      @open-case="threadView.openCase"
    />
    <!-- The live run's steer composer stays in view at the bottom of the panel's scroller -->
    <div
      v-if="!onPage && !hideThread && threadLive && canSteer"
      ref="composerDock"
      data-test="rca-steer-dock"
      class="bg-surface-base sticky bottom-0 z-20 -mt-4 flex-none px-4"
    />

    <RcaCancelRunDialog
      v-model:open="cancelConfirmOpen"
      :incident-number="incidentNumber"
      :cancelling="cancelling"
      @confirm="$emit('cancel-rca')"
    />
    <RcaGuidanceDialog
      v-if="!hideThread"
      v-model:open="guidanceOpen"
      :initial-guidance="guidanceText"
      :can-build-on-previous="!!reportRun"
      :triggering="triggering || resuming"
      :latest-run-id="rca.run_id"
      :credit-cost="reanalyzeCreditCost"
      @start="$emit('trigger-rca', $event)"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, toRefs, watch } from "vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import { useViewerTimezone } from "@/composables/downtimes/useViewerTimezone";
import { useTheme } from "@/composables/useTheme";
import type { RcaSteerAction } from "@/services/incidents";
import { useI18nTyped } from "@/types/i18n";
import { copyToClipboard } from "@/utils/clipboard";
import type { RcaAskPayload } from "@/utils/incidents/rcaAskAttachment";
import { rcaIncidentNumber } from "@/utils/incidents/rcaCell";
import { rcaPendingHypothesisActions } from "@/utils/incidents/rcaSteering";
import { rcaThreadPlainText } from "@/utils/incidents/rcaThread";
import IncidentAutoResolve from "./IncidentAutoResolve.vue";
import RcaAnalysisBar from "./rca/RcaAnalysisBar.vue";
import type { RcaAnalysisProps } from "./rca/rcaAnalysisProps";
import RcaBlockedBanner from "./rca/RcaBlockedBanner.vue";
import RcaCancelRunDialog from "./rca/RcaCancelRunDialog.vue";
import RcaCaseBanners from "./rca/RcaCaseBanners.vue";
import RcaFailedNotice from "./rca/RcaFailedNotice.vue";
import RcaGuidanceDialog from "./rca/RcaGuidanceDialog.vue";
import { rcaFailedAnalyses, rcaFiringScope, type RcaJumpTarget } from "./rca/rcaLight";
import RcaProposedActions from "./rca/RcaProposedActions.vue";
import RcaRecordSections from "./rca/RcaRecordSections.vue";
import RcaReportContent from "./rca/RcaReportContent.vue";
import RcaReportLoadError from "./rca/RcaReportLoadError.vue";
import RcaReportView from "./rca/RcaReportView.vue";
import RcaThreadColumn from "./rca/RcaThreadColumn.vue";
import RcaVerdictCard from "./rca/RcaVerdictCard.vue";
import { useRcaAsk } from "./rca/useRcaAsk";
import { useRcaReportText } from "./rca/useRcaReportText";
import { useRcaRunFacts } from "./rca/useRcaRunFacts";
import { useRcaThreadView, type RcaThreadTarget } from "./rca/useRcaThreadView";

const props = withDefaults(defineProps<RcaAnalysisProps>(), {
  hideThread: false,
  threadOpen: false,
  dimensions: () => [],
  serviceMap: false,
  seenBefore: null,
  autoresolveCompose: 0,
  view: "analysis",
  firings: () => [],
  alertsNow: null,
  incidentEvents: null,
  fromCase: null,
  linkedCases: () => [],
  reportRun: null,
  viewedRun: null,
  history: () => [],
  stale: false,
  error: null,
  reportText: "",
  reportVerdict: null,
  reportLoading: false,
  reportFailed: false,
  threadRunId: null,
  threadLive: false,
  threadRunIsV1: false,
  thread: null,
  threadStatus: "idle",
  runSummary: null,
  runSummaryStatus: "idle",
  steering: null,
  steeringStatus: "idle",
  triggering: false,
  cancelling: false,
  resumeRunId: null,
  resuming: false,
  incidentTitle: "",
  refusal: null,
  analyzeCreditCost: null,
  reanalyzeCreditCost: null,
  layout: "page",
});

const emit = defineEmits<{
  "trigger-rca": [options: { buildOnPrevious: boolean; guidance?: string }];
  "cancel-rca": [];
  "view-run": [runId: string | null];
  /** "Try again" on a thread that could not be read: reconnect the live stream. */
  "retry-live": [];
  /** "Resume run" on L, E or the `resume_run` blind spot (J9). */
  "resume-rca": [runId: string];
  /** "Ask about this analysis" (J5): the hand-off payload for a new AI chat. */
  "ask-ai": [payload: RcaAskPayload];
  /** "Open the Report tab" under the record. */
  "open-report": [];
  /** The Report tab's way back to the analysis and its thread. */
  "open-analysis": [];
  /** Read the shown report again after a failed read. */
  "retry-report": [];
  /** Read the case again after its analysis failed to load. */
  "retry-case": [];
  /** With `hideThread`: bring this part of the page's own thread forward. */
  "focus-thread": [target: RcaThreadTarget];
  /** A fact of the verdict that another tab of the page shows. */
  "open-page": [target: "firings" | "service-map"];
}>();

// A request to open the AutoResolve new-run box waits here until a section opens it, so the
// section that mounts when the analysis arrives still opens it.
const autoresolveComposing = ref(false);
watch(
  () => props.autoresolveCompose,
  () => (autoresolveComposing.value = true),
);

const { t } = useI18nTyped();
const { isDark } = useTheme();
const timezone = useViewerTimezone();

const onPage = computed(() => props.layout === "page");
const showsReport = computed(() => props.view === "report");

const threadView = useRcaThreadView(props);
const { canStart, startLockedReason, recordSummary, canSteer } = toRefs(threadView);
const facts = useRcaRunFacts(props, threadView);
const {
  cardState,
  cardError,
  shownFailure,
  cardRunId,
  waitingInput,
  liveResumeStep,
  runSpan,
  subtitle,
  hasEarlierReport,
  staleSince,
  cancelledText,
  pausedStep,
  pausedQuestion,
  deadlineText,
  unblocked,
} = facts;
const {
  ownReport,
  ownReportLoading,
  ownReportFailed,
  ownVerdict,
  formattedReport,
  summaryText,
  copyPreview,
  copyReport,
  copySummary,
  downloadReport,
} = useRcaReportText(props, facts, threadView);
const { canAsk, askPayload } = useRcaAsk(props, facts, threadView);

const incidentNumber = computed(() => rcaIncidentNumber(props.incidentId));
const caseReady = computed(() => !props.fromCase || props.fromCase.state === "ready");
const firingScope = computed(() => rcaFiringScope(props.firings));
/** Every attempt failed and none succeeded; null once any analysis completed. */
const failedAnalyses = computed(() =>
  props.reportRun ? null : rcaFailedAnalyses(props.incidentEvents, props.history),
);

/** A graded run's proposed actions. */
const graded = computed(
  () => cardState.value === "analyzed" && !!recordSummary.value?.card.outcome,
);
const proposedActions = computed(() =>
  graded.value ? (ownVerdict.value?.proposedActions ?? []) : [],
);
// On the page the box also holds the runbook, so it shows once there is an answer to act on.
const showActions = computed(
  () => proposedActions.value.length > 0 || (onPage.value && props.hideThread && graded.value),
);

/** The markdown takes the place of the record: v1 runs, legacy runs, and unreadable summaries. */
const showReport = computed(() => {
  if (cardState.value !== "analyzed") return false;
  if (props.runSummary?.legacy || props.threadRunIsV1) return true;
  if (recordSummary.value) return false;
  return !["loading", "ready", "idle"].includes(props.runSummaryStatus);
});

/** A finished run with a record links to its markdown in the Report view. */
const showFullReport = computed(
  () =>
    cardState.value === "analyzed" &&
    recordSummary.value !== null &&
    (!!ownReport.value || ownReportLoading.value),
);

const sections = ref<InstanceType<typeof RcaRecordSections> | null>(null);
const openEvidence = (number: number) => sections.value?.openEvidence(number);
const jump = (target: RcaJumpTarget) => {
  if (target === "firings" || target === "service-map") emit("open-page", target);
  else sections.value?.showPart(target);
};

const threadColumn = ref<InstanceType<typeof RcaThreadColumn> | null>(null);
const composerDock = ref<HTMLElement | null>(null);
/** Brings the thread forward, here or on the page that shows it. */
const focusThread = (target: RcaThreadTarget) => {
  if (props.hideThread) return emit("focus-thread", target);
  const column = threadColumn.value;
  if (target === "latest") void column?.scrollToLatest();
  else if (target === "composer") column?.focusComposer();
  else column?.focusThread();
};

// "Open thread" in the Report view: the thread takes focus once the analysis shows.
const focusThreadOnShow = ref(false);
const openThread = () => {
  if (props.hideThread) return focusThread("thread");
  focusThreadOnShow.value = true;
  emit("open-analysis");
};
watch(
  () => props.view,
  async (view) => {
    if (view !== "analysis" || !focusThreadOnShow.value) return;
    focusThreadOnShow.value = false;
    await nextTick();
    focusThread("thread");
  },
);

const cancelConfirmOpen = ref(false);

// A sent row and a resumed run arrive on the live stream.
const sendHypothesisAction = async (request: { hypothesisId: string; action: RcaSteerAction }) => {
  // The server writes the text of an action.
  const result = await threadView.steer({
    text: "",
    kind: "hypothesis_action",
    action: request.action,
    hypothesis_id: request.hypothesisId,
  });
  if (!result.ok) toast({ variant: "error", message: result.message });
};
const pendingActions = computed(() => rcaPendingHypothesisActions(props.steering?.items ?? []));

// Re-analyze, with a message the run did not take.
const guidanceOpen = ref(false);
const guidanceText = ref("");
const openGuidance = (text: string) => {
  guidanceText.value = text;
  guidanceOpen.value = true;
};

// Copy thread: steps, questions and responder messages as plain text.
const copyThread = () => {
  const current = props.thread;
  if (!current || current.transcript !== "available") return;
  const items = (props.steering?.items ?? []).filter((item) => item.run_id === current.run_id);
  const text = rcaThreadPlainText(current, t("alerts.incidents.rcaThread.title"), items);
  void copyToClipboard(text, t, {
    successMessage: t("alerts.incidents.rcaThread.copied"),
    errorMessage: t("alerts.incidents.rcaThread.copyFailed"),
  });
};

const resumeLatest = () => {
  if (props.resumeRunId) emit("resume-rca", props.resumeRunId);
};

const ask = () => {
  const payload = askPayload();
  if (payload) emit("ask-ai", payload);
};

defineExpose({ copyReport, downloadReport, ask, canAsk, openEvidence });
</script>
