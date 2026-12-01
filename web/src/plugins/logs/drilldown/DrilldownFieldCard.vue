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
  <article
    ref="rootRef"
    data-test="logs-drilldown-card"
    :data-field="row.field"
    :data-kind="row.kind"
    tabindex="-1"
    class="border-border-default bg-surface-base rounded-default flex h-64 min-w-0 flex-col overflow-hidden border outline-none"
  >
    <PanelBar class="w-full min-w-0 gap-1">
      <OTruncatedText class="min-w-0">{{ title }}</OTruncatedText>
      <span
        class="text-text-secondary inline-flex shrink-0 cursor-help"
        tabindex="0"
        data-test="logs-drilldown-card-info"
      >
        <OIcon name="info-outline" size="xs" />
        <span class="sr-only">{{ infoLines.join(". ") }}</span>
        <OTooltip>
          <template #content>
            <div v-for="line in infoLines" :key="line">{{ line }}</div>
          </template>
        </OTooltip>
      </span>
      <span class="flex-1" />
      <ODropdown
        v-model:open="menuOpen"
        side="bottom"
        align="end"
        content-class="max-h-80 overflow-y-auto"
      >
        <template #trigger>
          <OButton
            variant="ghost"
            size="icon"
            class="shrink-0"
            data-test="logs-drilldown-card-menu"
            data-drilldown-focus
            :aria-label="t('drillDown.fieldActions', { field: title })"
          >
            <OIcon name="more-vert" size="sm" />
          </OButton>
        </template>
        <ODropdownSub
          v-for="entry in menuEntries"
          :key="entry.key"
          data-test="logs-drilldown-entry"
          :text-value="entry.label"
        >
          <template #trigger>
            <span class="flex w-full min-w-0 items-center gap-3 text-xs">
              <OTruncatedText class="max-w-56 min-w-0">{{ entry.label }}</OTruncatedText>
              <span class="text-text-secondary ms-auto shrink-0 tabular-nums">{{
                entry.share
              }}</span>
            </span>
          </template>
          <template #icon-right><OIcon size="xs" name="chevron-right" /></template>
          <ODropdownItem
            v-for="action in entry.actions"
            :key="action.id"
            :data-test="`logs-drilldown-${action.id}`"
            :icon-left="action.icon"
            @select="action.run()"
          >
            <template v-if="action.id === 'include'" #icon-left
              ><EqualIcon class="size-2.5"
            /></template>
            <template v-else-if="action.id === 'exclude'" #icon-left
              ><NotEqualIcon class="size-2.5"
            /></template>
            {{ action.label }}
          </ODropdownItem>
        </ODropdownSub>
        <template v-if="canToggleKind">
          <ODropdownSeparator v-if="menuEntries.length > 0" />
          <ODropdownItem
            data-test="logs-drilldown-card-chart-kind"
            :icon-left="row.kind === 'numeric' ? 'list' : 'bar-chart'"
            @select="toggleKind"
          >
            {{
              row.kind === "numeric" ? t("drillDown.showAsValues") : t("drillDown.showAsHistogram")
            }}
          </ODropdownItem>
        </template>
      </ODropdown>
      <OButton
        variant="ghost"
        size="icon"
        class="shrink-0"
        data-test="logs-drilldown-card-remove"
        :aria-label="t('common.remove')"
        @click="emit('dismiss', row.field)"
      >
        <OIcon name="close" size="sm" />
      </OButton>
    </PanelBar>

    <div
      ref="bodyRef"
      class="relative flex min-h-0 min-w-0 flex-1 flex-col p-3"
      data-test="logs-drilldown-card-chart"
    >
      <template v-if="row.kind === 'numeric'">
        <OSkeleton
          v-if="row.bins.length === 0 && (row.binsLoading || !binsRequested)"
          type="rect"
          class="h-full w-full"
          data-test="logs-drilldown-card-bins-skeleton"
        />
        <div
          v-else-if="row.bins.length === 0"
          class="text-text-muted flex h-full items-center justify-center text-xs"
        >
          {{ raw("—") }}
        </div>
        <template v-else>
          <!-- ChartRenderer escape hatch: a bar click opens that bin's actions at the pointer, a click PanelSchemaRenderer does not forward -->
          <div class="min-h-0 flex-1 cursor-pointer">
            <ChartRenderer :data="chartData" :label="title" @click="onChartClick" />
          </div>
          <div
            class="text-text-muted text-2xs flex justify-between tabular-nums"
            data-test="logs-drilldown-card-range"
          >
            <span>{{ rangeLabels.min }}</span>
            <span>{{ rangeLabels.max }}</span>
          </div>
          <div
            data-test="logs-drilldown-card-median"
            class="text-text-secondary text-2xs mt-1 flex flex-wrap items-center gap-x-3 tabular-nums"
          >
            <template v-if="comparing">
              <span class="flex items-center gap-1">
                <span class="bg-drilldown-selection size-2 shrink-0 rounded-full" />
                {{ t("drillDown.selectedMedian", { value: formatNumber(row.selectionMedian) }) }}
              </span>
              <span class="flex items-center gap-1">
                <span class="bg-drilldown-baseline size-2 shrink-0 rounded-full" />
                {{ t("drillDown.baselineMedian", { value: formatNumber(row.baselineMedian) }) }}
              </span>
            </template>
            <span v-else>{{
              t("drillDown.median", { value: formatNumber(row.selectionMedian) })
            }}</span>
          </div>
        </template>
      </template>
      <div
        v-else-if="visibleValues.length === 0"
        class="text-text-muted flex h-full items-center justify-center text-xs"
      >
        {{ raw("—") }}
      </div>
      <div v-else class="-mx-1 flex min-h-0 flex-1 flex-col overflow-y-auto" role="list">
        <div
          v-for="(bar, index) in valueBars"
          :key="bar.key"
          role="listitem"
          tabindex="0"
          data-test="logs-drilldown-value"
          class="hover:bg-interactive-hover-bg rounded-default focus-visible:ring-focus-ring-accent flex cursor-pointer items-center gap-2 px-1 py-0.5 outline-none focus-visible:ring-2"
          :class="{ 'bg-interactive-hover-bg': index === selectedIndex }"
          @click="onValueClick(index, $event)"
          @keydown.enter.prevent="onValueClick(index, $event)"
          @keydown.space.prevent="onValueClick(index, $event)"
        >
          <OTruncatedText class="text-text-body w-2/5 min-w-0 shrink-0 text-xs">{{
            bar.label
          }}</OTruncatedText>
          <div class="flex min-w-0 flex-1 flex-col gap-0.5">
            <OProgressBar
              size="xs"
              :value="bar.baseline"
              :color="barColors.baseline"
              :class="{ 'opacity-40': bar.baselineBound }"
              data-test="logs-drilldown-value-baseline"
            />
            <OProgressBar
              v-if="comparing"
              size="xs"
              :value="bar.selection"
              :color="barColors.selection"
              :class="{ 'opacity-40': bar.selectionBound }"
              data-test="logs-drilldown-value-selection"
            />
          </div>
          <span class="text-text-secondary text-2xs w-22 shrink-0 text-end tabular-nums">{{
            bar.share
          }}</span>
        </div>
      </div>

      <!-- The point position is a runtime value, so it reaches the anchor as custom properties. -->
      <ODropdown v-if="pointEntry" v-model:open="pointMenuOpen" side="bottom" align="start">
        <template #trigger>
          <span
            aria-hidden="true"
            class="pointer-events-none absolute start-(--point-x,0) top-(--point-y,0) size-0"
            :style="pointStyle"
          />
        </template>
        <div
          class="flex max-w-72 min-w-48 items-center gap-3 px-2 py-1.5 text-xs"
          data-test="logs-drilldown-point-header"
        >
          <OTruncatedText class="text-text-heading min-w-0 font-medium">{{
            pointEntry.label
          }}</OTruncatedText>
          <span class="text-text-secondary ms-auto shrink-0 tabular-nums">{{
            pointEntry.share
          }}</span>
        </div>
        <ODropdownSeparator />
        <ODropdownItem
          v-for="action in pointEntry.actions"
          :key="action.id"
          :data-test="`logs-drilldown-point-${action.id}`"
          :icon-left="action.icon"
          @select="action.run()"
        >
          <template v-if="action.id === 'include'" #icon-left
            ><EqualIcon class="size-2.5"
          /></template>
          <template v-else-if="action.id === 'exclude'" #icon-left
            ><NotEqualIcon class="size-2.5"
          /></template>
          {{ action.label }}
        </ODropdownItem>
      </ODropdown>
    </div>
  </article>
