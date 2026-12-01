<!-- Copyright 2026 OpenObserve Inc. -->

<template>
  <ODrawer
    v-model:open="open"
    :title="
      t(
        workflow
          ? 'settings.incidents.workflows.editWorkflow'
          : 'settings.incidents.workflows.newWorkflow',
      )
    "
    width="35rem"
    :form-id="formId"
    :primary-button-label="
      t(workflow?.enabled ? 'common.save' : 'settings.incidents.workflows.saveAndTurnOn')
    "
    :primary-button-disabled="busy"
    primary-button-data-test="workflow-save-btn"
    :secondary-button-label="t('common.cancel')"
    secondary-button-variant="outline"
    :secondary-button-disabled="busy"
    :neutral-button-label="workflow ? t('common.delete') : undefined"
    neutral-button-variant="ghost-destructive"
    :neutral-button-disabled="busy"
    :neutral-button-loading="remove.isPending.value"
    :close-guard="() => !busy"
    data-test="incident-workflow-drawer"
    @click:secondary="open = false"
    @click:neutral="deleteWorkflow"
  >
    <OForm :id="formId" :form="form" class="flex flex-col gap-5" novalidate>
      <OFormInput
        name="name"
        :label="t('settings.incidents.workflows.name')"
        :maxlength="128"
        :disabled="busy"
        data-test="workflow-name-input"
        required
      />

      <div class="border-border-subtle flex flex-col gap-2 border-t pt-4">
        <OFormSelect
          name="trigger"
          :label="t('settings.incidents.workflows.when')"
          :options="triggerOptions"
          :help-text="t(`settings.incidents.workflows.triggerHelp.${values.trigger}`)"
          :searchable="false"
          :disabled="busy"
          class="max-w-65"
          data-test="workflow-trigger-select"
        />
        <OFormSelect
          v-if="values.trigger === 'field_changed'"
          name="trigger_field_key"
          :label="t('settings.incidents.workflows.field')"
          :options="fieldOptions"
          :disabled="busy"
          class="max-w-65"
          data-test="workflow-trigger-field-select"
          required
        />
      </div>

      <section
        class="border-border-subtle flex flex-col gap-2 border-t pt-4"
        :aria-labelledby="conditionsId"
      >
        <h3 :id="conditionsId" class="text-text-heading text-sm font-semibold">
          {{ t("settings.incidents.workflows.ifAll") }}
        </h3>
        <WorkflowConditionRow
          v-for="(condition, index) in values.conditions"
          :key="index"
          :model-value="condition"
          :catalog="catalog"
          :disabled="busy"
          :error="rowError('conditions', index)"
          @update:model-value="form.setFieldValue(`conditions[${index}]`, $event)"
          @remove="form.removeFieldValue('conditions', index)"
        />
        <ODropdown class="self-start">
          <template #trigger>
            <OButton
              variant="ghost"
              size="sm"
              icon-left="add"
              :disabled="busy"
              data-test="workflow-add-condition-btn"
            >
              {{ t("settings.incidents.workflows.addCondition") }}
            </OButton>
          </template>
          <ODropdownItem
            v-for="kind in availableConditionKinds"
            :key="kind"
            @select="addCondition(kind)"
          >
            {{ t(`settings.incidents.workflows.conditionKinds.${kind}`) }}
          </ODropdownItem>
        </ODropdown>
      </section>

      <section
        class="border-border-subtle flex flex-col gap-3 border-t pt-4"
        :aria-labelledby="actionsId"
      >
        <h3 :id="actionsId" class="text-text-heading text-sm font-semibold">
          {{ t("settings.incidents.workflows.thenInOrder") }}
        </h3>
        <WorkflowActionRow
          v-for="(action, index) in values.actions"
          :key="index"
          :model-value="action"
          :catalog="catalog"
          :org="org"
          :position="index + 1"
          :editing="editingAction === index"
          :disabled="busy"
          :error="rowError('actions', index)"
          @update:model-value="form.setFieldValue(`actions[${index}]`, $event)"
          @edit="editingAction = editingAction === index ? null : index"
          @change-kind="form.setFieldValue(`actions[${index}]`, { ...initialActions[$event] })"
          @remove="removeAction(index)"
        />
        <p v-if="actionsError" class="text-badge-error-soft-text text-xs" role="alert">
          {{ actionsError }}
        </p>
        <ODropdown v-if="values.actions.length < actionLimit" class="self-start">
          <template #trigger>
            <OButton
              variant="ghost"
              size="sm"
              icon-left="add"
              :disabled="busy"
              data-test="workflow-add-action-btn"
            >
              {{ t("settings.incidents.workflows.addAction") }}
            </OButton>
          </template>
          <ODropdownItem v-for="kind in actionKinds" :key="kind" @select="addAction(kind)">
            {{ t(`settings.incidents.workflows.actionKinds.${kind}`) }}
          </ODropdownItem>
        </ODropdown>
      </section>

      <section
        v-if="previewInput && preview.data.value"
        class="border-border-default bg-surface-panel rounded-default flex flex-col gap-2 border p-3"
        data-test="workflow-preview"
        aria-live="polite"
      >
        <div class="text-text-heading flex items-center gap-2 text-sm font-semibold">
          <OIcon name="history" size="sm" class="text-text-secondary" aria-hidden="true" />
          {{
            t("settings.incidents.workflows.previewCount", {
              count: preview.data.value.matched.length,
              of: preview.data.value.of,
            })
          }}
        </div>
        <div
          v-for="item in preview.data.value.matched"
          :key="item.incident_id"
          class="flex items-center gap-2 text-sm"
        >
          <OTag type="incidentPriority" :value="item.severity" size="sm" class="shrink-0" />
          <OTruncatedText :text="item.title ?? ''" class="text-text-heading flex-1" />
          <span class="text-text-secondary max-w-1/2 text-right text-xs wrap-anywhere">
            {{ workflowIncidentRef(item.incident_id) }} · {{ workflowDate(item.at, locale) }}
          </span>
        </div>
        <p class="text-text-secondary text-xs">
          {{ t("settings.incidents.workflows.previewHelp") }}
        </p>
      </section>
    </OForm>
  </ODrawer>
