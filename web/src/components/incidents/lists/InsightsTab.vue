<template>
  <div
    class="px-page-edge flex min-h-0 flex-1 flex-col gap-2 overflow-auto py-2"
    data-test="incident-insights"
  >
    <div class="flex flex-wrap items-center gap-2">
      <OToggleGroup
        :model-value="range"
        :aria-label="t('alerts.incidents.insights.range')"
        @update:model-value="selectRange"
      >
        <OToggleGroupItem v-for="days in ranges" :key="days" :value="days" size="sm">
          {{ t(`alerts.incidents.insights.range${days}`) }}
        </OToggleGroupItem>
      </OToggleGroup>
      <OSelect
        :model-value="team"
        :options="teamOptions"
        :placeholder="t('alerts.incidents.insights.allTeams')"
        :aria-label="t('alerts.incidents.owner.team')"
        size="xs"
        class="w-auto! max-w-48"
        clearable
        @update:model-value="selectTeam"
      />
      <OPopover v-model:open="serviceOpen" align="start">
        <template #trigger>
          <OButton
            variant="outline"
            size="xs"
            icon-right="expand-more"
            :aria-label="t('alerts.incidents.list.service')"
          >
            <OTruncatedText class="max-w-40">
              {{ service || t("alerts.incidents.insights.allServices") }}
            </OTruncatedText>
          </OButton>
        </template>
        <form class="flex flex-wrap items-center gap-2 p-2" @submit.prevent="applyService">
          <OInput
            v-model="serviceDraft"
            size="sm"
            :aria-label="t('alerts.incidents.list.service')"
            :placeholder="t('alerts.incidents.insights.allServices')"
          />
          <OButton variant="primary" size="sm" type="submit">{{ t("common.apply") }}</OButton>
        </form>
      </OPopover>
      <div class="text-text-secondary ms-auto text-xs">
        {{ rangeLabel(zone) }}
        <OTooltip v-if="zone !== 'UTC'" :content="raw(`${rangeLabel('UTC')} UTC`)" />
      </div>
    </div>

    <div v-if="insights.isPending.value" class="grid gap-2 lg:grid-cols-2" aria-busy="true">
      <OSkeleton class="h-40" />
      <OSkeleton class="h-40" />
    </div>
    <OEmptyState
      v-else-if="insights.isError.value"
      preset="load-error"
      @action="insights.refetch()"
    />
    <OEmptyState
      v-else-if="
        !data || (!data.by_severity_week.length && !data.totals?.incidents && !data.ai_accuracy)
      "
      size="inline"
      :title="t('alerts.incidents.insights.empty')"
    />
    <template v-else>
      <div class="grid grid-cols-2 gap-2 md:grid-cols-3 xl:grid-cols-6">
        <OStatCard
          v-for="item in summary"
          :key="item.label"
          :label="item.label"
          :value="item.value"
          :sub="item.sub"
          :tone="item.tone"
        />
      </div>

      <AiAccuracyPanel v-if="data.ai_accuracy" :accuracy="data.ai_accuracy" />

      <div class="grid gap-2 lg:grid-cols-2">
        <InsightsWeeklyChart :data="data.by_severity_week" :range="params" />
        <OCard variant="outlined" class="min-w-0">
          <OCardSection role="header" dense>
            <h2 class="text-compact font-semibold">
              {{ t("alerts.incidents.insights.recurrenceByCause") }}
            </h2>
          </OCardSection>
          <OTable
            :data="causeRows"
            :columns="causeColumns"
            row-key="title"
            :scroll-label="t('alerts.incidents.insights.recurrenceByCause')"
            :empty-message="t('alerts.incidents.insights.noData')"
            :frame="false"
            :default-columns="false"
            pagination="none"
            dense
          />
        </OCard>
      </div>

      <div class="grid gap-2 md:grid-cols-3">
        <OCard variant="outlined" class="min-w-0">
          <OCardSection role="header" dense>
            <h2 class="text-compact font-semibold">
              {{ t("alerts.incidents.insights.actionItemsByTeam") }}
            </h2>
          </OCardSection>
          <OCardSection role="body" dense>
            <ul v-if="data.action_items.length" class="flex flex-col gap-2">
              <li
                v-for="row in data.action_items"
                :key="row.team_id ?? ''"
                class="grid grid-cols-2 items-center gap-x-2 text-xs"
              >
                <OTruncatedText>{{ teamName(row.team_id) }}</OTruncatedText>
                <OProgressBar
                  variant="neutral"
                  size="xs"
                  :value="row.done / Math.max(1, row.open + row.done)"
                  aria-hidden="true"
                />
                <span class="text-text-secondary col-span-2 flex flex-wrap gap-x-2 tabular-nums">
                  <span>{{
                    t("alerts.incidents.insights.actionProgress", {
                      done: count(row.done),
                      total: count(row.open + row.done),
                    })
                  }}</span>
                  <span>{{
                    t("alerts.incidents.insights.actionOpen", { count: count(row.open) }, row.open)
                  }}</span>
                  <span v-if="row.overdue" class="text-status-negative">{{
                    t(
                      "alerts.incidents.insights.overdue",
                      { count: count(row.overdue) },
                      row.overdue,
                    )
                  }}</span>
                </span>
              </li>
            </ul>
            <p v-else class="text-text-secondary text-xs">
              {{ t("alerts.incidents.insights.noData") }}
            </p>
          </OCardSection>
        </OCard>
        <OCard variant="outlined" class="min-w-0">
          <OCardSection role="header" dense>
            <h2 class="text-compact font-semibold">
              {{ t("alerts.incidents.insights.blindSpots") }}
            </h2>
          </OCardSection>
          <OCardSection role="body" dense>
            <ul v-if="blindSpots.length" class="flex flex-col gap-1 text-xs">
              <li
                v-for="spot in blindSpots"
                :key="`${spot.axis}:${spot.fix}`"
                class="flex flex-wrap items-center gap-x-2"
              >
                <span>{{ blindSpotAxis(spot.axis) }}</span>
                <span class="text-text-secondary ms-auto tabular-nums">{{
                  incidentCount(spot.incidents)
                }}</span>
                <RouterLink v-if="spot.route" v-slot="{ href }" :to="spot.route" custom>
                  <OButton as="a" :href="href" variant="ghost-primary" size="xs">{{
                    blindSpotFix(spot.fix)
                  }}</OButton>
                </RouterLink>
                <span v-else-if="spot.fix !== 'none'" class="text-text-secondary">
                  {{ blindSpotFix(spot.fix) }}
                </span>
              </li>
            </ul>
            <p v-else class="text-text-secondary text-xs">
              {{ t("alerts.incidents.insights.noData") }}
            </p>
          </OCardSection>
        </OCard>
        <OCard variant="outlined" class="min-w-0">
          <OCardSection role="header" dense>
            <h2 class="text-compact font-semibold">
              {{ t("alerts.incidents.insights.noisiestAlerts") }}
            </h2>
          </OCardSection>
          <OCardSection role="body" dense>
            <ul v-if="data.noisiest_alerts.length" class="flex flex-col gap-1 text-xs">
              <li
                v-for="alert in data.noisiest_alerts"
                :key="alert.alert_id"
                class="flex flex-wrap items-center gap-x-2"
              >
                <OTruncatedText class="min-w-0">{{ alert.name }}</OTruncatedText>
                <span class="text-text-secondary ms-auto shrink-0 tabular-nums">{{
                  incidentCount(alert.incidents)
                }}</span>
                <RouterLink v-slot="{ href }" :to="alertRoute(alert.alert_id)" custom>
                  <OButton as="a" :href="href" variant="ghost-primary" size="xs">{{
                    t("alerts.incidents.insights.tune")
                  }}</OButton>
                </RouterLink>
              </li>
            </ul>
            <p v-else class="text-text-secondary text-xs">
              {{ t("alerts.incidents.insights.noData") }}
            </p>
          </OCardSection>
        </OCard>
      </div>

      <OCard variant="outlined" class="min-w-0">
        <OCardSection role="header" dense class="flex-wrap justify-between">
          <h2 class="text-compact font-semibold">
            {{ t("alerts.incidents.insights.responseTimes") }}
          </h2>
          <span class="text-text-secondary text-xs">{{
            t("alerts.incidents.insights.responseBasis")
          }}</span>
        </OCardSection>
        <OTable
          :data="responseRows"
          :columns="responseColumns"
          row-key="severity"
          :scroll-label="t('alerts.incidents.insights.responseTimes')"
          :frame="false"
          :default-columns="false"
          pagination="none"
          dense
          wrap
          horizontal-scroll
        >
          <template #cell-severity="{ row }">
            <OTag type="incidentPriority" :value="row.severity" size="sm" />
          </template>
          <template #cell-mitigate="{ row, value }">
            <div>{{ value }}</div>
            <div v-if="row.mitigate?.not_verified" class="text-text-secondary text-xs">
              {{
                t(
                  "alerts.incidents.insights.notVerified",
                  {
                    count: count(row.mitigate.not_verified),
                    total: count(row.mitigate.n + row.mitigate.not_verified),
                  },
                  row.mitigate.not_verified,
                )
              }}
            </div>
          </template>
        </OTable>
      </OCard>

      <div
        v-if="fingerprintRows.length || data.recurrence.after_completion.length"
        class="grid gap-2 lg:grid-cols-2"
      >
        <OCard v-if="fingerprintRows.length" variant="outlined" class="min-w-0">
          <OCardSection role="header" dense>
            <h2 class="text-compact font-semibold">
              {{ t("alerts.incidents.insights.recurrenceByFingerprint") }}
            </h2>
          </OCardSection>
          <OTable
            :data="fingerprintRows"
            :columns="fingerprintColumns"
            row-key="title"
            :scroll-label="t('alerts.incidents.insights.recurrenceByFingerprint')"
            :frame="false"
            :default-columns="false"
            pagination="none"
            dense
          />
        </OCard>
        <OCard v-if="data.recurrence.after_completion.length" variant="outlined" class="min-w-0">
          <OCardSection role="header" dense>
            <h2 class="text-compact font-semibold">
              {{ t("alerts.incidents.insights.afterCompletion") }}
            </h2>
          </OCardSection>
          <OTable
            :data="data.recurrence.after_completion"
            :columns="completionColumns"
            row-key="item_id"
            :scroll-label="t('alerts.incidents.insights.afterCompletion')"
            :frame="false"
            :default-columns="false"
            pagination="none"
            dense
            wrap
          />
        </OCard>
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { useQuery } from "@tanstack/vue-query";
import { computed, ref, watch } from "vue";
import { RouterLink, useRouter } from "vue-router";
import { useStore } from "vuex";
import { useLicenseLock } from "@/composables/useFeatureLock";
import OTag from "@/lib/core/Badge/OTag.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OCard from "@/lib/core/Card/OCard.vue";
import OCardSection from "@/lib/core/Card/OCardSection.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OProgressBar from "@/lib/data/ProgressBar/OProgressBar.vue";
import OStatCard from "@/lib/data/StatStrip/OStatCard.vue";
import type { StatTone } from "@/lib/data/StatStrip/OStatStrip.types";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import OInput from "@/lib/forms/Input/OInput.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import type { SelectModelValue } from "@/lib/forms/Select/OSelect.types";
import OPopover from "@/lib/overlay/Popover/OPopover.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import type {
  IncidentInsightTime,
  IncidentInsightsResponse,
  RcaBlindSpotAxis,
  RcaBlindSpotFix,
} from "@/services/incidents";
import { incidentInsightsQuery } from "@/services/incidents.queries";
import { oncallTeamsQuery } from "@/services/oncall.queries";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { rcaBlindSpotFeature, rcaBlindSpotRoute } from "@/utils/incidents/rcaEvidenceLinks";
import { respondTime } from "@/utils/incidents/respondAdapter";
import { resolveBrowserTimezone } from "@/utils/timezone";
import { formatMicrosDuration } from "@/utils/formatters";
import AiAccuracyPanel from "./AiAccuracyPanel.vue";
import InsightsWeeklyChart from "./InsightsWeeklyChart.vue";
import {
  formatInsightTime,
  incidentInsightsRange,
  insightSeverities,
  type InsightRange,
} from "./incidentInsights";

