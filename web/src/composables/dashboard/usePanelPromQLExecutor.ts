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

import { markRaw, type Ref } from "vue";
import type { StreamEnd } from "@/composables/useStreamingSearch";
import { generateTraceContext } from "@/utils/zincutils";
import { createPromQLChunkProcessor } from "./promqlChunkProcessor";
import { computeStepSeconds } from "@/utils/metrics/metricDefaults";
import { promqlSeriesCap } from "@/utils/dashboard/convertStateTimelineData";
import { isRowTimeline } from "@/utils/dashboard/chartTypeGroups";
import { HEATMAP_MAX_COLUMNS } from "@/utils/dashboard/heatmapDefaults";
import { HOSTMAP_MAX_POINTS, hostmapReductionOf } from "@/utils/dashboard/convertHostmapData";
import {
  parseSearchError,
  truncate,
  unwrapErrorCode,
  type SearchError,
} from "@/utils/query/searchError";
import { gt, raw, type I18nText } from "@/types/i18n";
import { convertOffsetToSeconds } from "@/utils/dashboard/dateTimeUtils";
import { isHistogramHeatmap } from "@/utils/dashboard/promql/shared/histogramBuckets";
import { firedMatcher } from "@/plugins/correlation/alertSignal";
import {
  formulaInputs,
  isFormulaQuery,
  queryRefs,
  substituteFormula,
} from "@/utils/dashboard/promql/formula";

// Fixed-length units only (ms): a time shift moves both ends of the window by one delta.
const FIXED_OFFSET_MS: Record<string, number> = {
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 604_800_000,
};

// `seconds` holds MILLISECONDS, matching the SQL executor's timeRangeGap shape.
const fixedTimeRangeGap = (offSet: string, endTime: number) => {
  const ms = (FIXED_OFFSET_MS[offSet?.slice(-1)] ?? 0) * parseInt(offSet?.slice(0, -1));
  if (!(ms > 0)) return null;
  return { seconds: ms, periodAsStr: convertOffsetToSeconds(offSet, endTime).periodAsStr };
};

const GENERIC_SERVER_ERROR = /^(server internal error|internal server error)\.?$/i;

// A generic "Server Internal Error" hides the cause (e.g. the response size limit), which `error_detail` carries.
const promqlErrorMessage = (parsed: SearchError, fallback: I18nText): I18nText => {
  const generic = parsed.message === fallback || GENERIC_SERVER_ERROR.test(parsed.message.trim());
  if (!generic || !parsed.detail) return parsed.message;
  return raw(truncate(unwrapErrorCode(parsed.detail)?.message || parsed.detail));
};

type QueryPlan = { query: string; skip: boolean; error?: string };

// A hidden query is never sent: a formula embeds its inputs' text instead.
const planQueries = (queries: any[], texts: string[]): QueryPlan[] => {
  const inputs = formulaInputs(queries, texts);
  const refs = queryRefs(queries);
  return queries.map((it, i) => {
    if (it.config?.hide) return { query: texts[i], skip: true };
    if (!isFormulaQuery(it)) return { query: texts[i], skip: false };
    const out = substituteFormula(texts[i], inputs, refs[i]);
    return "error" in out
      ? { query: texts[i], skip: true, error: out.error }
      : { query: out.expr, skip: false };
  });
};

