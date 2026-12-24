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

import { reactive, onBeforeMount, nextTick, watch } from "vue";
import type { TranslateFn } from "@/types/i18n";
import { useStore } from "vuex";
import { useRouter } from "vue-router";
import { cloneDeep } from "lodash-es";

import { b64DecodeUnicode } from "@/utils/zincutils";
import { resolveUrlViewToggle } from "@/composables/useLogs/logsViewToggle";
import { checkFeatureAccess, buildFeatureGateContext } from "@/utils/enterpriseFeatures";
import { applyTimezone } from "@/utils/storage";

import useNotifications from "@/composables/useNotifications";
import useStreams from "@/composables/useStreams";

import searchService from "@/services/search";

import { searchState } from "@/composables/useLogs/searchState";
import { useSearchStream } from "@/composables/useLogs/useSearchStream";
import { DEFAULT_LOGS_CONFIG } from "@/utils/logs/constants";
import { logsUtils } from "@/composables/useLogs/logsUtils";
import type { ExtendedParsedSQLResult } from "@/composables/useLogs/logsUtils";
import { usePagination } from "@/composables/useLogs/usePagination";

import useStreamFields from "@/composables/useLogs/useStreamFields";
import { useHistogram } from "@/composables/useLogs/useHistogram";
import useSearchBar from "@/composables/useLogs/useSearchBar";
import { quoteSqlIdentifierIfNeeded } from "@/utils/query/sqlIdentifiers";
import { sqlLiteral } from "@/utils/query/sqlFilterBuilder";
import { stripCommentLines } from "@/utils/query/sqlComments";
import { toast } from "@/lib/feedback/Toast/useToast";
import { raw } from "@/types/i18n";
import { useLogsAutoRun } from "@/composables/useLogs/logsAutoRun";
import type { RunReason } from "@/composables/useLogs/useAutoRun";
import { resetTransient } from "@/utils/logs/transientSearchKeys";
import { refreshFreeTextSchemas } from "@/composables/useLogs/freeTextSearch";
import { decodeFtScan } from "@/utils/logs/freeTextScan";
import {
  parseDrillDownBaseline,
  parseDrillDownCustom,
  parseDrillDownPreset,
  parseDrillDownSelection,
} from "@/utils/logs/drillDownUrl";
import { featureState } from "@/utils/featureGate";
import {
  decodeColumns,
  endLogsArrival,
  initShownSearchFromUrl,
  parseRowsParam,
  writeLogsUrl,
} from "@/composables/useLogs/useLogsUrl";
import { columnsFromUrl } from "@/composables/useLogs/useLogPermalink";

const safeDecode = (value: string): string => {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
};

let detachLogsVisibilityListener: (() => void) | null = null;

const clearLogsVisibilityListener = () => {
  detachLogsVisibilityListener?.();
  detachLogsVisibilityListener = null;
};

