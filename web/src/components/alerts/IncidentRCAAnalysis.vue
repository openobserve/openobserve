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
    class="flex min-h-0 flex-1 flex-col gap-4 overflow-auto px-7 pt-4 pb-10"
  >
    <RcaFromCaseBanner
      v-if="fromCase && (view === 'analysis' || fromCase.state !== 'ready')"
      :org-id="orgId"
      :from-case="fromCase"
      @retry="$emit('retry-case')"
    />
    <template v-if="view === 'analysis'">
      <RcaFromCaseBanner
        v-for="linked in linkedCases"
        :key="linked.id"
        :org-id="orgId"
        :from-case="linked"
        linked
      />
    </template>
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
    v-else-if="view === 'report'"
    data-test="rca-report-container"
    class="flex min-h-0 flex-1 flex-col gap-4 overflow-auto px-7 pt-4 pb-10"
  >
    <RcaAnalysisBar
      variant="report"
      :runs="history"
      :latest-run-id="rca.run_id"
      :selected-run-id="cardRunId"
      :live="live"
      :subtitle="subtitle"
      :has-report="!!ownReport"
      :has-thread="!threadRunIsV1"
      :timezone="timezone"
      :copy-preview="copyPreview"
      @select-run="$emit('view-run', $event)"
      @copy-report="copyReport(true)"
      @download-report="downloadReport"
      @open-thread="openThread"
      @close-preview="copyPreview = null"
    />
    <p
      v-if="ownReportLoading && !ownReport"
      data-test="rca-report-tab-loading"
      role="status"
      class="text-text-secondary m-0 flex items-center gap-2 text-sm"
    >
      <OSpinner variant="dots" size="xs" />
      {{ t("alerts.incidents.rcaRun.loadingReport") }}
    </p>
    <RcaReportLoadError v-else-if="ownReportFailed && !ownReport" @retry="$emit('retry-report')" />
    <RcaReportIndex
      v-else-if="ownReport"
      data-test="rca-report-tab-content"
      :html="formattedReport"
      :is-dark-mode="isDark"
    />
    <RcaFailedNotice
      v-else-if="failedAnalyses && cardState === 'failed'"
      class="max-w-215"
      :failed="failedAnalyses"
      :timezone="timezone"
      short
      @open-analysis="$emit('open-analysis')"
    />
    <section
      v-else
      :data-test="
        cardState === 'investigating' ? 'rca-report-pending-panel' : 'rca-report-none-panel'
      "
      class="rounded-default border-border-default bg-surface-base flex max-w-215 flex-col items-start gap-2 border p-6"
    >
      <RcaPill
        v-if="cardState === 'investigating'"
        :tone="waitingInput ? 'warn' : 'neutral'"
        :icon="waitingInput ? 'block' : null"
        :spinner="!waitingInput"
      >
        {{
          waitingInput
            ? t("alerts.incidents.rcaRun.state.waitingInput")
            : t("alerts.incidents.rcaRun.state.investigating")
        }}
      </RcaPill>
      <h2 class="text-text-heading m-0 text-base font-bold">
        {{
          cardState === "investigating"
            ? t("alerts.incidents.rcaRun.reportAfterRun")
            : t("alerts.incidents.rcaRun.noReportTitle")
        }}
      </h2>
      <p class="text-text-body text-compact m-0">
        {{
          cardState === "investigating"
            ? t("alerts.incidents.rcaRun.reportAfterRunText")
            : t("alerts.incidents.rcaRun.noReportText")
        }}
      </p>
      <OButton
        data-test="rca-report-follow-thread"
        variant="outline"
        size="sm"
        icon-left="forum"
        @click="$emit('open-analysis')"
      >
        {{
          cardState === "investigating"
            ? t("alerts.incidents.rcaRun.followInThread")
            : t("alerts.incidents.rcaRun.openAnalysisTab")
        }}
      </OButton>
    </section>
  </div>

  <div
    v-else
    data-test="rca-analysis-container"
    :data-layout="layout"
    class="flex min-h-0 flex-1 flex-col overflow-auto"
    :class="
      layout === 'page'
        ? 'lg:grid lg:grid-cols-[minmax(0,1fr)_25rem] lg:overflow-hidden lg:@max-2xl/page:flex lg:@max-2xl/page:overflow-auto'
        : 'gap-4'
    "
  >
    <div
      class="flex min-w-0 flex-col gap-6"
      :class="layout === 'page' ? 'px-7 pt-4 pb-10 lg:overflow-auto' : 'px-4 pt-3'"
    >
      <RcaFromCaseBanner
        v-if="fromCase"
        :org-id="orgId"
        :from-case="fromCase"
        @retry="$emit('retry-case')"
      />
      <RcaFromCaseBanner
        v-for="linked in linkedCases"
        :key="linked.id"
        :org-id="orgId"
        :from-case="linked"
        linked
      />
      <RcaAnalysisBar
        :runs="history"
        :latest-run-id="rca.run_id"
        :selected-run-id="cardRunId"
        :live="live"
        :subtitle="subtitle"
        :has-report="!!ownReport"
        :has-thread="!!thread && thread.transcript === 'available'"
        :can-ask="canAsk"
        :cancelling="cancelling"
        :timezone="timezone"
        @select-run="$emit('view-run', $event)"
        @cancel="requestCancel"
        @copy-report="copyReport(false)"
        @download-report="downloadReport"
        @copy-thread="copyThread"
        @ask="ask"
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
        :card-state="cardState"
        :run-id="cardRunId"
        :waiting-input="waitingInput"
        :summary="recordSummary"
        :stale="stale"
        :stale-since="staleSince"
        :stage-index="rca.summary.stage_index"
        :stage="rca.summary.stage"
        :live-mode="currentRun?.mode ?? null"
        :live-resume-step="liveResumeStep"
        :failed-mode="viewedRun?.mode ?? currentRun?.mode ?? null"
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
        :in-thread="layout === 'assistant'"
        @cancel="requestCancel"
        @follow-thread="followThread"
        @retry="$emit('trigger-rca', $event)"
        @show-unverified="evidenceList?.showUnverified()"
        @show-blind-spots="showBlindSpots"
        @tell-agent="threadColumn?.focusComposer()"
        @resume="resumeLatest"
        @open-hypothesis="hypothesesSection?.showHypothesis($event)"
      />

      <RcaProposedActions v-if="proposedActions.length" :actions="proposedActions" />
      <IncidentAutoResolve
        v-if="!fromCase"
        :key="incidentId"
        :org-id="orgId"
        :incident-id="incidentId"
        :compose="autoresolveComposing"
        @composed="autoresolveComposing = false"
      />
      <template v-if="recordSummary">
        <RcaWhatHappened
          v-if="cardState === 'investigating' || cardState === 'analyzed'"
          :timeline="recordSummary.timeline"
          :evidence="recordSummary.evidence"
          :hypotheses="recordSummary.hypotheses"
          :org="orgId"
          :live="cardState === 'investigating'"
          :timezone="timezone"
          :firings="firings"
          @open-hypothesis="hypothesesSection?.showHypothesis($event)"
        />
        <RcaHypotheses
          ref="hypothesesSection"
          :hypotheses="recordSummary.hypotheses"
          :outcome="recordSummary.card.outcome"
          :evidence="recordSummary.evidence"
          :org="orgId"
          :live="cardState === 'investigating'"
          :can-steer="canSteer"
          :pending="pendingActions"
          :sending="steerSending"
          @steer-action="sendHypothesisAction"
        />
        <RcaEvidenceList
          ref="evidenceList"
          :evidence="recordSummary.evidence"
          :unverified="recordSummary.unverified"
          :hypotheses="recordSummary.hypotheses"
          :org="orgId"
          @open-hypothesis="hypothesesSection?.showHypothesis($event)"
        />
        <RcaBlindSpots
          ref="blindSpots"
          :blind-spots="recordSummary.blind_spots"
          :org="orgId"
          :live="cardState === 'investigating'"
          :can-resume="canResumeThreadRun"
          :resuming="resuming"
          :triggering="triggering"
          @resume="resumeLatest"
        />
        <p
          v-if="showFullReport"
          data-test="rca-full-report"
          class="border-border-default m-0 border-t pt-4"
        >
          <OButton
            data-test="rca-open-report-tab"
            variant="ghost-primary"
            size="sm"
            icon-right="arrow-forward"
            @click="$emit('open-report')"
          >
            {{ t("alerts.incidents.rcaRun.readFullReport") }}
          </OButton>
        </p>
      </template>
      <p
        v-else-if="summaryStatus === 'loading' && !showReport"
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
    </div>

    <RcaThreadColumn
      ref="threadColumn"
      :thread="thread"
      :status="threadStatus"
      :run-live="threadLive"
      :run-state="threadRunState"
      :can-resume="canResumeThreadRun"
      :can-reanalyze="canStart"
      :trigger-label="threadTriggerLabel"
      :context-used="threadContextUsed"
      :run-stats="threadRunStats"
      :no-transcript="threadRunIsV1"
      :evidence-numbers="evidenceNumbers"
      :timezone="timezone"
      :steering="steering"
      :steering-status="steeringStatus"
      :can-steer="canSteer"
      :sending="steerSending"
      :send="sendMessage"
      :variant="layout === 'page' ? 'column' : 'inline'"
      :class="layout === 'page' ? '' : 'px-4 pb-4'"
      :start-locked-reason="startLockedReason"
      :reanalyzing="triggering || resuming"
      :composer-dock="composerDock"
      :from-case="!!fromCase"
      @retry="retryThread"
      @open-evidence="evidenceList?.openEntry($event)"
      @reanalyze-with="openGuidance"
      @open-case="openFromCase"
    />
    <!-- The live run's steer composer stays in view at the bottom of the panel's scroller -->
    <div
      v-if="layout !== 'page' && threadLive && canSteer"
      ref="composerDock"
      data-test="rca-steer-dock"
      class="bg-surface-base sticky bottom-0 z-1 -mt-4 flex-none px-4"
    />

    <RcaCancelRunDialog
      v-model:open="cancelConfirmOpen"
      :incident-number="incidentNumber"
      :cancelling="cancelling"
      @confirm="$emit('cancel-rca')"
    />
    <RcaGuidanceDialog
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
import { computed, nextTick, onUnmounted, ref, toRef, watch } from "vue";
import { useRouter } from "vue-router";
import { useStore } from "vuex";
import OButton from "@/lib/core/Button/OButton.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import type {
  RcaContextUsed,
  RcaRunError,
  RcaRunItem,
  RcaRunState,
  RcaRunStats,
  RcaRunSummary,
  RcaSteerAction,
  RcaSteering,
  RcaSummary,
  RcaThread,
} from "@/services/incidents";
import type { RcaReadStatus, RcaRefusal } from "@/composables/useIncidentRca";
import { useLicenseLock } from "@/composables/useFeatureLock";
import { useRcaSteering } from "@/composables/useRcaSteering";
import { useViewerTimezone } from "@/composables/downtimes/useViewerTimezone";
import { serverNowMs } from "@/composables/useAnnouncementBanners";
import { formatTimestampInTimezone } from "@/utils/date";
import { copyToClipboard } from "@/utils/clipboard";
import { getIntlLocale } from "@/locales";
import {
  formatRcaLocalClock,
  humanizeElapsed,
  isLiveRca,
  rcaIncidentNumber,
  userLocalPart,
} from "@/utils/incidents/rcaCell";
import {
  rcaRenumberCitations,
  rcaReportExecutiveFirst,
  renderRcaReport,
} from "@/utils/incidents/rcaReportMarkdown";
import { RCA_OUTCOME_PILL } from "@/utils/incidents/rcaSummary";
import {
  finishedStepCount,
  formatRcaClock,
  formatRcaDuration,
  formatRcaElapsed,
  rcaThreadPlainText,
  rcaTriggerLabel,
  type RcaCardState,
} from "@/utils/incidents/rcaThread";
import {
  rcaEvidenceClaim,
  rcaEvidenceNumbers,
  rcaHypothesisStatusWord,
  type RcaVerdictView,
} from "@/utils/incidents/rcaSummary";
import {
  rcaNeedSubject,
  rcaPendingHypothesisActions,
  rcaUnblockingAnswer,
  type RcaUnblockedLine,
} from "@/utils/incidents/rcaSteering";
import RcaAnalysisBar from "./rca/RcaAnalysisBar.vue";
import RcaBlockedBanner from "./rca/RcaBlockedBanner.vue";
import RcaBlindSpots from "./rca/RcaBlindSpots.vue";
import RcaEvidenceList from "./rca/RcaEvidenceList.vue";
import RcaHypotheses from "./rca/RcaHypotheses.vue";
import RcaProposedActions from "./rca/RcaProposedActions.vue";
import IncidentAutoResolve from "./IncidentAutoResolve.vue";
import RcaThreadColumn from "./rca/RcaThreadColumn.vue";
import RcaCancelRunDialog from "./rca/RcaCancelRunDialog.vue";
import RcaGuidanceDialog from "./rca/RcaGuidanceDialog.vue";
import RcaVerdictCard from "./rca/RcaVerdictCard.vue";
import RcaWhatHappened from "./rca/RcaWhatHappened.vue";
import RcaReportContent from "./rca/RcaReportContent.vue";
import RcaReportIndex from "./rca/RcaReportIndex.vue";
import RcaReportLoadError from "./rca/RcaReportLoadError.vue";
import RcaFailedNotice from "./rca/RcaFailedNotice.vue";
import RcaFromCaseBanner from "./rca/RcaFromCaseBanner.vue";
import type { IncidentUnfoldInput } from "@/utils/incidents/incidentUnfold";
import {
  rcaFailedAnalyses,
  rcaFiringScope,
  rcaOpenFindings,
  type RcaAlertsNow,
  type RcaFromCase,
  type RcaIncidentEvent,
} from "./rca/rcaLight";
import RcaPill from "./rca/RcaPill.vue";
import { useTheme } from "@/composables/useTheme";
import { buildRcaAskAttachment, type RcaAskPayload } from "@/utils/incidents/rcaAskAttachment";
import { buildFeatureGateContext, checkFeatureAccess } from "@/utils/enterpriseFeatures";

