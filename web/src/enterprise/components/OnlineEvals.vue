<!-- Copyright 2026 OpenObserve Inc.

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version. -->

<template>
  <div
    class="text-text-body flex h-[calc(100vh-var(--navbar-height))] min-h-0 flex-col gap-2.5 px-2.5 pt-1 pb-2.5"
    :class="{ 'h-full! gap-0! p-0!': hideTabBar }"
    data-test="online-evals-page"
  >
    <!-- Full-page forms (jobs / scorers) -->
    <ScorerFormPage
      v-if="formPage?.entity === 'scorers'"
      :org-id="orgId"
      :mode="formPage.mode"
      :row="scorerFormRow"
      :scorer-type="pendingScorerType"
      :providers="providers"
      :score-configs="scoreConfigs"
      :score-config-versions="scoreConfigVersions"
      :is-refreshing-providers="isRefreshingProviders"
      @saved="handleSaved"
      @persisted="reloadLists()"
      @cancel="closeFormPage"
      @request-versions="(id) => ensureScoreConfigVersions(orgId, id)"
      @refresh-providers="refreshProviders"
    />
    <JobFormPage
      v-else-if="formPage?.entity === 'jobs'"
      :org-id="orgId"
      :mode="formPage.mode"
      :row="jobFormRow"
      :scorers="scorers"
      :focus-budget="route.query.section === 'budget'"
      @saved="handleSaved"
      @persisted="reloadLists()"
      @cancel="closeFormPage"
    />
    <ImportScoreConfig
      v-else-if="importingEntity === 'scoreConfigs'"
      :org-id="orgId"
      :existing-score-configs="scoreConfigs"
      @cancel="closeImport"
      @saved="handleImportSaved"
    />
    <ImportScorer
      v-else-if="importingEntity === 'scorers'"
      :org-id="orgId"
      :existing-scorers="scorers"
      :score-configs="scoreConfigs"
      :providers="providers"
      @cancel="closeImport"
      @saved="handleImportSaved"
    />

    <template v-else>
      <div
        v-if="!hideTabBar"
        class="online-evals__header bg-card-glass-bg flex min-h-17 shrink-0 items-center justify-between gap-4 px-4 py-2.5"
      >
        <div>
          <h1 class="text-text-heading m-0 font-semibold [letter-spacing:0] text-[var(--text-lg)]">
            {{ t("onlineEvals.title") }}
          </h1>
        </div>
      </div>

      <OPageHeader
        v-if="hideTabBar && embeddedHeader && activeTab !== 'quality'"
        :title="sectionHeader?.title ?? raw(embeddedHeader.title)"
        :icon="sectionHeader?.icon ?? embeddedHeader.icon"
        :tabs-below="hasTabs"
        class="border-border-default shrink-0 border-b"
      >
        <template v-if="hasTabs" #tabs><AiSectionTabs /></template>
        <template v-if="activeTab === 'scorers' || activeTab === 'scoreConfigs'" #actions>
          <ODropdown side="bottom" align="end">
            <template #trigger>
              <OButton
                variant="outline"
                size="sm"
                :data-test="`${activeTab}-import`"
                icon-left="file-import"
                icon-right="expand-more"
              >
                {{ t(`onlineEvals.${importI18nKey}.import.button`) }}
              </OButton>
            </template>
            <ODropdownItem
              :data-test="`${activeTab}-import-custom`"
              @select="activeTab === 'scorers' ? goToImportScorer() : goToImportScoreConfig()"
            >
              <div class="flex flex-col">
                <span>
                  {{ t(`onlineEvals.${importI18nKey}.import.customLabel`) }}
                </span>
                <span class="text-dropdown-item-text text-xs opacity-60">
                  {{ t(`onlineEvals.${importI18nKey}.import.customSubtitle`) }}
                </span>
              </div>
            </ODropdownItem>
            <ODropdownItem
              :data-test="`${activeTab}-import-library`"
              @select="activeTab === 'scorers' ? openScorerLibrary() : openScoreConfigLibrary()"
            >
              <div class="flex flex-col">
                <span>
                  {{ t(`onlineEvals.${importI18nKey}.import.libraryLabel`) }}
                </span>
                <span class="text-dropdown-item-text text-xs opacity-60">
                  {{ t(`onlineEvals.${importI18nKey}.import.librarySubtitle`) }}
                </span>
              </div>
            </ODropdownItem>
          </ODropdown>
          <OButton
            v-if="addButtonLabel"
            :data-test="`${activeTab}-list-add-btn`"
            variant="primary"
            size="sm"
            :aria-label="
              activeTab === 'scorers' && hasNewScorerDraft
                ? t('common.editorDraft.newDot', { label: addButtonLabel })
                : undefined
            "
            @click="openCreateDialog"
          >
            {{ addButtonLabel }}
            <EditorDraftDot
              v-if="activeTab === 'scorers' && hasNewScorerDraft"
              :saved-at="newScorerDraftSavedAt"
              corner
              data-test="scorers-list-add-draft-dot"
            />
          </OButton>
        </template>
        <template v-else-if="activeTab === 'jobs'" #actions>
          <OButton
            v-if="addButtonLabel"
            data-test="eval-job-list-add-btn"
            variant="primary"
            size="sm"
            :aria-label="
              jobDrafts.hasNew
                ? t('common.editorDraft.newDot', { label: addButtonLabel })
                : undefined
            "
            @click="openCreateDialog"
          >
            {{ addButtonLabel }}
            <EditorDraftDot
              v-if="jobDrafts.hasNew"
              :saved-at="jobDrafts.savedAt(null)"
              corner
              data-test="eval-job-list-add-draft-dot"
            />
          </OButton>
        </template>
      </OPageHeader>

      <!-- Quality draws its own page header, so an open config can take it over as the detail header. -->
      <AiCancelView
        v-if="activeTab === 'quality'"
        :is-loading="qualityBusy"
        :view-key="qualityViewKey"
        @refresh="onQualityRefresh"
      >
        <QualityPage
          :score-configs="scoreConfigs"
          :configs-loading="isLoading"
          :configs-forbidden="!!scoreConfigsForbidden"
          :date-window="qualityDateWindow"
          :agent-params="qualityAgentParams"
          :enabled="qualityScopeReady"
          :agent="qualityOneClickAgent"
          :agent-stream="qualityAgentStream"
          :create-forbidden="!!(scorersForbidden || scoreConfigsForbidden || jobsForbidden)"
          @status="(status) => (qualityStatus = status)"
          @created="reloadLists(true)"
        >
          <template #header-actions>
            <QualityRefreshControls
              :is-loading="qualityBusy"
              :last-run-at="qualityStatus.updatedAt"
              @refresh="onQualityRefresh"
              @cancel="cancelEvalReads"
            >
              <DateTime
                auto-apply
                menu-align="end"
                calendar-presets
                :default-type="qualitySelectedDate.valueType"
                :default-absolute-time="{
                  startTime: qualitySelectedDate.startTime ?? 0,
                  endTime: qualitySelectedDate.endTime ?? 0,
                }"
                :default-relative-time="qualitySelectedDate.relativeTimePeriod ?? ''"
                trigger-size="sm"
                class="h-8.5"
                data-test="quality-time-range-picker"
                @on:date-change="onQualityDateChange"
              />
            </QualityRefreshControls>
          </template>
          <template #filters>
            <AiScopeBar
              data-test="quality"
              :mode-toggle="false"
              class="!px-0 !py-0"
              :bordered="false"
              :show-stream="false"
              :filter-mode="qualityAgentPicked ? 'agent' : 'stream'"
              :active-stream="qualityStream"
              :stream-select-options="qualityStreamOptions"
              :streams-loaded="qualityScopeReady"
              :agents-loaded="qualityScopeReady"
              :selected-env="qualitySelectedEnv"
              :selected-agent-name="qualityAgentPicked ? qualitySelectedAgentName : ''"
              :selected-version="qualitySelectedVersion"
              @update:active-stream="(v: string) => (qualityStream = v)"
              @update:filter-mode="(m: string) => m === 'stream' && clearQualityAgent()"
              @update:selected-env="(v: string) => (qualitySelectedEnv = v)"
              @update:selected-version="(v: string) => (qualitySelectedVersion = v)"
            />
          </template>
        </QualityPage>
      </AiCancelView>

      <section
        v-else
        class="online-evals__content bg-card-glass-bg flex min-h-0 flex-1 flex-col overflow-hidden"
      >
        <OTabs
          v-if="!hideTabBar"
          :model-value="activeTab"
          bordered
          class="online-evals__tabs shrink-0 px-3.5"
          data-test="online-evals-tabs"
          @update:model-value="activeTab = $event as ActiveTab"
        >
          <OTab
            v-for="tab in tabs"
            :key="tab.value"
            :name="tab.value"
            :data-test="`online-evals-tab-${tab.value}`"
          >
            {{ tab.label }}
          </OTab>
        </OTabs>

        <div class="online-evals__body flex min-h-0 flex-1">
          <ScoreConfigList
            v-if="activeTab === 'scoreConfigs'"
            :forbidden="scoreConfigsForbidden"
            :rows="filteredRows as ScoreConfig[]"
            :all-score-configs="scoreConfigs"
            :last-run-at="listsLastRunAt"
            :refreshing="listsRefreshing"
            :scorers="scorers"
            :search="filterQuery"
            :loading="isLoading"
            :cancelled="cancelledLists.includes('scoreConfigs')"
            @update:search="filterQuery = $event"
            @create="openCreateDialog"
            @view="(row) => openViewDialog(row)"
            @edit="(row) => openEditDialog(row)"
            @delete="(row) => deleteRow(row)"
            @open-library="openScoreConfigLibrary"
            @import-custom="goToImportScoreConfig"
            @export="exportScoreConfigRow"
            @export-bulk="exportScoreConfigBulk"
            @refresh="reloadLists()"
            @cancel="cancelEvalReads"
          />
          <ScorerList
            v-else-if="activeTab === 'scorers'"
            :forbidden="scorersForbidden"
            :rows="filteredRows as Scorer[]"
            :all-scorers="scorers"
            :last-run-at="listsLastRunAt"
            :refreshing="listsRefreshing"
            :jobs="jobs"
            :score-configs="scoreConfigs"
            :providers="providers"
            :search="filterQuery"
            :loading="isLoading"
            :cancelled="cancelledLists.includes('scorers')"
            @update:search="filterQuery = $event"
            @create="openCreateDialog"
            @view="(row: Scorer) => openScorerView(row)"
            @edit="(row: Scorer) => openEditDialog(row)"
            @delete="(row: Scorer) => deleteRow(row)"
            @open-library="openScorerLibrary"
            @import-custom="goToImportScorer"
            @export="exportScorerRow"
            @export-bulk="exportScorerBulk"
            @add-provider="goToAddProvider"
            @refresh="reloadLists()"
            @cancel="cancelEvalReads"
          />
          <EvalJobList
            v-else-if="activeTab === 'jobs'"
            :forbidden="jobsForbidden"
            :rows="filteredRows as EvalJob[]"
            :search="filterQuery"
            :loading="isLoading"
            :cancelled="cancelledLists.includes('jobs')"
            :action-loading="jobsBulkDeleting"
            :last-run-at="listsLastRunAt"
            :refreshing="listsRefreshing"
            :pending-status-id="pendingJobStatusId"
            @update:search="filterQuery = $event"
            @create="openCreateDialog"
            @view="(row: EvalJob) => openJobView(row)"
            @edit="(row: EvalJob, section?: 'budget') => openEditDialog(row, section)"
            @activate="(row: EvalJob) => activateJob(row)"
            @pause="(row: EvalJob) => pauseJob(row)"
            @delete="(row: EvalJob) => deleteRow(row)"
            @delete-bulk="(ids: string[]) => deleteJobsBulk(ids)"
            @refresh="reloadLists()"
            @cancel="cancelEvalReads"
          />
        </div>
      </section>

      <!-- Kept mounted (no v-if) and driven by :open so ODialog can play its
           close animation on dismiss; a v-if would unmount it and cut it short. -->
      <ScorerTypeDialog
        :open="scorerTypeDialog"
        @update:open="
          (v: boolean) => {
            if (!v) closeScorerTypeDialog();
          }
        "
        @select="selectScorerType"
      />

      <ScoreConfigDialog
        v-if="dialog.open && activeTab === 'scoreConfigs'"
        :org-id="orgId"
        :mode="dialog.mode"
        :row="scoreConfigDialogRow"
        @saved="handleSaved"
        @cancel="closeDialog"
      />

      <ODrawer
        bleed
        v-model:open="showScoreConfigLibrary"
        side="right"
        size="lg"
        :title="t('onlineEvals.scoreConfig.import.libraryDrawerTitle')"
        :secondary-button-label="t('onlineEvals.buttons.cancel')"
        :primary-button-label="
          t('onlineEvals.importCount', { count: scoreConfigLibrarySelectedCount })
        "
        :primary-button-disabled="scoreConfigLibrarySelectedCount === 0"
        :primary-button-loading="scoreConfigLibraryImporting"
        data-test="score-config-library-drawer"
        @click:secondary="showScoreConfigLibrary = false"
        @click:primary="triggerScoreConfigLibraryImport"
      >
        <ScoreConfigLibrary
          ref="scoreConfigLibraryRef"
          :org-id="orgId"
          @update:selected-count="(n: number) => (scoreConfigLibrarySelectedCount = n)"
          @imported="handleScoreConfigLibraryImported"
        />
      </ODrawer>

      <ODrawer
        bleed
        v-model:open="showScorerLibrary"
        side="right"
        size="lg"
        :title="t('onlineEvals.scorer.import.libraryDrawerTitle')"
        :secondary-button-label="t('onlineEvals.buttons.cancel')"
        :primary-button-label="t('onlineEvals.importCount', { count: scorerLibrarySelectedCount })"
        :primary-button-disabled="scorerLibrarySelectedCount === 0"
        :primary-button-loading="scorerLibraryImporting"
        data-test="scorer-library-drawer"
        @click:secondary="showScorerLibrary = false"
        @click:primary="triggerScorerLibraryImport"
      >
        <ScorerLibrary
          ref="scorerLibraryRef"
          :org-id="orgId"
          :score-configs="scoreConfigs"
          :scorers="scorers"
          :providers="providers"
          @update:selected-count="(n: number) => (scorerLibrarySelectedCount = n)"
          @imported="handleScorerLibraryImported"
        />
      </ODrawer>

      <ScoreConfigDetail
        v-if="viewRow"
        :row="viewRow"
        :scorers="scorers"
        @close="closeViewDialog"
        @view-scorer="(row) => crossNavigateToScorer(row)"
      />

      <ScorerDetail
        v-if="scorerViewRow"
        :row="scorerViewRow"
        :providers="providers"
        :score-configs="scoreConfigs"
        :jobs="jobs"
        @close="closeScorerView"
        @view-job="(row) => crossNavigateToJob(row)"
      />

      <EvalJobDetail
        v-if="jobViewRow"
        :row="jobViewRow"
        :scorers="scorers"
        :score-configs="scoreConfigs"
        @close="closeJobView"
        @view-scorer="(row) => crossNavigateToScorer(row)"
      />

      <ConfirmDialog
        v-model="confirmDeleteOpen"
        :title="deleteDialogTitle"
        :message="deleteDialogMessage"
        :message-keypath="isBulkDelete ? undefined : 'onlineEvals.deleteConfirmMessage'"
        :message-name="pendingDeleteRow?.name ?? ''"
        ok-variant="destructive"
        @update:ok="performDelete"
        @update:cancel="cancelDelete"
      />
    </template>
  </div>