</template>

<script setup lang="ts">
import {
  computed,
  defineAsyncComponent,
  nextTick,
  onBeforeUnmount,
  onMounted,
  ref,
  watch,
} from "vue";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import type { IconName } from "@/lib/core/Icon/OIcon.icons";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import OProgressBar from "@/lib/data/ProgressBar/OProgressBar.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import ODropdownSeparator from "@/lib/overlay/Dropdown/ODropdownSeparator.vue";
import ODropdownSub from "@/lib/overlay/Dropdown/ODropdownSub.vue";
import PanelBar from "@/components/common/PanelBar.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import EqualIcon from "@/components/icons/EqualIcon.vue";
import NotEqualIcon from "@/components/icons/NotEqualIcon.vue";
import useTheme from "@/composables/useTheme";
import { chartAxisLine, chartColor } from "@/utils/chartTheme";
import { copyToClipboard } from "@/utils/clipboard";
import { escapeHtml } from "@/utils/html";
import type { FieldChartKind } from "@/utils/fieldChartKind";
import type { DrillDownAction, DrillDownBin, DrillDownRow, DrillDownValue } from "./types";
import { formatNumber, formatPercent, pairLabel, shareLabel } from "./drilldownFormat";
import { PATTERNS_FIELD } from "./drilldownScoring";

