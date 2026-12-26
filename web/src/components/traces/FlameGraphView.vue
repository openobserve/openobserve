<!--
  FlameGraphView - Flame graph visualization using ECharts
  Displays spans as hierarchical blocks where width = duration
-->
<template>
  <div
    class="flame-graph-view bg-card-glass-bg! flex h-full w-full flex-col bg-white"
    style="min-height: 25rem"
  >
    <!-- Upper area: controls + ruler + chart -->
    <div class="flex min-h-0 flex-1 flex-col">
      <!-- Controls Bar -->
      <div
        class="border-border-default bg-card-glass-bg! flex items-center justify-between border-b px-6 py-3"
      >
        <div class="flex items-center space-x-4">
          <div class="text-text-secondary text-xs font-bold">
            <span class="text-text-body">{{ totalSpans }}</span>
            {{ t("traces.flameGraphView.spans") }}
            <span class="mx-2">•</span>
            <span class="text-text-body">{{ maxDepth }}</span>
            {{ t("traces.flameGraphView.depth") }}
          </div>
        </div>
      </div>

      <!-- Ruler + chart: outer flex column, mousemove for cursor badge on ruler -->
      <!-- eslint-disable-next-line vuejs-accessibility/no-static-element-interactions, vuejs-accessibility/mouse-events-have-key-events -- mouse-only time cursor; the ruler prints the times and J/K select spans -->
      <div
        data-test="flame-graph-view-chart-wrapper"
        class="relative flex min-h-0 flex-1 flex-col"
        @mousemove="handleChartMouseMove"
        @mouseleave="cursorVisible = false"
      >
        <!-- Timeline Ruler — stays fixed above the scrollable chart -->
        <div
          class="bg-card-glass-bg @container/ruler relative flex-shrink-0 select-none"
          style="height: 1.5rem"
        >
          <!-- Static tick labels -->
          <span
            v-for="(tick, index) in timelineTicks"
            :key="'lbl-' + index"
            class="text-3xs text-text-secondary absolute leading-none whitespace-nowrap"
            :class="{ '@max-sm/ruler:hidden': index === timelineTicks.length - 2 }"
            style="top: 50%; padding-left: 0.1875rem"
            :style="{ left: tick.left, transform: tick.transform }"
            >{{ tick.label }}</span
          >

          <!-- Static tick marks — skip first and last -->
          <template v-for="(tick, index) in timelineTicks" :key="'tic-' + index">
            <div
              v-if="index > 0 && index < timelineTicks.length - 1"
              class="bg-separator absolute bottom-0 h-full w-px"
              :style="{ left: tick.left, transform: 'translateX(-50%)' }"
            ></div>
          </template>

          <!-- Cursor time badge with downward arrow -->
          <div
            v-if="cursorVisible"
            class="pointer-events-none absolute z-20 flex flex-col items-center"
            style="top: 0.125rem; transform: translateX(-50%)"
            :style="{ left: cursorX + 'px' }"
          >
            <div
              class="text-3xs rounded-default px-1.5 py-0.5 font-medium whitespace-nowrap text-white"
              style="background: rgba(30, 30, 30, 0.9); line-height: 1.4"
            >
              {{ cursorTimeLabel }}
            </div>
            <div
              style="
                width: 0;
                height: 0;
                border-left: 0.25rem solid transparent;
                border-right: 0.25rem solid transparent;
                border-top: 0.3125rem solid rgba(30, 30, 30, 0.9);
                margin-top: 0;
              "
            ></div>
          </div>
        </div>

        <!-- Scrollable chart area: grows to fit all rows, scrolls vertically -->
        <!-- eslint-disable-next-line vuejs-accessibility/no-static-element-interactions -- drag to pan; the zoom buttons beside the chart are the keyboard route -->
        <div
          ref="chartScrollRef"
          data-test="flame-graph-view-chart-scroll"
          class="relative min-h-0 flex-1 overflow-x-hidden overflow-y-auto"
          @mousedown="startPan"
          @wheel="handleWheel"
        >
          <div
            :style="{
              height: chartContentHeight + 'px',
              minHeight: '100%',
              position: 'relative',
            }"
          >
            <ChartRenderer
              v-if="hasData"
              :data="chartData"
              class="h-full w-full"
              @click="handleChartClick"
            />

            <!-- Vertical cursor line -->
            <div
              v-if="cursorVisible"
              class="pointer-events-none absolute top-0 bottom-0 z-10 w-px bg-[rgba(80,80,80,0.6)]"
              :style="{ left: cursorX + 'px' }"
            ></div>
          </div>
        </div>

        <ChartZoomControls
          v-if="hasData"
          data-test-prefix="flame-graph"
          @mouseenter="cursorVisible = false"
          @focusin="cursorVisible = false"
          @mousemove.stop
          @zoom-in="zoomIn"
          @zoom-out="zoomOut"
          @fit="fitToScreen"
        />
      </div>

      <!-- Empty State -->
      <div
        v-if="!hasData"
        class="absolute inset-0 flex items-center justify-center bg-white"
        style="top: 3.75rem"
      >
        <div class="text-text-secondary text-center">
          <div class="text-sm">{{ t("traces.flameGraphView.noSpansToDisplay") }}</div>
        </div>
      </div>
    </div>

    <!-- Resize handle -->
    <!-- eslint-disable-next-line vuejs-accessibility/no-static-element-interactions -- a focusable separator is a widget; its keydown handler resizes with the arrow keys -->
    <div
      v-if="sidebarVisible"
      role="separator"
      tabindex="0"
      aria-orientation="horizontal"
      :aria-label="t('common.splitterLabel', { orientation: t('common.horizontal') })"
      :aria-valuemin="PANEL_MIN_PX"
      :aria-valuemax="Math.round(PANEL_MAX_PX)"
      :aria-valuenow="Math.round(bottomPanelHeight)"
      @keydown="resizePanelByKey"
      class="bg-border-default hover:bg-accent focus-visible:ring-accent focus-visible:bg-accent h-1 flex-shrink-0 cursor-row-resize transition-colors focus-visible:ring-2 focus-visible:outline-none focus-visible:ring-inset"
      style="min-height: 0.25rem"
      data-test="flame-graph-resizer"
      @mousedown="startResize"
    ></div>

    <!-- Bottom panel: Trace Details Sidebar -->
    <div
      v-if="sidebarVisible"
      data-test="trace-details-flame-graph-sidebar"
      class="border-t-solid border-t-card-glass-border bg-card-glass-bg! flex-shrink-0 overflow-hidden border-t"
      :style="{ height: bottomPanelHeight + 'px' }"
    >
      <TraceDetailsSidebar
        :span="selectedSpan"
        :base-trace-position="baseTracePosition"
        :search-query="searchQuery"
        :stream-name="streamName"
        :service-streams-enabled="serviceStreamsEnabled"
        :parent-mode="parentMode"
        :show-evaluate-button="showEvaluateButton"
        :active-tab="sidebarActiveTab"
        @view-logs="$emit('view-logs')"
        @evaluate="$emit('evaluate', $event)"
        @close="closeSidebar"
        @select-span="handleSelectSpan"
        @add-filter="(payload: any) => $emit('add-filter', payload)"
        @apply-filter-immediately="(payload: any) => $emit('apply-filter-immediately', payload)"
        @update:active-tab="sidebarActiveTab = $event as string"
      />
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, defineAsyncComponent, nextTick, watch, onBeforeUnmount } from "vue";
import { useStore } from "vuex";
import { useI18nTyped } from "@/types/i18n";
import useResizer from "@/composables/useResizer";
import { type EnrichedSpan } from "@/ts/interfaces/traces/span.types";
import { formatDuration } from "@/composables/traces/useTraceProcessing";
import { maxOf } from "@/plugins/traces/threadView.utils";
import { resizeByKey } from "@/plugins/traces/utils/resizeByKey";
import { getOrSetServiceColor } from "@/utils/traces/serviceColorRegistry";
import { getContrastTextColor } from "@/utils/traces/traceColors";
import { escapeHtml } from "@/utils/html";
import ChartZoomControls from "@/components/traces/ChartZoomControls.vue";
import {
  CHART_ZOOM_STEP,
  panRange,
  zoomRange,
  type ZoomRange,
} from "@/composables/traces/useChartZoom";
import {
  normalizeSpanEvents,
  toSpanEventMarkers,
  clusterSpanEventMarkers,
  SEVERITY_MARKER_TOKEN,
  type SpanEventSeverity,
} from "@/composables/traces/useSpanEvents";