</template>

<script setup lang="ts">
import {
  setJobActiveMutation,
  deleteEvalEntityMutation,
} from "@/services/online-evals.service.queries";
import { useMutation, type Query } from "@tanstack/vue-query";
import { computed, nextTick, onBeforeMount, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { useStore } from "vuex";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { toast } from "@/lib/feedback/Toast/useToast";
import {
  type EvalJob,
  type ScoreConfig,
  type Scorer,
  type ScorerType,
} from "@/services/online-evals.service";
import { useOnlineEvalsData } from "./onlineEvals/composables/useOnlineEvalsData";
import { entityId } from "./onlineEvals/utils/evalEntity";
import { showError } from "./onlineEvals/utils/evalFormat";
import {
  buildCrossNavigationQuery,
  computeViewState,
  findRowById,
  parseTabFromRoute,
  rowIdOf as rowIdOfPure,
  type ActiveTab,
  type AnyRow,
  type FullPageEntity,
  type RowTab,
  type RowsByTab,
} from "./onlineEvals/utils/routeSync";
import ScoreConfigList from "./onlineEvals/ScoreConfigList.vue";
import ScorerList from "./onlineEvals/ScorerList.vue";
import EvalJobList from "./onlineEvals/EvalJobList.vue";
import QualityPage from "./onlineEvals/QualityPage.vue";
import ScorerTypeDialog from "./onlineEvals/forms/ScorerTypeDialog.vue";
import ScoreConfigDialog from "./onlineEvals/forms/ScoreConfigDialog.vue";
import ScoreConfigDetail from "./onlineEvals/forms/ScoreConfigDetail.vue";
import ScorerDetail from "./onlineEvals/forms/ScorerDetail.vue";
import EvalJobDetail from "./onlineEvals/forms/EvalJobDetail.vue";
import ScorerFormPage from "./onlineEvals/forms/ScorerFormPage.vue";
import JobFormPage from "./onlineEvals/forms/JobFormPage.vue";
import ConfirmDialog from "@/components/ConfirmDialog.vue";
import EditorDraftDot from "@/components/common/drafts/EditorDraftDot.vue";
import { useEditorDraftIds } from "@/composables/useEditorDraft";
import { deleteEditorDraftsFor, type EditorDraftKind } from "@/utils/drafts/editorDraftStore";
import ODrawer from "@/lib/overlay/Drawer/ODrawer.vue";
import ScoreConfigLibrary from "./onlineEvals/ScoreConfigLibrary.vue";
import ScorerLibrary from "./onlineEvals/ScorerLibrary.vue";
import ImportScoreConfig from "./onlineEvals/ImportScoreConfig.vue";
import ImportScorer from "./onlineEvals/ImportScorer.vue";
import OPageHeader from "@/lib/core/PageHeader/OPageHeader.vue";
import AiSectionTabs from "@/enterprise/components/AIObservability/AiSectionTabs.vue";
import { useAiSectionTabs } from "@/enterprise/components/AIObservability/aiSectionTabs";
import OTabs from "@/lib/navigation/Tabs/OTabs.vue";
import OTab from "@/lib/navigation/Tabs/OTab.vue";
import type { IconName } from "@/lib/core/Icon/OIcon.icons";
import OButton from "@/lib/core/Button/OButton.vue";
import QualityRefreshControls from "./onlineEvals/quality/QualityRefreshControls.vue";
import AiCancelView from "@/enterprise/components/AIObservability/AiCancelView.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import DateTime from "@/components/DateTime.vue";
import AiScopeBar from "@/enterprise/components/AIObservability/AiScopeBar.vue";
import { isUserStream } from "@/enterprise/composables/aiScopeOptions";
import { storedScope, useAgentScope } from "@/enterprise/composables/useAgentScope";
import type { DateWindow } from "./onlineEvals/composables/useQualityList";
import {
  agentParamsFor,
  qualityRangeFromQuery,
  qualityRangeQuery,
} from "./onlineEvals/utils/qualityFormat";
import { ALL_AGENTS_VALUE } from "@/plugins/traces/llmAgentFilter";
import {
  DEFAULT_AI_DATE_STATE,
  resolveAiDateWindow,
  useAiDateRange,
  type AiDateState,
} from "@/enterprise/composables/useAiDateRange";
import { genAiAgentsQuery } from "@/services/gen-ai-agent-mapping.queries";
import { queryClient } from "@/composables/query/queryClient";
import { onlineEvalKeys } from "@/services/online-evals.service.querykeys";
import { downloadFile } from "@/utils/dom";
import type { I18nKey } from "@/types/i18n";
import {
  bulkExportFileName as bulkExportScoreConfigFileName,
  exportScoreConfigFileName,
  stripScoreConfigForExport,
} from "./onlineEvals/utils/exportScoreConfig";
import {
  bulkExportFileName as bulkExportScorerFileName,
  exportScorerFileName,
  stripScorerForExport,
} from "./onlineEvals/utils/exportScorer";

// When embedded inside the AI Observability shell, the new secondary
// sidebar provides tab navigation — the component's own header + tab
// strip become redundant and should be suppressed.
withDefaults(defineProps<{ hideTabBar?: boolean }>(), { hideTabBar: false });

const store = useStore();
const route = useRoute();
const router = useRouter();
const { t } = useI18nTyped();
const { hasTabs, header: sectionHeader } = useAiSectionTabs();
const orgId = computed(() => store.state.selectedOrganization.identifier);

const activeTab = ref<ActiveTab>(parseTabFromRoute(route.query.tab));
const filterQuery = ref("");
const scorerTypeDialog = ref(false);
const pendingScorerType = ref<ScorerType>("llm_judge");
const formPage = ref<{
  entity: FullPageEntity;
  mode: "create" | "edit";
} | null>(null);

const dialog = ref<{
  open: boolean;
  mode: "create" | "edit";
  row: AnyRow | null;
}>({
  open: false,
  mode: "create",
  row: null,
});

const scorerFormRow = computed(() => dialog.value.row as Scorer | null);
const jobFormRow = computed(() => dialog.value.row as EvalJob | null);
const scoreConfigDialogRow = computed(() => dialog.value.row as ScoreConfig | null);

const viewRow = ref<ScoreConfig | null>(null);
const scorerViewRow = ref<Scorer | null>(null);
const jobViewRow = ref<EvalJob | null>(null);
const pendingJobStatusId = ref<string | null>(null);

const confirmDeleteOpen = ref(false);
const pendingDeleteRow = ref<AnyRow | null>(null);
const pendingDeleteTab = ref<ActiveTab | null>(null);
// Ids for a pending bulk delete (jobs tab). Non-empty => the confirm dialog and
// performDelete operate on the whole batch instead of a single `pendingDeleteRow`.
const pendingBulkDeleteIds = ref<string[]>([]);
const jobsBulkDeleting = ref(false);
const showScoreConfigLibrary = ref(false);
const scoreConfigLibrarySelectedCount = ref(0);
const scoreConfigLibraryImporting = ref(false);
const scoreConfigLibraryRef = ref<InstanceType<typeof ScoreConfigLibrary> | null>(null);
const showScorerLibrary = ref(false);
const scorerLibrarySelectedCount = ref(0);
const scorerLibraryImporting = ref(false);
const scorerLibraryRef = ref<InstanceType<typeof ScorerLibrary> | null>(null);
const importingEntity = ref<"scoreConfigs" | "scorers" | null>(null);

const jobDrafts = useEditorDraftIds("eval_job");
const scorerDrafts = useEditorDraftIds("eval_scorer");
const SCORER_TYPES: ScorerType[] = ["llm_judge", "remote"];
// A new scorer's draft is kept per type, so the button shows either type's draft.
const hasNewScorerDraft = computed(() =>
  SCORER_TYPES.some((type) => scorerDrafts.hasNewVariant(type)),
);
const newScorerDraftSavedAt = computed(() => {
  const times = SCORER_TYPES.flatMap((type) => scorerDrafts.savedAtVariant(type) ?? []);
  return times.length ? Math.max(...times) : null;
});
const DRAFT_KIND_BY_TAB: Partial<Record<ActiveTab, EditorDraftKind>> = {
  jobs: "eval_job",
  scorers: "eval_scorer",
};

const {
  jobs,
  scorers,
  scoreConfigs,
  scoreConfigVersions,
  providers,
  isLoading,
  jobsForbidden,
  scorersForbidden,
  scoreConfigsForbidden,
  loadAll,
  loadProviders,
  ensureScoreConfigVersions,
} = useOnlineEvalsData();

// The three list tabs load together, so one stamp serves all of them. Read back
// from the cache, not `Date.now()`: a cached read leaves the rows as old as the
// fetch that filled them, and the oldest list is what the rows on screen are.
const listsLastRunAt = ref<number | null>(null);
// Separate from `isLoading`, which only rises on a cold read: without it the
// refresh button never spins on a warm reload and a second click fires again.
const listsRefreshing = ref(false);
// Bumped by every reload and by Cancel, so a cancelled reload neither ends a newer one nor stamps its time.
let listsRun = 0;
// The list tabs whose first load a Cancel cut short.
const cancelledLists = ref<RowTab[]>([]);
const LIST_KEYS: Record<RowTab, (org: string) => readonly unknown[]> = {
  jobs: onlineEvalKeys.jobs,
  scorers: onlineEvalKeys.scorers,
  scoreConfigs: onlineEvalKeys.scoreConfigs,
};
const reloadLists = async (force = true) => {
  const mine = ++listsRun;
  cancelledLists.value = [];
  listsRefreshing.value = true;
  try {
    await loadAll(orgId.value, force);
  } finally {
    if (mine === listsRun) listsRefreshing.value = false;
  }
  if (mine !== listsRun) return;
  const org = orgId.value;
  const times = [
    onlineEvalKeys.scoreConfigs(org),
    onlineEvalKeys.scorers(org),
    onlineEvalKeys.jobs(org),
  ]
    .map((key) => queryClient.getQueryState(key)?.dataUpdatedAt)
    .filter((at): at is number => !!at);
  listsLastRunAt.value = times.length ? Math.min(...times) : Date.now();
};

const isRefreshingProviders = ref(false);

async function refreshProviders() {
  if (isRefreshingProviders.value) return;
  isRefreshingProviders.value = true;
  try {
    await loadProviders(orgId.value);
  } finally {
    isRefreshingProviders.value = false;
  }
}

const rowsByTab = computed<RowsByTab>(() => ({
  jobs: jobs.value,
  scorers: scorers.value,
  scoreConfigs: scoreConfigs.value,
}));

const filteredRows = computed<AnyRow[]>(() => {
  if (activeTab.value === "quality") return [];
  const query = filterQuery.value.trim().toLowerCase();
  const rows = rowsByTab.value[activeTab.value as RowTab];
  if (!query) return rows;

  return rows.filter((row) =>
    [row.name, (row as any).description || ""]
      .filter(Boolean)
      .some((value) => String(value).toLowerCase().includes(query)),
  );
});

const tabs = computed<Array<{ value: ActiveTab; label: I18nText; badge?: string }>>(() => [
  { value: "quality", label: t("onlineEvals.tabs.quality") },
  { value: "jobs", label: t("onlineEvals.tabs.jobs") },
  { value: "scorers", label: t("onlineEvals.tabs.scorers") },
  { value: "scoreConfigs", label: t("onlineEvals.tabs.scoreConfigs") },
]);

// Header chrome shown only when embedded in the AI Observability shell —
// mirrors the LLM Insights / Sessions pages so every section in the rail
// shares the same title strip. Title + icon track the active rail item.
const EMBEDDED_HEADER_META: Record<ActiveTab, { i18nKey: I18nKey; icon: IconName }> = {
  quality: {
    i18nKey: "aiObservability.nav.quality",
    icon: "star-rate",
  },
  jobs: {
    i18nKey: "aiObservability.nav.evalJobs",
    icon: "event",
  },
  scorers: {
    i18nKey: "aiObservability.nav.scorers",
    icon: "rule",
  },
  scoreConfigs: {
    i18nKey: "aiObservability.nav.scoreConfigs",
    icon: "tune",
  },
};

const embeddedHeader = computed<{ title: string; icon: IconName } | null>(() => {
  const meta = EMBEDDED_HEADER_META[activeTab.value];
  if (!meta) return null;
  return { title: t(meta.i18nKey), icon: meta.icon };
});

// Per-tab "create" button label for the embedded OPageHeader. Quality has
// no list-style create, so it returns an empty string and the button is
// suppressed via v-if.
const addButtonLabel = computed<string>(() => {
  switch (activeTab.value) {
    case "jobs":
      return t("onlineEvals.job.newButton");
    case "scorers":
      return t("onlineEvals.scorer.newButton");
    case "scoreConfigs":
      return t("onlineEvals.scoreConfig.newButton");
    default:
      return "";
  }
});

// Maps the active tab to the i18n namespace used by the import dropdown's
// label/subtitle keys — scorers + scoreConfigs share the same shape.
const importI18nKey = computed<"scorer" | "scoreConfig">(() =>
  activeTab.value === "scorers" ? "scorer" : "scoreConfig",
);

// ── Quality tab: the URL range, else the range shared by every AI page.
const { state: sharedAiDate } = useAiDateRange();
const qualitySelectedDate = ref<AiDateState>(
  qualityRangeFromQuery(route.query) ??
    (resolveAiDateWindow(sharedAiDate.value)
      ? { ...sharedAiDate.value }
      : { ...DEFAULT_AI_DATE_STATE }),
);

// The picker replays its range on mount; only a different selection moves the window.
function onQualityDateChange(value: AiDateState) {
  const current = qualitySelectedDate.value;
  if (value.valueType === "relative") {
    if (current.valueType === "relative" && current.relativeTimePeriod === value.relativeTimePeriod)
      return;
  } else if (
    current.valueType === "absolute" &&
    Math.abs(Number(value.startTime) - Number(current.startTime)) < 1_000_000 &&
    Math.abs(Number(value.endTime) - Number(current.endTime)) < 1_000_000
  ) {
    return;
  }
  qualitySelectedDate.value = {
    valueType: value.valueType,
    startTime: value.startTime ?? null,
    endTime: value.endTime ?? null,
    relativeTimePeriod: value.relativeTimePeriod ?? null,
  };
  sharedAiDate.value = { ...qualitySelectedDate.value };
}
const initialQualityWindow =
  resolveAiDateWindow(qualitySelectedDate.value) ?? resolveAiDateWindow(DEFAULT_AI_DATE_STATE)!;
const qualityDateWindow = ref<DateWindow>({
  startUs: initialQualityWindow.startTime,
  endUs: initialQualityWindow.endTime,
});
const qualityStream = ref(storedScope()?.stream ?? "");

// Env, Agent and Version start at "All"; the selection is local to the page and mirrored in the URL.
const {
  agents: qualityAgents,
  loadAgents: loadQualityAgentList,
  selectedEnv: qualitySelectedEnv,
  selectedAgentName: qualitySelectedAgentName,
  selectedVersion: qualitySelectedVersion,
  effectiveStream: qualityAgentStream,
} = useAgentScope({
  filterMode: ref<"stream" | "agent">("agent"),
  activeStream: qualityStream,
  orgId: () => orgId.value,
  getWindow: () => ({
    start: qualityDateWindow.value.startUs,
    end: qualityDateWindow.value.endUs,
  }),
  cascade: true,
  allOption: true,
  t,
});

const qualityAgentPicked = computed(
  () => !!qualitySelectedAgentName.value && qualitySelectedAgentName.value !== ALL_AGENTS_VALUE,
);

// Env is a filter of its own, so dropping the agent keeps it.
function clearQualityAgent() {
  qualitySelectedAgentName.value = ALL_AGENTS_VALUE;
  qualitySelectedVersion.value = ALL_AGENTS_VALUE;
}

// Streams the window's agents report on, busiest first.
const qualityStreamOptions = computed(() => {
  const latest = new Map<string, number>();
  for (const a of qualityAgents.value) {
    const name = a.source_stream ?? "";
    if (!isUserStream(name)) continue;
    latest.set(name, Math.max(latest.get(name) ?? 0, a.last_seen ?? 0));
  }
  return [...latest.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([name]) => ({ value: name, label: raw(name) }));
});

const qualityOneClickAgent = computed(() =>
  qualitySelectedAgentName.value && qualitySelectedAgentName.value !== ALL_AGENTS_VALUE
    ? qualitySelectedAgentName.value
    : null,
);

const qualityAgentParams = computed(() =>
  agentParamsFor(
    qualityAgents.value,
    qualitySelectedEnv.value,
    qualitySelectedAgentName.value,
    qualitySelectedVersion.value,
  ),
);

// Quality queries wait for the first agent list, so a deep-linked agent applies before the first request.
const qualityScopeReady = ref(false);
const qualityRefreshing = ref(false);
const qualityStatus = ref<{ updatedAt: number | null; fetching: boolean }>({
  updatedAt: null,
  fetching: false,
});
const qualityBusy = computed(() => qualityRefreshing.value || qualityStatus.value.fetching);
// A relative range moves on every Refresh, so its period, not its bounds, is the view; the hidden stream scopes no read.
const qualityViewKey = computed(() => {
  const date = qualitySelectedDate.value;
  return [
    date.valueType === "relative" ? date.relativeTimePeriod : [date.startTime, date.endTime],
    qualitySelectedEnv.value,
    qualitySelectedAgentName.value,
    qualitySelectedVersion.value,
  ];
});

// `?env=&type=agent&agent=&version=`, the same keys LLM Insights writes; old `?type=agent&agent=` links still apply.
function applyQualityScopeFromUrl() {
  const { env, type, agent, version } = route.query;
  if (typeof env === "string") qualitySelectedEnv.value = env;
  if (type === "agent" && typeof agent === "string") qualitySelectedAgentName.value = agent;
  if (typeof version === "string") qualitySelectedVersion.value = version;
}

// One writer for the scope levels and the range, so two replaces in one tick cannot drop each other's keys.
function syncQualityUrl() {
  // The route, not activeTab, decides: a link away from Quality may not have reached activeTab yet.
  if (parseTabFromRoute(route.query.tab) !== "quality") return;
  const query: Record<string, any> = { ...route.query };
  const params: Record<string, string | undefined> = {
    env: qualitySelectedEnv.value,
    agent: qualitySelectedAgentName.value,
    version: qualitySelectedVersion.value,
    ...qualityRangeQuery(qualitySelectedDate.value),
  };
  for (const [key, value] of Object.entries(params)) {
    if (value && value !== ALL_AGENTS_VALUE) query[key] = value;
    else delete query[key];
  }
  if (query.agent) query.type = "agent";
  else if (query.type === "agent") delete query.type;
  // Unchanged URLs are left alone, so this cannot race the page's own page and score replace.
  const sorted = (q: Record<string, unknown>) => JSON.stringify(Object.entries(q).sort());
  if (sorted(query) === sorted(route.query)) return;
  router.replace({ query }).catch(() => {});
}

async function loadQualityAgents(force = false) {
  const { startUs, endUs } = qualityDateWindow.value;
  if (!orgId.value) return;
  // Agents appear as they emit spans and no write expires the list, so a user refresh forces.
  if (force) {
    await queryClient.invalidateQueries({
      queryKey: genAiAgentsQuery(orgId.value, startUs, endUs).queryKey,
      exact: true,
      refetchType: "none",
    });
  }
  await loadQualityAgentList(startUs, endUs);
  if (!qualityScopeReady.value) {
    applyQualityScopeFromUrl();
    qualityScopeReady.value = true;
    syncQualityUrl();
  }
}

function syncQualityDateWindow() {
  const resolved = resolveAiDateWindow(qualitySelectedDate.value);
  if (resolved) qualityDateWindow.value = { startUs: resolved.startTime, endUs: resolved.endTime };
}

watch(qualitySelectedDate, () => {
  syncQualityDateWindow();
  if (qualityScopeReady.value) syncQualityUrl();
});

watch(
  () => [activeTab.value, orgId.value, qualityDateWindow.value] as const,
  ([tab]) => {
    if (tab === "quality" && !qualityRefreshing.value) void loadQualityAgents();
  },
  { immediate: true },
);

// The config key is watched too: Back to the list restores an entry written before a later Env/Agent/Version change.
watch(
  [qualitySelectedEnv, qualitySelectedAgentName, qualitySelectedVersion, () => route.query.config],
  () => {
    if (qualityScopeReady.value) syncQualityUrl();
  },
);

// Refresh moves a relative range to now and forces every read on the Quality view.
let qualityRun = 0;
async function onQualityRefresh() {
  if (qualityRefreshing.value) return;
  const mine = ++qualityRun;
  qualityRefreshing.value = true;
  const startedAt = Date.now();
  try {
    syncQualityDateWindow();
    await Promise.all([reloadLists(true), loadQualityAgents(true)]);
    if (mine !== qualityRun) return;
    // Once the moved window has reached the keys, expire every quality read the Refresh has not already fetched; the active ones refetch.
    await nextTick();
    await queryClient.invalidateQueries({
      queryKey: onlineEvalKeys.quality(orgId.value),
      predicate: (query: Query) =>
        query.state.dataUpdatedAt < startedAt && query.state.fetchStatus !== "fetching",
    });
  } finally {
    if (mine === qualityRun) qualityRefreshing.value = false;
  }
}

// Cancelled reads revert to the rows they had, so the view keeps what it showed.
function cancelEvalReads() {
  // A list with nothing cached never loaded, so its empty rows are not the org's.
  if (listsRefreshing.value) {
    const org = orgId.value;
    cancelledLists.value = (Object.keys(LIST_KEYS) as RowTab[]).filter(
      (tab) => queryClient.getQueryData(LIST_KEYS[tab](org)) === undefined,
    );
  }
  listsRun++;
  qualityRun++;
  listsRefreshing.value = false;
  qualityRefreshing.value = false;
  void queryClient.cancelQueries({ queryKey: onlineEvalKeys.all(orgId.value) });
}

const pendingDeleteLabel = computed(() => {
  const tab = pendingDeleteTab.value;
  if (!tab || tab === "quality") return t("onlineEvals.actions.delete");
  return t("onlineEvals.deleteTitle", {
    label: t(`onlineEvals.singular.${tab}`),
  });
});

const isBulkDelete = computed(() => pendingBulkDeleteIds.value.length > 0);

const deleteDialogTitle = computed(() =>
  isBulkDelete.value ? t("onlineEvals.job.deleteBulkTitle") : pendingDeleteLabel.value,
);

const deleteDialogMessage = computed(() =>
  isBulkDelete.value
    ? t("onlineEvals.job.deleteBulkConfirm", {
        count: pendingBulkDeleteIds.value.length,
      })
    : undefined,
);

watch(activeTab, (next) => {
  filterQuery.value = "";
  if (route.query.tab !== next) {
    router.replace({ query: { ...route.query, tab: next } }).catch(() => {});
  }
});

// React to back/forward navigation that changes ?tab=…
watch(
  () => route.query.tab,
  (next) => {
    const parsed = parseTabFromRoute(next);
    if (parsed !== activeTab.value) activeTab.value = parsed;
  },
);

onBeforeMount(async () => {
  // Mount reads the cache; only the refresh button and post-write reloads force.
  await reloadLists(false);
  syncFromRoute();
});

function rowIdOf(row: AnyRow): string {
  return rowIdOfPure(row, activeTab.value);
}

function pushRouteAction(extra: Record<string, string | undefined>) {
  const query: Record<string, any> = { ...route.query, tab: activeTab.value };
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete query[k];
    else query[k] = v;
  }
  router.push({ name: route.name as string, query }).catch(() => {});
}

