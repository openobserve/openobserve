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
  <div data-test="enrichment-tables-list-page" class="flex h-full min-h-0 flex-col">
    <OPageLayout
      :title="t('function.enrichmentTables')"
      icon="dataset"
      :subtitle="t('function.enrichmentTablesSubtitle')"
      tabs-below
      bleed
    >
      <template #header-tabs>
        <PipelineSectionTabs />
      </template>
      <template #actions>
        <OButton
          data-test="enrichment-tables-add-btn"
          variant="primary"
          size="sm"
          @click="showAddUpdateFn(null)"
        >
          {{ t("emptyState.noEnrichmentTables.action") }}
        </OButton>
      </template>
      <div class="min-h-0 w-full flex-1 overflow-hidden">
        <div class="bg-card-glass-bg h-full">
          <OTable
            ref="oTableRef"
            :frame="false"
            data-test="enrichment-tables-list-table"
            :data="visibleRows"
            :columns="columns"
            row-key="name"
            :loading="loading"
            :forbidden="forbidden"
            pagination="client"
            :page-size="selectedPerPage"
            :page-size-options="perPageOptionsList"
            :current-page="currentPage"
            @update:current-page="onPageChange"
            @update:page-size="selectedPerPage = $event"
            sorting="client"
            :sort-by="sortBy"
            :sort-order="sortOrder"
            @update:sort-by="sortBy = $event"
            @update:sort-order="sortOrder = $event"
            filter-mode="client"
            show-index
            :show-global-filter="false"
            :default-columns="false"
            :enable-column-resize="true"
            :persist-columns="true"
            table-id="pipelines-enrichment-tables"
            selection="multiple"
            :selected-ids="selectedEnrichmentTableIds"
            @update:selected-ids="handleSelectedIdsUpdate"
            width="100%"
            class="h-full w-full"
          >
            <!-- Toolbar: type filter + search -->
            <template #toolbar>
              <div class="flex flex-1 items-center gap-2 max-md:contents">
                <OToggleGroup
                  mobile-dropdown
                  class="shrink-0"
                  :model-value="selectedFilter"
                  @update:model-value="
                    (v) => {
                      selectedFilter = v as string;
                      updateActiveTab();
                    }
                  "
                  data-test="enrichment-tables-list-tabs"
                >
                  <OToggleGroupItem value="all" size="sm" data-test="tab-all">
                    <template #icon-left><OIcon name="format-list-bulleted" size="sm" /></template>
                    {{ t("function.filterAll") }}
                  </OToggleGroupItem>
                  <OToggleGroupItem value="uploaded" size="sm" data-test="tab-uploaded">
                    <template #icon-left><OIcon name="upload" size="sm" /></template>
                    {{ t("function.filterFile") }}
                  </OToggleGroupItem>
                  <OToggleGroupItem value="file_url" size="sm" data-test="tab-file-url">
                    <template #icon-left><OIcon name="link" size="sm" /></template>
                    {{ t("function.filterUrl") }}
                  </OToggleGroupItem>
                </OToggleGroup>
                <OSearchInput
                  data-test="enrichment-tables-search-input"
                  v-model="filterQuery"
                  class="ms-auto w-64 max-md:ms-0 max-md:w-auto max-md:min-w-32 max-md:flex-1"
                  :placeholder="t('function.searchEnrichmentTable')"
                />
              </div>
            </template>
            <template #toolbar-trailing>
              <ORefreshButton
                layout="inline"
                variant="outline"
                :last-run-at="lastUpdatedAt"
                :loading="fetching"
                shortcut-id="enrichmentTablesRefresh"
                data-test="enrichment-tables-list-refresh-btn"
                @click="refreshList"
              />
            </template>
            <template #empty>
              <OEmptyState
                size="hero"
                preset="no-enrichment-tables"
                :filtered="!!filterQuery"
                @action="
                  (id) => (id === 'clear-filters' ? (filterQuery = '') : showAddUpdateFn(null))
                "
              />
            </template>
            <template #cell-type="{ row }">
              <div :data-test="`${row.name}-type-cell`" class="flex items-center gap-2">
                <OTag
                  v-if="!row.urlJobs || row.urlJobs.length === 0"
                  type="enrichmentType"
                  value="file"
                  :data-test="`${row.name}-type-file`"
                />
                <template v-else>
                  <span
                    :data-test="`${row.name}-type-url-trigger`"
                    role="button"
                    tabindex="0"
                    class="rounded-default focus-visible:ring-focus-ring-accent inline-flex cursor-pointer items-center gap-1 focus-visible:ring-2 focus-visible:outline-none"
                    @click="showUrlJobsDialog(row)"
                    @keydown.enter.prevent="showUrlJobsDialog(row)"
                    @keydown.space.prevent="showUrlJobsDialog(row)"
                  >
                    <OTag type="enrichmentType" value="url" />
                    <span v-if="row.urlJobs.length > 1" class="text-text-body">
                      ({{ row.urlJobs.length }})</span
                    >
                  </span>
                  <span v-if="row.aggregateStatus === 'completed'">
                    <OIcon name="check-circle" size="sm" class="text-status-positive">
                      <OTooltip>
                        <template #content>
                          <div style="max-width: 18.75rem">
                            <strong>{{ t("function.statusAllCompleted") }}</strong
                            ><br />
                            {{ t("function.urlJobsCompleted", { count: row.urlJobs.length })
                            }}<br />
                            <br />
                            <em style="font-size: 0.85em">{{
                              t("function.clickUrlToSeeDetails")
                            }}</em>
                          </div>
                        </template>
                      </OTooltip>
                    </OIcon>
                  </span>
                  <span v-else-if="row.aggregateStatus === 'processing'">
                    <OIcon name="sync" size="sm" class="o2-motion-keep animate-spin">
                      <OTooltip>
                        <template #content>
                          <div style="max-width: 18.75rem">
                            <strong>{{ t("function.statusProcessing") }}</strong
                            ><br />
                            {{ t("function.jobsCurrentlyProcessing") }}<br />
                            <br />
                            <em style="font-size: 0.85em"
                              >{{ t("function.progressNotRealTimeNote") }}<br />{{
                                t("function.clickUrlForDetails")
                              }}</em
                            >
                          </div>
                        </template>
                      </OTooltip>
                    </OIcon>
                  </span>
                  <span v-else-if="row.aggregateStatus === 'failed'">
                    <OIcon
                      name="warning"
                      size="sm"
                      class="cursor-pointer"
                      @click="showUrlJobsDialog(row)"
                    >
                      <OTooltip>
                        <template #content>
                          <div style="max-width: 21.875rem">
                            <strong>{{ t("function.statusFailed") }}</strong
                            ><br />
                            {{ t("function.jobsFailedNote") }}<br />
                            <br />
                            {{ t("function.clickToRetryFailedJobs") }}
                          </div>
                        </template>
                      </OTooltip>
                    </OIcon>
                  </span>
                  <span v-else-if="row.aggregateStatus === 'pending'">
                    <OIcon name="schedule" size="sm">
                      <OTooltip>
                        <template #content>
                          <div style="max-width: 18.75rem">
                            <strong>{{ t("function.statusPending") }}</strong
                            ><br />
                            {{ t("function.jobsWaitingToBeProcessed") }}<br />
                            <br />
                            <em style="font-size: 0.85em">{{
                              t("function.clickUrlForDetails")
                            }}</em>
                          </div>
                        </template>
                      </OTooltip>
                    </OIcon>
                  </span>
                </template>
              </div>
            </template>
            <template #cell-actions="{ row }">
              <div class="flex items-center justify-center">
                <OButton
                  v-if="
                    !row.urlJobs || row.urlJobs.length === 0 || row.aggregateStatus === 'completed'
                  "
                  :data-test="`${row.name}-explore-btn`"
                  :title="t('logStream.explore')"
                  variant="ghost"
                  size="icon-xs-sq"
                  class="max-md:hidden"
                  @click="exploreEnrichmentTable(row)"
                  icon-left="search"
                  data-row-action="view"
                />

                <!-- Schema Settings button - show for uploaded tables or completed URL jobs -->
                <OButton
                  v-if="
                    !row.urlJobs || row.urlJobs.length === 0 || row.aggregateStatus === 'completed'
                  "
                  :data-test="`${row.name}-schema-btn`"
                  :title="t('logStream.schemaHeader')"
                  variant="ghost"
                  size="icon-xs-sq"
                  class="max-md:hidden"
                  @click="listSchema(row)"
                  icon-left="format-list-bulleted"
                  data-row-action="view"
                />

                <!-- Edit button - show for uploaded tables, completed URL jobs, or failed URL jobs (to add more URLs) -->
                <OButton
                  v-if="
                    !row.urlJobs ||
                    row.urlJobs.length === 0 ||
                    row.aggregateStatus === 'completed' ||
                    row.aggregateStatus === 'failed'
                  "
                  :data-test="`${row.name}-edit-btn`"
                  :title="t('function.enrichmentTables')"
                  variant="ghost"
                  size="icon-xs-sq"
                  class="max-md:hidden"
                  @click="showAddUpdateFn(row)"
                  icon-left="edit"
                  data-row-action="edit"
                />

                <!-- Delete button - always visible -->
                <OButton
                  :data-test="`${row.name}-delete-btn`"
                  :title="t('function.delete')"
                  variant="ghost-destructive"
                  size="icon-xs-sq"
                  class="max-md:hidden"
                  @click="showDeleteDialogFn(row)"
                  icon-left="delete"
                  data-row-action="delete"
                />
                <ODropdown side="bottom" align="end">
                  <template #trigger>
                    <OButton
                      :aria-label="t('common.moreActions')"
                      icon-left="more-vert"
                      variant="ghost"
                      size="icon-xs-sq"
                      class="md:hidden"
                      data-test="enrichment-table-row-more-actions"
                      @click.stop
                    />
                  </template>
                  <ODropdownItem
                    v-if="
                      !row.urlJobs ||
                      row.urlJobs.length === 0 ||
                      row.aggregateStatus === 'completed'
                    "
                    icon-left="search"
                    class="md:hidden"
                    :data-test="`${row.name}-explore-btn-menu`"
                    @select="exploreEnrichmentTable(row)"
                  >
                    <span>{{ t("logStream.explore") }}</span>
                  </ODropdownItem>
                  <ODropdownItem
                    v-if="
                      !row.urlJobs ||
                      row.urlJobs.length === 0 ||
                      row.aggregateStatus === 'completed'
                    "
                    icon-left="format-list-bulleted"
                    class="md:hidden"
                    :data-test="`${row.name}-schema-btn-menu`"
                    @select="listSchema(row)"
                  >
                    <span>{{ t("logStream.schemaHeader") }}</span>
                  </ODropdownItem>
                  <ODropdownItem
                    v-if="
                      !row.urlJobs ||
                      row.urlJobs.length === 0 ||
                      row.aggregateStatus === 'completed' ||
                      row.aggregateStatus === 'failed'
                    "
                    icon-left="edit"
                    class="md:hidden"
                    :data-test="`${row.name}-edit-btn-menu`"
                    @select="showAddUpdateFn(row)"
                  >
                    <span>{{ t("function.enrichmentTables") }}</span>
                  </ODropdownItem>
                  <ODropdownItem
                    icon-left="delete"
                    variant="destructive"
                    class="md:hidden"
                    :data-test="`${row.name}-delete-btn-menu`"
                    @select="showDeleteDialogFn(row)"
                  >
                    <span>{{ t("function.delete") }}</span>
                  </ODropdownItem>
                </ODropdown>
              </div>
            </template>

            <template #cell-doc_num="{ row }">
              <ONumberCell :value="row.doc_num" format="number" />
            </template>

            <template #cell-function="{ row }">
              <div>
                <OTooltip>
                  <template #content>
                    <pre>{{ row.function }}</pre>
                  </template>
                </OTooltip>
                <pre style="white-space: break-spaces">{{ row.function }}</pre>
              </div>
            </template>

            <template #selection-actions>
              <OButton
                data-test="enrichment-tables-bulk-delete-btn"
                variant="outline-destructive"
                size="sm"
                icon-left="delete"
                :loading="bulkDeleteLoading"
                @click="openBulkDeleteDialog"
              >
                {{ t("common.delete") }}
              </OButton>
            </template>
          </OTable>
        </div>
      </div>
    </OPageLayout>
    <!-- Keyed per open: the form reads its defaults from modelValue only at setup. -->
    <AddEnrichmentTable
      :key="formKey"
      :open="showAddJSTransformDialog"
      v-model="formData"
      :isUpdating="isUpdated"
      @update:list="refreshList"
      @cancel:hideform="hideForm"
    />
    <ConfirmDialog
      :title="t('function.deleteEnrichmentTableTitle')"
      message-keypath="function.deleteEnrichmentTableConfirm"
      :message-name="selectedDelete?.name"
      ok-variant="destructive"
      @update:ok="deleteLookupTable"
      @update:cancel="confirmDelete = false"
      v-model="confirmDelete"
    />
    <ConfirmDialog
      :title="t('function.bulkDeleteEnrichmentTablesTitle')"
      :message="
        t('functions.confirmDeleteEnrichmentTables', { count: selectedEnrichmentTables.length })
      "
      ok-variant="destructive"
      @update:ok="bulkDeleteEnrichmentTables"
      @update:cancel="confirmBulkDelete = false"
      v-model="confirmBulkDelete"
    />
    <EnrichmentSchema
      v-model:open="showEnrichmentSchema"
      :selectedEnrichmentTable="selectedEnrichmentTable"
    />

    <!-- URL Jobs Dialog -->
    <ODrawer
      data-test="enrichment-table-list-url-jobs-drawer"
      bleed
      v-model:open="showUrlJobsDialogState"
      size="lg"
    >
      <div class="p-4">
        <div class="mb-4 flex items-center justify-between">
          <div class="text-xl font-semibold">
            {{ t("function.urlJobsFor") }} {{ selectedTableForUrlJobs?.name }}
          </div>
        </div>
        <div v-if="selectedTableForUrlJobs?.urlJobs && selectedTableForUrlJobs.urlJobs.length > 0">
          <ul class="divide-border flex flex-col divide-y">
            <li
              v-for="(job, index) in selectedTableForUrlJobs.urlJobs"
              :key="job.id"
              :data-test="`enrichment-url-jobs-item-${index}`"
              class="flex items-center gap-2 p-4"
            >
              <div class="flex min-w-0 flex-1 flex-col">
                <span class="text-sm font-bold"
                  >{{ t("function.jobLabelPrefix") }} {{ (index as number) + 1 }}</span
                >
                <span class="text-muted-foreground block text-xs">{{ job.url }}</span>
                <span class="text-muted-foreground mt-2 block text-xs">
                  <OTag
                    :data-test="`enrichment-url-jobs-item-${index}-status-badge`"
                    :data-test-value="job.status"
                    type="enrichmentJobStatus"
                    :value="job.status"
                  />
                </span>
                <span
                  v-if="job.status === 'completed'"
                  class="text-muted-foreground mt-2 block text-xs"
                >
                  {{ t("function.recordsLabel") }} {{ job.total_records_processed?.toLocaleString()
                  }}<br />
                  {{ t("function.sizeLabel") }}
                  {{
                    job.total_bytes_fetched
                      ? formatSizeFromMB((job.total_bytes_fetched / 1024 / 1024).toFixed(2))
                      : raw("0 MB")
                  }}
                </span>
                <span
                  v-if="job.status === 'completed' && job.error_message"
                  :data-test="`enrichment-url-jobs-item-${index}-note`"
                  class="text-muted-foreground mt-2 block text-xs"
                >
                  {{ job.error_message }}
                </span>
                <span
                  v-if="job.status === 'failed'"
                  :data-test="`enrichment-url-jobs-item-${index}-error`"
                  class="text-status-error-text mt-2 block text-xs"
                >
                  {{ t("function.errorLabel") }} {{ job.error_message }}
                </span>
              </div>
            </li>
          </ul>
        </div>
        <div v-else class="text-text-muted p-3 text-center">
          {{ t("function.noUrlJobsFound") }}
        </div>
      </div>
    </ODrawer>
  </div>
