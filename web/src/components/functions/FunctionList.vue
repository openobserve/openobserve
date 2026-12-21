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
  <div data-test="function-list-page" class="flex h-full min-h-0 flex-col">
    <OPageLayout
      v-if="!showAddJSTransformDialog"
      :title="t('function.header')"
      icon="function"
      :subtitle="t('function.subtitle')"
      tabs-below
      bleed
    >
      <template #header-tabs>
        <PipelineSectionTabs />
      </template>
      <template #actions>
        <AccessGatedButton
          variant="outline"
          size="sm"
          icon-left="file-import"
          resource="functions"
          :forbidden="forbidden"
          data-test="function-list-import-function-btn"
          @click="goToImportFunction"
        >
          {{ t("dashboard.import") }}
        </AccessGatedButton>
        <AccessGatedButton
          variant="primary"
          size="sm"
          resource="functions"
          :forbidden="forbidden"
          data-test="function-list-add-function-btn"
          :aria-label="
            functionDrafts.hasNew
              ? t('common.editorDraft.newDot', { label: t('function.add') })
              : undefined
          "
          @click="showAddUpdateFn({})"
        >
          {{ t(`function.add`) }}
          <EditorDraftDot
            v-if="functionDrafts.hasNew"
            :saved-at="functionDrafts.savedAt(null)"
            corner
            data-test="function-list-add-function-draft-dot"
          />
        </AccessGatedButton>
      </template>
      <div class="min-h-0 w-full flex-1 overflow-hidden">
        <div class="h-full">
          <OTable
            ref="oTableRef"
            :frame="false"
            :data="visibleRows"
            :columns="columns"
            row-key="name"
            :loading="loading"
            :forbidden="forbidden"
            forbidden-resource="functions"
            pagination="client"
            :current-page="currentPage"
            @update:current-page="onPageChange"
            :page-size="pageSize"
            :page-size-options="pageSizeOptions"
            @update:page-size="pageSize = $event"
            :sort-by="sortBy"
            :sort-order="sortOrder"
            @update:sort-by="sortBy = $event"
            @update:sort-order="sortOrder = $event"
            selection="multiple"
            v-model:selected-ids="selectedFunctionIds"
            show-index
            :show-global-filter="false"
            :default-columns="false"
            width="100%"
            class="h-full w-full"
          >
            <template #toolbar>
              <div class="flex flex-1 items-center gap-2 max-md:contents">
                <OSearchInput
                  data-test="functions-list-search-input"
                  v-model="filterQuery"
                  class="flex-1"
                  :placeholder="t('function.search')"
                />
              </div>
            </template>
            <template #toolbar-trailing>
              <ORefreshButton
                layout="inline"
                variant="outline"
                :last-run-at="lastUpdatedAt"
                :loading="fetching"
                shortcut-id="functionsRefresh"
                data-test="functions-list-refresh-btn"
                @click="refreshJSTransforms"
              />
            </template>
            <template #empty>
              <OEmptyState
                size="hero"
                preset="no-functions"
                :filtered="!!filterQuery"
                @action="
                  (id) => (id === 'clear-filters' ? (filterQuery = '') : showAddUpdateFn({}))
                "
              />
            </template>

            <template #cell-name="{ row, value }">
              <span class="inline-flex items-center gap-2">
                <span
                  class="text-text-body"
                  :data-test="`function-list-name-cell-${row?.name ?? value}`"
                  >{{ value }}</span
                >
                <EditorDraftDot
                  v-if="functionDrafts.ids.has(row?.name)"
                  :saved-at="functionDrafts.savedAt(row?.name)"
                  :data-test="`function-list-${row?.name}-draft-dot`"
                />
              </span>
            </template>

            <!-- Language of the transform. Its own column (sortable + hideable)
                   rather than a glyph on the name, so JS vs VRL reads at a glance. -->
            <template #cell-transType="{ row }">
              <OBadge
                size="xs"
                :variant="row?.transType === '1' ? 'amber-soft' : 'blue-soft'"
                :data-test="`function-list-type-badge-${row?.transType === '1' ? 'js' : 'vrl'}`"
              >
                {{ row?.transType === "1" ? raw("JavaScript") : t("function.vrl") }}
              </OBadge>
            </template>

            <template #cell-actions="{ row }">
              <div class="actions-container flex items-center">
                <OButton
                  variant="ghost"
                  size="icon-xs-sq"
                  :title="t('function.updateTitle')"
                  data-test="function-list-edit-function-btn"
                  data-row-action="edit"
                  class="max-md:hidden"
                  @click="showAddUpdateFn({ row })"
                  icon-left="edit"
                />
                <OButton
                  variant="ghost"
                  size="icon-xs-sq"
                  icon-left="account-tree"
                  :title="t('function.associatedPipelines')"
                  data-row-action="view"
                  class="max-md:hidden"
                  @click="getAssociatedPipelines({ row })"
                />
                <OButton
                  variant="ghost"
                  size="icon-xs-sq"
                  icon-left="download"
                  :title="t('common.export')"
                  data-test="function-list-export-function-btn"
                  data-row-action="export"
                  class="max-md:hidden"
                  @click="exportFunction(row)"
                />
                <OButton
                  variant="ghost-destructive"
                  size="icon-xs-sq"
                  :title="t('function.delete')"
                  data-test="function-list-delete-function-btn"
                  data-row-action="delete"
                  class="max-md:hidden"
                  @click="showDeleteDialogFn({ row })"
                  icon-left="delete"
                />
                <ODropdown side="bottom" align="end">
                  <template #trigger>
                    <OButton
                      :aria-label="t('common.moreActions')"
                      icon-left="more-vert"
                      variant="ghost"
                      size="icon-xs-sq"
                      class="md:hidden"
                      data-test="function-list-row-more-actions"
                      @click.stop
                    />
                  </template>
                  <ODropdownItem
                    icon-left="edit"
                    class="md:hidden"
                    data-test="function-list-edit-function-btn-menu"
                    @select="showAddUpdateFn({ row })"
                  >
                    <span>{{ t("function.updateTitle") }}</span>
                  </ODropdownItem>
                  <ODropdownItem
                    icon-left="account-tree"
                    class="md:hidden"
                    data-test="function-list-associated-pipelines-menu"
                    @select="getAssociatedPipelines({ row })"
                  >
                    <span>{{ t("function.associatedPipelines") }}</span>
                  </ODropdownItem>
                  <ODropdownItem
                    icon-left="download"
                    class="md:hidden"
                    data-test="function-list-export-function-btn-menu"
                    @select="exportFunction(row)"
                  >
                    <span>{{ t("common.export") }}</span>
                  </ODropdownItem>
                  <ODropdownItem
                    icon-left="delete"
                    variant="destructive"
                    class="md:hidden"
                    data-test="function-list-delete-function-btn-menu"
                    @select="showDeleteDialogFn({ row })"
                  >
                    <span>{{ t("function.delete") }}</span>
                  </ODropdownItem>
                </ODropdown>
              </div>
            </template>

            <template #selection-actions>
              <OButton
                data-test="function-list-export-functions-btn"
                variant="outline"
                size="sm"
                :loading="exportLoading"
                @click="exportSelectedFunctions"
                icon-left="download"
              >
                {{ t("common.export") }}
              </OButton>
              <OButton
                data-test="function-list-delete-functions-btn"
                variant="outline-destructive"
                size="sm"
                :loading="bulkDeleteLoading"
                @click="openBulkDeleteDialog"
                icon-left="delete"
              >
                {{ t("common.delete") }}
              </OButton>
            </template>
          </OTable>
        </div>
      </div>
    </OPageLayout>
    <div v-else class="min-h-0 flex-1">
      <AddFunction
        :key="functionEditorKey"
        v-model="formData"
        :isUpdated="isUpdated"
        class="p-2"
        @update:list="refreshList"
        @cancel:hideform="hideForm"
      />
    </div>
    <ConfirmDialog
      :title="t('function.deleteTransformDialogTitle')"
      message-keypath="function.deleteTransformConfirmMessage"
      :message-name="selectedDelete?.name"
      ok-variant="destructive"
      @update:ok="deleteFn"
      @update:cancel="confirmDelete = false"
      v-model="confirmDelete"
    />

    <ConfirmDialog
      :title="t('function.deleteFunctionsDialogTitle')"
      :message="t('functions.confirmDeleteFunctions', { count: selectedFunctions.length })"
      ok-variant="destructive"
      @update:ok="bulkDeleteFunctions"
      @update:cancel="confirmBulkDelete = false"
      v-model="confirmBulkDelete"
    />

    <ODialog
      data-test="function-list-force-delete-dialog"
      v-model:open="confirmForceDelete"
      persistent
      size="md"
      :title="t('common.pipelinesAssociatedWith', { name: selectedDelete?.name })"
    >
      <div v-if="transformedPipelineList.length > 0" class="max-h-50 overflow-y-auto">
        <ul class="scrollable-list m-0 flex list-none flex-col p-0">
          <li
            v-for="(pipeline, index) in transformedPipelineList"
            :key="pipeline.value"
            :class="
              pipelinesLocked
                ? 'flex items-center gap-1.5 px-3 py-2'
                : 'hover:bg-muted/50 flex cursor-pointer items-center px-3 py-2'
            "
            :data-test="`function-list-pipeline-item-${pipeline.value}`"
            @click="!pipelinesLocked && onPipelineSelect(pipeline)"
          >
            <span class="text-sm">{{ index + 1 }}. {{ pipeline.label }}</span>
            <OTooltip v-if="pipelinesLocked" :content="pipelinesLockedReason">
              <span
                class="inline-flex"
                :data-test="`function-list-pipeline-lock-${pipeline.value}`"
              >
                <OIcon name="lock" size="xs" class="lock-chip shrink-0" />
              </span>
            </OTooltip>
          </li>
        </ul>
      </div>
      <div v-else>
        <div class="text-center text-xl font-semibold">
          {{ t("function.noPipelinesAssociated") }}
        </div>
      </div>
    </ODialog>
  </div>
