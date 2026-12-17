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
  <OInput
    v-bind="$attrs"
    :model-value="modelValue"
    :type="inputType"
    :help-text="help"
    @update:model-value="(v: string | number) => emit('update:modelValue', String(v ?? ''))"
  >
    <template v-for="slot in passedSlots" :key="slot" #[slot]>
      <slot :name="slot" />
    </template>
    <template #icon-right>
      <slot name="icon-right" />
      <SecretPicker
        v-if="!noPicker && !refusesRefs"
        :destination-url="destinationUrl"
        :destination="destination"
        :unchecked-hint="uncheckedHint"
        :suggested-name="suggestedName"
        :data-test="pickerDataTest ?? `${attrs['data-test']}-picker`"
        @pick="(n: string) => emit('update:modelValue', secretRef(n))"
      />
    </template>
  </OInput>
</template>

<script setup lang="ts">
import { computed, useAttrs, useSlots } from "vue";

import OInput from "@/lib/forms/Input/OInput.vue";
import type { InputType } from "@/lib/forms/Input/OInput.types";
import { useI18nTyped, type I18nText } from "@/types/i18n";
import SecretPicker from "./SecretPicker.vue";
import {
  hasRef,
  refusedFieldHelp,
  secretRef,
  sentToText,
  urlDestination,
  type Destination,
} from "./secretRefs";

defineOptions({ inheritAttrs: false });

const props = withDefaults(
  defineProps<{
    /** The whole stored value; a pick replaces it with the ref. */
    modelValue?: string;
    /** A password field until the value holds a ref, which is not a secret; off keeps the `type` attr. */
    masked?: boolean;
    helpText?: I18nText;
    destinationUrl?: string;
    destination?: Destination | null;
    uncheckedHint?: I18nText;
    suggestedName?: string;
    pickerDataTest?: string;
    noPicker?: boolean;
    /** The server never resolves refs here: no picker, and a typed ref gets the refusal note. */
    refusesRefs?: boolean;
  }>(),
  {
    modelValue: "",
    masked: true,
    helpText: undefined,
    destinationUrl: "",
    destination: undefined,
    uncheckedHint: undefined,
    suggestedName: "",
    pickerDataTest: undefined,
  },
);

const emit = defineEmits<{
  (_e: "update:modelValue", _value: string): void;
}>();

const { t } = useI18nTyped();
const attrs = useAttrs();
const slots = useSlots();

const inputType = computed<InputType>(() =>
  props.masked
    ? hasRef(props.modelValue ?? "")
      ? "text"
      : "password"
    : ((attrs.type as InputType | undefined) ?? "text"),
);
const passedSlots = computed(() => Object.keys(slots).filter((n) => n !== "icon-right"));
const sentTo = computed(() =>
  sentToText(
    t,
    props.modelValue ?? "",
    props.destination !== undefined ? props.destination : urlDestination(props.destinationUrl),
  ),
);
const help = computed(() =>
  props.refusesRefs
    ? (refusedFieldHelp(t, props.modelValue ?? "") ?? props.helpText)
    : (sentTo.value ?? props.helpText),
);
</script>