</template>

<script lang="ts">
import { streamKeys } from "@/services/stream.querykeys";
import { queryClient } from "@/composables/query/queryClient";
import { enrichmentTableStatusesQuery } from "@/services/jstransform.queries";
import { computed, defineComponent, onBeforeMount, onMounted, ref, watch } from "vue";
import { watchPaletteOption } from "@/utils/paletteIntent";
import { useStore } from "vuex";
import { useRouter } from "vue-router";
import { useListViewState } from "@/composables/useListViewState";
import { raw, useI18nTyped } from "@/types/i18n";

import AddEnrichmentTable from "./AddEnrichmentTable.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import ConfirmDialog from "../ConfirmDialog.vue";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import analytics from "../../services/product_analytics";
import { formatSizeFromMB, getImageURL, verifyOrganizationStatus } from "../../utils/zincutils";
import streamService from "@/services/stream";
import useStreams from "@/composables/useStreams";
import EnrichmentSchema from "./EnrichmentSchema.vue";
import { useReo } from "@/services/reodotdev_analytics";
import { useToast } from "@/lib/feedback/Toast/useToast";
import OButton from "@/lib/core/Button/OButton.vue";
import ORefreshButton from "@/lib/core/RefreshButton/ORefreshButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import ODrawer from "@/lib/overlay/Drawer/ODrawer.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import PipelineSectionTabs from "@/components/pipeline/PipelineSectionTabs.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import { useShortcuts } from "@/lib/vue-shortcut-manager";
import { isInputFocused } from "@/utils/keyboardShortcuts";
import OTag from "@/lib/core/Badge/OTag.vue";
import ONumberCell from "@/lib/core/Table/cells/ONumberCell.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import { COL } from "@/lib/core/Table/OTable.types";