</template>

<script lang="ts">
import {
  captureRecentVisitScope,
  recordResourceVisit,
} from "@/components/commandPalette/useRecentlyViewed";
import { defineAsyncComponent, defineComponent, ref, computed, watch } from "vue";
import { useStore } from "vuex";
import { useRouter } from "vue-router";
import { useListViewState } from "@/composables/useListViewState";
import { useI18nTyped, raw } from "@/types/i18n";

import OTable from "@/lib/core/Table/OTable.vue";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import jsTransformService from "../../services/jstransform";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import ConfirmDialog from "../ConfirmDialog.vue";
import analytics from "../../services/product_analytics";
import { getImageURL, verifyOrganizationStatus } from "../../utils/zincutils";
import { useReo } from "@/services/reodotdev_analytics";
import searchState from "@/composables/useLogs/searchState";
import OButton from "@/lib/core/Button/OButton.vue";
import AccessGatedButton from "@/components/access/AccessGatedButton.vue";
import OBadge from "@/lib/core/Badge/OBadge.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import PipelineSectionTabs from "@/components/pipeline/PipelineSectionTabs.vue";
import ORefreshButton from "@/lib/core/RefreshButton/ORefreshButton.vue";
import { clearForbiddenReads } from "@/utils/forbiddenReads";
import { toast } from "@/lib/feedback/Toast/useToast";
import { useShortcuts } from "@/lib/vue-shortcut-manager";
import { focusSearchInput, isInputFocused } from "@/utils/keyboardShortcuts";
import { downloadFile } from "@/utils/dom";
import { listForbiddenState } from "@/utils/featureGate";
import { useMutation, useQuery } from "@tanstack/vue-query";
import {
  bulkDeleteFunctionsMutation,
  deleteFunctionMutation,
  functionsQuery,
} from "@/services/jstransform.queries";
import { useOrgId } from "@/composables/query/useOrgId";
import { useEditorDraftIds } from "@/composables/useEditorDraft";
import { deleteEditorDraftsFor } from "@/utils/drafts/editorDraftStore";
import EditorDraftDot from "@/components/common/drafts/EditorDraftDot.vue";
import { useLicenseLock } from "@/composables/useFeatureLock";

