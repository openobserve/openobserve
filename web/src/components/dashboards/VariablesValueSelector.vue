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
  <div v-if="variablesData.values?.length > 0" class="mt-2 flex flex-wrap gap-x-4 gap-y-2">
    <div
      v-for="(item, index) in variablesData.values"
      v-show="!isVariableOffTab(item) && !isVariableOmitted(item)"
      :key="item.name + index"
      :data-test="`dashboard-variable-${item.name}-container`"
    >
      <div v-if="item.type == 'query_values'" class="max-w-[40rem] min-w-37.5">
        <VariableQueryValueSelector
          v-show="!item.hideOnDashboard"
          v-model="item.value"
          :variableItem="item"
          :clearable="isVariableClearable(item)"
          @update:model-value="onVariablesValueUpdated(Number(index))"
          :loadOptions="loadVariableOptions"
          @search="onVariableSearch(Number(index), $event)"
          :data-test="`variable-selector-${item.name}`"
        />
        <div
          v-if="isVariableCapped(item)"
          class="text-text-muted text-xs"
          :data-test="`variable-values-capped-${item.name}`"
        >
          {{
            t("infra.curated.valuesCapped", {
              count: item.query_data?.max_record_size ?? 0,
              parent: item.curatedNarrowBy || item.label || item.name,
            })
          }}
        </div>
        <div
          v-else-if="isQueryVariableAllCapped(item) && !item.queryError"
          class="text-text-secondary text-xs"
          :data-test="`variable-query-all-capped-${item.name}`"
        >
          {{ t("dashboard.queryVariable.cappedAllHint") }}
        </div>
        <div
          v-else-if="usesQueryVariableLoader(item) && item.queryCapped && !item.queryError"
          class="text-text-secondary text-xs"
          :data-test="`variable-query-capped-${item.name}`"
        >
          {{ t("dashboard.queryVariable.cappedHint", { count: getQueryVariableMaxRecords(item) }) }}
        </div>
        <div
          v-if="usesQueryVariableLoader(item) && item.queryMetricsTruncated && !item.queryError"
          class="text-text-secondary text-xs"
          :data-test="`variable-query-metrics-truncated-${item.name}`"
        >
          {{ t("dashboard.queryVariable.metricsTruncatedHint") }}
        </div>
        <div
          v-if="item.cycleError"
          class="text-status-error-text me-4 flex w-0 min-w-full items-center gap-1 text-xs"
          :data-test="`variable-cycle-error-${item.name}`"
        >
          <OIcon name="error-outline" size="xs" class="shrink-0" />
          <OTruncatedText class="min-w-0 flex-1">{{ item.cycleError }}</OTruncatedText>
        </div>
        <div
          v-else-if="usesQueryVariableLoader(item) && item.queryError"
          class="text-status-error-text me-4 flex w-0 min-w-full items-center gap-1 text-xs"
          :data-test="`variable-query-error-${item.name}`"
        >
          <OIcon name="error-outline" size="xs" class="shrink-0" />
          <OTruncatedText class="min-w-0 flex-1">{{
            t("dashboard.queryVariable.loadFailedReason", { reason: item.queryError })
          }}</OTruncatedText>
        </div>
      </div>
      <div v-else-if="item.type == 'constant'" class="max-w-[40rem] min-w-37.5">
        <OInput
          v-show="!item.hideOnDashboard"
          class="max-w-37.5!"
          v-model="item.value"
          :label="item.label || item.name"
          label-position="inside"
          readonly
          :data-test="`variable-selector-${item.name}`"
          @update:model-value="onVariablesValueUpdated(Number(index))"
        />
      </div>
      <div v-else-if="item.type == 'textbox'" class="max-w-[40rem] min-w-37.5">
        <OInput
          v-show="!item.hideOnDashboard"
          class="max-w-37.5!"
          :debounce="textboxDebounce"
          v-model="item.value"
          :label="item.label || item.name"
          label-position="inside"
          :data-test="`variable-selector-${item.name}`"
          @update:model-value="onVariablesValueUpdated(Number(index))"
        />
      </div>
      <div v-else-if="item.type == 'date'" class="max-w-[40rem] min-w-37.5">
        <ODate
          v-show="!item.hideOnDashboard"
          class="w-37.5!"
          v-model="item.value"
          :label="item.label || item.name"
          label-position="inside"
          :clearable="!item.readOnly"
          :readonly="item.readOnly === true"
          :data-test="`variable-selector-${item.name}`"
          @update:model-value="onVariablesValueUpdated(Number(index))"
        />
      </div>
      <div v-else-if="item.type == 'custom'" class="max-w-[40rem] min-w-37.5">
        <VariableCustomValueSelector
          v-show="!item.hideOnDashboard"
          v-model="item.value"
          :variableItem="item"
          @update:model-value="onVariablesValueUpdated(Number(index))"
          :data-test="`variable-selector-${item.name}`"
        />
      </div>
      <div v-else-if="item.type == 'dynamic_filters'" class="max-w-max">
        <VariableAdHocValueSelector
          v-model="item.value"
          :variableItem="item"
          @update:model-value="onVariablesValueUpdated(Number(index))"
          :data-test="`variable-selector-${item.name}`"
        />
      </div>
    </div>
    <!-- Add Variable Button -->
    <div v-if="showAddVariableButton">
      <OButton
        variant="outline"
        size="sm"
        @click="openAddVariable"
        data-test="dashboard-add-variable-btn"
        icon-left="add"
      >
        {{ t("dashboard.newVariable") }}
      </OButton>
    </div>
  </div>
</template>

<script lang="ts">
import {
  onMounted,
  onUnmounted,
  ref,
  watch,
  PropType,
  inject,
  computed,
  nextTick,
  defineComponent,
  reactive,
} from "vue";
import { useStore } from "vuex";
import { isEqual } from "lodash-es";
import { useI18nTyped } from "@/types/i18n";
import VariableQueryValueSelector from "./settings/VariableQueryValueSelector.vue";
import VariableCustomValueSelector from "./settings/VariableCustomValueSelector.vue";
import VariableAdHocValueSelector from "./settings/VariableAdHocValueSelector.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OInput from "@/lib/forms/Input/OInput.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import ODate from "@/lib/forms/Date/ODate.vue";
import { isInvalidDate } from "@/utils/date";
import { addLabelGroupToSQlQuery, addLabelsToSQlQuery } from "@/utils/query/sqlUtils";
import { b64EncodeUnicode, generateTraceContext } from "@/utils/zincutils";
import { escapeSqlLiteral, escapeSqlLiteralList } from "@/utils/queryUtils";
import { buildVariablesDependencyGraph } from "@/utils/dashboard/variables/variablesDependencyUtils";
import {
  normalizeVariableSyntax,
  replaceSqlVariablePlaceholders,
  formatDateVariable,
} from "@/utils/dashboard/variables/variablesUtils";
import {
  expandMultiValueFilter,
  getQueryVariableLanguage,
  getQueryVariableMaxRecords,
  isExplicitQuerySelection,
  getQueryVariableQuery,
  isCustomQueryVariable,
  isQueryVariableAllCapped,
  reconcileQueryVariableValue,
  resolveQueryVariableValue,
  resolveSqlOptionColumns,
  substituteQueryVariables,
  toSqlLabelGroup,
  usesQueryVariableLoader,
  type QueryVariableOption,
  type VariableFilterRow,
} from "@/utils/dashboard/variables/queryVariableUtils";
import {
  getQueryVariableErrorMessage,
  loadQueryVariableValues,
  QueryVariableCancelledError,
  runSqlVariableQueryOnStream,
  type SqlVariableQueryRequest,
  type SqlVariableQueryRunner,
} from "@/utils/dashboard/variables/queryVariableLoader";
import useHttpStreaming from "@/composables/useStreamingSearch";
import { SELECT_ALL_VALUE } from "@/utils/dashboard/constants";
import {
  getVariableKey,
  LIVE_COMMIT_DEBOUNCE_MS,
  type VariableRuntimeState,
} from "@/composables/dashboard/useVariablesManager";
import { useVariablesWatcher, variableLog } from "@/composables/dashboard/useVariableDebugger";

// Loaded options carry data labels, not i18n text; the query* fields are the loader's own state.
interface QueryVariableRuntime extends Omit<VariableRuntimeState, "options"> {
  options?: QueryVariableOption[];
  queryError?: string;
  queryCapped?: boolean;
  queryMetricsTruncated?: boolean;
  querySearchColumn?: string;
  querySearch?: { text: string; options: QueryVariableOption[] };
}