const ChartRenderer = defineAsyncComponent(
  () => import("@/components/dashboards/panels/ChartRenderer.vue"),
);

const TraceDetailsSidebar = defineAsyncComponent(
  () => import("@/plugins/traces/TraceDetailsSidebar.vue"),
);

// Props
export interface Props {
  spans: EnrichedSpan[];
  selectedSpanId?: string | null;
  traceDuration: number;
  spanMap: Record<string, any>;
  streamName: string;
  searchQuery: string;
  parentMode: string;
  serviceStreamsEnabled: boolean;
  showEvaluateButton?: boolean;
  baseTracePosition: any;
}

const props = withDefaults(defineProps<Props>(), {
  selectedSpanId: null,
  streamName: "",
  searchQuery: "",
  parentMode: "standalone",
  serviceStreamsEnabled: false,
  showEvaluateButton: false,
  spanMap: () => ({}),
  baseTracePosition: () => ({}),
});

// Emits
const emit = defineEmits<{
  "view-logs": [];
  evaluate: [span: EnrichedSpan];
  close: [];
  "select-span": [spanId: string];
  "add-filter": [payload: { field: string; value: string; operator: "=" | "!=" }];
  "apply-filter-immediately": [payload: { field: string; value: string; operator: "=" | "!=" }];
}>();