</template>

<script setup lang="ts">
import { useMutation, useQuery } from "@tanstack/vue-query";
import { watchDebounced } from "@vueuse/core";
import { computed, ref, shallowRef, useId, watch } from "vue";
import { useConfirmDialog } from "@/composables/useConfirmDialog";
import OTag from "@/lib/core/Badge/OTag.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import OForm from "@/lib/forms/Form/OForm.vue";
import { useOForm } from "@/lib/forms/Form/useOForm";
import OFormInput from "@/lib/forms/Input/OFormInput.vue";
import OFormSelect from "@/lib/forms/Select/OFormSelect.vue";
import ODrawer from "@/lib/overlay/Drawer/ODrawer.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import {
  deleteIncidentWorkflowMutation,
  incidentWorkflowPreviewQuery,
  isWorkflowUnavailable,
  saveIncidentWorkflowMutation,
} from "@/services/incidentSettings";
import {
  workflowTriggers,
  type Workflow,
  type WorkflowAction,
  type WorkflowInput,
} from "@/ts/interfaces/incidentWorkflows";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { apiErrorMessage } from "@/utils/oncall";
import {
  incidentWorkflowSchema,
  workflowFormValues,
  workflowPayload,
  type IncidentWorkflowForm,
} from "./IncidentWorkflowDrawer.schema";
import WorkflowActionRow from "./WorkflowActionRow.vue";
import WorkflowConditionRow from "./WorkflowConditionRow.vue";
import {
  actionKinds,
  conditionKinds,
  workflowDate,
  workflowIncidentRef,
  type WorkflowCatalogs,
} from "./workflowDisplay";

const props = defineProps<{
  org: string;
  catalog: WorkflowCatalogs;
  actionLimit: number;
  workflow?: Workflow;
  template?: WorkflowInput;
}>();
const open = defineModel<boolean>("open", { required: true });
const { t, locale } = useI18nTyped();
const { confirm } = useConfirmDialog();
const formId = useId();
const conditionsId = useId();
const actionsId = useId();
const schema = incidentWorkflowSchema(t, props.actionLimit, () =>
  props.catalog.fields.filter(({ archived_at }) => archived_at == null),
);
const save = useMutation(() => saveIncidentWorkflowMutation(props.org));
const remove = useMutation(() => deleteIncidentWorkflowMutation(props.org));
const form = useOForm<IncidentWorkflowForm>({
  defaultValues: workflowFormValues(props.workflow ?? props.template, !!props.template),
  schema,
  onSubmit: saveWorkflow,
  onSubmitInvalid: revealInvalidAction,
});
const values = form.useStore((state) => state.values);
const submitted = form.useStore((state) => state.submissionAttempts > 0);
const submitting = form.useStore((state) => state.isSubmitting);
const confirming = ref(false);
const busy = computed(() => submitting.value || confirming.value || remove.isPending.value);
const editingAction = ref<number | null>(props.template ? 0 : null);
const triggerOptions = computed(() =>
  workflowTriggers.map((value) => ({
    value,
    label: t(`settings.incidents.workflows.triggers.${value}`),
  })),
);
const availableConditionKinds = computed(() =>
  conditionKinds.filter(
    (kind) => kind !== "verdict" || values.value.trigger === "autoresolve_verdict",
  ),
);
const fieldOptions = computed(() =>
  props.catalog.fields
    .filter(({ archived_at }) => archived_at == null)
    .map(({ key, label }) => ({ value: key, label: raw(label) })),
);

