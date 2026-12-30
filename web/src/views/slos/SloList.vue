<!-- Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>. -->

<!--
  SLO list (alerts_2.md §6b.10).

  Sorted worst-budget-first, with frozen SLOs LAST rather than first. A frozen
  SLO is not the worst — it is unknown — and putting unknowns at the top of a
  severity-sorted list trains people to ignore the top of the list.

  Every derived column renders an em dash when the backend reports no_data. It
  never falls back to zero: a brand-new SLO showing "0%" reads as a total
  outage, which is the exact misreading coverage gating exists to prevent.
-->
<template>
  <OPageLayout
    :title="t('slos.title')"
    icon="target"
    :subtitle="t('slos.subtitle')"
    title-data-test="slos-slolist-title"
    bleed
  >
    <template #actions>
      <!-- The provider behind the Terraform export, which is otherwise only
           discoverable once the export dialog is already open. -->
      <IacRegistryLinks data-test="slos-slolist-iac-registries" :compact="isMobile" />
      <OButton
        variant="outline"
        size="sm-action"
        icon-left="file-import"
        data-test="slos-slolist-import"
        @click="goToImport"
      >
        {{ t("dashboard.import") }}
      </OButton>
      <OButton
        variant="primary"
        size="sm-action"
        data-test="slos-slolist-new"
        :aria-label="
          sloDrafts.hasNew ? t('common.editorDraft.newDot', { label: t('slos.new') }) : undefined
        "
        @click="goToNew"
      >
        {{ t("slos.new") }}
        <EditorDraftDot
          v-if="sloDrafts.hasNew"
          :saved-at="sloDrafts.savedAt(null)"
          corner
          data-test="slos-slolist-new-draft-dot"
        />
      </OButton>
    </template>

    <!-- SLOs share the ALERT folder namespace (there is no FolderType::Slos),
         so `type="alerts"` is not a copy-paste slip — it is what makes a
         "payments" folder hold that team's alerts and its SLOs together. -->
    <template v-if="!anomalyLocked" #sidebar>
      <FolderList
        type="alerts"
        :drawer-on-mobile="false"
        @vue:mounted="onFolderListMounted"
        @update:activeFolderId="onFolderChange"
      />
    </template>

    <OTable
      ref="oTableRef"
      v-model:selected-ids="selectedIds"
      selection="multiple"
      :data="visibleRows"
      :columns="columns"
      row-key="id"
      :loading="loading"
      :loading-reset-key="`${activeFolderId}:${crossFolder}`"
      :error="error"
      :forbidden="forbidden"
      :page-size="pageSize"
      :page-size-options="[25, 50, 100]"
      :sort-by="sortBy"
      :sort-order="sortOrder"
      @update:sort-by="sortBy = $event"
      @update:sort-order="sortOrder = $event"
      @update:page-size="pageSize = $event"
      :current-page="currentPage"
      :show-global-filter="false"
      table-id="slos-list"
      :persist-columns="true"
      :column-visibility="defaultColumnVisibility"
      :enable-column-resize="true"
      data-test="slos-slolist-table"
      @row-click="onRowClick"
      @update:current-page="onPageChange"
    >
      <template #toolbar>
        <div class="contents">
          <OToggleGroup v-model="typeFilter" mobile-dropdown data-test="slos-slolist-type-filter">
            <OToggleGroupItem
              v-for="opt in typeOptions"
              :key="opt.value"
              :value="opt.value"
              size="sm"
              :data-test="`slos-slolist-type-filter-${opt.value}`"
            >
              <template v-if="opt.icon" #icon-left>
                <OIcon :name="opt.icon" size="sm" />
              </template>
              {{ opt.label }}
            </OToggleGroupItem>
          </OToggleGroup>
          <!-- min-w-0 on the wrapper, not flex-1 on the input: a flex child
               will not shrink below its content width without it, which is
               how a long placeholder pushes the toolbar wider than the table.
               Same wrapper the Alerts toolbar uses. -->
          <div class="min-w-0 flex-1 max-md:min-w-32 md:min-w-48">
            <OSearchInput
              v-model="search"
              class="w-full"
              :placeholder="
                searchAcrossFolders
                  ? t('slos.searchAllFoldersPlaceholder')
                  : t('slos.searchPlaceholder')
              "
              clearable
              data-test="slos-slolist-search"
            >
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
                    data-test="slos-slolist-search-this-folder"
                    :title="isMobile ? t('slos.searchThisFolder') : undefined"
                  >
                    <span class="max-md:hidden">{{ t("slos.searchThisFolder") }}</span>
                  </OToggleGroupItem>
                  <OToggleGroupItem
                    value="all"
                    size="xs"
                    icon-left="search"
                    data-test="slos-slolist-search-all-folders"
                    :title="isMobile ? t('slos.searchAllFolders') : undefined"
                  >
                    <span class="max-md:hidden">{{ t("slos.searchAllFolders") }}</span>
                  </OToggleGroupItem>
                </OToggleGroup>
              </template>
            </OSearchInput>
          </div>
          <OStatStrip
            :items="stats"
            :loading="loading"
            selectable
            :row="false"
            multiple
            :selected-keys="healthFilters"
            default-key="total"
            class="max-md:order-last"
            data-test="slos-slolist-stats"
            @update:selected-keys="healthFilters = $event as SloHealth[]"
          />
        </div>
      </template>

      <!-- Refresh lives in #toolbar-trailing so it lands AFTER the auto-injected
           column-visibility toggle, which is the order every other list uses
           (OTable renders toolbar → column toggle → toolbar-trailing). Inside
           #toolbar it sat before the toggle and the two pages disagreed. -->
      <template #toolbar-trailing>
        <ORefreshButton
          layout="inline"
          variant="outline"
          :last-run-at="lastUpdatedAt"
          :loading="fetching"
          data-test="slos-slolist-refresh"
          @click="refresh"
        />
      </template>

      <template #cell-name="{ row }">
        <div class="flex min-w-0 items-center gap-2">
          <OTruncatedText class="font-medium">{{ row.name }}</OTruncatedText>
          <EditorDraftDot
            v-if="sloDrafts.ids.has(row.id)"
            :saved-at="sloDrafts.savedAt(row.id)"
            class="shrink-0"
            :data-test="`slos-slolist-${row.name}-draft-dot`"
          />
          <OTag
            v-if="isGrouped(row)"
            variant="purple-soft"
            icon="layers"
            size="xs"
            :label="raw(String(row.group_by?.length ?? 0))"
          />
          <OTag
            v-if="!row.enabled"
            variant="default-soft"
            icon="pause"
            size="xs"
            :label="t('slos.paused')"
          />
          <span v-if="activeCorrections(row).length" class="inline-flex">
            <OTag
              type="downtimeStatus"
              value="active"
              :label="t('alerts.downtimes.corrected')"
              :data-test="`slos-slolist-corrected-${row.name}`"
            />
            <OTooltip
              :content="
                t('alerts.downtimes.correctedBy', {
                  names: activeCorrections(row)
                    .map((c) => c.name)
                    .join(', '),
                })
              "
            />
          </span>
        </div>
      </template>

      <template #cell-health="{ row }">
        <OTag
          :variant="healthVariant(row)"
          :icon="healthIcon(health(row))"
          size="sm"
          :label="t(`slos.health.${health(row)}`)"
        />
      </template>

      <template #cell-sli="{ row }">
        <span v-if="row.status && !row.status.no_data" class="tabular-nums">
          <span class="font-semibold">{{ formatSli(row.status.sli) }}</span>
          <span class="text-text-secondary"> / {{ formatTarget(row.target) }}</span>
        </span>
        <span v-else class="text-text-secondary">{{ ABSENT }}</span>
      </template>

      <template #cell-budget="{ row }">
        <div v-if="hasBudget(row)" class="flex items-center gap-2">
          <OProgressBar :value="budgetBarValue(row)" :tone="budgetTone(row)" class="w-20" />
          <span class="font-semibold tabular-nums" :class="budgetTextClass(row)">
            {{ formatBudget(row.status?.error_budget_remaining) }}
          </span>
        </div>
        <span v-else class="text-text-secondary">{{ ABSENT }}</span>
      </template>

      <template #cell-burn="{ row }">
        <span
          v-if="row.status && !row.status.no_data"
          class="tabular-nums"
          :class="(row.status.burn_rate ?? 0) > 1 ? 'text-negative font-semibold' : ''"
        >
          {{ formatBurn(row.status.burn_rate) }}
        </span>
        <span v-else class="text-text-secondary">{{ ABSENT }}</span>
      </template>

      <template #cell-coverage="{ row }">
        <span class="tabular-nums" :class="isLowCoverage(row) ? 'text-warning font-semibold' : ''">
          {{ formatCoverage(row.status?.coverage) }}
        </span>
      </template>

      <template #cell-window="{ row }">
        <OTruncatedText as="div" :tooltip="windowText(row.window_secs)">
          <span class="tabular-nums">{{ formatWindow(row.window_secs) }}</span>
          <span class="text-text-secondary text-compact ms-1">{{ t("slos.rolling") }}</span>
        </OTruncatedText>
      </template>

      <template #cell-tags="{ row }">
        <OTooltip v-if="row.tags?.length" :content="raw(row.tags.join(', '))">
          <FitItems :items="row.tags">
            <template #default="{ item }">
              <OTag variant="default-soft" size="xs" class="max-w-full">
                <span class="truncate">{{ item }}</span>
              </OTag>
            </template>
            <template #more="{ count }">
              <span class="text-text-secondary">+{{ count }}</span>
            </template>
          </FitItems>
        </OTooltip>
      </template>

      <template #cell-folder="{ row }">
        <span class="text-text-secondary">{{ folderName(row.folder_id) }}</span>
      </template>
      <template #cell-crossFolder="{ row }">
        <span class="text-text-secondary">{{ folderName(row.folder_id) }}</span>
      </template>

      <template #cell-actions="{ row }">
        <div class="flex items-center gap-1" @click.stop>
          <OButton
            variant="ghost"
            size="icon-xs-sq"
            icon-left="edit"
            class="max-md:hidden"
            :title="t('slos.edit')"
            :data-test="`slos-slolist-edit-${row.name}`"
            @click="goToEdit(row)"
          />
          <OButton
            variant="ghost"
            size="icon-xs-sq"
            icon-left="drive-file-move"
            class="max-md:hidden"
            :title="t('slos.move')"
            :data-test="`slos-slolist-move-${row.name}`"
            @click="openMove([row])"
          />
          <OButton
            variant="ghost"
            size="icon-xs-sq"
            :icon-left="row.enabled ? 'pause' : 'play-arrow'"
            class="max-md:hidden"
            :title="row.enabled ? t('slos.pause') : t('slos.resume')"
            :data-test="`slos-slolist-toggle-${row.name}`"
            @click="toggleEnabled(row)"
          />
          <OButton
            variant="ghost"
            size="icon-xs-sq"
            icon-left="download"
            class="max-md:hidden"
            :title="t('common.export')"
            :data-test="`slos-slolist-export-${row.name}`"
            @click="openExport([row])"
          />
          <OButton
            v-if="downtimesEnabled"
            variant="ghost"
            size="icon-xs-sq"
            icon-left="notifications-paused"
            class="max-md:hidden"
            :title="t('alerts.downtimes.mute.exclude')"
            :data-test="`slos-slolist-exclude-${row.name}`"
            @click="excludeWindow(row)"
          />
          <OButton
            variant="ghost"
            size="icon-xs-sq"
            icon-left="delete"
            class="max-md:hidden"
            :title="t('slos.delete')"
            :data-test="`slos-slolist-delete-${row.name}`"
            @click="confirmDelete(row)"
          />
          <ODropdown side="bottom" align="end">
            <template #trigger>
              <OButton
                :aria-label="t('common.moreActions')"
                icon-left="more-vert"
                variant="ghost"
                size="icon-xs-sq"
                class="md:hidden"
                data-test="slos-slolist-row-more-actions"
                @click.stop
              />
            </template>
            <ODropdownItem
              icon-left="edit"
              class="md:hidden"
              :data-test="`slos-slolist-edit-${row.name}-menu`"
              @select="goToEdit(row)"
            >
              <span>{{ t("slos.edit") }}</span>
            </ODropdownItem>
            <ODropdownItem
              icon-left="drive-file-move"
              class="md:hidden"
              :data-test="`slos-slolist-move-${row.name}-menu`"
              @select="openMove([row])"
            >
              <span>{{ t("slos.move") }}</span>
            </ODropdownItem>
            <ODropdownItem
              :icon-left="row.enabled ? 'pause' : 'play-arrow'"
              class="md:hidden"
              :data-test="`slos-slolist-toggle-${row.name}-menu`"
              @select="toggleEnabled(row)"
            >
              <span>{{ row.enabled ? t("slos.pause") : t("slos.resume") }}</span>
            </ODropdownItem>
            <ODropdownItem
              icon-left="download"
              class="md:hidden"
              :data-test="`slos-slolist-export-${row.name}-menu`"
              @select="openExport([row])"
            >
              <span>{{ t("common.export") }}</span>
            </ODropdownItem>
            <ODropdownItem
              v-if="downtimesEnabled"
              icon-left="notifications-paused"
              class="md:hidden"
              :data-test="`slos-slolist-exclude-${row.name}-menu`"
              @select="excludeWindow(row)"
            >
              <span>{{ t("alerts.downtimes.mute.exclude") }}</span>
            </ODropdownItem>
            <ODropdownItem
              icon-left="delete"
              variant="destructive"
              class="md:hidden"
              :data-test="`slos-slolist-delete-${row.name}-menu`"
              @select="confirmDelete(row)"
            >
              <span>{{ t("slos.delete") }}</span>
            </ODropdownItem>
          </ODropdown>
        </div>
      </template>

      <template #empty>
        <OEmptyState
          icon="target"
          :title="t('slos.empty.title')"
          :description="t('slos.empty.description')"
        >
          <OButton variant="primary" size="sm-action" icon-left="add" @click="goToNew">
            {{ t("slos.new") }}
          </OButton>
        </OEmptyState>
      </template>

      <template #selection-actions>
        <OButton
          variant="outline"
          size="sm"
          icon-left="drive-file-move"
          data-test="slos-slolist-move-selected"
          @click="openMove(selectedRows)"
        >
          {{ t("common.move") }}
        </OButton>
        <OButton
          variant="outline"
          size="sm"
          icon-left="download"
          :loading="exporting"
          data-test="slos-slolist-export-selected"
          @click="openExport(selectedRows)"
        >
          {{ t("common.export") }}
        </OButton>
      </template>
    </OTable>

    <!-- `v-model:open`, not `v-model` — ODialog's controlled prop is `open`,
         and a plain v-model binds `modelValue`, which it ignores. The dialog
         then simply never appears, with no error anywhere. -->
    <ODialog
      v-model:open="deleteDialog"
      :title="t('slos.deleteConfirmTitle')"
      data-test="slos-slolist-delete-dialog"
    >
      <i18n-t keypath="slos.deleteConfirmBody" tag="p" data-test="slos-slolist-delete-message">
        <template #name>
          <span
            data-test="slos-slolist-delete-name"
            class="text-text-heading font-semibold break-all"
            >{{ pendingDelete?.name }}</span
          >
        </template>
      </i18n-t>
      <!-- The cascade, which is the irreversible part. Deleting an SLO deletes
           every alert attached to it, and until this said so the dialog warned
           only about disk. Three states, all distinct: still checking, a known
           count, and "we could not find out" — silence is reserved for the one
           case where it truly means nothing happens (zero attached). -->
      <OBanner
        v-if="alertCountState === 'loading'"
        variant="info"
        class="mt-3"
        data-test="slos-slolist-delete-alert-count-loading"
      >
        {{ t("slos.deleteAlertsChecking") }}
      </OBanner>
      <OBanner
        v-else-if="alertCountState === 'ready' && alertCount > 0"
        variant="warning"
        class="mt-3"
        data-test="slos-slolist-delete-alert-count"
      >
        {{ t("slos.deleteAlertsNote", { count: alertCount }, alertCount) }}
      </OBanner>
      <OBanner
        v-else-if="alertCountState === 'unknown'"
        variant="warning"
        class="mt-3"
        data-test="slos-slolist-delete-alert-count-unknown"
      >
        {{ t("slos.deleteAlertsUnknown") }}
      </OBanner>
      <!-- Not a footnote: deleting an SLO does NOT free the storage its slices
           occupy, and the budget stays charged until they age out (S-14c). -->
      <OBanner variant="info" class="mt-3">
        {{ t("slos.deleteBudgetNote") }}
      </OBanner>
      <template #footer>
        <OButton variant="outline" size="sm-action" @click="deleteDialog = false">
          {{ t("common.cancel") }}
        </OButton>
        <OButton
          variant="destructive"
          size="sm-action"
          data-test="slos-slolist-delete-confirm"
          @click="doDelete"
        >
          {{ t("slos.delete") }}
        </OButton>
      </template>
    </ODialog>

    <ODialog
      v-model:open="moveDialog"
      :title="t('slos.moveTitle', { count: pendingMove.length })"
      data-test="slos-slolist-move-dialog"
    >
      <SelectFolderDropDown
        type="alerts"
        :active-folder-id="moveTarget"
        @folder-selected="onMoveTargetSelected"
      />
      <template #footer>
        <OButton variant="outline" size="sm-action" @click="moveDialog = false">
          {{ t("common.cancel") }}
        </OButton>
        <OButton
          variant="primary"
          size="sm-action"
          :disabled="!moveTarget || pendingMove.every((r) => r.folder_id === moveTarget)"
          data-test="slos-slolist-move-confirm"
          @click="doMove"
        >
          {{ t("slos.move") }}
        </OButton>
      </template>
    </ODialog>

    <ExportResourceDialog
      v-model:open="exportDialog"
      :items="slosToExport"
      :terraform="slosTerraform"
      :title="t('slos.exportTitle', { count: slosToExport.length }, slosToExport.length)"
      :sub-title="t('slos.exportSubtitle')"
      file-prefix="slos"
      data-test="slos-slolist-export-dialog"
      @download="onExported"
    />
  </OPageLayout>
