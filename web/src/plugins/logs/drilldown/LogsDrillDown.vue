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
  <!-- eslint-disable-next-line vuejs-accessibility/no-static-element-interactions -- it only listens to keys bubbling from the controls inside, which hold the focus -->
  <div
    ref="rootRef"
    data-test="logs-drilldown"
    class="flex h-full min-h-0 overflow-hidden"
    @keydown.esc="onEscape"
  >
    <OSplitter
      :model-value="railInSplitter ? sidebarWidthModel : 0"
      :limits="railInSplitter ? RAIL_LIMITS : [0, 0]"
      :disable="!railInSplitter"
      class="h-full min-w-0 flex-1"
      separator-class="field-list-separator"
      :separator-style="RAIL_SEPARATOR_STYLE"
      @update:model-value="onSidebarWidth"
    >
      <template #before>
        <DrilldownDimensionList
          v-if="railInSplitter"
          :items="dimensionItems"
          :selected-count="pinned.length"
          :comparing="state.comparing"
          @toggle="onToggleDimension"
          @clear="clearFilters"
        >
          <template #top><slot name="sidebar-top" /></template>
        </DrilldownDimensionList>
      </template>
      <template #after>
        <div class="flex h-full min-h-0 min-w-0 flex-col">
          <div
            class="border-card-glass-border bg-card-glass-bg @container flex min-h-9 shrink-0 flex-wrap items-center gap-1.5 border-b pe-1.5"
          >
            <OButton
              variant="outline"
              size="icon-chip"
              class="ms-1.5 shrink-0"
              data-test="logs-drilldown-dimensions-toggle"
              :aria-label="railOpen ? t('drillDown.collapseFields') : t('drillDown.expandFields')"
              @click="toggleRail"
            >
              <OIcon
                :name="railOpen ? 'keyboard-double-arrow-left' : 'keyboard-double-arrow-right'"
                size="sm"
              />
              <OTooltip
                :content="railOpen ? t('drillDown.collapseFields') : t('drillDown.expandFields')"
                side="bottom"
              />
            </OButton>
            <ODropdown
              v-if="compareOptions.length > 0"
              v-model:open="compareOpen"
              side="bottom"
              align="start"
            >
              <template #trigger>
                <OButton
                  :variant="compareAccent ? 'primary' : 'outline'"
                  size="chip"
                  class="shrink-0"
                  icon-left="tune"
                  icon-right="expand-more"
                  data-test="logs-drilldown-preset"
                >
                  {{ compareLabel }}
                </OButton>
              </template>
              <ODropdownItem
                v-for="option in compareOptions"
                :key="option.value"
                :data-test="`logs-drilldown-preset-${option.value}`"
                :disabled="option.disabled"
                @select="onPresetChange(option.value)"
              >
                <template #icon-left>
                  <OIcon
                    name="check"
                    size="sm"
                    class="text-accent shrink-0"
                    :class="{ invisible: option.value !== activeCompare }"
                  />
                </template>
                <span class="min-w-0 flex-1">{{ option.label }}</span>
                <template #icon-right>
                  <span
                    class="text-text-secondary ms-3 inline-flex shrink-0"
                    :data-test="`logs-drilldown-preset-${option.value}-info`"
                  >
                    <OIcon name="info-outline" size="xs" />
                    <OTooltip :content="option.info" side="right" />
                  </span>
                </template>
              </ODropdownItem>
              <!-- "Before selection" needs a time window; a value-only selection has none. -->
              <template v-if="!!selection">
                <ODropdownSeparator />
                <ODropdownGroup :label="t('drillDown.baseline')">
                  <ODropdownItem
                    v-for="mode in BASELINE_MODES"
                    :key="mode"
                    :data-test="`logs-drilldown-baseline-mode-${mode}`"
                    @select="onBaselineMode(mode)"
                  >
                    <template #icon-left>
                      <OIcon
                        name="check"
                        size="sm"
                        class="text-accent shrink-0"
                        :class="{ invisible: mode !== baselineModeValue }"
                      />
                    </template>
                    {{ baselineModeLabel(mode) }}
                  </ODropdownItem>
                </ODropdownGroup>
              </template>
            </ODropdown>
            <!-- Side panels narrow this pane, not the viewport, so the breakpoints are container queries. -->
            <div
              v-if="selectedRule && !awaitingWindow"
              data-test="logs-drilldown-chips"
              class="flex min-w-0 flex-1 items-center gap-1.5 max-lg:contents @max-[45rem]:order-last @max-[45rem]:basis-full @max-[45rem]:flex-wrap @max-[45rem]:ps-1.5 @max-[45rem]:pb-1.5"
            >
              <span
                ref="selectedChipRef"
                data-test="logs-drilldown-selected-chip"
                class="border-drilldown-selection/50 bg-drilldown-selection/15 text-text-heading rounded-default flex h-6 max-w-96 min-w-0 items-center gap-1.5 overflow-hidden border px-2 text-xs font-medium whitespace-nowrap"
                @pointerenter="measureChips"
                @focusin="measureChips"
              >
                <OTooltip side="bottom">
                  <template #content>
                    <div
                      v-if="chipCut.selected"
                      class="font-mono"
                      data-test="logs-drilldown-selected-chip-full"
                    >
                      {{ selectedRule }}
                    </div>
                    <div v-if="chipCut.selected && selectionCount">{{ selectionCount }}</div>
                    <div>{{ t("drillDown.dragToSelect") }}</div>
                  </template>
                </OTooltip>
                <span class="bg-drilldown-selection size-2 shrink-0 rounded-full" />
                <span class="shrink-0">{{ t("drillDown.selection") }}</span>
                <span class="text-text-secondary shrink-0">{{ raw("·") }}</span>
                <span
                  role="button"
                  tabindex="0"
                  data-test="logs-drilldown-selected-rule"
                  class="max-w-80 min-w-12 cursor-pointer font-mono hover:underline"
                  @click="compareOpen = true"
                  @keydown.enter.prevent="compareOpen = true"
                >
                  <OTruncatedText as="div" :tooltip="false">{{ selectedRule }}</OTruncatedText>
                </span>
                <template v-if="selectionCount">
                  <span class="text-text-secondary shrink-0 @max-[58rem]:hidden">{{
                    raw("·")
                  }}</span>
                  <span class="shrink-0 tabular-nums @max-[58rem]:hidden">{{
                    selectionCount
                  }}</span>
                </template>
                <OButton
                  v-if="hasManualSelection"
                  variant="ghost"
                  size="icon-chip"
                  class="-me-1 size-4!"
                  data-test="logs-drilldown-strip-clear"
                  :aria-label="t('drillDown.clearSelection')"
                  @click="clearManualSelection"
                >
                  <OIcon name="close" size="xs" />
                  <OTooltip :content="t('drillDown.clearSelection')" side="bottom" />
                </OButton>
              </span>
              <span
                ref="baselineChipRef"
                data-test="logs-drilldown-baseline-chip"
                class="border-drilldown-baseline/50 bg-drilldown-baseline/15 text-text-heading rounded-default flex h-6 max-w-96 min-w-0 items-center gap-1.5 overflow-hidden border px-2 text-xs font-medium whitespace-nowrap"
                @pointerenter="measureChips"
                @focusin="measureChips"
              >
                <OTooltip side="bottom" :disabled="!chipCut.baseline">
                  <template #content>
                    <div class="font-mono" data-test="logs-drilldown-baseline-chip-full">
                      {{ baselineRule }}
                    </div>
                    <div v-if="baselineCount">{{ baselineCount }}</div>
                  </template>
                </OTooltip>
                <span class="bg-drilldown-baseline size-2 shrink-0 rounded-full" />
                <span class="shrink-0">{{ t("drillDown.baseline") }}</span>
                <span class="text-text-secondary shrink-0">{{ raw("·") }}</span>
                <OTruncatedText as="div" class="max-w-80 min-w-12" :tooltip="false">{{
                  baselineRule
                }}</OTruncatedText>
                <template v-if="baselineCount">
                  <span class="text-text-secondary shrink-0 @max-[58rem]:hidden">{{
                    raw("·")
                  }}</span>
                  <span class="shrink-0 tabular-nums @max-[58rem]:hidden">{{ baselineCount }}</span>
                </template>
              </span>
            </div>
            <span class="flex-1 lg:hidden" />
            <div v-if="!awaitingWindow && $slots['header-end']" class="ms-auto flex shrink-0">
              <slot name="header-end" />
            </div>
          </div>

          <div
            class="flex min-h-0 flex-1 flex-col overflow-y-auto"
            data-test="logs-drilldown-scroll"
          >
            <div class="border-card-glass-border flex shrink-0 flex-col border-b">
              <!-- Keyed by the window so a brush or a clear redraws the chart without a stale band or tooltip. -->
              <DrilldownHistogramStrip
                :key="selection ? `${selection.start}-${selection.end}` : 'none'"
                :buckets="currentBuckets"
                :interval="state.histogramInterval"
                :loading="state.histogramLoading"
                :range="range"
                :selection="selection"
                :selected-span="selectedSpan"
                :breakdown-field="histogramBreakdown?.field ?? null"
                :series="state.histogramSeries"
                :active-series="activeSeries"
                @update:selection="emit('update:selection', $event)"
                @legend="onLegend"
              />

              <DrilldownTogetherCard
                v-if="
                  !awaitingWindow &&
                  !sideEmpty &&
                  state.comparing &&
                  state.together &&
                  togetherStrong
                "
                class="mx-page-edge mb-3"
                :together="state.together"
                :value-labels="fieldValueLabels"
                @action="emit('action', $event)"
              />
            </div>

            <OContent class="@container flex flex-1 flex-col gap-3 py-3">
              <OEmptyState
                v-if="cancelled && slots.length === 0"
                preset="search-cancelled"
                size="block"
                data-test="logs-drilldown-cancelled-state"
                @action="runNow"
              />

              <QueryErrorState
                v-else-if="analysisError && slots.length === 0"
                size="hero"
                :error-code="state.errorDetail?.code ?? 0"
                :error-msg="analysisError"
                :error-detail="state.errorDetail?.detail"
                data-test="logs-drilldown-error"
              >
                <template #actions>
                  <EmptyStateActionCard
                    icon="refresh"
                    :label="t('common.retry')"
                    :sublabel="t('drillDown.retryAnalysis')"
                    data-test="logs-drilldown-retry"
                    @click="retryRun"
                  />
                </template>
              </QueryErrorState>

              <OEmptyState
                v-else-if="awaitingWindow"
                data-test="logs-drilldown-awaiting-window"
                class="min-h-0 flex-1"
                size="hero"
                illustration="wave-bars"
                :title="t('drillDown.dragToSelect')"
              />

              <OEmptyState
                v-else-if="sideEmpty"
                data-test="logs-drilldown-selection-empty"
                class="min-h-0 flex-1"
                size="hero"
                :illustration="
                  state.sides.mode === 'errors' && !baselineEmpty ? 'check' : 'no-results'
                "
                :title="sideEmptyTitle"
                :action-label="t('drillDown.changeComparison')"
                action-id="change-comparison"
                @action="compareOpen = true"
              />

              <template v-else>
                <QueryErrorState
                  v-if="analysisError"
                  size="block"
                  class="border-border-default rounded-default border"
                  :error-code="state.errorDetail?.code ?? 0"
                  :error-msg="analysisError"
                  :error-detail="state.errorDetail?.detail"
                  data-test="logs-drilldown-error"
                >
                  <template #actions>
                    <OButton
                      variant="outline"
                      size="sm"
                      icon-left="refresh"
                      data-test="logs-drilldown-retry"
                      @click="retryRun"
                    >
                      {{ t("common.retry") }}
                    </OButton>
                  </template>
                </QueryErrorState>
                <div v-if="cancelled" class="flex items-center">
                  <OBadge
                    variant="default-soft"
                    size="sm"
                    icon="cancel"
                    data-test="logs-drilldown-cancelled-notice"
                  >
                    {{ t("search.searchCancelledNotice") }}
                  </OBadge>
                </div>
                <!-- eslint-disable-next-line vuejs-accessibility/no-static-element-interactions -- it only listens to keys bubbling from the controls inside, which hold the focus -->
                <div
                  ref="rowsRef"
                  role="list"
                  data-test="logs-drilldown-rows"
                  class="grid grid-cols-1 gap-3 @min-[36rem]:grid-cols-2 @min-[56rem]:grid-cols-3"
                  @keydown.capture="onGridKeydown"
                >
                  <template v-for="slot in slots" :key="slot.field">
                    <DrilldownFieldCard
                      v-if="slot.row"
                      role="listitem"
                      :row="slot.row"
                      :comparing="state.comparing"
                      :show-logs-label="actionLabels?.showLogs"
                      :hide-group-by="hideGroupBy"
                      :value-labels="fieldValueLabels[slot.field]"
                      :rescoring="
                        staleFields.has(slot.field) ||
                        (state.rescoringFields?.includes(slot.field) ?? false) ||
                        (state.lazyFields?.includes(slot.field) ?? false)
                      "
                      :error="state.fieldErrors?.[slot.field] ?? null"
                      :notes="sampleNotes"
                      :side-totals="sideTotals"
                      :estimated-counts="!!state.sample?.estimated"
                      :paused="cancelled"
                      @action="emit('action', $event)"
                      @retry="analysis.rescoreField?.($event)"
                      @set-kind="onSetKind"
                      @load-bins="onLoadBins"
                      @dismiss="onDismiss"
                      @visible="onPanelVisible"
                    />
                    <DrilldownPanelShell
                      v-else
                      :field="slot.field"
                      :title="
                        slot.field === PATTERNS_FIELD ? t('drillDown.patterns') : raw(slot.field)
                      "
                      @visible="onPanelVisible"
                    />
                  </template>
                  <DrilldownPanelShell
                    v-for="shell in loadingShells"
                    :key="shell.key"
                    field=""
                    :title="shell.title"
                  />
                </div>

                <div
                  v-if="hasMore"
                  ref="moreRef"
                  class="flex justify-center py-2"
                  data-test="logs-drilldown-show-more"
                >
                  <!-- After Cancel query, and for fields the loaded rows lacked, nothing loads on its own; the user asks. -->
                  <OButton
                    v-if="cancelled || offerAbsent"
                    variant="outline"
                    size="sm"
                    data-test="logs-drilldown-load-more"
                    @click="onLoadMoreClick"
                  >
                    {{ t("drillDown.loadMore") }}
                  </OButton>
                  <OSpinner v-else size="sm" instant />
                </div>
              </template>

              <OEmptyState
                v-if="showEmpty"
                data-test="logs-drilldown-empty"
                class="min-h-0 flex-1"
                size="hero"
                illustration="no-results"
                :title="t('drillDown.noFields')"
                hide-action
              />
            </OContent>
          </div>
        </div>
      </template>
    </OSplitter>
    <ODrawer
      v-if="isMobile"
      v-model:open="mobileRailOpen"
      side="left"
      size="sm"
      bleed
      seamless
      :anchor="rootRef"
      data-test="logs-drilldown-dimensions-drawer"
    >
      <DrilldownDimensionList
        :items="dimensionItems"
        :selected-count="pinned.length"
        :comparing="state.comparing"
        class="h-full"
        @toggle="onToggleDimension"
        @clear="clearFilters"
      >
        <template #top><slot name="sidebar-top" /></template>
      </DrilldownDimensionList>
    </ODrawer>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useStore } from "vuex";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import OButton from "@/lib/core/Button/OButton.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import OContent from "@/lib/core/Content/OContent.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import { toast, type DismissFn } from "@/lib/feedback/Toast/useToast";
