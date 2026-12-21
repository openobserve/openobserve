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
  <div data-test="report-list-page" class="h-full">
    <OPageLayout
      bleed
      :title="t('reports.header')"
      title-data-test="report-list-title"
      icon="description"
      :subtitle="t('reports.subtitle')"
      tabs-below
    >
      <template #header-tabs>
        <OTabs
          :model-value="activeTab"
          align="left"
          data-test="report-list-tabs"
          @change="onTabChange"
        >
          <OTab
            name="shared"
            data-test="tab-shared"
            :label="t('reports.scheduled')"
            icon="schedule"
          />
          <OTab name="cached" data-test="tab-cached" :label="t('reports.cached')" icon="database" />
          <OTab
            name="history"
            data-test="tab-history"
            :label="t('reports.history.tab')"
            icon="history"
          />
        </OTabs>
      </template>

      <template #actions>
        <AccessGatedButton
          resource="reports"
          read-resource="reportFolders"
          :forbidden="foldersForbidden"
          data-test="report-list-add-report-btn"
          variant="primary"
          size="sm"
          :aria-label="
            reportDrafts.hasNew
              ? t('common.editorDraft.newDot', { label: t('reports.add') })
              : undefined
          "
          @click="createNewReport"
        >
          {{ t(`reports.add`) }}
          <EditorDraftDot
            v-if="reportDrafts.hasNew"
            :saved-at="reportDrafts.savedAt(null)"
            corner
            data-test="report-list-add-report-draft-dot"
          />
        </AccessGatedButton>
      </template>

      <ReportHistory v-if="activeTab === 'history'" />

      <!-- Folder rail (fixed width) + table — matches the Alerts layout. -->
      <div
        v-else
        data-test="report-list-splitter"
        class="report-list-table flex min-h-0 flex-1 max-md:flex-col"
      >
        <!-- Left: folder list -->
        <div
          class="w-rail max-md:border-border-default h-full shrink-0 max-md:h-auto max-md:w-full max-md:border-b"
        >
          <div class="h-full">
            <FolderList type="reports" @update:activeFolderId="updateActiveFolderId" />
          </div>
        </div>

        <!-- Right: report table -->
        <div class="h-full min-w-0 flex-1 max-md:h-auto max-md:min-h-0">
          <div class="bg-card-glass-bg h-full">
            <OTable
              ref="oTableRef"
              data-test="report-list-table"
              :data="visibleRows"
              :columns="columns"
              row-key="report_id"
              :frame="false"
              :loading="isLoadingReports"
              :loading-reset-key="activeFolderId"
              :forbidden="forbidden"
              pagination="client"
              selection="multiple"
              v-model:selected-ids="selectedReportIds"
              class="h-full w-full"
              :show-global-filter="false"
              :enable-column-resize="true"
              :persist-columns="true"
              :default-columns="false"
              :page-size="pageSize"
              :current-page="currentPage"
              :sort-by="sortBy"
              :sort-order="sortOrder"
              @update:page-size="pageSize = $event"
              @update:current-page="currentPage = $event"
              @update:sort-by="sortBy = $event"
              @update:sort-order="sortOrder = $event"
              show-index
              table-id="reports-report-list"
              :column-visibility="{ next_run_at: false }"
              @row-click="openReport"
            >
              <!-- Toolbar: search (inline folder scope) + refresh -->
              <template #toolbar>
                <div
                  class="@container/report-toolbar flex min-w-0 flex-1 flex-wrap items-center gap-2 gap-y-1.5 max-md:contents"
                >
                  <!-- flex-1 is basis-0, so below lg the full-width basis is what wraps the input before its scope chips spill. -->
                  <div class="min-w-0 flex-1 max-lg:basis-full max-md:order-last">
                    <OInput
                      v-model="dynamicQueryModel"
                      :placeholder="
                        searchAcrossFolders ? t('dashboard.searchAcross') : t('reports.search')
                      "
                      :clearable="searchAcrossFolders"
                      @clear="clearSearch"
                      data-test="report-list-search-input"
                      class="w-full"
                    >
                      <template #icon-left>
                        <OIcon name="search" size="sm" />
                      </template>
                      <template #icon-right>
                        <OToggleGroup
                          :model-value="searchAcrossFolders ? 'all' : 'this'"
                          type="single"
                          class="me-1 self-center"
                          @update:model-value="(v) => (searchAcrossFolders = v === 'all')"
                        >
                          <OToggleGroupItem
                            value="this"
                            size="xs"
                            icon-left="folder-outline"
                            data-test="report-list-search-scope-current"
                            :title="t('reports.searchThisFolderTitle')"
                            ><span class="max-md:hidden @max-[34rem]/report-toolbar:hidden">{{
                              t("reports.searchThisFolder")
                            }}</span></OToggleGroupItem
                          >
                          <OToggleGroupItem
                            value="all"
                            size="xs"
                            icon-left="search"
                            data-test="report-list-search-across-folders-toggle"
                            :title="t('reports.searchAllFoldersTitle')"
                            ><span class="max-md:hidden @max-[34rem]/report-toolbar:hidden">{{
                              t("reports.searchAllFolders")
                            }}</span></OToggleGroupItem
                          >
                        </OToggleGroup>
                      </template>
                    </OInput>
                  </div>
                </div>
              </template>
              <template #toolbar-trailing>
                <ORefreshButton
                  layout="inline"
                  variant="outline"
                  :last-run-at="lastUpdatedAt"
                  :loading="fetching"
                  shortcut-id="reportsRefresh"
                  data-test="report-list-refresh-btn"
                  @click="refreshReports"
                />
              </template>
              <template #empty>
                <OEmptyState
                  size="hero"
                  preset="no-reports"
                  :filtered="!!(filterQuery || searchQuery)"
                  @action="
                    (id) =>
                      id === 'clear-filters'
                        ? ((filterQuery = ''), (searchQuery = ''))
                        : createNewReport()
                  "
                />
              </template>

              <!-- Name column: badges for type/preview -->
              <template #cell-name="{ row }">
                <div class="flex min-w-0 items-center">
                  <div class="flex min-w-0 items-center gap-2">
                    <OTruncatedText :data-test="`report-list-name-cell-${row.name}`">{{
                      row.name
                    }}</OTruncatedText>
                    <EditorDraftDot
                      v-if="reportDrafts.ids.has(rowDraftId(row))"
                      :saved-at="reportDrafts.savedAt(rowDraftId(row))"
                      :data-test="`report-list-${row.name}-draft-dot`"
                    />
                  </div>
                  <OTag
                    v-if="row.dashboards?.[0]?.report_type === 'png'"
                    type="reportTag"
                    value="png"
                    class="ms-1 shrink-0"
                  />
                  <OTag
                    v-if="row.imagePreview"
                    type="reportTag"
                    value="preview"
                    class="ms-1 shrink-0"
                  />
                </div>
              </template>

              <!-- Owner column -->
              <template #cell-owner="{ row }">
                <OUserCell :value="row.owner" />
              </template>

              <!-- Folder column -->
              <template #cell-folder_name="{ row }">
                {{ row.folder_name || t("common.defaultLabel") }}
              </template>

              <!-- Last run: outcome chip, then when it ended -->
              <template #cell-last_run="{ row }">
                <span class="inline-flex" :data-test="`report-list-${row.name}-last-run`">
                  <OTag type="reportRunStatus" :value="row.last_run_chip" />
                  <OTooltip :content="lastRunTooltip(row)" />
                </span>
              </template>
              <template #cell-last_run_at="{ row }">
                <OTimeCell
                  :value="row.last_run_at"
                  unit="us"
                  mode="relative"
                  :timezone="store.state.timezone"
                />
              </template>
              <template #cell-next_run_at="{ row }">
                <OTag v-if="!row.enabled" type="reportRunStatus" value="paused" />
                <OTimeCell
                  v-else
                  :value="row.next_run_at"
                  unit="us"
                  mode="absolute"
                  :timezone="store.state.timezone"
                />
              </template>

              <!-- Actions column -->
              <template #cell-actions="{ row }">
                <!-- Enable/disable toggle -->
                <div
                  v-if="reportsStateLoadingMap[row.report_id]"
                  data-test="report-list-toggle-report-state-loader"
                  style="display: inline-block; width: 2.07125rem"
                  class="flex h-auto items-center justify-center"
                >
                  <OSpinner size="xs" />
                </div>
                <OButton
                  v-else
                  :data-test="`report-list-${row.name}-pause-start-report`"
                  :data-row-action="row.enabled ? 'pause' : 'resume'"
                  :variant="row.enabled ? 'ghost-destructive' : 'ghost'"
                  size="icon-xs-sq"
                  :icon-left="row.enabled ? 'pause' : 'play-arrow'"
                  :title="row.enabled ? t('alerts.pause') : t('alerts.start')"
                  class="max-md:hidden"
                  @click.stop="toggleReportState(row)"
                />

                <!-- Run now: send, never play — Resume already uses the triangle -->
                <OButton
                  :data-test="`report-list-${row.name}-run-now`"
                  data-row-action="run-now"
                  icon-left="send"
                  variant="ghost"
                  size="icon-xs-sq"
                  :loading="runningReportId === row.report_id"
                  :disabled="!!runningReportId"
                  :title="t('reports.history.runNow')"
                  class="max-md:hidden"
                  @click.stop="openRunNow(row)"
                />

                <!-- Edit -->
                <OButton
                  :data-test="`report-list-${row.name}-edit-report`"
                  data-row-action="edit"
                  icon-left="edit"
                  variant="ghost"
                  size="icon-xs-sq"
                  :title="t('alerts.edit')"
                  class="max-md:hidden"
                  @click.stop="editReport(row)"
                />

                <!-- Move to folder -->
                <OButton
                  :data-test="`report-list-${row.name}-move-report`"
                  icon-left="drive-file-move"
                  variant="ghost"
                  size="icon-xs-sq"
                  :title="t('reports.moveToFolder')"
                  class="max-md:hidden"
                  @click.stop="openMoveDialog(row)"
                />

                <!-- Delete -->
                <OButton
                  :data-test="`report-list-${row.name}-delete-report`"
                  data-row-action="delete"
                  icon-left="delete"
                  variant="ghost-destructive"
                  size="icon-xs-sq"
                  :title="t('alerts.delete')"
                  class="max-md:hidden"
                  @click.stop="confirmDeleteReport(row)"
                />

                <ODropdown side="bottom" align="end">
                  <template #trigger>
                    <OButton
                      icon-left="more-vert"
                      :title="t('dashboard.moreActions')"
                      variant="ghost"
                      size="icon-xs-sq"
                      class="md:hidden"
                      data-test="report-list-row-more-actions"
                      @click.stop
                    />
                  </template>
                  <ODropdownItem
                    v-if="!reportsStateLoadingMap[row.report_id]"
                    :icon-left="row.enabled ? 'pause' : 'play-arrow'"
                    class="md:hidden"
                    :data-test="`report-list-${row.name}-pause-start-report-menu`"
                    @select="toggleReportState(row)"
                  >
                    <span>{{ row.enabled ? t("alerts.pause") : t("alerts.start") }}</span>
                  </ODropdownItem>
                  <ODropdownItem
                    icon-left="send"
                    class="md:hidden"
                    :data-test="`report-list-${row.name}-run-now-menu`"
                    :disabled="!!runningReportId"
                    @select="openRunNow(row)"
                  >
                    <span>{{ t("reports.history.runNow") }}</span>
                  </ODropdownItem>
                  <ODropdownItem
                    icon-left="edit"
                    class="md:hidden"
                    :data-test="`report-list-${row.name}-edit-report-menu`"
                    @select="editReport(row)"
                  >
                    <span>{{ t("alerts.edit") }}</span>
                  </ODropdownItem>
                  <ODropdownItem
                    icon-left="drive-file-move"
                    class="md:hidden"
                    :data-test="`report-list-${row.name}-move-report-menu`"
                    @select="openMoveDialog(row)"
                  >
                    <span>{{ t("reports.moveToFolder") }}</span>
                  </ODropdownItem>
                  <ODropdownItem
                    icon-left="delete"
                    variant="destructive"
                    class="md:hidden"
                    :data-test="`report-list-${row.name}-delete-report-menu`"
                    @select="confirmDeleteReport(row)"
                  >
                    <span>{{ t("alerts.delete") }}</span>
                  </ODropdownItem>
                </ODropdown>
              </template>

              <template #selection-actions>
                <OButton
                  data-test="report-list-move-reports-btn"
                  icon-left="drive-file-move"
                  variant="outline"
                  size="sm"
                  @click="moveMultipleReports"
                >
                  {{ t("common.move") }}
                </OButton>
                <OButton
                  data-test="report-list-delete-reports-btn"
                  icon-left="delete"
                  variant="outline-destructive"
                  size="sm"
                  :loading="bulkDeleteLoading"
                  @click="openBulkDeleteDialog"
                >
                  {{ t("common.delete") }}
                </OButton>
              </template>
            </OTable>
          </div>
        </div>
      </div>
    </OPageLayout>

    <!-- Single delete confirm -->
    <ConfirmDialog
      v-model="deleteDialog.show"
      :title="deleteDialog.title"
      message-keypath="reports.deleteReportNamedMessage"
      :message-name="deleteDialog.data?.name"
      ok-variant="destructive"
      @update:ok="deleteReport"
      @update:cancel="deleteDialog.show = false"
    />

    <!-- Bulk delete confirm -->
    <ConfirmDialog
      v-model="confirmBulkDelete"
      :title="t('reports.deleteReportsTitle')"
      :message="t('reports.deleteReportsMsg', { count: selectedReports.length })"
      ok-variant="destructive"
      @update:ok="bulkDeleteReports"
      @update:cancel="confirmBulkDelete = false"
    />

    <ReportRunNowDialog
      v-if="runNowRow"
      v-model:open="runNowOpen"
      :report-id="runNowRow.report_id"
      :report-name="runNowRow.name"
      :last-run-status="runNowRow.last_run_status"
      :last-run-error="runNowRow.last_run_error"
      :folder-id="runNowRow.folder_id || activeFolderId"
      @update:running="(r) => (runningReportId = r ? runNowRow!.report_id : '')"
      @ran="refreshReports"
    />

    <!-- Move to folder dialog -->
    <MoveAcrossFolders
      v-model:open="showMoveDialog"
      :activeFolderId="activeFolderToMove"
      :moduleId="reportIdsToMove"
      type="reports"
      @updated="onMoveUpdated"
      data-test="report-move-to-another-folder-dialog"
    />
  </div>
