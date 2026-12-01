<!-- Copyright 2026 OpenObserve Inc.

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program.  If not, see <http://www.gnu.org/licenses/>.
-->

<template>
  <div>
    <ul
      v-if="fields.length"
      class="m-0 list-none"
      :class="
        nested ? 'p-0' : 'bg-surface-secondary rounded-surface max-h-[55dvh] overflow-auto p-2'
      "
    >
      <li v-for="field in fields" :key="field.key" :data-payload-key="field.key">
        <OCollapsible v-if="field.expandable" trigger-class="max-sm:min-h-11">
          <template #trigger="{ open }">
            <OIcon
              name="chevron-right"
              size="sm"
              class="text-text-secondary shrink-0"
              :class="{ 'rotate-90': open }"
            />
            <span class="text-text-body min-w-0 font-mono text-xs wrap-anywhere">{{
              field.key
            }}</span>
            <span class="text-text-secondary shrink-0 font-mono text-xs">{{ field.preview }}</span>
          </template>
          <IncidentPayloadViewer
            nested
            :value="field.value"
            class="border-border-default ms-3 min-w-0 border-s ps-2"
          />
        </OCollapsible>
        <div v-else class="flex flex-wrap items-baseline gap-x-3 gap-y-1 px-2 py-1.5 ps-8 text-xs">
          <span class="text-text-secondary min-w-0 font-mono wrap-anywhere">{{ field.key }}</span>
          <code class="text-text-body min-w-0 wrap-anywhere">{{ field.preview }}</code>
        </div>
      </li>
    </ul>
    <code v-else class="text-text-body text-xs wrap-anywhere">{{ formattedValue }}</code>

    <OCollapsible
      v-if="!nested"
      data-test="incident-payload-show-raw"
      class="mt-2"
      trigger-class="max-sm:min-h-11"
      :label="t('alerts.incidents.investigate.payload.showRaw')"
    >
      <pre
        data-test="trigger-payload-json"
        class="bg-surface-secondary rounded-surface m-0 max-h-[55dvh] overflow-auto p-3 text-xs"
        >{{ formattedValue }}</pre>
    </OCollapsible>
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import OCollapsible from "@/lib/core/Collapsible/OCollapsible.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import { useI18nTyped } from "@/types/i18n";

const props = defineProps<{ value: unknown; nested?: boolean }>();
const { t } = useI18nTyped();

const fields = computed(() =>
  payloadEntries(props.value).map(([key, value]) => {
    const expandable = value !== null && typeof value === "object" && Object.keys(value).length > 0;
    return {
      key,
      value,
      expandable,
      preview: expandable ? (Array.isArray(value) ? "[…]" : "{…}") : JSON.stringify(value),
    };
  }),
);
const formattedValue = computed(() => JSON.stringify(props.value, null, 2));

function payloadEntries(value: unknown): [string, unknown][] {
  return value !== null && typeof value === "object" ? Object.entries(value) : [];
}
</script>
