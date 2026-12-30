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

import {
  ref,
  watch,
  reactive,
  toRefs,
  onMounted,
  onUnmounted,
  toRaw,
  markRaw,
  inject,
  hasInjectionContext,
  computed,
} from "vue";
import queryService from "../../services/search";
import { hasQueryManager } from "@/utils/queryManager";
import { useStore } from "vuex";

import { usePanelCache } from "./usePanelCache";
import {
  cachedWindowDiffers,
  hasResultRows,
  usePanelRefreshAfterRestore,
} from "./usePanelRefreshAfterRestore";
import { useFailedRefreshHold } from "./panelFailedRefreshHold";
import { isEqual, omit } from "lodash-es";

import { useAnnotations } from "./useAnnotations";
import { deployMarkerScope } from "./deployMarkerScope";
import useHttpStreamingSearch from "../useStreamingSearch";
import { checkIfConfigChangeRequiredApiCallOrNot } from "@/utils/dashboard/checkConfigChangeApiCall";
import { isHistogramHeatmap } from "@/utils/dashboard/promql/shared/histogramBuckets";
import { usePanelPromQLExecutor } from "./usePanelPromQLExecutor";
import { usePanelSQLExecutor } from "./usePanelSQLExecutor";
import useStreams from "@/composables/useStreams";
import { gt } from "@/types/i18n";
import { getEnrichmentTableRange } from "@/utils/dashboard/streamLifetime";

import { isSkippedByPanelRefresh, settlePanelRefresh } from "@/utils/dashboard/customChartRun";
import { usePanelVariableSubstitution } from "./usePanelVariableSubstitution";
import { usePanelSearchHandlers } from "./usePanelSearchHandlers";
import { DASHBOARD_FRESH_PANEL_TIME } from "./dashboardFreshPanelTime";
import { PANEL_CACHE_WHOLE_ONLY } from "./panelCacheWholeOnly";
import { parseSearchError } from "@/utils/query/searchError";
import { PANEL_KEY_IGNORED_PATHS, normalizeVariablesForCache } from "@/composables/query/panelKey";
import { isCustomQueryVariable } from "@/utils/dashboard/variables/queryVariableUtils";
import { isMarkedPartial, summarizePanelDiagnostics } from "@/utils/dashboard/panelDiagnostics";

/**
 * debounce time in milliseconds for panel data loader
 */
const PANEL_DATA_LOADER_DEBOUNCE_TIME = 50;