</template>

<script setup lang="ts">
import { sloKeys } from "@/services/slos.querykeys";
import { queryClient } from "@/composables/query/queryClient";
import { useQuery } from "@tanstack/vue-query";
import {
  moveSlosMutation,
  setSloEnabledMutation,
  deleteSloMutation,
} from "@/services/slos.queries";
import { useMutation } from "@tanstack/vue-query";
import { slosQuery } from "@/services/slos.queries";
// The export reads one SLO's definition on demand and never re-reads it, so it
// stays off the query layer and calls the endpoint directly.
import sloService from "@/services/slos";
import { computed, onMounted, ref, nextTick, watch } from "vue";
import { useLicenseLock } from "@/composables/useFeatureLock";
import { forbiddenState, type ForbiddenState } from "@/utils/featureGate";
import { useDowntimesEnabled } from "@/composables/downtimes/useDowntimesEnabled";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { useRoute, useRouter } from "vue-router";
import { useStore } from "vuex";

import ExportResourceDialog from "@/components/common/ExportResourceDialog.vue";
import FolderList from "@/components/common/sidebar/FolderList.vue";
import IacRegistryLinks from "@/components/common/IacRegistryLinks.vue";
import SelectFolderDropDown from "@/components/common/sidebar/SelectFolderDropDown.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import OProgressBar from "@/lib/data/ProgressBar/OProgressBar.vue";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import ORefreshButton from "@/lib/core/RefreshButton/ORefreshButton.vue";
import OStatStrip from "@/lib/data/StatStrip/OStatStrip.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import FitItems from "@/components/common/FitItems.vue";
import EditorDraftDot from "@/components/common/drafts/EditorDraftDot.vue";
import { useEditorDraftIds } from "@/composables/useEditorDraft";
import { deleteEditorDraftsFor } from "@/utils/drafts/editorDraftStore";
import type { BadgeVariant } from "@/lib/core/Badge/OBadge.types";
import type { IconName } from "@/lib/core/Icon/OIcon.icons";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import type { StatItem } from "@/lib/data/StatStrip/OStatStrip.types";
import type { SloListItem } from "@/ts/interfaces/slo";
import { toast } from "@/lib/feedback/Toast/useToast";
import useBreakpoint from "@/composables/useBreakpoint";
import { useListViewState } from "@/composables/useListViewState";
import alertsService from "@/services/alerts";
import { sloDetailRoute } from "@/utils/alerts/sloAlertRouting";
import { slosToTerraform } from "@/utils/slos/sloTerraform";
import { matchesAnyKey, readFilterKeys } from "@/utils/filterKeys";
import {
  ABSENT,
  compareByUrgency,
  formatBudget,
  formatBurn,
  formatCoverage,
  formatSli,
  formatTarget,
  formatWindow,
  healthIcon,
  sloHealth,
  type SloHealth,
} from "@/composables/useSloFormat";

