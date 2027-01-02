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
  <OPageLayout
    class="relative"
    :title="t('synthetics.pageTitle')"
    :subtitle="t('synthetics.pageSubtitle')"
    icon="radar"
    bleed
    tabs-below
  >
    <template #actions>
      <OButton
        v-if="activeSection === 'checks'"
        size="sm"
        variant="primary"
        data-test="synthetic-monitoring-new-check-btn"
        :aria-label="
          hasNewCheckDraft
            ? t('common.editorDraft.newDot', { label: t('synthetics.newCheck.button') })
            : undefined
        "
        @click="showTypePicker = true"
      >
        {{ t("synthetics.newCheck.button") }}
        <EditorDraftDot
          v-if="hasNewCheckDraft"
          :saved-at="newCheckDraftSavedAt"
          corner
          data-test="synthetic-monitoring-new-check-draft-dot"
        />
      </OButton>
      <OButton
        v-else-if="activeSection === 'status-pages'"
        size="sm"
        variant="primary"
        data-test="status-pages-new-btn"
        @click="showCreateStatusPage = true"
      >
        {{ t("statusPages.newPage") }}
      </OButton>
      <OButton
        v-else-if="activeSection === 'variables'"
        size="sm"
        variant="primary"
        data-test="synthetic-monitoring-add-variable-btn"
        @click="variablesTabRef?.addVariable()"
      >
        {{ t("synthetics.variables.newButton") }}
      </OButton>
      <OButton
        v-else
        size="sm"
        variant="primary"
        data-test="synthetic-monitoring-setup-agent-btn"
        @click="openSetupDrawer()"
      >
        {{ t("synthetics.privateLocations.setupAgent") }}
      </OButton>
    </template>

    <template #header-tabs>
      <!-- Section navigation stays live on a license-locked page; the actions inside each section stay locked. -->
      <FeatureLockExempt class="contents">
        <OTabs
          :model-value="activeSection"
          align="left"
          @change="activeSection = $event as SyntheticsSection"
        >
          <OTab name="checks">
            <OIcon name="radar" size="sm" />
            <span>{{ t("synthetics.tabs.checks") }}</span>
          </OTab>
          <OTab v-if="privateLocationsEnabled" name="private">
            <OIcon name="location-on" size="sm" />
            <span>{{ t("synthetics.tabs.private") }}</span>
          </OTab>
          <OTab name="status-pages">
            <OIcon name="monitor-heart" size="sm" />
            <span>{{ t("statusPages.tabTitle") }}</span>
          </OTab>
          <OTab name="variables">
            <OIcon name="data-object" size="sm" />
            <span>{{ t("synthetics.tabs.variables") }}</span>
          </OTab>
        </OTabs>
      </FeatureLockExempt>
    </template>
    <!-- CONTENT AREA: sidebar + main -->
    <div class="flex flex-1 overflow-hidden max-md:flex-col">
      <!-- LEFT SIDEBAR: folder navigation (locations are org-level, no folders) -->
      <div
        v-if="activeSection === 'checks'"
        class="w-rail max-md:border-border-default shrink-0 overflow-y-auto max-md:h-auto max-md:w-full max-md:border-b"
      >
        <FolderList
          type="synthetics"
          data-test="synthetic-monitoring-folder-list"
          @update:activeFolderId="updateActiveFolderId"
          @folders-loaded="clearFolderFailure"
        />
      </div>

      <!-- ── PRIVATE LOCATIONS TAB ── -->
      <PrivateLocations
        v-if="privateLocationsEnabled && activeSection === 'private'"
        :locations="privateLocations"
        :loading="locationsLoading"
        :forbidden="locationsForbidden"
        @refresh="loadPrivateLocations"
        @copy-setup="openSetupDrawer"
        @delete="confirmDeleteLocation"
      />

      <!-- ── VARIABLES TAB ── every scope, selected from its own rail -->
      <SyntheticsVariablesTab v-if="activeSection === 'variables'" ref="variablesTabRef" />

      <!-- RIGHT MAIN: filter bar + table -->
      <div
        v-if="activeSection === 'checks'"
        class="@container/synthetics-toolbar flex min-w-0 flex-1 flex-col overflow-hidden max-md:min-h-0"
      >
        <!-- ── CHECKS TABLE ── -->
        <MonitorTable
          ref="monitorTableRef"
          :mode="monitorTableMode"
          :page-size="pageSize"
          :current-page="currentPage"
          :sort-by="sortBy"
          :sort-order="sortOrder"
          @update:current-page="currentPage = $event"
          @update:page-size="pageSize = $event"
          @update:sort-by="sortBy = $event"
          @update:sort-order="sortOrder = $event"
          :data="filteredMonitors"
          :loading="loading"
          :forbidden="forbidden"
          :error="foldersError"
          :timezone="store.state.timezone"
          :empty-message="emptyMessage"
          :selected-ids="selectedMonitorIds"
          :show-folder-column="searchAcrossFolders"
          :location-names="locationNames"
          :draft-saved-at="checkDraftSavedAt"
          data-test="synthetic-monitoring-monitors-table"
          :toggle-loading-map="toggleLoadingMap"
          :trigger-loading-map="triggerLoadingMap"
          :bulk-action-loading="bulkActionLoading"
          :has-filters="hasActiveFilters"
          @row-click="openDetail"
          @retry="refreshMonitors"
          @edit="openEdit"
          @toggle-enabled="toggleEnabled"
          @duplicate="duplicateMonitor"
          @run="runMonitor"
          @delete="deleteMonitor"
          @move="moveSingleMonitor"
          @update:selected-ids="selectedMonitorIds = $event"
          @delete-selected="openBulkDeleteConfirm"
          @move-selected="moveMultipleMonitors"
          @pause-selected="bulkPauseMonitors"
          @enable-selected="bulkEnableMonitors"
          @trigger-selected="bulkTriggerMonitors"
          @navigate-to-folder="
            (id) => {
              searchAcrossFolders = false;
              updateActiveFolderId(id);
            }
          "
          @empty-action="onEmptyAction"
        >
          <!-- Toolbar content rendered inside OTable's toolbar bar -->
          <template #toolbar>
            <!-- Children of the toolbar row, so the chips can wrap below them; label queries read the table column. -->
            <div class="contents">
              <!-- Type tabs -->
              <OToggleGroup
                mobile-dropdown
                :model-value="activeTab"
                data-test="synthetic-monitoring-type-tabs"
                @update:model-value="onTabChange"
              >
                <OToggleGroupItem
                  v-for="tab in typeTabs"
                  :key="tab.key"
                  :value="tab.key"
                  size="sm"
                  :icon-left="tab.icon"
                  :title="lgUp ? undefined : tab.label"
                >
                  <span class="@max-[48rem]/synthetics-toolbar:hidden">{{ tab.label }}</span>
                </OToggleGroupItem>
              </OToggleGroup>

              <!-- Search -->
              <!-- flex-1 is basis-0, so the min-w floor is what wraps the input instead of shrinking it to nothing. -->
              <div class="min-w-0 flex-1 md:min-w-48 md:max-lg:min-w-60">
                <OInput
                  v-model="search"
                  :placeholder="
                    searchAcrossFolders
                      ? t('synthetics.search.allFoldersPlaceholder')
                      : activeTab === 'browser'
                        ? t('synthetics.search.browserPlaceholder')
                        : t('synthetics.search.folderPlaceholder')
                  "
                  data-test="synthetic-monitoring-search-input"
                  class="w-full"
                >
                  <template #icon-right>
                    <OToggleGroup
                      :model-value="searchAcrossFolders ? 'all' : 'this'"
                      @update:model-value="
                        (v) => {
                          searchAcrossFolders = v === 'all';
                        }
                      "
                    >
                      <OToggleGroupItem
                        value="this"
                        size="xs"
                        icon-left="folder-outline"
                        data-test="synthetic-monitoring-search-this-folder-btn"
                        :title="isMobile ? t('synthetics.search.thisFolder') : undefined"
                      >
                        <span class="max-md:hidden @max-[42rem]/synthetics-toolbar:hidden">{{
                          t("synthetics.search.thisFolder")
                        }}</span>
                      </OToggleGroupItem>
                      <OToggleGroupItem
                        value="all"
                        size="xs"
                        icon-left="search"
                        data-test="synthetic-monitoring-search-all-folders-btn"
                        :title="isMobile ? t('synthetics.search.allFolders') : undefined"
                      >
                        <span class="max-md:hidden @max-[42rem]/synthetics-toolbar:hidden">{{
                          t("synthetics.search.allFolders")
                        }}</span>
                      </OToggleGroupItem>
                    </OToggleGroup>
                  </template>
                </OInput>
              </div>

              <!-- Status is faceted by these chips, not a dropdown: the counts belong on screen. -->
              <OStatStrip
                :items="summaryStats"
                :loading="loading"
                selectable
                :row="false"
                multiple
                :selected-keys="statusFilters"
                default-key="all"
                class="max-md:order-last"
                data-test="synthetic-monitoring-summary"
                @update:selected-keys="statusFilters = $event"
              />
            </div>
          </template>

          <template #toolbar-trailing>
            <ORefreshButton
              layout="inline"
              variant="outline"
              :last-run-at="lastUpdatedAt"
              :loading="fetching"
              data-test="synthetic-monitoring-refresh-btn"
              @click="refreshMonitors"
            />
          </template>
        </MonitorTable>
      </div>

      <!-- ── STATUS PAGES TAB ── -->
      <StatusPagesList
        v-if="activeSection === 'status-pages'"
        :pages="statusPages"
        :loading="statusPagesLoading"
        :forbidden="statusPagesForbidden"
        :timezone="store.state.timezone"
        @refresh="loadStatusPages"
        @new-page="showCreateStatusPage = true"
        @edit="openStatusPageEdit"
        @delete="confirmDeleteStatusPage"
        @post-update="openPostUpdate"
        @view-updates="openNoticeHistory"
        @manage-domains="openDomainsFromList"
      />
    </div>

    <!-- Duplicate check dialog -->
    <ODialog
      v-model:open="showDuplicateDialog"
      persistent
      size="sm"
      :title="t('synthetics.dialog.duplicateTitle')"
      :primary-button-label="t('common.save')"
      :secondary-button-label="t('common.cancel')"
      :primary-button-disabled="isDuplicating || !duplicateName.trim() || !duplicateSource"
      data-test="synthetic-monitoring-duplicate-dialog"
      @click:primary="saveDuplicate"
      @click:secondary="showDuplicateDialog = false"
    >
      <div class="flex flex-col gap-3 py-1">
        <OInput
          v-model="duplicateName"
          :label="t('synthetics.checkDetails.name')"
          :placeholder="t('synthetics.checkDetails.namePlaceholder')"
          data-test="synthetic-monitoring-duplicate-name-input"
        />
        <!-- Wrapper carries the data-test: SelectFolderDropDown has a fragment
             root, so attrs cannot fall through to it. Keyed on the source check
             so the dropdown re-seeds its selection from :active-folder-id for
             each row it is opened against. -->
        <div data-test="synthetic-monitoring-duplicate-folder-select">
          <SelectFolderDropDown
            :key="String(duplicateTarget?.id ?? '')"
            type="synthetics"
            :active-folder-id="duplicateFolder"
            @folder-selected="duplicateFolder = $event.value"
          />
        </div>
      </div>
    </ODialog>

    <!-- Bulk delete confirmation dialog -->
    <ODialog
      v-model:open="showBulkDeleteConfirm"
      size="sm"
      :title="t('synthetics.dialog.bulkDeleteTitle')"
      :primary-button-label="t('synthetics.table.delete')"
      :secondary-button-label="t('common.cancel')"
      primary-button-variant="destructive"
      data-test="synthetic-monitoring-bulk-delete-dialog"
      @click:primary="bulkDeleteMonitors"
      @click:secondary="showBulkDeleteConfirm = false"
    >
      <p class="py-2">
        {{ t("synthetics.dialog.bulkDeleteBody", { count: bulkDeleteCount }) }}
      </p>
    </ODialog>

    <!-- Delete blocked: other checks reference this one (or, in bulk, one outside the selection). -->
    <ODialog
      v-model:open="blockedDeleteOpen"
      size="sm"
      :title="blockedDelete?.title ?? raw('')"
      :primary-button-label="t('common.ok')"
      data-test="synthetic-monitoring-blocked-delete-dialog"
      @click:primary="blockedDelete = null"
    >
      <div class="flex flex-col gap-3 py-1">
        <p class="m-0">{{ t("synthetics.delete.blockedBody") }}</p>
        <ul class="m-0 flex list-none flex-col gap-1 p-0">
          <li v-for="ref in blockedDelete?.references ?? []" :key="ref.id">
            <router-link
              :to="
                syntheticsEditRoute(
                  { orgIdentifier: orgIdentifier, folderId: ref.folder_id },
                  ref.id,
                )
              "
              class="text-text-link text-sm"
              :data-test="`synthetic-monitoring-blocked-delete-ref-${ref.id}`"
            >
              {{ ref.name }}
            </router-link>
          </li>
        </ul>
        <p v-if="(blockedDelete?.hidden ?? 0) > 0" class="text-text-secondary m-0 text-xs">
          {{ t("synthetics.delete.hiddenReferences", { count: blockedDelete?.hidden ?? 0 }) }}
        </p>
      </div>
    </ODialog>

    <!-- Agent setup drawer — private locations only, so enterprise only -->
    <AgentSetupDrawer
      v-if="privateLocationsEnabled"
      v-model:open="showSetupDrawer"
      :install="setupInstall"
      :location-name="setupLocationName"
      :location-id="setupLocationId"
      :token="setupData?.token"
      :org="setupData?.org"
      :o2-url="setupData?.o2_url"
      :script-url="setupData?.script_url"
    />

    <!-- Delete location confirmation -->
    <ODialog
      v-model:open="showDeleteLocation"
      size="sm"
      :title="t('synthetics.privateLocations.deleteTitle')"
      :primary-button-label="t('synthetics.table.delete')"
      :secondary-button-label="t('common.cancel')"
      primary-button-variant="destructive"
      data-test="synthetic-monitoring-delete-location-dialog"
      @click:primary="deleteLocation"
      @click:secondary="showDeleteLocation = false"
    >
      <i18n-t keypath="synthetics.privateLocations.deleteBody" tag="p" class="py-2">
        <template #name>
          <span
            data-test="synthetic-monitoring-delete-location-name"
            class="text-text-heading font-semibold break-all"
            >{{ locationToDelete?.label }}</span
          >
        </template>
      </i18n-t>
    </ODialog>

    <!-- Move checks dialog -->
    <MoveAcrossFolders
      type="synthetics"
      :module-id="monitorsToMove"
      :active-folder-id="activeFolderId"
      :open="showMoveDialog"
      data-test="synthetic-monitoring-move-dialog"
      @updated="onMoveUpdated"
      @update:open="showMoveDialog = $event"
    />

    <!-- Check type picker modal -->
    <ODialog
      v-model:open="showTypePicker"
      :title="t('synthetics.newCheck.modalTitle')"
      size="sm"
      data-test="synthetic-monitoring-check-type-picker-dialog"
    >
      <div class="flex flex-col gap-4">
        <div class="flex items-center gap-1.5 ps-3">
          <OIcon name="folder-outline" size="sm" class="text-text-secondary" />
          <OText variant="meta">
            {{ t("synthetics.newCheck.willBeCreatedIn") }} <strong>{{ activeFolderName }}</strong>
            {{ t("synthetics.newCheck.folder") }}
          </OText>
        </div>
        <CheckTypePicker
          :draft-saved-at="newCheckDraftSavedAtByType"
          variant="modal"
          layout="row"
          data-test="synthetic-monitoring-check-type-picker-modal"
          @select="onTypeSelected"
        />
      </div>
    </ODialog>

    <!-- Create status page -->
    <CreateStatusPageDialog
      v-model:open="showCreateStatusPage"
      :org-identifier="orgIdentifier"
      @created="onStatusPageCreated"
    />

    <!-- Post update -->
    <PostUpdateDialog
      v-if="postUpdatePage"
      v-model:open="showPostUpdate"
      :org-identifier="orgIdentifier"
      :page-id="postUpdatePage.id"
      :page-name="postUpdatePage.name"
      :components="pageComponents"
      @posted="refreshPageHealth(postUpdatePage.id)"
    />

    <!-- Notice history -->
    <NoticeHistoryDialog
      v-if="noticeHistoryPage"
      v-model:open="showNoticeHistory"
      :org-identifier="orgIdentifier"
      :page-id="noticeHistoryPage.id"
      :page-name="noticeHistoryPage.name"
      :components="pageComponents"
      @deleted="refreshPageHealth(noticeHistoryPage.id)"
    />

    <!-- Custom domains -->
    <DomainsDialog
      v-if="domainsPage"
      v-model:open="showDomains"
      :org-identifier="orgIdentifier"
      :key="domainsPage.id"
      :page-id="domainsPage.id"
      :page-name="domainsPage.name"
      :initial-domains="domainsSeed"
      :initial-domains-read-seq="domainsSeedReadSeq"
    />
  </OPageLayout>
