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
  <div class="flex flex-col gap-4 py-3 md:gap-5" data-test="oncall-overview">
    <p
      v-if="aiState === 'running'"
      class="text-text-secondary flex items-center gap-2 text-sm"
      data-test="oncall-overview-ai-running"
    >
      <OSpinner variant="dots" size="xs" />
      {{ t("oncall.overviewAiRunning", { ago: runningFor }) }}
    </p>

    <section
      v-else-if="aiState === 'done' && verdictSummary"
      class="bg-surface-tint-accent rounded-default flex items-start gap-2.5 px-3 py-3"
      data-test="oncall-overview-verdict"
    >
      <div class="flex min-w-0 flex-1 flex-col gap-2">
        <p
          class="text-text-heading text-sm font-semibold"
          data-test="oncall-overview-verdict-headline"
        >
          {{ raw(verdictSummary.headline) }}
        </p>
        <div class="flex flex-wrap items-center gap-1.5">
          <OTag
            v-for="chip in verdictChips"
            :key="chip.key"
            :variant="chip.variant"
            size="sm"
            :label="chip.label"
            :data-test="`oncall-overview-verdict-chip-${chip.key}`"
          />
          <OButton
            v-if="hasReport"
            class="ms-auto"
            variant="link"
            icon-right="arrow-forward"
            data-test="oncall-overview-full-report"
            @click="emit('open-tab', 'report')"
          >
            {{ t("oncall.overviewFullReport") }}
          </OButton>
        </div>
        <p
          v-if="verdictSummary.nextStep"
          class="text-text-body text-sm"
          data-test="oncall-overview-next-step"
        >
          <span class="text-text-secondary"
            >{{ t("oncall.overviewNextStep") }}{{ raw(" · ") }}</span
          >
          {{ raw(verdictSummary.nextStep) }}
        </p>
        <p
          v-if="promotion"
          class="text-status-error-text text-sm"
          data-test="oncall-overview-promotion"
        >
          {{ raw(promotion.body) }}
        </p>
      </div>
    </section>

    <p
      v-else-if="aiState === 'off' && !aiPending"
      class="text-text-secondary text-sm"
      data-test="oncall-overview-ai-off"
    >
      {{ t("oncall.overviewAiOff") }}
    </p>

    <p v-if="noise" class="text-text-body text-sm" data-test="oncall-overview-noise">
      <OIcon
        name="replay"
        size="sm"
        class="text-status-warning-text me-1.5 inline-block align-[-0.1875rem]"
      />
      {{ t("oncall.overviewNoise", { count: noise.count }) }}
      <OButton
        v-if="alertEditHref && shownAlert"
        as="a"
        variant="link"
        icon-right="open-in-new"
        class="ms-1.5"
        :href="alertEditHref"
        target="_blank"
        rel="noopener"
        data-test="oncall-overview-tune-alert"
      >
        {{ t("oncall.overviewTuneAlert") }}
      </OButton>
    </p>

    <section
      v-if="isAlertPage || response.incident_id"
      class="flex flex-col gap-3"
      :data-test="isAlertPage ? 'oncall-overview-what-fired' : 'oncall-overview-incident'"
    >
      <OText variant="card-title" as="h3">{{ t("oncall.whatFired") }}</OText>

      <OButton
        v-if="!isAlertPage"
        as="a"
        variant="link"
        icon-right="open-in-new"
        class="max-w-full self-start"
        :href="incidentHref"
        target="_blank"
        rel="noopener"
        data-test="oncall-overview-incident-link"
      >
        <OTruncatedText class="min-w-0 underline">{{
          raw(incidentTitle || response.incident_id)
        }}</OTruncatedText>
      </OButton>

      <p
        v-if="alertMissing"
        class="text-text-secondary text-sm"
        data-test="oncall-overview-alert-gone"
      >
        {{ t("oncall.overviewAlertGone") }}
      </p>

      <p
        v-else-if="isAlertPage && alertFailed"
        class="text-text-secondary text-sm"
        data-test="oncall-overview-alert-failed"
      >
        {{ t("alerts.loadFailed") }}
      </p>

      <div v-else-if="alertLoading" class="flex flex-col gap-2">
        <OSkeleton class="h-4 w-2/3" />
        <OSkeleton class="h-44 w-full" />
      </div>

      <template v-else-if="shownAlert">
        <p class="text-text-body text-sm wrap-anywhere" data-test="oncall-overview-rule">
          {{ ruleLine }}
        </p>

        <div v-if="descriptionParts.lead" class="flex flex-col items-start gap-0.5 max-md:order-3">
          <p
            ref="descriptionRef"
            class="text-text-secondary text-sm wrap-anywhere whitespace-pre-line"
            :class="descriptionOpen ? '' : 'line-clamp-2 md:line-clamp-3'"
            data-test="oncall-overview-description"
          >
            <OnCallLinkedText :tokens="descriptionOpen ? leadTokens : leadRunOnTokens" />
          </p>
          <OButton
            v-if="descriptionClamped || descriptionOpen"
            variant="link"
            data-test="oncall-overview-description-toggle"
            @click="descriptionOpen = !descriptionOpen"
          >
            {{ descriptionOpen ? t("oncall.overviewLess") : t("oncall.overviewMore") }}
          </OButton>
        </div>

        <div
          v-if="queryText && language"
          class="flex flex-col gap-1 max-md:order-2"
          data-test="oncall-overview-chart"
        >
          <p
            v-if="emptyLine"
            class="text-text-secondary text-sm"
            data-test="oncall-overview-chart-empty"
          >
            {{ emptyLine }}
          </p>
          <!-- Kept mounted while empty, so the line does not unmount the chart that would answer again on a refresh. -->
          <div v-show="!emptyLine" class="relative h-40 md:h-60">
            <!-- Covers a transparent chart: a hidden one would lay out at zero size. -->
            <OSkeleton
              v-if="!chartReady"
              class="absolute inset-0 z-1 h-full"
              data-test="oncall-overview-chart-loading"
            />
            <PreviewAlert
              :key="`${response.id}-${language}`"
              ref="previewRef"
              class="h-full w-full border-0!"
              :class="{ 'pointer-events-none opacity-0': !chartReady }"
              :query="chartQuery"
              :form-data="previewFormData"
              :is-aggregation-enabled="false"
              :selected-tab="language"
              :is-using-backend-sql="false"
              :is-editor-open="false"
              :window-start-micros="windowStartMicros"
              :window-end-micros="windowEndMicros"
              :event-at-micros="response.opened_at"
              :sql-chart-type="countStyle ? 'bar' : ''"
              :series-labels="seriesLabels"
              force-load
              @data-state="onChartData"
              @data-progress="chartReady = true"
              @query-error="onChartError"
            />
          </div>
          <p
            v-if="seriesNote && !emptyLine"
            class="text-text-secondary ps-4 text-xs"
            data-test="oncall-overview-series-note"
          >
            {{ seriesNote }}
          </p>
        </div>

        <!-- On a phone the way out and the chart come before the prose, so both fit the first screen. -->
        <div
          class="flex flex-wrap items-center gap-2 max-md:order-1"
          data-test="oncall-overview-actions"
        >
          <OButton
            v-if="exploreHref"
            as="a"
            variant="primary"
            size="sm"
            icon-right="open-in-new"
            :href="exploreHref"
            target="_blank"
            rel="noopener"
            data-test="oncall-overview-explore"
          >
            {{
              language === "promql" ? t("oncall.overviewOpenMetrics") : t("oncall.overviewOpenLogs")
            }}
          </OButton>
          <OButton
            v-if="runbookUrl"
            as="a"
            variant="outline"
            size="sm"
            icon-left="menu-book"
            icon-right="open-in-new"
            :href="runbookUrl"
            target="_blank"
            rel="noopener noreferrer"
            data-test="oncall-overview-runbook"
          >
            {{ t("oncall.overviewRunbook") }}
          </OButton>
          <OButton
            v-if="runbookUrl"
            variant="ghost"
            size="icon-xs"
            icon-left="content-copy"
            :aria-label="t('oncall.overviewCopyRunbook')"
            data-test="oncall-overview-runbook-copy"
            @click="copyToClipboard(runbookUrl, t)"
          />
          <OButton
            v-else-if="alertEditHref && !descriptionParts.steps.length"
            as="a"
            variant="link"
            icon-right="open-in-new"
            class="px-1"
            :href="alertEditHref"
            target="_blank"
            rel="noopener"
            data-test="oncall-overview-add-runbook"
          >
            {{ t("oncall.overviewAddRunbook") }}
          </OButton>
          <OButton
            v-if="alertEditHref"
            as="a"
            variant="link"
            icon-right="open-in-new"
            class="ms-auto"
            :href="alertEditHref"
            target="_blank"
            rel="noopener"
            data-test="oncall-overview-edit-alert"
          >
            {{ t("oncall.overviewEditAlert") }}
          </OButton>
        </div>

        <div
          v-if="descriptionParts.steps.length"
          class="flex flex-col gap-1.5 max-md:order-3"
          data-test="oncall-overview-steps"
        >
          <OText variant="label" as="h4">{{ t("oncall.overviewRunbook") }}</OText>
          <ol class="text-text-body flex list-decimal flex-col gap-1 ps-5 text-sm">
            <li v-for="(step, i) in stepTokens" :key="i" class="wrap-anywhere">
              <OnCallLinkedText :tokens="step" />
            </li>
          </ol>
        </div>

        <OCollapsible
          v-if="queryText"
          class="max-md:order-3"
          :label="
            language === 'promql' ? t('oncall.overviewPromqlQuery') : t('oncall.overviewSqlQuery')
          "
          variant="sidebar"
          trigger-class="px-0! min-h-8!"
          data-test="oncall-overview-query"
        >
          <OCodeBlock
            class="mt-1"
            :code="queryText"
            :lang="language === 'promql' ? 'promql' : 'sql'"
            wrap
            :max-lines="14"
            data-test="oncall-overview-query-code"
          />
        </OCollapsible>
      </template>
    </section>

    <template v-if="lastCause">
      <OSeparator />
      <section class="flex flex-col gap-2" data-test="oncall-overview-last-time">
        <OText variant="card-title" as="h3">{{ t("oncall.overviewLastTime") }}</OText>
        <div class="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-sm">
          <span class="text-text-body">{{ t(`oncall.cause_${lastCause.cause}`) }}</span>
          <span v-if="lastCauseAgo" class="text-text-secondary">{{ raw(lastCauseAgo) }}</span>
        </div>
        <p v-if="lastCause.note" class="text-text-secondary text-sm">{{ raw(lastCause.note) }}</p>
        <div class="flex flex-wrap items-center gap-x-4 gap-y-1">
          <OButton
            variant="link"
            icon-right="open-in-new"
            data-test="oncall-overview-last-open"
            @click="emit('open-response', lastCause.last_response_id)"
          >
            {{ t("oncall.overviewOpenThatPage") }}
          </OButton>
          <OButton
            variant="link"
            icon-right="arrow-forward"
            data-test="oncall-overview-all-causes"
            @click="emit('open-tab', 'causes')"
          >
            {{ t("oncall.overviewAllCauses") }}
          </OButton>
        </div>
      </section>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useRouter } from "vue-router";
