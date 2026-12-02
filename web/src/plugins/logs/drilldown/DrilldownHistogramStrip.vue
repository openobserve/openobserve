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
  <div v-if="loading || buckets.length > 0" class="flex shrink-0 flex-col gap-1">
    <!-- The loader runs on its own line above the chart, as on the Logs page, so it never covers the top tick. -->
    <div class="relative">
      <LoadingProgress :loading="loading" :loading-progress-percentage="0" />
    </div>
    <div data-test="logs-drilldown-strip" class="relative h-20 shrink-0 pt-1">
      <PanelChartPlaceholder
        v-if="buckets.length === 0"
        data-test="logs-drilldown-strip-placeholder"
      />
      <template v-else-if="breakdownActive">
        <div class="h-full w-full cursor-crosshair" data-test="logs-drilldown-strip-plot">
          <!-- ChartRenderer escape hatch: the stacked breakdown reuses the Logs Search histogram converter so colours match it value for value -->
          <ChartRenderer
            :data="breakdownChart"
            :label="t('drillDown.histogram')"
            @updated:data-zoom="onZoom"
            @click="onBarClick"
          />
        </div>
      </template>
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
    <!-- Legend items pick the comparison; the active one is the Selected side. -->
    <div
      v-if="breakdownActive && buckets.length > 0"
      class="flex shrink-0 flex-wrap items-center gap-1"
      data-test="logs-drilldown-strip-legend"
    >
      <OButton
        v-for="item in legendItems"
        :key="item.key"
        variant="ghost"
        size="chip"
        class="max-w-48"
        :class="
          item.key === activeSeries
            ? 'bg-drilldown-selection/15 ring-drilldown-selection ring-1'
            : ''
        "
        :aria-pressed="item.key === activeSeries"
        :data-test="`logs-drilldown-strip-legend-item`"
        :data-series="item.label"
        @click="emit('legend', item.key)"
      >
        <!-- The swatch colour is computed per series at runtime, so it arrives as a custom property. -->
        <span
          class="size-2 shrink-0 rounded-full bg-(--swatch,currentColor)"
          :style="{ '--swatch': item.color }"
        />
        <OTruncatedText class="min-w-0">{{ item.label }}</OTruncatedText>
      </OButton>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent } from "vue";
import { useStore } from "vuex";
import { fromZonedTime } from "date-fns-tz";
import { useI18nTyped } from "@/types/i18n";
import useTheme from "@/composables/useTheme";
import LoadingProgress from "@/components/common/LoadingProgress.vue";
import PanelChartPlaceholder from "@/components/dashboards/PanelChartPlaceholder.vue";
import PanelSchemaRenderer from "@/components/dashboards/PanelSchemaRenderer.vue";
import { chartColor } from "@/utils/chartTheme";
import { convertStackedLogData } from "@/utils/logs/convertLogData";
import { BREAKDOWN_EMPTY_LABEL } from "@/utils/logs/constants";
import { raw, type I18nText } from "@/types/i18n";
import OButton from "@/lib/core/Button/OButton.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import { toZonedTime } from "date-fns-tz";

const ChartRenderer = defineAsyncComponent(
  () => import("@/components/dashboards/panels/ChartRenderer.vue"),
);
import type { DrillDownHistogramBucket, DrillDownRange } from "./types";
import { sideCountInjectedData, sidesPanelSchema } from "./drilldownPanelSchema";

const props = defineProps<{
  buckets: DrillDownHistogramBucket[];
  /** Bucket width, µs; null falls back to the smallest step between buckets. */
  interval: number | null;
  loading: boolean;
  range: DrillDownRange;
  selection: DrillDownRange | null;
  /** Breakdown field of the page's histogram; with `series` the strip stacks like Logs Search. */
  breakdownField?: string | null;
  series?: string[];
  /** Series key currently compared as the Selected side. */
  activeSeries?: string | null;
}>();

const emit = defineEmits<{
  "update:selection": [value: DrillDownRange | null];
  legend: [key: string];
}>();

const { t } = useI18nTyped();
const store = useStore();
const { isDark } = useTheme();

const VARIABLES = {};
// Ends right under the time labels; the strip has no legend or zoom bar to leave room for.
const STRIP_GRID = { top: 8, bottom: 20 };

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

// A breakdown with one series (or only the empty group) says nothing a plain strip does not.
const breakdownActive = computed(() => {
  const series = props.series ?? [];
  return !!props.breakdownField && series.length >= 2 && series.some((key) => key !== "");
});

const seriesLabel = (key: string): I18nText => (key === "" ? raw(BREAKDOWN_EMPTY_LABEL) : raw(key));

const compactCount = new Intl.NumberFormat(undefined, {
  notation: "compact",
  maximumFractionDigits: 1,
});

// The Logs Search converter, so each value gets the colour it has there; the brush shows as a band.
const breakdownChart = computed(() => {
  const keys = props.series ?? [];
  const xData = props.buckets.map((bucket) => bucket.ts / 1000);
  const series = new Map(
    keys.map((key) => [key, props.buckets.map((bucket) => bucket.series?.[key] ?? 0)]),
  );
  const { options } = convertStackedLogData(
    xData,
    series,
    { title: "", timezone: timezone.value, breakdownField: props.breakdownField },
    isDark.value,
  );
  options.legend = { ...options.legend, show: false };
  // The strip is 5rem tall: two ticks with compact "40K" labels never collide.
  options.yAxis = {
    ...options.yAxis,
    splitNumber: 2,
    axisLabel: { ...options.yAxis?.axisLabel, formatter: (v: number) => compactCount.format(v) },
  };
  options.grid = { ...options.grid, ...STRIP_GRID, bottom: STRIP_GRID.bottom };
  const sel = props.selection;
  if (sel && options.series?.[0]) {
    const shift = (us: number) =>
      timezone.value !== "UTC" ? toZonedTime(us / 1000, timezone.value) : us / 1000;
    options.series[0].markArea = {
      silent: true,
      itemStyle: { color: chartColor("--color-drilldown-selection"), opacity: 0.15 },
      data: [[{ xAxis: shift(sel.start) }, { xAxis: shift(sel.end) }]],
    };
  }
  return { options };
});

const legendItems = computed(() => {
  const colours = new Map<string, string>(
    (breakdownChart.value.options.series ?? []).map(
      (entry: { name: string; itemStyle?: { color?: string } }) => [
        entry.name,
        entry.itemStyle?.color ?? "",
      ],
    ),
  );
  return (props.series ?? []).map((key) => {
    const label = seriesLabel(key);
    const name = key === "" ? BREAKDOWN_EMPTY_LABEL : label;
    return { key, label, color: colours.get(name) ?? "" };
  });
});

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