</template>

<script setup lang="ts">
import type { ActiveDowntime } from "@/services/downtimes";
import { syntheticsKeys } from "@/services/synthetics.querykeys";
import { queryClient } from "@/composables/query/queryClient";
import { useQuery } from "@tanstack/vue-query";
import { syntheticsMonitorsQuery } from "@/services/synthetics.queries";
import { ref, computed, onMounted, watch, nextTick } from "vue";
import { useRoute, useRouter } from "vue-router";
import { useActiveFolderContext } from "@/composables/contextProviders/activeFolder";
import { useStore } from "vuex";
import config from "@/aws-exports";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import ORefreshButton from "@/lib/core/RefreshButton/ORefreshButton.vue";
import OInput from "@/lib/forms/Input/OInput.vue";
import OTabs from "@/lib/navigation/Tabs/OTabs.vue";
import FeatureLockExempt from "@/components/common/FeatureLockExempt.vue";
import OTab from "@/lib/navigation/Tabs/OTab.vue";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import OText from "@/lib/core/Typography/OText.vue";
import MonitorTable from "@/components/synthetic-monitoring/MonitorTable.vue";
import PrivateLocations from "@/views/synthetics/PrivateLocations.vue";
import StatusPagesList from "@/views/synthetics/status-pages/StatusPagesList.vue";
import CreateStatusPageDialog from "@/views/synthetics/status-pages/CreateStatusPageDialog.vue";
import PostUpdateDialog from "@/views/synthetics/status-pages/PostUpdateDialog.vue";
import NoticeHistoryDialog from "@/views/synthetics/status-pages/NoticeHistoryDialog.vue";
import DomainsDialog from "@/views/synthetics/status-pages/DomainsDialog.vue";
import { nextDomainsReadSeq } from "@/views/synthetics/status-pages/domainsReadSeq";
import statusPagesService, {
  type StatusPageListItem,
  type PreviewResponse,
  type StatusPageDomain,
} from "@/services/status_pages";
import SyntheticsVariablesTab from "@/components/synthetics/variables/SyntheticsVariablesTab.vue";
import AgentSetupDrawer from "@/components/synthetic-monitoring/AgentSetupDrawer.vue";
import CheckTypePicker from "@/components/synthetics/CheckTypePicker.vue";
import { selectSyntheticsFolder } from "@/utils/synthetics/selectFolder";
import FolderList from "@/components/common/sidebar/FolderList.vue";
import MoveAcrossFolders from "@/components/common/sidebar/MoveAcrossFolders.vue";
import SelectFolderDropDown from "@/components/common/sidebar/SelectFolderDropDown.vue";
import {
  mapResponseToBrowserCheck,
  buildCreateBrowserTestPayload,
  mapResponseToProtocolCheck,
  buildCreateProtocolCheckPayload,
} from "@/utils/synthetics/buildPayload";
import {
  SYNTHETIC_CHECK_TYPES,
  type AgentSetup,
  type SyntheticCheckType,
  type SyntheticLocation,
} from "@/types/synthetics";
import { CHECK_TYPE_CARDS } from "@/constants/synthetics";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import OStatStrip from "@/lib/data/StatStrip/OStatStrip.vue";
import type { StatItem } from "@/lib/data/StatStrip/OStatStrip.types";
import syntheticsService from "@/services/synthetics";
import analytics from "@/services/product_analytics";
import { locationDisplayLabel } from "@/utils/synthetics/format";
import { statusFromRunClass } from "@/utils/synthetics/runClass";
import {
  syntheticsCreateRoute,
  syntheticsEditRoute,
  syntheticsNavContextFromRoute,
  syntheticsResultsRoute,
  statusPageEditRoute,
} from "@/utils/synthetics/routes";
import { getFoldersListByType } from "@/utils/commons";
import { forbiddenState, type ForbiddenState } from "@/utils/featureGate";
import { toast } from "@/lib/feedback/Toast/useToast";
import { useConfirmDialog } from "@/composables/useConfirmDialog";
import useBreakpoint from "@/composables/useBreakpoint";
import { useListViewState } from "@/composables/useListViewState";
import { useQueryWriter } from "@/composables/useQueryWriter";
import { watchPaletteAdd } from "@/utils/paletteIntent";
import { useEditorDraftIds } from "@/composables/useEditorDraft";
import { deleteEditorDraftsFor } from "@/utils/drafts/editorDraftStore";
import EditorDraftDot from "@/components/common/drafts/EditorDraftDot.vue";
import { matchesAnyKey, readFilterKeys } from "@/utils/filterKeys";