import { useStore } from "vuex";
import { formatDistanceToNowStrict } from "date-fns";

import PreviewAlert from "@/components/alerts/PreviewAlert.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import type { BadgeVariant } from "@/lib/core/Badge/OBadge.types";
import OButton from "@/lib/core/Button/OButton.vue";
import OCodeBlock from "@/lib/core/Code/OCodeBlock.vue";
import OCollapsible from "@/lib/core/Collapsible/OCollapsible.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OSeparator from "@/lib/core/Separator/OSeparator.vue";
import OText from "@/lib/core/Typography/OText.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OnCallLinkedText from "@/components/oncall/OnCallLinkedText.vue";
import { useOnCallClock } from "@/composables/useOnCallClock";
import { streamTraceRows } from "@/plugins/correlation/correlationStream";
import searchService from "@/services/search";
import type { CauseGroup, OnCallResponse, OnCallResponseEvent } from "@/ts/interfaces/oncall";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { alertConditionText } from "@/utils/alerts/alertCondition";
import { copyToClipboard } from "@/utils/clipboard";
import { formatTimestampInTimezone } from "@/utils/date";
import { formatMicrosDuration } from "@/utils/formatters";
import { formatOnCallInstant } from "@/utils/oncall";
import { buildMetricsUrl } from "@/utils/metrics/buildMetricsUrl";
import {
  aiStateOf,
  cadence,
  descriptionTokens,
  lastMatchSql,
  latestEvent,
  noiseOf,
  operatorGlyph,
  promqlWorst,
  queryLanguageOf,
  queryTextOf,
  ruleSummary,
  splitDescription,
  summariseVerdict,
  timeSeriesSql,
  type OverviewAlert,
} from "@/utils/oncallOverview";
import { b64EncodeUnicode } from "@/utils/zincutils";