</template>

<script setup lang="ts">
import { useOrgId } from "@/composables/query/useOrgId";
import { useListViewState } from "@/composables/useListViewState";
import type { ReportListFilters } from "@/services/reports";
import { useQuery } from "@tanstack/vue-query";
import { reportsQuery } from "@/services/reports.queries";
import { reportKeys } from "@/services/reports.querykeys";
import { queryClient } from "@/composables/query/queryClient";
import { ref, onBeforeMount, computed, watch, defineAsyncComponent, nextTick } from "vue";
import type { Ref } from "vue";
import { useStore } from "vuex";
import { useRouter } from "vue-router";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import ConfirmDialog from "@/components/ConfirmDialog.vue";
import EditorDraftDot from "@/components/common/drafts/EditorDraftDot.vue";
import { useEditorDraftIds } from "@/composables/useEditorDraft";
import { deleteEditorDraftsFor } from "@/utils/drafts/editorDraftStore";
import { reportDraftId } from "@/components/reports/reportDraft";
import FolderList from "@/components/common/sidebar/FolderList.vue";
import { convertUnixToDateFormat } from "@/utils/date";
import OTable from "@/lib/core/Table/OTable.vue";
import OTimeCell from "@/lib/core/Table/cells/OTimeCell.vue";
import OUserCell from "@/lib/core/Table/cells/OUserCell.vue";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import { useI18nTyped, raw } from "@/types/i18n";
import reports from "@/services/reports";
import { debounce } from "lodash-es";
import ReportHistory from "@/components/reports/ReportHistory.vue";
import ReportRunNowDialog from "@/components/reports/ReportRunNowDialog.vue";
import OTabs from "@/lib/navigation/Tabs/OTabs.vue";
import OTab from "@/lib/navigation/Tabs/OTab.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import { isCachedReport, lastRunChip } from "@/utils/reports/reportRun";
import { useReo } from "@/services/reodotdev_analytics";
import { getFoldersListByType } from "@/utils/commons";
import OButton from "@/lib/core/Button/OButton.vue";
import AccessGatedButton from "@/components/access/AccessGatedButton.vue";
import ORefreshButton from "@/lib/core/RefreshButton/ORefreshButton.vue";
import OInput from "@/lib/forms/Input/OInput.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import { COL } from "@/lib/core/Table/OTable.types";
import { useShortcuts } from "@/lib/vue-shortcut-manager";
import { focusSearchInput, isInputFocused } from "@/utils/keyboardShortcuts";
import { forbiddenState, type ForbiddenState } from "@/utils/featureGate";

