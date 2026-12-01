<!-- Copyright 2026 OpenObserve Inc. -->

<template>
  <div class="border-border-default rounded-default flex flex-col gap-2 border p-2">
    <div class="flex flex-wrap items-center gap-2 text-sm">
      <span class="text-text-secondary w-20 shrink-0">{{ kindLabel }}</span>
      <OSelect
        v-if="condition.kind === 'field'"
        :model-value="condition.key"
        :options="fieldOptions"
        :aria-label="t('settings.incidents.workflows.field')"
        :placeholder="t('settings.incidents.workflows.field')"
        :disabled="disabled"
        data-test="workflow-condition-field-select"
        class="min-w-36 flex-1"
        size="sm"
        @update:model-value="setField"
      />
      <span class="text-text-secondary shrink-0">{{
        t("settings.incidents.workflows.isAnyOf")
      }}</span>
      <OSelect
        :model-value="condition.values"
        :options="displayedOptions"
        :aria-label="t('settings.incidents.workflows.conditionValuesFor', { kind: kindLabel })"
        :placeholder="t('settings.incidents.workflows.values')"
        :disabled="disabled || (condition.kind === 'field' && !condition.key)"
        :creatable="freeText"
        :max-visible-chips="condition.values.length"
        multiple
        size="sm"
        class="min-w-32 flex-1"
        data-test="workflow-condition-values-select"
        @update:model-value="setValues"
        @create="addValue"
      >
        <template v-if="freeText" #empty>
          {{ t("settings.incidents.workflows.addValueHint") }}
        </template>
      </OSelect>
      <OButton
        variant="ghost"
        size="icon-sm"
        icon-left="close"
        :aria-label="t('settings.incidents.workflows.removeCondition')"
        :disabled="disabled"
        class="ms-auto"
        data-test="workflow-condition-remove-btn"
        @click="emit('remove')"
      />
    </div>
    <p v-if="field?.kind === 'multi_select'" class="text-text-secondary text-xs">
      {{ t("settings.incidents.workflows.multiSelectCondition") }}
    </p>
    <p v-if="error" class="text-badge-error-soft-text text-xs" role="alert">{{ error }}</p>
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import type { SelectModelValue, SelectOption } from "@/lib/forms/Select/OSelect.types";
import { workflowVerdicts, type WorkflowCondition } from "@/ts/interfaces/incidentWorkflows";
import { raw, useI18nTyped } from "@/types/i18n";
import { workflowOpenedBy, workflowSeverities, type WorkflowCatalogs } from "./workflowDisplay";

const props = defineProps<{ catalog: WorkflowCatalogs; disabled: boolean; error?: string }>();
const condition = defineModel<WorkflowCondition>({ required: true });
const emit = defineEmits<{ remove: [] }>();
const { t } = useI18nTyped();

const kindLabel = computed(() =>
  t(`settings.incidents.workflows.conditionKinds.${condition.value.kind}`),
);
const fieldKey = computed(() => (condition.value.kind === "field" ? condition.value.key : ""));
const field = computed(() => props.catalog.fields.find(({ key }) => key === fieldKey.value));
const fieldOptions = computed(() =>
  props.catalog.fields
    .filter(({ archived_at }) => archived_at == null)
    .map(({ key, label }) => ({ value: key, label: raw(label) })),
);
const freeText = computed(
  () => condition.value.kind === "service" || condition.value.kind === "field",
);
const options = computed<SelectOption[]>(() => {
  switch (condition.value.kind) {
    case "severity":
      return workflowSeverities.map((value) => ({ value, label: raw(value) }));
    case "type":
      return props.catalog.types
        .filter(({ archived_at }) => archived_at == null)
        .map(({ id, name }) => ({ value: id, label: raw(name) }));
    case "owner_team":
      return props.catalog.teams.map(({ id, name }) => ({ value: id, label: raw(name) }));
    case "opened_by":
      return workflowOpenedBy.map((value) => ({
        value,
        label: t(`settings.incidents.workflows.openedBy.${value}`),
      }));
    case "verdict":
      return workflowVerdicts.map((value) => ({
        value,
        label: t(`settings.incidents.workflows.verdicts.${value}`),
      }));
    case "field":
      if (field.value?.kind === "single_select") {
        return field.value.options
          .filter(({ archived }) => !archived)
          .map(({ label }) => ({ value: label, label: raw(label) }));
      }
      return [];
    default:
      return [];
  }
});
const displayedOptions = computed(() => [
  ...options.value,
  ...condition.value.values
    .filter((value) => !options.value.some((option) => option.value === value))
    .map((value) => ({ value, label: raw(value) })),
]);

function setField(key: SelectModelValue) {
  if (typeof key === "string") condition.value = { kind: "field", key, values: [] };
}

function setValues(value: SelectModelValue) {
  if (!Array.isArray(value)) return;
  const values = value.filter((item) => typeof item === "string");
  if (condition.value.kind === "opened_by") {
    condition.value = {
      kind: "opened_by",
      values: values.filter((item) => item === "person" || item === "alert"),
    };
  } else if (condition.value.kind === "verdict") {
    condition.value = {
      kind: "verdict",
      values: workflowVerdicts.filter((verdict) => values.includes(verdict)),
    };
  } else {
    condition.value = { ...condition.value, values };
  }
}

function addValue(value: string) {
  setValues([...condition.value.values, value]);
}
</script>
