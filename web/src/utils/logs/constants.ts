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

import { raw } from "@/types/i18n";

import { useLocalWrapContent } from "@/utils/zincutils";
import { TimePeriodUnit } from "@/ts/interfaces";
import type { PageLoad, PageRequest, PendingPageSelection } from "@/utils/pageCrossing";
import type {
  DrillDownBaselineMode,
  DrillDownPreset,
  DrillDownRange,
} from "@/plugins/logs/drilldown/types";
import type { StoredDrillDownCustom } from "@/utils/logs/drillDownUrl";

/**
 * Maximum number of search retries before giving up
 */
export const MAX_SEARCH_RETRIES = 2;

/**
 * Delay between search reconnection attempts in milliseconds
 */
export const SEARCH_RECONNECT_DELAY = 1000; // 1 second

/**
 * Time interval mapping for histogram intervals
 * Values are in microseconds for backend compatibility
 */
export const INTERVAL_MAP = {
  "10 second": 10 * 1000 * 1000,
  "15 second": 15 * 1000 * 1000,
  "30 second": 30 * 1000 * 1000,
  "1 minute": 60 * 1000 * 1000,
  "5 minute": 5 * 60 * 1000 * 1000,
  "30 minute": 30 * 60 * 1000 * 1000,
  "1 hour": 60 * 60 * 1000 * 1000,
  "1 day": 24 * 60 * 60 * 1000 * 1000,
} as const;

// Time conversion constants in milliseconds
export const TIME_MULTIPLIERS: Record<TimePeriodUnit, number> = {
  s: 1000, // 1 second
  m: 60 * 1000, // 1 minute
  h: 60 * 60 * 1000, // 1 hour
  d: 24 * 60 * 60 * 1000, // 1 day
  w: 7 * 24 * 60 * 60 * 1000, // 1 week
  M: 0, // Special case - handled separately
} as const;

/**
 * Refresh time options for logs auto-refresh functionality
 * Organized in columns for UI display
 */
export const REFRESH_TIMES = [
  [
    { label: "5 sec", value: 5 },
    { label: "1 min", value: 60 },
    { label: "1 hr", value: 3600 },
  ],
  [
    { label: "10 sec", value: 10 },
    { label: "5 min", value: 300 },
    { label: "2 hr", value: 7200 },
  ],
  [
    { label: "15 sec", value: 15 },
    { label: "15 min", value: 900 },
    { label: "1 day", value: 86400 },
  ],
  [
    { label: "30 sec", value: 30 },
    { label: "30 min", value: 1800 },
  ],
] as const;

/**
 * Default configuration object for logs search functionality
 * Contains all default values and initial state
 */