const MoveAcrossFolders = defineAsyncComponent(
  () => import("@/components/common/sidebar/MoveAcrossFolders.vue"),
);

const { t } = useI18nTyped();
const router = useRouter();
const { track } = useReo();
const store = useStore();

// ── Folder state ──────────────────────────────────────────────────────────────
const activeFolderId = ref<string>((router.currentRoute.value.query.folder as string) ?? "default");
const savedView = useListViewState("reports", {
  filterQuery: "",
  searchQuery: "",
  searchAcrossFolders: false,
  sortBy: "",
  sortOrder: "asc" as "asc" | "desc",
  pageSize: 20,
  currentPage: 1,
});
const searchAcrossFolders = ref(savedView.searchAcrossFolders);

const showMoveDialog = ref(false);
const activeFolderToMove = ref("default");
const reportIdsToMove = ref<string[]>([]);

// ── Report list state ─────────────────────────────────────────────────────────
const reportsTableRows: Ref<any[]> = ref([]);
const staticReportsList: Ref<any[]> = ref([]);
// Start in the loading state so the table shows the skeleton on first render
// instead of briefly flashing the empty state before the fetch completes.
// What the current read is aimed at. Held reactively so the query key forks on
// a folder/tab/search change — which is also what makes the old "is this
// response stale?" guard unnecessary: a late response lands under its own key
// and can no longer render into the current view.
const orgIdForReports = useOrgId();
const readFilters = ref<ReportListFilters>({
  folder: undefined,
  isCache: false,
  nameQuery: undefined,
});
const readNameQuery = ref<string | undefined>(undefined);

