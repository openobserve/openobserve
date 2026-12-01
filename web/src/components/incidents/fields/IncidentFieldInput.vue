<template>
  <OFormSelect
    v-if="field.kind === 'single_select' || field.kind === 'multi_select'"
    :name="name"
    :options="options"
    :label="label"
    :help-text="hint"
    :multiple="field.kind === 'multi_select'"
    :disabled="disabled"
    :clearable="!required"
    :data-test="`incident-field-${field.key}`"
    size="sm"
  />
  <OFormInput
    v-else
    :name="name"
    :label="label"
    :help-text="hint"
    :type="field.kind === 'number' ? 'number' : field.kind === 'link' ? 'url' : 'text'"
    :model-modifiers="{ number: field.kind === 'number' }"
    :input-attrs="{ maxlength: field.kind === 'text' ? 500 : undefined }"
    :step="field.kind === 'number' ? 'any' : undefined"
    :disabled="disabled"
    :data-test="`incident-field-${field.key}`"
    size="sm"
  />
</template>

<script setup lang="ts">
import { computed } from "vue";
import OFormInput from "@/lib/forms/Input/OFormInput.vue";
import OFormSelect from "@/lib/forms/Select/OFormSelect.vue";
import type { FieldDef, FieldValueInput } from "@/ts/interfaces/incidentFieldsSurface";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";

const props = defineProps<{
  name: string;
  field: FieldDef;
  required?: boolean;
  disabled?: boolean;
  hint?: I18nText;
  initialValue?: FieldValueInput["value"];
}>();

const { t } = useI18nTyped();
const label = computed(() =>
  props.required
    ? t("alerts.incidents.fields.requiredLabel", { label: props.field.label })
    : raw(props.field.label),
);
const options = computed(() => {
  const { initialValue } = props;
  const selected = Array.isArray(initialValue) ? initialValue : [initialValue];
  return props.field.options
    .filter((option) => !option.archived || selected.includes(option.id))
    .map((option) => ({ value: option.id, label: raw(option.label), disabled: option.archived }));
});
</script>
