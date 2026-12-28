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

<!-- A case's analysis: progress while it runs, an inline failure with Retry, the verdict card, the report and earlier runs. -->
<template>
  <div class="flex flex-col gap-3" data-test="security-case-analysis">
    <div class="flex items-center gap-2">
      <span class="text-text-secondary text-xs">{{ t("siem.cases.analysisHint") }}</span>
      <div class="flex-1" />
      <OButton
        v-if="canRun && !live && !offReason"
        variant="outline"
        size="sm"
        icon-left="psychology"
        :loading="triggering"
        data-test="security-cases-drawer-run-analysis"
        @click="emit('run')"
      >
        {{ report ? t("siem.cases.rerunAnalysis") : t("siem.cases.runAnalysis") }}
      </OButton>
    </div>

    <p
      v-if="offReason"
      class="text-text-secondary m-0 flex items-start gap-2 text-sm"
      data-test="security-case-analysis-off"
    >
      <OIcon name="info-outline" size="sm" class="mt-0.5 shrink-0" />
      {{ t("siem.cases.analysis.off", { reason: raw(offReason) }) }}
    </p>

    <div
      v-if="live && rca"
      class="rounded-surface border-border-default bg-surface-base flex items-start gap-3 border px-3 py-2.5"
      role="status"
      data-test="security-case-analysis-running"
    >
      <OSpinner size="xs" class="mt-1 shrink-0" />
      <div class="flex min-w-0 flex-1 flex-col gap-0.5">
        <p class="text-text-heading m-0 text-sm font-semibold">
          {{ t("siem.cases.analysis.running", { elapsed: elapsedText }) }}
        </p>
        <p class="text-text-secondary m-0 text-xs">{{ t("siem.cases.analysis.runningNote") }}</p>
        <ol
          v-if="steps.length"
          class="m-0 mt-1.5 flex list-none flex-col gap-1 p-0"
          data-test="security-case-analysis-steps"
        >
          <li
            v-for="step in steps"
            :key="step.index"
            class="text-text-body flex items-center gap-2 text-xs"
            :data-test-value="step.ended_at === null ? 'running' : 'done'"
          >
            <OSpinner v-if="step.ended_at === null" size="xs" class="shrink-0" />
            <OIcon v-else name="check" size="sm" class="text-text-secondary shrink-0" />
            <span class="min-w-0 flex-1 truncate">{{ step.title }}</span>
            <span class="text-text-secondary shrink-0 tabular-nums">{{ stepTime(step) }}</span>
          </li>
        </ol>
        <p
          v-else-if="rca.summary.stage"
          class="text-text-body m-0 text-xs"
          data-test="security-case-analysis-stage"
        >
          {{ stageText }}
        </p>
      </div>
      <OButton
        v-if="canRun"
        variant="outline"
        size="sm"
        icon-left="stop-circle"
        :loading="cancelling"
        data-test="security-case-analysis-stop"
        @click="emit('cancel')"
      >
        {{ t("siem.cases.analysis.stop") }}
      </OButton>
    </div>

    <OBanner
      v-else-if="failed"
      variant="error-soft"
      icon="error-outline"
      inline-actions
      data-test="security-case-analysis-failed"
    >
      <span class="font-semibold">{{ t("siem.cases.analysis.failed") }}</span>
      {{ rca?.summary.detail ?? "" }}
      <template v-if="canRun" #actions>
        <OButton
          variant="outline"
          size="sm"
          icon-left="refresh"
          :loading="triggering"
          data-test="security-case-analysis-retry"
          @click="emit('run')"
          >{{ t("common.retry") }}</OButton
        >
      </template>
    </OBanner>

    <template v-if="report">
      <section
        class="rounded-surface border-border-default bg-surface-base flex flex-col gap-2 border px-4 py-3"
        data-test="security-cases-drawer-rca"
      >
        <RcaVerdictSummary
          v-if="record"
          :summary="record"
          :verdict-details="verdictDetails"
          :report-text="report"
          :firing-scope="firingScope"
          :timezone="timezone"
          subject="case"
          data-test="security-case-analysis-verdict"
        >
          <template #aside>
            <span class="text-text-secondary ms-auto text-xs">{{ reportWhen }}</span>
          </template>
        </RcaVerdictSummary>
        <div v-else class="flex flex-wrap items-center gap-x-3 gap-y-1">
          <RcaPill v-if="outcome" :tone="outcome.tone" :icon="outcome.icon">{{
            t(outcome.key)
          }}</RcaPill>
          <RcaConfidenceBand v-if="shown?.confidence" :band="shown.confidence" />
          <span class="text-text-secondary ms-auto text-xs">{{ reportWhen }}</span>
        </div>
      </section>
      <OCollapsible
        v-model="reportOpen"
        trigger-class="!px-0 !py-1"
        data-test="security-case-analysis-report"
      >
        <template #trigger="{ open }">
          <OIcon
            name="expand-more"
            size="sm"
            class="text-text-secondary shrink-0 transition-transform duration-200"
            :class="open ? 'rotate-0' : '-rotate-90'"
          />
          <span class="text-text-heading text-sm font-semibold">{{
            t("siem.cases.analysis.report")
          }}</span>
        </template>
        <RcaReportContent :html="reportHtml" :is-dark-mode="isDark" class="mt-1" />
      </OCollapsible>
    </template>
    <OEmptyState
      v-else-if="!live && !failed && !offReason"
      size="inline"
      icon="psychology"
      :title="t('siem.cases.noAnalysis')"
    />

    <OCollapsible
      v-if="earlier.length"
      trigger-class="!px-0 !py-1"
      data-test="security-case-analysis-earlier"
    >
      <template #trigger="{ open }">
        <OIcon
          name="expand-more"
          size="sm"
          class="text-text-secondary shrink-0 transition-transform duration-200"
          :class="open ? 'rotate-0' : '-rotate-90'"
        />
        <span class="text-text-heading text-sm font-semibold">{{
          t("siem.cases.analysis.earlier")
        }}</span>
        <span class="text-text-secondary ms-1 text-xs">{{ earlier.length }}</span>
      </template>
      <ol
        class="rounded-surface border-border-default divide-border-subtle m-0 mt-1 flex list-none flex-col divide-y border p-0"
      >
        <li v-for="run in earlier" :key="run.run_id">
          <button
            type="button"
            class="hover:bg-surface-subtle focus-visible:ring-accent flex w-full items-center gap-2 px-3 py-2 text-start focus-visible:ring-2 focus-visible:outline-none focus-visible:ring-inset"
            :class="{ 'bg-surface-subtle': run.run_id === shownRunId }"
            data-test="security-case-analysis-earlier-run"
            @click="emit('view-run', run.run_id)"
          >
            <RcaPill
              v-if="run.outcome"
              :tone="RCA_OUTCOME_PILL[run.outcome].tone"
              :icon="RCA_OUTCOME_PILL[run.outcome].icon"
              >{{ t(RCA_OUTCOME_PILL[run.outcome].key) }}</RcaPill
            >
            <span v-else class="text-text-secondary text-xs">{{
              t(`siem.cases.analysis.state.${run.state}`)
            }}</span>
            <span class="text-text-secondary ms-auto text-xs">{{ when(run.started_at) }}</span>
          </button>
        </li>
      </ol>
    </OCollapsible>
  </div>