export default defineComponent({
  name: "VariablesValueSelector",
  props: {
    selectedTimeDate: {
      type: Object as PropType<any>,
      required: false,
    },
    variablesConfig: {
      type: Object as PropType<any>,
      required: false,
    },
    initialVariableValues: {
      type: Object as PropType<any>,
      required: false,
    },
    showDynamicFilters: {
      type: Boolean,
      default: false,
    },
    // Props for scoped variables
    scope: {
      type: String as PropType<"global" | "tabs" | "panels">,
      default: "global",
    },
    tabId: {
      type: String,
      default: undefined,
    },
    panelId: {
      type: String,
      default: undefined,
    },
    variablesManager: {
      type: Object as PropType<any>,
      default: undefined,
    },
    // When true, shows all visible variables (global + tab + panel) for the given context
    showAllVisible: {
      type: Boolean,
      default: false,
    },
    showAddVariableButton: {
      type: Boolean,
      default: false,
    },
  },
  emits: ["variablesData", "openAddVariable"],
  components: {
    VariableQueryValueSelector,
    VariableAdHocValueSelector,
    VariableCustomValueSelector,
    OButton,
    OInput,
    OIcon,
    OTruncatedText,
    ODate,
  },
  setup(props: any, { emit }) {
    const store = useStore();
    const { t } = useI18nTyped();
    // Alias preserves the same prop reference for in-place mutation.
    const initialVariableValuesModel = computed(() => props.initialVariableValues);
    // Try to inject variablesManager from parent (for backward compatibility)
    const injectedManager = inject<any>("variablesManager", undefined);
    const manager = props.variablesManager || injectedManager;

    // Determine if we're using the new manager-based approach
    const useManager = !!manager;

    const textboxDebounce = computed(() =>
      manager?.isLiveMode?.value ? LIVE_COMMIT_DEBOUNCE_MS : 1000,
    );

    // Computed property to get filtered variables from manager
    const managerVariables = computed(() => {
      if (!useManager) return [];

      let variables: any[] = [];

      // If showAllVisible is true, return all visible variables for this context
      // This includes global + tab + panel variables
      if (props.showAllVisible) {
        variables = manager.getAllVisibleVariables(props.tabId, props.panelId) || [];
      } else {
        // Otherwise, return only variables from the specified scope
        const scopeKey = props.scope;

        if (scopeKey === "global") {
          variables = manager.variablesData.global || [];
        } else if (scopeKey === "tabs" && props.tabId) {
          variables = manager.variablesData.tabs[props.tabId] || [];
        } else if (scopeKey === "panels" && props.panelId) {
          variables = manager.variablesData.panels[props.panelId] || [];
        }
      }

      // Sort: dynamic filters should always appear at the end
      const dynamicFilters = variables.filter((v) => v.type === "dynamic_filters");
      const otherVariables = variables.filter((v) => v.type !== "dynamic_filters");

      return [...otherVariables, ...dynamicFilters];
    });

    // variables data derived from the variables config list
    const variablesData: any = reactive({
      isVariablesLoading: false,
      values: [],
    });

    // Cached lookup map for resolveVariableValue — rebuilt only when the reactive
    // sources (global/tab/current-scope variable values) actually change.
    // Avoids iterating all variable arrays on every stream/field resolution call.
    const resolvedVarLookup = computed((): Record<string, any> => {
      const lookup: Record<string, any> = {};
      if (useManager && manager) {
        (manager.variablesData.global || []).forEach((v: any) => {
          lookup[v.name] = v.value;
        });
        if (props.tabId && manager.variablesData.tabs?.[props.tabId]) {
          manager.variablesData.tabs[props.tabId].forEach((v: any) => {
            lookup[v.name] = v.value;
          });
        }
        variablesData.values.forEach((v: any) => {
          lookup[v.name] = v.value;
        });
      } else {
        variablesData.values.forEach((v: any) => {
          lookup[v.name] = v.value;
        });
      }
      return lookup;
    });

    // ================== FOR DEBUGGING PURPOSES ONLY ==================
    useVariablesWatcher(variablesData);
    // ================== [END] FOR DEBUGGING PURPOSES ONLY ==================

    // variables dependency graph
    let variablesDependencyGraph: any = {};

    // track old variables data
    const oldVariablesData: any = {};

    // currently executing promise
    const currentlyExecutingPromises: any = {};

    // Flag to track initial load
    // const isInitialLoad = ref(true);

    const traceIdMapper = ref<{ [key: string]: string[] }>({});
    const variableFirstResponseProcessed = ref<{ [key: string]: boolean }>({});

    // ------------- Start HTTP2/Streaming Implementation -------------
    const { fetchQueryDataWithHttpStream, cancelStreamQueryBasedOnRequestId } = useHttpStreaming();

    // Utility functions
    const addTraceId = (field: string, traceId: string) => {
      if (!traceIdMapper.value[field]) {
        traceIdMapper.value[field] = [];
      }
      traceIdMapper.value[field].push(traceId);
    };

    const removeTraceId = (field: string, traceId: string) => {
      if (traceIdMapper.value[field]) {
        traceIdMapper.value[field] = traceIdMapper.value[field].filter((id) => id !== traceId);
      }
    };

    const cancelTraceId = (field: string) => {
      const traceIds = traceIdMapper.value[field];
      if (traceIds && traceIds.length > 0) {
        traceIds.forEach((traceId) => {
          cancelStreamQueryBasedOnRequestId({
            trace_id: traceId,
            org_id: store?.state?.selectedOrganization?.identifier,
          });
        });

        // Clear the trace IDs after cancellation
        traceIdMapper.value[field] = [];
      }
    };

    let isUnmounted = false;

    // onUnmounted want to cancel the values api call for all http2, and streaming
    onUnmounted(() => {
      isUnmounted = true;
      // Cancel all active trace IDs for all variables
      Object.keys(traceIdMapper.value).forEach((field) => {
        cancelTraceId(field);
      });

      // Clean up any in-flight promises to prevent memory leaks
      rejectAllPromises();
      Object.keys(currentlyExecutingPromises).forEach((key) => {
        currentlyExecutingPromises[key] = null;
      });

      // A cancelled stream may never call back, and a variable left loading is never fetched again.
      variablesData.values.forEach((v: any) => {
        if (v.isLoading && !v.isVariablePartialLoaded) v.isLoading = false;
      });
    });

    // A load that ended without a stream still running counts as finished, so it never holds panels back.
    const markLoadEnded = (variableObject: any) => {
      // Unmounting released this load, and a late callback must not touch the next selector's load.
      if (isUnmounted) return;
      if (traceIdMapper.value[variableObject.name]?.length) return;
      variableObject.isLoading = false;
      variableObject.isVariableLoadingPending = false;
      if (!useManager || !manager || variableObject.isVariablePartialLoaded) return;
      variableObject.isVariablePartialLoaded = true;
      manager.onVariablePartiallyLoaded(
        getVariableKey(
          variableObject.name,
          variableObject.scope || "global",
          variableObject.tabId,
          variableObject.panelId,
        ),
      );
    };

    const handleSearchClose = (payload: any, response: any, variableObject: any) => {
      variableObject.isLoading = false;
      variableObject.isVariableLoadingPending = false;

      const errorCodes = [1001, 1006, 1010, 1011, 1012, 1013];
      if (errorCodes.includes(response.code)) {
        handleSearchError(
          payload,
          {
            content: {
              message: "WebSocket connection terminated unexpectedly",
              trace_id: payload.traceId,
              code: response.code,
              error_details: response.error_details,
            },
            type: "error",
          },
          variableObject,
        );
      }

      removeTraceId(variableObject.name, payload.traceId);
      markLoadEnded(variableObject);
    };

    const handleSearchError = (request: any, err: any, variableObject: any) => {
      variableObject.isLoading = false;
      variableObject.isVariableLoadingPending = false;
      resetVariableState(variableObject);
      removeTraceId(variableObject.name, request.traceId);

      // Mark as done on error so manager's isLoading resolves and panels are not blocked
      if (!isUnmounted && !variableObject.isVariablePartialLoaded) {
        variableObject.isVariablePartialLoaded = true;
        if (useManager && manager) {
          const variableKey = getVariableKey(
            variableObject.name,
            variableObject.scope || "global",
            variableObject.tabId,
            variableObject.panelId,
          );
          manager.onVariablePartiallyLoaded(variableKey);
        }
      }
    };

    const handleSearchReset = (data: any) => {
      const variableObject = variablesData.values.find(
        (v: any) => v.query_data?.field === data.queryReq?.fields[0],
      );

      if (variableObject) {
        variableObject.isLoading = true;
        variableFirstResponseProcessed.value[variableObject.name] = false;

        fetchFieldValuesWithWebsocket(variableObject, data.queryReq.query_context);
      }
    };

    const isEmptyValue = (value: any) =>
      value === null || value === undefined || (Array.isArray(value) && value.length === 0);

    const selectQueryValuesValue = (variableObject: any) => {
      if (oldVariablesData[variableObject.name] !== undefined) {
        variableLog(
          variableObject.name,
          `Old values before processing: ${JSON.stringify(oldVariablesData[variableObject.name])}`,
        );

        const oldValues = Array.isArray(oldVariablesData[variableObject.name])
          ? oldVariablesData[variableObject.name]
          : [oldVariablesData[variableObject.name]];

        handleQueryValuesLogic(variableObject, oldValues);
        return;
      }

      variableLog(variableObject.name, `Old values not found - keeping existing value if set`);

      if (!isEmptyValue(variableObject.value)) return;

      // Don't auto-select a blank option as default. Find the first non-blank option.
      const firstNonBlankOption = variableObject.options.find(
        (opt: any) => opt.value !== "" && opt.label !== "<blank>",
      );
      if (firstNonBlankOption) {
        variableObject.value = variableObject.multiSelect
          ? [firstNonBlankOption.value]
          : firstNonBlankOption.value;
      } else {
        variableObject.value = variableObject.multiSelect ? [] : null;
      }
    };

    const handleSearchResponse = (payload: any, response: any, variableObject: any) => {
      variableLog(variableObject.name, `Received response...`);

      if (!variableObject) {
        return;
      }

      // Check if this operation was cancelled before processing
      if (currentlyExecutingPromises[variableObject.name] === null) {
        removeTraceId(variableObject.name, payload.traceId);
        markLoadEnded(variableObject);
        return;
      }

      if (response.type === "cancel_response") {
        removeTraceId(variableObject.name, response.content.trace_id);
        markLoadEnded(variableObject);
        return;
      }

      // Handle completion
      if (
        (response.type === "event_progress" && response.content.percent === 100) ||
        response.type === "end"
      ) {
        // A cached query streams its empty newest delta first, which settled the value before any rows arrived.
        if (isEmptyValue(variableObject.value) && variableObject.options?.length) {
          selectQueryValuesValue(variableObject);
        }

        // Mark as partially loaded
        variableObject.isVariablePartialLoaded = true;

        // Only notify manager and trigger children if the value actually changed
        // Check if value changed by comparing with oldVariablesData
        const previousValue = oldVariablesData[variableObject.name];
        const currentValue = variableObject.value;
        const valueChanged =
          Array.isArray(previousValue) && Array.isArray(currentValue)
            ? JSON.stringify(previousValue) !== JSON.stringify(currentValue)
            : previousValue !== currentValue;

        if (valueChanged) {
          // Update oldVariablesData
          oldVariablesData[variableObject.name] = currentValue;
        }

        // Notified on COMPLETION, not on a changed value: an all-sentinel parent
        // holds `_o2_all_` across its own fetch, so gating this left its children
        // never triggered and their pickers permanently empty.
        if (useManager && manager) {
          const variableKey = getVariableKey(
            variableObject.name,
            variableObject.scope || "global",
            variableObject.tabId,
            variableObject.panelId,
          );
          manager.onVariablePartiallyLoaded(variableKey);
        }

        finalizeVariableLoading(variableObject, true);
        emitVariablesData();
        return;
      }
      try {
        if (
          response.content?.results?.hits &&
          (response.type === "search_response" || response.type === "search_response_hits")
        ) {
          // variableObject.isVariablePartialLoaded = true;

          const hits = response.content.results.hits;

          // Resolve field name for searching in response
          const resolvedFieldName = resolveVariableValue(variableObject.query_data.field);

          const fieldHit = hits.find((field: any) => field.field === resolvedFieldName);

          variableLog(
            variableObject.name,
            `Processing response... ${JSON.stringify(fieldHit?.values?.length)}`,
          );
          if (fieldHit) {
            // Initialize options array if it doesn't exist
            if (!Array.isArray(variableObject.options)) {
              variableObject.options = [];
            }

            const isFirstResponse = variableObject.isVariablePartialLoaded === false;

            variableLog(
              variableObject.name,
              `Is first response: ${JSON.stringify(isFirstResponse)}`,
            );

            // Process the first response
            // Filter out only undefined values (keep null and empty strings)
            const newOptions = fieldHit.values
              .filter((value: any) => value.zo_sql_key !== undefined)
              .map((value: any) => ({
                label: value.zo_sql_key !== "" ? value.zo_sql_key.toString() : "<blank>",
                value: value.zo_sql_key.toString(),
              }));
            // For first response or subsequent responses, merge with existing options and keep selected values
            if (isFirstResponse) {
              // Add missing selected values to newOptions
              if (variableObject.multiSelect && Array.isArray(variableObject.value)) {
                variableObject.value.forEach((val: string) => {
                  if (
                    !newOptions.some((opt: any) => opt.value === val) &&
                    val !== SELECT_ALL_VALUE
                  ) {
                    newOptions.push({
                      label: val,
                      value: val,
                    });
                  }
                });
              } else if (!variableObject.multiSelect && variableObject.value !== null) {
                if (
                  !newOptions.some((opt: any) => opt.value === variableObject.value) &&
                  variableObject.value !== SELECT_ALL_VALUE
                ) {
                  newOptions.push({
                    label: variableObject.value,
                    value: variableObject.value,
                  });
                }
              }
              variableObject.options = newOptions;
            } else {
              // For subsequent responses, merge with existing options
              variableObject.options = [...newOptions, ...variableObject.options];
            }
            // Remove duplicates
            variableObject.options = variableObject.options.filter(
              (option: any, index: number, self: any[]) =>
                index === self.findIndex((o) => o.value === option.value),
            );
            // Sort options
            variableObject.options.sort((a: any, b: any) => a.label.localeCompare(b.label));

            variableLog(
              variableObject.name,
              `Received options being set: ${JSON.stringify(variableObject.options)}`,
            );

            const originalValue = JSON.parse(JSON.stringify(variableObject.value));

            if (isFirstResponse) {
              selectQueryValuesValue(variableObject);

              const hasValueChanged =
                Array.isArray(originalValue) && Array.isArray(variableObject.value)
                  ? JSON.stringify(originalValue) !== JSON.stringify(variableObject.value)
                  : originalValue !== variableObject.value;

              // Mark as partially loaded
              variableObject.isVariablePartialLoaded = true;

              // Notify manager and trigger children if value changed
              // This includes both valid values AND null values (no data found)
              // Children need to be notified even when parent gets null so they can be set to null too
              if (hasValueChanged) {
                // Update oldVariablesData ONLY when value changes
                // This prevents duplicate child loads when value hasn't actually changed
                oldVariablesData[variableObject.name] = variableObject.value;
              }

              // Same completion-not-change rule as the streaming path above: an
              // all-sentinel parent never changes value, and its children would
              // otherwise never be told the options had arrived.
              if (useManager && manager) {
                const variableKey = getVariableKey(
                  variableObject.name,
                  variableObject.scope || "global",
                  variableObject.tabId,
                  variableObject.panelId,
                );
                manager.onVariablePartiallyLoaded(variableKey);
              } else if (hasValueChanged) {
                // Only use legacy child loading if not using manager
                finalizePartialVariableLoading(variableObject, true);
              }
            }
          } else {
            // No field hit found. If this is the first response, reset the variable.
            if (variableObject.isVariablePartialLoaded === false) {
              resetVariableState(variableObject);
              variableObject.isVariablePartialLoaded = true;
            }
          }
        }
      } catch (error) {
        resetVariableState(variableObject);
        variableObject.isLoading = false;
        variableObject.isVariablePartialLoaded = true;
        variableObject.isVariableLoadingPending = false;
      }

      // Only emit data updates, don't modify loading states here
      emitVariablesData();
    };

    const initializeStreamingConnection = (payload: any, variableObject: any): any => {
      // Use HTTP2/streaming for all dashboard variable values

      fetchQueryDataWithHttpStream(payload, {
        data: (p: any, r: any) => handleSearchResponse(p, r, variableObject),
        error: (p: any, r: any) => handleSearchError(p, r, variableObject),
        complete: (p: any, r: any) => handleSearchClose(p, r, variableObject),
        reset: handleSearchReset,
      });
    };
    // Helper function to resolve variable references in a string.
    // Uses the cached resolvedVarLookup computed (scope precedence: global → tab → current).
    const resolveVariableValue = (value: string): string => {
      if (!value || typeof value !== "string") return value ?? "";

      const varLookup = resolvedVarLookup.value;

      // Replace all variable references ($variableName and {{variableName}}) with their resolved values.
      // Using replace callback avoids regex exec loop risks and handles
      // special replacement patterns ($1, $&, etc.) safely.
      return value.replace(
        /(?:\$\{\s*([a-zA-Z0-9_-]+)\s*(?::\s*[a-zA-Z]+\s*)?\})|(?:\$([a-zA-Z0-9_-]+))|(?:\{\{\s*([a-zA-Z0-9_-]+)\s*(?::\s*[a-zA-Z]+\s*)?\}\})/g,
        (fullMatch, dollarBraceVarName, dollarVarName, mustacheVarName) => {
          const varName = dollarBraceVarName || dollarVarName || mustacheVarName;
          if (varName in varLookup) {
            let varValue = varLookup[varName];

            // Handle array values (multi-select)
            // Stream and field must be single tokens, use first element only
            if (Array.isArray(varValue)) {
              varValue = String(varValue[0] ?? "");
            }

            return varValue ?? "";
          }

          // Keep original reference if variable not found
          return fullMatch;
        },
      );
    };

    const fetchFieldValuesWithWebsocket = (variableObject: any, queryContext: string) => {
      if (!variableObject?.query_data?.field) {
        return;
      }

      const startTime = props.selectedTimeDate?.start_time?.getTime();
      const endTime = props.selectedTimeDate?.end_time?.getTime();

      if (!startTime || !endTime) {
        // console.error("Invalid time range");
        return;
      }

      // Check if this operation was cancelled before proceeding
      if (currentlyExecutingPromises[variableObject.name] === null) {
        markLoadEnded(variableObject);
        return;
      }

      // Set loading state before initiating WebSocket
      variableObject.isLoading = true;
      variableObject.isVariableLoadingPending = true;

      // Reset first response flag when starting a new fetch
      variableFirstResponseProcessed.value[variableObject.name] = false;

      // Resolve variable references in stream and field
      const resolvedStream = resolveVariableValue(variableObject.query_data.stream);
      const resolvedField = resolveVariableValue(variableObject.query_data.field);

      const payload = {
        fields: [resolvedField],
        size: variableObject.query_data.max_record_size || 10,
        no_count: true,
        start_time: startTime,
        end_time: endTime,
        stream_name: resolvedStream,
        stream_type: variableObject.query_data.stream_type || "logs",
        use_cache: (window as any).use_cache ?? true,
        sql: queryContext || "",
      };

      const wsPayload = {
        queryReq: payload,
        type: "values",
        isPagination: false,
        traceId: generateTraceContext().traceId,
        org_id: store.state.selectedOrganization.identifier,
        meta: payload,
      };
      try {
        // Log the payload and trace id for debugging
        // Start new streaming connection
        initializeStreamingConnection(wsPayload, variableObject);
        addTraceId(variableObject.name, wsPayload.traceId);
      } catch (error) {
        markLoadEnded(variableObject);
      }
    };

    // ------------- End WebSocket Implementation -------------

    // Latest load per query variable; a response that lands after a newer request is dropped.
    const queryVariableRequestIds: Record<string, number> = {};
    // A newer load or closing the selector aborts the PromQL requests a load still has open.
    const queryVariableAborts: Record<string, AbortController> = {};
    // Variables whose latest load is a time-range reload, which a newer range must restart.
    const timeRangeReloads = new Set<string>();

    const getVariablesForSubstitution = () =>
      useManager && manager
        ? manager.getAllVisibleVariables(props.tabId, props.panelId) || variablesData.values
        : variablesData.values;

    const runSqlForVariable =
      (variableObject: QueryVariableRuntime) => (request: SqlVariableQueryRequest) => {
        const { traceId } = generateTraceContext();
        addTraceId(variableObject.name, traceId);
        return runSqlVariableQueryOnStream(fetchQueryDataWithHttpStream, {
          ...request,
          orgId: store.state.selectedOrganization.identifier,
          traceId,
        }).finally(() => removeTraceId(variableObject.name, traceId));
      };

    const queryVariableLoadParams = (
      variableObject: QueryVariableRuntime,
      startTime: number,
      endTime: number,
      runSql: SqlVariableQueryRunner,
    ) => {
      const language = getQueryVariableLanguage(variableObject);
      return {
        query: substituteQueryVariables(
          getQueryVariableQuery(variableObject),
          getVariablesForSubstitution(),
          language,
        ),
        language,
        streamType: variableObject.query_data?.stream_type,
        valueField: variableObject.query_data?.value_field,
        labelField: variableObject.query_data?.label_field,
        maxRecords: getQueryVariableMaxRecords(variableObject),
        startTime,
        endTime,
        orgId: store.state.selectedOrganization.identifier,
        runSql,
      };
    };

    // The user's own pick per query variable, kept while a time range drops some of it so a later range can restore it.
    const pinnedQuerySelections: Record<string, unknown> = {};

    const reconcileForTimeRange = (
      variableObject: QueryVariableRuntime,
      options: QueryVariableOption[],
    ) => {
      const { name } = variableObject;
      const intended = pinnedQuerySelections[name] ?? variableObject.value;
      const reconciled = reconcileQueryVariableValue(
        { ...variableObject, value: intended },
        options,
      );
      if (isExplicitQuerySelection(intended) && !isEqual(reconciled, intended))
        pinnedQuerySelections[name] = intended;
      else delete pinnedQuerySelections[name];
      return reconciled;
    };

    const applyQueryVariableOptions = (
      variableObject: QueryVariableRuntime,
      options: QueryVariableOption[],
      pruneStale: boolean,
    ) => {
      const newOptions = options.map((option) => ({ ...option }));
      const originalValue = JSON.parse(JSON.stringify(variableObject.value ?? null));
      const originalResolved = resolveQueryVariableValue(variableObject);
      // A custom pick that arrives before any options (URL, reload) is checked like a time-range change, so both paths agree.
      const reconciles =
        isCustomQueryVariable(variableObject) &&
        (pruneStale ||
          (!variableObject.options?.length && isExplicitQuerySelection(variableObject.value)));
      if (reconciles) {
        variableObject.options = newOptions;
        variableObject.value = reconcileForTimeRange(variableObject, newOptions);
      } else {
        delete pinnedQuerySelections[variableObject.name];
        const selected = Array.isArray(variableObject.value)
          ? variableObject.value
          : variableObject.value !== null && variableObject.value !== undefined
            ? [variableObject.value]
            : [];
        selected.forEach((value: string) => {
          if (value === SELECT_ALL_VALUE || newOptions.some((option) => option.value === value))
            return;
          newOptions.push({ label: value, value });
        });
        variableObject.options = newOptions;
        selectQueryValuesValue(variableObject);
      }
      const hasValueChanged =
        JSON.stringify(originalValue) !== JSON.stringify(variableObject.value ?? null);

      variableObject.isVariablePartialLoaded = true;
      if (useManager && manager) {
        if (hasValueChanged) oldVariablesData[variableObject.name] = variableObject.value;
        manager.onVariablePartiallyLoaded(
          getVariableKey(
            variableObject.name,
            variableObject.scope || "global",
            variableObject.tabId,
            variableObject.panelId,
          ),
        );
      } else {
        void finalizePartialVariableLoading(variableObject, true, hasValueChanged);
      }
      finalizeVariableLoading(variableObject, true);
      // Panels may already have run with the old value, so a dropped value or a new "All" list has to reach them too.
      const hasResolvedChanged =
        hasValueChanged || !isEqual(originalResolved, resolveQueryVariableValue(variableObject));
      if (reconciles && hasResolvedChanged && useManager && manager?.commitWhenSettled) {
        manager.commitWhenSettled([
          getVariableKey(
            variableObject.name,
            variableObject.scope || "global",
            variableObject.tabId,
            variableObject.panelId,
          ),
        ]);
      }
      emitVariablesData();
    };

    // A failed load keeps the last good options and still counts as finished, so panels are never held.
    const endFailedQueryVariableLoad = (variableObject: QueryVariableRuntime) => {
      currentlyExecutingPromises[variableObject.name] = null;
      variableObject.isLoading = false;
      variableObject.isVariableLoadingPending = false;
      if (!variableObject.isVariablePartialLoaded) {
        variableObject.isVariablePartialLoaded = true;
        if (useManager && manager) {
          manager.onVariablePartiallyLoaded(
            getVariableKey(
              variableObject.name,
              variableObject.scope || "global",
              variableObject.tabId,
              variableObject.panelId,
            ),
          );
        }
      }
      emitVariablesData();
    };

    const fetchQueryVariableOptions = async (
      variableObject: QueryVariableRuntime,
      { pruneStale = false, onSettled }: { pruneStale?: boolean; onSettled?: () => void } = {},
    ) => {
      const { name } = variableObject;
      const startTime = props.selectedTimeDate?.start_time?.getTime();
      const endTime = props.selectedTimeDate?.end_time?.getTime();
      if (!startTime || !endTime || (!pruneStale && currentlyExecutingPromises[name] === null)) {
        markLoadEnded(variableObject);
        onSettled?.();
        return;
      }

      const requestId = (queryVariableRequestIds[name] ?? 0) + 1;
      queryVariableRequestIds[name] = requestId;
      queryVariableAborts[name]?.abort();
      const controller = new AbortController();
      queryVariableAborts[name] = controller;
      const isStale = () => isUnmounted || queryVariableRequestIds[name] !== requestId;
      if (pruneStale) timeRangeReloads.add(name);
      else timeRangeReloads.delete(name);
      variableObject.isLoading = true;
      variableObject.isVariableLoadingPending = true;

      try {
        const params = {
          ...queryVariableLoadParams(
            variableObject,
            startTime,
            endTime,
            runSqlForVariable(variableObject),
          ),
          signal: controller.signal,
        };
        const result = await loadQueryVariableValues(params);
        if (isStale()) return;
        timeRangeReloads.delete(name);
        variableObject.queryError = undefined;
        variableObject.queryCapped = result.capped;
        variableObject.queryMetricsTruncated = result.metricsTruncated;
        variableObject.querySearchColumn = resolveSqlOptionColumns(
          result.columns,
          params.valueField,
          params.labelField,
        )?.labelColumn;
        applyQueryVariableOptions(variableObject, result.options, pruneStale);
        onSettled?.();
      } catch (error) {
        if (isStale()) return;
        timeRangeReloads.delete(name);
        if (!(error instanceof QueryVariableCancelledError)) {
          variableObject.queryError = getQueryVariableErrorMessage(error);
          variableLog(name, `Query variable failed: ${variableObject.queryError}`);
        }
        endFailedQueryVariableLoad(variableObject);
        onSettled?.();
      }
    };

    // Search streams are tracked apart from loads, so typing never cancels a reload.
    const querySearchTraces: Record<string, string> = {};
    const querySearchIds: Record<string, number> = {};
    const querySearchAborts: Record<string, AbortController> = {};

    const cancelQuerySearch = (name: string) => {
      querySearchAborts[name]?.abort();
      delete querySearchAborts[name];
      const traceId = querySearchTraces[name];
      if (!traceId) return;
      delete querySearchTraces[name];
      cancelStreamQueryBasedOnRequestId({
        trace_id: traceId,
        org_id: store.state.selectedOrganization.identifier,
      });
    };

    const runSqlForSearch = (name: string) => (request: SqlVariableQueryRequest) => {
      const { traceId } = generateTraceContext();
      querySearchTraces[name] = traceId;
      return runSqlVariableQueryOnStream(fetchQueryDataWithHttpStream, {
        ...request,
        orgId: store.state.selectedOrganization.identifier,
        traceId,
      }).finally(() => {
        if (querySearchTraces[name] === traceId) delete querySearchTraces[name];
      });
    };

    onUnmounted(() => {
      new Set([...Object.keys(querySearchTraces), ...Object.keys(querySearchAborts)]).forEach(
        cancelQuerySearch,
      );
      Object.values(queryVariableAborts).forEach((controller) => controller.abort());
    });

    // Typed text asks the server as a Query Values search does; the answer only feeds the open list.
    const searchQueryVariableOptions = async (
      variableObject: QueryVariableRuntime,
      text: string,
    ) => {
      const { name } = variableObject;
      cancelQuerySearch(name);
      const searchId = (querySearchIds[name] ?? 0) + 1;
      querySearchIds[name] = searchId;
      const startTime = props.selectedTimeDate?.start_time?.getTime();
      const endTime = props.selectedTimeDate?.end_time?.getTime();
      if (!text || !startTime || !endTime) {
        delete variableObject.querySearch;
        return;
      }
      const controller = new AbortController();
      querySearchAborts[name] = controller;
      try {
        const result = await loadQueryVariableValues({
          ...queryVariableLoadParams(variableObject, startTime, endTime, runSqlForSearch(name)),
          search: text,
          searchColumn: variableObject.querySearchColumn,
          signal: controller.signal,
        });
        if (isUnmounted || querySearchIds[name] !== searchId) return;
        // Picked options stay in the list so their chips keep their labels while searching.
        const found = new Set(result.options.map((option) => option.value));
        const picked = new Set([variableObject.value].flat());
        const kept = (variableObject.options ?? []).filter(
          (option) => picked.has(option.value) && !found.has(option.value),
        );
        variableObject.querySearch = { text, options: [...result.options, ...kept] };
      } catch {
        // A failed search leaves the loaded list in place.
      }
    };

    // A new time range reloads custom query variables like a fresh load, parents before the children that read them.
    const reloadQueryVariablesForTimeRange = () => {
      if (!useManager || !manager || isUnmounted) return;
      const isReloading = (v: QueryVariableRuntime) => timeRangeReloads.has(v.name);
      const inFlight: QueryVariableRuntime[] = variablesData.values.filter(
        (v: QueryVariableRuntime) => isCustomQueryVariable(v) && v.isLoading && !isReloading(v),
      );
      inFlight.forEach((v) => void fetchQueryVariableOptions(v));

      const targets: QueryVariableRuntime[] = variablesData.values.filter(
        (v: QueryVariableRuntime) =>
          isCustomQueryVariable(v) &&
          v.isVariablePartialLoaded &&
          (!v.isVariableLoadingPending || isReloading(v)),
      );
      const pending = new Set<string>(targets.map((v) => v.name));
      const parentsOf = (v: QueryVariableRuntime): string[] =>
        variablesDependencyGraph[v.name]?.parentVariables ?? [];
      const startReady = () => {
        targets.forEach((v) => {
          if (!pending.has(v.name) || parentsOf(v).some((parent) => pending.has(parent))) return;
          pending.delete(v.name);
          // The manager already reloads a child whose parent value changed.
          if ((v.isVariableLoadingPending && !isReloading(v)) || !v.isVariablePartialLoaded) {
            startReady();
            return;
          }
          void fetchQueryVariableOptions(v, { pruneStale: true, onSettled: startReady });
        });
      };
      startReady();
    };

    watch(
      () => [
        props.selectedTimeDate?.start_time?.getTime?.(),
        props.selectedTimeDate?.end_time?.getTime?.(),
      ],
      ([start, end], [prevStart, prevEnd]) => {
        if (!start || !end) return;
        // The first valid range starts the loads checkAndLoadPendingVariables held back.
        if (!prevStart || !prevEnd) {
          checkAndLoadPendingVariables();
          return;
        }
        if (start === prevStart && end === prevEnd) return;
        reloadQueryVariablesForTimeRange();
      },
    );

    // reset variables data
    // it will executed once on mount
    const resetVariablesData = () => {
      variablesData.isVariablesLoading = false;
      variablesData.values = [];
    };

    const initializeVariablesData = () => {
      // reset the values
      resetVariablesData();

      // check if variables config list is not empty
      if (!props?.variablesConfig) {
        return;
      }

      // make list of variables using variables config list
      // set initial variables values from props
      props?.variablesConfig?.list?.forEach((item: any) => {
        let initialValue =
          item.type == "dynamic_filters"
            ? (JSON.parse(
                decodeURIComponent(
                  // if initial value is not exist, use the default value : %5B%5D(which is [] in base64)
                  props.initialVariableValues?.value[item.name] ?? "%5B%5D",
                ),
              ) ?? [])
            : (props.initialVariableValues?.value[item.name] ?? null);

        // Handle multiSelect initialization
        if (item.multiSelect) {
          // If initialValue is not an array, convert it to array
          initialValue =
            initialValue !== null && initialValue !== undefined
              ? Array.isArray(initialValue)
                ? initialValue
                : [initialValue]
              : [];
        }

        const variableData = {
          ...item,
          // isLoading is used to check that currently, if the variable is loading(it is used to show the loading icon)
          isLoading: false,
          // isVariableLoadingPending is used to check that variable loading is pending
          // if parent variable is not loaded or it's value is changed, isVariableLoadingPending will be true
          isVariableLoadingPending: false,
          isVariablePartialLoaded: true,
          // Initialize options array for all variables; a custom query variable's come only from its query
          options: isCustomQueryVariable(item) ? [] : item.options || [],
        };

        variableLog(
          variableData.name,
          `Initializing with initial value: ${JSON.stringify(initialValue)} and object ${JSON.stringify(variableData)}`,
        );

        // Set custom values immediately if they exist and no URL value is present
        if (
          item.type === "query_values" &&
          item.selectAllValueForMultiSelect === "custom" &&
          item.customMultiSelectValue?.length > 0 &&
          ((Array.isArray(initialValue) && initialValue.length === 0) || !initialValue) // Only set custom value if no URL value exists
        ) {
          variableData.value = item.multiSelect
            ? item.customMultiSelectValue
            : item.customMultiSelectValue[0];
        } else if (
          item.type === "query_values" &&
          item.selectAllValueForMultiSelect === "all" &&
          ((Array.isArray(initialValue) && initialValue.length === 0) || !initialValue)
        ) {
          variableData.value = item.multiSelect ? [SELECT_ALL_VALUE] : SELECT_ALL_VALUE;
        } else if (item.type === "custom") {
          // For custom type variables, honor the per-option default (the "Default"
          // checkbox in variable settings, stored as `option.selected`) if no initial value
          if (
            initialValue !== null &&
            initialValue !== undefined &&
            (Array.isArray(initialValue) ? initialValue.length > 0 : true)
          ) {
            // Use initial value if it exists
            variableData.value = initialValue;
          } else if (variableData.options && variableData.options.length > 0) {
            // Collect options explicitly marked as default
            const defaultOptionValues = variableData.options
              .filter((option: any) => option.selected)
              .map((option: any) => option.value);

            if (item.multiSelect) {
              // Use all default-marked options, fall back to first option
              variableData.value =
                defaultOptionValues.length > 0
                  ? defaultOptionValues
                  : [variableData.options[0].value];
            } else {
              // Use the default-marked option, fall back to first option
              variableData.value =
                defaultOptionValues.length > 0
                  ? defaultOptionValues[0]
                  : variableData.options[0].value;
            }
          } else {
            // No options available, set to null/empty array
            variableData.value = item.multiSelect ? [] : null;
          }
        } else if (item.type != "constant") {
          // for textbox/date type variable, if initial value is not exist, use the default value
          if (item.type == "textbox" || item.type == "date") {
            variableData.value = initialValue ?? variableData.value;
          } else {
            // use the initial value
            variableData.value = initialValue;
          }
        }

        variableLog(
          variableData.name,
          `Final value after initialization: ${JSON.stringify(variableData)}`,
        );

        // push the variable to the list
        variablesData.values.push(variableData);

        // set old variables data - use the actual value that was set (which might be custom value, not just initialValue)
        oldVariablesData[item.name] =
          variableData.value !== undefined ? variableData.value : initialValue;

        variableLog(
          variableData.name,
          `Old Values after initialization: ${JSON.stringify(oldVariablesData)}`,
        );
      });

      // if showDynamicFilters is true, add the Dynamic filters variable
      if (props.showDynamicFilters) {
        // get the initial value
        // need to decode the initial value from base64
        const initialValue =
          JSON.parse(
            decodeURIComponent(
              // if initial value is not exist, use the default value : %5B%5D(which is [] in base64)
              props.initialVariableValues?.value["Dynamic filters"] ?? "%5B%5D",
            ),
          ) ?? [];

        // push the variable to the list
        variablesData.values.push({
          name: "Dynamic filters",
          type: "dynamic_filters",
          label: t("dashboard.dashboards.dynamicFilters"),
          value: initialValue,
          isLoading: false,
          isVariableLoadingPending: false,
          isVariablePartialLoaded: true,
          options: [],
        });

        // set old variables data
        oldVariablesData["Dynamic filters"] = initialValue;
      }

      // need to build variables dependency graph on variables config list change
      variablesDependencyGraph = buildVariablesDependencyGraph(variablesData.values);
    };

    const rejectAllPromises = () => {
      Object.keys(currentlyExecutingPromises).forEach((key) => {
        if (currentlyExecutingPromises[key]) {
          variableLog(
            key,
            `Rejecting currently executing promise: ${currentlyExecutingPromises[key]}`,
          );
          currentlyExecutingPromises[key](false);
        }
      });
    };

    // Sync manager variables to local state when using manager
    const syncManagerVariablesToLocal = () => {
      if (!useManager) return;

      const managedVars = managerVariables.value;
      if (!managedVars || managedVars.length === 0) {
        variablesData.values = [];
        return;
      }

      variablesData.values = managedVars;

      // REBUILD dependency graph from updated variables
      // This is needed for the logic below (isChildVariable) and other component functions
      variablesDependencyGraph = buildVariablesDependencyGraph(variablesData.values);

      // Synchronize oldVariablesData with current manager state
      // This is critical for child variables that get reset by the manager
      // When a parent changes, manager resets children to [] or null
      // We must update oldVariablesData so handleQueryValuesLogic doesn't restore old values
      managedVars.forEach((v: any) => {
        const oldValue = oldVariablesData[v.name];
        const currentValue = v.value;

        // Check if variable has custom or "all" default selection configured
        const hasCustomOrAllDefault =
          v.selectAllValueForMultiSelect === "custom" || v.selectAllValueForMultiSelect === "all";

        // CRITICAL FIX: If manager has reset a variable's value to null/empty array,
        // we MUST clear oldVariablesData immediately, otherwise the old value will be
        // restored when API response arrives
        // HOWEVER: If variable has custom/all default, set it to that value instead
        // A variable the manager has just scheduled to load is NOT a reset to be
        // undone: restoring its all-default here also cleared isVariableLoadingPending
        // and marked it loaded, cancelling that load, so a chained child never
        // queried and its picker stayed empty forever.
        const managerScheduledLoad = v.isVariableLoadingPending === true || v.isLoading === true;

        const managerHasResetValue =
          !managerScheduledLoad &&
          (currentValue === null || (Array.isArray(currentValue) && currentValue.length === 0)) &&
          oldValue !== undefined &&
          oldValue !== null &&
          (!Array.isArray(oldValue) || oldValue.length > 0);

        if (managerHasResetValue) {
          // Manager reset this variable
          if (hasCustomOrAllDefault) {
            // Variable has custom/all default - set it to the configured value
            if (
              v.selectAllValueForMultiSelect === "custom" &&
              v.customMultiSelectValue?.length > 0
            ) {
              const customValue = v.multiSelect
                ? v.customMultiSelectValue
                : v.customMultiSelectValue[0];
              oldVariablesData[v.name] = customValue;
              v.value = customValue;
              // Mark as partially loaded so child variables know this variable is ready
              v.isVariablePartialLoaded = true;
              v.isLoading = false;
              v.isVariableLoadingPending = false;

              // Notify manager that this variable is loaded so it can trigger children
              if (useManager && manager) {
                const variableKey = getVariableKey(v.name, v.scope || "global", v.tabId, v.panelId);
                manager.onVariablePartiallyLoaded(variableKey);
              }
            } else if (v.selectAllValueForMultiSelect === "all") {
              const allValue = v.multiSelect ? [SELECT_ALL_VALUE] : SELECT_ALL_VALUE;
              oldVariablesData[v.name] = allValue;
              v.value = allValue;
              // Mark as partially loaded so child variables know this variable is ready
              v.isVariablePartialLoaded = true;
              v.isLoading = false;
              v.isVariableLoadingPending = false;

              // Notify manager that this variable is loaded so it can trigger children
              if (useManager && manager) {
                const variableKey = getVariableKey(v.name, v.scope || "global", v.tabId, v.panelId);
                manager.onVariablePartiallyLoaded(variableKey);
              }
            }
          } else {
            // No custom/all default - clear oldVariablesData so it gets fresh value from API
            oldVariablesData[v.name] = undefined;
          }
          return; // Skip further processing for this variable
        }

        // Check if variable is in reset state (null or empty array)
        const isCurrentlyReset =
          currentValue === null || (Array.isArray(currentValue) && currentValue.length === 0);

        // Check if variable has a valid value (was set from URL or user selection)
        const hasValidValue =
          currentValue !== null &&
          currentValue !== undefined &&
          (!Array.isArray(currentValue) || currentValue.length > 0);

        // Check if this is a child variable
        const isChildVariable = variablesDependencyGraph[v.name]?.parentVariables?.length > 0;

        // If currently reset AND variable is marked as pending (about to load)
        // OR if options are empty (was reset), then clear oldVariablesData
        // so it selects first option when data arrives
        // UNLESS the variable has a valid value (from URL or user), in which case preserve it
        // IMPORTANT: For child variables, ALWAYS clear oldVariablesData when reset, even if custom/all is configured
        // This ensures child variables update based on parent changes, not initial custom/all values
        if (isCurrentlyReset && (v.isVariableLoadingPending || v?.options?.length === 0)) {
          // For child variables, always clear oldVariablesData on reset regardless of custom/all config
          // For parent variables, only clear if not custom/all default
          if (isChildVariable || !hasCustomOrAllDefault) {
            // Set to undefined so the selector properly handles first-time selection
            oldVariablesData[v.name] = undefined;
          }
        } else if (hasValidValue && oldVariablesData[v.name] === undefined) {
          // If variable has a valid value (e.g., from URL) and oldVariablesData is undefined,
          // sync it so the value is preserved when API response arrives
          oldVariablesData[v.name] = currentValue;
        } else if (
          hasCustomOrAllDefault &&
          oldVariablesData[v.name] === undefined &&
          !isChildVariable
        ) {
          // If variable has custom or "all" default configured but oldVariablesData is undefined,
          // set it to the configured default value so it gets applied when API response arrives
          // BUT only for parent variables (non-child), not for child variables
          if (v.selectAllValueForMultiSelect === "custom" && v.customMultiSelectValue?.length > 0) {
            oldVariablesData[v.name] = v.multiSelect
              ? v.customMultiSelectValue
              : v.customMultiSelectValue[0];
          } else if (v.selectAllValueForMultiSelect === "all") {
            oldVariablesData[v.name] = v.multiSelect ? [SELECT_ALL_VALUE] : SELECT_ALL_VALUE;
          }
        }
      });
    };

    onMounted(() => {
      // Skip initialization if using manager - manager handles everything
      if (useManager) {
        // For manager mode, sync immediately on mount
        syncManagerVariablesToLocal();
        return;
      }

      // Legacy behavior: make list of variables using variables config list
      initializeVariablesData();

      // reject all promises
      rejectAllPromises();

      // load all variables
      loadAllVariablesData(true);

      // Set initial load flag to false after first load
      // isInitialLoad.value = false;
    });

    onUnmounted(() => {
      // Clean up any in-flight promises to prevent memory leaks
      rejectAllPromises();
      Object.keys(currentlyExecutingPromises).forEach((key) => {
        currentlyExecutingPromises[key] = null;
      });
    });

    watch(
      () => props.variablesConfig,
      async () => {
        // Skip if using manager - manager handles config changes
        if (useManager) {
          return;
        }

        // Legacy behavior: Reset initial load flag when config changes
        // isInitialLoad.value = true;

        // make list of variables using variables config list
        initializeVariablesData();

        // reject all promises
        rejectAllPromises();
        skipAPILoad.value = false;
        // load all variables
        loadAllVariablesData(true);

        // Set initial load flag to false after load
        // isInitialLoad.value = false;
      },
    );

    // Declare functions that will be defined later (after loadSingleVariableDataByName)
    // This allows watchers to reference them
    let loadDependentVariable: (index: number) => Promise<void>;
    let checkAndLoadPendingVariables: () => void;

    // Watch manager variables for changes and sync to local state
    // We need to watch with deep: true to detect when manager mutates individual variables
    watch(
      () => {
        if (!useManager || !manager) return [];
        // Watch the managerVariables computed property directly
        // This handles both single-scope and showAllVisible modes
        return managerVariables.value;
      },
      () => {
        if (!useManager) return;

        syncManagerVariablesToLocal();

        // Check for pending variables that need to be loaded
        // Use nextTick to ensure DOM and state are updated
        nextTick(() => {
          if (checkAndLoadPendingVariables) {
            checkAndLoadPendingVariables();
          }
        });
      },
      { deep: true, immediate: true },
    );

    // Note: We don't need to watch for completion and trigger children here
    // The manager's finalizeVariableLoading already handles triggering dependent children
    // when a variable finishes loading. Adding a watcher here would be redundant
    // and could cause issues since variablesData.values is a direct reference to manager's arrays.

    // you may need to query the data if the variable configs or the data/time changes
    // watch(
    //   () => props.selectedTimeDate,
    //   () => {
    //     // reject all promises
    //     rejectAllPromises();

    //     // loadAllVariablesData(false);
    //     skipAPILoad.value = true;
    //   },
    // );
    watch(
      () =>
        JSON.stringify({
          values: variablesData.values.map((v: any) => ({
            name: v.name,
            value: v.value,
            type: v.type,
            isLoading: v.isLoading,
            isVariableLoadingPending: v.isVariableLoadingPending,
          })),
        }),
      () => {
        emitVariablesData();
      },
    );

    const emitVariablesData = () => {
      emit("variablesData", {
        isVariablesLoading: variablesData.isVariablesLoading,
        values: variablesData.values.map((v: any) => ({
          ...v,
          options: undefined, // Don't emit options to prevent unnecessary updates
        })),
      });
    };

    // it is used to change/update initial variables values from outside the component
    const changeInitialVariableValues = async (newInitialVariableValues: any) => {
      // reject all promises
      rejectAllPromises();

      // NOTE: need to re-initialize variables data
      resetVariablesData();

      // set initial variables values
      initialVariableValuesModel.value.value = newInitialVariableValues;

      // make list of variables using variables config list
      initializeVariablesData();

      // load all variables
      await loadAllVariablesData(true);
    };

    /**
     * Handle query values logic
     * @param {object} currentVariable - current variable
     * @param {array} oldVariableSelectedValues - old selected values of the variable
     * @returns {void}
     */
    const handleQueryValuesLogic = (currentVariable: any, oldVariableSelectedValues: any[]) => {
      // Check if this is a child variable (declare at the beginning to avoid scoping issues)
      const isChildVariable =
        variablesDependencyGraph[currentVariable.name]?.parentVariables?.length > 0;

      // For multiSelect, preserve existing values even if they're not in current options
      if (currentVariable.multiSelect) {
        // If we have existing values and they're not empty, keep them
        if (Array.isArray(currentVariable.value) && currentVariable.value.length > 0) {
          // Don't add missing values to options, just keep the existing values
          return;
        }

        // Check if old values should be preserved based on selectAllValueForMultiSelect setting
        // Filter out undefined values - when oldVariablesData is cleared, it becomes [undefined]
        const validOldValues = Array.isArray(oldVariableSelectedValues)
          ? oldVariableSelectedValues.filter((v) => v !== undefined && v !== null)
          : [];
        const hasOldValues = validOldValues.length > 0;

        if (hasOldValues) {
          // Only preserve custom/all values for non-child variables
          // Child variables should always update based on parent changes
          if (!isChildVariable) {
            // Check if we should preserve custom values
            if (
              currentVariable?.selectAllValueForMultiSelect === "custom" &&
              currentVariable?.customMultiSelectValue?.length > 0 &&
              JSON.stringify(validOldValues.sort()) ===
                JSON.stringify(currentVariable.customMultiSelectValue.sort())
            ) {
              // Preserve custom values even if not in options
              currentVariable.value = currentVariable.customMultiSelectValue;
              return;
            }

            // Check if we should preserve "all" value
            if (
              currentVariable?.selectAllValueForMultiSelect === "all" &&
              validOldValues.includes(SELECT_ALL_VALUE)
            ) {
              // Preserve "all" selection
              currentVariable.value = [SELECT_ALL_VALUE];
              return;
            }
          }
        }

        const optionsValues = currentVariable.options.map((option: any) => option.value) ?? [];
        // If we have no values, handle default selection
        switch (currentVariable?.selectAllValueForMultiSelect) {
          case "custom":
            if (currentVariable?.customMultiSelectValue?.length > 0) {
              currentVariable.value = currentVariable.customMultiSelectValue;
            } else {
              currentVariable.value = [];
            }
            break;
          case "all":
            currentVariable.value = [SELECT_ALL_VALUE];
            break;
          default:
            // Default to first option if nothing else is set
            currentVariable.value = optionsValues.length > 0 ? [optionsValues[0]] : [];
        }
        return;
      } else {
        // For single select, we need to ensure the value is valid
        if (currentVariable.value !== null && currentVariable.value !== undefined) {
          return;
        }
      }

      // Check for URL values first
      // const urlValue = props.initialVariableValues?.value[currentVariable.name];
      // if (urlValue) {
      //   // If URL value exists, use it
      //   if (currentVariable.multiSelect) {
      //     currentVariable.value = Array.isArray(urlValue)
      //       ? urlValue
      //       : [urlValue];
      //   } else {
      //     // For single select, if coming from multiSelect, take first value
      //     currentVariable.value = Array.isArray(urlValue)
      //       ? urlValue[0]
      //       : urlValue;
      //   }
      //   currentVariable.isVariableLoadingPending = true;
      //   return;
      // }

      // Only apply custom values if:
      // 1. Not a child variable (child variables should update based on parent)
      // 2. oldVariablesData is undefined (initial load, not parent-triggered reload)
      if (
        !isChildVariable &&
        oldVariablesData[currentVariable.name] === undefined &&
        currentVariable?.selectAllValueForMultiSelect === "custom" &&
        currentVariable?.customMultiSelectValue?.length > 0
      ) {
        currentVariable.value = currentVariable.multiSelect
          ? currentVariable.customMultiSelectValue
          : currentVariable.customMultiSelectValue[0];
        currentVariable.isVariableLoadingPending = true;
        return;
      }

      // Apply "all" value if configured (for both multiSelect and single-select)
      // Only for parent variables on initial load
      if (
        !isChildVariable &&
        oldVariablesData[currentVariable.name] === undefined &&
        currentVariable?.selectAllValueForMultiSelect === "all"
      ) {
        currentVariable.value = currentVariable.multiSelect ? [SELECT_ALL_VALUE] : SELECT_ALL_VALUE;
        currentVariable.isVariableLoadingPending = true;
        return;
      }

      // For single select, handle old value selection
      if (!currentVariable.multiSelect) {
        // Check if custom value should be preserved (even if not in options)
        if (
          currentVariable.selectAllValueForMultiSelect === "custom" &&
          currentVariable.customMultiSelectValue?.length > 0 &&
          oldVariableSelectedValues[0] === currentVariable.customMultiSelectValue[0]
        ) {
          // Preserve the custom value even if it's not in the API options
          currentVariable.value = currentVariable.customMultiSelectValue[0];
          return;
        }

        // Check if "all" value should be preserved for single-select
        if (
          currentVariable.selectAllValueForMultiSelect === "all" &&
          oldVariableSelectedValues[0] === SELECT_ALL_VALUE
        ) {
          // Preserve the "all" value
          currentVariable.value = SELECT_ALL_VALUE;
          return;
        }

        // old selected value
        const oldValue = currentVariable.options.find(
          (option: any) => option.value === oldVariableSelectedValues[0],
        )?.value;

        // if old value exist, select the old value
        if (oldValue) {
          currentVariable.value = oldValue;
        } else if (currentVariable.options.length > 0) {
          // here, multi select is false and old value not exist
          if (currentVariable.selectAllValueForMultiSelect === "custom") {
            const customValue = currentVariable.options.find(
              (variableOption: any) =>
                variableOption.value === currentVariable.customMultiSelectValue?.[0],
            );

            // customValue can be undefined or default value
            currentVariable.value =
              customValue?.value ??
              currentVariable.customMultiSelectValue?.[0] ??
              currentVariable.options[0].value;
          } else if (currentVariable.selectAllValueForMultiSelect === "all") {
            // Use SELECT_ALL_VALUE for single-select "all"
            currentVariable.value = SELECT_ALL_VALUE;
          } else {
            currentVariable.value = currentVariable.options[0].value;
          }
        } else {
          currentVariable.value = null;
        }
      }
    };

    /**
     * Handle custom variables logic
     * @param {object} currentVariable - current variable
     * @param {array} oldVariableSelectedValues - old selected values of the variable
     * @returns {void}
     */
    const handleCustomVariablesLogic = (currentVariable: any, oldVariableSelectedValues: any[]) => {
      // Pre-calculate the selected options values array
      const selectedOptionsValues =
        currentVariable.options
          .filter((option: any) => option.selected)
          .map((option: any) => option.value) ?? [];

      // if multi select
      if (currentVariable.multiSelect) {
        // Keep old selected values even if not in current options
        const selectedValues = oldVariableSelectedValues.filter((value) => {
          return value !== undefined && value !== null;
        });

        // if old selected values exist, select the values
        if (selectedValues.length > 0) {
          currentVariable.value = selectedValues;
        } else {
          // here, multiselect and old values will be not exist
          switch (currentVariable?.selectAllValueForMultiSelect) {
            case "custom":
              // Use custom values if available
              if (currentVariable?.customMultiSelectValue?.length > 0) {
                currentVariable.value = currentVariable.customMultiSelectValue;
              } else {
                currentVariable.value =
                  currentVariable.options.length > 0 ? [currentVariable.options[0].value] : [];
              }
              break;
            case "all":
              // Select all available options
              currentVariable.value = [SELECT_ALL_VALUE];
              break;
            default:
              // Default to first option
              currentVariable.value =
                currentVariable.options.length > 0 ? [currentVariable.options[0].value] : [];
          }
        }
      } else {
        // here, multi select is false
        // Keep old value if it exists, regardless of whether it's in current options
        if (oldVariableSelectedValues[0] !== undefined && oldVariableSelectedValues[0] !== null) {
          currentVariable.value = oldVariableSelectedValues[0];
        } else if (currentVariable.options.length > 0) {
          // here, multi select is false and old value not exist
          currentVariable.value =
            selectedOptionsValues.length > 0
              ? selectedOptionsValues[0]
              : currentVariable.options[0].value;
        } else {
          currentVariable.value = null;
        }
      }
    };

    /**
     * Resets the state of the given variable.
     * @param {object} variableObject - The variable object to reset.
     */
    const resetVariableState = (variableObject: any) => {
      // Reset the value of the variable to either an empty array if multiSelect is true, or null if not.
      variableObject.value = variableObject.multiSelect ? [] : null;
      // Reset the options of the variable to an empty array.
      variableObject.options = [];
    };

    /**
     * Processes a custom variable by updating its options and handling logic based on its type.
     * @param {object} variableObject - The variable object to process.
     */
    const handleCustomVariable = (variableObject: any) => {
      // Ensure options is an array, default to an empty array if undefined
      variableObject.options = variableObject?.options || [];

      // Retrieve previously stored values for the variable, making sure they are in array form
      const oldValues = oldVariablesData[variableObject.name]
        ? Array.isArray(oldVariablesData[variableObject.name])
          ? oldVariablesData[variableObject.name]
          : [oldVariablesData[variableObject.name]]
        : [];

      // Execute logic specific to the type of variable
      if (variableObject.type === "custom") {
        // Handle logic for custom type variables
        handleCustomVariablesLogic(variableObject, oldValues);
      } else {
        // Handle logic for query value type variables
        handleQueryValuesLogic(variableObject, oldValues);
      }
    };

    /**
     * Loads the data for a single variable by name.
     * If the variable has dependencies, it will only load if all dependencies are loaded.
     * If the variable is already being loaded, it will cancel the previous promise and return the new one.
     * @param {object} variableObject - The variable object to load
     * @returns {Promise<boolean>} - true if the variable was loaded successfully, false if it was not
     */
    const loadSingleVariableDataByName = async (
      variableObject: any,
      isInitialLoad: boolean = false,
      searchText?: string,
    ) => {
      return new Promise((resolve, reject) => {
        // Async body hoisted into an IIFE so the executor stays synchronous
        void (async () => {
          const { name } = variableObject;

          if (!name || !variableObject) {
            // console.error("Invalid variable object", variableObject);
            resolve(false);
            return;
          }

          // For search operations, use comprehensive cancellation
          if (searchText) {
            cancelAllVariableOperations(name);
          } else {
            // If the variable is already being processed, cancel the previous request
            if (currentlyExecutingPromises[name]) {
              variableLog(name, "Canceling previous request");
              currentlyExecutingPromises[name](false);
            }
          }

          currentlyExecutingPromises[name] = reject;

          // Check if this variable has any dependencies
          const hasParentVariables = variablesDependencyGraph[name]?.parentVariables;
          const areDatesValid =
            !isInvalidDate(props.selectedTimeDate?.start_time) &&
            !isInvalidDate(props.selectedTimeDate?.end_time); // Check dates for all query_values type
          if (variableObject.type === "query_values") {
            if (!areDatesValid) {
              variableObject.isLoading = false;
              variableObject.isVariableLoadingPending = false;
              variableLog(
                variableObject.name,
                `Invalid date range for variable ${name}, skipping load`,
              );
              resolve(false);
              return;
            }
          }

          // For variables with dependencies, check if they are ready
          // SKIP dependency check if using manager - manager already handled this
          if (hasParentVariables && !useManager) {
            variableLog(variableObject.name, `Checking parent variables readiness (legacy mode)`);

            const parentVariables = variablesDependencyGraph[name].parentVariables;

            // Check if any parent has no data (empty options)
            const hasParentWithNoData = parentVariables.some((parentName: string) => {
              const parentVariable = variablesData.values.find((v: any) => v.name === parentName);

              return (
                parentVariable &&
                (parentVariable.value === null ||
                  parentVariable.value === undefined ||
                  (Array.isArray(parentVariable.value) && parentVariable.value.length === 0))
              );
            });

            // If any parent has no data, skip API and set child value to null
            if (hasParentWithNoData) {
              variableLog(
                variableObject.name,
                `Parent variable has no data, skipping API call and resetting child value`,
              );

              // Reset the child variable value
              resetVariableState(variableObject);
              const nullValue = variableObject.multiSelect ? [] : null;
              variableObject.value = nullValue;
              variableObject.options = [];
              variableObject.isLoading = false;
              variableObject.isVariablePartialLoaded = true;
              variableObject.isVariableLoadingPending = false;

              // Update old variables data to reflect the reset
              oldVariablesData[variableObject.name] = variableObject.value;

              emitVariablesData();
              resolve(true);
              return;
            }

            const areParentsReady = parentVariables.every((parentName: string) => {
              const parentVariable = variablesData.values.find((v: any) => v.name === parentName);

              variableLog(
                variableObject.name,
                `Parent variable readiness with parent ${JSON.stringify(parentVariable)}`,
              );

              const isReady =
                parentVariable &&
                parentVariable.isVariablePartialLoaded &&
                parentVariable.value !== null &&
                parentVariable.value !== undefined &&
                (!Array.isArray(parentVariable.value) || parentVariable.value.length > 0);

              if (!isReady && parentVariable) {
                // Reset this variable since parent is not ready
                resetVariableState(variableObject);
                variableObject.isVariableLoadingPending = true;
                variableObject.isVariablePartialLoaded = true;
                variableObject.isLoading = false;
              }
              return isReady;
            });

            variableLog(variableObject.name, `Parent variables readiness: ${areParentsReady}`);

            if (!areParentsReady) {
              variableLog(
                variableObject.name,
                `Parent variables are not ready, skipping variable load`,
              );
              // Just update loading states but don't reset value if already set
              variableObject.isLoading = false;
              variableObject.isVariablePartialLoaded = false;
              variableObject.isVariableLoadingPending = true;
              resolve(false);
              return;
            }
          }

          // Set loading state
          variableObject.isLoading = true;
          variableObject.isVariablePartialLoaded = false;

          // Update oldVariablesData to reflect the current (possibly reset) value
          // This ensures handleQueryValuesLogic uses the correct baseline
          // IMPORTANT: Don't overwrite if it's undefined (signals first-time load)
          // syncManagerVariablesToLocal sets it to undefined to indicate variables should auto-select first option
          // ALSO: Don't overwrite to null/empty - keep it undefined so first option gets selected
          if (oldVariablesData[name] !== undefined) {
            // Only update if the value is not null/empty (i.e., was explicitly set by user)
            const hasValue =
              variableObject.value !== null &&
              variableObject.value !== undefined &&
              (!Array.isArray(variableObject.value) || variableObject.value.length > 0);
            if (hasValue) {
              oldVariablesData[name] = variableObject.value;
            }
          }

          emitVariablesData();

          try {
            const success = await handleVariableType(variableObject, isInitialLoad, searchText);
            // await finalizeVariableLoading(variableObject, success);
            resolve(success);
          } catch (error) {
            // console.error(`Error loading variable ${name}:`, error);
            await finalizeVariableLoading(variableObject, false);
            resolve(false);
          }
        })();
      });
    };

    /**
     * Handles the logic for a single variable based on its type.
     * @param {object} variableObject - The variable object to handle
     * @returns {Promise<boolean>} - true if the variable was handled successfully, false if it was not
     */
    const handleVariableType = async (
      variableObject: any,
      isInitialLoad: boolean = false,
      searchText?: string,
    ) => {
      variableLog(
        variableObject.name,
        `Handling variable type: ${variableObject.type},  ${isInitialLoad}`,
      );
      switch (variableObject.type) {
        case "query_values": {
          // Check if variable has custom or "all" default selection
          // If so, skip API call during initial load as the value is already set from settings
          const hasCustomOrAllDefault =
            variableObject.selectAllValueForMultiSelect === "custom" ||
            variableObject.selectAllValueForMultiSelect === "all";

          // IMPORTANT: Before loading, check if variable has custom or "all" default
          // and if its value is empty/null, set it to the default value
          // This applies to both initial load and subsequent loads (e.g., when parent changes)
          if (hasCustomOrAllDefault && !searchText) {
            const currentValueIsEmpty =
              variableObject.value === null ||
              variableObject.value === undefined ||
              (Array.isArray(variableObject.value) && variableObject.value.length === 0);

            if (currentValueIsEmpty) {
              variableLog(
                variableObject.name,
                `Variable has no value but has custom/all default - setting default value before load`,
              );

              // Set the default value based on configuration
              if (
                variableObject.selectAllValueForMultiSelect === "custom" &&
                variableObject.customMultiSelectValue?.length > 0
              ) {
                variableObject.value = variableObject.multiSelect
                  ? variableObject.customMultiSelectValue
                  : variableObject.customMultiSelectValue[0];
              } else if (variableObject.selectAllValueForMultiSelect === "all") {
                variableObject.value = variableObject.multiSelect
                  ? [SELECT_ALL_VALUE]
                  : SELECT_ALL_VALUE;
              }

              // Update oldVariablesData to track this value
              oldVariablesData[variableObject.name] = variableObject.value;

              variableLog(
                variableObject.name,
                `Set default value to: ${JSON.stringify(variableObject.value)}`,
              );
            }
          }

          // for initial loading check if the value is already available,
          // do not load the values
          if (isInitialLoad && !searchText) {
            variableLog(
              variableObject.name,
              `Initial load check for variable: ${variableObject.name}, hasCustomOrAllDefault: ${hasCustomOrAllDefault}, value: ${JSON.stringify(variableObject.value)}`,
            );

            const allNeedsOptions =
              isCustomQueryVariable(variableObject) &&
              variableObject.selectAllValueForMultiSelect === "all";
            if (hasCustomOrAllDefault && !allNeedsOptions) {
              variableLog(
                variableObject.name,
                `Variable has custom or "all" default - skipping API call on initial load`,
              );

              // Ensure value is set according to the configuration
              if (
                variableObject.selectAllValueForMultiSelect === "custom" &&
                variableObject.customMultiSelectValue?.length > 0
              ) {
                variableObject.value = variableObject.multiSelect
                  ? variableObject.customMultiSelectValue
                  : variableObject.customMultiSelectValue[0];
              } else if (variableObject.selectAllValueForMultiSelect === "all") {
                // Set "all" value for both multiSelect and single-select
                variableObject.value = variableObject.multiSelect
                  ? [SELECT_ALL_VALUE]
                  : SELECT_ALL_VALUE;
              }

              // Update oldVariablesData to track the initial value
              oldVariablesData[variableObject.name] = variableObject.value;

              // Mark as loaded without making API call
              finalizePartialVariableLoading(variableObject, true, isInitialLoad);
              finalizeVariableLoading(variableObject, true);
              emitVariablesData();
              return true;
            }

            // check for value not null or in case of array it should not be empty array
            // if the value is already set AND has options loaded, we don't need to load it again
            // BUT if it has a value from URL but no options yet, we need to load options
            const hasValue =
              variableObject.value !== null &&
              variableObject.value !== undefined &&
              (!Array.isArray(variableObject.value) || variableObject.value.length > 0);

            const hasOptions =
              variableObject.options &&
              Array.isArray(variableObject.options) &&
              variableObject.options.length > 0;

            if (hasValue && hasOptions) {
              // Has both value and options - no need to reload
              finalizePartialVariableLoading(variableObject, true, isInitialLoad);
              finalizeVariableLoading(variableObject, true);
              emitVariablesData();
              return true;
            }
            // If has value but no options (e.g., from URL), continue to load options below
          }

          if (usesQueryVariableLoader(variableObject)) {
            void fetchQueryVariableOptions(variableObject);
            return true;
          }

          // With no field there is nothing to ask for, and no query can be built for a typed search.
          if (!variableObject.query_data?.field) {
            markLoadEnded(variableObject);
            return true;
          }

          try {
            const queryContext: any = await buildQueryContext(variableObject, searchText);

            // Use HTTP2/streaming for all dashboard variable values
            // We don't need to wait for the response here as it will be handled by the streaming handlers
            fetchFieldValuesWithWebsocket(variableObject, queryContext);
            return true;
          } catch (error) {
            resetVariableState(variableObject);
            variableObject.isLoading = false;
            variableObject.isVariableLoadingPending = false;
            return false;
          }
        }
        case "custom": {
          handleCustomVariable(variableObject);
          finalizePartialVariableLoading(variableObject, true, isInitialLoad);
          finalizeVariableLoading(variableObject, true);
          return true;
        }
        case "constant":
        case "textbox":
        case "date":
        case "dynamic_filters": {
          finalizePartialVariableLoading(variableObject, true, isInitialLoad);
          finalizeVariableLoading(variableObject, true);
          return true;
        }
        default: {
          return false;
        }
      }
    };

    // ========== MANAGER-MODE FUNCTIONS ==========
    // These functions are used when the component is in manager mode
    // They must be defined after loadSingleVariableDataByName since they depend on it

    // Load a specific dependent variable (called by manager when dependencies are ready)
    loadDependentVariable = async (index: number) => {
      const variable = variablesData.values[index];
      if (!variable) return;

      // Mark as loading
      variable.isLoading = true;
      variable.isVariableLoadingPending = false;

      try {
        // Use the legacy function that actually makes the API call
        // Don't use loadVariableOptions as it delegates back to manager (circular)
        await loadSingleVariableDataByName(variable, false);
      } catch (error) {
        variable.isLoading = false;
      }
    };

    // Load variables that are marked as pending by the manager
    checkAndLoadPendingVariables = () => {
      if (!useManager) return;
      // Loading now would skip and clear the pending flag; the range watcher loads it once the range is valid.
      if (
        isInvalidDate(props.selectedTimeDate?.start_time) ||
        isInvalidDate(props.selectedTimeDate?.end_time)
      ) {
        return;
      }

      variablesData.values.forEach((variable: any, index: number) => {
        // Only load query_values type that are marked as pending and not currently loading
        if (
          variable.type === "query_values" &&
          variable.isVariableLoadingPending === true &&
          variable.isLoading !== true
        ) {
          // Fire the API call for this variable
          loadDependentVariable(index);
        }
      });
    };

    // Note: triggerDependentChildren is not needed - the manager handles this
    // The manager's finalizeVariableLoading function automatically triggers children
    // when a variable completes loading (see useVariablesManager.ts line 647-671)

    /**
     * Builds the query context for the given variable object.
     * @param variableObject The variable object containing the query data.
     * @returns The query context as a string.
     */
    const buildQueryContext = async (variableObject: any, searchText?: string) => {
      variableLog(
        variableObject.name,
        `Building query context for variable: ${variableObject.name}${searchText ? ` with search: ${searchText}` : ""}`,
      );

      const timestamp_column = store.state.zoConfig.timestamp_column || "_timestamp";

      // Resolve variable references in stream and field names for SQL query
      const resolvedStream = resolveVariableValue(variableObject.query_data.stream);
      const resolvedField = resolveVariableValue(variableObject.query_data.field);

      let dummyQuery: string;

      if (searchText) {
        dummyQuery = `SELECT ${timestamp_column} FROM "${resolvedStream}" WHERE str_match(${resolvedField}, '${escapeSqlLiteral(searchText.trim())}')`;
      } else {
        dummyQuery = `SELECT ${timestamp_column} FROM "${resolvedStream}"`;
      }

      // Replace variable placeholders with actual values
      // When using manager, get all visible variables (global + tab + panel)
      // Otherwise, use local variablesData.values (legacy mode)
      let variablesToResolve = variablesData.values;
      if (useManager && manager) {
        // Get all visible variables for this scope
        // This includes global, tab-scoped (if in a tab), and panel-scoped (if in a panel)
        variablesToResolve =
          manager.getAllVisibleVariables(props.tabId, props.panelId) || variablesData.values;
      }

      const variablesByName = new Map<string, any>();
      for (const variable of variablesToResolve) {
        // dynamic_filters values are arrays of objects, never placeholder values
        if (variable.type === "dynamic_filters" || !variable.name) continue;
        const existing = variablesByName.get(variable.name);
        if (!existing || (!existing.isVariablePartialLoaded && variable.isVariablePartialLoaded)) {
          variablesByName.set(variable.name, variable);
        }
      }

      // "All" on a custom parent stands for its listed options here too, as it does for panels.
      const expandFilter = <T extends { operator?: string | null; value?: unknown }>(filter: T) =>
        expandMultiValueFilter(filter, (name) => {
          const parent = variablesByName.get(name);
          return (
            !!parent?.isVariablePartialLoaded && Array.isArray(resolveQueryVariableValue(parent))
          );
        });
      const filterGroup = variableObject.query_data?.filter_group;

      let queryContext: string;
      if (!filterGroup) {
        const constructedFilter = (variableObject.query_data?.filter || []).map(
          (condition: VariableFilterRow) =>
            expandFilter({
              name: condition.name,
              operator: condition.operator,
              value: condition.value,
            }),
        );
        queryContext = constructedFilter.length
          ? await addLabelsToSQlQuery(dummyQuery, constructedFilter)
          : dummyQuery;
      } else {
        queryContext = await addLabelGroupToSQlQuery(
          dummyQuery,
          toSqlLabelGroup(filterGroup, expandFilter),
        );
      }

      // Normalize spaces inside variable syntax before replacement
      queryContext = normalizeVariableSyntax(queryContext);

      queryContext = replaceSqlVariablePlaceholders(
        queryContext,
        variablesByName.keys(),
        ({ name, quoted, format, sides }) => {
          const variable = variablesByName.get(name);
          // an unloaded variable keeps its placeholder rather than resolving as a shorter name
          if (!variable.isVariablePartialLoaded) return undefined;

          const resolved = resolveQueryVariableValue(variable);
          if (Array.isArray(resolved)) {
            const values = resolved.map((value: string) => String(value ?? ""));
            // '$name' already supplies the outer quotes: '$name' -> 'a', 'b'
            return quoted
              ? escapeSqlLiteralList(values, sides)
              : values.map((value) => `'${escapeSqlLiteral(value)}'`).join(", ");
          }
          if (resolved === null || resolved === undefined) return undefined;
          // a date variable passes its effective format, like a scalar value
          return escapeSqlLiteral(String(formatDateVariable(variable, format) ?? resolved), sides);
        },
      );

      // Base64 encode the query context
      return b64EncodeUnicode(queryContext);
    };

    /**
     * Finalizes the variable loading process for a single variable.
     * @param {object} variableObject - The variable object containing query data.
     * @param {boolean} success - Whether the variable load was successful or not.
     */
    const finalizeVariableLoading = async (variableObject: any, success: boolean) => {
      const { name } = variableObject;

      // Clear the currently executing promise
      currentlyExecutingPromises[name] = null;

      if (success) {
        // Update loading states
        variableObject.isLoading = false;
        variableObject.isVariableLoadingPending = false;

        // Update global loading state
        variablesData.isVariablesLoading = variablesData.values.some(
          (val: { isLoading: any; isVariableLoadingPending: any }) =>
            val.isLoading || val.isVariableLoadingPending,
        );

        // Notify manager only on first load (atomic check-and-set to prevent race conditions)
        // Only notify if variable was NOT already partially loaded
        if (useManager && manager && !variableObject.isVariablePartialLoaded) {
          variableObject.isVariablePartialLoaded = true;
          const variableKey = getVariableKey(
            variableObject.name,
            variableObject.scope || "global",
            variableObject.tabId,
            variableObject.panelId,
          );
          manager.onVariablePartiallyLoaded(variableKey);
        } else {
          // Variable was already loaded, just update the flag
          variableObject.isVariablePartialLoaded = true;
        }

        // Emit updated data
        emitVariablesData();
      } else {
        markLoadEnded(variableObject);
      }
    };

    /**
     * Finalizes the partial loading process for a variable.
     * Updates the loading state and conditionally loads child variables if they exist.
     *
     * @param {object} variableObject - The variable object to be updated.
     * @param {boolean} success - Indicates whether the variable was partially loaded successfully.
     */
    const finalizePartialVariableLoading = async (
      variableObject: any,
      success: boolean,
      isInitialLoad: boolean = false, // this important for the the children load while initial loading
    ) => {
      try {
        variableLog(
          variableObject.name,
          `finalizePartialVariableLoading: ${success}, ${JSON.stringify(variableObject)}`,
        );

        const { name } = variableObject;

        variableObject.isVariablePartialLoaded = success;

        // Update old variables data and determine whether to load children
        const childVariables = variablesDependencyGraph[name]?.childVariables || [];

        variableLog(
          variableObject.name,
          `finalizePartialVariableLoading: child variables: ${JSON.stringify(childVariables)}`,
        );

        // Only load child variables if this is the initial load, or the variable value actually changed
        const previousValue = oldVariablesData[name];
        const currentValue = variableObject.value;
        const valueChanged =
          Array.isArray(previousValue) && Array.isArray(currentValue)
            ? JSON.stringify(previousValue) !== JSON.stringify(currentValue)
            : previousValue !== currentValue;

        variableLog(
          variableObject.name,
          `finalizePartialVariableLoading: prev=${JSON.stringify(previousValue)} curr=${JSON.stringify(currentValue)} changed=${valueChanged}`,
        );

        if (childVariables.length > 0 && (isInitialLoad || valueChanged)) {
          const childVariableObjects = variablesData.values.filter((variable: any) =>
            childVariables.includes(variable.name),
          );

          for (const childVariable of childVariableObjects) {
            await loadSingleVariableDataByName(childVariable, false);
          }
        } else {
          variableLog(variableObject.name, "Skipping child load: no change and not initial load");
        }

        // Finally, update the old variable value snapshot
        oldVariablesData[name] = variableObject.value;
      } catch (error) {
        // console.error(`Error finalizing partial variable loading for ${variableObject.name}:`, error);
      }
    };

    /**
     * Loads options for a variable when its dropdown is opened.
     * @param {object} variableObject - The variable object containing query data.
     * @returns {Promise<void>} - A promise that resolves when the options have been loaded.
     */
    const loadVariableOptions = async (variableObject: any) => {
      // Check if there's already a loading request in progress
      if (variableObject.isLoading) {
        return;
      }

      try {
        await loadSingleVariableDataByName(variableObject);
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        variableLog(
          variableObject.name,
          `Error loading variable options for ${variableObject.name}: ${message}`,
        );
      }
    };

    let isLoading = false;
    const skipAPILoad = ref(false);

    /**
     * Loads all variables data.
     * This function is called when the selected time or date changes.
     * It loads all variables data in the correct order, taking into account the dependencies between variables.
     * @async
     * @returns {Promise<void>} - A promise that resolves when all variables data has been loaded.
     */
    const loadAllVariablesData = async (isInitialLoad = false) => {
      if (isLoading) {
        return;
      }

      if (!isInitialLoad && skipAPILoad.value) {
        return;
      }

      isLoading = true;

      if (
        isInvalidDate(props.selectedTimeDate?.start_time) ||
        isInvalidDate(props.selectedTimeDate?.end_time)
      ) {
        isLoading = false;
        return;
      }

      // Set loading state for all variables
      // Skip setting isVariableLoadingPending for custom/"all" variables during initial load
      variablesData.values.forEach((variable: any) => {
        // Check if variable has custom or "all" default selection
        const hasCustomOrAllDefault =
          variable.type === "query_values" &&
          (variable.selectAllValueForMultiSelect === "custom" ||
            variable.selectAllValueForMultiSelect === "all");

        // Only set pending state if not initial load OR not custom/all variable
        if (!isInitialLoad || !hasCustomOrAllDefault) {
          variable.isVariableLoadingPending = true;
        }
      });

      // Find all independent variables (variables with no dependencies)
      const independentVariables = variablesData.values.filter(
        (variable: any) => !variablesDependencyGraph[variable.name]?.parentVariables?.length,
      );

      // console.groupCollapsed("Loading independent variables:");
      // console.log(JSON.stringify(independentVariables, null, 2));
      // console.groupEnd();

      try {
        // Load all independent variables
        await Promise.all(
          independentVariables.map((variable: any) =>
            loadSingleVariableDataByName(variable, isInitialLoad),
          ),
        );
      } catch (error) {
        await Promise.all(
          independentVariables.map((variable: any) => finalizeVariableLoading(variable, false)),
        );
      }

      isLoading = false;
    };

    /**
     * Handles updating of variables data when a variable value changes.
     * Updates the value of the variable in the old variables data and loads
     * data for all its immediate child variables.
     * @param {number} variableIndex - The index of the variable in the variablesData array.
     * @returns {Promise<void>} - A promise that resolves when all dependent variables have been updated.
     */
    const onVariablesValueUpdated = async (variableIndex: number) => {
      if (variableIndex < 0) return;

      const currentVariable = variablesData.values[variableIndex];

      variableLog(
        currentVariable.name,
        `onVariablesValueUpdated: ${JSON.stringify(currentVariable)}`,
      );

      // if currentVariable is undefined, return
      if (!currentVariable) {
        return;
      }

      // If using manager, delegate to manager's updateVariableValue
      if (useManager && manager) {
        try {
          oldVariablesData[currentVariable.name] = currentVariable.value;
          delete pinnedQuerySelections[currentVariable.name];
          await manager.updateVariableValue(
            currentVariable.name,
            currentVariable.scope || "global",
            currentVariable.tabId,
            currentVariable.panelId,
            currentVariable.value,
          );
          return; // Manager handles all downstream updates
        } catch (error) {
          // Fall through to legacy behavior on error
        }
      }

      // For multiSelect, filter out values not present in options only if options are fully loaded
      if (
        currentVariable.multiSelect &&
        Array.isArray(currentVariable.value) &&
        !currentVariable.isLoading &&
        !currentVariable.isVariableLoadingPending
      ) {
        // If custom values are set and current value matches custom values, don't filter
        if (
          currentVariable?.selectAllValueForMultiSelect === "custom" &&
          currentVariable?.customMultiSelectValue?.length > 0 &&
          JSON.stringify(currentVariable.value) ===
            JSON.stringify(currentVariable.customMultiSelectValue)
        ) {
          return;
        }

        const optionValues = currentVariable.options.map((opt: any) => opt.value);

        const customTypedValues = currentVariable.value.filter(
          (val: any) => !optionValues.includes(val) && val !== SELECT_ALL_VALUE,
        );

        const filtered = currentVariable.value.filter(
          (val: any) => optionValues.includes(val) || val === SELECT_ALL_VALUE,
        );

        const merged = [
          ...filtered,
          ...customTypedValues.filter((v: unknown) => !filtered.includes(v)),
        ];

        if (merged.length !== currentVariable.value.length) {
          currentVariable.value = merged;
        }
      }

      // Check if the value actually changed
      if (oldVariablesData[currentVariable.name] === currentVariable.value) {
        return;
      }

      // Update the old variables data
      oldVariablesData[currentVariable.name] = currentVariable.value;

      // Get all affected variables recursively
      const getAllAffectedVariables = (varName: string, visited = new Set<string>()): string[] => {
        if (visited.has(varName)) return []; // Prevent circular dependencies
        visited.add(varName);

        const immediateChildren = variablesDependencyGraph[varName]?.childVariables || [];
        const allChildren: string[] = [...immediateChildren];

        for (const childName of immediateChildren) {
          const grandChildren = getAllAffectedVariables(childName, visited);
          allChildren.push(...grandChildren);
        }

        return Array.from(new Set(allChildren));
      };

      // Get all affected variables in dependency order
      const affectedVariables = getAllAffectedVariables(currentVariable.name);

      // Reset and mark all affected variables for update
      const variablesToUpdate = variablesData.values.filter((v: any) =>
        affectedVariables.includes(v.name),
      );

      // Reset all affected variables
      variablesToUpdate.forEach((variable: any) => {
        variable.isVariableLoadingPending = true;
        variable.isVariablePartialLoaded = false;
        variable.isLoading = true;
        // Reset value based on multiSelect property
        variable.value = variable.multiSelect ? [] : null;
        // Reset options array
        variable.options = [];
        // CRITICAL: Clear oldVariablesData for child variables when parent changes
        // This ensures they don't preserve custom/all values from initial load
        oldVariablesData[variable.name] = undefined;
        // Emit the updated values immediately
        emitVariablesData();
      });

      // Load variables in dependency order, even if parent value is empty
      for (const varName of affectedVariables) {
        const variable = variablesData.values.find((v: any) => v.name === varName);
        if (variable) {
          await loadSingleVariableDataByName(variable);
        }
      }
    };

    /**
     * Comprehensive cancellation function that cancels all ongoing operations for a variable
     * @param {string} variableName - The name of the variable to cancel operations for
     */
    const cancelAllVariableOperations = (variableName: string) => {
      // 1. Cancel any ongoing promise-based operations
      if (currentlyExecutingPromises[variableName]) {
        variableLog(variableName, "Canceling currently executing promise");
        currentlyExecutingPromises[variableName](false);
        currentlyExecutingPromises[variableName] = null;
      }

      // 2. Cancel any ongoing WebSocket/Streaming operations
      cancelTraceId(variableName);

      // 3. Reset loading states for the variable only if not in search mode
      const variableObject = variablesData.values.find((v: any) => v.name === variableName);

      if (variableObject) {
        variableObject.isLoading = false;
        variableObject.isVariableLoadingPending = false;
      }
    };

    const onVariableSearch = async (index: number, { variableItem, filterText }: any) => {
      if (typeof index !== "number" || !variableItem || variableItem.type !== "query_values")
        return;

      if (usesQueryVariableLoader(variableItem)) {
        await searchQueryVariableOptions(
          variableItem,
          typeof filterText === "string" ? filterText.trim() : "",
        );
        return;
      }

      const variableName = variableItem.name;

      // For both search (non-empty filterText) and clear (empty filterText) events,
      // cancel any ongoing operations and fire the values API immediately.
      // - non-empty: fires a filtered query (str_match) for typeahead
      // - empty: fires an unfiltered query to reload all options
      // We never defer here — the user is actively interacting with an open dropdown
      // and expects immediate feedback. Deferring causes the API to either never fire
      // or fire with stale text when a previous streaming request is still running.
      cancelAllVariableOperations(variableName);
      await loadSingleVariableDataByName(
        variableItem,
        false,
        filterText && typeof filterText === "string" && filterText.trim() !== ""
          ? filterText
          : undefined,
      );
    };

    // ACCEPTED, not enforced: the dashboard import path does not strip unknown
    // config keys, so a hand-edited JSON carrying curated* on a stored dashboard
    // gets curated behaviour. Import is already a trusted-JSON path (author and
    // victim are the same person) and filtering it risks dropping legitimate
    // forward-compatible keys, so the invariant is documented rather than policed.
    //
    // No truncation signal exists in the response (`no_count: true`), so an
    // exactly-at-cap list is the only inference available and it errs to disclosure.
    const isVariableCapped = (item: any) => {
      const cap = item?.query_data?.max_record_size ?? 0;
      // `>=`, not `===`: options accumulate across paged responses (:505 merges the
      // previous page in) and the selected value is appended when absent, so a
      // capped list can exceed the cap — where `===` silently dropped the notice.
      return Boolean(item?.curatedCapNotice && cap && (item?.options?.length ?? 0) >= cap);
    };

    // The all-sentinel is the absence of a scope choice, so it is not a held value.
    const holdsSelection = (item: any) => {
      const value = item?.value;
      if (Array.isArray(value))
        return value.some((entry) => entry !== "" && entry != null && entry !== SELECT_ALL_VALUE);
      return value !== "" && value != null && value !== SELECT_ALL_VALUE;
    };

    // Schema presence is not resolvability, so a zero-values picker is removed
    // rather than left enabled and blank — but only once its load has settled.
    // "Settled" is the codebase's own three-flag test (useVariablesManager.ts:221),
    // not isLoading alone: a parent change clears a chained child's options WITH
    // isLoading already false (:643/:650, :695-706), so a one-flag test read that
    // reload window as "genuinely empty" and flickered the Pod picker out of the
    // DOM on every Namespace change.
    const isVariableOmitted = (item: any) =>
      Boolean(
        item?.curatedOmitWhenValuesEmpty &&
        !item?.isLoading &&
        !item?.isVariableLoadingPending &&
        item?.isVariablePartialLoaded &&
        Array.isArray(item?.options) &&
        item.options.length === 0 &&
        // loadFromUrl marks a URL-restored picker loaded WITHOUT fetching options
        // (useVariablesManager :880-885), so on a hard refresh a held value is
        // indistinguishable from a settled-empty list — and hiding it strands a
        // filter the user cannot see or undo.
        !holdsSelection(item),
      );

    // Curated pickers only: a stored dashboard's variables are authored state, and
    // clearing one there would silently diverge the view from the saved dashboard.
    const isVariableClearable = (item: any) => Boolean(item?.curatedOmitWhenValuesEmpty);

    // `curatedTabs` narrows a GLOBAL variable to the tabs that declare it, so an
    // inapplicable picker is not rendered rather than shown disabled. It gates
    // RENDERING only: the variable stays in variablesData.values so it still
    // loads and still feeds panel queries on the tabs that do use it.
    const isVariableOffTab = (item: any) =>
      Boolean(
        Array.isArray(item?.curatedTabs) && props.tabId && !item.curatedTabs.includes(props.tabId),
      );

    return {
      t,
      props,
      textboxDebounce,
      usesQueryVariableLoader,
      getQueryVariableMaxRecords,
      isQueryVariableAllCapped,
      isVariableCapped,
      isVariableOmitted,
      isVariableOffTab,
      isVariableClearable,
      variablesData,
      changeInitialVariableValues,
      onVariablesValueUpdated,
      loadVariableOptions,
      onVariableSearch,
      cancelAllVariableOperations,
      openAddVariable: () => emit("openAddVariable"),
    };
  },
});
</script>
