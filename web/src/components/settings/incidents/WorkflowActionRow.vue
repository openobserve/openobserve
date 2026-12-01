<!-- Copyright 2026 OpenObserve Inc. -->

<template>
  <div class="flex items-start gap-2">
    <OBadge size="sm" variant="default-soft" shape="rounded">{{ position }}</OBadge>
    <div class="min-w-0 flex-1">
      <p class="text-text-heading text-sm font-semibold">{{ title }}</p>
      <OTruncatedText
        v-if="detail"
        as="p"
        class="text-text-secondary text-xs"
        :text="detail"
        :lines="2"
      />
    </div>
    <OButton
      variant="ghost"
      size="icon-sm"
      :icon-left="editing ? 'expand-less' : 'edit'"
      :aria-label="
        t(
          editing
            ? 'settings.incidents.workflows.collapseAction'
            : 'settings.incidents.workflows.editAction',
        )
      "
      :aria-expanded="editing"
      :disabled="disabled"
      data-test="workflow-action-edit-btn"
      @click="emit('edit')"
    />
    <OButton
      variant="ghost"
      size="icon-sm"
      icon-left="close"
      :aria-label="t('settings.incidents.workflows.removeAction')"
      :disabled="disabled"
      data-test="workflow-action-remove-btn"
      @click="emit('remove')"
    />
  </div>
  <div v-if="editing" class="border-border-default rounded-default flex flex-col gap-3 border p-3">
    <OSelect
      :model-value="action.kind"
      :options="kindOptions"
      :label="t('settings.incidents.workflows.action')"
      :disabled="disabled"
      :searchable="false"
      data-test="workflow-action-kind-select"
      @update:model-value="changeKind"
    />
    <template v-if="action.kind === 'notify'">
      <OSelect
        :model-value="action.destination"
        :options="destinationOptions"
        :label="t('settings.incidents.workflows.destination')"
        :disabled="disabled"
        :loading="destinationQuery.isPending.value"
        data-test="workflow-action-destination-select"
        searchable
        required
        @update:model-value="setDestination"
      />
      <p
        v-if="destinationQuery.isError.value"
        class="text-badge-error-soft-text text-xs"
        role="alert"
      >
        {{ t("settings.incidents.workflows.destinationsError") }}
      </p>
      <OTextarea
        :model-value="action.template"
        :label="t('settings.incidents.workflows.notificationTemplate')"
        :help-text="t('settings.incidents.workflows.templateHelp', placeholders)"
        :disabled="disabled"
        :maxlength="4000"
        data-test="workflow-action-notification-template"
        required
        @update:model-value="setTemplate"
      />
    </template>
    <OSelect
      v-else-if="action.kind === 'page_team'"
      :model-value="action.team_id"
      :options="teamOptions"
      :label="t('settings.incidents.ownership.team')"
      :disabled="disabled"
      data-test="workflow-action-team-select"
      searchable
      required
      @update:model-value="setTeam"
    />
    <template v-else-if="action.kind === 'set_field'">
      <OSelect
        :model-value="action.key"
        :options="fieldOptions"
        :label="t('settings.incidents.workflows.field')"
        :disabled="disabled"
        data-test="workflow-action-field-select"
        required
        @update:model-value="setField"
      />
      <OSelect
        v-if="field?.kind === 'single_select' || field?.kind === 'multi_select'"
        :key="field.key"
        :model-value="action.value"
        :options="fieldValueOptions"
        :multiple="field.kind === 'multi_select'"
        :label="t('settings.incidents.workflows.value')"
        :disabled="disabled"
        data-test="workflow-action-field-value-select"
        required
        @update:model-value="setFieldValue"
      />
      <OInput
        v-else-if="field"
        :key="field.key"
        :model-value="inputValue"
        :label="t('settings.incidents.workflows.value')"
        :type="field.kind === 'link' ? 'url' : field.kind"
        :model-modifiers="{ number: field.kind === 'number' }"
        :maxlength="field.kind === 'text' ? 500 : undefined"
        :step="field.kind === 'number' ? 'any' : undefined"
        :disabled="disabled"
        data-test="workflow-action-field-value-input"
        required
        @update:model-value="setFieldValue"
      />
    </template>
    <OSelect
      v-else-if="action.kind === 'set_type'"
      :model-value="action.type_id"
      :options="typeOptions"
      :label="t('settings.incidents.workflows.conditionKinds.type')"
      :disabled="disabled"
      data-test="workflow-action-type-select"
      required
      @update:model-value="setType"
    />
    <OInput
      v-else-if="action.kind === 'add_responder'"
      :model-value="action.user_email"
      :label="t('settings.incidents.workflows.userEmail')"
      :disabled="disabled"
      type="email"
      data-test="workflow-action-user-email-input"
      required
      @update:model-value="setEmail"
    />
  </div>
  <p v-if="error" class="text-badge-error-soft-text text-xs" role="alert">{{ error }}</p>
