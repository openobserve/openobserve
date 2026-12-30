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

<!--
  LLMSchemaPanel — renders one LLM Insights trend panel through the shared
  dashboards `PanelSchemaRenderer`. Drop-in alternative to `LLMTrendPanel`
  for panel types that map cleanly to a dashboard chart (see
  `llmPanelSchema.ts → TYPE_MAP`). Inherits dashboard timezone, tooltips,
  axes, legends, units and lazy-loading for free.

  The card chrome (title + border) matches LLMTrendPanel so the two
  renderers look identical side by side during the incremental migration.
-->
<template>
  <LLMPanelCard :title="displayTitle">
    <template v-if="panel.alert" #actions>
      <CreateAlertAction
        variant="icon"
        source="ai"
        :build="buildAlert"
        :data-test="`llm-panel-create-alert-${panel.id}`"
      />
    </template>
    <!-- h-55 matches LLMTrendPanel's chart height (13.75rem) so the converted
         panel lines up with the legacy ones in the same grid row. The renderer
         needs an explicit full size to fill the box — without it the echarts
         canvas collapses to a sliver. -->
    <div class="llm-schema-panel__body relative h-55 w-full">
      <PanelSchemaRenderer
        v-if="chartData && decided"
        v-show="!pending"
        class="llm-schema-panel__renderer h-full w-full"
        :panelSchema="chartData"
        :selectedTimeObj="selectedTimeObj"
        :variablesData="{}"
        :dashboardId="dashboardId"
        :folderId="folderId"
        searchType="dashboards"
        :allowAnnotationsAPI="false"
        :allowDrilldown="false"
        @chart-click="onChartClick"
        :class="[panel.drill ? 'cursor-pointer' : '', { invisible: isStale }]"
        @last-triggered-at-update="askedView = view"
        @metadata-update="onRead"
        @result-metadata-update="onResultMetadata"
        @loading-state-change="onLoading"
        @is-partial-data-update="onPartial"
        @load-ended-without-fetch="(isShown: boolean) => isShown && land()"
        @series-data-update="onDrawn"
        @error="onError"
        :width="6"
        :height="6"
      />
      <div v-if="isWaiting" class="absolute inset-0 p-2" data-test="llm-panel-pending">
        <OSkeleton type="rect" class="rounded-default h-full w-full" />
      </div>
      <div
        v-else-if="isStale || !decided"
        class="absolute inset-0 flex items-center justify-center"
        data-test="llm-panel-cancelled"
      >
        <OEmptyState
          size="inline"
          icon="bar-chart"
          :title="t('emptyState.searchCancelled.title')"
          :backdrop="false"
        />
      </div>
    </div>
  </LLMPanelCard>
</template>

<script lang="ts" setup>
import { computed, provide, ref, shallowRef, watch } from "vue";
import { useStore } from "vuex";
import { useI18nTyped } from "@/types/i18n";
import PanelSchemaRenderer from "@/components/dashboards/PanelSchemaRenderer.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import LLMPanelCard from "./LLMPanelCard.vue";
import { type LLMPanelDef, renderPanelSql } from "./config/llmInsightsPanels";
import { buildLLMPanelSchema } from "./llmPanelSchema";
import { getUTCTimestampFromZonedTimestamp } from "@/utils/dashboard/dateTimeUtils";
import CreateAlertAction from "@/components/alerts/CreateAlertAction.vue";
import { buildAiPrefill } from "@/utils/alerts/prefill/fromAi";
import { PANEL_CACHE_WHOLE_ONLY } from "@/composables/dashboard/panelCacheWholeOnly";
import { isMarkedPartial } from "@/utils/dashboard/panelDiagnostics";
import { useInsightsLoad, type InsightsView } from "./composables/useInsightsLoad";
import type { LLMPanelDrill } from "./llmInsightsDrill";

