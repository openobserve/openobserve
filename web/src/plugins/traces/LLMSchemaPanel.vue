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
      <div
        v-if="isStopped"
        class="flex h-full items-center justify-center"
        data-test="llm-panel-cancelled"
      >
        <OEmptyState
          size="inline"
          icon="bar-chart"
          :title="t('emptyState.searchCancelled.title')"
          :backdrop="false"
        />
      </div>
      <PanelSchemaRenderer
        v-else-if="chartData"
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
        :class="[
          panel.drill ? 'cursor-pointer' : '',
          { invisible: shownView && !page.fits(shownView) },
        ]"
        @last-triggered-at-update="askedView = view"
        @metadata-update="onRead"
        @loading-state-change="onLoading"
        @is-partial-data-update="onPartial"
        @load-ended-without-fetch="onRestored"
        :width="6"
        :height="6"
      />
    </div>
  </LLMPanelCard>
</template>

<script lang="ts" setup>
import { computed, ref, shallowRef, watch } from "vue";
import { useStore } from "vuex";
import { useI18nTyped } from "@/types/i18n";
import PanelSchemaRenderer from "@/components/dashboards/PanelSchemaRenderer.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import LLMPanelCard from "./LLMPanelCard.vue";
import { type LLMPanelDef, renderPanelSql } from "./config/llmInsightsPanels";
import { buildLLMPanelSchema } from "./llmPanelSchema";
import { getUTCTimestampFromZonedTimestamp } from "@/utils/dashboard/dateTimeUtils";
import CreateAlertAction from "@/components/alerts/CreateAlertAction.vue";
import { buildAiPrefill } from "@/utils/alerts/prefill/fromAi";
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
}

const props = defineProps<Props>();
const emit = defineEmits<{ (e: "drill", drill: LLMPanelDrill): void }>();

const buildAlert = () =>
  buildAiPrefill({ kind: props.panel.alert!, stream: props.view.stream, agent: props.alertAgent });
const store = useStore();

const page = useInsightsLoad();
let askedView = props.view;
// The view of the chart on screen.
const shownView = shallowRef<InsightsView | null>(null);

/** The renderer replaces its chart, and names the range of the new one: a cached chart keeps its own. */
function onRead(chart: { queries?: { startTime: number; endTime: number }[] } | null) {
  const { startTime, endTime } = chart?.queries?.[0] ?? askedView;
  shownView.value = { ...askedView, startTime, endTime };
  // A run that replaces another starts with `loading` still set, so its first sign is the metadata it clears.
  if (answer === "asked") answer = "reading";
}

let answer: "asked" | "reading" | "landed" = "asked";
// The rows are not all of the answer: the run still reads, or its stream ended early.
let isCutShort = false;
/** Only a run that started since `view` was asked for can answer it, not the end of the one before. */
function onLoading(isLoading: boolean) {
  if (isLoading) answer = "reading";
  else if (answer === "reading") answer = "landed";
}
function onPartial(isPartial: boolean) {
  isCutShort = isPartial;
}
function onRestored(isShown: boolean) {
  if (isShown) answer = "landed";
}

// Unmounts the renderer, which stops its search or its wait to become visible. Set from the start for a chart
// that mounts after a Cancel, whose search the header could not stop.
const isStopped = ref(page.isStopped());
watch(
  () => props.view,
  () => {
    answer = "asked";
    isStopped.value = false;
  },
);
page.onEnd(() => {
  if (answer === "landed" && !isCutShort) return;
  isStopped.value = true;
  isCutShort = false;
});

// Chart times are shifted into the viewer's timezone.
function onChartClick(params: any) {
  const { panel } = props;
  const view = shownView.value;
  if (!panel.drill || !params || !view) return;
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
// (Decision D8). No `pickInterval` needed.
const sql = computed(() => {
  const autoBucketSql = props.panel.query.sql.replace(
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
