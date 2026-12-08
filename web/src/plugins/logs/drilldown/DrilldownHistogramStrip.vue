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
  <div v-if="loading || buckets.length > 0" class="flex shrink-0 flex-col">
    <!-- The loader runs on its own line above the chart, as on the Logs page, so it never covers the top tick. -->
    <div class="relative">
      <LoadingProgress :loading="loading" :loading-progress-percentage="0" />
    </div>
    <!-- Same box as the Logs Search histogram, so switching tabs does not move the chart. -->
    <div data-test="logs-drilldown-strip" class="relative h-25 shrink-0 pt-1">
      <PanelChartPlaceholder
        v-if="buckets.length === 0"
        data-test="logs-drilldown-strip-placeholder"
      />
      <div
        v-else
        ref="plotRef"
        class="h-full w-full cursor-crosshair"
        data-test="logs-drilldown-strip-plot"
      >
        <!-- ChartRenderer escape hatch: the Logs Search histogram converters, so both tabs draw one chart -->
        <ChartRenderer
          ref="chartRef"
          :data="chart"
          :label="t('drillDown.histogram')"
          class="h-full w-full"
          @updated:data-zoom="onZoom"
          @click="onBarClick"
          @finished="listenToLegend"
        />
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent, onBeforeUnmount, ref, watch } from "vue";
import { useStore } from "vuex";
import { fromZonedTime, toZonedTime } from "date-fns-tz";
import { useI18nTyped } from "@/types/i18n";
import useTheme from "@/composables/useTheme";
import useBreakpoint from "@/composables/useBreakpoint";
import LoadingProgress from "@/components/common/LoadingProgress.vue";
import PanelChartPlaceholder from "@/components/dashboards/PanelChartPlaceholder.vue";
import { chartColor } from "@/utils/chartTheme";
import { convertLogData, convertStackedLogData, formatCount } from "@/utils/logs/convertLogData";
import { escapeHtml } from "@/utils/html";
import { BREAKDOWN_EMPTY_LABEL } from "@/utils/logs/constants";
import type { DrillDownHistogramBucket, DrillDownRange } from "./types";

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
  /** Time the Selected side covers when it is not a brushed window (Recent vs earlier); drawn as the same band. */
  selectedSpan?: DrillDownRange | null;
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
const { lgUp } = useBreakpoint();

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

// The converter shifts wall-clock values only outside UTC, so both directions skip the shift for UTC alike.
const toChart = (us: number): number | Date =>
  timezone.value === "UTC" ? us / 1000 : toZonedTime(us / 1000, timezone.value);
const fromChart = (ms: number): number =>
  timezone.value === "UTC" ? ms * 1000 : fromZonedTime(ms, timezone.value).getTime() * 1000;

// A breakdown with one series (or only the empty group) says nothing a plain strip does not.
const breakdownActive = computed(() => {
  const series = props.series ?? [];
  return !!props.breakdownField && series.length >= 2 && series.some((key) => key !== "");
});

const seriesName = (key: string): string => (key === "" ? BREAKDOWN_EMPTY_LABEL : key);

interface StripTooltipParam {
  axisValueLabel?: string;
  marker?: string;
  value?: unknown;
}

type TooltipFormatter = (params: StripTooltipParam[]) => string;

// The Logs converter leaves the plain histogram's tooltip to ECharts; this is that default, bucket time then count.
const plainTooltip: TooltipFormatter = (params) => {
  const first = params[0];
  const value = Array.isArray(first?.value) ? Number(first.value[1]) : Number(first?.value);
  return `${escapeHtml(first?.axisValueLabel ?? "")}<br/>${first?.marker ?? ""}${escapeHtml(formatCount(value))}`;
};

// Dragging is how a window is picked, so the tooltip shown while pointing at the chart says so.
const withDragHint =
  (formatter: unknown): TooltipFormatter =>
  (params) => {
    const list = Array.isArray(params) ? params : [params];
    const body =
      typeof formatter === "function" ? (formatter as TooltipFormatter)(list) : plainTooltip(list);
    return `${body}<div class="border-tooltip-border text-text-secondary text-2xs mt-1 border-t pt-1">${escapeHtml(t("drillDown.dragToCompare"))}</div>`;
  };