const router = useRouter();
const route = useRoute();
const store = useStore();
const { t } = useI18nTyped();
const { confirm } = useConfirmDialog();

// The folder pick and a consumed ?domains key both write the query; see useQueryWriter.
const { write: writeQuery, holds: queryHolds } = useQueryWriter(route, router);
const { isMobile, lgUp } = useBreakpoint();

// ── API types ──────────────────────────────────────────────────────────
type SyntheticsSection = "checks" | "private" | "status-pages" | "variables";

interface ApiMonitorFrequency {
  type: string;
  interval: number;
  cron: string;
}

interface ApiMonitor {
  id: string;
  org_id: string;
  folder_id: string;
  name: string;
  description: I18nText;
  tags: string[];
  type: string;
  target: string;
  frequency: ApiMonitorFrequency;
  locations: string[];
  enabled: boolean;
  status: string;
  /** Class of the newest finalized run (0 unknown … 5 misconfigured); absent on older servers. */
  last_run_class?: number;
  /** When the current class began, in microseconds. */
  last_run_class_at?: number;
  created_at: number;
  updated_at: number;
  last_triggered_at: number;
  last_check_at: number | null;
  last_response_ms: number | null;
  /** Expanded step count (browser); null means unreadable, which is not zero steps. */
  steps: number | null;
  /** How many other checks reference this one as a subtest. */
  referenced_by: number;
  /** Absent for a check with no subtest reference. */
  reference_state?: "ok" | "missing" | "nested";
  active_downtime?: ActiveDowntime | null;
}

// ── Helpers ────────────────────────────────────────────────────────────
function formatFrequency(f: ApiMonitorFrequency): string {
  const n = f.interval;
  switch (f.type) {
    case "seconds":
      return `${n}s`;
    case "minutes":
      return `${n}m`;
    case "hours":
      return `${n}h`;
    case "days":
      return `${n}d`;
    default:
      return f.cron || `${n}${f.type[0]}`;
  }
}

function formatTimeAgo(microseconds: number): string {
  const diffMs = Date.now() - Math.floor(microseconds / 1000);
  const s = Math.floor(diffMs / 1000);
  if (s < 60) return t("synthetics.secondsAgo", { count: s });
  const m = Math.floor(s / 60);
  if (m < 60) return t("synthetics.minutesAgo", { count: m });
  const h = Math.floor(m / 60);
  if (h < 24) return t("synthetics.hoursAgo", { count: h });
  return t("synthetics.daysAgo", { count: Math.floor(h / 24) });
}

/**
 * Backend check status -> UI status key. The API sends strings, but the
 * numeric enum (0 unknown, 1 passed, 2 warning, 3 failed, 4 error) may also
 * reach us; anything unmapped becomes "unknown" so it never renders blank.
 */
const MONITOR_STATUS_BY_NUMBER: Record<number, string> = {
  0: "unknown",
  1: "passed",
  2: "warning",
  3: "failed",
  4: "error",
};
const KNOWN_MONITOR_STATUSES = new Set(["passed", "warning", "failed", "error", "unknown"]);
function normalizeMonitorStatus(status: unknown): string {
  if (typeof status === "number") return MONITOR_STATUS_BY_NUMBER[status] ?? "unknown";
  const s = String(status ?? "").toLowerCase();
  return KNOWN_MONITOR_STATUSES.has(s) ? s : "unknown";
}

function mapMonitor(m: ApiMonitor) {
  return {
    id: m.id,
    name: m.name,
    description: m.description,
    tags: m.tags,
    url: m.target,
    type: m.type.toUpperCase(),
    interval: formatFrequency(m.frequency),
    status: statusFromRunClass(m.last_run_class, normalizeMonitorStatus(m.status)),
    // When the current run class began: drives "Not measured since 10:36 UTC".
    statusSince: m.last_run_class_at || null,
    responseTime: m.last_response_ms,
    locations: m.locations,
    lastCheck: m.last_check_at !== null ? formatTimeAgo(m.last_check_at) : "—",
    // Raw microsecond epoch — drives the relative Last Check cell.
    lastCheckAt: m.last_check_at,
    enabled: m.enabled,
    uptime: null as number | null,
    history: [] as unknown[],
    folderId: m.folder_id,
    lastTriggeredAt: m.last_triggered_at,
    steps: m.steps,
    referencedBy: m.referenced_by,
    referenceState: m.reference_state,
    active_downtime: m.active_downtime ?? null,
  };
}

type DisplayMonitor = ReturnType<typeof mapMonitor>;

// ── Data loading ───────────────────────────────────────────────────────
// Start in loading state so the table shows the skeleton on first render
// instead of briefly flashing the empty state before the fetch completes.
// The folder a read is currently aimed at. `loadMonitors` may be handed a
// folder the route refs have not caught up with, and "search across folders"
// means *no* folder, so the key tracks this rather than `activeFolderId`.
const orgIdentifier = computed<string>(
  () => (store.state as any).selectedOrganization?.identifier ?? "",
);

const protocolDrafts = useEditorDraftIds("synthetic_check");
const browserDrafts = useEditorDraftIds("synthetic_browser");
const hasNewCheckDraft = computed(
  () =>
    browserDrafts.hasNew ||
    SYNTHETIC_CHECK_TYPES.some((type) => type !== "browser" && protocolDrafts.hasNewVariant(type)),
);
/** Each type's new-check draft time: the browser test has its own kind, a protocol check one slot per type. */
const newCheckDraftSavedAtByType = computed(() =>
  Object.fromEntries(
    SYNTHETIC_CHECK_TYPES.map((type) => [
      type,
      type === "browser" ? browserDrafts.savedAt(null) : protocolDrafts.savedAtVariant(type),
    ]),
  ),
);
/** The newest of the new-check drafts, browser or any protocol type. */
const newCheckDraftSavedAt = computed(() => {
  const times = Object.values(newCheckDraftSavedAtByType.value).filter(
    (at): at is number => at !== null,
  );
  return times.length ? Math.max(...times) : null;
});
/** Check id to its newest draft's time; one scan per kind, not per row. */
const checkDraftSavedAt = computed(() => {
  const map: Record<string, number> = {};
  for (const drafts of [protocolDrafts, browserDrafts]) {
    for (const id of drafts.ids) {
      const at = drafts.savedAt(id) ?? 0;
      map[id] = Math.max(map[id] ?? 0, at);
    }
  }
  return map;
});