import OBadge from "@/lib/core/Badge/OBadge.vue";
import QueryErrorState from "@/components/common/QueryErrorState.vue";
import EmptyStateActionCard from "@/lib/core/EmptyState/EmptyStateActionCard.vue";
import { errorMessage } from "./drilldownFormat";
import {
  RAIL_DEFAULT_WIDTH,
  RAIL_LIMITS,
  RAIL_SEPARATOR_STYLE,
  railFieldNames,
} from "./drilldownRail";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import ODropdownGroup from "@/lib/overlay/Dropdown/ODropdownGroup.vue";
import ODropdownSeparator from "@/lib/overlay/Dropdown/ODropdownSeparator.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import { isElementTruncated } from "@/lib/overlay/Tooltip/useIsTruncated";
import DrilldownFieldCard from "./DrilldownFieldCard.vue";
import DrilldownPanelShell from "./DrilldownPanelShell.vue";
import DrilldownDimensionList, { type DrilldownDimensionItem } from "./DrilldownDimensionList.vue";
import OSplitter from "@/lib/core/Splitter/OSplitter.vue";
import ODrawer from "@/lib/overlay/Drawer/ODrawer.vue";
import useBreakpoint from "@/composables/useBreakpoint";
import { PATTERNS_FIELD } from "./drilldownScoring";
import { quoteIdent, quoteLiteral, recentSplit, sampledFields, usesSampling } from "./drilldownSql";
import { isValueSelection, type DrillDownValueSelection } from "./drilldownFormat";
import { BREAKDOWN_EMPTY_LABEL } from "@/utils/logs/constants";
import { formatPercent } from "./drilldownFormat";
import { formatEventCount } from "@/utils/formatters";
import DrilldownHistogramStrip from "./DrilldownHistogramStrip.vue";
import DrilldownTogetherCard from "./DrilldownTogetherCard.vue";
import { useDrilldownAnalysis } from "./useDrilldownAnalysis";
import { formatChipWindow } from "./drilldownFormat";
import {
  defaultFieldChartKind,
  useFieldChartOverrides,
  type FieldChartKind,
} from "@/utils/fieldChartKind";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import type {
  DrillDownAction,
  DrillDownAnalysisInput,
  DrillDownBaselineMode,
  DrillDownCustomSelection,
  DrillDownHistogramBucket,
  DrillDownPageHistogram,
  DrillDownPreset,
  DrillDownRange,
  DrillDownRow,
  DrillDownSides,
  DrillDownStreamField,
  DrillDownTogether,
} from "./types";

