<template>
  <div class="flex flex-row ps-2">
    <div
      data-test="promql-operations-list-label"
      class="flex min-w-24 items-center whitespace-nowrap"
    >
      <span
        class="rounded-default bg-badge-purple-ol-text me-1.5 h-2 w-2 shrink-0"
        aria-hidden="true"
      ></span>
      {{ t("panel.operations") }}
    </div>
    <span class="ms-0.5 me-0.5 flex items-center">:</span>
    <div class="scroll m-0.5 flex min-h-8 flex-wrap items-center gap-2">
      <!-- Operations with Drag and Drop -->
      <draggable
        v-if="props.operations.length"
        :modelValue="props.operations"
        @update:modelValue="handleDragUpdate"
        :item-key="getItemKey"
        handle=".drag-handle"
        class="flex flex-wrap items-center gap-2"
      >
        <template v-for="(element, index) in props.operations" :key="getItemKey(element, index)">
          <div data-test="promql-operations-item">
            <OButtonGroup
              class="axis-field border-border-default border-s-badge-purple-ol-border bg-surface-panel overflow-hidden border border-s-2 [&>*:not(:first-child)]:!border-s"
              radius="sm"
              :divided="true"
            >
              <OButton
                variant="ghost"
                size="icon-chip"
                class="drag-handle !w-4 cursor-grab active:cursor-grabbing"
                :data-test="`promql-operation-drag-${index}`"
              >
                <template #icon-left>
                  <OIcon name="drag-indicator" size="xs" class="text-text-secondary" />
                </template>
                <OTooltip :content="t('metrics.operationsList.dragToReorder')" side="top" />
              </OButton>
              <ODropdown>
                <template #trigger>
                  <OButton
                    variant="ghost"
                    size="chip-12"
                    class="!ps-1 !pe-1"
                    :no-wrap="true"
                    :data-test="`promql-operation-${index}`"
                  >
                    <!-- PromQL editor colours: teal functions, plain brackets -->
                    <AxisFieldChipLabel
                      :label="raw(computedLabel(element))"
                      fn-class="text-promql-function"
                      bracket-class="text-text-body"
                      leading-fn
                    />
                    <template #icon-right><OIcon name="arrow-drop-down" size="sm" /></template>
                  </OButton>
                </template>
                <div
                  class="operations-list-dropdown p-3"
                  :data-test="`promql-operation-${index}-menu`"
                >
                  <div
                    class="w-86 max-w-full [&_.o-input-label]:text-xs [&_.o-input-label]:font-normal"
                  >
                    <div class="font-medium">
                      {{ getStepSpec(element.id)?.name || element.id }}
                    </div>
                    <div
                      v-if="getStepSpec(element.id)?.documentation"
                      class="text-text-secondary mb-2 text-xs"
                    >
                      {{ getStepSpec(element.id)?.documentation }}
                    </div>

                    <!-- Operation Parameters -->
                    <template
                      v-for="(param, paramIndex) in getStepSpec(element.id)?.params"
                      :key="paramIndex"
                    >
                      <!-- Number Parameter -->
                      <OInput
                        v-if="param.type === 'number'"
                        v-model.number="element.params[paramIndex] as number"
                        type="number"
                        :label="param.name"
                        class="showLabelOnTop mb-1.5"
                        :data-test="`promql-operation-param-${paramIndex}`"
                      />

                      <!-- String Parameter -->
                      <OInput
                        v-else-if="param.type === 'string'"
                        v-model="element.params[paramIndex] as string"
                        :label="param.name"
                        :placeholder="paramPlaceholder(param)"
                        class="showLabelOnTop mb-1.5"
                        :data-test="`promql-operation-param-${paramIndex}`"
                      />

                      <!-- Multi-Select Parameter for labels -->
                      <OSelect
                        v-else-if="param.type === 'select'"
                        v-model="element.params[paramIndex] as string[]"
                        :options="availableLabels"
                        :label="param.name"
                        multiple
                        searchable
                        class="operation-label-selector showLabelOnTop no-case mb-1.5"
                        :data-test="`promql-operation-param-${paramIndex}`"
                      >
                        <template #empty>
                          <span>{{
                            availableLabels.length
                              ? t("metrics.operationsList.noMatchingLabels")
                              : t("metrics.operationsList.selectMetricFirst")
                          }}</span>
                        </template>
                      </OSelect>

                      <OSwitch
                        v-else-if="param.type === 'boolean'"
                        v-model="element.params[paramIndex] as boolean"
                        :label="param.name"
                        size="sm"
                        class="mb-1.5"
                        :data-test="`promql-operation-param-${paramIndex}`"
                      />
                    </template>
                  </div>
                </div>
              </ODropdown>
              <OButton
                :aria-label="t('common.remove')"
                variant="ghost"
                size="icon-chip"
                class="!w-4"
                @click="removeOperation(index)"
                :data-test="`promql-operation-remove-${index}`"
              >
                <template #icon-left><OIcon name="close" size="xs" class="!size-2.5" /></template>
              </OButton>
            </OButtonGroup>
          </div>
        </template>
      </draggable>

      <!-- Add Button -->
      <OButton
        variant="outline"
        size="icon-chip"
        @click="showOperationSelector = true"
        class="add-operation-btn"
        data-test="promql-add-operation"
      >
        <OIcon name="add" size="sm" />
        <OTooltip :content="t('metrics.operationsList.addOperation')" side="top" />
      </OButton>
    </div>
  </div>

  <!-- Operation Selector Dialog -->
  <ODialog
    data-test="operations-list-operation-selector-dialog"
    v-model:open="showOperationSelector"
    size="sm"
    :title="t('metrics.operationsList.addOperationTitle')"
    :primary-button-label="t('metrics.operationsList.close')"
    @click:primary="showOperationSelector = false"
  >
    <OSearchInput v-model="searchQuery" data-test="operations-list-search-input" clearable />

    <div class="overflow-y-auto" style="max-height: 25rem">
      <div class="border-border rounded-default divide-border divide-y border">
        <div
          v-for="category in categories"
          :key="category"
          :data-test="`operations-list-category-${category}`"
        >
          <OCollapsible :default-open="true" :label="raw(category)">
            <div>
              <p
                v-if="isRangeGroupBlocked(category)"
                class="text-text-secondary px-4 pt-2 text-xs"
                data-test="operations-list-range-first-note"
              >
                {{ t("metrics.operationsList.rangeOnlyFirstNote") }}
              </p>
              <div
                v-for="op in getFilteredOperationsForCategory(category)"
                :key="op.id"
                :data-test="`promql-operation-option-${op.id}`"
                :data-test-value="op.name"
                role="button"
                tabindex="0"
                :aria-disabled="isBlocked(op) ? 'true' : 'false'"
                class="promql-operation-option focus-visible:ring-accent px-4 py-2 text-sm focus-visible:ring-2 focus-visible:outline-none focus-visible:ring-inset"
                :class="
                  isBlocked(op)
                    ? 'cursor-not-allowed opacity-50'
                    : 'hover:bg-primary-background cursor-pointer'
                "
                @click="pickOperation(op)"
                @keydown.enter.self.prevent="pickOperation(op)"
                @keydown.space.self.prevent="pickOperation(op)"
              >
                <!-- First child, so the tooltip anchors to the whole item rather than a sibling. -->
                <OTooltip
                  v-if="isBlocked(op)"
                  :content="t('metrics.operationsList.rangeOnlyFirst')"
                  side="top"
                />
                <div class="font-medium">{{ op.name }}</div>
                <div class="text-text-secondary mt-0.5 text-xs">{{ op.documentation }}</div>
              </div>
            </div>
          </OCollapsible>
        </div>
      </div>
    </div>
  </ODialog>