</template>

<script setup lang="ts">
import { computed, onUnmounted, ref, shallowRef, watch } from "vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OCollapsible from "@/lib/core/Collapsible/OCollapsible.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import RcaConfidenceBand from "@/components/alerts/rca/RcaConfidenceBand.vue";
import RcaPill from "@/components/alerts/rca/RcaPill.vue";
import RcaReportContent from "@/components/alerts/rca/RcaReportContent.vue";
import RcaVerdictSummary from "@/components/alerts/rca/RcaVerdictSummary.vue";
import type { RcaFiringScope } from "@/components/alerts/rca/rcaLight";
import { useNow } from "@/composables/useNow";
import { useTheme } from "@/composables/useTheme";
import incidentsService, {
  type RcaRunSummary,
  type RcaStep,
  type RcaSummary,
} from "@/services/incidents";
import store from "@/stores";
import { raw, useI18nTyped } from "@/types/i18n";
import { formatElapsed } from "@/utils/formatters";
import { securityTime } from "@/utils/security/time";
import { renderRcaReport } from "@/utils/incidents/rcaReportMarkdown";
import { RCA_OUTCOME_PILL, type RcaVerdictView } from "@/utils/incidents/rcaSummary";
import { isLiveRca } from "@/utils/incidents/rcaCell";
import { RCA_STEPPER_STAGES, formatRcaDuration } from "@/utils/incidents/rcaThread";