const parsed = computed(() => schema.safeParse(values.value));
const issues = computed(() => (submitted.value ? (parsed.value.error?.issues ?? []) : []));
const actionsError = computed(
  () => issues.value.find(({ path }) => path[0] === "actions" && path.length === 1)?.message,
);
const draft = computed(() => (parsed.value.success ? workflowPayload(parsed.value.data) : null));
const debounced = shallowRef<WorkflowInput | null>(null);
watchDebounced(draft, (value) => (debounced.value = value), { debounce: 350, immediate: true });
const previewInput = computed(() =>
  open.value && draft.value === debounced.value ? debounced.value : null,
);
const preview = useQuery(() => incidentWorkflowPreviewQuery(props.org, previewInput.value));

const initialActions: Record<WorkflowAction["kind"], WorkflowAction> = {
  notify: { kind: "notify", destination: "", template: "" },
  page_team: { kind: "page_team", team_id: "" },
  set_field: { kind: "set_field", key: "", value: "" },
  set_type: { kind: "set_type", type_id: "" },
  create_chat_channel: { kind: "create_chat_channel" },
  publish_status_page: { kind: "publish_status_page" },
  add_responder: { kind: "add_responder", user_email: "" },
};

watch(
  () => values.value.trigger,
  (trigger) => {
    const conditions = values.value.conditions;
    if (trigger !== "autoresolve_verdict") {
      const kept = conditions.filter(({ kind }) => kind !== "verdict");
      if (kept.length !== conditions.length) form.setFieldValue("conditions", kept);
    } else if (!conditions.some(({ kind }) => kind === "verdict")) {
      form.setFieldValue("conditions", [{ kind: "verdict", values: [] }, ...conditions]);
    }
  },
);

function rowError(section: "actions" | "conditions", index: number) {
  return issues.value.find(({ path }) => path[0] === section && path[1] === index)?.message;
}

function revealInvalidAction() {
  const index = parsed.value.error?.issues.find(
    ({ path }) => path[0] === "actions" && typeof path[1] === "number",
  )?.path[1];
  if (typeof index === "number") editingAction.value = index;
}

function addCondition(kind: (typeof conditionKinds)[number]) {
  form.pushFieldValue(
    "conditions",
    kind === "field" ? { kind, key: "", values: [] } : { kind, values: [] },
  );
}

function addAction(kind: WorkflowAction["kind"]) {
  if (values.value.actions.length >= props.actionLimit) return;
  editingAction.value = values.value.actions.length;
  form.pushFieldValue("actions", { ...initialActions[kind] });
}

function removeAction(index: number) {
  if (editingAction.value === index) editingAction.value = null;
  else if (editingAction.value !== null && index < editingAction.value) editingAction.value--;
  form.removeFieldValue("actions", index);
}

function showError(error: unknown, fallback: I18nText) {
  const message = apiErrorMessage(error);
  toast({
    variant: "error",
    message: isWorkflowUnavailable(error)
      ? t("settings.incidents.workflows.unavailable")
      : message
        ? raw(message)
        : fallback,
  });
}

async function saveWorkflow(value: IncidentWorkflowForm) {
  if (!open.value || confirming.value || remove.isPending.value) return;
  const result = schema.safeParse(value);
  if (!result.success) return;
  try {
    await save.mutateAsync({ id: props.workflow?.id, workflow: workflowPayload(result.data) });
    open.value = false;
  } catch (error) {
    showError(error, t("settings.incidents.workflows.saveError"));
  }
}

async function deleteWorkflow() {
  const workflow = props.workflow;
  if (!workflow || busy.value) return;
  confirming.value = true;
  try {
    const confirmed = await confirm({
      title: t("settings.incidents.workflows.deleteWorkflow"),
      message: t("settings.incidents.workflows.confirmDelete", { name: workflow.name }),
      confirmLabel: t("common.delete"),
      confirmVariant: "destructive",
    });
    if (!confirmed || !open.value) return;
    await remove.mutateAsync(workflow.id);
    open.value = false;
  } catch (error) {
    showError(error, t("settings.incidents.workflows.deleteError"));
  } finally {
    confirming.value = false;
  }
}
</script>