const ChartRenderer = defineAsyncComponent(
  () => import("@/components/dashboards/panels/ChartRenderer.vue"),
);

const props = defineProps<{
  row: DrillDownRow;
  comparing: boolean;
  hideBaselineOnly: boolean;
}>();

const emit = defineEmits<{
  action: [action: DrillDownAction];
  "set-kind": [field: string, kind: FieldChartKind];
  "load-bins": [field: string];
  dismiss: [field: string];
}>();

const { t } = useI18nTyped();
const { isDark } = useTheme();

interface EntryAction {
  id: string;
  label: I18nText;
  icon?: IconName;
  run: () => void;
}

interface Entry {
  key: string;
  label: I18nText;
  share: I18nText;
  actions: EntryAction[];
  /** Neither side has rows here, so the menu leaves it out. */
  empty: boolean;
}

const rootRef = ref<HTMLElement | null>(null);
const bodyRef = ref<HTMLElement | null>(null);
const menuOpen = ref(false);
const pointMenuOpen = ref(false);
const pointIndex = ref<number | null>(null);
const pointX = ref(0);
const pointY = ref(0);
const selectedIndex = ref<number | null>(null);

const isPatterns = computed(() => props.row.field === PATTERNS_FIELD);

const title = computed<I18nText>(() =>
  isPatterns.value ? t("drillDown.patterns") : raw(props.row.field),
);

const visibleValues = computed(() =>
  props.comparing && props.hideBaselineOnly
    ? props.row.values.filter((value) =>
        value.selectionShare === null
          ? value.selectionBelow !== undefined
          : value.selectionShare > 0,
      )
    : props.row.values,
);

const valueText = (value: DrillDownValue): I18nText => {
  if (value.raw === null) return t("drillDown.noValue");
  return value.raw === "" ? t("drillDown.emptyValue") : raw(value.value);
};

