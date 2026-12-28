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
    class="border-border-default bg-surface-panel flex h-full min-h-0 flex-col border-e [--spacing-page-edge:0.5rem]"
    data-test="logs-drilldown-dimensions"
  >
    <slot name="top" />
    <div class="px-page-edge shrink-0 py-1.5">
      <OSearchInput
        v-model="search"
        clearable
        class="w-full"
        data-test="logs-drilldown-dimensions-search"
        :placeholder="t('search.searchField')"
      />
    </div>
    <!-- Same always-present count + clear row as the Metrics explorer facet rail, so it never shifts the list. -->
    <div class="px-page-edge flex shrink-0 items-center justify-between gap-2 pb-1.5">
      <span class="text-text-secondary flex min-w-0 items-center gap-1 text-xs">
        <span class="tabular-nums" data-test="logs-drilldown-dimensions-count">
          {{ t("drillDown.selectedCount", { count: selectedCount }) }}
        </span>
        <!-- The figure beside each field changes meaning with the comparison, so the icon says which it is. -->
        <span
          class="inline-flex shrink-0 cursor-help"
          tabindex="0"
          data-test="logs-drilldown-dimensions-metric-info"
        >
          <span class="sr-only">{{ metricInfo }}</span>
          <OIcon name="info-outline" size="xs" />
          <OTooltip :content="metricInfo" />
        </span>
      </span>
      <OButton
        variant="ghost-primary"
        size="xs"
        :disabled="selectedCount === 0"
        data-test="logs-drilldown-dimensions-clear"
        @click="emit('clear')"
      >
        {{ t("metrics.explorer.facets.clearFilters") }}
      </OButton>
    </div>
    <div class="min-h-0 flex-1 overflow-y-auto px-1.5">
      <!-- eslint-disable-next-line vuejs-accessibility/no-static-element-interactions -- arrow keys rove over the checkboxes inside, which hold the focus -->
      <ul
        v-if="shownItems.length > 0"
        ref="listRef"
        class="flex flex-col"
        data-test="logs-drilldown-dimensions-list"
        @keydown="onListKeydown"
        @focusin="onListFocus"
      >
        <!-- eslint-disable-next-line vuejs-accessibility/no-static-element-interactions, vuejs-accessibility/click-events-have-key-events -- the row click is a mouse shortcut; the checkbox inside is the keyboard control -->
        <li
          v-for="item in shownItems"
          :key="item.field"
          class="hover:bg-interactive-hover-bg rounded-default flex cursor-pointer items-center gap-2 px-2 py-1"
          :data-test="`logs-drilldown-dimension-${item.field}`"
          :data-dimension="item.field"
          @click="emit('toggle', item.field)"
        >
          <OCheckbox
            size="xs"
            class="shrink-0"
            :model-value="item.checked"
            :aria-label="item.label"
            :data-test="`logs-drilldown-dimension-checkbox-${item.field}`"
            @update:model-value="emit('toggle', item.field)"
          />
          <!-- Field names share long prefixes (service_k8s_pod_…), so the cut keeps each name's distinct end. -->
          <OTruncatedText
            as="div"
            truncate="middle"
            :text="item.label"
            :focusable="false"
            class="text-text-secondary min-w-0 flex-1 text-sm"
          />
          <span
            class="shrink-0 text-end text-xs tabular-nums"
            data-test="logs-drilldown-dimension-metric"
            :class="item.metric === '—' ? 'text-text-muted' : 'text-text-secondary'"
            >{{ item.metric }}</span
          >
        </li>
      </ul>
      <OEmptyState
        v-else-if="search.trim()"
        size="inline"
        icon="search"
        filtered
        :title="t('search.noResult')"
        hide-action
        data-test="logs-drilldown-dimensions-no-match"
      />
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onUpdated, ref } from "vue";
import { useI18nTyped, type I18nText } from "@/types/i18n";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OCheckbox from "@/lib/forms/Checkbox/OCheckbox.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";

export interface DrilldownDimensionItem {
  field: string;
  label: I18nText;
  checked: boolean;
  /** Difference or coverage, already formatted; "—" when not scored yet. */
  metric: string;
}

const props = defineProps<{
  items: DrilldownDimensionItem[];
  /** Checked filters, counted from the page's set so fields outside the list still count. */
  selectedCount: number;
  /** The figures are difference scores while comparing, coverage otherwise. */
  comparing: boolean;
}>();

const emit = defineEmits<{
  toggle: [field: string];
  clear: [];
}>();

defineSlots<{
  /** Sits above the field search, where the Logs sidebar keeps its stream select. */
  top?: () => unknown;
}>();

const { t } = useI18nTyped();

const search = ref("");

const metricInfo = computed<I18nText>(() =>
  props.comparing ? t("drillDown.metricDifferenceInfo") : t("drillDown.metricCoverageInfo"),
);

const shownItems = computed(() => {
  const query = search.value.trim().toLowerCase();
  return query
    ? props.items.filter((item) => item.label.toLowerCase().includes(query))
    : props.items;
});

const listRef = ref<HTMLUListElement | null>(null);
const activeIndex = ref(0);

const checkboxes = (): HTMLElement[] =>
  Array.from(listRef.value?.querySelectorAll<HTMLElement>('[role="checkbox"]') ?? []);

// One tab stop for the whole list (roving tabindex); OCheckbox has no tabindex prop, so it is set on its button.
const syncTabStops = () => {
  const boxes = checkboxes();
  if (boxes.length === 0) return;
  const active = Math.min(activeIndex.value, boxes.length - 1);
  boxes.forEach((box, index) => (box.tabIndex = index === active ? 0 : -1));
};

onMounted(syncTabStops);
onUpdated(syncTabStops);

const LIST_KEYS: Record<string, (index: number, last: number) => number> = {
  ArrowDown: (index, last) => Math.min(last, index + 1),
  ArrowUp: (index) => Math.max(0, index - 1),
  Home: () => 0,
  End: (_index, last) => last,
};

const onListKeydown = async (event: KeyboardEvent) => {
  const move = LIST_KEYS[event.key];
  const boxes = checkboxes();
  if (!move || boxes.length === 0) return;
  event.preventDefault();
  activeIndex.value = move(activeIndex.value, boxes.length - 1);
  syncTabStops();
  await nextTick();
  boxes[activeIndex.value]?.focus();
};

const onListFocus = (event: FocusEvent) => {
  const index = checkboxes().indexOf(event.target as HTMLElement);
  if (index >= 0 && index !== activeIndex.value) {
    activeIndex.value = index;
    syncTabStops();
  }
};
</script>
