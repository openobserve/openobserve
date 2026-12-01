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
  <div class="bg-card-glass-bg flex h-full min-h-0 flex-col" data-test="logs-drilldown-dimensions">
    <div class="flex shrink-0 flex-col gap-2 p-2.5">
      <slot name="top" />
      <OSearchInput
        v-model="search"
        clearable
        class="w-full"
        data-test="logs-drilldown-dimensions-search"
        :placeholder="t('search.searchField')"
      />
    </div>
    <div class="min-h-0 flex-1 overflow-y-auto px-1.5">
      <ul v-if="shownItems.length > 0" class="flex flex-col">
        <li
          v-for="item in shownItems"
          :key="item.field"
          class="hover:bg-interactive-hover-bg rounded-default flex items-center gap-2 px-2 py-1"
          :data-test="`logs-drilldown-dimension-${item.field}`"
        >
          <OCheckbox
            size="xs"
            class="min-w-0 flex-1"
            :model-value="item.checked"
            :data-test="`logs-drilldown-dimension-checkbox-${item.field}`"
            @update:model-value="emit('toggle', item.field)"
          >
            <template #label>
              <OTruncatedText class="text-text-secondary min-w-0 text-sm">{{
                item.label
              }}</OTruncatedText>
            </template>
          </OCheckbox>
          <span
            class="shrink-0 text-xs tabular-nums"
            :class="item.metric === '—' ? 'text-text-muted' : 'text-text-secondary'"
            >{{ item.metric }}</span
          >
        </li>
      </ul>
      <div v-else class="text-text-muted p-4 text-center text-sm">
        {{ t("search.noResult") }}
      </div>
    </div>
    <div
      class="border-card-glass-border text-text-secondary shrink-0 border-t px-3 py-2 text-xs"
      data-test="logs-drilldown-dimensions-count"
    >
      {{ t("drillDown.selectedCount", { count: checkedCount }) }}
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { useI18nTyped, type I18nText } from "@/types/i18n";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OCheckbox from "@/lib/forms/Checkbox/OCheckbox.vue";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";

export interface DrilldownDimensionItem {
  field: string;
  label: I18nText;
  checked: boolean;
  /** Difference or coverage, already formatted; "—" when not scored yet. */
  metric: string;
}

const props = defineProps<{
  items: DrilldownDimensionItem[];
}>();

const emit = defineEmits<{
  toggle: [field: string];
}>();

defineSlots<{
  /** Sits above the field search, where the Logs sidebar keeps its stream select. */
  top?: () => unknown;
}>();

const { t } = useI18nTyped();

const search = ref("");

const shownItems = computed(() => {
  const query = search.value.trim().toLowerCase();
  return query
    ? props.items.filter((item) => item.label.toLowerCase().includes(query))
    : props.items;
});

const checkedCount = computed(() => props.items.filter((item) => item.checked).length);
</script>
