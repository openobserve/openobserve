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
  <OInlineNotice :text="text" :wrap="wrap" data-test="correlation-place-note">
    <template v-if="scope.places.length" #action="{ buttonClass }">
      <ODropdown align="end" @update:open="search = ''">
        <template #trigger>
          <button type="button" :class="buttonClass" data-test="correlation-place-note-choose">
            {{ t("correlation.choosePlace") }}
          </button>
        </template>
        <div ref="menu" class="flex w-62 max-w-full flex-col" data-test="correlation-place-menu">
          <!-- eslint-disable-next-line vuejs-accessibility/no-static-element-interactions -- it only listens to keys bubbling from the controls inside, which hold the focus -->
          <div
            v-if="scope.places.length > SEARCH_FROM"
            class="px-1 pb-1"
            @keydown="keepFromTypeahead"
          >
            <OSearchInput
              v-model="search"
              size="sm"
              class="w-full"
              :placeholder="t('common.search')"
              data-test="correlation-place-menu-search"
            />
          </div>
          <div class="max-h-72 overflow-y-auto">
            <ODropdownItem data-test="correlation-place-menu-all">
              <span class="flex-1">{{
                t("correlation.allPlaces", { count: scope.places.length, kind })
              }}</span>
              <template #icon-right><OIcon name="check" size="sm" /></template>
            </ODropdownItem>
            <ODropdownItem
              v-for="option in matching"
              :key="option.index"
              data-test="correlation-place-menu-item"
              @select="scope.choose(scope.places[option.index])"
            >
              {{ option.name }}
            </ODropdownItem>
          </div>
        </div>
      </ODropdown>
    </template>
  </OInlineNotice>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { useI18nTyped } from "@/types/i18n";
import type { FieldAlias } from "@/services/service_streams";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OInlineNotice from "@/lib/feedback/InlineNotice/OInlineNotice.vue";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import { placeNoteText, placeOptions, type PlaceScope } from "./correlationHeader";

const SEARCH_FROM = 8;

const props = defineProps<{
  scope: PlaceScope;
  semanticGroups: FieldAlias[];
  wrap?: boolean;
}>();
const { t } = useI18nTyped();

const menu = ref<HTMLElement | null>(null);
const search = ref("");
const text = computed(() => placeNoteText(t, props.scope, props.semanticGroups));
const options = computed(() => placeOptions(props.scope.places, props.semanticGroups));
const kind = computed(() => options.value.kind ?? t("correlation.place"));
const matching = computed(() => {
  const term = search.value.trim().toLowerCase();
  return options.value.names
    .map((name, index) => ({ name, index }))
    .filter(({ name }) => name.toLowerCase().includes(term));
});

// The menu's typeahead would pull focus out of the search box onto an item.
const keepFromTypeahead = (event: KeyboardEvent) => {
  if (event.key === "Escape") return;
  event.stopPropagation();
  if (event.key !== "ArrowDown") return;
  event.preventDefault();
  menu.value?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
};
</script>