const { t } = useI18nTyped();
const { isMobile } = useBreakpoint();
const router = useRouter();
const route = useRoute();
const store = useStore();

// The org/folder a read is *currently* aimed at. `load()` may be handed a
// folder the route refs have not caught up with yet, so the key tracks these
// rather than `activeFolderId` directly.
const readOrg = ref<string>(store.state.selectedOrganization?.identifier ?? "");
const readFolder = ref<string | undefined>(undefined);

// SLOs are licensed under anomaly detection; a locked license reads nothing and says so.
const { locked: anomalyLocked } = useLicenseLock("anomaly_detection");

const savedView = useListViewState("slos", {
  search: "",
  searchAcrossFolders: false,
  typeFilter: "all",
  healthFilter: [] as SloHealth[],
  sortBy: "",
  sortOrder: "asc" as "asc" | "desc",
  pageSize: 25,
});
const search = ref(savedView.search);

// All-folders search reads the unscoped list (the API lists every folder when none is given), only once a term is typed.
const searchAcrossFolders = ref(savedView.searchAcrossFolders);
const crossFolder = computed(() => searchAcrossFolders.value && search.value.trim() !== "");
const listFolder = computed(() => (crossFolder.value ? undefined : readFolder.value));

const slosList = useQuery(() =>
  // Held until the folder resolves: the reactive key would otherwise fetch an unscoped list first.
  Object.assign(slosQuery(readOrg.value, listFolder.value), {
    enabled:
      !!readOrg.value &&
      (crossFolder.value || readFolder.value !== undefined) &&
      !anomalyLocked.value,
  }),
);

