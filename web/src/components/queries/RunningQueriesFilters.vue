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
    <div class="w-34 shrink-0">
      <OSelect
        :model-value="field"
        :options="fieldOptions"
        :searchable="false"
        size="sm"
        data-test="running-queries-search-fields-select"
        @update:model-value="pickField($event as SearchField)"
      />
    </div>
    <div class="min-w-0 flex-1 max-md:min-w-32 md:min-w-48">
      <OSelect
        v-if="field !== 'all'"
        v-model="threshold"
        :options="thresholdOptions"
        :searchable="false"
        clearable
        size="sm"
        width="full"
        :placeholder="t('queries.selectOption')"
        data-test="running-queries-duration-select"
      />
      <OInput
        v-else
        v-model="search"
        class="w-full"
        clearable
        :placeholder="t('queries.searchAll')"
        data-test="running-queries-search-input"
      >
        <template #icon-left>
          <OIcon name="search" size="sm" />
        </template>
      </OInput>
    </div>
    <div
      class="order-last flex min-w-0 basis-full items-center gap-2 max-md:flex-wrap"
      data-test="running-queries-filter-row"
    >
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
      <!-- The strip reorders itself (order-last) when it does not fit; its own box keeps it after the source select. -->
      <div class="min-w-0 flex-1 max-md:basis-full">
        <OStatStrip
          :items="stateStats"
          compact
          selectable
          multiple
          :row="false"
          :selected-keys="states"
          default-key="total"
          data-test="running-queries-state-filter"
          @update:selected-keys="states = $event as QueryStateKey[]"
        />
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { raw, useI18nTyped } from "@/types/i18n";
import OInput from "@/lib/forms/Input/OInput.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import type { SelectOption } from "@/lib/forms/Select/OSelect.types";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import OStatStrip from "@/lib/data/StatStrip/OStatStrip.vue";
import type { StatItem } from "@/lib/data/StatStrip/OStatStrip.types";
import {
  EXEC_DURATION_THRESHOLDS,
  QUERY_RANGE_THRESHOLDS,
  QUERY_SOURCES,
  type QuerySource,
  type QueryStateKey,
} from "./queryRows";
import { useQuerySourceLabel } from "./useQuerySourceLabel";

export type QueryView = "all" | "summary";
export type SearchField = "all" | "exec_duration" | "query_range";

const props = defineProps<{
  /** Rows matching the search and source, which the state chips count. */
  counts: { total: number; processing: number; waiting: number };
  /** Rows per source matching the search, which the source options count. */
  sourceCounts: Partial<Record<QuerySource, number>>;
}>();

const view = defineModel<QueryView>("view", { required: true });
const search = defineModel<string>("search", { required: true });
const sources = defineModel<QuerySource[]>("sources", { required: true });
const states = defineModel<QueryStateKey[]>("states", { required: true });
const minExec = defineModel<number | null>("minExec", { default: null });
const minRange = defineModel<number | null>("minRange", { default: null });
const field = defineModel<SearchField>("field", { default: "all" });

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

const fieldOptions: SelectOption[] = [
  { value: "all", label: t("queries.allFields") },
  { value: "exec_duration", label: t("queries.duration") },
  { value: "query_range", label: t("queries.queryRange") },
];

// A new field starts empty, so a hidden search or threshold never keeps filtering.
const pickField = (next: SearchField) => {
  field.value = next;
  search.value = "";
  minExec.value = null;
  minRange.value = null;
};

const DURATION_LABELS = {
  gt1s: t("queries.durationOptions.gt1s"),
  gt5s: t("queries.durationOptions.gt5s"),
  gt15s: t("queries.durationOptions.gt15s"),
  gt30s: t("queries.durationOptions.gt30s"),
  gt1m: t("queries.durationOptions.gt1m"),
  gt5m: t("queries.durationOptions.gt5m"),
  gt10m: t("queries.durationOptions.gt10m"),
  gt15m: t("queries.durationOptions.gt15m"),
  gt1h: t("queries.durationOptions.gt1h"),
  gt1d: t("queries.durationOptions.gt1d"),
  gt1w: t("queries.durationOptions.gt1w"),
  gt1Month: t("queries.durationOptions.gt1Month"),
};

const thresholdOptions = computed<SelectOption[]>(() =>
  (field.value === "exec_duration" ? EXEC_DURATION_THRESHOLDS : QUERY_RANGE_THRESHOLDS).map(
    ([key, seconds]) => ({ value: seconds, label: DURATION_LABELS[key] }),
  ),
);

const threshold = computed<number | null>({
  get: () => (field.value === "exec_duration" ? minExec.value : minRange.value),
  set: (value) => {
    if (field.value === "exec_duration") minExec.value = value;
    else minRange.value = value;
  },
});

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
