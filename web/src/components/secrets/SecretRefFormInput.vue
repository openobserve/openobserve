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
  <component v-if="form" :is="form.Field" :name="props.name">
    <template #default="{ field }">
      <SecretRefInput
        :model-value="String(field.state.value ?? '')"
        :kind="props.kind"
        :destination-url="props.destinationUrl"
        :skip-tls-verify="props.skipTlsVerify"
        :header-names="props.headerNames"
        :label="props.label"
        :aria-label="props.ariaLabel"
        :placeholder="props.placeholder"
        :help-text="props.helpText"
        :masked="props.masked"
        :required="props.required"
        :disabled="props.disabled"
        :name="props.name"
        :suggested-name="props.suggestedName"
        :error="shown(field).invalid"
        :error-message="shown(field).message !== undefined ? raw(shown(field).message) : undefined"
        :data-test="props.dataTest"
        @update:model-value="(val: string) => field.handleChange(val)"
        @blur="field.handleBlur"
      >
        <template v-if="$slots.action" #action>
          <slot name="action" />
        </template>
      </SecretRefInput>
    </template>
  </component>
</template>

<script setup lang="ts">
import { inject } from "vue";

import { FORM_CONTEXT_KEY } from "@/lib/forms/Form/OForm.types";
import { useVisibleFieldError } from "@/lib/forms/Form/fieldError";
import { raw, type I18nText } from "@/types/i18n";
import SecretRefInput from "./SecretRefInput.vue";
import type { SecretSlotKind } from "./secretRefs";

const props = defineProps<{
  /** The OForm field path, e.g. `url` or `apiHeaders[0].value`. */
  name: string;
  kind: SecretSlotKind;
  destinationUrl?: string;
  skipTlsVerify?: boolean;
  headerNames?: readonly string[];
  label?: I18nText;
  ariaLabel?: I18nText;
  placeholder?: I18nText;
  helpText?: I18nText;
  masked?: boolean;
  required?: boolean;
  disabled?: boolean;
  suggestedName?: string;
  dataTest: string;
}>();

const form = inject(FORM_CONTEXT_KEY, null);
const shown = useVisibleFieldError(form);
</script>