function dropCheckDrafts(ids: string[]) {
  const org = orgIdentifier.value;
  for (const entityId of ids) {
    deleteEditorDraftsFor({ kind: "synthetic_check", org, entityId });
    deleteEditorDraftsFor({ kind: "synthetic_browser", org, entityId });
  }
}

const readFolder = ref<string | undefined>(undefined);
// Distinct from readFolder being undefined, which is the "All folders" scope.
const folderResolved = ref(false);

const monitorsList = useQuery(() =>
  Object.assign(syntheticsMonitorsQuery(orgIdentifier.value, readFolder.value), {
    enabled: !!orgIdentifier.value && folderResolved.value,
  }),
);

const foldersLoaded = ref(false);
const foldersFailed = ref(false);
// Without a listable folder no check request runs, so the folder list's own 403 is the denial.
const foldersForbidden = ref<ForbiddenState>(false);
const loading = computed(
  () => !foldersLoaded.value || (!!activeFolderId.value && monitorsList.isPending.value),
);
// A 403 lands in the query's error rather than a loader's catch, so derive the no-access state from it.
const forbidden = computed(() => {
  const e: any = monitorsList.error.value;
  return foldersForbidden.value || forbiddenState(e) || e?.status === 403;
});
// With no folder to read, no checks request runs, so an empty table would hide the failure.
const foldersError = computed(() =>
  foldersFailed.value && !foldersForbidden.value && !folderResolved.value
    ? t("synthetics.checkDetails.foldersUnavailable")
    : null,
);
// Request in flight, with rows still on screen — the refresh button's
// spinner. `loading` stays for the skeleton, which only a cold read wants.
const fetching = monitorsList.isFetching;
const lastUpdatedAt = monitorsList.dataUpdatedAt;

/** Resolves once orgIdentifier is populated — on browser back-navigation the
 *  store may not be hydrated synchronously yet. */
function waitForOrgIdentifier(): Promise<void> {
  if (orgIdentifier.value) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const stop = watch(orgIdentifier, (val) => {
      if (val) {
        stop();
        resolve();
      }
    });
  });
}

async function loadMonitors(folderId?: string, force = false) {
  if (!orgIdentifier.value) return;
  const targetFolder =
    folderId !== undefined
      ? folderId
      : searchAcrossFolders.value
        ? undefined
        : activeFolderId.value;
  if (!foldersLoaded.value || (!targetFolder && !searchAcrossFolders.value)) return;
  readFolder.value = targetFolder;
  folderResolved.value = true;
  // Let the key pick up the new folder before asking for the data.
  await nextTick();
  if (force) await monitorsList.refetch();
}

async function loadFolders() {
  // A request before the org hydrates would fail and leave no folder to read checks from.
  await waitForOrgIdentifier();
  try {
    const folders = await getFoldersListByType(store, "synthetics");
    const folder = selectSyntheticsFolder(folders, route.query.folder);
    activeFolderId.value = folder ?? "";
    clearFolderFailure();
  } catch (err) {
    console.error("[synthetics] failed to load folders", err);
    foldersFailed.value = true;
    foldersForbidden.value = forbiddenState(err);
  } finally {
    foldersLoaded.value = true;
  }
}

// A delete that leaves no listable folder empties the list, which the server answers with a 403.
watch(
  () => (store.state as any).organizationData?.foldersByType?.synthetics,
  (folders) => {
    if (!foldersLoaded.value || folders?.length !== 0) return;
    foldersFailed.value = true;
    foldersForbidden.value = true;
  },
);

// The sidebar refetches on remount, so its success must lift a denial this page saw earlier.
function clearFolderFailure() {
  foldersFailed.value = false;
  foldersForbidden.value = false;
}

/** Refresh retries a failed folder load, since no check can be read without a folder. */
async function refreshMonitors() {
  if (foldersFailed.value) await loadFolders();
  await loadMonitors(undefined, true);
}

async function initPage() {
  // Load folders first so the sidebar tablist renders with data.
  await loadFolders();

  await loadMonitors(activeFolderId.value);

  // Load locations after monitors — not critical for initial render.
  loadLocations();
}

onMounted(() => {
  initPage();
});

// Private locations are pools served by long-running agents deployed inside the
// customer's network, and that agent fleet is the one part of synthetics that
// is enterprise. Gated on its own /config flag rather than on
// `synthetics_enabled`, so an OSS build shows synthetics without offering a
// location kind it cannot serve.
const privateLocationsEnabled = computed(() =>
  Boolean(store.state.zoConfig?.synthetics_private_locations_enabled),
);

// A ?section for a tab this build does not render falls back to Checks rather than landing on a tab that is not shown.
const sectionFromQuery = (value: unknown): SyntheticsSection => {
  if (value === "private" && privateLocationsEnabled.value) return "private";
  if (value === "status-pages") return "status-pages";
  if (value === "variables") return "variables";
  return "checks";
};
const initialSection = sectionFromQuery(route.query.section);
const variablesTabRef = ref<InstanceType<typeof SyntheticsVariablesTab> | null>(null);
const activeSection = ref<SyntheticsSection>(initialSection);
// Replace, not push, so a tab click adds no history entry; the key is always written so the URL matches the tab.
watch(activeSection, (section) => {
  if (route.query.section !== section) {
    // Through the shared writer, and a link's key never follows the user to another tab.
    writeQuery(
      { section, ...(section === "status-pages" ? {} : { domains: undefined }) },
      "replace",
    );
  }
});
watch(
  () => route.query.section,
  (s) => {
    const next = sectionFromQuery(s);
    if (activeSection.value !== next) activeSection.value = next;
  },
);
// Private Locations data is never fetched on initial render (only on manual
// refresh or after a delete) — load it the first time the tab is actually
// opened, so switching to it isn't silently empty.
let privateLocationsLoaded = false;
let statusPagesLoadedOnce = false;
watch(
  activeSection,
  async (val) => {
    if (val === "private" && !privateLocationsLoaded) {
      privateLocationsLoaded = true;
      // On browser back-navigation the org identifier may not be hydrated yet
      // at this point — wait for it, otherwise the fetch fires against an
      // empty org and the tab is stuck showing 0 rows forever.
      await waitForOrgIdentifier();
      loadPrivateLocations();
    }
    if (val === "status-pages" && !statusPagesLoadedOnce) {
      statusPagesLoadedOnce = true;
      await waitForOrgIdentifier();
      loadStatusPages();
    }
  },
  { immediate: true },
);
const savedView = useListViewState("synthetics", {
  folder: "",
  activeTab: "all",
  statusFilter: [] as string[],
  typeFilter: "all",
  locationFilter: "all",
  search: "",
  currentPage: 1,
  pageSize: 20,
  sortBy: "",
  sortOrder: "asc" as "asc" | "desc",
});
const activeTab = ref(savedView.activeTab);
const monitorTableMode = computed(() => (activeTab.value === "browser" ? "browser" : "all"));
const isStatusKey = (key: string): key is string => !!key && key !== "all";
const statusFilters = ref<string[]>(readFilterKeys(savedView.statusFilter, isStatusKey));
const typeFilter = ref(savedView.typeFilter);
const locationFilter = ref(savedView.locationFilter);
const search = ref(savedView.search);
const currentPage = ref(savedView.currentPage);
const pageSize = ref(savedView.pageSize);
const sortBy = ref(savedView.sortBy);
const sortOrder = ref<"asc" | "desc">(savedView.sortOrder);
const monitorTableRef = ref<InstanceType<typeof MonitorTable> | null>(null);

watch([activeTab, statusFilters, typeFilter, locationFilter, search], () => {
  currentPage.value = 1;
});
watch(
  [
    activeTab,
    statusFilters,
    typeFilter,
    locationFilter,
    search,
    currentPage,
    pageSize,
    sortBy,
    sortOrder,
  ],
  () => {
    Object.assign(savedView, {
      folder: activeFolderId.value,
      activeTab: activeTab.value,
      statusFilter: statusFilters.value,
      typeFilter: typeFilter.value,
      locationFilter: locationFilter.value,
      search: search.value,
      currentPage: currentPage.value,
      pageSize: pageSize.value,
      sortBy: sortBy.value,
      sortOrder: sortOrder.value,
    });
  },
);
// The first data load makes TanStack reset to page 0 on its own deferred queue; setTimeout(0) runs after it so the restored page wins.
let pageRestored = false;
watch(loading, (isLoading) => {
  if (isLoading || pageRestored) return;
  pageRestored = true;
  setTimeout(() => monitorTableRef.value?.restorePage?.(currentPage.value), 0);
});
const showTypePicker = ref(false);