const props = withDefaults(
  defineProps<{
    orgId: string;
    incidentId: string;
    /** Run summary of the latest run with the detail fields, or null when none ran. */
    rca: RcaSummary | null;
    /** Newest completed run; its report shows for that run only, never under a later run. */
    reportRun?: RcaRunItem | null;
    /** A completed run picked from the history, or null to follow the latest run. */
    viewedRun?: RcaRunItem | null;
    /** Runs of this incident, newest first. */
    history?: RcaRunItem[];
    /** Server flag: the live run has had no update past the stale threshold. */
    stale?: boolean;
    /** The latest run's failure, or null when it did not fail. */
    error?: RcaRunError | null;
    /** Markdown of the shown report. */
    reportText?: string;
    /** Impacted services, proposed actions and paging advice of the shown report's stored verdict. */
    reportVerdict?: RcaVerdictView | null;
    reportLoading?: boolean;
    /** The shown report could not be read; Retry reads it again. */
    reportFailed?: boolean;
    /** The run whose thread shows: the picked run, else the latest. */
    threadRunId?: string | null;
    /** The thread's run is the latest and live. */
    threadLive?: boolean;
    /** The thread's run is a pre-upgrade report with no thread, record or steering. */
    threadRunIsV1?: boolean;
    /** The thread, summary and steering of the thread's run, from the live stream. */
    thread?: RcaThread | null;
    threadStatus?: RcaReadStatus;
    runSummary?: RcaRunSummary | null;
    runSummaryStatus?: RcaReadStatus;
    steering?: RcaSteering | null;
    steeringStatus?: RcaReadStatus;
    triggering?: boolean;
    cancelling?: boolean;
    resumeRunId?: string | null;
    resuming?: boolean;
    /** The incident's title, for the Ask attachment header. */
    incidentTitle?: string;
    /** A refused trigger or resume (AI credits, paid usage declined); no run records it. */
    refusal?: RcaRefusal | null;
    /** AI credits an analysis and a re-analysis use; unset outside cloud, where no cost shows. */
    analyzeCreditCost?: number | null;
    reanalyzeCreditCost?: number | null;
    /** `page` is the incident's Analysis tab; `assistant` is one column inside the assistant. */
    layout?: "page" | "assistant";
    /** `report`: the Report tab, which shows the shown run's report alone. */
    view?: "analysis" | "report";
    /** This incident's own firings (its trigger rows). */
    firings?: IncidentUnfoldInput["triggers"];
    /** The live state of the incident's alerts; null while unknown. */
    alertsNow?: RcaAlertsNow | null;
    /** The incident's events, for analyses that failed before any run was stored. */
    incidentEvents?: RcaIncidentEvent[] | null;
    /** Set when a case's escalation opened this incident: the analysis shown is the case's. */
    fromCase?: RcaFromCase | null;
    /** Cases linked into this existing incident; it keeps its own analysis. */
    linkedCases?: RcaFromCase[];
    /** The page's count of requests to open the AutoResolve new-run box. */
    autoresolveCompose?: number;
  }>(),
  {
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
  },
);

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
const store = useStore();
const router = useRouter();
const timezone = useViewerTimezone();

