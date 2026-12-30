<!-- Copyright 2026 OpenObserve Inc. -->
<template>
  <OPageLayout bleed :title="t('aiObservability.nav.prompts')" icon="edit" data-test="prompts-page">
    <template #actions>
      <OButton
        v-if="canManageSettings"
        variant="outline"
        size="icon-sm"
        icon-left="settings"
        :aria-label="t('aiObservability.promptManagement.settings')"
        data-test="prompts-settings"
        @click="settingsOpen = true"
      >
        <OTooltip :content="t('aiObservability.promptManagement.settings')" />
      </OButton>
      <OButton
        variant="primary"
        size="sm"
        data-test="prompt-new"
        :aria-label="
          promptDrafts.hasNew
            ? t('common.editorDraft.newDot', {
                label: t('aiObservability.promptManagement.newPrompt'),
              })
            : undefined
        "
        @click="openCreate"
      >
        {{ t("aiObservability.promptManagement.newPrompt") }}
        <EditorDraftDot
          v-if="promptDrafts.hasNew"
          :saved-at="promptDrafts.savedAt(null)"
          corner
          data-test="prompt-new-draft-dot"
        />
      </OButton>
    </template>
    <template #sidebar>
      <FolderList type="prompts" @update:active-folder-id="selectFolder" />
    </template>

    <div class="h-full min-h-0 overflow-hidden">
      <OTable
        :data="filteredPrompts"
        :columns="columns"
        row-key="entityId"
        :loading="promptQuery.isPending.value"
        :loading-reset-key="activeFolderId"
        :error="listError"
        :forbidden="forbiddenState(promptQuery.error.value)"
        :frame="false"
        :default-columns="false"
        :show-global-filter="false"
        show-index
        :page-size="20"
        :page-size-options="[20, 50, 100]"
        :enable-column-resize="true"
        :persist-columns="true"
        table-id="ai-prompt-list"
        class="h-full w-full"
        data-test="prompt-table"
        @row-click="(row) => openDetail(row)"
      >
        <template #toolbar>
          <div
            class="@container/prompt-toolbar flex min-w-0 flex-1 basis-80 flex-wrap items-center gap-2 gap-y-1.5 max-md:contents"
          >
            <OToggleGroup
              :model-value="statusFilter"
              type="single"
              mobile-dropdown
              data-test="prompt-status-filter"
              @update:model-value="(v) => v && (statusFilter = v as typeof statusFilter)"
            >
              <OToggleGroupItem
                v-for="option in statusOptions"
                :key="option.value"
                :value="option.value"
                size="sm"
                :data-test="`prompt-status-${option.value}`"
                >{{ option.label }}</OToggleGroupItem
              >
            </OToggleGroup>
            <div class="min-w-32 flex-1 md:basis-56">
              <OInput
                v-model="search"
                class="w-full"
                :placeholder="t('aiObservability.promptManagement.searchNameOrTag')"
                data-test="prompt-search"
              >
                <template #icon-left><OIcon name="search" size="sm" /></template>
                <template #icon-right>
                  <OToggleGroup
                    :model-value="folderScope"
                    type="single"
                    class="me-1 self-center"
                    data-test="prompt-folder-scope"
                    @update:model-value="(v) => v && (folderScope = v as typeof folderScope)"
                  >
                    <OToggleGroupItem
                      value="current"
                      size="xs"
                      icon-left="folder-outline"
                      data-test="prompt-folder-scope-current"
                      ><span class="max-md:hidden @max-[34rem]/prompt-toolbar:hidden">{{
                        t("aiObservability.promptManagement.thisFolder")
                      }}</span></OToggleGroupItem
                    >
                    <OToggleGroupItem
                      value="all"
                      size="xs"
                      icon-left="search"
                      data-test="prompt-folder-scope-all"
                      ><span class="max-md:hidden @max-[34rem]/prompt-toolbar:hidden">{{
                        t("aiObservability.promptManagement.allFolders")
                      }}</span></OToggleGroupItem
                    >
                  </OToggleGroup>
                </template>
              </OInput>
            </div>
          </div>
        </template>
        <template #toolbar-trailing>
          <AiRefreshControls
            shortcut-id="aiPromptsRefresh"
            data-test="prompt"
            :is-loading="refreshing || promptQuery.isFetching.value"
            :last-run-at="promptQuery.dataUpdatedAt.value"
            :cancellable="false"
            @refresh="refresh"
          />
        </template>

        <template #error="{ message }">
          <OEmptyState preset="load-error" :description="raw(message)" @action="refresh" />
        </template>
        <template #empty>
          <OEmptyState
            size="hero"
            :preset="orgHasNoPrompts ? 'no-prompts' : 'no-prompts-in-folder'"
            :filtered="hasFilters"
            data-test="prompt-empty-state"
            @action="(id) => (id === 'clear-filters' ? clearFilters() : openCreate())"
          />
        </template>
        <template #cell-name="{ row }">
          <span class="flex min-w-0 items-center gap-2">
            <OButton variant="ghost" size="xs" class="min-w-0" @click.stop="openDetail(row)"
              ><OTruncatedText>{{ row.name }}</OTruncatedText></OButton
            >
            <EditorDraftDot
              v-if="promptDrafts.ids.has(row.entityId)"
              :saved-at="promptDrafts.savedAt(row.entityId)"
              :data-test="`prompt-${row.entityId}-draft-dot`"
            />
          </span>
        </template>
        <template #cell-description="{ row }">
          <span class="text-text-body">{{ row.description || raw("—") }}</span>
        </template>
        <template #cell-tags="{ row }">
          <OTruncatedText
            v-if="row.tags.length"
            as="div"
            class="flex max-w-64 flex-wrap gap-1"
            :tooltip="raw(row.tags.join(', '))"
          >
            <OTag v-for="tag in row.tags" :key="tag" variant="default-soft" shape="rounded">{{
              tag
            }}</OTag>
          </OTruncatedText>
          <span v-else class="text-text-secondary">{{ raw("—") }}</span>
        </template>
        <template #cell-labels="{ row }">
          <OTruncatedText
            v-if="activeLabels(row).length"
            as="div"
            class="flex flex-wrap items-center gap-1"
            :tooltip="labelsText(row)"
          >
            <OTag
              v-for="label in activeLabels(row)"
              :key="label.name"
              :variant="protectedLabels.includes(label.name) ? 'amber-soft' : 'blue-soft'"
              shape="rounded"
            >
              <OIcon v-if="protectedLabels.includes(label.name)" name="lock" size="xs" />
              {{
                t("aiObservability.promptManagement.labelVersion", {
                  name: label.name,
                  version: label.version,
                })
              }}
            </OTag>
          </OTruncatedText>
          <span v-else class="text-text-secondary">{{ raw("—") }}</span>
        </template>
        <template #cell-latestVersion="{ row }">
          <span class="tabular-nums">{{
            t("aiObservability.promptManagement.versionNumber", { version: row.latestVersion })
          }}</span>
        </template>
        <template #cell-status="{ row }">
          <OTag :variant="row.status === 'active' ? 'success-soft' : 'default-soft'">{{
            statusLabel(row.status)
          }}</OTag>
        </template>
        <template #cell-updatedAt="{ row }">
          <OTimeCell :value="row.updatedAt" unit="ms" mode="relative" :empty-label="raw('—')" />
        </template>
        <template #cell-actions="{ row }">
          <ODropdown side="bottom" align="end" @click.stop>
            <template #trigger>
              <OButton variant="ghost" size="icon-xs" icon-left="more-vert">
                <OTooltip :content="t('aiObservability.promptManagement.promptActions')" />
              </OButton>
            </template>
            <ODropdownItem v-if="row.status === 'active'" @select="openEdit(row)">{{
              t("aiObservability.promptManagement.createNewVersion")
            }}</ODropdownItem>
            <ODropdownItem @select="openMove(row)">{{
              t("aiObservability.promptManagement.moveToFolder")
            }}</ODropdownItem>
            <ODropdownItem v-if="row.status === 'active'" @select="archive(row)">{{
              t("aiObservability.promptManagement.archive")
            }}</ODropdownItem>
          </ODropdown>
        </template>
      </OTable>
    </div>

    <PromptDetailDrawer
      :open="drawerOpen"
      :org-id="orgId"
      :prompt="selectedPrompt"
      :initial-version="routeVersion"
      :initial-tab="detailTab"
      :protected-labels="protectedLabels"
      :show-playground="!hidesOnlineEvalEntries(store.state.zoConfig)"
      @update:open="closeDetail"
      @updated="replacePrompt"
      @edit="openEditorForVersion"
      @open-playground="openPlayground"
      @create-experiment="createExperiment"
    >
      <template #traffic="{ version }">
        <PromptTrafficPanel
          v-if="version"
          :org-id="orgId"
          :prompt="selectedPrompt!"
          :version="version"
        />
      </template>
    </PromptDetailDrawer>

    <PromptSettingsDrawer
      v-if="canManageSettings"
      :open="settingsOpen"
      :org-id="orgId"
      @update:open="settingsOpen = $event"
      @updated="updateCachedSettings"
    />

    <ODialog
      :open="moveOpen"
      :title="t('aiObservability.promptManagement.movePrompt')"
      :primary-button-label="t('aiObservability.promptManagement.move')"
      :secondary-button-label="t('aiObservability.promptManagement.cancel')"
      :primary-button-disabled="!moveDestination || moveDestination === movingPrompt?.folderId"
      :primary-button-loading="updateMutation.isPending.value"
      @update:open="moveOpen = $event"
      @click:secondary="moveOpen = false"
      @click:primary="movePrompt"
    >
      <SelectFolderDropDown
        type="prompts"
        :active-folder-id="movingPrompt?.folderId ?? activeFolderId"
        :exclude-folder-id="movingPrompt?.folderId"
        @folder-selected="moveDestination = $event.value"
      />
      <p v-if="movingPrompt" class="text-text-secondary mt-3 text-xs">
        {{
          t("aiObservability.promptManagement.moveKeepsVersions", {
            count: movingPrompt.latestVersion,
          })
        }}
      </p>
    </ODialog>
  </OPageLayout>