const props = withDefaults(defineProps<{ org: string; timezone?: string }>(), { timezone: "UTC" });
const { t, locale } = useI18nTyped();
const store = useStore();
const router = useRouter();
const zone = computed(() => resolveBrowserTimezone(props.timezone) || "UTC");
const ranges = [30, 90, 365] as const;
const range = ref<InsightRange>(90);
const team = ref<string>();
const service = ref<string>();
const serviceDraft = ref("");
const serviceOpen = ref(false);
watch(serviceOpen, (open) => {
  if (open) serviceDraft.value = service.value ?? "";
});
const now = Date.now();
const params = computed(() => ({
  ...incidentInsightsRange(range.value, now),
  team: team.value,
  service: service.value,
}));
const insights = useQuery(() => ({
  ...incidentInsightsQuery(props.org, params.value),
  enabled: Boolean(props.org),
}));
const data = insights.data;
const teams = useQuery(() => ({
  ...oncallTeamsQuery(props.org),
  enabled: Boolean(props.org) && store.state.zoConfig?.oncall_enabled === true,
}));
const teamOptions = computed(() =>
  (teams.data.value ?? []).map(({ id, name }) => ({ value: id, label: raw(name) })),
);
const teamNames = computed(
  () => new Map(teamOptions.value.map(({ value, label }) => [value, label])),
);
const numberFormatter = computed(() => new Intl.NumberFormat(locale.value));
const listFormatter = computed(
  () => new Intl.ListFormat(locale.value, { style: "short", type: "unit" }),
);
const count = (value: number) => numberFormatter.value.format(value);
const incidentCount = (value: number) =>
  t("alerts.incidents.insights.incidentCount", { count: count(value) }, value);