const useLogs = (t: TranslateFn) => {
  const store = useStore();

  let { searchObj, initialQueryPayload, resetFunctions, notificationMsg } = searchState();

  const { getHistogramTitle, getHistogramTitleParts } = useHistogram();

  const { getPaginatedData } = usePagination();

  const { buildSearch } = useSearchStream(t);

  const { getFunctions, getQueryData } = useSearchBar(t);

  const { fnParsedSQL, fnUnparsedSQL, addTransformToQuery } = logsUtils();

  const {
    updateFieldValues,
    extractFields,
    updateGridColumns,
    filterHitsColumns,
    getStreamList,
    prefetchSelectedStreamFields,
  } = useStreamFields();

  const { showErrorNotification, showWarningNotification } = useNotifications();
  const { getStreams, getStream } = useStreams(t);

  const router = useRouter();

  onBeforeMount(async () => {
    if (router.currentRoute.value.query?.quick_mode == "true") {
      searchObj.meta.quickMode = true;
    }
    extractValueQuery();
  });

  const clearSearchObj = () => {
    searchObj = reactive(Object.assign({}, JSON.parse(JSON.stringify(DEFAULT_LOGS_CONFIG))));
  };

  const getJobData = async (isPagination = false, snapshot: any = null) => {
    const scheduling = searchObj.meta.jobId === "";
    try {
      // window will have more priority
      // if window has use_web_socket property then use that
      // else use organization settings
      const queryReq: any = snapshot ? cloneDeep(snapshot) : buildSearch();
      if (!queryReq) {
        throw new Error(notificationMsg.value || t("search.somethingWentWrongPeriod"));
      }
      if (searchObj.meta.jobId == "") {
        queryReq.query.size = parseInt(searchObj.meta.jobRecords);
      }
      // reset query data and get partition detail for given query.

      if (queryReq != null) {
        // in case of live refresh, reset from to 0
        if (searchObj.meta.refreshInterval > 0 && router.currentRoute.value.name == "logs") {
          queryReq.query.from = 0;
          searchObj.meta.refreshHistogram = true;
        }

        // get function definition
        addTransformToQuery(queryReq);

        // in case of relative time, set start_time and end_time to query
        // it will be used in pagination request
        if (searchObj.data.datetime.type === "relative") {
          if (!isPagination) initialQueryPayload.value = cloneDeep(queryReq);
          else {
            if (
              searchObj.meta.refreshInterval == 0 &&
              router.currentRoute.value.name == "logs" &&
              Object.prototype.hasOwnProperty.call(searchObj.data.queryResults, "hits")
            ) {
              const start_time: number = initialQueryPayload.value?.query?.start_time || 0;
              const end_time: number = initialQueryPayload.value?.query?.end_time || 0;
              queryReq.query.start_time = start_time;
              queryReq.query.end_time = end_time;
            }
          }
        }
        delete queryReq.aggs;
      }
      searchObj.data.queryResults.subpage = 1;
      if (searchObj.meta.jobId == "") {
        await searchService.schedule_search(
          {
            org_identifier: searchObj.organizationIdentifier,
            query: queryReq,
            page_type: searchObj.data.stream.streamType,
          },
          "ui",
        );
        toast({
          variant: "success",
          message: t("toastMessages.composables.jobAddedSuccessfully"),
          action: {
            label: t("toastMessages.composables.goToJobScheduler"),
            handler: () => routeToSearchSchedule(),
          },
        });
      } else {
        await getPaginatedData(queryReq);
      }
      if (searchObj.meta.jobId == "") {
        searchObj.data.histogram.chartParams.title = getHistogramTitle();
        searchObj.data.histogram.chartParams.titleParts = getHistogramTitleParts();
      }
    } catch (e: any) {
      searchObj.loading = false;
      if (!scheduling) {
        showErrorNotification(
          raw(
            notificationMsg.value ||
              t("toastMessages.useLogs.errorOccurredDuringTheSearchOperation"),
          ),
        );
      }
      throw e;
    }
  };

  const processPostPaginationData = async () => {
    updateFieldValues();

    //extract fields from query response
    await extractFields();

    //update grid columns
    updateGridColumns();

    await filterHitsColumns();
    searchObj.data.histogram.chartParams.title = getHistogramTitle();
    searchObj.data.histogram.chartParams.titleParts = getHistogramTitleParts();
  };

  const routeToSearchSchedule = () => {
    // Search Scheduler is now its own route (was an `action=search_scheduler` overlay).
    router.push({
      name: "searchScheduler",
      query: { org_identifier: searchObj.organizationIdentifier },
    });
  };

  const armRefreshInterval = () => {
    clearInterval(store.state.refreshIntervalID);
    clearLogsVisibilityListener();
    if (!(searchObj.meta.refreshInterval > 0)) return;
    if (typeof document !== "undefined") {
      const onVisibilityChange = () => {
        if (document.visibilityState === "visible" && searchObj.meta.refreshInterval > 0) {
          useLogsAutoRun().engine.checkRefreshResume();
        }
      };
      document.addEventListener("visibilitychange", onVisibilityChange);
      detachLogsVisibilityListener = () =>
        document.removeEventListener("visibilitychange", onVisibilityChange);
    }
    const refreshIntervalID = setInterval(() => {
      // Drill down is built from the logs search, so its ticks re-run that search too.
      if (
        (searchObj.meta.logsVisualizeToggle === "logs" ||
          searchObj.meta.logsVisualizeToggle === "drilldown") &&
        searchObj.data.stream.selectedStream.length > 0
      ) {
        useLogsAutoRun().engine.tick();
      }
    }, searchObj.meta.refreshInterval * 1000);
    store.dispatch("setRefreshIntervalID", refreshIntervalID);
  };

  useLogsAutoRun().setRearmRefresh(() => {
    if (searchObj.meta.refreshInterval > 0 && router.currentRoute.value.name === "logs") {
      armRefreshInterval();
    }
  });

  const refreshData = () => {
    try {
      if (
        searchObj.meta.refreshInterval > 0 &&
        router.currentRoute.value.name == "logs" &&
        enableRefreshInterval(searchObj.meta.refreshInterval)
      ) {
        armRefreshInterval();

        // only notify if user is in logs page
        if (searchObj.meta.logsVisualizeToggle == "logs") {
          toast({
            variant: "info",
            message: t("toastMessages.composables.liveModeIsEnabledOnlyTop", {
              count: searchObj.meta.resultGrid.rowsPerPage,
            }),
          });
        }
      } else {
        clearInterval(store.state.refreshIntervalID);
        clearLogsVisibilityListener();
      }

      if (
        searchObj.meta.refreshInterval > 0 &&
        router.currentRoute.value.name == "logs" &&
        !enableRefreshInterval(searchObj.meta.refreshInterval)
      ) {
        searchObj.meta.refreshInterval = 0;
        clearInterval(store.state.refreshIntervalID);
        clearLogsVisibilityListener();
        store.dispatch("setRefreshIntervalID", 0);
      }
    } catch (e: any) {
      console.log("Error while refreshing data", e);
    }
  };

  const loadLogsData = async (
    reason: RunReason = "landing",
    options: { ignoreUrl?: boolean; origin?: string } = {},
  ) => {
    try {
      const autoRun = useLogsAutoRun();
      const wasLoading = searchObj.loading;
      autoRun.engine.resetScope(reason === "url" ? "url" : "org");
      const generationAtStart = autoRun.engine.currentGeneration("grid")?.id;
      const cancelsAtStart = autoRun.engine.userCancelCount();
      // Sync, because a run cancelled or failed before it completes clears its pending record again.
      const sentDuringLoad = new Set<number>();
      const stopWatchingSends = watch(
        () => searchObj.meta.pendingExecution?.generation,
        (generation) => generation !== undefined && sentDuringLoad.add(generation),
        { flush: "sync" },
      );
      searchObj.loading = wasLoading;
      resetFunctions();

      const query = router.currentRoute.value.query;
      const fromUrl = !options.ignoreUrl && (!!query.stream || query.sql_mode === "true");
      try {
        // The URL search waits on all of these, so they run side by side rather than one after another.
        if (fromUrl) prefetchSelectedStreamFields();
        const requestOrg = store.state.selectedOrganization.identifier;
        await Promise.all([getStreamList(true, { fromUrl }), getFunctions()]);
        if (store.state.selectedOrganization.identifier !== requestOrg) return;
        await extractFields();
      } finally {
        stopWatchingSends();
      }
      const latest = autoRun.engine.currentGeneration("grid");
      const userSearchInFlight =
        latest?.kind === "explicit" &&
        latest.id !== generationAtStart &&
        searchObj.meta.pendingExecution?.generation === latest.id;
      // A search the user sent meanwhile owns the loading state; its completion or cancel clears it.
      if (searchObj.meta.jobId == "") {
        // A search the user sent while the stream metadata loaded, even one cancelled since, supersedes this landing run.
        const userSearchSent =
          latest?.kind === "explicit" &&
          latest.id !== generationAtStart &&
          (sentDuringLoad.has(latest.id) ||
            [searchObj.meta.pendingExecution, searchObj.meta.executed].some(
              (run) => run?.generation === latest.id,
            ));
        // Cancel pressed while the metadata loaded means no search until the user runs one.
        const userCancelled = autoRun.engine.userCancelCount() !== cancelsAtStart;
        const result =
          searchObj.data.stream.selectedStream.length > 0 && !userSearchSent && !userCancelled
            ? autoRun.request(fromUrl ? "url" : reason, { origin: options.origin })
            : "skipped-ineligible";
        // A run that is about to start keeps loading on, or the histogram flashes "No data" first.
        if (result === "scheduled" && !userSearchInFlight)
          releaseLoadingIfRunNeverStarts(latest?.id);
        else if (result !== "scheduled" && result !== "dispatched") {
          endLogsArrival();
          if (!userSearchInFlight) searchObj.loading = false;
          showNoQueryAppliedIfIdle();
        }
      } else {
        if (!userSearchInFlight) searchObj.loading = false;
        autoRun.engine.resetScope("job");
        await getJobData();
      }
      refreshData();
    } catch (e: any) {
      searchObj.loading = false;
    }
  };

  const releaseLoadingIfRunNeverStarts = (gridGenerationBefore: number | undefined) => {
    setTimeout(() => {
      const current = useLogsAutoRun().engine.currentGeneration("grid");
      if (current?.id === gridGenerationBefore) searchObj.loading = false;
    }, 0);
  };

  const showNoQueryAppliedIfIdle = () => {
    if (searchObj.loading || searchObj.meta.executed || searchObj.meta.pendingExecution) return;
    if (searchObj.data.stream.streamLists.length) searchObj.data.errorMsg = "";
    if (!Array.isArray(searchObj.data.queryResults?.hits)) {
      searchObj.data.queryResults = { hits: [] };
    }
    if (!searchObj.data.queryResults.hits.length) searchObj.meta.searchApplied = false;
  };

  const loadVisualizeData = async () => {
    try {
      resetFunctions();
      await getStreamList();
      await getFunctions();
      await extractFields();
    } catch (e: any) {
      searchObj.loading = false;
    }
  };

  const loadPatternsData = async () => {
    try {
      resetFunctions();
      await getStreamList();
      await getFunctions();
      await extractFields();
    } catch (e: any) {
      searchObj.loading = false;
    }
  };

  const loadJobData = async () => {
    try {
      useLogsAutoRun().engine.resetScope("job");
      resetFunctions();
      await getStreamList();
      await getFunctions();
      await extractFields();
      await getJobData();
      refreshData();
    } catch (e: any) {
      searchObj.loading = false;
      console.log("Error while loading logs data");
    }
  };

  const handleRunQuery = async (clear_cache = false) => {
    try {
      searchObj.meta.clearCache = clear_cache;
      if (
        Object.hasOwn(router.currentRoute.value.query, "type") &&
        (router.currentRoute.value.query.type == "search_history_re_apply" ||
          router.currentRoute.value.query.type == "ai_chat_query")
      ) {
        delete router.currentRoute.value.query.type;
      }
      useLogsAutoRun().engine.requestRun("run");
    } catch (e: any) {
      console.log("Error while loading logs data");
    }
  };

  const runGridSearch = async (
    generationId: number,
    mode: "full" | "page" | "page-size" = "full",
    origin?: string,
  ) => {
    if (mode !== "page") {
      searchObj.meta.refreshHistogram = true;
      initialQueryPayload.value = null;
      if (searchObj.data.queryResults) searchObj.data.queryResults.aggs = null;
    }
    searchObj.loading = true;
    searchObj.loadingProgressPercentage = 0;
    if (mode === "full") {
      await refreshFreeTextSchemas(searchObj, store.state.zoConfig, (name) =>
        getStream(name, searchObj.data.stream.streamType || "logs", true, true),
      );
      if (!useLogsAutoRun().engine.isCurrent(generationId)) return;
    }
    await getQueryData(mode === "page", { generationId, reuseSchema: mode !== "full", origin });
  };

  const resetRunStateForReapply = () => {
    useLogsAutoRun().engine.resetScope("reapply");
    resetTransient(searchObj as unknown as Record<string, unknown>);
    searchObj.meta.freeTextScan = {};
  };

  const restoreUrlQueryParams = async (_dashboardPanelData: any = null) => {
    searchObj.shouldIgnoreWatcher = true;
    const queryParams: any = router.currentRoute.value.query;
    // Allow SQL mode queries without stream param (will be auto-detected from SQL)
    if (!queryParams.stream && queryParams.sql_mode !== "true") {
      searchObj.shouldIgnoreWatcher = false;
      return;
    }

    // A link that names only a stream (Command K) keeps the range in force instead of a NaN one.
    if (queryParams.period || (queryParams.from && queryParams.to)) {
      const date = {
        startTime: Number(queryParams.from),
        endTime: Number(queryParams.to),
        relativeTimePeriod: queryParams.period || null,
        type: queryParams.period ? "relative" : "absolute",
      };

      if (date.type === "relative") {
        queryParams.period = date.relativeTimePeriod;
      } else {
        queryParams.from = date.startTime;
        queryParams.to = date.endTime;
      }
      searchObj.data.datetime = date;
    }

    if (queryParams.query) {
      // A `+` in the link's base64 reaches us as a space once the URL is decoded.
      const decodedQuery = b64DecodeUnicode(String(queryParams.query).replace(/ /g, "+")) ?? "";
      // SQL mode with no SQL would send an empty statement.
      searchObj.meta.sqlMode = queryParams.sql_mode == "true" && decodedQuery !== "";
      // Added nextTick() for a purpose, don't remove.
      // If value of sqlMode is changed, watcher gets called which resets the editor and query value
      // The editor value and query value assigned below, is overrided by the watcher
      await nextTick();
      if (!decodedQuery) showWarningNotification(t("search.invalidQueryInLink"));
      searchObj.data.editorValue = decodedQuery;
      searchObj.data.query = decodedQuery;
      // The Monaco query editor is lazy-loaded and, while it mounts, fires its
      // change callback with an empty "" BEFORE this restored value is applied.
      // Flag the restore as pending so updateQueryValue() ignores that transient
      // empty emission instead of wiping the query (and flipping SQL mode off) —
      // the intermittent "shared SQL link opens an empty editor" bug. The flag is
      // cleared the moment the real (non-empty) value lands in the editor.
      if (decodedQuery.trim() !== "") {
        searchObj.meta.pendingUrlQueryRestore = true;
      }
    }
    searchObj.meta.freeTextScan = decodeFtScan(queryParams.ft_scan);

    if (
      Object.prototype.hasOwnProperty.call(queryParams, "defined_schemas") &&
      queryParams.defined_schemas != ""
    ) {
      searchObj.meta.useUserDefinedSchemas = queryParams.defined_schemas;
    }

    if (queryParams.refresh && enableRefreshInterval(parseInt(queryParams.refresh))) {
      searchObj.meta.refreshInterval = parseInt(queryParams.refresh);
    }

    if (queryParams.refresh && !enableRefreshInterval(parseInt(queryParams.refresh))) {
      delete queryParams.refresh;
    }

    applyTimezone(store, queryParams.timezone);

    if (queryParams.functionContent) {
      searchObj.data.tempFunctionContent = b64DecodeUnicode(queryParams.functionContent) || "";
      searchObj.meta.functionEditorPlaceholderFlag = false;
      searchObj.data.transformType = "function";
    }

    if (queryParams.stream_type) {
      searchObj.data.stream.streamType = queryParams.stream_type;
    } else {
      searchObj.data.stream.streamType = "logs";
    }

    if (queryParams.type) {
      searchObj.meta.pageType = queryParams.type;
    }
    searchObj.meta.quickMode = queryParams.quick_mode == "false" ? false : true;

    if (queryParams.stream) {
      searchObj.data.stream.selectedStream = queryParams.stream.split(",");
    }

    if (queryParams.show_histogram) {
      searchObj.meta.showHistogram = queryParams.show_histogram == "true" ? true : false;
    }

    const rows = parseRowsParam(queryParams.rows);
    if (rows !== null) searchObj.meta.resultGrid.rowsPerPage = rows;
    const columns = searchObj.meta.sqlMode ? null : decodeColumns(queryParams.columns);
    if (columns !== null) {
      searchObj.data.stream.selectedFields = columns;
      searchObj.meta.isFtsDefaultColumn = false;
      columnsFromUrl.value = true;
    }

    searchObj.shouldIgnoreWatcher = false;
    if (Object.hasOwn(queryParams, "type") && queryParams.type == "search_history_re_apply") {
      delete queryParams.type;
    }

    const superCluster =
      store.state.zoConfig?.super_cluster_enabled &&
      featureState(store.state.zoConfig?.features, "super_cluster") !== "locked";
    if (superCluster && queryParams.regions) {
      searchObj.meta.regions = queryParams.regions.split(",");
    }

    if (superCluster && queryParams.clusters) {
      searchObj.meta.clusters = queryParams.clusters.split(",");
    }

    if (
      Object.prototype.hasOwnProperty.call(queryParams, "logs_visualize_toggle") &&
      queryParams.logs_visualize_toggle != ""
    ) {
      searchObj.meta.logsVisualizeToggle = resolveUrlViewToggle(
        queryParams.logs_visualize_toggle,
        checkFeatureAccess("logPatterns", buildFeatureGateContext(store.state.zoConfig)).allowed,
        queryParams.stream_type,
      );
    }

    searchObj.meta.drillDownDimensions =
      queryParams.drilldown_dims !== undefined
        ? String(queryParams.drilldown_dims ?? "")
            .split(",")
            .filter(Boolean)
            .map(safeDecode)
        : null;
    searchObj.meta.drillDownSelection = parseDrillDownSelection(queryParams.drilldown_sel);
    searchObj.meta.drillDownPreset = parseDrillDownPreset(queryParams.drilldown_preset);
    searchObj.meta.drillDownCustomSelection = parseDrillDownCustom(queryParams.drilldown_custom);
    searchObj.meta.drillDownBaselineMode = parseDrillDownBaseline(queryParams.drilldown_baseline);

    //here we restore the fn editor state from the url query params
    if (queryParams.fn_editor) {
      searchObj.meta.showTransformEditor = queryParams.fn_editor == "true" ? true : false;
    }

    initShownSearchFromUrl(queryParams);
    void writeLogsUrl("replace", {
      ...queryParams,
      sql_mode: searchObj.meta.sqlMode,
      defined_schemas: searchObj.meta.useUserDefinedSchemas,
    });
  };

  const enableRefreshInterval = (value: number) => {
    return value >= (Number(store.state?.zoConfig?.min_auto_refresh_interval) || 0);
  };

  const updateStreams = async () => {
    if (searchObj.data.streamResults?.list?.length) {
      const streamType = searchObj.data.stream.streamType || "logs";
      const requestOrg = store.state.selectedOrganization.identifier;
      const streams: any = await getStreams(streamType, false);
      if (store.state.selectedOrganization.identifier !== requestOrg) return;
      searchObj.data.streamResults["list"] = streams.list;

      searchObj.data.stream.streamLists = [];
      streams.list.map((item: any) => {
        const itemObj = {
          label: item.name,
          value: item.name,
          internal: item.is_internal === true,
        };
        searchObj.data.stream.streamLists.push(itemObj);
      });
    } else {
      loadLogsData("activation");
    }
  };

  const reorderArrayByReference = (arr1: string[], arr2: string[]): string[] => {
    return [...arr1].sort((a, b) => {
      const indexA = arr2.indexOf(a);
      const indexB = arr2.indexOf(b);

      if (indexA === -1) return 1;
      if (indexB === -1) return -1;

      return indexA - indexB;
    });
  };

  const reorderSelectedFields = () => {
    const selectedFields = [...searchObj.data.stream.selectedFields].filter(
      (_field) => _field !== (store?.state?.zoConfig?.timestamp_column || "_timestamp"),
    );

    // selectedStream array is coerced to its comma-joined string form as key.
    // Two shapes have to be tolerated:
    //  • missing — the table only reports an order once the user reorders, so
    //    "no entry" means "no order".
    //  • object — a saved view round-trips this array through the API and comes
    //    back as `{0:"a",1:"b"}`. Calling `.filter` on that throws, and because
    //    closeColumn()/add-field both start here, EVERY column add/remove then
    //    dies silently.
    const storedColOrder =
      searchObj.data.resultGrid.colOrder[searchObj.data.stream.selectedStream.join(",")];
    const colOrderList: string[] = Array.isArray(storedColOrder)
      ? storedColOrder
      : storedColOrder && typeof storedColOrder === "object"
        ? (Object.values(storedColOrder) as string[])
        : [];

    let colOrder = colOrderList.filter(
      (_field) => _field !== (store?.state?.zoConfig?.timestamp_column || "_timestamp"),
    );

    // Skip reordering when colOrder is empty to prevent unstable sort in Firefox
    if (colOrder.length === 0) {
      return selectedFields;
    }

    if (JSON.stringify(selectedFields) !== JSON.stringify(colOrder)) {
      return reorderArrayByReference(selectedFields, colOrder);
    }

    return selectedFields;
  };

  const getFilterExpressionByFieldType = (
    field: string | number,
    field_value: string | number | boolean | null | undefined,
    action: string,
  ) => {
    let operator = action == "include" ? "=" : "!=";
    try {
      let fieldType: string = "utf8";

      const getStreamFieldTypes = (stream: any) => {
        if (!stream.schema) return {};
        return Object.fromEntries(stream.schema.map((schema: any) => [schema.name, schema.type]));
      };

      const fieldTypeList = searchObj.data.streamResults.list
        .filter((stream: any) => searchObj.data.stream.selectedStream.includes(stream.name))
        .reduce(
          (acc: any, stream: any) => ({
            ...acc,
            ...getStreamFieldTypes(stream),
          }),
          {},
        );

      if (Object.hasOwn(fieldTypeList, field)) {
        fieldType = fieldTypeList[field];
      }

      const quotedField =
        searchObj.meta.sqlMode === true ? quoteSqlIdentifierIfNeeded(String(field)) : field;
      const isNumericType = (type: string) => ["int64", "float64"].includes(type.toLowerCase());
      const isBooleanType = (type: string) => type.toLowerCase() === "boolean";
      const isTyped = isNumericType(fieldType) || isBooleanType(fieldType);

      // "" and the text "null" are values a string holds; a number or boolean shown as "" is missing.
      if (field_value === null || field_value === undefined || (isTyped && field_value === "")) {
        return `${quotedField} ${action == "include" ? "is" : "is not"} null`;
      }
      let expression = `${quotedField} ${operator} ${sqlLiteral(field_value)}`;

      if (isNumericType(fieldType)) {
        expression = `${quotedField} ${operator} ${field_value}`;
      } else if (isBooleanType(fieldType)) {
        operator = action == "include" ? "is" : "is not";
        expression = `${quotedField} ${operator} ${field_value}`;
      }

      return expression;
    } catch (e: any) {
      console.log("Error while getting filter expression by field type", e);
      const quotedField =
        searchObj.meta.sqlMode === true ? quoteSqlIdentifierIfNeeded(String(field)) : field;
      return `${quotedField} ${operator} ${sqlLiteral(field_value)}`;
    }
  };

  /**
   * Extract value query
   * - Extract the query from the query string
   * - Replace the INDEX_NAME with the stream name
   * - Return the query
   *
   * JOIN Queries
   * - Parse the query and make where null
   * - Replace the INDEX_NAME with the stream name
   * - Return the query
   *
   * UNION Queries
   * - Parse the query and add where clause to each query
   * - Replace the INDEX_NAME with the stream name
   * - Return the query
   *
   * @returns
   */
  const extractValueQuery = () => {
    try {
      if (searchObj.meta.sqlMode == false || searchObj.data.query == "") {
        return {};
      }

      const orgQuery: string = stripCommentLines(searchObj.data.query);
      const outputQueries: any = {};
      const parsedSQL = fnParsedSQL(orgQuery);

      let query = `select * from INDEX_NAME`;
      const newParsedSQL = fnParsedSQL(query);
      if (
        Object.hasOwn(parsedSQL, "from") &&
        parsedSQL.from.length <= 1 &&
        parsedSQL.from.length > 0 &&
        parsedSQL.from[0]?.table &&
        parsedSQL._next == null
      ) {
        newParsedSQL.where = parsedSQL.where;

        query = fnUnparsedSQL(newParsedSQL).replace(/`/g, '"');
        const tableName = parsedSQL.from[0]?.table;
        if (tableName) outputQueries[tableName] = query.replace("INDEX_NAME", "[INDEX_NAME]");
      } else {
        // parse join queries & union queries
        if (Object.hasOwn(parsedSQL, "from") && parsedSQL.from.length > 1) {
          parsedSQL.where = cleanBinaryExpression(parsedSQL.where);
          // parse join queries and make where null
          searchObj.data.stream.selectedStream.forEach((stream: string) => {
            newParsedSQL.where = null;

            query = fnUnparsedSQL(newParsedSQL).replace(/`/g, '"');
            outputQueries[stream] = query.replace("INDEX_NAME", "[INDEX_NAME]");
          });
        } else if (parsedSQL._next != null) {
          //parse union queries
          if (Object.hasOwn(parsedSQL, "from") && parsedSQL.from) {
            let query = `select * from INDEX_NAME`;
            const newParsedSQL = fnParsedSQL(query);

            newParsedSQL.where = parsedSQL.where;

            query = fnUnparsedSQL(newParsedSQL).replace(/`/g, '"');
            const tableName = parsedSQL.from[0]?.table;
            if (tableName) outputQueries[tableName] = query.replace("INDEX_NAME", "[INDEX_NAME]");
          }

          let nextTable: ExtendedParsedSQLResult | null | undefined = parsedSQL._next;
          let depth = 0;
          const MAX_DEPTH = 100;
          while (nextTable && depth++ < MAX_DEPTH) {
            // Map through each "from" array in the _next object, as it can contain multiple tables
            if (nextTable.from) {
              let query = "select * from INDEX_NAME";
              const newParsedSQL = fnParsedSQL(query);

              newParsedSQL.where = nextTable.where;

              query = fnUnparsedSQL(newParsedSQL).replace(/`/g, '"');
              const tableName = nextTable.from[0]?.table;
              if (tableName) outputQueries[tableName] = query.replace("INDEX_NAME", "[INDEX_NAME]");
            }
            nextTable = nextTable._next;
          }
          if (depth >= MAX_DEPTH) {
            throw new Error("Maximum query depth exceeded");
          }
        }
      }
      return outputQueries;
    } catch (error) {
      console.error("Error in extractValueQuery:", error);
      throw error;
    }
  };

  const cleanBinaryExpression = (node: any): any => {
    if (!node) return null;

    switch (node.type) {
      case "binary_expr": {
        const left: any = cleanBinaryExpression(node.left);
        const right: any = cleanBinaryExpression(node.right);

        // Remove the operator and keep only the non-null side if the other side is a field-only reference
        if (left && isFieldOnly(left) && isFieldOnly(right)) {
          return null; // Ignore this condition entirely if both sides are fields
        } else if (!left) {
          return right; // Only the right side remains, so return it
        } else if (!right) {
          return left; // Only the left side remains, so return it
        }

        // Return the expression if both sides are valid
        return {
          type: "binary_expr",
          operator: node.operator,
          left: left,
          right: right,
        };
      }

      case "column_ref":
        return {
          type: "column_ref",
          table: node.table || null,
          column: node.column && node.column.expr ? node.column.expr.value : node.column,
        };

      case "single_quote_string":
      case "number":
        return {
          type: node.type,
          value: node.value,
        };

      default:
        return node;
    }
  };

  // Helper function to check if a node is a field-only reference (column_ref without literal)
  function isFieldOnly(node: any): boolean {
    return node && node.type === "column_ref";
  }

  return {
    resolveDefaultColumns,
    getJobData,
    refreshData,
    loadLogsData,
    restoreUrlQueryParams,
    updateStreams,
    handleRunQuery,
    runGridSearch,
    resetRunStateForReapply,
    armRefreshInterval,
    reorderSelectedFields,
    getFilterExpressionByFieldType,
    extractValueQuery,
    loadJobData,
    enableRefreshInterval,
    routeToSearchSchedule,
    processPostPaginationData,
    router,
    clearSearchObj,
    loadVisualizeData,
    loadPatternsData,
    getHistogramTitle,
    getHistogramTitleParts,
  };
};

