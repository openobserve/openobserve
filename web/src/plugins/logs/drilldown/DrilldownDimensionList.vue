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
    <div
      class="border-card-glass-border flex shrink-0 items-center justify-between border-b px-3 py-2"
    >
      <span class="text-text-heading text-sm font-semibold">{{ t("drillDown.dimensions") }}</span>
      <OButton
        variant="outline"
        size="icon-xs-sq"
        class="rotate-90"
        icon-left="unfold-less"
        data-test="logs-drilldown-dimensions-collapse"
        :aria-label="t('drillDown.collapseDimensions')"
        @click="emit('collapse')"
      />
    </div>
    <div class="p-2.5">
      <OSearchInput
        v-model="search"
        clearable
        class="w-full"
        data-test="logs-drilldown-dimensions-search"
        :placeholder="t('drillDown.searchDimensions')"
      />
    </div>
    <div class="min-h-0 flex-1 overflow-y-auto px-1.5">
      <ul v-if="shownItems.length > 0" class="flex flex-col">
        <li
          v-for="item in shownItems"
          :key="item.field"
          class="hover:bg-interactive-hover-bg rounded-default flex items-center gap-2 px-3 py-1"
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
          <span class="text-text-muted shrink-0 text-xs tabular-nums">{{ item.metric }}</span>
        </li>
      </ul>
      <div v-else class="text-text-muted p-4 text-center text-sm">
        {{ t("search.noResult") }}
      </div>
    </div>
    <div
      class="border-card-glass-border border-t p-3 text-xs"
      data-test="logs-drilldown-dimensions-count"
    >
      {{ t("drillDown.dimensionsSelected", { count: checkedCount }, checkedCount) }}
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { useI18nTyped, type I18nText } from "@/types/i18n";
import OButton from "@/lib/core/Button/OButton.vue";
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
  collapse: [];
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
