<!-- Copyright 2026 OpenObserve Inc.

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

This program is distributed in the hope that it will be useful
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program.  If not, see <http://www.gnu.org/licenses/>.
-->

<template>
  <div
    v-if="formMode && capabilities.isLoading.value"
    class="px-page-edge flex max-w-5xl flex-col gap-3 pt-3"
    data-test="ai-toolset-form-capabilities-loading"
  >
    <OSkeleton v-for="n in 5" :key="n" type="rect" class="h-9 w-full" />
  </div>
  <AssistantToolsetForm
    v-else-if="formMode"
    :key="`${formMode}:${editId}`"
    :mode="formMode"
    :edit-id="formMode === 'edit' ? editId : undefined"
    :existing="rows"
    :merge-secrets="capabilities.data.value?.toolset_secret_merge === true"
    @done="closeForm"
    @forbidden="writeForbidden = true"
  />
  <section v-else class="flex flex-col" data-test="settings-assistant-toolsets-tab">
    <h2 class="sr-only">{{ t("assistant.settings.tabs.toolsets") }}</h2>
    <p
      v-if="writeForbidden"
      class="text-text-body px-page-edge pt-3 text-sm"
      data-test="ai-toolsets-view-only"
    >
      {{ t("assistant.toolsets.viewOnly") }}
    </p>
    <p
      v-else-if="!page.aiEnabled.value"
      class="text-text-secondary px-page-edge pt-3 text-sm"
      data-test="ai-toolsets-not-set-up"
    >
      {{ t("assistant.toolsets.notSetUp") }}
    </p>
    <OTable
      class="min-h-0 flex-1"
      :data="visibleRows"
      :columns="columns"
      row-key="id"
      :row-actions="rowActions"
      row-actions-more-data-test="ai-toolsets-row-more-actions"
      :loading="loading"
      :forbidden="state === 'forbidden'"
      :error="state === 'error' ? t('assistant.toolsets.loadFailed') : null"
      :row-class="(row: ToolsetRow) => (row.enabled === false ? 'text-text-secondary' : '')"
      pagination="client"
      :page-size="view.pageSize"
      :page-size-options="[20, 50, 100]"
      sorting="client"
      :default-columns="false"
      :persist-columns="true"
      :table-id="health ? 'settings-assistant-toolsets-health' : 'settings-assistant-toolsets'"
      :show-global-filter="false"
      data-test="settings-assistant-toolsets-table"
      @update:page-size="view.pageSize = $event"
    >
      <template #toolbar>
        <OSearchInput
          v-model="view.filterQuery"
          class="min-w-0 flex-1 max-md:min-w-40 md:min-w-48"
          :placeholder="t('assistant.toolsets.search')"
          data-test="ai-toolsets-search"
        />
      </template>
      <template #toolbar-trailing>
        <ORefreshButton
          layout="inline"
          variant="outline"
          :last-run-at="list.dataUpdatedAt.value"
          :loading="list.isFetching.value"
          v-bind="mdUp ? {} : { 'aria-label': t('shortcuts.actions.aiToolsetsRefresh') }"
          shortcut-id="aiToolsetsRefresh"
          data-test="ai-toolsets-list-refresh-btn"
          @click="refresh"
        />
        <OButton
          v-if="canCreate && superCluster"
          variant="outline"
          size="sm-action"
          class="max-md:min-h-11"
          data-test="ai-toolsets-resync-btn"
          @click="resync"
          >{{ t("aiToolset.resync") }}</OButton
        >
        <OButton
          v-if="canCreate"
          variant="primary"
          size="sm-action"
          class="max-md:min-h-11"
          data-test="ai-toolsets-add-btn"
          :aria-label="
            toolsetDrafts.hasNew
              ? t('common.editorDraft.newDot', { label: t('assistant.toolsets.add') })
              : undefined
          "
          @click="openForm('add')"
          >{{ t("assistant.toolsets.add") }}
          <EditorDraftDot
            v-if="toolsetDrafts.hasNew"
            :saved-at="toolsetDrafts.savedAt(null)"
            corner
            data-test="ai-toolsets-add-draft-dot"
        /></OButton>
      </template>
      <template #error>
        <div class="flex flex-col items-center gap-3 p-6" data-test="ai-toolsets-load-error">
          <p class="text-text-body text-sm">{{ t("assistant.toolsets.loadFailed") }}</p>
          <OButton
            variant="outline"
            size="sm-action"
            data-test="ai-toolsets-retry"
            @click="refresh"
          >
            {{ t("common.retry") }}
          </OButton>
        </div>
      </template>
      <template #empty>
        <OEmptyState
          size="hero"
          preset="no-ai-toolsets"
          :title="view.filterQuery ? undefined : t('assistant.toolsets.emptyTitle')"
          :description="view.filterQuery ? undefined : t('assistant.toolsets.empty')"
          :filtered="!!view.filterQuery"
          :hide-action="!canCreate && !view.filterQuery"
          @action="(id) => (id === 'clear-filters' ? (view.filterQuery = '') : openForm('add'))"
        />
      </template>
      <template #cell-name="{ row }">
        <span class="flex min-w-0 items-center gap-1">
          <ONameLinkCell
            class="min-w-0 truncate"
            :to="canEditRow(row.id) ? () => openForm('edit', row.id) : undefined"
            :data-test="`ai-toolset-${row.name}-name`"
            >{{ raw(row.name) }}</ONameLinkCell
          >
          <EditorDraftDot
            v-if="toolsetDrafts.ids.has(row.id)"
            :saved-at="toolsetDrafts.savedAt(row.id)"
            :data-test="`ai-toolsets-${row.name}-draft-dot`"
          />
          <AssistantToolsetStatus
            v-if="!health"
            :row="row"
            :clash="clashes.has(row.agentName)"
            tags-only
          />
          <template v-for="note in notesOf(row)" :key="note.kind">
            <span
              class="inline-flex shrink-0"
              role="img"
              :aria-label="note.lines.join(' ')"
              :data-test="`ai-toolsets-${row.name}-${note.kind}-icon`"
            >
              <OIcon :name="note.icon" size="sm" :class="note.tone" />
              <OTooltip max-width="25rem">
                <template #content>
                  <div v-for="line in note.lines" :key="line">{{ line }}</div>
                </template>
              </OTooltip>
            </span>
          </template>
        </span>
      </template>
      <template #cell-kind="{ row }">
        <OTag
          type="aiToolsetKind"
          :value="row.kind"
          variant="default-soft"
          :label="t(KIND_LABEL_KEYS[row.kind as ToolsetKindId])"
        />
      </template>
      <template #cell-status="{ row }">
        <AssistantToolsetStatus
          :row="row"
          :testing="tests[row.id] === 'running'"
          :result="
            typeof tests[row.id] === 'object' ? (tests[row.id] as ToolsetTestOutcome) : undefined
          "
          :clash="clashes.has(row.agentName)"
        />
      </template>
      <template #cell-last_used="{ row }">
        <OTimeCell :value="row.lastUsedAt" mode="relative" />
      </template>
      <template v-if="!health && rows.length" #footer-note>
        <span class="text-xs" data-test="ai-toolsets-health-unsupported">{{
          t("assistant.toolsets.healthUnsupported")
        }}</span>
      </template>
    </OTable>
    <p role="status" class="sr-only" data-test="ai-toolsets-announce">{{ announcement }}</p>
    <AiToolsetPresetReview
      v-model:open="review.open"
      :row="review.row"
      :preset="review.preset"
      @saved="refresh"
    />
  </section>