const props = defineProps<{
  orgId: string;
  response: OnCallResponse;
  events: OnCallResponseEvent[];
  alert: OverviewAlert | null;
  alertMissing: boolean;
  /** The alert read failed for a reason other than its deletion. */
  alertFailed?: boolean;
  /** When the page was last read (ms); a re-read moves an open page's chart window up to it. */
  readAt?: number | null;
  /** An incident page's first alert, shown in place of the subject alert it does not have. */
  incidentAlert?: OverviewAlert | null;
  incidentAlertId?: string | null;
  incidentAlertLoading?: boolean;
  /** True while the reads that decide whether triage runs are still out, so "no AI" is not said early. */
  aiPending?: boolean;
  priorCauses: CauseGroup[];
  firingHistory: OnCallResponse[];
  hasReport: boolean;
  incidentTitle: string | null;
  heldUntilMicros: number | null;
  triageRuns: boolean;
}>();

const emit = defineEmits<{
  (e: "open-tab", tab: "report" | "causes"): void;
  (e: "open-response", id: string): void;
}>();

const { t } = useI18nTyped();
const router = useRouter();
const store = useStore();
const nowMicros = useOnCallClock();

const LOOKBACK_MICROS = 30 * 60 * 1_000_000;

const isAlertPage = computed(() => props.response.subject.subject_type === "alert");
const shownAlert = computed(() =>
  isAlertPage.value ? props.alert : (props.incidentAlert ?? null),
);
const alertId = computed(() =>
  isAlertPage.value ? props.response.subject.source_id : (props.incidentAlertId ?? ""),
);
const alertLoading = computed(() =>
  isAlertPage.value ? !props.alert && !props.alertFailed : !!props.incidentAlertLoading,
);

