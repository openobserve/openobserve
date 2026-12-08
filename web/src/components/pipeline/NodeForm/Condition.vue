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
  <ODrawer
    :open="internalOpen"
    @update:open="handleDrawerClose"
    :title="t('pipeline.conditionTitle')"
    :width="45"
    :show-close="false"
    data-test="add-condition-drawer"
    :primary-button-label="t('common.save')"
    :secondary-button-label="t('common.cancel')"
    secondary-button-variant="outline"
    :neutral-button-label="pipelineObj.isEditNode ? t('pipeline.deleteNode') : undefined"
    neutral-button-variant="outline-destructive"
    @click:primary="saveCondition"
    @click:secondary="openCancelDialog"
    @click:neutral="openDeleteDialog"
    @keydown.stop
    :persistent="true"
  >
    <template #header-right>
      <button
        type="button"
        :aria-label="t('pipeline.closeDrawer')"
        data-test="o-drawer-close-btn"
        @mousedown.prevent
        @click="openCancelDialog"
        class="rounded-default text-dialog-close-text hover:bg-dialog-close-hover-bg active:bg-dialog-close-active-bg focus-visible:ring-dialog-focus-ring flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center transition-colors duration-150 focus-visible:ring-2 focus-visible:outline-none"
      >
        <svg
          xmlns="http://www.w3.org/2000/svg"
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <line x1="18" y1="6" x2="6" y2="18" />
          <line x1="6" y1="6" x2="18" y2="18" />
        </svg>
      </button>
    </template>
    <div
      data-test="add-condition-section"
      class="stream-routing-section bg-surface-base min-h-full w-full"
    >
      <div class="rounded-default stream-routing-container w-full">
        <div>
          <div class="showLabelOnTop text-h7 font-bold" data-test="add-condition-query-input-title">
            <div></div>
            <ConditionBuilder
              ref="builder"
              profile="pipeline"
              :fields="filteredColumns"
              :load-values="valueLoader"
              :initial-conditions="initialConditions"
            >
              <template #guidelines>
                <div
                  class="note-container bg-banner-warning-bg border-banner-warning-border text-banner-warning-text rounded-default my-3 flex w-full flex-col gap-2 border p-3"
                  data-test="add-condition-note-container"
                >
                  <div
                    class="text-banner-warning-text text-sm"
                    data-test="add-condition-note-heading"
                  >
                    {{ t("pipeline.conditionValueGuidelines") }}
                  </div>
                  <div
                    class="text-banner-warning-text flex flex-col gap-1 text-sm"
                    data-test="add-condition-note-info"
                  >
                    <div class="flex items-start gap-2">
                      <OIcon
                        name="info"
                        size="sm"
                        class="text-status-warning-text mt-0.5 shrink-0"
                      />
                      <span>
                        {{ t("pipeline.customColumnGuideline") }}
                        <span class="highlight text-text-link font-bold">{{
                          t("pipeline.enterKey")
                        }}</span
                        >.
                      </span>
                    </div>
                    <div class="flex items-start gap-2">
                      <OIcon
                        name="warning"
                        size="sm"
                        class="text-status-error-text mt-0.5 shrink-0"
                      />
                      <span>{{ t("pipeline.conditionsNotMetWarning") }}</span>
                    </div>
                    <div class="flex items-start gap-2">
                      <OIcon
                        name="warning"
                        size="sm"
                        class="text-status-error-text mt-0.5 shrink-0"
                      />
                      <span>{{ t("pipeline.missingFieldWarning") }}</span>
                    </div>
                  </div>
                </div>
              </template>
            </ConditionBuilder>
          </div>
        </div>
      </div>
    </div>
    <!-- Inside the drawer, so it stacks above it; the drawer's scrim already dims the page. -->
    <ConfirmDialog
      v-model="dialog.show"
      nested
      :title="dialog.title"
      :message="dialog.message"
      @update:ok="dialog.okCallback"
      @update:cancel="dialog.show = false"
    />
  </ODrawer>
</template>
<script lang="ts" setup>
import { computed, onMounted, ref, type Ref, onBeforeMount, watch } from "vue";
import { useI18nTyped, raw } from "@/types/i18n";
import ODrawer from "@/lib/overlay/Drawer/ODrawer.vue";
import ConditionBuilder from "@/components/flow/forms/ConditionBuilder.vue";
import { streamValuesLoader } from "@/components/filterBar/streamValues";
import { useStore } from "vuex";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import useStreams from "@/composables/useStreams";
import ConfirmDialog from "../../ConfirmDialog.vue";
import useDragAndDrop from "@/plugins/pipelines/useDnD";
import { toast } from "@/lib/feedback/Toast/useToast";
import { sameConditionRule } from "@/utils/sameConditionRule";

const { t } = useI18nTyped();