</template>

<script setup lang="ts">
import { useMutation, useQuery } from "@tanstack/vue-query";
import { computed, reactive, ref, watch } from "vue";
import { useRouter } from "vue-router";
import { useStore } from "vuex";

import AiToolsetPresetReview from "@/components/ai_toolsets/AiToolsetPresetReview.vue";
import { presetBadge, type Preset } from "@/components/ai_toolsets/presets";

import EditorDraftDot from "@/components/common/drafts/EditorDraftDot.vue";
import { useAssistantName } from "@/composables/assistant";
import useBreakpoint from "@/composables/useBreakpoint";
import { useConfirmDialog } from "@/composables/useConfirmDialog";
import { useEditorDraftIds } from "@/composables/useEditorDraft";
import { useLicenseLock } from "@/composables/useFeatureLock";
import { useListViewState } from "@/composables/useListViewState";
import OTag from "@/lib/core/Badge/OTag.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import ORefreshButton from "@/lib/core/RefreshButton/ORefreshButton.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import { COL, type OTableColumnDef, type OTableRowAction } from "@/lib/core/Table/OTable.types";
import ONameLinkCell from "@/lib/core/Table/cells/ONameLinkCell.vue";
import OTimeCell from "@/lib/core/Table/cells/OTimeCell.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import aiToolsetsService from "@/services/ai_toolsets";
import { useShortcuts } from "@/lib/vue-shortcut-manager";
import { aiToolsetPresetsQuery, aiToolsetsQuery } from "@/services/ai_toolsets.queries";
import { aiToolsetKeys } from "@/services/ai_toolsets.querykeys";
import { NORMAL_STALE_TIME } from "@/composables/query/cachePolicy";
import { capabilitiesQuery } from "@/services/assistant.queries";
import {
  setToolsetEnabledMutation,
  testToolsetMutation,
} from "@/services/assistant_settings.queries";
import { deleteToolsetMutation } from "@/services/assistant_settings.queries";
import { raw, useI18nTyped } from "@/types/i18n";
import { deleteEditorDraftsFor } from "@/utils/drafts/editorDraftStore";
import { isInputFocused } from "@/utils/keyboardShortcuts";

