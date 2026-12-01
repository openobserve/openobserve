<template>
  <div data-test="incident-impact">
    <RespondCardState
      :loading="loading"
      :error="
        error ||
        (impact?.availability === 'error' && !hidden.length && (lens === 'errors' || !lensMeasured))
      "
      skeleton-class="h-35"
      @retry="emit('retry')"
    >
      <p v-if="!lensMeasured" class="text-text-secondary text-compact">
        {{
          t(
            lens === "errors"
              ? "alerts.incidents.v2.respond.impact.missing"
              : "alerts.incidents.v2.respond.impact.unmeasured",
          )
        }}
      </p>
      <template v-else>
        <div
          v-if="value !== undefined"
          class="text-compact flex flex-wrap items-baseline gap-x-2 tabular-nums"
        >
          <span class="text-text-heading font-medium">{{ headline }}</span>
          <strong class="text-text-heading text-xl font-semibold">{{ measurement(value) }}</strong>
          <span v-if="baseline !== undefined" class="text-text-secondary text-xs">
            {{ t("alerts.incidents.v2.respond.impact.normal", { value: measurement(baseline) }) }}
          </span>
          <span v-if="trend && trend !== 'steady'" class="text-text-secondary text-xs">
            · {{ t(`alerts.incidents.v2.respond.impact.trend.${trend}`) }}
          </span>
        </div>
        <template v-if="lens === 'dependency'">
          <ul class="text-compact mt-1 flex flex-col gap-1">
            <li
              v-for="edge in edges"
              :key="edge.label"
              class="grid grid-cols-[minmax(0,1fr)_5rem_3rem] items-center gap-2"
            >
              <span>{{ edge.label }}</span>
              <template v-if="edge.share !== undefined">
                <OProgressBar :value="edge.share" variant="danger" />
                <span class="text-right tabular-nums">{{ dependencyPercent(edge.share) }}</span>
              </template>
            </li>
          </ul>
          <p v-if="edges[0]?.share !== undefined" class="text-text-secondary mt-1 text-xs">
            {{ t("alerts.incidents.v2.respond.impact.edgeShare") }}
          </p>
        </template>
        <template v-else>
          <div
            v-if="series.length"
            ref="chartArea"
            class="mt-1 h-24 min-w-0 text-xs"
            :style="{ minHeight: markers.minHeight }"
          >
            <ChartRenderer :data="{ options: chart }" :label="chartLabel" />
          </div>
          <p v-if="impactDetails.length" class="text-text-secondary text-xs">
            {{ impactDetails.join(" · ") }}
          </p>
        </template>
        <div v-if="scope.length" class="mt-1 flex flex-wrap gap-1">
          <OBadge
            v-for="label in scope"
            :key="label"
            variant="default-soft"
            size="xs"
            shape="rounded"
            >{{ label }}</OBadge
          >
        </div>
        <div v-if="brief?.evidence_against_impact?.length" class="text-text-secondary mt-2 text-xs">
          <p>{{ t("alerts.incidents.v2.respond.impact.against") }}</p>
          <ul>
            <li v-for="item in brief.evidence_against_impact" :key="sourceText(item.source)">
              {{ sourceText(item.source) }} · {{ evidenceMeasurement(item.value, item.source) }} ·
              {{
                t("alerts.incidents.v2.respond.impact.normal", {
                  value: evidenceMeasurement(item.baseline, item.source),
                })
              }}
            </li>
          </ul>
        </div>
      </template>
    </RespondCardState>
    <p v-for="stream in hidden" :key="stream" class="text-text-secondary mt-1 text-xs">
      {{ t("alerts.incidents.v2.respond.hidden", { stream }) }}
    </p>
  </div>
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent, useTemplateRef } from "vue";
import { useElementSize } from "@vueuse/core";
import type { EChartsOption } from "echarts";
import type { IncidentBrief, IncidentEvent, IncidentImpactSource } from "@/services/incidents";
import { useTheme } from "@/composables/useTheme";
import OBadge from "@/lib/core/Badge/OBadge.vue";
import OProgressBar from "@/lib/data/ProgressBar/OProgressBar.vue";
import { raw, useI18nTyped } from "@/types/i18n";
import { calculateNiceTickValues, calculateWidthText } from "@/utils/dashboard/chartDimensionUtils";
import {
  impactHasPercent,
  impactMeasurement,
  respondTime,
  type StartedHereSource,
} from "@/utils/incidents/respondAdapter";
import { formatRespondMessage } from "@/utils/incidents/respondRules";
import type { RespondLayout } from "@/utils/incidents/respondRules.types";
import RespondCardState from "./RespondCardState.vue";
import { incidentChartMarkers } from "./incidentChartMarkers";