const verdict = computed(() => latestEvent(props.events, "ai_verdict"));
const promotion = computed(() => latestEvent(props.events, "severity_promoted"));

const aiState = computed(() =>
  aiStateOf({
    events: props.events,
    response: props.response,
    heldUntilMicros: props.heldUntilMicros,
    triageRuns: props.triageRuns,
    nowMicros: nowMicros.value,
  }),
);

const runningFor = computed(() =>
  raw(formatMicrosDuration(Math.max(0, nowMicros.value - props.response.opened_at))),
);

const verdictSummary = computed(() =>
  verdict.value ? summariseVerdict(verdict.value.body) : null,
);

const verdictChips = computed(() => {
  const s = verdictSummary.value;
  if (!s) return [];
  const chips: { key: string; label: I18nText; variant: BadgeVariant }[] = [];
  if (s.falsePage) {
    chips.push({
      key: "false-page",
      label: t("oncall.overviewFalsePage"),
      variant: "warning-soft",
    });
  }
  if (s.confidence) {
    chips.push({
      key: "confidence",
      label: t("oncall.overviewConfidence", { level: raw(s.confidence) }),
      variant: "default-soft",
    });
  }
  if (s.evidence) {
    chips.push({
      key: "evidence",
      label: t("oncall.overviewEvidence", { source: raw(s.evidence) }),
      variant: "default-soft",
    });
  }
  return chips.slice(0, 3);
});

const noise = computed(() => noiseOf(props.firingHistory, props.priorCauses, nowMicros.value));

const language = computed(() => queryLanguageOf(shownAlert.value));
const queryText = computed(() => queryTextOf(shownAlert.value));
// A daily rule needs a few of its own windows around the page to show the crossing.
const marginMicros = computed(() =>
  Math.max(
    LOOKBACK_MICROS,
    (shownAlert.value?.trigger_condition?.period ?? 0) * 3 * 60 * 1_000_000,
  ),
);
const windowStartMicros = computed(() => props.response.opened_at - marginMicros.value);
// Moves only when the page is re-read, so the worst-series set and the counts beside it describe the same moment.
const mountedAtMicros = Date.now() * 1000;
const readAtMicros = computed(() => (props.readAt ? props.readAt * 1000 : mountedAtMicros));
// A closed page is read around its own firing, not from then until today.
const windowEndMicros = computed(() =>
  props.response.closed_at
    ? Math.min(readAtMicros.value, props.response.closed_at + marginMicros.value)
    : readAtMicros.value,
);
const pinnedAtSeconds = computed(() => Math.floor(windowEndMicros.value / 1_000_000));
const timestampColumn = computed<string>(
  () => store.state.zoConfig?.timestamp_column || "_timestamp",
);