import AssistantToolsetForm from "./AssistantToolsetForm.vue";
import AssistantToolsetStatus, { type ToolsetTestOutcome } from "./AssistantToolsetStatus.vue";
import {
  KIND_LABEL_KEYS,
  clashingNames,
  hasToolsetHealth,
  matchesToolset,
  parseToolsetRows,
  type ToolsetKindId,
  type ToolsetRow,
} from "./assistantToolsets";
import { readStateOf, useAssistantSettingsPage } from "./useAssistantSettingsPage";

const { t } = useI18nTyped();
const name = useAssistantName();
const router = useRouter();
const page = useAssistantSettingsPage();
const { confirm } = useConfirmDialog();
const toolsetDrafts = useEditorDraftIds("ai_toolset");
// Below md the button shows only its icon; above it the visible age is its name, so a label there would contradict it.
const { mdUp } = useBreakpoint();

const { locked: toolsetsFeatureLocked } = useLicenseLock("ai_toolsets");
const { locked: assistantLocked } = useLicenseLock("ai_assistant");
// The list endpoint is licensed under ai_assistant, so either lock would 403 it.
const toolsetsLocked = computed(() => toolsetsFeatureLocked.value || assistantLocked.value);
const list = useQuery(
  computed(() => ({
    ...aiToolsetsQuery(page.org.value),
    enabled: !!page.org.value && !toolsetsLocked.value,
  })),
);
// A disabled query stays pending forever.
const loading = computed(() => !toolsetsLocked.value && list.isPending.value);
const capabilities = useQuery(
  computed(() => capabilitiesQuery(page.org.value, page.aiEnabled.value)),
);
const enableMutation = useMutation(() => setToolsetEnabledMutation(page.org.value));
const testMutation = useMutation(() => testToolsetMutation(page.org.value));
const deleteMutation = useMutation(() => deleteToolsetMutation(page.org.value));
// Replication exists only on a super cluster, so Resync means nothing elsewhere.
const superCluster = !!useStore()?.state?.zoConfig?.super_cluster_enabled;
const presetList = useQuery(
  computed(() => ({
    ...aiToolsetPresetsQuery(page.org.value),
    enabled: !!page.org.value && !toolsetsLocked.value,
  })),
);
const presets = computed<Preset[] | undefined>(() => presetList.data.value);
const review = ref<{ open: boolean; row: ReviewRow | null; preset: Preset | null }>({
  open: false,
  row: null,
  preset: null,
});

type ReviewRow = { id: string; name: string; description?: string; data: Record<string, any> };
type Note = {
  kind: string;
  icon: "error-outline" | "info-outline" | "link-off";
  tone: string;
  lines: string[];
};