const firingScope = computed(() => rcaFiringScope(props.firings));
/** Every attempt failed and none succeeded; null once any analysis completed. */
const failedAnalyses = computed(() =>
  props.reportRun ? null : rcaFailedAnalyses(props.incidentEvents, props.history),
);

/** AI chat is on for this user: the edition offers it and the server enabled it. */
const aiEnabled = computed(
  () =>
    checkFeatureAccess("aiAssistant", buildFeatureGateContext(store.state.zoConfig)).allowed &&
    Boolean(store.state.zoConfig?.ai_enabled),
);

const aiLock = useLicenseLock("ai_assistant");

/** A new run can start; the server's flag already includes the AI Assistant license. */
const canStart = computed(() => store.state.zoConfig?.incidents_rca_enabled === true);

/** Why no new run can start, unset when one can. */
const startLockedReason = computed<I18nText | undefined>(() => {
  if (canStart.value) return undefined;
  return aiLock.locked.value
    ? aiLock.lockedReason.value
    : t("alerts.incidents.aiAnalysis.rcaDisabled");
});

const live = computed(() => isLiveRca(props.rca));
const incidentNumber = computed(() => rcaIncidentNumber(props.incidentId));
// The record whose analysis is shown: the case, for an incident its escalation opened.
const analysisId = computed(() => props.fromCase?.id || props.incidentId);
const openFromCase = () => {
  if (!props.fromCase?.id) return;
  void router.push({
    name: "securityCases",
    query: { org_identifier: props.orgId, case: props.fromCase.id, tab: "analysis" },
  });
};
const caseReady = computed(() => !props.fromCase || props.fromCase.state === "ready");
const currentRun = computed(() => props.rca?.current_run ?? null);
/** Step a resumed live run restarted from. */
const liveResumeStep = computed(() =>
  currentRun.value?.trigger === "resume"
    ? (currentRun.value.context_used?.resumed_from?.from_step.title ?? null)
    : null,
);

