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
import { computed, ref, type Ref } from "vue";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import analytics from "@/services/product_analytics";
import OButton from "@/lib/core/Button/OButton.vue";
import OText from "@/lib/core/Typography/OText.vue";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import ODrawer from "@/lib/overlay/Drawer/ODrawer.vue";
import { hostKindLabel, hostStatusLabel } from "./hostsFormat";
import type { HostKind } from "./hostsModel";
import type { FacetCount, HostsFacetId, HostsFacets } from "./useHostsList";

const props = defineProps<{
  facets: HostsFacets;
  /** False before the first load, when every count would be a false zero. */
  loaded: boolean;
  /** The live check failed, so every Status count would be wrong. */
  hideStatus: boolean;
  /** The search or any filter narrows the list. */
  filtered: boolean;
  filterCount: number;
  matches: number;
}>();

const emit = defineEmits<{ clear: [] }>();

const name = defineModel<string>("name", { required: true });
const status = defineModel<string>("status", { required: true });
const kind = defineModel<HostKind[]>("kind", { required: true });
const os = defineModel<string[]>("os", { required: true });

const { t } = useI18nTyped();

const rowRef = ref<HTMLElement | null>(null);
const drawerOpen = ref(false);

// The toggle group reads "" as nothing selected, so All needs a value of its own.
const ALL = "all";

const statusChips = computed(() => [
  { value: ALL, label: t("infra.hosts.statusAll"), count: props.facets.total },
  ...props.facets.status.map(({ value, count }) => ({
    value,
    label: t(hostStatusLabel(value)),
    count,
  })),
]);

const withCounts = <T extends string>(options: FacetCount<T>[], labelOf: (value: T) => I18nText) =>
  options.map(({ value, count }) => ({
    label: labelOf(value),
    value,
    suffix: raw(String(count)),
  }));

const menus = computed(() =>
  (
    [
      {
        id: "kind",
        model: kind,
        label: t("infra.hosts.kind"),
        placeholder: t("infra.hosts.anyKind"),
        options: withCounts(props.facets.kind.options, (kind) => t(hostKindLabel(kind))),
      },
      {
        id: "os",
        model: os,
        label: t("infra.hosts.columnOs"),
        placeholder: t("infra.hosts.anyOs"),
        options: withCounts(props.facets.os.options, (name) => raw(name)),
      },
    ] as const
  )
    .filter(({ id }) => props.facets[id].visible)
    .map(({ id, model, label, placeholder, options }) => ({
      id,
      label,
      placeholder,
      value: model.value,
      options,
    })),
);

const hasFilters = computed(() => !props.hideStatus || menus.value.length > 0);

const track = (facet: string) => analytics.track("infra_hosts_filter_applied", { facet });

const onStatus = (value: unknown) => {
  if (!value) return;
  status.value = value === ALL ? "" : String(value);
  track("status");
};

const onMenu = (id: HostsFacetId, value: unknown) => {
  const models: Record<HostsFacetId, Ref<string[]>> = { kind, os };
  models[id].value = (Array.isArray(value) ? value : []).map(String);
  track(id);
};
</script>

<template>
  <div
    ref="rowRef"
    class="flex w-full min-w-0 flex-wrap items-center gap-2"
    data-test="hosts-toolbar"
  >
    <OSearchInput
      v-model="name"
      class="min-w-0 max-md:flex-1 md:w-64"
      size="sm"
      :placeholder="t('infra.hosts.searchPlaceholder')"
      data-test="hosts-name-filter"
    />
    <OToggleGroup
      v-if="!hideStatus"
      class="max-md:hidden"
      :model-value="status || ALL"
      :aria-label="t('infra.hosts.columnStatus')"
      data-test="hosts-facet-status"
      @update:model-value="onStatus"
    >
      <OToggleGroupItem
        v-for="chip in statusChips"
        :key="chip.value"
        :value="chip.value"
        size="sm"
        :data-test="`hosts-facet-status-${chip.value}`"
        >{{ chip.label }}
        <span v-if="loaded" class="text-text-secondary ms-1 tabular-nums">{{
          raw(String(chip.count))
        }}</span>
      </OToggleGroupItem>
    </OToggleGroup>
    <!-- A select fills its parent, so its width comes from a box around it. -->
    <div v-for="menu in menus" :key="menu.id" class="w-44 max-md:hidden">
      <OSelect
        size="sm"
        multiple
        searchable
        clearable
        :max-visible-chips="1"
        :model-value="menu.value"
        :options="menu.options"
        :placeholder="menu.placeholder"
        :aria-label="menu.label"
        :data-test="`hosts-filter-${menu.id}`"
        @update:model-value="(value: unknown) => onMenu(menu.id, value)"
      />
    </div>
    <OButton
      v-if="filtered"
      class="max-md:hidden"
      variant="ghost-primary"
      size="sm"
      data-test="hosts-filter-clear"
      @click="emit('clear')"
      >{{ t("infra.hosts.clearFilters") }}</OButton
    >
    <OButton
      v-if="hasFilters"
      class="md:hidden"
      variant="outline"
      size="sm"
      icon-left="filter-list"
      data-test="hosts-filters-btn"
      @click="drawerOpen = true"
    >
      {{ t("infra.hosts.filters") }}
      <span v-if="filterCount" class="text-2xs tabular-nums">{{ raw(String(filterCount)) }}</span>
    </OButton>

    <ODrawer
      v-model:open="drawerOpen"
      side="right"
      size="sm"
      :anchor="rowRef"
      anchor-edge="bottom"
      :title="t('infra.hosts.filters')"
      data-test="hosts-filters-drawer"
    >
      <div class="flex flex-col gap-3">
        <OToggleGroup
          v-if="!hideStatus"
          :model-value="status || ALL"
          :aria-label="t('infra.hosts.columnStatus')"
          data-test="hosts-facet-status-mobile"
          @update:model-value="onStatus"
        >
          <OToggleGroupItem
            v-for="chip in statusChips"
            :key="chip.value"
            :value="chip.value"
            size="sm"
            >{{ chip.label }}
            <span v-if="loaded" class="text-text-secondary ms-1 tabular-nums">{{
              raw(String(chip.count))
            }}</span>
          </OToggleGroupItem>
        </OToggleGroup>
        <OSelect
          v-for="menu in menus"
          :key="menu.id"
          multiple
          searchable
          clearable
          :model-value="menu.value"
          :options="menu.options"
          :placeholder="menu.placeholder"
          :label="menu.label"
          :data-test="`hosts-filter-${menu.id}-mobile`"
          @update:model-value="(value: unknown) => onMenu(menu.id, value)"
        />
      </div>
      <template #footer>
        <div class="flex w-full items-center justify-between gap-2">
          <OText variant="meta">{{ t("infra.hosts.matches", { count: matches }, matches) }}</OText>
          <OButton
            v-if="filtered"
            variant="outline"
            size="sm"
            data-test="hosts-filter-clear-mobile"
            @click="emit('clear')"
            >{{ t("infra.hosts.clearFilters") }}</OButton
          >
        </div>
      </template>
    </ODrawer>
  </div>
</template>
