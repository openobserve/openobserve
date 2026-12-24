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
  computed,
  onBeforeUnmount,
  ref,
  shallowRef,
  watch,
  type ComputedRef,
  type InjectionKey,
} from "vue";
import { streamSearch } from "@/composables/assistant/pure";
import useHttpStreaming from "@/composables/useStreamingSearch";
import searchService from "@/services/search";
import type { AnnotationSource, QueryAnnotationMarker } from "@/ts/interfaces/dashboard";
import {
  ANNOTATION_SOURCE_ROW_LIMIT,
  annotationRowsToMarkers,
  annotationSourceTargetsPanel,
  getAnnotationSourceSql,
  resolveAnnotationStream,
  type AnnotationRow,
  type AnnotationSchemaField,
  type AnnotationVariable,
} from "@/utils/dashboard/annotationSources";
import { getReferencedVariableNames } from "@/utils/dashboard/variables/variablesUtils";
import { generateTraceContext } from "@/utils/auth";
import { usePanelVariableSubstitution } from "./usePanelVariableSubstitution";
import type { DashboardAnnotationSources } from "./usePanelAnnotationSources";

export {
  DASHBOARD_ANNOTATION_SOURCES_KEY,
  usePanelAnnotationSources,
} from "./usePanelAnnotationSources";
export type { DashboardAnnotationSources } from "./usePanelAnnotationSources";

/** A variable as the manager hands it over; only these keys are read here. */
export interface AnnotationQueryVariable extends AnnotationVariable {
  type?: string;
  isVariablePartialLoaded?: boolean;
  isLoading?: boolean;
  multiSelect?: boolean;
}

export interface AnnotationTimeRange {
  start_time?: Date;
  end_time?: Date;
}

/** The slice of the Vuex store a source query reads. */
export interface AnnotationQueryStore {
  state: {
    selectedOrganization: { identifier: string };
    organizationData?: { organizationSettings?: { scrape_interval?: number } };
  };
}

/** The slice of a dashboard the sources read. */
export interface AnnotationDashboardData {
  dashboardId?: string;
  annotationSources?: AnnotationSource[];
  variables?: { list?: Array<{ name?: string; scope?: string }> };
}

/** The dashboard's window and committed variables, for the settings form's Run preview. */
export interface AnnotationPreviewContext {
  timeRange: () => AnnotationTimeRange | undefined;
  variables: () => AnnotationQueryVariable[];
}

export interface AnnotationSourceQueryInput {
  source: AnnotationSource;
  /** Microseconds. */
  startTime: number;
  /** Microseconds. */
  endTime: number;
  variables: AnnotationQueryVariable[];
  store: AnnotationQueryStore;
  size: number;
  /** The builder stream's schema; fields it lacks are not selected. `null` means the fetch failed/is pending. */
  schemaFields?: AnnotationSchemaField[] | null;
  /** Also asks the server which columns the query returns; only the settings form's check needs them. */
  resolveColumns?: boolean;
  signal?: AbortSignal;
  dashboardId?: string;
  folderId?: string;
}

export interface AnnotationSourceQueryResult {
  rows: AnnotationRow[];
  sql: string;
  /** The query's output columns, when they were asked for and the server could resolve them. */
  columns: string[] | null;
  /** The stream was cut off, so `rows` may be only a part of the result. */
  interrupted: boolean;
}

interface SourceRunState {
  /** What the source was run with; a result is reused only while this still matches. */
  key: string;
  markers: QueryAnnotationMarker[];
  error: string | null;
  /** The query returned exactly `ANNOTATION_SOURCE_ROW_LIMIT` rows, so more may exist beyond it. */
  truncated: boolean;
}

interface SourceRun {
  key: string;
  controller: AbortController;
  state: Promise<Omit<SourceRunState, "key">>;
}

export const ANNOTATION_PREVIEW_CONTEXT_KEY: InjectionKey<AnnotationPreviewContext> = Symbol(
  "annotationPreviewContext",
);

const noop = () => undefined;