const findRun = (runId: string | null | undefined) =>
  runId ? (props.history.find((run) => run.run_id === runId) ?? null) : null;

const threadRunIsV1 = toRef(props, "threadRunIsV1");

// The run-scoped routes answer 404 for a v1 run, so a v1 run takes no steering.
const recordRunId = computed(() => (threadRunIsV1.value ? null : props.threadRunId));

const thread = toRef(props, "thread");
const threadStatus = toRef(props, "threadStatus");
const summary = toRef(props, "runSummary");
const summaryStatus = toRef(props, "runSummaryStatus");
const retryThread = () => emit("retry-live");

/** The summary of a run with a record (live or stored); null for legacy runs and errors. */
const recordSummary = computed(() => {
  const current = summary.value;
  return current && !current.legacy && current.run_id === props.threadRunId ? current : null;
});

/** Evidence id → number for the thread's chips; null shows raw ids. */
const evidenceNumbers = computed(() => rcaEvidenceNumbers(recordSummary.value));

/** The markdown takes the place of the record: v1 runs, legacy runs, and unreadable summaries. */
const showReport = computed(() => {
  if (cardState.value !== "analyzed") return false;
  if (summary.value?.legacy || threadRunIsV1.value) return true;
  if (recordSummary.value) return false;
  return (
    summaryStatus.value !== "loading" &&
    summaryStatus.value !== "ready" &&
    summaryStatus.value !== "idle"
  );
});

