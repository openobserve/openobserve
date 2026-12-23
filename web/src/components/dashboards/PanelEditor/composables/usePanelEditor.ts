// Copyright 2026 OpenObserve Inc.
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
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

import { ref, reactive, computed, watch, provide, inject, nextTick } from "vue";
import type { Ref, ComputedRef } from "vue";
import { useStore } from "vuex";
import { isEqual } from "lodash-es";

import type {
  PanelEditorPageType,
  PanelEditorConfig,
  PanelEditorChartData,
  PanelEditorErrorData,
  PanelEditorDateTime,
  PanelEditorVariablesData,
} from "../types/panelEditor";

import { checkIfConfigChangeRequiredApiCallOrNot } from "@/utils/dashboard/checkConfigChangeApiCall";
import { boxplotStatAliases } from "@/utils/dashboard/boxplotStats";
import { usePanelNotices } from "@/composables/dashboard/usePanelNotices";
import useCancelQuery from "@/composables/dashboard/useCancelQuery";
import useNotifications from "@/composables/useNotifications";
import type { TranslateFn } from "@/types/i18n";

/**
 * Options for usePanelEditor composable
 */
export interface UsePanelEditorOptions {
  /** The page type - determines default behavior */
  pageType: PanelEditorPageType;
  t: TranslateFn;
  /** Resolved configuration (after merging props with presets) */
  config: PanelEditorConfig;
  /** Dashboard panel data from useDashboardPanelData composable */
  dashboardPanelData: any;
  /** Whether in edit mode (editing existing panel vs creating new) */
  editMode: Ref<boolean>;
  /** External chart data (for logs mode) */
  externalChartData?: Ref<PanelEditorChartData | undefined>;
  /** Variables data (for dashboard mode) */
  variablesData?: PanelEditorVariablesData;
  /** Committed variables data (for dashboard mode - what the chart is currently using) */
  updatedVariablesData?: PanelEditorVariablesData;
  /** Function to update committed variables (dashboard mode) */
  updateCommittedVariables?: () => void;
  /** DateTime picker ref (for dashboard mode) */
  dateTimePickerRef?: Ref<any>;
  /** Selected date value */
  selectedDate?: Ref<any>;
  /** Validate panel fields (from useDashboardPanelData) */
  validatePanel?: (errors: string[], isFieldsValidationRequired?: boolean) => void;
  /** While true, render-only syncs keep the queries the chart last ran (typed text waits for Apply). */
  holdQueries?: () => boolean;
}

export interface InitChartDataOptions {
  /** Keep the queries the chart last ran instead of taking the panel's current ones. */
  keepQueries?: boolean;
}

/**
 * Combined composable for PanelEditor component.
 * Handles all shared state and actions across dashboard, metrics, and logs pages.
 */
