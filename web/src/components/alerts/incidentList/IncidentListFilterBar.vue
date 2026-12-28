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

<!-- Label, AI analysis, owner and sort, with Clear and the Recurring switch. -->
<template>
  <div
    class="px-page-edge flex flex-wrap items-center gap-1.5 pb-2"
    data-test="incident-list-filters"
  >
    <OSelect
      :model-value="labelKeys"
      :options="labelOptions"
      multiple
      searchable
      size="xs"
      class="w-auto!"
      :disabled="unsupported"
      :loading="labels.isPending.value && labelsWanted"
      :dropdown-style="{ minWidth: '18rem', maxWidth: '24rem' }"
      :search-placeholder="t(`${LIST}.searchLabels`)"
      :aria-label="t(`${LIST}.label`)"
      data-test="incident-filter-label"
      @open="labelsWanted = true"
      @update:model-value="chooseLabels"
    >
      <template #trigger>
        <IncidentFilterTrigger :name="t(`${LIST}.label`)" :value="labelValue" />
      </template>
      <template #empty>
        <div
          v-if="labels.isError.value"
          class="flex flex-col items-start gap-2 p-3 text-xs"
          data-test="incident-filter-label-error"
        >
          {{ t(`${LIST}.labelsFailed`) }}
          <OButton
            variant="outline"
            size="xs"
            icon-left="refresh"
            :loading="labels.isFetching.value"
            @click="labels.refetch()"
            >{{ t("common.retry") }}</OButton
          >
        </div>
        <span v-else class="text-text-secondary block p-3 text-xs">{{
          labelOptions.length ? t("common.noMatches") : t(`${LIST}.noLabels`)
        }}</span>
      </template>
      <template v-if="labels.data.value?.cut" #after-options>
        <p class="text-text-secondary m-0 px-3 py-2 text-xs" data-test="incident-filter-label-cut">
          {{ t(`${LIST}.labelsPartial`) }}
        </p>
      </template>
    </OSelect>

    <OSelect
      :model-value="state.ai"
      :options="aiOptions"
      multiple
      :searchable="false"
      size="xs"
      class="w-auto!"
      :disabled="unsupported"
      :aria-label="t('alerts.incidents.aiAnalysis.column')"
      data-test="incident-filter-ai"
      @update:model-value="chooseAi"
    >
      <template #trigger>
        <IncidentFilterTrigger :name="t('alerts.incidents.aiAnalysis.column')" :value="aiValue" />
      </template>
    </OSelect>

    <OSelect
      :model-value="state.owner || EVERYBODY"
      :options="ownerOptions"
      searchable
      size="xs"
      class="w-auto!"
      :disabled="unsupported"
      :aria-label="t(`${LIST}.columns.owner`)"
      data-test="incident-filter-owner"
      @update:model-value="chooseOwner"
    >
      <template #trigger>
        <IncidentFilterTrigger :name="t(`${LIST}.columns.owner`)" :value="ownerValue" />
      </template>
    </OSelect>

    <OSelect
      v-if="sortable"
      :model-value="sortKey(state.sort)"
      :options="sortOptions"
      :searchable="false"
      size="xs"
      class="w-auto!"
      :disabled="unsupported"
      :aria-label="t(`${LIST}.sortIs`, { sort: sortName })"
      data-test="incident-list-sort"
      @update:model-value="chooseSort"
    >
      <template #trigger>
        <i18n-t
          :keypath="`${LIST}.sortIs`"
          tag="span"
          scope="global"
          class="whitespace-nowrap"
          :class="unsupported ? undefined : 'text-text-body'"
        >
          <template #sort
            ><span class="font-semibold">{{ sortName }}</span></template
          >
        </i18n-t>
      </template>
    </OSelect>

    <!-- Filters only a link sets: they have no menu, so each shows as a button that removes it. -->
    <OButton
      v-for="linked in linkedFilters"
      :key="linked.key"
      variant="outline"
      size="xs"
      icon-right="close"
      active
      :aria-label="t(`${LIST}.removeFilter`, { name: linked.label })"
      :data-test="`incident-filter-${linked.key}`"
      @click="$emit('change', linked.cleared)"
      >{{ linked.label }}</OButton
    >

    <OButton
      v-if="hasFilters(state)"
      variant="ghost-primary"
      size="xs"
      data-test="incident-filters-clear"
      @click="$emit('clear')"
      >{{ t(`${LIST}.clear`) }}</OButton
    >

    <OButton
      variant="outline"
      size="xs"
      class="ms-auto"
      :active="state.view === 'recurring'"
      :aria-pressed="state.view === 'recurring'"
      :disabled="unsupported"
      data-test="incident-recurring-toggle"
      @click="$emit('recurring')"
      >{{ t(`${LIST}.recurring`) }}<OTooltip :content="recurringTooltip"
    /></OButton>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { useQuery } from "@tanstack/vue-query";