/** A finished run with a record links to its markdown on the Report tab. */
const showFullReport = computed(
  () =>
    cardState.value === "analyzed" &&
    recordSummary.value !== null &&
    (!!ownReport.value || ownReportLoading.value),
);

const hypothesesSection = ref<InstanceType<typeof RcaHypotheses> | null>(null);
const evidenceList = ref<InstanceType<typeof RcaEvidenceList> | null>(null);
const blindSpots = ref<InstanceType<typeof RcaBlindSpots> | null>(null);
const showBlindSpots = () =>
  (blindSpots.value?.$el as HTMLElement | undefined)?.scrollIntoView({
    block: "start",
    behavior: "smooth",
  });

// The server clock the header and graph read, ticked every second while live for the elapsed time.
const now = ref(serverNowMs());
let tickTimer: number | null = null;
watch(
  live,
  (isLive) => {
    if (tickTimer !== null) clearInterval(tickTimer);
    now.value = serverNowMs();
    tickTimer = window.setInterval(() => (now.value = serverNowMs()), isLive ? 1_000 : 30_000);
  },
  { immediate: true },
);
onUnmounted(() => {
  if (tickTimer !== null) clearInterval(tickTimer);
});

/** The card shows a run picked from the history in its own state, else the latest run. */
const cardState = computed<RcaCardState>(() => {
  // A picked run is never the latest, so it is never live.
  switch (props.viewedRun?.state ?? props.rca?.state) {
    case "running":
    case "waiting_input":
      return "investigating";
    case "failed":
      return "failed";
    case "cancelled":
      return "cancelled";
    default:
      return "analyzed";
  }
});

/** The failure of the shown run: a picked failed run carries only its reason. */
const cardError = computed<RcaRunError | null>(() => {
  const viewed = props.viewedRun;
  if (!viewed) return props.error;
  if (viewed.state !== "failed") return null;
  return { code: "", reason: viewed.error_reason ?? "", details: null, trigger_type: null };
});

// Only the latest run carries a failure class; an older picked run gets the generic reason.
const shownFailure = computed(() =>
  props.viewedRun && props.viewedRun.run_id !== props.rca?.run_id
    ? null
    : (props.rca?.summary.failure ?? null),
);
const cardRunId = computed(() => props.viewedRun?.run_id ?? props.rca?.run_id ?? "");

/** The loaded report belongs to the shown run; an earlier run's report never shows for it. */
const ownsReport = computed(() => (props.viewedRun ?? props.reportRun)?.run_id === cardRunId.value);
const ownReport = computed(() => (ownsReport.value ? props.reportText : ""));
const ownReportLoading = computed(() => ownsReport.value && props.reportLoading);
const ownReportFailed = computed(() => ownsReport.value && props.reportFailed);
/** The shown completed run's impacted services and proposed actions (inert text). */
const ownVerdict = computed(() =>
  ownsReport.value && cardState.value === "analyzed" ? props.reportVerdict : null,
);
/** A graded run's proposed actions. */
const proposedActions = computed(() =>
  recordSummary.value?.card.outcome ? (ownVerdict.value?.proposedActions ?? []) : [],
);

/** The latest run is paused for an answer; a picked run never is. */
const waitingInput = computed(() => !props.viewedRun && props.rca?.state === "waiting_input");

/** Trigger + age of the shown run: "Auto on incident open · started 1m47s ago". */
const subtitle = computed<I18nText | string>(() => {
  const rca = props.rca;
  if (!rca) return "";
  const item = props.viewedRun ?? findRun(rca.run_id);
  const trigger = item
    ? rcaTriggerLabel(item.trigger, item.started_by)
    : currentRun.value
      ? rcaTriggerLabel(currentRun.value.trigger, currentRun.value.started_by)
      : null;
  const sinceMs = (us: number) => Math.max(0, now.value - us / 1000);
  const shown = props.viewedRun ?? item;
  let age: I18nText;
  if (cardState.value === "analyzed") {
    const endedAt = shown?.ended_at ?? rca.updated_at;
    age = t("alerts.incidents.rcaRun.analyzedAgo", { time: humanizeElapsed(sinceMs(endedAt)) });
  } else if (live.value && !props.viewedRun) {
    age = t("alerts.incidents.rcaRun.startedAgo", {
      time: formatRcaElapsed(sinceMs(rca.started_at)),
    });
  } else if (cardState.value === "cancelled") {
    age = t("alerts.incidents.rcaRun.stoppedAfter", { duration: runDuration.value });
  } else {
    const endedAt = props.viewedRun
      ? (props.viewedRun.ended_at ?? props.viewedRun.started_at)
      : (currentRun.value?.ended_at ?? rca.updated_at);
    age = t("alerts.incidents.rcaRun.failedAgo", { time: humanizeElapsed(sinceMs(endedAt)) });
  }
  return trigger ? raw(`${trigger} · ${age}`) : age;
});

