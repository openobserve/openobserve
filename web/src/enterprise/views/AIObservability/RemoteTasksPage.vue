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

<!--
  The Remote Task registry: HTTP services an Experiment can call to produce
  outputs. Each row is a head shown at its newest version.

  The signal this page exists to surface is "can an Experiment pin this?", which
  is not the same as the raw verification status — a draft, a failed test, and a
  retired head all read as unusable for different reasons. That question owns the
  only coloured column; everything else stays quiet.
-->
<template>
  <OPageLayout
    data-test="ai-remote-tasks-page"
    :title="header?.title ?? t('aiObservability.nav.remoteTasks')"
    :icon="header?.icon ?? 'cloud-upload'"
    bleed
    :scroll="false"
    :tabs-below="hasTabs"
  >
    <template v-if="hasTabs" #header-tabs><AiSectionTabs /></template>
    <template #actions>
      <OButton
        variant="primary"
        size="sm"
        data-test="ai-remote-tasks-new-btn"
        :aria-label="
          taskDrafts.hasNew
            ? t('common.editorDraft.newDot', { label: t('aiObservability.remoteTasks.newButton') })
            : undefined
        "
        @click="openCreate"
      >
        {{ t("aiObservability.remoteTasks.newButton") }}
        <EditorDraftDot
          v-if="taskDrafts.hasNew"
          :saved-at="taskDrafts.savedAt(null)"
          corner
          data-test="ai-remote-tasks-new-draft-dot"
        />
      </OButton>
    </template>

    <div class="bg-card-glass-bg flex h-full min-h-0 flex-col" data-test="ai-remote-tasks-list">
      <OTable
        data-test="ai-remote-tasks-list-table"
        :data="numberedRows"
        :columns="columns"
        row-key="entityId"
        :loading="loading"
        :forbidden="forbidden"
        :global-filter="search"
        :show-global-filter="false"
        :page-size="20"
        :page-size-options="[20, 50, 100, 250, 500]"
        :default-columns="false"
        :column-visibility="DEFAULT_COLUMN_VISIBILITY"
        :enable-column-resize="true"
        :persist-columns="true"
        table-id="ai-remote-tasks-list"
        width="100%"
        class="h-full w-full"
        @row-click="openDetail"
      >
        <template #toolbar>
          <OSearchInput
            v-model="search"
            class="min-w-0 flex-1"
            :placeholder="t('aiObservability.remoteTasks.searchPlaceholder')"
            data-test="ai-remote-tasks-search-input"
            clearable
          />
        </template>

        <template #toolbar-trailing>
          <AiRefreshControls
            shortcut-id="aiRemoteTasksRefresh"
            data-test="ai-remote-tasks"
            :is-loading="loading"
            :last-run-at="lastUpdatedAt"
            :cancellable="false"
            @refresh="refresh(true)"
          />
        </template>

        <template #empty>
          <div class="flex items-center justify-center py-8">
            <OEmptyState
              size="hero"
              preset="no-remote-tasks"
              :filtered="Boolean(search)"
              data-test="ai-remote-tasks-empty-state"
              @action="onEmptyAction"
            />
          </div>
        </template>

        <template #cell-name="{ row }">
          <div class="flex min-w-0 items-center gap-2">
            <OTruncatedText class="text-text-heading font-medium">{{ row.name }}</OTruncatedText>
            <EditorDraftDot
              v-if="taskDrafts.ids.has(row.entityId)"
              :saved-at="taskDrafts.savedAt(row.entityId)"
              class="shrink-0"
              :data-test="`ai-remote-tasks-${row.entityId}-draft-dot`"
            />
          </div>
        </template>

        <!-- A draft has no version to pin, so it never shows `v0` — that number
             is storage bookkeeping, not something a reader can reference. -->
        <template #cell-version="{ row }">
          <span v-if="versionLabel(row)" class="tabular-nums">{{ versionLabel(row) }}</span>
          <span v-else class="text-text-secondary">{{ DASH }}</span>
        </template>

        <template #cell-endpoint="{ row }">
          <span class="text-text-secondary font-mono text-xs">
            {{ row.endpoint }}
          </span>
        </template>

        <template #cell-httpMethod="{ row }">
          <OTag type="httpMethod" :value="row.httpMethod" />
        </template>

        <template #cell-auth="{ row }">
          <OTag type="remoteTaskAuth" :value="row.auth.type" />
        </template>

        <template #cell-signing="{ row }">
          <OTag v-if="row.signing.enabled" variant="success-soft" icon="lock">
            {{ t("aiObservability.remoteTasks.signingOn") }}
          </OTag>
          <span v-else class="text-text-secondary">{{ DASH }}</span>
        </template>

        <template #cell-state="{ row }">
          <OTooltip side="bottom" :content="stateHint(row)" :disabled="!stateHint(row)">
            <OTag
              type="remoteTaskStatus"
              :value="state(row)"
              :data-test="`ai-remote-tasks-state-${row.entityId}`"
            />
          </OTooltip>
        </template>

        <template #cell-referencedBy="{ row }">
          <span v-if="referenceCount(row)" class="tabular-nums">
            {{ referenceLabel(row) }}
          </span>
          <span v-else class="text-text-secondary">{{ DASH }}</span>
        </template>

        <template #cell-updatedAt="{ row }">
          <OTimeCell :value="row.updatedAt" unit="ms" mode="relative" :empty-label="DASH" />
        </template>

        <template #cell-actions="{ row }">
          <div class="actions-container flex items-center">
            <OButton
              variant="ghost"
              size="icon-sm"
              icon-left="edit"
              :disabled="!canEdit(row)"
              class="max-md:hidden"
              :data-test="`ai-remote-tasks-edit-${row.entityId}`"
              @click.stop="openEdit(row)"
            >
              <OTooltip
                side="bottom"
                :content="
                  canEdit(row)
                    ? t('aiObservability.remoteTasks.edit')
                    : t('aiObservability.remoteTasks.statusHint.retired')
                "
              />
            </OButton>
            <OButton
              variant="ghost-destructive"
              size="icon-sm"
              icon-left="delete"
              class="max-md:hidden"
              :data-test="`ai-remote-tasks-delete-${row.entityId}`"
              @click.stop="removeTask(row)"
            >
              <OTooltip side="bottom" :content="t('common.delete')" />
            </OButton>
            <ODropdown side="bottom" align="end">
              <template #trigger>
                <OButton
                  :aria-label="t('common.moreActions')"
                  icon-left="more-vert"
                  variant="ghost"
                  size="icon-xs-sq"
                  class="md:hidden"
                  data-test="ai-remote-tasks-row-more-actions"
                  @click.stop
                />
              </template>
              <ODropdownItem
                icon-left="edit"
                class="md:hidden"
                :disabled="!canEdit(row)"
                :data-test="`ai-remote-tasks-edit-${row.entityId}-menu`"
                @select="openEdit(row)"
              >
                <span>{{ t("aiObservability.remoteTasks.edit") }}</span>
              </ODropdownItem>
              <ODropdownItem
                icon-left="delete"
                variant="destructive"
                class="md:hidden"
                :data-test="`ai-remote-tasks-delete-${row.entityId}-menu`"
                @select="removeTask(row)"
              >
                <span>{{ t("common.delete") }}</span>
              </ODropdownItem>
            </ODropdown>
          </div>
        </template>
      </OTable>
    </div>
  </OPageLayout>