export const DEFAULT_LOGS_CONFIG = {
  organizationIdentifier: "",
  runQuery: false,
  loading: false,
  loadingHistogram: false,
  loadingCounter: false,
  loadingStream: false,
  loadingFieldGroups: false,
  loadingSavedView: false,
  loadingProgressPercentage: 0,
  loadingHistogramProgressPercentage: 0,
  shouldIgnoreWatcher: false,
  communicationMethod: "streaming" as const,
  config: {
    splitterModel: 20,
    lastSplitterPosition: 0,
    splitterLimit: [0, 40] as const,
    fnSplitterModel: 60,
    fnLastSplitterPosition: 0,
    fnSplitterLimit: [40, 100] as const,
    refreshTimes: REFRESH_TIMES,
  },
  meta: {
    logsVisualizeToggle: "logs" as const,
    // Drill down state lives here so it survives remounts and round-trips the URL; dimensions are the pinned fields.
    drillDownDimensions: null as string[] | null,
    drillDownSelection: null as DrillDownRange | null,
    drillDownPreset: null as DrillDownPreset | null,
    drillDownCustomSelection: null as StoredDrillDownCustom | null,
    drillDownBaselineMode: "rest" as DrillDownBaselineMode,
    buildModeQueryEditorDisabled: false, // true when in build mode and customQuery is false
    // One-shot hand-off of a saved view's builder chart to BuildQueryPage; not persisted.
    savedBuildConfig: null as any,
    refreshInterval: 0 as number,
    refreshIntervalLabel: "Off",
    refreshHistogram: false,
    showFields: true,
    showQuery: true,
    showHistogram: true,
    showPatterns: false,
    showDetailTab: false,
    showTransformEditor: false, // by default function editor should be hidden
    searchApplied: false,
    toggleSourceWrap: useLocalWrapContent() ? JSON.parse(useLocalWrapContent()) : false,
    histogramDirtyFlag: false,
    logsVisualizeDirtyFlag: false,
    sqlMode: false,
    sqlModeManualTrigger: false,
    sqlModeEditTransition: false,
    // True from when a URL / short-link restore sets the query until the
    // (lazy-loaded) editor has actually applied it. Guards updateQueryValue()
    // against the editor's transient empty emission during mount wiping the
    // restored query. See SearchBar.updateQueryValue and useLogs.restoreUrlQueryParams.
    pendingUrlQueryRestore: false,
    nlpMode: false,
    quickMode: false,
    // True when the current selectedFields were chosen automatically by the FTS
    // default-column logic (a system pick), not by the user. System picks are a
    // display convenience and must NOT be persisted to logFilterField — only an
    // explicit user pin/reorder/remove persists. Cleared by any user action.
    isFtsDefaultColumn: false,
    queryEditorPlaceholderFlag: true,
    functionEditorPlaceholderFlag: true,
    resultGrid: {
      rowsPerPage: 50,
      wrapCells: false,
      manualRemoveFields: false,
      chartInterval: "1 second",
      chartKeyFormat: "HH:mm:ss",
      navigation: {
        currentRowIndex: 0 as number | null,
        selectionActive: false,
        pendingPageSelection: null as PendingPageSelection | null,
      },
      showPagination: true,
    },
    jobId: "",
    jobRecords: "100",
    scrollInfo: {} as any,
    pageType: "logs" as const, // 'logs' or 'stream'
    regions: [] as any[],
    clusters: [] as any[],
    useUserDefinedSchemas: "user_defined_schema",
    hasUserDefinedSchemas: false,
    selectedTraceStream: "",
    showSearchScheduler: false,
    toggleFunction: false, // DEPRECATED use showTransformEditor instead
    resetPlotChart: false,
    clearCache: false,
    liveMode: localStorage.getItem("oo_toggle_auto_run") === "true",
    executed: null as any,
    pendingExecution: null as any,
    executedPatterns: null as any,
    executedPanel: null as any,
    autoRunBlocked: null as any,
    consentedScope: null as any,
    runPending: false,
    runOutcome: {} as any,
    editorDirty: false,
    freeTextScan: {} as any,
  },
  data: {
    query: "" as any,
    freeTextBlocked: null as any,
    freeTextExcluded: [] as string[],
    freeTextDecorations: null as any,
    histogramQuery: "" as any,
    parsedQuery: {} as any,
    countErrorMsg: "",
    errorMsg: "",
    errorDetail: "",
    errorCode: 0,
    filterErrMsg: "",
    sqlSyntaxErrorRanges: [] as Array<{
      startLine: number;
      endLine: number;
      column?: number;
      error: string;
    }>,
    missingStreamMessage: raw(""),
    additionalErrorMsg: "",
    savedViewFilterFields: "",
    hasSearchDataTimestampField: false,
    originalDataCache: {} as any,
    stream: {
      loading: false,
      streamLists: [] as object[],
      selectedStream: [] as any[],
      selectedStreamFields: [] as any[],
      selectedFields: [] as string[],
      filterField: "",
      addToFilter: "",
      addToFilterMode: "replace" as "replace" | "append",
      removeFilterField: "",
      functions: [] as any[],
      streamType: "logs",
      interestingFieldList: [] as string[],
      userDefinedSchema: [] as any[],
      filteredField: [] as any[],
      missingStreamMultiStreamFilter: [] as any[],
      pipelineQueryStream: [] as any[],
      selectedInterestingStreamFields: [] as string[],
    },
    resultGrid: {
      currentDateTime: new Date(),
      currentPage: 1,
      columns: [] as any[],
      colOrder: {} as any,
      colSizes: {} as any,
      hitsSettled: true,
      pageRequest: null as PageRequest | null,
      pageLoad: null as PageLoad | null,
    },
    histogramInterval: 0 as any,
    transforms: [] as any[],
    transformType: "function",
    selectedTransform: null as any,
    queryResults: [] as any[],
    sortedQueryResults: [] as any[],
    streamResults: [] as any[],
    streamListDenied: false,
    streamListFailed: false,
    histogram: {
      xData: [],
      yData: [],
      breakdownField: null,
      breakdownSeries: null,
      chartParams: {
        title: "",
        titleParts: null,
        unparsed_x_data: [],
        timezone: "",
      },
      errorMsg: "",
      errorCode: 0,
      errorDetail: "",
    } as any,
    patterns: {
      data: [] as any[],
      config: {} as any,
      statistics: {} as any,
    } as any,
    editorValue: "" as any,
    datetime: {
      startTime: (new Date().getTime() - 900000) * 1000,
      endTime: new Date().getTime(),
      relativeTimePeriod: "15m",
      type: "relative",
      selectedDate: {} as any,
      selectedTime: {} as any,
      queryRangeRestrictionMsg: "",
      queryRangeRestrictionInHour: 100000,
    } as any,
    searchAround: {
      indexTimestamp: 0,
      size: 10 as number,
      histogramHide: false,
    },
    tempFunctionName: "",
    tempFunctionContent: "",
    tempFunctionLoading: false,
    savedViews: [] as any[],
    customDownloadQueryObj: {} as any,
    functionError: "",
    searchRequestTraceIds: [] as string[],
    searchWebSocketTraceIds: [] as string[],
    lastSearchTraceId: "" as string,
    lastHistogramTraceId: "" as string,
    isOperationCancelled: false,
    searchRetriesCount: {} as { [key: string]: number },
    crossLinks: { stream_links: [], org_links: [] },
    crossLinkQuery: "",
    highlightQuery: "",
  },
} as const;