// A variable whose own lookup never settles (e.g. an erroring query-type variable) must not hang report capture forever.
const UNCOMMITTED_VARIABLE_WAIT_ATTEMPTS = 20;
const UNCOMMITTED_VARIABLE_WAIT_INTERVAL_MS = 250;

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const sourceTexts = (source: AnnotationSource) => [
  getAnnotationSourceSql(source),
  source.title,
  source.description,
];

/** The server's own reason when it sent one; a stream reports its errors in the same shape as axios. */
export const annotationQueryErrorMessage = (error: unknown): string => {
  const response = (error as { response?: { data?: { message?: string; error?: string } } })
    ?.response?.data;
  return response?.message || response?.error || (error as Error)?.message || String(error);
};

// Planned without running, so it names the columns even when no row matches; a query it cannot plan falls back to the rows.
const resolveResultColumns = async (
  input: AnnotationSourceQueryInput,
  sql: string,
): Promise<string[] | null> => {
  // The server names the last query's columns, while the rows carry the first one's.
  if (/\b(union|intersect|except)\b/i.test(sql)) return null;
  try {
    const response = await searchService.result_schema(
      {
        org_identifier: input.store.state.selectedOrganization.identifier,
        query: { query: { sql, start_time: input.startTime, end_time: input.endTime } },
        page_type: input.source.streamType || "logs",
        dashboard_id: input.dashboardId,
        folder_id: input.folderId,
      },
      "dashboards",
    );
    const projections: unknown = response?.data?.projections;
    return Array.isArray(projections) && projections.length ? projections : null;
  } catch (error) {
    console.warn("Could not resolve the annotation query's columns", error);
    return null;
  }
};

/** Runs one source over the window; `null` while a variable its query reads is still loading. */
export const runAnnotationSourceQuery = async (
  input: AnnotationSourceQueryInput,
): Promise<AnnotationSourceQueryResult | null> => {
  const rawSql = getAnnotationSourceSql(
    input.source,
    input.schemaFields === undefined ? [] : input.schemaFields,
    input.variables,
  );
  const substitution = usePanelVariableSubstitution({
    panelSchema: ref({ queries: [{ query: rawSql }] }),
    variablesData: ref({ values: input.variables }),
    chartPanelRef: ref(null),
    store: input.store,
    log: noop,
  });
  if (!substitution.ifPanelVariablesCompletedLoading()) return null;
  const { query: sql } = substitution.replaceQueryValue(
    rawSql,
    input.startTime,
    input.endTime,
    "sql",
  );
  const rowsRequest = streamSearch(
    useHttpStreaming(),
    {
      org: input.store.state.selectedOrganization.identifier,
      sql,
      startTime: input.startTime,
      endTime: input.endTime,
      streamType: input.source.streamType || "logs",
      size: input.size,
      keepAllHits: true,
      searchType: "dashboards",
      meta: { dashboard_id: input.dashboardId, folder_id: input.folderId },
      signal: input.signal ?? new AbortController().signal,
    },
    generateTraceContext().traceId,
  );
  const [response, columns] = await Promise.all([
    rowsRequest,
    input.resolveColumns ? resolveResultColumns(input, sql) : null,
  ]);
  return {
    rows: (response.hits as AnnotationRow[] | undefined) ?? [],
    sql,
    columns,
    interrupted: response.interrupted === true,
  };
};