// The list is the query, not a copy of it: a write that invalidates the SLO
// scope repaints these rows with no wiring here.
const rows = computed<SloListItem[]>(() => (slosList.data.value ?? []) as SloListItem[]);

// A disabled query stays pending forever, so a locked list must not read that as loading.
const loading = computed(() => !anomalyLocked.value && slosList.isPending.value);
// A request in flight while rows stay on screen — the refresh button's spinner.
// `loading` is the skeleton, which only a cold read wants.
const fetching = slosList.isFetching;
// Epoch ms of the last successful read — drives the button's "1m ago" label.
const lastUpdatedAt = slosList.dataUpdatedAt;
// A failed read has to reach the table. `loadError` is only for the imperative
// refresh path; a mount read that fails (a disabled-feature 501, say) sets the
// query's error and nothing else, so the table used to render an empty list
// with no explanation.
const loadError = ref<string | null>(null);
const forbidden = computed<ForbiddenState>(() =>
  anomalyLocked.value ? ["anomaly_detection"] : forbiddenState(slosList.error.value),
);
const error = computed<string | null>(() => {
  if (forbidden.value) return null;
  if (loadError.value) return loadError.value;
  const e = slosList.error.value as any;
  if (!e) return null;
  return e?.response?.data?.message || e?.message || t("slos.loadFailed");
});
const typeFilter = ref(savedView.typeFilter);
const SLO_HEALTHS: readonly SloHealth[] = ["budget_blown", "at_risk", "meeting", "no_data"];
const isSloHealth = (key: string): key is SloHealth => SLO_HEALTHS.includes(key as SloHealth);
const healthFilters = ref<SloHealth[]>(readFilterKeys(savedView.healthFilter, isSloHealth));
const sortBy = ref<string>(savedView.sortBy);
const sortOrder = ref<"asc" | "desc">(savedView.sortOrder);
const pageSize = ref<number>(savedView.pageSize);
watch([search, searchAcrossFolders, typeFilter, healthFilters, sortBy, sortOrder, pageSize], () => {
  Object.assign(savedView, {
    search: search.value,
    searchAcrossFolders: searchAcrossFolders.value,
    typeFilter: typeFilter.value,
    healthFilter: healthFilters.value,
    sortBy: sortBy.value,
    sortOrder: sortOrder.value,
    pageSize: pageSize.value,
  });
});
const deleteDialog = ref(false);
const pendingDelete = ref<SloListItem | null>(null);
const selectedIds = ref<string[]>([]);
// Selected rows belong to the list that was on screen, so a scope change drops them.
watch(crossFolder, (on) => {
  selectedIds.value = [];
  // The two Folder columns never coexist, so carry a Folder sort across to whichever one is shown.
  if (on && sortBy.value === "folder") sortBy.value = "crossFolder";
  else if (!on && sortBy.value === "crossFolder") sortBy.value = "folder";
});
const moveDialog = ref(false);
const moveTarget = ref("");
const pendingMove = ref<SloListItem[]>([]);
const oTableRef: any = ref(null);