function clearRouteAction() {
  const query: Record<string, any> = { ...route.query };
  delete query.action;
  delete query.id;
  delete query.scorer_type;
  delete query.section;
  router.replace({ name: route.name as string, query }).catch(() => {});
}

function openCreateDialog() {
  if (activeTab.value === "scorers") {
    pushRouteAction({ action: "add", id: undefined, scorer_type: undefined });
    return;
  }
  pushRouteAction({ action: "add", id: undefined });
}

function openEditDialog(row: AnyRow, section?: "budget") {
  viewRow.value = null;
  pushRouteAction({ action: "update", id: rowIdOf(row), section });
}

function closeDialog() {
  dialog.value = { open: false, mode: "create", row: null };
  clearRouteAction();
}

// All three "view" drawers push/clear the same `?action=view&id=<id>`
// URL params so refresh keeps the drawer open and the URL is shareable.
// The active tab in the route picks which entity is targeted.

function openViewDialog(row: ScoreConfig) {
  pushRouteAction({ action: "view", id: rowIdOf(row) });
}

function closeViewDialog() {
  viewRow.value = null;
  clearRouteAction();
}

function openScorerView(row: Scorer) {
  pushRouteAction({ action: "view", id: rowIdOf(row) });
}

function closeScorerView() {
  scorerViewRow.value = null;
  clearRouteAction();
}