/**
 * Default search aggregation data structure
 */
export const DEFAULT_SEARCH_AGG_DATA = {
  total: 0,
  hasAggregation: false,
};

/**
 * Default debug object for performance monitoring
 */
export const DEFAULT_SEARCH_DEBUG_DATA = {
  queryDataStartTime: 0,
  queryDataEndTime: 0,
  buildSearchStartTime: 0,
  buildSearchEndTime: 0,
  partitionStartTime: 0,
  partitionEndTime: 0,
  paginatedDatawithAPIStartTime: 0,
  paginatedDatawithAPIEndTime: 0,
  pagecountStartTime: 0,
  pagecountEndTime: 0,
  paginatedDataReceivedStartTime: 0,
  paginatedDataReceivedEndTime: 0,
  histogramStartTime: 0,
  histogramEndTime: 0,
  histogramProcessingStartTime: 0,
  histogramProcessingEndTime: 0,
  extractFieldsStartTime: 0,
  extractFieldsEndTime: 0,
  extractFieldsWithAPI: "",
};

export const BREAKDOWN_EMPTY_VALUE = "";
export const BREAKDOWN_EMPTY_LABEL = "(empty)";

// Type definitions for constants
export type IntervalMapKey = keyof typeof INTERVAL_MAP;
export type RefreshTimeOption = (typeof REFRESH_TIMES)[number][number];
export type LogsConfig = typeof DEFAULT_LOGS_CONFIG;
export type SearchAggData = typeof DEFAULT_SEARCH_AGG_DATA;
export type SearchDebugData = typeof DEFAULT_SEARCH_DEBUG_DATA;
