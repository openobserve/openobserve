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

import type { Ref } from "vue";
import type { FieldChartKind } from "@/utils/fieldChartKind";

/** A time window in microseconds since epoch. */
export interface DrillDownRange {
  start: number;
  end: number;
}

/** No brush: compare a signal against everything else in the same range. */
export type DrillDownPreset = "errors" | "filter" | "slow" | "recent";

/** One stream schema entry as the logs page holds it. */
export interface DrillDownStreamField {
  name: string;
  type?: string;
  isIndexed?: boolean;
  ftsKey?: boolean;
  isInterestingField?: boolean;
  label?: boolean;
}

/** Which predicates split the rows into the two compared sides. */
export interface DrillDownSides {
  mode: "brush" | "custom" | "errors" | "filter" | "slow" | "recent" | "none";
  /** ANDed into both sides; empty when there is none. */
  common: string;
  /** Rows in the selection; empty in "none" mode. */
  selection: string;
  /** Rows in the baseline; empty in "none" mode. */
  baseline: string;
  /** The baseline window lies outside the page range, so it holds no rows by construction. */
  baselineOutOfRange?: boolean;
}

/** A selection predicate beyond time, e.g. a duration band from a heatmap box. */
export interface DrillDownCustomSelection {
  sql: string;
  label: string;
}

/** "rest": everything else in the range; "before": the same-length window just before the selection. */
export type DrillDownBaselineMode = "rest" | "before";

export type DrillDownFieldKind = "categorical" | "numeric";

/** Time unit a duration-like numeric field is stored in. */
export type DrillDownDurationUnit = "ns" | "us" | "ms" | "s";

/** Epoch timestamps by their tick size; the UI shows them as app-time-zone dates. */
export type DrillDownEpochUnit = "epoch_s" | "epoch_ms" | "epoch_us" | "epoch_ns";

/** Unit a numeric field is stored in: a duration unit, bytes, or an epoch timestamp. */
export type DrillDownUnit = DrillDownDurationUnit | "bytes" | DrillDownEpochUnit;

/** One value of a categorical field, as shares of each side's rows (0..1). */
export interface DrillDownValue {
  value: string;
  /** Display name for a coded value (e.g. span_kind "2" → "Server"); filters keep `raw`. */
  label?: string;
  /** Raw value for filters; null for the "(no value)" bucket. */
  raw: string | null;
  selectionCount: number | null;
  baselineCount: number | null;
  selectionShare: number | null;
  baselineShare: number | null;
  /** Set when the value fell outside that side's top-k, so its share is only known to be below this. */
  selectionBelow?: number;
  baselineBelow?: number;
}

/** One bucket of a numeric field's overlaid histograms. */
export interface DrillDownBin {
  from: number;
  to: number;
  selectionShare: number;
  baselineShare: number;
  /** Share of the side's rows that have the field (0..1), so a sparse field's shape stays readable. */
  selectionFieldShare?: number;
  baselineFieldShare?: number;
  /** Values below `from` belong here too (first bin); filter with `< to` only. */
  openStart?: boolean;
  /** Whole-number fields: the largest value the bin holds, so it reads "2 – 3" or just "1" when equal to `from`. */
  last?: number;
  /** Values above `to` were clamped into this bin (last bin); filter with `>= from` only. */
  openEnd?: boolean;
}

export interface DrillDownRow {
  field: string;
  kind: DrillDownFieldKind;
  /** 0..1, how different the selection is from the baseline; null without a comparison. */
  score: number | null;
  /** Share of each side's rows that have the field (0..1). */
  selectionCoverage: number | null;
  baselineCoverage: number | null;
  /** Categorical rows. */
  values: DrillDownValue[];
  /** Numeric rows; loaded lazily, empty until then. */
  bins: DrillDownBin[];
  binsLoading: boolean;
  /** Numeric summaries per side. */
  selectionMedian?: number | null;
  baselineMedian?: number | null;
  pinned: boolean;
  /** Schema type is numeric, so the row can be shown as a histogram. */
  numericCapable?: boolean;
  /** Stored unit, so medians and bin edges can read as durations, sizes or dates. */
  unit?: DrillDownUnit;
  /** Timestamps and IDs: they always differ between windows, so they rank after real signals. */
  lowSignal?: boolean;
}

/** Field/value pairs that mostly occur together in the selection. */
export interface DrillDownTogether {
  pairs: { field: string; value: string; raw: string | null }[];
  /** Share of selection rows that carry every pair (0..1). */
  selectionShare: number;
  baselineShare: number;
}

export interface DrillDownHistogramBucket {
  /** Bucket start, µs. */
  ts: number;
  count: number;
  /** Counts per breakdown value when the histogram is broken down; keys follow `histogramSeries`. */
  series?: Record<string, number>;
}

/** The host page's own histogram for a stream, range and filter, so Drill down need not query it again. */
export interface DrillDownPageHistogram {
  streamName: string;
  range: DrillDownRange;
  /** WHERE body the page's histogram ran with. */
  filter: string;
  buckets: DrillDownHistogramBucket[];
  /** Bucket width, µs; null when unknown. */
  interval: number | null;
  breakdownField: string | null;
  /** Breakdown values in display order, when broken down. */
  series?: string[];
}

