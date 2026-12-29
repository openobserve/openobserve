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

import http from "./http";

export type AdvisorStreamType = "logs" | "metrics" | "traces";

export type FindingKind =
  | "unused_stream"
  | "index_remove"
  | "field_count"
  | "unused_field"
  | "index_add"
  | "index_add_full_text"
  | "query_use_str_match"
  | "query_use_match_all"
  | "sensitive_field";

export const FINDING_KINDS: FindingKind[] = [
  "unused_stream",
  "unused_field",
  "index_remove",
  "index_add",
  "index_add_full_text",
  "query_use_str_match",
  "query_use_match_all",
  "field_count",
  "sensitive_field",
];

/** `GET /advisor/config`; `can_edit` and `can_run` come from the same checks as the write routes. */
export interface AdvisorConfig {
  org: string;
  enabled: boolean;
  frequency_minutes: number;
  window_days: number;
  history_from: number | null;
  history_to: number | null;
  created_at: number;
  updated_at: number;
  can_edit: boolean;
  can_run: boolean;
}

export interface UpdateAdvisorConfig {
  enabled?: boolean;
  frequency_minutes?: number;
  window_days?: number;
}

export interface Page<T> {
  total: number;
  page: number;
  page_size: number;
  items: T[];
}

export interface LastRun {
  finished_at: number;
  run_id: string;
  region: string;
  streams_total: number;
  streams_failed: number;
  duration_ms: number;
  error?: string | null;
  draw_sampled?: number | null;
  draw_failed?: number | null;
  draw_left?: number | null;
  pattern_days?: number | null;
}

export interface AdvisorSummary {
  last_run: LastRun | null;
  window_days: number;
  history_from: number | null;
  history_to: number | null;
  open_by_kind: Partial<Record<FindingKind, number>>;
  streams_sampled: Partial<Record<AdvisorStreamType, number>>;
}

export interface IgnoreView {
  id: string;
  reason: string | null;
  created_by: string;
  created_at: number;
}

export interface FindingView {
  stream_type: AdvisorStreamType;
  stream_name: string;
  kind: FindingKind;
  finding_key: string;
  field: string;
  est_bytes_per_day: number;
  est_rows_per_day: number;
  window_days: number;
  evidence: string;
  blind_spots: string;
  not_checked: string;
  unparsed_objects: number;
  measured_at: number;
  region?: string;
  pattern_name?: string;
  pattern_id?: string;
  pattern_regex?: string;
  ignore: IgnoreView | null;
}

/** Why a stream is not judged unused yet: its whole window cannot be read. */
export type UnusedGate = "history" | "age";

export interface StreamView {
  stream_type: AdvisorStreamType;
  stream_name: string;
  region?: string;
  measured_at: number;
  bytes: number;
  compressed_bytes: number;
  rows: number;
  bytes_per_day: number;
  rows_per_day: number;
  field_count: number;
  query_count: number;
  last_queried_at: number;
  history_days: number;
  object_refs: number;
  open_findings: number;
  open_by_kind: Partial<Record<FindingKind, number>>;
  unused: boolean;
  unused_gate?: UnusedGate | null;
}

export interface ObjectRef {
  object_kind: string;
  object_id: string;
  object_name: string;
  folder_id: string;
  fields: string;
  parsed: boolean;
  stream_only: boolean;
  /** For a metric: whether a result keeps every label but `all_labels_except`. */
  all_labels?: boolean;
  all_labels_except?: string;
}

export interface UsageView {
  window_days: number;
  days: { day: number; queries: number }[];
  unparsed_searches: number;
  objects: ObjectRef[];
  hidden_objects: number;
  not_checked: string[];
}

export interface StreamSample {
  measured_at: number;
  files_sampled: number;
  rows_sampled: number;
  bytes_read: number;
  sizes_available: boolean;
  files_skipped: number;
  manual: boolean;
  /** The full-text-search field mined for log patterns; absent when the sample had none. */
  text_field?: string;
  /** Sampled rows the patterns came from; fewer than `rows_sampled` when memory ran out. */
  mined_rows?: number;
  pattern_error?: string;
}