function openJobView(row: EvalJob) {
  pushRouteAction({ action: "view", id: rowIdOf(row) });
}

function closeJobView() {
  jobViewRow.value = null;
  clearRouteAction();
}

/** Cross-navigation: from any detail drawer, jump to the detail drawer of a
 * different entity. Pushes `tab`, `action`, and `id` to the URL in one
 * router push so the activeTab watcher doesn't race against our query update
 * and overwrite the `action` / `id` params. The URL → state watcher then
 * syncs activeTab + opens the right drawer. */
function crossNavigateToScorer(row: Scorer) {
  const query = buildCrossNavigationQuery({ ...route.query }, "scorers", entityId(row));
  router.push({ name: route.name as string, query }).catch(() => {});
}

function crossNavigateToJob(row: EvalJob) {
  const query = buildCrossNavigationQuery({ ...route.query }, "jobs", String(row.id));
  router.push({ name: route.name as string, query }).catch(() => {});
}

const setJobActive = useMutation(() => setJobActiveMutation(orgId.value));
const deleteEvalEntity = useMutation(() => deleteEvalEntityMutation(orgId.value));

async function activateJob(row: EvalJob) {
  if (pendingJobStatusId.value !== null) return;
  pendingJobStatusId.value = row.id;
  try {
    await setJobActive.mutateAsync({ id: row.id, active: true });
    toast({
      variant: "success",
      message: t("onlineEvals.actions.activated"),
    });
    await reloadLists();
  } catch (err: any) {
    showError(err, t("onlineEvals.actions.activateError"));
  } finally {
    pendingJobStatusId.value = null;
  }
}