</template>

<script setup lang="ts">
import { ref, computed } from "vue";
import OButtonGroup from "@/lib/core/Button/OButtonGroup.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import OCollapsible from "@/lib/core/Collapsible/OCollapsible.vue";
import OInput from "@/lib/forms/Input/OInput.vue";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import OSwitch from "@/lib/forms/Switch/OSwitch.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import AxisFieldChipLabel from "@/components/dashboards/addPanel/AxisFieldChipLabel.vue";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { VueDraggableNext as draggable } from "vue-draggable-next";
import {
  PromqlStep,
  PromqlStepArgSpec,
  PromqlStepGroup,
  PromqlStepId,
  PromqlStepSpec,
} from "@/components/promql/types";
import { promqlRenderer } from "@/components/promql/operations/queryModeller";
import analytics from "@/services/product_analytics";

const props = defineProps<{
  operations: PromqlStep[];
  dashboardData?: any; // Dashboard data containing shared meta
}>();

const emit = defineEmits<{
  "update:operations": [value: PromqlStep[]];
}>();

const { t } = useI18nTyped();
const showOperationSelector = ref(false);

// Access shared label options from meta
const availableLabels = computed(() => props.dashboardData?.meta?.promql?.availableLabels || []);

// Search query for filtering operations in the operation selector dialog
const searchQuery = ref("");