</template>

<script setup lang="ts">
import { useShortcuts } from "@/lib/vue-shortcut-manager";
import { isInputFocused } from "@/utils/keyboardShortcuts";
import AiRefreshControls from "@/enterprise/components/AIObservability/AiRefreshControls.vue";
import { computed, ref, watch } from "vue";
import analytics from "@/services/product_analytics";
import { useMutation, useQuery, useQueryClient } from "@tanstack/vue-query";
import {
  llmPromptsQuery,
  promptSettingsQuery,
  updatePromptMutation,
  archivePromptMutation,
} from "@/services/llm-prompts.service.queries";
import { llmPromptKeys } from "@/services/llm-prompts.service.querykeys";
import { folderKeys } from "@/services/common.querykeys";
import { useRoute, useRouter } from "vue-router";
import { useStore } from "vuex";
import config from "@/aws-exports";
import FolderList from "@/components/common/sidebar/FolderList.vue";
import SelectFolderDropDown from "@/components/common/sidebar/SelectFolderDropDown.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import OTimeCell from "@/lib/core/Table/cells/OTimeCell.vue";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import OTag from "@/lib/core/Badge/OTag.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import OInput from "@/lib/forms/Input/OInput.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import { useConfirmDialog } from "@/composables/useConfirmDialog";
import { getFoldersListByType } from "@/utils/commons";
import { forbiddenState } from "@/utils/featureGate";
import llmPromptsService, {
  type Prompt,
  type PromptLabel,
  type PromptSettings,
  type PromptVersion,
} from "@/services/llm-prompts.service";
import { aiPromptEditorRoute, aiPromptsRoute } from "./promptRoutes";
import PromptDetailDrawer from "./PromptDetailDrawer.vue";
import PromptSettingsDrawer from "./PromptSettingsDrawer.vue";
import { raw, useI18nTyped } from "@/types/i18n";
import PromptTrafficPanel from "./PromptTrafficPanel.vue";
import { storePromptPlaygroundHandoff } from "./promptPlaygroundHandoff";
import { aiExperimentCreateRoute } from "@/enterprise/views/AIObservability/experimentRoutes";
import EditorDraftDot from "@/components/common/drafts/EditorDraftDot.vue";
import { useEditorDraftIds } from "@/composables/useEditorDraft";
import { deleteEditorDraftsFor } from "@/utils/drafts/editorDraftStore";
import { hidesOnlineEvalEntries } from "@/composables/shared/useOnlineEvalsGate";

