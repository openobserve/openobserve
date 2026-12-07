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

<!-- Picks existing consumers of one type by name; the policy stores their ids. -->
<template>
  <OFormSelect
    :name="name"
    multiple
    searchable
    chips-in-option-order
    size="sm"
    :disabled="disabled"
    :options="options"
    :placeholder="t('secrets.policy.pickConsumers')"
    :data-test="dataTest"
  />
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useQuery } from "@tanstack/vue-query";
import { raw, useI18nTyped } from "@/types/i18n";
import { useOrgId } from "@/composables/query/useOrgId";
import OFormSelect from "@/lib/forms/Select/OFormSelect.vue";
import type { SelectOption } from "@/lib/forms/Select/OSelect.types";
import type { ConsumerType } from "@/services/secrets";
import { secretConsumersQuery } from "@/services/secrets.queries";

const props = defineProps<{
  name: string;
  type: ConsumerType;
  /** Ids already on the policy, so one whose consumer is gone still shows. */
  selected: string[];
  disabled?: boolean;
  dataTest?: string;
}>();

const { t } = useI18nTyped();
const orgId = useOrgId();

const consumers = useQuery(() =>
  Object.assign(secretConsumersQuery(orgId.value, props.type), { enabled: !!orgId.value }),
);

const options = computed((): SelectOption[] => {
  const rows = consumers.data.value ?? [];
  const known = new Set(rows.map((row) => row.id));
  return [
    ...[...rows]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((row) => ({ label: raw(row.name), value: row.id })),
    ...props.selected
      .filter((id) => !known.has(id))
      .map((id) => ({
        label: consumers.data.value ? t("secrets.policy.consumerGone", { id }) : raw(id),
        value: id,
      })),
  ];
});
</script>