const ChartRenderer = defineAsyncComponent(
  () => import("@/components/dashboards/panels/ChartRenderer.vue"),
);

const props = defineProps<{
  brief?: IncidentBrief;
  declaredSource?: StartedHereSource;
  service?: string;
  events?: readonly IncidentEvent[];
  timezone: string;
  lens: RespondLayout["impactLens"];
  loading?: boolean;
  error?: boolean;
}>();
const emit = defineEmits<{ retry: [] }>();
const { t, n } = useI18nTyped();
const { isDark } = useTheme();
const impact = computed(() => props.brief?.impact);
const isTraffic = computed(() => props.lens === "traffic");
const traffic = computed(() => impact.value?.traffic);
const value = computed(() => (isTraffic.value ? traffic.value?.value : impact.value?.value));
const baseline = computed(() =>
  isTraffic.value ? traffic.value?.baseline : impact.value?.baseline,
);
const series = computed(
  () => (isTraffic.value ? traffic.value?.series : impact.value?.series) ?? [],
);
const trend = computed(() => (isTraffic.value ? undefined : impact.value?.trend));
const lensMeasured = computed(() => {
  if (isTraffic.value) {
    return (
      series.value.length > 0 ||
      value.value !== undefined ||
      traffic.value?.failed_per_min !== undefined ||
      traffic.value?.failed_total !== undefined
    );
  }
  if (props.lens === "dependency") return edges.value.length > 0;
  return impact.value?.availability !== "no_data" && value.value !== undefined;
});
const headline = computed(() => {
  if (isTraffic.value) {
    return props.service
      ? t("alerts.incidents.v2.respond.impact.trafficHeadline", { service: props.service })
      : t("alerts.incidents.v2.respond.impact.genericTrafficHeadline");
  }
  if (!impactHasPercent(impact.value?.source, impact.value?.unit))
    return t("alerts.incidents.v2.respond.impact.signal");
  return props.service
    ? t("alerts.incidents.v2.respond.impact.headline", { service: props.service })
    : t("alerts.incidents.v2.respond.impact.genericHeadline");
});
const hidden = computed(() => [
  ...new Set(
    (props.brief?.hidden ?? [])
      .filter((item) => item.section === "impact")
      .map((item) => item.stream),
  ),
]);
const scope = computed(() => [
  ...new Set([
    ...(impact.value?.scope?.services ?? []),
    ...(impact.value?.scope?.envs ?? []),
    ...(impact.value?.scope?.regions ?? []),
  ]),
]);