const hasRequestedReports = ref(false);

const reportsList = useQuery(() =>
  Object.assign(reportsQuery(orgIdForReports.value, readFilters.value), {
    enabled: hasRequestedReports.value && !!orgIdForReports.value,
  }),
);

// A 403 lands in the query's error rather than a loader's catch, so derive the no-access state from it.
const forbidden = computed(() => {
  const e: any = reportsList.error.value;
  return forbiddenState(e) || e?.status === 403;
});
// A refused single folder only empties that table; New follows the folder list, since another folder may accept a create.
const foldersForbidden = ref<ForbiddenState>(false);

const isLoadingReports = ref(true);
const fetching = reportsList.isFetching;
const lastUpdatedAt = reportsList.dataUpdatedAt;
type ListTab = "shared" | "cached" | "history";
const activeTab = computed<ListTab>(() => {
  const tab = router.currentRoute.value.query.tab;
  return tab === "cached" || tab === "history" ? tab : "shared";
});
const filterQuery = ref(savedView.filterQuery); // client-side filter within current folder
const searchQuery = ref(savedView.searchQuery); // API search across all folders
const sortBy = ref<string>(savedView.sortBy);
const sortOrder = ref<"asc" | "desc">(savedView.sortOrder);
const pageSize = ref<number>(savedView.pageSize);
const currentPage = ref<number>(savedView.currentPage);
const oTableRef = ref<any>(null);