const store = useStore();
const { t } = useI18nTyped();
const { confirm } = useConfirmDialog();
const route = useRoute();
const router = useRouter();
const queryClient = useQueryClient();
const refreshing = ref(false);
const activeFolderId = ref(String(route.query.folder ?? "default"));
const folderScope = ref<"current" | "all">("current");
const search = ref("");
const detailTab = ref("configuration");
const statusFilter = ref<"active" | "archived" | "all">("active");
const selectedPrompt = ref<Prompt | null>(null);
const drawerOpen = ref(false);
const settingsOpen = ref(false);
const moveOpen = ref(false);
const movingPrompt = ref<Prompt | null>(null);
const moveDestination = ref("");
const promptDrafts = useEditorDraftIds("prompt");

const orgId = computed(() =>
  String(store.state.selectedOrganization?.identifier ?? route.query.org_identifier ?? ""),
);
const promptQuery = useQuery(() => ({
  ...llmPromptsQuery(
    orgId.value,
    folderScope.value === "current" ? activeFolderId.value : undefined,
  ),
  enabled: Boolean(orgId.value),
}));
const settingsQuery = useQuery(() => ({
  ...promptSettingsQuery(orgId.value),
  enabled: Boolean(orgId.value),
}));
const prompts = computed(() => promptQuery.data.value ?? []);
const protectedLabels = computed(() => settingsQuery.data.value?.protectedLabels ?? ["production"]);
const listError = computed(() =>
  promptQuery.isError.value
    ? errorText(promptQuery.error.value, t("aiObservability.promptManagement.loadError"))
    : null,
);
const updateMutation = useMutation(() => updatePromptMutation(orgId.value));
const archiveMutation = useMutation(() => archivePromptMutation(orgId.value));
const routeVersion = computed(() => {
  const parsed = Number(route.query.version);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
});
const canManageSettings = computed(() => {
  if (config.isEnterprise !== "true" && config.isCloud !== "true") return true;
  const role = String(store.state.userInfo?.role ?? "").toLowerCase();
  return !role || role === "root" || role === "admin";
});
const filteredPrompts = computed(() => {
  const needle = search.value.trim().toLowerCase();
  return prompts.value.filter((prompt) => {
    if (folderScope.value === "current" && prompt.folderId !== activeFolderId.value) return false;
    if (statusFilter.value !== "all" && prompt.status !== statusFilter.value) return false;
    if (
      needle &&
      !prompt.name.toLowerCase().includes(needle) &&
      !prompt.description?.toLowerCase().includes(needle) &&
      !activeLabels(prompt).some((label) => label.name.toLowerCase().includes(needle)) &&
      !prompt.tags.some((value) => value.toLowerCase().includes(needle))
    )
      return false;
    return true;
  });
});