// Composables
const { t } = useI18nTyped();
const store = useStore();

/**
 * The stream's configured timestamp column, as the waterfall and the sidebar
 * mini-timeline already pass. Reading events without it would silently fall
 * back to `_timestamp` and let this surface drift from the other two.
 */
const eventTimestampField = computed<string | undefined>(
  () => store.state.zoConfig?.timestamp_column,
);

// State
const cursorVisible = ref(false);
const cursorX = ref(0);
const cursorTimeLabel = ref("");
const sidebarVisible = ref(false);
const sidebarActiveTab = ref("attributes");
const PANEL_MIN_PX = 200;
const PANEL_MAX_PX = window.innerHeight * 0.7;
const { value: bottomPanelHeight, onMouseDown: startResize } = useResizer({
  direction: "vertical",
  initialValue: 360,
  minValue: PANEL_MIN_PX,
  maxValue: PANEL_MAX_PX,
  unit: "px",
  throttleMs: 50,
  invert: true,
});
const resizePanelByKey = (event: KeyboardEvent) =>
  resizeByKey(event, bottomPanelHeight, {
    min: PANEL_MIN_PX,
    max: PANEL_MAX_PX,
    step: 20,
    keys: ["ArrowDown", "ArrowUp"],
  });
const chartScrollRef = ref<HTMLElement | null>(null);

// Constants
const FULL_RANGE: ZoomRange = { min: 0, max: 100 };
const MIN_VISIBLE_SPAN = 1;
// Same distance ECharts allows before a press stops counting as a click.
const DRAG_THRESHOLD_PX = 4;
const MIN_SPAN_WIDTH_PERCENT = 0.1;
const BLOCK_PADDING = 2;
const MIN_BLOCK_WIDTH = 1;
const BLOCK_HEIGHT = 24;

/** Below this block width in pixels, markers stop being positioned. */
const MARKER_LEGIBILITY_FLOOR_PX = 24;

interface FlameEventMarker {
  /** Offset within the block, as a percentage in [0, 100]. */
  left: number;
  severity: SpanEventSeverity;
  count: number;
  /** True when the block is too narrow to position markers honestly. */
  isFlag: boolean;
}

/**
 * Positions a span's events within its own block.
 *
 * A block narrower than the legibility floor collapses to one leading-edge
 * flag: its width is already floored at 0.1% of the trace, so an offset inside
 * it would describe a duration the block does not actually represent.
 */
const buildSpanEventMarkers = (span: any, blockWidthPx: number): FlameEventMarker[] => {
  const events = normalizeSpanEvents(span?.events, eventTimestampField.value);
  if (!events.length) return [];

  const markers = toSpanEventMarkers(events, {
    startUs: Number(span.start_time) / 1000,
    durationUs: span.durationMs * 1000,
  });
  if (!markers.length) return [];

  const clusters = clusterSpanEventMarkers(markers, blockWidthPx);

  if (blockWidthPx < MARKER_LEGIBILITY_FLOOR_PX) {
    const severities = clusters.map((cluster) => cluster.severity);
    const severity: SpanEventSeverity = severities.includes("error")
      ? "error"
      : severities.includes("warning")
        ? "warning"
        : "info";
    return [{ left: 0, severity, count: markers.length, isFlag: true }];
  }

  return clusters.map((cluster) => ({
    left: cluster.left,
    severity: cluster.severity,
    count: cluster.events.length,
    isFlag: false,
  }));
};