const noValue = raw("—");

function selectRange(value: unknown) {
  const selected = ranges.find((days) => days === value);
  if (selected !== undefined) range.value = selected;
}

function selectTeam(value: SelectModelValue) {
  team.value = typeof value === "string" && value ? value : undefined;
}

function applyService() {
  service.value = serviceDraft.value.trim() || undefined;
  serviceOpen.value = false;
}

function rangeLabel(timezone: string) {
  return t("alerts.incidents.insights.rangeSummary", {
    start: respondTime(params.value.start_time, timezone, "d MMM yyyy"),
    end: respondTime(params.value.end_time, timezone, "d MMM yyyy"),
  });
}

function teamName(id: string | null) {
  return id === null
    ? t("alerts.incidents.list.unassigned")
    : (teamNames.value.get(id) ?? t("alerts.incidents.insights.unknownTeam"));
}

const totals = computed(() => {
  const weeks = data.value?.by_severity_week ?? [];
  return {
    incidents:
      data.value?.totals?.incidents ??
      weeks.reduce(
        (total, week) =>
          total + insightSeverities.reduce((sum, severity) => sum + week[severity], 0),
        0,
      ),
    impacting: weeks.reduce((total, week) => total + week.impacting, 0),
    noImpact: weeks.reduce((total, week) => total + week.no_impact, 0),
    bySeverity: new Map(
      insightSeverities.map((severity) => [
        severity,
        weeks.reduce((total, week) => total + week[severity], 0),
      ]),
    ),
  };
});
const summary = computed<{ label: I18nText; value: string; sub?: I18nText; tone?: StatTone }[]>(
  () => {
    const { incidents, impacting, noImpact } = totals.value;
    const overdue = data.value?.action_items.reduce((total, row) => total + row.overdue, 0) ?? 0;
    const reviews = data.value?.reviews_overdue ?? 0;
    const reviewTotals = data.value?.totals;
    const unknownImpact = incidents - impacting - noImpact;
    return [
      {
        label: t("alerts.incidents.title"),
        value: count(incidents),
        sub:
          unknownImpact > 0
            ? t(
                "alerts.incidents.insights.unknownImpact",
                { count: count(unknownImpact) },
                unknownImpact,
              )
            : undefined,
      },
      {
        label: t("alerts.incidents.insights.noImpact"),
        value: count(noImpact),
        sub: t("alerts.incidents.insights.impactingCount", { count: count(impacting) }, impacting),
      },
      p2SummaryCell("detect", t("alerts.incidents.insights.detectP2")),
      p2SummaryCell("mitigate", t("alerts.incidents.insights.mitigateP2")),
      {
        label: t("alerts.incidents.insights.actionItemsOverdue"),
        value: count(overdue),
        tone: overdue ? "error" : undefined,
      },
      reviewTotals
        ? {
            label: t("alerts.incidents.insights.reviewsOnTime"),
            value: t("alerts.incidents.insights.reviewsOnTimeCount", {
              count: count(reviewTotals.reviews_on_time),
              total: count(reviewTotals.reviews_required),
            }),
            sub: reviews
              ? t("alerts.incidents.insights.overdue", { count: count(reviews) }, reviews)
              : undefined,
          }
        : {
            label: t("alerts.incidents.insights.reviewsOverdue"),
            value: count(reviews),
            tone: reviews ? "error" : undefined,
          },
    ];
  },
);

