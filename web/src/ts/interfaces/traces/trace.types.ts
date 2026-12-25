/**
 * Trace Type Definitions
 * Types for distributed traces and trace metadata
 */

/**
 * Search mode for the traces explorer
 */
export type TraceSearchMode = "traces" | "spans" | "service-graph" | "services-catalog";

export const TRACE_SEARCH_MODES: readonly TraceSearchMode[] = [
  "traces",
  "spans",
  "service-graph",
  "services-catalog",
];

export const DEFAULT_TRACE_SEARCH_MODE: TraceSearchMode = "spans";

/** A latency heatmap box applied to the page, keyed by panel id in `searchObj.meta.metricsRangeFilters`. */
export type MetricsRangeFilter = {
  panelTitle: "Duration";
  // Duration band µs; null leaves that edge open.
  start: number | null;
  end: number | null;
  timeStart: number;
  timeEnd: number;
  // Every selection: what it applied, to tell when a later search no longer reflects it.
  appliedStart: number;
  appliedEnd: number;
  baselineFilter: string;
  stream: string;
  searchMode: TraceSearchMode;
};

export const isTraceSearchMode = (value: unknown): value is TraceSearchMode =>
  typeof value === "string" && TRACE_SEARCH_MODES.some((mode) => mode === value);

export const resolveTraceSearchMode = (
  value: unknown,
  serviceGraphEnabled: boolean,
): TraceSearchMode => {
  if (!isTraceSearchMode(value)) return DEFAULT_TRACE_SEARCH_MODE;
  if (value === "service-graph" && !serviceGraphEnabled) return DEFAULT_TRACE_SEARCH_MODE;
  return value;
};