async function pauseJob(row: EvalJob) {
  if (pendingJobStatusId.value !== null) return;
  pendingJobStatusId.value = row.id;
  try {
    await setJobActive.mutateAsync({ id: row.id, active: false });
    toast({
      variant: "success",
      message: t("onlineEvals.actions.paused"),
    });
    await reloadLists();
  } catch (err: any) {
    showError(err, t("onlineEvals.actions.pauseError"));
  } finally {
    pendingJobStatusId.value = null;
  }
}

function closeFormPage() {
  formPage.value = null;
  dialog.value = { open: false, mode: "create", row: null };
  scorerTypeDialog.value = false;
  clearRouteAction();
}

function selectScorerType(type: ScorerType) {
  pushRouteAction({ action: "add", scorer_type: type });
}

function closeScorerTypeDialog() {
  scorerTypeDialog.value = false;
  clearRouteAction();
}

async function handleSaved() {
  formPage.value = null;
  dialog.value = { open: false, mode: "create", row: null };
  scorerTypeDialog.value = false;
  clearRouteAction();
  await reloadLists();
}

function goToImportScoreConfig() {
  importingEntity.value = "scoreConfigs";
}

function closeImport() {
  importingEntity.value = null;
}

async function handleImportSaved() {
  importingEntity.value = null;
  await reloadLists();
}