// URL-synced so returning from add/edit/detail (Back/Update/Cancel) lands on the same page instead of resetting to page 1.
const currentPage = ref(Number(route.query.page) || 1);
const onPageChange = (page: number) => {
  currentPage.value = page;
  if (String(route.query.page ?? "1") === String(page)) return;
  router.replace({ query: { ...route.query, page: String(page) } });
};

// The route is the source of truth for the active folder, so a reload or a
// shared link lands on the same folder the rail is showing.
const activeFolderId = computed(() => (route.query.folder as string) || "default");

const org = computed(() => store.state.selectedOrganization?.identifier);

const moveSlos = useMutation(() => moveSlosMutation(org.value));
const setSloEnabled = useMutation(() => setSloEnabledMutation(org.value));
const deleteSlo = useMutation(() => deleteSloMutation(org.value));
const sloDrafts = useEditorDraftIds("slo");

const selectedRows = computed(() => rows.value.filter((r) => selectedIds.value.includes(r.id)));

// ── Export ──────────────────────────────────────────────────────────────────
// The list rows carry measurement status rather than the full definition, so an
// export re-reads each SLO and shows it as JSON or as an openobserve_slo
// Terraform resource.
const exportDialog = ref(false);
const exporting = ref(false);
const slosToExport = ref<Record<string, unknown>[]>([]);
const slosTerraform = computed(() =>
  slosToTerraform(slosToExport.value, { folderId: activeFolderId.value }),
);