const props = defineProps<{
  streamName: string;
  streamType: string;
  range: DrillDownRange;
  baseFilter: string;
  fields: DrillDownStreamField[];
  samples: Record<string, unknown>[];
  pinned: string[];
  selection: DrillDownRange | null;
  preset: DrillDownPreset | null;
  runKey: number;
  /** A selection beyond time (e.g. a Traces heatmap box); it replaces a brush and wins over presets. */
  customSelection?: DrillDownCustomSelection | null;
  /** What a brush or custom selection is compared against. */
  baselineMode?: DrillDownBaselineMode;
  /** Field-list width in percent, shared with the host page's own field list. */
  sidebarWidth?: number;
  actionLabels?: { showLogs?: I18nText };
  /** The host can't group the search by a field, e.g. a Logs search over several streams. */
  hideGroupBy?: boolean;
  /** Display names for raw values per field; filters keep the raw value. */
  valueLabels?: Record<string, Record<string, string>>;
  /** The page histogram's breakdown; the strip stacks by it and its legend picks the comparison. */
  histogramBreakdown?: { field: string } | null;
  /** The page's own histogram, reused when it matches this run so Drill down sends no histogram query. */
  pageHistogram?: DrillDownPageHistogram | null;
  /** The page's histogram is still loading; the run waits for it rather than querying the same histogram. */
  pageHistogramPending?: boolean;
}>();

const emit = defineEmits<{
  "update:selection": [value: DrillDownRange | null];
  "update:customSelection": [value: DrillDownCustomSelection | null];
  "update:baselineMode": [value: DrillDownBaselineMode];
  "update:sidebarWidth": [value: number];
  "update:preset": [value: DrillDownPreset | null];
  "update:pinned": [value: string[]];
  /** True while any query of the analysis is in flight, so the page's run button can offer Cancel. */
  "update:analyzing": [value: boolean];
  action: [action: DrillDownAction];
  /** The compared slice as soon as the run knows it, so a host's actions never wait for the run to end. */
  sides: [sides: DrillDownSides];
  summary: [
    summary: {
      sides: DrillDownSides;
      rows: DrillDownRow[];
      together: DrillDownTogether | null;
      slowField: string | null;
      slowThreshold: number | null;
      baselineMode: DrillDownBaselineMode;
      customSelection: DrillDownCustomSelection | null;
    },
  ];
}>();

defineSlots<{
  /** Above the field search, where the Logs sidebar keeps its stream select. */
  "sidebar-top"?: () => unknown;
  "header-end"?: () => unknown;
}>();

const { t } = useI18nTyped();
const store = useStore();
const analysis = useDrilldownAnalysis();
const state = analysis.state;

const PAGE_SIZE = 12;
const SKELETON_CARDS = 3;
const RETRY_KEY_STEP = 1_000_000;
const RUN_DEBOUNCE_MS = 150;

// Fields the user closed; they stay hidden until the next run.
const dismissed = ref<Set<string>>(new Set());
const visibleCount = ref(PAGE_SIZE);
const rowsRef = ref<HTMLElement | null>(null);
const started = ref(false);

const timestampColumn = (): string => store.state.zoConfig?.timestamp_column || "_timestamp";

const orgId = (): string => store.state.selectedOrganization?.identifier ?? "";

const chartKinds = useFieldChartOverrides(() => ({
  org: orgId(),
  streamType: props.streamType,
  stream: props.streamName,
}));

// Rank by the result alone, so pinning or checking a field never moves it.
const naturalOrder = (rows: DrillDownRow[], comparing: boolean): string[] =>
  rows
    .map((row, index) => ({
      field: row.field,
      index,
      key: comparing ? (row.score ?? -1) : (row.selectionCoverage ?? -1),
    }))
    .sort((a, b) => b.key - a.key || a.index - b.index)
    .map((item) => item.field);