const promqlCondition = computed(() => {
  const qc = shownAlert.value?.query_condition;
  const value = Number(qc?.promql_condition?.value);
  if (language.value !== "promql" || qc?.promql_rule_mode || !Number.isFinite(value)) return null;
  return { op: qc?.promql_condition?.operator || ">=", value };
});

const worst = computed(() => {
  const cond = promqlCondition.value;
  if (!cond) return null;
  const minutes = (windowEndMicros.value - windowStartMicros.value) / 60_000_000;
  return promqlWorst(queryText.value, cond.op, cond.value, minutes, pinnedAtSeconds.value);
});

// Set when the rewritten chart query fails; the chart then runs the alert's own query instead, once.
const rewriteFailed = ref(false);
watch(queryText, () => (rewriteFailed.value = false));
const sqlChart = computed(() =>
  language.value === "sql" && !rewriteFailed.value
    ? timeSeriesSql(
        queryText.value,
        shownAlert.value?.trigger_condition?.period ?? 0,
        timestampColumn.value,
      )
    : null,
);

const chartQuery = computed(() => {
  if (language.value === "sql") return sqlChart.value?.sql ?? queryText.value;
  return (!rewriteFailed.value && worst.value?.chart) || queryText.value;
});

const seriesCounts = ref<{ total: number; crossed: number } | null>(null);
const seriesNote = computed(() => {
  const counts = seriesCounts.value;
  const cond = promqlCondition.value;
  if (!counts || !cond || counts.total <= 1) return "";
  return t("oncall.overviewSeriesCrossed", {
    crossed: counts.crossed,
    total: counts.total,
    op: raw(operatorGlyph(cond.op)),
    value: raw(cond.value.toLocaleString()),
  });
});

async function instantCount(query: string): Promise<number> {
  const res = await searchService.metrics_query({
    org_identifier: props.orgId,
    query: encodeURIComponent(query),
    end_time: pinnedAtSeconds.value,
  });
  return Number(res.data?.data?.result?.[0]?.value?.[1] ?? 0);
}

watch(
  worst,
  async (next) => {
    seriesCounts.value = null;
    if (!next) return;
    try {
      const [total, crossed] = await Promise.all([
        instantCount(next.total),
        instantCount(next.crossed),
      ]);
      if (worst.value === next) seriesCounts.value = { total, crossed };
    } catch {
      // The note is a nicety; the chart already says the same thing.
    }
  },
  { immediate: true },
);

const countStyle = computed(() => !!sqlChart.value?.bars);

// A tooltip row with no name reads as a broken chart, so every SQL series is named after what it plots.
const seriesLabels = computed((): Record<string, string> | null => {
  if (language.value !== "sql") return null;
  const series = sqlChart.value?.series;
  if (!series) return {};
  if (series.kind === "expr") {
    return { value: t("oncall.overviewSeriesWorst", { expr: raw(series.expr) }) };
  }
  const label = {
    rows: t("oncall.overviewSeriesRows"),
    // One row per group is what the row-count threshold counts, so it reads as the rule line does.
    groups: t("oncall.overviewSeriesRows"),
    groupsMet: t("oncall.overviewSeriesGroupsMet"),
  }[series.kind];
  return { value: label };
});

const WEEK_MICROS = 7 * 24 * 60 * 60 * 1_000_000;
/// Set by the chart once it has answered: true when the window held no points at all.
const chartEmpty = ref(false);
/// False until the chart first answers, so a slow first load never reads as empty axes.
const chartReady = ref(false);
watch(
  () => `${props.response.id}-${language.value}`,
  () => (chartReady.value = false),
);
/// `undefined` until asked, `null` when nothing matched in the searched range, which always covers the window.
const lastMatchMicros = ref<number | null | undefined>(undefined);
// Asked only once the chart came back empty, so a chart with points costs no second search.
const lastMatchQuery = computed(() =>
  chartEmpty.value && language.value === "sql"
    ? lastMatchSql(queryText.value, timestampColumn.value)
    : null,
);