const hasFilters = computed(() => Boolean(search.value || statusFilter.value !== "active"));
const promptFolderCount = computed(() => {
  const folders: unknown = store.state.organizationData?.foldersByType?.prompts;
  return Array.isArray(folders) ? folders.length : null;
});
// An empty list proves the org has no prompts only when it spans every folder.
const orgHasNoPrompts = computed(
  () =>
    prompts.value.length === 0 && (folderScope.value === "all" || promptFolderCount.value === 1),
);
function clearFilters() {
  search.value = "";
  statusFilter.value = "active";
}
const statusOptions = computed(() => [
  { label: t("aiObservability.promptManagement.active"), value: "active" },
  { label: t("aiObservability.promptManagement.archived"), value: "archived" },
  { label: t("aiObservability.promptManagement.allStatuses"), value: "all" },
]);
const statusLabel = (status: Prompt["status"]) =>
  status === "active"
    ? t("aiObservability.promptManagement.active")
    : t("aiObservability.promptManagement.archived");
const columns: OTableColumnDef[] = [
  {
    id: "name",
    header: t("aiObservability.promptManagement.name"),
    accessorKey: "name",
    sortable: true,
    size: 180,
    minSize: 136,
    meta: { flex: true },
  },
  {
    id: "description",
    header: t("aiObservability.promptManagement.description"),
    accessorKey: "description",
    sortable: true,
    resizable: true,
    hideable: true,
    size: 280,
    minSize: 90,
    meta: { flex: true },
  },
  {
    id: "tags",
    hideable: true,
    header: t("aiObservability.promptManagement.tags"),
    accessorKey: "tags",
    size: 92,
  },
  {
    id: "labels",
    hideable: true,
    header: t("aiObservability.promptManagement.labels"),
    accessorKey: "labels",
    size: 132,
  },
  {
    id: "latestVersion",
    hideable: true,
    header: t("aiObservability.promptManagement.latest"),
    accessorKey: "latestVersion",
    sortable: true,
    size: 76,
  },
  {
    id: "status",
    hideable: true,
    header: t("aiObservability.promptManagement.status"),
    accessorKey: "status",
    sortable: true,
    size: 96,
  },
  {
    id: "updatedAt",
    hideable: true,
    header: t("aiObservability.promptManagement.updated"),
    accessorKey: "updatedAt",
    sortable: true,
    size: 100,
  },
  { id: "actions", isAction: true, header: raw(""), accessorKey: "entityId", size: 48 },
];