// Priority order for FTS field selection as default columns
const FTS_PRIORITY = ["body", "body_msg", "message", "log", "msg"];

// Service fields shown before the FTS column; the first one present wins
const SERVICE_COLUMNS = ["service", "service_name"];

const hasValue = (h: Record<string, unknown>, field: string) =>
  h[field] !== undefined && h[field] !== null && h[field] !== "";

export const resolveDefaultColumns = (
  streamFields: Array<{ name: string; ftsKey: boolean }>,
  globalFtsKeys: string[],
  hits?: Record<string, unknown>[],
): string[] => {
  const fts = resolveFtsColumn(streamFields, globalFtsKeys, hits);
  if (fts.length === 0) return [];
  const service = SERVICE_COLUMNS.find(
    (f) =>
      f !== fts[0] &&
      streamFields.some((sf) => sf.name === f) &&
      (!hits?.length || hits.some((h) => hasValue(h, f))),
  );
  return service ? [service, ...fts] : fts;
};

const resolveFtsColumn = (
  streamFields: Array<{ name: string; ftsKey: boolean }>,
  globalFtsKeys: string[],
  hits?: Record<string, unknown>[],
): string[] => {
  const streamFieldNames = new Set(streamFields.map((f) => f.name));
  const streamFtsNames = streamFields.filter((f) => f.ftsKey).map((f) => f.name);

  // Only include global FTS keys that actually exist in this stream's fields
  const globalFtsInStream = globalFtsKeys.filter((k) => streamFieldNames.has(k));
  const candidates = [...new Set([...streamFtsNames, ...globalFtsInStream])];

  if (candidates.length === 0) return [];

  const priorityIndex = (name: string) => {
    const idx = FTS_PRIORITY.indexOf(name);
    return idx === -1 ? FTS_PRIORITY.length : idx;
  };

  // When hits are available, pick the candidate with the highest fill rate.
  // Break ties using FTS_PRIORITY so the more meaningful body field wins when
  // multiple candidates are equally populated (e.g. body beats log).
  if (hits && hits.length > 0) {
    let bestField = "";
    let bestCount = -1;
    for (const field of candidates) {
      const count = hits.filter((h) => hasValue(h, field)).length;
      if (
        count > bestCount ||
        (count === bestCount && priorityIndex(field) < priorityIndex(bestField))
      ) {
        bestCount = count;
        bestField = field;
      }
    }
    return bestField && bestCount > 0 ? [bestField] : [];
  }

  // No hits yet — fall back to static priority order
  const sorted = candidates.sort((a, b) => priorityIndex(a) - priorityIndex(b));
  return sorted.slice(0, 1);
};

export default useLogs;