watch(
  lastMatchQuery,
  async (sql) => {
    lastMatchMicros.value = undefined;
    if (!sql) return;
    const end = windowEndMicros.value;
    const streamType = shownAlert.value?.stream_type;
    try {
      const rows = await streamTraceRows<{ zo_last?: number | null }>({
        org: props.orgId,
        sql,
        startTime: Math.min(windowStartMicros.value, end - WEEK_MICROS),
        endTime: end,
        size: 1,
        streamType: streamType === "metrics" || streamType === "traces" ? streamType : "logs",
      });
      if (lastMatchQuery.value !== sql) return;
      const last = Number(rows[0]?.zo_last);
      lastMatchMicros.value = Number.isFinite(last) && last > 0 ? last : null;
    } catch {
      // Without the answer the line still names the empty window, which is never wrong, only shorter.
      if (lastMatchQuery.value === sql) lastMatchMicros.value = undefined;
    }
  },
  { immediate: true },
);

const windowText = computed(() => {
  const zone = store.state.timezone;
  const start = formatOnCallInstant(windowStartMicros.value, nowMicros.value, zone);
  const sameDay =
    formatTimestampInTimezone(windowStartMicros.value, "yyyy-MM-dd", zone) ===
    formatTimestampInTimezone(windowEndMicros.value, "yyyy-MM-dd", zone);
  const end = sameDay
    ? formatTimestampInTimezone(windowEndMicros.value, "HH:mm", zone)
    : formatOnCallInstant(windowEndMicros.value, nowMicros.value, zone);
  return raw(`${start}–${end}`);
});

// An empty chart reads as broken; one quiet line names the empty window, and when the filter last matched.
const emptyLine = computed(() => {
  if (!chartEmpty.value) return "";
  const window = windowText.value;
  if (language.value === "promql") return t("oncall.overviewNoSeries", { window });
  const last = lastMatchMicros.value;
  if (!last || last >= windowStartMicros.value) return t("oncall.overviewNoRows", { window });
  return t("oncall.overviewNoRowsLastMatch", {
    window,
    when: raw(formatDistanceToNowStrict(new Date(last / 1000), { addSuffix: true })),
  });
});

const ruleLine = computed<I18nText>(() => {
  const alert = shownAlert.value;
  if (!alert) return raw("");
  const rule = ruleSummary(alert, alertConditionText(alert));
  const stream = raw(rule.stream);
  let head: I18nText;
  if (rule.kind === "promql") {
    head = t("oncall.overviewRulePromql", { op: raw(rule.op), value: raw(rule.value), stream });
  } else if (rule.kind === "groups") {
    head = rule.per
      ? t("oncall.overviewRuleGroupsPer", {
          condition: raw(rule.condition),
          per: raw(rule.per),
          stream,
        })
      : t("oncall.overviewRuleGroups", { condition: raw(rule.condition), stream });
  } else if (rule.kind === "rows") {
    head = t(
      "oncall.overviewRuleRows",
      { op: raw(rule.op), value: raw(rule.value), stream },
      Number(alert.trigger_condition?.threshold ?? 1),
    );
  } else {
    head = t("oncall.overviewRuleGeneric", { condition: raw(rule.condition), stream });
  }
  const c = cadence(alert);
  if (!c) return head;
  const tail = c.over
    ? t("oncall.overviewEveryOver", { every: raw(c.every), over: raw(c.over) })
    : t("oncall.overviewEvery", { every: raw(c.every) });
  return raw(`${head} · ${tail}`);
});

const descriptionParts = computed(() => splitDescription(shownAlert.value?.description ?? ""));
const leadTokens = computed(() => descriptionTokens(descriptionParts.value.lead));
const stepTokens = computed(() => descriptionParts.value.steps.map(descriptionTokens));
// Clamped, the paragraphs run on so the first lines carry words rather than blank ones.
const leadRunOnTokens = computed(() =>
  descriptionTokens(
    descriptionParts.value.lead
      .split(/\n\s*\n/)
      .map((p) => p.replace(/\s*\n\s*/g, " ").trim())
      .filter(Boolean)
      .map((p) => (/[.!?:]$/.test(p) ? p : `${p}.`))
      .join(" "),
  ),
);
const descriptionOpen = ref(false);
const descriptionRef = ref<HTMLElement | null>(null);
const descriptionClamped = ref(false);

function measureDescription() {
  const el = descriptionRef.value;
  descriptionClamped.value = !!el && el.scrollHeight > el.clientHeight + 1;
}
let resizeObserver: ResizeObserver | null = null;
watch(descriptionRef, (el) => {
  resizeObserver?.disconnect();
  if (!el) return;
  resizeObserver = new ResizeObserver(measureDescription);
  resizeObserver.observe(el);
});
onBeforeUnmount(() => resizeObserver?.disconnect());