const valueShare = (value: DrillDownValue): I18nText => {
  const selection = shareLabel(t, value.selectionShare, value.selectionBelow);
  return props.comparing
    ? pairLabel(t, selection, shareLabel(t, value.baselineShare, value.baselineBelow))
    : selection;
};

const binText = (bin: DrillDownBin): I18nText => {
  if (bin.openStart) return t("drillDown.lessThan", { value: formatNumber(bin.to) });
  if (bin.openEnd) return t("drillDown.atLeast", { value: formatNumber(bin.from) });
  return t("drillDown.binRange", { from: formatNumber(bin.from), to: formatNumber(bin.to) });
};

const binShare = (bin: DrillDownBin): I18nText => {
  const selection = shareLabel(t, bin.selectionShare);
  return props.comparing ? pairLabel(t, selection, shareLabel(t, bin.baselineShare)) : selection;
};

const infoLines = computed<I18nText[]>(() => {
  const coverage = props.comparing
    ? t("drillDown.coverageInfoCompared", {
        selection: shareLabel(t, props.row.selectionCoverage),
        baseline: shareLabel(t, props.row.baselineCoverage),
      })
    : t("drillDown.coverageInfo", { value: shareLabel(t, props.row.selectionCoverage) });
  return props.comparing && props.row.score !== null
    ? [t("drillDown.differenceValue", { value: formatPercent(props.row.score) }), coverage]
    : [coverage];
});

const copy = (text: string) => {
  void copyToClipboard(text, t);
};

const act = (action: DrillDownAction) => emit("action", action);

const valueActions = (value: DrillDownValue): EntryAction[] => {
  const copyAction: EntryAction[] =
    value.raw === null
      ? []
      : [
          {
            id: "value-copy",
            label: t("common.copy"),
            icon: "content-copy",
            run: () => copy(value.raw ?? ""),
          },
        ];
  if (isPatterns.value) return copyAction;
  const field = props.row.field;
  return [
    {
      id: "include",
      label: t("common.include"),
      run: () => act({ type: "include", field, raw: value.raw }),
    },
    {
      id: "exclude",
      label: t("common.exclude"),
      run: () => act({ type: "exclude", field, raw: value.raw }),
    },
    {
      id: "value-group-by",
      label: t("drillDown.groupBy"),
      icon: "bar-chart",
      run: () => act({ type: "groupBy", field }),
    },
    {
      id: "value-show-logs",
      label: t("drillDown.showLogs"),
      icon: "list",
      run: () => act({ type: "showLogs", field, raw: value.raw }),
    },
    ...copyAction,
  ];
};

const binActions = (bin: DrillDownBin): EntryAction[] => {
  const field = props.row.field;
  // An open-ended bin has no bound on that side, so the matching comparison would select nothing new.
  const lessThan: EntryAction[] = bin.openEnd
    ? []
    : [
        {
          id: "bin-less-than",
          label: t("drillDown.lessThan", { value: formatNumber(bin.to) }),
          run: () => act({ type: "lessThan", field, value: bin.to }),
        },
      ];
  const greaterThan: EntryAction[] = bin.openStart
    ? []
    : [
        {
          id: "bin-greater-than",
          label: t("drillDown.greaterThan", { value: formatNumber(bin.from) }),
          run: () => act({ type: "greaterThan", field, value: bin.from }),
        },
      ];
  return [
    ...lessThan,
    ...greaterThan,
    {
      id: "bin-show-logs",
      label: t("drillDown.showLogs"),
      icon: "list",
      run: () =>
        act({
          type: "showLogsRange",
          field,
          from: bin.from,
          to: bin.to,
          openStart: bin.openStart,
          openEnd: bin.openEnd,
        }),
    },
    {
      id: "bin-copy",
      label: t("common.copy"),
      icon: "content-copy",
      run: () => copy(`${bin.from}-${bin.to}`),
    },
  ];
};