watch(
  [
    activeTab,
    filterQuery,
    searchQuery,
    searchAcrossFolders,
    sortBy,
    sortOrder,
    pageSize,
    currentPage,
  ],
  () => {
    Object.assign(savedView, {
      filterQuery: filterQuery.value,
      searchQuery: searchQuery.value,
      searchAcrossFolders: searchAcrossFolders.value,
      sortBy: sortBy.value,
      sortOrder: sortOrder.value,
      pageSize: pageSize.value,
      currentPage: currentPage.value,
    });
  },
);

// A tab switch starts a new dataset; the stored page must not carry over.
watch(activeTab, () => {
  currentPage.value = 1;
});

// setTimeout(0) runs after TanStack's deferred auto-reset on the first data load, so the restored page wins.
watch(
  isLoadingReports,
  (isLoading) => {
    if (isLoading) return;
    setTimeout(() => {
      (oTableRef.value as any)?.restorePage?.(currentPage.value);
    }, 0);
  },
  { once: true },
);
const cachedFolderReports = ref<any[]>([]); // current folder's reports before cross-folder search
let folderRowsCached = false;

const dynamicQueryModel = computed({
  get() {
    return searchAcrossFolders.value ? searchQuery.value : filterQuery.value;
  },
  set(value: string) {
    if (searchAcrossFolders.value) searchQuery.value = value;
    else filterQuery.value = value;
  },
});

const selectedReportIds = ref<string[]>([]);
const selectedReports = computed({
  get: () =>
    (reportsTableRows.value || []).filter((row: any) =>
      selectedReportIds.value.includes(row.report_id),
    ),
  set: (val) => {
    selectedReportIds.value = val.map((row: any) => row.report_id);
  },
});
const reportsStateLoadingMap: Ref<{ [key: string]: boolean }> = ref({});

const onTabChange = (name: string | number) => {
  if (name === activeTab.value) return;
  const { tab: _tab, report_id: _id, run: _run, ...rest } = router.currentRoute.value.query;
  router.push({ query: name === "shared" ? rest : { ...rest, tab: String(name) } });
};

watch(activeTab, (tab) => {
  if (tab === "history") return;
  invalidateFolderCache(activeFolderId.value, true);
  loadReports(activeFolderId.value);
});

const runNowOpen = ref(false);
const runNowRow = ref<any>(null);
const runningReportId = ref("");

const openRunNow = (row: any) => {
  runNowRow.value = row;
  runNowOpen.value = true;
};

const openReport = (row: any) =>
  router.push({
    name: "reportDetail",
    params: { report_id: row.report_id },
    query: {
      org_identifier: store.state.selectedOrganization.identifier,
      folder: row.folder_id || activeFolderId.value,
    },
  });

const lastRunTooltip = (row: any) => {
  if (row.last_run_chip === "overdue" && row.next_run_at) {
    return t("reports.history.overdueTooltip", {
      time: raw(convertUnixToDateFormat(row.next_run_at)),
    });
  }
  if (row.last_run_status === "error" || row.last_run_status === "skipped") {
    return raw(row.last_run_error) || t("reports.history.noErrorText");
  }
  if (row.last_run_chip === "succeeded") return t("reports.history.acceptedTooltip");
  if (row.last_run_chip === "cached") return t("reports.history.cachedTooltip");
  return t("reports.history.unrecordedTooltip");
};

const deleteDialog = ref({
  show: false,
  title: t("reports.deleteReportTitle"),
  data: null as { report_id: string; name: string; folder_id?: string } | null,
});
const confirmBulkDelete = ref<boolean>(false);
const bulkDeleteLoading = ref<boolean>(false);