// The alert's link is the live one; the page's copy is what it held when the page opened.
const runbookUrl = computed(() => {
  const url = shownAlert.value?.runbook_url || props.response.runbook_url || "";
  return /^https?:\/\//i.test(url) ? url : "";
});

// An incident's alert links only once it was read, so a deleted one never offers an editor that 404s.
const alertEditHref = computed(() =>
  alertId.value && !props.alertMissing && (isAlertPage.value || shownAlert.value)
    ? router.resolve({
        name: "alertList",
        query: {
          org_identifier: props.orgId,
          action: "update",
          alert_id: alertId.value,
          // The editor reads the alert under this folder, so a guessed one can miss it.
          folder: shownAlert.value?.folder_id || undefined,
        },
      }).href
    : "",
);

const incidentHref = computed(() =>
  props.response.incident_id
    ? router.resolve({
        name: "incidentDetail",
        params: { id: props.response.incident_id },
        query: { org_identifier: props.orgId },
      }).href
    : "",
);

const exploreHref = computed(() => {
  const alert = shownAlert.value;
  if (!alert?.stream_name || !queryText.value) return "";
  const from = windowStartMicros.value;
  const to = props.response.closed_at ?? nowMicros.value;
  if (language.value === "promql" || alert.stream_type === "metrics") {
    return buildMetricsUrl({
      orgId: props.orgId,
      queryType: language.value === "promql" ? "promql" : "sql",
      queries: [{ stream: alert.stream_name, query: queryText.value }],
      time: { from, to },
    }).toString();
  }
  return router.resolve({
    path: alert.stream_type === "traces" ? "/traces" : "/logs",
    query: {
      stream_type: alert.stream_type ?? "logs",
      stream: alert.stream_name,
      from,
      to,
      sql_mode: "true",
      query: b64EncodeUnicode(queryText.value),
      org_identifier: props.orgId,
      // Logs reads an absent quick_mode as on, which drops every field but the trace ids.
      quick_mode: "false",
    },
  }).href;
});

// A chart of the HAVING expression is measured against the HAVING threshold, not the row-count trigger.
const previewFormData = computed(() => {
  const alert = shownAlert.value;
  const trigger = { ...(alert?.trigger_condition ?? {}) };
  const line = sqlChart.value?.line;
  if (line) {
    trigger.operator = line.op;
    trigger.threshold = line.value;
  }
  return {
    stream_name: alert?.stream_name,
    stream_type: alert?.stream_type,
    query_condition: alert?.query_condition ?? {},
    trigger_condition: trigger,
  };
});

function onChartData(empty: boolean) {
  chartEmpty.value = empty;
  chartReady.value = true;
}

function onChartError() {
  const rewritten = language.value === "sql" ? sqlChart.value : worst.value;
  // With no rewrite left to drop, the renderer's own error is the answer.
  if (!rewritten || rewriteFailed.value) {
    chartReady.value = true;
    chartEmpty.value = false;
    return;
  }
  rewriteFailed.value = true;
  // The renderer only loads while visible, so the retry must not sit behind the empty line.
  chartEmpty.value = false;
}

const previewRef = ref<{ refreshData: () => void } | null>(null);

// PreviewAlert skips PromQL on mount and waits for an editor watcher this page does not have.
async function startPromqlPreview() {
  await nextTick();
  if (language.value === "promql") previewRef.value?.refreshData();
}
onMounted(startPromqlPreview);
watch(previewRef, (preview, before) => {
  if (preview && !before) void startPromqlPreview();
});
// The renderer re-runs on a new query but not on a moved window, so a re-read asks it directly, once its props hold the new end.
watch(
  windowEndMicros,
  (end, before) => {
    if (end !== before) previewRef.value?.refreshData();
  },
  { flush: "post" },
);

const lastCause = computed(() => {
  if (!props.priorCauses.length) return null;
  return props.priorCauses.reduce((a, b) =>
    (b.last_closed_at ?? 0) > (a.last_closed_at ?? 0) ? b : a,
  );
});

const lastCauseAgo = computed(() => {
  const at = lastCause.value?.last_closed_at;
  return at ? formatDistanceToNowStrict(new Date(at / 1000), { addSuffix: true }) : "";
});
</script>
