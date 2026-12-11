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

import { markRaw } from "vue";
import type { StreamEnd } from "@/composables/useStreamingSearch";
import { generateTraceContext } from "@/utils/zincutils";
import { createPromQLChunkProcessor } from "./promqlChunkProcessor";
import { computeStepSeconds, defaultPromqlStepSeconds } from "@/utils/metrics/metricDefaults";
import { promqlSeriesCap } from "@/utils/dashboard/convertStateTimelineData";
import { isRowTimeline } from "@/utils/dashboard/chartTypeGroups";
import { HEATMAP_MAX_COLUMNS } from "@/utils/dashboard/heatmapDefaults";
import { parseSearchError } from "@/utils/query/searchError";
import { gt } from "@/types/i18n";
import { convertOffsetToSeconds } from "@/utils/dashboard/dateTimeUtils";
import { SELECT_ALL_VALUE } from "@/utils/dashboard/constants";
import { placeholderNamesIn } from "@/utils/dashboard/variables/variablesUtils";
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

// Bare seconds, or number-unit pairs in the descending order the query_range handler requires.
const ONE_DURATION = /^(?=\d)(\d+|(\d+y)?(\d+w)?(\d+d)?(\d+h)?(\d+m)?(\d+s)?(\d+ms)?)$/;

// The server reads any zero duration as no step, so "0s" must get the planned default as "0" does.
const isUnsetStep = (step: string) => !step || (ONE_DURATION.test(step) && !/[1-9]/.test(step));

// `seconds` holds MILLISECONDS, matching the SQL executor's timeRangeGap shape.
const fixedTimeRangeGap = (offSet: string, endTime: number) => {
  const ms = (FIXED_OFFSET_MS[offSet?.slice(-1)] ?? 0) * parseInt(offSet?.slice(0, -1));
  if (!(ms > 0)) return null;
  return { seconds: ms, periodAsStr: convertOffsetToSeconds(offSet, endTime).periodAsStr };
};

type QueryPlan = { query: string; skip: boolean; error?: string };

// `rateStepSeconds` is set when this module picked the step, so `$__rate_interval` can cover it.
type StepPlan = { step: string; rateStepSeconds?: number; error?: string; variables?: any[] };

// A variable used in both the query and its Step Value is listed once.
const withStepVariables = (variables: any[], step: StepPlan) => [
  ...variables,
  ...(step.variables ?? []).filter(
    (v) => !variables.some((it) => it.type === v.type && it.name === v.name),
  ),
];

// A hidden query is never sent: a formula embeds its inputs' text instead.
const planQueries = (queries: any[], texts: string[], steps: StepPlan[]): QueryPlan[] => {
  const inputs = formulaInputs(queries, texts);
  const refs = queryRefs(queries);
  return queries.map((it, i) => {
    if (it.config?.hide) return { query: texts[i], skip: true };
    if (steps[i].error) return { query: texts[i], skip: true, error: steps[i].error };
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

  // A state timeline needs samples over time, so it ignores a stored instant setting.
  const queryTypeOf = (query: any) =>
    isRowTimeline(panelSchema.value?.type) ? "range" : query.config?.query_type || "range";

  // Step Value may name dashboard variables; a list, 'All' or an unknown name cannot be one step.
  const substituteStep = (
    value: unknown,
    startISOTimestamp: any,
    endISOTimestamp: any,
  ): StepPlan | null => {
    const text = String(value ?? "").trim();
    // "0" is the panel schema's way of saying no step is set.
    if (isUnsetStep(text)) return null;
    const { query, metadata } = replaceQueryValue(
      text,
      startISOTimestamp,
      endISOTimestamp,
      "promql",
    );
    const step = String(query).trim();
    // A variable left empty sets no step, as an empty field does.
    if (isUnsetStep(step)) return null;
    // The server parses a literal Step Value; only a substituted one can hold a list or a bad name.
    if (ONE_DURATION.test(step) || placeholderNamesIn(text).length === 0) {
      return { step, variables: metadata };
    }
    const all = gt("dashboard.variableQueryValueSelector.all");
    const error = gt("dashboard.stepValueNotOneDuration", {
      text,
      value: step.replaceAll(SELECT_ALL_VALUE, all),
    });
    return { step, variables: metadata, error };
  };

  // A range query's default step is sent explicitly, so `$__rate_interval` can be sized to it.
  const planStep = (query: any, startISOTimestamp: any, endISOTimestamp: any): StepPlan => {
    const explicit =
      substituteStep(query.config?.step_value, startISOTimestamp, endISOTimestamp) ??
      substituteStep(panelSchema.value.config?.step_value, startISOTimestamp, endISOTimestamp);
    if (explicit) return explicit;
    // Both are MICROSECONDS: the loader's Dates are built from the pickers' µs epoch.
    const rangeMicros = endISOTimestamp - startISOTimestamp;
    // ~256 server points times a histogram's buckets is enough cells to make ECharts fall over.
    const heatmapSeconds =
      panelSchema.value?.type === "heatmap"
        ? computeStepSeconds(rangeMicros / 1_000_000, HEATMAP_MAX_COLUMNS)
        : undefined;
    // One evaluation has no steps for a window to cover, so its rate window stays width-based.
    if (queryTypeOf(query) === "instant")
      return { step: heatmapSeconds ? `${heatmapSeconds}s` : "0" };
    const seconds = heatmapSeconds ?? defaultPromqlStepSeconds(rangeMicros);
    return { step: `${seconds}s`, rateStepSeconds: seconds };
  };

  const resolveQueryText = async (
    query: any,
    startISOTimestamp: any,
    endISOTimestamp: any,
    rateStepSeconds: number | undefined,
  ) => {
    const isFormula = isFormulaQuery(query);
    const { query: query1, metadata: metadata1 } = replaceQueryValue(
      isFormula ? query.config.formula : query.query,
      startISOTimestamp,
      endISOTimestamp,
      panelSchema.value.queryType,
      rateStepSeconds,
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
      const streamProgress: number[] = [];
      // Merged across streams so a later stream cannot hide an earlier one's truncation.
      const streamStats: {
        totalMetricsReceived: number;
        uniqueSeriesSeen: number;
        metricsStored: number;
      }[] = [];

      const queries: any[] = panelSchema.value.queries;
      const steps = queries.map((it) => planStep(it, startISOTimestamp, endISOTimestamp));
      const resolved = await Promise.all(
        queries.map(async (it, i) => {
          const text = await resolveQueryText(
            it,
            startISOTimestamp,
            endISOTimestamp,
            steps[i].rateStepSeconds,
          );
          return { ...text, variables: withStepVariables(text.variables, steps[i]) };
        }),
      );
      const plans = planQueries(
        queries,
        resolved.map((r) => r.query),
        steps,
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
                  step: steps[panelQueryIndex].step,
                  query_type: queryTypeOf(it),
                },
                type: "promql" as const,
                traceId: traceId,
                org_id: store.state.selectedOrganization.identifier,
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
              // Create chunk processor for efficient metric merging
              const chunkProcessor = createPromQLChunkProcessor({
                maxSeries,
                enableLogging: false,
                keepFirst: isShifted
                  ? () => (queryResults[panelQueryIndex]?.result ?? []).map((m: any) => m?.metric)
                  : undefined,
                prefer: firedSeries ? firedMatcher(firedSeries) : undefined,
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
                const parsed = parseSearchError(err, gt("search.unknownError"));

                state.errorDetail = {
                  message: parsed.message,
                  code: parsed.code ?? "",
                };

                removeTraceId(traceId);

                // Only mark loading as complete when ALL streams are done
                if (completedQueries.size === totalStreams) {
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
