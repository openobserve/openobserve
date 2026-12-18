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
  <OFormInput v-bind="$attrs" :name="name" :type="inputType" :help-text="help">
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
        @pick="(n: string) => form?.setFieldValue(name, secretRef(n))"
      />
    </template>
  </OFormInput>
</template>

<script setup lang="ts">
import { computed, inject, useAttrs, useSlots } from "vue";
import { getBy } from "@tanstack/form-core";

import { FORM_CONTEXT_KEY } from "@/lib/forms/Form/OForm.types";
import OFormInput from "@/lib/forms/Input/OFormInput.vue";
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
    /** The OForm field path; a pick replaces its whole value with the ref. */
    name: string;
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
    masked: true,
    helpText: undefined,
    destinationUrl: "",
    destination: undefined,
    uncheckedHint: undefined,
    suggestedName: "",
    pickerDataTest: undefined,
  },
);

const { t } = useI18nTyped();
const attrs = useAttrs();
const slots = useSlots();
const form = inject(FORM_CONTEXT_KEY, null);
const store = form?.useStore((s: { values: unknown }) => getBy(s.values, props.name));

const value = computed(() => String(store?.value ?? ""));
const inputType = computed<InputType>(() =>
  props.masked
    ? hasRef(value.value)
      ? "text"
      : "password"
    : ((attrs.type as InputType | undefined) ?? "text"),
);
const passedSlots = computed(() => Object.keys(slots).filter((n) => n !== "icon-right"));
const sentTo = computed(() =>
  sentToText(
    t,
    value.value,
    props.destination !== undefined ? props.destination : urlDestination(props.destinationUrl),
  ),
);
const help = computed(() =>
  props.refusesRefs
    ? (refusedFieldHelp(t, value.value) ?? props.helpText)
    : (sentTo.value ?? props.helpText),
);
</script>