const columns = computed<OTableColumnDef[]>(() => {
  const base: OTableColumnDef[] = [
    {
      id: "name",
      header: t("alerts.name"),
      accessorKey: "name",
      cell: " ",
      sortable: true,
      resizable: true,
      hideable: true,
      size: COL.name,
      minSize: 160,
      meta: { align: "left", flex: true },
    },
    {
      id: "owner",
      header: t("alerts.owner"),
      accessorKey: "owner",
      sortable: true,
      resizable: true,
      hideable: true,
      size: COL.owner,
    },
    {
      id: "description",
      header: t("alerts.description"),
      accessorKey: "description",
      sortable: false,
      resizable: true,
      hideable: true,
      size: COL.description,
      meta: { align: "left" },
    },
    {
      id: "last_run",
      header: t("reports.history.lastRun"),
      accessorKey: "last_run_chip",
      cell: " ",
      sortable: true,
      resizable: true,
      hideable: true,
      size: 130,
      meta: { align: "left" },
    },
    {
      id: "last_run_at",
      header: t("reports.history.lastRunAt"),
      accessorKey: "last_run_at",
      cell: " ",
      sortable: true,
      resizable: true,
      hideable: true,
      size: 120,
      meta: { align: "left" },
    },
    {
      id: "next_run_at",
      header: t("reports.history.nextRun"),
      accessorKey: "next_run_at",
      cell: " ",
      sortable: true,
      resizable: true,
      hideable: true,
      size: COL.dateAbsolute,
      meta: { align: "left" },
    },
    {
      id: "actions",
      header: t("alerts.actions"),
      isAction: true,
      size: 180,
      meta: { align: "center", cellClass: "actions-column", actionCount: 5 },
    },
  ];

  if (searchAcrossFolders.value && searchQuery.value !== "") {
    base.splice(2, 0, {
      id: "folder_name",
      header: t("reports.folder"),
      accessorKey: "folder_name",
      cell: " ",
      sortable: true,
      resizable: true,
      hideable: true,
      size: COL.folder,
      meta: { align: "left" },
    });
  }

  return base;
});

// ── Load reports ──────────────────────────────────────────────────────────────
const shapeReports = (rows: any[]) =>
  rows.map((report: any) => ({
    ...report,
    last_run_chip: lastRunChip(report, isCachedReport(report)),
  }));

const renderReports = (rows: any[]) => {
  const mapped = shapeReports(rows);
  if (!readNameQuery.value) {
    cachedFolderReports.value = mapped;
    folderRowsCached = true;
  }
  staticReportsList.value = mapped;
  filterReports();
};

// The list is the query now: anything that invalidates the reports scope
// repaints these rows without this component asking.
watch(reportsList.data, (rows: any) => {
  if (rows) renderReports(rows);
});

watch(reportsList.error, (err: any) => {
  if (!err) return;
  isLoadingReports.value = false;
  if (err?.response?.status !== 403) {
    toast({
      variant: "error",
      message: raw(err?.response?.data?.message) || t("reports.fetchReportsError"),
    });
  }
});

const loadReports = async (folderId: string, nameQuery?: string, force = false) => {
  // The skeleton is for a cold read only — a refresh keeps its rows and spins
  // the button instead.
  const warm = staticReportsList.value.length > 0;
  isLoadingReports.value = !warm;
  const dismiss = warm
    ? () => {}
    : toast({
        variant: "loading",
        message: t("toastMessages.reports.pleaseWaitWhileFetchingReports"),
        timeout: 0,
      });

  try {
    readNameQuery.value = nameQuery;
    readFilters.value = {
      folder: searchAcrossFolders.value ? undefined : folderId,
      isCache: activeTab.value === "cached",
      nameQuery,
    };
    // Let the key pick up the new parameters before asking for the data.
    await nextTick();

    if (!hasRequestedReports.value) {
      hasRequestedReports.value = true;
      await nextTick();
      await reportsList.suspense();
    } else if (force) {
      await reportsList.refetch();
    } else {
      await reportsList.suspense();
    }
    await nextTick();
  } finally {
    dismiss();
    isLoadingReports.value = false;
  }
};

// Called after every write and by the refresh button. Prefix invalidation, so
// the cached/scheduled tab and any active name search all refetch too.
//
// `siblingsOnly` when a `loadReports` follows. Invalidating the entry the table
// is *observing* makes it refetch on the spot, and the load right after asks
// for it a second time — two identical requests behind one click. Skipping the
// observed entry leaves that one read to `loadReports`, while every inactive
// sibling still goes stale.
const invalidateFolderCache = (_folderId?: string, siblingsOnly = false) => {
  queryClient.invalidateQueries({
    queryKey: reportKeys.all(store.state.selectedOrganization.identifier),
    ...(siblingsOnly
      ? { refetchType: "none" as const, predicate: (q: any) => q.getObserversCount() === 0 }
      : {}),
  });
};

const filterReports = () => {
  reportsTableRows.value = [...(staticReportsList.value as any[])];
};

onBeforeMount(async () => {
  // A folder-list 403 must not abort the load below, or the skeleton never clears.
  await getFoldersListByType(store, "reports").catch((error) => {
    foldersForbidden.value = forbiddenState(error);
  });
  await loadReports(
    activeFolderId.value,
    searchAcrossFolders.value && searchQuery.value ? searchQuery.value : undefined,
  );
});

// ── Folder watchers (mirrors AlertList pattern) ───────────────────────────────
watch(
  () => store.state.organizationData.foldersByType?.["reports"],
  (folders) => {
    if (!folders) return;
    const folderQuery = router.currentRoute.value.query.folder as string | undefined;
    const match = folders.find((f: any) => f.folderId === folderQuery);
    activeFolderId.value = match ? folderQuery! : "default";
    filterReports();
  },
  { immediate: true },
);