const entries = computed<Entry[]>(() =>
  props.row.kind === "numeric"
    ? props.row.bins.map((bin) => ({
        key: String(bin.from),
        label: binText(bin),
        share: binShare(bin),
        actions: binActions(bin),
        empty: bin.selectionShare === 0 && bin.baselineShare === 0,
      }))
    : visibleValues.value.map((value) => ({
        key: value.raw ?? "\u0000null",
        label: valueText(value),
        share: valueShare(value),
        actions: valueActions(value),
        empty: value.selectionShare === 0 && value.baselineShare === 0,
      })),
);

const menuEntries = computed(() => entries.value.filter((entry) => !entry.empty));

const pointEntry = computed<Entry | null>(() =>
  pointIndex.value === null ? null : (entries.value[pointIndex.value] ?? null),
);

// rem keeps the anchor offset in the unit the layout uses; the chart reports pixels.
const pointStyle = computed(() => ({
  "--point-x": `${pointX.value / 16}rem`,
  "--point-y": `${pointY.value / 16}rem`,
}));

interface ChartClickParams {
  dataIndex?: number;
  event?: { offsetX?: number; offsetY?: number };
}

const openPoint = async (index: number, x: number, y: number) => {
  selectedIndex.value = index;
  pointIndex.value = index;
  pointX.value = x;
  pointY.value = y;
  pointMenuOpen.value = false;
  await nextTick();
  pointMenuOpen.value = true;
};

// The chart sits inside the body's padding, so its offsets are shifted by that inset.
const BODY_INSET = 12;

const onChartClick = (params: ChartClickParams) => {
  if (typeof params?.dataIndex !== "number" || !entries.value[params.dataIndex]) return;
  void openPoint(
    params.dataIndex,
    (params.event?.offsetX ?? 0) + BODY_INSET,
    (params.event?.offsetY ?? 0) + BODY_INSET,
  );
};

// A keyboard press has no pointer, so the menu opens under the row instead.
const onValueClick = (index: number, event: MouseEvent | KeyboardEvent) => {
  const body = bodyRef.value;
  const target = event.currentTarget;
  if (!body || !(target instanceof HTMLElement)) return;
  const box = body.getBoundingClientRect();
  const row = target.getBoundingClientRect();
  const pointer = event instanceof MouseEvent && event.detail > 0;
  void openPoint(
    index,
    pointer ? event.clientX - box.left : row.left - box.left,
    pointer ? event.clientY - box.top : row.bottom - box.top,
  );
};

// A text field has no numbers to bin, so it only ever shows values.
const canToggleKind = computed(
  () => !isPatterns.value && (props.row.kind === "numeric" || props.row.numericCapable !== false),
);

const toggleKind = () =>
  emit("set-kind", props.row.field, props.row.kind === "numeric" ? "categorical" : "numeric");

interface ValueBar {
  key: string;
  label: I18nText;
  share: I18nText;
  baseline: number;
  selection: number;
  /** The share is only an upper bound, so the bar reads fainter. */
  baselineBound: boolean;
  selectionBound: boolean;
}

// Without a comparison the one bar shows the selection share in the baseline colour.
const valueBars = computed<ValueBar[]>(() =>
  visibleValues.value.map((value) => {
    const selection = value.selectionShare ?? value.selectionBelow ?? 0;
    const selectionBound = value.selectionShare === null;
    return {
      key: value.raw ?? "\u0000null",
      label: valueText(value),
      share: valueShare(value),
      baseline: props.comparing ? (value.baselineShare ?? value.baselineBelow ?? 0) : selection,
      selection,
      baselineBound: props.comparing ? value.baselineShare === null : selectionBound,
      selectionBound,
    };
  }),
);

const barColors = computed(() => {
  void isDark.value; // The resolved token values are cached, so a theme flip must re-read them.
  return {
    baseline: chartColor("--color-drilldown-baseline"),
    selection: chartColor("--color-drilldown-selection"),
  };
});

