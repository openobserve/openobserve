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

<!-- eslint-disable vue/v-on-event-hyphenation -->
<!-- eslint-disable vue/attribute-hyphenation -->
<template>
  <OPageLayout
    overflow-first
    bleed
    :key="store.state.selectedOrganization.identifier"
    :title="t('dashboard.header')"
    icon="dashboard"
    :subtitle="showPublicLinks ? t('dashboard.publicLinks.pageSubtitle') : t('dashboard.subtitle')"
    :main-panel="false"
  >
    <template #actions>
      <!-- new dashboard button -->
      <OButton variant="primary" size="sm" data-test="dashboard-new" @click="addDashboard">
        {{ t(`dashboard.add`) }}
      </OButton>
    </template>

    <template #actions-overflow>
      <!-- Org home dashboard shortcut: shows which dashboard is pinned to
             the home page and jumps straight to it. -->
      <OButton
        v-if="homeDashboard"
        variant="outline"
        size="sm"
        icon-left="keep-outline"
        class="max-w-60"
        data-test="dashboard-home-shortcut"
        @click="openHomeDashboard"
      >
        <span class="truncate">{{ homeDashboard.label }}</span>
      </OButton>
      <OTooltip v-if="homeDashboard" side="bottom" :content="t('dashboard.openHomeDashboard')" />
      <!-- import dashboard button with dropdown -->
      <ODropdown side="bottom" align="end">
        <template #trigger>
          <OButton
            variant="outline"
            size="sm"
            data-test="dashboard-import"
            icon-left="file-import"
            icon-right="expand-more"
          >
            {{ t(`dashboard.import`) }}
          </OButton>
        </template>
        <ODropdownItem @select="importDashboard" data-test="dashboard-import-custom">
          <div class="flex flex-col">
            <span>{{ t("dashboard.importCustom") }}</span>
            <span class="text-text-secondary text-xs max-md:mt-0.5">{{
              t("dashboard.importCustomDesc")
            }}</span>
          </div>
        </ODropdownItem>
        <ODropdownItem
          @select="showAddDashboardFromGitHub = true"
          data-test="dashboard-import-templates"
        >
          <div class="flex flex-col">
            <span>{{ t("dashboard.importTemplates") }}</span>
            <span class="text-text-secondary text-xs max-md:mt-0.5">{{
              t("dashboard.importTemplatesDesc")
            }}</span>
          </div>
        </ODropdownItem>
        <ODropdownSeparator />
        <ODropdownItem
          v-for="migration in migrationOptions"
          :key="migration.key"
          :data-test="`dashboard-migrate-${migration.key}`"
          @select="openMigration(migration.url)"
        >
          <div class="flex w-full items-center gap-2">
            <div class="flex min-w-0 flex-1 flex-col">
              <span>{{ t(`dashboard.${migration.labelKey}`) }}</span>
              <span class="text-text-secondary text-xs max-md:mt-0.5">{{
                t(`dashboard.${migration.descKey}`)
              }}</span>
            </div>
            <OIcon
              name="open-in-new"
              size="xs"
              class="text-dropdown-item-text shrink-0 opacity-60"
            />
          </div>
        </ODropdownItem>
      </ODropdown>
    </template>

    <!-- Folder rail + table — matches the Alerts/Reports layout. -->
    <div class="flex min-h-0 flex-1 max-md:flex-col">
      <!-- Left: shared folder list (same component as Alerts/Reports) -->
      <div
        class="w-rail max-md:border-border-default h-full shrink-0 max-md:h-auto max-md:w-full max-md:border-b"
      >
        <div class="h-full">
          <FolderList
            type="dashboards"
            show-favorites
            :show-public-dashboards="publicLinksEnabled"
            @update:activeFolderId="updateActiveFolderId"
          />
        </div>
      </div>
      <!-- Right: dashboards table -->
      <div class="h-full min-w-0 flex-1 max-md:h-auto max-md:min-h-0">
        <div class="bg-card-glass-bg @container/dashboards-toolbar flex h-full flex-col">
          <PublicLinksTable
            v-if="showPublicLinks"
            ref="publicLinksTableRef"
            class="min-h-0 w-full flex-1"
          />
          <template v-else>
            <div
              v-show="showFirstData"
              class="shrink-0 px-5 pt-5 empty:hidden"
              data-test="dashboards-first-data"
            >
              <FirstDataPanel v-if="showFirstData" signal="any" variant="compact" />
            </div>
            <OTable
              class="min-h-0 w-full flex-1"
              ref="oTableRef"
              :data="dashboards"
              :columns="columns"
              row-key="id"
              :loading="loading"
              :loading-reset-key="activeFolderId"
              :forbidden="forbidden"
              :frame="false"
              :default-columns="false"
              show-index
              :global-filter="filterQuery"
              :show-global-filter="false"
              :page-size="pageSize"
              :page-size-options="[20, 50, 100, 250, 500]"
              @update:page-size="pageSize = $event"
              :sort-by="sortBy"
              :sort-order="sortOrder"
              @update:sort-by="sortBy = $event"
              @update:sort-order="sortOrder = $event"
              :current-page="currentPage"
              @update:current-page="onPageChange"
              selection="multiple"
              v-model:selected-ids="selectedIds"
              :enable-column-resize="true"
              :persist-columns="true"
              table-id="dashboards-dashboard-list"
              @row-click="onRowClick"
              data-test="dashboard-table"
            >
              <!-- Toolbar inside the table frame: scoped search (fills the bar) + refresh -->
              <template #toolbar>
                <div class="flex min-w-60 flex-1 items-center gap-2 max-md:contents">
                  <div class="min-w-0 flex-1 max-md:min-w-32">
                    <OInput
                      v-model="dynamicQueryModel"
                      :placeholder="
                        searchAcrossFolders ? t('dashboard.searchAcross') : t('dashboard.search')
                      "
                      clearable
                      @clear="clearSearchHistory"
                      data-test="dashboard-search"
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
                            data-test="dashboard-search-scope-current"
                            :title="t('dashboard.searchThisFolderTitle')"
                            ><span class="max-md:hidden @max-[42rem]/dashboards-toolbar:hidden">{{
                              t("dashboard.searchThisFolder")
                            }}</span></OToggleGroupItem
                          >
                          <OToggleGroupItem
                            value="all"
                            size="xs"
                            icon-left="search"
                            data-test="dashboard-search-across-folders-toggle"
                            :title="t('dashboard.searchAllFoldersTitle')"
                            ><span class="max-md:hidden @max-[42rem]/dashboards-toolbar:hidden">{{
                              t("dashboard.searchAllFolders")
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
                  :loading="refreshing"
                  shortcut-id="dashboardsListRefresh"
                  data-test="dashboard-list-refresh"
                  @click="refreshDashboards"
                />
              </template>
              <template #cell-name="{ row, value }">
                <span class="flex min-w-0 items-center gap-1">
                  <!-- One-click favorite toggle — filled gold star when
                     favorited, neutral outline otherwise. -->
                  <OButton
                    variant="ghost"
                    size="icon-xs-sq"
                    :icon-left="isFavorite(row.id) ? 'star' : 'star-outline'"
                    :class="isFavorite(row.id) ? 'text-favorite shrink-0' : 'shrink-0'"
                    :aria-label="
                      isFavorite(row.id)
                        ? t('dashboard.removeFromFavorites')
                        : t('dashboard.addToFavorites')
                    "
                    :data-test="`dashboard-favorite-toggle-${value}`"
                    @click.stop="toggleFavorite(row)"
                  >
                    <OTooltip
                      side="bottom"
                      :content="
                        isFavorite(row.id)
                          ? t('dashboard.removeFromFavorites')
                          : t('dashboard.addToFavorites')
                      "
                    />
                  </OButton>
                  <OTruncatedText
                    class="text-text-body"
                    :data-test="`dashboard-name-cell-${value}`"
                    >{{ value }}</OTruncatedText
                  >
                  <!-- At-a-glance indicator: shows which dashboard is the org
                     home dashboard without an interactive icon on every row. -->
                  <OIcon
                    v-if="isHome(row.id)"
                    name="keep"
                    size="xs"
                    class="text-primary shrink-0"
                    :data-test="`dashboard-home-indicator-${value}`"
                  />
                  <OTooltip
                    v-if="isHome(row.id)"
                    side="bottom"
                    :content="t('dashboard.pinnedOnHome')"
                  />
                </span>
              </template>
              <template #cell-identifier="{ value }">
                <span class="text-text-body font-mono text-xs" :title="value">{{ value }}</span>
              </template>
              <template #cell-description="{ value }">
                <span class="text-text-body">{{ value || "—" }}</span>
              </template>
              <template #cell-owner="{ value }">
                <OUserCell :value="value" />
              </template>
              <template #cell-created="{ row, value }">
                <OTimeCell
                  :value="row.created_raw || value"
                  unit="iso"
                  :timezone="store.state.timezone"
                />
              </template>
              <template #cell-folder="{ row }">
                <button
                  type="button"
                  class="bg-surface-subtle text-text-body hover:bg-surface-subtle-hover hover:text-text-body focus-visible:ring-focus-ring-accent inline-flex max-w-full items-center gap-1 rounded-full px-2 py-0.5 text-xs leading-5 transition-colors outline-none focus-visible:ring-4 focus-visible:ring-inset"
                  @click.stop="updateActiveFolderId(row.folder_id)"
                >
                  <OIcon name="folder-outline" size="xs" />
                  <OTruncatedText>{{ row.folder }}</OTruncatedText>
                </button>
              </template>
              <template #cell-actions="{ row }">
                <span class="row-actions flex items-center justify-end gap-0.5">
                  <OButton
                    v-if="row.actions == 'true'"
                    icon-left="drive-file-move"
                    :aria-label="t('dashboard.move_to_another_folder')"
                    variant="ghost"
                    size="icon-xs-sq"
                    class="max-md:hidden"
                    data-test="dashboard-move-to-another-folder"
                    @click.stop="showMoveDashboardPanel(row)"
                  >
                    <OTooltip side="bottom" :content="t('dashboard.move_to_another_folder')" />
                  </OButton>
                  <OButton
                    v-if="row.actions == 'true'"
                    icon-left="content-copy"
                    :aria-label="t('dashboard.duplicate')"
                    variant="ghost"
                    size="icon-xs-sq"
                    class="max-md:hidden"
                    data-test="dashboard-duplicate"
                    data-row-action="duplicate"
                    @click.stop="duplicateDashboard(row.id, row.folder_id)"
                  >
                    <OTooltip side="bottom" :content="t('dashboard.duplicate')" />
                  </OButton>
                  <OButton
                    v-if="row.actions == 'true'"
                    icon-left="delete"
                    :aria-label="t('dashboard.delete')"
                    variant="ghost-destructive"
                    size="icon-xs-sq"
                    class="max-md:hidden"
                    data-test="dashboard-delete"
                    data-row-action="delete"
                    :loading="deleteLoadingId === row.id"
                    @click.stop="showDeleteDialogFn({ row })"
                  >
                    <OTooltip side="bottom" :content="t('dashboard.delete')" />
                  </OButton>
                  <!-- Overflow menu (rightmost) — houses the low-frequency "set as
                     home" action so it doesn't clutter every row with an
                     always-on icon. Move/Duplicate/Delete stay inline. -->
                  <ODropdown v-if="row.actions == 'true'" side="bottom" align="end">
                    <template #trigger>
                      <OButton
                        icon-left="more-vert"
                        :aria-label="t('dashboard.moreActions')"
                        variant="ghost"
                        size="icon-xs-sq"
                        data-test="dashboard-row-more-actions"
                        @click.stop
                      >
                        <OTooltip side="bottom" :content="t('dashboard.moreActions')" />
                      </OButton>
                    </template>
                    <ODropdownItem
                      icon-left="drive-file-move"
                      class="md:hidden"
                      data-test="dashboard-move-to-another-folder-menu"
                      @select="showMoveDashboardPanel(row)"
                    >
                      <span>{{ t("dashboard.move_to_another_folder") }}</span>
                    </ODropdownItem>
                    <ODropdownItem
                      icon-left="content-copy"
                      class="md:hidden"
                      data-test="dashboard-duplicate-menu"
                      @select="duplicateDashboard(row.id, row.folder_id)"
                    >
                      <span>{{ t("dashboard.duplicate") }}</span>
                    </ODropdownItem>
                    <ODropdownItem
                      icon-left="delete"
                      variant="destructive"
                      class="md:hidden"
                      data-test="dashboard-delete-menu"
                      @select="showDeleteDialogFn({ row })"
                    >
                      <span>{{ t("dashboard.delete") }}</span>
                    </ODropdownItem>
                    <ODropdownItem
                      :icon-left="isHome(row.id) ? 'keep' : 'keep-outline'"
                      data-test="dashboard-list-set-home-btn"
                      @select="toggleHome(row)"
                    >
                      <span>{{
                        isHome(row.id) ? t("dashboard.removeFromHome") : t("dashboard.setAsHome")
                      }}</span>
                    </ODropdownItem>
                  </ODropdown>
                </span>
              </template>
              <template #empty>
                <div class="flex w-full flex-col items-center gap-2">
                  <OEmptyState
                    size="hero"
                    :preset="
                      activeFolderId !== 'default' ? 'no-dashboards-in-folder' : 'no-dashboards'
                    "
                    :title="
                      showFavoritesOnly && !dynamicQueryModel
                        ? t('dashboard.noFavoritesTitle')
                        : undefined
                    "
                    :description="
                      showFavoritesOnly && !dynamicQueryModel
                        ? t('dashboard.noFavoritesMessage')
                        : undefined
                    "
                    :hide-action="showFavoritesOnly && !dynamicQueryModel"
                    :filtered="!!dynamicQueryModel"
                    @action="
                      (id) =>
                        id === 'clear-filters'
                          ? (dynamicQueryModel = '')
                          : id === 'import'
                            ? importDashboard()
                            : id === 'templates'
                              ? (showAddDashboardFromGitHub = true)
                              : addDashboard()
                    "
                  />
                  <!-- Gated on the URL folder — correct on FIRST render, unlike the async activeFolderId. -->
                  <TemplateSuggestionCards
                    v-if="($route.query.folder ?? 'default') === 'default'"
                    class="w-full max-w-3xl"
                    :active-folder-id="
                      showFavoritesOnly ? '__favorites__' : (activeFolderId ?? 'default')
                    "
                    :filter-query="dynamicQueryModel"
                    @open-drawer="showAddDashboardFromGitHub = true"
                    @imported="refreshDashboards"
                  />
                </div>
              </template>
              <template #selection-actions>
                <OButton
                  variant="outline"
                  size="sm"
                  icon-left="tv"
                  data-test="dashboard-list-tv-playlist-btn"
                  @click="openPlaylistDialog"
                >
                  {{ t("dashboard.playlist.action") }}
                  <OTooltip :content="t('dashboard.playlist.actionTooltip')" />
                </OButton>
                <OButton
                  variant="outline"
                  size="sm"
                  data-test="dashboard-list-move-across-folders-btn"
                  @click="moveMultipleDashboards"
                  icon-left="drive-file-move"
                >
                  {{ t("common.move") }}
                </OButton>
                <OButton
                  variant="outline"
                  size="sm"
                  icon-left="download"
                  data-test="dashboard-list-export-dashboards-btn"
                  @click="multipleExportDashboard"
                >
                  {{ t("common.export") }}
                </OButton>
                <OButton
                  variant="outline-destructive"
                  size="sm"
                  icon-left="delete"
                  data-test="dashboard-list-delete-dashboards-btn"
                  :loading="bulkDeleteLoading"
                  @click="openBulkDeleteDialog"
                >
                  {{ t("common.delete") }}
                </OButton>
              </template>
            </OTable>
          </template>
        </div>
      </div>
    </div>

    <!-- add dashboard -->
    <ODialog
      v-model:open="showAddDashboardDialog"
      size="md"
      :title="t('dashboard.createdashboard')"
      data-test="dashboard-add-dialog"
      :secondary-button-label="t('dashboard.cancel')"
      :primary-button-label="t('dashboard.save')"
      form-id="add-dashboard-form"
      @click:secondary="showAddDashboardDialog = false"
    >
      <AddDashboard
        ref="addDashboardRef"
        @close="showAddDashboardDialog = false"
        @updated="updateDashboardList"
        :activeFolderId="newDashboardFolderId"
      />
    </ODialog>

    <!-- add dashboard from GitHub gallery -->
    <AddDashboardFromGitHub v-model="showAddDashboardFromGitHub" @added="getDashboards" />

    <!-- add/edit folder -->
    <ODialog
      v-model:open="showAddFolderDialog"
      size="sm"
      :title="isFolderEditMode ? t('dashboard.updateFolder') : t('dashboard.newFolder')"
      data-test="dashboard-folder-dialog"
      :secondary-button-label="t('dashboard.cancel')"
      :primary-button-label="t('dashboard.save')"
      form-id="add-folder-dashboards-form"
      @click:secondary="showAddFolderDialog = false"
    >
      <AddFolder
        ref="addFolderRef"
        @update:modelValue="updateFolderList"
        :edit-mode="isFolderEditMode"
        :folder-id="selectedFolderToEdit ?? 'default'"
      />
    </ODialog>

    <!-- move dashboard to another folder -->
    <MoveDashboardToAnotherFolder
      v-model:open="showMoveDashboardDialog"
      @updated="handleDashboardMoved"
      :dashboard-ids="selectedDashboardIdToMove ?? undefined"
      :activeFolderId="activeFolderToMove ?? undefined"
      data-test="dashboard-move-to-another-folder-dialog"
    />

    <!-- delete dashboard dialog -->
    <ConfirmDialog
      :title="t('dashboard.deleteDashboardConfirmTitle')"
      data-test="dashboard-confirm-dialog"
      :message-keypath="
        publicLinksEnabled
          ? 'dashboard.deleteDashboardConfirmMsgPublicLinks'
          : 'dashboard.deleteDashboardConfirmMsg'
      "
      :message-name="selectedDelete?.name"
      :warning-message="singleDeleteReportsWarning"
      ok-variant="destructive"
      @update:ok="deleteDashboard"
      @update:cancel="confirmDeleteDialog = false"
      v-model="confirmDeleteDialog"
    />

    <!-- delete folder dialog -->
    <ConfirmDialog
      :title="t('dashboard.deleteFolder')"
      data-test="dashboard-confirm-delete-folder-dialog"
      :message="t('dashboard.deleteFolderMessage')"
      @update:ok="deleteFolder"
      @update:cancel="confirmDeleteFolderDialog = false"
      v-model="confirmDeleteFolderDialog"
    />

    <!-- bulk delete dashboards dialog -->
    <ConfirmDialog
      :title="t('dashboard.deleteDashboardsConfirmTitle')"
      data-test="dashboard-confirm-bulk-delete-dialog"
      :message="
        t(
          publicLinksEnabled
            ? 'dashboard.deleteDashboardsConfirmMsgPublicLinks'
            : 'dashboard.deleteDashboardsConfirmMsg',
          { count: selectedIds.length },
          selectedIds.length,
        )
      "
      :warning-message="bulkDeleteReportsWarning"
      ok-variant="destructive"
      @update:ok="bulkDeleteDashboards"
      @update:cancel="confirmBulkDelete = false"
      v-model="confirmBulkDelete"
    />

    <PlaylistDialog
      v-model:open="showPlaylistDialog"
      :entries="playlistEntries"
      @open="openPlaylist"
    />
  </OPageLayout>
</template>

<script lang="ts">
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import ORefreshButton from "@/lib/core/RefreshButton/ORefreshButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import ODropdownSeparator from "@/lib/overlay/Dropdown/ODropdownSeparator.vue";
import OInput from "@/lib/forms/Input/OInput.vue";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
// @ts-nocheck
import {
  computed,
  defineAsyncComponent,
  defineComponent,
  onBeforeUnmount,
  onMounted,
  onUnmounted,
  ref,
  watch,
  toRaw,
} from "vue";
import { useStore } from "vuex";
import { isCancelledError } from "@tanstack/vue-query";
import { useI18nTyped, raw, type I18nText } from "@/types/i18n";
import { formatDate } from "@/utils/date";

import dashboardService from "../../services/dashboards";
import OTable from "@/lib/core/Table/OTable.vue";
import OUserCell from "@/lib/core/Table/cells/OUserCell.vue";
import OTimeCell from "@/lib/core/Table/cells/OTimeCell.vue";
import { COL } from "@/lib/core/Table/OTable.types";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import FirstDataPanel from "@/components/ingestion/FirstDataPanel.vue";
import { useRoute, useRouter } from "vue-router";
import ConfirmDialog from "../../components/ConfirmDialog.vue";
import {
  deleteDashboardById,
  deleteFolderById,
  evictDashboardsFromCache,
  getAllDashboards,
  getAllDashboardsByFolderId,
  loadDashboardsByFolderId,
  getDashboard,
  getFoldersList,
  getFoldersListByType,
} from "../../utils/commons";
import { dashboardsByFolderQuery } from "@/services/dashboards.queries";
import { folderKeys } from "@/services/common.querykeys";
import { reportsQuery } from "@/services/reports.queries";
import { queryClient } from "@/composables/query/queryClient";
import AddFolder from "../../components/dashboards/AddFolder.vue";
import TemplateSuggestionCards from "@/components/dashboards/TemplateSuggestionCards.vue";
import FolderList from "@/components/common/sidebar/FolderList.vue";
import useNotifications from "@/composables/useNotifications";
import { debounce } from "lodash-es";
import { convertDashboardSchemaVersion } from "@/utils/dashboard/convertDashboardSchemaVersion";
import { useListViewState } from "@/composables/useListViewState";
import { useReo } from "@/services/reodotdev_analytics";
import { useAiDashboardEvents } from "@/composables/useAiDashboardEvents";
import type { AiDashboardEvent } from "@/composables/useAiDashboardEvents";
import { toast } from "@/lib/feedback/Toast/useToast";
import { forbiddenState, type ForbiddenState } from "@/utils/featureGate";
import { useShortcuts } from "@/lib/vue-shortcut-manager";
import { focusSearchInput, isInputFocused } from "@/utils/keyboardShortcuts";
import { useHomeDashboard } from "@/composables/useHomeDashboard";
import analytics from "@/services/product_analytics";
import { useFavoriteDashboards, FAVORITES_FOLDER_ID } from "@/composables/useFavoriteDashboards";
import { PUBLIC_LINKS_FOLDER_ID } from "@/utils/dashboard/pseudoFolders";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import PlaylistDialog from "@/components/dashboards/kiosk/PlaylistDialog.vue";
import {
  PLAYLIST_TV_PATH,
  buildPlaylistQuery,
  type PlaylistConfig,
  type PlaylistDialogEntry,
} from "@/utils/dashboard/playlist";

const MoveDashboardToAnotherFolder = defineAsyncComponent(() => {
  return import("@/components/dashboards/MoveDashboardToAnotherFolder.vue");
});

const AddDashboard = defineAsyncComponent(() => {
  return import("@/components/dashboards/AddDashboard.vue");
});

const AddDashboardFromGitHub = defineAsyncComponent(() => {
  return import("@/components/dashboards/AddDashboardFromGitHub.vue");
});

const PublicLinksTable = defineAsyncComponent(() => {
  return import("@/components/dashboards/PublicLinksTable.vue");
});

interface DashboardRow {
  "#": string | number;
  id: string;
  folder?: string;
  folder_id?: string;
  name: string;
  identifier: string;
  description: I18nText;
  owner: string;
  created_raw: string;
  created: string;
  actions: string;
}

interface DashboardSearchResult {
  dashboard: Record<string, any>;
  hash: string;
  folder_id: string;
  folder_name: string;
}

// Narrows a caught `unknown` to the axios-style error shape this view reads.
interface CaughtError {
  name?: string;
  message?: I18nText;
  status?: number;
  response?: { status?: number; data?: { message?: string } };
}
const asCaughtError = (e: unknown): CaughtError => (e ?? {}) as CaughtError;

export default defineComponent({
  name: "Dashboards",
  components: {
    FirstDataPanel,
    PublicLinksTable,
    OTruncatedText,
    OUserCell,
    OTimeCell,
    OPageLayout,
    OEmptyState,
    OButton,
    ORefreshButton,
    OIcon,
    ODropdown,
    ODropdownItem,
    ODropdownSeparator,
    OInput,
    ODialog,
    AddDashboard,
    OTooltip,
    AddDashboardFromGitHub,
    TemplateSuggestionCards,
    OTable,
    ConfirmDialog,
    AddFolder,
    MoveDashboardToAnotherFolder,
    FolderList,
    OToggleGroup,
    OToggleGroupItem,
    PlaylistDialog,
  },
  setup() {
    const store = useStore();
    const { t } = useI18nTyped();
    const dashboard = ref({});
    const showAddDashboardDialog = ref(false);
    const showAddDashboardFromGitHub = ref(false);
    const showAddFolderDialog = ref(false);
    const addDashboardRef: any = ref(null);
    const addFolderRef: any = ref(null);
    const oTableRef: any = ref(null);
    const router = useRouter();
    const route = useRoute();
    const confirmDeleteDialog = ref<boolean>(false);
    const deleteLoadingId = ref<string | null>(null);
    const selectedDelete = ref<DashboardRow | null>(null);
    const activeFolderId = ref<string | null>(null);
    // Set once the onMounted landing decision has run; folder-selection events
    // arriving earlier are child-initialization noise, not user intent.
    let landingDecided = false;
    const isFolderEditMode = ref(false);
    const selectedFolderDelete = ref<string | null>(null);
    const selectedFolderToEdit = ref<string | null>(null);
    const savedView = useListViewState("dashboards", {
      searchQuery: "",
      filterQuery: "",
      searchAcrossFolders: false,
      sortBy: "",
      sortOrder: "asc" as "asc" | "desc",
      pageSize: 20,
    });
    const searchQuery = ref(savedView.searchQuery);
    const filteredResults = ref<DashboardSearchResult[]>([]);
    const confirmDeleteFolderDialog = ref<boolean>(false);
    const selectedDashboardToMove = ref<DashboardRow | null>(null);
    const selectedDashboardIdToMove = ref<string[] | null>(null);
    const showMoveDashboardDialog = ref(false);
    const searchAcrossFolders = ref(savedView.searchAcrossFolders);
    const filterQuery = ref(savedView.filterQuery);
    const sortBy = ref<string>(savedView.sortBy);
    const sortOrder = ref<"asc" | "desc">(savedView.sortOrder);
    const pageSize = ref<number>(savedView.pageSize);
    watch([searchQuery, filterQuery, searchAcrossFolders, sortBy, sortOrder, pageSize], () => {
      Object.assign(savedView, {
        searchQuery: searchQuery.value,
        filterQuery: filterQuery.value,
        searchAcrossFolders: searchAcrossFolders.value,
        sortBy: sortBy.value,
        sortOrder: sortOrder.value,
        pageSize: pageSize.value,
      });
    });
    const selectedIds = ref<string[]>([]);
    const { track } = useReo();

    // URL-synced so returning from a dashboard (Back/Update/Cancel) lands on the same page instead of resetting to page 1.
    const currentPage = ref(Number(route.query.page) || 1);
    const onPageChange = (page: number) => {
      currentPage.value = page;
      if (String(route.query.page ?? "1") === String(page)) return;
      router.replace({ query: { ...route.query, page: String(page) } });
    };

    const { showPositiveNotification, showErrorNotification, showWarningNotification } =
      useNotifications();

    const {
      isHome,
      setHomeDashboard,
      clearHomeDashboard,
      homeDashboard,
      load: loadHomeDashboard,
    } = useHomeDashboard(t);

    // Per-user favorites — heart toggle on each row + a folder-independent
    // favorites view.
    const {
      favorites,
      isFavorite,
      toggleFavorite: toggleFavoriteSetting,
      load: loadFavorites,
      removeFavorites,
    } = useFavoriteDashboards();
    // Prune favorites that pointed at just-deleted dashboards, so the Favorites
    // view doesn't keep a row whose id is already gone from the backend.
    const pruneFavorites = async (dashboardIds: string[]) => {
      const org = store.state.selectedOrganization?.identifier;
      const userId = store.state.userInfo?.email;
      if (org && userId) await removeFavorites(org, userId, dashboardIds);
    };
    // The favorites view is a rail location, not a toolbar filter: it is
    // active exactly when the Favorites pseudo-folder is selected.
    const showFavoritesOnly = computed(() => activeFolderId.value === FAVORITES_FOLDER_ID);
    const publicLinksEnabled = computed(
      () => store.state.zoConfig?.public_dashboards_enabled === true,
    );
    // Public dashboards is a rail location like Favorites, with no dashboards list of its own.
    const showPublicLinks = computed(
      () => publicLinksEnabled.value && activeFolderId.value === PUBLIC_LINKS_FOLDER_ID,
    );
    // Null on the public view, which lists no dashboards folder.
    const listFolderId = computed(() => (showPublicLinks.value ? null : activeFolderId.value));
    // Until the landing folder is decided, a new dashboard goes to the folder in the URL.
    const newDashboardFolderId = computed(() => {
      if (activeFolderId.value !== null) return listFolderId.value ?? undefined;
      return typeof route.query.folder === "string" ? route.query.folder : undefined;
    });
    const publicLinksTableRef = ref<{ refreshLinks: () => Promise<unknown> } | null>(null);
    // A pushed entry here would bring Back to the disabled public id, which bounces forward again.
    let replaceFolderRoute = false;
    // A pending folder re-read can settle after the user left; it must not toast or route then.
    let disposed = false;
    // A failed first read leaves the list unknown, so the landing must not call its folder missing.
    let folderListLoaded = true;
    const leavePublicLinks = () => {
      replaceFolderRoute = true;
      activeFolderId.value = "default";
    };
    const isListedFolder = (folderId: string) =>
      (store.state.organizationData?.folders ?? []).some((f: any) => f.folderId === folderId);
    // Dashboard-level access can reach a folder the list hides, so only an unlisted and empty folder can be gone.
    const isUnlistedEmptyFolder = (folderId: string | null) =>
      !!folderId &&
      folderId !== "default" &&
      !dashboardList.value.length &&
      !isListedFolder(folderId);
    // The cached list may predate a teammate's new folder, so it is re-read once before the folder is called gone.
    const folderMissingAfterReread = async (folderId: string) => {
      try {
        await queryClient.invalidateQueries({
          queryKey: folderKeys.list(store.state.selectedOrganization.identifier, "dashboards"),
          exact: true,
          refetchType: "none",
        });
        // Same query key, so the rail list shares the one request instead of issuing a second.
        await Promise.all([getFoldersList(store), getFoldersListByType(store, "dashboards")]);
      } catch {
        return false;
      }
      return !isListedFolder(folderId);
    };
    const toggleFavorite = (row: any) => {
      const org = store.state.selectedOrganization?.identifier;
      const userId = store.state.userInfo?.email;
      // row.folder_id is populated in the cross-folder surfaces (search
      // results, the favorites view); in the normal folder view it is
      // undefined, so fall back to the active folder (default). Never store
      // the Favorites pseudo-folder as a real folder id.
      const folderId =
        row.folder_id || (showFavoritesOnly.value ? "default" : activeFolderId.value) || "default";
      toggleFavoriteSetting(
        org,
        userId,
        {
          dashboardId: row.id,
          folderId,
          label: row.name,
        },
        t,
      );
    };
    const openHomeDashboard = async () => {
      if (!homeDashboard.value) return;
      const org = store.state.selectedOrganization?.identifier;
      const dashId = homeDashboard.value.dashboardId;
      const folder = homeDashboard.value.folderId || "default";
      try {
        // Confirm the pinned dashboard still resolves before navigating. The GET
        // is folder-agnostic on the backend, so this both validates existence and
        // lets the re-synced folder drive the route. A deleted dashboard throws /
        // returns an empty object — clear the pin instead of routing to a 404.
        const dash = await getDashboard(store, dashId, folder);
        if (!dash || typeof dash !== "object" || !(dash as any).title) {
          throw { response: { status: 404 } };
        }
      } catch (e: any) {
        if (e?.response?.status === 404) {
          clearHomeDashboard(org);
          toast({
            variant: "error",
            message: t("dashboard.homePinNotFound"),
          });
          return;
        }
        // Non-404 (e.g. transient error): fall through and attempt navigation.
      }
      router.push({
        path: "/dashboards/view",
        query: {
          org_identifier: org,
          dashboard: dashId,
          folder: homeDashboard.value?.folderId || "default",
        },
      });
    };
    const toggleHome = async (row: any) => {
      const org = store.state.selectedOrganization?.identifier;
      if (isHome(row.id)) {
        await clearHomeDashboard(org);
        // clearHomeDashboard reverts the pin instead of throwing when the write fails.
        if (!isHome(row.id))
          analytics.track("home_dashboard_unpinned", { source: "dashboard_list" });
      } else {
        // Resolve the folder the SAME way routeToViewD does: row.folder_id is
        // only populated in search-across-folders mode; in the normal folder
        // view it is undefined, so fall back to the active folder (default).
        // This keeps the home dashboard id (dash:<folderId>:<id>) identical to
        // the one ViewDashboard produces, so setting home from either place is
        // idempotent and the home dashboard is fetched with a valid folder
        // (never "undefined").
        const folderId = searchAcrossFolders.value
          ? row.folder_id
          : activeFolderId.value || "default";
        setHomeDashboard(org, {
          dashboardId: row.id,
          folderId,
          label: row.name,
        });
      }
    };

    // Listen for AI assistant dashboard mutations to auto-refresh the list
    const { on: onDashboardEvent, off: offDashboardEvent } = useAiDashboardEvents();
    const handleAiDashboardEvent = async (event: AiDashboardEvent) => {
      if (event.type === "alerts_changed") return;
      const folderId = event.folderId || listFolderId.value;
      if (folderId) {
        // The AI agent just changed this folder, so refetch rather than serving
        // the cached list.
        await getAllDashboards(store, folderId, true);
        const response = await getAllDashboardsByFolderId(store, folderId);
        dashboardList.value = response || [];
      }
    };
    onMounted(() => {
      onDashboardEvent(handleAiDashboardEvent);
      // Re-read the authoritative home_dashboard setting so the shortcut button
      // navigates to the pinned dashboard's CURRENT folder even if it was moved
      // on another system since this tab last loaded.
      const org = store.state.selectedOrganization?.identifier;
      if (org) useHomeDashboard(t).load(org);
      // Favorites are loaded by the landing-view onMounted below, before the
      // favorites-first landing decision needs them.
    });
    onUnmounted(() => {
      offDashboardEvent(handleAiDashboardEvent);
    });

    // Only the newest across-folders search may write the results or end the loading state.
    let acrossFoldersSearch: { query: string; controller: AbortController } | null = null;
    const columns = computed(() => {
      const baseColumns: OTableColumnDef[] = [
        {
          id: "name",
          header: t("dashboard.name"),
          accessorKey: "name",
          sortable: true,
          resizable: true,
          hideable: true,
          size: COL.name,
          minSize: 160,
          meta: { align: "left", flex: true },
        },
        // {
        //   id: "identifier",
        //   header: t("dashboard.identifier"),
        //   accessorKey: "identifier",
        //   sortable: true,
        //   resizable: true,
        //   hideable: true,
        //   meta: { align: "left" },
        // },
        {
          id: "description",
          header: t("dashboard.description"),
          accessorKey: "description",
          sortable: true,
          resizable: true,
          hideable: true,
          size: COL.description,
          meta: { align: "left" },
        },
        {
          id: "owner",
          header: t("dashboard.owner"),
          accessorKey: "owner",
          sortable: true,
          resizable: true,
          hideable: true,
          size: COL.owner,
          meta: { align: "left" },
        },
        {
          id: "created",
          header: t("dashboard.created"),
          accessorKey: "created",
          sortable: true,
          resizable: true,
          hideable: true,
          size: COL.date,
          meta: { align: "left" },
        },
        {
          id: "actions",
          header: t("dashboard.actions"),
          sortable: false,
          isAction: true,
          size: 124,
          meta: { align: "center", cellClass: "actions-column", actionCount: 4 },
        },
      ];

      if ((searchAcrossFolders.value && searchQuery.value != "") || showFavoritesOnly.value) {
        baseColumns.splice(2, 0, {
          id: "folder",
          header: t("dashboard.folder"),
          accessorKey: "folder",
          sortable: true,
          resizable: true,
          hideable: true,
          size: COL.folder,
          meta: { align: "left" },
        });
      }

      return baseColumns;
    });
    const selectedDashboardIds = computed(() => selectedIds.value);

    onMounted(async () => {
      // Awaited so the landing decision settles after FolderList's async init emission.
      try {
        await getFoldersList(store);
      } catch {
        folderListLoaded = false;
        // The empty rail stands in; the access boundary reports a 403.
      }

      // Load favorites BEFORE picking the landing view — the favorites-first
      // landing below depends on knowing whether any exist.
      const org = store.state.selectedOrganization?.identifier;
      const userId = store.state.userInfo?.email;
      if (org && userId) await loadFavorites(org, userId);

      // Landing rules: the folder is synced in the URL, so whenever it's
      // present — a deep link, the folder-watcher stamp, or the
      // dashboard-view back button — it wins outright and we redirect to
      // that folder (Favorites pseudo-folder included). Only with no folder
      // in the URL at all do we fall back to the favorites-first landing.
      activeFolderId.value = null;
      if (route.query.folder === FAVORITES_FOLDER_ID) {
        activeFolderId.value = FAVORITES_FOLDER_ID;
      } else if (typeof route.query.folder === "string" && route.query.folder) {
        activeFolderId.value = route.query.folder;
      } else if (favorites.value.length > 0) {
        activeFolderId.value = FAVORITES_FOLDER_ID;
      } else {
        activeFolderId.value = "default";
      }
      landingDecided = true;
    });

    watch(
      activeFolderId,
      async (_folder, previousFolder) => {
        //resetting the selected dashboards if any so that when shifting to another folder and reswitching to same folder
        //the selected dashboards are not shown
        selectedIds.value = [];
        // A folder switch starts a new list (page 1 in table and URL alike); the landing run has no previous folder and is the Back restore, which keeps the page.
        const switching = previousFolder !== null;
        // The landing stamp is not a user move, so it takes the entry the user arrived on instead of adding one.
        const navigate = replaceFolderRoute || !switching ? router.replace : router.push;
        replaceFolderRoute = false;
        if (switching) currentPage.value = 1;
        const { page: _page, ...carriedQuery } = route.query;
        const baseQuery = switching ? carriedQuery : route.query;
        const showFolder = (query: typeof route.query) =>
          navigate({
            path: "/dashboards",
            query: {
              ...query,
              org_identifier: store.state.selectedOrganization.identifier,
              folder: activeFolderId.value,
            },
          });
        if (activeFolderId.value === PUBLIC_LINKS_FOLDER_ID) {
          if (!publicLinksEnabled.value) {
            leavePublicLinks();
            return;
          }
          loading.value = false;
          forbidden.value = false;
          if (switching) searchAcrossFolders.value = false;
          showFolder(carriedQuery);
          return;
        }
        // The Favorites pseudo-folder has no backend list. Rows render
        // immediately from the stored favorites; fetch the involved folders'
        // lists in the background purely to enrich them (owner/created/fresh
        // titles) — cached folders resolve instantly.
        if (activeFolderId.value === FAVORITES_FOLDER_ID) {
          loading.value = false;
          const favFolders = [...new Set(favorites.value.map((f: any) => f.folderId))];
          Promise.all(
            favFolders.map((fid) => getAllDashboardsByFolderId(store, fid).catch(() => null)),
          ).then(() => {
            // A folder switched away from mid-flight must not stamp over the one now active.
            if (activeFolderId.value === FAVORITES_FOLDER_ID) stampFolders(favFolders);
          });
          if (switching) searchAcrossFolders.value = false;
          showFolder(baseQuery);
          return;
        }
        // Paints whatever is already in hand, then swaps in the server's copy.
        // Only a folder never opened this session spins.
        forbidden.value = false;
        const folderId = activeFolderId.value;
        let fellBack = false;
        try {
          await loadDashboardsByFolderId(store, folderId, {
            apply: (rows) => (dashboardList.value = rows || []),
            loading,
          });
          let gone = false;
          if (
            (folderListLoaded || switching) &&
            activeFolderId.value === folderId &&
            isUnlistedEmptyFolder(folderId)
          ) {
            // The load already cleared loading; keep the empty state hidden until the re-read settles.
            loading.value = true;
            gone = await folderMissingAfterReread(folderId as string);
          }
          if (disposed) return;
          if (gone && activeFolderId.value === folderId) {
            fellBack = true;
            showWarningNotification(t("dashboard.dashboards.folderNotFound"));
            // Opened from a row, the folder never reached the URL; replacing would drop the page the user came from.
            replaceFolderRoute = route.query.folder === folderId;
            activeFolderId.value = "default";
            return;
          }
          // A folder switched away from mid-flight must not stamp over the one now active.
          if (activeFolderId.value === folderId) stampFolders([folderId ?? "default"]);
        } catch (error) {
          // A newer folder switch cancelled this load; the newer one reports its own outcome.
          if (isCancelledError(error)) return;
          console.error("Error loading dashboards:", error);
          forbidden.value = forbiddenState(error);
          if (!forbidden.value) {
            showErrorNotification(
              raw(asCaughtError(error).message || t("dashboard.dashboards.failedToLoadFolder")),
            );
          }
        } finally {
          // A newer folder's load owns the spinner once the user has moved on.
          if (activeFolderId.value === folderId) loading.value = false;
          // A superseded run must not re-add its query over the folder the user moved to.
          const ownsPage = !fellBack && !disposed && activeFolderId.value === folderId;
          // The landing run is the return-from-detail restore, which keeps the saved cross-folder search.
          if (switching) searchAcrossFolders.value = false;
          else if (ownsPage && searchAcrossFolders.value && searchQuery.value)
            void runAcrossFoldersSearch(searchQuery.value);
          if (ownsPage) showFolder(baseQuery);
        }
      },
      { deep: true },
    );

    watch(publicLinksEnabled, (enabled) => {
      if (!enabled && activeFolderId.value === PUBLIC_LINKS_FOLDER_ID) leavePublicLinks();
    });

    watch(searchQuery, (newQuery) => {
      // Switching to All folders starts its search before this watcher runs; a second one would repeat it.
      if (newQuery && newQuery === acrossFoldersSearch?.query) return;
      cancelAcrossFoldersSearch();
      if (!newQuery) {
        debouncedSearch.cancel();
        filteredResults.value = [];
        loading.value = false;
        return;
      }
      loading.value = true;
      debouncedSearch(newQuery);
    });

    const cancelAcrossFoldersSearch = () => {
      acrossFoldersSearch?.controller.abort();
      acrossFoldersSearch = null;
    };

    const runAcrossFoldersSearch = async (query: string) => {
      cancelAcrossFoldersSearch();
      const search = { query, controller: new AbortController() };
      acrossFoldersSearch = search;
      loading.value = true;
      const results = await fetchSearchResults(query, search.controller.signal);
      if (acrossFoldersSearch !== search) return;
      acrossFoldersSearch = null;
      filteredResults.value = results;
      loading.value = false;
    };

    watch(searchAcrossFolders, async (newVal) => {
      if (newVal) {
        // If searching across folders, use searchQuery
        if (filterQuery.value) {
          searchQuery.value = filterQuery.value;
          filterQuery.value = "";
        }
        if (searchQuery.value) {
          await runAcrossFoldersSearch(searchQuery.value);
        } else {
          // If no search query, clear filtered results
          filteredResults.value = [];
        }
      } else {
        // If searching within the current folder, use filterQuery
        if (searchQuery.value) {
          filterQuery.value = searchQuery.value;
          searchQuery.value = "";
        }
        if (filterQuery.value) {
          await getDashboards();
        } else {
          // If no search query, clear filtered results
          filteredResults.value = [];
        }
      }
    });

    // Comprehensive cleanup function
    const cleanup = () => {
      // Cancel debounced search
      if (debouncedSearch?.cancel) {
        debouncedSearch.cancel();
      }

      cancelAcrossFoldersSearch();

      // Clear reactive refs to prevent memory leaks
      if (oTableRef.value) {
        oTableRef.value = null;
      }

      // Clear arrays and objects
      dashboardList.value = [];
      filteredResults.value = [];
      selectedIds.value = [];

      // Reset refs to null
      selectedDelete.value = null;
      selectedDashboardToMove.value = null;
      selectedFolderDelete.value = null;
      selectedFolderToEdit.value = null;
    };

    // Cleanup on component unmount
    onBeforeUnmount(() => {
      disposed = true;
      cleanup();
    });

    onUnmounted(() => {
      cleanup();
    });

    const addDashboard = () => {
      showAddDashboardDialog.value = true;
      track("Button Click", {
        button: "Add Dashboard",
        page: "Dashboards",
      });
    };
    let handledDashboardIntent = "";
    watch(
      () => [
        router.currentRoute.value.query.palette_intent,
        router.currentRoute.value.query.action,
      ],
      ([intent, action]) => {
        if (
          action !== "add" ||
          typeof intent !== "string" ||
          intent === handledDashboardIntent ||
          showAddDashboardDialog.value
        )
          return;
        handledDashboardIntent = intent;
        addDashboard();
        const query = { ...router.currentRoute.value.query };
        delete query.action;
        delete query.palette_intent;
        void router.replace({ query });
      },
      { immediate: true },
    );

    const importDashboard = () => {
      router.push({
        path: "/dashboards/import",
        query: {
          org_identifier: store.state.selectedOrganization.identifier,
          folder: newDashboardFolderId.value ?? "default",
        },
      });
    };

    const migrationOptions = [
      {
        key: "datadog",
        url: "https://migration.openobserve.ai/datadog-to-o2",
        labelKey: "migrateFromDatadog",
        descKey: "migrateFromDatadogDesc",
      },
      {
        key: "grafana",
        url: "https://migration.openobserve.ai/grafana-to-o2",
        labelKey: "migrateFromGrafana",
        descKey: "migrateFromGrafanaDesc",
      },
      {
        key: "kibana",
        url: "https://migration.openobserve.ai/kibana-to-o2",
        labelKey: "migrateFromKibana",
        descKey: "migrateFromKibanaDesc",
      },
      {
        key: "cloudwatch",
        url: "https://migration.openobserve.ai/cloudwatch-to-o2",
        labelKey: "migrateFromCloudWatch",
        descKey: "migrateFromCloudWatchDesc",
      },
    ];

    const openMigration = (url: string) => {
      window.open(url, "_blank", "noopener,noreferrer");
    };

    const duplicateDashboard = async (dashboardId: any, folderId = activeFolderId.value) => {
      const dismiss = toast({
        variant: "loading",
        message: t("dashboard.dashboards.pleaseWait"),
        timeout: 0,
      });

      try {
        // Get the dashboard
        const dashboard = await getDashboard(store, dashboardId, folderId ?? "default");

        // Duplicate the dashboard
        const data = JSON.parse(JSON.stringify(dashboard));

        //change title owner name and created date
        data.title = t("dashboard.dashboards.copySuffix", { title: data.title });
        data.owner = store.state.userInfo.name;
        data.created = new Date().toISOString();

        await dashboardService.create(
          store.state.selectedOrganization.identifier,
          data,
          folderId || "default",
        );
        analytics.track("dashboard_created");

        // Post-write reload: the duplicate will not appear from a cache hit.
        await getDashboards(true);

        showPositiveNotification(t("dashboard.dashboards.duplicatedSuccessfully"));
      } catch (err) {
        showErrorNotification(
          raw(asCaughtError(err).message ?? t("dashboard.dashboards.duplicationFailed")),
        );
      }

      dismiss();
    };

    const routeToViewD = (row: DashboardRow) => {
      return router.push({
        path: "/dashboards/view",
        query: {
          org_identifier: store.state.selectedOrganization.identifier,
          dashboard: row.id,
          folder: row.folder_id || activeFolderId.value || "default",
          // tab: selectedTabId,
        },
      });
    };
    const dashboardList = ref<Record<string, any>[]>([]);
    // Start in the loading state so the table shows the skeleton on first
    // render instead of briefly flashing the empty state before the fetch.
    // A refresh with rows already on screen: the button spins, the table keeps
    // its rows instead of dropping back to a skeleton.
    const refreshing = ref(false);
    const lastUpdatedAt = ref<number | null>(null);
    // Favorites span several folders, so the age shown is the oldest list on screen.
    const stampFolders = (folderIds: any[]) => {
      const org = store.state.selectedOrganization.identifier;
      const times = folderIds
        .map(
          (fid) =>
            queryClient.getQueryState(dashboardsByFolderQuery(org, fid).queryKey)?.dataUpdatedAt,
        )
        .filter((t): t is number => !!t);
      lastUpdatedAt.value = times.length ? Math.min(...times) : Date.now();
    };
    const loading = ref(true);
    // Only the dashboards fetch is authoritative on access; the folder list is not.
    const forbidden = ref<ForbiddenState>(false);
    // The first real load lands after mount and races TanStack's own auto-reset-on-data-change, which resolves through its own deferred microtask queue — setTimeout(0) runs strictly after that queue drains, so the restored page reliably wins.
    watch(
      loading,
      (isLoading) => {
        if (isLoading) return;
        setTimeout(() => {
          oTableRef.value?.restorePage?.(currentPage.value);
        }, 0);
      },
      { once: true },
    );
    // Bound to the refresh button and post-write reloads: both must reach the
    // server. Without `force` this read was a cache hit, so the Refresh button
    // issued no request at all inside the tier's staleTime.
    const refreshDashboards = () => getDashboards(true);

    const getDashboards = async (force = false) => {
      if (showPublicLinks.value) return;
      const dismiss = toast({
        variant: "loading",
        message: t("dashboard.dashboards.loadingDashboards"),
        timeout: 0,
      });
      // Only spin the table when there is nothing to show — a refresh with rows
      // on screen keeps them and spins the button instead.
      refreshing.value = true;
      loading.value = dashboardList.value.length === 0;
      forbidden.value = false;
      const target = `${showFavoritesOnly.value}|${activeFolderId.value}`;
      try {
        if (showFavoritesOnly.value) {
          // Refresh in the favorites view: re-read the favorites setting and
          // force-refetch each involved folder so titles/owners are current.
          const org = store.state.selectedOrganization?.identifier;
          const userId = store.state.userInfo?.email;
          if (org && userId) await loadFavorites(org, userId, force);
          const favFolders = [...new Set(favorites.value.map((f: any) => f.folderId))];
          const fetched = await Promise.all(
            favFolders.map((fid) =>
              getAllDashboards(store, fid, true)
                .then(() => fid)
                .catch(() => null),
            ),
          );
          // Self-heal favorites left behind by deletions we didn't perform here
          // (another tab, another user's session, the dashboard view). Only
          // folders that actually came back are authoritative — a failed fetch
          // must not be read as "the dashboard is gone".
          const refreshed = new Set(fetched.filter(Boolean));
          const lists = store.state.organizationData?.allDashboardList ?? {};
          const stale = favorites.value
            .filter(
              (f: any) =>
                refreshed.has(f.folderId) &&
                Array.isArray(lists[f.folderId]) &&
                !lists[f.folderId].some((b: any) => b.dashboardId === f.dashboardId),
            )
            .map((f: any) => f.dashboardId);
          await pruneFavorites(stale);
          stampFolders(favFolders);
        } else {
          const folderId = activeFolderId.value ?? "default";
          const response = await getAllDashboards(store, folderId, force);
          // folderId is always truthy here, so getAllDashboards never returns
          // undefined; `?? []` only satisfies the type (fallback unreachable).
          dashboardList.value = response ?? [];
          stampFolders([folderId]);
        }
      } catch (err) {
        // A late failure for a folder the user already left must not lock the folder now on screen.
        if (target !== `${showFavoritesOnly.value}|${activeFolderId.value}`) return;
        forbidden.value = asCaughtError(err).response?.status === 403;
        if (!forbidden.value) {
          showErrorNotification(
            raw(asCaughtError(err).message || t("dashboard.dashboards.failedToLoad")),
          );
        }
      } finally {
        dismiss();
        loading.value = false;
        refreshing.value = false;
      }
    };

    const mapDashboard = (
      board: any,
      index: number,
      folderInfo?: { name: string; id: string },
    ) => ({
      id: folderInfo ? board.dashboard.dashboardId : board.dashboardId,
      ...(folderInfo && {
        folder: folderInfo.name,
        folder_id: folderInfo.id,
      }),
      name: folderInfo ? board.dashboard.title : board.title,
      identifier: folderInfo ? board.dashboard.dashboardId : board.dashboardId,
      description: folderInfo ? board.dashboard.description : board.description,
      owner: folderInfo ? board.dashboard.owner : board.owner,
      created_raw: folderInfo ? board.dashboard.created : board.created,
      created: formatDate(
        folderInfo ? board.dashboard.created : board.created,
        "YYYY-MM-DDTHH:mm:ss",
      ),
      actions: "true",
    });

    const dashboards = computed(function () {
      // Favorites view is folder-independent, but yield to an active
      // cross-folder search so results from all folders show.
      const crossFolderSearchActive = searchAcrossFolders.value && searchQuery.value !== "";
      if (showFavoritesOnly.value && !crossFolderSearchActive) {
        const folderNames = new Map(
          (store.state.organizationData?.folders ?? []).map((f: any) => [f.folderId, f.name]),
        );
        const allLists = store.state.organizationData?.allDashboardList ?? {};
        return favorites.value.map((fav: any, _index: number) => {
          const cached = (allLists[fav.folderId] ?? []).find(
            (board: any) => board.dashboardId === fav.dashboardId,
          );
          return {
            id: fav.dashboardId,
            folder: folderNames.get(fav.folderId) ?? fav.folderId,
            folder_id: fav.folderId,
            name: cached?.title ?? fav.label,
            identifier: fav.dashboardId,
            description: cached?.description ?? "",
            owner: cached?.owner ?? "",
            created_raw: cached?.created ?? "",
            created: cached?.created ? formatDate(cached.created, "YYYY-MM-DDTHH:mm:ss") : "",
            actions: "true",
          };
        });
      }
      if (!searchAcrossFolders.value || searchQuery.value == "") {
        const dashboardList = toRaw(
          store.state.organizationData?.allDashboardList[String(activeFolderId.value)] ?? [],
        );
        return dashboardList.map((board: Record<string, any>, index: number) =>
          mapDashboard(board, index),
        );
      } else {
        return filteredResults.value.map((board: Record<string, any>, index: number) =>
          mapDashboard(board, index, {
            name: board.folder_name,
            id: board.folder_id,
          }),
        );
      }
    });

    // Clear selection whenever the derived list recomputes (favorites toggle,
    // folder switch, cross-folder search, store list changes). Runs sync so the
    // selection is cleared in the same tick the list changes, matching the prior
    // in-computed side effect.
    watch(
      dashboards,
      () => {
        selectedIds.value = [];
      },
      { flush: "sync" },
    );

    // mounted only while it can show, so a list with dashboards or an org with data runs no hidden watcher
    const showFirstData = computed(
      () =>
        !loading.value &&
        !dashboards.value.length &&
        store.state.organizationData?.isDataIngested === false,
    );

    const deleteDashboard = async () => {
      if (selectedDelete.value) {
        // Capture before the row reference is cleared — used below to drop a
        // stale Home pin that pointed at the just-deleted dashboard.
        const deletedWasHome = isHome(selectedDelete.value.id);
        const deletedId = selectedDelete.value.id;
        try {
          //delete dashboard by id and folder id
          await deleteDashboardById(
            store,
            selectedDelete.value.id,
            selectedDelete.value.folder_id
              ? selectedDelete.value.folder_id
              : (activeFolderId.value ?? "default"),
          );
          analytics.track("dashboard_deleted", { count: 1 });
          showPositiveNotification(
            deletedWasHome
              ? t("dashboard.pinnedDeletedPinRemoved")
              : t("dashboard.deletedSuccessfully"),
          );
          await pruneFavorites([deletedId]);
          // The backend clears the home_dashboard setting on delete; re-read it
          // so the Home shortcut button / pin state updates immediately instead
          // of lingering until the next navigation.
          if (deletedWasHome) {
            const org = store.state.selectedOrganization?.identifier;
            // Forced: a plain load would answer from the cache and keep the pin for up to staleTime.
            if (org) useHomeDashboard(t).load(org, true);
          }
        } catch (err) {
          showErrorNotification(
            raw(asCaughtError(err).message ?? t("dashboard.dashboards.deletionFailed")),
            {},
          );
        }
      }
    };

    const showDeleteDialogFn = async (props: any) => {
      if (deleteLoadingId.value !== null) return;
      selectedDelete.value = props.row;
      deleteLoadingId.value = props.row.id;
      await loadReportsForDelete();
      deleteLoadingId.value = null;
      confirmDeleteDialog.value = true;
    };

    //after adding Folder need to update the Folder list
    const updateFolderList = async (_it: any) => {
      showAddFolderDialog.value = false;
      isFolderEditMode.value = false;
    };

    const editFolder = (folderId: any) => {
      selectedFolderToEdit.value = folderId;
      isFolderEditMode.value = true;
      showAddFolderDialog.value = true;
    };

    const showMoveDashboardPanel = (dashboard: any) => {
      selectedDashboardIdToMove.value = [dashboard.id];
      selectedDashboardToMove.value = dashboard;
      showMoveDashboardDialog.value = true;
    };

    const handleDashboardMoved = async () => {
      showMoveDashboardDialog.value = false;
      const org = store.state.selectedOrganization?.identifier;
      // The server rewrites the pin's folder on move; the cached copy would keep routing to the old one.
      if (org && selectedDashboardIdToMove.value?.some((id) => isHome(id))) {
        await loadHomeDashboard(org, true);
      }
    };

    const deleteFolder = async () => {
      if (selectedFolderDelete.value) {
        try {
          //delete folder
          await deleteFolderById(store, selectedFolderDelete.value);

          //check activeFolderId to be deleted
          if (activeFolderId.value === selectedFolderDelete.value) activeFolderId.value = "default";

          showPositiveNotification(t("dashboard.dashboards.folderDeletedSuccessfully"), {});
        } catch (err) {
          showErrorNotification(
            raw(asCaughtError(err).response?.data?.message) ||
              raw(asCaughtError(err).message) ||
              t("dashboard.dashboards.folderDeletionFailed"),
            {},
          );
        } finally {
          confirmDeleteFolderDialog.value = false;
        }
      }
    };

    const dynamicQueryModel = computed({
      get() {
        return searchAcrossFolders.value ? searchQuery.value : filterQuery.value;
      },
      set(value) {
        if (searchAcrossFolders.value) {
          searchQuery.value = value;
        } else {
          filterQuery.value = value;
        }
      },
    });

    const fetchSearchResults = async (
      query: string,
      signal: AbortSignal,
    ): Promise<DashboardSearchResult[]> => {
      try {
        const response = await dashboardService.list(
          0,
          1000,
          "name",
          false,
          "",
          store.state.selectedOrganization.identifier,
          "",
          query,
          { signal },
        );
        return response.data.dashboards.map((dashboard: any) => ({
          dashboard: convertDashboardSchemaVersion(dashboard["v" + dashboard.version]),
          hash: dashboard.hash.toString(),
          folder_id: dashboard.folder_id,
          folder_name: dashboard.folder_name,
        }));
      } catch (error) {
        // An aborted search was replaced, and the newer one reports its own outcome.
        if (!signal.aborted && asCaughtError(error).response?.status !== 403) {
          showErrorNotification(
            raw(asCaughtError(error).message ?? t("dashboard.dashboards.errorFetchingSearch")),
          );
        }
        return [];
      }
    };

    const debouncedSearch = debounce((query: string) => void runAcrossFoldersSearch(query), 600);

    const activeFolderToMove = computed(() => {
      return selectedDashboardToMove.value?.folder_id
        ? selectedDashboardToMove.value?.folder_id
        : activeFolderId.value;
    });
    const clearSearchHistory = () => {
      // Clear both scope models (searchQuery/filterQuery) so clear works in either mode.
      searchQuery.value = "";
      filterQuery.value = "";
      filteredResults.value = [];
    };
    const updateActiveFolderId = (folderId: any) => {
      // FolderList emits its own initialization value asynchronously; before
      // the landing decision in onMounted has run, that emission is rail
      // presentation state, not a user action — letting it through would
      // clobber the favorites-first landing with "default".
      if (!landingDecided) return;
      activeFolderId.value = folderId;
      filterQuery.value = "";
      searchQuery.value = "";
    };
    const multipleExportDashboard = async () => {
      try {
        //this is used to get the dashbaords from the selected dashboard ids
        const dashboards = await Promise.all(
          selectedDashboardIds.value.map((dashboardId) =>
            getDashboard(store, dashboardId, route.query.folder),
          ),
        );
        //this is used to clean up the owner field and set the default title if missing
        const cleanedDashboards = dashboards.map((dashboard, index) => {
          dashboard.owner = "";
          dashboard.title = dashboard.title || `dashboard-${index + 1}`;
          return dashboard;
        });

        const dataStr =
          "data:text/json;charset=utf-8," +
          encodeURIComponent(JSON.stringify(cleanedDashboards, null, 2));

        // Create and trigger the download
        const htmlA = document.createElement("a");
        htmlA.setAttribute("href", dataStr);
        //the file name is exported_dashboards.json
        htmlA.setAttribute("download", "exported_dashboards.json");
        htmlA.click();

        showPositiveNotification(
          t("dashboard.dashboards.exportedSuccessfully", { count: cleanedDashboards.length }),
        );
        selectedIds.value = [];
      } catch (error) {
        showErrorNotification(
          raw(asCaughtError(error).message ?? t("dashboard.dashboards.errorExporting")),
        );
      }
    };

    const moveMultipleDashboards = () => {
      //here we are showing the move dashboard dialog for multiple dashboards
      //we are assigning the selected dashboard ids to the props of move dashboard dialog
      showMoveDashboardDialog.value = true;
      selectedDashboardIdToMove.value = selectedDashboardIds.value;
    };

    const confirmBulkDelete = ref<boolean>(false);
    const bulkDeleteLoading = ref(false);

    type ReportForDelete = {
      report_id: string;
      name: string;
      dashboards?: { dashboard: string }[];
    };
    const reportsForDelete = ref<ReportForDelete[]>([]);
    const REPORTS_FOR_DELETE_TIMEOUT_MS = 5000;

    // Fetched fresh before the dialog opens, so a report created elsewhere is never missed or shown late.
    const loadReportsForDelete = async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      // A hung request must not block the delete, so the dialog opens without the warning.
      const timedOut = new Promise<ReportForDelete[]>((resolve) => {
        timer = setTimeout(() => resolve([]), REPORTS_FOR_DELETE_TIMEOUT_MS);
      });
      try {
        reportsForDelete.value = await Promise.race([
          queryClient.fetchQuery({
            ...reportsQuery(
              store.state.selectedOrganization.identifier,
              { folder: undefined, isCache: undefined },
              { silentForbidden: true },
            ),
            staleTime: 0,
          }),
          timedOut,
        ]);
      } catch {
        reportsForDelete.value = [];
      } finally {
        clearTimeout(timer);
      }
    };

    // A dashboard can feed dozens of reports; naming them all would push the dialog buttons off screen.
    const REPORT_NAMES_SHOWN = 5;

    const deleteReportsWarning = (dashboardIds: string[]): I18nText | undefined => {
      const reports = new Map<string, { name: string; dashboards: string[] }>();
      for (const report of reportsForDelete.value) {
        const entry = reports.get(report.report_id) ?? { name: report.name, dashboards: [] };
        entry.dashboards.push(...(report.dashboards ?? []).map((d) => d.dashboard));
        reports.set(report.report_id, entry);
      }
      // The server deletes a report only when every dashboard it covers is deleted; others just lose the link.
      const names = [...reports.values()]
        .filter((r) => r.dashboards.length && r.dashboards.every((d) => dashboardIds.includes(d)))
        .map((r) => r.name)
        .sort((a, b) => a.localeCompare(b));
      if (!names.length) return undefined;
      const shown = names.slice(0, REPORT_NAMES_SHOWN).join(", ");
      const more = names.length - REPORT_NAMES_SHOWN;
      if (more > 0) {
        return t("dashboard.deleteDashboardReportsWarningMore", {
          count: names.length,
          names: shown,
          more,
        });
      }
      return t(
        "dashboard.deleteDashboardReportsWarning",
        { count: names.length, names: shown },
        names.length,
      );
    };

    const singleDeleteReportsWarning = computed(() =>
      selectedDelete.value ? deleteReportsWarning([selectedDelete.value.id]) : undefined,
    );
    const bulkDeleteReportsWarning = computed(() => deleteReportsWarning(selectedIds.value));

    const showPlaylistDialog = ref(false);
    const playlistEntries = ref<PlaylistDialogEntry[]>([]);

    // The table reports selection in row order; a playlist follows the order rows were ticked in.
    const selectionOrder = ref<string[]>([]);
    watch(
      selectedIds,
      (ids) => {
        const selected = new Set(ids);
        const kept = selectionOrder.value.filter((id) => selected.has(id));
        const known = new Set(kept);
        selectionOrder.value = [...kept, ...ids.filter((id) => !known.has(id))];
      },
      { flush: "sync" },
    );

    const openPlaylistDialog = () => {
      const folderNames = new Map<string, string>(
        (store.state.organizationData?.folders ?? []).map((f: any) => [f.folderId, f.name]),
      );
      const rows = new Map<string, any>(dashboards.value.map((row: any) => [row.id, row]));
      playlistEntries.value = selectionOrder.value
        .filter((id) => rows.has(id))
        .map((id) => {
          const row = rows.get(id);
          const folderId = row.folder_id || activeFolderId.value || "default";
          return {
            dashboardId: row.id,
            folderId,
            title: row.name,
            folderName: row.folder || folderNames.get(folderId) || null,
          };
        });
      showPlaylistDialog.value = true;
    };

    // A new tab keeps the list where it was; the TV tab is the one that goes full screen.
    const openPlaylist = (config: PlaylistConfig) => {
      const href = router.resolve({
        path: PLAYLIST_TV_PATH,
        query: buildPlaylistQuery(config),
      }).href;
      window.open(href, "_blank", "noopener");
    };

    const openBulkDeleteDialog = async () => {
      if (bulkDeleteLoading.value) return;
      bulkDeleteLoading.value = true;
      await loadReportsForDelete();
      bulkDeleteLoading.value = false;
      confirmBulkDelete.value = true;
    };

    const bulkDeleteDashboards = async () => {
      bulkDeleteLoading.value = true;
      const dismiss = toast({
        variant: "loading",
        message: t("dashboard.dashboards.deletingDashboards"),
        timeout: 0,
      });

      try {
        if (selectedIds.value.length === 0) {
          toast({
            variant: "error",
            message: t("dashboard.dashboards.noneSelectedForDeletion"),
          });
          dismiss();
          return;
        }

        // Snapshot the selection first: reading `dashboards` below can re-run
        // that computed, which resets selectedIds as a side effect.
        const idsToDelete = [...selectedDashboardIds.value];

        // Did this batch include the Home-pinned dashboard? Captured before the
        // delete so we can refresh the pin state afterwards (the backend clears
        // the home_dashboard setting when the pinned dashboard is deleted).
        const bulkIncludedHome = idsToDelete.some((id: string) => isHome(id));

        // Group the selection by the folder each dashboard actually lives in.
        // The Favorites view is a pseudo-folder spanning many real folders, so
        // its id is not a valid `?folder=` value (the backend 404s on it) and a
        // single folder-scoped call could not cover the selection anyway. In a
        // normal folder view every row shares activeFolderId, so this collapses
        // to the one request it always was.
        const rowFolders = new Map<string, string>(
          dashboards.value.map((row: any) => [row.id, row.folder_id]),
        );
        const idsByFolder = new Map<string, string[]>();
        for (const id of idsToDelete) {
          const folderId =
            rowFolders.get(id) ||
            (showFavoritesOnly.value ? "default" : activeFolderId.value) ||
            "default";
          const bucket = idsByFolder.get(folderId);
          if (bucket) bucket.push(id);
          else idsByFolder.set(folderId, [id]);
        }

        const responses = await Promise.all(
          [...idsByFolder].map(([folderId, ids]) =>
            dashboardService.bulkDelete(
              store.state.selectedOrganization.identifier,
              { ids },
              folderId,
            ),
          ),
        );

        dismiss();

        // Handle response based on successful/unsuccessful arrays, merged
        // across the per-folder calls.
        const successful = responses.flatMap((r: any) => r?.data?.successful ?? []);
        const unsuccessful = responses.flatMap((r: any) => r?.data?.unsuccessful ?? []);
        if (successful.length > 0) {
          analytics.track("dashboard_deleted", { count: successful.length });
        }
        if (responses.some((r: any) => r?.data)) {
          const successCount = successful.length;
          const failCount = unsuccessful.length;

          if (failCount > 0 && successCount > 0) {
            // Partial success
            toast({
              variant: "warning",
              message: t("dashboard.dashboards.partialDeleteResult", {
                count: successCount,
                failCount,
              }),
              timeout: 5000,
            });
          } else if (failCount > 0) {
            // All failed
            toast({
              variant: "error",
              message: t("dashboard.dashboards.failedToDeleteCount", { count: failCount }),
            });
          } else {
            // All successful
            toast({
              variant: "success",
              message: t("dashboard.dashboards.deletedSuccessfullyCount", { count: successCount }),
            });
          }
        } else {
          // Fallback success message
          toast({
            variant: "success",
            message: t("dashboard.dashboards.deletedSuccessfullyCount", {
              count: idsToDelete.length,
            }),
          });
        }

        // Drop favorites for everything that actually got deleted, so the
        // Favorites view doesn't keep rows whose ids are gone. `unsuccessful`
        // entries may be plain ids or objects, so normalise before excluding.
        const failedIds = new Set(
          unsuccessful.map((u: any) => (typeof u === "string" ? u : (u?.dashboardId ?? u?.id))),
        );
        const deletedIds = idsToDelete.filter((id: string) => !failedIds.has(id));

        // Drop the deleted rows from the cached folder lists. Folder navigation
        // is cache-first, so the source folder would otherwise keep rendering
        // them until a manual refresh — and pruning favorites below removes the
        // folder from the set that gets refetched, so nothing else would.
        const deletedByFolder = new Map<string, string[]>();
        idsByFolder.forEach((ids, folderId) => {
          const kept = ids.filter((id: string) => !failedIds.has(id));
          if (kept.length) deletedByFolder.set(folderId, kept);
        });
        evictDashboardsFromCache(store, deletedByFolder);

        await pruneFavorites(deletedIds);

        selectedIds.value = [];
        // Post-write reload: must reach the server, or the just-pruned cache
        // entry is simply re-read.
        await getDashboards(true);
        // If the pinned dashboard was in the batch, re-read the (now cleared)
        // home_dashboard setting so the Home shortcut/pin updates immediately.
        if (bulkIncludedHome) {
          const org = store.state.selectedOrganization?.identifier;
          if (org) await useHomeDashboard(t).load(org, true);
        }
      } catch (error) {
        dismiss();
        console.error("Error deleting dashboards:", error);

        const caught = asCaughtError(error);
        // Show error message from response if available
        const errorMessage =
          caught.response?.data?.message ||
          caught.message ||
          t("dashboard.dashboards.errorDeleting");
        if (caught.response?.status !== 403 && caught.status !== 403) {
          toast({
            variant: "error",
            message: raw(errorMessage),
          });
        }
      } finally {
        bulkDeleteLoading.value = false;
      }

      confirmBulkDelete.value = false;
    };

    // ── Keyboard shortcuts ────────────────────────────────────────────────
    useShortcuts([
      {
        id: "dashboardsListAdd",
        handler: () => {
          if (!isInputFocused()) addDashboard();
        },
      },
      {
        id: "dashboardsListImport",
        handler: () => {
          if (!isInputFocused()) importDashboard();
        },
      },
      {
        id: "dashboardsListRefresh",
        handler: () => {
          if (isInputFocused()) return;
          if (showPublicLinks.value) void publicLinksTableRef.value?.refreshLinks();
          else refreshDashboards();
        },
      },
      {
        id: "dashboardsListFocusSearch",
        handler: () => {
          focusSearchInput(
            showPublicLinks.value ? "dashboards-public-links-search" : "dashboard-search",
          );
        },
      },
    ]);
    return {
      t,
      oTableRef,
      selectedDelete,
      store,
      router,

      dashboards,
      dashboard,
      columns,
      loading,
      showFirstData,
      refreshing,
      lastUpdatedAt,
      forbidden,
      showAddDashboardDialog,
      showAddDashboardFromGitHub,
      addDashboard,
      importDashboard,
      migrationOptions,
      openMigration,
      routeToViewD,
      showDeleteDialogFn,
      confirmDeleteDialog,
      deleteLoadingId,
      filterQuery,

      deleteDashboard,
      singleDeleteReportsWarning,
      bulkDeleteReportsWarning,
      duplicateDashboard,
      getDashboards,
      refreshDashboards,
      activeFolderId,
      showAddFolderDialog,
      addDashboardRef,
      addFolderRef,
      isFolderEditMode,
      updateFolderList,
      editFolder,
      deleteFolder,
      confirmDeleteFolderDialog,
      showMoveDashboardPanel,
      selectedFolderToEdit,
      selectedDashboardIdToMove,
      showMoveDashboardDialog,
      handleDashboardMoved,
      searchAcrossFolders,
      searchQuery,
      debouncedSearch,
      filteredResults,
      activeFolderToMove,
      clearSearchHistory,
      dynamicQueryModel,
      updateActiveFolderId,
      selectedIds,
      currentPage,
      onPageChange,
      pageSize,
      sortBy,
      sortOrder,
      multipleExportDashboard,
      moveMultipleDashboards,
      openBulkDeleteDialog,
      bulkDeleteDashboards,
      showPlaylistDialog,
      playlistEntries,
      openPlaylistDialog,
      openPlaylist,
      confirmBulkDelete,
      bulkDeleteLoading,
      isHome,
      toggleHome,
      homeDashboard,
      openHomeDashboard,
      isFavorite,
      toggleFavorite,
      showFavoritesOnly,
      publicLinksEnabled,
      showPublicLinks,
      newDashboardFolderId,
      publicLinksTableRef,
    };
  },
  methods: {
    //after adding dashboard need to update the dashboard list
    async updateDashboardList(dashboardId: any, folderId: any) {
      this.showAddDashboardDialog = false;

      //on add dashboard route to dashboard view
      // new dashboard will have single tab which will have id as default
      this.$router.push({
        path: "/dashboards/view/",
        query: {
          org_identifier: this.store.state.selectedOrganization.identifier,
          dashboard: dashboardId,
          folder: folderId,
          tab: "default",
        },
      });
    },
    onRowClick(row: Record<string, any>, _evt: MouseEvent) {
      this.routeToViewD(row as DashboardRow);
    },
  },
});
</script>
