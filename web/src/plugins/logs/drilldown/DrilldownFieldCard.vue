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
    class="border-border-default bg-surface-base rounded-default flex h-90 min-w-0 flex-col overflow-hidden border outline-none"
  >
    <PanelBar class="w-full min-w-0 gap-1">
      <OTruncatedText class="min-w-0">{{ title }}</OTruncatedText>
      <span
        class="text-text-secondary inline-flex shrink-0 cursor-help"
        tabindex="0"
        data-test="logs-drilldown-card-info"
      >
        <span class="sr-only">{{ infoLines.join(". ") }}</span>
        <!-- OTooltip attaches to its previous sibling, so the icon (not the hidden text) is the hover target. -->
        <OIcon name="info-outline" size="xs" />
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
        @close-auto-focus="onMenuClosed"
      >
        <template #trigger>
          <OButton
            ref="menuTriggerRef"
            variant="ghost"
            size="icon"
            class="shrink-0"
            data-test="logs-drilldown-card-menu"
            data-drilldown-focus
            :disabled="!menuReady"
            :aria-label="t('drillDown.fieldActions', { field: title })"
          >
            <OIcon name="more-vert" size="sm" />
            <OTooltip :content="t('drillDown.fieldActions', { field: title })" side="bottom" />
          </OButton>
        </template>
        <!-- Flat entries: each opens the same compact action menu a bar click opens, anchored under ⋮. -->
        <ODropdownItem
          v-for="(entry, index) in menuEntries"
          :key="entry.key"
          data-test="logs-drilldown-entry"
          :text-value="entry.label"
          @select="openFromMenu(entry.key, index)"
        >
          <span class="flex w-full min-w-0 items-center gap-3 text-xs">
            <OTruncatedText class="max-w-56 min-w-0">{{ entry.label }}</OTruncatedText>
            <span class="text-text-secondary ms-auto shrink-0 tabular-nums">{{ entry.share }}</span>
          </span>
          <template #icon-right><OIcon size="xs" name="chevron-right" /></template>
        </ODropdownItem>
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
        <OTooltip :content="t('common.remove')" side="bottom" />
      </OButton>
    </PanelBar>

    <div
      ref="bodyRef"
      class="relative flex min-h-0 min-w-0 flex-1 flex-col p-3"
      data-test="logs-drilldown-card-chart"
    >
      <LoadingProgress :loading="busy" :loading-progress-percentage="0" indeterminate />
      <QueryErrorState
        v-if="error"
        size="block"
        class="min-h-0 overflow-y-auto"
        :error-code="error.code ?? 0"
        :error-msg="errorMessage(error)"
        :error-detail="error.detail"
        data-test="logs-drilldown-card-error"
      >
        <template #actions>
          <OButton
            variant="outline"
            size="sm"
            icon-left="refresh"
            data-test="logs-drilldown-card-retry"
            @click="emit('retry', row.field)"
          >
            {{ t("common.retry") }}
          </OButton>
        </template>
      </QueryErrorState>
      <template v-else-if="row.kind === 'numeric'">
        <PanelChartPlaceholder
          v-if="row.bins.length === 0 && (row.binsLoading || !binsRequested)"
          data-test="logs-drilldown-card-placeholder"
        />
        <OEmptyState
          v-else-if="row.bins.length === 0 || binsEmpty"
          size="inline"
          icon="bar-chart"
          :title="t('panel.noData')"
          :backdrop="false"
          class="h-full"
          data-test="logs-drilldown-card-no-data"
        />
        <template v-else>
          <!-- eslint-disable-next-line vuejs-accessibility/no-static-element-interactions, vuejs-accessibility/click-events-have-key-events -- mouse shortcut on a canvas; the card's field actions menu lists the same entries -->
          <div
            class="min-h-0 flex-1 cursor-pointer"
            data-test="logs-drilldown-card-plot"
            @click="onPlotClick"
          >
            <PanelChartPlaceholder v-if="!seen" />
            <PanelSchemaRenderer
              v-else
              :panel-schema="panelSchema"
              :selected-time-obj="NO_TIME"
              :variables-data="NO_VARIABLES"
              :injected-promql-data="injectedData"
              :allow-drilldown="false"
              :allow-point-explore="false"
              :allow-annotations-add="false"
              :allow-annotations-a-p-i="false"
              @chart-click="onChartClick"
            />
          </div>
          <div
            data-test="logs-drilldown-card-median"
            class="text-text-secondary text-2xs mt-1 flex flex-wrap items-center gap-x-3 tabular-nums"
          >
            <template v-if="comparing">
              <span class="flex items-center gap-1">
                <span class="bg-drilldown-selection size-2 shrink-0 rounded-full" />
                {{
                  t("drillDown.selectedMedian", {
                    value: formatValue(row.selectionMedian, row.unit, timezone),
                  })
                }}
              </span>
              <span class="flex items-center gap-1">
                <span class="bg-drilldown-baseline size-2 shrink-0 rounded-full" />
                {{
                  t("drillDown.baselineMedian", {
                    value: formatValue(row.baselineMedian, row.unit, timezone),
                  })
                }}
              </span>
            </template>
            <span v-else>{{
              t("drillDown.median", { value: formatValue(row.selectionMedian, row.unit, timezone) })
            }}</span>
          </div>
        </template>
      </template>
      <OEmptyState
        v-else-if="visibleValues.length === 0 || noCoverage"
        size="inline"
        icon="bar-chart"
        :title="t('panel.noData')"
        :backdrop="false"
        class="h-full"
        data-test="logs-drilldown-card-no-data"
      />
      <!-- eslint-disable-next-line vuejs-accessibility/no-static-element-interactions, vuejs-accessibility/click-events-have-key-events -- mouse shortcut on a canvas; the card's field actions menu lists the same entries -->
      <div
        v-else
        class="min-h-0 flex-1 cursor-pointer"
        data-test="logs-drilldown-card-plot"
        @click="onPlotClick"
      >
        <PanelChartPlaceholder v-if="!seen" />
        <PanelSchemaRenderer
          v-else
          :panel-schema="panelSchema"
          :selected-time-obj="NO_TIME"
          :variables-data="NO_VARIABLES"
          :injected-promql-data="injectedData"
          :allow-drilldown="false"
          :allow-point-explore="false"
          :allow-annotations-add="false"
          :allow-annotations-a-p-i="false"
          @chart-click="onChartClick"
        />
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
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import type { IconName } from "@/lib/core/Icon/OIcon.icons";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import LoadingProgress from "@/components/common/LoadingProgress.vue";
import PanelChartPlaceholder from "@/components/dashboards/PanelChartPlaceholder.vue";
import QueryErrorState from "@/components/common/QueryErrorState.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import ODropdownSeparator from "@/lib/overlay/Dropdown/ODropdownSeparator.vue";
import PanelBar from "@/components/common/PanelBar.vue";
import PanelSchemaRenderer from "@/components/dashboards/PanelSchemaRenderer.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import EqualIcon from "@/components/icons/EqualIcon.vue";
import NotEqualIcon from "@/components/icons/NotEqualIcon.vue";
import useTheme from "@/composables/useTheme";
import { getInstanceByDom } from "echarts/core";
import { useStore } from "vuex";
import { chartColor } from "@/utils/chartTheme";
import { copyToClipboard } from "@/utils/clipboard";
import type { FieldChartKind } from "@/utils/fieldChartKind";
import type {
  DrillDownAction,
  DrillDownBin,
  DrillDownErrorInfo,
  DrillDownRow,
  DrillDownValue,
} from "./types";
import {
  errorMessage,
  formatPercent,
  formatShare,
  formatValue,
  pairLabel,
  shareLabel,
  formatSideCount,
} from "./drilldownFormat";
import { PATTERNS_FIELD } from "./drilldownScoring";
import { BIN_COUNT } from "./drilldownSql";
import {
  sidesInjectedData,
  sidesPanelSchema,
  TOOLTIP_INDEX_ATTR,
  TOOLTIP_PANEL_ATTR,
  type SideRow,
} from "./drilldownPanelSchema";