const view = reactive(useListViewState("ai-toolsets", { filterQuery: "", pageSize: 20 }));
const state = computed(() => readStateOf(list));
const rows = computed(() => parseToolsetRows(list.data.value?.toolsets));
const health = computed(() => hasToolsetHealth(rows.value));
const clashes = computed(() => clashingNames(rows.value));
// The server enforces the Toolsets permission; a refused write turns the page read-only.
const writeForbidden = ref(false);
const canEdit = computed(() => !writeForbidden.value && state.value !== "forbidden");
// Creating needs Update on every toolset of the org; a grant on one toolset only edits that one.
const canCreate = computed(() => canEdit.value && list.data.value?.canCreate !== false);
// Without the org-wide grant, the server lists the toolsets this caller may update.
const editable = useQuery(
  computed(() => ({
    queryKey: [...aiToolsetKeys.all(page.org.value), "editable"],
    queryFn: async (): Promise<Set<string>> => {
      const params = { limit: 100000, permission: "update" as const };
      const data = (await aiToolsetsService.list(page.org.value, params)).data;
      return new Set((data?.toolsets ?? []).map((row: { id: string }) => row.id));
    },
    enabled: !!page.org.value && !toolsetsLocked.value && list.data.value?.canCreate === false,
    staleTime: NORMAL_STALE_TIME,
  })),
);
const editableUnknown = computed(
  () => list.data.value?.canCreate === false && editable.isPending.value,
);
const canEditRow = (id: string) =>
  canEdit.value && (list.data.value?.canCreate !== false || !!editable.data.value?.has(id));
// A switched row shows its new state while the request runs.
const visibleRows = computed(() =>
  rows.value
    .filter((row) => matchesToolset(row, view.filterQuery, t(KIND_LABEL_KEYS[row.kind])))
    .map((row) => (overrides.has(row.id) ? { ...row, enabled: overrides.get(row.id) } : row)),
);

const FORM_ACTIONS = new Set(["add", "edit"]);
const formMode = computed(() => {
  const action = router.currentRoute.value.query.action;
  if (action === "add") return canCreate.value ? action : null;
  return action === "edit" && canEditRow(editId.value) ? action : null;
});
const editId = computed(() => String(router.currentRoute.value.query.id ?? ""));

const overrides = reactive(new Map<string, boolean>());
const pendingEnable = reactive(new Set<string>());
const tests = reactive<Record<string, "running" | ToolsetTestOutcome>>({});
const announcement = ref("");

const rowActions = computed<OTableRowAction<ToolsetRow>[]>(() => [
  {
    id: "edit",
    label: t("common.edit"),
    icon: "edit",
    visible: (row) => canEditRow(row.id),
    onSelect: (row) => openForm("edit", row.id),
    dataTest: (row) => `ai-toolset-${row.name}-edit`,
  },
  {
    id: "toggle",
    label: (row) => (row.enabled === false ? t("common.enable") : t("common.disable")),
    icon: (row) => (row.enabled === false ? "play-arrow" : "pause"),
    tone: (row) => (row.enabled === false ? "success" : "destructive"),
    shortcut: (row) => (row.enabled === false ? "resume" : "pause"),
    inline: true,
    visible: (row) => health.value && canEditRow(row.id),
    loading: (row) => pendingEnable.has(row.id),
    onSelect: (row) => void setEnabled(row, row.enabled === false),
    dataTest: (row) => `ai-toolset-${row.name}-enabled`,
  },
  {
    id: "test",
    label: t("assistant.toolsets.test"),
    icon: "network-check",
    visible: (row) => health.value && canEditRow(row.id),
    loading: (row) => tests[row.id] === "running" && { label: t("assistant.toolsets.testing") },
    onSelect: (row) => void runTest(row),
    dataTest: (row) => `ai-toolset-${row.name}-test`,
  },
  {
    id: "review-preset",
    label: t("aiToolset.reviewPresetUpdate"),
    icon: "update",
    visible: (row) => canEditRow(row.id) && presetUpdated(row),
    onSelect: openReview,
    dataTest: (row) => `ai-toolset-${row.name}-review-preset`,
  },
  {
    id: "choose-tools",
    label: t("aiToolset.chooseTools"),
    icon: "checklist",
    visible: (row) => canEditRow(row.id) && !!row.badges?.includes("allTools"),
    onSelect: chooseTools,
    dataTest: (row) => `ai-toolset-${row.name}-choose-tools`,
  },
  {
    id: "delete",
    label: t("common.delete"),
    icon: "delete",
    visible: (row) => canEditRow(row.id),
    onSelect: (row) => void remove(row),
    dataTest: (row) => `ai-toolset-${row.name}-delete`,
  },
]);