// A new run clears the rows and buckets; the last ones stay drawn (under the loader line) until new data lands.
const heldRows = ref<DrillDownRow[]>([]);
const heldBuckets = ref<DrillDownHistogramBucket[]>([]);

const refreshing = computed(() => state.value.rows.length === 0 && state.value.pendingFields > 0);

const currentRows = computed(() => (refreshing.value ? heldRows.value : state.value.rows));

const currentBuckets = computed(() =>
  state.value.histogram.length === 0 && state.value.histogramLoading
    ? heldBuckets.value
    : state.value.histogram,
);

watch(
  () => [state.value.rows, state.value.pendingFields] as const,
  ([rows, pending]) => {
    if (rows.length > 0 || pending === 0) heldRows.value = rows;
  },
  { immediate: true },
);

watch(
  () => [state.value.histogram, state.value.histogramLoading] as const,
  ([buckets, loading]) => {
    if (buckets.length > 0 || !loading) heldBuckets.value = buckets;
  },
  { immediate: true },
);

// Panels keep the place they were first shown in; only a change of what is analysed re-ranks them.
const rankOrder = ref<string[]>([]);

watch(
  () => [state.value.rows, state.value.candidateFields] as const,
  ([rows, candidates]) => {
    const known = new Set(rankOrder.value);
    const scored = naturalOrder(
      rows.filter((row) => !known.has(row.field)),
      state.value.comparing,
    );
    scored.forEach((field) => known.add(field));
    const laidOut = (candidates ?? []).filter((field) => !known.has(field));
    const added = [...scored, ...laidOut];
    if (added.length > 0) rankOrder.value = [...rankOrder.value, ...added];
  },
  { immediate: true },
);

const rankIndex = computed(() => new Map(rankOrder.value.map((field, index) => [field, index])));

const orderedRows = computed(() =>
  [...currentRows.value].sort(
    (a, b) =>
      (rankIndex.value.get(a.field) ?? Number.MAX_SAFE_INTEGER) -
      (rankIndex.value.get(b.field) ?? Number.MAX_SAFE_INTEGER),
  ),
);

const filteredRows = computed(() =>
  orderedRows.value.filter((row) => !dismissed.value.has(row.field)),
);

const ID_LIKE_NAME = /(^|_)(id|uuid|guid)$|request_?id|trace_?id|span_?id/i;
const NEAR_UNIQUE_SHARE = 0.01;

// Near-unique values say nothing as a chart, so these only show when the user asks for them.
const isIdLike = (row: DrillDownRow): boolean => {
  if (ID_LIKE_NAME.test(row.field)) return true;
  if (row.kind !== "categorical" || row.field === PATTERNS_FIELD || row.values.length === 0) {
    return false;
  }
  const top = row.values.reduce(
    (acc, value) =>
      Math.max(
        acc,
        value.selectionShare ?? value.selectionBelow ?? 0,
        value.baselineShare ?? value.baselineBelow ?? 0,
      ),
    0,
  );
  return top < NEAR_UNIQUE_SHARE;
};

// The engine names coded values (value.label); Seen together pairs reuse those names.
const fieldValueLabels = computed<Record<string, Record<string, string>>>(() => {
  const labels: Record<string, Record<string, string>> = {};
  for (const row of currentRows.value) {
    for (const value of row.values) {
      if (value.label === undefined || value.raw === null) continue;
      labels[row.field] = { ...labels[row.field], [value.raw]: value.label };
    }
  }
  for (const [field, map] of Object.entries(props.valueLabels ?? {})) {
    labels[field] = { ...labels[field], ...map };
  }
  return labels;
});

// Checkboxes are filters: none checked shows every scored field by rank (paged), some checked shows exactly those.
const filterSet = computed(() => new Set(props.pinned));
const filtering = computed(() => filterSet.value.size > 0);

// The loaded rows tell which fields hold values; a sampled (traces) run judges by its own sample's coverage.
const fieldsWithValues = computed(() =>
  usesSampling(props.streamType) ? null : sampledFields(props.samples, props.fields),
);

// Mostly empty, so they cost a query only once the user asks: a tick, or Load more after the other fields.
const absentFromRows = (field: string): boolean =>
  field !== PATTERNS_FIELD && fieldsWithValues.value?.has(field) === false;

// A logs field the loaded rows held ends as a "No data" panel instead of vanishing from under the reader.
const hasNoData = (row: DrillDownRow): boolean => {
  if (row.field === PATTERNS_FIELD || state.value.fieldErrors?.[row.field]) return false;
  if (row.selectionCoverage !== 0 || (row.baselineCoverage ?? 0) !== 0) return false;
  return usesSampling(props.streamType) || absentFromRows(row.field);
};

const defaultCandidates = computed(() =>
  filteredRows.value.filter((row) => !isIdLike(row) && !hasNoData(row)),
);

interface GridSlot {
  field: string;
  /** Null until the field's data lands; a placeholder stands in and reports when it is on screen. */
  row: DrillDownRow | null;
}

// Laid out but not queried yet: logs panels query only once they are on screen.
const waitingFields = computed(() => {
  const scored = new Set(currentRows.value.map((row) => row.field));
  return (state.value.candidateFields ?? []).filter(
    (field) => !scored.has(field) && !dismissed.value.has(field),
  );
});

const byRank = (a: GridSlot, b: GridSlot) =>
  (rankIndex.value.get(a.field) ?? Number.MAX_SAFE_INTEGER) -
  (rankIndex.value.get(b.field) ?? Number.MAX_SAFE_INTEGER);

const presentSlots = computed<GridSlot[]>(() =>
  [
    ...defaultCandidates.value
      .filter((row) => !absentFromRows(row.field))
      .map((row) => ({ field: row.field, row })),
    ...waitingFields.value
      .filter((field) => !absentFromRows(field))
      .map((field) => ({ field, row: null })),
  ].sort(byRank),
);

// Laid out only on Load more, since the loaded rows show these fields hold mostly nothing.
const absentSlots = computed<GridSlot[]>(() =>
  [
    ...filteredRows.value
      .filter((row) => absentFromRows(row.field) && !isIdLike(row))
      .map((row) => ({ field: row.field, row })),
    ...waitingFields.value
      .filter((field) => absentFromRows(field))
      .map((field) => ({ field, row: null })),
  ].sort(byRank),
);

// How many absent fields the user's Load more clicks have laid out this run.
const absentShown = ref(0);

const slots = computed<GridSlot[]>(() => {
  if (filtering.value) {
    const scored = orderedRows.value.filter((row) => filterSet.value.has(row.field));
    return [
      ...scored.map((row) => ({ field: row.field, row })),
      ...waitingFields.value
        .filter((field) => filterSet.value.has(field))
        .map((field) => ({ field, row: null })),
    ].sort(byRank);
  }
  // Fields Load more laid out stay as "No data" panels, so the grid never shrinks under the reader.
  const absent = absentSlots.value.slice(0, absentShown.value);
  return [...presentSlots.value.slice(0, visibleCount.value), ...absent];
});

const presentMore = computed(
  () => presentSlots.value.length > visibleCount.value || (state.value.remainingFields ?? 0) > 0,
);

const offerAbsent = computed(
  () => !presentMore.value && absentSlots.value.length > absentShown.value,
);

