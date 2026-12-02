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

<!--
  LibraryRail — what am I looking at (severity × category).

  ONE list, no axis switcher. Packs used to be a second axis, but a pack is a
  coarse bucket ("databases", "observability") and the category is the thing
  people actually come looking for — Kafka, Clickhouse, Cilium. Two axes over
  the same catalogue meant a tab to reach the useful one.

  Categories are MULTI-SELECT on the metrics-explorer rail pattern: a search
  box over the list, tick boxes with counts, and a "N selected / Clear" footer.
  An empty selection means all of them, so the rail opens showing everything
  and narrows from there.

  Severity sits ON TOP, outside the scrolling list, because it is a different
  kind of question — "how bad", not "what of" — and there are only ever three
  answers. Below the list it collided with the category rows and scrolled out
  of reach after a hundred of them.

  Purely presentational — every choice is emitted, nothing is decided here.
-->
<template>
  <nav
    class="flex h-full flex-col"
    :aria-label="t('alert_library.header')"
    data-test="alert-library-rail"
  >
    <!-- Pinned controls. The list below owns the scroll: with 100+ categories a
         rail that scrolls as one block carries its own controls off-screen. -->
    <div class="flex shrink-0 flex-col gap-3 px-2 pt-3 pb-2">
      <section class="flex flex-col gap-1">
        <h2 class="text-text-secondary text-xs font-semibold">
          {{ t("alert_library.severity") }}
        </h2>
        <!-- Chips rather than three more tick rows: it is single-select — one
             question with one answer — and the explicit All chip is how you
             widen it again. No counts and no colour; four coloured chips would
             be colouring the norm, and the per-card severity tag is where the
             colour means something. -->
        <OToggleGroup
          type="single"
          :model-value="severity"
          data-test="alert-library-rail-severity"
          @update:model-value="onSeverityChange"
        >
          <OToggleGroupItem
            v-for="item in severities"
            :key="item.id"
            :value="item.id"
            size="sm"
            :data-test="`alert-library-rail-severity-${item.id}`"
          >
            {{ item.label }}
          </OToggleGroupItem>
        </OToggleGroup>
      </section>

      <section class="flex flex-col gap-1">
        <h2 class="text-text-secondary text-xs font-semibold">
          {{ t("alert_library.categories") }}
        </h2>

        <OInput
          :model-value="search"
          @update:model-value="emit('update:search', String($event ?? ''))"
          size="sm"
          clearable
          :placeholder="t('alert_library.searchCategories')"
          :aria-label="t('alert_library.searchCategoriesAria')"
          data-test="alert-library-rail-search-categories"
        />

        <div class="flex items-center justify-between gap-2">
          <span
            class="text-text-secondary text-2xs tabular-nums"
            data-test="alert-library-rail-selected-categories"
            >{{ t("alert_library.selectedCount", { count: selectedCategories.length }) }}</span
          >
          <OButton
            variant="ghost-primary"
            size="xs"
            :disabled="selectedCategories.length === 0"
            data-test="alert-library-rail-clear-categories"
            @click="emit('update:selectedCategories', [])"
          >
            {{ t("alert_library.clearFilters") }}
          </OButton>
        </div>
      </section>
    </div>

    <div class="min-h-0 flex-1 overflow-y-auto pb-3">
      <div
        v-if="loading && visibleGroups.length === 0"
        class="flex flex-col gap-3 px-2 pt-2"
        aria-hidden="true"
        data-test="alert-library-rail-skeleton"
      >
        <div v-for="(rows, g) in SKELETON_GROUPS" :key="g" class="flex flex-col gap-2">
          <OSkeleton type="text" class="h-2.5 w-20" />
          <div v-for="(width, r) in rows" :key="r" class="flex items-center gap-2">
            <OSkeleton type="rect" class="rounded-default size-4 shrink-0" />
            <OSkeleton type="text" class="h-3" :class="width" />
            <OSkeleton type="rect" class="rounded-default ms-auto h-4 w-6 shrink-0" />
          </div>
        </div>
      </div>
      <OEmptyState
        v-else-if="visibleGroups.length === 0"
        size="inline"
        class="px-2"
        illustration="no-results"
        variant="no-results"
        :title="t('alert_library.noCategoryMatch')"
        data-test="alert-library-rail-empty-categories"
      />

      <div
        v-for="group in visibleGroups"
        :key="group.pack"
        role="group"
        :aria-labelledby="group.label ? `alert-library-rail-pack-heading-${group.pack}` : undefined"
        class="flex flex-col pt-2 first:pt-0"
        :data-test="`alert-library-rail-pack-${group.pack}`"
      >
        <!-- A label only: a select-all here would tick technologies the user never looked at. -->
        <h3
          v-if="group.label"
          :id="`alert-library-rail-pack-heading-${group.pack}`"
          class="text-text-secondary text-2xs px-2 pb-0.5 font-semibold"
          :data-test="`alert-library-rail-pack-heading-${group.pack}`"
        >
          {{ group.label }}
        </h3>
        <div
          v-for="item in group.items"
          :key="item.id"
          class="rounded-default hover:bg-surface-subtle flex items-center justify-between gap-2 px-2 py-1"
          :class="selectedCategories.includes(item.id) ? 'bg-surface-subtle' : ''"
        >
          <OCheckbox
            size="sm"
            class="min-w-0 flex-1"
            :model-value="selectedCategories.includes(item.id)"
            :aria-label="t('alert_library.facetAria', { label: item.label, count: item.count })"
            :data-active="String(selectedCategories.includes(item.id))"
            :data-test="`alert-library-rail-category-${item.id}`"
            @update:model-value="toggleCategory(item.id)"
          >
            <template #label>
              <OTruncatedText class="block text-xs">{{ item.label }}</OTruncatedText>
            </template>
          </OCheckbox>

          <OTag
            type="countChip"
            value="neutral"
            size="xs"
            shape="rounded"
            :data-test="`alert-library-rail-count-${item.id}`"
            >{{ item.count }}</OTag
          >
        </div>
      </div>
    </div>
  </nav>