/**
 * Reads a registered design token's current value.
 *
 * `renderItem` returns raw ECharts shapes drawn to a canvas, which cannot take
 * Tailwind utility classes. Resolving the token off the document root is the
 * sanctioned escape hatch: the value still comes from the token, so it follows
 * a theme flip instead of freezing whatever the light theme happened to be.
 */
const tokenColor = (token: string): string =>
  getComputedStyle(document.documentElement).getPropertyValue(token).trim();

/**
 * Severity colours read from the design tokens.
 *
 * The token names come from the shared vocabulary so this surface cannot drift
 * from the waterfall and the sidebar mini-timeline.
 */
const severityColor = (severity: SpanEventSeverity): string =>
  tokenColor(SEVERITY_MARKER_TOKEN[severity]);

// Markers carry no halo on any surface — see SEVERITY_MARKER_CLASS for why the
// outline was removed. This surface therefore strokes nothing either, so the
// canvas and the DOM keep one vocabulary.

/**
 * Marker width in canvas pixels, matching the DOM surfaces' `w-0.75` (3px).
 *
 * A canvas cannot take a utility class, so this is the one place the shared 3px
 * tick width is restated. `MARKER_MIN_SPACING_PX` in useSpanEvents is derived
 * from the same number.
 */
const MARKER_WIDTH_PX = 3;

/** Leading-edge flag for a block too narrow to position markers inside. */
const MARKER_FLAG_WIDTH_PX = 4;

/**
 * Pixels a marker extends past its block, top and bottom.
 *
 * Markers used to sit inset inside the block (`0.2H` to `0.8H`), which left them
 * wholly on an arbitrary service colour with no outline and no overhang — the one
 * surface carrying neither of the two channels the marker vocabulary relies on
 * (see SEVERITY_MARKER_CLASS). Overhanging puts part of every mark on the chart
 * background, a known luminance, exactly as the waterfall tick does.
 *
 * 1px is what the existing layout affords and it does not collide: rows are
 * pitched `BLOCK_HEIGHT + BLOCK_PADDING` apart, so a block owns `[y, y + 24]` and
 * the gutter to its neighbour is 2px. A 1px overhang spans `[y - 1, y + 25]`,
 * leaving 1px of clear gutter on each side.
 *
 * ROW_ORIGIN_Y exists because of this: without it the root row sits at `y = 0`
 * and its top overhang would land at canvas `y = -1`, off the top edge. The
 * custom series sets no `clip`, so nothing would catch that.
 */
const MARKER_OVERHANG_PX = 1;

/**
 * Y offset of the first row, reserving room for the root block's marker overhang.
 *
 * Absorbed by the `+ 20` slack already in chartContentHeight, so no other
 * geometry moves.
 */
const ROW_ORIGIN_Y = MARKER_OVERHANG_PX;

// Exposed for tests only — neither is part of this component's public surface.
defineExpose({ buildSpanEventMarkers, severityColor });

const GRID_LEFT = 10;
const GRID_RIGHT = 10;

const viewRange = ref<ZoomRange>({ ...FULL_RANGE });

// Computed
const totalSpans = computed(() => props.spans.length);

const maxDepth = computed(() => {
  return maxOf(
    props.spans.map((s) => s.depth),
    0,
  );
});

const hasData = computed(() => {
  return props.spans.length > 0 && props.traceDuration > 0;
});

const timelineTicks = computed(() => {
  const duration = props.traceDuration || 0;
  const totalPad = GRID_LEFT + GRID_RIGHT;
  return [0, 0.25, 0.5, 0.75, 1].map((fraction) => ({
    label: formatDuration(duration * viewFractionToTrace(fraction)),
    left: `calc(${GRID_LEFT}px + ${fraction} * (100% - ${totalPad}px))`,
    transform: fraction === 1 ? "translateX(-100%) translateY(-50%)" : "translateY(-50%)",
  }));
});