// ── Folder state ───────────────────────────────────────────────────────
const activeFolderId = ref<string>("");
useActiveFolderContext("synthetics", () =>
  activeSection.value === "checks" ? activeFolderId.value : undefined,
);
const searchAcrossFolders = ref(false);

const updateActiveFolderId = (folderId: string) => {
  activeFolderId.value = folderId;
};

const activeFolderName = computed(() => {
  const folders: any[] = (store.state as any).organizationData?.foldersByType?.synthetics ?? [];
  const folder = folders.find((f: any) => f.folderId === activeFolderId.value);
  return folder?.name ?? activeFolderId.value;
});

watch(activeFolderId, async (newFolderId, oldFolderId) => {
  if (oldFolderId || (savedView.folder && savedView.folder !== newFolderId)) currentPage.value = 1;
  savedView.folder = newFolderId;
  if (!newFolderId) {
    folderResolved.value = false;
    return;
  }
  selectedMonitorIds.value = [];
  duplicateFolder.value = newFolderId;
  if (searchAcrossFolders.value) {
    searchAcrossFolders.value = false;
  }
  // Only write when the folder is not already in the URL. A mailed ?domains link, committed or
  // still being removed, is replaced rather than pushed past, so Back cannot return to it.
  if (route.query.folder !== newFolderId) {
    writeQuery({ folder: newFolderId }, queryHolds("domains") ? "replace" : "push");
  }
  await loadMonitors(newFolderId);
});

watch(searchAcrossFolders, async (newVal) => {
  selectedMonitorIds.value = [];
  if (newVal) {
    await loadMonitors(undefined);
  } else {
    await loadMonitors(activeFolderId.value);
  }
});

// ── Multi-select & bulk ops ────────────────────────────────────────────
const selectedMonitorIds = ref<string[]>([]);
const showMoveDialog = ref(false);
const showBulkDeleteConfirm = ref(false);
// Set on open and never cleared: the selection empties before the dialog finishes closing.
const bulkDeleteCount = ref(0);
const monitorsToMove = ref<string[]>([]);

// Both delete handlers' 409s render here, with distinct titles for a named parent vs outside ones.
interface BlockedReference {
  id: string;
  name: string;
  folder_id: string;
}
const blockedDelete = ref<{
  title: I18nText;
  references: BlockedReference[];
  hidden: number;
} | null>(null);
const blockedDeleteOpen = computed({
  get: () => blockedDelete.value !== null,
  set: (open: boolean) => {
    if (!open) blockedDelete.value = null;
  },
});

const showDuplicateDialog = ref(false);
const duplicateTarget = ref<any>(null);
const duplicateName = ref("");
const duplicateFolder = ref(activeFolderId.value);
// Full check fetched when the dialog opens — the duplicate is built from this,
// so submitting stays instant and a failed fetch surfaces before the form is filled.
const duplicateSource = ref<any>(null);
// "browser" | "http" | "tcp" | "tls" | "ssh" — picks the mapper/payload builder.
const duplicateSourceType = ref<string>("browser");
const isDuplicating = ref(false);

const openBulkDeleteConfirm = () => {
  bulkDeleteCount.value = selectedMonitorIds.value.length;
  showBulkDeleteConfirm.value = true;
};

const bulkDeleteMonitors = async () => {
  const org = orgIdentifier.value;
  bulkActionLoading.value = true;
  const dismiss = toast({
    variant: "loading",
    message: t("synthetics.toast.bulkDeleteToast"),
    timeout: 0,
  });
  try {
    await syntheticsService.bulkDelete(
      org,
      { ids: selectedMonitorIds.value },
      searchAcrossFolders.value ? undefined : activeFolderId.value,
    );
    // The bulk endpoint deletes all ids or fails, so a resolved call removed every selected test.
    analytics.track("synthetic_test_deleted", { count: selectedMonitorIds.value.length });
    dropCheckDrafts(selectedMonitorIds.value.map(String));
    selectedMonitorIds.value = [];
    dismiss();
    toast({ variant: "success", message: t("synthetics.toast.bulkDeleteSuccess") });
    await loadMonitors(undefined, true);
  } catch (err: any) {
    dismiss();
    // §5.3 ignores blockers inside the delete set, so a 409 here has no single check to name.
    if (err?.response?.status === 409 && err.response.data?.code === "child_referenced") {
      blockedDelete.value = {
        title: t("synthetics.delete.blockedBulkTitle", { count: selectedMonitorIds.value.length }),
        references: err.response.data.references ?? [],
        hidden: err.response.data.hidden_reference_count ?? 0,
      };
    } else {
      toast({
        variant: "error",
        message:
          err?.response?.data?.message ||
          err?.response?.data?.error ||
          t("synthetics.toast.bulkDeleteFailed"),
      });
      console.error("[synthetics] bulk delete failed", err);
    }
  } finally {
    showBulkDeleteConfirm.value = false;
    bulkActionLoading.value = false;
  }
};

const moveMultipleMonitors = () => {
  monitorsToMove.value = [...selectedMonitorIds.value];
  showMoveDialog.value = true;
};

const moveSingleMonitor = (row: any) => {
  monitorsToMove.value = [String(row.id)];
  showMoveDialog.value = true;
};

const onMoveUpdated = async () => {
  selectedMonitorIds.value = [];
  showMoveDialog.value = false;
  await loadMonitors(undefined, true);
};

// ── Row click → Monitor Results page ───────────────────────────────────
const openDetail = (monitor: any) => {
  // `folderId`, not `folder_name` — the server gates RBAC on the folder ID, and
  // the display name degrades to "—" before the folder list has loaded.
  router.push(
    syntheticsResultsRoute(
      { orgIdentifier: orgIdentifier.value, folderId: monitor.folderId ?? activeFolderId.value },
      String(monitor.id),
      { name: monitor.name, lastTriggeredAt: monitor.lastTriggeredAt },
    ),
  );
};

const typeTabs = computed(() => [
  { key: "all", label: t("synthetics.tabs.all"), icon: "format-list-bulleted" },
  ...SYNTHETIC_CHECK_TYPES.map((ct) => ({
    key: ct,
    label: t(`synthetics.tabs.${ct}`),
    icon: CHECK_TYPE_CARDS.find((c) => c.type === ct)?.icon,
  })),
]);

const onTabChange = (v: unknown) => {
  const tab = v as string;
  activeTab.value = tab;
  typeFilter.value = tab === "all" ? "all" : tab.toUpperCase();
};

// ── Private locations tab ──────────────────────────────────────────────
const privateLocations = ref<SyntheticLocation[]>([]);
const locationsLoading = ref(false);
const showSetupDrawer = ref(false);
const setupInstall = ref<string | null>(null);
const setupLocationName = ref<string | null>(null);
const setupLocationId = ref<string | null>(null);
const setupData = ref<AgentSetup | null>(null);
const showDeleteLocation = ref(false);
const locationToDelete = ref<SyntheticLocation | null>(null);

const locationsForbidden = ref<ForbiddenState>(false);

async function loadPrivateLocations() {
  locationsLoading.value = true;
  locationsForbidden.value = false;
  try {
    const res = await syntheticsService.getLocations(orgIdentifier.value);
    const all: SyntheticLocation[] = (res.data as any).locations ?? [];
    privateLocations.value = all.filter((l) => l.kind === "private");
  } catch (err) {
    locationsForbidden.value = forbiddenState(err);
    console.error("[synthetics] failed to load private locations", err);
  } finally {
    locationsLoading.value = false;
  }
}

/** Opens the setup drawer. Without a row: the org-level composer (agent
 *  declares its location via AGENT_LOCATION — the row auto-appears on first
 *  register). With a row: pinned to that location via --location-id. */
async function openSetupDrawer(row?: SyntheticLocation) {
  setupInstall.value = null;
  setupLocationName.value = row?.label ?? null;
  setupLocationId.value = row?.id ?? null;
  showSetupDrawer.value = true;
  try {
    const res = await syntheticsService.getAgentSetup(orgIdentifier.value);
    setupData.value = (res.data ?? null) as AgentSetup | null;
    setupInstall.value = (res.data as any)?.install ?? null;
  } catch (err) {
    console.error("[synthetics] failed to load agent setup", err);
  }
}

const confirmDeleteLocation = (row: SyntheticLocation) => {
  locationToDelete.value = row;
  showDeleteLocation.value = true;
};

async function deleteLocation() {
  if (!locationToDelete.value) return;
  try {
    await syntheticsService.deleteLocation(orgIdentifier.value, locationToDelete.value.id);
    toast({ variant: "success", message: t("synthetics.privateLocations.toast.deleted") });
    await loadPrivateLocations();
  } catch (err: any) {
    toast({
      variant: "error",
      message:
        err?.response?.data?.message ||
        err?.response?.data?.error ||
        t("synthetics.privateLocations.toast.deleteFailed"),
    });
  } finally {
    showDeleteLocation.value = false;
    locationToDelete.value = null;
  }
}

