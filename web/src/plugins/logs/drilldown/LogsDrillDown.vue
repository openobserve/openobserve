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
  <div data-test="logs-drilldown" class="flex h-full min-h-0 flex-col" @keydown.esc="onEscape">
    <div
      class="border-card-glass-border px-page-edge flex shrink-0 flex-wrap items-center gap-2 border-b py-1.5"
    >
      <slot name="header-start" />
      <span
        class="text-text-heading flex shrink-0 items-center gap-2 text-sm font-semibold"
        data-test="logs-drilldown-title"
      >
        {{ t("drillDown.insights") }}
        <OIcon name="timeline" size="md" />
      </span>
      <span
        data-test="logs-drilldown-baseline-chip"
        class="border-drilldown-baseline/50 bg-drilldown-baseline/20 text-text-heading rounded-default text-2xs flex items-center gap-1 border px-2 py-1 font-medium whitespace-nowrap"
      >
        <span class="text-text-secondary">{{ t("drillDown.baseline") }}</span>
        <span class="tabular-nums">{{ baselineChipText }}</span>
      </span>
      <span
        v-if="selectedChipText"
        data-test="logs-drilldown-selected-chip"
        class="border-drilldown-selection/50 bg-drilldown-selection/20 text-text-heading rounded-default text-2xs flex items-center gap-1 border px-2 py-1 font-medium whitespace-nowrap"
      >
        <span class="text-text-secondary">{{ t("drillDown.selection") }}</span>
        <span class="tabular-nums">{{ selectedChipText }}</span>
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
      <OSelect
        v-if="showPresetSelect"
        data-test="logs-drilldown-preset"
        width="sm"
        size="xs"
        :aria-label="t('drillDown.compare')"
        :placeholder="t('drillDown.compare')"
        :model-value="selection ? WINDOW_OPTION : preset"
        :options="presetOptions"
        @update:model-value="onPresetChange"
      />
      <OSwitch
        v-if="state.comparing"
        data-test="logs-drilldown-hide-baseline-only"
        size="sm"
        class="ms-1"
        :model-value="hideBaselineOnly"
        :label="t('drillDown.hideBaselineOnly')"
        @update:model-value="emit('update:hideBaselineOnly', $event === true)"
      />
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
      <slot name="header-end" />
    </div>

    <div class="bg-surface-subtle flex min-h-0 flex-1 overflow-hidden pt-2">
      <button
        v-if="!sidebarOpen"
        type="button"
        class="bg-surface-panel text-text-heading flex h-full w-12.5 shrink-0 cursor-pointer flex-col items-center gap-1.5 pt-2"
        data-test="logs-drilldown-dimensions-expand"
        :aria-label="t('drillDown.expandDimensions')"
        @click="sidebarOpen = true"
      >
        <OIcon name="expand-all" size="sm" class="mt-2.5 rotate-90" />
        <span class="text-xs font-bold [text-orientation:mixed] [writing-mode:vertical-rl]">{{
          t("drillDown.dimensions")
        }}</span>
      </button>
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
            @collapse="sidebarOpen = false"
          />
        </template>
        <template #separator>
          <div
            v-if="sidebarOpen"
            class="hover:bg-splitter-hover h-full w-1 bg-transparent transition-colors"
          />
        </template>
        <template #after>
          <OContent class="@container flex h-full min-h-0 flex-col gap-3 overflow-y-auto pt-0">
            <DrilldownHistogramStrip
              :buckets="state.histogram"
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

            <OEmptyState
              v-if="selectionEmpty"
              data-test="logs-drilldown-selection-empty"
              size="inline"
              :title="selectionEmptyTitle"
              hide-action
            />

            <template v-else>
              <DrilldownTogetherCard
                v-if="state.comparing && state.together"
                :together="state.together"
                @action="emit('action', $event)"
              />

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
                  :pinned="pinned.includes(row.field)"
                  :comparing="state.comparing"
                  :hide-baseline-only="hideBaselineOnly"
                  @action="emit('action', $event)"
                  @toggle-pin="onTogglePin"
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
                    <div class="h-52 p-2"><OSkeleton type="rect" class="h-full w-full" /></div>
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
        </template>
      </OSplitter>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useStore } from "vuex";