</template>

<script setup lang="ts">
import { useShortcuts } from "@/lib/vue-shortcut-manager";
import { isInputFocused } from "@/utils/keyboardShortcuts";
import AiRefreshControls from "@/enterprise/components/AIObservability/AiRefreshControls.vue";
import AiSectionTabs from "@/enterprise/components/AIObservability/AiSectionTabs.vue";
import { useAiSectionTabs } from "@/enterprise/components/AIObservability/aiSectionTabs";
import { computed, onMounted, ref } from "vue";
import { useStore } from "vuex";
import { useRouter } from "vue-router";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import OTimeCell from "@/lib/core/Table/cells/OTimeCell.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import EditorDraftDot from "@/components/common/drafts/EditorDraftDot.vue";
import { useEditorDraftIds } from "@/composables/useEditorDraft";
import { deleteEditorDraftsFor } from "@/utils/drafts/editorDraftStore";
import { COL, type OTableColumnDef } from "@/lib/core/Table/OTable.types";
import { toast } from "@/lib/feedback/Toast/useToast";
import { forbiddenState, type ForbiddenState } from "@/utils/featureGate";
import { useConfirmDialog } from "@/composables/useConfirmDialog";
import { useNumberedRows } from "@/enterprise/components/onlineEvals/composables/useNumberedRows";
import remoteTasksService, { type RemoteTask } from "@/services/remote-tasks.service";
import { remoteTasksListQuery, experimentsBareListQuery } from "@/services/llm-experiments.queries";
import { remoteTaskKeys } from "@/services/llm-experiments.querykeys";
import { queryClient } from "@/composables/query/queryClient";
import {
  canEditRemoteTask,
  remoteTaskState,
  remoteTaskVersionLabel,
} from "@/enterprise/components/AIObservability/remoteTaskContent";
import {
  aiRemoteTaskCreateRoute,
  aiRemoteTaskDetailRoute,
  aiRemoteTaskEditRoute,
} from "./remoteTaskRoutes";