// ── Status pages tab ───────────────────────────────────────────────────
const statusPages = ref<StatusPageListItem[]>([]);
const statusPagesLoading = ref(false);
const statusPagesForbidden = ref<ForbiddenState>(false);
const statusPagesLoaded = ref(false);
const showCreateStatusPage = ref(false);

// The variable form lives in the Variables tab, which may mount only after the pick.
const addVariablePending = ref(false);
const paletteHost = { routeName: () => route.name };
watchPaletteAdd(
  router,
  () => route.query,
  () => (showCreateStatusPage.value = true),
  {
    ...paletteHost,
    action: "addStatusPage",
  },
);
watchPaletteAdd(
  router,
  () => route.query,
  () => (addVariablePending.value = sectionFromQuery(route.query.section) === "variables"),
  { ...paletteHost, action: "addVariable" },
);
watch(
  [addVariablePending, variablesTabRef],
  ([pending, tab]) => {
    if (!pending || !tab) return;
    addVariablePending.value = false;
    tab.addVariable();
  },
  { flush: "post" },
);

async function loadStatusPages() {
  if (!orgIdentifier.value) return;
  statusPagesLoading.value = true;
  statusPagesForbidden.value = false;
  try {
    const res = await statusPagesService.list(orgIdentifier.value);
    statusPages.value = (res.data as any).pages ?? [];
  } catch (err) {
    statusPagesForbidden.value = forbiddenState(err);
    console.error("[status-pages] failed to load", err);
  } finally {
    statusPagesLoading.value = false;
    statusPagesLoaded.value = true;
  }
}

// Patches one row's Health chip from a fresh, on-demand compute — the same
// path `preview` uses, not the rebuilder's cached snapshot. The list's
// `health` column otherwise only catches up on the rebuilder's own cadence
// (up to ZO_STATUS_PAGE_REBUILD_INTERVAL, default 60s), which reads as "my
// delete/post didn't do anything" to whoever just acted. Called right after
// a notice mutation (so the actor sees the true state immediately) and when
// a page's notices are loaded (so opening its history syncs a stale row).
async function refreshPageHealth(pageId: string) {
  if (!orgIdentifier.value) return;
  try {
    const res = await statusPagesService.preview(orgIdentifier.value, pageId);
    const overall = (res.data as PreviewResponse).current?.overall;
    if (!overall) return;
    const page = statusPages.value.find((p) => p.id === pageId);
    if (page && page.health !== overall) page.health = overall;
  } catch (err) {
    // Best-effort: the row just keeps showing its last-known (possibly
    // stale) health rather than blocking on this.
    console.error(`[status-pages] failed to refresh health for ${pageId}`, err);
  }
}

const openStatusPageEdit = (page: StatusPageListItem) => {
  router.push(
    statusPageEditRoute(
      {
        orgIdentifier: orgIdentifier.value,
        // The active folder is empty until the folder list loads.
        folderId: activeFolderId.value || syntheticsNavContextFromRoute(route).folderId,
      },
      page.id,
    ),
  );
};

const onStatusPageCreated = async (page: StatusPageListItem) => {
  // Drop straight into the full-page editor on the freshly created page.
  openStatusPageEdit(page);
};

const showPostUpdate = ref(false);
const postUpdatePage = ref<StatusPageListItem | null>(null);
// Shared by the post-update picker and the history dialog's affected-component chips.
const pageComponents = ref<{ id: string; name: string }[]>([]);

const loadPageComponents = async (pageId: string) => {
  pageComponents.value = [];
  try {
    const res = await statusPagesService.get(orgIdentifier.value, pageId);
    pageComponents.value = ((res.data as any).components ?? []).map((c: any) => ({
      id: c.id,
      name: c.name,
    }));
  } catch (err) {
    console.error("[status-pages] failed to load components for page", err);
  }
};

const openPostUpdate = async (page: StatusPageListItem) => {
  postUpdatePage.value = page;
  showPostUpdate.value = true;
  await loadPageComponents(page.id);
};

const showNoticeHistory = ref(false);
const noticeHistoryPage = ref<StatusPageListItem | null>(null);

const openNoticeHistory = async (page: StatusPageListItem) => {
  noticeHistoryPage.value = page;
  showNoticeHistory.value = true;
  refreshPageHealth(page.id);
  await loadPageComponents(page.id);
};

const showDomains = ref(false);
const domainsPage = ref<StatusPageListItem | null>(null);
// The rows a mailed link already fetched, so the dialog does not ask twice.
const domainsSeed = ref<StatusPageDomain[] | null>(null);
// The sequence number that read took when it started, so the dialog can tell it from the reload
// after an add.
const domainsSeedReadSeq = ref<number | null>(null);

const openDomains = (
  page: StatusPageListItem,
  seed: StatusPageDomain[] | null = null,
  readSeq: number | null = null,
) => {
  domainsPage.value = page;
  domainsSeed.value = seed;
  domainsSeedReadSeq.value = readSeq;
  showDomains.value = true;
};

// Bumped by anything that should cancel a mailed link still waiting on its domain read.
let domainsLinkSeq = 0;

// Opening a dialog from the list, or leaving Status Pages, wins over a link still in flight.
const openDomainsFromList = (page: StatusPageListItem) => {
  domainsLinkSeq++;
  openDomains(page);
};
watch(activeSection, (section) => {
  if (section !== "status-pages") domainsLinkSeq++;
});

// A mailed link carries ?domains=<page id>: once the list has loaded, drop the key and open the
// dialog only if the user can read that page's domains. Anything else opens nothing, silently.
watch(
  [() => route.query.domains, statusPagesLoaded, activeSection],
  async ([pageId, loaded, section]) => {
    if (typeof pageId !== "string" || !loaded || section !== "status-pages") return;
    const seq = ++domainsLinkSeq;
    const page = statusPages.value.find((p) => p.id === pageId);
    writeQuery({ domains: undefined }, "replace");
    if (!page || !(config.isCloud === "true" || config.isEnterprise === "true")) return;
    try {
      // Listing a page does not grant its domains, so ask silently before showing a dialog.
      const readSeq = nextDomainsReadSeq();
      const res = await statusPagesService.listDomains(orgIdentifier.value, page.id, {
        silentForbidden: true,
      });
      if (seq === domainsLinkSeq) openDomains(page, res.data, readSeq);
    } catch (err) {
      console.error("[status-pages] domains link not opened", err);
    }
  },
);

const confirmDeleteStatusPage = async (page: StatusPageListItem) => {
  const ok = await confirm({
    title: t("statusPages.dialog.deleteTitle"),
    messageKeypath: "statusPages.dialog.deleteBody",
    messageName: page.name,
    confirmVariant: "destructive",
  });
  if (!ok) return;
  const dismiss = toast({
    variant: "loading",
    message: t("statusPages.toast.deleting"),
    timeout: 0,
  });
  try {
    await statusPagesService.delete(orgIdentifier.value, page.id);
    deleteEditorDraftsFor({ kind: "status_page", org: orgIdentifier.value, entityId: page.id });
    statusPages.value = statusPages.value.filter((p) => p.id !== page.id);
    dismiss();
    toast({ variant: "success", message: t("statusPages.toast.deleted") });
  } catch (err: any) {
    dismiss();
    toast({
      variant: "error",
      message:
        err?.response?.data?.message ||
        err?.response?.data?.error ||
        t("statusPages.toast.deleteFailed"),
    });
    console.error("[status-pages] delete failed", err);
  }
};

const locationOpts = ref<{ label: I18nText; value: string }[]>([
  { label: t("synthetics.filters.allLocations"), value: "all" },
]);
// id -> "Name (region)" — checks store locations as ids (KSUID for private,
// "aws-us-east-1" for public); the table/tooltip need the human label.
const locationNames = ref<Record<string, string>>({});

async function loadLocations() {
  try {
    const res = await syntheticsService.getLocations(orgIdentifier.value);
    const locations: { id: string; label: string; region: string; provider: string }[] =
      (res.data as any).locations ?? [];
    locationOpts.value = [
      { label: t("synthetics.filters.allLocations"), value: "all" },
      ...locations.map((loc) => ({
        label: raw(locationDisplayLabel(loc.label, loc.region)),
        value: loc.id,
      })),
    ];
    locationNames.value = Object.fromEntries(
      locations.map((loc) => [loc.id, locationDisplayLabel(loc.label, loc.region)]),
    );
  } catch (err) {
    console.error("[synthetics] failed to load locations", err);
  }
}

// The list is the query, not a copy of it: a monitor write invalidates the
// synthetics scope and these rows repaint with no wiring here.
const monitors = computed<DisplayMonitor[]>(() =>
  folderResolved.value ? (monitorsList.data.value ?? []).map(mapMonitor) : [],
);

// Enrich monitors with folder names from Vuex store
const enrichedMonitors = computed(() => {
  const folders: any[] = (store.state as any).organizationData?.foldersByType?.synthetics ?? [];
  return monitors.value.map((m) => ({
    ...m,
    folder_name: folders.find((f: any) => f.folderId === m.folderId)?.name ?? m.folderId ?? "—",
  }));
});

