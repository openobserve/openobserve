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
  <div
    data-test="logs-drilldown"
    class="flex h-full min-h-0 overflow-hidden"
    @keydown.esc="onEscape"
  >
    <OSplitter
      :model-value="sidebarOpen ? splitterModel : 0"
      :limits="sidebarOpen ? SPLITTER_LIMITS : [0, 0]"
      :disable="!sidebarOpen"
      class="h-full min-w-0 flex-1"
      @update:model-value="splitterModel = $event"
    >
      <template #before>
        <DrilldownDimensionList
          v-if="sidebarOpen"
          :items="dimensionItems"
          @toggle="onToggleDimension"
        >
          <template #top><slot name="sidebar-top" /></template>
        </DrilldownDimensionList>
      </template>
      <template #separator>
        <div
          v-if="sidebarOpen"
          class="hover:bg-splitter-hover h-full w-1 bg-transparent transition-colors"
        />
      </template>
      <template #after>
        <div class="flex h-full min-h-0 min-w-0 flex-col">
          <div
            class="border-card-glass-border flex min-h-10 shrink-0 flex-wrap items-center gap-2 border-b px-1.5 py-1.5"
          >
            <OButton
              variant="outline"
              size="icon-chip"
              class="shrink-0"
              data-test="logs-drilldown-dimensions-toggle"
              :aria-label="
                sidebarOpen ? t('drillDown.collapseFields') : t('drillDown.expandFields')
              "
              @click="sidebarOpen = !sidebarOpen"
            >
              <OIcon
                :name="sidebarOpen ? 'keyboard-double-arrow-left' : 'keyboard-double-arrow-right'"
                size="sm"
              />
              <OTooltip
                :content="sidebarOpen ? t('drillDown.collapseFields') : t('drillDown.expandFields')"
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
                  variant="outline"
                  size="xs"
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
            </ODropdown>
            <span
              v-if="selectedRule"
              data-test="logs-drilldown-selected-chip"
              class="border-drilldown-selection/50 bg-drilldown-selection/15 text-text-heading rounded-default flex h-7 min-w-0 items-center gap-1.5 border px-2 text-xs font-medium whitespace-nowrap"
            >
              <span class="bg-drilldown-selection size-2 shrink-0 rounded-full" />
              <span class="shrink-0">{{ t("drillDown.selection") }}</span>
              <span class="text-text-secondary shrink-0">{{ raw("·") }}</span>
              <span
                role="button"
                tabindex="0"
                data-test="logs-drilldown-selected-rule"
                class="min-w-0 cursor-pointer font-mono hover:underline"
                @click="compareOpen = true"
                @keydown.enter.prevent="compareOpen = true"
              >
                <OTruncatedText class="max-w-56">{{ selectedRule }}</OTruncatedText>
              </span>
              <template v-if="selectionCount">
                <span class="text-text-secondary shrink-0">{{ raw("·") }}</span>
                <span class="shrink-0 tabular-nums">{{ selectionCount }}</span>
              </template>
              <OButton
                v-if="selection"
                variant="ghost"
                size="icon-chip"
                class="-me-1 size-4!"
                data-test="logs-drilldown-strip-clear"
                :aria-label="t('drillDown.clearSelection')"
                @click="emit('update:selection', null)"
              >
                <OIcon name="close" size="xs" />
              </OButton>
            </span>
            <span
              v-if="baselineRule"
              data-test="logs-drilldown-baseline-chip"
              class="border-drilldown-baseline/50 bg-drilldown-baseline/15 text-text-heading rounded-default flex h-7 min-w-0 items-center gap-1.5 border px-2 text-xs font-medium whitespace-nowrap"
            >
              <span class="bg-drilldown-baseline size-2 shrink-0 rounded-full" />
              <span class="shrink-0">{{ t("drillDown.baseline") }}</span>
              <span class="text-text-secondary shrink-0">{{ raw("·") }}</span>
              <OTruncatedText class="max-w-56 min-w-0">{{ baselineRule }}</OTruncatedText>
              <template v-if="baselineCount">
                <span class="text-text-secondary shrink-0">{{ raw("·") }}</span>
                <span class="shrink-0 tabular-nums">{{ baselineCount }}</span>
              </template>
            </span>
            <span class="flex-1" />
            <span v-if="state.pendingFields > 0" class="flex items-center gap-1.5">
              <OSpinner size="xs" />
              <OButton
                variant="outline"
                size="chip"
                data-test="logs-drilldown-cancel"
                @click="analysis.cancel()"
              >
                {{ t("common.cancel") }}
              </OButton>
            </span>
            <OSwitch
              v-if="state.comparing"
              data-test="logs-drilldown-hide-baseline-only"
              size="sm"
              :model-value="hideBaselineOnly"
              :label="t('drillDown.hideBaselineOnly')"
              @update:model-value="emit('update:hideBaselineOnly', $event === true)"
            />
            <slot name="header-end" />
          </div>

          <div class="px-page-edge flex shrink-0 flex-col gap-2 pt-1">
            <DrilldownHistogramStrip
              :buckets="state.histogram"
              :interval="state.histogramInterval"
              :loading="state.histogramLoading"
              :range="range"
              :selection="selection"
              @update:selection="emit('update:selection', $event)"
            />

            <OInlineNotice
              v-if="state.error"
              variant="error"
              data-test="logs-drilldown-error"
              :text="raw(state.error)"
            />

            <DrilldownTogetherCard
              v-if="!selectionEmpty && state.comparing && state.together"
              :together="state.together"
              @action="emit('action', $event)"
            />
          </div>

          <OContent class="@container flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto py-3">
            <OEmptyState
              v-if="selectionEmpty"
              data-test="logs-drilldown-selection-empty"
              size="inline"
              :title="selectionEmptyTitle"
              hide-action
            />

            <template v-else>
              <div
                ref="rowsRef"
                role="list"
                data-test="logs-drilldown-rows"
                class="grid grid-cols-1 gap-3 @min-[36rem]:grid-cols-2 @min-[56rem]:grid-cols-3"
                @keydown.capture="onGridKeydown"
              >
                <DrilldownFieldCard
                  v-for="row in visibleRows"
                  :key="row.field"
                  role="listitem"
                  :row="row"
                  :comparing="state.comparing"
                  :hide-baseline-only="hideBaselineOnly"
                  @action="emit('action', $event)"
                  @set-kind="onSetKind"
                  @load-bins="analysis.loadBins($event)"
                  @dismiss="onDismiss"
                />
                <template v-if="state.pendingFields > 0">
                  <div
                    v-for="n in SKELETON_CARDS"
                    :key="`skeleton-${n}`"
                    data-test="logs-drilldown-card-skeleton"
                    class="border-border-default rounded-default flex flex-col overflow-hidden border"
                  >
                    <PanelBar class="w-full"><OSkeleton type="text" class="h-3 w-1/3" /></PanelBar>
                    <div class="h-55 p-2"><OSkeleton type="rect" class="h-full w-full" /></div>
                  </div>
                </template>
              </div>

              <OButton
                v-if="defaultCandidates.length > visibleCount"
                variant="outline"
                size="sm"
                class="self-center"
                data-test="logs-drilldown-show-more"
                @click="visibleCount += PAGE_SIZE"
              >
                {{ t("drillDown.showMore") }}
              </OButton>
            </template>

            <OEmptyState
              v-if="showEmpty"
              data-test="logs-drilldown-empty"
              size="inline"
              :title="t('drillDown.noFields')"
              hide-action
            />
          </OContent>
        </div>
      </template>
    </OSplitter>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useStore } from "vuex";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import OButton from "@/lib/core/Button/OButton.vue";