async function fetchSloForExport(id: string): Promise<Record<string, unknown> | null> {
  const res = await sloService.get(org.value, id);
  const body = (res.data ?? {}) as Record<string, unknown>;
  if (!body.name) return null;
  // The endpoint flattens the definition alongside `status`, its live
  // measurement, and carries counters the server assigns. None of that describes
  // the SLO, and the id belongs to the one this was read from rather than the one
  // a configuration creates, so an export keeps only the definition.
  const {
    id: _id,
    status: _status,
    definition_generation: _generation,
    groups_reserved: _reserved,
    ...definition
  } = body;
  return definition;
}

async function openExport(items: SloListItem[]) {
  if (exporting.value || !items.length) return;
  exporting.value = true;
  try {
    const fetched = await Promise.all(items.map((item) => fetchSloForExport(item.id)));
    const usable = fetched.filter((slo): slo is Record<string, unknown> => slo !== null);
    if (!usable.length) throw new Error("empty export payload");
    slosToExport.value = usable;
    exportDialog.value = true;

    // A definition that came back empty is a gap in the export. Dropping it
    // quietly would leave the success toast reporting the smaller count as
    // though everything had been exported.
    const missing = items.filter((_, i) => fetched[i] === null).map((item) => item.name);
    if (missing.length) {
      toast({
        variant: "warning",
        message: t("slos.exportPartial", { names: missing.join(", ") }),
      });
    }
  } catch (e: any) {
    toast({
      variant: "error",
      message: raw(e?.response?.data?.message) || t("slos.exportFailed"),
    });
  } finally {
    exporting.value = false;
  }
}

function onExported({ count }: { format: string; count: number }) {
  toast({ variant: "success", message: t("slos.exportSucceeded", { count }, count) });
  selectedIds.value = [];
}

/** Folder ids are opaque; the rail and this column show the human name. */
function folderName(folderId: string): string {
  const folders = store.state.organizationData?.foldersByType?.alerts ?? [];
  return folders.find((f: any) => f.folderId === folderId)?.name || folderId;
}

// The two spans hold no space in their text, so the cut-cell tooltip spells it out.
function windowText(secs: number) {
  return raw(`${formatWindow(secs)} ${t("slos.rolling")}`);
}

const typeOptions = computed<{ value: string; label: I18nText; icon: IconName }[]>(() => [
  { value: "all", label: t("slos.type.all"), icon: "format-list-bulleted" },
  { value: "count", label: t("slos.type.count"), icon: "functions" },
  { value: "time_slice", label: t("slos.type.timeSlice"), icon: "timeline" },
  { value: "alert", label: t("slos.type.alert"), icon: "shield-alert-outline" },
]);

const downtimesEnabled = useDowntimesEnabled();

const columns = computed<OTableColumnDef<SloListItem>[]>(() => [
  {
    id: "name",
    header: t("slos.column.name"),
    accessor: (r: any) => r.name,
    sortable: true,
    size: 260,
  },
  // Its own id, so a saved column choice for "folder" cannot hide it in cross-folder results.
  ...(crossFolder.value
    ? [
        {
          id: "crossFolder",
          header: t("slos.column.folder"),
          accessorFn: (r: any) => folderName(r.folder_id),
          sortable: true,
          hideable: true,
          size: 140,
        },
      ]
    : []),
  { id: "health", header: t("slos.column.status"), accessor: (r: any) => health(r), size: 130 },
  {
    id: "sli",
    header: t("slos.column.statusVsTarget"),
    accessor: (r: any) => r.status?.sli ?? -1,
    sortable: true,
    size: 170,
  },
  {
    id: "budget",
    header: t("slos.column.budgetRemaining"),
    // Frozen SLOs sort to the end via the null branch in compareByUrgency.
    accessor: (r: any) => r.status?.error_budget_remaining ?? null,
    sortable: true,
    size: 190,
  },
  {
    id: "burn",
    header: t("slos.column.burnRate"),
    accessor: (r: any) => r.status?.burn_rate ?? -1,
    sortable: true,
    size: 110,
  },
  {
    id: "coverage",
    header: t("slos.column.coverage"),
    accessor: (r: any) => r.status?.coverage ?? 0,
    sortable: true,
    size: 100,
  },
  { id: "window", header: t("slos.column.window"), accessor: (r: any) => r.window_secs, size: 100 },
  {
    id: "tags",
    header: t("slos.column.tags"),
    accessor: (r: any) => (r.tags || []).join(","),
    size: 180,
  },
  ...(crossFolder.value
    ? []
    : [
        {
          id: "folder",
          header: t("slos.column.folder"),
          accessorFn: (r: any) => folderName(r.folder_id),
          sortable: true,
          hideable: true,
          size: 140,
        },
      ]),
  // OTable sizes this column from `actionCount` and clips the cell, so it must equal the desktop buttons in `#cell-actions`.
  {
    id: "actions",
    header: t("slos.column.actions"),
    accessor: () => "",
    sortable: false,
    isAction: true,
    meta: { align: "center", actionCount: downtimesEnabled.value ? 6 : 5 },
  },
]);

