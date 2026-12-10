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
  <nav
    class="border-border-default flex h-full min-h-0 w-60 shrink-0 flex-col overflow-y-auto border-e py-1.5 max-md:hidden"
    :aria-label="t('profiles.labelsRail.title')"
    data-test="profiles-label-rail"
  >
    <div class="text-text-secondary px-3 py-1 text-xs font-semibold">
      {{ t("profiles.labelsRail.title") }}
    </div>
    <div
      v-if="!labels.length"
      class="text-text-secondary px-3 py-2 text-xs"
      data-test="profiles-label-rail-empty"
    >
      {{ t("profiles.labelsRail.empty") }}
    </div>
    <div v-for="label in labels" :key="label" :data-test="`profiles-label-rail-item-${label}`">
      <OButton
        variant="ghost"
        size="sm"
        class="w-full justify-start"
        :aria-expanded="openLabel === label"
        :data-test="`profiles-label-rail-toggle-${label}`"
        @click="toggle(label)"
      >
        <OIcon :name="openLabel === label ? 'expand-more' : 'chevron-right'" size="xs" />
        <OTruncatedText :text="raw(label)" class="min-w-0 flex-1 text-start" />
      </OButton>
      <div v-if="openLabel === label" class="ps-5 pb-1">
        <OSkeleton
          v-if="values[label]?.loading"
          type="rect"
          class="rounded-default mx-2 my-1 h-5"
          data-test="profiles-label-rail-loading"
        />
        <div
          v-else-if="values[label]?.failed"
          class="text-text-secondary px-2 py-1 text-xs"
          data-test="profiles-label-rail-failed"
        >
          {{ t("profiles.labelsRail.loadFailed") }}
        </div>
        <div v-else-if="!values[label]?.items.length" class="text-text-secondary px-2 py-1 text-xs">
          {{ t("profiles.labelsRail.noValues") }}
        </div>
        <OButton
          v-for="value in values[label]?.items ?? []"
          v-else
          :key="value"
          variant="ghost"
          size="sm"
          class="w-full justify-start"
          :disabled="isActive(label, value)"
          :aria-label="t('profiles.breakdownFilter', { key: raw(label), value: raw(value) })"
          :data-test="`profiles-label-rail-value-${label}-${value}`"
          @click="emit('pick', label, value)"
        >
          <OIcon v-if="isActive(label, value)" name="check" size="xs" />
          <OTruncatedText :text="raw(value)" class="min-w-0 flex-1 text-start" />
        </OButton>
      </div>
    </div>
  </nav>
</template>

<script setup lang="ts">
import { reactive, ref, watch } from "vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import type { ProfileFilter } from "@/services/profiles";
import { raw, useI18nTyped } from "@/types/i18n";

interface LabelValues {
  loading: boolean;
  failed: boolean;
  items: string[];
}

const props = defineProps<{
  labels: string[];
  filters: ProfileFilter[];
  loadValues: (label: string, search: string) => Promise<string[]>;
  /** Changes whenever cached values go stale: another stream, service, type, window or filter. */
  scopeKey: string;
}>();
const emit = defineEmits<{ pick: [label: string, value: string] }>();

const { t } = useI18nTyped();
const openLabel = ref<string | null>(null);
const values = reactive<Record<string, LabelValues>>({});

const isActive = (label: string, value: string) =>
  props.filters.some(
    (filter) => filter.key === label && filter.op === "=" && filter.value === value,
  );

const fetchValues = async (label: string) => {
  const scope = props.scopeKey;
  values[label] = { loading: true, failed: false, items: [] };
  try {
    const items = await props.loadValues(label, "");
    if (scope === props.scopeKey) values[label] = { loading: false, failed: false, items };
  } catch {
    if (scope === props.scopeKey) values[label] = { loading: false, failed: true, items: [] };
  }
};

const toggle = (label: string) => {
  openLabel.value = openLabel.value === label ? null : label;
  if (openLabel.value && !values[label]) void fetchValues(label);
};

watch(
  () => props.scopeKey,
  () => {
    for (const key of Object.keys(values)) delete values[key];
    if (openLabel.value) void fetchValues(openLabel.value);
  },
);
</script>
