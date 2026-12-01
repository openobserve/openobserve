<template>
  <div v-if="[...points, ...preFix].some(([, value]) => value !== null)" class="mt-1">
    <p v-if="hasClippedPoint" class="text-text-secondary ps-10 text-xs">
      {{ t("alerts.incidents.recovery.offScale") }}
    </p>
    <div
      ref="chartArea"
      class="text-xs"
      :class="phone ? 'h-24' : 'h-32'"
      :style="{ minHeight: markerLayout.minHeight }"
    >
      <ChartRenderer :data="{ options }" :label="label" :context-menu-alert="false" />
    </div>
  </div>
</template>

<script setup lang="ts">
import { niceStep } from "@/utils/slos/chartScale";
import { computed, defineAsyncComponent, useTemplateRef } from "vue";
import { useElementSize } from "@vueuse/core";
import type { EChartsOption } from "echarts";
import { useTheme, useThemeRevision } from "@/composables/useTheme";
import type { IncidentBrief, IncidentEvent, IncidentRecoveryCheck } from "@/services/incidents";
import { useI18nTyped, type I18nText } from "@/types/i18n";
import { chartColor, chartGridLine, chartTextColor } from "@/utils/chartTheme";
import { respondTime } from "@/utils/incidents/respondAdapter";
import { incidentChartMarkers } from "./incidentChartMarkers";
import { recoveryMeasurement } from "./recoveryState";

// Samples already come from the checks read under the viewer's access guard.
const ChartRenderer = defineAsyncComponent(
  () => import("@/components/dashboards/panels/ChartRenderer.vue"),
);

const props = defineProps<{
  check: IncidentRecoveryCheck;
  events: readonly IncidentEvent[];
  fixAt?: number;
  impact?: IncidentBrief["impact"];
  impactStart?: number;
  label: I18nText;
  timezone: string;
  phone?: boolean;
  failed?: boolean;
}>();

const { t } = useI18nTyped();
const { isDark } = useTheme();
const themeRevision = useThemeRevision();
const chartArea = useTemplateRef("chartArea");
const { width: chartWidth } = useElementSize(chartArea);
const chartGrid = { top: 12, left: 42, right: 88, bottom: 22 };
const lookbackUs = 10 * 60 * 1_000_000;
const record = computed(() =>
  props.events.find(
    (event) => event.type === "FixApplied" && event.data?.attempt_id === props.check.attempt_id,
  ),
);
const fixAt = computed(
  () => record.value?.timestamp ?? props.fixAt ?? props.check.timestamps.trigger_at,
);
const preFix = computed(() =>
  (props.check.pre_fix_samples ?? []).map(({ ts, value }) => [ts / 1_000, value] as const),
);
const checkPoints = computed(() =>
  (props.check.recent_samples ?? []).flatMap((sample) => {
    const at = sample.measured_at ?? sample.ts;
    return at >= fixAt.value ? [[at / 1_000, sample.value] as const] : [];
  }),
);
const impactPoints = computed(() => {
  const impact = props.impact;
  const kind = impact?.source?.kind;
  if (!kind || kind !== props.check.source) return [];
  // SLO recovery measures success. Trace recovery counts all spans, while Impact counts requests.
  if (kind === "slo" || kind === "traces_red") return [];
  const unit = impact?.unit === "percent" ? "%" : impact?.unit;
  if (!unit || unit !== props.check.measure?.unit) return [];
  const end = fixAt.value;
  const earliest = end - lookbackUs;
  const start = Math.max(props.impactStart ?? earliest, earliest);
  return (impact?.series ?? []).flatMap(([at, value]) =>
    at >= start && at < end ? [[at / 1_000, value] as const] : [],
  );
});
const points = computed(() => [...impactPoints.value, ...checkPoints.value]);
const axisMax = computed(() => {
  const peak = Math.max(
    0,
    props.check.alert_threshold ?? 0,
    ...checkPoints.value.map(([, value]) => value ?? 0),
    ...preFix.value.map(([, value]) => value ?? 0),
  );
  const padded = peak + peak / 10;
  if (props.check.measure?.unit === "%") return Math.max(4, Math.ceil(padded / 4) * 4);
  if (peak <= 0) return 1;
  const step = niceStep(padded / 2);
  return Math.max(step, Math.ceil(padded / step) * step);
});
const clippedTimes = computed(() => {
  const max = axisMax.value;
  return new Set(impactPoints.value.filter(([, value]) => value > max).map(([at]) => at));
});
const hasClippedPoint = computed(() => clippedTimes.value.size > 0);
const markers = computed(() => {
  const appliedAt = fixAt.value;
  const applied = {
    at: appliedAt / 1_000,
    side: "right" as const,
    label: t(
      record.value?.data?.kind === "failover"
        ? "alerts.incidents.recovery.failover"
        : "alerts.incidents.recovery.recorded",
      { time: respondTime(appliedAt, props.timezone) },
    ),
  };
  const observed = props.events.find(
    (event) =>
      event.type === "RollbackObserved" && event.data?.attempt_id === props.check.attempt_id,
  );
  if (!observed) return [applied];
  const at = typeof observed.data?.at === "number" ? observed.data.at : observed.timestamp;
  return [
    applied,
    {
      at: at / 1_000,
      side: "right" as const,
      label: t("alerts.incidents.recovery.observed", { time: respondTime(at, props.timezone) }),
    },
  ];
});
const chartTime = computed(() => {
  const times = [
    ...markers.value.map(({ at }) => at),
    ...points.value.map(([at]) => at),
    ...preFix.value.map(([at]) => at),
  ];
  const start = Math.min(...times);
  return { start, end: Math.max(start + 120_000, ...times) };
});
const markerLayout = computed(() =>
  incidentChartMarkers(
    chartArea.value,
    chartWidth.value,
    chartGrid,
    chartTime.value,
    markers.value,
  ),
);