const categories = computed(() => promqlRenderer.getGroups());

const computedLabel = (operation: PromqlStep): string => {
  const opDef = getStepSpec(operation.id);
  if (!opDef) return operation.id;

  // Show operation name with parameters if any
  if (operation.params && operation.params.length > 0) {
    const displayParams = operation.params
      .map((p, i) => {
        if (typeof p === "boolean") return "";
        // A trailing `true` after the label list is the aggregation's `without` flag.
        if (Array.isArray(p) && operation.params[i + 1] === true) {
          return ["without", ...p].join(" ");
        }
        // Handle array parameters (e.g., selected labels)
        if (Array.isArray(p)) {
          return p.length > 0 ? p.join(", ") : "";
        }
        // Handle primitive parameters
        return p !== "" && p !== null && p !== undefined ? String(p) : "";
      })
      .filter((p) => p !== "");

    if (displayParams.length > 0) {
      return `${opDef.name}(${displayParams.join(", ")})`;
    }
  }

  return opDef.name;
};

const getItemKey = (item: PromqlStep, index: number) => {
  return `${item.id}-${index}`;
};

const getStepSpec = (id: string): PromqlStepSpec | undefined => {
  return promqlRenderer.getStepSpec(id);
};

// The step catalog is a module-level singleton, so prose placeholders are stored
// as i18n keys and resolved here per render; code tokens ("5m") stay in `placeholder`.
const paramPlaceholder = (param: PromqlStepArgSpec): I18nText | undefined =>
  param.placeholderKey ? t(param.placeholderKey) : param.placeholder;

const getFilteredOperationsForCategory = (category: string): PromqlStepSpec[] => {
  const operations = promqlRenderer.getStepsForGroup(category);
  // Operations for this category
  if (!searchQuery.value) return operations;

  const needle = searchQuery.value.toLowerCase();
  return operations.filter(
    (op) =>
      op.name.toLowerCase().includes(needle) ||
      op.id.toLowerCase().includes(needle) ||
      op.documentation?.toLowerCase().includes(needle) ||
      op.group?.toLowerCase().includes(needle),
  );
};

// A range function needs a range vector, which in a chain only the bare selector gives.
const isRangeStep = (id: string) => getStepSpec(id)?.group === PromqlStepGroup.RateAndRange;

// Offset modifies the selector wherever it sits in the list, so it never counts as wrapping it.
const isOffsetStep = (id: string) => getStepSpec(id)?.id === PromqlStepId.Offset;

const chainLength = computed(() => props.operations.filter((op) => !isOffsetStep(op.id)).length);

const isBlocked = (op: PromqlStepSpec) => isRangeStep(op.id) && chainLength.value > 0;

const isRangeGroupBlocked = (category: string) =>
  category === PromqlStepGroup.RateAndRange && chainLength.value > 0;

const handleDragUpdate = (newVal: PromqlStep[]) => {
  const chain = newVal.filter((step) => !isOffsetStep(step.id));
  if (chain.some((step, index) => index > 0 && isRangeStep(step.id))) return;
  // Create new array instead of mutating props
  const newOperations = [...newVal];
  emit("update:operations", newOperations);
};

const pickOperation = (op: PromqlStepSpec) => {
  if (!isBlocked(op)) addOperation(op);
};

const addOperation = (opDef: PromqlStepSpec) => {
  const newOp: PromqlStep = {
    id: opDef.id,
    params: [...opDef.defaultParams],
  };
  const newOperations = [...props.operations, newOp];
  emit("update:operations", newOperations);
  analytics.track("promql_builder_operation_added", { operation: opDef.id, group: opDef.group });
  showOperationSelector.value = false;
  searchQuery.value = "";
};

const removeOperation = (index: number) => {
  const newOperations = props.operations.filter((_, idx) => idx !== index);
  emit("update:operations", newOperations);
};

defineExpose({
  availableLabels,
});
</script>
