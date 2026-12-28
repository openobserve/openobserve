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

<script setup lang="ts">
import { computed, ref, useSlots } from "vue";
import { raw, useI18nTyped } from "@/types/i18n";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import ODropdownSub from "@/lib/overlay/Dropdown/ODropdownSub.vue";
import SavedViewsMenu from "./SavedViewsMenu.vue";
import { horizontalStep } from "./savedViewsKeys";
import type { SavedViewRow } from "./savedViews.types";

defineOptions({ inheritAttrs: false });

const props = defineProps<{
  views: SavedViewRow[];
  favoriteIds: string[];
  loading?: boolean;
  dataTestPrefix: string;
  triggerTestId: string;
}>();

const emit = defineEmits<{ (e: "open"): void }>();

const { t } = useI18nTyped();
const slots = useSlots();

const root = ref<HTMLElement | null>(null);
const actions = ref<HTMLElement | null>(null);

const triggerEl = () => root.value?.querySelector<HTMLElement>('[role="menuitem"]');

// The pin lives inside the trigger row, so its keys must not reach the trigger's own open-on-Enter handling.
const onActionsKeydown = (event: KeyboardEvent) => {
  if (event.key !== "Escape") event.stopPropagation();
  if (horizontalStep(event.key) !== "forward") return;
  event.preventDefault();
  triggerEl()?.focus();
};

const onRootKeydown = (event: KeyboardEvent) => {
  const target = event.target as HTMLElement;
  if (horizontalStep(event.key) !== "back" || !slots.actions) return;
  if (target.getAttribute("role") !== "menuitem") return;
  event.preventDefault();
  event.stopPropagation();
  actions.value?.querySelector<HTMLElement>("button")?.focus();
};

const favoriteCount = computed(
  () => props.views.filter((view) => props.favoriteIds.includes(view.view_id)).length,
);

const summary = computed(() => {
  if (props.loading && !props.views.length) return raw("");
  if (!props.views.length) return t("search.savedViewsEmpty");
  const views = t(
    "search.savedViewsSummaryViews",
    { count: props.views.length },
    props.views.length,
  );
  if (!favoriteCount.value) return views;
  const favorites = t(
    "search.savedViewsSummaryFavorites",
    { count: favoriteCount.value },
    favoriteCount.value,
  );
  return t("search.savedViewsSummary", { views, favorites });
});
</script>

<template>
  <!-- eslint-disable-next-line vuejs-accessibility/no-static-element-interactions -- it only listens to keys bubbling from the controls inside, which hold the focus -->
  <div ref="root" @keydown="onRootKeydown">
    <ODropdownSub
      :data-test="props.triggerTestId"
      :text-value="t('search.savedViewsRowLabel')"
      :description="summary"
      trigger-as="div"
      @update:open="(open: boolean) => open && emit('open')"
    >
      <template #icon-left>
        <span
          class="rounded-default bg-section-header-bg text-text-secondary inline-flex h-7 w-7 shrink-0 items-center justify-center"
        >
          <OIcon name="saved-search" size="sm" />
        </span>
      </template>
      <template #trigger>{{ t("search.savedViewsRowLabel") }}</template>
      <template #icon-right>
        <span class="ms-auto flex items-center gap-1">
          <OIcon name="chevron-right" size="sm" />
          <!-- eslint-disable-next-line vuejs-accessibility/no-static-element-interactions -- it only keeps the actions' clicks and keys off the menu row; the buttons inside are the controls -->
          <span
            v-if="slots.actions"
            ref="actions"
            class="flex items-center"
            @click.stop
            @mousedown.prevent
            @keydown="onActionsKeydown"
          >
            <slot name="actions" />
          </span>
        </span>
      </template>
      <SavedViewsMenu
        v-bind="$attrs"
        :views="props.views"
        :favorite-ids="props.favoriteIds"
        :loading="props.loading"
        :data-test-prefix="props.dataTestPrefix"
      />
    </ODropdownSub>
  </div>
</template>
