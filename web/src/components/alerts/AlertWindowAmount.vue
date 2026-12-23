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

<!-- "[N] [unit v]" for a look back stored in minutes: N shows in the largest unit that divides it evenly. -->
<template>
  <span class="inline-flex items-center gap-2 align-middle">
    <OInput
      :model-value="minutes > 0 ? minutes / unit : ''"
      type="number"
      :size="size"
      fit-content
      :min="1"
      :debounce="300"
      :error="error"
      :aria-label="t('alerts.form.names.lookBack')"
      :data-test="dataTest"
      @update:model-value="onAmount"
    />
    <OSelect
      :model-value="unit"
      :options="options"
      :size="size"
      :searchable="false"
      class="w-32! max-w-full"
      :aria-label="t('common.unitFor', { label: t('alerts.form.names.lookBack') })"
      :data-test="`${dataTest}-unit`"
      @update:model-value="onUnit"
    />
  </span>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import OInput from "@/lib/forms/Input/OInput.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import type { InputSize } from "@/lib/forms/Input/OInput.types";
import { useI18nTyped } from "@/types/i18n";

const props = withDefaults(
  defineProps<{ minutes: number; size?: InputSize; dataTest: string; error?: boolean }>(),
  { size: "sm", error: false },
);
const emit = defineEmits<{ (e: "update:minutes", value: number | ""): void }>();
const { t } = useI18nTyped();

const fit = (m: number) => (m > 0 && m % 1440 === 0 ? 1440 : m > 0 && m % 60 === 0 ? 60 : 1);
const unit = ref(fit(props.minutes));
// Keep the chosen unit while it still divides the value; otherwise (loaded or set from outside) re-fit.
watch(
  () => props.minutes,
  (m) => {
    if (m > 0 && m % unit.value !== 0) unit.value = fit(m);
  },
);

const options = computed(() => [
  { label: t("common.minutes"), value: 1 },
  { label: t("common.hours"), value: 60 },
  { label: t("common.days"), value: 1440 },
]);

const onAmount = (v: unknown) =>
  emit("update:minutes", v === "" || v === null ? "" : Number(v) * unit.value);
const onUnit = (v: unknown) => {
  const next = Number(v);
  const amount = props.minutes > 0 ? props.minutes / unit.value : 0;
  unit.value = next;
  if (amount > 0) emit("update:minutes", amount * next);
};
</script>