const rangeLabels = computed(() => {
  const bins = props.row.bins;
  return {
    min: formatNumber(bins[0]?.from),
    max: formatNumber(bins[bins.length - 1]?.to),
  };
});

const tooltipBase = () => ({
  // The hover tooltip would sit on top of the open point menu.
  show: !pointMenuOpen.value,
  trigger: "axis",
  // An overflow-hidden card ancestor clips a tooltip rendered inside the chart.
  appendToBody: true,
  className: "o2-echarts-tooltip",
  axisPointer: { type: "shadow" },
  backgroundColor: chartColor("--color-tooltip-bg"),
  borderWidth: 0,
  textStyle: { color: chartColor("--color-tooltip-text"), fontSize: 12 },
});

const shareMax = (bins: DrillDownBin[]): number =>
  Math.max(0, ...bins.map((bin) => Math.max(bin.selectionShare, bin.baselineShare)));

const chartData = computed(() => {
  void isDark.value; // The resolved token values are cached, so a theme flip must re-read them.
  const baselineColor = chartColor("--color-drilldown-baseline");
  const selectedColor = chartColor("--color-drilldown-selection");
  const marked = { borderColor: chartColor("--color-border-strong"), borderWidth: 1.5 };
  const bins = props.row.bins;
  const series = (key: "baselineShare" | "selectionShare", color: string) => ({
    type: "bar",
    name: key === "baselineShare" ? t("drillDown.baseline") : t("drillDown.selection"),
    itemStyle: { color },
    data: bins.map((bin, index) => ({
      value: bin[key],
      ...(index === selectedIndex.value ? { itemStyle: marked } : {}),
    })),
  });
  return {
    options: {
      animation: false,
      backgroundColor: "transparent",
      // ECharts canvas sizes are pixel numbers with no CSS cascade, and no chart size tokens exist.
      grid: { left: 0, right: 0, top: 4, bottom: 0, containLabel: false },
      legend: { show: false },
      tooltip: {
        ...tooltipBase(),
        formatter: (params: { dataIndex?: number }[]) => {
          const bin = bins[params?.[0]?.dataIndex ?? -1];
          return bin ? [escapeHtml(binText(bin)), escapeHtml(binShare(bin))].join("<br/>") : "";
        },
      },
      xAxis: {
        type: "category",
        data: bins.map((bin) => formatNumber(bin.from)),
        axisTick: { show: false },
        axisLine: { lineStyle: { color: chartAxisLine() } },
        axisLabel: { show: false },
      },
      yAxis: { type: "value", show: false, max: shareMax(bins) },
      series: props.comparing
        ? [series("baselineShare", baselineColor), series("selectionShare", selectedColor)]
        : [series("selectionShare", baselineColor)],
    },
  };
});

let observer: IntersectionObserver | null = null;
const binsRequested = ref(false);

const requestBins = () => {
  if (props.row.kind !== "numeric" || props.row.bins.length > 0 || props.row.binsLoading) return;
  binsRequested.value = true;
  emit("load-bins", props.row.field);
};

const stopObserving = () => {
  observer?.disconnect();
  observer = null;
};

// Bins cost two queries per field, so they load only once the card scrolls into view.
const observe = () => {
  stopObserving();
  if (props.row.kind !== "numeric" || props.row.bins.length > 0) return;
  if (typeof IntersectionObserver === "undefined" || !rootRef.value) {
    requestBins();
    return;
  }
  observer = new IntersectionObserver((items) => {
    if (items.some((item) => item.isIntersecting)) {
      stopObserving();
      requestBins();
    }
  });
  observer.observe(rootRef.value);
};

onMounted(observe);
onBeforeUnmount(stopObserving);

// A re-run hands over a fresh row whose bins must load again.
watch(
  () => props.row,
  (next, prev) => {
    if (next.bins !== prev.bins || next.values !== prev.values) selectedIndex.value = null;
    binsRequested.value = false;
    observe();
  },
);
</script>