function openScoreConfigLibrary() {
  showScoreConfigLibrary.value = true;
}

async function triggerScoreConfigLibraryImport() {
  if (!scoreConfigLibraryRef.value) return;
  scoreConfigLibraryImporting.value = true;
  try {
    await scoreConfigLibraryRef.value.importSelected();
  } finally {
    scoreConfigLibraryImporting.value = false;
  }
}

async function handleScoreConfigLibraryImported() {
  showScoreConfigLibrary.value = false;
  await reloadLists();
}

function exportScoreConfigRow(row: ScoreConfig) {
  const payload = stripScoreConfigForExport(row);
  const ok = downloadFile(
    exportScoreConfigFileName(row),
    JSON.stringify(payload, null, 2),
    "application/json",
  );
  if (!ok) {
    toast({ variant: "error", message: t("toastMessages.components.failedToExportScoreConfig") });
  }
}

function goToImportScorer() {
  importingEntity.value = "scorers";
}

function goToAddProvider() {
  router.push({
    name: "llmProviders",
    query: { org_identifier: orgId.value, action: "add" },
  });
}

function openScorerLibrary() {
  showScorerLibrary.value = true;
}

async function triggerScorerLibraryImport() {
  if (!scorerLibraryRef.value) return;
  scorerLibraryImporting.value = true;
  try {
    await scorerLibraryRef.value.importSelected();
  } finally {
    scorerLibraryImporting.value = false;
  }
}

