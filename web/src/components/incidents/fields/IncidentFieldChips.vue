<template>
  <div v-if="hasFields" class="contents">
    <ODropdown v-if="editable && typeOptions.length && typeName" align="start">
      <template #trigger>
        <OButton
          variant="outline"
          size="chip"
          icon-left="label"
          data-test="incident-type-chip"
          :aria-label="t('alerts.incidents.fields.changeType', { type: typeName })"
          :loading="typeMutation.isPending.value"
          >{{ typeName }}</OButton
        >
      </template>
      <ODropdownItem
        v-for="type in typeOptions"
        :key="type.id"
        :icon-left="type.id === currentType?.id ? 'check' : undefined"
        :data-test="`incident-type-option-${type.id}`"
        @select="changeType(type)"
        >{{ type.name }}</ODropdownItem
      >
    </ODropdown>
    <OTag
      v-else-if="typeName"
      variant="default-soft"
      size="sm"
      icon="label"
      :label="raw(typeName)"
      data-test="incident-type-chip"
    />
    <template v-for="field in fieldChips" :key="field.key">
      <IncidentFieldEditor
        v-if="field.editableDef"
        :incident="incident"
        :field="field.editableDef"
        :value="field.value"
      >
        <OButton variant="outline" size="chip" :data-test="`incident-field-chip-${field.key}`">
          <span class="text-text-secondary">{{ field.label }}</span>
          <OTruncatedText class="max-w-36">{{ field.display }}</OTruncatedText>
        </OButton>
      </IncidentFieldEditor>
      <OTag
        v-else
        variant="default-soft"
        size="sm"
        :class="{ 'text-text-secondary': field.archived }"
        :data-test="`incident-field-chip-${field.key}`"
      >
        <span class="text-text-secondary">{{ field.label }}</span>
        <OTruncatedText class="max-w-36">{{ field.display }}</OTruncatedText>
      </OTag>
    </template>
    <IncidentFieldEditor
      v-if="editable && available.length"
      :incident="incident"
      :available="available"
    >
      <OButton variant="ghost" size="chip" icon-left="add" data-test="incident-add-field">
        {{ t("alerts.incidents.fields.field") }}
      </OButton>
    </IncidentFieldEditor>
  </div>
</template>

<script setup lang="ts">
import { useMutation, useQuery } from "@tanstack/vue-query";
import { computed } from "vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import { incidentRequestError, type Incident } from "@/services/incidents";
import {
  incidentFieldsQuery,
  incidentTypesQuery,
  updateIncidentMutation,
} from "@/services/incidents.queries";
import type { IncidentFieldView, IncidentType } from "@/ts/interfaces/incidentFieldsSurface";
import { raw, useI18nTyped } from "@/types/i18n";
import {
  activeIncidentFields,
  findIncidentType,
  incidentFieldValue,
  isFieldValueSet,
} from "@/utils/incidents/incidentCustomFields";
import IncidentFieldEditor from "./IncidentFieldEditor.vue";

const props = defineProps<{ incident: Incident; brief?: IncidentFieldView; readonly?: boolean }>();
const { t, n } = useI18nTyped();
const selectedType = computed(() => props.incident.incident_type ?? props.brief?.incident_type);
const values = computed(() => props.incident.fields ?? props.brief?.fields);
const hasFields = computed(
  () =>
    values.value !== undefined ||
    !!selectedType.value ||
    props.incident.incident_type_id !== undefined,
);
const fields = useQuery(() => ({
  ...incidentFieldsQuery(props.incident.org_id),
  enabled: hasFields.value,
}));
const types = useQuery(() => ({
  ...incidentTypesQuery(props.incident.org_id),
  enabled: hasFields.value,
}));
const typeMutation = useMutation(() => updateIncidentMutation(props.incident.org_id));
const editable = computed(() => !props.readonly);
const typeOptions = computed(() =>
  (types.isSuccess.value ? (types.data.value ?? []) : []).filter(
    (type) => type.archived_at == null,
  ),
);
const currentType = computed(() =>
  findIncidentType(types.data.value ?? [], {
    incident_type: selectedType.value,
    incident_type_id: props.incident.incident_type_id,
  }),
);
const typeName = computed(() => {
  if (selectedType.value) return selectedType.value.name;
  if (currentType.value) return currentType.value.name;
  if (props.incident.incident_type_id == null && hasFields.value) {
    return t("alerts.incidents.fields.defaultType");
  }
  return undefined;
});
const definitions = computed(() => new Map((fields.data.value ?? []).map((def) => [def.key, def])));
const fieldChips = computed(() =>
  (values.value ?? []).flatMap((field) => {
    const value = incidentFieldValue(field);
    if (!isFieldValueSet(value)) return [];
    const definition = definitions.value.get(field.key);
    const optionNames = field.option_ids?.map(
      (id) => definition?.options.find((option) => option.id === id)?.label ?? id,
    );
    const display = optionNames?.length
      ? optionNames.join(", ")
      : typeof value === "number"
        ? n(value)
        : String(value);
    return [
      {
        ...field,
        value,
        display,
        editableDef:
          editable.value &&
          fields.isSuccess.value &&
          !field.archived &&
          definition?.archived_at == null
            ? definition
            : undefined,
      },
    ];
  }),
);
const available = computed(() =>
  fields.isSuccess.value
    ? activeIncidentFields(fields.data.value ?? []).filter(
        (field) => !fieldChips.value.some(({ key }) => field.key === key),
      )
    : [],
);

async function changeType(type: IncidentType) {
  if (type.id === currentType.value?.id || typeMutation.isPending.value) return;
  try {
    await typeMutation.mutateAsync({
      id: props.incident.id,
      updates: { type_id: type.is_default ? null : type.id },
    });
  } catch (error) {
    toast({
      variant: "error",
      message: raw(incidentRequestError(error) ?? t("alerts.incidents.fields.saveFailed")),
    });
  }
}
</script>
