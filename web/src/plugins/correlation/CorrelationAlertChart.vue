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
    class="border-card-glass-border flex flex-col border-b border-solid"
    data-test="correlation-alert-chart"
  >
    <div class="flex flex-wrap items-center gap-2 px-3 pt-2 text-sm">
      <span class="font-medium">{{ stream.stream_name }}</span>
      <OTag
        v-for="alert in chart.alerts"
        :key="alert.id"
        type="fieldTag"
        :title="t('correlation.alertWatchesMetric')"
        data-test="correlation-alert-chart-alert"
      >
        <OIcon name="notifications-active" size="xs" class="me-1" />{{ alert.name }}
      </OTag>
      <span
        v-for="line in thresholdLabels"
        :key="line"
        class="text-text-secondary text-xs"
        data-test="correlation-alert-chart-condition"
        >{{ line }}</span
      >
    </div>
    <div class="flex min-h-6 flex-wrap items-center gap-1.5 px-3 pt-1 text-xs">
      <template v-if="chips.length">
        <span class="text-text-secondary">{{ t("correlation.alertFilteredBy") }}</span>
        <OTag
          v-for="chip in chips"
          :key="chip.field"
          type="fieldTag"
          :class="{ 'line-through opacity-60': !chip.applied }"
          :title="chip.applied ? undefined : t('correlation.alertScopeNotApplied')"
          data-test="correlation-alert-chart-chip"
          :data-applied="chip.applied"
          >{{ chipLabel(chip.field) }} {{ chip.value }}</OTag
        >
      </template>
      <OInlineNotice
        v-if="edited"
        :text="
          t('correlation.alertEdited', {
            time: formatMicros(edited.updated_at ?? 0),
          })
        "
        data-test="correlation-alert-chart-edited"
      />
      <span
        v-else-if="deleted"
        class="text-text-secondary flex items-center gap-1"
        data-test="correlation-alert-chart-deleted"
      >
        <OIcon name="info-outline" size="xs" />{{
          ownScope
            ? t("correlation.alertDeletedScoped", { scope: ownScope })
            : t("correlation.alertDeleted")
        }}
      </span>
    </div>
    <div class="relative h-72 w-full">
      <PanelSchemaRenderer
        v-if="panel"
        :key="runKey"
        class="h-full w-full"
        :panelSchema="panel"
        :selectedTimeObj="timeObj"
        :variablesData="{}"
        :forceLoad="true"
        searchType="dashboards"
        :allowAnnotationsAPI="false"
        :allowAlertCreation="false"
        @error="onError"
        @series-data-update="onSeries"
        @loading-state-change="onLoading"
      />
      <div
        v-if="failure"
        class="bg-surface-panel absolute inset-0 z-10 flex items-center justify-center"
      >
        <OEmptyState
          variant="error"
          size="inline"
          tone-icon
          :description="raw(failure)"
          data-test="correlation-alert-chart-error"
        >
          <template #title>
            <span class="text-status-error-text">{{
              t("correlation.alertQueryFailed", { stream: stream.stream_name })
            }}</span>
          </template>
          <template #actions>
            <OButton
              variant="outline"
              size="sm"
              data-test="correlation-alert-chart-retry"
              @click="retry"
              ><OIcon name="refresh" size="sm" class="me-1" />{{ t("common.retry") }}</OButton
            >
          </template>
        </OEmptyState>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useStore } from "vuex";
import { toZonedTime } from "date-fns-tz";
import OTag from "@/lib/core/Badge/OTag.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OInlineNotice from "@/lib/feedback/InlineNotice/OInlineNotice.vue";
import PanelSchemaRenderer from "@/components/dashboards/PanelSchemaRenderer.vue";
import { raw, useI18nTyped } from "@/types/i18n";
import { SELECT_ALL_VALUE } from "@/utils/dashboard/constants";
import { chartColor } from "@/utils/chartTheme";
import type { AlertRef, FieldAlias, StreamInfo } from "@/services/service_streams";
import {
  editedAfter,
  groupByLabels,
  scopedPromql,
  withSqlThresholds,
  type AlertChart,
  type AlertFiring,
  type ScopeChip,
} from "./alertSignal";

const props = defineProps<{
  stream: StreamInfo;
  chart: AlertChart;
  /** The firings of this chart's alerts. */
  firings: AlertFiring[];
  timeObj: { start_time: Date; end_time: Date };
  /** The incident's first firing, in microseconds. */
  startedAt?: number;
  /** The metric's regular average panel, charted when the alert's own query cannot be. */
  fallbackPanel?: Record<string, any> | null;
  semanticGroups?: FieldAlias[];
}>();

const emit = defineEmits<{
  /** After each run: whether the query drew no series, and its error ("" unless it failed). */
  empty: [empty: boolean, error: string];
}>();

const { t, locale } = useI18nTyped();
const store = useStore();
const runKey = ref(0);
const failure = ref("");

const ownQuery = computed(() => props.chart.queryType === "promql" && !!props.chart.query);
// A live alert whose condition the server couldn't read also has no query, but it keeps its period.
const deleted = computed(
  () => !props.chart.query && props.chart.alerts.every((a) => a.period_secs == null),
);
const edited = computed(() => editedAfter(props.chart.alerts, props.startedAt));
const scoped = computed(() =>
  ownQuery.value ? scopedPromql(props.chart.query ?? "", props.stream) : null,
);
const chips = computed<ScopeChip[]>(() => scoped.value?.chips ?? []);