const hasMore = computed(() => !filtering.value && (presentMore.value || offerAbsent.value));

// One page at a time: shows scored fields first, then asks the engine for more once nothing is pending.
const loadMore = () => {
  if (presentSlots.value.length > visibleCount.value) {
    visibleCount.value += PAGE_SIZE;
    return;
  }
  if ((state.value.remainingFields ?? 0) > 0 && state.value.pendingFields === 0) {
    visibleCount.value += PAGE_SIZE;
    analysis.loadMore?.();
  }
};

const onLoadMoreClick = () => {
  if (cancelled.value) resumeLoading();
  else absentShown.value += PAGE_SIZE;
};

const visibleFields = new Set<string>();

// Panels scrolled into view after Cancel query wait here instead of fetching their bins.
const heldBins = new Set<string>();

const onLoadBins = (field: string) => {
  if (cancelled.value) {
    heldBins.add(field);
    return;
  }
  analysis.loadBins(field);
};

// Load more after a cancel resumes everything the cancel held back, on-screen panels first.
const resumeLoading = () => {
  cancelled.value = false;
  for (const field of heldBins) if (visibleFields.has(field)) analysis.loadBins(field);
  heldBins.clear();
  // Panels on screen that the cancel stopped query again; the rest wait until they are seen.
  analysis.setVisibleFields?.([...visibleFields]);
  const scored = new Set(state.value.rows.map((row) => row.field));
  const waiting = new Set(state.value.lazyFields ?? []);
  const unscored = (state.value.candidateFields ?? []).filter(
    (field) => !scored.has(field) && !waiting.has(field),
  );
  if (unscored.length > 0) analysis.scoreFields?.(unscored);
  else if (waiting.size === 0) loadMore();
};

let visibleTimer: ReturnType<typeof setTimeout> | undefined;
const VISIBLE_DEBOUNCE_MS = 100;

// Batched so a scroll reports where the user stopped, not every panel it passed.
const onPanelVisible = (field: string, visible: boolean) => {
  if (visible) visibleFields.add(field);
  else visibleFields.delete(field);
  clearTimeout(visibleTimer);
  // After Cancel query a panel scrolled into view waits for Load more.
  visibleTimer = setTimeout(() => {
    if (!cancelled.value) analysis.setVisibleFields?.([...visibleFields]);
  }, VISIBLE_DEBOUNCE_MS);
};

const moreRef = ref<HTMLElement | null>(null);
let moreObserver: IntersectionObserver | null = null;

// Scrolling near the end loads the next page; it re-observes after each page so a still-visible end keeps loading.
const observeMore = () => {
  moreObserver?.disconnect();
  moreObserver = null;
  const el = moreRef.value;
  if (!el || typeof IntersectionObserver === "undefined") return;
  moreObserver = new IntersectionObserver(
    (entries) => {
      if (!cancelled.value && entries.some((entry) => entry.isIntersecting)) loadMore();
    },
    // eslint-disable-next-line local/no-hardcoded-px -- IntersectionObserver rootMargin parses px/% only
    { rootMargin: "200px 0px" },
  );
  moreObserver.observe(el);
};

watch([moreRef, visibleCount, () => state.value.pendingFields], () => nextTick(observeMore));

onBeforeUnmount(() => moreObserver?.disconnect());

// Checked fields still being scored show under their own names; otherwise a few untitled shells.
const loadingShells = computed<{ key: string; title: I18nText }[]>(() => {
  if (state.value.pendingFields <= 0 || (refreshing.value && heldRows.value.length > 0)) return [];
  const shown = new Set(slots.value.map((slot) => slot.field));
  const named = props.pinned
    .filter((field) => !shown.has(field))
    .map((field) => ({ key: `pending-${field}`, title: raw(field) }));
  if (named.length > 0 || slots.value.length > 0) return named;
  return Array.from({ length: SKELETON_CARDS }, (_, n) => ({
    key: `skeleton-${n}`,
    title: raw(""),
  }));
});

const sidebarOpen = ref(true);
const splitterModel = ref(RAIL_DEFAULT_WIDTH);
// The host's field-list width, when given, so switching between its tabs never moves the sidebar edge.
const sidebarWidthModel = computed(() => props.sidebarWidth ?? splitterModel.value);
// A phone has no room beside the panels, so the rail moves into a drawer that starts closed.
const { isMobile } = useBreakpoint();
const rootRef = ref<HTMLElement | null>(null);
const mobileRailOpen = ref(false);
const railInSplitter = computed(() => sidebarOpen.value && !isMobile.value);
const railOpen = computed(() => (isMobile.value ? mobileRailOpen.value : sidebarOpen.value));
const toggleRail = () => {
  if (isMobile.value) mobileRailOpen.value = !mobileRailOpen.value;
  else sidebarOpen.value = !sidebarOpen.value;
};
const onSidebarWidth = (width: number) => {
  // The collapsed phone splitter must not overwrite the host's desktop width.
  if (isMobile.value) return;
  splitterModel.value = width;
  emit("update:sidebarWidth", width);
};

// Fixed once a run finishes, so checking a field (which scores it on its own) never moves its row.
const sidebarOrder = ref<string[]>([]);

// An empty run would freeze an alphabetical list, so the order is only taken once rows exist.
const freezeSidebar = () => {
  sidebarOrder.value = [];
  if (state.value.rows.length > 0) {
    sidebarOrder.value = dimensionItems.value.map((item) => item.field);
  }
};

watch(
  () => state.value.pendingFields,
  (pending) => {
    if (pending === 0 && sidebarOrder.value.length === 0) freezeSidebar();
  },
);

const dimensionItems = computed<DrilldownDimensionItem[]>(() => {
  const ts = timestampColumn();
  const rowByField = new Map(state.value.rows.map((row) => [row.field, row]));
  const names = new Set(state.value.rows.map((row) => row.field));
  for (const name of railFieldNames(props.fields, ts)) names.add(name);
  const items = [...names].map((field) => {
    const row = rowByField.get(field);
    let metric = "—";
    if (row && state.value.comparing && row.score !== null) metric = formatPercent(row.score);
    else if (row && row.selectionCoverage !== null) metric = formatPercent(row.selectionCoverage);
    return {
      field,
      label: field === PATTERNS_FIELD ? t("drillDown.patterns") : raw(field),
      checked: filterSet.value.has(field),
      metric,
    };
  });
  const unscored = Number.MAX_SAFE_INTEGER;
  const frozen = new Map(sidebarOrder.value.map((field, index) => [field, index]));
  // Unscored fields follow the engine's pre-rank, after every scored one.
  const preRank = new Map((state.value.preRank ?? []).map((field, index) => [field, index]));
  const live = (field: string) =>
    rankIndex.value.get(field) ??
    (preRank.has(field) ? rankOrder.value.length + (preRank.get(field) ?? 0) : unscored);
  const position = (field: string) =>
    frozen.size > 0 ? (frozen.get(field) ?? unscored) : live(field);
  return items.sort(
    (a, b) => position(a.field) - position(b.field) || a.field.localeCompare(b.field),
  );
});

const onToggleDimension = (field: string) => {
  if (filterSet.value.has(field)) {
    emit(
      "update:pinned",
      props.pinned.filter((name) => name !== field),
    );
    return;
  }
  // Asking for a field after a cancel is asking to continue, so the held-back work resumes with it.
  if (cancelled.value) resumeLoading();
  // Filtering never re-runs the analysis; an unscored field is scored on its own and appended.
  if (!state.value.rows.some((row) => row.field === field)) analysis.scoreFields?.([field]);
  emit("update:pinned", [...props.pinned, field]);
};