import { raw, useI18nTyped } from "@/types/i18n";
import OButton from "@/lib/core/Button/OButton.vue";
import OContent from "@/lib/core/Content/OContent.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OInlineNotice from "@/lib/feedback/InlineNotice/OInlineNotice.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import type { SelectModelValue, SelectOption } from "@/lib/forms/Select/OSelect.types";
import OSwitch from "@/lib/forms/Switch/OSwitch.vue";
import DrilldownFieldCard from "./DrilldownFieldCard.vue";
import DrilldownDimensionList, { type DrilldownDimensionItem } from "./DrilldownDimensionList.vue";
import OSplitter from "@/lib/core/Splitter/OSplitter.vue";
import { PATTERNS_FIELD } from "./drilldownScoring";
import { formatPercent } from "./drilldownFormat";
import DrilldownHistogramStrip from "./DrilldownHistogramStrip.vue";
import DrilldownTogetherCard from "./DrilldownTogetherCard.vue";
import { useDrilldownAnalysis } from "./useDrilldownAnalysis";
import { formatChipWindow } from "./drilldownFormat";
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

// Shown only while a brush exists, so an idle select reads as a prompt rather than a comparison.
const WINDOW_OPTION = "window";

const presetOptions = computed<SelectOption[]>(() => {
  const options: SelectOption[] = props.selection
    ? [{ label: t("drillDown.compareWindow"), value: WINDOW_OPTION }]
    : [];
  if (state.value.errorsPresetAvailable || props.preset === "errors") {
    options.push({ label: t("drillDown.compareErrors"), value: "errors" });
  }
  const slowField = state.value.slowPresetField;
  if ((state.value.slowPresetAvailable && slowField) || props.preset === "slow") {
    options.push({
      label: slowField
        ? t("drillDown.compareSlow", { field: slowField })
        : t("drillDown.compareSlowAny"),
      value: "slow",
    });
  }
  if (props.baseFilter.trim() !== "" || props.preset === "filter") {
    options.push({ label: t("drillDown.compareFilter"), value: "filter" });
  }
  return options;
});

const showPresetSelect = computed(() =>
  presetOptions.value.some((option) => option.value !== WINDOW_OPTION),
);

const timezone = computed<string>(() => store.state.timezone || "UTC");

const baselineChipText = computed(() => formatChipWindow(props.range, timezone.value));

const selectedChipText = computed<string>(() => {
  if (props.selection) return formatChipWindow(props.selection, timezone.value);
  if (!state.value.comparing) return "";
  const mode = state.value.sides.mode;
  if (mode === "errors") return t("drillDown.presetErrors");
  if (mode === "filter") return t("drillDown.presetFilter");
  if (mode === "slow") {
    const field = state.value.slowPresetField;
    return field ? t("drillDown.compareSlow", { field }) : t("drillDown.compareSlowAny");
  }
  return "";
});

const isPreset = (value: SelectModelValue): value is DrillDownPreset =>
  value === "errors" || value === "filter" || value === "slow";

const onPresetChange = (value: SelectModelValue) => {
  const next = isPreset(value) ? value : null;
  // A brush wins over a preset, so picking one drops the brush to let it apply.
  if (next !== null && props.selection) emit("update:selection", null);
  if (next !== props.preset) emit("update:preset", next);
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

const onTogglePin = (field: string) => {
  emit(
    "update:pinned",
    props.pinned.includes(field)
      ? props.pinned.filter((name) => name !== field)
      : [...props.pinned, field],
  );
};

const buildInput = (): DrillDownAnalysisInput => ({
  org: store.state.selectedOrganization?.identifier ?? "",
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