const props = withDefaults(
  defineProps<{
    orgId: string;
    caseId: string;
    rca: RcaSummary | null;
    /** The shown run's report; empty until one is loaded. */
    report: string;
    /** The shown run's proposed actions and paging advice, from its stored verdict. */
    verdictDetails?: RcaVerdictView | null;
    /** The case's firings, for the verdict card's scope fact. */
    firingScope?: RcaFiringScope | null;
    /** The run whose report is shown. */
    shownRunId: string | null;
    canRun: boolean;
    triggering: boolean;
    cancelling: boolean;
    /** Why analysis is off for this org, from the server; null when it is on. */
    offReason: string | null;
  }>(),
  { verdictDetails: null, firingScope: null },
);

const emit = defineEmits<{ run: []; cancel: []; "view-run": [runId: string] }>();

const { t } = useI18nTyped();
const now = useNow();
const { isDark } = useTheme();

const live = computed(() => isLiveRca(props.rca));
const failed = computed(() => props.rca?.state === "failed");
const elapsedText = computed(() =>
  raw(props.rca ? formatElapsed(now.value - props.rca.started_at / 1000) : ""),
);
const reportHtml = computed(() => renderRcaReport(props.report));

const stageText = computed(() => {
  const summary = props.rca?.summary;
  if (!summary?.stage) return null;
  const known = RCA_STEPPER_STAGES.findIndex((s) => s.key === summary.stage);
  return t("siem.cases.analysis.stage", {
    n: summary.stage_index ?? known + 1,
    total: summary.stage_count,
    stage: known < 0 ? raw(summary.stage) : t(RCA_STEPPER_STAGES[known].labelKey),
  });
});
const stepTime = (step: RcaStep) =>
  step.ended_at === null || step.started_at === null
    ? t("siem.cases.analysis.stepRunning")
    : raw(formatRcaDuration((step.ended_at - step.started_at) / 1000));
const shown = computed(
  () => props.rca?.history?.find((r) => r.run_id === props.shownRunId) ?? props.rca?.report_run,
);
const outcome = computed(() =>
  shown.value?.outcome ? RCA_OUTCOME_PILL[shown.value.outcome] : null,
);
const when = (us: number) => raw(securityTime(us / 1000));
const reportWhen = computed(() => (shown.value ? when(shown.value.started_at) : raw("")));
const earlier = computed(() =>
  (props.rca?.history ?? []).filter((r) => r.state === "completed" || r.state === "failed"),
);
const timezone = computed(() => store.state.timezone || "UTC");

/** The live run's steps, from the analysis stream's thread snapshots. */
const steps = shallowRef<RcaStep[]>([]);
/** The shown run's stored record, which the verdict card reads; null for runs without one. */
const record = shallowRef<RcaRunSummary | null>(null);
// The verdict card answers first, so a run with a record folds its report; one without opens it.
const reportOpen = ref(true);
let stream: AbortController | null = null;
const closeStream = () => {
  stream?.abort();
  stream = null;
};
/** The live run's steps, or the shown run's record: one stream, the one the incident page reads. */
const streamRunId = computed(() => {
  if (live.value) return props.rca?.run_id ?? null;
  return shown.value?.has_record ? shown.value.run_id : null;
});
// The phase is in the key: a run that ends keeps its id, and only a fresh stream sends its record.
watch(
  () =>
    streamRunId.value
      ? `${props.orgId}/${props.caseId}/${streamRunId.value}/${live.value ? "live" : "ended"}`
      : null,
  (key) => {
    closeStream();
    steps.value = [];
    record.value = null;
    reportOpen.value = !shown.value?.has_record || live.value;
    const runId = streamRunId.value;
    if (!key || !runId) return;
    const ctl = new AbortController();
    stream = ctl;
    // A refused or dropped stream leaves the stage line or opens the report; the parent polls the run.
    incidentsService
      .openRcaLiveStream(props.orgId, props.caseId, runId, {
        signal: ctl.signal,
        onEvent: (e) => {
          if (e.event === "thread" && e.data.run_id === runId) steps.value = e.data.steps;
          if (e.event === "summary" && e.data.run_id === runId && !e.data.legacy && !live.value) {
            record.value = e.data;
          }
        },
      })
      .then(() => {
        if (stream === ctl && !record.value) reportOpen.value = true;
      })
      .catch(() => {
        if (stream === ctl) reportOpen.value = true;
      });
  },
  { immediate: true },
);
onUnmounted(closeStream);
</script>
