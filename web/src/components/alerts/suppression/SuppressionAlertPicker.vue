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

<!-- Picks the alert a condition reads: scheduled alerts only, never the one being edited. -->
<template>
  <OSelect
    :model-value="modelValue || null"
    :options="options"
    searchable
    :loading="loading"
    :error="!!problem"
    :placeholder="t('alerts.suppressWhen.pickAlert')"
    :search-placeholder="t('alerts.suppressWhen.pickAlert')"
    :aria-label="t('alerts.suppressWhen.pickAlert')"
    :data-test="dataTest"
    @update:model-value="emit('update:modelValue', String($event ?? ''))"
  >
    <template #trigger>
      <span
        v-if="current"
        class="flex min-w-0 items-center gap-2"
        :title="`${current.name} · ${current.folder_name ?? ''}`"
      >
        <OTruncatedText class="text-text-body min-w-0 shrink">{{
          raw(current.name)
        }}</OTruncatedText>
        <span class="text-text-secondary flex min-w-0 shrink-[4] items-center gap-1 text-xs">
          <OIcon name="folder" size="xs" class="shrink-0" />
          <OTruncatedText class="min-w-0">{{ raw(current.folder_name) }}</OTruncatedText>
        </span>
        <OTag
          v-if="current.is_real_time === true"
          variant="default-soft"
          size="xs"
          icon="bolt"
          :label="t('alerts.suppressWhen.realtimeTag')"
        />
      </span>
      <span v-else-if="modelValue" class="text-text-body font-mono text-xs">{{
        raw(modelValue)
      }}</span>
      <span v-else class="text-text-secondary">{{ t("alerts.suppressWhen.pickAlert") }}</span>
    </template>
    <template #option="{ option }">
      <span class="flex w-full min-w-0 items-center gap-2">
        <OTruncatedText class="min-w-0">{{ option.label }}</OTruncatedText>
        <span class="text-text-secondary flex shrink-0 items-center gap-1 text-xs">
          <OIcon name="folder" size="xs" />{{ raw(String(option.folder ?? "")) }}
        </span>
        <span class="flex-1" />
        <OTag
          v-if="option.state"
          type="alertState"
          :value="String(option.state)"
          size="xs"
          class="shrink-0"
        />
      </span>
    </template>
    <template #after-options>
      <div
        class="border-border-subtle text-text-secondary border-t px-3 py-2 text-xs"
        data-test="alert-suppression-alert-picker-note"
      >
        {{ t("alerts.suppressWhen.alertPickerNote") }}
      </div>
    </template>
  </OSelect>
</template>

<script setup lang="ts">
import { computed } from "vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import { raw, useI18nTyped } from "@/types/i18n";
import type { SuppressionAlertRow } from "./suppressionEditor";
import { referableAlerts } from "./suppressionEditor";

const props = withDefaults(
  defineProps<{
    modelValue?: string;
    /** Every alert in the org, as the list reads them; the picker filters. */
    alerts: readonly SuppressionAlertRow[];
    /** The alert being edited, which cannot suppress itself. */
    selfId?: string | null;
    loading?: boolean;
    /** Set when the picked alert is gone or cannot be used; the row prints why. */
    problem?: boolean;
    dataTest?: string;
  }>(),
  {
    modelValue: "",
    selfId: null,
    loading: false,
    problem: false,
    dataTest: "alert-suppression-alert-picker",
  },
);

const emit = defineEmits<{ "update:modelValue": [value: string] }>();
const { t } = useI18nTyped();

const current = computed(() => props.alerts.find((a) => a.alert_id === props.modelValue));

const options = computed(() =>
  referableAlerts(props.alerts, props.selfId).map((a) => ({
    label: raw(a.name),
    value: a.alert_id,
    searchText: a.folder_name ?? "",
    folder: a.folder_name ?? "",
    state: a.enabled === false ? null : (a.last_outcome ?? null),
  })),
);
</script>