function activeLabels(prompt: Prompt): PromptLabel[] {
  return prompt.labels.filter((label) => label.version != null);
}
// The chips hold no separators in their text, so the cut-cell tooltip spells them out.
function labelsText(prompt: Prompt) {
  return raw(
    activeLabels(prompt)
      .map((label) =>
        t("aiObservability.promptManagement.labelVersion", {
          name: label.name,
          version: label.version,
        }),
      )
      .join(", "),
  );
}
function errorStatus(error: unknown): number | null {
  if (!error || typeof error !== "object" || !("response" in error)) return null;
  const response = error.response;
  if (!response || typeof response !== "object" || !("status" in response)) return null;
  return typeof response.status === "number" ? response.status : null;
}

function errorText(error: unknown, fallback: string): string {
  if (error && typeof error === "object" && "response" in error) {
    const response = error.response;
    if (response && typeof response === "object" && "data" in response) {
      const data = response.data;
      if (
        data &&
        typeof data === "object" &&
        "message" in data &&
        typeof data.message === "string"
      ) {
        return data.message;
      }
    }
  }
  return error instanceof Error ? error.message : fallback;
}

useShortcuts([
  {
    id: "aiPromptsRefresh",
    handler: () => {
      if (!isInputFocused()) refresh();
    },
  },
]);

async function refresh() {
  refreshing.value = true;
  try {
    await queryClient.invalidateQueries({ queryKey: folderKeys.list(orgId.value, "prompts") });
    await Promise.all([
      promptQuery.refetch(),
      settingsQuery.refetch(),
      getFoldersListByType(store, "prompts"),
    ]);
  } catch (error: unknown) {
    toast({
      variant: "error",
      message: raw(errorText(error, t("aiObservability.promptManagement.loadError"))),
    });
  } finally {
    refreshing.value = false;
  }
}

function updateCachedSettings(settings: PromptSettings) {
  queryClient.setQueryData(llmPromptKeys.settings(orgId.value), settings);
}

let selectionGeneration = 0;
async function syncSelection() {
  const generation = ++selectionGeneration;
  const selected = String(route.query.selected ?? "");
  if (!selected) {
    selectedPrompt.value = null;
    drawerOpen.value = false;
    return;
  }
  const cached = prompts.value.find((prompt) => prompt.entityId === selected);
  if (cached) {
    selectedPrompt.value = cached;
    drawerOpen.value = true;
    return;
  }
  if (promptQuery.isPending.value) return;
  try {
    // A deep link can point to a prompt missing from the cached list.
    const prompt = await llmPromptsService.get(orgId.value, selected);
    if (generation !== selectionGeneration) return;
    selectedPrompt.value = prompt;
    drawerOpen.value = true;
  } catch (error: unknown) {
    if (generation !== selectionGeneration) return;
    selectedPrompt.value = null;
    drawerOpen.value = false;
    toast({
      variant: "error",
      message: raw(errorText(error, t("aiObservability.promptManagement.loadError"))),
    });
  }
}

function selectFolder(folderId: string) {
  if (activeFolderId.value === (folderId || "default")) return;
  activeFolderId.value = folderId || "default";
  router.replace(
    aiPromptsRoute(orgId.value, {
      query: {
        ...route.query,
        folder: activeFolderId.value,
        selected: undefined,
        version: undefined,
      },
    }),
  );
}

function openDetail(prompt: Prompt, tab = "configuration") {
  detailTab.value = tab;
  selectedPrompt.value = prompt;
  drawerOpen.value = true;
  router.replace(
    aiPromptsRoute(orgId.value, {
      entityId: prompt.entityId,
      query: { ...route.query },
    }),
  );
}

function closeDetail(open: boolean) {
  drawerOpen.value = open;
  if (!open) {
    selectedPrompt.value = null;
    router.replace(
      aiPromptsRoute(orgId.value, {
        query: { ...route.query, selected: undefined, version: undefined },
      }),
    );
  }
}

function openCreate() {
  router.push(aiPromptEditorRoute(orgId.value, { folder: activeFolderId.value || "default" }));
}

function openEdit(prompt: Prompt) {
  router.push(
    aiPromptEditorRoute(orgId.value, { entityId: prompt.entityId, folder: prompt.folderId }),
  );
}

function openEditorForVersion(version: PromptVersion | null) {
  if (!selectedPrompt.value) return;
  router.push(
    aiPromptEditorRoute(orgId.value, {
      entityId: selectedPrompt.value.entityId,
      baseVersion: version?.version,
      folder: selectedPrompt.value.folderId,
    }),
  );
}