function viewFractionToTrace(fraction: number): number {
  const { min, max } = viewRange.value;
  return (min + fraction * (max - min)) / 100;
}

const zoomIn = () => {
  viewRange.value = zoomRange(viewRange.value, CHART_ZOOM_STEP, FULL_RANGE, MIN_VISIBLE_SPAN);
};

const zoomOut = () => {
  viewRange.value = zoomRange(viewRange.value, 1 / CHART_ZOOM_STEP, FULL_RANGE, MIN_VISIBLE_SPAN);
};

const fitToScreen = () => {
  viewRange.value = { ...FULL_RANGE };
};

const isZoomed = () => viewRange.value.max - viewRange.value.min < FULL_RANGE.max - FULL_RANGE.min;

function pixelsToRange(px: number): number {
  const plotWidth = (chartScrollRef.value?.clientWidth ?? 0) - GRID_LEFT - GRID_RIGHT;
  if (plotWidth <= 0) return 0;
  return (px / plotWidth) * (viewRange.value.max - viewRange.value.min);
}

let panStart: { clientX: number; range: ZoomRange; dragging: boolean } | null = null;

const onPanMove = (event: MouseEvent) => {
  if (!panStart) return;
  const dx = event.clientX - panStart.clientX;
  if (!panStart.dragging && Math.abs(dx) <= DRAG_THRESHOLD_PX) return;
  panStart.dragging = true;
  viewRange.value = panRange(panStart.range, -pixelsToRange(dx), FULL_RANGE);
};

const stopPan = () => {
  panStart = null;
  window.removeEventListener("mousemove", onPanMove);
  window.removeEventListener("mouseup", stopPan);
};

const startPan = (event: MouseEvent) => {
  if (event.button !== 0 || !isZoomed()) return;
  stopPan();
  panStart = { clientX: event.clientX, range: { ...viewRange.value }, dragging: false };
  window.addEventListener("mousemove", onPanMove);
  window.addEventListener("mouseup", stopPan);
};

const handleWheel = (event: WheelEvent) => {
  const horizontal = Math.abs(event.deltaX) > Math.abs(event.deltaY);
  if (!isZoomed() || (!horizontal && !event.shiftKey)) return;
  event.preventDefault();
  const delta = horizontal ? event.deltaX : event.deltaY;
  viewRange.value = panRange(viewRange.value, pixelsToRange(delta), FULL_RANGE);
};

const revealSpan = (spanId: string) => {
  const span = props.spans.find((s) => s.span_id === spanId);
  const duration = props.traceDuration;
  if (!span || !duration) return;
  const start = (span.startOffsetMs / duration) * 100;
  const end = start + Math.max((span.durationMs / duration) * 100, MIN_SPAN_WIDTH_PERCENT);
  const { min, max } = viewRange.value;
  if (end > min && start < max) return;
  const width = max - min;
  const target = end - start < width ? (start + end) / 2 - width / 2 : start;
  viewRange.value = panRange(viewRange.value, target - min, FULL_RANGE);
};

watch([() => props.spans, () => props.traceDuration], fitToScreen);

onBeforeUnmount(stopPan);

// Clips only at edges the zoom has cut; the unzoomed view keeps blocks that overhang the grid.
function clipToVisibleRange(
  x: number,
  width: number,
  coordSys?: { x: number; width: number },
): { x: number; width: number } {
  const { min, max } = viewRange.value;
  const left = coordSys && min > FULL_RANGE.min ? Math.max(x, coordSys.x) : x;
  const right =
    coordSys && max < FULL_RANGE.max ? Math.min(x + width, coordSys.x + coordSys.width) : x + width;
  return { x: left, width: right - left };
}

// Selected span lookup from spanMap
const selectedSpan = computed(() => {
  if (!props.selectedSpanId) return null;
  return props.spanMap[props.selectedSpanId] ?? null;
});

