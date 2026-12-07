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
  <div class="contents" data-test="running-queries-filter-container">
    <OToggleGroup
      mobile-dropdown
      :model-value="view"
      data-test="running-queries-query-type-tabs"
      @update:model-value="view = $event as QueryView"
    >
      <OToggleGroupItem value="all" size="sm">
        <template #icon-left><OIcon name="format-list-bulleted" size="sm" /></template>
        {{ t("queries.allQueries") }}
      </OToggleGroupItem>
      <OToggleGroupItem value="summary" size="sm">
        <template #icon-left><OIcon name="group" size="sm" /></template>
        {{ t("queries.byUser") }}
      </OToggleGroupItem>
    </OToggleGroup>
    <OFilterToken
      v-if="user !== null"
      :field="t('queries.user')"
      :operator="raw('=')"
      :value="user ? raw(user) : t('queries.noUser')"
      removable
      class="self-center"
      data-test="running-queries-user-filter"
      @remove="user = null"
    />
    <div class="min-w-0 flex-1 max-md:min-w-40 md:min-w-48">
      <OInput
        v-model="search"
        class="w-full"
        :placeholder="t('queries.searchAll')"
        data-test="running-queries-search-input"
      >
        <template #icon-left>
          <OIcon name="search" size="sm" />
        </template>
      </OInput>
    </div>
    <OSelect
      v-model="sources"
      :options="sourceOptions"
      multiple
      clearable
      chips-in-option-order
      :searchable="false"
      :max-visible-chips="1"
      size="sm"
      width="sm"
      :placeholder="t('queries.allSources')"
      :aria-label="t('queries.source')"
      data-test="running-queries-source-filter"
    >
      <template #icon-left><OIcon name="filter-list" size="sm" /></template>
    </OSelect>
    <OStatStrip
      :items="stateStats"
      compact
      selectable
      multiple
      :row="false"
      :selected-keys="states"
      default-key="total"
      class="max-md:order-last"
      data-test="running-queries-state-filter"
      @update:selected-keys="states = $event as QueryStateKey[]"
    />
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { raw, useI18nTyped } from "@/types/i18n";
import OInput from "@/lib/forms/Input/OInput.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import OFilterToken from "@/lib/core/Badge/OFilterToken.vue";
import type { SelectOption } from "@/lib/forms/Select/OSelect.types";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import OStatStrip from "@/lib/data/StatStrip/OStatStrip.vue";
import type { StatItem } from "@/lib/data/StatStrip/OStatStrip.types";
import { QUERY_SOURCES, type QuerySource, type QueryStateKey } from "./queryRows";
import { useQuerySourceLabel } from "./useQuerySourceLabel";

export type QueryView = "all" | "summary";

const props = defineProps<{
  /** Rows matching the search and source, which the state chips count. */
  counts: { total: number; processing: number; waiting: number };
  /** Rows per source matching the search, which the source options count. */
  sourceCounts: Partial<Record<QuerySource, number>>;
}>();

const view = defineModel<QueryView>("view", { required: true });
const search = defineModel<string>("search", { required: true });
const user = defineModel<string | null>("user", { required: true });
const sources = defineModel<QuerySource[]>("sources", { required: true });
const states = defineModel<QueryStateKey[]>("states", { required: true });

const { t } = useI18nTyped();

const sourceLabel = useQuerySourceLabel();

// Only sources with running queries are offered; a picked one stays listed after its queries finish.
const sourceOptions = computed<SelectOption[]>(() =>
  QUERY_SOURCES.filter(
    (source) => props.sourceCounts[source] || sources.value.includes(source),
  ).map((source) => ({
    value: source,
    label: sourceLabel(source),
    suffix: raw(props.sourceCounts[source] ?? 0),
  })),
);

const stateStats = computed<StatItem[]>(() => [
  {
    key: "processing",
    label: t("queries.processing"),
    value: props.counts.processing,
    icon: "progress-activity",
    tone: "info",
    dataTest: "running-queries-state-processing",
  },
  {
    key: "waiting",
    label: t("queries.waiting"),
    value: props.counts.waiting,
    icon: "hourglass-empty",
    tone: "warning",
    dataTest: "running-queries-state-waiting",
  },
  {
    key: "total",
    label: t("common.allStates"),
    value: props.counts.total,
    icon: "format-list-bulleted",
    tone: "primary",
    dataTest: "running-queries-state-total",
  },
]);
</script>
