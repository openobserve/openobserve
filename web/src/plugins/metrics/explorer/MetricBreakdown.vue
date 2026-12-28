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
  <div class="flex min-h-0 flex-col gap-3" data-test="metrics-breakdown">
    <template v-if="!labels.length && labelsPending">
      <div class="flex min-h-6 items-center">
        <p class="text-text-secondary text-xs">
          {{ t("metrics.explorer.detail.breakdown.selectHint") }}
        </p>
      </div>
      <div class="relative" aria-busy="true" data-test="metrics-breakdown-pending">
        <div class="pointer-events-none absolute inset-x-0 top-0 isolate h-0.5">
          <LoadingProgress
            :loading="true"
            :loading-progress-percentage="0"
            indeterminate
            :label="chartsLoadingLabel"
            data-test="metrics-progress-line"
          />
        </div>
        <div
          class="grid grid-cols-3 gap-3 max-lg:grid-cols-2 max-md:grid-cols-1 md:@max-4xl/page:grid-cols-2"
        >
          <div
            v-for="slot in PENDING_TILES"
            :key="slot"
            class="border-border-default rounded-surface flex h-56 flex-col overflow-hidden border"
          >
            <PanelBar class="min-w-0 gap-2">
              <OSkeleton type="text" animation="none" class="h-3 w-24" aria-hidden="true" />
            </PanelBar>
            <div class="min-h-0 flex-1"><PanelChartPlaceholder /></div>
          </div>
        </div>
      </div>
    </template>

    <OEmptyState
      v-else-if="!labels.length"
      size="inline"
      icon="label"
      :title="t('metrics.explorer.detail.breakdown.noLabels')"
      data-test="metrics-breakdown-no-labels"
    />

    <template v-else-if="activeLabel">
      <div class="flex min-w-0 items-center gap-3">
        <OButton
          variant="ghost"
          size="sm"
          icon-left="arrow-back"
          class="shrink-0"
          data-test="metrics-breakdown-back"
          @click="$emit('update:selectedLabel', null)"
        >
          {{ t("metrics.explorer.detail.breakdown.allLabels") }}
        </OButton>
      </div>

      <MetricOverlayKey
        v-if="showOverlayKey"
        class="mb-1.5 md:hidden"
        :period="compare?.periodAsStr ?? null"
        :period-empty="focused.periodEmpty"
        :forecast="!!focused.forecastDrawn"
        data-test="metrics-breakdown-overlay-key-phone"
      />
      <MetricChartTile
        ref="focusedTile"
        :class="heatmap ? 'min-h-60' : 'h-60'"
        parent-reports-failures
        :retry-token="retryToken"
        @busy="(on: boolean) => (focusedBusy = on)"
        :queries="heatmap ? heatmapQueries : focusedQueries"
        :chart-type="chartType"
        :unit="unit"
        :color="color"
        :time-range="timeRange"
        :run-query="heatmap ? runHeatmapQuery : runQuery"
        legend
        allow-alert-creation
        :compare="compare"
        :forecast="forecast"
        :step-seconds="stepSeconds"
        data-test="metrics-breakdown-chart"
        @results="focused = $event"
        @failed="(failure: TileFailure | null) => (focusedFailure = failure)"
      >
        <template #header>
          <span class="truncate">{{ focusedTitle }}</span>
          <OTag
            v-if="topkByLabel[activeLabel] || (heatmap && heatmapStats.size > TOPK)"
            variant="default-outline"
            size="sm"
            class="shrink-0"
            data-test="metrics-breakdown-topk"
            >{{ t("metrics.explorer.detail.breakdown.topk", { count: TOPK }) }}</OTag
          >
          <MetricOverlayKey
            v-if="showOverlayKey"
            class="shrink-0 max-md:hidden"
            :period="compare?.periodAsStr ?? null"
            :period-empty="focused.periodEmpty"
            :forecast="!!focused.forecastDrawn"
            data-test="metrics-breakdown-overlay-key"
          />
          <div class="flex-1" />
          <!-- Only once the chart has drawn: the panel's decimals come from its values. -->
          <OTooltip v-if="dashboardsLocked" :content="dashboardsLockedReason">
            <span class="inline-flex shrink-0">
              <OButton
                variant="ghost"
                size="xs"
                disabled
                data-test="metrics-breakdown-add-to-dashboard"
              >
                <template #icon-left>
                  <OIcon
                    name="lock"
                    class="lock-chip"
                    size="sm"
                    data-test="metrics-breakdown-add-to-dashboard-lock"
                  />
                </template>
                {{ t("metrics.explorer.detail.breakdown.addToDashboard") }}
              </OButton>
            </span>
          </OTooltip>
          <OButton
            v-else
            variant="ghost"
            size="xs"
            icon-left="dashboard-customize"
            class="shrink-0"
            :disabled="focused.status !== 'done' || (heatmap && selectedValue === null)"
            data-test="metrics-breakdown-add-to-dashboard"
            @click="openAddToDashboard"
          >
            {{ t("metrics.explorer.detail.breakdown.addToDashboard") }}
          </OButton>
        </template>
        <template v-if="heatmap" #chart="{ timeRange: drawnRange, onRenderError }">
          <div class="flex flex-col gap-2 p-2">
            <div
              v-for="value in heatmapValues"
              :key="value"
              class="rounded-default flex h-44 flex-col border"
              :class="value === selectedValue ? 'border-primary' : 'border-transparent'"
              :data-selected="value === selectedValue"
              :data-test="`metrics-breakdown-heatmap-${value}`"
            >
              <span class="text-2xs text-text-secondary truncate px-1 font-mono" :title="value">{{
                value
              }}</span>
              <div class="min-h-0 flex-1">
                <MetricCardChart
                  :results="[heatmapResponses.get(value)]"
                  :queries="heatmapQueries ?? []"
                  chart-type="heatmap"
                  :unit="o2HeatmapUnit.unit"
                  :unit-custom="o2HeatmapUnit.unitCustom ?? undefined"
                  :bucket-unit="o2BucketUnit.unit ?? undefined"
                  :bucket-unit-custom="o2BucketUnit.unitCustom ?? undefined"
                  :visual-map-range="heatmapRange"
                  :decimals="heatmapDecimals"
                  :color="color"
                  :time-range="drawnRange"
                  @error="onRenderError"
                />
              </div>
            </div>
          </div>
        </template>
      </MetricChartTile>

      <section
        class="border-border-default rounded-surface flex flex-col overflow-hidden border"
        data-test="metrics-breakdown-values"
      >
        <PanelBar class="min-w-0 gap-2">
          <span class="truncate">{{
            t("metrics.explorer.detail.breakdown.valuesOf", { label: activeLabel })
          }}</span>
          <span
            v-if="distinctText(activeLabel)"
            class="text-2xs text-text-secondary shrink-0 font-normal tabular-nums"
            :data-test="`metrics-breakdown-distinct-${activeLabel}`"
            >{{ distinctText(activeLabel) }}</span
          >
          <div class="flex-1" />
          <OToggleGroup
            v-if="!heatmap"
            v-model="rowSortModel"
            type="single"
            class="shrink-0"
            data-test="metrics-breakdown-sort"
          >
            <OToggleGroupItem
              value="avg"
              size="xs"
              :title="t('metrics.explorer.detail.breakdown.sortAvgTitle')"
              data-test="metrics-breakdown-sort-avg"
              >{{ t("metrics.explorer.detail.breakdown.sortAvg") }}</OToggleGroupItem
            >
            <OToggleGroupItem
              value="outlying"
              size="xs"
              :title="t('metrics.explorer.detail.breakdown.sortOutlyingTitle')"
              data-test="metrics-breakdown-sort-outlying"
              >{{ t("metrics.explorer.detail.breakdown.sortOutlying") }}</OToggleGroupItem
            >
          </OToggleGroup>
        </PanelBar>

        <div class="p-2">
          <OBanner
            v-if="activeValues.status === 'error'"
            variant="error-soft"
            dense
            inline-actions
            :content="
              t('metrics.explorer.detail.breakdown.countsFailed', {
                error: raw(activeValues.error),
              })
            "
            data-test="metrics-breakdown-values-error"
          >
            <template #actions>
              <OButton
                variant="ghost-primary"
                size="xs"
                data-test="metrics-breakdown-values-retry"
                @click="retryCounts"
              >
                {{ t("metrics.explorer.retry") }}
              </OButton>
            </template>
          </OBanner>

          <OSkeleton
            v-else-if="activeValues.status === 'loading'"
            class="h-16"
            animation="wave"
            data-test="metrics-breakdown-values-loading"
          />

          <p
            v-else-if="!rows.length"
            class="text-text-secondary px-1 text-xs"
            data-test="metrics-breakdown-values-empty"
          >
            {{ t("metrics.explorer.noData") }}
          </p>

          <OTable
            v-else
            :data="rows"
            :columns="columns"
            row-key="value"
            :frame="false"
            :fill-height="false"
            pagination="none"
            sorting="none"
            :show-global-filter="false"
            dense
            :key="heatmap ? 'heatmap' : 'line'"
            :row-class="heatmap ? heatmapRowClass : undefined"
            data-test="metrics-breakdown-table"
            v-on="heatmap ? { rowClick: pickRow } : {}"
            @row-mouseenter="(row) => highlight(row, 'highlight')"
            @row-mouseleave="(row) => highlight(row, 'downplay')"
          >
            <template #cell-value="{ row }">
              <div class="flex min-w-0 items-center gap-1">
                <span
                  class="text-text-body block truncate font-mono text-xs"
                  :title="row.value"
                  :data-test="`metrics-breakdown-value-${activeLabel}-${row.value}`"
                  >{{ row.value }}</span
                >
                <OTag
                  v-if="row.outlier"
                  variant="warning-outline"
                  size="sm"
                  class="shrink-0"
                  :data-test="`metrics-breakdown-outlier-${activeLabel}-${row.value}`"
                  >{{ t("metrics.explorer.detail.breakdown.outlier") }}</OTag
                >
              </div>
            </template>

            <template #cell-trend="{ row }">
              <div :data-test="`metrics-breakdown-trend-${activeLabel}-${row.value}`">
                <OSkeleton
                  v-if="statsLoading"
                  class="h-3 w-full"
                  data-test="metrics-breakdown-stat-loading"
                />
                <!-- Inline, not OSparkline: it has no colour prop, and the line must match its series. -->
                <svg
                  v-else-if="row.trend"
                  viewBox="0 0 100 24"
                  preserveAspectRatio="none"
                  class="text-text-secondary block h-5 w-full"
                  aria-hidden="true"
                >
                  <path
                    :d="row.trend"
                    fill="none"
                    :stroke="row.color ?? 'currentColor'"
                    stroke-width="1.5"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                    vector-effect="non-scaling-stroke"
                  />
                </svg>
                <OValue v-else-if="!statsFailed" state="none" class="text-xs" />
              </div>
            </template>

            <template v-for="stat in STAT_COLUMNS" :key="stat" #[`cell-${stat}`]="{ row }">
              <span
                class="text-text-body block text-xs tabular-nums"
                :data-test="`metrics-breakdown-${stat}-${activeLabel}-${row.value}`"
              >
                <OValue
                  v-if="!statsFailed"
                  :state="statsLoading ? 'loading' : row[stat] == null ? 'none' : 'value'"
                  :value="row[stat]"
                  class="ms-auto"
                  :data-test="statsLoading ? 'metrics-breakdown-stat-loading' : undefined"
                />
              </span>
            </template>

            <template #cell-actions="{ row }">
              <div class="flex items-center justify-end gap-1">
                <AiEntryButton v-bind="seriesDoor(row, 'explain')" appearance="toolbar-icon" />
                <AiEntryButton v-bind="seriesDoor(row, 'add_to_chat')" appearance="toolbar-icon" />
                <OButton
                  variant="ghost"
                  size="icon-xs"
                  icon-left="add-circle-outline"
                  :aria-label="
                    t('metrics.explorer.detail.breakdown.addToFilterAria', {
                      label: activeLabel,
                      value: row.value,
                    })
                  "
                  :data-test="`metrics-breakdown-add-${activeLabel}-${row.value}`"
                  @click="addFilter(activeLabel, row.value, '=')"
                >
                  <OTooltip :content="t('metrics.explorer.detail.breakdown.addToFilter')" />
                </OButton>
                <OButton
                  variant="ghost"
                  size="icon-xs"
                  icon-left="block"
                  :aria-label="
                    t('metrics.explorer.detail.breakdown.excludeAria', {
                      label: activeLabel,
                      value: row.value,
                    })
                  "
                  :data-test="`metrics-breakdown-exclude-${activeLabel}-${row.value}`"
                  @click="addFilter(activeLabel, row.value, '!=')"
                >
                  <OTooltip :content="t('metrics.explorer.detail.breakdown.exclude')" />
                </OButton>
              </div>
            </template>
          </OTable>
        </div>
      </section>
    </template>

    <template v-else>
      <OBanner
        v-if="headError"
        variant="error-soft"
        dense
        inline-actions
        :content="t('metrics.explorer.detail.breakdown.countsFailed', { error: raw(headError) })"
        data-test="metrics-breakdown-counts-error"
      >
        <template #actions>
          <OButton
            variant="ghost-primary"
            size="xs"
            data-test="metrics-breakdown-counts-retry"
            @click="retryCounts"
          >
            {{ t("metrics.explorer.retry") }}
          </OButton>
        </template>
      </OBanner>

      <div class="flex min-h-6 items-center">
        <p class="text-text-secondary text-xs">
          {{ t("metrics.explorer.detail.breakdown.selectHint") }}
        </p>
      </div>

      <div class="relative" :aria-busy="gridBusy ? 'true' : undefined">
        <div
          class="grid grid-cols-3 gap-3 max-lg:grid-cols-2 max-md:grid-cols-1 md:@max-4xl/page:grid-cols-2"
          data-test="metrics-breakdown-grid"
        >
          <MetricChartTile
            v-for="label in labels"
            :key="label"
            class="hover:border-primary h-56 cursor-pointer"
            parent-reports-failures
            :retry-token="retryToken"
            @busy="(on: boolean) => onTileBusy(label, on)"
            @failed="(failure: TileFailure | null) => onTileFailed(label, failure)"
            :queries="queriesByLabel[label]"
            :chart-type="chartType"
            :unit="unit"
            :color="color"
            :time-range="timeRange"
            :step-seconds="stepSeconds"
            :run-query="runQuery"
            :data-test="`metrics-breakdown-card-${label}`"
            @select="select(label)"
          >
            <template #header>
              <span class="min-w-0 truncate font-mono" :title="label">{{
                heatmap ? titleOf(label) : label
              }}</span>
              <span
                v-if="distinctText(label)"
                class="text-2xs text-text-secondary shrink-0 font-normal tabular-nums"
                :data-test="`metrics-breakdown-distinct-${label}`"
                >{{ distinctText(label) }}</span
              >
              <OTag
                v-if="topkByLabel[label]"
                variant="default-outline"
                size="sm"
                class="shrink-0"
                :data-test="`metrics-breakdown-topk-${label}`"
                >{{ t("metrics.explorer.detail.breakdown.topk", { count: TOPK }) }}</OTag
              >
              <div class="flex-1" />
              <OButton
                variant="ghost-primary"
                size="xs"
                icon-left="open-in-full"
                class="shrink-0"
                :aria-label="t('metrics.explorer.detail.breakdown.drillDownAria', { label })"
                :data-test="`metrics-breakdown-select-${label}`"
                @click.stop="select(label)"
              >
                {{ t("metrics.explorer.detail.breakdown.drillDown") }}
              </OButton>
            </template>
          </MetricChartTile>
        </div>
      </div>
    </template>

    <AddToDashboard
      v-if="!dashboardDialogFailed"
      v-model:open="dashboardDialogOpen"
      :dashboard-panel-data="dashboardPanel"
      :default-panel-title="dashboardPanelTitle"
      @save="dashboardDialogOpen = false"
    />
  </div>