const store = useStore();

const { getStream } = useStreams(t);

const emit = defineEmits(["update:node", "cancel:hideform", "delete:node"]);

const props = withDefaults(defineProps<{ open?: boolean }>(), { open: false });
const internalOpen = ref(!!props.open);
watch(
  () => props.open,
  (v) => {
    internalOpen.value = !!v;
  },
);

function handleDrawerClose(v: boolean) {
  if (!v) {
    // Intercept any programmatic close (e.g. Escape key) with confirmation too
    openCancelDialog();
    return;
  }
  internalOpen.value = v;
}

const filteredColumns: any = ref([]);
// Only a source stream names where the records come from; a query may read several.
const valueStream = ref<{ streamName?: string; streamType?: string } | null>(null);
const valueLoader = computed(() =>
  streamValuesLoader(
    valueStream.value && {
      org: store.state.selectedOrganization?.identifier,
      ...valueStream.value,
    },
  ),
);

const originalStreamFields: Ref<any[]> = ref([]);

const { addNode, pipelineObj, deletePipelineNode } = useDragAndDrop(t);

const selected = ref(null);
watch(selected, (newValue: any) => {
  pipelineObj.userSelectedNode = newValue;
});
let parser: any;

const dialog = ref({
  show: false,
  // raw("") is only the empty placeholder — the real values are assigned from t().
  title: raw(""),
  message: raw(""),
  okCallback: () => {},
});

// The shared builder reads every saved version and writes it back unchanged until edited.
const initialConditions = computed(() =>
  pipelineObj.isEditNode ? (pipelineObj.currentSelectedNodeData?.data?.conditions ?? null) : null,
);

onBeforeMount(async () => {
  await importSqlParser();
});

onMounted(async () => {
  await importSqlParser();

  // Add a small delay to ensure pipeline is loaded
  setTimeout(async () => {
    await getFields();

    // If still no fields, provide fallback empty array
    if (!filteredColumns.value || filteredColumns.value.length === 0) {
      filteredColumns.value = [];
    }
  }, 100);

  if (pipelineObj.userSelectedNode) {
    pipelineObj.userSelectedNode = {};
  }
});

const importSqlParser = async () => {
  const useSqlParser: any = await import("@/composables/useParser");
  const { sqlParser }: any = useSqlParser.default();
  parser = await sqlParser();
};

// Held for submit() and the cancel dirty-check.
const builder = ref<any>(null);

// The builder seeds from initialConditions, and mounts later inside the drawer's portal.
const originalConditionGroup = ref<any>(
  JSON.parse(JSON.stringify(initialConditions.value ?? null)),
);

const updateStreamFields = async (streamName: any, streamType: any) => {
  let streamCols: any = [];

  // Fetch stream details including schema and settings
  const streams: any = await getStream(streamName, streamType, true);

  // Map all schema fields to column objects with label, value, and type
  if (streams && Array.isArray(streams.schema)) {
    streamCols = streams.schema.map((column: any) => ({
      label: column.name,
      value: column.name,
      type: column.type,
    }));
  }

  // Check if User Defined Schema (UDS) fields are configured
  // If defined_schema_fields exists and is not empty, we should filter to show only those fields
  // This allows users to limit which fields are visible in pipeline conditions to only the important ones
  if (
    streams?.settings?.defined_schema_fields &&
    Array.isArray(streams.settings.defined_schema_fields) &&
    streams.settings.defined_schema_fields.length > 0
  ) {
    const definedFields = streams.settings.defined_schema_fields;

    // Get special system field names from config
    // These are OpenObserve internal fields that should always be available
    const timestampColumn = store.state.zoConfig?.timestamp_column || "_timestamp";
    const allFieldsName = store.state.zoConfig?.all_fields_name;

    // Filter the columns to include:
    // 1. System fields (timestamp and all_fields) - always needed for OpenObserve functionality
    // 2. User-defined schema fields - only the fields user explicitly configured as important
    streamCols = streamCols.filter((col: any) => {
      // Always include timestamp column (e.g., '_timestamp') - required for time-based queries
      // Always include all fields column (e.g., '_all') - used for full-text search
      if (col.value === timestampColumn || col.value === allFieldsName) {
        return true;
      }
      // Include field only if it's in the defined_schema_fields list
      return definedFields.includes(col.value);
    });
  }
  // If defined_schema_fields is not present or empty, show all schema fields (default behavior)

  // Append the filtered/unfiltered columns to existing fields
  // Note: Using spread to add to existing arrays as this function may be called multiple times
  originalStreamFields.value = [...originalStreamFields.value, ...streamCols];
  filteredColumns.value = [...filteredColumns.value, ...streamCols];
};