const clearFilters = () => emit("update:pinned", []);

// Without a p90 the slow preset cannot split the rows, so the run falls back to no comparison.
const slowUnavailable = computed(
  () =>
    props.preset === "slow" &&
    !props.selection &&
    state.value.pendingFields === 0 &&
    (state.value.slowEmpty === true || state.value.sides.mode === "none"),
);

const selectionEmpty = computed(
  () =>
    started.value &&
    state.value.pendingFields === 0 &&
    ((state.value.comparing && state.value.selectionTotal === 0) || slowUnavailable.value),
);

const baselineEmpty = computed(
  () =>
    started.value &&
    state.value.pendingFields === 0 &&
    state.value.comparing &&
    (state.value.baselineEmpty ?? state.value.baselineTotal === 0),
);

// With one side empty there is nothing to compare, so one notice replaces the panels.
const sideEmpty = computed(
  () => selectionEmpty.value || state.value.selectionEmpty === true || baselineEmpty.value,
);

// A combination shown as a finding must clearly favour the selection; weaker ones read as noise.
const TOGETHER_MIN_LIFT = 0.2;

const togetherStrong = computed(() => {
  const together = state.value.together;
  return !!together && together.selectionShare - together.baselineShare >= TOGETHER_MIN_LIFT;
});

const sideEmptyTitle = computed(() => {
  if (baselineEmpty.value && !selectionEmpty.value) return t("drillDown.noBaselineRows");
  if (state.value.sides.mode === "errors") return t("drillDown.noErrors");
  if (state.value.sides.mode === "slow" || slowUnavailable.value) return t("drillDown.noSlow");
  return t("drillDown.noSelectionRows");
});

// Field failures stay in their panels (state.fieldErrors); this is the analysis as a whole failing.
const analysisError = computed(() =>
  state.value.error && !cancelled.value
    ? errorMessage(state.value.errorDetail, state.value.error)
    : "",
);

const retries = ref(0);

const retryRun = () => {
  retries.value += 1;
  runNow();
};

const showEmpty = computed(
  () =>
    started.value &&
    !cancelled.value &&
    !sideEmpty.value &&
    state.value.pendingFields === 0 &&
    !state.value.error &&
    (filtering.value
      ? filteredRows.value.length === 0 && waitingFields.value.length === 0
      : defaultCandidates.value.length === 0 &&
        waitingFields.value.length === 0 &&
        absentShown.value === 0 &&
        (state.value.remainingFields ?? 0) === 0),
);

// Offered only while a brush exists; picking a preset drops the brush.
const WINDOW_OPTION = "window";

const CUSTOM_OPTION = "custom";
const NONE_OPTION = "none";

type CompareValue =
  DrillDownPreset | typeof WINDOW_OPTION | typeof CUSTOM_OPTION | typeof NONE_OPTION;

interface CompareOption {
  value: CompareValue;
  label: I18nText;
  info: I18nText;
  disabled?: boolean;
}

const compareOpen = ref(false);

const compareOptions = computed<CompareOption[]>(() => {
  const rules = state.value.presetRules ?? {};
  const options: CompareOption[] = props.customSelection
    ? [
        {
          value: CUSTOM_OPTION,
          label: t("drillDown.compareCustom"),
          info: t("drillDown.compareCustomInfo"),
        },
      ]
    : [
        {
          value: WINDOW_OPTION,
          label: t("drillDown.compareWindow"),
          info: t("drillDown.compareWindowInfo"),
          // Listed before any drag so the window comparison is discoverable; dragging needs buckets to drag on.
          disabled: !props.selection && currentBuckets.value.length === 0,
        },
      ];
  if (state.value.errorsPresetAvailable || props.preset === "errors") {
    options.push({
      value: "errors",
      label: t("drillDown.compareErrors"),
      info: rules.errors
        ? t("drillDown.compareErrorsRuleInfo", { rule: rules.errors })
        : t("drillDown.compareErrorsInfo"),
    });
  }
  const slowField = state.value.slowPresetField;
  if ((state.value.slowPresetAvailable && slowField) || props.preset === "slow") {
    options.push({
      value: "slow",
      label: t("drillDown.compareSlowAny"),
      info: slowField
        ? t("drillDown.compareSlowInfo", { field: slowField })
        : t("drillDown.compareSlowAnyInfo"),
    });
  }
  if (props.baseFilter.trim() !== "" || props.preset === "filter") {
    options.push({
      value: "filter",
      label: t("drillDown.compareFilter"),
      info: t("drillDown.compareFilterInfo"),
    });
  }
  options.push({
    value: "recent",
    label: t("drillDown.compareRecent"),
    info: t("drillDown.compareRecentInfo"),
  });
  return [
    {
      value: NONE_OPTION,
      label:
        props.streamType === "traces"
          ? t("drillDown.compareNoneSpans")
          : t("drillDown.compareNone"),
      info: t("drillDown.compareNoneInfo"),
    },
    ...options,
  ];
});

// Recent vs earlier selects the range's second half, so the strip bands it like a brushed window.
const selectedSpan = computed<DrillDownRange | null>(() =>
  activeCompare.value === "recent" && props.range.end > props.range.start
    ? { start: recentSplit(props.range).mid, end: props.range.end }
    : null,
);

// Window picked before any drag: the view waits for the user's own window instead of guessing one.
const awaitingWindow = ref(false);
let dismissWindowToast: DismissFn | null = null;
watch(awaitingWindow, (awaiting) => {
  dismissWindowToast?.();
  dismissWindowToast = awaiting
    ? toast({ variant: "info", message: t("drillDown.dragToSelect") })
    : null;
});
watch(
  () => [props.selection, props.customSelection],
  () => {
    if (props.selection || props.customSelection) awaitingWindow.value = false;
  },
);
// Another stream or a comparison set from outside (a link, a restore) replaces the pending pick.
watch(
  () => [props.streamName, props.streamType, props.preset],
  () => {
    awaitingWindow.value = false;
  },
);
// Without buckets there is nothing to drag on, so the prompt would hide the real empty state.
watch(
  () => currentBuckets.value.length === 0 && !state.value.histogramLoading,
  (nothingToDrag) => {
    if (nothingToDrag) awaitingWindow.value = false;
  },
);
onBeforeUnmount(() => dismissWindowToast?.());

const activeCompare = computed<CompareValue>(() => {
  if (props.customSelection) return CUSTOM_OPTION;
  if (props.selection || awaitingWindow.value) return WINDOW_OPTION;
  return props.preset ?? NONE_OPTION;
});

// Compare is the point of the page, so it stands out until the user has made any comparison choice.
const comparePicked = ref(false);
watch(activeCompare, (value) => {
  if (value !== NONE_OPTION) comparePicked.value = true;
});
const compareAccent = computed(() => !comparePicked.value && activeCompare.value === NONE_OPTION);

// The baseline choice only applies to a brush or custom selection; presets keep their own.
const hasManualSelection = computed(() => !!props.selection || !!props.customSelection);

// "Before" is the window ahead of the brushed one, so without a window there is nothing before to compare with.
const baselineModeValue = computed<DrillDownBaselineMode>(() =>
  props.selection ? (props.baselineMode ?? "rest") : "rest",
);