export interface SensitiveHits {
  field: string;
  pattern_name: string;
  pattern_id: string;
  pattern_regex: string;
  sampled: number;
  hits: number;
}

export interface FieldView {
  name: string;
  data_type: string;
  index_kinds: string[];
  filtered: number;
  grouped: number;
  selected: number;
  compressed_bytes: number | null;
  share: number | null;
  empty_ratio: number | null;
  avg_value_bytes: number | null;
  distinct_in_sample: number | null;
  unused: boolean;
  sensitive: boolean;
  patterns: SensitiveHits[];
  mergeable: boolean;
}

export interface FieldsView {
  sampled: boolean;
  sample: StreamSample | null;
  window_days: number;
  judged_at: number | null;
  fields: Page<FieldView>;
}

export interface FieldStats {
  field: string;
  field_type: string;
  null_ratio: number;
  distinct_in_sample: number;
}

export interface ValueFieldsView {
  sampled: boolean;
  sample: StreamSample | null;
  fields: FieldStats[];
}

/** A log pattern of the latest sample; the search, filter and rule exist for an exact one. */
export interface PatternView {
  field: string;
  template: string;
  pattern_key: string;
  pattern_rows: number;
  pattern_share: number;
  condition_regex: string;
  condition_words: string;
  exact: boolean;
  first_seen: number;
  last_seen: number;
  count: CountQuery;
  logs_filter: string;
  target: RuleTarget;
}

export interface PatternsView {
  sampled: boolean;
  sample: StreamSample | null;
  total: CountQuery | null;
  patterns: PatternView[];
}

/** Why a query's result changes when labels are merged away. */
export type LabelImpact = { reason: "names"; labels: string[] } | { reason: "keeps_all_labels" };

export interface SeriesEstimate {
  period_start: number;
  period_end: number;
  before: number;
  after: number;
  label_values: LabelValues[];
}

export interface LabelValues {
  label: string;
  values: number;
}

export type CoverageGap =
  | { kind: "no_recent_data"; minutes: number }
  | { kind: "estimate_stopped"; reason: string }
  | { kind: "history_days"; days: number; expected_days: number }
  | { kind: "unparsed_searches"; searches: number }
  | { kind: "searches_not_read"; searches: number }
  | { kind: "objects_unknown"; objects: number }
  | { kind: "objects_not_scanned" }
  | { kind: "run_errors"; error: string }
  | { kind: "objects_not_checked"; kinds: string[] }
  | { kind: "label_lookups_not_recorded" };

export interface LabelMergeView {
  labels: string[];
  metric_type: string;
  window_days: number;
  history_days: number;
  estimate: SeriesEstimate | null;
  searches: { total: number; naming: number; keeping_all_labels: number };
  objects: {
    object_kind: string;
    object_id: string;
    object_name: string;
    folder_id: string;
    impact: LabelImpact;
  }[];
  hidden_objects: number;
  unaffected_objects: number;
  gaps: CoverageGap[];
}

export interface IgnoreRecord {
  id: string;
  org: string;
  kind: FindingKind;
  stream_type: AdvisorStreamType;
  stream_name: string;
  field: string;
  reason: string | null;
  created_by: string;
  created_at: number;
}

export interface IgnoreBody {
  kind: FindingKind;
  stream_type: AdvisorStreamType;
  stream_name: string;
  field: string;
  reason?: string;
}

export type SortOrder = "asc" | "desc";
export type FindingSort = "kind" | "stream" | "volume";
export type StreamSort =
  "name" | "volume" | "rows" | "last_queried" | "queries" | "objects" | "open";
export type FieldSort =
  | "size"
  | "name"
  | "queries"
  | "type"
  | "empty"
  | "avg_value"
  | "distinct"
  | "filtered"
  | "grouped"
  | "selected";