import { useViewerTimezone } from "@/composables/downtimes/useViewerTimezone";
import OButton from "@/lib/core/Button/OButton.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import type { SelectModelValue, SelectOption } from "@/lib/forms/Select/OSelect.types";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import type { IncidentAiFilter } from "@/services/incidents";
import { incidentLabelsQuery } from "@/services/incidentInsights.queries";
import { FINDING_ENTITY_DIMENSION, isOncallLinkKey } from "@/utils/incidents/findingDimensions";
import { raw, useI18nTyped, type I18nKey, type I18nText } from "@/types/i18n";
import { formatTimestampInTimezone } from "@/utils/date";
import IncidentFilterTrigger from "./IncidentFilterTrigger.vue";
import {
  AI_FILTERS,
  hasFilters,
  parseSortKey,
  sortChoices,
  sortKey,
  sortLabelKey,
  viewStatuses,
  type IncidentListSort,
  type IncidentListState,
} from "./incidentListState";
import { labelKey, labelsFromKeys, labelsToKeys } from "./labelKeys";

const LIST = "alerts.incidents.v8.list";
/** A select cannot hold an empty value; no email and no server word reads "all". */
const EVERYBODY = "all";

const props = withDefaults(
  defineProps<{
    org: string;
    state: IncidentListState;
    /** The viewer's email. */
    me: string;
    people: { email: string; name: string }[];
    unsupported: boolean;
    /** The server can order this view. */
    sortable?: boolean;
  }>(),
  { sortable: true },
);

const emit = defineEmits<{
  change: [patch: Partial<IncidentListState>];
  sort: [sort: IncidentListSort];
  clear: [];
  recurring: [];
}>();

const { t } = useI18nTyped();

const textOf = (value: SelectModelValue) => (typeof value === "string" ? value : "");
const textsOf = (value: SelectModelValue) =>
  (Array.isArray(value) ? value : []).filter((each): each is string => typeof each === "string");
const selected = (names: I18nText[]): I18nText | null => {
  if (names.length > 1) return t(`${LIST}.filterSelected`, { count: names.length });
  return names[0] ?? null;
};

// Read on first open: most visits never filter by a label.
const labelsWanted = ref(false);
const labels = useQuery(() => ({
  ...incidentLabelsQuery(props.org, viewStatuses(props.state.view)),
  enabled: labelsWanted.value && !!props.org && !props.unsupported,
}));
const labelKeys = computed(() => labelsToKeys(props.state.labels));
const labelOptions = computed<SelectOption[]>(() => {
  const offered = (labels.data.value?.labels ?? []).filter(
    ({ key }) => !isOncallLinkKey(key) && key !== FINDING_ENTITY_DIMENSION,
  );
  const listed = offered.map(({ key, value, count }) => ({
    label: raw(`${key}=${value}`),
    value: labelKey(key, value),
    suffix: raw(String(count)),
  }));
  // A linked label the current view no longer lists must stay visible to be cleared.
  const known = new Set(listed.map((option) => option.value));
  const missing = Object.entries(props.state.labels).flatMap(([key, values]) =>
    values
      .filter((value) => !known.has(labelKey(key, value)))
      .map((value) => ({ label: raw(`${key}=${value}`), value: labelKey(key, value) })),
  );
  return [...missing, ...listed];
});
const labelValue = computed(() =>
  selected(
    Object.entries(props.state.labels).flatMap(([key, values]) =>
      values.map((value) => raw(`${key}=${value}`)),
    ),
  ),
);
const chooseLabels = (value: SelectModelValue) =>
  emit("change", { labels: labelsFromKeys(textsOf(value)) });