</template>

<script setup lang="ts">
import { computed } from "vue";
import type { AcceptableValue } from "reka-ui";

import OTag from "@/lib/core/Badge/OTag.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import OCheckbox from "@/lib/forms/Checkbox/OCheckbox.vue";
import OInput from "@/lib/forms/Input/OInput.vue";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import { useI18nTyped } from "@/types/i18n";

import { packLabel, type LibraryCategoryFacet, type LibraryFacet } from "./libraryFacets";

// Row label widths per group, so the placeholder reads like the real pack and category rows.
const SKELETON_GROUPS = [
  ["w-14", "w-24"],
  ["w-20", "w-16", "w-24", "w-12"],
  ["w-16", "w-20", "w-14"],
];

const props = defineProps<{
  categories: LibraryCategoryFacet[];
  /** Empty means every category — the rail opens unfiltered. */
  selectedCategories: string[];
  /** Includes the "all" pseudo-facet, built by the caller. */
  severities: LibraryFacet[];
  severity: string;
  /**
   * The rail-local list filter. Owned by the page, not by this component, so
   * its "Clear filters" can reset it — leaving it here meant clearing the
   * filters left the rail still narrowed by a term nobody had cleared.
   */
  search: string;
  /** While the catalogue loads there are no groups yet; that is not "no categories match". */
  loading?: boolean;
}>();

const emit = defineEmits<{
  "update:selectedCategories": [ids: string[]];
  "update:severity": [id: string];
  "update:search": [term: string];
}>();

const { t } = useI18nTyped();

/**
 * Search matches the LABEL, not the id: the box filters the list you can see,
 * so matching a string the row never shows would look broken.
 *
 * A zero-count row is a dead end and is dropped — except when it is selected,
 * since hiding it would strand the user with a filter they cannot lift.
 */
const isVisible = (item: LibraryCategoryFacet, needle: string): boolean => {
  // A ticked row is never hidden, or its filter would stay on with no control to lift it.
  if (props.selectedCategories.includes(item.id)) return true;
  // A zero-count row filters to nothing, so offering it wastes a click.
  if (item.count === 0) return false;
  if (!needle) return true;
  // The pack heading is on screen too, so a query naming a pack keeps all of its rows.
  return [item.label, packLabel(item.pack)].some((text) =>
    String(text).toLowerCase().includes(needle),
  );
};

/** Pack headings in label order; technologies keep the order the caller gave them. */
const visibleGroups = computed(() => {
  const needle = props.search.trim().toLowerCase();
  const groups = new Map<string, LibraryCategoryFacet[]>();
  for (const item of props.categories) {
    if (!isVisible(item, needle)) continue;
    const bucket = groups.get(item.pack);
    if (bucket) bucket.push(item);
    else groups.set(item.pack, [item]);
  }
  return [...groups.entries()]
    .map(([pack, items]) => ({ pack, label: packLabel(pack), items }))
    .sort((a, b) => String(a.label).localeCompare(String(b.label)));
});

const toggleCategory = (id: string) => {
  const selected = props.selectedCategories;
  emit(
    "update:selectedCategories",
    selected.includes(id) ? selected.filter((it) => it !== id) : [...selected, id],
  );
};

const onSeverityChange = (value: AcceptableValue | AcceptableValue[] | boolean) => {
  // Re-clicking the active chip yields "" — the rail is navigation, and you
  // widen it with the explicit All chip, never by accidentally clearing one.
  if (typeof value === "string" && value !== "") emit("update:severity", value);
};
</script>