/** Run time of the shown run, from its stats (latest run only) or its timestamps. */
const runDuration = computed(() => {
  const viewed = props.viewedRun;
  if (viewed) {
    return formatRcaDuration(((viewed.ended_at ?? viewed.started_at) - viewed.started_at) / 1000);
  }
  const rca = props.rca;
  if (!rca) return "";
  const endedAt = currentRun.value?.ended_at ?? rca.updated_at;
  const ms = currentRun.value?.stats?.duration_ms ?? (endedAt - rca.started_at) / 1000;
  return formatRcaDuration(ms);
});

// A re-run follows a completed run: the banners offer its modes. A picked
// run is not a re-run in progress, so it never offers them.
const hasEarlierReport = computed(() => {
  if (cardState.value === "analyzed" || props.viewedRun) return false;
  const shown = props.reportRun;
  return !!shown && shown.run_id !== props.rca?.run_id;
});

const staleSince = computed(() => (props.rca ? formatRcaClock(props.rca.updated_at) : ""));

// "Cancelled by <user> at HH:MM:SS UTC after <duration>. <n> of <m> checks finished; …"
const cancelledText = computed<I18nText | null>(() => {
  const rca = props.rca;
  if (!rca || cardState.value !== "cancelled") return null;
  const viewed = props.viewedRun;
  const runId = viewed?.run_id ?? rca.run_id;
  const endedAt = viewed
    ? (viewed.ended_at ?? viewed.started_at)
    : (currentRun.value?.ended_at ?? rca.updated_at);
  const time = formatTimestampInTimezone(endedAt, "HH:mm:ss", "UTC");
  const current = thread.value?.run_id === runId ? thread.value : null;
  // The summary can count a step the last thread read did not see yet; it describes the latest run.
  const total = Math.max(current?.steps.length ?? 0, viewed ? 0 : rca.summary.steps);
  // Without a thread: the latest run's stored Resume count, else all but the step open at the cancel.
  const done = current
    ? finishedStepCount(current)
    : viewed
      ? 0
      : (rca.summary.reusable_steps ?? Math.max(total - 1, 0));
  const user = viewed
    ? viewed.cancelled_by
    : (currentRun.value?.cancelled_by ?? rca.summary.cancelled_by);
  const values = { time, duration: runDuration.value, done, total };
  return user
    ? t("alerts.incidents.rcaRun.cancelledByChecks", { ...values, user: userLocalPart(user) })
    : t("alerts.incidents.rcaRun.cancelledAtChecks", values);
});

/** Evidence numbers of the shown run's record, for its report's citations. */
const reportEvidenceNumbers = computed(() =>
  recordSummary.value?.run_id === cardRunId.value ? evidenceNumbers.value : null,
);

/** The report as shown and copied: Executive Summary first, citations as the page numbers them. */
const readableReport = computed(() =>
  ownReport.value
    ? rcaRenumberCitations(
        rcaReportExecutiveFirst(ownReport.value),
        reportEvidenceNumbers.value,
        () => t("alerts.incidents.rcaLight.notVerifiedCite"),
      )
    : "",
);

const formattedReport = computed(() =>
  readableReport.value ? renderRcaReport(readableReport.value) : "",
);

// The thread column describes the thread's run, which is not always the latest.
const threadRunState = computed<RcaRunState | null>(() => {
  if (!props.threadRunId) return null;
  if (props.threadRunId === props.rca?.run_id) return props.rca.state;
  return findRun(props.threadRunId)?.state ?? null;
});

/** The thread shows the latest run and Resume can continue it. */
const canResumeThreadRun = computed(
  () =>
    canStart.value &&
    !!props.resumeRunId &&
    !props.viewedRun &&
    props.threadRunId === props.rca?.run_id,
);

const threadTriggerLabel = computed<I18nText | null>(() => {
  const item = findRun(props.threadRunId);
  if (item) return rcaTriggerLabel(item.trigger, item.started_by);
  const run = currentRun.value;
  return run && run.run_id === props.threadRunId
    ? rcaTriggerLabel(run.trigger, run.started_by)
    : null;
});

const threadContextUsed = computed<RcaContextUsed | null>(() => {
  const run = currentRun.value;
  return run && run.run_id === props.threadRunId ? (run.context_used ?? null) : null;
});

// The run's own stats keep the stats line when the thread has none (legacy, 410, 503).
const threadRunStats = computed<RcaRunStats | null>(() => {
  const run = currentRun.value;
  return run && run.run_id === props.threadRunId ? (run.stats ?? null) : null;
});

const threadColumn = ref<InstanceType<typeof RcaThreadColumn> | null>(null);
const composerDock = ref<HTMLElement | null>(null);
const followThread = () => void threadColumn.value?.scrollToLatest();

const cancelConfirmOpen = ref(false);
const requestCancel = () => {
  cancelConfirmOpen.value = true;
};