const AI_LABEL: Record<IncidentAiFilter, I18nKey> = {
  root_cause: "alerts.incidents.aiAnalysis.outcome.rootCauseIdentified",
  inconclusive: "alerts.incidents.aiAnalysis.outcome.inconclusive",
  failed: "alerts.incidents.aiAnalysis.failed",
  running: "alerts.incidents.aiAnalysis.investigating",
  not_run: "alerts.incidents.aiAnalysis.notAnalyzed",
};
const aiOptions = computed<SelectOption[]>(() =>
  AI_FILTERS.map((value) => ({ label: t(AI_LABEL[value]), value })),
);
const aiValue = computed(() => selected(props.state.ai.map((value) => t(AI_LABEL[value]))));
const chooseAi = (value: SelectModelValue) => {
  const keys = textsOf(value);
  emit("change", { ai: AI_FILTERS.filter((filter) => keys.includes(filter)) });
};

const chooseOwner = (value: SelectModelValue) => {
  const owner = textOf(value);
  emit("change", { owner: owner === EVERYBODY ? "" : owner });
};
const ownerOptions = computed<SelectOption[]>(() => {
  const people = props.people.map(({ email, name }) => ({
    label: raw(name || email),
    value: email,
    searchText: `${name} ${email}`,
  }));
  const { owner } = props.state;
  const unlisted =
    owner && !["me", "none"].includes(owner) && !people.some(({ value }) => value === owner);
  return [
    { label: t("common.all"), value: EVERYBODY },
    { label: t(`${LIST}.nobody`), value: "none" },
    ...(props.me ? [{ label: t(`${LIST}.me`), value: "me" }] : []),
    ...(unlisted ? [{ label: raw(owner), value: owner }] : []),
    ...people,
  ];
});
const ownerValue = computed(() =>
  props.state.owner
    ? (ownerOptions.value.find(({ value }) => value === props.state.owner)?.label ?? null)
    : null,
);

const timezone = useViewerTimezone();
const linkedFilters = computed(() => {
  const { alert, resolvedSince } = props.state;
  return [
    ...(alert
      ? [
          {
            key: "alert",
            label: t(`${LIST}.openedByAlert`, { alert: raw(alert.name) }),
            cleared: { alert: null },
          },
        ]
      : []),
    ...(resolvedSince !== null
      ? [
          {
            key: "resolved-since",
            label: t(`${LIST}.resolvedSince`, {
              time: formatTimestampInTimezone(resolvedSince, "MMM D, HH:mm", timezone.value),
            }),
            cleared: { resolvedSince: null },
          },
        ]
      : []),
  ];
});

const sortOptions = computed<SelectOption[]>(() =>
  sortChoices(props.state.view, props.state.sort).map((sort) => ({
    label: t(sortLabelKey(sort, props.state.view)),
    value: sortKey(sort),
  })),
);
const sortName = computed(() => t(sortLabelKey(props.state.sort, props.state.view)));
const chooseSort = (value: SelectModelValue) => {
  const sort = parseSortKey(textOf(value));
  if (sort) emit("sort", sort);
};

const recurringTooltip = computed(() => {
  if (props.unsupported) return t(`${LIST}.unsupportedShort`);
  return props.state.view === "recurring"
    ? t(`${LIST}.recurringBack`)
    : t(`${LIST}.recurringTooltip`);
});
</script>