export default defineComponent({
  name: "EnrichmentTableList",
  components: {
    OPageLayout,
    PipelineSectionTabs,
    AddEnrichmentTable,
    OEmptyState,
    ConfirmDialog,
    EnrichmentSchema,
    OToggleGroup,
    OToggleGroupItem,
    OButton,
    ORefreshButton,
    ODrawer,
    ODropdown,
    ODropdownItem,
    OSearchInput,
    OTooltip,
    OIcon,
    OTag,
    ONumberCell,
    OTable,
  },
  emits: ["updated:fields", "update:changeRecordPerPage", "update:maxRecordToReturn"],
  setup() {
    const store = useStore();
    const { t } = useI18nTyped();
    const router = useRouter();
    const jsTransforms: any = ref([]);
    const formData: any = ref({});
    const showAddJSTransformDialog: any = ref(false);
    const formKey = ref(0);
    const selectedDelete: any = ref(null);
    const isUpdated: any = ref(false);
    const confirmDelete = ref<boolean>(false);
    const confirmBulkDelete = ref<boolean>(false);
    const bulkDeleteLoading = ref<boolean>(false);
    const selectedEnrichmentTables = ref<any[]>([]);
    const showEnrichmentSchema = ref<boolean>(false);
    const showUrlJobsDialogState = ref<boolean>(false);
    const selectedTableForUrlJobs = ref<any>(null);
    const viewState = useListViewState("enrichmentTables", {
      filterQuery: "",
      filter: "all",
      pageSize: 20,
      currentPage: 1,
      sortBy: "",
      sortOrder: "asc" as "asc" | "desc",
    });
    const filterQuery = ref(viewState.filterQuery);
    const loading = ref(false);
    // Request in flight with rows still on screen — the refresh button's
    // spinner. `loading` is the skeleton, for a cold read only.
    const fetching = ref(false);
    const lastUpdatedAt = ref<number | null>(null);
    const forbidden = ref(false);
    const currentPage = ref(viewState.currentPage);
    const onPageChange = (page: number) => {
      currentPage.value = page;
    };
    const oTableRef: any = ref(null);
    // setTimeout(0) is a macrotask, so it runs after TanStack's own deferred auto-reset-on-data-change (its own microtask queue), letting the restored page win.
    const restorePageIndex = () => {
      setTimeout(() => {
        oTableRef.value?.restorePage?.(currentPage.value);
      }, 0);
    };
    const { track } = useReo();
    const { toast } = useToast();
    const columns: OTableColumnDef[] = [
      {
        id: "name",
        header: t("common.name"),
        accessorKey: "name",
        sortable: true,
        resizable: true,
        hideable: true,
        size: COL.name,
        minSize: 160,
        meta: { align: "left", flex: true },
      },
      {
        id: "type",
        header: t("common.type"),
        accessorFn: (row: any) => (row.urlJobs && row.urlJobs.length > 0 ? "Url" : "File"),
        sortable: true,
        resizable: true,
        hideable: true,
        meta: { align: "left" },
        size: COL.type,
      },
      {
        id: "doc_num",
        header: t("logStream.docNum"),
        accessorKey: "doc_num",
        sortable: true,
        resizable: true,
        hideable: true,
        meta: { align: "right" },
        size: COL.count,
      },
      {
        id: "storage_size",
        header: t("logStream.storageSize"),
        accessorKey: "original_storage_size",
        sortable: true,
        resizable: true,
        hideable: true,
        meta: { align: "right", format: (_v: any, row: any) => formatSizeFromMB(row.storage_size) },
        size: COL.sizeBytes,
      },
      {
        id: "compressed_size",
        header: t("logStream.compressedSize"),
        accessorKey: "original_compressed_size",
        sortable: true,
        resizable: true,
        hideable: true,
        meta: {
          align: "right",
          format: (_v: any, row: any) => formatSizeFromMB(row.compressed_size),
        },
        size: COL.sizeBytes,
      },
      {
        id: "actions",
        header: t("function.actions"),
        accessorKey: "actions",
        sortable: false,
        meta: { align: "center", actionCount: 4 },
        isAction: true,
      },
    ];

    const selectedEnrichmentTableIds = computed(() =>
      selectedEnrichmentTables.value.map((t: any) => t.name),
    );

    const handleSelectedIdsUpdate = (ids: string[]) => {
      selectedEnrichmentTables.value = ids
        .map((id) => visibleRows.value.find((r: any) => r.name === id))
        .filter(Boolean);
    };

    const perPageOptionsList = [20, 50, 100, 250, 500];
    const { getStreams, getStreamsFetchedAt, resetStreamType, getStream } = useStreams(t);

    onBeforeMount(() => {
      getLookupTables();
    });
    //here we need to check if the action is there or not
    //because if action is there user before refresh the page user was there in add / update page
    //so to maitain consistency we are checking the action and if action is there we are showing the add / update page
    //else we are showing the list of enrichment tables
    onMounted(() => {
      //it is for showing empty add page when user refresh the page
      if (router.currentRoute.value.query.action === "add") {
        showAddUpdateFn(null);
      }
      //it is for showing the update page when user refresh the page
      //we are passing the name of the enrichment table to the update page
      else if (
        router.currentRoute.value.query.action === "update" &&
        router.currentRoute.value.query.name
      ) {
        showAddUpdateFn({
          name: router.currentRoute.value.query.name,
        });
      }
      //fallback: if action=update came in without a name, treat it as an add
      else if (router.currentRoute.value.query.action === "update") {
        showAddUpdateFn(null);
      }
    });

    const getLookupTables = async (force: boolean = false) => {
      // The streams half is already a cached query, so on a revisit or a
      // refresh there are rows to keep — only a cold read spins and toasts.
      const warm =
        jsTransforms.value.length > 0 ||
        queryClient.getQueryData(
          streamKeys.nameList(store.state.selectedOrganization.identifier, "enrichment_tables"),
        ) !== undefined;
      loading.value = !warm;
      fetching.value = true;
      forbidden.value = false;
      const dismiss = warm
        ? () => {}
        : toast({
            variant: "loading",
            message: t("toastMessages.functions.pleaseWaitWhileLoadingEnrichmentTables"),
            timeout: 0,
          });

      try {
        const opts = enrichmentTableStatusesQuery(store.state.selectedOrganization.identifier);
        // Fetch both streams and URL job statuses in parallel
        const [streamsRes, statusRes] = await Promise.all([
          getStreams("enrichment_tables", false, false, force),
          (force
            ? queryClient
                .invalidateQueries({
                  queryKey: opts.queryKey,
                  exact: true,
                  refetchType: "none",
                })
                .then(() => queryClient.fetchQuery(opts))
            : queryClient.fetchQuery(opts)
          ).catch((err: any) => {
            // If status API fails, continue with empty status map
            console.warn("Error fetching URL statuses:", err);
            return {};
          }),
        ]);
        // Read from the rows' own list query: the statuses read above swallows its failures.
        lastUpdatedAt.value = (await getStreamsFetchedAt("enrichment_tables")) ?? Date.now();

        const res: any = streamsRes;
        const urlJobMap: Record<string, any> = statusRes || {};

        // Create a map of stream names from the streams list
        const streamMap = new Map();
        res.list.forEach((stream: any) => {
          streamMap.set(stream.name, stream);
        });

        // Combine streams with URL jobs (now arrays)
        const allTables = new Map();
        let counter = 1;

        // Helper function to compute aggregate status from URL jobs array
        const computeAggregateStatus = (urlJobs: any[]) => {
          if (!urlJobs || urlJobs.length === 0) return null;

          // If any job is failed, aggregate status is failed
          if (urlJobs.some((job: any) => job.status === "failed")) return "failed";

          // If any job is processing, aggregate status is processing
          if (urlJobs.some((job: any) => job.status === "processing")) return "processing";

          // If any job is pending, aggregate status is pending
          if (urlJobs.some((job: any) => job.status === "pending")) return "pending";

          // If all jobs are completed, aggregate status is completed
          if (urlJobs.every((job: any) => job.status === "completed")) return "completed";

          return "pending";
        };

        // Add all streams
        res.list.forEach((data: any) => {
          let doc_num = "";
          let storage_size = "";
          let compressed_size = "";
          let original_storage_size = "";
          let original_compressed_size = "";

          if (data.stats) {
            doc_num = data.stats.doc_num;
            storage_size = data.stats.storage_size + " MB";
            compressed_size = data.stats.compressed_size + " MB";
            original_storage_size = data.stats.storage_size;
            original_compressed_size = data.stats.compressed_size;
          }

          const urlJobs = urlJobMap[data.name] || [];

          allTables.set(data.name, {
            id: data.name + counter++,
            name: data.name,
            doc_num: doc_num,
            storage_size: storage_size,
            compressed_size: compressed_size,
            original_storage_size: original_storage_size,
            original_compressed_size: original_compressed_size,
            actions: "action buttons",
            stream_type: data.stream_type,
            urlJobs: urlJobs,
            aggregateStatus: computeAggregateStatus(urlJobs),
          });
        });

        // Add URL jobs that don't have schemas yet (pending/processing)
        Object.entries(urlJobMap).forEach(([tableName, urlJobs]: [string, any]) => {
          if (!allTables.has(tableName)) {
            // This is a URL job without a schema yet
            allTables.set(tableName, {
              id: tableName + counter++,
              name: tableName,
              doc_num: "",
              storage_size: "",
              compressed_size: "",
              original_storage_size: "",
              original_compressed_size: "",
              actions: "action buttons",
              stream_type: "enrichment_tables",
              urlJobs: urlJobs,
              aggregateStatus: computeAggregateStatus(urlJobs),
            });
          }
        });

        jsTransforms.value = Array.from(allTables.values());
        dismiss();
      } catch (err: any) {
        console.info("Error while fetching enrichment tables", err);
        dismiss();
        forbidden.value = err?.response?.status === 403;
        if (!forbidden.value) {
          toast({
            variant: "error",
            message: err.response?.data?.message || t("functions.fetchFunctionsError"),
          });
        }
      } finally {
        loading.value = false;
        fetching.value = false;
        restorePageIndex();
      }
    };

    const selectedPerPage = ref<number>(viewState.pageSize);
    const selectedEnrichmentTable = ref<any>(null);
    const selectedFilter = ref<string>(viewState.filter);
    const sortBy = ref(viewState.sortBy);
    const sortOrder = ref<"asc" | "desc">(viewState.sortOrder);
    watch([filterQuery, selectedFilter], () => (currentPage.value = 1));
    watch([filterQuery, selectedFilter, selectedPerPage, currentPage, sortBy, sortOrder], () => {
      Object.assign(viewState, {
        filterQuery: filterQuery.value,
        filter: selectedFilter.value,
        pageSize: selectedPerPage.value,
        currentPage: currentPage.value,
        sortBy: sortBy.value,
        sortOrder: sortOrder.value,
      });
    });

    const changePagination = (val: { label: string; value: any }) => {
      selectedPerPage.value = val.value;
    };

    const updateActiveTab = () => {
      // Filter tabs are handled in the computed visibleRows
      // This function is just for consistency with PipelinesList structure
    };

    const addLookupTable = () => {
      formKey.value += 1;
      showAddJSTransformDialog.value = true;
    };

    const showAddUpdateFn = (row: any) => {
      formData.value = row;
      let action;
      if (!row) {
        isUpdated.value = false;
        action = "Add Enrichment Table";
        router.push({
          name: "enrichmentTables",
          query: {
            action: "add",
            org_identifier: store.state.selectedOrganization.identifier,
          },
        });
        track("Button Click", {
          button: "Add Enrichment Table",
          page: "Functions",
        });
      } else {
        isUpdated.value = true;
        action = "Update Enrichment Table";
        router.push({
          name: "enrichmentTables",
          query: {
            action: "update",
            name: row.name,
            org_identifier: store.state.selectedOrganization.identifier,
          },
        });
        track("Button Click", {
          button: "Update Enrichment Table",
          page: "Functions",
        });
      }
      addLookupTable();

      analytics.track("Button Click", {
        button: action,
        user_org: store.state.selectedOrganization.identifier,
        page: "Functions",
      });
    };

    // A pick made while this list is open; arriving with one is read on mount above.
    watchPaletteOption(
      router,
      () => router.currentRoute.value.query,
      "action",
      (action) => {
        if (action === "add" && !showAddJSTransformDialog.value) showAddUpdateFn(null);
      },
      { routeName: () => router.currentRoute.value.name },
    );

    const refreshList = () => {
      // A surviving `action` re-opens the form on the next mount, hiding the list.
      if (router.currentRoute.value.query.action) {
        router.replace({
          name: "enrichmentTables",
          query: {
            org_identifier: store.state.selectedOrganization.identifier,
          },
        });
      }
      showAddJSTransformDialog.value = false;
      // Not resetStreamType: it drops the cached list, leaving only the skeleton.
      getLookupTables(true);
    };

    const hideForm = () => {
      showAddJSTransformDialog.value = false;
      router.replace({
        name: "enrichmentTables",
        query: {
          org_identifier: store.state.selectedOrganization.identifier,
        },
      });
    };

    const deleteLookupTable = () => {
      streamService
        .delete(
          store.state.selectedOrganization.identifier,
          selectedDelete.value.name,
          "enrichment_tables",
        )
        .then((res: any) => {
          if (res.data.code == 200) {
            analytics.track("stream_deleted", { stream_type: "enrichment_tables", count: 1 });
            toast({
              message: t("toastMessages.functions.deletedSuccessfully", {
                name: selectedDelete.value.name,
              }),
              variant: "success",
            });
            resetStreamType("enrichment_tables");
            getLookupTables(true);
          }
        })
        .catch((err: any) => {
          if (err.response.status != 403) {
            toast({
              message:
                err.response?.data?.message ||
                t("toastMessages.functions.errorWhileDeletingStream"),
              variant: "error",
            });
          }
        });

      analytics.track("Button Click", {
        button: "Delete Enrichment Table",
        user_org: store.state.selectedOrganization.identifier,
        function_name: selectedDelete.value.name,
        is_ingest_func: selectedDelete.value.ingest,
        page: "Functions",
      });
    };

    const openBulkDeleteDialog = () => {
      confirmBulkDelete.value = true;
    };

    const bulkDeleteEnrichmentTables = () => {
      bulkDeleteLoading.value = true;
      const selectedItems = selectedEnrichmentTables.value;
      const promises: Promise<any>[] = [];

      selectedItems.forEach((table: any) => {
        promises.push(
          streamService.delete(
            store.state.selectedOrganization.identifier,
            table.name,
            "enrichment_tables",
          ),
        );
      });

      Promise.allSettled(promises)
        .then((results) => {
          let successfulDeletions = 0;
          let failedDeletions = 0;

          results.forEach((result) => {
            if (result.status === "fulfilled") {
              // Check if the response indicates success
              if (result.value?.data?.code === 200) {
                successfulDeletions++;
              } else {
                failedDeletions++;
              }
            } else {
              // Handle rejected promises (errors)
              const error = result.reason;
              // Don't count 403 errors as failures (silent)
              if (error?.response?.status !== 403 && error?.status !== 403) {
                failedDeletions++;
              }
            }
          });

          if (successfulDeletions > 0) {
            analytics.track("stream_deleted", {
              stream_type: "enrichment_tables",
              count: successfulDeletions,
            });
          }
          if (successfulDeletions > 0 && failedDeletions === 0) {
            toast({
              message: t("toastMessages.functions.successfullyDeletedEnrichmentTables", {
                count: successfulDeletions,
              }),
              variant: "success",
            });
          } else if (successfulDeletions > 0 && failedDeletions > 0) {
            toast({
              message: t("toastMessages.functions.enrichmentTablesDeletedWithFailures", {
                count: successfulDeletions,
                failed: failedDeletions,
              }),
              variant: "warning",
            });
          } else if (failedDeletions > 0) {
            toast({
              message: t("toastMessages.functions.failedToDeleteEnrichmentTables", {
                count: failedDeletions,
              }),
              variant: "error",
            });
          }

          resetStreamType("enrichment_tables");
          getLookupTables(true);
          selectedEnrichmentTables.value = [];
          confirmBulkDelete.value = false;
        })
        .finally(() => {
          bulkDeleteLoading.value = false;
        });
    };

    const showDeleteDialogFn = (row: any) => {
      selectedDelete.value = row;
      confirmDelete.value = true;
    };

    /**
     * Get time range for stream explorer, for enrichment tables it will get the time range from the stream data min and max time
     * @param stream: Stream object
     */
    const getTimeRange = async (stream: any) => {
      const dateTime: { period?: string; from?: number; to?: number } = {};

      const dismiss = toast({
        variant: "loading",
        message: t("toastMessages.functions.redirectingToExplorer"),
        timeout: 0,
      });

      try {
        await getStream(stream.name, stream.stream_type, true)
          .then((streamResponse) => {
            if (streamResponse.stats.doc_time_min && streamResponse.stats.doc_time_max) {
              //reducing the doc_time_min by 1000000 (1sec) to get the exact time range
              dateTime["from"] = streamResponse.stats.doc_time_min - 1000000;
              //adding 60000000(1min)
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
          .catch((err) => {
            console.error("Error while getting enrichment table: ", err);
            dateTime["period"] = "15m";
          })
          .finally(() => {
            dismiss();
          });
      } catch (err) {
        console.error("Error while getting enrichment table: ", err);
        dateTime["period"] = "15m";
        dismiss();
      }

      return dateTime;
    };

    const exploreEnrichmentTable = async (row: any) => {
      store.dispatch("logs/setIsInitialized", false);
      const timestamps = await getTimeRange(row);
      router.push({
        name: "logs",
        query: {
          stream_type: row.stream_type,
          stream: row.name,
          refresh: "0",
          query: "",
          type: "stream_explorer",
          // An enrichment table's only interesting field is _timestamp, so quick mode would select just that.
          quick_mode: "false",
          org_identifier: store.state.selectedOrganization.identifier,
          ...timestamps,
        },
      });
    };
    const listSchema = async (row: any) => {
      selectedEnrichmentTable.value = row.name;
      showEnrichmentSchema.value = true;
    };

    const showUrlJobsDialog = (row: any) => {
      selectedTableForUrlJobs.value = row;
      showUrlJobsDialogState.value = true;
    };

    const filterData = (rows: any, terms: any) => {
      var filtered = [];
      terms = terms.toLowerCase();
      for (var i = 0; i < rows.length; i++) {
        if (rows[i]["name"].toLowerCase().includes(terms)) {
          filtered.push(rows[i]);
        }
      }
      return filtered;
    };

    const visibleRows = computed(() => {
      let rows = jsTransforms.value || [];

      // Apply type filter
      if (selectedFilter.value === "uploaded") {
        rows = rows.filter((row: any) => !row.urlJobs || row.urlJobs.length === 0);
      } else if (selectedFilter.value === "file_url") {
        rows = rows.filter((row: any) => row.urlJobs && row.urlJobs.length > 0);
      }

      // Apply search filter
      if (!filterQuery.value) return rows;
      return filterData(rows, filterQuery.value);
    });

    useShortcuts([
      {
        id: "enrichmentTablesRefresh",
        handler: () => {
          if (!isInputFocused()) refreshList();
        },
      },
    ]);

    return {
      t,
      raw,
      oTableRef,
      currentPage,
      onPageChange,
      restorePageIndex,
      store,
      router,
      jsTransforms,
      columns,
      formData,
      hideForm,
      confirmDelete,
      selectedDelete,
      getLookupTables,
      loading,
      fetching,
      lastUpdatedAt,
      forbidden,
      refreshList,
      perPageOptionsList,
      selectedPerPage,
      deleteLookupTable,
      isUpdated,
      showAddUpdateFn,
      showDeleteDialogFn,
      changePagination,
      showAddJSTransformDialog,
      formKey,
      delete: "delete",
      filterQuery,
      filterData,
      getImageURL,
      verifyOrganizationStatus,
      exploreEnrichmentTable,
      showEnrichmentSchema,
      listSchema,
      selectedEnrichmentTable,
      getTimeRange,
      visibleRows,
      confirmBulkDelete,
      selectedEnrichmentTables,
      selectedEnrichmentTableIds,
      handleSelectedIdsUpdate,
      openBulkDeleteDialog,
      bulkDeleteEnrichmentTables,
      bulkDeleteLoading,
      selectedFilter,
      sortBy,
      sortOrder,
      showUrlJobsDialog,
      showUrlJobsDialogState,
      selectedTableForUrlJobs,
      formatSizeFromMB,
      updateActiveTab,
    };
  },
  computed: {
    selectedOrg() {
      return this.store.state.selectedOrganization.identifier;
    },
  },
  watch: {
    selectedOrg(newVal: any, oldVal: any) {
      this.verifyOrganizationStatus(this.store.state.organizations, this.router);
      if (
        (newVal != oldVal || this.jsTransforms.value == undefined) &&
        this.router.currentRoute.value.name == "pipeline"
      ) {
        this.jsTransforms = [];
        this.getLookupTables(true);
      }
    },
  },
});
</script>
