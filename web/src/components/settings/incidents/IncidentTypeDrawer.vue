<!-- Copyright 2026 OpenObserve Inc. -->

<template>
  <ODrawer
    v-model:open="open"
    :title="title"
    :form-id="formId"
    :primary-button-label="editable ? t('common.save') : undefined"
    :secondary-button-label="t(editable ? 'common.cancel' : 'common.close')"
    secondary-button-variant="outline"
    :neutral-button-label="canArchive ? t('settings.incidents.fields.archiveType') : undefined"
    neutral-button-variant="ghost-destructive"
    :neutral-button-loading="archiving.isPending.value"
    :close-guard="() => !busy"
    @click:secondary="open = false"
    @click:neutral="archive"
  >
    <OForm :id="formId" :form="form" class="flex flex-col gap-5">
      <OFormInput
        name="name"
        :label="t('settings.incidents.fields.name')"
        :disabled="locked || type?.is_default"
        :maxlength="64"
      />
      <OFormTextarea
        name="description"
        :label="t('settings.incidents.fields.description')"
        :disabled="locked"
        :rows="3"
      />
      <OFormSelect
        name="required_at_declare_ids"
        :label="t('settings.incidents.fields.requiredAtDeclare')"
        :options="declareOptions"
        :disabled="locked"
        multiple
        searchable
      />
      <OFormSelect
        name="required_at_resolve_ids"
        :label="t('settings.incidents.fields.requiredAtResolve')"
        :options="resolveOptions"
        :disabled="locked"
        multiple
        searchable
      />
      <OFormInput
        name="review_template_key"
        :label="t('settings.incidents.fields.reviewTemplate')"
        :placeholder="t('settings.incidents.fields.standard')"
        :disabled="locked"
        :maxlength="32"
      />
    </OForm>
  </ODrawer>
</template>

<script setup lang="ts">
import { computed, useId } from "vue";
import { useMutation } from "@tanstack/vue-query";
import { useConfirmDialog } from "@/composables/useConfirmDialog";
import { toast } from "@/lib/feedback/Toast/useToast";
import OForm from "@/lib/forms/Form/OForm.vue";
import { useOForm } from "@/lib/forms/Form/useOForm";
import OFormInput from "@/lib/forms/Input/OFormInput.vue";
import OFormTextarea from "@/lib/forms/Input/OFormTextarea.vue";
import OFormSelect from "@/lib/forms/Select/OFormSelect.vue";
import ODrawer from "@/lib/overlay/Drawer/ODrawer.vue";
import {
  archiveIncidentTypeMutation,
  createIncidentTypeMutation,
  updateIncidentTypeMutation,
} from "@/services/incidentSettings";
import type { FieldDef, IncidentType, IncidentTypeInput } from "@/ts/interfaces/incidentFields";
import { raw, useI18nTyped } from "@/types/i18n";
import { apiErrorMessage } from "@/utils/oncall";
import { incidentTypeSchema, type IncidentTypeForm } from "./IncidentTypeDrawer.schema";

const props = defineProps<{
  org: string;
  readOnly: boolean;
  type?: IncidentType;
  fields: FieldDef[];
}>();
const open = defineModel<boolean>("open", { required: true });
const { t } = useI18nTyped();
const { confirm } = useConfirmDialog();
const formId = useId();
const create = useMutation(() => createIncidentTypeMutation(props.org));
const update = useMutation(() => updateIncidentTypeMutation(props.org));
const archiving = useMutation(() => archiveIncidentTypeMutation(props.org));
const editable = computed(() => !props.readOnly && props.type?.archived_at == null);
const canArchive = computed(() => editable.value && props.type && !props.type.is_default);
const title = computed(() => {
  if (!props.type) return t("settings.incidents.fields.newType");
  return t(
    editable.value ? "settings.incidents.fields.editType" : "settings.incidents.fields.viewType",
  );
});
const form = useOForm<IncidentTypeForm>({
  defaultValues: {
    name: props.type?.name ?? "",
    description: props.type?.description ?? "",
    required_at_declare_ids: [...(props.type?.required_at_declare_ids ?? [])],
    required_at_resolve_ids: [...(props.type?.required_at_resolve_ids ?? [])],
    review_template_key: props.type?.review_template_key ?? "",
  },
  schema: incidentTypeSchema(t),
  onSubmit: save,
});
const submitting = form.useStore((state) => state.isSubmitting);
const busy = computed(() => submitting.value || archiving.isPending.value);
const locked = computed(() => !editable.value || busy.value);

const declareOptions = computed(() => fieldOptions(props.type?.required_at_declare_ids));
const resolveOptions = computed(() => fieldOptions(props.type?.required_at_resolve_ids));

function fieldOptions(selected: string[] = []) {
  return props.fields
    .filter((field) => field.archived_at == null || selected.includes(field.id))
    .map(({ id, label, archived_at }) => ({
      value: id,
      label:
        archived_at == null
          ? raw(label)
          : t("settings.incidents.fields.archivedFieldLabel", { label }),
    }));
}

async function save(value: IncidentTypeForm) {
  if (!editable.value) return;
  const payload: IncidentTypeInput = {
    required_at_declare_ids: value.required_at_declare_ids,
    required_at_resolve_ids: value.required_at_resolve_ids,
    name: value.name.trim(),
    description: value.description.trim() || undefined,
    review_template_key: value.review_template_key.trim() || undefined,
  };
  try {
    if (props.type) await update.mutateAsync({ id: props.type.id, type: payload });
    else await create.mutateAsync(payload);
    open.value = false;
  } catch (failure) {
    const message = apiErrorMessage(failure);
    toast({
      variant: "error",
      message: message ? raw(message) : t("settings.incidents.fields.saveTypeError"),
    });
  }
}

async function archive() {
  const type = props.type;
  if (!type || !canArchive.value || locked.value) return;
  const confirmed = await confirm({
    title: t("settings.incidents.fields.archiveType"),
    message: t("settings.incidents.fields.confirmType", { label: type.name }),
    confirmLabel: t("settings.incidents.fields.archive"),
    confirmVariant: "destructive",
  });
  if (!confirmed || !open.value || !canArchive.value || locked.value) return;
  try {
    await archiving.mutateAsync(type.id);
    open.value = false;
  } catch (failure) {
    const message = apiErrorMessage(failure);
    toast({
      variant: "error",
      message: message ? raw(message) : t("settings.incidents.fields.archiveTypeError"),
    });
  }
}
</script>