const props = defineProps<{
  row: DrillDownRow;
  comparing: boolean;
  /** Group by opens Visualize, which can't chart a search over several streams. */
  hideGroupBy?: boolean;
  /** Being scored again, e.g. after a chart-kind toggle. */
  rescoring?: boolean;
  /** Display names for raw values (e.g. OTel span kind numbers); filters keep the raw value. */
  valueLabels?: Record<string, string>;
  /** Overrides the "Show logs" action label (Traces shows spans). */
  showLogsLabel?: I18nText;
  /** This field's own query failed; other panels are unaffected. */
  error?: DrillDownErrorInfo | null;
  /** Extra info-tooltip lines, e.g. that the shares come from a sample. */
  notes?: I18nText[];
  /** Stopped by Cancel query: a bins request is held, so the panel keeps its placeholder rather than reading as empty. */
  paused?: boolean;
  /** Each side's row total, so a tooltip can give a share's count. */
  sideTotals?: { selection: number | null; baseline: number | null };
  /** Shares come from a thinned sample, so the tooltip shows no count. */
  estimatedCounts?: boolean;
}>();

const emit = defineEmits<{
  action: [action: DrillDownAction];
  "set-kind": [field: string, kind: FieldChartKind];
  "load-bins": [field: string];
  dismiss: [field: string];
  retry: [field: string];
  /** The panel entered or left the viewport, so the page can prioritise its queries. */
  visible: [field: string, visible: boolean];
}>();