// The Logs Search histogram, bucket for bucket; the brushed window shows as a band over it.
const chart = computed(() => {
  // The plain converter reads the theme from the document, so a theme switch must redraw.
  const dark = isDark.value;
  const xData = props.buckets.map((bucket) => bucket.ts / 1000);
  const params = {
    title: "",
    unparsed_x_data: props.buckets.map((bucket) =>
      new Date(bucket.ts / 1000).toISOString().slice(0, 19),
    ),
    timezone: timezone.value,
  };
  const keys = breakdownActive.value ? (props.series ?? []) : [];
  const { options } =
    keys.length > 0
      ? convertStackedLogData(
          xData,
          new Map(
            keys.map((key) => [key, props.buckets.map((bucket) => bucket.series?.[key] ?? 0)]),
          ),
          { ...params, breakdownField: props.breakdownField ?? null },
          dark,
        )
      : convertLogData(
          xData,
          props.buckets.map((bucket) => bucket.count),
          params,
        );
  options.animation = false;
  options.tooltip = { ...options.tooltip, formatter: withDragHint(options.tooltip?.formatter) };
  const active = props.activeSeries;
  if (keys.length > 0 && active !== null && active !== undefined && keys.includes(active)) {
    options.legend = {
      ...options.legend,
      selected: Object.fromEntries(keys.map((key) => [seriesName(key), key === active])),
    };
  }
  const sel = props.selection ?? props.selectedSpan ?? null;
  if (sel && options.series?.[0]) {
    options.series[0].markArea = {
      silent: true,
      itemStyle: { color: chartColor("--color-drilldown-selection"), opacity: 0.15 },
      data: [[{ xAxis: toChart(sel.start) }, { xAxis: toChart(sel.end) }]],
    };
  }
  return { options };
});

interface LegendChart {
  on: (event: string, handler: (params: { name?: string }) => void) => void;
  off: (event: string, handler: (params: { name?: string }) => void) => void;
}

interface StripChart extends LegendChart {
  getWidth: () => number;
  getHeight: () => number;
  resize: () => void;
}

const chartRef = ref<{ chart?: StripChart | null } | null>(null);
const plotRef = ref<HTMLElement | null>(null);
let legendChart: LegendChart | null = null;
let plotObserver: ResizeObserver | null = null;
let fitFrame = 0;

// A legend click isolates the value as on Logs Search, and compares it as the Selected side.
const onLegendSelect = (params: { name?: string }) => {
  if (params?.name === undefined) return;
  emit("legend", params.name === BREAKDOWN_EMPTY_LABEL ? "" : params.name);
};

// ChartRenderer drops every legend listener when it re-initialises, so ours is re-attached after each draw.
const listenToLegend = () => {
  legendChart?.off("legendselectchanged", onLegendSelect);
  legendChart = chartRef.value?.chart ?? null;
  legendChart?.on("legendselectchanged", onLegendSelect);
};

const fitToPlot = () => {
  fitFrame = 0;
  const plot = plotRef.value;
  const chart = chartRef.value?.chart;
  if (!plot || !chart || plot.clientWidth === 0 || plot.clientHeight === 0) return;
  if (chart.getWidth() === plot.clientWidth && chart.getHeight() === plot.clientHeight) return;
  chart.resize();
};

// ChartRenderer follows its own box only below lg, and window resizes above it; the field list and
// side panels resize this pane without a window resize.
watch(
  plotRef,
  (plot) => {
    plotObserver?.disconnect();
    plotObserver = null;
    if (!plot) return;
    plotObserver = new ResizeObserver(() => {
      if (!lgUp.value) return;
      // Deferred so a redraw that changes an observed box never runs inside the callback ("ResizeObserver loop").
      if (!fitFrame) fitFrame = requestAnimationFrame(fitToPlot);
    });
    plotObserver.observe(plot);
  },
  { flush: "post" },
);

onBeforeUnmount(() => {
  legendChart?.off("legendselectchanged", onLegendSelect);
  plotObserver?.disconnect();
  if (fitFrame) cancelAnimationFrame(fitFrame);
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