// A value pick drops the brush and hides the baseline menu, so the host must not keep a "before" it cannot undo.
watch(
  () => !props.selection && !!props.customSelection && props.baselineMode === "before",
  (stuck) => {
    if (stuck) emit("update:baselineMode", "rest");
  },
  { immediate: true },
);

const BASELINE_MODES: DrillDownBaselineMode[] = ["rest", "before"];

const baselineModeLabel = (mode: DrillDownBaselineMode): I18nText =>
  mode === "rest" ? t("drillDown.baselineRest") : t("drillDown.baselineBefore");

const onBaselineMode = (mode: DrillDownBaselineMode) => {
  if (mode !== baselineModeValue.value) emit("update:baselineMode", mode);
};

const NUMERIC_TYPE = /^(u?int|float|double|decimal)/i;

// An empty group of a non-string field can only be NULL; comparing it with '' fails the cast.
const legendSelection = (field: string, value: string): DrillDownValueSelection => {
  const column = quoteIdent(field);
  const type = props.fields.find((item) => item.name === field)?.type ?? "";
  let sql = `${column} = ${quoteLiteral(value)}`;
  if (value === "") {
    sql = NUMERIC_TYPE.test(type) ? `${column} IS NULL` : `(${column} IS NULL OR ${column} = '')`;
  }
  const shown = value === "" ? BREAKDOWN_EMPTY_LABEL : value;
  return {
    kind: "value",
    field,
    value,
    sql,
    label: t("drillDown.fieldEquals", { field, value: shown }),
  };
};

const activeSeries = computed<string | null>(() => {
  const field = props.histogramBreakdown?.field;
  const custom = props.customSelection;
  if (!field || !isValueSelection(custom) || custom.field !== field) return null;
  return (state.value.histogramSeries ?? []).includes(custom.value) ? custom.value : null;
});

const onLegend = (key: string) => {
  const field = props.histogramBreakdown?.field;
  if (!field) return;
  if (activeSeries.value === key) {
    emit("update:customSelection", null);
    return;
  }
  if (props.selection) emit("update:selection", null);
  emit("update:customSelection", legendSelection(field, key));
};

const clearManualSelection = () => {
  if (props.customSelection) emit("update:customSelection", null);
  if (props.selection) emit("update:selection", null);
};

const compareLabel = computed<I18nText>(() =>
  activeCompare.value === NONE_OPTION
    ? t("drillDown.compare")
    : (compareOptions.value.find((option) => option.value === activeCompare.value)?.label ??
      t("drillDown.compare")),
);

const timezone = computed<string>(() => store.state.timezone || "UTC");

const fallbackSelectionRule = (): string => {
  if (props.customSelection) return props.customSelection.label;
  if (props.selection) return formatChipWindow(props.selection, timezone.value);
  const mode = state.value.sides.mode;
  if (mode === "errors") return t("drillDown.presetErrors");
  if (mode === "filter") return props.baseFilter.trim() || t("drillDown.presetFilter");
  if (mode === "slow") {
    const field = state.value.slowPresetField;
    return field ? t("drillDown.compareSlow", { field }) : t("drillDown.compareSlowAny");
  }
  return "";
};

const selectedRule = computed<string>(() => {
  if (!state.value.comparing && !hasManualSelection.value) return "";
  return state.value.rule?.selection || fallbackSelectionRule();
});

const baselineRule = computed<string>(() => {
  if (!selectedRule.value) return "";
  return state.value.rule?.baseline || t("drillDown.rule.everythingElse");
});

const rowCount = (total: number | null): string =>
  total === null ? "" : t("drillDown.rowCount", { count: formatEventCount(total) }, total);

const selectionCount = computed(() => rowCount(state.value.selectionTotal));

const selectedChipRef = ref<HTMLElement | null>(null);
const baselineChipRef = ref<HTMLElement | null>(null);
const chipCut = ref({ selected: false, baseline: false });

// A chip is cut when its rule is clipped or its row count is hidden for width; then its tooltip spells it out.
const chipIsCut = (chip: HTMLElement | null): boolean => {
  if (!chip) return false;
  const rule = chip.querySelector('[data-test="o-truncated-text"]');
  const count = chip.querySelector(".tabular-nums");
  return isElementTruncated(rule) || (count !== null && getComputedStyle(count).display === "none");
};

const measureChips = () => {
  chipCut.value = {
    selected: chipIsCut(selectedChipRef.value),
    baseline: chipIsCut(baselineChipRef.value),
  };
};

// Only a sampled (traces) run sets state.sample; chip counts stay exact, panel shares are the sample's.
const sideTotals = computed(() => ({
  selection: state.value.selectionTotal,
  baseline: state.value.baselineTotal,
}));

const sampleNotes = computed<I18nText[]>(() => {
  const sample = state.value.sample;
  if (!sample) return [];
  const notes: I18nText[] = [];
  if (sample.estimated) {
    notes.push(
      t("drillDown.sampleEstimate", { count: formatEventCount(sample.size) }, sample.size),
    );
  }
  if (sample.cappedBaseline) {
    notes.push(
      t("drillDown.baselineCapped", {
        range: formatChipWindow(sample.cappedBaseline, timezone.value),
      }),
    );
  }
  return notes;
});
const baselineCount = computed(() => rowCount(state.value.baselineTotal));

const isPreset = (value: CompareValue): value is DrillDownPreset =>
  value !== WINDOW_OPTION && value !== CUSTOM_OPTION && value !== NONE_OPTION;

// A window, legend value or box replaces the comparison, so its clear leaves this preset (null: All events).
let presetAfterClear: DrillDownPreset | null = null;

// Emitted once the clear has landed: a host patching from its last state would otherwise restore the selection.
watch(hasManualSelection, (manual, was) => {
  if (manual || !was) return;
  const next = presetAfterClear;
  presetAfterClear = null;
  if (next !== props.preset) emit("update:preset", next);
});

const onPresetChange = (value: CompareValue) => {
  comparePicked.value = true;
  awaitingWindow.value = value === WINDOW_OPTION && !props.selection;
  if (value === NONE_OPTION) {
    presetAfterClear = null;
    if (hasManualSelection.value) clearManualSelection();
    else if (props.preset !== null) emit("update:preset", null);
    return;
  }
  if (value === WINDOW_OPTION) return;
  if (!isPreset(value)) return;
  // A brush or custom selection wins over a preset, so picking one drops it to let the preset apply.
  if (hasManualSelection.value) {
    presetAfterClear = value;
    clearManualSelection();
  } else if (value !== props.preset) emit("update:preset", value);
};

const onSetKind = (field: string, kind: FieldChartKind) => {
  const type = props.fields.find((item) => item.name === field)?.type;
  // Storing only departures from the default lets a later default change reach this field.
  chartKinds.set(field, kind === defaultFieldChartKind({ name: field, type }) ? null : kind);
  analysis.rescoreField?.(field);
};

// With filters × unchecks the field; without, it hides the panel from the ranked list until the next run.
const onDismiss = (field: string) => {
  if (filtering.value) {
    emit(
      "update:pinned",
      props.pinned.filter((name) => name !== field),
    );
    return;
  }
  dismissed.value = new Set([...dismissed.value, field]);
};