const { t } = useI18nTyped();
const { isDark } = useTheme();
const store = useStore();
const timezone = computed<string>(() => store.state.timezone ?? "UTC");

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

const menuTriggerRef = ref<{ $el?: HTMLElement } | null>(null);

// Until a numeric field's bins land the menu would hold only the chart toggle, so it waits.
const menuReady = computed(
  () =>
    !busy.value &&
    !(props.row.kind === "numeric" && props.row.bins.length === 0 && !binsRequested.value),
);

// Bins that hold no rows on either side draw an empty plot, which reads as broken rather than empty.
const binsEmpty = computed(() =>
  props.row.bins.every(
    (bin) =>
      (bin.selectionFieldShare ?? bin.selectionShare) === 0 &&
      (bin.baselineFieldShare ?? bin.baselineShare) === 0,
  ),
);

// No row on either side has the field; a lone "(no value)" bar would only restate that.
const noCoverage = computed(
  () =>
    props.row.selectionCoverage === 0 &&
    (props.row.baselineCoverage === null || props.row.baselineCoverage === 0),
);

const busy = computed(() => props.row.binsLoading || props.rescoring === true);

const isPatterns = computed(() => props.row.field === PATTERNS_FIELD);

const title = computed<I18nText>(() =>
  isPatterns.value ? t("drillDown.patterns") : raw(props.row.field),
);

const visibleValues = computed(() => props.row.values);

const valueText = (value: DrillDownValue): I18nText => {
  if (value.raw === null) return t("drillDown.noValue");
  if (value.raw === "") return t("drillDown.emptyValue");
  return raw(value.label ?? props.valueLabels?.[value.raw] ?? value.value);
};

const valueShare = (value: DrillDownValue): I18nText => {
  const selection = shareLabel(t, value.selectionShare, value.selectionBelow);
  return props.comparing
    ? pairLabel(t, selection, shareLabel(t, value.baselineShare, value.baselineBelow))
    : selection;
};

// A first bin starting at a non-negative minimum is not "below" anything, so it reads as a range too.
const opensBelow = (bin: DrillDownBin): boolean =>
  bin.openStart === true && !(Number.isFinite(bin.from) && bin.from >= 0);

// "2 B – 3 B" reads as "2 – 3 B": a unit both ends share is written once.
const UNIT_SUFFIX = /^(-?[\d.,]+)(\s?)([^\d\s.,-]+)$/;

const rangeText = (from: string, to: string): I18nText => {
  const a = UNIT_SUFFIX.exec(from);
  const b = UNIT_SUFFIX.exec(to);
  if (a && b && a[3] === b[3]) {
    return t("drillDown.binRange", { from: a[1], to: `${b[1]}${b[2]}${b[3]}` });
  }
  return t("drillDown.binRange", { from, to });
};