function p2SummaryCell(metric: "detect" | "mitigate", label: I18nText) {
  const cell = data.value?.times.find(
    (entry) => entry.severity === "P2" && entry.metric === metric,
  );
  if (cell && cell.n >= 10 && cell.median !== undefined && cell.p90 !== undefined) {
    return {
      label,
      value: formatMicrosDuration(cell.median),
      sub: t("alerts.incidents.insights.p90", { time: formatMicrosDuration(cell.p90) }),
    };
  }
  return { label, value: formatInsightTime(cell, listFormatter.value) ?? noValue };
}

const metrics = ["detect", "ack", "mitigate", "resolve"] as const;
type Metric = (typeof metrics)[number];
type ResponseRow = {
  severity: IncidentInsightTime["severity"];
  incidents: number;
  reopened?: number;
} & Partial<Record<Metric, IncidentInsightTime>>;
const responseRows = computed<ResponseRow[]>(() =>
  insightSeverities.map((severity) => {
    const row: ResponseRow = {
      severity,
      incidents: totals.value.bySeverity.get(severity) ?? 0,
      reopened: data.value?.totals?.reopened[severity],
    };
    for (const cell of data.value?.times ?? []) {
      if (cell.severity === severity) row[cell.metric] = cell;
    }
    return row;
  }),
);
const responseColumns = computed<OTableColumnDef<ResponseRow>[]>(() => [
  { id: "severity", header: t("alerts.incidents.severity"), size: 100 },
  { id: "incidents", header: t("alerts.incidents.title"), size: 110 },
  ...metrics.map((id) => ({
    id,
    header: t(`alerts.incidents.insights.${id}`),
    accessorFn: (row: ResponseRow) => formatInsightTime(row[id], listFormatter.value) ?? noValue,
    size: 178,
  })),
  ...(data.value?.totals
    ? [
        {
          id: "reopened",
          header: t("alerts.incidents.insights.reopened"),
          accessorFn: (row: ResponseRow) =>
            row.reopened === undefined ? noValue : count(row.reopened),
          size: 100,
        },
      ]
    : []),
]);