// "Open thread" on the Report tab: the thread takes focus once the analysis shows.
const focusThreadOnShow = ref(false);
const openThread = () => {
  focusThreadOnShow.value = true;
  emit("open-analysis");
};
watch(
  () => props.view,
  async (view) => {
    if (view !== "analysis" || !focusThreadOnShow.value) return;
    focusThreadOnShow.value = false;
    await nextTick();
    threadColumn.value?.focusThread();
  },
);

// Steering: the rows, the open question and `can_steer` of the thread's run.
// A sent row and a resumed run arrive on the live stream.
const steering = toRef(props, "steering");
const { sending: steerSending, send: steer } = useRcaSteering(
  toRef(props, "orgId"),
  analysisId,
  recordRunId,
);

/** The latest run is shown and live, and the server lets this user steer it. */
const canSteer = computed(
  () =>
    !props.viewedRun &&
    live.value &&
    props.threadRunId === props.rca?.run_id &&
    steering.value?.can_steer === true,
);

const sendMessage = (text: string) => steer({ text, kind: "message" });

const sendHypothesisAction = async (request: { hypothesisId: string; action: RcaSteerAction }) => {
  // The server writes the text of an action.
  const result = await steer({
    text: "",
    kind: "hypothesis_action",
    action: request.action,
    hypothesis_id: request.hypothesisId,
  });
  if (!result.ok) toast({ variant: "error", message: result.message });
};

const pendingActions = computed(() => rcaPendingHypothesisActions(steering.value?.items ?? []));

/** The thread of the latest run, when that is the thread shown. */
const latestThread = computed(() =>
  thread.value && thread.value.run_id === props.rca?.run_id ? thread.value : null,
);

/** The step the paused run stopped after. */
const pausedStep = computed(() =>
  waitingInput.value ? (latestThread.value?.steps.at(-1)?.title ?? null) : null,
);

const pausedQuestion = computed(() => {
  if (!waitingInput.value) return null;
  return (
    steering.value?.open_question?.question ??
    latestThread.value?.questions?.at(-1)?.question ??
    null
  );
});

/** The answer deadline in the viewer's local time, with its zone. */
const deadlineText = computed(() => {
  if (!waitingInput.value) return null;
  const deadline = steering.value?.open_question?.deadline_at ?? props.rca?.summary.deadline_at;
  return deadline ? formatRcaLocalClock(deadline, timezone.value) : null;
});

/** "Unblocked by <author> at <time> <zone>" from the newest read answer, in local time. */
const unblocked = computed<RcaUnblockedLine | null>(() => {
  if (cardState.value !== "analyzed") return null;
  const answer = rcaUnblockingAnswer(steering.value?.items ?? []);
  if (!answer?.read_at) return null;
  const author = (props.viewedRun ? null : props.rca?.summary.unblocked_by) ?? answer.author_email;
  const question = thread.value?.questions?.find((q) => q.question_id === answer.question_id);
  return {
    author: userLocalPart(author),
    time: formatRcaLocalClock(answer.read_at, timezone.value),
    need: rcaNeedSubject(question?.need),
  };
});

// Re-analyze, from the bar or with a message the run did not take.
const guidanceOpen = ref(false);
const guidanceText = ref("");
const openGuidance = (text: string) => {
  guidanceText.value = text;
  guidanceOpen.value = true;
};

// One pattern on both tabs: the shared clipboard helper, which confirms on the control or by toast.
const copyText = (text: string, success: I18nText, failure: I18nText) =>
  copyToClipboard(text, t, { successMessage: success, errorMessage: failure });

// The agent writes its report in UTC, so the copy states its own times in UTC too, once.
const COPY_ZONE = "UTC";
const runLabelOf = (runId: string): string => {
  const index = props.history.findIndex((run) => run.run_id === runId);
  const run = props.history[index];
  if (!run) return "";
  const time = formatTimestampInTimezone(run.started_at, "MMM D, HH:mm", COPY_ZONE);
  return t("alerts.incidents.rcaLight.runAt", { number: props.history.length - index, time });
};

const incidentLink = (): string => {
  try {
    const href = router.resolve({
      name: "incidentDetail",
      params: { id: props.incidentId },
      query: { org_identifier: props.orgId },
    }).href;
    return new URL(href, window.location.origin).toString();
  } catch {
    return window.location.href;
  }
};