// Monitors filtered by type, search, and location — used for status counts
// so they reflect the currently visible subset. Status is excluded so selecting
// "Failed" doesn't zero out all other status counts.
const filteredStatusMonitors = computed(() =>
  enrichedMonitors.value.filter(
    (m) =>
      (typeFilter.value === "all" || m.type === typeFilter.value) &&
      (locationFilter.value === "all" || m.locations.includes(locationFilter.value)) &&
      (!search.value ||
        m.name.toLowerCase().includes(search.value.toLowerCase()) ||
        m.url.toLowerCase().includes(search.value.toLowerCase())),
  ),
);

// Attention-first order, matching every other strip in the app. Counts come from
// `filteredStatusMonitors` (everything except the status facet itself), so the
// tiles keep their totals while a status is selected.
const summaryStats = computed<StatItem[]>(() => {
  const ms = filteredStatusMonitors.value;
  const total = ms.length;
  const count = (status: string) => ms.filter((m) => m.status === status).length;
  const v = (n: number): string | number => (total > 0 ? n : "—");
  const share = total > 0 ? total : undefined;
  const tiles: StatItem[] = [
    {
      key: "failed",
      label: t("synthetics.filters.failed"),
      value: v(count("failed")),
      icon: "error-outline",
      tone: "error",
      max: share,
      dataTest: "synthetics-summary-failed",
    },
    {
      key: "error",
      label: t("synthetics.filters.error"),
      value: v(count("error")),
      icon: "error-outline",
      tone: "error",
      max: share,
      dataTest: "synthetics-summary-error",
    },
    {
      key: "warning",
      label: t("synthetics.filters.warning"),
      value: v(count("warning")),
      icon: "warning-amber",
      tone: "warning",
      max: share,
      dataTest: "synthetics-summary-warning",
    },
    {
      key: "passed",
      label: t("synthetics.filters.passed"),
      value: v(count("passed")),
      icon: "check-circle",
      tone: "success",
      max: share,
      dataTest: "synthetics-summary-passed",
    },
  ];
  // Run classes an older server never sends: a tile only once a check is in one.
  const classTiles: StatItem[] = [
    {
      key: "misconfigured",
      label: t("synthetics.filters.misconfigured"),
      value: v(count("misconfigured")),
      icon: "error-outline",
      tone: "error",
      max: share,
      dataTest: "synthetics-summary-misconfigured",
    },
    {
      key: "partial",
      label: t("synthetics.filters.partial"),
      value: v(count("partial")),
      icon: "warning-amber",
      tone: "warning",
      max: share,
      dataTest: "synthetics-summary-partial",
    },
    {
      key: "not_measured",
      label: t("synthetics.filters.notMeasured"),
      value: v(count("not_measured")),
      icon: "help-outline",
      tone: "neutral",
      max: share,
      dataTest: "synthetics-summary-not-measured",
    },
  ];
  // Attention-first: misconfigured after failed, partial before warning, not measured last.
  const after: Record<string, string> = {
    misconfigured: "failed",
    partial: "error",
    not_measured: "passed",
  };
  for (const tile of classTiles.filter((c) => count(c.key) > 0)) {
    tiles.splice(tiles.findIndex((x) => x.key === after[tile.key]) + 1, 0, tile);
  }
  // "Unknown" only means something once a monitor has never reported.
  if (count("unknown") > 0) {
    tiles.push({
      key: "unknown",
      label: t("synthetics.labels.unknown"),
      value: v(count("unknown")),
      icon: "help-outline",
      tone: "neutral",
      max: share,
      dataTest: "synthetics-summary-unknown",
    });
  }
  tiles.push({
    key: "all",
    label: t("common.allStatuses"),
    value: v(total),
    icon: "monitor-heart",
    tone: "primary",
    dataTest: "synthetics-summary-total",
  });
  return tiles;
});

const filteredMonitors = computed(() =>
  enrichedMonitors.value.filter(
    (m) =>
      matchesAnyKey(statusFilters.value, m, (row, key) => row.status === key) &&
      (typeFilter.value === "all" || m.type === typeFilter.value) &&
      (locationFilter.value === "all" || m.locations.includes(locationFilter.value)) &&
      (!search.value ||
        m.name.toLowerCase().includes(search.value.toLowerCase()) ||
        m.url.toLowerCase().includes(search.value.toLowerCase())),
  ),
);

const hasActiveFilters = computed(
  () =>
    statusFilters.value.length > 0 || locationFilter.value !== "all" || search.value.trim() !== "",
);

const clearFilters = () => {
  search.value = "";
  statusFilters.value = [];
  locationFilter.value = "all";
};

const emptyMessage = computed(() =>
  activeTab.value === "browser" ? t("synthetics.empty.browserTests") : t("synthetics.empty.checks"),
);

// ── Selected monitors (resolved from IDs) ────────────────────────────────
const selectedMonitors = computed(() =>
  enrichedMonitors.value.filter((m) => selectedMonitorIds.value.includes(String(m.id))),
);

// ── Bulk actions ─────────────────────────────────────────────────────────

async function bulkPauseMonitors() {
  const toPause = selectedMonitors.value.filter((m) => m.enabled);
  if (toPause.length === 0) {
    toast({ variant: "error", message: t("synthetics.table.noEnabledToPause") });
    return;
  }
  bulkActionLoading.value = true;
  const dismiss = toast({
    variant: "loading",
    message: t("synthetics.table.bulkPauseToast", { count: toPause.length }),
    timeout: 0,
  });
  const results = await Promise.allSettled(
    toPause.map((m) =>
      syntheticsService.enable(orgIdentifier.value, String(m.id), { enabled: false }, m.folderId),
    ),
  );
  dismiss();
  const failed = results.filter((r) => r.status === "rejected").length;
  if (failed > 0) {
    toast({
      variant: "warning",
      message: t("synthetics.table.bulkPartialSuccess", {
        success: toPause.length - failed,
        fail: failed,
      }),
    });
  } else {
    toast({
      variant: "success",
      message: t("synthetics.table.bulkPauseSuccess", { count: toPause.length }),
    });
  }
  bulkActionLoading.value = false;
  selectedMonitorIds.value = [];
  await loadMonitors(undefined, true);
}

async function bulkEnableMonitors() {
  const toEnable = selectedMonitors.value.filter((m) => !m.enabled);
  if (toEnable.length === 0) {
    toast({ variant: "error", message: t("synthetics.table.noDisabledToEnable") });
    return;
  }
  bulkActionLoading.value = true;
  const dismiss = toast({
    variant: "loading",
    message: t("synthetics.table.bulkEnableToast", { count: toEnable.length }),
    timeout: 0,
  });
  const results = await Promise.allSettled(
    toEnable.map((m) =>
      syntheticsService.enable(orgIdentifier.value, String(m.id), { enabled: true }, m.folderId),
    ),
  );
  dismiss();
  const failed = results.filter((r) => r.status === "rejected").length;
  if (failed > 0) {
    toast({
      variant: "warning",
      message: t("synthetics.table.bulkPartialSuccess", {
        success: toEnable.length - failed,
        fail: failed,
      }),
    });
  } else {
    toast({
      variant: "success",
      message: t("synthetics.table.bulkEnableSuccess", { count: toEnable.length }),
    });
  }
  bulkActionLoading.value = false;
  selectedMonitorIds.value = [];
  await loadMonitors(undefined, true);
}

async function bulkTriggerMonitors() {
  const toTrigger = selectedMonitors.value.filter((m) => m.enabled);
  if (toTrigger.length === 0) {
    toast({ variant: "error", message: t("synthetics.table.noEnabledToTrigger") });
    return;
  }
  bulkActionLoading.value = true;
  const dismiss = toast({
    variant: "loading",
    message: t("synthetics.table.bulkTriggerToast", { count: toTrigger.length }),
    timeout: 0,
  });
  const results = await Promise.allSettled(
    toTrigger.map((m) => syntheticsService.run(orgIdentifier.value, String(m.id), {}, m.folderId)),
  );
  dismiss();
  const failed = results.filter((r) => r.status === "rejected").length;
  if (toTrigger.length - failed > 0) {
    analytics.track("synthetic_test_run_triggered", { count: toTrigger.length - failed });
  }
  if (failed > 0) {
    toast({
      variant: "warning",
      message: t("synthetics.table.bulkPartialSuccess", {
        success: toTrigger.length - failed,
        fail: failed,
      }),
    });
  } else {
    toast({
      variant: "success",
      message: t("synthetics.table.bulkTriggerSuccess", { count: toTrigger.length }),
    });
  }
  bulkActionLoading.value = false;
  selectedMonitorIds.value = [];
}

const onEmptyAction = (actionId: string) => {
  if (actionId === "clear-filters") clearFilters();
  else {
    // preset action IDs are "create-{type}" (e.g. "create-browser", "create-http")
    const type = actionId.startsWith("create-")
      ? (actionId.replace("create-", "") as SyntheticCheckType)
      : "browser";
    openCreate(type);
  }
};

const openCreate = (type: SyntheticCheckType = "browser") =>
  router.push(
    syntheticsCreateRoute(
      { orgIdentifier: orgIdentifier.value, folderId: activeFolderId.value },
      type,
    ),
  );

const onTypeSelected = (type: SyntheticCheckType) => {
  showTypePicker.value = false;
  openCreate(type);
};

