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
  <!-- No buckets after a cancel or an empty range: the panel's stock "No Data" would read as a result. -->
  <div
    v-if="loading || buckets.length > 0"
    data-test="logs-drilldown-strip"
    class="relative h-20 shrink-0"
  >
    <LoadingProgress :loading="loading" :loading-progress-percentage="0" />
    <PanelChartPlaceholder
      v-if="buckets.length === 0"
      data-test="logs-drilldown-strip-placeholder"
    />
    <div v-else class="h-full w-full cursor-crosshair" data-test="logs-drilldown-strip-plot">
      <PanelSchemaRenderer
        :panel-schema="panelSchema"
        :selected-time-obj="selectedTimeObj"
        :variables-data="VARIABLES"
        :injected-promql-data="injectedData"
        :allow-drilldown="false"
        :allow-point-explore="false"
        :allow-annotations-add="false"
        :allow-annotations-a-p-i="false"
        @updated:data-zoom="onZoom"
        @chart-click="onBarClick"
      />
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useStore } from "vuex";
import { fromZonedTime } from "date-fns-tz";
import { useI18nTyped } from "@/types/i18n";
import useTheme from "@/composables/useTheme";
import LoadingProgress from "@/components/common/LoadingProgress.vue";
import PanelChartPlaceholder from "@/components/dashboards/PanelChartPlaceholder.vue";
import PanelSchemaRenderer from "@/components/dashboards/PanelSchemaRenderer.vue";
import { chartColor } from "@/utils/chartTheme";
import type { DrillDownHistogramBucket, DrillDownRange } from "./types";
import { sideCountInjectedData, sidesPanelSchema } from "./drilldownPanelSchema";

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

const VARIABLES = {};
// Ends right under the time labels; the strip has no legend or zoom bar to leave room for.
const STRIP_GRID = { top: 6, bottom: 20 };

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

// The converter draws time in the app zone by shifting wall-clock values, so the brush reports shifted ms.
const fromChart = (ms: number): number => fromZonedTime(ms, timezone.value).getTime() * 1000;

// Mirrors the Logs search histogram (convertLogData): the applied theme writes its accent on <body> in dark mode.
const themeAccent = (dark: boolean): string => {
  const target = dark ? document.body : document.documentElement;
  return (
    getComputedStyle(target).getPropertyValue("--color-theme-accent").trim() ||
    chartColor("--color-theme-accent")
  );
};

const panelSchema = computed(() => {
  return sidesPanelSchema({
    id: "logs-drilldown-histogram",
    type: "stacked",
    comparing: true,
    timeAxis: true,
    stackBySide: true,
    timestampColumn: store.state.zoConfig?.timestamp_column || "_timestamp",
    // Counts in the Logs histogram's unit, whole numbers, few ticks for a short strip.
    unit: "numbers",
    decimals: 0,
    valueTicks: 2,
    grid: STRIP_GRID,
    showLegend: false,
    sides: {
      baseline: t("drillDown.events"),
      selection: t("drillDown.selection"),
      baselineColor: themeAccent(isDark.value),
      selectionColor: chartColor("--color-drilldown-selection"),
    },
  });
});

// Overlap, not containment, since the window is clamped to the range inside the edge buckets.
const inside = (ts: number): boolean => {
  const sel = props.selection;
  return sel !== null && ts <= sel.end && ts + interval.value - 1 >= sel.start;
};

// Selected buckets carry the selection side, so they stack in teal on the same bar slot.
const injectedData = computed(() =>
  sideCountInjectedData(
    props.buckets.map((bucket) => ({
      label: new Date(bucket.ts / 1000).toISOString().slice(0, 19),
      side: inside(bucket.ts) ? t("drillDown.selection") : t("drillDown.events"),
      count: bucket.count,
    })),
    props.range,
  ),
);

const selectedTimeObj = computed(() => ({
  start_time: new Date(props.range.start / 1000),
  end_time: new Date(props.range.end / 1000),
}));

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

const pointTime = (value: unknown): number => {
  const first = Array.isArray(value) ? value[0] : value;
  return first instanceof Date ? first.getTime() : Number(first);
};

const onBarClick = (params: { value?: unknown } | undefined) => {
  const ms = pointTime(params?.value);
  if (Number.isFinite(ms)) emit("update:selection", snap(fromChart(ms), fromChart(ms)));
};
</script>