export interface FindingParams {
  kind?: FindingKind;
  group?: "index_advice" | "stream_summary";
  stream_type?: AdvisorStreamType;
  stream_name?: string;
  state?: "open" | "ignored" | "all";
  sort?: FindingSort;
  order?: SortOrder;
  page?: number;
  page_size?: number;
}

export interface StreamParams {
  stream_type: AdvisorStreamType;
  q?: string;
  unused?: boolean;
  sort?: StreamSort;
  order?: SortOrder;
  page?: number;
  page_size?: number;
}

export interface FieldParams {
  q?: string;
  flag?: "all" | "unused" | "sensitive";
  sort?: FieldSort;
  order?: SortOrder;
  page?: number;
  page_size?: number;
}

export type RuleKind = "rows" | "field" | "stream" | "aggregation";
export type RulePath = "fleet" | "collector_manual" | "pipeline" | "pipeline_manual";

/** One term of a rule condition, in the pipeline condition format (v2). */
export interface ConditionTerm {
  filterType: "condition";
  column: string;
  operator: string;
  value: string | number | boolean | (string | number | boolean)[];
  logicalOperator: "AND" | "OR";
  case_insensitive?: boolean;
}

export interface ConditionGroup {
  filterType: "group";
  logicalOperator: "AND" | "OR";
  conditions: ConditionTerm[];
}

export interface RuleTarget {
  kind: RuleKind;
  stream_type: AdvisorStreamType;
  stream_name: string;
  condition?: ConditionGroup | null;
  field?: string | null;
  /** The labels an `aggregation` rule merges away. */
  labels?: string[];
  /** Seconds between two points of a merged series; the preview sets it. */
  window_secs?: number;
}

export interface RuleView {
  id: string;
  stream_type: AdvisorStreamType;
  stream_name: string;
  kind: RuleKind;
  condition: ConditionGroup | null;
  condition_text: string | null;
  field: string | null;
  labels: string[];
  path: RulePath;
  state: string;
  reported_by_user: boolean;
  registered_by: string | null;
  registered_at: number | null;
  pipeline_id: string | null;
  /** The stream was deleted, so the rule has nothing left to measure. */
  stream_deleted: boolean;
}

/** A search the UI runs on `_search_stream` as an Advisor search. */
export interface CountQuery {
  sql: string;
  /** SQL that is true for a row the rule drops; only a rows preview has it. */
  filter?: string;
  start_time: number;
  end_time: number;
}

export interface CollectorView {
  snippets: { sender: "otel_collector" | "prometheus"; yaml: string }[];
  not_translatable: string | null;
  keys: Record<string, string>;
  notes: string[];
}

export interface PipelinePlan {
  action: "create" | "extend";
  pipeline_id: string | null;
  pipeline_name: string;
  /** The function a field rule's line goes into, which the pipeline runs. */
  function_name: string | null;
}

export interface PipelineView {
  kept_condition: ConditionGroup | null;
  kept_text: string | null;
  vrl: string | null;
  not_offered: string | null;
  auto: PipelinePlan | null;
  auto_blocked: string | null;
}

export type FleetTargetClass = "exclusive" | "shared" | "unresolved";

export interface FleetTargetView {
  pipeline: string;
  class: FleetTargetClass;
  exporters: string[];
  others: string[];
  has_processor: boolean;
}

export interface FleetConfigView {
  config_id: string;
  description: string;
  latest_version: number;
  base: "draft" | "version";
  blocked: string | null;
  targets: FleetTargetView[];
}

export interface FleetTargetsView {
  available: boolean;
  reason: string | null;
  configs: FleetConfigView[];
}

export interface FleetChoice {
  config_id: string;
  pipeline: string;
  confirm_unresolved?: boolean;
}

export interface DraftToken {
  latest_version: number;
  draft_at: number | null;
}

export interface FleetDiffView {
  config_id: string;
  pipeline: string;
  base: "draft" | "version";
  token: DraftToken;
  diff: string | null;
  refused: string | null;
}