const getFields = async () => {
  try {
    const allNodes = pipelineObj.currentSelectedPipeline?.nodes || [];

    const inputStreamNode: any = allNodes.find(
      (node: any) => node.io_type === "input" && node.data.node_type === "stream",
    );

    const inputQueryNode: any = allNodes.find(
      (node: any) => node.io_type === "input" && node.data.node_type === "query",
    );

    const anyStreamNode: any = allNodes.find(
      (node: any) => node.data?.node_type === "stream" && node.data?.stream_name,
    );

    if (inputStreamNode) {
      valueStream.value = {
        streamName: inputStreamNode.data?.stream_name.value || inputStreamNode.data?.stream_name,
        streamType: inputStreamNode.data?.stream_type,
      };
      await updateStreamFields(
        inputStreamNode.data?.stream_name.value || inputStreamNode.data?.stream_name,
        inputStreamNode.data?.stream_type,
      );
    } else if (inputQueryNode) {
      const filteredQuery: any = inputQueryNode?.data?.query_condition.sql
        .split("\n")
        .filter((line: string) => line.length > 0 && !line.trim().startsWith("--"))
        .join("\n");
      if (filteredQuery) {
        const parsedSql = parser.astify(filteredQuery);
        if (parsedSql && parsedSql.from) {
          const streamNames = parsedSql.from.map((item: any) => item.table);
          for (const streamName of streamNames) {
            await updateStreamFields(streamName, inputQueryNode?.data?.stream_type);
          }
        }
      }
    } else if (anyStreamNode) {
      await updateStreamFields(
        anyStreamNode.data?.stream_name.value || anyStreamNode.data?.stream_name,
        anyStreamNode.data?.stream_type,
      );
    } else {
      filteredColumns.value = [];
    }
  } catch (e) {
    console.error("Error fetching fields:", e);
  }
};

const closeDialog = () => {
  // The builder holds its own deep clone of the rule, so the saved node data was
  // never mutated — closing simply drops it (no restore needed).
  pipelineObj.userClickedNode = {};
  pipelineObj.userSelectedNode = {};
  internalOpen.value = false;
  setTimeout(() => emit("cancel:hideform"), 300);
};

const openCancelDialog = () => {
  try {
    try {
      const current = builder.value ? builder.value.conditionGroup : originalConditionGroup.value;
      if (sameConditionRule(originalConditionGroup.value, current)) {
        closeDialog();
        return;
      }
    } catch (e) {
      // If comparison fails, just show the dialog
    }

    dialog.value.show = true;
    dialog.value.title = t("common.discardChanges");
    dialog.value.message = t("pipeline.cancelConditionChangesConfirm");
    dialog.value.okCallback = closeDialog;
  } catch (e) {
    closeDialog();
  }
};

const saveCondition = async () => {
  try {
    // Null when the rule is empty or unfinished; the builder marks the problem inline.
    const payload = await builder.value?.submit();
    if (!payload) return;

    const conditionData = {
      node_type: "condition",
      version: payload.version, // 2
      conditions: payload.conditions,
    };

    // Ensure currentSelectedNodeData has proper structure
    if (!pipelineObj.currentSelectedNodeData.position) {
      pipelineObj.currentSelectedNodeData.position = { x: 250, y: 250 };
    }

    // Fix userClickedNode if it's an object instead of string ID
    if (pipelineObj.userClickedNode && typeof pipelineObj.userClickedNode === "object") {
      if (pipelineObj.userClickedNode.id) {
        pipelineObj.userClickedNode = pipelineObj.userClickedNode.id;
      } else {
        pipelineObj.userClickedNode = null;
      }
    }

    addNode(conditionData);
    // Snapshot the newly saved state for the discard-changes comparison.
    originalConditionGroup.value = JSON.parse(JSON.stringify(payload.conditions));
    emit("cancel:hideform");
  } catch (error) {
    console.error("Error saving condition:", error);
    toast({
      variant: "error",
      message: t("toastMessages.NodeForm.errorSavingCondition", {
        error: (error as Error).message,
      }),
      timeout: 5000,
    });
    emit("cancel:hideform");
  }
};

const openDeleteDialog = () => {
  dialog.value.show = true;
  dialog.value.title = t("pipeline.deleteNodeTitle");
  dialog.value.message = t("pipeline.deleteStreamRoutingConfirm");
  dialog.value.okCallback = deleteRoute;
};

const deleteRoute = () => {
  // emit("delete:node", {
  //   data: {
  //     ...props.editingRoute,
  //     name: props.editingRoute.name,
  //   },
  //   type: "streamRoute",
  // });

  // emit("delete:node", {
  //   data: {
  //     ...props.editingRoute,
  //     name: props.editingRoute.name + ":" + "condition",
  //   },
  //   type: "condition",
  // });

  deletePipelineNode(pipelineObj.currentSelectedNodeID);

  emit("cancel:hideform");
};
</script>
