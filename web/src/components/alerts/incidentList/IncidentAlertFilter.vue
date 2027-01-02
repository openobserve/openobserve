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

<!-- The alert that opened the incident: those with open incidents first, then the organization's own. -->
<template>
  <OSelect
    :model-value="alert?.id ?? EVERY_ALERT"
    :options="options"
    searchable
    size="xs"
    class="w-auto!"
    :disabled="unsupported"
    :loading="wanted && (opened.isPending.value || own.isPending.value)"
    :dropdown-style="{ minWidth: '18rem', maxWidth: '24rem' }"
    :search-placeholder="t(`${LIST}.searchAlerts`)"
    :aria-label="t(`${LIST}.openingAlert`)"
    data-test="incident-filter-alert"
    @open="wanted = true"
    @update:model-value="choose"
  >
    <template #trigger>
      <IncidentFilterTrigger
        :name="t(`${LIST}.openingAlert`)"
        :value="alert ? raw(alert.name) : null"
      />
    </template>
    <template v-if="failed.length" #after-options>
      <div
        class="flex flex-col items-start gap-2 p-3 text-xs"
        data-test="incident-filter-alert-error"
      >
        {{ t(`${LIST}.alertsFailed`) }}
        <OButton
          variant="outline"
          size="xs"
          icon-left="refresh"
          :loading="failed.some((read) => read.isFetching.value)"
          @click="retry"
          >{{ t("common.retry") }}</OButton
        >
      </div>
    </template>
  </OSelect>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { useQuery } from "@tanstack/vue-query";
import OButton from "@/lib/core/Button/OButton.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import type { SelectModelValue, SelectOption } from "@/lib/forms/Select/OSelect.types";
import { alertsListQuery } from "@/services/alerts.queries";
import { incidentInsightsQuery } from "@/services/incidentInsights.queries";
import { raw, useI18nTyped } from "@/types/i18n";
import IncidentFilterTrigger from "./IncidentFilterTrigger.vue";
import type { IncidentListState } from "./incidentListState";

const LIST = "alerts.incidents.v8.list";
/** A select cannot hold an empty value; no alert id reads "all". */
const EVERY_ALERT = "all";

const props = defineProps<{
  org: string;
  alert: IncidentListState["alert"];
  unsupported: boolean;
}>();
const emit = defineEmits<{ change: [alert: IncidentListState["alert"]] }>();

const { t } = useI18nTyped();

// Read on first open: most visits never filter by an alert.
const wanted = ref(false);
const enabled = computed(() => wanted.value && !!props.org && !props.unsupported);
// Alerts from an outside source are in no alert list, only behind the incidents they opened.
const opened = useQuery(() => ({ ...incidentInsightsQuery(props.org), enabled: enabled.value }));
const own = useQuery(() =>
  Object.assign(alertsListQuery(props.org, "", undefined, undefined, { silentForbidden: true }), {
    enabled: enabled.value,
  }),
);
const failed = computed(() => [opened, own].filter((read) => read.isError.value));
const retry = () => failed.value.forEach((read) => void read.refetch());

const names = computed(() => {
  const byId = new Map<string, string>();
  const add = (id?: string | null, name?: string | null) => {
    if (id && name && !byId.has(id)) byId.set(id, name);
  };
  add(props.alert?.id, props.alert?.name);
  for (const each of opened.data.value?.open.by_alert ?? []) add(each.alert_id, each.alert_name);
  for (const each of own.data.value ?? []) add(each.alert_id, each.name);
  return byId;
});
const options = computed<SelectOption[]>(() => [
  { label: t("common.all"), value: EVERY_ALERT },
  ...[...names.value].map(([value, name]) => ({ label: raw(name), value })),
]);

const choose = (value: SelectModelValue) => {
  const id = typeof value === "string" ? value : "";
  const name = names.value.get(id);
  emit("change", name ? { id, name } : null);
};
</script>