</template>

<script lang="ts">
import {
  computed,
  defineAsyncComponent,
  defineComponent,
  onBeforeUnmount,
  onErrorCaptured,
  ref,
  watch,
  type ComponentPublicInstance,
  type PropType,
} from "vue";
import { getInstanceByDom, type ECharts } from "echarts/core";
import { useStore } from "vuex";
import { raw, useI18nTyped } from "@/types/i18n";
import { toast } from "@/lib/feedback/Toast/useToast";
import { useLoadedOrg } from "@/utils/assistant/doorBinding";
import MetricChartTile, {
  type TileCompare,
  type TileForecast,
  type TileQuery,
} from "./MetricChartTile.vue";
import MetricCardChart from "./MetricCardChart.vue";
import MetricOverlayKey from "./MetricOverlayKey.vue";
import PanelBar from "@/components/common/PanelBar.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import { useLicenseLock } from "@/composables/useFeatureLock";
import OTag from "@/lib/core/Badge/OTag.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import OValue from "@/lib/data/Value/OValue.vue";
import LoadingProgress from "@/components/common/LoadingProgress.vue";
import { loadingText } from "@/lib/feedback/RegionStatus/regionText";
import type { TileFailure } from "./MetricChartTile.vue";
import PanelChartPlaceholder from "@/components/dashboards/PanelChartPlaceholder.vue";
import { useRegionLoading } from "@/lib/feedback/RegionStatus/useRegionLoading";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import { formatUnitValue, getUnitValue } from "@/utils/dashboard/convertDataIntoUnitValue";
import useHttpStreaming from "@/composables/useStreamingSearch";
import { streamSearch } from "@/composables/assistant/pure";
import { generateTraceContext } from "@/utils/zincutils";
import { parseSearchError } from "@/utils/query/searchError";
import {
  baseNameOf,
  breakdownLabelsOf,
  BREAKDOWN_LABEL_LIMIT,
  breakdownTitleKey,
  buildBreakdownQuery,
  buildBreakdownRank,
  buildHeatmapBreakdownQuery,
  buildHeatmapValueQuery,
  breakdownQueryOf,
  CARD_KIND,
  formatPromDuration,
  toO2Unit,
} from "@/utils/metrics/metricDefaults";
import {
  adaptiveDecimals,
  decimalsForMax,
  heatmapResponsesByValue,
  heatmapStatsByValue,
  seriesStatsByValue,
  sharedHeatmapRange,
  topValuesByRate,
  type HeatmapStats,
  type SeriesStats,
} from "@/utils/metrics/breakdownStats";
import { OUTLIER_SCORE, outlierScores, seriesPointsByValue } from "@/utils/metrics/outlierScore";
import { operandStreamsOf, type MetricCard as MetricCardModel } from "@/utils/metrics/metricFamily";
import { labelFiltersToSql } from "@/utils/metrics/labelFilterSql";
import { buildPanelDataForCard } from "@/utils/metrics/metricsHandoff";
import type { LabelFilter, QueryWindow } from "@/composables/metrics/useMetricsExplorerGrid";