// Assigns a collision-free visual row to each span using a tree-aware DFS.
//
// Children are always placed starting one row below their parent's *visual* row
// (not their tree depth). This ensures that when parallel siblings are bumped to
// different rows due to time overlap, their subtrees remain contiguous and do not
// interleave with each other.
const computeVisualRows = (
  spans: EnrichedSpan[],
): { rowMap: Map<string, number>; maxRow: number } => {
  // Build parent→children map from parent_span_id
  const spanIds = new Set(spans.map((s) => s.span_id));
  const childrenMap = new Map<string, EnrichedSpan[]>();
  const roots: EnrichedSpan[] = [];

  for (const span of spans) {
    if (span.parent_span_id && spanIds.has(span.parent_span_id)) {
      if (!childrenMap.has(span.parent_span_id)) childrenMap.set(span.parent_span_id, []);
      childrenMap.get(span.parent_span_id)!.push(span);
    } else {
      roots.push(span);
    }
  }

  const rowOccupancy: Array<Array<{ start: number; end: number }>> = [];
  const rowMap = new Map<string, number>();
  let maxRow = 0;

  // First free row >= minRow, children from that row + 1, depth first; a stack, so trace depth never bounds the call stack.
  const place = (root: EnrichedSpan, rootMinRow: number): void => {
    const stack: [EnrichedSpan, number][] = [[root, rootMinRow]];
    while (stack.length) {
      const [span, minRow] = stack.pop()!;
      const spanStart = span.startOffsetMs;
      const spanEnd = span.startOffsetMs + span.durationMs;
      let candidate = minRow;

      while (true) {
        const occupants = rowOccupancy[candidate];
        if (!occupants) break;
        const overlaps = occupants.some((o) => spanStart < o.end && o.start < spanEnd);
        if (!overlaps) break;
        candidate++;
      }

      rowMap.set(span.span_id, candidate);
      if (!rowOccupancy[candidate]) rowOccupancy[candidate] = [];
      rowOccupancy[candidate].push({ start: spanStart, end: spanEnd });
      if (candidate > maxRow) maxRow = candidate;

      // Children always start directly below this span's visual row; pushed in reverse so the first is placed first.
      const children = (childrenMap.get(span.span_id) ?? []).sort(
        (a, b) => a.startOffsetMs - b.startOffsetMs,
      );
      for (let i = children.length - 1; i >= 0; i--) {
        if (children[i] !== root) stack.push([children[i], candidate + 1]);
      }
    }
  };

  // Process roots sorted by depth then start time; use tree depth as the
  // initial minRow so the conventional flame graph indentation is preserved.
  roots
    .sort((a, b) => a.depth - b.depth || a.startOffsetMs - b.startOffsetMs)
    .forEach((root) => place(root, root.depth));

  // A loop of parents hangs off no root here; the trace's tree opens each one at a depth-0 span.
  if (rowMap.size < spans.length) {
    spans
      .filter((span) => span.depth === 0 && !rowMap.has(span.span_id))
      .forEach((root) => place(root, root.depth));
  }

  return { rowMap, maxRow };
};

// O(n log n) layout — only re-runs when spans change, not on selection changes
const visualLayout = computed(() => computeVisualRows(props.spans));

// Build flame graph series data, incorporating selected span highlighting
const flameGraphDataAndDepth = computed(() => {
  const data: any[] = [];
  const traceDuration = props.traceDuration || 1;

  const { rowMap, maxRow } = visualLayout.value;

  props.spans.forEach((span) => {
    const startPercent = (span.startOffsetMs / traceDuration) * 100;
    let durationPercent = (span.durationMs / traceDuration) * 100;

    // Spans with durationPercent less than 0.1% are invisble in chart
    // Added min 0.1% durationPercent
    if (durationPercent < MIN_SPAN_WIDTH_PERCENT) durationPercent = MIN_SPAN_WIDTH_PERCENT;

    const visualRow = rowMap.get(span.span_id) ?? span.depth;
    const isSelected = span.span_id === props.selectedSpanId;
    data.push({
      value: [
        startPercent, // x position (percentage)
        visualRow, // y position (collision-free visual row)
        durationPercent, // width (percentage of trace)
        span.durationMs, // actual duration in ms
      ],
      itemStyle: {
        color: getOrSetServiceColor(span.resolvedIdentity) || "#9CA3AF",
        borderColor: isSelected ? "#2563EB" : span.hasError ? "#EF4444" : "#ffffff",
        borderWidth: isSelected ? 3 : span.hasError ? 2 : 1,
      },
      emphasis: {
        itemStyle: {
          borderColor: "#2563EB",
          borderWidth: 3,
          shadowBlur: 10,
          shadowColor: "rgba(37, 99, 235, 0.5)",
        },
      },
      spanData: span,
    });
  });

  return { data, maxRow };
});