async function handleScorerLibraryImported() {
  showScorerLibrary.value = false;
  await reloadLists();
}

function exportScorerRow(row: Scorer) {
  const payload = stripScorerForExport(row, {
    scoreConfigs: scoreConfigs.value,
    providers: providers.value,
  });
  const ok = downloadFile(
    exportScorerFileName(row),
    JSON.stringify(payload, null, 2),
    "application/json",
  );
  if (!ok) {
    toast({ variant: "error", message: t("toastMessages.components.failedToExportScorer") });
  }
}

function exportScorerBulk(ids: string[]) {
  const selected = scorers.value.filter(
    (row) => ids.includes(entityId(row)) || ids.includes(row.id),
  );
  if (selected.length === 0) {
    toast({ variant: "warning", message: t("toastMessages.components.noScorersSelected") });
    return;
  }
  const payload = selected.map((row) =>
    stripScorerForExport(row, {
      scoreConfigs: scoreConfigs.value,
      providers: providers.value,
    }),
  );
  const ok = downloadFile(
    bulkExportScorerFileName(),
    JSON.stringify(payload, null, 2),
    "application/json",
  );
  if (ok) {
    toast({
      variant: "success",
      message: t("toastMessages.components.exportedScorer", {
        count: selected.length,
      }),
    });
  } else {
    toast({ variant: "error", message: t("toastMessages.components.failedToExportScorers") });
  }
}