interface BreakdownVariant {
  /** `builder` names the stream a query reads when it is not the card's own. */
  queries: Array<TileQuery & { builder?: { metric: string } }>;
  chartType: string;
  unit: string;
  bucketUnit?: string | null;
  footerLabel?: string;
}

/** 21, not 20: a 21st value is how "more than 20" is known. */
const VALUES_SIZE = 21;
/** Series kept for a label with "20+" values — beyond it the chart is a smear. Also the heatmaps shown. */
const TOPK = 10;

interface LabelCount {
  /** Its count has answered, or will never be asked for. */
  ready: boolean;
  /** `null` when unknown: past `BREAKDOWN_LABEL_LIMIT` and not selected, or the count failed. */
  distinct: number | null;
}

interface LabelValues {
  label: string | null;
  status: "loading" | "done" | "error";
  values: string[];
  error: string;
}

/**
 * Values add up, so one value's share of their total means something, only under an outer
 * `sum` or `count` that is not one side of a ratio. Read off the query the chart runs, which
 * follows the configured function; a quantile or an average never starts this way.
 */
const ADDITIVE_QUERY = /^(sum|count) by \(/;
const isAdditive = (expr: string | undefined) =>
  !!expr && ADDITIVE_QUERY.test(expr) && !expr.includes(" / ");

const STAT_COLUMNS = ["avg", "latest", "share", "rate", "p50", "p90", "p99"] as const;

/** At most this many rows carry the outlier tag, so it marks the standouts rather than a crowd. */
const OUTLIER_TAGS = 3;
interface BreakdownRow {
  value: string;
  /** Formatted like the chart's y-axis; `null` when the value has no series. */
  avg: string | null;
  latest: string | null;
  share: string | null;
  /** A heatmap's observation rate and percentiles over the window. */
  rate: string | null;
  p50: string | null;
  p90: string | null;
  p99: string | null;
  /** Sparkline path in a 100×24 box, one subpath per unbroken run. */
  trend: string | null;
  color: string | null;
  /** Among the few series that stray furthest from the rest, under the Outlying sort. */
  outlier: boolean;
}

/**
 * Spaced by sample index, and drawn straight through a gap, as the focused chart connects nulls.
 * A lone real point is a zero-length segment its round cap draws as a dot. Scaled from zero, like
 * OSparkline, so a flat series with a 0.01% dip reads as flat rather than as a crash; all zeros
 * sit mid-height.
 */
const trendOf = (points: (number | null)[]): string | null => {
  const real = points.filter((p): p is number => p !== null);
  if (!real.length) return null;
  const min = Math.min(...real, 0);
  const range = Math.max(...real, 0) - min;
  const step = points.length > 1 ? 100 / (points.length - 1) : 0;
  const xy = points.flatMap((p, i) =>
    p === null
      ? []
      : [`${(i * step).toFixed(2)} ${(range ? 22 - ((p - min) / range) * 20 : 12).toFixed(2)}`],
  );
  return xy.length === 1 ? `M${xy[0]} l0 0` : `M${xy.join(" L")}`;
};

/** What failed in the grid: kept charts for the page's sentence, and how many tiles have nothing drawn. */
export interface BreakdownFailures {
  total: number;
  kept: { count: number; failedAt: number; dataFrom: number } | null;
  lost: number;
}

/** Placeholder tiles while the labels are unknown: one grid row. */
const PENDING_TILES = [0, 1, 2];

const PENDING: LabelCount = { ready: false, distinct: null };
const UNKNOWN: LabelCount = { ready: true, distinct: null };

// Async: the folder picker and its icon set load with the detail view, not with Explore.
const AddToDashboard = defineAsyncComponent(() => import("../AddToDashboard.vue"));

export default defineComponent({
  name: "MetricBreakdown",
  components: {
    MetricChartTile,
    MetricCardChart,
    MetricOverlayKey,
    AddToDashboard,
    PanelBar,
    OButton,
    OIcon,
    OTag,
    OEmptyState,
    OBanner,
    OSkeleton,
    OValue,
    LoadingProgress,
    PanelChartPlaceholder,
    OTooltip,
    OTable,
    AiEntryButton: defineAsyncComponent(
      () => import("@/components/ai-assistant/entry/AiEntryButton.vue"),
    ),
    OToggleGroup,
    OToggleGroupItem,
  },
  props: {
    card: { type: Object as PropType<MetricCardModel>, required: true },
    /** This metric's schema is still loading, so its labels are not known yet. */
    labelsPending: { type: Boolean, default: false },
    labelsByStream: { type: Object as PropType<Record<string, string[]>>, required: true },
    filters: { type: Array as PropType<LabelFilter[]>, required: true },
    /** The Explorer's window, µs. */
    timeRange: {
      type: Object as PropType<{ start_time: number; end_time: number }>,
      required: true,
    },
    selectedLabel: { type: String as PropType<string | null>, default: null },
    /** The card's concrete rate window, so the breakdown measures like the card. */
    rateWindow: { type: String, required: true },
    /** What the dashboard panel rates over: a widened card's concrete window, else `$__rate_interval`. */
    panelRateWindow: { type: String, required: true },
    /** The card's own query needed the NaN guard. */
    nanGuard: { type: Boolean, default: false },
    color: { type: String, required: true },
    /** The overview's function: the breakdown splits it. Absent, the kind's default measure. */
    variant: { type: Object as PropType<BreakdownVariant | null>, default: null },
    /** `variant`'s queries at the panel's rate window, for Add to dashboard. */
    panelQueries: { type: Array as PropType<TileQuery[]>, default: () => [] },
    /** Runs one PromQL query on the detail view's scheduler slot. */
    runQuery: {
      type: Function as PropType<
        (
          expr: string,
          signal: AbortSignal,
          opts?: { maxSeries?: number; window?: QueryWindow; instantAt?: number },
        ) => Promise<any>
      >,
      required: true,
    },
    compare: { type: Object as PropType<TileCompare | null>, default: null },
    forecast: { type: Object as PropType<TileForecast | null>, default: null },
    stepSeconds: { type: Number, default: 0 },
    /** Bumped by the page's Retry, so failed tiles load again with it. */
    retryToken: { type: Number, default: 0 },
    /** Off while the page itself announces a load for every chart, e.g. a range change. */
    announces: { type: Boolean, default: true },
  },
  emits: ["update:selectedLabel", "add-filter", "failures", "busy"],
  setup(props, { emit }) {
    const { t } = useI18nTyped();
    const chartsLoadingLabel = computed(() => loadingText(t, "charts"));
    const store = useStore();
    const { locked: dashboardsLocked, lockedReason: dashboardsLockedReason } =
      useLicenseLock("dashboards");

    // Each breakdown row is one series: the metric with the active label set to that value.
    const loadedOrg = useLoadedOrg(
      () => [props.card, props.timeRange],
      () => store.state.selectedOrganization?.identifier ?? "",
    );
    const seriesDoor = (
      row: { value: string; latest?: string | null },
      verb: "explain" | "add_to_chat",
    ) => ({
      verb,
      entryKind: "object_verb" as const,
      boundOrg: loadedOrg.value,
      objectKind: "metric_series" as const,
      label: t(verb === "explain" ? "assistant.entry.explainSeries" : "assistant.entry.addSeries"),
      tooltip: t(
        verb === "explain"
          ? "assistant.entry.tooltip.explainSeries"
          : "assistant.entry.tooltip.add",
      ),
      dataTest:
        verb === "explain"
          ? ("ai-entry-metric-series-explain" as const)
          : ("ai-entry-metric-series-add" as const),
      objectKey: `${props.card.name}:${activeLabel.value ?? ""}=${row.value}`,
      build: async () => {
        const label = activeLabel.value;
        const labels: Record<string, string> = Object.fromEntries(
          props.filters
            .filter((f) => f.operator === "=" || f.operator === undefined)
            .map((f) => [String(f.label), String(f.value)]),
        );
        if (label) labels[label] = row.value;
        const expr = props.variant?.queries[0]?.expr;
        return (await import("@/utils/assistant/prompts")).buildMetricSeriesPrompt({
          org: store.state.selectedOrganization?.identifier ?? "",
          metric: props.card.name,
          labels,
          ...(expr && { query: expr, language: "PromQL" as const }),
          range: {
            from: Math.round(props.timeRange.start_time / 1000),
            to: Math.round(props.timeRange.end_time / 1000),
          },
          timeZone: store.state.timezone || "UTC",
        });
      },
    });

    /** The stream the card's default query reads — `_count` for the exp fallback. */
    const valuesStream = computed(() => operandStreamsOf(props.card)[0]);

    const labels = computed(() => {
      // The exp fallback measures `_count`, whose labels can differ from the card's `_bucket`.
      const measured =
        valuesStream.value === props.card.name
          ? undefined
          : props.labelsByStream[valuesStream.value];
      const own = measured ?? props.card.labels ?? props.labelsByStream[props.card.name];
      // A label on only one side of `_sum / _count` would split half the ratio.
      const alsoOn =
        props.card.cardKind === CARD_KIND.MEAN_PAIR
          ? (props.labelsByStream[`${baseNameOf(props.card.name)}_count`] ?? [])
          : undefined;
      return breakdownLabelsOf(own, alsoOn);
    });

    /** The selected label, if the breakdown offers it: a deep link can name any label. */
    const activeLabel = computed(() =>
      props.selectedLabel && labels.value.includes(props.selectedLabel)
        ? props.selectedLabel
        : null,
    );

    /** SQL rejects a column the stream lacks (PromQL ignores the matcher), so such filters are dropped. */
    const applicableFilters = computed(() => {
      const known =
        props.labelsByStream[valuesStream.value] ??
        (valuesStream.value === props.card.name ? props.card.labels : undefined);
      return known ? props.filters.filter((f) => known.includes(String(f.label))) : props.filters;
    });

    const streaming = useHttpStreaming();

    /** Rows of one search over the stream the query reads, under the active filters. */
    const readRows = async (select: string, tail: string, size: number, signal: AbortSignal) => {
      const { hits, interrupted } = await streamSearch(
        streaming,
        {
          org: store.state.selectedOrganization?.identifier,
          sql: labelFiltersToSql(valuesStream.value, applicableFilters.value, select) + tail,
          streamType: "metrics",
          startTime: props.timeRange.start_time,
          endTime: props.timeRange.end_time,
          size,
          signal,
        },
        generateTraceContext().traceId,
      );
      if (interrupted) throw new Error();
      return hits as Record<string, unknown>[];
    };

    const headLoaded = ref(false);
    const headError = ref("");
    const headCounts = ref<Record<string, number>>({});
    let headRead: AbortController | undefined;

    const headLabels = computed(() => labels.value.slice(0, BREAKDOWN_LABEL_LIMIT));

    /** `keep`: only the window moved, so the counts shown stay up until the new ones land. */
    const loadHead = async (keep = false) => {
      headRead?.abort();
      headRead = new AbortController();
      const { signal } = headRead;

      const counted = headLabels.value;
      if (!keep || headError.value) {
        headError.value = "";
        headLoaded.value = false;
      }
      if (!counted.length) {
        headCounts.value = {};
        headLoaded.value = true;
        return;
      }

      try {
        const select = counted.map((label) => `approx_distinct("${label}") AS "${label}"`);
        const [row] = await readRows(select.join(", "), "", 1, signal);
        if (signal.aborted) return;
        headCounts.value = Object.fromEntries(
          counted.map((label) => [label, Number(row?.[label] ?? 0)]),
        );
      } catch (error: any) {
        if (signal.aborted) return;
        headError.value = parseSearchError(error).message;
      }
      headLoaded.value = true;
    };

    const labelValues = ref<LabelValues>({ label: null, status: "done", values: [], error: "" });
    let valuesRead: AbortController | undefined;

    const loadValues = async (keep = false) => {
      valuesRead?.abort();
      valuesRead = new AbortController();
      const { signal } = valuesRead;

      const label = activeLabel.value;
      if (!label) {
        labelValues.value = { label, status: "done", values: [], error: "" };
        return;
      }
      if (!keep || labelValues.value.status !== "done")
        labelValues.value = { label, status: "loading", values: [], error: "" };

      try {
        // Not aliased `value`: a metrics stream has that column, and GROUP BY would pick it.
        // Rows without the label are left out, as `approx_distinct` leaves them out of the count.
        const rows = await readRows(
          `"${label}" AS zo_sql_key, count(*) AS zo_sql_num`,
          ` GROUP BY zo_sql_key HAVING zo_sql_key IS NOT NULL ORDER BY zo_sql_num DESC, zo_sql_key ASC LIMIT ${VALUES_SIZE}`,
          VALUES_SIZE,
          signal,
        );
        if (signal.aborted) return;
        const values = rows.map((row) => String(row.zo_sql_key));
        labelValues.value = { label, status: "done", values, error: "" };
      } catch (error: any) {
        if (signal.aborted) return;
        const { message } = parseSearchError(error);
        labelValues.value = { label, status: "error", values: [], error: message };
      }
    };

    /** Repeats only the failed request. */
    const retryCounts = () => {
      if (headError.value) loadHead();
      if (labelValues.value.status === "error") loadValues();
    };

    /** A window-only change keeps the shown counts, so a refresh does not blank every chart. */
    const windowOnly = (now: unknown[], before: unknown[] | undefined) =>
      !!before && now.slice(0, -1).every((value, i) => value === before[i]);

    // Sources compared one by one: a getter returning a fresh array re-fires on every card rebuild.
    const countSources = [
      valuesStream,
      () => JSON.stringify(applicableFilters.value),
      () => props.timeRange,
    ];
    watch(
      [() => headLabels.value.join(","), ...countSources],
      (now, before) => loadHead(windowOnly(now, before)),
      { immediate: true },
    );
    watch([activeLabel, ...countSources], (now, before) => loadValues(windowOnly(now, before)), {
      immediate: true,
    });

    const activeValues = computed<LabelValues>(() =>
      labelValues.value.label === activeLabel.value
        ? labelValues.value
        : { label: activeLabel.value, status: "loading", values: [], error: "" },
    );

    const countOf = (label: string): LabelCount => {
      if (headLabels.value.includes(label)) {
        if (!headLoaded.value) return PENDING;
        if (!headError.value) return { ready: true, distinct: headCounts.value[label] ?? 0 };
      }

      // Past the cap, or when the head count failed, only the selected label is counted, by its values.
      if (label !== activeLabel.value) return UNKNOWN;
      const { status, values } = activeValues.value;
      if (status === "loading") return PENDING;
      return status === "error" ? UNKNOWN : { ready: true, distinct: values.length };
    };

    const countsByLabel = computed(() =>
      Object.fromEntries(labels.value.map((label) => [label, countOf(label)])),
    );

    // Without a count a label's cardinality is unknown, so it gets the conservative cap.
    const topkByLabel = computed<Record<string, boolean>>(() =>
      Object.fromEntries(
        Object.entries(countsByLabel.value).map(([label, { ready, distinct }]) => [
          label,
          ready && (distinct === null || distinct >= VALUES_SIZE),
        ]),
      ),
    );

    /**
     * The breakdown splits the function the overview charts. A heatmap holds one series, and
     * every summary function already splits by quantile, so those keep the kind's own measure.
     */
    const follows = computed(
      () =>
        !!props.variant?.queries.length &&
        props.variant.chartType !== "heatmap" &&
        props.card.cardKind !== CARD_KIND.SUMMARY_QUANTILES,
    );
    const chartType = computed(() => (follows.value ? props.variant!.chartType : "line"));
    const unit = computed(() => (follows.value ? props.variant!.unit : props.card.unit));

    /** A percentile, or one line of a several-line function, is named rather than its family. */
    const fnLabel = computed(() => {
      const queries = props.variant?.queries ?? [];
      const legend = queries[0]?.legendTemplate ?? "";
      return queries.length > 1 || /^p\d+$/.test(legend)
        ? legend
        : (props.variant?.footerLabel ?? "");
    });
    const titleOf = (label: string) =>
      follows.value
        ? t("metrics.explorer.detail.breakdown.titleFn", { fn: raw(fnLabel.value), label })
        : t(breakdownTitleKey(props.card.cardKind), { label });

    /** `panel`: at the dashboard panel's rate window; `ranked`: capped by a whole-window rank, else per step. */
    const queriesFor = (label: string, panel = false, ranked = false): TileQuery[] | null => {
      if (!countsByLabel.value[label].ready) return null;
      const { start_time, end_time } = props.timeRange;
      const window = panel ? "$__range" : formatPromDuration((end_time - start_time) / 1e6);
      const cap = topkByLabel.value[label] ? { topk: TOPK } : undefined;
      const ctx = {
        metricName: props.card.name,
        filters: props.filters,
        rateWindow: panel ? props.panelRateWindow : props.rateWindow,
        applyNanGuard: props.nanGuard,
      };
      // Several-line functions chart their first line: a tile is one series per label value.
      const source = follows.value
        ? (panel ? props.panelQueries : props.variant!.queries)[0]?.expr
        : undefined;
      const expr = follows.value
        ? source
          ? breakdownQueryOf(source, label, {
              topk: cap?.topk,
              rank:
                cap && ranked
                  ? buildBreakdownRank(props.card.cardKind, ctx, label, { ...cap, window })
                  : null,
            })
          : null
        : buildBreakdownQuery(
            props.card.cardKind,
            ctx,
            label,
            cap && ranked ? { ...cap, window } : cap,
          );
      const stream =
        (follows.value && props.variant!.queries[0]?.builder?.metric) || props.card.name;
      return expr ? [{ expr, legendTemplate: `{${label}}`, stream }] : [];
    };

    /** `null` until the label's counts answer: only they know whether to cap at top 10. */
    const queriesByLabel = computed<Record<string, TileQuery[] | null>>(() =>
      Object.fromEntries(labels.value.map((label) => [label, queriesFor(label)])),
    );
    // One label, so its values can afford a rank over the whole window instead of rotating per step.
    const focusedQueries = computed(() =>
      activeLabel.value ? queriesFor(activeLabel.value, false, true) : null,
    );

    const distinctText = (label: string) => {
      const distinct = countsByLabel.value[label]?.distinct ?? null;
      if (distinct === null) return null;
      return distinct >= VALUES_SIZE
        ? t("metrics.explorer.detail.breakdown.distinctMany", { count: VALUES_SIZE - 1 })
        : t("metrics.explorer.detail.breakdown.distinctCount", { count: distinct }, distinct);
    };

    /** The focused chart's fetched series: the table summarises them rather than querying again. */
    const focused = ref<{
      status: string;
      results: any[];
      periodEmpty?: boolean;
      forecastDrawn?: boolean;
    }>({
      status: "idle",
      results: [],
    });
    const statsLoading = computed(
      () => focused.value.status === "idle" || focused.value.status === "loading",
    );
    const focusedFailure = ref<TileFailure | null>(null);
    /** The focused chart failed with nothing drawn; its stats come from the same query, so they failed with it. */
    const statsFailed = computed(
      () => !!activeLabel.value && focusedFailure.value?.keptAt === null,
    );
    const focusedBusy = ref(false);
    const heatmap = computed(() => props.variant?.chartType === "heatmap");
    const heatmapCtx = (panel: boolean) => ({
      metricName: props.card.name,
      filters: props.filters,
      rateWindow: panel ? props.panelRateWindow : props.rateWindow,
    });
    /** `null` until the label's counts answer: only they know whether to cap at top 10. */
    const heatmapQueries = computed<TileQuery[] | null>(() => {
      const label = activeLabel.value;
      if (!label || !countsByLabel.value[label].ready) return null;
      const { start_time, end_time } = props.timeRange;
      const cap = topkByLabel.value[label]
        ? { topk: TOPK, windowSeconds: (end_time - start_time) / 1e6 }
        : undefined;
      const expr = buildHeatmapBreakdownQuery(heatmapCtx(false), label, cap);
      return expr ? [{ expr, legendTemplate: "{le}" }] : [];
    });
    // Bounded by value already (top 10, or under 20 values), so the explorer's series cap would only cut buckets.
    const runHeatmapQuery = (expr: string, signal: AbortSignal) =>
      props.runQuery(expr, signal, { maxSeries: Infinity });
    const heatmapStats = computed(() =>
      heatmap.value && activeLabel.value && focused.value.status === "done"
        ? heatmapStatsByValue(focused.value.results[0], activeLabel.value)
        : new Map<string, HeatmapStats>(),
    );
    const heatmapValues = computed(() => topValuesByRate(heatmapStats.value, TOPK));
    const heatmapResponses = computed(() =>
      activeLabel.value
        ? heatmapResponsesByValue(focused.value.results[0], activeLabel.value, heatmapValues.value)
        : new Map<string, any>(),
    );
    const heatmapRange = computed(() => sharedHeatmapRange([...heatmapResponses.value.values()]));
    // From the drawn cells, not cumulative rates; one for all, as it also formats the shared `le` labels.
    const heatmapDecimals = computed(() =>
      decimalsForMax(Math.max(-heatmapRange.value.min, heatmapRange.value.max)),
    );
    const o2HeatmapUnit = computed(() => toO2Unit(props.variant?.unit ?? ""));
    const bucketUnit = computed(() => props.variant?.bucketUnit ?? props.card.unit);
    const o2BucketUnit = computed(() => toO2Unit(bucketUnit.value ?? ""));

    /** The value Add to dashboard adds: a clicked row, else the busiest value. */
    const picked = ref<string | null>(null);
    watch(activeLabel, () => (picked.value = null));
    const selectedValue = computed(() =>
      picked.value !== null && heatmapValues.value.includes(picked.value)
        ? picked.value
        : (heatmapValues.value[0] ?? null),
    );
    const pickRow = (row: BreakdownRow) => {
      if (heatmapValues.value.includes(row.value)) picked.value = row.value;
    };
    const heatmapRowClass = (row: BreakdownRow) =>
      row.value === selectedValue.value ? "bg-table-row-selected-bg" : "";

    const showOverlayKey = computed(
      () => !heatmap.value && (!!props.compare || !!focused.value.forecastDrawn),
    );
    const focusedTitle = computed(() => {
      const label = activeLabel.value;
      if (!label) return "";
      return heatmap.value
        ? t("metrics.explorer.detail.breakdown.titleHeatmap", { label })
        : titleOf(label);
    });

    // Top 10 shares always sum to 100%, and a heatmap sums buckets, not one total.
    const showShare = computed(
      () =>
        !heatmap.value &&
        !!activeLabel.value &&
        !topkByLabel.value[activeLabel.value] &&
        isAdditive(queriesByLabel.value[activeLabel.value]?.[0]?.expr),
    );

    const focusedTile = ref<ComponentPublicInstance | null>(null);
    const focusedChart = (): ECharts | undefined => {
      const el = (focusedTile.value?.$el as HTMLElement | undefined)?.querySelector?.(
        '[data-test="chart-renderer"]',
      );
      return el ? getInstanceByDom(el as HTMLElement) : undefined;
    };

    /** Series colours as echarts drew them, so a row's trend matches its line. */
    const seriesColors = ref<Record<string, string>>({});
    let boundChart: ECharts | undefined;
    /** Set once the drawn chart carries this result's series; reset by a new result or theme. */
    let colorsRead = false;
    /** A value's series name as the chart draws it: an empty value keeps its `{label}` placeholder. */
    const chartNameOf = (value: string) => value || `{${activeLabel.value}}`;
    const readColors = () => {
      // "finished" fires on every render, hover highlights included; getOption copies all data.
      if (colorsRead || !boundChart) return;
      const label = activeLabel.value;
      const expected: string[] = focused.value.results.flatMap((r: any) =>
        (r?.result ?? [])
          .map((s: any) => s?.metric?.[label ?? ""])
          .filter((v: unknown) => v !== undefined)
          .map((v: unknown) => chartNameOf(String(v))),
      );
      const series: any[] = (boundChart.getOption() as any)?.series ?? [];
      const names = series.map((s) => String(s.name));
      // Still the previous result's chart: wait for the next render.
      if (!expected.length || expected.some((name) => !names.includes(name))) return;
      // Only this result's series: the chart also holds unnamed helper series echarts cannot find.
      seriesColors.value = Object.fromEntries(
        expected.map((name) => [
          name,
          String(boundChart!.getVisual({ seriesName: name }, "color")),
        ]),
      );
      colorsRead = true;
    };
    let colorFrame = 0;
    /** The chart renders after its results land, and is rebuilt on a theme switch: re-read once it draws. */
    const bindChart = (tries = 30) => {
      cancelAnimationFrame(colorFrame);
      colorFrame = requestAnimationFrame(() => {
        const chart = focusedChart();
        if (!chart) {
          if (tries > 0) bindChart(tries - 1);
          return;
        }
        if (chart !== boundChart) {
          if (boundChart && !boundChart.isDisposed()) boundChart.off("finished", readColors);
          chart.on("finished", readColors);
          boundChart = chart;
        }
        readColors();
      });
    };
    watch([focused, () => store.state.theme], () => {
      // Never show a colour read from the previous result or theme while the new one draws.
      seriesColors.value = {};
      // A heatmap's rows have no series colour, and reading one copies every cell on each render.
      colorsRead = heatmap.value;
      if (!heatmap.value) bindChart();
    });

    const highlight = (row: BreakdownRow, type: "highlight" | "downplay") => {
      if (row.avg !== null)
        focusedChart()?.dispatchAction({ type, seriesName: chartNameOf(row.value) });
    };

    const rowSort = ref<"avg" | "outlying">("avg");
    // A toggle group emits undefined when its active item is clicked again; the table always has one order.
    const rowSortModel = computed({
      get: () => rowSort.value,
      set: (v: any) => {
        if (v) rowSort.value = v;
      },
    });

    const rows = computed<BreakdownRow[]>(() => {
      const label = activeLabel.value;
      const stats =
        label && focused.value.status === "done" && !heatmap.value
          ? seriesStatsByValue(focused.value.results, label)
          : new Map<string, SeriesStats>();
      const scores =
        rowSort.value === "outlying" && label && stats.size
          ? outlierScores(seriesPointsByValue(focused.value.results, label))
          : null;
      const values = activeValues.value.values.slice(0, VALUES_SIZE - 1);
      for (const value of [...stats.keys(), ...heatmapStats.value.keys()])
        if (!values.includes(value)) values.push(value);

      const formatIn = (o2Unit: ReturnType<typeof toO2Unit>, v: number, decimals: number) =>
        formatUnitValue(getUnitValue(v, o2Unit.unit, o2Unit.unitCustom ?? "", decimals));
      const o2Unit = toO2Unit(unit.value ?? "");
      const format = (v: number, decimals: number) => formatIn(o2Unit, v, decimals);
      const total = [...stats.values()].reduce((sum, s) => sum + s.sum, 0);

      const ranked = values.map((value) => {
        const s = stats.get(value);
        const h = heatmapStats.value.get(value);
        const quantile = (p: number | null | undefined) =>
          h && typeof p === "number"
            ? formatIn(o2BucketUnit.value, p, decimalsForMax(Math.abs(p)))
            : null;
        return {
          value,
          rank: h?.rate ?? (scores && s ? scores.get(value) : s?.avg) ?? -Infinity,
          avg: s ? format(s.avg, s.decimals) : null,
          latest: s ? format(s.latest, s.decimals) : null,
          share: s && total > 0 ? `${((s.sum / total) * 100).toFixed(1)}%` : null,
          rate: h ? formatIn(o2HeatmapUnit.value, h.rate, h.rateDecimals) : null,
          p50: quantile(h?.p50),
          p90: quantile(h?.p90),
          p99: quantile(h?.p99),
          trend: s ? trendOf(s.points) : null,
          color: seriesColors.value[chartNameOf(value)] ?? null,
        };
      });
      // Stable: values without a series keep their count order, after the rest.
      ranked.sort((a, b) => b.rank - a.rank);
      return ranked.map(({ rank, ...row }, i) => ({
        ...row,
        outlier: !!scores && i < OUTLIER_TAGS && rank >= OUTLIER_SCORE,
      }));
    });

    const columns = computed<OTableColumnDef<BreakdownRow>[]>(() => [
      {
        id: "value",
        header: t("metrics.explorer.detail.breakdown.colValue"),
        accessorKey: "value",
        meta: { autoWidth: true, fillRemaining: true },
      },
      ...(heatmap.value
        ? [
            {
              id: "rate",
              header: t("metrics.explorer.detail.breakdown.colRate"),
              size: 112,
              meta: { align: "right" },
            },
            ...(
              [
                ["p50", t("metrics.explorer.detail.breakdown.colP50")],
                ["p90", t("metrics.explorer.detail.breakdown.colP90")],
                ["p99", t("metrics.explorer.detail.breakdown.colP99")],
              ] as const
            ).map(([id, header]) => ({ id, header, size: 96, meta: { align: "right" } })),
          ]
        : [
            { id: "trend", header: t("metrics.explorer.detail.breakdown.colTrend"), size: 128 },
            {
              id: "avg",
              header: t("metrics.explorer.detail.breakdown.colAvg"),
              size: 112,
              meta: { align: "right" },
            },
            {
              id: "latest",
              header: t("metrics.explorer.detail.breakdown.colLatest"),
              size: 112,
              meta: { align: "right" },
            },
          ]),
      ...(showShare.value
        ? [
            {
              id: "share",
              header: t("metrics.explorer.detail.breakdown.colShare"),
              size: 80,
              meta: { align: "right" },
            },
          ]
        : []),
      { id: "actions", header: raw(""), size: 72, isAction: true },
    ]);
    const select = (label: string) => emit("update:selectedLabel", label);

    const dashboardDialogOpen = ref(false);
    const dashboardPanel = ref<{ data: Record<string, any> }>({ data: {} });
    const dashboardPanelTitle = ref("");

    const openHeatmapToDashboard = (label: string) => {
      const value = selectedValue.value;
      const expr = value === null ? null : buildHeatmapValueQuery(heatmapCtx(true), label, value);
      if (value === null || !expr) return;
      const data = buildPanelDataForCard(
        props.card,
        {
          queries: [{ expr, legendTemplate: "{le}" }],
          chartType: "heatmap",
          unit: props.variant!.unit,
        },
        bucketUnit.value,
      );
      data.config.decimals = heatmapDecimals.value;
      dashboardPanel.value = { data };
      dashboardPanelTitle.value = t("metrics.explorer.detail.breakdown.panelTitle", {
        title: t("metrics.explorer.detail.breakdown.titleHeatmapValue", { label, value }),
        metric: props.card.name,
      });
      dashboardDialogOpen.value = true;
    };

    // The dialog's chunk loads with this view, so its failure is told on the click that needs it.
    const dashboardDialogFailed = ref(false);
    onErrorCaptured((_err, instance) => {
      if (instance?.$.type !== AddToDashboard) return;
      dashboardDialogFailed.value = true;
      if (!dashboardDialogOpen.value) return;
      dashboardDialogOpen.value = false;
      toast({ variant: "error", message: t("emptyState.loadError.reloadPage") });
    });
    // A click after a failed load mounts the dialog again, which loads it again.
    watch(dashboardDialogOpen, (open) => {
      if (open) dashboardDialogFailed.value = false;
    });

    /** The focused chart as a panel: its queries, filters and topk cap included. */
    const openAddToDashboard = () => {
      const label = activeLabel.value;
      if (label && heatmap.value) return openHeatmapToDashboard(label);
      // Not the tile's window, which would freeze the panel at this range.
      const queries = label ? queriesFor(label, true, true) : null;
      if (!label || !queries?.length) return;
      const data = buildPanelDataForCard(props.card, {
        queries,
        chartType: chartType.value,
        unit: unit.value,
      });
      // The tile sizes its decimals to the values it drew; the panel would otherwise round them to 2.
      data.config.decimals = adaptiveDecimals(focused.value.results);
      dashboardPanel.value = { data };
      dashboardPanelTitle.value = t("metrics.explorer.detail.breakdown.panelTitle", {
        title: titleOf(label),
        metric: props.card.name,
      });
      dashboardDialogOpen.value = true;
    };

    const addFilter = (label: string, value: string, operator: "=" | "!=") =>
      emit("add-filter", { label: raw(label), operator, value });

    onBeforeUnmount(() => {
      headRead?.abort();
      valuesRead?.abort();
      cancelAnimationFrame(colorFrame);
      if (boundChart && !boundChart.isDisposed()) boundChart.off("finished", readColors);
    });

    const failedTiles = ref<Map<string, TileFailure>>(new Map());
    const onTileFailed = (label: string, failure: TileFailure | null) => {
      if (!failure && !failedTiles.value.has(label)) return;
      const next = new Map(failedTiles.value);
      if (failure) next.set(label, failure);
      else next.delete(label);
      failedTiles.value = next;
    };
    /** Kept charts go to the page's one failed-refresh sentence (j3); tiles with nothing drawn show their own error. */
    const gridFailure = computed(() => {
      const failed = labels.value
        .map((label) => failedTiles.value.get(label))
        .filter((failure): failure is TileFailure => !!failure);
      const kept = failed.filter((failure) => failure.keptAt !== null);
      const lost = failed.filter((failure) => failure.keptAt === null);
      return {
        total: labels.value.length,
        kept: kept.length
          ? {
              count: kept.length,
              failedAt: Math.max(...kept.map((failure) => failure.failedAt)),
              dataFrom: Math.min(...kept.map((failure) => failure.keptAt ?? 0)),
            }
          : null,
        lost: lost.length,
      };
    });
    /** What this view shows: the focused chart alone, or the grid's tiles. */
    const failures = computed<BreakdownFailures>(() => {
      const focusedOne = focusedFailure.value;
      if (activeLabel.value)
        return {
          total: 1,
          kept:
            focusedOne && focusedOne.keptAt !== null
              ? { count: 1, failedAt: focusedOne.failedAt, dataFrom: focusedOne.keptAt }
              : null,
          lost: focusedOne && focusedOne.keptAt === null ? 1 : 0,
        };
      return {
        total: gridFailure.value.total,
        kept: gridFailure.value.kept,
        lost: gridFailure.value.lost,
      };
    });
    watch(
      () => JSON.stringify(failures.value),
      () => emit("failures", failures.value),
      { immediate: true },
    );
    const busyTiles = ref<Set<string>>(new Set());
    const onTileBusy = (label: string, on: boolean) => {
      if (busyTiles.value.has(label) === on) return;
      const next = new Set(busyTiles.value);
      if (on) next.add(label);
      else next.delete(label);
      busyTiles.value = next;
    };
    const gridBusy = computed(
      () =>
        !activeLabel.value &&
        !!labels.value.length &&
        (!headLoaded.value || labels.value.some((label) => busyTiles.value.has(label))),
    );
    const focusedLoading = computed(() => !!activeLabel.value && focusedBusy.value);
    watch(
      () => gridBusy.value || focusedLoading.value,
      (busy) => emit("busy", busy),
      { immediate: true },
    );
    // While the page announces a range change for every chart, this grid adds no words of its own.
    useRegionLoading({
      busy: () => gridBusy.value && props.announces,
      noun: "charts",
      // A failed grid is said once, by its own alert or the page's, never as "Charts loaded".
      result: () =>
        gridFailure.value.lost || gridFailure.value.kept ? null : t("regionStatus.chartsLoaded"),
    });

    return {
      PENDING_TILES,
      onTileBusy,
      onTileFailed,
      gridBusy,
      focusedBusy,
      statsFailed,
      chartsLoadingLabel,
      seriesDoor,
      t,
      raw,
      titleOf,
      focusedTitle,
      showOverlayKey,
      heatmap,
      heatmapQueries,
      runHeatmapQuery,
      heatmapStats,
      heatmapValues,
      heatmapResponses,
      heatmapRange,
      heatmapDecimals,
      o2HeatmapUnit,
      o2BucketUnit,
      selectedValue,
      pickRow,
      heatmapRowClass,
      chartType,
      unit,
      TOPK,
      labels,
      activeLabel,
      headError,
      retryCounts,
      topkByLabel,
      queriesByLabel,
      focusedQueries,
      distinctText,
      activeValues,
      STAT_COLUMNS,
      focusedFailure,
      focused,
      focusedTile,
      statsLoading,
      rows,
      rowSortModel,
      columns,
      highlight,
      select,
      addFilter,
      dashboardDialogOpen,
      dashboardDialogFailed,
      dashboardPanel,
      dashboardPanelTitle,
      openAddToDashboard,
      dashboardsLocked,
      dashboardsLockedReason,
    };
  },
});
</script>