const chartOptions = computed(() => {
  const { data, maxRow } = flameGraphDataAndDepth.value;

  return {
    tooltip: {
      trigger: "item",
      backgroundColor: tokenColor("--color-flame-tooltip-bg"),
      borderColor: "transparent",
      textStyle: {
        color: "#ffffff",
        fontSize: 12,
      },
      formatter: (params: any) => {
        const span = params.data.spanData as EnrichedSpan;
        const percentage = ((span.durationMs / props.traceDuration) * 100).toFixed(2);
        const eventCount = normalizeSpanEvents(span.events, eventTimestampField.value).length;

        return `
          <div style="padding: 0.25rem 0;">
            <div style="font-weight: bold; margin-bottom: 0.375rem;">${escapeHtml(span.operationName)}</div>
            <div style="font-size: var(--text-2xs); line-height: 1.6;">
              <div style="display: flex; justify-content: space-between; gap: 1rem;">
                <span class="text-flame-tooltip-label">${t("traces.flameGraphView.service")}</span>
                <span>${escapeHtml(span.serviceName)}</span>
              </div>
              <div style="display: flex; justify-content: space-between; gap: 1rem;">
                <span class="text-flame-tooltip-label">${t("traces.flameGraphView.duration")}</span>
                <span>${formatDuration(span.durationMs)}</span>
              </div>
              <div style="display: flex; justify-content: space-between; gap: 1rem;">
                <span class="text-flame-tooltip-label">${t("traces.flameGraphView.percentOfTrace")}</span>
                <span>${percentage}%</span>
              </div>
              ${span.hasError ? `<div class="text-flame-tooltip-error mt-1">${t("traces.flameGraphView.hasErrors")}</div>` : ""}
              ${
                eventCount
                  ? `<div class="mt-1">${escapeHtml(
                      eventCount === 1
                        ? t("traces.spanEventCount", { count: eventCount })
                        : t("traces.spanEventCountPlural", { count: eventCount }),
                    )}</div>`
                  : ""
              }
            </div>
          </div>
        `;
      },
    },
    grid: {
      left: 10,
      right: 10,
      top: 10,
      bottom: 10,
      containLabel: false,
      height: maxRow > 0 ? maxRow * (BLOCK_HEIGHT + BLOCK_PADDING) + BLOCK_HEIGHT : BLOCK_HEIGHT,
    },
    xAxis: {
      type: "value",
      min: viewRange.value.min,
      max: viewRange.value.max,
      show: false,
    },
    yAxis: {
      type: "value",
      min: 0,
      max: 100,
      inverse: true,
      show: false,
    },
    series: [
      {
        type: "custom",
        renderItem: (params: any, api: any) => {
          const startX = api.value(0); // start percentage
          const depth = api.value(1); // depth level
          const width = api.value(2); // width percentage

          const point1 = api.coord([startX, 0]);
          const point2 = api.coord([startX + width, 0]);

          const fullX = point1[0];
          const y = ROW_ORIGIN_Y + depth * (BLOCK_HEIGHT + BLOCK_PADDING);
          const fullWidth = Math.max(point2[0] - point1[0], MIN_BLOCK_WIDTH);

          // The series is not clipped (markers overhang the grid), so cut blocks at a zoomed-in edge by hand.
          const { x, width: rectWidth } = clipToVisibleRange(fullX, fullWidth, params.coordSys);
          if (rectWidth <= 0) return null;

          const blockWidth = Math.max(rectWidth, MIN_BLOCK_WIDTH);
          const span = data[params.dataIndex].spanData;

          // Markers are children of the block's own group, so they share its
          // coordinate system and cannot drift from it. They are `silent` —
          // hover and click stay on the block, and per-event precision lives in
          // the sidebar mini-timeline.
          const markerShapes = buildSpanEventMarkers(span, fullWidth)
            .map((marker) => ({
              marker,
              markerX: marker.isFlag ? x : fullX + (fullWidth * marker.left) / 100,
            }))
            .filter(({ markerX }) => markerX >= x && markerX <= x + blockWidth)
            .map(({ marker, markerX }) => ({
              type: "rect",
              shape: {
                x: markerX,
                y: y - MARKER_OVERHANG_PX,
                // 3px matches the DOM surfaces' `w-0.75` tick; the wider flag stays distinct from a positioned marker.
                width: marker.isFlag ? MARKER_FLAG_WIDTH_PX : MARKER_WIDTH_PX,
                height: BLOCK_HEIGHT + 2 * MARKER_OVERHANG_PX,
                r: 1,
              },
              style: {
                fill: severityColor(marker.severity),
              },
              silent: true,
            }));

          const spanRect = {
            type: "rect",
            shape: {
              x,
              y,
              width: blockWidth,
              height: BLOCK_HEIGHT,
              r: 2,
            },
            style: api.style({
              fill: data[params.dataIndex].itemStyle.color,
              stroke: data[params.dataIndex].itemStyle.borderColor,
              lineWidth: data[params.dataIndex].itemStyle.borderWidth,
            }),
            emphasis: {
              style: {
                stroke: data[params.dataIndex].emphasis.itemStyle.borderColor,
                lineWidth: data[params.dataIndex].emphasis.itemStyle.borderWidth,
                shadowBlur: data[params.dataIndex].emphasis.itemStyle.shadowBlur,
                shadowColor: data[params.dataIndex].emphasis.itemStyle.shadowColor,
              },
            },
            textContent:
              rectWidth > 40
                ? {
                    type: "text",
                    style: {
                      text: data[params.dataIndex].spanData.operationName,
                      fill:
                        getContrastTextColor(data[params.dataIndex].itemStyle.color) === "black"
                          ? "#000000"
                          : "#ffffff",
                      font: "0.6875rem Inter, sans-serif",
                      overflow: "truncate",
                      width: rectWidth - 8,
                    },
                  }
                : null,
            textConfig: {
              position: "inside",
              distance: 4,
            },
          };

          return markerShapes.length
            ? { type: "group", children: [spanRect, ...markerShapes] }
            : spanRect;
        },
        data,
      },
    ],
  };
});