const columns = computed<OTableColumnDef[]>(() => [
  {
    id: "name",
    header: t("assistant.toolsets.columns.name"),
    accessorKey: "name",
    sortable: true,
    size: COL.name,
    meta: { align: "left", flex: true },
  },
  {
    id: "kind",
    header: t("assistant.toolsets.columns.kind"),
    accessorKey: "kind",
    sortable: true,
    hideable: true,
    size: COL.streamType,
    meta: { align: "left" },
  },
  ...(health.value
    ? [
        {
          id: "status",
          header: t("assistant.toolsets.columns.status"),
          hideable: true,
          size: COL.history,
          meta: { align: "left" },
        },
        {
          id: "last_used",
          header: t("assistant.toolsets.columns.lastUsed"),
          accessorKey: "lastUsedAt",
          sortable: true,
          hideable: true,
          size: COL.lastCheck + 20,
          meta: { align: "left" },
        },
      ]
    : []),
  // Every row action needs edit rights, so a read-only user gets no Actions column.
  ...(rows.value.some((row) => canEditRow(row.id))
    ? [
        {
          id: "actions",
          header: t("assistant.toolsets.columns.actions"),
          isAction: true,
          pinned: "right" as const,
          meta: { align: "right" as const },
        },
      ]
    : []),
]);

watch(
  () => page.org.value,
  () => {
    writeForbidden.value = false;
    overrides.clear();
    for (const key of Object.keys(tests)) delete tests[key];
  },
);

useShortcuts([{ id: "aiToolsetsRefresh", handler: () => !isInputFocused() && void refresh() }]);

function statusOf(err: unknown): number | undefined {
  return (err as { response?: { status?: number } })?.response?.status;
}

function refresh() {
  if (toolsetsLocked.value) return;
  return list.refetch();
}

function openForm(action: "add" | "edit", id?: string) {
  void router.push({
    query: { ...router.currentRoute.value.query, action, ...(id ? { id } : {}) },
  });
}

function presetUpdated(row: ToolsetRow): boolean {
  return presetBadge(row.data, presets.value) === "updated";
}

/** Warnings need an admin's action, information does not; a toolset never listed is not connected. */
function notesOf(row: ToolsetRow): Note[] {
  const warn: string[] = [];
  const info: string[] = [];
  const badge = presetBadge(row.data, presets.value);
  if (row.needsCredentials) warn.push(t("aiToolset.noteNeedsCredentials"));
  if (badge === "retired") warn.push(t("aiToolset.notePresetRetired"));
  if (row.badges?.includes("noTools")) warn.push(t("aiToolset.noteNoTools"));
  if (badge === "updated") {
    const id = (row.data?.preset as { id?: string } | undefined)?.id;
    const label = presets.value?.find((p) => p.id === id)?.label ?? row.name;
    info.push(t("aiToolset.notePresetUpdated", { preset: label }));
  }
  if (row.badges?.includes("allTools")) info.push(t("aiToolset.noteAllTools"));
  if (row.regionOnly) info.push(t("aiToolset.regionOnly"));
  const notes: Note[] = [];
  if (warn.length)
    notes.push({
      kind: "warning",
      icon: "error-outline",
      tone: "text-status-warning-text",
      lines: warn,
    });
  if (info.length)
    notes.push({ kind: "info", icon: "info-outline", tone: "text-text-secondary", lines: info });
  if (row.badges?.includes("notVerified"))
    notes.push({
      kind: "not-connected",
      icon: "link-off",
      tone: "text-text-secondary",
      lines: [t("aiToolset.noteNotConnected")],
    });
  return notes;
}

function openReview(row: ToolsetRow) {
  const id = (row.data?.preset as { id?: string } | undefined)?.id;
  const preset = presets.value?.find((p) => p.id === id) ?? null;
  const reviewRow = {
    id: row.id,
    name: row.name,
    description: row.description,
    data: row.data ?? {},
  };
  review.value = { open: true, row: reviewRow, preset };
}