function exportScoreConfigBulk(ids: string[]) {
  const selected = scoreConfigs.value.filter(
    (row) => ids.includes(entityId(row)) || ids.includes(row.id),
  );
  if (selected.length === 0) {
    toast({ variant: "warning", message: t("toastMessages.components.noScoreConfigsSelected") });
    return;
  }
  const payload = selected.map(stripScoreConfigForExport);
  const ok = downloadFile(
    bulkExportScoreConfigFileName(),
    JSON.stringify(payload, null, 2),
    "application/json",
  );
  if (ok) {
    toast({
      variant: "success",
      message: t("toastMessages.components.exportedScoreConfig", {
        count: selected.length,
      }),
    });
  } else {
    toast({ variant: "error", message: t("toastMessages.components.failedToExportScoreConfigs") });
  }
}

function syncFromRoute() {
  // Route is the source of truth — reset everything first.
  formPage.value = null;
  // The import wizard renders off local `importingEntity` (it isn't route-
  // driven), so it must be torn down here too — otherwise it stays stranded on
  // screen when the user navigates to another AI section.
  importingEntity.value = null;
  dialog.value = { open: false, mode: "create", row: null };
  scorerTypeDialog.value = false;
  viewRow.value = null;
  scorerViewRow.value = null;
  jobViewRow.value = null;

  const state = computeViewState(route.query, rowsByTab.value);

  switch (state.kind) {
    case "none":
      void dropDeletedItemDraft();
      return;
    case "viewScoreConfig":
      viewRow.value = state.row;
      return;
    case "viewScorer":
      scorerViewRow.value = state.row;
      return;
    case "viewJob":
      jobViewRow.value = state.row;
      return;
    case "scoreConfigCreate":
      dialog.value = { open: true, mode: "create", row: null };
      return;
    case "scoreConfigEdit":
      dialog.value = { open: true, mode: "edit", row: state.row };
      return;
    case "scorerTypeDialog":
      scorerTypeDialog.value = true;
      return;
    case "scorerFormCreate":
      pendingScorerType.value = state.scorerType;
      formPage.value = { entity: "scorers", mode: "create" };
      return;
    case "scorerFormEdit":
      dialog.value = { open: false, mode: "edit", row: state.row };
      formPage.value = { entity: "scorers", mode: "edit" };
      return;
    case "jobFormCreate":
      formPage.value = { entity: "jobs", mode: "create" };
      return;
    case "jobFormEdit":
      dialog.value = { open: false, mode: "edit", row: state.row };
      formPage.value = { entity: "jobs", mode: "edit" };
      return;
  }
}

watch(
  () => [route.query.action, route.query.id, route.query.scorer_type, route.query.tab],
  () => syncFromRoute(),
);

function dropDrafts(tab: ActiveTab, ids: string[]) {
  const kind = DRAFT_KIND_BY_TAB[tab];
  if (!kind) return;
  for (const id of ids) deleteEditorDraftsFor({ kind, org: orgId.value, entityId: id });
}

/** Opening the edit form of an item that is gone drops its draft and says so, once a fresh read of its list confirms it. */
async function dropDeletedItemDraft() {
  const { action, id, tab: tabQuery } = route.query;
  const tab = parseTabFromRoute(tabQuery);
  const kind = DRAFT_KIND_BY_TAB[tab];
  if (action !== "update" || typeof id !== "string" || !kind) return;
  const drafts = tab === "jobs" ? jobDrafts : scorerDrafts;
  if (!drafts.ids.has(id)) return;
  // The cached list may predate the item (made in another tab within its stale time).
  await reloadLists(true);
  if (route.query.action !== "update" || route.query.id !== id) return;
  if (findRowById(tab, id, rowsByTab.value)) {
    syncFromRoute();
    return;
  }
  const listKey =
    tab === "jobs" ? onlineEvalKeys.jobs(orgId.value) : onlineEvalKeys.scorers(orgId.value);
  if (queryClient.getQueryState(listKey)?.status !== "success") return;
  deleteEditorDraftsFor({ kind, org: orgId.value, entityId: id });
  toast({
    variant: "info",
    message: t("common.editorDraft.itemDeleted", {
      entity: t(`common.editorDraft.entities.${kind}`),
    }),
  });
}

function deleteRow(row: AnyRow) {
  pendingDeleteRow.value = row;
  pendingDeleteTab.value = activeTab.value;
  confirmDeleteOpen.value = true;
}

function deleteJobsBulk(ids: string[]) {
  if (ids.length === 0) return;
  pendingBulkDeleteIds.value = [...ids];
  pendingDeleteTab.value = "jobs";
  confirmDeleteOpen.value = true;
}

function cancelDelete() {
  confirmDeleteOpen.value = false;
  pendingDeleteRow.value = null;
  pendingDeleteTab.value = null;
  pendingBulkDeleteIds.value = [];
}

async function performDelete() {
  if (pendingBulkDeleteIds.value.length > 0) {
    await performBulkJobsDelete();
    return;
  }
  const row = pendingDeleteRow.value;
  const tab = pendingDeleteTab.value;
  if (!row || !tab) return;
  const singular = t(`onlineEvals.singular.${tab}`);
  try {
    const id =
      tab === "scoreConfigs"
        ? entityId(row as ScoreConfig)
        : tab === "scorers"
          ? entityId(row as Scorer)
          : (row as EvalJob).id;
    await deleteEvalEntity.mutateAsync({ tab, id });
    dropDrafts(tab, [id]);

    toast({
      variant: "success",
      message: t("onlineEvals.deleted", { label: singular }),
    });
    await reloadLists();
  } catch (err: any) {
    showError(err, t("onlineEvals.deleteError", { label: singular.toLowerCase() }));
  } finally {
    pendingDeleteRow.value = null;
    pendingDeleteTab.value = null;
  }
}

// Bulk-delete the selected eval jobs. Deletions run in parallel; if any fail we
// surface an error but still reload so the successfully deleted rows disappear.
async function performBulkJobsDelete() {
  const ids = [...pendingBulkDeleteIds.value];
  if (ids.length === 0) return;
  jobsBulkDeleting.value = true;
  try {
    const results = await Promise.allSettled(
      ids.map((id) => deleteEvalEntity.mutateAsync({ tab: "jobs", id })),
    );
    dropDrafts(
      "jobs",
      ids.filter((_, index) => results[index].status === "fulfilled"),
    );
    const failed = results.filter((r) => r.status === "rejected").length;
    if (failed > 0) {
      showError(
        (results.find((r) => r.status === "rejected") as PromiseRejectedResult)?.reason,
        t("onlineEvals.deleteError", {
          label: t("onlineEvals.singular.jobs").toLowerCase(),
        }),
      );
    } else {
      toast({
        variant: "success",
        message: t("onlineEvals.job.deletedBulk", { count: ids.length }),
      });
    }
    await reloadLists();
  } finally {
    pendingBulkDeleteIds.value = [];
    pendingDeleteTab.value = null;
    jobsBulkDeleting.value = false;
  }
}
</script>
