<template>
  <OPopover v-model:open="open" align="start" content-class="w-64 max-w-[calc(100vw-2rem)]">
    <template #trigger>
      <slot />
    </template>
    <div class="flex flex-col gap-2 p-3">
      <OSelect
        v-if="!field"
        :model-value="selectedId"
        :label="t('alerts.incidents.fields.field')"
        :options="fieldOptions"
        :disabled="saving"
        data-test="incident-field-picker"
        size="sm"
        @update:model-value="selectedId = typeof $event === 'string' ? $event : undefined"
      />
      <OForm v-if="selectedField" :key="selectedField.id" :form="form" class="flex flex-col gap-2">
        <IncidentFieldInput
          name="value"
          :field="selectedField"
          :initial-value="value"
          :disabled="saving"
        />
        <p v-if="error" role="alert" class="text-badge-error-soft-text text-xs">{{ error }}</p>
        <div class="flex justify-end gap-2">
          <OButton
            variant="outline"
            size="sm"
            data-test="incident-field-cancel"
            :disabled="saving"
            @click="open = false"
            >{{ t("common.cancel") }}</OButton
          >
          <OButton type="submit" size="sm" data-test="incident-field-save" :loading="saving">{{
            t("common.save")
          }}</OButton>
        </div>
      </OForm>
    </div>
  </OPopover>
</template>

<script setup lang="ts">
import { useMutation } from "@tanstack/vue-query";
import { computed, ref, watch } from "vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OForm from "@/lib/forms/Form/OForm.vue";
import { setServerFieldErrors, useOForm } from "@/lib/forms/Form/useOForm";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import OPopover from "@/lib/overlay/Popover/OPopover.vue";
import { incidentRequestError, type Incident } from "@/services/incidents";
import { updateIncidentMutation } from "@/services/incidents.queries";
import type { FieldDef, FieldValueInput } from "@/ts/interfaces/incidentFieldsSurface";
import { raw, useI18nTyped } from "@/types/i18n";
import { incidentFieldError } from "@/utils/incidents/incidentCustomFields";
import IncidentFieldInput from "./IncidentFieldInput.vue";
import { fieldInputValue, incidentFieldEditSchema } from "./IncidentFieldInput.schema";

const props = defineProps<{
  incident: Incident;
  field?: FieldDef;
  value?: FieldValueInput["value"];
  available?: FieldDef[];
}>();
const { t } = useI18nTyped();
const open = ref(false);
const selectedId = ref<string>();
const error = ref("");
const selectedField = computed(
  () => props.field ?? props.available?.find((item) => item.id === selectedId.value),
);
const fieldOptions = computed(
  () => props.available?.map((item) => ({ value: item.id, label: raw(item.label) })) ?? [],
);
const mutation = useMutation(() => updateIncidentMutation(props.incident.org_id));
const saving = mutation.isPending;
type FieldEdit = { value: FieldValueInput["value"] | undefined };
const form = useOForm<FieldEdit>({
  schema: incidentFieldEditSchema(t, () => selectedField.value),
  defaultValues: { value: null },
  onSubmit: save,
});
const draft = form.useStore((state) => state.values.value);
watch(open, (opened) => {
  if (!opened) selectedId.value = undefined;
  error.value = "";
  form.reset({ value: props.value ?? null });
});
watch(selectedId, () => {
  error.value = "";
  form.reset({ value: null });
});
watch(draft, () => setServerFieldErrors(form, {}));

async function save({ value }: FieldEdit) {
  const field = selectedField.value;
  if (!field) return;
  error.value = "";
  try {
    await mutation.mutateAsync({
      id: props.incident.id,
      updates: { fields: [{ field_key: field.key, value: fieldInputValue(field, value) }] },
    });
    open.value = false;
  } catch (failure) {
    const fieldError = incidentFieldError(failure);
    if (fieldError?.key === field.key) {
      setServerFieldErrors(form, { value: raw(fieldError.message) });
      return;
    }
    error.value = incidentRequestError(failure) ?? t("alerts.incidents.fields.saveFailed");
  }
}
</script>