/** Runs each enabled source that draws on the open tab once per dashboard load, never per panel, and hands panels their markers. */
export const useDashboardAnnotationSources = (options: {
  dashboardData: () => AnnotationDashboardData | null | undefined;
  /** The open tab's panels: a source none of them can draw is not queried until a tab that can is opened. */
  panels: () => Array<{ id: string; type: string }>;
  timeRange: () => AnnotationTimeRange | undefined;
  variables: () => AnnotationQueryVariable[];
  store: AnnotationQueryStore;
  folderId?: () => string | undefined;
  /** Fields of a stream; the store caches them, so repeat loads cost nothing. */
  schemaFields?: (_stream: string, _streamType: string) => Promise<AnnotationSchemaField[]>;
}): DashboardAnnotationSources => {
  const results = shallowRef<Record<string, SourceRunState>>({});
  const loading = ref(false);
  const inFlight = new Map<string, SourceRun>();
  // What the open tab drew at the last run.
  let drawnIds = new Set<string>();
  let generation = 0;

  const enabledSources: ComputedRef<AnnotationSource[]> = computed(() =>
    (options.dashboardData()?.annotationSources ?? []).filter(
      (source: AnnotationSource) => source && source.enabled !== false,
    ),
  );

  // Only global variables: sources run once for the whole dashboard, outside any tab or panel scope.
  const dashboardVariableNames = computed<string[]>(() =>
    (options.dashboardData()?.variables?.list ?? [])
      .filter((variable) => !variable?.scope || variable.scope === "global")
      .map((variable) => variable?.name ?? "")
      .filter((name) => name !== ""),
  );

  const drawnSources = computed(() =>
    enabledSources.value.filter((source) =>
      options.panels().some((panel) => annotationSourceTargetsPanel(source, panel.id, panel.type)),
    ),
  );

  const referencedVariables = (source: AnnotationSource) =>
    getReferencedVariableNames(sourceTexts(source), dashboardVariableNames.value);

  // A value key, not the raw object: a new object with the same start/end must not re-query.
  const timeRangeKey = computed(() => {
    const range = options.timeRange();
    const start = range?.start_time?.getTime?.();
    const end = range?.end_time?.getTime?.();
    return Number.isFinite(start) && Number.isFinite(end) ? `${start}-${end}` : "";
  });

  // Keyed on the variables the source reads, so an unrelated variable change re-runs nothing.
  const runKey = (source: AnnotationSource): string => {
    const used = referencedVariables(source);
    const variables = options
      .variables()
      .filter((variable) => used.has(variable.name))
      .map((variable) => [
        variable.name,
        variable.value,
        variable.isVariablePartialLoaded,
        variable.isLoading,
      ]);
    return JSON.stringify([source, timeRangeKey.value, variables]);
  };

  const runKeys = computed(() => JSON.stringify(drawnSources.value.map(runKey)));

  // A referenced variable the manager has not committed yet would reach the query as a literal `$name`.
  const hasUncommittedVariable = (
    source: AnnotationSource,
    variables: AnnotationQueryVariable[],
  ) => {
    const present = new Set(variables.map((variable) => variable.name));
    return [...referencedVariables(source)].some((name) => !present.has(name));
  };

  const attemptSource = async (
    source: AnnotationSource,
    window: { start: number; end: number },
    variables: AnnotationQueryVariable[],
    signal: AbortSignal,
  ): Promise<Omit<SourceRunState, "key"> | null> => {
    if (hasUncommittedVariable(source, variables)) return null;
    try {
      const stream =
        source.mode === "builder" ? resolveAnnotationStream(source.stream, variables) : "";
      // `null` (fetch failed) excludes every field; `[]` (a genuinely empty schema) includes them all.
      const schemaFields =
        stream && options.schemaFields
          ? await options.schemaFields(stream, source.streamType || "logs").catch(() => null)
          : [];
      const result = await runAnnotationSourceQuery({
        schemaFields,
        source,
        startTime: window.start,
        endTime: window.end,
        variables,
        store: options.store,
        size: ANNOTATION_SOURCE_ROW_LIMIT,
        signal,
        dashboardId: options.dashboardData()?.dashboardId,
        folderId: options.folderId?.(),
      });
      if (result === null) return null;
      if (result.interrupted) throw new Error("The query stopped before all its rows arrived.");
      return {
        markers: annotationRowsToMarkers(source, result.rows, variables),
        error: null,
        truncated: result.rows.length === ANNOTATION_SOURCE_ROW_LIMIT,
      };
    } catch (error) {
      return { markers: [], error: annotationQueryErrorMessage(error), truncated: false };
    }
  };

  // Retries a source stuck on an uncommitted variable for a bounded time, then reports it failed instead of hanging `loading` forever.
  const runSource = async (
    source: AnnotationSource,
    window: { start: number; end: number },
    variables: AnnotationQueryVariable[],
    signal: AbortSignal,
  ): Promise<Omit<SourceRunState, "key">> => {
    for (let attempt = 0; attempt < UNCOMMITTED_VARIABLE_WAIT_ATTEMPTS; attempt++) {
      const state = await attemptSource(source, window, variables, signal);
      if (state !== null) return state;
      if (signal.aborted) break;
      await wait(UNCOMMITTED_VARIABLE_WAIT_INTERVAL_MS);
      variables = options.variables() ?? [];
    }
    return {
      markers: [],
      error: "A variable this source's query references never committed.",
      truncated: false,
    };
  };

  const stopRuns = (keep: (_id: string, _key: string) => boolean = () => false) =>
    [...inFlight].forEach(([id, { key, controller }]) => {
      if (keep(id, key)) return;
      controller.abort();
      inFlight.delete(id);
    });

  // A query that both tabs need goes on over a tab switch instead of starting from zero.
  const startOrJoin = (
    source: AnnotationSource,
    key: string,
    window: { start: number; end: number },
  ) => {
    const running = inFlight.get(source.id);
    if (running) return running.state;
    const controller = new AbortController();
    const state = runSource(source, window, options.variables() ?? [], controller.signal);
    inFlight.set(source.id, { key, controller, state });
    return state;
  };

  const run = async () => {
    const runGeneration = ++generation;
    const range = options.timeRange();
    const start = range?.start_time?.getTime?.();
    const end = range?.end_time?.getTime?.();
    if (!enabledSources.value.length || !Number.isFinite(start) || !Number.isFinite(end)) {
      stopRuns();
      results.value = {};
      loading.value = false;
      return;
    }
    const drawn = drawnSources.value.map((source) => ({ source, key: runKey(source) }));
    stopRuns((id, key) => drawn.some((item) => item.source.id === id && item.key === key));

    // A source on screen keeps its markers while it reloads; one on a reopened tab may hold another window's.
    const outdated = drawn.filter(({ source, key }) => {
      const previous = results.value[source.id];
      return previous && previous.key !== key && !drawnIds.has(source.id);
    });
    if (outdated.length) {
      const outdatedIds = new Set(outdated.map(({ source }) => source.id));
      results.value = Object.fromEntries(
        Object.entries(results.value).filter(([id]) => !outdatedIds.has(id)),
      );
    }
    drawnIds = new Set(drawn.map(({ source }) => source.id));

    // Coming back to a tab finds its sources already loaded for this window, so only the rest and the failed ones run.
    const sources = drawn.filter(({ source, key }) => {
      const previous = results.value[source.id];
      return previous?.key !== key || previous.error !== null;
    });
    if (!sources.length) {
      loading.value = false;
      return;
    }
    loading.value = true;
    const window = { start: start as number, end: end as number };
    const states = await Promise.all(
      sources.map(({ source, key }) => startOrJoin(source, key, window)),
    );
    if (runGeneration !== generation) return;
    inFlight.clear();
    const next = { ...results.value };
    sources.forEach(({ source, key }, index) => {
      next[source.id] = { ...states[index], key };
    });
    results.value = next;
    loading.value = false;
  };

  watch(runKeys, run, { immediate: true });

  onBeforeUnmount(() => {
    generation++;
    stopRuns();
  });

  const targetingSources = (panelId: string, panelType: string) =>
    enabledSources.value.filter((source) =>
      annotationSourceTargetsPanel(source, panelId, panelType),
    );

  return {
    loading,
    markersForPanel: (panelId, panelType) =>
      targetingSources(panelId, panelType).flatMap(
        (source) => results.value[source.id]?.markers ?? [],
      ),
    failedSourcesForPanel: (panelId, panelType) =>
      targetingSources(panelId, panelType)
        .filter((source) => results.value[source.id]?.error)
        .map((source) => source.name),
    truncatedSourcesForPanel: (panelId, panelType) =>
      targetingSources(panelId, panelType)
        .filter((source) => results.value[source.id]?.truncated)
        .map((source) => source.name),
  };
};