export function usePanelEditor(options: UsePanelEditorOptions) {
  const { t } = options;
  const {
    pageType,
    config,
    dashboardPanelData,
    editMode,
    externalChartData,
    variablesData,
    updatedVariablesData,
    updateCommittedVariables,
    dateTimePickerRef,
    selectedDate,
    validatePanel,
    holdQueries,
  } = options;

  const store = useStore();
  const { showErrorNotification } = useNotifications();

  // ============================================================================
  // State Refs
  // ============================================================================

  /** Current chart data - the data currently being rendered */
  const chartData: Ref<PanelEditorChartData | undefined> = ref(undefined);

  /** Error data from chart queries */
  const errorData: PanelEditorErrorData = reactive({
    errors: [],
  });

  /** Metadata from query execution (for QueryInspector) */
  const metaData: Ref<any> = ref(null);

  /** Series data from chart rendering */
  const seriesData: Ref<any[]> = ref([]);

  /** Timestamp of last query execution */
  const lastTriggeredAt: Ref<Date | null> = ref(null);

  /** Whether to show legends dialog */
  const showLegendsDialog: Ref<boolean> = ref(false);

  /** Whether to show add to dashboard dialog */
  const showAddToDashboardDialog: Ref<boolean> = ref(false);

  /** Whether to refresh without using cache */
  const shouldRefreshWithoutCache: Ref<boolean> = ref(false);

  // ---- Warning Messages ----

  /** Server notices for the header chips, and the range warning without what the chips already show */
  const {
    panelDiagnostics,
    seriesLimit,
    maxQueryRangeWarning,
    noticeProps,
    handleResultMetadataUpdate,
    handlePanelDiagnosticsUpdate,
    handleSeriesLimitUpdate,
    handleRegionJoinUpdate,
    handleSankeyNoticeUpdate,
    handleTreemapNoticeUpdate,
    handleFunnelNoticeUpdate,
    handleFlameGraphNoticeUpdate,
    handleBoxplotNoticeUpdate,
    handleHostmapNoticeUpdate,
    handleHeatmapNoticeUpdate,
  } = usePanelNotices(() => store.state.timezone);

  /** Series limit warning message */
  const limitNumberOfSeriesWarningMessage: Ref<string> = ref("");

  /** Sparkline-unavailable warning (e.g. JOIN queries — API code 20013) */
  const sparklineWarning: Ref<string> = ref("");

  /** General error message */
  const errorMessage: Ref<string> = ref("");

  // ---- Panel State Flags ----

  /** Whether the data shown is incomplete (loading was interrupted) */
  const isPartialData: Ref<boolean> = ref(false);

  /** Whether the panel is currently loading */
  const isPanelLoading: Ref<boolean> = ref(false);

  /** Whether cached data differs from current time range */
  const isCachedDataDifferWithCurrentTimeRange: Ref<boolean> = ref(false);

  // ---- Loading State ----

  /** Whether queries are disabled (loading) */
  const disable: Ref<boolean> = ref(false);

  /**
   * Reactive object for loading state of variables and panels.
   * First try to inject from parent (e.g., Index.vue for logs page).
   * If no parent provides it, create a new one (e.g., for dashboard AddPanel).
   * This ensures PanelSchemaRenderer updates the correct state that SearchBar reads from.
   */
  const injectedLoadingState = inject<any>("variablesAndPanelsDataLoadingState", null);

  const variablesAndPanelsDataLoadingState =
    injectedLoadingState ||
    reactive({
      variablesData: {} as Record<string, boolean>,
      panels: {} as Record<string, boolean>,
      searchRequestTraceIds: {} as Record<string, string[]>,
    });

  // Provide loading state for child components (either injected or newly created)
  // This ensures PanelSchemaRenderer can inject it
  provide("variablesAndPanelsDataLoadingState", variablesAndPanelsDataLoadingState);

  /** Computed array of search request trace IDs (for cancel functionality) */
  const searchRequestTraceIds: ComputedRef<string[]> = computed(() => {
    const searchIds = Object.values(
      variablesAndPanelsDataLoadingState.searchRequestTraceIds,
    ).filter((item: any) => item.length > 0);
    return searchIds.flat() as string[];
  });

  // ---- Cancel Query Support ----
  const { traceIdRef, cancelQuery } = useCancelQuery(t);

  // ---- Hovered Series State (for chart interactions) ----
  const hoveredSeriesState = ref({
    hoveredSeriesName: "",
    panelId: -1,
    dataIndex: -1,
    seriesIndex: -1,
    hoveredTime: null as any,
    setHoveredSeriesName: function (name: string) {
      hoveredSeriesState.value.hoveredSeriesName = name ?? "";
    },
    setIndex: function (dataIndex: number, seriesIndex: number, panelId: any, hoveredTime?: any) {
      hoveredSeriesState.value.dataIndex = dataIndex ?? -1;
      hoveredSeriesState.value.seriesIndex = seriesIndex ?? -1;
      hoveredSeriesState.value.panelId = panelId ?? -1;
      hoveredSeriesState.value.hoveredTime = hoveredTime ?? null;
    },
  });

  // Provide hovered series state for child components
  provide("hoveredSeriesState", hoveredSeriesState);

  // ---- Panel Schema Renderer Ref ----
  const panelSchemaRendererRef: Ref<any> = ref(null);

  // ---- Splitter State ----
  const splitterModel: Ref<number> = ref(50);
  const expandedSplitterHeight: Ref<number | null> = ref(null);

  // ============================================================================
  // Computed Properties
  // ============================================================================

  /**
   * Check if this is initial dashboard panel data (no fields configured)
   */
  const isInitialDashboardPanelData = (): boolean => {
    return (
      dashboardPanelData.data.description === "" &&
      !dashboardPanelData.data.config.unit &&
      !dashboardPanelData.data.config.unit_custom &&
      dashboardPanelData.data.queries[0].fields.x.length === 0 &&
      dashboardPanelData.data.queries[0].fields?.breakdown?.length === 0 &&
      dashboardPanelData.data.queries[0].fields.y.length === 0 &&
      dashboardPanelData.data.queries[0].fields.z.length === 0 &&
      dashboardPanelData.data.queries[0].fields.filter.conditions.length === 0 &&
      dashboardPanelData.data.queries.length === 1
    );
  };

  const appliedSparklineEnabled = ref(false);
  let sparklineBaselineCaptured = false;
  const sparklinePendingApply = computed(
    () =>
      dashboardPanelData.data?.config?.sparkline?.enabled === true &&
      !appliedSparklineEnabled.value,
  );

  /**
   * Whether the chart is out of date (panel data differs from chart data)
   */
  const isOutDated: ComputedRef<boolean> = computed(() => {
    // Check if this is initial add panel call
    if (isInitialDashboardPanelData() && !editMode.value) return false;

    // For logs mode, we don't show outdated warning based on panel data comparison
    // since data comes from external props
    if (pageType === "logs" && externalChartData?.value) {
      return false;
    }

    // Helper function to normalize variables for comparison
    const normalizeVariables = (obj: any) => {
      const normalized = JSON.parse(JSON.stringify(obj));
      // Sort arrays to ensure consistent ordering
      if (normalized.values && Array.isArray(normalized.values)) {
        normalized.values = normalized.values
          .map((variable: any) => {
            if (Array.isArray(variable.value)) {
              variable.value.sort((a: any, b: any) =>
                JSON.stringify(a).localeCompare(JSON.stringify(b)),
              );
            }
            return variable;
          })
          .sort((a: any, b: any) => a.name.localeCompare(b.name));
      }
      return normalized;
    };

    // For dashboard mode, also compare variables
    let variablesChanged = false;
    if (config.showVariablesSelector && variablesData && updatedVariablesData) {
      const normalizedCurrent = normalizeVariables(variablesData);
      const normalizedRefreshed = normalizeVariables(updatedVariablesData);
      variablesChanged = !isEqual(normalizedCurrent, normalizedRefreshed);
    }

    // chartData not yet initialized — don't show "not up to date" banner
    if (!chartData.value) return false;

    // Compare chart data with panel data
    const configChanged = !isEqual(
      JSON.parse(JSON.stringify(chartData.value ?? {})),
      JSON.parse(JSON.stringify(dashboardPanelData.data ?? {})),
    );

    let configNeedsApiCall = false;
    if (configChanged) {
      configNeedsApiCall = checkIfConfigChangeRequiredApiCallOrNot(
        chartData.value,
        dashboardPanelData.data,
      );
    }

    return configNeedsApiCall || variablesChanged || sparklinePendingApply.value;
  });

  /**
   * Current panel data (combines renderer data with config)
   * Used by ShowLegendsPopup
   */
  const currentPanelData = computed(() => {
    const rendererData = panelSchemaRendererRef.value?.panelData || {};
    return {
      ...rendererData,
      config: dashboardPanelData.data.config || {},
    };
  });

  /**
   * Whether the component is in loading state
   */
  const isLoading: ComputedRef<boolean> = computed(() => {
    return searchRequestTraceIds.value.length > 0 || disable.value;
  });

  // ============================================================================
  // Action Functions
  // ============================================================================

  /**
   * Run the chart query
   * @param withoutCache - If true, bypass cache (enterprise feature)
   */
  const runQuery = (withoutCache = false): void => {
    try {
      // Validate panel fields before running query.
      // Uses validatePanel from useDashboardPanelData which checks all field requirements
      if (validatePanel) {
        const errors = errorData.errors;
        errors.splice(0);
        validatePanel(errors, true);

        if (errors.length) {
          showErrorNotification(t("toastMessages.composables.thereAreSomeErrorsPleaseFix"));
          // Do not return early — query still fires to allow partial results
        }
      }

      // Set cache flag
      shouldRefreshWithoutCache.value = withoutCache;

      // For dashboard mode, commit the current variable values
      if (config.showVariablesSelector && updateCommittedVariables) {
        updateCommittedVariables();
      }

      // Copy the data object excluding the reactivity
      chartData.value = JSON.parse(JSON.stringify(dashboardPanelData.data));
      // Applied — capture the sparkline state so the "pending" banner clears.
      appliedSparklineEnabled.value = dashboardPanelData.data?.config?.sparkline?.enabled === true;

      // Refresh the date time picker if available
      if (dateTimePickerRef?.value) {
        dateTimePickerRef.value.refresh();
      }

      // Update datetime
      if (selectedDate?.value) {
        updateDateTime(selectedDate.value);
      }
    } catch (err) {
      // Error during query execution - silently handle
      console.error("Error during runQuery:", err);
    }
  };

  /** Shows validation errors the way runQuery does, without running anything. */
  const reportValidationErrors = (errors: string[]): void => {
    errorData.errors.splice(0, errorData.errors.length, ...errors);
    if (errors.length) {
      showErrorNotification(t("toastMessages.composables.thereAreSomeErrorsPleaseFix"));
    }
  };

  /**
   * Handle chart API errors
   * @param errorMsg - Error message from chart API
   */
  const handleChartApiError = (errorMsg: any): void => {
    if (typeof errorMsg === "string") {
      errorMessage.value = errorMsg;
      const errorList = errorData.errors ?? [];
      errorList.splice(0);
      errorList.push(errorMsg);
    } else if (errorMsg?.message) {
      errorMessage.value = errorMsg.message ?? "";
      const errorList = errorData.errors ?? [];
      errorList.splice(0);
      errorList.push(errorMsg.message);
    } else {
      errorMessage.value = "";
    }
  };

  /**
   * Handle last triggered at timestamp update
   * @param data - Timestamp data
   */
  const handleLastTriggeredAtUpdate = (data: any): void => {
    lastTriggeredAt.value = data;
  };

  /**
   * Handle series limit warning message
   * @param message - Warning message
   */
  const handleLimitNumberOfSeriesWarningMessage = (message: string): void => {
    limitNumberOfSeriesWarningMessage.value = message;
  };

  const handleSparklineWarningUpdate = (message: string): void => {
    sparklineWarning.value = message;
  };

  /**
   * Handle partial data update from PanelSchemaRenderer
   * @param value - Whether data is partial (loading was interrupted)
   */
  const handleIsPartialDataUpdate = (value: boolean): void => {
    isPartialData.value = value;
  };

  /**
   * Handle loading state change from PanelSchemaRenderer
   * @param value - Whether panel is loading
   */
  const handleLoadingStateChange = (value: boolean): void => {
    isPanelLoading.value = value;
  };

  /**
   * Handle cached data differs from current time range update
   * @param value - Whether cached data differs from current time range
   */
  const handleIsCachedDataDifferWithCurrentTimeRangeUpdate = (value: boolean): void => {
    isCachedDataDifferWithCurrentTimeRange.value = value;
  };

  /**
   * Update metadata value
   * @param metadata - Metadata from query
   */
  const metaDataValue = (metadata: any): void => {
    metaData.value = metadata;
  };

  /**
   * Update series data
   * @param data - Series data from chart
   */
  const seriesDataUpdate = (data: any): void => {
    seriesData.value = data;
  };

  /**
   * Collapse or expand the field list sidebar
   */
  const collapseFieldList = (): void => {
    if (dashboardPanelData.layout.showFieldList) {
      dashboardPanelData.layout.splitter = 0;
      dashboardPanelData.layout.showFieldList = false;
    } else {
      dashboardPanelData.layout.splitter = 20;
      dashboardPanelData.layout.showFieldList = true;
    }
  };

  /**
   * Handle layout splitter update (triggers resize)
   */
  const layoutSplitterUpdated = (): void => {
    window.dispatchEvent(new Event("resize"));
  };

  /**
   * Handle query splitter update
   * @param newHeight - New height value
   */
  const querySplitterUpdated = (newHeight: any): void => {
    window.dispatchEvent(new Event("resize"));
    if (dashboardPanelData.layout.showQueryBar) {
      expandedSplitterHeight.value = newHeight;
    }
  };

  /**
   * Update VRL function field list
   * @param fieldList - List of fields
   */
  /**
   * Build alias list for a given query index (used to filter out non-VRL fields)
   */
  // Helper to get/init per-query field cache in meta
  const getQueryFields = (queryIndex: number) => {
    if (!dashboardPanelData.meta.queryFields[queryIndex]) {
      dashboardPanelData.meta.queryFields[queryIndex] = {
        customQueryFields: [],
        vrlFunctionFieldList: [],
      };
    }
    return dashboardPanelData.meta.queryFields[queryIndex];
  };

  const collectAliasesOf = (query: any, chartType?: string): string[] => {
    const aliases: string[] = [];
    if (!query) return aliases;

    ["x", "y", "z", "breakdown"].forEach((axis) => {
      query?.fields?.[axis]?.forEach((it: any) => {
        if (!it.isDerived && it.alias) aliases.push(it.alias);
      });
    });
    // A builder box plot returns its y statistics under derived aliases, not as the y alias itself.
    if (chartType === "boxplot" && !query.customQuery) {
      query.fields?.y?.forEach((it: any) => {
        if (it.alias) aliases.push(...boxplotStatAliases(it.alias));
      });
    }

    const specialFields = [
      "latitude",
      "longitude",
      "weight",
      "source",
      "target",
      "value",
      "name",
      "value_for_maps",
    ];
    specialFields.forEach((fieldName) => {
      const field = query?.fields?.[fieldName];
      if (field?.alias && !field?.isDerived) aliases.push(field.alias);
    });

    return aliases;
  };

  // Results can land after further edits, so the aliases of the query that produced them count too.
  const collectFieldAliasesForQuery = (queryIndex: number): string[] => [
    ...collectAliasesOf(dashboardPanelData.data.queries[queryIndex], dashboardPanelData.data.type),
    ...collectAliasesOf(chartData.value?.queries?.[queryIndex], chartData.value?.type),
  ];

  const buildAliasListForQuery = (queryIndex: number): string[] => {
    const query = dashboardPanelData.data.queries[queryIndex];
    if (!query) return [];

    const aliasList: string[] = [];
    const queries = dashboardPanelData.data.queries ?? [];
    queries.forEach((_q: any, idx: number) => {
      aliasList.push(...collectFieldAliasesForQuery(idx));
      const qf = dashboardPanelData.meta.queryFields[idx];
      if (qf) {
        qf.customQueryFields.forEach((it: any) => aliasList.push(it.name));
      }
    });

    return aliasList;
  };

  const updateVrlFunctionFieldList = (fieldList: any): void => {
    const currentQueryIndex = dashboardPanelData.layout.currentQueryIndex;

    // New format: fieldList is string[][] (one array per query index)
    if (Array.isArray(fieldList) && Array.isArray(fieldList[0])) {
      const perQueryFields: string[][] = fieldList;

      // Store each query's VRL field list in meta.queryFields
      perQueryFields.forEach((fields: string[], queryIndex: number) => {
        const query = dashboardPanelData.data.queries[queryIndex];
        if (!query) return;
        const aliasList = buildAliasListForQuery(queryIndex);
        const filteredFieldList = fields
          .filter(
            (field: string) =>
              !aliasList.some((alias: string) => alias.toLowerCase() === field.toLowerCase()),
          )
          .map((field: string) => ({ name: field, type: "Utf8" }));
        getQueryFields(queryIndex).vrlFunctionFieldList = filteredFieldList;
      });

      // Sync active query's VRL fields to shared meta for the field selector UI
      const activeQf = dashboardPanelData.meta.queryFields[currentQueryIndex];
      dashboardPanelData.meta.stream.vrlFunctionFieldList = activeQf?.vrlFunctionFieldList ?? [];
      return;
    }

    // Legacy format: fieldList is string[] (single query)
    const aliasList = buildAliasListForQuery(currentQueryIndex);
    const filteredFieldList = (fieldList as string[])
      .filter(
        (field: any) =>
          !aliasList.some((alias: string) => alias.toLowerCase() === field.toLowerCase()),
      )
      .map((field: any) => ({ name: field, type: "Utf8" }));

    getQueryFields(currentQueryIndex).vrlFunctionFieldList = filteredFieldList;
    dashboardPanelData.meta.stream.vrlFunctionFieldList = filteredFieldList;
  };

  /**
   * Handle data zoom event (chart zoom)
   * @param event - Zoom event with start and end
   * @returns Object with start and end dates for parent to handle
   */
  const onDataZoom = (event: any): { start: Date; end: Date } => {
    const selectedDateObj = {
      start: new Date(event.start),
      end: new Date(event.end),
    };

    // Truncate seconds and milliseconds from the dates
    selectedDateObj.start.setSeconds(0, 0);
    selectedDateObj.end.setSeconds(0, 0);

    // Compare the truncated dates
    if (selectedDateObj.start.getTime() === selectedDateObj.end.getTime()) {
      // Increment the end date by 1 minute
      selectedDateObj.end.setMinutes(selectedDateObj.end.getMinutes() + 1);
    }

    // For dashboard mode, update datetime picker if available
    if (dateTimePickerRef?.value) {
      dateTimePickerRef.value.setCustomDate("absolute", selectedDateObj);
    }

    return selectedDateObj;
  };

  /**
   * Cancel running queries
   */
  const cancelRunningQuery = (): void => {
    traceIdRef.value = searchRequestTraceIds.value;
    cancelQuery();
  };

  /**
   * Reset error state
   */
  const resetErrors = (): void => {
    errorData.errors.splice(0);
    errorMessage.value = "";
    maxQueryRangeWarning.value = "";
    limitNumberOfSeriesWarningMessage.value = "";
    sparklineWarning.value = "";
  };

  /**
   * Update the datetime for queries
   * @param dateTime - The new datetime object
   */
  const updateDateTime = (dateTime: PanelEditorDateTime): void => {
    if (dateTime) {
      dashboardPanelData.meta.dateTime = {
        start_time: new Date(dateTime.start_time),
        end_time: new Date(dateTime.end_time),
      };
    }
  };

  // ============================================================================
  // Watchers
  // ============================================================================

  const copyPanel = (source: any, keepQueries = false) => {
    const copy = JSON.parse(JSON.stringify(source));
    if (keepQueries && chartData.value?.queries) {
      copy.queryType = chartData.value.queryType;
      copy.queries = JSON.parse(JSON.stringify(chartData.value.queries));
    }
    return copy;
  };

  // Sync, so errors reported in the same tick right after the type change are kept. Warnings
  // stay: they mirror renderer state that is re-emitted only when it changes.
  watch(
    () => dashboardPanelData.data.type,
    () => {
      errorData.errors.splice(0);
    },
    { flush: "sync" },
  );

  // Watch for chart type changes - update chartData
  watch(
    () => dashboardPanelData.data.type,
    async () => {
      await nextTick();
      chartData.value = copyPanel(dashboardPanelData.data, holdQueries?.() ?? false);
    },
  );

  // Watch for config changes - auto-apply if no API call needed
  watch(
    () => dashboardPanelData.data.config,
    () => {
      const candidate = copyPanel(dashboardPanelData.data, holdQueries?.() ?? false);
      // Check if the config change requires an API call
      const needsApiCall = checkIfConfigChangeRequiredApiCallOrNot(chartData.value, candidate);

      // If no API call needed, auto-apply the config change
      if (!needsApiCall) {
        chartData.value = candidate;
      }
    },
    { deep: true },
  );

  // Watch for config panel open/close - trigger resize
  watch(
    () => dashboardPanelData.layout.isConfigPanelOpen,
    () => {
      window.dispatchEvent(new Event("resize"));
    },
  );

  // Watch isOutDated - trigger resize
  watch(isOutDated, () => {
    window.dispatchEvent(new Event("resize"));
  });

  // Watch splitter changes - sync showFieldList
  watch(
    () => dashboardPanelData.layout.splitter,
    (newVal) => {
      if (newVal > 0 && !dashboardPanelData.layout.showFieldList) {
        dashboardPanelData.layout.showFieldList = true;
      } else if (newVal === 0 && dashboardPanelData.layout.showFieldList) {
        dashboardPanelData.layout.showFieldList = false;
      }
    },
  );

  // Watch query bar visibility - update splitter
  watch(
    () => dashboardPanelData.layout.showQueryBar,
    (newValue) => {
      if (!newValue) {
        dashboardPanelData.layout.querySplitter = 41;
      } else {
        if (expandedSplitterHeight.value !== null) {
          dashboardPanelData.layout.querySplitter = expandedSplitterHeight.value;
        }
      }
    },
  );

  // On query tab switch, restore the active query's VRL field list into the
  // shared meta view from the per-query cache (meta.queryFields — the canonical
  // source), so the Fields panel reflects the current query's VRL fields.
  watch(
    () => dashboardPanelData.layout.currentQueryIndex,
    (idx) => {
      dashboardPanelData.meta.stream.vrlFunctionFieldList =
        dashboardPanelData.meta.queryFields?.[idx]?.vrlFunctionFieldList ?? [];
    },
  );

  // Watch loading state - update disable
  watch(variablesAndPanelsDataLoadingState, () => {
    const panelsValues = Object.values(variablesAndPanelsDataLoadingState.panels);
    disable.value = panelsValues.some((item: any) => item === true);
  });

  // Check if externalChartData has actual VALUE (not just if the ref exists)
  // A ref is always truthy even if its value is undefined, so we must check .value
  const hasExternalChartData = externalChartData && externalChartData.value !== undefined;

  // Watch external chart data (for logs mode) - sync to internal state
  // Only set up this watcher if externalChartData actually has data
  if (hasExternalChartData) {
    watch(
      externalChartData,
      (newData) => {
        if (newData) {
          chartData.value = JSON.parse(JSON.stringify(newData));
        }
      },
      { immediate: true },
    );
  }

  // ---- Chart Data Initialization ----

  /**
   * Initialize chartData from dashboardPanelData.
   * Called by parent component (e.g., AddPanel) after loading panel data in onMounted.
   *
   * @param data - Optional data to initialize with. If not provided, uses dashboardPanelData.data
   */
  const initChartData = (data?: any, initOptions: InitChartDataOptions = {}) => {
    const keepQueries = initOptions.keepQueries ?? false;
    const sourceData = data ?? dashboardPanelData.data;
    if (sourceData) {
      chartData.value = copyPanel(sourceData, keepQueries);
    } else {
      chartData.value = {};
    }

    // Re-sync the baseline after Vue flushes any load-time reactive updates to
    // dashboardPanelData.data, so isOutDated doesn't falsely show "chart not up
    // to date" on edit load.
    nextTick(() => {
      chartData.value = copyPanel(dashboardPanelData.data, keepQueries);
      // Capture the sparkline baseline only on the first (load) init; later inits
      // fire on every config edit and must NOT clear the pending banner.
      if (!sparklineBaselineCaptured) {
        appliedSparklineEnabled.value =
          dashboardPanelData.data?.config?.sparkline?.enabled === true;
        sparklineBaselineCaptured = true;
      }
    });
  };

  // ============================================================================
  // Return
  // ============================================================================

  return {
    // State refs
    chartData,
    errorData,
    metaData,
    seriesData,
    lastTriggeredAt,
    showLegendsDialog,
    showAddToDashboardDialog,
    shouldRefreshWithoutCache,
    maxQueryRangeWarning,
    panelDiagnostics,
    seriesLimit,
    noticeProps,
    limitNumberOfSeriesWarningMessage,
    sparklineWarning,
    errorMessage,
    isPartialData,
    isPanelLoading,
    isCachedDataDifferWithCurrentTimeRange,
    disable,
    searchRequestTraceIds,
    hoveredSeriesState,
    panelSchemaRendererRef,
    splitterModel,
    expandedSplitterHeight,
    variablesAndPanelsDataLoadingState,

    // Computed
    isOutDated,
    sparklinePendingApply,
    isLoading,
    currentPanelData,
    isInitialDashboardPanelData,

    // Actions
    initChartData,
    runQuery,
    reportValidationErrors,
    handleChartApiError,
    handleLastTriggeredAtUpdate,
    handleLimitNumberOfSeriesWarningMessage,
    handleSparklineWarningUpdate,
    handleIsPartialDataUpdate,
    handleLoadingStateChange,
    handleIsCachedDataDifferWithCurrentTimeRangeUpdate,
    handleResultMetadataUpdate,
    handlePanelDiagnosticsUpdate,
    handleSeriesLimitUpdate,
    handleRegionJoinUpdate,
    handleSankeyNoticeUpdate,
    handleTreemapNoticeUpdate,
    handleFunnelNoticeUpdate,
    handleFlameGraphNoticeUpdate,
    handleBoxplotNoticeUpdate,
    handleHostmapNoticeUpdate,
    handleHeatmapNoticeUpdate,
    metaDataValue,
    seriesDataUpdate,
    collapseFieldList,
    layoutSplitterUpdated,
    querySplitterUpdated,
    updateVrlFunctionFieldList,
    onDataZoom,
    cancelRunningQuery,
    resetErrors,
    updateDateTime,
  };
}