/** What Copy report and Download save: the verdict lines first, then the readable report. */
const reportMarkdown = computed(() => {
  if (!readableReport.value) return "";
  const lines = [
    `# ${t("alerts.incidents.rcaLight.copyHeading", { title: props.incidentTitle || props.incidentId })}`,
    t("alerts.incidents.rcaLight.copyLink", { url: incidentLink() }),
  ];
  const card = recordSummary.value?.run_id === cardRunId.value ? recordSummary.value.card : null;
  const verdict: string[] = [runLabelOf(cardRunId.value)];
  if (card?.outcome) verdict.push(t(RCA_OUTCOME_PILL[card.outcome].key));
  if (card?.band && card.confidence) {
    verdict.push(
      t("alerts.incidents.rcaLight.copyConfidence", {
        band: t(`alerts.incidents.aiAnalysis.band.${card.band}`),
        reason: card.confidence.evidence_reason,
      }),
    );
  }
  lines.push(verdict.filter(Boolean).join(" · "));
  const advice = ownVerdict.value?.pageRecommendation;
  if (advice) {
    lines.push(
      t("alerts.incidents.rcaLight.copySuggests", {
        action: t(`alerts.incidents.rcaLight.pageAction.${advice.action}`),
      }),
    );
  }
  const record = recordSummary.value?.run_id === cardRunId.value ? recordSummary.value : null;
  const open = record ? rcaOpenFindings(record.hypotheses)[0] : undefined;
  if (open) {
    lines.push(
      t("alerts.incidents.rcaLight.copyOpenFinding", {
        status: rcaHypothesisStatusWord(open.status),
        statement: open.statement,
      }),
    );
  }
  const spots = record?.blind_spots ?? [];
  if (spots.length > 0 && card) {
    lines.push(
      t("alerts.incidents.rcaLight.copyBlindSpots", {
        list: new Intl.ListFormat(getIntlLocale()).format(spots.map((spot) => spot.title)),
      }),
    );
  }
  lines.push(t("alerts.incidents.rcaLight.copyTimes", { zone: COPY_ZONE }));
  const body = readableReport.value.replace(/^#\s[^\n]*\n+/, "");
  const evidence = record?.evidence ?? [];
  const list = evidence.length
    ? `\n\n## ${t("alerts.incidents.rcaLight.copyEvidence")}\n\n${evidence
        .map((entry) => `${entry.number}. ${rcaEvidenceClaim(entry)}`)
        .join("\n")}`
    : "";
  return `${lines.join("\n")}\n\n${body.replace(/\n+$/, "")}${list}`;
});

const copyPreview = ref<string | null>(null);
let copyGeneration = 0;
watch(
  [cardRunId, () => props.incidentId],
  () => {
    copyGeneration++;
    copyPreview.value = null;
  },
  { flush: "sync" },
);

const copyReport = async (preview: boolean) => {
  const text = reportMarkdown.value;
  const generation = copyGeneration;
  if (!text) return;
  const copied = await copyText(
    text,
    t("alerts.incidents.rcaCopied"),
    t("alerts.incidents.rcaCopyFailed"),
  );
  if (copied && preview && generation === copyGeneration) copyPreview.value = text;
};

const downloadReport = () => {
  if (!reportMarkdown.value) return;
  const blob = new Blob([reportMarkdown.value], { type: "text/markdown;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  // The run is in the name, as the selector numbers it, so downloads of different runs do not collide.
  const index = props.history.findIndex((run) => run.run_id === cardRunId.value);
  const run = index < 0 ? cardRunId.value : `run-${props.history.length - index}`;
  link.download = `incident-${props.incidentId}-rca-${run}.md`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
};

// Copy thread: steps, questions and responder messages as plain text.
const copyThread = () => {
  const current = thread.value;
  if (!current || current.transcript !== "available") return;
  const items = (steering.value?.items ?? []).filter((item) => item.run_id === current.run_id);
  void copyText(
    rcaThreadPlainText(current, t("alerts.incidents.rcaThread.title"), items),
    t("alerts.incidents.rcaThread.copied"),
    t("alerts.incidents.rcaThread.copyFailed"),
  );
};

const resumeLatest = () => {
  if (props.resumeRunId) emit("resume-rca", props.resumeRunId);
};

// J5: Ask is about the run whose record shows, else the run whose report shows.
const displayedRunId = computed(() => props.viewedRun?.run_id ?? props.reportRun?.run_id ?? null);
const askRun = computed<RcaRunItem | null>(() => {
  if (recordSummary.value) return findRun(recordSummary.value.run_id);
  return props.reportText ? findRun(displayedRunId.value) : null;
});

const canAsk = computed(() => aiEnabled.value && askRun.value !== null);

const ask = () => {
  const run = askRun.value;
  if (!run) return;
  const index = props.history.findIndex((item) => item.run_id === run.run_id);
  const runLabel = t("alerts.incidents.rcaRun.runAt", {
    number: props.history.length - index,
    time: formatTimestampInTimezone(run.started_at, "MMM D, HH:mm", "UTC"),
  });
  const query = buildRcaAskAttachment({
    incidentId: analysisId.value,
    incidentTitle: (props.fromCase ? props.fromCase.title : props.incidentTitle) || null,
    runLabel,
    run,
    summary: recordSummary.value?.run_id === run.run_id ? recordSummary.value : null,
    // The loaded report belongs to the displayed run only.
    report: displayedRunId.value === run.run_id ? props.reportText : "",
  });
  emit("ask-ai", {
    query,
    chipName: t("alerts.incidents.rcaAsk.chip", { run: runLabel }),
    newChat: true,
    autoSend: false,
    // A finished run takes no messages; the server gives Investigator this incident's analysis.
    agent: "sre",
    context: { currentPage: "incidents", org_id: props.orgId, incident_id: analysisId.value },
  });
};

defineExpose({ copyReport, downloadReport, ask, canAsk });
</script>