export interface DrillDownAnalysisInput {
  org: string;
  streamName: string;
  streamType: string;
  /** Page time range. */
  range: DrillDownRange;
  /** The last run filter (WHERE clause body); empty for none. */
  baseFilter: string;
  fields: DrillDownStreamField[];
  samples: Record<string, unknown>[];
  pinned: string[];
  /** Both ends inclusive (the strip snaps to bucket end − 1 µs); the baseline is its exact complement. */
  selection: DrillDownRange | null;
  preset: DrillDownPreset | null;
  timestampColumn: string;
  /** Page run counter; a new value bypasses the analysis cache. */
  runKey?: number;
  /** Wins over presets; ANDed with `selection` when both are set. */
  customSelection?: DrillDownCustomSelection | null;
  /** Applies to brush and custom selections; presets keep their own baseline. */
  baselineMode?: DrillDownBaselineMode;
  /** Splits the histogram strip by a field, as the Logs Search histogram does. */
  histogramBreakdown?: { field: string } | null;
  /** Reused instead of a histogram query when it matches the run's stream, range and filter. */
  pageHistogram?: DrillDownPageHistogram | null;
  /** The page's own histogram is still loading, so the run waits for it instead of querying. */
  pageHistogramPending?: boolean;
  /** Per-field chart choice; fields without one use defaultFieldChartKind. */
  kindOverrides?: Record<string, FieldChartKind>;
}

/** A failed search as the server reported it. */
export interface DrillDownErrorInfo {
  /** Server text; empty when `unknown`. */
  message: string;
  /** The failure carried no message, so the UI shows its own translated text. */
  unknown?: boolean;
  detail?: string;
  code?: number;
  traceId?: string;
}

export interface DrillDownAnalysisState {
  sides: DrillDownSides;
  comparing: boolean;
  histogram: DrillDownHistogramBucket[];
  /** Breakdown values in stack order (bottom first), matching the Logs histogram's colours. */
  histogramSeries?: string[];
  /** Bucket width the server picked for the range, µs. */
  histogramInterval: number | null;
  histogramLoading: boolean;
  /** Ranked rows; pinned rows first. */
  rows: DrillDownRow[];
  /** Fields still being scored. */
  pendingFields: number;
  together: DrillDownTogether | null;
  /** Totals per side, for labels. */
  selectionTotal: number | null;
  baselineTotal: number | null;
  /** True when the stream has a field the "errors" preset can use. */
  errorsPresetAvailable: boolean;
  /** True when the stream has a numeric duration-like field the "slow" preset can use. */
  slowPresetAvailable?: boolean;
  slowPresetField?: string | null;
  /** The p90 the "slow" preset splits on, once known. */
  slowThreshold?: number | null;
  /** The "slow" preset found no values to take a p90 of. */
  slowEmpty?: boolean;
  /** What each side holds, in words; undefined without a comparison. */
  rule?: { selection: string; baseline: string };
  /** What each available preset would select, for the compare menu. */
  presetRules?: Partial<Record<DrillDownPreset, string>>;
  /** The whole analysis failed (histogram, threshold, or every field batch). */
  errorDetail?: DrillDownErrorInfo | null;
  /** Fields whose own queries failed, by field name. */
  fieldErrors?: Record<string, DrillDownErrorInfo>;
  /** A compared side holds no rows, so per-side queries for it are skipped. */
  selectionEmpty?: boolean;
  baselineEmpty?: boolean;
  /** Every candidate in sample-based pre-rank order: the first page, then the loadMore backlog. */
  preRank?: string[];
  /** Ranked candidates not scored yet; loadMore scores the next ones. */
  remainingFields?: number;
  /** Logs: candidates not queried yet because their panels are off screen; they query on view. */
  lazyFields?: string[];
  /** Fields the grid lays out, in order: the checked ones, or the first pages of the ranking. */
  candidateFields?: string[];
  /** Fields scoreFields or rescoreField are querying right now. */
  rescoringFields?: string[];
  /** The sample a traces run computes every panel from, once loaded; logs leave it unset. */
  sample?: DrillDownSampleInfo | null;
  /** Bumps each time a run finishes scoring, including cache restores. */
  runId?: number;
  error: string | null;
}

export interface DrillDownSampleInfo {
  /** Rows sampled across the compared sides. */
  size: number;
  /** A side held more rows than its sample, so shares are estimates. */
  estimated: boolean;
  /** The rest-of-range baseline was narrowed to this window. */
  cappedBaseline: DrillDownRange | null;
}

export interface DrillDownAnalysis {
  state: Ref<DrillDownAnalysisState>;
  run: (input: DrillDownAnalysisInput) => void;
  cancel: () => void;
  /** Fetch the overlaid histogram for one numeric row (no-op when loaded). */
  loadBins: (field: string) => void;
  /** Score fields not yet in `rows` and append them without reordering the rest. */
  scoreFields?: (fields: string[]) => void;
  /** Panels on screen; queued bins of other panels are dropped before they are sent. */
  setVisibleFields?: (fields: string[]) => void;
  /** Scores the next `count` unscored candidates into the ranked list. */
  loadMore?: (count?: number) => void;
  /** Refetches only the histogram for a breakdown that arrived after the run started. */
  setHistogramBreakdown?: (breakdown: { field: string } | null) => void;
  /** Hands over the page's own histogram, or says it is still loading. */
  setPageHistogram?: (page: DrillDownPageHistogram | null, pending?: boolean) => void;
  /** Scores one field again with its current chart kind, keeping its place. */
  rescoreField?: (field: string) => void;
}

/** What a value or bucket action asks the page to do. */
export type DrillDownAction =
  | { type: "include"; field: string; raw: string | null }
  | { type: "exclude"; field: string; raw: string | null }
  | { type: "groupBy"; field: string }
  | { type: "showLogs"; field?: string; raw?: string | null }
  | { type: "lessThan"; field: string; value: number }
  | { type: "greaterThan"; field: string; value: number }
  | { type: "includeAll"; pairs: { field: string; raw: string | null }[] }
  /** Rows whose numeric field falls in [from, to). */
  | {
      type: "showLogsRange";
      field: string;
      from: number;
      to: number;
      /** The bin is open-ended on that side, so no bound applies there. */
      openStart?: boolean;
      openEnd?: boolean;
    };