interface Props {
  panel: LLMPanelDef;
  /** What the page asks this panel for. */
  view: InsightsView;
  // Panel-cache identity, forwarded to PanelSchemaRenderer. The dashboards
  // engine restores a panel's result from its IndexedDB cache on mount (keyed
  // `folderId:dashboardId:panelId`) and skips the query when it hits — but the
  // cache is a no-op unless all three ids are non-empty. We feed a synthetic,
  // scoped pair (panelId comes from the schema's `llm-<id>`) so LLM Insights
  // reuses that same mechanism. See LLMInsightsDashboard for how they're built.
  dashboardId?: string;
  folderId?: string;
  /** The agent in scope, for "Create alert" (none = every agent on the stream). */
  alertAgent?: string | null;
  /** The page has not decided the next view: a chart already drawn stays mounted, none is started. */
  pending?: boolean;
}

const props = defineProps<Props>();
const emit = defineEmits<{ (e: "drill", drill: LLMPanelDrill): void }>();

const page = useInsightsLoad();
// As every other part of the page: a partial answer is asked for again on return.
provide(PANEL_CACHE_WHOLE_ONLY, true);
// Until the page first decides, `view` still describes an older selection, whose query must not be sent.
const decided = ref(false);
// A chart stopped by a Cancel, or first mounted after one, starts with the view the next load commits.
const cancelledView = shallowRef(page.isStopped() ? props.view : null);
const isAsked = () => page.fits(props.view) && props.view !== cancelledView.value;
watch(
  () => !props.pending && isAsked(),
  (isDecided) => {
    if (isDecided) decided.value = true;
  },
  { immediate: true },
);

const buildAlert = () =>
  buildAiPrefill({ kind: props.panel.alert!, stream: props.view.stream, agent: props.alertAgent });
const store = useStore();

let askedView = props.view;
/** Rows the renderer read, with their own range. */
interface ReadRows {
  view: InsightsView;
  /** Their run ended with all that the server sent. */
  isWhole: boolean;
  /** The server marked them as only a part of the answer. */
  isMarked?: boolean;
}
// The rows being read: the chart keeps its last result until they are drawn.
let read: ReadRows = { view: props.view, isWhole: false };
let isReading = false;
/** The chart on screen. "mixed": the first rows of one view laid over the chart of another. */
interface DrawnChart {
  rows: ReadRows;
  status: "ok" | "failed" | "mixed";
}
const drawn = shallowRef<DrawnChart | null>(null);
const isStale = computed(
  () => !!drawn.value && (drawn.value.status === "mixed" || !page.fits(drawn.value.rows.view)),
);
// The chart of what the page names is on its way.
const isWaiting = computed(
  () => props.pending || ((isStale.value || !decided.value) && (page.isLoading() || isAsked())),
);

/** The renderer reads other rows, and names their range: a cached chart keeps its own. */
function onRead(chart: { queries?: { startTime: number; endTime: number }[] } | null) {
  const { startTime, endTime } = chart?.queries?.[0] ?? askedView;
  read = {
    ...read,
    view: { ...askedView, startTime, endTime },
    isWhole: answer === "landed" && read.isWhole,
  };
  // A run that replaces another starts with `loading` still set, so its first sign is the metadata it clears.
  if (answer === "asked") answer = "reading";
}

/** The renderer replaced its chart. While it still reads, it lays the new rows over the chart before them. */
function onDrawn() {
  const before = drawn.value;
  const isOver = !!before && (before.status !== "ok" || before.rows.view.key !== read.view.key);
  drawn.value = { rows: read, status: isReading && isOver ? "mixed" : "ok" };
}

function onError(error: { message?: string } | null) {
  const rows = { view: askedView, isWhole: false };
  if (error?.message) drawn.value = { rows, status: "failed" };
  // A retry takes the message away and uncovers the chart before it, of whatever view.
  else if (drawn.value?.status === "failed") drawn.value = { ...drawn.value, status: "mixed" };
}

let answer: "asked" | "reading" | "landed" = "asked";
let isPartial = false;
let isMarked = false;
function land() {
  answer = "landed";
  read.isWhole = !isPartial;
  read.isMarked = isMarked;
}
/** A new load clears this while the rows before it still show, so only the end of a run counts for its rows. */
function onPartial(isPartialNow: boolean) {
  isPartial = isPartialNow;
  if (answer === "landed") land();
}
function onResultMetadata(resultMetaData: unknown) {
  isMarked = isMarkedPartial(resultMetaData);
  if (answer === "landed") land();
}
/** Only a run that started since `view` was asked for can answer it, not the end of the one before. */
function onLoading(isLoading: boolean) {
  isReading = isLoading;
  if (isLoading) answer = "reading";
  else if (answer === "reading") land();
}

