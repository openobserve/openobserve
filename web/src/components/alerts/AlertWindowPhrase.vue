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

<!-- "in the last [N] [unit]" inside a condition sentence: the alert's one look back field.
     The row below prints its error, so the field keeps only its red ring. -->
<template>
  <i18n-t :keypath="keypath" tag="span" scope="global">
    <template #n>
      <component :is="form.Field" v-if="form" name="trigger_condition.period">
        <template #default="{ field }">
          <AlertWindowAmount
            :minutes="minutes"
            :size="size"
            :data-test="dataTest"
            :error="shown(field).invalid"
            @update:minutes="onInput(field, $event)"
          />
        </template>
      </component>
    </template>
  </i18n-t>
</template>

<script setup lang="ts">
import { inject } from "vue";
import AlertWindowAmount from "@/components/alerts/AlertWindowAmount.vue";
import { FORM_CONTEXT_KEY } from "@/lib/forms/Form/OForm.types";
import { useVisibleFieldError } from "@/lib/forms/Form/fieldError";
import type { InputSize } from "@/lib/forms/Input/OInput.types";
import type { I18nKey } from "@/types/i18n";

const props = withDefaults(
  defineProps<{ minutes: number; size?: InputSize; dataTest?: string; keypath?: I18nKey }>(),
  { size: "sm", dataTest: "alert-settings-period-input", keypath: "alerts.form.window.theLast" },
);
const emit = defineEmits<{ (e: "update:minutes", value: number | ""): void }>();
const form = inject(FORM_CONTEXT_KEY, null);
const shown = useVisibleFieldError(form);
const onInput = (field: { handleChange: (v: unknown) => void }, value: number | "") => {
  field.handleChange(value);
  emit("update:minutes", value);
};
</script>