watch(
  () => activeFolderId.value,
  async (newVal) => {
    selectedReports.value = [];
    if (newVal === router.currentRoute.value.query.folder) return;
    currentPage.value = 1;

    if (searchAcrossFolders.value) {
      searchAcrossFolders.value = false;
      searchQuery.value = "";
      filterQuery.value = "";
    }

    await loadReports(newVal);

    if (router.currentRoute.value.query.folder !== activeFolderId.value) {
      router.push({
        name: "reports",
        query: {
          ...router.currentRoute.value.query,
          org_identifier: store.state.selectedOrganization.identifier,
          folder: activeFolderId.value,
        },
      });
    }
  },
);

watch(searchAcrossFolders, (enabled) => {
  if (enabled) {
    // Transfer any existing client-side filter into the cross-folder search query
    searchQuery.value = filterQuery.value;
    filterQuery.value = "";
    // No API call — wait for user to type a query
  } else {
    // Restore the cached folder data without an API call
    searchQuery.value = "";
    filterQuery.value = "";
    restoreFolderRows();
  }
});

// A view restored straight into a cross-folder search never cached the folder's own rows, so those must be read again.
const restoreFolderRows = () => {
  if (!folderRowsCached) {
    loadReports(activeFolderId.value);
    return;
  }
  staticReportsList.value = cachedFolderReports.value;
  filterReports();
};

// Named handler: a refresh keeps whatever the user is searching for. Passing
// `undefined` here reset the name query, so the rows came back unfiltered while
// the search box still showed the term.
const refreshReports = () => {
  invalidateFolderCache(activeFolderId.value, true);
  return loadReports(activeFolderId.value, searchQuery.value || undefined, true);
};

const debouncedSearch = debounce(async (query: string) => {
  await loadReports(activeFolderId.value, query);
}, 600);

watch(searchQuery, async (newVal) => {
  if (!searchAcrossFolders.value) return;
  if (!newVal) {
    // User cleared the search — restore cached folder data
    restoreFolderRows();
  } else {
    await debouncedSearch(newVal);
  }
});

const updateActiveFolderId = (folderId: string) => {
  activeFolderId.value = folderId;
};

const clearSearch = () => {
  searchQuery.value = "";
  filterQuery.value = "";
  searchAcrossFolders.value = false;
  // watch(searchAcrossFolders) handles the restore
};

// ── Helpers ───────────────────────────────────────────────────────────────────

const filterData = (rows: any[], terms: any) => {
  const lc = terms.toLowerCase();
  return rows.filter((r) => r["name"].toLowerCase().includes(lc));
};

const visibleRows = computed(() => {
  if (!filterQuery.value || searchAcrossFolders.value) return reportsTableRows.value ?? [];
  return filterData(reportsTableRows.value ?? [], filterQuery.value);
});

const reportDrafts = useEditorDraftIds("report");
// The same folder fallback editReport opens the editor with, so the editor writes this id.
const rowDraftId = (row: { folder_id?: string; name: string }) =>
  reportDraftId(row.folder_id || activeFolderId.value, row.name);
const dropReportDrafts = (rows: { folder_id?: string; name: string }[]) => {
  const org = store.state.selectedOrganization.identifier;
  rows.forEach((row) => deleteEditorDraftsFor({ kind: "report", org, entityId: rowDraftId(row) }));
};

// ── Actions ───────────────────────────────────────────────────────────────────
const createNewReport = () => {
  track("Button Click", { button: "Add Report", page: "Reports" });
  router.push({
    name: "createReport",
    query: {
      org_identifier: store.state.selectedOrganization.identifier,
      folder: activeFolderId.value,
    },
  });
};

const editReport = (report: any) => {
  router.push({
    name: "createReport",
    query: {
      report_id: report.report_id,
      name: report.name,
      org_identifier: store.state.selectedOrganization.identifier,
      folder: report.folder_id || activeFolderId.value,
    },
  });
};

// Toggle enable/disable — uses report_id (v2)
const toggleReportState = (report: any) => {
  const dismiss = toast({
    variant: "loading",
    message: report.enabled
      ? t("toastMessages.reports.stoppingReport", { name: report.name })
      : t("toastMessages.reports.startingReport", { name: report.name }),
    timeout: 0,
  });
  reportsStateLoadingMap.value[report.report_id] = true;

  reports
    .toggleReportStateById(
      store.state.selectedOrganization.identifier,
      report.report_id,
      !report.enabled,
    )
    .then(() => {
      staticReportsList.value = staticReportsList.value.map((r: any) =>
        r.report_id === report.report_id ? { ...r, enabled: !r.enabled } : r,
      );
      invalidateFolderCache(activeFolderId.value);
      filterReports();
      toast({
        variant: "success",
        message: !report.enabled
          ? t("toastMessages.reports.reportStartedSuccessfully")
          : t("toastMessages.reports.reportStoppedSuccessfully"),
      });
    })
    .catch((err) => {
      if (err?.response?.status !== 403) {
        toast({
          variant: "error",
          message: err?.data?.message || t("reports.updateReportStateError"),
        });
      }
    })
    .finally(() => {
      reportsStateLoadingMap.value[report.report_id] = false;
      dismiss();
    });
};

