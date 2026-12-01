<!-- Copyright 2026 OpenObserve Inc. -->

<template>
  <div class="flex flex-col gap-3" data-test="incident-settings-workflows">
    <template v-if="!readOnly && !unavailable">
      <div class="flex flex-wrap items-center gap-2">
        <p class="text-text-secondary me-auto text-sm">
          {{ t("settings.incidents.workflows.intro") }}
        </p>
        <template v-if="catalogResponse">
          <span class="text-text-secondary text-xs">
            {{
              t("settings.incidents.fields.count", {
                used: workflows.length,
                limit: catalogResponse.limits.workflows,
              })
            }}
          </span>
          <OButton
            variant="primary"
            size="sm"
            :disabled="full"
            data-test="workflow-new-btn"
            @click="showEditor()"
          >
            {{ t("settings.incidents.workflows.newWorkflow") }}
          </OButton>
        </template>
      </div>
      <div v-if="catalogResponse?.templates.length" class="flex flex-wrap items-center gap-2">
        <span class="text-text-secondary text-xs">{{
          t("settings.incidents.workflows.startFrom")
        }}</span>
        <OButton
          v-for="template in catalogResponse.templates"
          :key="template.key"
          variant="outline"
          size="xs"
          :disabled="full"
          :data-test="`workflow-template-${template.key}-btn`"
          @click="showEditor(undefined, template.workflow)"
        >
          {{ template.name }}
        </OButton>
      </div>
    </template>

    <OTable
      :columns="columns"
      :data="workflows"
      :loading="query.isPending.value"
      :error="
        query.isError.value && !unavailable ? t('settings.incidents.workflows.loadError') : null
      "
      :empty-message="
        t(
          unavailable
            ? 'settings.incidents.workflows.unavailable'
            : 'settings.incidents.workflows.empty',
        )
      "
      :active-row-index="activeRowIndex"
      pagination="none"
      :show-global-filter="false"
      :fill-height="false"
      sorting="none"
      horizontal-scroll
      :scroll-label="t('settings.incidents.tabs.workflows')"
      @retry="query.refetch()"
    >
      <template #cell-enabled="{ row }">
        <OSwitch
          v-if="!readOnly"
          :model-value="toggling.get(row.id) ?? row.enabled"
          :aria-label="t('settings.incidents.workflows.toggleNamed', { name: row.name })"
          :disabled="toggling.has(row.id)"
          size="sm"
          off-tone="neutral"
          data-test="workflow-toggle"
          @update:model-value="toggleWorkflow(row, $event)"
        />
        <span v-else>{{
          t(row.enabled ? "settings.incidents.workflows.on" : "settings.incidents.workflows.off")
        }}</span>
      </template>
      <template #cell-conditions="{ row }">
        <span class="text-text-secondary">{{ conditionSummary(row) }}</span>
      </template>
      <template #cell-actions_summary="{ row }">
        {{ row.actions.map((action) => workflowActionSummary(t, action, catalog)).join(" · ") }}
      </template>
      <template #cell-name="{ row }">
        <span class="text-text-heading font-semibold">{{ row.name }}</span>
        <p
          v-if="row.failures_24h"
          class="text-badge-warning-soft-text mt-0.5 flex items-start gap-1 text-xs wrap-anywhere"
        >
          <OIcon name="warning" size="xs" class="shrink-0" aria-hidden="true" />
          {{
            t(
              row.last_error
                ? "settings.incidents.workflows.failuresWithError"
                : "settings.incidents.workflows.failures",
              {
                count: row.failures_24h,
                error: row.last_error,
              },
            )
          }}
        </p>
      </template>
      <template #cell-runs_30d="{ row }">
        <span class="text-text-secondary">{{
          t("settings.incidents.workflows.runsCount", row.runs_30d)
        }}</span>
      </template>
      <template #cell-last_run="{ row }">
        <div v-if="row.last_run" class="text-text-secondary">
          <RouterLink
            v-if="hasIncidentRoute"
            :to="workflowIncidentRoute(org, row.last_run.incident_id)"
            class="text-text-link-hover underline hover:no-underline"
          >
            {{ workflowIncidentRef(row.last_run.incident_id) }}
          </RouterLink>
          <span v-else>{{ workflowIncidentRef(row.last_run.incident_id) }}</span>
          · {{ workflowDate(row.last_run.at, locale) }}
        </div>
        <span v-else class="text-text-secondary">{{
          t("settings.incidents.fields.emptyValue")
        }}</span>
      </template>
      <template #cell-actions="{ row }">
        <div v-if="!readOnly" class="flex items-center gap-1">
          <OButton
            variant="ghost"
            size="icon-sm"
            icon-left="history"
            :aria-label="t('settings.incidents.workflows.runLogFor', { name: row.name })"
            data-test="workflow-run-log-btn"
            @click="showRunLog(row)"
          />
          <OButton
            variant="ghost"
            size="icon-sm"
            icon-left="edit"
            :aria-label="t('settings.incidents.workflows.editNamed', { name: row.name })"
            :disabled="toggling.has(row.id)"
            data-test="workflow-edit-btn"
            @click="showEditor(row)"
          />
        </div>
      </template>
    </OTable>

    <IncidentWorkflowDrawer
      v-if="editor && catalogResponse && !readOnly && !unavailable"
      v-model:open="editorOpen"
      :org="org"
      :catalog="catalog"
      :workflow="editor.workflow"
      :template="editor.template"
      :action-limit="catalogResponse.limits.actions"
      @after-close="editor = undefined"
    />
    <WorkflowRunsDrawer
      v-if="runWorkflow && !readOnly && !unavailable"
      v-model:open="runLogOpen"
      :org="org"
      :workflow="runWorkflow"
      @after-close="runWorkflow = undefined"
    />
  </div>