const chartData = computed(() => ({
  options: chartOptions.value,
  notMerge: false,
  lazyUpdate: true,
}));

// Height of the chart canvas — enough to show all rows without clipping
const chartContentHeight = computed(() => {
  const { maxRow } = flameGraphDataAndDepth.value;
  const gridH = maxRow > 0 ? maxRow * (BLOCK_HEIGHT + BLOCK_PADDING) + BLOCK_HEIGHT : BLOCK_HEIGHT;
  return gridH + 20; // 20 = grid.top(10) + grid.bottom(10)
});

// Cursor line handler
const handleChartMouseMove = (event: any) => {
  if (!hasData.value) return;

  const rect = event.currentTarget.getBoundingClientRect();
  const offsetX = event.clientX - rect.left;
  const gridWidth = rect.width - GRID_LEFT - GRID_RIGHT;
  const fraction = Math.max(0, Math.min(1, (offsetX - GRID_LEFT) / gridWidth));

  cursorX.value = offsetX;
  cursorTimeLabel.value = formatDuration(viewFractionToTrace(fraction) * props.traceDuration);
  cursorVisible.value = true;
};

// Scroll the chart to make a span visible
const scrollToSpan = (spanId: string) => {
  const row = visualLayout.value.rowMap.get(spanId);
  if (row === undefined || !chartScrollRef.value) return;
  const yPos = ROW_ORIGIN_Y + row * (BLOCK_HEIGHT + BLOCK_PADDING);
  chartScrollRef.value.scrollTop = yPos;
};

// Handle click events from ChartRenderer
const handleChartClick = (params: any) => {
  if (params.data?.spanData) {
    emit("select-span", params.data.spanData.span_id);
    sidebarVisible.value = true;
    nextTick(() => scrollToSpan(params.data.spanData.span_id));
  }
};

// Close the bottom sidebar
const closeSidebar = () => {
  sidebarVisible.value = false;
  emit("close");
};

// Handle span selection from within the sidebar (e.g., clicking a link)
const handleSelectSpan = (spanId: string) => {
  nextTick(() => scrollToSpan(spanId));
  emit("select-span", spanId);
};

// Watch for external selectedSpanId clear (e.g., closeSidebar in parent)
watch(
  () => props.selectedSpanId,
  (newVal) => {
    if (!newVal) {
      sidebarVisible.value = false;
      return;
    }
    revealSpan(newVal);
  },
);

// Resizer is now handled by useResizer composable
</script>