defineOptions({ name: "AIRemoteTasksPage" });

const { t } = useI18nTyped();
const { hasTabs, header } = useAiSectionTabs();
const store = useStore();
const router = useRouter();
const { confirm } = useConfirmDialog();

const DASH = raw("—");

/** Method is POST for all but a handful of services, so it starts hidden and the
 *  column toggle brings it back. */
const DEFAULT_COLUMN_VISIBILITY = { httpMethod: false };

const orgId = computed<string>(() => store.state.selectedOrganization?.identifier ?? "");

const tasks = ref<RemoteTask[]>([]);
const lastUpdatedAt = ref<number | null>(null);
const loading = ref(false);
const forbidden = ref<ForbiddenState>(false);
const search = ref("");
const taskDrafts = useEditorDraftIds("remote_task");

/**
 * How many Experiments pin each task, keyed by task name.
 *
 * The list endpoint carries no reference count, so it is derived from the
 * Experiments already in the org — the same shape ScoreConfigList uses for its
 * "used by" column. Keyed by NAME rather than entity id because `task_ref` is
 * `name` plus a version and carries no id.
 */
const referenceCounts = ref<Record<string, number>>({});

const numberedRows = useNumberedRows(tasks);

const state = (row: RemoteTask) => remoteTaskState(row);
const versionLabel = (row: RemoteTask) => remoteTaskVersionLabel(row);
const canEdit = (row: RemoteTask) => canEditRemoteTask(row);

function stateHint(row: RemoteTask): I18nText | undefined {
  const current = state(row);
  if (current === "failed") return raw(row.verificationError) || undefined;
  if (current === "published") return t("aiObservability.remoteTasks.statusHint.published");
  if (current === "draft") return t("aiObservability.remoteTasks.statusHint.draft");
  return t("aiObservability.remoteTasks.statusHint.retired");
}

const referenceCount = (row: RemoteTask) => referenceCounts.value[row.name] ?? 0;

const referenceLabel = (row: RemoteTask) => {
  const count = referenceCount(row);
  return t("aiObservability.remoteTasks.referencedBy", { count }, count);
};

const columns = computed<OTableColumnDef[]>(() => [
  {
    id: "#",
    header: raw("#"),
    accessorKey: "#",
    sortable: false,
    size: 56,
    meta: { align: "left" },
  },
  {
    id: "name",
    header: t("aiObservability.remoteTasks.columns.name"),
    accessorKey: "name",
    sortable: true,
    size: COL.name,
    minSize: 160,
    meta: { align: "left", flex: true },
  },
  {
    id: "version",
    header: t("aiObservability.remoteTasks.columns.version"),
    accessorKey: "version",
    sortable: true,
    size: 96,
    meta: { align: "left" },
  },
  {
    id: "endpoint",
    header: t("aiObservability.remoteTasks.columns.endpoint"),
    accessorKey: "endpoint",
    sortable: false,
    size: 300,
    meta: { align: "left" },
  },
  {
    id: "httpMethod",
    header: t("aiObservability.remoteTasks.columns.method"),
    accessorKey: "httpMethod",
    hideable: true,
    sortable: true,
    size: 110,
    meta: { align: "left" },
  },
  {
    id: "auth",
    header: t("aiObservability.remoteTasks.columns.auth"),
    accessorKey: "auth",
    hideable: true,
    sortable: false,
    size: 120,
    meta: { align: "left" },
  },
  {
    id: "signing",
    header: t("aiObservability.remoteTasks.columns.signing"),
    accessorKey: "signing",
    hideable: true,
    sortable: false,
    size: 120,
    meta: { align: "left" },
  },
  {
    id: "state",
    header: t("aiObservability.remoteTasks.columns.status"),
    accessorFn: (row: RemoteTask) => remoteTaskState(row),
    sortable: true,
    size: 140,
    meta: { align: "left" },
  },
  {
    id: "referencedBy",
    header: t("aiObservability.remoteTasks.columns.referencedBy"),
    accessorFn: (row: RemoteTask) => referenceCounts.value[row.name] ?? 0,
    hideable: true,
    sortable: true,
    size: 160,
    meta: { align: "left" },
  },
  {
    id: "updatedAt",
    header: t("aiObservability.remoteTasks.columns.updated"),
    accessorKey: "updatedAt",
    hideable: true,
    sortable: true,
    size: COL.createdAt,
    meta: { align: "left" },
  },
  {
    id: "actions",
    header: t("aiObservability.remoteTasks.columns.actions"),
    accessorKey: "actions",
    sortable: false,
    size: 96,
    pinned: "right" as const,
    meta: { align: "left", cellClass: "actions-column", actionCount: 2 },
  },
]);