watch(
  () => props.view,
  () => (answer = "asked"),
);
// The page's Cancel unmounts the renderer, which stops its search or its wait to become visible.
page.onEnd(() => {
  if (answer === "landed" && read.isWhole && !props.pending) return;
  isPartial = false;
  decided.value = false;
  drawn.value = null;
  cancelledView.value = props.view;
});

// Chart times are shifted into the viewer's timezone.
function onChartClick(params: any) {
  const { panel } = props;
  if (!panel.drill || !params || drawn.value?.status !== "ok") return;
  const { view, isWhole, isMarked: isPart } = drawn.value.rows;
  if (!isWhole || isPart) return;
  if (panel.type === "horizontal-bar") {
    emit("drill", { panel, series: String(params.name ?? ""), atMicros: null, view });
    return;
  }
  const x = Array.isArray(params.value) ? params.value[0] : params.name;
  const ms = typeof x === "number" ? x : Date.parse(String(x));
  emit("drill", {
    panel,
    view,
    series: params.seriesName ?? null,
    atMicros: Number.isFinite(ms)
      ? getUTCTimestampFromZonedTimestamp(ms, store.state.timezone || "UTC")
      : null,
  });
}

const { t } = useI18nTyped();

// Panel defs are a plain config module with no i18n context, so they carry keys.
const displayTitle = computed(() => t(props.panel.titleKey));

// Fully-rendered SQL: stream substituted, agent predicate spliced. We swap the
// templated `histogram(_timestamp, '{{interval}}')` for the auto-bucketing
// `histogram(_timestamp)` so the dashboard engine re-buckets to the selected
// time range itself — the explicit interval that the legacy LLMTrendPanel needs
// (for its client-side zero-fill grid) is redundant and over-constraining here
// (Decision D8).
const sql = computed(() => {
  const { sql: plainSql, agentOnlySql } = props.panel.query;
  const template = (props.view.includeAgentOnly && agentOnlySql) || plainSql;
  const autoBucketSql = template.replace(
    /histogram\((_timestamp|first_ts),\s*'\{\{interval\}\}'\)/g,
    "histogram($1)",
  );
  let rendered = renderPanelSql(autoBucketSql, {
    stream: props.view.stream,
    startTime: props.view.startTime,
    endTime: props.view.endTime,
    interval: "",
    agentFilter: props.view.scope,
    unattributedLabel: t("llmAttribution.unattributed"),
  });

  // Bar panels declare a top-N cap (the legacy renderer sliced client-side).
  // The query is ordered DESC, so a trailing LIMIT yields the top N. Only add
  // it when the template doesn't already carry one.
  if (props.panel.limit && !/\blimit\b/i.test(rendered)) {
    rendered = `${rendered} LIMIT ${props.panel.limit}`;
  }
  return rendered;
});

const chartData = computed(() =>
  props.view.stream
    ? buildLLMPanelSchema({
        panel: props.panel,
        sql: sql.value,
        stream: props.view.stream,
        t,
      })
    : null,
);

// The dashboard pipeline carries timestamps as `new Date(microseconds)` — the
// µs value is passed straight into `new Date()` (a nominally far-future Date)
// so that `.getTime()` round-trips the *microsecond* count the search backend
// expects. Do NOT divide by 1000: that yields a correct-looking Date whose
// getTime() is in ms, which the backend then misreads as µs (→ a 1970 window
// → empty results). Matches how PreviewAlert / dashboards build selectedTimeObj.
const selectedTimeObj = computed(() => {
  const { startTime, endTime, refreshKey } = props.view;
  return {
    start_time: new Date(startTime),
    end_time: new Date(endTime),
    ...(refreshKey ? { refreshKey } : {}),
  };
});
</script>
