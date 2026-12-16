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
  <div data-test="alert-list-page" class="h-full">
    <OPageLayout
      bleed
      :title="t('logStream.header')"
      title-data-test="log-stream-title-text"
      :subtitle="t('logStream.subtitle')"
      icon="window"
    >
      <template #actions>
        <OButton
          v-if="isSchemaUDSEnabled"
          data-test="log-stream-add-stream-btn"
          variant="primary"
          size="sm-action"
          @click="addStream"
        >
          {{ t(`logStream.add`) }}
        </OButton>
      </template>

      <!-- Outside the table: these totals cover every stream type, not the paginated rows. -->
      <template #subnav>
        <div class="px-page-edge py-1.5" data-test="log-stream-summary">
          <OStatStrip :items="summaryStats" :loading="summaryLoading" inline />
        </div>
      </template>

      <div class="bg-card-glass-bg h-full">
        <OTable
          data-test="log-stream-table"
          :data="logStream"
          :columns="columns"
          show-index
          row-key="_rowKey"
          :frame="false"
          selection="multiple"
          v-model:selected-ids="selectedIds"
          pagination="server"
          v-model:current-page="currentPage"
          v-model:page-size="pageSize"
          :page-size-options="pageSizeOptions"
          :total-count="totalCount"
          sorting="server"
          v-model:sort-by="sortBy"
          v-model:sort-order="sortOrder"
          :show-global-filter="false"
          :default-columns="false"
          :loading="loadingState"
          :forbidden="forbidden"
          :enable-column-resize="true"
          :persist-columns="true"
          table-id="streams-log-stream-list"
          :get-row-style="streamRowStyle"
          class="h-full w-full"
        >
          <!-- Toolbar inside the table frame: stream-type filter + search. -->
          <template #toolbar>
            <div
              class="flex flex-1 flex-wrap items-center justify-between gap-2 gap-y-1.5 max-md:contents"
            >
              <OToggleGroup
                mobile-dropdown
                :model-value="streamActiveTab"
                data-test="log-stream-type-filter"
                @update:model-value="(v) => filterLogStreamByTab(v as string)"
              >
                <OToggleGroupItem value="logs" size="sm">
                  <template #icon-left><OIcon name="search" size="xs" class="shrink-0" /></template>
                  {{ t("logStream.labelLogs") }}
                </OToggleGroupItem>
                <OToggleGroupItem value="metrics" size="sm">
                  <template #icon-left
                    ><OIcon name="bar-chart" size="xs" class="shrink-0"
                  /></template>
                  {{ t("logStream.labelMetrics") }}
                </OToggleGroupItem>
                <OToggleGroupItem value="traces" size="sm">
                  <template #icon-left
                    ><OIcon name="account-tree" size="xs" class="shrink-0"
                  /></template>
                  {{ t("logStream.labelTraces") }}
                </OToggleGroupItem>
                <OToggleGroupItem
                  v-if="store.state.zoConfig?.profiling_enabled"
                  value="profiles"
                  size="sm"
                  :disabled="profilesLocked"
                  :tooltip="profilesLocked ? profilesLockedReason : undefined"
                  data-test="log-stream-profiles-toggle"
                >
                  <template #icon-left
                    ><OIcon
                      :name="profilesLocked ? 'lock' : 'memory'"
                      size="xs"
                      class="shrink-0"
                      :class="profilesLocked && 'lock-chip'"
                  /></template>
                  {{ t("logStream.labelProfiles") }}
                </OToggleGroupItem>
                <OToggleGroupItem value="metadata" size="sm">
                  <template #icon-left><OIcon name="info" size="xs" class="shrink-0" /></template>
                  {{ t("logStream.labelMetadata") }}
                </OToggleGroupItem>
              </OToggleGroup>
              <OSearchInput
                data-test="streams-search-stream-input"
                v-model="filterQuery"
                class="no-border o2-search-input min-w-0 flex-1 max-md:min-w-40"
                :placeholder="t('logStream.search')"
                :debounce="300"
              />
            </div>
          </template>
          <template #toolbar-trailing>
            <ORefreshButton
              layout="inline"
              variant="outline"
              :last-run-at="lastUpdatedAt"
              :loading="isRefreshing"
              shortcut-id="streamsRefresh"
              data-test="log-stream-refresh-stats-btn"
              @click="refreshStreams"
            />
          </template>
          <!--
            Render the stream-name cell with a deterministic per-name data-test.
            Tests can target a specific stream row via
            `[data-test="log-stream-name-cell-<name>"]` and walk up to the OTable
            row via `xpath=ancestor::*[starts-with(@data-test,'o2-table-row-')]`
            without needing element/text predicates. Mirrors the
            `dashboard-name-cell-<name>` pattern in Dashboards.vue.
          -->
          <template #cell-name="{ row }">
            <span :data-test="`log-stream-name-cell-${row.name}`" class="text-text-body">{{
              row.name
            }}</span>
          </template>
          <!-- Liveness: relative "last ingested" + a dot for streams taking data
               right now. Stale / never-ingested streams read from the row rail and
               OTimeCell's muted empty label instead of another colour. -->
          <template #cell-doc_time_max="{ row }">
            <span class="inline-flex min-w-0 items-center justify-end gap-1.5">
              <span
                v-if="streamState(row) === 'hot'"
                class="bg-success-500 h-1.5 w-1.5 shrink-0 rounded-full"
              />
              <OTimeCell
                :value="row.doc_time_max"
                unit="us"
                mode="relative"
                :timezone="store.state.timezone"
                :empty-label="t('logStream.neverIngested')"
              />
            </span>
          </template>
          <!-- Compression gets its OWN column rather than riding along inside the
               Compressed Size cell: two numbers in one right-aligned cell means
               neither can own the column's edge. Muted, because a healthy ratio is
               context — only a failing one (below 1x, compressed bigger than raw)
               earns colour. -->
          <template #cell-compression="{ row }">
            <span
              class="tabular-nums"
              :class="isPoorCompression(row) ? 'text-status-warning-text' : 'text-text-body'"
            >
              {{ compressionRatio(row.storage_size, row.compressed_size) || "—" }}
            </span>
          </template>
          <template #cell-actions="{ row }">
            <div class="actions-container flex items-center">
              <OButton
                icon-left="search"
                :title="t('logStream.explore')"
                data-test="log-stream-explore-btn"
                data-row-action="view"
                variant="ghost"
                size="icon-xs-sq"
                class="max-md:hidden"
                @click="exploreStream({ row })"
              />
              <OButton
                icon-left="description"
                :title="t('logStream.schemaHeader')"
                data-test="log-stream-schema-btn"
                data-row-action="view"
                variant="ghost"
                size="icon-xs-sq"
                class="max-md:hidden"
                @click="listSchema({ row })"
              />
              <OButton
                icon-left="delete"
                :title="t('logStream.delete')"
                data-test="log-stream-delete-btn"
                data-row-action="delete"
                variant="ghost-destructive"
                size="icon-xs-sq"
                class="max-md:hidden"
                @click="confirmDeleteAction({ row })"
              />
              <ODropdown side="bottom" align="end">
                <template #trigger>
                  <OButton
                    :aria-label="t('common.moreActions')"
                    icon-left="more-vert"
                    variant="ghost"
                    size="icon-xs-sq"
                    class="md:hidden"
                    data-test="log-stream-row-more-actions"
                    @click.stop
                  />
                </template>
                <ODropdownItem
                  icon-left="search"
                  class="md:hidden"
                  data-test="log-stream-explore-btn-menu"
                  @select="exploreStream({ row })"
                >
                  <span>{{ t("logStream.explore") }}</span>
                </ODropdownItem>
                <ODropdownItem
                  icon-left="description"
                  class="md:hidden"
                  data-test="log-stream-schema-btn-menu"
                  @select="listSchema({ row })"
                >
                  <span>{{ t("logStream.schemaHeader") }}</span>
                </ODropdownItem>
                <ODropdownItem
                  icon-left="delete"
                  variant="destructive"
                  class="md:hidden"
                  data-test="log-stream-delete-btn-menu"
                  @select="confirmDeleteAction({ row })"
                >
                  <span>{{ t("logStream.delete") }}</span>
                </ODropdownItem>
              </ODropdown>
            </div>
          </template>
          <template #empty>
            <div v-if="!loadingState">
              <OEmptyState
                size="hero"
                preset="no-streams"
                :actions="streamsEmptyActions"
                :filtered="!!filterQuery"
                @action="onStreamsEmptyStateAction"
              >
                <template v-if="!filterQuery" #extra>
                  <div class="flex flex-wrap items-center justify-center gap-2">
                    <span class="text-text-secondary me-1 text-sm font-semibold">
                      {{ t("logStream.emptyOr") }}
                    </span>
                    <EmptyStateIngestionChip
                      data-test="log-stream-empty-kubernetes-btn"
                      @click="
                        router.push({
                          name: 'ingestFromKubernetes',
                          query: { org_identifier: store.state.selectedOrganization.identifier },
                        })
                      "
                    >
                      <img
                        :src="getImageURL('images/common/kubernetes.svg')"
                        class="h-3.5 w-3.5 shrink-0 object-contain"
                        alt=""
                      />
                      {{ raw("Kubernetes") }}
                    </EmptyStateIngestionChip>
                    <EmptyStateIngestionChip
                      data-test="log-stream-empty-aws-btn"
                      @click="
                        router.push({
                          name: 'AWSConfig',
                          query: { org_identifier: store.state.selectedOrganization.identifier },
                        })
                      "
                    >
                      <img
                        :src="getImageURL('images/ingestion/aws.svg')"
                        class="h-3.5 w-3.5 shrink-0 object-contain"
                        alt=""
                      />
                      {{ t("logStream.emptyAws") }}
                    </EmptyStateIngestionChip>
                    <EmptyStateIngestionChip
                      data-test="log-stream-empty-linux-btn"
                      @click="
                        router.push({
                          name: 'ingestFromLinux',
                          query: { org_identifier: store.state.selectedOrganization.identifier },
                        })
                      "
                    >
                      <img
                        :src="getImageURL('images/common/linux.svg')"
                        class="h-3.5 w-3.5 shrink-0 object-contain"
                        alt=""
                      />
                      {{ raw("Linux") }}
                    </EmptyStateIngestionChip>
                    <EmptyStateIngestionChip
                      data-test="log-stream-empty-windows-btn"
                      @click="
                        router.push({
                          name: 'ingestFromWindows',
                          query: { org_identifier: store.state.selectedOrganization.identifier },
                        })
                      "
                    >
                      <img
                        :src="getImageURL('images/common/windows.svg')"
                        class="h-3.5 w-3.5 shrink-0 object-contain"
                        alt=""
                      />
                      {{ raw("Windows") }}
                    </EmptyStateIngestionChip>
                  </div>
                </template>
              </OEmptyState>
            </div>
          </template>
          <template #selection-actions>
            <OButton
              icon-left="delete"
              variant="outline-destructive"
              size="sm"
              :disabled="isDeleting"
              @click="confirmBatchDeleteAction"
            >
              {{ isDeleting ? t("common.deleting") : t("common.delete") }}
            </OButton>
          </template>
        </OTable>
      </div>
    </OPageLayout>

    <SchemaIndex
      v-if="showIndexSchemaDialog"
      v-model="schemaData"
      v-model:open="showIndexSchemaDialog"
      @close="showIndexSchemaDialog = false"
    />

    <AddStream
      v-model:open="addStreamDialog.show"
      :is-in-pipeline="false"
      @close="addStreamDialog.show = false"
      @streamAdded="refreshStreams"
    />

    <ODialog
      data-test="log-stream-delete-dialog"
      v-model:open="confirmDelete"
      size="sm"
      :title="t('logStream.confirmDeleteHead')"
      :secondary-button-label="t('logStream.cancel')"
      :primary-button-label="t('logStream.ok')"
      primary-button-variant="destructive"
      @click:secondary="cancelDelete"
      @click:primary="
        () => {
          deleteStream();
          confirmDelete = false;
        }
      "
    >
      <div class="flex flex-col gap-3 py-1">
        <i18n-t
          keypath="logStream.confirmDeleteMsg"
          tag="p"
          class="text-text-body text-sm"
          data-test="log-stream-delete-dialog-message"
        >
          <template #name
            ><span class="text-text-heading font-semibold break-all">{{
              deleteStreamName
            }}</span></template
          >
        </i18n-t>
        <div class="text-text-secondary flex w-full items-center gap-2 text-sm">
          <OCheckbox v-model="deleteAssociatedAlertsPipelines" />
          <span class="text-text-secondary text-xs font-medium">
            {{ t("logStream.deleteAssociatedAlertsPipelines") }}
          </span>
        </div>
      </div>
    </ODialog>

    <ODialog
      data-test="log-stream-batch-delete-dialog"
      v-model:open="confirmBatchDelete"
      size="sm"
      :title="t('logStream.confirmBatchDeleteHead')"
      :secondary-button-label="t('logStream.cancel')"
      :primary-button-label="t('logStream.ok')"
      primary-button-variant="destructive"
      @click:secondary="cancelBatchDelete"
      @click:primary="
        () => {
          deleteBatchStream();
          confirmBatchDelete = false;
        }
      "
    >
      <div class="flex flex-col gap-3 py-1">
        <p class="text-text-body text-sm" data-test="log-stream-batch-delete-dialog-message">
          {{ t("logStream.confirmBatchDeleteMsg", { count: batchDeleteCount }) }}
        </p>
        <div class="text-text-secondary flex w-full items-center gap-2 text-sm">
          <OCheckbox v-model="deleteAssociatedAlertsPipelines" />
          <span class="text-text-secondary text-xs font-medium">
            {{ t("logStream.deleteAssociatedAlertsPipelinesBatch") }}
          </span>
        </div>
      </div>
    </ODialog>
  </div>