// One label for axis, tooltip and menu: a closed bin spans its lowest to largest value held.
const binText = (bin: DrillDownBin): I18nText => {
  const from = formatValue(bin.from, props.row.unit, timezone.value);
  // Every value is the same, so the one bin is that value, not an open range.
  if (bin.openStart && bin.openEnd && bin.from === bin.to) return raw(from);
  if (opensBelow(bin))
    return t("drillDown.lessThan", { value: formatValue(bin.to, props.row.unit, timezone.value) });
  if (bin.openEnd) return t("drillDown.atLeast", { value: from });
  const top = bin.last ?? bin.to;
  const to = formatValue(top, props.row.unit, timezone.value);
  return bin.last === bin.from || from === to ? raw(from) : rangeText(from, to);
};

const binShare = (bin: DrillDownBin): I18nText => {
  const selection = shareLabel(t, bin.selectionFieldShare ?? bin.selectionShare);
  const baseline = shareLabel(t, bin.baselineFieldShare ?? bin.baselineShare);
  return props.comparing ? pairLabel(t, selection, baseline) : selection;
};

const infoLines = computed<I18nText[]>(() => {
  const coverage = props.comparing
    ? t("drillDown.coverageInfoCompared", {
        selection: shareLabel(t, props.row.selectionCoverage),
        baseline: shareLabel(t, props.row.baselineCoverage),
      })
    : t("drillDown.coverageInfo", { value: shareLabel(t, props.row.selectionCoverage) });
  const lines =
    props.comparing && props.row.score !== null
      ? [t("drillDown.differenceValue", { value: formatPercent(props.row.score) }), coverage]
      : [coverage];
  return [...lines, ...(props.notes ?? [])];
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
    ...(props.hideGroupBy
      ? []
      : [
          {
            id: "value-group-by",
            label: t("drillDown.groupBy"),
            icon: "bar-chart" as const,
            run: () => act({ type: "groupBy", field }),
          },
        ]),
    {
      id: "value-show-logs",
      label: props.showLogsLabel ?? t("drillDown.showLogs"),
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
          label: t("drillDown.lessThan", {
            value: formatValue(bin.to, props.row.unit, timezone.value),
          }),
          run: () => act({ type: "lessThan", field, value: bin.to }),
        },
      ];
  const greaterThan: EntryAction[] = bin.openStart
    ? []
    : [
        {
          id: "bin-greater-than",
          label: t("drillDown.greaterThan", {
            value: formatValue(bin.from, props.row.unit, timezone.value),
          }),
          run: () => act({ type: "greaterThan", field, value: bin.from }),
        },
      ];
  return [
    ...lessThan,
    ...greaterThan,
    {
      id: "bin-show-logs",
      label: props.showLogsLabel ?? t("drillDown.showLogs"),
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

// The chart reports pixels and the anchor sits in rem, so the live root font size converts them.
const rootFontSize = (): number =>
  parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;

const pointStyle = computed(() => {
  const root = rootFontSize();
  return { "--point-x": `${pointX.value / root}rem`, "--point-y": `${pointY.value / root}rem` };
});

const openPoint = async (index: number, x: number, y: number) => {
  pointIndex.value = index;
  pointX.value = x;
  pointY.value = y;
  pointMenuOpen.value = false;
  await nextTick();
  pointMenuOpen.value = true;
};

interface ChartClickParams {
  dataIndex?: number;
  event?: { offsetX?: number; offsetY?: number; event?: { clientX?: number; clientY?: number } };
}

// getBoundingClientRect reports pixels; the action menu is min-w-48.
const MENU_WIDTH = 192;

// The ⋮ menu closes on select; its entry's actions open once it has gone, or its focus return would close them.
const pendingEntry = ref<number | null>(null);

const openFromMenu = (key: string, menuIndex: number) => {
  const index = entries.value.findIndex((entry) => entry.key === key);
  pendingEntry.value = index >= 0 ? index : menuIndex;
};

const onMenuClosed = (event: Event) => {
  const index = pendingEntry.value;
  if (index === null) return;
  event.preventDefault();
  pendingEntry.value = null;
  const body = bodyRef.value?.getBoundingClientRect();
  const trigger = menuTriggerRef.value?.$el?.getBoundingClientRect();
  const x = body && trigger ? trigger.right - body.left - MENU_WIDTH : 0;
  void openPoint(index, Math.max(0, x), 0);
};

// Set by a click on a bar, so the same click's bubble to the plot does not open the menu twice.
let barClicked = false;

// Anchors the menu at the pointer, measured against the card body that holds the anchor.
const onChartClick = (params: ChartClickParams | undefined) => {
  const index = params?.dataIndex;
  if (typeof index !== "number" || !entries.value[index]) return;
  barClicked = true;
  const box = bodyRef.value?.getBoundingClientRect();
  const native = params?.event?.event;
  if (box && typeof native?.clientX === "number" && typeof native.clientY === "number") {
    void openPoint(index, native.clientX - box.left, native.clientY - box.top);
    return;
  }
  void openPoint(index, params?.event?.offsetX ?? 0, params?.event?.offsetY ?? 0);
};

const openAtPointer = (index: number, event: MouseEvent) => {
  const box = bodyRef.value?.getBoundingClientRect();
  void openPoint(index, event.clientX - (box?.left ?? 0), event.clientY - (box?.top ?? 0));
};

// A short bar leaves most of its row empty, so a click anywhere in the row opens that value's menu.
const onPlotClick = (event: MouseEvent) => {
  if (barClicked) {
    barClicked = false;
    return;
  }
  const el = (event.currentTarget as HTMLElement | null)?.querySelector(
    '[data-test="chart-renderer"]',
  );
  const chart = el instanceof HTMLElement ? getInstanceByDom(el) : undefined;
  if (!el || !chart) return;
  const rect = el.getBoundingClientRect();
  const point = [event.clientX - rect.left, event.clientY - rect.top];
  if (!chart.containPixel("grid", point)) return;
  const value = chart.convertFromPixel({ gridIndex: 0 }, point);
  const at = Array.isArray(value) ? value[props.row.kind === "numeric" ? 0 : 1] : undefined;
  const index = typeof at === "number" ? Math.round(at) : NaN;
  if (entries.value[index]) openAtPointer(index, event);
};

const panelId = computed(() => `logs-drilldown-${props.row.field}`);

// The hover tooltip sits beside the pointer and takes clicks so it can scroll; a click on it means its bar.
const onDocumentClick = (event: MouseEvent) => {
  const target = event.target instanceof Element ? event.target : null;
  const tip = target?.closest(".o2-echarts-tooltip")?.querySelector(`[${TOOLTIP_PANEL_ATTR}]`);
  if (!tip || tip.getAttribute(TOOLTIP_PANEL_ATTR) !== panelId.value) return;
  if (window.getSelection()?.isCollapsed === false) return;
  const index = Number(tip.getAttribute(TOOLTIP_INDEX_ATTR));
  if (entries.value[index]) openAtPointer(index, event);
};

// A text field has no numbers to bin, so it only ever shows values.
const canToggleKind = computed(
  () => !isPatterns.value && (props.row.kind === "numeric" || props.row.numericCapable !== false),
);

const toggleKind = () =>
  emit("set-kind", props.row.field, props.row.kind === "numeric" ? "categorical" : "numeric");

// Thick enough to click, thin enough that eight value pairs or a sparse histogram's few bars never fill the panel.
const HBAR_WIDTH = 10;

const NO_TIME = { start_time: null, end_time: null };
const NO_VARIABLES = {};

// Shares only, so no query window applies; the converter still wants one.
const NO_RANGE = { start: 0, end: 0 };

const numericRows = (bins: DrillDownBin[]): SideRow[] => {
  const seen = new Set<string>();
  return bins.map((bin) => {
    const text = binText(bin);
    // The converter keys bars by their label, so a repeat gets the exact edges.
    const label = seen.has(text)
      ? t("drillDown.binRange", { from: String(bin.from), to: String(bin.to) })
      : text;
    seen.add(label);
    // Shares of rows that have the field, so a sparse field still draws a readable distribution.
    return {
      label,
      baseline: bin.baselineFieldShare ?? bin.baselineShare,
      selection: bin.selectionFieldShare ?? bin.selectionShare,
    };
  });
};

interface SideCounts {
  baseline: (string | null)[];
  selection: (string | null)[];
}

// Patterns are counted by the server over its own sample, so like traces they get no count.
const countText = (exact: number | null, share: number | null, total: number | null) =>
  formatSideCount(exact, share, total, !!props.estimatedCounts || isPatterns.value);

const sideCounts = computed<SideCounts>(() => {
  const totals = props.sideTotals ?? { selection: null, baseline: null };
  const pairs: [number | null, number | null, number | null, number | null][] =
    props.row.kind === "numeric"
      ? props.row.bins.map((bin) => [null, bin.selectionShare, null, bin.baselineShare])
      : visibleValues.value.map((value) => [
          value.selectionCount,
          value.selectionShare,
          value.baselineCount,
          value.baselineShare,
        ]);
  return {
    selection: pairs.map(([exact, share]) => countText(exact, share, totals.selection)),
    baseline: pairs.map(([, , exact, share]) => countText(exact, share, totals.baseline)),
  };
});

const sideRows = computed<SideRow[]>(() =>
  props.row.kind === "numeric"
    ? numericRows(props.row.bins)
    : visibleValues.value.map((value) => ({
        label: valueText(value),
        baseline: value.baselineShare ?? value.baselineBelow ?? 0,
        selection: value.selectionShare ?? value.selectionBelow ?? 0,
      })),
);

const panelSchema = computed(() => {
  void isDark.value; // The resolved token values are cached, so a theme flip must re-read them.
  return sidesPanelSchema({
    id: panelId.value,
    type: props.row.kind === "numeric" ? "bar" : "h-bar",
    comparing: props.comparing,
    showLegend: props.comparing && props.row.kind !== "numeric",
    formatShare,
    barWidth:
      props.row.kind === "numeric" && props.row.bins.length >= BIN_COUNT ? undefined : HBAR_WIDTH,
    hideTooltip: pointMenuOpen.value,
    labels: sideRows.value.map((row) => row.label),
    counts: sideCounts.value,
    sides: {
      baseline: t("drillDown.baseline"),
      selection: t("drillDown.selection"),
      baselineColor: chartColor("--color-drilldown-baseline"),
      selectionColor: chartColor("--color-drilldown-selection"),
    },
  });
});

const injectedData = computed(() => sidesInjectedData(sideRows.value, NO_RANGE));

const binsRequested = ref(false);
/** Has entered the viewport once; the chart mounts then and stays mounted. */
const seen = ref(false);
const inView = ref(false);
let observer: IntersectionObserver | null = null;

const requestBins = () => {
  if (props.row.kind !== "numeric" || props.row.bins.length > 0 || props.row.binsLoading) return;
  if (!props.paused) binsRequested.value = true;
  emit("load-bins", props.row.field);
};

const setInView = (visible: boolean) => {
  if (visible) seen.value = true;
  if (visible !== inView.value) emit("visible", props.row.field, visible);
  inView.value = visible;
  if (visible) requestBins();
};

// Charts and bins cost renders and queries, so a panel draws only once it is on screen, as dashboard panels do.
onMounted(() => {
  document.addEventListener("click", onDocumentClick);
  if (typeof IntersectionObserver === "undefined" || !rootRef.value) {
    setInView(true);
    return;
  }
  observer = new IntersectionObserver((items) =>
    setInView(items.some((item) => item.isIntersecting)),
  );
  observer.observe(rootRef.value);
});

onBeforeUnmount(() => {
  document.removeEventListener("click", onDocumentClick);
  observer?.disconnect();
  if (inView.value) emit("visible", props.row.field, false);
});

// Load more releases held requests; the engine drops a repeat of one already sent.
watch(
  () => props.paused,
  (paused) => {
    if (!paused && inView.value) requestBins();
  },
);

// A re-run hands over a fresh row whose bins must load again.
watch(
  () => props.row,
  () => {
    binsRequested.value = false;
    if (inView.value) requestBins();
  },
);
</script>