</template>

<script setup lang="ts">
import { useQuery } from "@tanstack/vue-query";
import { computed } from "vue";
import OBadge from "@/lib/core/Badge/OBadge.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OInput from "@/lib/forms/Input/OInput.vue";
import OTextarea from "@/lib/forms/Input/OTextarea.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import type { SelectModelValue } from "@/lib/forms/Select/OSelect.types";
import { destinationsQuery } from "@/services/alert_destination.queries";
import type { Destination } from "@/ts/interfaces/alert";
import type { WorkflowAction } from "@/ts/interfaces/incidentWorkflows";
import { raw, useI18nTyped } from "@/types/i18n";
import {
  actionKinds,
  workflowActionTarget,
  workflowFieldValue,
  type WorkflowCatalogs,
} from "./workflowDisplay";

const props = defineProps<{
  org: string;
  catalog: WorkflowCatalogs;
  position: number;
  editing: boolean;
  disabled: boolean;
  error?: string;
}>();
const action = defineModel<WorkflowAction>({ required: true });
const emit = defineEmits<{ edit: []; remove: []; "change-kind": [kind: WorkflowAction["kind"]] }>();
const { t } = useI18nTyped();
const placeholders = {
  title: "{title}",
  severity: "{severity}",
  link: "{link}",
  status_line: "{status_line}",
};
const kindOptions = computed(() =>
  actionKinds.map((value) => ({
    value,
    label: t(`settings.incidents.workflows.actionKinds.${value}`),
  })),
);

const destinationQuery = useQuery(() => ({
  ...destinationsQuery(props.org, "alert"),
  enabled: props.editing && action.value.kind === "notify",
}));
const destinationOptions = computed(() => {
  const destinations: Destination[] = destinationQuery.data.value ?? [];
  return destinations.map(({ name }) => ({ value: name, label: raw(name) }));
});
const teamOptions = computed(() =>
  props.catalog.teams.map(({ id, name }) => ({ value: id, label: raw(name) })),
);
const typeOptions = computed(() =>
  props.catalog.types
    .filter(({ archived_at }) => archived_at == null)
    .map(({ id, name }) => ({ value: id, label: raw(name) })),
);
const fieldOptions = computed(() =>
  props.catalog.fields
    .filter(({ archived_at }) => archived_at == null)
    .map(({ key, label }) => ({ value: key, label: raw(label) })),
);
const field = computed(() => {
  const value = action.value;
  return value.kind === "set_field"
    ? props.catalog.fields.find(({ key }) => key === value.key)
    : undefined;
});
const fieldValueOptions = computed(
  () =>
    field.value?.options
      .filter(({ archived }) => !archived)
      .map(({ id, label }) => ({ value: id, label: raw(label) })) ?? [],
);
const inputValue = computed(() => {
  const value = action.value.kind === "set_field" ? action.value.value : null;
  return typeof value === "string" || typeof value === "number" ? value : undefined;
});
const title = computed(() => {
  const label = t(`settings.incidents.workflows.actionKinds.${action.value.kind}`);
  if (action.value.kind === "set_type") return label;
  const target = workflowActionTarget(action.value, props.catalog);
  return target ? t("settings.incidents.workflows.actionWithTarget", { label, target }) : label;
});
const detail = computed(() => {
  switch (action.value.kind) {
    case "notify":
      return action.value.template;
    case "set_field":
      return workflowFieldValue(action.value, props.catalog.fields);
    case "set_type":
      return workflowActionTarget(action.value, props.catalog);
    default:
      return t(`settings.incidents.workflows.actionDetail.${action.value.kind}`);
  }
});

function changeKind(value: SelectModelValue) {
  const kind = actionKinds.find((kind) => kind === value);
  if (kind && kind !== action.value.kind) emit("change-kind", kind);
}

function setDestination(value: SelectModelValue) {
  if (action.value.kind === "notify" && typeof value === "string")
    action.value = { ...action.value, destination: value };
}

function setTemplate(template: string) {
  if (action.value.kind === "notify") action.value = { ...action.value, template };
}

function setTeam(value: SelectModelValue) {
  if (typeof value === "string") action.value = { kind: "page_team", team_id: value };
}

function setField(value: SelectModelValue) {
  if (typeof value === "string") action.value = { kind: "set_field", key: value, value: "" };
}

function setFieldValue(value: SelectModelValue) {
  if (action.value.kind !== "set_field") return;
  if (typeof value === "string" || typeof value === "number")
    action.value = { ...action.value, value };
  if (Array.isArray(value))
    action.value = { ...action.value, value: value.filter((item) => typeof item === "string") };
}

function setType(value: SelectModelValue) {
  if (typeof value === "string") action.value = { kind: "set_type", type_id: value };
}

function setEmail(value: string | number) {
  if (typeof value === "string") action.value = { kind: "add_responder", user_email: value };
}
</script>