import OContent from "@/lib/core/Content/OContent.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OInlineNotice from "@/lib/feedback/InlineNotice/OInlineNotice.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OSwitch from "@/lib/forms/Switch/OSwitch.vue";
import DrilldownFieldCard from "./DrilldownFieldCard.vue";
import DrilldownDimensionList, { type DrilldownDimensionItem } from "./DrilldownDimensionList.vue";
import OSplitter from "@/lib/core/Splitter/OSplitter.vue";
import { PATTERNS_FIELD } from "./drilldownScoring";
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
import PanelBar from "@/components/common/PanelBar.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import type {
  DrillDownAction,
  DrillDownAnalysisInput,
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
  hideBaselineOnly: boolean;
  runKey: number;
}>();

const emit = defineEmits<{
  "update:selection": [value: DrillDownRange | null];
  "update:preset": [value: DrillDownPreset | null];
  "update:pinned": [value: string[]];
  "update:hideBaselineOnly": [value: boolean];
  action: [action: DrillDownAction];
  summary: [
    summary: {
      sides: DrillDownSides;
      rows: DrillDownRow[];
      together: DrillDownTogether | null;
      slowField: string | null;
      slowThreshold: number | null;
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
const RUN_DEBOUNCE_MS = 150;

// Fields the user closed; they stay hidden until the stream changes.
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

// Frozen between completed runs so streaming batches only append, never reshuffle.
const rankOrder = ref<string[]>([]);

watch(
  () => state.value.rows,
  (rows) => {
    const known = new Set(rankOrder.value);
    const added = naturalOrder(
      rows.filter((row) => !known.has(row.field)),
      state.value.comparing,
    );
    if (added.length > 0) rankOrder.value = [...rankOrder.value, ...added];
  },
  { immediate: true },
);

const rankIndex = computed(() => new Map(rankOrder.value.map((field, index) => [field, index])));

const orderedRows = computed(() =>
  [...state.value.rows].sort(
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

const defaultCandidates = computed(() => filteredRows.value.filter((row) => !isIdLike(row)));

const autoShown = computed(
  () => new Set(defaultCandidates.value.slice(0, visibleCount.value).map((row) => row.field)),
);

const isShown = (field: string): boolean =>
  !dismissed.value.has(field) && (props.pinned.includes(field) || autoShown.value.has(field));

const visibleRows = computed(() => filteredRows.value.filter((row) => isShown(row.field)));

const SPLITTER_LIMITS: [number, number] = [15, 40];
const sidebarOpen = ref(true);
const splitterModel = ref(22);

const dimensionItems = computed<DrilldownDimensionItem[]>(() => {
  const ts = timestampColumn();
  const rowByField = new Map(state.value.rows.map((row) => [row.field, row]));
  const names = new Set(state.value.rows.map((row) => row.field));
  for (const field of props.fields) {
    if (field.label === true || field.name === ts || field.name.startsWith("_")) continue;
    names.add(field.name);
  }
  const items = [...names].map((field) => {
    const row = rowByField.get(field);
    let metric = "—";
    if (row && state.value.comparing && row.score !== null) metric = formatPercent(row.score);
    else if (row && row.selectionCoverage !== null) metric = formatPercent(row.selectionCoverage);
    return {
      field,
      label: field === PATTERNS_FIELD ? t("drillDown.patterns") : raw(field),
      checked: isShown(field),
      metric,
    };
  });
  const unscored = Number.MAX_SAFE_INTEGER;
  return items.sort(
    (a, b) =>
      (rankIndex.value.get(a.field) ?? unscored) - (rankIndex.value.get(b.field) ?? unscored) ||
      a.field.localeCompare(b.field),
  );
});

const onToggleDimension = (field: string) => {
  if (isShown(field)) {
    onDismiss(field);
    return;
  }
  const next = new Set(dismissed.value);
  next.delete(field);
  dismissed.value = next;
  // Pinning never re-runs the analysis; an unscored field is scored on its own and appended.
  if (!state.value.rows.some((row) => row.field === field)) analysis.scoreFields?.([field]);
  if (field !== PATTERNS_FIELD && !props.pinned.includes(field)) {
    emit("update:pinned", [...props.pinned, field]);
  }
};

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

const selectionEmptyTitle = computed(() => {
  if (state.value.sides.mode === "errors") return t("drillDown.noErrors");
  if (state.value.sides.mode === "slow" || slowUnavailable.value) return t("drillDown.noSlow");
  return t("drillDown.noSelectionRows");
});

const showEmpty = computed(
  () =>
    started.value &&
    !selectionEmpty.value &&
    state.value.pendingFields === 0 &&
    !state.value.error &&
    filteredRows.value.length === 0,
);

// Offered only while a brush exists; picking a preset drops the brush.
const WINDOW_OPTION = "window";

type CompareValue = DrillDownPreset | typeof WINDOW_OPTION;

interface CompareOption {
  value: CompareValue;
  label: I18nText;
  info: I18nText;
}

const compareOpen = ref(false);

const compareOptions = computed<CompareOption[]>(() => {
  const rules = state.value.presetRules ?? {};
  const options: CompareOption[] = props.selection
    ? [
        {
          value: WINDOW_OPTION,
          label: t("drillDown.compareWindow"),
          info: t("drillDown.compareWindowInfo"),
        },
      ]
    : [];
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
  return options;
});

const activeCompare = computed<CompareValue | null>(() =>
  props.selection ? WINDOW_OPTION : props.preset,
);

const compareLabel = computed<I18nText>(
  () =>
    compareOptions.value.find((option) => option.value === activeCompare.value)?.label ??
    t("drillDown.compare"),
);

const timezone = computed<string>(() => store.state.timezone || "UTC");

const fallbackSelectionRule = (): string => {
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
  if (!state.value.comparing && !props.selection) return "";
  return state.value.rule?.selection || fallbackSelectionRule();
});

const baselineRule = computed<string>(() => {
  if (!selectedRule.value) return "";
  return state.value.rule?.baseline || t("drillDown.rule.everythingElse");
});

const rowCount = (total: number | null): string =>
  total === null ? "" : t("drillDown.rowCount", { count: formatEventCount(total) }, total);

const selectionCount = computed(() => rowCount(state.value.selectionTotal));
const baselineCount = computed(() => rowCount(state.value.baselineTotal));

const isPreset = (value: CompareValue): value is DrillDownPreset => value !== WINDOW_OPTION;

const onPresetChange = (value: CompareValue) => {
  if (!isPreset(value)) return;
  // A brush wins over a preset, so picking one drops the brush to let it apply.
  if (props.selection) emit("update:selection", null);
  if (value !== props.preset) emit("update:preset", value);
};

const onSetKind = (field: string, kind: FieldChartKind) => {
  const type = props.fields.find((item) => item.name === field)?.type;
  // Storing only departures from the default lets a later default change reach this field.
  chartKinds.set(field, kind === defaultFieldChartKind({ name: field, type }) ? null : kind);
  analysis.rescoreField?.(field);
};

const onDismiss = (field: string) => {
  dismissed.value = new Set([...dismissed.value, field]);
  if (props.pinned.includes(field)) {
    emit(
      "update:pinned",
      props.pinned.filter((name) => name !== field),
    );
  }
};

watch(
  () => props.streamName,
  () => {
    rankOrder.value = [];
    dismissed.value = new Set();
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
  preset: props.preset,
  timestampColumn: timestampColumn(),
  runKey: props.runKey,
  kindOverrides: { ...chartKinds.overrides.value },
});

let runTimer: ReturnType<typeof setTimeout> | undefined;

const runNow = () => {
  clearTimeout(runTimer);
  runTimer = undefined;
  if (!props.streamName) return;
  started.value = true;
  visibleCount.value = PAGE_SIZE;
  analysis.run(buildInput());
};

const scheduleRun = () => {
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
    props.preset,
    props.runKey,
  ],
  scheduleRun,
);

onBeforeUnmount(() => {
  clearTimeout(runTimer);
  analysis.cancel();
});

// The composable bumps runId when a run completes, cache restores included.
watch(
  () => state.value.runId,
  (runId) => {
    if (runId === undefined || !started.value) return;
    rankOrder.value = naturalOrder(state.value.rows, state.value.comparing);
    emit("summary", {
      sides: state.value.sides,
      rows: state.value.rows,
      together: state.value.together,
    });
  },
);

const isEditable = (target: EventTarget | null): boolean =>
  target instanceof HTMLElement &&
  (target.isContentEditable || target.closest("input, textarea, select") !== null);

// Esc inside the header's stream picker belongs to the picker, not to the selection.
const onEscape = (event: KeyboardEvent) => {
  if (event.defaultPrevented || !props.selection || isEditable(event.target)) return;
  emit("update:selection", null);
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