// Re-running the same analysis keeps the panel order; a different one ranks afresh.
watch(
  () =>
    [
      props.streamName,
      props.streamType,
      props.baseFilter,
      props.selection?.start,
      props.selection?.end,
      props.customSelection?.sql,
      baselineModeValue.value,
      props.preset,
    ].join("\u0000"),
  () => {
    rankOrder.value = [];
  },
);

watch(
  () => props.streamName,
  () => {
    sidebarOrder.value = [];
    heldRows.value = [];
    heldBuckets.value = [];
  },
);

const buildInput = (): DrillDownAnalysisInput => ({
  org: orgId(),
  streamName: props.streamName,
  streamType: props.streamType,
  range: props.range,
  baseFilter: props.baseFilter,
  fields: props.fields,
  samples: props.samples,
  pinned: props.pinned,
  selection: props.selection,
  customSelection: props.customSelection ?? null,
  histogramBreakdown: props.histogramBreakdown ?? null,
  pageHistogram: props.pageHistogram ?? null,
  pageHistogramPending: props.pageHistogramPending === true,
  baselineMode: baselineModeValue.value,
  preset: props.preset,
  timestampColumn: timestampColumn(),
  // A retry must skip the analysis cache; the page only bumps its counter by one per run.
  runKey: props.runKey + retries.value * RETRY_KEY_STEP,
  kindOverrides: { ...chartKinds.overrides.value },
});

let runTimer: ReturnType<typeof setTimeout> | undefined;

const analyzing = computed(
  () =>
    state.value.pendingFields > 0 ||
    state.value.histogramLoading ||
    (state.value.rescoringFields?.length ?? 0) > 0,
);

watch(analyzing, (value) => emit("update:analyzing", value), { immediate: true });

// Set by the page's Cancel query, so a stopped run reads as cancelled rather than empty.
const cancelled = ref(false);

const cancel = () => {
  cancelled.value = true;
  heldBins.clear();
  staleFields.value = new Set();
  analysis.cancel();
};

defineExpose({ cancel });

// Per panel: a field is stale from a run's start until that run hands over a new row for it.
const staleFields = ref<Set<string>>(new Set());
const rowSeen = new Map<string, DrillDownRow>();

watch(
  () => state.value.rows,
  (rows) => {
    if (staleFields.value.size === 0) return;
    const next = new Set(staleFields.value);
    for (const row of rows) {
      if (rowSeen.get(row.field) !== row) next.delete(row.field);
    }
    if (next.size !== staleFields.value.size) staleFields.value = next;
  },
);

const markStale = () => {
  rowSeen.clear();
  currentRows.value.forEach((row) => rowSeen.set(row.field, row));
  staleFields.value = new Set(rowSeen.keys());
};

const runNow = () => {
  clearTimeout(runTimer);
  runTimer = undefined;
  if (!props.streamName) return;
  started.value = true;
  visibleCount.value = PAGE_SIZE;
  absentShown.value = 0;
  dismissed.value = new Set();
  cancelled.value = false;
  markStale();
  analysis.run(buildInput());
};

// Panels show their loader from the change itself, not only once the debounced run starts.
const scheduleRun = () => {
  markStale();
  clearTimeout(runTimer);
  runTimer = setTimeout(runNow, RUN_DEBOUNCE_MS);
};

onMounted(runNow);

// The page rebuilds these arrays on every response, so only a content change may start a run.
const fieldsSignature = computed(() =>
  props.fields.map((field) => `${field.name}:${field.type ?? ""}`).join("\u0000"),
);
const samplesSignature = computed(() => {
  const { samples } = props;
  if (samples.length === 0) return "0";
  return `${samples.length}:${JSON.stringify(samples[0])}:${JSON.stringify(samples[samples.length - 1])}`;
});

watch(
  () => [
    props.streamName,
    props.streamType,
    props.range.start,
    props.range.end,
    props.baseFilter,
    fieldsSignature.value,
    samplesSignature.value,
    props.selection?.start,
    props.selection?.end,
    props.customSelection?.sql,
    baselineModeValue.value,
    props.preset,
    props.runKey,
  ],
  scheduleRun,
);

// The page's histogram lands after the run starts; handing it over spares the run its own histogram query.
watch(
  () => [props.pageHistogram, props.pageHistogramPending] as const,
  ([page, pending]) => analysis.setPageHistogram?.(page ?? null, pending === true),
);

// The breakdown only shapes the histogram strip, so a change refetches that alone, never the field stats.
watch(
  () => props.histogramBreakdown?.field,
  () => analysis.setHistogramBreakdown?.(props.histogramBreakdown ?? null),
);

onBeforeUnmount(() => {
  clearTimeout(visibleTimer);
  clearTimeout(runTimer);
  analysis.cancel();
  if (analyzing.value) emit("update:analyzing", false);
});

// A pending slow threshold reads as "none"; the host keeps the last slice until the new one lands.
watch(
  () => state.value.sides,
  (sides) => {
    if (sides.mode !== "none") emit("sides", sides);
  },
  { immediate: true },
);

// The composable bumps runId when a run completes, cache restores included.
watch(
  () => state.value.runId,
  (runId) => {
    if (runId === undefined || !started.value) return;
    freezeSidebar();
    staleFields.value = new Set();
    emit("summary", {
      sides: state.value.sides,
      rows: state.value.rows,
      together: state.value.together,
      slowField: state.value.slowPresetField ?? null,
      slowThreshold: state.value.slowThreshold ?? null,
      baselineMode: baselineModeValue.value,
      customSelection: props.customSelection ?? null,
    });
  },
);

const isEditable = (target: EventTarget | null): boolean =>
  target instanceof HTMLElement &&
  (target.isContentEditable || target.closest("input, textarea, select") !== null);

// Esc inside the header's stream picker belongs to the picker, not to the selection.
const onEscape = (event: KeyboardEvent) => {
  if (event.defaultPrevented || isEditable(event.target)) return;
  if (awaitingWindow.value) awaitingWindow.value = false;
  else if (hasManualSelection.value) clearManualSelection();
};

const ARROW_STEPS: Record<string, "row" | -1 | 1> = {
  ArrowDown: "row",
  ArrowUp: "row",
  ArrowLeft: -1,
  ArrowRight: 1,
};

// Runs in capture so the arrows move between cards before a menu trigger opens on ArrowDown.
const onGridKeydown = (event: KeyboardEvent) => {
  const grid = rowsRef.value;
  const target = event.target;
  const kind = ARROW_STEPS[event.key];
  if (kind === undefined || !grid || !(target instanceof HTMLElement)) return;
  if (!target.hasAttribute("data-drilldown-focus")) return;
  const cards = Array.from(grid.querySelectorAll<HTMLElement>('[data-test="logs-drilldown-card"]'));
  const current = target.closest<HTMLElement>('[data-test="logs-drilldown-card"]');
  const index = current ? cards.indexOf(current) : -1;
  if (index < 0) return;
  const columns = Math.max(
    1,
    getComputedStyle(grid).gridTemplateColumns.split(" ").filter(Boolean).length,
  );
  const step = kind === "row" ? (event.key === "ArrowDown" ? columns : -columns) : kind;
  const next = cards[index + step];
  if (!next) return;
  event.preventDefault();
  event.stopPropagation();
  (next.querySelector<HTMLElement>("[data-drilldown-focus]") ?? next).focus();
};
</script>