function replacePrompt(prompt: Prompt) {
  queryClient.setQueryData<Prompt[]>(llmPromptKeys.list(orgId.value), (entries = []) =>
    entries.some((entry) => entry.entityId === prompt.entityId)
      ? entries.map((entry) => (entry.entityId === prompt.entityId ? prompt : entry))
      : [prompt, ...entries],
  );
  if (selectedPrompt.value?.entityId === prompt.entityId) selectedPrompt.value = prompt;
}

function openMove(prompt: Prompt) {
  movingPrompt.value = prompt;
  moveDestination.value = "";
  moveOpen.value = true;
}

async function movePrompt() {
  if (!movingPrompt.value || !moveDestination.value || updateMutation.isPending.value) return;
  const versionCount = movingPrompt.value.latestVersion;
  const requestedOrg = orgId.value;
  try {
    const updated = await updateMutation.mutateAsync({
      entityId: movingPrompt.value.entityId,
      input: { folderId: moveDestination.value },
    });
    if (requestedOrg !== orgId.value) return;
    analytics.track("llm_prompt_moved");
    replacePrompt(updated);
    moveOpen.value = false;
    toast({
      variant: "success",
      message: t("aiObservability.promptManagement.moveSuccess", { count: versionCount }),
    });
  } catch (error: unknown) {
    toast({
      variant: "error",
      message: raw(errorText(error, t("aiObservability.promptManagement.moveError"))),
    });
  }
}

async function archive(prompt: Prompt) {
  const requestedOrg = orgId.value;
  if (
    !(await confirm({
      title: t("aiObservability.promptManagement.archivePrompt"),
      messageKeypath: "aiObservability.promptManagement.archivePromptConfirmMessage",
      messageName: prompt.name,
      confirmLabel: t("aiObservability.promptManagement.archive"),
      confirmVariant: "destructive",
    }))
  )
    return;
  if (requestedOrg !== orgId.value) return;
  try {
    const updated = await archiveMutation.mutateAsync(prompt.entityId);
    analytics.track("llm_prompt_archived");
    // An archived prompt takes no new versions, so its version draft can never be saved.
    deleteEditorDraftsFor({ kind: "prompt", org: requestedOrg, entityId: prompt.entityId });
    if (requestedOrg !== orgId.value) return;
    replacePrompt(updated);
    toast({ variant: "success", message: t("aiObservability.promptManagement.archiveSuccess") });
  } catch (error: unknown) {
    toast({
      variant: "error",
      message: raw(errorText(error, t("aiObservability.promptManagement.archiveError"))),
    });
  }
}

function openPlayground(version: PromptVersion) {
  const prompt = selectedPrompt.value;
  if (!prompt) return;
  if (!router.hasRoute("aiPlayground")) {
    toast({
      variant: "info",
      message: t("aiObservability.promptManagement.enterprisePlaygroundOnly"),
    });
    return;
  }
  storePromptPlaygroundHandoff({
    entityId: prompt.entityId,
    id: version.id,
    name: prompt.name,
    version: version.version,
    payload: version.payload,
    config: version.config,
    provenance: { type: "prompt", label: `${prompt.name}@v${version.version}` },
  });
  router.push({ name: "aiPlayground", query: { org_identifier: orgId.value, from: "prompt" } });
}

// Opens the create form on this version; the route exists only in enterprise builds.
function createExperiment(version: PromptVersion) {
  const prompt = selectedPrompt.value;
  if (!prompt || !router.hasRoute("aiExperimentCreate")) return;
  router.push(
    aiExperimentCreateRoute(orgId.value, {
      query: { prompt: prompt.entityId, prompt_version: String(version.version) },
    }),
  );
}

watch(
  orgId,
  () => {
    selectionGeneration++;
    selectedPrompt.value = null;
    drawerOpen.value = false;
    moveOpen.value = false;
    settingsOpen.value = false;
    clearFilters();
    void getFoldersListByType(store, "prompts").catch(() => null);
  },
  { immediate: true },
);
watch([() => route.query.selected, prompts], syncSelection, { immediate: true });
watch(
  () => settingsQuery.error.value,
  (error) => {
    if (error && errorStatus(error) !== 403)
      toast({
        variant: "error",
        message: raw(errorText(error, t("aiObservability.promptManagement.settingsLoadError"))),
      });
  },
);
</script>