export const usePanelPromQLExecutor = (ctx: {
  state: any;
  panelSchema: any;
  store: any;
  shouldRefreshWithoutCache?: Ref<boolean>;
  dashboardId?: any;
  dashboardName?: any;
  folderId?: any;
  folderName?: any;
  runId?: any;
  tabId?: any;
  tabName?: any;
  replaceQueryValue: any;
  applyDynamicVariables: any;
  fetchQueryDataWithHttpStream: any;
  shouldFetchAnnotations: () => boolean;
  refreshAnnotations: (start: any, end: any) => Promise<any>;
  saveCurrentStateToCache: () => Promise<void>;
  addTraceId: (traceId: string) => void;
  removeTraceId: (traceId: string) => void;
}) => {
  const {
    state,
    panelSchema,
    store,
    shouldRefreshWithoutCache,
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
  } = ctx;

  const resolveQueryText = async (query: any, startISOTimestamp: any, endISOTimestamp: any) => {
    const isFormula = isFormulaQuery(query);
    const { query: query1, metadata: metadata1 } = replaceQueryValue(
      isFormula ? query.config.formula : query.query,
      startISOTimestamp,
      endISOTimestamp,
      panelSchema.value.queryType,
    );
    // Ad-hoc filters reach a formula through its inputs; on the formula text they break the parse.
    if (isFormula) return { query: query1, variables: metadata1 || [] };
    const { query: query2, metadata: metadata2 } = await applyDynamicVariables(
      query1,
      panelSchema.value.queryType,
    );
    return { query: query2, variables: [...(metadata1 || []), ...(metadata2 || [])] };
  };

  const executePromQL = async (
    startISOTimestamp: any,
    endISOTimestamp: any,
    abortControllerRef: any,
  ) => {
    try {
      // Initialize state for PromQL streaming
      state.data = [];
      state.metadata = {
        queries: [],
      };
      state.resultMetaData = [];
      state.annotations = [];
      state.queryFailures = [];
      state.isOperationCancelled = false;

      // Start fetching annotations in parallel with queries
      const annotationsPromise = (async () => {
        try {
          if (!shouldFetchAnnotations()) {
            return [];
          }
          const annotationList = await refreshAnnotations(startISOTimestamp, endISOTimestamp);
          return annotationList || [];
        } catch (annotationError) {
          console.error("Failed to fetch annotations:", annotationError);
          return [];
        }
      })();

      // Initialize result data and metadata arrays
      const queryResults: any[] = [];
      const queryMetadata: any[] = [];
      const completedQueries = new Set<number>(); // Track completed streams
      // One stream cut before `[[DONE]]` leaves the panel incomplete, whatever the other streams did.
      let anyStreamCutShort = false;
      // A failed stream leaves its series out, so the panel must not be cached as whole.
      let anyStreamFailed = false;
      let anyStreamSucceeded = false;
      const failedQueries = new Set<number>();
      let lastStreamError: { message: string; code: string | number } | null = null;
      // The other queries still draw, so a failure covers the panel only when no stream succeeded.
      const settleStreamFailures = () => {
        if (!lastStreamError || anyStreamSucceeded) return;
        state.errorDetail = { ...lastStreamError };
        state.queryFailures = [];
      };
      const streamProgress: number[] = [];
      // Merged across streams so a later stream cannot hide an earlier one's truncation.
      const streamStats: {
        totalMetricsReceived: number;
        uniqueSeriesSeen: number;
        metricsStored: number;
        histogramsSeen?: number;
      }[] = [];

      const queries: any[] = panelSchema.value.queries;
      const resolved = await Promise.all(
        queries.map((it) => resolveQueryText(it, startISOTimestamp, endISOTimestamp)),
      );
      const plans = planQueries(
        queries,
        resolved.map((r) => r.query),
      );
      // Kept across responses, or another query's success would clear it.
      const planError = { message: plans.find((plan) => plan.error)?.error ?? "", code: "" };
      if (planError.message) state.errorDetail = { ...planError };

      // Shifted streams follow every primary, so index i < queries.length stays panel query i.
      let nextShiftedIndex = queries.length;
      const shiftsByQuery = queries.map((it: any, i: number) =>
        (it.config?.query_type === "instant" || plans[i].skip ? [] : (it.config?.time_shift ?? []))
          .map((shift: { offSet: string }) => fixedTimeRangeGap(shift?.offSet, endISOTimestamp))
          .filter(Boolean)
          .map((timeRangeGap: { seconds: number; periodAsStr: string }) => ({
            index: nextShiftedIndex++,
            timeRangeGap,
          })),
      );
      const totalStreams = nextShiftedIndex - plans.filter((plan) => plan.skip).length;
      const chunkProcessors: ReturnType<typeof createPromQLChunkProcessor>[] = [];
      // Each stream reports its own percent; one shared bar must show their mean or it jumps between streams.
      const setStreamProgress = (queryIndex: number, percent: number) => {
        streamProgress[queryIndex] = percent;
        const sum = streamProgress.reduce((total, p) => total + (p ?? 0), 0);
        state.loadingProgressPercentage = Math.round(sum / Math.max(totalStreams, 1));
      };

      // An empty slot keeps data[i] and metadata.queries[i] on panel query i.
      plans.forEach((plan, i) => {
        if (!plan.skip) return;
        queryResults[i] = { resultType: "matrix", result: [] };
        queryMetadata[i] = {
          originalQuery: queries[i].query,
          query: plan.query,
          startTime: startISOTimestamp,
          endTime: endISOTimestamp,
          queryType: panelSchema.value.queryType,
          variables: resolved[i].variables,
          tabName: queries[i].tabName,
          timeRangeGap: { seconds: 0, periodAsStr: "" },
          panelQueryIndex: i,
          notSent: true,
        };
      });
      state.data = markRaw([...queryResults]);
      state.metadata = { queries: queryMetadata };
      if (totalStreams === 0) {
        state.loading = false;
        state.isPartialData = false;
        saveCurrentStateToCache();
      }

      // Process all queries in parallel using streaming
      await Promise.all(
        queries.map(
          async (
            it: {
              query: string;
              tabName?: string;
              config: { step_value?: string; query_type?: string };
            },
            panelQueryIndex: number,
          ) => {
            if (plans[panelQueryIndex].skip) return;
            const query = plans[panelQueryIndex].query;
            const variables = resolved[panelQueryIndex].variables;

            // "0" is not a step — it is the panel schema's way of saying "no step
            // set, let the server decide", and it is what a dashboard panel
            // carries by default. Normalising it to `undefined` here is safe: the
            // fallback at the end sends "0" anyway.
            const explicitStep = (value?: string) => {
              const trimmed = value?.trim();
              return trimmed && trimmed !== "0" ? trimmed : undefined;
            };

            const queryStepValue = explicitStep(it.config?.step_value);
            const panelStepValue = explicitStep(panelSchema.value.config?.step_value);

            // A heatmap's cost is COLUMNS x ROWS, and `step: "0"` hands the column
            // count to the backend — which returns ~300 points regardless of
            // range. Against a multi-bucket histogram that is enough cells to make
            // ECharts fall over. So a heatmap without an explicit step gets one
            // that bounds the columns (applies to EVERY heatmap). An explicit
            // `step_value` still wins.
            // A host map keeps one value per series; thousands of series at ~300 points overrun the server's response size limit.
            const maxPointsByType: Record<string, number> = {
              heatmap: HEATMAP_MAX_COLUMNS,
              hostmap: HOSTMAP_MAX_POINTS,
            };
            // A last-value host map reads the newest sample, which a coarse range step can leave a whole step before the end.
            const isInstantHostmap =
              panelSchema.value?.type === "hostmap" &&
              hostmapReductionOf(panelSchema.value?.config) === "last";
            const maxPoints = isInstantHostmap
              ? undefined
              : maxPointsByType[panelSchema.value?.type];
            const boundedStepValue =
              maxPoints && !queryStepValue && !panelStepValue
                ? `${computeStepSeconds(
                    // MICROSECONDS. `selectedTimeObj` carries Dates built from the
                    // microsecond epoch the pickers emit, so the `.getTime()` values
                    // `usePanelDataLoader` derives keep that magnitude — see the
                    // matching `__range_seconds` conversion in
                    // usePanelVariableSubstitution. Divide by 1e6 to get seconds.
                    (endISOTimestamp - startISOTimestamp) / 1_000_000,
                    maxPoints,
                  )}s`
                : undefined;

            // if aborted, return
            if (abortControllerRef?.signal?.aborted) {
              // Set partial data flag on abort
              state.isPartialData = true;
              // Save current state to cache
              saveCurrentStateToCache();
              return;
            }

            // One query string for every stream, so a past window can hit the server's result cache.
            const runStream = (
              queryIndex: number,
              timeRangeGap: { seconds: number; periodAsStr: string },
            ) => {
              // Panel times are µs; timeRangeGap.seconds is ms.
              const streamStart = startISOTimestamp - timeRangeGap.seconds * 1000;
              const streamEnd = endISOTimestamp - timeRangeGap.seconds * 1000;

              queryMetadata[queryIndex] = {
                originalQuery: it.query,
                query: query,
                startTime: streamStart,
                endTime: streamEnd,
                queryType: panelSchema.value.queryType,
                variables,
                tabName: it.tabName,
                timeRangeGap,
                panelQueryIndex,
              };
              // Don't initialize queryResults[queryIndex] yet - let it be undefined
              // This way we can detect the first chunk properly

              const { traceId } = generateTraceContext();

              const payload = {
                queryReq: {
                  query: query,
                  start_time: streamStart,
                  end_time: streamEnd,
                  step: queryStepValue
                    ? queryStepValue
                    : panelStepValue
                      ? panelStepValue
                      : (boundedStepValue ?? "0"),
                  // A state timeline needs samples over time, so it ignores a stored instant setting.
                  query_type: isRowTimeline(panelSchema.value?.type)
                    ? "range"
                    : isInstantHostmap
                      ? "instant"
                      : it.config.query_type || "range",
                },
                type: "promql" as const,
                traceId: traceId,
                org_id: store.state.selectedOrganization.identifier,
                // PromQL has no clear_cache: a read without the cache recomputes and overwrites it.
                use_cache: shouldRefreshWithoutCache?.value ? false : undefined,
                meta: {
                  dashboard_id: dashboardId?.value,
                  dashboard_name: dashboardName?.value,
                  folder_id: folderId?.value,
                  folder_name: folderName?.value,
                  panel_id: panelSchema.value.id,
                  panel_name: panelSchema.value.title,
                  run_id: runId?.value,
                  tab_id: tabId?.value,
                  tab_name: tabName?.value,
                },
              };

              // Get series limit from config
              const maxSeries = promqlSeriesCap(panelSchema.value?.type, store.state?.zoConfig);
              const firedSeries: Record<string, string>[] | undefined =
                panelSchema.value?.config?.fired_series;

              const isShifted = queryIndex !== panelQueryIndex;
              const wholeHistograms = isHistogramHeatmap(panelSchema.value);
              // Create chunk processor for efficient metric merging
              const chunkProcessor = createPromQLChunkProcessor({
                maxSeries,
                enableLogging: false,
                keepFirst: isShifted
                  ? () => (queryResults[panelQueryIndex]?.result ?? []).map((m: any) => m?.metric)
                  : undefined,
                prefer: firedSeries ? firedMatcher(firedSeries) : undefined,
                wholeHistograms,
              });
              chunkProcessors[queryIndex] = chunkProcessor;

              // Frames already in flight still arrive after loadData() cancels a superseded run; they would overwrite the newer run's results and strand the panel on "No Data".
              const isSuperseded = () => !!abortControllerRef?.signal?.aborted;

              const handlePromQLResponse = (data: any, res: any) => {
                if (isSuperseded()) return;
                if (res.type === "event_progress") {
                  setStreamProgress(queryIndex, res?.content?.percent ?? 0);
                  state.isPartialData = true;
                }
                if (res?.type === "promql_metadata") {
                  // Store PromQL metadata (step in µs, trace_id, etc.)
                  if (!state.resultMetaData[queryIndex]) {
                    state.resultMetaData[queryIndex] = [];
                  }
                  state.resultMetaData[queryIndex][0] = {
                    ...(state.resultMetaData[queryIndex]?.[0] ?? {}),
                    ...res.content,
                  };
                }
                if (res?.type === "promql_response") {
                  const newData = res?.content?.results;

                  // Process chunk using extracted processor module
                  queryResults[queryIndex] = chunkProcessor.processChunk(
                    queryResults[queryIndex],
                    newData,
                  );

                  // Update state with accumulated results
                  state.data = markRaw([...queryResults]);
                  state.metadata = {
                    queries: queryMetadata,
                  };

                  state.errorDetail = { ...planError };
                }
              };

              const handlePromQLError = (data: any, err: any) => {
                if (isSuperseded()) {
                  removeTraceId(traceId);
                  return;
                }
                anyStreamFailed = true;
                // Mark this query as completed (even with error)
                completedQueries.add(queryIndex);
                setStreamProgress(queryIndex, 100);

                // parseSearchError unwraps the backend's internal error envelope
                // ("Error during planning: ErrorCode# {...}") into a readable
                // sentence; the raw `content.message` would show the envelope.
                const fallback = gt("search.unknownError");
                const parsed = parseSearchError(err, fallback);

                lastStreamError = {
                  message: promqlErrorMessage(parsed, fallback),
                  code: parsed.code ?? "",
                };
                // One entry per panel query, so its time-shifted runs never count twice.
                if (!failedQueries.has(panelQueryIndex)) {
                  failedQueries.add(panelQueryIndex);
                  state.queryFailures = [...state.queryFailures, lastStreamError.message];
                }

                removeTraceId(traceId);

                // Only mark loading as complete when ALL streams are done
                if (completedQueries.size === totalStreams) {
                  settleStreamFailures();
                  state.loading = false;
                  state.isOperationCancelled = false;
                  state.isPartialData = anyStreamCutShort;
                }
              };

              const handlePromQLComplete = (_payload: unknown, end?: StreamEnd) => {
                if (isSuperseded()) {
                  removeTraceId(traceId);
                  return;
                }
                if (end?.partial === true) anyStreamCutShort = true;
                anyStreamSucceeded = true;
                // Mark this query as completed
                completedQueries.add(queryIndex);
                setStreamProgress(queryIndex, 100);

                // A shifted stream that finished first chose its cap before this primary's series were known.
                if (!isShifted) {
                  for (const shift of shiftsByQuery[panelQueryIndex]) {
                    if (queryResults[shift.index]?.result) {
                      queryResults[shift.index] = {
                        ...queryResults[shift.index],
                        result: chunkProcessors[shift.index].select(),
                      };
                    }
                  }
                }

                // Get statistics from chunk processor
                const stats = chunkProcessor.getStats();
                streamStats[queryIndex] = {
                  totalMetricsReceived: stats.totalMetricsReceived,
                  uniqueSeriesSeen: stats.uniqueSeriesSeen ?? stats.metricsStored,
                  metricsStored: stats.metricsStored,
                  histogramsSeen: stats.histogramsSeen,
                };
                // Summed, so a stream that dropped series keeps uniqueSeriesSeen above metricsStored.
                const sumOf = (key: keyof (typeof streamStats)[number]) =>
                  streamStats.reduce((total, s) => total + (s?.[key] ?? 0), 0);

                // Final update with complete results
                state.data = markRaw([...queryResults]);
                state.metadata = {
                  queries: queryMetadata,
                  // Add series limiting information for warning message
                  seriesLimiting: {
                    totalMetricsReceived: sumOf("totalMetricsReceived"),
                    uniqueSeriesSeen: sumOf("uniqueSeriesSeen"),
                    metricsStored: sumOf("metricsStored"),
                    maxSeries,
                    ...(wholeHistograms && {
                      histogramsSeen: Array.from(streamStats, (s) => s?.histogramsSeen ?? 0),
                    }),
                  },
                };

                removeTraceId(traceId);

                // Only mark loading as complete when ALL streams are done
                if (completedQueries.size === totalStreams) {
                  state.loading = false;
                  state.isOperationCancelled = false;
                  state.isPartialData = anyStreamCutShort;

                  if (!anyStreamCutShort && !anyStreamFailed) saveCurrentStateToCache();
                }
              };

              const handlePromQLReset = () => {
                // Reset handling if needed
              };

              fetchQueryDataWithHttpStream(payload, {
                data: handlePromQLResponse,
                error: handlePromQLError,
                complete: handlePromQLComplete,
                reset: handlePromQLReset,
              });

              addTraceId(traceId);
            };

            runStream(panelQueryIndex, { seconds: 0, periodAsStr: "" });
            for (const shift of shiftsByQuery[panelQueryIndex]) {
              runStream(shift.index, shift.timeRangeGap);
            }
          },
        ),
      );

      // Wait for annotations to complete and update state
      state.annotations = await annotationsPromise;
    } catch (error) {
      state.loading = false;
      state.isOperationCancelled = false;
      state.isPartialData = false;
    }
  };

  return { executePromQL };
};