export type FleetStateName =
  | "draft_in_fleet"
  | "draft_discarded"
  | "incomplete"
  | "published_not_rolled_out"
  | "rolling_out"
  | "rolled_out";

export interface FleetEffectView {
  config_id: string;
  pipeline: string | null;
  state: FleetStateName;
  version: number | null;
  started_at: number | null;
}

export type DependencyReason = "names_field" | "reads_stream" | "unknown_fields" | "unparsed";

export interface DependencyView {
  window_days: number;
  objects: {
    object_kind: string;
    object_id: string;
    object_name: string;
    folder_id: string;
    reason: DependencyReason;
  }[];
  hidden_objects: number;
  collapsed_objects: number;
  queries: { text: string; queries: number }[];
  hidden_queries: number;
  unfiltered_queries: number;
  disjoint_queries: number;
  unparsed_queries: number;
  queries_truncated: boolean;
  query_texts_missing: boolean;
  field_queries: Partial<Record<"filter" | "group" | "select", number>>;
  stream_queries: number;
  not_checked: string[];
}

export interface StoredFigures {
  volume_measured_at: number | null;
  bytes_per_day: number;
  rows_per_day: number;
  sample_at: number | null;
  sizes_available: boolean | null;
  field_share: number | null;
  field_bytes_per_day: number | null;
  field_empty_ratio: number | null;
  field_avg_value_bytes: number | null;
}

export interface RulePreview {
  rule_id: string;
  target: RuleTarget;
  condition_text: string | null;
  existing: RuleView | null;
  count: CountQuery | null;
  stored: StoredFigures;
  dependencies: DependencyView;
  collector: CollectorView;
  pipeline: PipelineView;
}

export interface RuleEffect {
  rule: RuleView;
  fleet: FleetEffectView | null;
  /** Absent when the rule's stream was deleted. */
  measure: EffectMeasure | null;
}

export interface EffectMeasure {
  before: CountQuery;
  after: CountQuery;
  /** The same quantity per day, from a week before the change until now. */
  daily: CountQuery;
  stored: StoredFigures;
  /** Only for an aggregation rule. */
  drops: DropsView | null;
}

/** How to count the points the Collector of a merge rule dropped, or why there is no count. */
export type DropsView =
  | { state: "not_sent" }
  | { state: "not_readable"; streams: string[] }
  | { state: "query"; processors: CountQuery; points: CountQuery | null; processor: string };

export interface PreviewBody {
  target: RuleTarget;
  keys?: Record<string, string>;
}

export interface TrackBody {
  id: string;
  target: RuleTarget;
  path: RulePath;
}

/** What stopping a rule changed besides removing it from the list. */
export type StopResult =
  | { outcome: "record_only" | "pipeline_changed" }
  | { outcome: "draft_changed"; config_id: string }
  | { outcome: "version_published"; config_id: string; version: number };

export interface FleetTargetsParams {
  kind: RuleKind;
  stream_type: AdvisorStreamType;
  stream_name: string;
  id: string;
}

export interface FleetDiffBody {
  id: string;
  target: RuleTarget;
  keys?: Record<string, string>;
  fleet: FleetChoice;
}

export interface ApplyBody {
  id: string;
  target: RuleTarget;
  keys?: Record<string, string>;
  path: "fleet" | "pipeline";
  fleet?: FleetChoice;
  expected?: DraftToken;
}

const base = (org: string) => `/api/${encodeURIComponent(org)}/advisor`;
const streamPath = (org: string, type: AdvisorStreamType, stream: string) =>
  `${base(org)}/streams/${type}/${encodeURIComponent(stream)}`;

