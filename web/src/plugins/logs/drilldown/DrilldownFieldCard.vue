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
    tabindex="-1"
    class="border-border-default bg-surface-base rounded-default flex h-60 min-w-0 flex-col overflow-hidden border outline-none"
  >
    <PanelBar class="w-full min-w-0 gap-1">
      <OTruncatedText class="min-w-0">{{ title }}</OTruncatedText>
      <OIcon
        v-if="pinned"
        name="keep"
        size="xs"
        class="text-accent shrink-0"
        data-test="logs-drilldown-card-pinned"
      />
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
        <template v-if="!isPatterns">
          <ODropdownSeparator v-if="menuEntries.length > 0" />
          <ODropdownItem
            data-test="logs-drilldown-card-pin"
            :icon-left="pinned ? 'keep-outline' : 'keep'"
            @select="emit('toggle-pin', row.field)"
          >
            {{ pinned ? t("drillDown.unpin") : t("drillDown.pin") }}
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
      class="relative flex min-h-0 min-w-0 flex-1 flex-col p-2"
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
          <div class="min-h-0 flex-1">
            <ChartRenderer :data="chartData" :label="title" @click="onChartClick" />
          </div>
          <span
            data-test="logs-drilldown-card-median"
            class="text-text-secondary text-2xs self-end tabular-nums"
            >{{ medianLabel }}</span
          >
        </template>
      </template>
      <div
        v-else-if="visibleValues.length === 0"
        class="text-text-muted flex h-full items-center justify-center text-xs"
      >
        {{ raw("—") }}
      </div>
      <!-- ChartRenderer escape hatch: a bar click opens that value's actions at the pointer, a click PanelSchemaRenderer does not forward -->
      <ChartRenderer v-else :data="chartData" :label="title" @click="onChartClick" />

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
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import ODropdownSeparator from "@/lib/overlay/Dropdown/ODropdownSeparator.vue";
import ODropdownSub from "@/lib/overlay/Dropdown/ODropdownSub.vue";
import PanelBar from "@/components/common/PanelBar.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import EqualIcon from "@/components/icons/EqualIcon.vue";
import NotEqualIcon from "@/components/icons/NotEqualIcon.vue";
import useTheme from "@/composables/useTheme";
import { chartAxisLine, chartColor, chartTextColor } from "@/utils/chartTheme";
import { copyToClipboard } from "@/utils/clipboard";
import { escapeHtml } from "@/utils/html";
import type { DrillDownAction, DrillDownBin, DrillDownRow, DrillDownValue } from "./types";
import { formatNumber, formatPercent, pairLabel, shareLabel } from "./drilldownFormat";
import { PATTERNS_FIELD } from "./drilldownScoring";

const ChartRenderer = defineAsyncComponent(
  () => import("@/components/dashboards/panels/ChartRenderer.vue"),
);

const props = defineProps<{
  row: DrillDownRow;
  /** From the page, so pinning updates at once without waiting for a re-run. */
  pinned: boolean;
  comparing: boolean;
  hideBaselineOnly: boolean;
}>();

const emit = defineEmits<{
  action: [action: DrillDownAction];
  "toggle-pin": [field: string];
  "load-bins": [field: string];
  dismiss: [field: string];
}>();

const { t } = useI18nTyped();
const { isDark } = useTheme();

const VALUE_LABEL_CHARS = 14;
const PATTERN_LABEL_CHARS = 28;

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

