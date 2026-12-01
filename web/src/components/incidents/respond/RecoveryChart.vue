<template>
  <div class="mt-1">
    <p v-if="clipped" class="text-text-secondary text-xs">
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
import { computed, defineAsyncComponent, useTemplateRef } from "vue";
import { useElementSize } from "@vueuse/core";
import type { EChartsOption } from "echarts";
import { useTheme, useThemeRevision } from "@/composables/useTheme";
import type { IncidentEvent, IncidentRecoveryCheck } from "@/services/incidents";
import { useI18nTyped, type I18nText } from "@/types/i18n";
import { chartColor, chartGridLine, chartTextColor } from "@/utils/chartTheme";
import { niceStep } from "@/utils/slos/chartScale";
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
const trigger = computed(() => props.check.timestamps.trigger_at);
const points = computed(() =>
  (props.check.recent_samples ?? []).map(
    (sample) => [(sample.measured_at ?? sample.ts) / 1_000, sample.value] as const,
  ),
);
const preFix = computed(() =>
  (props.check.pre_fix_samples ?? []).map(({ ts, value }) => [ts / 1_000, value] as const),
);
const domain = computed(() => {
  const values = [
    ...points.value.filter(([at]) => at >= trigger.value / 1_000),
    ...preFix.value,
  ].flatMap(([, value]) => (value !== null ? [value] : []));
  const thresholds = [props.check.recover_threshold ?? 0, props.check.alert_threshold ?? 0];
  const max = Math.max(0, ...values, ...thresholds);
  const min = Math.min(0, ...values, ...thresholds);
  const padded = max + (max - min) / 10;
  if (props.check.measure?.unit === "%") {
    const bottom = Math.floor(min / 4) * 4;
    const top = Math.max(4, Math.ceil(padded / 4) * 4);
    return { min: bottom, max: top, interval: (top - bottom) / 2 };
  }
  const interval = niceStep((padded - min) / 2);
  return {
    min: Math.floor(min / interval) * interval,
    max: Math.max(interval, Math.ceil(padded / interval) * interval),
    interval,
  };
});
const clipped = computed(() =>
  [...points.value, ...preFix.value].some(
    ([, value]) => value !== null && value > domain.value.max,
  ),
);
const markers = computed(() => {
  const record = props.events.find(
    (event) => event.type === "FixApplied" && event.data?.attempt_id === props.check.attempt_id,
  );
  const appliedAt = record?.timestamp ?? trigger.value;
  const applied = {
    at: appliedAt / 1_000,
    side: "right" as const,
    label: t(
      record?.data?.kind === "failover"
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
  const clamp = ([at, value]: readonly [number, number | null]): [number, number | null] => [
    at,
    value === null ? null : Math.min(value, domain.value.max),
  ];
  const data = points.value.map(clamp);
  const before = preFix.value.map(clamp);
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
  const gap = data.slice(data.findLastIndex(([, value]) => value !== null) + 1);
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
      ...domain.value,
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
        data,
        connectNulls: false,
        showSymbol: data.filter(([, value]) => value !== null).length === 1,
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