export const usePanelDataLoader = (
  panelSchema: any,
  selectedTimeObj: any,
  variablesData: any,
  chartPanelRef: any,
  forceLoad: any,
  searchType: any,
  dashboardId: any,
  folderId: any,
  reportId: any,
  runId?: any,
  tabId?: any,
  tabName?: any,
  searchResponse?: any,
  is_ui_histogram?: any,
  dashboardName?: any,
  folderName?: any,
  shouldRefreshWithoutCache?: any,
  regionClusterParams?: any,
  allowAnnotationsAPI?: any,
  injectedPromqlData?: any,
  onLoadEndedWithoutFetch?: (shown: boolean) => void,
) => {
  const PANEL_DATA_LOADER_DEBUG = false;
  const log = (...args: any[]) => {
    if (PANEL_DATA_LOADER_DEBUG) {
      console.log(panelSchema?.value?.title + ": ", ...args);
    }
  };
  let runCount = 0;

  const resolveFreshPanelTime = hasInjectionContext()
    ? inject(DASHBOARD_FRESH_PANEL_TIME, undefined)
    : undefined;
  const cachesWholeOnly = hasInjectionContext() && inject(PANEL_CACHE_WHOLE_ONLY, false);
  // A variable change reloads without a new time prop, so that reload resolves its own.
  let isVariablesTriggeredLoad = false;

  const store = useStore();
  const { getStream } = useStreams(gt);

  const getRegionClusterParams = () => {
    if (regionClusterParams?.value?.regions || regionClusterParams?.value?.clusters) {
      return {
        regions: regionClusterParams.value.regions,
        clusters: regionClusterParams.value.clusters,
      };
    }
    return {};
  };

  const { fetchQueryDataWithHttpStream, cancelStreamQueryBasedOnRequestId } =
    useHttpStreamingSearch();

  const { refreshAnnotations } = useAnnotations(
    store.state.selectedOrganization.identifier,
    dashboardId?.value,
    panelSchema.value.id,
    allowAnnotationsAPI?.value,
    () => deployMarkerScope(panelSchema.value, variablesData?.value, store),
  );

  const shouldFetchAnnotations = () => {
    return [
      "area",
      "area-stacked",
      "bar",
      "h-bar",
      "line",
      "scatter",
      "stacked",
      "h-stacked",
      "state-timeline",
    ].includes(panelSchema.value.type);
  };

  /**
   * Calculate cache key for panel
   * @returns cache key
   */
  const getCacheKey = () => ({
    panelSchema: toRaw(panelSchema.value),
    variablesData: JSON.parse(
      JSON.stringify([
        ...(getDependentVariablesData() || []),
        ...(getDynamicVariablesData() || []),
      ]),
    ),
    forceLoad: toRaw(forceLoad.value),
    // searchType: toRaw(searchType.value),
    dashboardId: toRaw(dashboardId?.value),
    folderId: toRaw(folderId?.value),
  });

  // `dashboardId` can change in place, so a run keeps the entry it started with and never fills another's.
  const currentCacheEntry = () => ({
    cache: usePanelCache(
      folderId?.value,
      dashboardId?.value,
      panelSchema.value.id,
      store.state.selectedOrganization?.identifier ?? "",
    ),
    key: getCacheKey(),
  });
  type PanelCacheEntry = ReturnType<typeof currentCacheEntry>;
  let lastLoadedDashboardId = dashboardId?.value;
  let lastLoadedRefreshKey = selectedTimeObj?.value?.refreshKey;
  const countRun = () => {
    runCount++;
    lastLoadedDashboardId = dashboardId?.value;
    lastLoadedRefreshKey = selectedTimeObj?.value?.refreshKey;
  };

  const state = reactive({
    data: [] as any,
    loading: false,
    errorDetail: {
      message: "",
      code: "" as string | number,
    },
    // One error per query that failed while another query of the panel still drew.
    queryFailures: [] as string[],
    metadata: {
      queries: [] as any,
      seriesLimiting: undefined as
        | {
            totalMetricsReceived: number;
            uniqueSeriesSeen: number;
            metricsStored: number;
            maxSeries: number;
            histogramsSeen?: number[];
          }
        | undefined,
    } as {
      queries: any;
      seriesLimiting?: {
        totalMetricsReceived: number;
        uniqueSeriesSeen: number;
        metricsStored: number;
        maxSeries: number;
        histogramsSeen?: number[];
      };
    },
    annotations: [] as any,
    resultMetaData: [] as any, // 2D array: [queryIndex][partitionIndex]
    // Metric sparkline: per-query histogram hits from a 2nd is_ui_histogram fetch.
    sparklineData: [] as any,
    // Non-blocking warning when the sparkline histogram is unavailable for the
    // query (e.g. JOIN/UNION/CTE/DISTINCT/LIMIT — API code 20013). The metric
    // value still renders; this is surfaced as a panel-header warning.
    sparklineWarning: "" as string,
    lastTriggeredAt: null as any,
    isCachedDataDifferWithCurrentTimeRange: false,
    searchRequestTraceIds: <string[]>[],
    isOperationCancelled: false,
    loadingTotal: 0,
    loadingCompleted: 0,
    loadingProgressPercentage: 0,
    isPartialData: false,
  });

  // observer for checking if panel is visible on the screen
  let observer: any = null;

  // is panel currently visible or not
  const isVisible: any = ref(false);

  const refreshAfterRestore = usePanelRefreshAfterRestore({ state, panelSchema, dashboardId });
  const failedRefreshHold = useFailedRefreshHold(state, () => panelSchema.value);

  // Until the first load settles the panel has no answer yet, so "No Data" would flash over a cached result.
  const isFirstLoadSettled = ref(false);
  // Counts the answers taken from the cache: one without rows looks like the emptied buffer of a new run.
  const restoreCount = ref(0);
  let latestLoadCall = 0;
  // A single-panel refresh ends when its targets settle; until then, every other custom chart skips its re-runs.
  const settleLoad = () => {
    isFirstLoadSettled.value = true;
    settlePanelRefresh(panelSchema.value?.id);
  };
  watch(
    () => state.loading,
    (loading) => {
      if (!loading) settleLoad();
    },
    { flush: "sync" },
  );
  // A streamed chunk is already an answer, so the panel renders it instead of waiting for the stream to end.
  watch(
    () => hasResultRows(state.data),
    (hasRows) => {
      if (hasRows) isFirstLoadSettled.value = true;
    },
    { flush: "sync" },
  );

  // The shown rows are a run's whole answer. isPartialData cannot tell: the next load resets it while they still show.
  let isShownResultWhole = false;

  const writeStateToCache = async (
    { cache, key }: PanelCacheEntry,
    cacheTimeRange: { start_time: number; end_time: number },
  ) => {
    if (!isShownResultWhole) return;
    await cache.savePanelCache(key, { ...toRaw(state) }, cacheTimeRange);
  };

  const saveCurrentStateToCache = async () => {
    refreshAfterRestore.markIfComplete();
    // Restore rejects an incomplete state, so writing one would only delete the last complete entry.
    if (state.loading || state.isPartialData || state.errorDetail?.message) return;
    if (cachesWholeOnly && isMarkedPartial(state.resultMetaData)) return;
    isShownResultWhole = true;
    if (renderedTimeRange)
      await writeStateToCache(renderedTimeRange.entry, renderedTimeRange.picked);
  };

  interface RenderedTimeRange {
    start: number;
    end: number;
    entry: PanelCacheEntry;
    /** The picker's range of that run, which the next open compares. */
    picked: { start_time: number; end_time: number };
  }
  // The window the displayed data was produced with — the executed range on a
  // live run, the entry's range on a cache restore. Can differ from the picker.
  let renderedTimeRange: RenderedTimeRange | null = null;
  // That of the restored rows, while the refresh queued behind them runs.
  let heldTimeRange: RenderedTimeRange | null = null;

  // Refetch annotations alone (after an annotation save/delete) — the panel's
  // query result is untouched, so re-running loadData would be wasted work.
  const reloadAnnotations = async () => {
    const window = renderedTimeRange;
    if (!shouldFetchAnnotations() || !window) return;
    try {
      const annotationList = await refreshAnnotations(window.start, window.end);
      // Another run's rows are on screen by now, and saving them would stamp them with this window.
      if (renderedTimeRange !== window) return;
      state.annotations = annotationList || [];
      // Write through, or the cached panel entry restores the stale list. Keep
      // the entry's cacheTimeRange as the data's window — the picker may have
      // moved since the displayed result was produced.
      await writeStateToCache(window.entry, { start_time: window.start, end_time: window.end });
    } catch (error) {
      console.error("Failed to refresh annotations:", error);
    }
  };

  // Wire up variable substitution composable
  // (owns the currentDependentVariablesData / currentDynamicVariablesData snapshots)
  const {
    getCurrentDependentVariablesData,
    getCurrentDynamicVariablesData,
    getDependentVariablesData,
    getDynamicVariablesData,
    ifPanelVariablesCompletedLoading,
    variablesDataUpdated,
    replaceQueryValue,
    applyDynamicVariables,
  } = usePanelVariableSubstitution({
    panelSchema,
    variablesData,
    chartPanelRef,
    store,
    log,
  });

  let abortController = new AbortController();

  // [START] --------- New Functions ------------------------------------------

  // This function acts as a debounce and helps to reduce to continue execution
  // with old values when too many frequent updates are made to schema
  const waitForTimeout = (signal: AbortSignal) => {
    return new Promise<void>((resolve, reject) => {
      // wait for timeout
      // and abort if abort signal received
      const timeoutId = setTimeout(resolve, PANEL_DATA_LOADER_DEBOUNCE_TIME);

      // Listen to the abort signal
      signal.addEventListener("abort", () => {
        clearTimeout(timeoutId);
        reject(new Error("Aborted waiting for loading"));
      });
    });
  };

  // an async function that waits for the panel to become visible
  const waitForThePanelToBecomeVisible = (signal: any) => {
    return new Promise<void>((resolve, reject) => {
      // Immediately resolve if forceLoad is true
      if (forceLoad.value == true) {
        resolve();
        return;
      }
      // Immediately resolve if isVisible is already true
      if (isVisible.value) {
        resolve();
        return;
      }

      // Watch for changes in isVisible
      const stopWatching = watch(isVisible, (newValue) => {
        if (newValue) {
          resolve();
          stopWatching(); // Stop watching once isVisible is true
        }
      });

      // Listen to the abort signal
      signal.addEventListener("abort", () => {
        stopWatching(); // Stop watching on abort
        reject(new Error("Aborted waiting for loading"));
      });
    });
  };

  // an async function that waits for the variables to load
  const waitForTheVariablesToLoad = (signal: any) => {
    return new Promise<void>((resolve, reject) => {
      log("waitForTheVariablesToLoad: entering...");

      // PROGRESSIVE LOADING: Check if PANEL-SPECIFIC variables are ready
      // This allows panels to load as soon as THEIR dependencies are ready
      // instead of waiting for ALL dashboard variables to finish loading
      if (ifPanelVariablesCompletedLoading()) {
        log("waitForTheVariablesToLoad: panel variables are already loaded");
        resolve();
        return;
      }

      // Watch for changes in variables data
      const stopWatching = watch(
        () => variablesData.value,
        () => {
          // Check if panel-specific variables are ready
          if (ifPanelVariablesCompletedLoading()) {
            log("waitForTheVariablesToLoad: panel variables are loaded (inside watch)");
            resolve();
            stopWatching(); // Stop watching once panel variables are ready
          }
        },
        { deep: true }, // Watch nested properties
      );

      // Listen to the abort signal
      signal.addEventListener("abort", () => {
        stopWatching(); // Stop watching on abort
        reject(new Error("Aborted waiting for loading"));
      });
    });
  };

  const cancelQueryAbort = () => {
    // Before the restore below, which may put the cached result back over the streamed rows.
    flushHitsBuffer();
    const keptRestoredResult = refreshAfterRestore.release(true);
    if (keptRestoredResult) {
      // What still arrives of the run, such as its annotations, belongs to no rows on screen.
      invalidateRun();
      renderedTimeRange = heldTimeRange;
      isShownResultWhole = !state.errorDetail?.message;
    }
    // Only set isPartialData to true if the panel was still loading
    if (state.loading && !keptRestoredResult) {
      state.isPartialData = true; // Set to true when cancelled
    }
    state.loading = false;
    state.isOperationCancelled = true;

    if (state.searchRequestTraceIds?.length > 0) {
      try {
        state.searchRequestTraceIds.forEach((traceId) => {
          cancelStreamQueryBasedOnRequestId({
            trace_id: traceId,
            org_id: store?.state?.selectedOrganization?.identifier,
          });
        });
      } catch (error) {
        console.error("Error during Stream cleanup:", error);
      } finally {
        state.searchRequestTraceIds = [];
      }
    }
    if (abortController) {
      abortController?.abort();
    }
    // Nothing to save: a whole result was saved when its run ended, and saving it now would stamp it with the new window.
  };

  // Aborting the controller only stops the client; the superseded searches keep running server-side until cancelled.
  const cancelSupersededSearches = () => {
    const traceIds = state.searchRequestTraceIds ?? [];
    if (!traceIds.length) return;
    state.searchRequestTraceIds = [];
    cancelSearches(traceIds);
  };

  const cancelSearches = (traceIds: string[]) => {
    const orgId = store?.state?.selectedOrganization?.identifier;
    try {
      traceIds.forEach((traceId: string) => {
        cancelStreamQueryBasedOnRequestId({ trace_id: traceId, org_id: orgId });
      });
      if (hasQueryManager()) {
        queryService.delete_running_queries(orgId, traceIds)?.catch?.(() => {});
      }
    } catch (error) {
      console.error("Error cancelling searches:", error);
    }
  };

  const loadData = async () => {
    const loadCall = ++latestLoadCall;
    let fetched = false;
    let shown = false;
    failedRefreshHold.loadScheduled();
    log("[usePanelDataLoader] " + panelSchema?.value?.title + ": loadData() PROCEEDING");

    // Only reset isPartialData if we're starting a fresh load and not restoring from cache
    if (runCount > 0 && !state.isOperationCancelled) {
      state.isPartialData = false;
    }

    try {
      log("loadData: entering...");
      state.loadingTotal = 0;
      state.loadingCompleted = 0;
      state.loadingProgressPercentage = 0;
      // Check and abort the previous call if necessary
      if (abortController) {
        log("loadData: aborting previous function call (if any)");
        cancelSupersededSearches();
        abortController.abort();
      }

      invalidateRun();

      // Create a new AbortController for the new operation
      const runController = new AbortController();
      abortController = runController;
      // Injected-data path: the caller already fetched the PromQL results and
      // owns the fetch lifecycle (the metrics explorer's preview queue —
      // concurrency-capped, viewport-gated, cancellable, cached). Render those
      // results directly instead of firing our own query_range. Skips the
      // debounce, cache restore, visibility and variable waits — the caller
      // already gated all of that. See MetricCard. Runs before the query check
      // because injected callers (public dashboards) may carry no query text.
      if (injectedPromqlData?.value != null) {
        log("loadData: rendering injected PromQL data");
        state.loading = false;
        state.isOperationCancelled = false;
        state.isPartialData = false;
        state.data = markRaw(injectedPromqlData.value.data ?? []);
        state.metadata = injectedPromqlData.value.metadata ?? { queries: [] };
        state.resultMetaData = injectedPromqlData.value.resultMetaData ?? [];
        state.annotations = [];
        state.errorDetail = injectedPromqlData.value.errorDetail ?? { message: "", code: "" };
        state.queryFailures = [];
        runCount++;
        shown = true;
        return;
      }

      // Checking if there are queries to execute
      if (!panelSchema.value.queries?.length || !hasAtLeastOneQuery()) {
        log("loadData: there are no queries to execute");
        state.loading = false;
        state.isOperationCancelled = false;
        state.data = [];
        state.metadata = {
          queries: [],
        };
        state.resultMetaData = [];
        return;
      }

      log("loadData: now waiting for the timeout to avoid frequent updates");

      await waitForTimeout(runController.signal);

      log("loadData: now waiting for the panel to become visible");

      state.lastTriggeredAt = new Date().getTime();

      // The superseded run was aborted above, so an off-screen panel must not keep reporting it as loading.
      if (!isVisible.value && forceLoad?.value != true) {
        state.loading = false;
        // An off-screen target loads only once shown, so it must not hold a single-panel refresh open.
        settlePanelRefresh(panelSchema.value?.id);
      }

      // Wait for visibility BEFORE the cache restore below — restoring first
      // rendered every cached panel on mount, visible or not.
      await waitForThePanelToBecomeVisible(runController.signal);

      const isNewEntry = runCount == 0 || dashboardId?.value !== lastLoadedDashboardId;
      const isRefresh = selectedTimeObj?.value?.refreshKey !== lastLoadedRefreshKey;
      // if force load is true, skip restoring from cache
      if (isNewEntry && !isRefresh && forceLoad?.value != true) {
        log("loadData: panelcache: first run of this dashboardId");
        // restore from the cache and return
        const isRestoredFromCache = await restoreFromCache(runController.signal);
        if (runController.signal.aborted) return;
        log("loadData: panelcache: isRestoredFromCache", isRestoredFromCache);
        if (isRestoredFromCache) {
          state.loading = false;
          state.isOperationCancelled = false;
          log("loadData: panelcache: restored from cache");
          failedRefreshHold.loadRestored();
          countRun();
          shown = true;
          if (!refreshAfterRestore.queueRefresh()) return;
        }
      }

      log("loadData: now waiting for the variables to load");

      // Wait for variables to load
      await waitForTheVariablesToLoad(runController.signal);

      log("loadData: good to go... starting query executions...");

      const timestamps =
        (isVariablesTriggeredLoad && resolveFreshPanelTime?.(panelSchema.value.id)) ||
        selectedTimeObj.value;
      isVariablesTriggeredLoad = false;

      let startISOTimestamp: any;
      let endISOTimestamp: any;
      if (
        timestamps?.start_time &&
        timestamps?.end_time &&
        timestamps.start_time != "Invalid Date" &&
        timestamps.end_time != "Invalid Date"
      ) {
        startISOTimestamp = new Date(timestamps.start_time.toISOString()).getTime();
        endISOTimestamp = new Date(timestamps.end_time.toISOString()).getTime();
      } else {
        return;
      }

      // Enrichment rows carry their upload time, so the dashboard range would hide them; Explore does the same.
      const tableRange = await getEnrichmentTableRange(getStream, panelSchema.value);
      // A newer run started during the lookup; resuming would abort it after it cleared the panel's data.
      if (runController.signal.aborted) return;
      if (tableRange) {
        startISOTimestamp = tableRange.from;
        endISOTimestamp = tableRange.to;
      }

      if (refreshAfterRestore.holdIfQueued()) heldTimeRange = renderedTimeRange;
      renderedTimeRange = {
        start: startISOTimestamp,
        end: endISOTimestamp,
        entry: currentCacheEntry(),
        picked: {
          start_time: selectedTimeObj?.value?.start_time?.getTime(),
          end_time: selectedTimeObj?.value?.end_time?.getTime(),
        },
      };

      log("loadData: panelcache: no cache restored, continue firing, runCount ", runCount);

      countRun();

      failedRefreshHold.loadStarted();
      fetched = true;
      isShownResultWhole = false;
      state.loading = true;
      state.isCachedDataDifferWithCurrentTimeRange = false;

      // remove past error detail
      state.errorDetail = {
        message: "",
        code: "",
      };
      state.queryFailures = [];

      // Check if the query type is "promql"
      if (panelSchema.value.queryType == "promql") {
        await executePromQL(startISOTimestamp, endISOTimestamp, runController);
      } else if (panelSchema.value.queries.length > 1) {
        await executeMultiSQL(startISOTimestamp, endISOTimestamp, runController);
      } else {
        await executeSQL(startISOTimestamp, endISOTimestamp, runController);
      }
    } catch (error: any) {
      if (error.name === "AbortError" || error.message === "Aborted waiting for loading") {
        log("logaData: Operation aborted");
      } else {
        log("logaData: An error occurred:", error);
      }
    } finally {
      // Covers every early return: a call that was not superseded and left nothing running has its answer.
      if (loadCall === latestLoadCall && !state.loading) settleLoad();
      // A superseded call hands its answer to the newer one, which reports for itself.
      if (loadCall === latestLoadCall && !fetched)
        onLoadEndedWithoutFetch?.(shown && !state.errorDetail?.message);
    }
  };

  watch(
    // Watching for changes in panelSchema, selectedTimeObj and forceLoad
    () => [selectedTimeObj?.value, forceLoad?.value],
    async () => {
      log("PanelSchema/Time Wather: called");

      // This prevents all panels from refreshing when only one panel's time changes
      if (isSkippedByPanelRefresh(panelSchema.value.id)) {
        log("PanelSchema/Time Wather: skipping - different panel is being refreshed");
        return;
      }

      loadData(); // Loading the data
    },
  );

  // Re-render when the caller hands us a fresh set of injected results (the
  // metrics explorer replaces the whole object on every refresh). No-op for
  // panels that fetch their own data — the ref stays undefined for them.
  if (injectedPromqlData) {
    watch(
      () => injectedPromqlData.value,
      () => {
        loadData();
      },
    );
  }

  // The series cap drops whole histograms or single series, so data it cut for one mode is wrong for the other.
  const needsOtherSeriesCut = (oldSchema: any, newSchema: any) => {
    if (newSchema?.queryType !== "promql") return false;
    if (isHistogramHeatmap(oldSchema) === isHistogramHeatmap(newSchema)) return false;
    const limiting = state.metadata?.seriesLimiting;
    return state.loading || (!!limiting && limiting.uniqueSeriesSeen > limiting.metricsStored);
  };

  watch(
    () => [panelSchema?.value],
    async (newVal, oldVal) => {
      const [newSchema] = newVal;
      const [oldSchema] = oldVal;

      const configNeedsApiCall =
        checkIfConfigChangeRequiredApiCallOrNot(oldSchema, newSchema) ||
        needsOtherSeriesCut(oldSchema, newSchema);

      if (!configNeedsApiCall) {
        return;
      }

      loadData();
    },
    { deep: true },
  );
  /**
   * Processes an API error based on the given error and type.
   *
   * @param {any} error - The error object to be processed.
   * @param {any} type - The type of error being processed.
   */
  const processApiError = async (error: any, type: any) => {
    state.isPartialData = false;

    switch (type) {
      case "promql": {
        // A PromQL failure comes back as the backend's internal envelope
        // ("Error during planning: ErrorCode# {...}") rather than a sentence.
        // parseSearchError digs the readable message out and truncates it, and
        // guarantees a non-empty message.
        const parsed = parseSearchError(error);

        state.errorDetail = {
          message: parsed.message,
          // `parseSearchError` already folds the HTTP status into `code`.
          code: parsed.code ?? "",
        };
        break;
      }
      case "sql": {
        const errorDetailValue =
          error?.response?.data.error_detail ||
          error?.response?.data.message ||
          error?.error_detail ||
          error?.message ||
          error?.error;

        const trimmedErrorMessage =
          errorDetailValue?.length > 300
            ? errorDetailValue.slice(0, 300) + " ..."
            : errorDetailValue;

        const errorCode =
          error?.response?.status ||
          error?.status ||
          error?.response?.data?.code ||
          error?.code ||
          "";

        state.errorDetail = {
          message: trimmedErrorMessage,
          code: errorCode,
        };
        break;
      }
      default:
        break;
    }
  };

  const addTraceId = (traceId: string) => {
    if (state.searchRequestTraceIds.includes(traceId)) {
      return;
    }

    state.searchRequestTraceIds = [...state.searchRequestTraceIds, traceId];
  };

  const removeTraceId = (traceId: string) => {
    state.searchRequestTraceIds = state.searchRequestTraceIds.filter((id: any) => id !== traceId);
  };

  // Wire up search handlers composable (placed here so processApiError,
  // loadData, and removeTraceId are all already declared above).
  const {
    handleSearchResponse,
    handleSearchClose,
    handleSearchReset,
    handleSearchError,
    clearHitsBuffer,
    flushHitsBuffer,
  } = usePanelSearchHandlers({
    state,
    processApiError,
    saveCurrentStateToCache,
    loadData,
    removeTraceId,
  });

  // Wire up PromQL and SQL executors (placed here so handleSearch* handlers,
  // processApiError, addTraceId, removeTraceId are all already declared above).
  const { executePromQL } = usePanelPromQLExecutor({
    state,
    panelSchema,
    store,
    dashboardId,
    dashboardName,
    folderId,
    folderName,
    runId,
    tabId,
    tabName,
    replaceQueryValue,
    applyDynamicVariables,
    fetchQueryDataWithHttpStream,
    shouldFetchAnnotations,
    refreshAnnotations,
    saveCurrentStateToCache,
    addTraceId,
    removeTraceId,
  });

  const { executeSQL, executeMultiSQL, invalidateRun, ...exportApi } = usePanelSQLExecutor({
    state,
    panelSchema,
    store,
    searchType,
    searchResponse,
    is_ui_histogram,
    shouldRefreshWithoutCache:
      refreshAfterRestore.clearCacheUnlessHolding(shouldRefreshWithoutCache),
    dashboardId,
    dashboardName,
    folderId,
    folderName,
    runId,
    tabId,
    tabName,
    replaceQueryValue,
    applyDynamicVariables,
    fetchQueryDataWithHttpStream,
    handleSearchResponse,
    handleSearchClose,
    handleSearchError,
    handleSearchReset,
    clearHitsBuffer,
    processApiError,
    saveCurrentStateToCache,
    addTraceId,
    removeTraceId,
    shouldFetchAnnotations,
    refreshAnnotations,
    log,
    getRegionClusterParams,
    cancelExportStreams: cancelSearches,
  });

  const hasAtLeastOneQuery = () => panelSchema.value.queries?.some((q: any) => q?.query);

  // [START] variables management
  // check when the variables data changes
  // 1. get the dependent variables
  // 2. compare the dependent variables data with the old dependent variables Data
  // 3. if the value of any current variable is changed, call the api
  // (getDependentVariablesData, getDynamicVariablesData, variablesDataUpdated come from usePanelVariableSubstitution)
  watch(
    () => variablesData?.value?.values,
    () => {
      log("Variables Watcher: starting...");

      const newDependentVariablesData = getDependentVariablesData();
      const newDynamicVariablesData = getDynamicVariablesData();

      if (
        !newDependentVariablesData?.length &&
        !newDynamicVariablesData?.length &&
        !getCurrentDependentVariablesData()?.length &&
        !getCurrentDynamicVariablesData()?.length
      ) {
        // go ahead and bravly load the data
        log("Variables Watcher: no variables needed, returning false...");
        return;
      }

      if (variablesDataUpdated()) {
        isVariablesTriggeredLoad = true;
        loadData();
      }
    },
    { deep: true },
  );

  const handleIntersection = async (entries: any) => {
    isVisible.value = entries[0].isIntersecting;
  };

  onMounted(async () => {
    observer = new IntersectionObserver(handleIntersection, {
      root: null,
      // eslint-disable-next-line local/no-hardcoded-px -- IntersectionObserver rootMargin parses px/% only — a rem value throws SyntaxError
      rootMargin: "0px",
      threshold: 0, // Adjust as needed
    });

    // setTimeout ensures the element is fully rendered: IntersectionObserver
    // checks immediately after observe(), but the element might not be fully
    // laid out yet (especially in popups/drawers).
    setTimeout(() => {
      if (chartPanelRef?.value) {
        observer.observe(chartPanelRef?.value);
      }
    }, 0);
  });

  // remove intersection observer
  onUnmounted(() => {
    // An aborted stream never reports loading=false, so an unmounted target would block other panels' re-runs.
    settlePanelRefresh(panelSchema.value?.id);
    // abort on unmount
    if (abortController) {
      // Only set isPartialData if we're still loading or haven't received complete response
      // AND we haven't already marked it as complete
      if ((state.loading || state.loadingProgressPercentage < 100) && !state.isOperationCancelled) {
        state.isPartialData = true;
      }
      abortController.abort();
    }
    if (observer) {
      observer.disconnect();
    }
    // cancel http2 queries using http streaming api
    if (state.searchRequestTraceIds?.length > 0 && state.loading && !state.isOperationCancelled) {
      cancelSearches(state.searchRequestTraceIds);
      state.searchRequestTraceIds = [];
    }

    // Only unmount stops an export: it has no cancel control, so the dashboard-wide Cancel leaves it running.
    exportApi.cancelExports();
    // remove cancelquery event
    window.removeEventListener("cancelQuery", cancelQueryAbort);
  });

  onMounted(async () => {
    log("PanelSchema/Time Initial: should load the data");

    // Registered here, not in loadData: a late stream callback can call loadData
    // after onUnmounted removed it, re-adding the listener for good.
    window.addEventListener("cancelQuery", cancelQueryAbort);

    loadData(); // Loading the data
  });

  const restoreFromCache = async (signal: AbortSignal): Promise<boolean> => {
    const entry = currentCacheEntry();
    const cache = await entry.cache.getPanelCache(entry.key);
    if (signal.aborted) return false;

    if (!cache) {
      log("usePanelDataLoader: panelcache: cache is not there");
      // cache is not there, we need to load the data
      return false;
    }
    // now we have a cache
    const { key: tempPanelCacheKey, value: tempPanelCacheValue } = cache;
    log("usePanelDataLoader: panelcache: tempPanelCache", tempPanelCacheValue);

    let isRestoredFromCache = false;

    const keysToIgnore = PANEL_KEY_IGNORED_PATHS;

    log("usePanelDataLoader: panelcache: tempPanelCacheKey", tempPanelCacheKey);
    log("usePanelDataLoader: panelcache: omit(getCacheKey())", omit(getCacheKey(), keysToIgnore));
    log(
      "usePanelDataLoader: panelcache: omit(tempPanelCacheKey))",
      omit(tempPanelCacheKey, keysToIgnore),
    );

    const currentCacheKey = omit(getCacheKey(), keysToIgnore);
    // tempPanelCacheKey is untyped (from the panel cache), so mirror the
    // typed key shape rather than lodash's Omit<any, string> inference.
    const savedCacheKey: typeof currentCacheKey = omit(tempPanelCacheKey, keysToIgnore);

    // Normalize variables in both keys before comparison
    const normalizedCurrentKey = {
      ...currentCacheKey,
      variablesData: normalizeVariablesForCache(currentCacheKey.variablesData),
    };
    const normalizedSavedKey = {
      ...savedCacheKey,
      variablesData: normalizeVariablesForCache(savedCacheKey.variablesData),
    };

    const cacheKeysMatch = isEqual(normalizedCurrentKey, normalizedSavedKey);

    const cachedIncompleteLoad =
      tempPanelCacheValue?.loading === true ||
      tempPanelCacheValue?.isPartialData === true ||
      (cachesWholeOnly && isMarkedPartial(tempPanelCacheValue?.resultMetaData));

    const cachedRangeDiffers = cachedWindowDiffers(
      cache?.cacheTimeRange,
      selectedTimeObj?.value,
      refreshAfterRestore.isCalendarRange(selectedTimeObj?.value),
    );
    // A query variable's values come from the time range, so a result from another range was filtered by other values.
    const rangeBoundToQueryVariable =
      cachedRangeDiffers && (getDependentVariablesData() ?? []).some(isCustomQueryVariable);

    // Check if it is stale or not
    if (
      tempPanelCacheValue &&
      Object.keys(tempPanelCacheValue).length > 0 &&
      cacheKeysMatch &&
      !cachedIncompleteLoad &&
      !rangeBoundToQueryVariable &&
      refreshAfterRestore.acceptsCachedWindow(cache.cacheTimeRange, selectedTimeObj?.value)
    ) {
      // const cache = getPanelCache();
      state.data = markRaw(tempPanelCacheValue.data ?? []);
      state.loading = tempPanelCacheValue.loading;
      state.errorDetail = tempPanelCacheValue.errorDetail;
      state.queryFailures = [];
      state.metadata = tempPanelCacheValue.metadata;
      state.resultMetaData = tempPanelCacheValue.resultMetaData;
      state.annotations = tempPanelCacheValue.annotations;
      state.lastTriggeredAt = tempPanelCacheValue.lastTriggeredAt;
      // Restore isPartialData and isOperationCancelled from cache
      state.isPartialData = tempPanelCacheValue.isPartialData;
      state.isOperationCancelled = tempPanelCacheValue.isOperationCancelled;

      // set that the cache is restored
      isRestoredFromCache = true;
      isShownResultWhole = !state.errorDetail?.message;
      // Same tick as the restored data, so the renderer's first flush already converts it.
      isFirstLoadSettled.value = true;
      restoreCount.value++;

      if (cache?.cacheTimeRange?.start_time && cache?.cacheTimeRange?.end_time) {
        renderedTimeRange = {
          start: cache.cacheTimeRange.start_time,
          end: cache.cacheTimeRange.end_time,
          entry,
          picked: cache.cacheTimeRange,
        };
      }

      if (cachedRangeDiffers) {
        state.isCachedDataDifferWithCurrentTimeRange = true;
      }

      log("usePanelDataLoader: panelcache: panel data loaded from cache");
    }

    return isRestoredFromCache;
  };

  // Server-reported stats and notices per query; distinct from isPartialData, which only tracks a client-side cancel.
  // Read the shown result, so the notices match the held result while a post-restore refresh runs.
  const shown = refreshAfterRestore.shownResult;
  const panelDiagnostics = computed(() =>
    summarizePanelDiagnostics({
      resultMetaData: shown.resultMetaData.value,
      data: shown.data.value,
      queryFailures: shown.queryFailures.value,
      queryType: panelSchema.value?.queryType,
      queryHasFunction: (queryIndex: number) => {
        const panelQueryIndex =
          shown.metadata.value?.queries?.[queryIndex]?.panelQueryIndex ?? queryIndex;
        return !!panelSchema.value?.queries?.[panelQueryIndex]?.vrlFunctionQuery?.trim();
      },
    }),
  );

  return {
    ...toRefs(state),
    panelDiagnostics,
    ...refreshAfterRestore.shownResult,
    isFirstLoadSettled,
    restoreCount,
    loadData,
    reloadAnnotations,
    fetchExportRows: exportApi.fetchExportRows,
  };
};