const openEdit = (m: any) => {
  // The monitor's own folder, not the active tab: with "search across folders"
  // on, the two differ and the RBAC gate needs the folder the check lives in.
  router.push(
    syntheticsEditRoute(
      { orgIdentifier: orgIdentifier.value, folderId: m.folderId ?? activeFolderId.value },
      String(m.id),
    ),
  );
};

const toggleLoadingMap = ref<Record<string, boolean>>({});
const triggerLoadingMap = ref<Record<string, boolean>>({});
const bulkActionLoading = ref(false);

async function toggleEnabled(m: any) {
  const org = orgIdentifier.value;
  const newEnabled = !m.enabled;
  const id = String(m.id);
  toggleLoadingMap.value[id] = true;
  const dismiss = toast({
    variant: "loading",
    message: newEnabled
      ? t("synthetics.toast.enablingSingle")
      : t("synthetics.toast.pausingSingle"),
    timeout: 0,
  });
  try {
    await syntheticsService.enable(org, id, { enabled: newEnabled }, m.folderId);
    // `monitors` is a computed over the cached rows, so patching a mapped copy would be thrown away on the next re-evaluation.
    queryClient.setQueriesData({ queryKey: syntheticsKeys.monitorsAll(org) }, (old: any) =>
      // `undefined` leaves an entry without this monitor untouched instead of re-stamping it as fresh.
      Array.isArray(old) && old.some((mon: any) => String(mon.id) === id)
        ? old.map((mon: any) => (String(mon.id) === id ? { ...mon, enabled: newEnabled } : mon))
        : old,
    );
    dismiss();
    toast({
      variant: "success",
      message: newEnabled
        ? t("synthetics.toast.monitorEnabled")
        : t("synthetics.toast.monitorPaused"),
    });
  } catch (err: any) {
    dismiss();
    toast({
      variant: "error",
      message:
        err?.response?.data?.message ||
        err?.response?.data?.error ||
        t("synthetics.toast.updateFailed"),
    });
    console.error("[synthetics] toggle enable failed", err);
  } finally {
    toggleLoadingMap.value[id] = false;
  }
}

/**
 * A duplicate is a brand-new check, so it cannot inherit the original's start
 * timestamp: mapFrequencyToSchedule reports every saved check as "Schedule
 * Later" with the date/time it originally started, and the API rejects a start
 * in the past ("start must not be in the past"). Keep a start that is still in
 * the future — duplicating a check scheduled for next week should stay
 * scheduled — and otherwise fall back to "Schedule Now".
 */
function rebaseScheduleStart(schedule: any, start?: number) {
  // `start` is microseconds on the wire.
  if (typeof start === "number" && start / 1000 > Date.now()) return { ...schedule };
  const { startDate: _startDate, startTime: _startTime, ...rest } = schedule ?? {};
  return { ...rest, startType: "now" as const };
}

async function duplicateMonitor(m: any) {
  duplicateTarget.value = m;
  duplicateName.value = t("synthetics.labels.copyOf", { name: m.name });
  // The row's own folder, falling back to the folder being browsed. These are
  // the same value unless "search across folders" is on, in which case the copy
  // should land beside its original rather than jump to the active folder.
  duplicateFolder.value = m.folderId || activeFolderId.value;
  duplicateSource.value = null;
  showDuplicateDialog.value = true;
  try {
    const res = await syntheticsService.get(
      orgIdentifier.value,
      String(m.id),
      m.folderId ?? activeFolderId.value,
    );
    const data = res.data as Record<string, unknown>;
    // Browser and protocol (http/tcp/tls/ssh) checks have separate mappers and
    // payload builders — the browser builder hardcodes type: "browser", so
    // running a protocol check through it would silently convert it.
    duplicateSourceType.value = String(data.type ?? "browser").toLowerCase();
    duplicateSource.value =
      duplicateSourceType.value === "browser"
        ? mapResponseToBrowserCheck(data)
        : mapResponseToProtocolCheck(data);
  } catch (err: any) {
    showDuplicateDialog.value = false;
    toast({
      variant: "error",
      message:
        err?.response?.data?.message ||
        err?.response?.data?.error ||
        t("synthetics.toast.duplicateFailed"),
    });
    console.error("[synthetics] failed to load check for duplication", err);
  }
}

async function saveDuplicate() {
  if (!duplicateSource.value || !duplicateName.value.trim()) {
    toast({ variant: "error", message: t("synthetics.toast.duplicateFailed") });
    return;
  }
  isDuplicating.value = true;
  const dismiss = toast({
    variant: "loading",
    message: t("synthetics.toast.duplicating"),
    timeout: 0,
  });
  const targetFolder = duplicateFolder.value;
  try {
    const check = {
      ...duplicateSource.value,
      name: duplicateName.value,
      folder: targetFolder,
      schedule: rebaseScheduleStart(duplicateSource.value.schedule, duplicateSource.value.start),
    };
    delete (check as any).id;
    const payload =
      duplicateSourceType.value === "browser"
        ? buildCreateBrowserTestPayload(check)
        : buildCreateProtocolCheckPayload(check);
    await syntheticsService.create(orgIdentifier.value, payload, targetFolder);
    dismiss();
    toast({ variant: "success", message: t("synthetics.toast.duplicateSuccess") });
    showDuplicateDialog.value = false;
    // Follow the copy into its folder. Assigning activeFolderId triggers its
    // watcher, which reloads — so only call loadMonitors on the other branch.
    if (!searchAcrossFolders.value && targetFolder !== activeFolderId.value) {
      activeFolderId.value = targetFolder;
    } else {
      await loadMonitors(undefined, true);
    }
  } catch (err: any) {
    dismiss();
    // 403s are already surfaced by the http interceptor.
    if (err?.response?.status === 403) {
      showDuplicateDialog.value = false;
      return;
    }
    toast({
      variant: "error",
      message:
        err?.response?.data?.message ||
        err?.response?.data?.error ||
        t("synthetics.toast.duplicateFailed"),
    });
    console.error("[synthetics] duplicate failed", err);
  } finally {
    isDuplicating.value = false;
  }
}

async function runMonitor(m: any) {
  const org = orgIdentifier.value;
  const id = String(m.id);
  const name = m.name || t("synthetics.labels.unknown");

  // Prevent duplicate triggers while already running
  if (triggerLoadingMap.value[id]) return;

  // Check if monitor is disabled/paused
  if (!m.enabled) {
    toast({
      variant: "error",
      message: t("synthetics.toast.triggerDisabled", { name }),
    });
    return;
  }

  triggerLoadingMap.value[id] = true;
  const dismiss = toast({
    variant: "loading",
    message: t("synthetics.toast.triggeringSingle", { name }),
    timeout: 0,
  });
  try {
    await syntheticsService.run(org, id, {}, m.folderId);
    analytics.track("synthetic_test_run_triggered", { count: 1 });
    dismiss();
    toast({ variant: "success", message: t("synthetics.toast.triggerSuccessSingle", { name }) });
  } catch (err: any) {
    dismiss();
    toast({
      variant: "error",
      message: err?.response?.data?.message || t("synthetics.toast.triggerFailedSingle", { name }),
    });
    console.error("[synthetics] run failed", err);
  } finally {
    triggerLoadingMap.value[id] = false;
  }
}

async function deleteMonitor(m: any) {
  const ok = await confirm({
    title: t("synthetics.dialog.deleteSingleTitle"),
    messageKeypath: "synthetics.dialog.deleteSingleBody",
    messageName: m.name,
    confirmVariant: "destructive",
  });
  if (!ok) return;

  const org = orgIdentifier.value;
  const dismiss = toast({
    variant: "loading",
    message: t("synthetics.toast.deletingSingle"),
    timeout: 0,
  });
  try {
    await syntheticsService.delete(org, String(m.id), activeFolderId.value);
    analytics.track("synthetic_test_deleted", { count: 1 });
    dropCheckDrafts([String(m.id)]);
    // Every cached folder, not just the one on screen: a cross-folder view deletes rows another folder's entry still holds.
    queryClient.setQueriesData({ queryKey: syntheticsKeys.monitorsAll(org) }, (old: any) => {
      if (!Array.isArray(old)) return undefined;
      const next = old.filter((mon: any) => String(mon.id) !== String(m.id));
      // `undefined` leaves a folder without this monitor untouched instead of re-stamping it as fresh.
      return next.length === old.length ? undefined : next;
    });
    dismiss();
    toast({ variant: "success", message: t("synthetics.toast.deleteSuccessSingle") });
  } catch (err: any) {
    dismiss();
    if (err?.response?.status === 409 && err.response.data?.code === "child_referenced") {
      blockedDelete.value = {
        title: t("synthetics.delete.blockedTitle", { name: m.name }),
        references: err.response.data.references ?? [],
        hidden: err.response.data.hidden_reference_count ?? 0,
      };
      return;
    }
    toast({
      variant: "error",
      message:
        err?.response?.data?.message ||
        err?.response?.data?.error ||
        t("synthetics.toast.deleteFailedSingle"),
    });
    console.error("[synthetics] delete failed", err);
  }
}
</script>
