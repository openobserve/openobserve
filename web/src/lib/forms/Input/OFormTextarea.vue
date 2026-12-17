<script setup lang="ts">
// Copyright 2026 OpenObserve Inc.

import { inject } from "vue";
import OTextarea from "./OTextarea.vue";
import { FORM_CONTEXT_KEY } from "../Form/OForm.types";
import { useVisibleFieldError } from "../Form/fieldError";
import { raw } from "@/types/i18n";
import type { FormTextareaProps } from "./OFormTextarea.types";

defineOptions({ inheritAttrs: false });

const props = defineProps<FormTextareaProps>();

const form = inject(FORM_CONTEXT_KEY, null);
const shown = useVisibleFieldError(form);

if (import.meta.env.DEV && !form) {
  console.warn("[OFormTextarea] must be rendered inside <OForm>. No form context found.");
}
</script>

<template>
  <component v-if="form" :is="form.Field" :name="props.name">
    <template #default="{ field }">
      <OTextarea
        v-bind="$attrs"
        :label="props.label"
        :placeholder="props.placeholder"
        :disabled="props.disabled"
        :required="props.required"
        :readonly="props.readonly"
        :help-text="props.helpText"
        :rows="props.rows"
        :autogrow="props.autogrow"
        :maxlength="props.maxlength"
        :autocomplete="props.autocomplete"
        :name="props.name"
        :id="props.id"
        :size="props.size"
        :width="props.width"
        :model-value="field.state.value"
        :error="shown(field).invalid"
        :error-message="shown(field).message !== undefined ? raw(shown(field).message) : undefined"
        @update:model-value="field.handleChange"
        @blur="field.handleBlur"
      >
        <template v-if="$slots.tooltip" #tooltip>
          <slot name="tooltip" />
        </template>
      </OTextarea>
    </template>
  </component>
</template>
