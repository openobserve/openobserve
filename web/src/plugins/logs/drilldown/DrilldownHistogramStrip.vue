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
  <div data-test="logs-drilldown-strip" class="h-25 shrink-0 pt-1">
    <OSkeleton
      v-if="loading && buckets.length === 0"
      type="rect"
      class="h-full w-full"
      data-test="logs-drilldown-strip-skeleton"
    />
    <div v-else class="h-24 w-full cursor-crosshair" data-test="logs-drilldown-strip-plot">
      <!-- ChartRenderer escape hatch: the zoom brush is snapped to whole buckets and emitted as a selection, never as a page time range -->
      <ChartRenderer
        :data="chartData"
        :label="t('drillDown.histogram')"
        @updated:data-zoom="onZoom"
        @click="onBarClick"
      />
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent } from "vue";
import { useStore } from "vuex";
import { fromZonedTime, toZonedTime } from "date-fns-tz";
import { useI18nTyped } from "@/types/i18n";
import useTheme from "@/composables/useTheme";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import { chartAxisLine, chartColor, chartTextColor, dataZoomBrushStyle } from "@/utils/chartTheme";
import { formatCountAxisLabel } from "@/utils/logs/convertLogData";
import { escapeHtml } from "@/utils/html";
import type { DrillDownHistogramBucket, DrillDownRange } from "./types";
import { formatNumber, formatTime, spansDays } from "./drilldownFormat";

const ChartRenderer = defineAsyncComponent(
  () => import("@/components/dashboards/panels/ChartRenderer.vue"),
);

const props = defineProps<{
  buckets: DrillDownHistogramBucket[];
  /** Bucket width, µs; null falls back to the smallest step between buckets. */
  interval: number | null;
  loading: boolean;
  range: DrillDownRange;
  selection: DrillDownRange | null;
}>();

const emit = defineEmits<{
  "update:selection": [value: DrillDownRange | null];
}>();

const { t } = useI18nTyped();
const store = useStore();
const { isDark } = useTheme();

const span = computed(() => Math.max(1, props.range.end - props.range.start));
const timezone = computed<string>(() => store.state.timezone || "UTC");

// Missing buckets (no rows) leave gaps, so the bucket width is the smallest step seen.
const interval = computed(() => {
  if (props.interval !== null && props.interval > 0) return props.interval;
  let step = Number.POSITIVE_INFINITY;
  for (let i = 1; i < props.buckets.length; i++) {
    const diff = props.buckets[i].ts - props.buckets[i - 1].ts;
    if (diff > 0 && diff < step) step = diff;
  }
  return Number.isFinite(step) ? step : span.value;
});

const withDate = computed(() => spansDays(props.range, timezone.value));

// Same wall-clock shift as the Search histogram, so ECharts' default time labels read in the user's zone.
const toChart = (us: number): number => toZonedTime(us / 1000, timezone.value).getTime();
const fromChart = (ms: number): number => fromZonedTime(ms, timezone.value).getTime() * 1000;

// Mirrors the Search histogram (utils/logs/convertLogData.ts) so both views read the same.
const options = computed(() => {
  void isDark.value; // The resolved token values are cached, so a theme flip must re-read them.
  const standard = chartColor("--color-theme-accent");
  const selected = chartColor("--color-drilldown-selection");
  const sel = props.selection;
  // Overlap, not containment, since the window is clamped to the range inside the edge buckets.
  const inside = (ts: number) =>
    sel !== null && ts <= sel.end && ts + interval.value - 1 >= sel.start;
  return {
    animation: false,
    backgroundColor: "transparent",
    // ECharts canvas sizes are pixel numbers with no CSS cascade, and no chart size tokens exist.
    grid: { containLabel: true, left: 20, right: 20, top: 8, bottom: 5 },
    tooltip: {
      show: true,
      trigger: "axis",
      appendToBody: true,
      confine: false,
      className: "o2-echarts-tooltip",
      backgroundColor: chartColor("--color-tooltip-bg"),
      borderColor: chartColor("--color-tooltip-border"),
      textStyle: { color: chartColor("--color-tooltip-text"), fontSize: 12 },
      axisPointer: { type: "shadow" },
      formatter: (params: { value?: [number, number] }[]) => {
        const value = params?.[0]?.value;
        if (!value) return "";
        return [
          escapeHtml(formatTime(fromChart(value[0]), timezone.value, withDate.value)),
          escapeHtml(formatNumber(value[1])),
        ].join("<br/>");
      },
    },
    xAxis: {
      type: "time",
      // Zero-filled buckets already span the range; pinning the axis would clip the edge bars.
      ...(props.interval === null
        ? { min: toChart(props.range.start), max: toChart(props.range.end) }
        : {}),
      axisLine: { lineStyle: { color: chartAxisLine() } },
      axisLabel: { color: chartTextColor() },
    },
    yAxis: {
      type: "value",
      axisLine: { show: true, lineStyle: { color: chartAxisLine() } },
      splitNumber: 3,
      minInterval: 1,
      splitLine: { lineStyle: { color: chartColor("--color-border-subtle") } },
      axisLabel: { color: chartTextColor(), formatter: formatCountAxisLabel },
    },
    toolbox: {
      orient: "vertical",
      show: true,
      showTitle: false,
      tooltip: { show: false },
      itemSize: 0,
      itemGap: 0,
      // Hides the toolbox buttons while keeping the drag-to-select cursor.
      bottom: "100%",
      feature: {
        dataZoom: { show: true, yAxisIndex: "none", brushStyle: dataZoomBrushStyle() },
      },
    },
    series: [
      {
        type: "bar",
        data: props.buckets.map((bucket) => ({
          value: [toChart(bucket.ts), bucket.count],
          itemStyle: { color: inside(bucket.ts) ? selected : standard },
        })),
        markArea: sel
          ? {
              silent: true,
              itemStyle: { color: selected, opacity: 0.12 },
              data: [[{ xAxis: toChart(sel.start) }, { xAxis: toChart(sel.end) }]],
            }
          : undefined,
      },
    ],
  };
});

// One object per option set, so ChartRenderer's first-frame check is not reset by an unrelated re-render.
const chartData = computed(() => ({ options: options.value }));

// Snaps to whole buckets so the window always covers at least one.
const snap = (a: number, b: number): DrillDownRange => {
  const anchor = props.buckets.length > 0 ? props.buckets[0].ts : props.range.start;
  const step = interval.value;
  const lo = Math.min(a, b);
  const hi = Math.max(a, b);
  const start = anchor + Math.floor((lo - anchor) / step) * step;
  const end = anchor + (Math.floor((hi - anchor) / step) + 1) * step - 1;
  return {
    start: Math.max(props.range.start, Math.round(start)),
    end: Math.min(props.range.end, Math.round(end)),
  };
};

/** The zoom brush reports shifted time-axis values in ms. */
const onZoom = (zoom: { start?: unknown; end?: unknown }) => {
  const start = Number(zoom?.start);
  const end = Number(zoom?.end);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start === end) return;
  emit("update:selection", snap(fromChart(start), fromChart(end)));
};

const onBarClick = (params: { value?: unknown }) => {
  const value = params?.value;
  if (!Array.isArray(value)) return;
  const ms = Number(value[0]);
  if (Number.isFinite(ms)) emit("update:selection", snap(fromChart(ms), fromChart(ms)));
};
</script>
