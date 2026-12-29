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

<!-- How long ago the incident was resolved; only the Resolved view can hold it. -->
<template>
  <OSelect
    :model-value="since === null ? ANY_TIME : CURRENT"
    :options="options"
    :searchable="false"
    size="xs"
    class="w-auto!"
    :disabled="unsupported"
    :aria-label="t(`${LIST}.resolvedTime`)"
    data-test="incident-filter-resolved-since"
    @update:model-value="choose"
  >
    <template #trigger>
      <IncidentFilterTrigger :name="t(`${LIST}.resolvedTime`)" :value="current" />
    </template>
  </OSelect>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useViewerTimezone } from "@/composables/downtimes/useViewerTimezone";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import type { SelectModelValue, SelectOption } from "@/lib/forms/Select/OSelect.types";
import { useI18nTyped, type I18nKey } from "@/types/i18n";
import { formatTimestampInTimezone } from "@/utils/date";
import IncidentFilterTrigger from "./IncidentFilterTrigger.vue";

const LIST = "alerts.incidents.v8.list";
const RANGE = "alerts.incidents.v8.insights.range";
const ANY_TIME = "any";
/** The moment the list starts from now, which no longer matches a "past n days". */
const CURRENT = "current";
const DAY_US = 86_400_000_000;
const DAYS: Record<string, { count: number; label: I18nKey }> = {
  "7": { count: 7, label: `${RANGE}.days7` },
  "30": { count: 30, label: `${RANGE}.days30` },
  "90": { count: 90, label: `${RANGE}.days90` },
};

/** µs */
const props = defineProps<{ since: number | null; unsupported: boolean }>();
const emit = defineEmits<{ change: [since: number | null] }>();

const { t } = useI18nTyped();
const timezone = useViewerTimezone();

const current = computed(() =>
  props.since === null
    ? null
    : t(`${LIST}.since`, {
        time: formatTimestampInTimezone(props.since, "MMM D, HH:mm", timezone.value),
      }),
);
const options = computed<SelectOption[]>(() => [
  { label: t(`${LIST}.anyTime`), value: ANY_TIME },
  ...(current.value ? [{ label: current.value, value: CURRENT }] : []),
  ...Object.entries(DAYS).map(([value, { label }]) => ({ label: t(label), value })),
]);

const choose = (value: SelectModelValue) => {
  if (value === CURRENT) return;
  const days = typeof value === "string" ? DAYS[value] : undefined;
  emit("change", days ? Date.now() * 1000 - days.count * DAY_US : null);
};
</script>