const telemetryAdvisor = {
  getConfig: (org: string) => http().get<AdvisorConfig>(`${base(org)}/config`),
  updateConfig: (org: string, body: UpdateAdvisorConfig) =>
    http().put<AdvisorConfig>(`${base(org)}/config`, body),
  requestRun: (org: string) =>
    http().post<{ status: "queued" | "already_due" | "running" }>(`${base(org)}/run`),
  summary: (org: string, signal?: AbortSignal) =>
    http().get<AdvisorSummary>(`${base(org)}/summary`, { signal }),
  findings: (org: string, params: FindingParams, signal?: AbortSignal) =>
    http().get<Page<FindingView>>(`${base(org)}/findings`, { params, signal }),
  streams: (org: string, params: StreamParams, signal?: AbortSignal) =>
    http().get<Page<StreamView>>(`${base(org)}/streams`, { params, signal }),
  usage: (org: string, type: AdvisorStreamType, stream: string, signal?: AbortSignal) =>
    http().get<UsageView>(`${streamPath(org, type, stream)}/usage`, { signal }),
  fields: (
    org: string,
    type: AdvisorStreamType,
    stream: string,
    params: FieldParams,
    signal?: AbortSignal,
  ) => http().get<FieldsView>(`${streamPath(org, type, stream)}/fields`, { params, signal }),
  valueFields: (org: string, type: AdvisorStreamType, stream: string, signal?: AbortSignal) =>
    http().get<ValueFieldsView>(`${streamPath(org, type, stream)}/value-fields`, { signal }),
  patterns: (org: string, stream: string, signal?: AbortSignal) =>
    http().get<PatternsView>(`${streamPath(org, "logs", stream)}/patterns`, { signal }),
  labelMerge: (org: string, stream: string, labels: string[], signal?: AbortSignal) =>
    http().get<LabelMergeView>(`${streamPath(org, "metrics", stream)}/label-merge`, {
      params: { labels: labels.join(",") },
      signal,
    }),
  analyse: (org: string, type: AdvisorStreamType, stream: string) =>
    http().post<{ status: string }>(`${streamPath(org, type, stream)}/analyse`),
  ignores: (org: string, signal?: AbortSignal) =>
    http().get<IgnoreRecord[]>(`${base(org)}/ignores`, { signal }),
  ignore: (org: string, body: IgnoreBody) =>
    http().post<IgnoreRecord>(`${base(org)}/ignores`, body),
  restore: (org: string, id: string) =>
    http().delete(`${base(org)}/ignores/${encodeURIComponent(id)}`),
  previewRule: (org: string, body: PreviewBody, signal?: AbortSignal) =>
    http().post<RulePreview>(`${base(org)}/rules/preview`, body, { signal }),
  rules: (org: string, signal?: AbortSignal) =>
    http().get<RuleView[]>(`${base(org)}/rules`, { signal }),
  trackRule: (org: string, body: TrackBody) => http().post<RuleView>(`${base(org)}/rules`, body),
  stopTracking: (org: string, id: string) =>
    http().delete<StopResult>(`${base(org)}/rules/${encodeURIComponent(id)}`),
  fleetTargets: (org: string, params: FleetTargetsParams, signal?: AbortSignal) =>
    http().get<FleetTargetsView>(`${base(org)}/rules/fleet-targets`, { params, signal }),
  fleetDiff: (org: string, body: FleetDiffBody, signal?: AbortSignal) =>
    http().post<FleetDiffView>(`${base(org)}/rules/fleet-diff`, body, { signal }),
  applyRule: (org: string, body: ApplyBody) =>
    http().post<RuleView>(`${base(org)}/rules/apply`, body),
  ruleEffect: (org: string, id: string, signal?: AbortSignal) =>
    http().get<RuleEffect>(`${base(org)}/rules/${encodeURIComponent(id)}/effect`, { signal }),
};

export const httpStatus = (error: unknown): number | undefined =>
  (error as { response?: { status?: number }; status?: number })?.response?.status ??
  (error as { status?: number })?.status;

export const serverMessage = (error: unknown): string | undefined => {
  const data = (error as { response?: { data?: { message?: string; error?: string } } })?.response
    ?.data;
  return data?.message ?? data?.error ?? (error as { message?: string })?.message;
};

export default telemetryAdvisor;