function openCreate() {
  void router.push(aiRemoteTaskCreateRoute(orgId.value));
}

function openDetail(row: RemoteTask) {
  void router.push(aiRemoteTaskDetailRoute(orgId.value, row.entityId));
}

function openEdit(row: RemoteTask) {
  if (!canEdit(row)) return;
  void router.push(aiRemoteTaskEditRoute(orgId.value, row.entityId));
}

function onEmptyAction(id?: string) {
  if (id === "clear-filters") {
    search.value = "";
    return;
  }
  openCreate();
}

/** Best-effort: a task list that renders without its reference counts is far
 *  better than one that fails because a second, unrelated request did. */
async function loadReferenceCounts(force = false) {
  try {
    const options = experimentsBareListQuery(orgId.value);
    if (force) {
      await queryClient.invalidateQueries({
        queryKey: options.queryKey,
        exact: true,
        refetchType: "none",
      });
    }
    const experiments = await queryClient.fetchQuery(options);
    const counts: Record<string, number> = {};
    for (const experiment of experiments) {
      if (experiment.task?.type !== "remote") continue;
      const name = String(experiment.task.taskRef ?? "").split("@")[0];
      if (!name) continue;
      counts[name] = (counts[name] ?? 0) + 1;
    }
    referenceCounts.value = counts;
  } catch {
    referenceCounts.value = {};
  }
}

useShortcuts([
  {
    id: "aiRemoteTasksRefresh",
    handler: () => {
      if (!isInputFocused()) refresh(true);
    },
  },
]);

// `force` reaches the server: the mount may serve the cached list, but Refresh and the post-delete reload must not.
async function refresh(force = false) {
  if (!orgId.value) return;
  loading.value = true;
  forbidden.value = false;
  try {
    if (force) {
      await queryClient.invalidateQueries({ queryKey: remoteTaskKeys.all(orgId.value) });
    }
    const opts = remoteTasksListQuery(orgId.value);
    tasks.value = await queryClient.fetchQuery(opts);
    lastUpdatedAt.value = queryClient.getQueryState(opts.queryKey)?.dataUpdatedAt ?? Date.now();
  } catch (error: any) {
    forbidden.value = forbiddenState(error);
    if (!forbidden.value) {
      toast({
        variant: "error",
        message: raw(error?.response?.data?.message) || t("aiObservability.remoteTasks.loadError"),
      });
    }
  } finally {
    loading.value = false;
  }
  await loadReferenceCounts(force);
}

async function removeTask(row: RemoteTask) {
  const ok = await confirm({
    title: t("aiObservability.remoteTasks.delete.title"),
    messageKeypath: "aiObservability.remoteTasks.delete.message",
    messageName: row.name,
    confirmLabel: t("common.delete"),
    cancelLabel: t("common.cancel"),
    confirmVariant: "destructive",
  });
  if (!ok) return;
  try {
    await remoteTasksService.delete(orgId.value, row.entityId);
    deleteEditorDraftsFor({ kind: "remote_task", org: orgId.value, entityId: row.entityId });
    toast({ variant: "success", message: t("aiObservability.remoteTasks.delete.success") });
    await refresh(true);
  } catch (error: any) {
    toast({
      variant: "error",
      message: raw(error?.response?.data?.message) || t("aiObservability.remoteTasks.delete.error"),
    });
  }
}

onMounted(refresh);
</script>