</template>

<script lang="ts">
import { streamPageQuery } from "@/services/stream.queries";
import { streamKeys } from "@/services/stream.querykeys";
import { queryClient } from "@/composables/query/queryClient";
import { orgSummaryQuery } from "@/services/organizations.queries";
import { computed, defineComponent, ref, onActivated, onBeforeMount, type Ref, watch } from "vue";
import { useStore } from "vuex";
import { useRouter } from "vue-router";
import { useListViewState } from "@/composables/useListViewState";
import { raw, useI18nTyped } from "@/types/i18n";

import OTable from "@/lib/core/Table/OTable.vue";
import { COL, type OTableColumnDef } from "@/lib/core/Table/OTable.types";
import type { EmptyStateAction } from "@/lib/core/EmptyState/presets";
import OTimeCell from "@/lib/core/Table/cells/OTimeCell.vue";
import OStatStrip from "@/lib/data/StatStrip/OStatStrip.vue";
import type { StatItem, StatTrend } from "@/lib/data/StatStrip/OStatStrip.types";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import streamService from "../services/stream";
import { addCommasToNumber, formatEventCount } from "@/utils/formatters";
import SchemaIndex from "../components/logstream/schema.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import EmptyStateIngestionChip from "@/lib/core/EmptyState/EmptyStateIngestionChip.vue";
import analytics from "../services/product_analytics";
import { getImageURL, verifyOrganizationStatus, formatSizeFromMB } from "../utils/zincutils";
import config from "@/aws-exports";
import useStreams from "@/composables/useStreams";
import AddStream from "@/components/logstream/AddStream.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import ORefreshButton from "@/lib/core/RefreshButton/ORefreshButton.vue";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import { useReo } from "@/services/reodotdev_analytics";
import { useLicenseLock } from "@/composables/useFeatureLock";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import OCheckbox from "@/lib/forms/Checkbox/OCheckbox.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import { useShortcuts } from "@/lib/vue-shortcut-manager";
import { focusSearchInput, isInputFocused } from "@/utils/keyboardShortcuts";
import { watchPaletteOption } from "@/utils/paletteIntent";
export default defineComponent({
  name: "PageLogStream",
  components: {
    OPageLayout,
    SchemaIndex,
    OEmptyState,
    EmptyStateIngestionChip,
    AddStream,
    OButton,
    ORefreshButton,
    ODialog,
    ODropdown,
    ODropdownItem,
    OIcon,
    OToggleGroup,
    OToggleGroupItem,
    OSearchInput,
    OCheckbox,
    OTable,
    OTimeCell,
    OStatStrip,
  },
  emits: [],
  setup() {
    const store = useStore();
    const { t } = useI18nTyped();
    const router = useRouter();
    const logStream: Ref<any[]> = ref([]);
    const showIndexSchemaDialog = ref(false);
    const isDeleting = ref(false);
    const confirmDelete = ref<boolean>(false);
    const confirmBatchDelete = ref<boolean>(false);
    // Snapshot at open: the selection is cleared while the dialog is still closing.
    const batchDeleteCount = ref(0);
    const schemaData = ref({ name: "", schema: [Object], stream_type: "" });
    const selectedIds = ref<string[]>([]);
    const orgData: any = ref(store.state.selectedOrganization);
    const previousOrgIdentifier = ref("");
    const viewState = useListViewState("logStreams", {
      filterQuery: "",
      streamType: "logs",
      pageSize: 20,
      currentPage: 1,
      sortBy: "name",
      sortOrder: "asc" as "asc" | "desc",
    });
    const { locked: profilesLocked, lockedReason: profilesLockedReason } =
      useLicenseLock("continuous_profiling");
    // a remembered profiles tab must not reopen a locked feature
    if (profilesLocked.value && viewState.streamType === "profiles") viewState.streamType = "logs";
    // Command K opens a named type; Profiles only where the toggle is live.
    const linkedType = (type: unknown) =>
      ["logs", "metrics", "traces", "metadata"].includes(String(type)) ||
      (type === "profiles" && !!store.state.zoConfig?.profiling_enabled && !profilesLocked.value)
        ? String(type)
        : null;
    viewState.streamType = linkedType(router.currentRoute.value.query.type) ?? viewState.streamType;
    const filterQuery = ref(viewState.filterQuery);
    const duplicateStreamList: Ref<any[]> = ref([]);
    const selectedStreamType = ref(viewState.streamType);
    const loadingState = ref(true);
    // A refresh with rows already on screen: the button spins, the table does not
    // go back to a skeleton.
    const isRefreshing = ref(false);
    const lastUpdatedAt = ref<number | null>(null);
    const forbidden = ref(false);
    const searchKeyword = ref("");
    const deleteAssociatedAlertsPipelines = ref(false);
    const streamActiveTab = ref(viewState.streamType);
    const { track } = useReo();

    const pageSize = ref(viewState.pageSize);
    const pageSizeOptions = [20, 50, 100, 250, 500];
    const currentPage = ref(viewState.currentPage);
    const sortBy = ref(viewState.sortBy);
    const sortOrder = ref<"asc" | "desc">(viewState.sortOrder);
    const totalCount = ref(0);

    const selectedItems = computed(() =>
      logStream.value.filter((s: any) => selectedIds.value.includes(s._rowKey)),
    );

    const streamTabs: never[] = [];
    const { removeStream, getStream, addNewStreams } = useStreams(t);

    // Stats are absent until the ingester has flushed a stream, so "no number
    // yet" renders as a muted em dash rather than a misleading "0 MB".
    const hasStat = (v: unknown): boolean => v !== null && v !== undefined && v !== "";
    const formatCount = (v: unknown): string => (hasStat(v) ? addCommasToNumber(Number(v)) : "—");
    const formatBytes = (v: unknown): string => (hasStat(v) ? formatSizeFromMB(Number(v)) : "—");

    // How many times smaller the data is on disk than as ingested, e.g. "80.5x".
    // Plain "x", not the "×" multiplication sign — that glyph sits on the maths
    // mid-line and reads as a stray mark next to a number. Empty string (not "—")
    // when either side is missing, so callers can simply omit it.
    const compressionRatio = (rawSize: unknown, compressedSize: unknown): string => {
      const raw = Number(rawSize);
      const compressed = Number(compressedSize);
      if (!(raw > 0) || !(compressed > 0)) return "";
      return `${(raw / compressed).toFixed(1)}x`;
    };

    // Below 1x the compressed copy is BIGGER than what was ingested — compression is
    // doing nothing for this stream. That is the only case in the column that earns
    // colour; a healthy ratio stays muted context.
    const isPoorCompression = (row: any): boolean => {
      const raw = Number(row?.storage_size);
      const compressed = Number(row?.compressed_size);
      return raw > 0 && compressed > 0 && raw / compressed < 1;
    };

    const columns = ref<OTableColumnDef[]>([
      {
        id: "name",
        accessorKey: "name",
        header: t("logStream.name"),
        sortable: true,
        hideable: true,
        size: 320,
        minSize: 160,
        // Flex: fills the leftover width on load, freezes on first resize.
        meta: { align: "left", flex: true },
      },
      {
        id: "doc_time_max",
        accessorKey: "doc_time_max",
        header: t("logStream.lastIngested"),
        // NOT sortable: this table is `sorting="server"`, and the streams endpoint's
        // comparator only accepts name / doc_num / storage_size / compressed_size /
        // index_size — any other key falls through to `_ => name` with no error, so
        // a sort control here would silently order by name. Flip to `true` (id
        // already matches the `doc_time_max` stats field) once the backend
        // comparator ships that arm.
        sortable: false,
        resizable: true,
        hideable: true,
        size: 140,
        // Right-aligned so it joins the numeric block instead of floating in the
        // middle of the row: all the data columns then share one edge, and the
        // table's spare width collects in a single gap after the name.
        meta: { align: "right" },
      },
      {
        id: "doc_num",
        accessorFn: (row: any) => formatCount(row.doc_num),
        header: t("logStream.docNum"),
        sortable: true,
        resizable: true,
        hideable: true,
        size: 150,
        meta: { align: "right" },
      },
      {
        id: "storage_size",
        accessorFn: (row: any) => formatBytes(row.storage_size),
        header: t("logStream.storageSize"),
        sortable: true,
        resizable: true,
        hideable: true,
        size: COL.sizeBytes,
        meta: { align: "right" },
      },
      {
        id: "compressed_size",
        accessorFn: (row: any) => formatBytes(row.compressed_size),
        header: t("logStream.compressedSize"),
        sortable: true,
        resizable: true,
        hideable: true,
        // Wider than COL.sizeBytes: "Compressed Size" + the sort chevron does not
        // fit the shared byte-column width and the header truncates to
        // "Compressed Si…". minSize keeps the header readable when resized.
        size: 160,
        minSize: 150,
        meta: { align: "right" },
      },
      {
        id: "compression",
        accessorFn: (row: any) => compressionRatio(row.storage_size, row.compressed_size),
        header: t("logStream.compression"),
        // NOT sortable — same reason as doc_time_max: the endpoint has no
        // "compression" sort key, and a derived ratio cannot be sorted client-side
        // either, because server pagination means we only hold one page of rows.
        sortable: false,
        resizable: true,
        hideable: true,
        size: 130,
        minSize: 120,
        meta: { align: "right" },
      },
      {
        id: "index_size",
        accessorFn: (row: any) => formatBytes(row.index_size),
        header: t("logStream.indexSize"),
        sortable: true,
        resizable: true,
        hideable: true,
        size: COL.sizeBytes,
        meta: { align: "right" },
      },
      {
        id: "actions",
        header: t("user.actions"),
        isAction: true,
        // Initial hint only — OTable measures the rendered buttons and sizes
        // the column to fit them exactly.
        size: 120,
        meta: { align: "center", cellClass: "actions-column", actionCount: 3 },
      },
    ]);

    // Cloud does not report compressed size, so neither it nor the ratio derived
    // from it means anything there.
    if (config.isCloud == "true") {
      columns.value = columns.value.filter(
        (c: any) => c.id !== "compressed_size" && c.id !== "compression",
      );
    }

    const addStreamDialog = ref({
      show: false,
      data: {
        name: "",
        stream_type: "",
        index_type: "",
        retention_period: 14,
      },
    });

    const deleteStreamName = ref("");
    let deleteStreamType = "";

    onBeforeMount(() => {
      if (columns.value && !store.state.zoConfig.show_stream_stats_doc_num) {
        columns.value = columns.value.filter((col) => col.id !== "doc_num");
      }

      if (router.currentRoute.value.name === "streamExplorer") {
        router.push({
          name: "streamExplorer",
          query: {
            org_identifier: store.state.selectedOrganization.identifier,
          },
        });
        return;
      }
    });

    const isSchemaUDSEnabled = computed(() => {
      return store.state.zoConfig.user_defined_schemas_enabled;
    });

    // As filter data don't gets called when search input is cleared.
    // So calling onChangeStreamFilter to filter again
    // watch(
    //   () => filterQuery.value,
    //   (value) => {
    //     if (!value) {
    //       onChangeStreamFilter(selectedStreamType.value);
    //     }
    //   },
    // );

    // Rows only — the one-time side effects below run on the fresh result, so
    // a cached paint never re-opens the schema dialog or re-warms the next page.
    const applyStreams = (res: any) => {
      totalCount.value = res.total;
      logStream.value = [];

      logStream.value.push(
        ...res.list.map((data: any) => {
          // Raw numbers on the row (not pre-formatted strings): the columns
          // format for display, while the magnitude bars and the liveness
          // rail need the real values. `stats` is per-row — a stream without
          // it must read null, never the previous row's numbers.
          const stats = data.stats ?? {};
          return {
            _rowKey: `${data.name}-${data.stream_type}`,
            name: data.name,
            doc_num: stats.doc_num ?? null,
            storage_size: stats.storage_size ?? null,
            compressed_size: stats.compressed_size ?? null,
            index_size: stats.index_size ?? null,
            // Microsecond epoch of the newest record — the liveness signal.
            doc_time_max: stats.doc_time_max ?? null,
            storage_type: data.storage_type,
            actions: "action buttons",
            schema: data.schema ? data.schema : [],
            stream_type: data.stream_type,
          };
        }),
      );
      duplicateStreamList.value = [...logStream.value];
    };

    const getLogStream = (_refresh?: boolean) => {
      if (store.state.selectedOrganization != null) {
        forbidden.value = false;
        previousOrgIdentifier.value = store.state.selectedOrganization.identifier;
        const offset = (currentPage.value - 1) * pageSize.value;
        const org = store.state.selectedOrganization.identifier;
        const type = selectedStreamType.value || "";
        const params = {
          offset: offset < 0 ? 0 : offset,
          limit: pageSize.value,
          keyword: filterQuery.value,
          sort: sortBy.value,
          asc: sortOrder.value === "asc",
        };

        // Stale-while-revalidate: the rows already on screen stay put while the
        // page revalidates, so only a cold cache spins and toasts.
        // Paint what is cached first even on a manual refresh — replacing the
        // table with a skeleton throws away rows the user is still reading.
        const cachedPage = queryClient.getQueryData(streamKeys.page(org, type, params));
        const painted = cachedPage !== undefined;
        if (painted) applyStreams(cachedPage);
        isRefreshing.value = true;
        const opts = streamPageQuery(org, type, params);
        const streamResponse = _refresh
          ? queryClient
              .invalidateQueries({
                queryKey: opts.queryKey,
                exact: true,
                refetchType: "none",
              })
              .then(() => queryClient.fetchQuery(opts))
          : queryClient.fetchQuery(opts);

        loadingState.value = !painted;
        const dismiss = painted
          ? () => {}
          : toast({
              variant: "loading",
              message: t("toastMessages.views.pleaseWaitWhileLoadingStreams"),
              timeout: 0,
            });

        streamResponse
          .then((res: any) => {
            applyStreams(res);
            // The cache records the fetch time; fetchQuery does not hand it back, so read it here.
            lastUpdatedAt.value =
              queryClient.getQueryState(opts.queryKey)?.dataUpdatedAt ?? Date.now();

            logStream.value.forEach((element: any) => {
              if (element.name == router.currentRoute.value.query.dialog) {
                listSchema({ row: element });
              }
            });
            loadingState.value = false;

            addNewStreams(selectedStreamType.value, res.list);

            // Warm the next page so paging forward is a cache hit.
            if (params.offset + params.limit < res.total) {
              queryClient.prefetchQuery(
                streamPageQuery(org, type, {
                  ...params,
                  offset: params.offset + params.limit,
                }),
              );
            }

            dismiss();
          })
          .catch((err) => {
            forbidden.value = err?.response?.status === 403;
            if (!forbidden.value) {
              toast({
                variant: "error",
                message: err.response?.data?.message || t("logStream.errorWhileFetchingStreams"),
              });
            }
            loadingState.value = false;
            dismiss();
          })
          .finally(() => {
            loadingState.value = false;
            isRefreshing.value = false;
            dismiss();
          });
      }

      analytics.track("Button Click", {
        button: "Refresh Streams",
        user_org: store.state.selectedOrganization.identifier,
        page: "Streams",
      });
    };

    getLogStream();

    // ── Stream liveness — the page's primary signal ──────────────────────────
    // Derived from the RAW microsecond doc_time_max so it stays correct whatever
    // the display timezone is.
    //   hot   → newest record within the hour (data flowing right now)
    //   live  → within the day
    //   stale → nothing new for over a day
    //   empty → never ingested a record
    const LIVE_MS = 60 * 60 * 1000;
    const STALE_MS = 24 * 60 * 60 * 1000;
    const ingestAgeMs = (rawMicros: unknown): number | null => {
      const n = Number(rawMicros);
      if (!rawMicros || !Number.isFinite(n) || n <= 0) return null;
      return Date.now() - n / 1000; // microseconds → milliseconds
    };
    const streamState = (row: any): "hot" | "live" | "stale" | "empty" => {
      const age = ingestAgeMs(row?.doc_time_max);
      if (age === null) return "empty";
      if (age <= LIVE_MS) return "hot";
      if (age <= STALE_MS) return "live";
      return "stale";
    };

    // Extreme-left liveness rail — inset box-shadow so it paints regardless of
    // border-collapse; rem width + token colour keep it theme-aware. Colours follow
    // the monitoring convention rather than "older = worse":
    //   green  — data arrived within the day
    //   amber  — WAS ingesting and has gone quiet for over a day (silence worth a
    //            look: the stream is configured and something stopped sending)
    //   grey   — never ingested a record: unknown / not yet in use, not a fault.
    //            A brand-new or schema-only stream is legitimately empty, so amber
    //            here would cry wolf on every fresh stream. The muted "Never" in
    //            the Last Ingested cell already says it.
    // No full-row wash: a stream list has no outright failure state, and a wash on
    // "quiet" or "empty" would tint most rows in a normal org.
    const streamRowStyle = (row: any): Record<string, string> => {
      const s = streamState(row);
      const color =
        s === "stale"
          ? "var(--color-warning-500)"
          : s === "empty"
            ? "var(--color-grey-400)"
            : "var(--color-success-500)";
      return { boxShadow: `var(--shadow-rail-geom) ${color}` };
    };

    // ── Org-wide stream footprint (summary strip) ────────────────────────────
    // The table is server-paginated per stream type, so the totals come from the
    // org summary endpoint rather than the visible page.
    const streamSummary = ref<{
      num_streams: number;
      total_records: number;
      total_storage_size: number;
      total_compressed_size: number;
      total_index_size: number;
    } | null>(null);
    const summaryLoading = ref(true);

    const getStreamSummary = (force = false) => {
      if (!store.state.selectedOrganization?.identifier) return;
      summaryLoading.value = true;
      const options = orgSummaryQuery(store.state.selectedOrganization.identifier);
      // Ingestion moves these totals and no write expires them, so refresh must force.
      const ready = force
        ? queryClient.invalidateQueries({
            queryKey: options.queryKey,
            exact: true,
            refetchType: "none",
          })
        : Promise.resolve();
      ready
        .then(() => queryClient.fetchQuery(options))
        .then((data: any) => {
          streamSummary.value = data?.streams ?? null;
        })
        .catch(() => {
          // Silent: the strip is context, not the page's payload. Tiles fall back
          // to a muted "—" and the table stays usable.
          streamSummary.value = null;
        })
        .finally(() => {
          summaryLoading.value = false;
        });
    };

    // Same five figures as the Home → Usage tiles, and deliberately the SAME
    // labels (the `home.*` keys), the same icons and the same formatters — the org
    // footprint must not read as "2,900,000,000 Records" here and "2.9B Events"
    // there. Tones stay in the decorative families (no green/amber/red) because
    // none of these numbers is a health signal.
    const summaryStats = computed<StatItem[]>(() => {
      const s = streamSummary.value;
      const count = (n: unknown): string => (Number(n) > 0 ? formatEventCount(Number(n)) : "—");
      const size = (n: unknown): string => (Number(n) > 0 ? formatSizeFromMB(Number(n)) : "—");
      // How much smaller the data is on disk than as ingested — shown as a trend
      // beside the compressed size, so the tile keeps Home's number AND answers
      // "how good is that?" without a second size to divide.
      const compressionTrend = (): StatTrend | undefined => {
        const ratio = compressionRatio(s?.total_storage_size, s?.total_compressed_size);
        if (!ratio) return undefined;
        return { direction: "down", label: raw(ratio), tone: "success" };
      };
      return [
        {
          key: "streams",
          label: t("home.streams"),
          value: count(s?.num_streams),
          icon: "window",
          tone: "primary",
          dataTest: "log-stream-summary-streams",
        },
        {
          key: "events",
          label: t("home.docsCountLbl"),
          value: count(s?.total_records),
          icon: "bar-chart",
          tone: "info",
          dataTest: "log-stream-summary-events",
        },
        {
          key: "storage",
          label: t("home.totalDataIngested"),
          value: size(s?.total_storage_size),
          icon: "download",
          tone: "teal",
          dataTest: "log-stream-summary-storage",
        },
        // Cloud does not report compressed size (its column and its Home tile are
        // both hidden there), so the tile would only ever show a dash.
        ...(config.isCloud !== "true"
          ? [
              {
                key: "compressed",
                label: t("home.totalDataCompressed"),
                value: size(s?.total_compressed_size),
                icon: "compress",
                tone: "purple",
                trend: compressionTrend(),
                dataTest: "log-stream-summary-compressed",
              } as StatItem,
              {
                key: "index",
                label: t("home.indexSizeLbl"),
                value: size(s?.total_index_size),
                icon: "save",
                tone: "neutral",
                dataTest: "log-stream-summary-index",
              } as StatItem,
            ]
          : []),
      ];
    });

    // Refresh = rows + footprint. Pagination / sorting only re-fetch the rows.
    const refreshStreams = () => {
      getLogStream(true);
      getStreamSummary(true);
    };

    getStreamSummary();

    const listSchema = (props: any) => {
      schemaData.value.name = props.row.name;
      schemaData.value.schema = props.row.schema;
      schemaData.value.stream_type = props.row.stream_type;
      showIndexSchemaDialog.value = true;

      analytics.track("Button Click", {
        button: "Actions",
        user_org: store.state.selectedOrganization.identifier,
        stream_name: props.row.name,
        page: "Streams",
      });
    };

    const confirmDeleteAction = (props: any) => {
      deleteAssociatedAlertsPipelines.value = false;
      deleteStreamName.value = props.row.name;
      deleteStreamType = props.row.stream_type;
      confirmDelete.value = true;
    };
    const confirmBatchDeleteAction = () => {
      deleteAssociatedAlertsPipelines.value = false;
      batchDeleteCount.value = selectedItems.value.length;
      confirmBatchDelete.value = true;
    };
    const cancelDelete = () => {
      deleteAssociatedAlertsPipelines.value = false;
      confirmDelete.value = false;
    };
    const cancelBatchDelete = () => {
      deleteAssociatedAlertsPipelines.value = false;
      confirmBatchDelete.value = false;
    };

    // Prune deleted streams locally; re-fetch is racy (list is async-cached).
    const removeStreamsFromTable = (items: { name: string; stream_type: string }[]) => {
      if (!items.length) return;

      const removedKeys = new Set(items.map((s) => `${s.name}-${s.stream_type}`));

      // Prune the table first so the UI updates even if cache eviction fails.
      const before = logStream.value.length;
      logStream.value = logStream.value.filter((s: any) => !removedKeys.has(s._rowKey));
      duplicateStreamList.value = duplicateStreamList.value.filter(
        (s: any) => !removedKeys.has(s._rowKey),
      );

      const removedCount = before - logStream.value.length;
      totalCount.value = Math.max(0, totalCount.value - removedCount);

      selectedIds.value = [];

      // Prune every cached page, not just the one on screen: navigation is
      // cache-first, so a page still holding the deleted row would paint it
      // again — and inside staleTime nothing would refetch to correct it.
      queryClient.setQueriesData(
        { queryKey: streamKeys.pagesAll(store.state.selectedOrganization.identifier) },
        (page: any) => {
          // `undefined` leaves an untouched entry alone; returning it would re-stamp it as fresh.
          if (!page?.list) return undefined;
          const list = page.list.filter((s: any) => !removedKeys.has(`${s.name}-${s.stream_type}`));
          if (list.length === page.list.length) return undefined;
          return {
            ...page,
            list,
            total: Math.max(0, (page.total ?? 0) - (page.list.length - list.length)),
          };
        },
      );

      items.forEach((stream) => {
        removeStream(stream.name, stream.stream_type);
      });
    };

    const deleteStream = () => {
      isDeleting.value = true;
      const name = deleteStreamName.value;
      streamService
        .delete(
          store.state.selectedOrganization.identifier,
          name,
          deleteStreamType,
          deleteAssociatedAlertsPipelines.value,
        )
        .then((res: any) => {
          if (res.data.code == 200) {
            analytics.track("stream_deleted", { stream_type: deleteStreamType, count: 1 });
            toast({
              message: t("toastMessages.views.streamDeletedSuccessfully"),
              variant: "success",
            });
            removeStreamsFromTable([{ name, stream_type: deleteStreamType }]);
          }
        })
        .catch((err: any) => {
          if (err.response.status != 403) {
            toast({
              message:
                err.response?.data?.message || t("toastMessages.views.errorWhileDeletingStream"),
              variant: "error",
            });
          }
        })
        .finally(() => {
          deleteAssociatedAlertsPipelines.value = false;
          isDeleting.value = false;
        });
    };
    const deleteBatchStream = () => {
      isDeleting.value = true;
      const items = selectedItems.value;
      const promises: Promise<any>[] = [];

      items.forEach((stream: any) => {
        promises.push(
          streamService.delete(
            store.state.selectedOrganization.identifier,
            stream.name,
            stream.stream_type,
            deleteAssociatedAlertsPipelines.value,
          ),
        );
      });

      Promise.all(promises)
        .then((responses) => {
          const successfulDeletions = responses.filter((res) => res.data.code === 200);
          const failedDeletions = responses.filter((res) => res.data.code !== 200);
          const deletedTypes = new Set(
            items
              .filter((_s: any, i: number) => responses[i].data.code === 200)
              .map((s: any) => s.stream_type),
          );
          if (successfulDeletions.length > 0) {
            analytics.track("stream_deleted", {
              stream_type: deletedTypes.size === 1 ? [...deletedTypes][0] : "mixed",
              count: successfulDeletions.length,
            });
          }

          if (successfulDeletions.length > 0) {
            toast({
              message: t("toastMessages.views.deletedStreamsSuccessfully", {
                count: successfulDeletions.length,
              }),
              variant: "success",
            });
          }

          if (failedDeletions.length > 0) {
            toast({
              message: t("toastMessages.views.failedToDeleteStreams", {
                count: failedDeletions.length,
              }),
              variant: "error",
            });
          }

          removeStreamsFromTable(items);
        })
        .catch((error) => {
          if (error.response.status != 403) {
            toast({
              message: error.response?.data?.message || t("logStream.errorWhileDeletingStreams"),
              variant: "error",
            });
          }
        })
        .finally(() => {
          deleteAssociatedAlertsPipelines.value = false;
          isDeleting.value = false;
        });
    };

    watch([currentPage, pageSize, sortBy, sortOrder], () => {
      getLogStream();
    });

    watch([filterQuery, selectedStreamType, pageSize, currentPage, sortBy, sortOrder], () => {
      Object.assign(viewState, {
        filterQuery: filterQuery.value,
        streamType: selectedStreamType.value,
        pageSize: pageSize.value,
        currentPage: currentPage.value,
        sortBy: sortBy.value,
        sortOrder: sortOrder.value,
      });
    });

    watch(filterQuery, () => {
      currentPage.value = 1;
      getLogStream();
    });

    onActivated(() => {
      if (logStream.value.length > 0) {
        logStream.value.forEach((element: any) => {
          if (element.name == router.currentRoute.value.query.dialog) {
            listSchema({ row: element });
          }
        });
      }

      if (previousOrgIdentifier.value != store.state.selectedOrganization.identifier) {
        getLogStream();
        getStreamSummary();
      }
    });
    /**
     * Get time range for stream explorer, for enrichment tables it will get the time range from the stream data min and max time
     * @param stream: Stream object
     */
    const getTimeRange = async (stream: any) => {
      const dateTime: { period?: string; from?: number; to?: number } = {};

      if (stream.stream_type === "enrichment_tables") {
        const dismiss = toast({
          variant: "loading",
          message: t("toastMessages.views.redirectingToExplorer"),
          timeout: 0,
        });

        await getStream(stream.name, stream.stream_type, true)
          .then((streamResponse) => {
            if (streamResponse.stats.doc_time_min && streamResponse.stats.doc_time_max) {
              dateTime["from"] = streamResponse.stats.doc_time_min - 60000000;
              dateTime["to"] = streamResponse.stats.doc_time_max + 60000000;
            } else if (streamResponse.stats.created_at) {
              // When enrichment table is uploaded, stats will not have doc_time_min and doc_time_max.
              // Stats will be available asynchronously, so we can use created_at time to get the time range.
              dateTime["from"] = streamResponse.stats.created_at - 60000000;
              dateTime["to"] = streamResponse.stats.created_at + 3600000000;
            } else {
              dateTime["period"] = "15m";
            }
          })
          .catch(() => {
            dateTime["period"] = "15m";
          })
          .finally(() => {
            dismiss();
          });
      } else {
        dateTime["period"] = "15m";
      }

      return dateTime;
    };

    const exploreStream = async (props: any) => {
      store.dispatch("logs/setIsInitialized", false);

      // We need to check if stream is present in store, if not then we need to fetch the stream

      const dateTime = await getTimeRange(props.row);
      router.push({
        name: "logs",
        query: {
          stream_type: props.row.stream_type,
          stream: props.row.name,
          refresh: "0",
          query: "",
          type: "stream_explorer",
          quick_mode: store.state.zoConfig.quick_mode_enabled ? "true" : "false",
          org_identifier: store.state.selectedOrganization.identifier,
          ...dateTime,
        },
      });
    };

    const onChangeStreamFilter = (value: string) => {
      selectedStreamType.value = value;
      // The type is part of the cache key, so switching back to a type already
      // loaded is a cache hit — no forced refetch.
      getLogStream();
      // logStream.value = filterData(
      //   duplicateStreamList.value,
      //   filterQuery.value.toLowerCase(),
      // );
      // resultTotal.value = logStream.value.length;
    };

    const addStream = () => {
      addStreamDialog.value.show = true;
      track("Button Click", {
        button: "Add Stream",
        pageTitle: "Stream Explorer",
        user_org: store.state.selectedOrganization.identifier,
        user_id: store.state.userInfo.email,
        page: "Streams",
      });
      // router.push({
      //   name: "addStream",
      //   query: {
      //     org_identifier: store.state.selectedOrganization.identifier,
      //   },
      // });
    };

    const streamsEmptyActions = computed(() => {
      const actions: EmptyStateAction[] = [
        {
          id: "setup-ingestion",
          icon: "cloud-upload",
          titleKey: "emptyState.noStreams.action",
          descriptionKey: "emptyState.noStreams.actionDesc",
        },
      ];
      if (isSchemaUDSEnabled.value) {
        actions.push({
          id: "create",
          icon: "add",
          titleKey: "emptyState.noStreams.createAction",
          descriptionKey: "emptyState.noStreams.createActionDesc",
        });
      }
      return actions;
    });

    const onStreamsEmptyStateAction = (id?: string) => {
      if (id === "clear-filters") {
        filterQuery.value = "";
        return;
      }
      if (id === "create") {
        addStream();
        return;
      }
      if (id === "setup-ingestion") {
        router.push({
          name: "ingestion",
          query: { org_identifier: store.state.selectedOrganization.identifier },
        });
      }
    };

    // No reload here: `watch([currentPage, pageSize, sortBy, sortOrder])` above
    // already loads on these writes, so calling it again would put two identical
    // requests behind one page or sort change.
    const onPaginationChange = (params: { page: number; size: number }) => {
      currentPage.value = params.page;
      pageSize.value = params.size;
    };

    const onSortChange = (params: { column: string; order: "asc" | "desc" }) => {
      sortBy.value = params.column;
      sortOrder.value = params.order;
      currentPage.value = 1;
    };

    const filterLogStreamByTab = (tab: string) => {
      streamActiveTab.value = tab;
      onChangeStreamFilter(tab);
    };

    watchPaletteOption(
      router,
      () => router.currentRoute.value.query,
      "type",
      (type) => {
        const linked = linkedType(type);
        if (linked && linked !== selectedStreamType.value) filterLogStreamByTab(linked);
      },
      { immediate: true, routeName: () => router.currentRoute.value.name },
    );

    // The org config, with its license states, can land after this page mounted.
    watch(profilesLocked, (locked) => {
      if (locked && selectedStreamType.value === "profiles") filterLogStreamByTab("logs");
    });

    // ── Keyboard shortcuts ────────────────────────────────────────────────
    useShortcuts([
      {
        id: "streamsAdd",
        handler: () => {
          if (!isInputFocused()) addStream();
        },
      },
      {
        id: "streamsRefresh",
        handler: () => {
          if (!isInputFocused()) refreshStreams();
        },
      },
      {
        id: "streamsFocusSearch",
        handler: () => {
          focusSearchInput("streams-search-stream-input");
        },
      },
    ]);
    return {
      t,
      raw,
      router,
      store,
      profilesLocked,
      profilesLockedReason,
      logStream: logStream,
      columns,
      selectedIds,
      selectedItems,
      orgData,
      getLogStream: getLogStream,
      refreshStreams,
      streamState,
      compressionRatio,
      isPoorCompression,
      streamRowStyle,
      summaryStats,
      summaryLoading,
      listSchema,
      deleteStream,
      deleteBatchStream,
      confirmDeleteAction,
      confirmBatchDeleteAction,
      cancelDelete,
      cancelBatchDelete,
      deleteStreamName,
      confirmDelete,
      confirmBatchDelete,
      batchDeleteCount,
      schemaData,
      pageSize,
      pageSizeOptions,
      currentPage,
      sortBy,
      sortOrder,
      totalCount,
      onPaginationChange,
      onSortChange,
      showIndexSchemaDialog,
      isSchemaUDSEnabled,
      filterQuery,
      getImageURL,
      verifyOrganizationStatus,
      exploreStream,
      selectedStreamType,
      streamTabs,
      onChangeStreamFilter,
      addStreamDialog,
      addStream,
      streamsEmptyActions,
      onStreamsEmptyStateAction,
      loadingState,
      isRefreshing,
      lastUpdatedAt,
      forbidden,
      isDeleting,
      searchKeyword,
      deleteAssociatedAlertsPipelines,
      filterLogStreamByTab,
      streamActiveTab,
    };
  },
});
</script>
