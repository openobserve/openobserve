<!-- Copyright 2026 OpenObserve Inc. -->

<template>
  <ODrawer
    v-model:open="open"
    :title="title"
    :form-id="formId"
    :primary-button-label="editable ? t('common.save') : undefined"
    :secondary-button-label="t(editable ? 'common.cancel' : 'common.close')"
    secondary-button-variant="outline"
    :neutral-button-label="
      editable && field ? t('settings.incidents.fields.archiveField') : undefined
    "
    neutral-button-variant="ghost-destructive"
    :neutral-button-loading="archiving.isPending.value"
    :close-guard="() => !busy"
    @click:secondary="open = false"
    @click:neutral="archive"
  >
    <OForm :id="formId" :form="form" class="flex flex-col gap-5">
      <OFormInput
        name="label"
        :label="t('settings.incidents.fields.label')"
        :disabled="locked"
        :maxlength="128"
        @update:model-value="deriveKey"
      />
      <OFormInput
        name="key"
        :label="t('settings.incidents.fields.key')"
        :disabled="locked || !!field"
        :help-text="field ? t('settings.incidents.fields.fixed') : undefined"
        :maxlength="64"
        :input-attrs="{ class: 'font-mono' }"
        @update:model-value="markKeyEdited"
      />
      <OFormToggleGroup
        name="kind"
        :label="t('settings.incidents.fields.kind')"
        :aria-label="t('settings.incidents.fields.kind')"
        label-position="top"
        :disabled="locked || !!field"
      >
        <OToggleGroupItem v-for="kind in fieldKinds" :key="kind" :value="kind" size="xs">
          {{ t(`settings.incidents.fields.kinds.${kind}`) }}
        </OToggleGroupItem>
      </OFormToggleGroup>
      <div v-if="selectKind" class="flex flex-col gap-2">
        <span class="text-text-heading text-sm font-medium">{{
          t("settings.incidents.fields.options")
        }}</span>
        <template v-for="(option, index) in options" :key="index">
          <div
            v-if="!option.archived || originalOptions.has(option.id)"
            class="flex items-start gap-2"
          >
            <OIcon
              name="drag-indicator"
              size="sm"
              class="text-text-secondary mt-2 shrink-0"
              aria-hidden="true"
            />
            <OFormInput
              :name="`options[${index}].label`"
              :input-attrs="{ 'aria-label': t('settings.incidents.fields.option') }"
              :disabled="locked || option.archived"
              :maxlength="128"
              class="min-w-0 flex-1"
            />
            <OTag
              v-if="option.archived"
              class="mt-2"
              size="sm"
              :label="t('settings.incidents.fields.archived')"
            />
            <OButton
              v-else-if="editable"
              variant="ghost"
              size="icon-sm"
              icon-left="delete-outline"
              :aria-label="t('settings.incidents.fields.archiveOption')"
              :disabled="busy"
              @click="archiveOption(index)"
            />
          </div>
        </template>
        <OButton
          v-if="editable"
          variant="ghost"
          size="sm"
          icon-left="add"
          class="self-start"
          :disabled="busy"
          @click="addOption"
        >
          {{ t("settings.incidents.fields.addOption") }}
        </OButton>
      </div>
      <div class="flex flex-col gap-1">
        <OFormToggleGroup
          name="required_at"
          :label="t('settings.incidents.fields.required')"
          :aria-label="t('settings.incidents.fields.required')"
          :aria-describedby="requiredHelpId"
          label-position="top"
          :disabled="locked"
        >
          <OToggleGroupItem v-for="stage in requiredStages" :key="stage" :value="stage" size="sm">
            {{ t(`settings.incidents.fields.stages.${stage}`) }}
          </OToggleGroupItem>
        </OFormToggleGroup>
        <p :id="requiredHelpId" class="text-text-secondary text-xs">
          {{ t("settings.incidents.fields.requiredHelp") }}
        </p>
      </div>
      <div class="flex flex-col gap-1">
        <OFormSwitch
          name="export_to_stream"
          :label="t('settings.incidents.fields.streamExport')"
          :aria-describedby="streamHelpId"
          :disabled="locked"
        />
        <p :id="streamHelpId" class="text-text-secondary text-xs">
          {{
            t("settings.incidents.fields.streamHelp", {
              key: key || t("settings.incidents.fields.keyPlaceholder"),
            })
          }}
        </p>
      </div>
    </OForm>
  </ODrawer>
</template>