const sourceText = (source: IncidentImpactSource) => {
  switch (source.kind) {
    case "slo":
      return t("alerts.incidents.v2.respond.impact.source.slo", { name: source.name });
    case "alert":
      return t("alerts.incidents.v2.respond.impact.source.alert");
    case "traces_red":
      return t("alerts.incidents.v2.respond.impact.source.traces_red", { service: source.service });
  }
};
const source = computed(() => {
  if (isTraffic.value) {
    switch (traffic.value?.source.kind) {
      case "slo":
        return t("alerts.incidents.v2.respond.impact.trafficSlo");
      case "traces_red":
        return t("alerts.incidents.v2.respond.impact.trafficTraces");
      default:
        return undefined;
    }
  }
  if (props.brief?.declared_no_alert && props.declaredSource?.target) {
    return t("alerts.incidents.v2.respond.impact.source.declared", {
      kind: t(`alerts.incidents.v2.respond.started.kind.${props.declaredSource.kind}`),
    });
  }
  const signal = impact.value?.source;
  return signal ? sourceText(signal) : undefined;
});
const count = (value: number) => n(value, { maximumFractionDigits: 0 });
const impactDetails = computed(() => {
  const rate = traffic.value?.failed_per_min;
  const total = traffic.value?.failed_total;
  return [
    rate === undefined
      ? undefined
      : t("alerts.incidents.v2.respond.impact.failedPerMinute", { value: count(rate) }),
    total === undefined
      ? undefined
      : t(
          "alerts.incidents.v2.respond.impact.failedTotal",
          { value: count(total) },
          Math.round(total),
        ),
    source.value,
  ].filter((item) => item !== undefined);
});
const dependencyPercent = (share: number) =>
  t("alerts.incidents.v2.respond.impact.percent", { value: count(share * 100) });
const measurement = (value: number) => {
  if (isTraffic.value) {
    return t("alerts.incidents.v2.respond.impact.perMinute", { value: count(value) });
  }
  const { source, unit } = impact.value ?? {};
  if (unit === "count") return n(value, { maximumFractionDigits: 2 });
  return formatRespondMessage(t, impactMeasurement(value, source, unit), props.timezone);
};
const evidenceMeasurement = (value: number, source: IncidentImpactSource) =>
  formatRespondMessage(t, impactMeasurement(value, source), props.timezone);

const chartLabel = computed(() => {
  const first = series.value[0]?.[0];
  const last = series.value.at(-1)?.[0];
  const onset = props.brief?.onset?.at;
  if (first === undefined || last === undefined) return headline.value;
  const parts = [
    t("alerts.incidents.v2.respond.impact.chartRange", {
      headline: headline.value,
      start: respondTime(first, props.timezone),
      end: respondTime(last, props.timezone),
    }),
  ];
  if (onset !== undefined) {
    parts.push(
      t("alerts.incidents.v2.respond.impact.began", {
        time: respondTime(onset, props.timezone),
      }),
    );
  }
  if (value.value !== undefined) {
    parts.push(t("alerts.incidents.v2.respond.impact.latest", { value: measurement(value.value) }));
  }
  if (baseline.value !== undefined) {
    parts.push(
      t("alerts.incidents.v2.respond.impact.normal", { value: measurement(baseline.value) }),
    );
  }
  if (trend.value && trend.value !== "steady") {
    parts.push(t(`alerts.incidents.v2.respond.impact.trend.${trend.value}`));
  }
  return raw(parts.join(". "));
});