export default defineComponent({
  name: "functionList",
  components: {
    OEmptyState,
    OPageLayout,
    PipelineSectionTabs,
    OTable,
    AddFunction: defineAsyncComponent(() => import("./AddFunction.vue")),
    ConfirmDialog,
    OButton,
    AccessGatedButton,
    OBadge,
    OIcon,
    OTooltip,
    ODialog,
    ODropdown,
    ODropdownItem,
    OSearchInput,
    ORefreshButton,
    EditorDraftDot,
  },
  emits: ["updated:fields", "update:changeRecordPerPage", "update:maxRecordToReturn"],
  setup() {
    const store = useStore();
    const { t } = useI18nTyped();
    const router = useRouter();
    const { locked: pipelinesLocked, lockedReason: pipelinesLockedReason } =
      useLicenseLock("pipelines");
    const formData: any = ref({});
    const functionEditorKey = ref(0);
    const showAddJSTransformDialog: any = ref(false);
    const selectedDelete: any = ref(null);
    const isUpdated: any = ref(false);
    const confirmDelete = ref<boolean>(false);
    const confirmForceDelete = ref<boolean>(false);
    const confirmBulkDelete = ref<boolean>(false);
    const bulkDeleteLoading = ref<boolean>(false);
    const { searchObj } = searchState();
    const pipelineList = ref([]);
    const selectedPipeline = ref("");
    const viewState = useListViewState("functions", {
      filterQuery: "",
      pageSize: 20,
      currentPage: 1,
      sortBy: "",
      sortOrder: "asc" as "asc" | "desc",
    });
    const filterQuery = ref(viewState.filterQuery);
    const { track } = useReo();
    const functionDrafts = useEditorDraftIds("function");
    const dropFunctionDrafts = (names: string[]) => {
      const org = store.state.selectedOrganization.identifier;
      names.forEach((name) => deleteEditorDraftsFor({ kind: "function", org, entityId: name }));
    };
    const columns: OTableColumnDef[] = [
      {
        id: "name",
        accessorKey: "name",
        header: t("common.name"),
        sortable: true,
        meta: { align: "left", autoWidth: true },
      },
      {
        id: "transType",
        accessorKey: "transType",
        header: t("common.type"),
        sortable: true,
        size: 120,
        meta: { align: "left" },
      },
      {
        id: "actions",
        header: t("function.actions"),
        isAction: true,
        meta: { align: "center", cellClass: "actions-column", actionCount: 4 },
      },
    ];

    const onPipelineSelect = (pipeline: any) => {
      const routeUrl = router.resolve({
        name: "pipelineEditor",
        query: {
          id: pipeline.value,
          name: pipeline.label,
          org_identifier: store.state.selectedOrganization.identifier,
        },
      }).href;

      window.open(routeUrl, "_blank");
    };

    const orgId = useOrgId();

    // View-state seeded because the import route destroys the whole list, not just the OTable branch.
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

    // The list is the query, not a copy of it. Anything that invalidates
    // ["org", id, "functions"] — this page's writes, the two in the Logs search
    // bar, the function form — repaints these rows with no wiring here.
    // `Object.assign` rather than a spread: `queryOptions()` brands its key with
    // the result type, and spreading into a fresh literal drops the brand (data
    // degrades to `unknown`). Assigning onto the returned object keeps it.
    const functions = useQuery(() =>
      Object.assign(functionsQuery(orgId.value), { enabled: !!orgId.value }),
    );

    // TanStack's own distinction, bound straight to the two UI affordances:
    // `isPending` is the cold read (OTable swaps in its skeleton), `isFetching`
    // is any request in flight, including one with rows already on screen.
    const loading = functions.isPending;
    // A 403 lands in the query's error rather than a loader's catch, so derive the no-access state from it.
    const forbidden = computed(() => listForbiddenState(functions.error.value));
    const fetching = functions.isFetching;
    // Epoch ms of the last successful read — drives the button's "1m ago" label.
    const lastUpdatedAt = functions.dataUpdatedAt;
    // main restored the page inside the old chain's `.finally`; the query has no
    // such hook, so the same restore rides the cold read settling instead.
    watch(
      loading,
      (isLoading) => {
        if (isLoading) return;
        restorePageIndex();
      },
      { once: true },
    );

    const jsTransforms = computed(() =>
      (functions.data.value ?? []).map((data: any) => ({
        name: data.name,
        function: data.function,
        params: data.params,
        transType: data.transType.toString(),
        actions: "",
      })),
    );

    // Was a manual `.catch` on every read. The query owns its own error now, so
    // this fires once per failure however the read was triggered.
    watch(functions.error, (err: any) => {
      if (!err) return;
      console.error("Error while pulling function", err);
      if (err?.response?.status && err?.response?.status != 403) {
        toast({
          variant: "error",
          message: t("toastMessages.functions.errorWhilePullingFunction"),
        });
      }
    });

    // Bridge for consumers still reading `searchObj.data.transforms`.
    watch(jsTransforms, (rows) => (searchObj.data.transforms = rows), { immediate: true });

    // Bound to the refresh button: always reaches the server.
    const refreshJSTransforms = () => {
      clearForbiddenReads(orgId.value);
      return functions.refetch();
    };

    const pageSize = ref(viewState.pageSize);
    const sortBy = ref(viewState.sortBy);
    const sortOrder = ref<"asc" | "desc">(viewState.sortOrder);
    watch(filterQuery, () => (currentPage.value = 1));
    watch([filterQuery, pageSize, currentPage, sortBy, sortOrder], () => {
      Object.assign(viewState, {
        filterQuery: filterQuery.value,
        pageSize: pageSize.value,
        currentPage: currentPage.value,
        sortBy: sortBy.value,
        sortOrder: sortOrder.value,
      });
    });
    const pageSizeOptions = [20, 50, 100, 250, 500];

    const selectedFunctionIds = ref<string[]>([]);
    const selectedFunctions = computed({
      get: () =>
        (jsTransforms.value || []).filter((row: any) =>
          selectedFunctionIds.value.includes(row.name),
        ),
      set: (val) => {
        selectedFunctionIds.value = val.map((row: any) => row.name);
      },
    });

    const addTransform = () => {
      showAddJSTransformDialog.value = true;
    };

    const transformedPipelineList = computed(() => {
      return pipelineList.value.map((pipeline: any) => ({
        label: pipeline.name,
        value: pipeline.id,
      }));
    });

    const showAddUpdateFn = (props: any) => {
      functionEditorKey.value++;
      formData.value = props.row;
      let action;
      if (!props.row) {
        isUpdated.value = false;
        action = "Add Function";
        router.push({
          name: "functionList",
          query: {
            action: "add",
            org_identifier: store.state.selectedOrganization.identifier,
          },
        });
        track("Button Click", {
          button: "Add Function",
          page: "Functions",
        });
      } else {
        isUpdated.value = true;
        action = "Update Function";
        router.push({
          name: "functionList",
          query: {
            action: "update",
            name: props.row.name,
            org_identifier: store.state.selectedOrganization.identifier,
          },
        });
        track("Button Click", {
          button: "Update Function",
          page: "Functions",
        });
      }
      if (props.row)
        recordResourceVisit(captureRecentVisitScope(), {
          type: "function",
          id: props.row.name,
          name: props.row.name,
          route_ref: { function_name: props.row.name },
        });
      addTransform();

      analytics.track("Button Click", {
        button: action,
        user_org: store.state.selectedOrganization.identifier,
        page: "Functions",
      });
    };

    let handledFunctionIntent = "";
    watch(
      () => [
        functions.data.value,
        router.currentRoute.value.query.action,
        router.currentRoute.value.query.name,
        router.currentRoute.value.query.palette_intent,
      ],
      () => {
        const list = functions.data.value;
        const { action, name, palette_intent } = router.currentRoute.value.query;
        if (!action) {
          handledFunctionIntent = "";
          return;
        }
        if (!list) return;
        if (
          showAddJSTransformDialog.value &&
          ((action === "update" && formData.value?.name === name) ||
            (action === "add" && !isUpdated.value && !palette_intent))
        )
          return;
        const key = JSON.stringify([action, name, palette_intent]);
        if (key === handledFunctionIntent) return;
        if (action === "add") {
          handledFunctionIntent = key;
          if (forbidden.value !== true) showAddUpdateFn({});
          if (typeof palette_intent === "string") {
            const query = { ...router.currentRoute.value.query };
            delete query.action;
            delete query.palette_intent;
            void router.replace({ query });
          }
        } else if (action === "update") {
          const row = list.find((item) => item.name === name);
          if (row) {
            handledFunctionIntent = key;
            showAddUpdateFn({ row });
          }
        }
      },
      { immediate: true },
    );

    const refreshList = () => {
      router.push({
        name: "functionList",
        query: {
          org_identifier: store.state.selectedOrganization.identifier,
        },
      });
      showAddJSTransformDialog.value = false;
      // No reload call: the save mutation invalidated the scope, so the mounted
      // query has already refetched.
    };

    const hideForm = () => {
      showAddJSTransformDialog.value = false;
      router.replace({
        name: "functionList",
        query: {
          org_identifier: store.state.selectedOrganization.identifier,
        },
      });
    };

    const deleteFunction = useMutation(() => deleteFunctionMutation(orgId.value));

    const deleteFn = () => {
      const name = selectedDelete.value.name;
      deleteFunction
        .mutateAsync(name)
        .then((res: any) => {
          if (res.data.code == 200) {
            dropFunctionDrafts([name]);
            toast({
              variant: "success",
              message: res.data.message,
            });
          } else {
            toast({
              variant: "error",
              message: res.data.message,
            });
          }
        })
        .catch((err) => {
          if (err.response.data.code == 409) {
            toast({
              variant: "error",
              message: t("toastMessages.functions.functionDeletionAssociatedPipelines"),
              timeout: 10000,
              action: {
                label: t("toastMessages.functions.view"),
                handler: () => {
                  forceRemoveFunction(err.response.data["message"]);
                },
              },
            });
            return;
          }
          if (err.response.status != 403) {
            toast({
              variant: "error",
              message:
                raw(JSON.stringify(err.response.data["message"])) ||
                t("functions.functionDeletionFailed"),
            });
          }
        });

      analytics.track("Button Click", {
        button: "Delete Function",
        user_org: store.state.selectedOrganization.identifier,
        function_name: selectedDelete.value.name,
        is_ingest_func: selectedDelete.value.ingest,
        page: "Functions",
      });
    };

    const showDeleteDialogFn = (props: any) => {
      selectedDelete.value = props.row;
      confirmDelete.value = true;
    };

    const getAssociatedPipelines = (props: any) => {
      selectedDelete.value = props.row;
      jsTransformService
        .getAssociatedPipelines(store.state.selectedOrganization.identifier, props.row.name)
        .then((res: any) => {
          pipelineList.value = res.data.list;
          confirmForceDelete.value = true;
        })
        .catch((err) => {
          console.log(err);
        });
    };

    const forceRemoveFunction = (message: any) => {
      const match = message.match(/\[([^\]]+)\]/);
      if (match) {
        // Convert the matched string to an array of pipeline names
        pipelineList.value = JSON.parse(match[0].replace(/'/g, '"'));
      }

      confirmForceDelete.value = true;
    };

    const closeDialog = () => {
      confirmForceDelete.value = false;
    };

    const forceDeleteFn = () => {};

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
      if (!filterQuery.value) return jsTransforms.value || [];
      return filterData(jsTransforms.value || [], filterQuery.value);
    });
    const hasVisibleRows = computed(() => visibleRows.value.length > 0);

    const openBulkDeleteDialog = () => {
      confirmBulkDelete.value = true;
    };

    // No dialog: the provider has no function resource, so a preview would pick between one format.

    // `streams` names streams the target org lacks; `numArgs` the server derives from `params`.
    const exportPayload = (name: string) => {
      const fn: any = (functions.data.value ?? []).find((item: any) => item.name === name);
      if (!fn) return null;
      return {
        name: fn.name,
        function: fn.function,
        params: fn.params,
        transType: fn.transType,
      };
    };

    const exportLoading = ref(false);

    // The row came from this list, so a miss means the cache moved on: re-read once before giving up.
    const collectForExport = async (names: string[]) => {
      let payloads = names.map(exportPayload);
      if (payloads.some((payload) => !payload)) {
        await functions.refetch();
        payloads = names.map(exportPayload);
      }
      return {
        payloads: payloads.filter(Boolean) as Record<string, unknown>[],
        missing: names.filter((_, i) => !payloads[i]),
      };
    };

    // One function keeps its name; a bundle is dated, as the other lists name theirs.
    const exportFileName = (payloads: Record<string, unknown>[]) => {
      if (payloads.length !== 1) {
        return `functions-${new Date().toISOString().slice(0, 10)}.json`;
      }
      const name = String(payloads[0]?.name ?? "").replace(/[^A-Za-z0-9._-]+/g, "-");
      return `${name || "function"}.json`;
    };

    const runExport = async (names: string[]) => {
      if (exportLoading.value) return;
      exportLoading.value = true;
      try {
        const { payloads, missing } = await collectForExport(names);
        if (!payloads.length) throw new Error("no exportable function");
        // A selection outlives its rows, and the file would be short by names nobody mentioned.
        if (missing.length) {
          toast({
            variant: "info",
            message: t(
              "toastMessages.functions.functionsMissingFromExport",
              { names: raw(missing.join(", ")) },
              missing.length,
            ),
          });
        }
        // Object for one, array for several: both import, and the object form is hand-editable.
        const written = downloadFile(
          exportFileName(payloads),
          JSON.stringify(payloads.length === 1 ? payloads[0] : payloads, null, 2),
          "application/json",
        );
        if (!written) throw new Error("download refused");
        toast({
          variant: "success",
          message: t(
            "toastMessages.functions.successfullyExportedFunctions",
            { count: payloads.length },
            payloads.length,
          ),
        });
        selectedFunctionIds.value = [];
      } catch (error) {
        toast({
          variant: "error",
          message: t("toastMessages.functions.errorExportingFunctions"),
        });
      } finally {
        exportLoading.value = false;
      }
    };

    const exportFunction = (row: any) => runExport([row.name]);

    const exportSelectedFunctions = () => runExport([...selectedFunctionIds.value]);

    const goToImportFunction = () => {
      router.push({
        name: "importFunction",
        query: { org_identifier: store.state.selectedOrganization.identifier },
      });
    };

    const bulkDelete = useMutation(() => bulkDeleteFunctionsMutation(orgId.value));

    const bulkDeleteFunctions = async () => {
      bulkDeleteLoading.value = true;
      const dismiss = toast({
        variant: "loading",
        message: t("toastMessages.functions.deletingFunctions"),
        timeout: 0,
      });

      try {
        if (selectedFunctions.value.length === 0) {
          toast({
            variant: "error",
            message: t("toastMessages.functions.noFunctionsSelectedForDeletion"),
          });
          dismiss();
          return;
        }

        // Extract function names for the API call (BE supports names)
        const payload = {
          ids: selectedFunctions.value.map((f: any) => f.name),
        };

        const response = await bulkDelete.mutateAsync(payload.ids);

        dismiss();

        // Handle response based on successful/unsuccessful arrays
        if (response.data) {
          const { successful = [], unsuccessful = [] } = response.data;
          dropFunctionDrafts(successful.map(String));
          const successCount = successful.length;
          const failCount = unsuccessful.length;

          if (failCount > 0 && successCount > 0) {
            // Partial success
            toast({
              variant: "warning",
              message: t("toastMessages.functions.functionsDeletedWithFailures", {
                count: successCount,
                failed: failCount,
              }),
              timeout: 5000,
            });
          } else if (failCount > 0) {
            // All failed
            toast({
              variant: "error",
              message: t("toastMessages.functions.failedToDeleteFunctions", { count: failCount }),
            });
          } else {
            // All successful
            toast({
              variant: "success",
              message: t("toastMessages.functions.functionsDeletedSuccessfully", {
                count: successCount,
              }),
            });
          }
        } else {
          dropFunctionDrafts(payload.ids);
          // Fallback success message
          toast({
            variant: "success",
            message: t("toastMessages.functions.functionsDeletedSuccessfully", {
              count: selectedFunctions.value.length,
            }),
          });
        }

        selectedFunctions.value = [];
      } catch (error: any) {
        dismiss();
        console.error("Error deleting functions:", error);

        // Show error message from response if available
        const errorMessage =
          error.response?.data?.message ||
          error?.message ||
          t("functions.bulkDeleteFunctionsFailed");
        if (error.response?.status !== 403 && error?.status !== 403) {
          toast({
            variant: "error",
            message: errorMessage,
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
        id: "functionsAdd",
        handler: () => {
          if (!isInputFocused() && forbidden.value !== true) showAddUpdateFn({});
        },
      },
      {
        id: "functionsImport",
        handler: () => {
          if (!isInputFocused() && forbidden.value !== true) goToImportFunction();
        },
      },
      {
        id: "functionsRefresh",
        handler: () => {
          if (!isInputFocused()) refreshJSTransforms();
        },
      },
      {
        id: "functionsFocusSearch",
        handler: () => {
          focusSearchInput("functions-list-search-input");
        },
      },
    ]);
    return {
      t,
      raw,
      store,
      router,
      functionDrafts,
      jsTransforms,
      columns,
      formData,
      hideForm,
      confirmDelete,
      selectedDelete,
      loading,
      fetching,
      lastUpdatedAt,
      refreshJSTransforms,
      forbidden,
      refreshList,
      pageSize,
      pageSizeOptions,
      sortBy,
      sortOrder,
      addTransform,
      deleteFn,
      isUpdated,
      functionEditorKey,
      showAddUpdateFn,
      showDeleteDialogFn,
      showAddJSTransformDialog,
      forceDeleteFn,
      confirmForceDelete,
      pipelineList,
      selectedPipeline,
      closeDialog,
      onPipelineSelect,
      pipelinesLocked,
      pipelinesLockedReason,
      transformedPipelineList,
      getAssociatedPipelines,
      filterQuery,
      filterData,
      getImageURL,
      verifyOrganizationStatus,
      visibleRows,
      hasVisibleRows,
      openBulkDeleteDialog,
      exportLoading,
      exportFunction,
      exportSelectedFunctions,
      goToImportFunction,
      bulkDeleteFunctions,
      bulkDeleteLoading,
      confirmBulkDelete,
      selectedFunctions,
      selectedFunctionIds,
      currentPage,
      onPageChange,
      oTableRef,
      restorePageIndex,
    };
  },
  computed: {
    // selectedOrg() {
    //   return this.store.state.selectedOrganization.identifier;
    // },
  },
  watch: {
    // selectedOrg(newVal: any, oldVal: any) {
    //   this.verifyOrganizationStatus(
    //     this.store.state.organizations,
    //     this.router
    //   );
    //   if (
    //     (newVal != oldVal || this.jsTransforms.value == undefined) &&
    //     this.router.currentRoute.value.name == "AppFunctions"
    //   ) {
    //     this.resultTotal = 0;
    //     this.jsTransforms = [];
    //     this.getJSTransforms();
    //   }
    // },
  },
});
</script>

<style scoped>
/* keep(scrollbar): custom webkit scrollbar for the function list */
.scrollable-list::-webkit-scrollbar {
  width: 0.5rem;
}

.scrollable-list::-webkit-scrollbar-thumb {
  background-color: var(--color-border-strong);
  border-radius: 0.25rem;
}

.scrollable-list::-webkit-scrollbar-thumb:hover {
  background-color: var(--color-text-muted);
}

.scrollable-list::-webkit-scrollbar-track {
  background-color: transparent;
}
</style>