/** Opens the edit form on its tool picker. */
function chooseTools(row: ToolsetRow) {
  void router.push({
    query: { ...router.currentRoute.value.query, action: "edit", id: row.id, section: "tools" },
  });
}

async function resync() {
  const ok = await confirm({
    title: t("aiToolset.resync"),
    message: t("aiToolset.resyncMessage"),
    confirmLabel: t("aiToolset.resync"),
  });
  if (!ok) return;
  try {
    const res = await aiToolsetsService.resync(page.org.value);
    toast({ variant: "success", message: t("aiToolset.resynced", { count: res.data.published }) });
  } catch (err) {
    const message = (err as { response?: { data?: { message?: unknown } } })?.response?.data
      ?.message;
    toast({
      variant: "error",
      message:
        typeof message === "string" ? raw(message.slice(0, 500)) : t("aiToolset.resyncFailed"),
    });
  }
}

function closeForm(replace = false) {
  const {
    action: _action,
    id: _id,
    section: _section,
    preset: _preset,
    kind: _kind,
    ...query
  } = router.currentRoute.value.query;
  void (replace ? router.replace({ query }) : router.push({ query }));
}

// The page header names the form from the URL, so a form this caller can't open leaves the URL too.
watch(
  () =>
    FORM_ACTIONS.has(String(router.currentRoute.value.query.action)) &&
    !formMode.value &&
    !editableUnknown.value,
  (stale) => {
    if (stale) closeForm(true);
  },
  { immediate: true, flush: "post" },
);

async function setEnabled(row: ToolsetRow, enabled: boolean) {
  if (pendingEnable.has(row.id)) return;
  const org = page.org.value;
  overrides.set(row.id, enabled);
  pendingEnable.add(row.id);
  try {
    await enableMutation.mutateAsync({ id: row.id, enabled });
  } catch (err) {
    if (org !== page.org.value) return;
    overrides.delete(row.id);
    // The transport already toasts a 403.
    if (statusOf(err) === 403) writeForbidden.value = true;
    else
      toast({
        variant: "error",
        message: t("assistant.toolsets.enableFailed", { name: row.name }),
      });
  } finally {
    pendingEnable.delete(row.id);
  }
}

async function runTest(row: ToolsetRow) {
  if (tests[row.id] === "running") return;
  tests[row.id] = "running";
  let outcome: ToolsetTestOutcome;
  try {
    const result = await testMutation.mutateAsync(row.id);
    outcome = result
      ? { ok: result.ok, durationMs: result.duration_ms, cause: result.error }
      : { ok: false, cause: t("assistant.toolsets.testUnsupported") };
  } catch {
    outcome = { ok: false, cause: t("assistant.toolsets.testFailedRequest") };
  }
  tests[row.id] = outcome;
  if (outcome.ok)
    announcement.value = t("assistant.toolsets.testPassed", {
      name: row.name,
      ms: outcome.durationMs ?? 0,
    });
  else
    announcement.value = outcome.cause
      ? t("assistant.toolsets.testFailed", { name: row.name, cause: outcome.cause })
      : t("assistant.toolsets.testFailedPlain", { name: row.name });
}

async function remove(row: ToolsetRow) {
  const ok = await confirm({
    title: t("assistant.toolsets.deleteTitle", { name: row.name }),
    message: t("assistant.toolsets.deleteMessage", { ...name, name: row.name }),
    confirmLabel: t("common.delete"),
    confirmVariant: "destructive",
    focusCancel: true,
  });
  if (!ok) return;
  try {
    await deleteMutation.mutateAsync(row.id);
    deleteEditorDraftsFor({ kind: "ai_toolset", org: page.org.value, entityId: row.id });
    toast({ variant: "success", message: t("assistant.toolsets.deleted", { name: row.name }) });
  } catch (err) {
    if (statusOf(err) === 403) {
      writeForbidden.value = true;
      return;
    }
    toast({ variant: "error", message: t("assistant.toolsets.deleteFailed", { name: row.name }) });
  }
}

defineExpose({ closeForm });
</script>