</template>

<script setup lang="ts">
import { useMutation, useQuery } from "@tanstack/vue-query";
import { computed, h, reactive, ref, shallowRef, watch } from "vue";
import { useRouter } from "vue-router";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import { toast } from "@/lib/feedback/Toast/useToast";
import OSwitch from "@/lib/forms/Switch/OSwitch.vue";
import type { SwitchValue } from "@/lib/forms/Switch/OSwitch.types";
import {
  incidentFieldsQuery,
  incidentTypesQuery,
  incidentWorkflowsQuery,
  isWorkflowUnavailable,
  toggleIncidentWorkflowMutation,
} from "@/services/incidentSettings";
import { oncallTeamsQuery } from "@/services/oncall.queries";
import type { Workflow, WorkflowInput } from "@/ts/interfaces/incidentWorkflows";
import { raw, useI18nTyped } from "@/types/i18n";
import { apiErrorMessage } from "@/utils/oncall";
import IncidentWorkflowDrawer from "./IncidentWorkflowDrawer.vue";
import WorkflowRunsDrawer from "./WorkflowRunsDrawer.vue";
import {
  workflowActionSummary,
  workflowConditionSummary,
  workflowDate,
  workflowIncidentRef,
  workflowIncidentRoute,
  type WorkflowCatalogs,
} from "./workflowDisplay";

const props = defineProps<{ org: string; readOnly: boolean }>();
const { t, locale } = useI18nTyped();
const hasIncidentRoute = useRouter().hasRoute("incidentDetail");
const query = useQuery(() => incidentWorkflowsQuery(props.org));
const unavailable = computed(() => isWorkflowUnavailable(query.error.value));
const catalogResponse = computed(() => (unavailable.value ? undefined : query.data.value));
const workflows = computed(() => catalogResponse.value?.workflows ?? []);
const full = computed(
  () => !catalogResponse.value || workflows.value.length >= catalogResponse.value.limits.workflows,
);
const toggle = useMutation(() => toggleIncidentWorkflowMutation(props.org));
const toggling = reactive(new Map<string, boolean>());
const editor = shallowRef<{ workflow?: Workflow; template?: WorkflowInput }>();
const editorOpen = ref(false);
const runWorkflow = shallowRef<Workflow>();
const runLogOpen = ref(false);
const activeRowIndex = computed(() => {
  const id = editorOpen.value
    ? editor.value?.workflow?.id
    : runLogOpen.value
      ? runWorkflow.value?.id
      : undefined;
  const index = workflows.value.findIndex((row) => row.id === id);
  return index >= 0 ? index : null;
});
const needsCatalog = computed(() => workflows.value.length > 0 || editorOpen.value);
const fields = useQuery(() => ({ ...incidentFieldsQuery(props.org), enabled: needsCatalog.value }));
const types = useQuery(() => ({ ...incidentTypesQuery(props.org), enabled: needsCatalog.value }));
const teams = useQuery(() => ({ ...oncallTeamsQuery(props.org), enabled: needsCatalog.value }));
const catalog = computed<WorkflowCatalogs>(() => ({
  fields: fields.data.value?.fields ?? [],
  types: types.data.value?.types ?? [],
  teams: teams.data.value ?? [],
}));

watch(
  () => props.readOnly || unavailable.value,
  (locked) => {
    if (!locked) return;
    editor.value = undefined;
    editorOpen.value = false;
    runWorkflow.value = undefined;
    runLogOpen.value = false;
  },
);

const columns = computed<OTableColumnDef<Workflow>[]>(() => [
  { id: "enabled", header: t("settings.incidents.workflows.on"), size: 56 },
  { id: "name", header: t("settings.incidents.workflows.name") },
  {
    id: "trigger",
    header: t("settings.incidents.workflows.when"),
    accessorFn: (row) => t(`settings.incidents.workflows.triggers.${row.trigger}`),
  },
  { id: "conditions", header: t("settings.incidents.workflows.if") },
  { id: "actions_summary", header: t("settings.incidents.workflows.then") },
  { id: "last_run", header: t("settings.incidents.workflows.lastRun") },
  { id: "runs_30d", header: t("settings.incidents.workflows.runs30d") },
  ...(props.readOnly
    ? []
    : [
        {
          id: "actions",
          header: () => h("span", { class: "sr-only" }, t("common.actions")),
          size: 84,
          isAction: true,
        },
      ]),
]);

function conditionSummary(row: Workflow) {
  return (
    row.conditions
      .map((condition, index) => workflowConditionSummary(t, condition, catalog.value, index))
      .join(" · ") || t("settings.incidents.workflows.any")
  );
}

function showEditor(workflow?: Workflow, template?: WorkflowInput) {
  if (props.readOnly || (!workflow && full.value)) return;
  editor.value = { workflow, template };
  editorOpen.value = true;
}

function showRunLog(workflow: Workflow) {
  if (props.readOnly) return;
  runWorkflow.value = workflow;
  runLogOpen.value = true;
}

async function toggleWorkflow(workflow: Workflow, enabled: SwitchValue) {
  if (
    props.readOnly ||
    typeof enabled !== "boolean" ||
    workflow.enabled === enabled ||
    toggling.has(workflow.id)
  )
    return;
  toggling.set(workflow.id, enabled);
  try {
    await toggle.mutateAsync({ id: workflow.id, enabled });
  } catch (error) {
    const message = apiErrorMessage(error);
    toast({
      variant: "error",
      message: isWorkflowUnavailable(error)
        ? t("settings.incidents.workflows.unavailable")
        : message
          ? raw(message)
          : t("settings.incidents.workflows.toggleError"),
    });
  } finally {
    toggling.delete(workflow.id);
  }
}
</script>