const medianLabel = computed<I18nText>(() => {
  const selection = raw(formatNumber(props.row.selectionMedian));
  const value = props.comparing
    ? pairLabel(t, selection, raw(formatNumber(props.row.baselineMedian)))
    : selection;
  return t("drillDown.median", { value });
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

const onChartClick = async (params: ChartClickParams) => {
  if (typeof params?.dataIndex !== "number" || !entries.value[params.dataIndex]) return;
  selectedIndex.value = params.dataIndex;
  pointIndex.value = params.dataIndex;
  // The chart sits inside the body's padding, so its offsets are shifted by that inset.
  pointX.value = (params.event?.offsetX ?? 0) + 8;
  pointY.value = (params.event?.offsetY ?? 0) + 8;
  pointMenuOpen.value = false;
  await nextTick();
  pointMenuOpen.value = true;
};

const truncate = (text: string, max: number): string =>
  text.length > max ? `${text.slice(0, max - 1)}…` : text;

const countText = (count: number | null): string => (count === null ? "—" : formatNumber(count));

const valueTooltip = (value: DrillDownValue): string => {
  const selection = shareLabel(t, value.selectionShare, value.selectionBelow);
  const shares = props.comparing
    ? t("drillDown.tooltipShares", {
        selection,
        baseline: shareLabel(t, value.baselineShare, value.baselineBelow),
      })
    : selection;
  const counts = props.comparing
    ? t("drillDown.tooltipCounts", {
        selection: countText(value.selectionCount),
        baseline: countText(value.baselineCount),
      })
    : t("drillDown.tooltipCount", { value: countText(value.selectionCount) });
  return [valueText(value), shares, counts].map((line) => escapeHtml(line)).join("<br/>");
};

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

// Near-full shares pin the axis to 0–100% in quarters, so no cramped extra tick lands under 100%.
const shareAxis = (show: boolean, dataMax: number) => ({
  type: "value",
  show,
  ...(dataMax > 0.8 ? { max: 1, interval: 0.25 } : { splitNumber: 3 }),
  axisLabel: {
    color: chartTextColor(),
    fontSize: 10,
    formatter: (value: number) => formatPercent(value),
  },
  splitLine: { lineStyle: { color: chartColor("--color-border-subtle") } },
});

const chartData = computed(() => {
  void isDark.value; // The resolved token values are cached, so a theme flip must re-read them.
  const textColor = chartTextColor();
  const baselineColor = chartColor("--color-drilldown-baseline");
  const selectedColor = chartColor("--color-drilldown-selection");
  const legend = {
    show: props.comparing,
    bottom: 0,
    // ECharts measures the legend on canvas, so its sizes are pixel numbers.
    itemWidth: 20,
    itemHeight: 12,
    textStyle: { color: textColor, fontSize: 12 },
  };
  const gridBottom = props.comparing ? 28 : 4;
  const marked = { borderColor: chartColor("--color-border-strong"), borderWidth: 1.5 };

  if (props.row.kind === "numeric") {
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
        grid: { left: 4, right: 8, top: 8, bottom: gridBottom, containLabel: true },
        legend,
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
          axisLabel: { color: textColor, fontSize: 10, hideOverlap: true },
        },
        yAxis: shareAxis(
          true,
          Math.max(0, ...bins.map((bin) => Math.max(bin.selectionShare, bin.baselineShare))),
        ),
        series: props.comparing
          ? [series("baselineShare", baselineColor), series("selectionShare", selectedColor)]
          : [series("selectionShare", baselineColor)],
      },
    };
  }

  const values = visibleValues.value;
  const valueMax = Math.max(
    0,
    ...values.map((value) =>
      Math.max(
        value.selectionShare ?? value.selectionBelow ?? 0,
        value.baselineShare ?? value.baselineBelow ?? 0,
      ),
    ),
  );
  const horizontal = isPatterns.value;
  const labelChars = horizontal ? PATTERN_LABEL_CHARS : VALUE_LABEL_CHARS;
  const series = (side: "baseline" | "selection", color: string) => ({
    type: "bar",
    name: side === "baseline" ? t("drillDown.baseline") : t("drillDown.selection"),
    itemStyle: { color },
    data: values.map((value, index) => {
      const share = side === "baseline" ? value.baselineShare : value.selectionShare;
      const below = side === "baseline" ? value.baselineBelow : value.selectionBelow;
      return {
        value: share ?? below ?? 0,
        // An upper bound, not a measured share, so it reads fainter.
        itemStyle: {
          ...(share === null ? { opacity: 0.4 } : {}),
          ...(index === selectedIndex.value ? marked : {}),
        },
      };
    }),
  });
  const categoryAxis = {
    type: "category",
    data: values.map((value) => valueText(value)),
    inverse: horizontal,
    axisTick: { show: false },
    axisLine: { lineStyle: { color: chartAxisLine() } },
    axisLabel: {
      color: textColor,
      fontSize: 10,
      interval: 0,
      hideOverlap: true,
      formatter: (label: string) => truncate(label, labelChars),
    },
  };
  return {
    options: {
      animation: false,
      backgroundColor: "transparent",
      // ECharts canvas sizes are pixel numbers with no CSS cascade, and no chart size tokens exist.
      grid: { left: 4, right: 8, top: 8, bottom: gridBottom, containLabel: true },
      legend,
      tooltip: {
        ...tooltipBase(),
        formatter: (params: { dataIndex?: number }[]) => {
          const value = values[params?.[0]?.dataIndex ?? -1];
          return value ? valueTooltip(value) : "";
        },
      },
      xAxis: horizontal ? shareAxis(false, valueMax) : categoryAxis,
      yAxis: horizontal ? categoryAxis : shareAxis(true, valueMax),
      series: props.comparing
        ? [series("baseline", baselineColor), series("selection", selectedColor)]
        : [series("selection", baselineColor)],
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