// Delete — uses report_id (v2)
const confirmDeleteReport = (report: any) => {
  deleteDialog.value.show = true;
  deleteDialog.value.data = {
    report_id: report.report_id,
    name: report.name,
    folder_id: report.folder_id,
  };
};

const deleteReport = () => {
  if (!deleteDialog.value.data) return;
  const { report_id, name, folder_id } = deleteDialog.value.data;
  const dismiss = toast({
    variant: "loading",
    message: t("toastMessages.reports.deletingReport", { name: name }),
    timeout: 0,
  });

  reports
    .deleteReportById(store.state.selectedOrganization.identifier, report_id)
    .then(() => {
      dropReportDrafts([{ folder_id, name }]);
      staticReportsList.value = staticReportsList.value.filter(
        (r: any) => r.report_id !== report_id,
      );
      invalidateFolderCache(activeFolderId.value);
      filterReports();
      toast({ variant: "success", message: t("toastMessages.reports.reportDeletedSuccessfully") });
    })
    .catch((err: any) => {
      if (err?.response?.status !== 403) {
        toast({
          variant: "error",
          message: err?.data?.message || t("reports.deleteReportError"),
        });
      }
    })
    .finally(() => dismiss());
};

// Bulk delete — uses report_ids (v2)
const openBulkDeleteDialog = () => {
  confirmBulkDelete.value = true;
};

const bulkDeleteReports = async () => {
  bulkDeleteLoading.value = true;
  const dismiss = toast({
    variant: "loading",
    message: t("toastMessages.reports.deletingReports"),
    timeout: 0,
  });
  try {
    if (!selectedReports.value.length) {
      toast({ variant: "error", message: t("toastMessages.reports.noReportsSelectedForDeletion") });
      dismiss();
      return;
    }

    const payload = { ids: selectedReports.value.map((r: any) => r.report_id) };
    const response = await reports.bulkDeleteById(
      store.state.selectedOrganization.identifier,
      payload,
    );
    dismiss();

    const { successful = [], unsuccessful = [] } = response.data ?? {};
    if (unsuccessful.length && successful.length) {
      toast({
        variant: "warning",
        message: t("toastMessages.reports.deletedFailed", {
          count: successful.length,
          failed: unsuccessful.length,
        }),
        timeout: 5000,
      });
    } else if (unsuccessful.length) {
      toast({
        variant: "error",
        message: t("toastMessages.reports.failedToDeleteReports", { count: unsuccessful.length }),
      });
    } else {
      toast({
        variant: "success",
        message: t("toastMessages.reports.reportsDeletedSuccessfully", {
          count: successful.length,
        }),
      });
    }

    const successfulIds = new Set(successful);
    dropReportDrafts(staticReportsList.value.filter((r) => successfulIds.has(r.report_id)));
    staticReportsList.value = staticReportsList.value.filter(
      (r: any) => !successfulIds.has(r.report_id),
    );
    invalidateFolderCache(activeFolderId.value);
    filterReports();
    selectedReports.value = [];
  } catch (error: any) {
    dismiss();
    const msg =
      error.response?.data?.message || error?.message || t("reports.bulkDeleteReportsError");
    if (error.response?.status !== 403) {
      toast({ variant: "error", message: msg });
    }
  } finally {
    bulkDeleteLoading.value = false;
  }
  confirmBulkDelete.value = false;
};

// Move to folder — single "row"
const openMoveDialog = (report: any) => {
  activeFolderToMove.value = report.folder_id || activeFolderId.value;
  reportIdsToMove.value = [report.report_id];
  showMoveDialog.value = true;
};

// Move to folder — bulk (selected rows)
const moveMultipleReports = () => {
  activeFolderToMove.value = activeFolderId.value;
  reportIdsToMove.value = selectedReports.value.map((r: any) => r.report_id);
  showMoveDialog.value = true;
};

const onMoveUpdated = async (fromFolder: string, toFolder: string) => {
  showMoveDialog.value = false;
  selectedReports.value = [];
  reportIdsToMove.value = [];
  // Invalidate both source and destination folder caches
  invalidateFolderCache(fromFolder || activeFolderId.value, true);
  invalidateFolderCache(toFolder, true);
  // Forced: this is a post-write reload, and `siblingsOnly` above deliberately
  // left the folder on screen untouched so it is refetched exactly once here.
  await loadReports(activeFolderId.value, undefined, true);
};

// ── Keyboard shortcuts ────────────────────────────────────────────────────
useShortcuts([
  {
    id: "reportsAdd",
    handler: () => {
      if (!isInputFocused() && foldersForbidden.value !== true) createNewReport();
    },
  },
  {
    id: "reportsRefresh",
    handler: () => {
      if (!isInputFocused()) {
        // The same handler the button uses: forces, and keeps the active search.
        refreshReports();
      }
    },
  },
  {
    id: "reportsFocusSearch",
    handler: () => {
      focusSearchInput("report-list-search-input");
    },
  },
]);
</script>