// A folder-scoped list repeats one folder on every row; the column is off by default.
const defaultColumnVisibility = { folder: false };

function health(row: SloListItem): SloHealth {
  return sloHealth(row.status);
}

function healthVariant(row: SloListItem): BadgeVariant {
  switch (health(row)) {
    case "budget_blown":
      return "error-soft";
    case "at_risk":
      return "warning-soft";
    case "meeting":
      return "success-soft";
    default:
      return "default-soft";
  }
}

function isGrouped(row: SloListItem): boolean {
  return !!row.group_by && row.group_by.length > 0;
}

function hasBudget(row: SloListItem): boolean {
  return (
    !!row.status &&
    !row.status.no_data &&
    row.status.error_budget_remaining !== null &&
    Number.isFinite(row.status.error_budget_remaining)
  );
}

/** The bar fills to the budget REMAINING, clamped at zero.
 *
 *  Clamped only for the bar's geometry — the number beside it stays signed, so
 *  an overspent budget still reads "-38.0%" rather than being flattened to 0. */
function budgetBarValue(row: SloListItem): number {
  const v = row.status?.error_budget_remaining ?? 0;
  return Math.max(0, Math.min(100, v));
}

function budgetTone(row: SloListItem): string {
  const v = row.status?.error_budget_remaining ?? 0;
  if (v <= 0) return "error";
  if (v < 25) return "warning";
  return "success";
}

function budgetTextClass(row: SloListItem): string {
  const v = row.status?.error_budget_remaining ?? 0;
  return v <= 0 ? "text-negative" : "";
}

function isLowCoverage(row: SloListItem): boolean {
  return !!row.status && row.status.no_data;
}

const stats = computed<StatItem[]>(() => {
  const counts: Record<SloHealth, number> = {
    budget_blown: 0,
    at_risk: 0,
    meeting: 0,
    no_data: 0,
  };
  for (const r of rows.value) counts[health(r)] += 1;
  const total = rows.value.length;
  return [
    {
      key: "budget_blown",
      dataTest: "slos-slolist-stat-budget_blown",
      label: t("slos.health.budget_blown"),
      value: counts.budget_blown,
      icon: "local-fire-department",
      tone: "error",
      max: total,
    },
    {
      key: "at_risk",
      dataTest: "slos-slolist-stat-at_risk",
      label: t("slos.health.at_risk"),
      value: counts.at_risk,
      icon: "trending-down",
      tone: "warning",
      max: total,
    },
    {
      key: "meeting",
      dataTest: "slos-slolist-stat-meeting",
      label: t("slos.health.meeting"),
      value: counts.meeting,
      icon: "check-circle",
      tone: "success",
      max: total,
    },
    {
      key: "no_data",
      dataTest: "slos-slolist-stat-no_data",
      label: t("slos.health.no_data"),
      value: counts.no_data,
      icon: "help-outline",
      tone: "neutral",
      max: total,
    },
    {
      key: "total",
      dataTest: "slos-slolist-stat-total",
      label: t("common.allStatuses"),
      value: total,
      tone: "primary",
      selectable: true,
    },
  ];
});

const visibleRows = computed(() => {
  const term = search.value.trim().toLowerCase();
  return rows.value
    .filter((r) => typeFilter.value === "all" || r.sli_type === typeFilter.value)
    .filter((r) => matchesAnyKey(healthFilters.value, r, (row, key) => health(row) === key))
    .filter(
      (r) =>
        !term ||
        r.name.toLowerCase().includes(term) ||
        (r.tags || []).some((tag) => tag.toLowerCase().includes(term)),
    )
    .sort((a, b) => compareByUrgency(a.status, b.status));
});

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

// Bound to the refresh button: always hits the server.
const refresh = () => load(null, undefined, true);

// org and folder are both optional: mount and refresh call `load()` bare and
// fall back to the current org and active folder — the folder-change path is the
// only caller that passes a folder the refs have not caught up with yet.
async function load(orgId?: string | null, folderId?: string, force = false) {
  if (!org.value || anomalyLocked.value) return;
  loadError.value = null;
  // sometimes the folder id might not be updated so passed via
  // query params.
  readOrg.value = orgId ?? org.value;
  readFolder.value = folderId ?? activeFolderId.value;
  // Let the key pick up the new org/folder before asking for the data.
  await nextTick();
  try {
    if (force) await slosList.refetch();
    // Selection is per-folder; carrying ids across a folder switch would let a
    // bulk move act on rows no longer on screen.
    selectedIds.value = [];
  } catch (e: any) {
    loadError.value = e?.response?.data?.message || e?.message || t("slos.loadFailed");
  }
}

// FolderList emits the route's folder once per mount (the mobile drawer remounts it); only later emits are user clicks.
let folderListSettled = false;

function onFolderListMounted() {
  folderListSettled = false;
}