const options = computed<EChartsOption>(() => {
  void themeRevision.value;
  const text = chartTextColor();
  const error = chartColor("--color-status-negative");
  const recovery = chartColor("--color-badge-blue-soft-text") || chartColor("--color-accent");
  const neutral =
    !props.failed &&
    (props.check.state === "soaking" ||
      props.check.state === "held" ||
      props.check.timestamps.verified_at != null);
  const seriesColor = neutral ? text : error;
  const baseline = props.check.baseline;
  const singlePoint = points.value.filter(([, value]) => value !== null).length === 1;
  const data = points.value.map(([at, value]) => {
    const clipped = clippedTimes.value.has(at);
    const point: [number, number | null, number | null] = [
      at,
      clipped ? axisMax.value : value,
      value,
    ];
    return clipped ? { value: point, symbol: "triangle" } : point;
  });
  const before = preFix.value.map(([at, value]): [number, number | null] => [
    at,
    value === null ? null : Math.min(value, axisMax.value),
  ]);
  const measure = (value: number) => recoveryMeasurement(value, props.check.measure?.unit);
  const threshold = (value: number, name: string, color: string, yOffset: number) => ({
    yAxis: value,
    lineStyle: { color, type: "dashed" as const },
    label: {
      show: true,
      color,
      position: "end" as const,
      offset: [0, yOffset],
      formatter: name,
    },
  });
  const recover = props.check.recover_threshold;
  const relapse = props.check.alert_threshold;
  const gap = points.value.slice(points.value.findLastIndex(([, value]) => value !== null) + 1);
  const firstGap = gap[0]?.[0];
  const lastGap = gap.at(-1)?.[0];
  const markArea =
    firstGap !== undefined && lastGap !== undefined
      ? {
          silent: true,
          itemStyle: { color: chartColor("--color-chart-band") },
          data: [[{ xAxis: firstGap }, { xAxis: lastGap }]] as [
            [{ xAxis: number }, { xAxis: number }],
          ],
        }
      : undefined;
  const thresholds = [];
  if (recover !== undefined) {
    thresholds.push(
      threshold(
        recover,
        t("alerts.incidents.recovery.recover", { value: measure(recover) }),
        recovery,
        6,
      ),
    );
  }
  if (relapse !== undefined) {
    thresholds.push(
      threshold(
        relapse,
        t("alerts.incidents.recovery.relapse", { value: measure(relapse) }),
        error,
        -6,
      ),
    );
  }
  return {
    animation: false,
    backgroundColor: "transparent",
    textStyle: { color: text },
    grid: markerLayout.value.grid,
    xAxis: {
      type: "time",
      splitNumber: 3,
      min: chartTime.value.start,
      max: chartTime.value.end,
      axisTick: { show: false },
      axisLabel: {
        color: text,
        hideOverlap: true,
        formatter: (at: number) => respondTime(at * 1_000, props.timezone),
      },
    },
    yAxis: {
      type: "value",
      min: 0,
      max: axisMax.value,
      interval: axisMax.value / 2,
      axisLabel: { color: text, formatter: measure },
      splitLine: { lineStyle: { color: chartGridLine() } },
    },
    tooltip: {
      trigger: "axis",
      valueFormatter: (value) => (typeof value === "number" ? measure(value) : String(value)),
    },
    series: [
      {
        type: "line",
        dimensions: ["timestamp", "plotted", "actual"],
        encode: { x: "timestamp", y: "plotted", tooltip: "actual" },
        data,
        connectNulls: false,
        showSymbol: singlePoint || hasClippedPoint.value,
        symbol: singlePoint ? "emptyCircle" : "none",
        lineStyle: { color: seriesColor },
        itemStyle: { color: seriesColor },
        areaStyle: { color: seriesColor, opacity: isDark.value ? 0.16 : 0.08 },
        markArea,
        markLine: {
          silent: true,
          symbol: "none",
          label: { show: false },
          lineStyle: { type: "dashed" },
          data: [
            ...markerLayout.value.lines.map((line) => ({
              ...line,
              lineStyle: { color: recovery },
            })),
            ...(typeof baseline === "number"
              ? [{ yAxis: baseline, lineStyle: { color: text } }]
              : []),
            ...thresholds,
          ],
        },
      },
      ...(before.length
        ? [
            {
              type: "line" as const,
              name: t("alerts.incidents.recovery.beforeFix"),
              data: before,
              connectNulls: false,
              showSymbol: before.filter(([, value]) => value !== null).length === 1,
              lineStyle: { color: error, type: "dashed" as const },
              itemStyle: { color: error },
            },
          ]
        : []),
    ],
  };
});
</script>