const chipLabel = (field: string) =>
  props.semanticGroups?.find((g) => g.fields.includes(field))?.display ?? field;

// The fallback average runs under the stream's own filters, so the note names those.
const ownScope = computed(() =>
  new Intl.ListFormat(String(locale.value || "en"), { type: "conjunction" }).format(
    Object.entries(props.stream.filters ?? {})
      .filter(([, value]) => value && value !== SELECT_ALL_VALUE)
      .map(([field, value]) => `${chipLabel(field)} ${value}`),
  ),
);

const formatMicros = (us: number) =>
  new Date(us / 1000).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });

const alertsKey = computed(() => JSON.stringify(props.chart.alerts));
const sqlRead = ref<AlertRef[] | null>(null);
watch(
  alertsKey,
  async (key) => {
    const alerts = await withSqlThresholds(props.chart.alerts);
    if (key === alertsKey.value) sqlRead.value = alerts;
  },
  { immediate: true },
);
// The average chart waits for its SQL threshold, so its first run already carries the mark.
const chartedAlerts = computed<AlertRef[] | null>(() =>
  ownQuery.value ? props.chart.alerts : sqlRead.value,
);

const thresholds = computed(() =>
  (chartedAlerts.value ?? []).filter((a) => a.threshold !== undefined),
);

const thresholdLabels = computed(() =>
  thresholds.value.map((a) =>
    t("correlation.alertFiresAt", { condition: `${a.operator ?? ""} ${a.threshold}` }),
  ),
);

// The chart's time axis holds zoned dates in a zone, else UTC ISO text without the Z.
const axisTime = (us: number) => {
  const tz = store.state.timezone || "UTC";
  return tz !== "UTC" ? toZonedTime(us / 1000, tz) : new Date(us / 1000).toISOString().slice(0, -1);
};

const marks = computed(() => {
  const color = chartColor("--color-status-error-text");
  const named = props.chart.alerts.length > 1;
  const lines = thresholds.value.map((a) => ({
    name: a.name,
    type: "yAxis",
    value: a.threshold,
    color,
    label: `${named ? `${a.name} ` : ""}${a.operator ?? ""} ${a.threshold}`,
  }));
  const times = [...new Set(props.firings.map((f) => f.fired_at))];
  return [
    ...lines,
    ...times.map((at) => ({ type: "xAxis", value: axisTime(at), color, show_label: false })),
  ];
});

const panel = computed(() => {
  const fired = props.firings.map((f) => f.labels);
  if (!ownQuery.value) {
    if (!props.fallbackPanel || !chartedAlerts.value) return null;
    const base = props.fallbackPanel;
    return {
      ...base,
      config: { ...base.config, mark_line: marks.value },
      layout: { ...base.layout, x: 0, y: 0, w: 192 },
    };
  }
  const legend = groupByLabels(props.chart.query ?? "")
    .map((label) => `{${label}}`)
    .join(" ");
  return {
    id: `alert_${props.chart.key}`,
    type: "line",
    title: props.stream.stream_name,
    description: "",
    config: {
      show_legends: false,
      legends_position: "bottom",
      unit: "short",
      unit_custom: "",
      promql_legend: legend,
      axis_border_show: true,
      line_thickness: 1.5,
      show_symbol: false,
      connect_nulls: true,
      no_value_replacement: "",
      mark_line: marks.value,
      fired_series: fired,
      dataZoom: { yAxisIndex: "none" },
    },
    queryType: "promql",
    queries: [
      {
        query: scoped.value?.query ?? props.chart.query,
        vrlFunctionQuery: "",
        customQuery: true,
        fields: {
          stream: props.stream.stream_name,
          stream_type: "metrics",
          x: [],
          y: [],
          z: [],
          breakdown: [],
          filter: { filterType: "group", logicalOperator: "AND", conditions: [] },
        },
        config: {
          promql_legend: legend,
          layer_type: "scatter",
          weight_fixed: 1,
          limit: 0,
          min: 0,
          max: 100,
          time_shift: [],
        },
      },
    ],
    layout: { x: 0, y: 0, w: 192, h: 16, i: `alert_${props.chart.key}` },
    htmlContent: "",
    markdownContent: "",
    customChartContent: "",
  };
});

// The renderer converts a finished run's rows after its loading flag drops, so that series is the answer.
let awaitingSeries = false;
const onLoading = (loading: boolean) => {
  awaitingSeries = !loading;
};

// Mark lines ride in nameless one-point series, so only a named series with a value counts.
const onSeries = (data: any) => {
  if (!awaitingSeries) return;
  awaitingSeries = false;
  const series: any[] = Array.isArray(data?.options?.series) ? data.options.series : [];
  const drewPoints = series.some(
    (s) => !!s?.name && (s.data ?? []).some((p: any) => (Array.isArray(p) ? p[1] : p) != null),
  );
  emit("empty", !failure.value && !drewPoints, failure.value);
};

const onError = (detail: { message?: string } | null | undefined) => {
  failure.value = detail?.message ?? "";
  // Each run first clears the error; taking that as an answer would unmount a hidden chart mid-run.
  if (failure.value) emit("empty", false, failure.value);
};

const retry = () => {
  failure.value = "";
  awaitingSeries = false;
  runKey.value++;
};
</script>