function onFolderChange(folderId: string) {
  if (!folderListSettled) {
    folderListSettled = true;
    if (folderId === activeFolderId.value) return;
  }
  // A click on any folder, the open one included, returns the search to that folder.
  searchAcrossFolders.value = false;
  if (folderId === activeFolderId.value) return;
  // A folder switch starts a new list: page 1 in table and URL alike.
  currentPage.value = 1;
  const { page: _page, ...carriedQuery } = route.query;
  router.push({
    name: "sloList",
    query: { ...carriedQuery, org_identifier: org.value, folder: folderId },
  });
  load(org.value, folderId);
}

// A link that changes ?folder= while the list is open reads that folder; the rail's own switch has read it already.
watch(activeFolderId, (folderId) => {
  if (folderId !== readFolder.value) load(org.value, folderId);
});

function openMove(targets: SloListItem[]) {
  if (!targets.length) return;
  pendingMove.value = targets;
  moveTarget.value = "";
  moveDialog.value = true;
}

function onMoveTargetSelected(folder: any) {
  moveTarget.value = folder?.folderId ?? folder?.value ?? "";
}

async function doMove() {
  const targets = pendingMove.value;
  const dst = moveTarget.value;
  moveDialog.value = false;
  if (!targets.length || !dst) return;
  try {
    await moveSlos.mutateAsync({ ids: targets.map((r) => r.id), dstFolderId: dst });
    // A scoped list no longer contains them, so drop them from its cache entry
    // rather than waiting for the invalidation's refetch to repaint.
    const moved = new Set(targets.map((r) => r.id));
    if (!crossFolder.value)
      queryClient.setQueryData<SloListItem[]>(
        sloKeys.list(readOrg.value, readFolder.value),
        (old) => (old ?? []).filter((r) => !moved.has(r.id)),
      );
    selectedIds.value = selectedIds.value.filter((id) => !moved.has(id));
    toast({
      variant: "success",
      message: t("slos.moved", { count: targets.length, folder: folderName(dst) }),
    });
  } catch (e: any) {
    toast({ variant: "error", message: e?.response?.data?.message || t("slos.moveFailed") });
  }
}

// Spreads the list's own query (page, folder, …) forward so the editor's `backTarget` has something to restore.
function goToNew() {
  router.push({ name: "addSlo", query: { ...route.query, org_identifier: org.value } });
}

function goToImport() {
  router.push({
    name: "importSlo",
    query: { ...route.query, org_identifier: org.value, folder: activeFolderId.value },
  });
}

const activeCorrections = (row: SloListItem) =>
  (row.status?.corrections ?? []).filter((c) => c.status === "active");

// Pre-filled from the row: only the SLOs module, all folders, and this SLO in Specific items.
function excludeWindow(row: SloListItem) {
  router.push({
    name: "addDowntime",
    query: { org_identifier: org.value, module: "slos", ids: row.id },
  });
}

function goToEdit(row: SloListItem) {
  router.push({
    name: "editSlo",
    params: { slo_id: row.id },
    query: { ...route.query, org_identifier: org.value },
  });
}

function onRowClick(row: SloListItem) {
  const target = sloDetailRoute(row.id, org.value);
  router.push({ ...target, query: { ...route.query, ...target.query } });
}

async function toggleEnabled(row: SloListItem) {
  try {
    await setSloEnabled.mutateAsync({ id: row.id, enabled: !row.enabled });
    row.enabled = !row.enabled;
    toast({
      variant: "success",
      message: row.enabled ? t("slos.resumed") : t("slos.pausedNotice"),
    });
  } catch (e: any) {
    toast({ variant: "error", message: e?.response?.data?.message || t("slos.updateFailed") });
  }
}

// How many alerts this delete would take with it (B2). Fetched LAZILY, here,
// rather than per row while building the list: the count matters only at the
// moment of confirming, and resolving it up front would put an N+1 on a page
// that renders perfectly well without it.
const alertCount = ref(0);
const alertCountState = ref<"loading" | "ready" | "unknown">("loading");
// Only the newest lookup may write. Without this, a slow answer for the SLO the
// user opened first can land after they moved on and label THIS delete with
// that SLO's count — and the number is the entire point of the banner.
let alertCountToken = 0;

function confirmDelete(row: SloListItem) {
  pendingDelete.value = row;
  deleteDialog.value = true;

  alertCount.value = 0;
  alertCountState.value = "loading";
  const token = ++alertCountToken;
  alertsService
    .list_by_slo(org.value, row.id)
    .then((res: any) => {
      if (token !== alertCountToken) return;
      alertCount.value = res?.data?.list?.length ?? 0;
      alertCountState.value = "ready";
    })
    .catch(() => {
      if (token !== alertCountToken) return;
      // Never fall back to "ready, 0": that reads as "nothing else is
      // destroyed", which is the one answer that could be catastrophically
      // wrong here. Say the check failed instead.
      alertCountState.value = "unknown";
    });
}

async function doDelete() {
  const row = pendingDelete.value;
  deleteDialog.value = false;
  if (!row) return;
  try {
    await deleteSlo.mutateAsync(row.id);
    deleteEditorDraftsFor({ kind: "slo", org: String(org.value ?? ""), entityId: row.id });
    queryClient.setQueryData<SloListItem[]>(sloKeys.list(readOrg.value, listFolder.value), (old) =>
      (old ?? []).filter((r) => r.id !== row.id),
    );
    toast({ variant: "success", message: t("slos.deleted") });
  } catch (e: any) {
    toast({ variant: "error", message: e?.response?.data?.message || t("slos.deleteFailed") });
  }
}

onMounted(load);
</script>