<script setup lang="ts">
import { computed, useId } from "vue";
import { useMutation } from "@tanstack/vue-query";
import { useConfirmDialog } from "@/composables/useConfirmDialog";
import OTag from "@/lib/core/Badge/OTag.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OFormToggleGroup from "@/lib/core/ToggleGroup/OFormToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import OForm from "@/lib/forms/Form/OForm.vue";
import { useOForm } from "@/lib/forms/Form/useOForm";
import OFormInput from "@/lib/forms/Input/OFormInput.vue";
import OFormSwitch from "@/lib/forms/Switch/OFormSwitch.vue";
import ODrawer from "@/lib/overlay/Drawer/ODrawer.vue";
import {
  archiveIncidentFieldMutation,
  createIncidentFieldMutation,
  updateIncidentFieldMutation,
} from "@/services/incidentSettings";
import type { FieldDef, FieldDefInput } from "@/ts/interfaces/incidentFields";
import { raw, useI18nTyped } from "@/types/i18n";
import { apiErrorMessage } from "@/utils/oncall";
import { getUUID } from "@/utils/uuid";
import {
  fieldKey,
  fieldKinds,
  incidentFieldSchema,
  requiredStages,
  type IncidentFieldForm,
} from "./IncidentFieldDrawer.schema";

const props = defineProps<{
  org: string;
  readOnly: boolean;
  field?: FieldDef;
  draft?: IncidentFieldForm;
}>();
const open = defineModel<boolean>("open", { required: true });
const { t } = useI18nTyped();
const { confirm } = useConfirmDialog();
const formId = useId();
const requiredHelpId = useId();
const streamHelpId = useId();
const create = useMutation(() => createIncidentFieldMutation(props.org));
const update = useMutation(() => updateIncidentFieldMutation(props.org));
const archiving = useMutation(() => archiveIncidentFieldMutation(props.org));
const editable = computed(() => !props.readOnly && props.field?.archived_at == null);
const title = computed(() => {
  if (!props.field) return t("settings.incidents.fields.newField");
  return t(
    editable.value ? "settings.incidents.fields.editField" : "settings.incidents.fields.viewField",
  );
});
const originalOptions = new Map(props.field?.options.map((option) => [option.id, option]));
let keyEdited = false;
const form = useOForm<IncidentFieldForm>({
  defaultValues: props.field
    ? {
        label: props.field.label,
        key: props.field.key,
        kind: props.field.kind,
        options: props.field.options.map((option) => ({ ...option })),
        required_at: props.field.required_at,
        export_to_stream: props.field.export_to_stream,
      }
    : (props.draft ?? {
        label: "",
        key: "",
        kind: "single_select",
        options: [],
        required_at: "never",
        export_to_stream: false,
      }),
  schema: incidentFieldSchema(t),
  onSubmit: save,
});
const options = form.useStore((state) => state.values.options);
const kind = form.useStore((state) => state.values.kind);
const key = form.useStore((state) => state.values.key);
const submitting = form.useStore((state) => state.isSubmitting);
const busy = computed(() => submitting.value || archiving.isPending.value);
const locked = computed(() => !editable.value || busy.value);
const selectKind = computed(() => kind.value === "single_select" || kind.value === "multi_select");

function markKeyEdited() {
  keyEdited = true;
}

function deriveKey(value: string | number) {
  if (!props.field && !keyEdited) form.setFieldValue("key", fieldKey(String(value)));
}

function addOption() {
  form.pushFieldValue("options", { id: getUUID(), label: "", archived: false });
}

function archiveOption(index: number) {
  const option = options.value[index];
  const original = originalOptions.get(option.id);
  form.setFieldValue(`options[${index}]`, { ...(original ?? option), archived: true });
}

async function save(value: IncidentFieldForm) {
  if (!editable.value) return;
  const isSelect = value.kind === "single_select" || value.kind === "multi_select";
  const payload: FieldDefInput = {
    kind: value.kind,
    required_at: value.required_at,
    export_to_stream: value.export_to_stream,
    key: props.field ? undefined : value.key,
    label: value.label.trim(),
    position: props.field?.position ?? 0,
    options: isSelect
      ? value.options
          .filter(({ id, archived }) => !archived || originalOptions.has(id))
          .map((option) => ({ ...option, label: option.label.trim() }))
      : [],
  };
  try {
    if (props.field) await update.mutateAsync({ id: props.field.id, field: payload });
    else await create.mutateAsync(payload);
    open.value = false;
  } catch (failure) {
    const message = apiErrorMessage(failure);
    toast({
      variant: "error",
      message: message ? raw(message) : t("settings.incidents.fields.saveFieldError"),
    });
  }
}

async function archive() {
  const field = props.field;
  if (!field || locked.value) return;
  const confirmed = await confirm({
    title: t("settings.incidents.fields.archiveField"),
    message: t("settings.incidents.fields.confirmField", { label: field.label }),
    confirmLabel: t("settings.incidents.fields.archive"),
    confirmVariant: "destructive",
  });
  if (!confirmed || !open.value || locked.value) return;
  try {
    await archiving.mutateAsync(field.id);
    open.value = false;
  } catch (failure) {
    const message = apiErrorMessage(failure);
    toast({
      variant: "error",
      message: message ? raw(message) : t("settings.incidents.fields.archiveFieldError"),
    });
  }
}
</script>