type RecurrenceRow = { title: string; incidents: number };
const causeRows = computed<RecurrenceRow[]>(() =>
  (data.value?.recurrence.top_reviewed_causes ?? []).map((row) => ({
    title: t(`alerts.incidents.resolve.cause.${row.cause_class}`),
    incidents: row[`days_${range.value}`],
  })),
);
const fingerprintRows = computed<RecurrenceRow[]>(() =>
  (data.value?.recurrence.top_fingerprints ?? []).map((row) => ({
    title: row.fingerprint,
    incidents: row[`days_${range.value}`],
  })),
);
const causeColumns = computed<OTableColumnDef<RecurrenceRow>[]>(() => [
  { id: "title", header: t("alerts.incidents.insights.causeClass") },
  { id: "incidents", header: t("alerts.incidents.title"), size: 100 },
]);
const fingerprintColumns = computed<OTableColumnDef<RecurrenceRow>[]>(() => [
  { id: "title", header: t("alerts.incidents.insights.fingerprint") },
  { id: "incidents", header: t("alerts.incidents.title"), size: 100 },
]);
const completionColumns = computed<
  OTableColumnDef<IncidentInsightsResponse["recurrence"]["after_completion"][number]>[]
>(() => [
  { id: "title", header: t("alerts.incidents.insights.preventItem") },
  { id: "before", header: t("alerts.incidents.insights.beforeCompletion"), size: 134 },
  {
    id: "after",
    header: t("alerts.incidents.insights.sinceCompletion"),
    accessorFn: ({ after }) =>
      t("alerts.incidents.insights.countSinceCompletion", { count: count(after) }, after),
    size: 134,
  },
]);

const blindFixKeys = {
  connect_toolset: "connectToolset",
  ingest_data: "ingestData",
  open_pipeline: "openPipeline",
  sampling_rules: "samplingRules",
  resume_run: "resumeRun",
  none: undefined,
} as const;
const blindSpotAxis = (axis: RcaBlindSpotAxis) =>
  t(`alerts.incidents.rcaSummary.signal.${axis === "other" ? "unclassified" : axis}`);
const blindSpotFix = (fix: RcaBlindSpotFix) => {
  const key = blindFixKeys[fix];
  return key ? t(`alerts.incidents.rcaSummary.fix.${key}`) : undefined;
};
const featureLocks = {
  ai_toolsets: useLicenseLock("ai_toolsets"),
  pipelines: useLicenseLock("pipelines"),
};
const blindSpots = computed(() =>
  (data.value?.top_blind_spots ?? []).map((spot) => {
    const feature = rcaBlindSpotFeature(spot.fix);
    if (feature && featureLocks[feature].locked.value) return { ...spot, route: null };
    const route = rcaBlindSpotRoute(spot.fix, props.org);
    const name = route && typeof route !== "string" && "name" in route ? route.name : undefined;
    return { ...spot, route: name && router.hasRoute(name) ? route : null };
  }),
);
const alertRoute = (id: string) => ({
  name: "alertDetail",
  params: { alert_id: id },
  query: { org_identifier: props.org },
});
</script>