const chartArea = useTemplateRef("chartArea");
const { width: chartWidth } = useElementSize(chartArea);
const yAxisSplitNumber = 2;
const chartGrid = computed(() => {
  let min = Math.min(0, baseline.value ?? 0);
  let max = Math.max(0, baseline.value ?? 0);
  for (const [, value] of series.value) {
    min = Math.min(min, value);
    max = Math.max(max, value);
  }
  const ticks = calculateNiceTickValues(min, max, yAxisSplitNumber);
  const labelWidth = Math.max(...ticks.map((value) => calculateWidthText(measurement(value))));
  return { top: 20, right: 18, bottom: 20, left: Math.max(36, labelWidth + 12) };
});
const horizontalTickCount = computed(() =>
  Math.max(1, Math.floor((chartWidth.value - chartGrid.value.left - chartGrid.value.right) / 64)),
);
const chartTime = computed(() => {
  const first = (series.value[0]?.[0] ?? 0) / 1_000;
  const last = (series.value.at(-1)?.[0] ?? 0) / 1_000;
  return {
    start: first === last ? first - 30_000 : first,
    end: first === last ? last + 30_000 : last,
    first,
    last,
  };
});
const markers = computed(() => {
  const { start, end, first, last } = chartTime.value;
  const marks: { at: number; kind: "recorded" | "observed" | "began" }[] = [];
  for (const event of props.events ?? []) {
    if (event.type === "FixApplied") marks.push({ at: event.timestamp, kind: "recorded" });
    if (event.type === "RollbackObserved") {
      const at = event.data?.at;
      marks.push({ at: typeof at === "number" ? at : event.timestamp, kind: "observed" });
    }
  }
  marks.sort((left, right) => Number(left.kind === "observed") - Number(right.kind === "observed"));
  const onset = props.brief?.onset?.at;
  if (onset !== undefined) marks.push({ at: onset, kind: "began" });
  const labels = marks.flatMap(({ at, kind }) => {
    const time = at / 1_000;
    if (time < first || time > last) return [];
    return [
      {
        at: time,
        side: kind === "began" ? ("left" as const) : ("right" as const),
        label: t(`alerts.incidents.v2.respond.impact.${kind}`, {
          time: respondTime(at, props.timezone),
        }),
      },
    ];
  });
  return incidentChartMarkers(
    chartArea.value,
    chartWidth.value,
    chartGrid.value,
    { start, end },
    labels,
  );
});
const chart = computed<EChartsOption>(() => {
  const colors = getComputedStyle(document.body);
  const lineColor = colors
    .getPropertyValue(isTraffic.value ? "--color-accent" : "--color-badge-error-soft-text")
    .trim();
  const textColor = colors.getPropertyValue("--color-text-secondary").trim();
  const borderColor = colors.getPropertyValue("--color-border-subtle").trim();
  return {
    animation: false,
    backgroundColor: "transparent",
    textStyle: { color: textColor },
    grid: markers.value.grid,
    xAxis: {
      type: "time",
      min: chartTime.value.start,
      max: chartTime.value.end,
      splitNumber: Math.min(6, horizontalTickCount.value),
      axisLabel: {
        color: textColor,
        hideOverlap: true,
        formatter: (time: number) => respondTime(time * 1_000, props.timezone),
      },
      axisLine: { lineStyle: { color: borderColor } },
      axisTick: { show: false },
    },
    yAxis: {
      type: "value",
      splitNumber: yAxisSplitNumber,
      axisLabel: { color: textColor, formatter: measurement },
      splitLine: { lineStyle: { color: borderColor } },
    },
    tooltip: {
      trigger: "axis",
      valueFormatter: (value) => (typeof value === "number" ? measurement(value) : String(value)),
    },
    series: [
      {
        type: "line",
        data: series.value.map(([time, value]) => [time / 1_000, value]),
        showSymbol: series.value.length === 1,
        itemStyle: { color: lineColor },
        lineStyle: { color: lineColor },
        areaStyle: { color: lineColor, opacity: isDark.value ? 0.16 : 0.08 },
        markLine: {
          symbol: "none",
          lineStyle: { color: textColor, type: "dashed" },
          data: [
            ...(baseline.value === undefined
              ? []
              : [
                  {
                    yAxis: baseline.value,
                    label: { show: false },
                  },
                ]),
            ...markers.value.lines,
          ],
        },
      },
    ],
  };
});

const edges = computed(() => {
  const dependency = impact.value?.dependency;
  if (!dependency) return [];
  return dependency.edges.map(({ server, failed }, index) => ({
    label: t("alerts.incidents.v2.respond.impact.edge", { client: dependency.service, server }),
    share:
      index === 0 && dependency.top_share !== undefined
        ? dependency.top_share
        : dependency.failed_total > 0
          ? failed / dependency.failed_total
          : undefined,
  }));
});
</script>
