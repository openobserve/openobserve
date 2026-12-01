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

import { isAxiosError } from "axios";
import http, { attemptTokenRefresh } from "./http";
import store from "@/stores";
import analytics from "./product_analytics";
import type {
  AcceptActionItem,
  ActionItem,
  ActionItemListParams,
  ActionItemPage,
  ApproveReview,
  CreateActionItem,
  LinkTracker,
  PatchActionItem,
  PutReview,
  Review,
  ReviewDelivery,
  ReviewFormat,
  ReviewListParams,
  ReviewPage,
  ReviewVariant,
} from "@/ts/interfaces/incidentReview";
import type {
  IncidentAutoResolveEvents,
  IncidentCauseSource,
  IncidentFixProvenance,
  IncidentOmittedSignal,
  IncidentResolveDraft,
  RecoveryPromptReason,
} from "@/ts/interfaces/incidentAutoResolve";
import type { ResolutionCause } from "@/ts/interfaces/oncall";
import type { AckAlertResponse, UnackAlertResponse } from "@/ts/interfaces/alert";
import type {
  AiAccuracy,
  FieldValueInput,
  IncidentFieldsResponse,
  IncidentFieldView,
  IncidentTypesResponse,
  RunGrade,
} from "@/ts/interfaces/incidentFieldsSurface";
import type { TranslateFn } from "@/types/i18n";
import serviceStreamsApi, {
  type CorrelationRequest,
  type CorrelationResponse,
  type StreamInfo,
} from "./service_streams";
import {
  extractSemanticDimensions,
  filterDimensionsForCorrelation,
} from "@/utils/telemetryCorrelation";
import { loadSemanticGroups } from "@/utils/semanticGroupsCache";
import {
  loadIdentityConfig,
  clearIdentityConfigCache,
  clearAllIdentityConfigCache,
} from "@/utils/identityConfig";
import { correlationDisplayProps, type ServiceDisplayFields } from "@/types/serviceRef";
import { actionItemSearchTerm } from "@/utils/incidents/actionItemSearch";

// Types matching backend API responses
export interface Incident extends IncidentFieldView {
  id: string;
  number?: number;
  org_id: string;
  status: "open" | "acknowledged" | "resolved";
  phase: "open" | "mitigated" | "resolved" | "merged_away";
  severity: "P1" | "P2" | "P3" | "P4";
  group_values?: Record<string, string>;
  /** Display names keyed like `group_values`; never sent back, `group_values` stays the key. */
  group_values_display?: Record<string, string>;
  key_type?: "Primary" | "Secondary" | "AlertId";
  topology_context?: IncidentTopology;
  first_alert_at: number;
  last_alert_at: number;
  resolved_at?: number;
  archived_at?: number;
  archived_by?: string;
  impact_start_at?: number;
  impact_end_at?: number;
  fix_applied_at?: number;
  fix_applied_by?: string;
  fix_attempt_id?: string;
  not_recovering_at?: number;
  recovery_due_at?: number;
  mitigated_at?: number;
  impact_headline?: string;
  declared_from?: "logs" | "panel" | "traces" | "metrics" | "page";
  impact_source?: "declared" | "slo" | "alert" | "traces_red";
  resolution_cause?: ResolutionCause;
  cause_source?: IncidentCauseSource | null;
  customer_impact?: CustomerImpact;
  cause_line?: string;
  cause_reviewed_by?: string;
  cause_reviewed_at?: number;
  security_case?: boolean;
  alert_count: number;
  title?: string;
  assigned_to?: string;
  owner_team_id?: string | null;
  comms_owner?: string | null;
  acknowledged_by?: string;
  acknowledged_at?: number;
  created_at: number;
  updated_at: number;
  /** Set while a downtime mutes the incident; cleared by the first firing after the window. */
  muted_by_downtime_id?: string | null;
  /** Summary of the latest RCA run, or null when the incident has none. */
  rca: RcaSummary | null;
  /** Why no automatic run started for this incident (e.g. "l0_off"), or null. */
  rca_off_reason?: string | null;
  /** List only: every alert that fired into the incident and how often, most-fired first. */
  alert_groups?: { alert_id: string; alert_name: string; count: number }[];
  /** A security case only backfills over past data fired into. */
  historical?: boolean;
  incident_type_id?: string | null;
  chat?: IncidentChat[];
}

export interface IncidentChat {
  provider: "slack";
  channel_id: string;
  channel_name: string;
  state: "active" | "archived" | "failed" | "detached" | "restricted";
  failure?: string;
  url: string | null;
}

export type StatusUpdateAudience = "team" | "leadership";

export interface StakeholderUpdateSummary {
  last_sent_at: number | null;
  last_audience: StatusUpdateAudience | null;
  interval_min: number;
  next_due_at: number | null;
}

export interface IncidentBrief extends IncidentFieldView {
  stakeholder_update?: StakeholderUpdateSummary;
  computed_at: number;
  onset?: { at: number; precision_secs: number };
  impact?: {
    availability: "measured" | "no_data" | "error";
    value?: number;
    baseline?: number;
    trend?: "rising" | "falling" | "steady";
    series?: [number, number][];
    traffic?: {
      source: IncidentImpactSource;
      series: [number, number][];
      baseline?: number;
      value?: number;
      ratio?: number;
      failed_per_min?: number;
      failed_total?: number;
    };
    dependency?: {
      service: string;
      edges: { server: string; failed: number; requests: number }[];
      failed_total: number;
      top_share?: number;
    };
    unit?: "percent" | "count";
    source?: IncidentImpactSource | null;
    scope?: { services: string[]; envs: string[]; regions: string[] };
  };
  evidence_against_impact?: { source: IncidentImpactSource; value: number; baseline: number }[];
  hidden?: { section: string; stream_type: string; stream: string }[];
  changes?: ChangeRow[];
  grouping?: { reason: IncidentAlert["correlation_reason"]; alert_count: number };
  change_coverage?: {
    detected_deploys: boolean;
    change_events: boolean;
    unreadable_streams?: string[];
    unavailable_sources?: string[];
    truncated: boolean;
  };
  declared_no_alert?: boolean;
  related_active?: string[];
  similar?: SimilarIncident[];
  owner?: { lead?: string; comms?: string };
  responders?: {
    responder?: string;
    responder_name?: string;
    team_id?: string;
    team_name?: string;
    ack_state: "triggered" | "triaged" | "acknowledged" | "resolved";
  }[];
}

export interface SimilarIncident {
  incident_id: string;
  number?: number;
  title: string;
  kind: "similar" | "recurrence";
  score: number;
  reasons: string[];
  status: Incident["status"];
  first_alert_at: number;
  resolved_at?: number;
  cause_class?: ResolutionCause;
  cause_text?: string;
  past_fix?: PastFix;
}

export interface PastFix {
  summary: string;
  kind: string;
  option_key?: string;
  command?: string;
  source_ref?: string;
  verified: boolean;
  at: number;
}

export interface IncidentMergeRecord {
  firing_keys: [alertId: string, firedAt: number][];
  inserted_rows: [incidentId: string, alertId: string, firedAt: number][];
  source_owner_team_id?: string | null;
  source_severity?: Incident["severity"] | null;
  source_oncall_response_ids?: string[];
  notified_teams?: string[];
  fix: "moved" | "cancelled" | "none";
  at: number;
  actor: string;
}

export interface IncidentLink {
  id: string;
  org_id: string;
  incident_id: string;
  related_incident_id: string;
  kind: "similar" | "recurrence" | "duplicate" | "merged_into" | "split_from" | "related";
  score: number | null;
  reasons: string[];
  merge_record: IncidentMergeRecord | null;
  source: "auto" | "human";
  state: "suggested" | "confirmed" | "dismissed" | "undone";
  created_by: string;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
}

export interface MergeIncidentRequest {
  into: string;
  confirm_cross_team: boolean;
}

export interface MergeIncidentResponse {
  into: string;
  moved_alerts: number;
  notified_teams?: string[];
}

export interface UnmergeIncidentResponse {
  restored_id: string;
}

export interface SplitIncidentRequest {
  alert_ids: string[];
  title?: string;
}

export interface SplitIncidentResponse {
  new_incident_id: string;
}

export interface IncidentInsightsParams {
  start_time: number;
  end_time: number;
  team?: string;
  service?: string;
}

export interface IncidentInsightTime {
  severity: Incident["severity"];
  metric: "detect" | "ack" | "mitigate" | "resolve";
  n: number;
  raw?: number[];
  median?: number;
  p90?: number;
  not_verified: number;
}

interface RecurrenceCounts {
  days_30: number;
  days_90: number;
  days_365: number;
}

export interface IncidentInsightsResponse {
  ai_accuracy?: AiAccuracy | null;
  by_severity_week: (Record<Incident["severity"], number> & {
    week: number;
    impacting: number;
    no_impact: number;
  })[];
  times: IncidentInsightTime[];
  recurrence: {
    top_fingerprints: (RecurrenceCounts & { fingerprint: string })[];
    top_reviewed_causes: (RecurrenceCounts & { cause_class: ResolutionCause })[];
    after_completion: { item_id: string; title: string; before: number; after: number }[];
  };
  action_items: { team_id: string | null; open: number; overdue: number; done: number }[];
  reviews_overdue: number;
  top_blind_spots: { axis: RcaBlindSpotAxis; fix: RcaBlindSpotFix; incidents: number }[];
  noisiest_alerts: { alert_id: string; name: string; incidents: number }[];
  computed_at: number;
  totals?: {
    incidents: number;
    reopened: Record<Incident["severity"], number>;
    reviews_required: number;
    reviews_on_time: number;
  };
}

export type IncidentImpactSource =
  | { kind: "slo"; id: string; name: string }
  | { kind: "alert" }
  | { kind: "traces_red"; service: string; stream: string };

export interface ChangeRow {
  at_us: number;
  precision_secs?: number;
  onset_relation: "before" | "about" | "after";
  kind: "deploy" | "rollback" | "redeploy" | "config" | "flag" | "infra" | "schema" | "other";
  service: string;
  env?: string;
  region?: string;
  ref?: string;
  from_ref?: string;
  from_image?: string;
  to_image?: string;
  verdict?: string;
  source?: "detected" | "ci" | "detected_ci";
  summary?: string;
  url?: string;
  rollback?: string;
  integration_name?: string;
  integration_id?: string;
  integration_created_by?: string;
}

export interface IncidentRecoverySample {
  ts: number;
  measured_at?: number;
  verdict: string;
  value: number | null;
  volume_pct: number | null;
  cv: number;
  generation: number;
  eligible: boolean;
  verification_blocked: boolean;
}

export interface IncidentRecoveryCheckPatch {
  recover_threshold?: number;
  alert_threshold?: number;
  expect_effect_secs?: number;
  volume_floor_pct?: number;
}

export interface IncidentRecoveryCheck extends IncidentRecoveryCheckPatch {
  check_id: string;
  state: string;
  state_reason?: string | null;
  scope?: Record<string, unknown> | null;
  timestamps: {
    created_at: number;
    updated_at: number;
    trigger_at: number;
    effect_from_at: number;
    deadline_at: number;
    verified_at: number | null;
    soak_until: number | null;
    last_checked_at: number | null;
    pass_started_at: number | null;
  };
  attempt_id?: string;
  generation?: number;
  source?: string;
  source_ref?: string | null;
  target?: RcaEvidenceTarget & { stream_type?: RcaSignalClass } & {
    sources?: { stream: string; stream_type: string }[];
  };
  measure?: { unit?: string };
  comparator?: "gt" | "lt";
  baseline?: number | null;
  baseline_volume?: number | null;
  last_value?: number | null;
  denied_streams?: string[];
  sample_interval_secs?: number;
  pass_window_secs?: number;
  passes?: number;
  soak_secs?: number;
  recent_samples?: IncidentRecoverySample[];
  /** traces_red and SLO checks: the window before the fix; null is a gap. */
  pre_fix_samples?: { ts: number; value: number | null }[];
}

export interface IncidentRecoverySignal {
  kind: "alert" | "slo" | "query" | "traces_red";
  ref: string;
  name?: string;
}

export interface IncidentDefaultRecoveryCondition {
  state: "ready" | "no_signal" | "cannot_measure" | "not_readable";
  expect_effect_secs: number;
  volume_floor_pct: number;
  scopes: number;
  signal?: IncidentRecoverySignal;
  comparator?: "gt" | "lt";
  unit?: string;
  alert_threshold?: number;
  recover_threshold?: number;
  baseline?: number;
}

export interface IncidentRecordRequest {
  summary: string;
  kind: string;
  option_key?: string;
  command?: string;
  source_ref?: string;
  observed_ref?: string;
  expected_attempt_id?: string;
  supersede_attempt_id?: string;
  expect_effect_secs?: number;
  watch?: Omit<IncidentRecoveryCheckPatch, "expect_effect_secs"> & {
    signal?: Pick<IncidentRecoverySignal, "kind" | "ref">;
  };
}

export interface IncidentWatchBudget {
  watch_cap?: number;
  watch_limit?: "org" | "attempt";
}

export interface IncidentRecorded extends IncidentWatchBudget {
  attempt_id: string;
  fix_applied_at: number;
  check_ids: string[];
  watch_refused?: string;
}

export interface IncidentCurrentAttempt {
  attempt_id: string | null;
  applied_by: string | null;
  at: number | null;
  summary: string | null;
  kind?: string;
  check_at: number | null;
  value?: number;
  unit?: string;
  value_at?: number;
}

export interface IncidentOwningTeam {
  service: string;
  team_id?: string;
  team_name?: string;
  on_incident: boolean;
}

export interface IncidentTeamPage {
  paged_at: number;
  response_id?: string;
  state: "pending" | "sent";
}

export interface IncidentRecoveryChecks {
  checks: IncidentRecoveryCheck[];
  due_at: number | null;
}

export interface IncidentEventData extends IncidentAutoResolveEvents {
  StakeholderUpdateSent: {
    audience: StatusUpdateAudience;
    actor: string;
    destination_id: string;
    transition_id: string;
  };
  Acknowledged: { source?: "ui" | "api" | "slack" | "oncall" | "incident" };
  Archived: { user_id: string };
  Restored: { user_id: string };
  ChatRoomCreated: { provider: IncidentChat["provider"]; channel: string };
  ChatRoomArchived: {
    provider: IncidentChat["provider"];
    channel: string;
    reason: "resolved" | "merged" | "restricted";
  };
  Merged: IncidentMoveEvent;
  Unmerged: IncidentMoveEvent;
  FixApplied: IncidentWatchBudget & {
    transition_id?: string;
    attempt_id: string;
    summary: string;
    kind: string;
    option_key?: string;
    command?: string;
    source_ref?: string;
    observed_ref?: string;
    watch_refused?: string;
    provenance?: IncidentFixProvenance;
    omitted_signals?: IncidentOmittedSignal[];
    actor: string;
  };
  RecoveryHeld: {
    transition_id: string;
    attempt_id?: string;
    generation?: number;
    prompt_reason?: RecoveryPromptReason;
  };
  RecoveryRelapsed: {
    transition_id: string;
    attempt_id?: string;
    check_id: string;
    generation?: number;
    phase: "soak" | "held_watch" | "after_resolve";
  };
  SplitFrom: {
    from_incident_id: string;
    from_title?: string;
    alert_id: string;
    alert_name: string;
    inferred_by: "person" | "ai" | "alert_history";
    reason: string;
    actor?: string;
  };
  CauseTheoryChanged: {
    run_id: string;
    was: string;
    theory: string;
    part_id: string;
    unconfirmed: boolean;
  };
}

interface IncidentMoveEvent {
  source: string;
  target: string;
  actor: string;
  transition_id: string;
}

export type IncidentEvent<Type extends string = string> = {
  timestamp: number;
  seq?: number;
  type: Type;
} & (Type extends keyof IncidentEventData
  ? { data: IncidentEventData[Type] & IncidentEventFields }
  : { data?: IncidentEventFields });

type IncidentEventFields = { user_id?: string | null; reason?: string | null } & Record<
  string,
  unknown
>;

interface IncidentEventsResponse {
  events: IncidentEvent[];
  seq?: number;
  delta?: boolean;
  partial_reconstruction?: boolean;
}

export interface IncidentContextMetadata {
  kind: "logs" | "panel" | "traces" | "metrics" | "page";
  role?: string;
  id?: string;
  title?: string;
  start_at?: number;
  end_at?: number;
  result_summary?: { rows: number; buckets?: [number, number][]; message?: string };
}

export interface ContextOrigin {
  route?: string;
  dashboard_id?: string;
  folder_id?: string;
  tab_id?: string;
  panel_id?: string;
  dashboard_hash?: string;
  variables?: Record<string, unknown>;
  selection_start_us?: number;
  selection_end_us?: number;
  trace_id?: string;
  span_id?: string;
}

export interface ContextSource {
  kind: IncidentContextMetadata["kind"];
  title: string;
  target: RcaEvidenceTarget & {
    stream_type?: string;
    function?: string;
    start_us: number;
    end_us: number;
  };
  origin: ContextOrigin & { route: string };
}

export interface AddContextRequest extends ContextSource {
  note?: string;
}

export interface DeclareRequest {
  title: string;
  severity: Incident["severity"];
  service?: string;
  env?: string;
  region?: string;
  note?: string;
  source?: ContextSource;
  impact_start_at?: number;
  page_team_id?: string;
  page_through_downtime?: boolean;
  type_id?: string;
  fields?: FieldValueInput[];
}

export interface DeclareCandidate {
  incident_id: string;
  number?: number;
  title?: string | null;
  reason: string;
  scope_match: "exact" | "possible";
}

export interface DeclarePreview {
  candidate?: DeclareCandidate;
  routing: {
    team?: string;
    responders: { user_email: string; would_a_page_land: boolean }[];
    no_route: boolean;
  };
  oncall_enabled: boolean;
  downtime?: { id: string; name: string; ends_at: number };
  onset?: { at: number; method: "selection" | "detected" | "window_start" };
}

export interface DeclareResponse {
  incident_id: string;
  created: boolean;
  context_id?: string;
  number?: number;
}

export interface DeclarePageableTeams {
  teams: { team_id: string; team_name: string; is_member: boolean }[];
}

export interface IncidentContext extends IncidentContextMetadata {
  note?: string | null;
  target?: RcaEvidenceTarget & { stream_type?: "logs" | "metrics" | "traces"; function?: string };
  origin?: ContextOrigin;
}

export type RcaRunVerdict = "correct" | "partly" | "wrong" | "cannot_tell";
export type RcaHypothesisVerdict = "accept" | "reject";
export type RcaEvidenceVerdict = "relevant" | "irrelevant" | "wrong_data";

export type RcaFeedbackRequest =
  | {
      target_kind: "run";
      target_id: "";
      verdict: RcaRunVerdict;
      cause_class?: ResolutionCause;
      actual_cause?: string;
      note?: string;
    }
  | { target_kind: "hypothesis"; target_id: string; verdict: RcaHypothesisVerdict }
  | { target_kind: "evidence"; target_id: string; verdict: RcaEvidenceVerdict };

export interface IncidentCauseRequest {
  cause_class: ResolutionCause;
  cause_text: string;
  from_suggestion?: boolean;
}

export interface RcaRunFeedback {
  target_kind: string;
  target_id?: string;
  verdict: string;
  cause_class?: ResolutionCause | null;
  note?: string | null;
  actual_cause?: string | null;
  author_email: string;
  updated_at: number;
}

export type RcaRunState = "running" | "waiting_input" | "completed" | "failed" | "cancelled";

export type RcaTrigger =
  | "auto_new_incident"
  | "auto_new_alert_type"
  | "auto_reopen"
  | "manual"
  | "reanalyze"
  | "oncall_page"
  | "resume"
  | "legacy"
  | "evidence_settled";

export type RcaRunMode = "fresh" | "build_on_previous" | "recheck";

/** `v1`: a pre-upgrade report served as markdown only; `v2`: an `rca_runs` row. */
export type RcaReportFormat = "v1" | "v2";

/** Outcome of a completed run. */
export type RcaOutcome =
  | "root_cause_identified"
  | "multiple_root_causes"
  | "contributing_factor"
  | "inconclusive"
  | "blocked";

/** Graded confidence band. */
export type RcaBand = "high" | "medium" | "low";

export type RcaRunSubjectType = "incident" | "alert";

/** The finished result shown while a newer run is live, failed or cancelled. */
export interface RcaPreviousResult {
  run_id: string;
  outcome: RcaOutcome | null;
  confidence: RcaBand | null;
  /** Microseconds since epoch. */
  ended_at: number;
}

/** The `rca_summary` fields stored on the incident row. */
export interface RcaSummaryFields {
  stage: string | null;
  stage_index: number | null;
  stage_count: number;
  steps: number;
  tool_calls: number;
  /** Ended run: the finished steps a Resume keeps, the drawer's count too. */
  reusable_steps?: number | null;
  steered_by: string[];
  unblocked_by: string | null;
  /** The error reason of a failed run, or the blocked detail. */
  detail: string | null;
  deadline_at: number | null;
  /** Display name of the user who cancelled the run. */
  cancelled_by?: string | null;
  previous: RcaPreviousResult | null;
}

/** Run summary of an incident's latest run. Times are microseconds since epoch. */
export interface RcaSummary {
  run_id: string;
  state: RcaRunState;
  /** Computed by the server: a running run with no update past the stale threshold. */
  stale: boolean;
  started_at: number;
  updated_at: number;
  outcome: RcaOutcome | null;
  confidence: RcaBand | null;
  summary: RcaSummaryFields;
  /** Detail endpoint only: the newest run, without its report. */
  current_run?: RcaRun | null;
  /** Detail endpoint only: the newest completed run, without its report. */
  report_run?: RcaRunItem | null;
  /** Detail endpoint only: runs newest first. */
  history?: RcaRunItem[];
  resume_run_id?: string | null;
  report_format: RcaReportFormat;
}

export interface RcaRunItem {
  run_id: string;
  run_number?: number;
  subject_type: RcaRunSubjectType;
  trigger: RcaTrigger;
  mode: RcaRunMode;
  started_by: string;
  state: RcaRunState;
  started_at: number;
  ended_at: number | null;
  outcome: RcaOutcome | null;
  confidence: RcaBand | null;
  cancelled_by: string | null;
  error_reason: string | null;
  report_format: RcaReportFormat;
  /** The run stored a record: a cancelled or failed run with a partial ledger can be opened. */
  has_record: boolean;
}

export interface RcaRunError {
  code: string;
  reason: string;
  details: string | null;
  trigger_type: string | null;
  turn_limit?: { scope: "user" | "org" | "node"; limit: number; active: number };
}

export interface RcaRunStats {
  steps?: number;
  tool_calls?: number;
  duration_ms?: number;
  tokens?: unknown;
  credits?: number;
  steered?: number;
}

export interface RcaRun {
  grade?: RunGrade | null;
  run_id: string;
  /** Absent for runs created before numbering. */
  run_number?: number;
  subject_type: RcaRunSubjectType;
  subject_id: string;
  incident_id: string | null;
  trigger: RcaTrigger;
  mode: RcaRunMode;
  started_by: string;
  guidance: string | null;
  state: RcaRunState;
  started_at: number;
  updated_at: number;
  ended_at: number | null;
  cancelled_by: string | null;
  outcome: RcaOutcome | null;
  confidence: RcaBand | null;
  /** Absent while the run has no report. */
  report?: string;
  result?: unknown;
  error: RcaRunError | null;
  session_id: string | null;
  stats: RcaRunStats | null;
  /** Current stage of the seven-stage protocol. */
  stage?: string | null;
  /** 1-based index of `stage`. */
  stage_index?: number | null;
  /** What the run was given as leads: past causes, skills, AI toolsets. */
  context_used?: RcaContextUsed | null;
  /** Continuation turns the run used. */
  continuations?: number;
  report_format: RcaReportFormat;
}

/** `rca_runs.context_used`: the leads the run started with, not evidence. */
export interface RcaContextUsed {
  history_reads_allowed?: boolean;
  past_causes?: { id: string; summary: string }[];
  skills?: string[];
  toolsets?: string[];
  /** A resumed run (J8): the source run, the steps it reused and the step it redid first. */
  resumed_from?: {
    run_id: string;
    steps: number;
    from_step: { index: number; stage: string; title: string };
  };
}

/** Whether a run's transcript can be read. */
export type RcaTranscriptState = "available" | "expired" | "none";

export type RcaToolCallStatus = "ok" | "error" | "running";

/** One tool call of a thread step. Times are microseconds since epoch. */
export interface RcaToolCall {
  call_id: string;
  tool: string;
  key_arg: string | null;
  status: RcaToolCallStatus;
  started_at: number | null;
  interrupted?: boolean;
  duration_ms: number | null;
  result_summary: string | null;
  error: string | null;
  /** Present only with the org setting `ai_rca_thread_tool_output`. */
  input?: unknown;
  /** Present only with the org setting `ai_rca_thread_tool_output`. */
  output?: string | null;
  /** AutoResolve runs: the guard held this change while planning, so it did not run. */
  held?: boolean;
  /** AutoResolve runs: the connection's name for a connection tool; null for any other tool. */
  connection?: string | null;
}

/** One step the agent recorded with `record_step`. */
export interface RcaStep {
  index: number;
  stage: string | null;
  title: string;
  started_at: number | null;
  /** Null while the step runs. */
  ended_at: number | null;
  note: string | null;
  note_truncated: boolean;
  /** Evidence ids cited in the note, e.g. "e3". */
  citations: string[];
  from_steering?: boolean;
  tool_calls: RcaToolCall[];
}

export interface RcaThreadStats {
  steps: number;
  tool_calls: number;
  duration_ms: number;
  tokens?: { input: number; output: number; reasoning: number; cache_read: number };
}

/** A responder message the thread decoded from the transcript; text without the header lines. */
export interface RcaThreadUserMessage {
  /** Microseconds since epoch. */
  at: number | null;
  text: string;
  steer_id?: string | null;
  author?: string | null;
  kind?: RcaSteerKind | null;
  question_id?: string | null;
  read_at?: number | null;
}

/** An `ask_responders` call of the run: a "Needs input" entry. */
export interface RcaThreadQuestion {
  /** The tool call's `callID`. */
  question_id: string;
  question: string;
  need: string;
  hypothesis_id?: string | null;
  /** Microseconds since epoch; null when the transcript has no time for it. */
  at: number | null;
  /** Email of the first answer's author. */
  answered_by?: string | null;
  answered_at?: number | null;
}

/** `GET …/rca/runs/{run_id}/thread`. */
export interface RcaThread {
  run_id: string;
  state_version: string;
  not_modified: false;
  active: boolean;
  transcript: RcaTranscriptState;
  started: { at: number | null; prompt: string } | null;
  steps: RcaStep[];
  user_messages: RcaThreadUserMessage[];
  questions: RcaThreadQuestion[];
  report_submitted: boolean;
  stats: RcaThreadStats;
  /** The end of the transcript was lost; the thread is the part that was saved. */
  truncated: boolean;
  /** With `truncated`: the last saved seq (-1: none). */
  saved_through_seq?: number;
  /** Ended run: the finished steps a Resume keeps; absent when live or nothing to keep. */
  reusable_steps?: number;
}

export type RcaSteerKind = "message" | "answer" | "hypothesis_action" | "guidance";

/** Status of a steering row. */
export type RcaSteerStatus =
  "queued" | "delivered" | "read" | "applied" | "declined" | "not_read" | "rejected";

export type RcaSteerAction = "disprove" | "reopen" | "test_first";

export type RcaSteerStatusReason =
  | "finalizing"
  | "no_active_turn"
  | "agent_unreachable"
  | "run_completed"
  | "run_cancelled"
  | "run_failed";

/** One `rca_steering` row with the transcript state merged in. Times are µs. */
export interface RcaSteerRecord {
  org_id: string;
  steer_id: string;
  run_id: string;
  incident_id: string;
  author_email: string;
  kind: RcaSteerKind;
  action?: RcaSteerAction | null;
  hypothesis_id?: string | null;
  question_id?: string | null;
  text: string;
  status: RcaSteerStatus;
  status_reason?: RcaSteerStatusReason | null;
  created_at: number;
  delivered_at?: number | null;
  read_at?: number | null;
  acted_at?: number | null;
  agent_note?: string | null;
  opencode_message_id?: string | null;
}

/** The question a paused run waits on. */
export interface RcaOpenQuestion {
  question_id: string;
  question: string;
  need: string;
  hypothesis_id?: string | null;
  /** Answer deadline, microseconds since epoch. */
  deadline_at: number | null;
}

/** `GET …/rca/runs/{run_id}/steering`. */
export interface RcaSteering {
  items: RcaSteerRecord[];
  open_question: RcaOpenQuestion | null;
  /** The run takes messages and the user may send them. */
  can_steer: boolean;
}

/** Body of `POST …/rca/runs/{run_id}/steer`. */
export interface RcaSteerRequest {
  text: string;
  kind: "message" | "hypothesis_action";
  action?: RcaSteerAction;
  hypothesis_id?: string;
}

export interface RcaSteerResponse {
  steer: RcaSteerRecord;
  run_state: RcaRunState;
}

/** Why the outcome was derived. */
export type RcaOutcomeReason =
  | "answer_deadline"
  | "root_cause_graded"
  | "root_causes_graded"
  | "leading_blocked"
  | "contributing_graded"
  | "cause_below_medium"
  | "no_hypothesis"
  | "no_confirmed_cause";

export type RcaHypothesisStatus =
  | "testing"
  | "untested"
  | "likely"
  | "root_cause"
  | "contributing"
  | "symptom"
  | "ruled_out"
  | "inconclusive"
  | "blocked";

/** Signal class of a tool call. */
export type RcaSignalClass =
  "logs" | "metrics" | "traces" | "change" | "infra" | "context" | "unclassified";

export type RcaPolarity = "supports" | "contradicts" | "rules_out";
export type RcaStrength = "decisive" | "supporting";

/** Timeline status after the evidence check. */
export type RcaTimelineStatus = "confirmed" | "refuted" | "likely" | "unverified";

export type RcaBlindSpotAxis = "change" | "logs" | "metrics" | "traces" | "infra" | "other";
export type RcaBlindSpotFix =
  "connect_toolset" | "ingest_data" | "open_pipeline" | "sampling_rules" | "resume_run" | "none";

export type RcaChangeKind = "deploy" | "commit" | "config_change" | "feature_flag" | "infra";

/** Code-derived state of the suspect change. */
export type RcaSuspectShownState = "confirmed" | "not_read";

export interface RcaLeadingEntry {
  id: string;
  statement: string;
  since_us?: number;
}

/** Live card label. */
export interface RcaVerdictSoFar {
  label: "preliminary" | "revised";
  was?: string;
  changed_at_us?: number;
}

export interface RcaSummarySuspectChange {
  kind: RcaChangeKind;
  reference: string;
  author?: string;
  /** Microseconds since epoch. */
  occurred_at: number;
  shown_state: RcaSuspectShownState;
  /** Author of the steering lead behind the subject hypothesis ("(from <author>)"). */
  lead_author?: string;
}

export interface RcaImpact {
  summary: string;
  peak?: string;
  /** Microseconds since epoch. */
  window?: { start: number; end: number };
}

/** Why the band is what it is, built by the server from the grade. */
export interface RcaConfidenceBreakdown {
  /** The level the agent claimed for itself. */
  claimed: RcaBand;
  /** The level the evidence rules allow, before any cap. */
  evidence: RcaBand;
  /** Why the evidence allows that level, e.g. "1 decisive source (logs)". */
  evidence_reason: string;
  /** What the next level up needs, e.g. "High needs a ruled-out alternative". */
  next_level?: string;
  /** The caps that lowered the evidence level to medium. */
  caps: string[];
}

/** The verdict card of a summary; the server omits each field it has no value for. */
export interface RcaSummaryCard {
  outcome?: RcaOutcome;
  outcome_reason?: RcaOutcomeReason;
  cause_class?: ResolutionCause;
  headline?: string;
  leading?: RcaLeadingEntry;
  verdict_so_far?: RcaVerdictSoFar;
  band?: RcaBand;
  confidence?: RcaConfidenceBreakdown;
  suspect_change?: RcaSummarySuspectChange;
  impact?: RcaImpact;
  needs?: string;
  next_check?: string;
  next_check_evidence?: number[];
  proposed_actions?: (RcaProposedAction & { evidence: number[] })[];
  /** `multiple_root_causes` only: each root cause, in first-seen order. */
  causes?: RcaSummaryCause[];
}

/** One root cause of a run with several. */
export interface RcaSummaryCause {
  id: string;
  statement: string;
  /** Microseconds since epoch; the agent's claim. */
  onset_us?: number;
  /** This cause's own band. */
  band: RcaBand;
}

/** `verdict.proposed_actions[].kind`; an unknown kind reads as `other`. */
export type RcaActionKind = "rollback" | "scale" | "restart" | "runbook" | "other";

/** A next step the agent proposed: inert text, never executed (README non-goal). */
export interface RcaProposedAction {
  title: string;
  kind: RcaActionKind;
  detail: string;
}

/** What the card shows from a completed run's stored verdict (`rca_runs.result.verdict`). */
export interface RcaVerdictDetails {
  impactedServices: string[];
  proposedActions: RcaProposedAction[];
}

export interface RcaSummaryTimelineEntry {
  /** Microseconds since epoch. */
  at: number;
  text: string;
  status: RcaTimelineStatus;
  evidence_numbers: number[];
}

export interface RcaSummaryStatusChange {
  /** Microseconds since epoch. */
  at: number;
  status: RcaHypothesisStatus;
  run_ended?: boolean;
  /** Author of the steering message that caused the change, if any. */
  steered_by?: string;
}

export interface RcaSummaryHypothesis {
  id: string;
  statement: string;
  status: RcaHypothesisStatus;
  reason: string;
  evidence_numbers: number[];
  unverified_ids: string[];
  lead_ids: string[];
  first_seen_seq: number;
  /** Microseconds since epoch; the agent's claim. */
  onset_us?: number;
  history: RcaSummaryStatusChange[];
  prediction?: string;
  refutation?: string;
  checks?: RcaDisproofCheck[];
}

export interface RcaDisproofCheck {
  check: "temporal_precedence" | "path" | "amplifier" | "silence";
  result: "pass" | "fail" | "n_a" | "unchecked";
  evidence_ids: string[];
}

/** Where an evidence entry's query ran; the UI builds the link. */
export interface RcaEvidenceTarget {
  signal: RcaSignalClass;
  streams: string[];
  sql?: string;
  promql?: string;
  filter?: string;
  /** Shell or CLI command of change and infra evidence; never linked. */
  command?: string;
  /** Microseconds since epoch. */
  start_us?: number;
  end_us?: number;
}

export interface RcaClaimScope {
  service?: string;
  stream?: string;
  region?: string;
  env?: string;
  start_us: number;
  end_us: number;
}

export interface RcaCitation {
  hypothesis_id: string;
  evidence_id: string;
  polarity: RcaPolarity;
  strength: RcaStrength;
  observation: string;
  title?: string;
  claim_scope?: RcaClaimScope;
  explained_by?: { evidence_number: number };
}

/** Bounded series and counts stored when the evidence query ran. */
export interface RcaEvidenceCapture {
  captured_at_us: number;
  match_count?: number;
  series?: { label?: string; points: { ts: number; value: number }[] }[];
  series_truncated?: boolean;
}

/** Denied streams are anonymous 1-based slots; names never reach the client. */
export type RcaReplayAccess =
  | { status: "allowed" }
  | { status: "unavailable" }
  | { status: "denied"; denied_streams?: { slot: number; reason: "read_denied" }[] };

export interface RcaEvidenceEntry {
  number: number;
  ids: string[];
  call_id: string;
  kind: string;
  target: RcaSignalClass;
  link: RcaEvidenceTarget;
  result_summary: string;
  duration_ms: number;
  decisive: boolean;
  coverage?: {
    is_partial?: boolean;
    has_more?: boolean;
    insufficient?: boolean;
    next_after?: unknown;
    page_offset?: number;
    requested_window?: { start_us?: number; end_us?: number };
    effective_window?: { start: number; end: number };
    observed_from_us?: number;
  };
  citations: RcaCitation[];
  capture?: RcaEvidenceCapture;
  replay_access?: RcaReplayAccess;
}

export interface RcaUnverifiedCitation {
  hypothesis_id: string;
  evidence_id: string;
  tool: string;
  /** The cited call's ref; runs before refs cite by `query`. */
  ref?: string;
  query: string;
  reason: "not_run" | "failed" | "ambiguous";
  title?: string;
  description?: string;
}

export interface RcaBlindSpot {
  id: string;
  axis: RcaBlindSpotAxis;
  title: string;
  why: string;
  fix: RcaBlindSpotFix;
}

/** `GET …/rca/runs/{run_id}/summary`. */
export interface RcaRunSummary {
  run_id: string;
  state: RcaRunState;
  state_version: string;
  not_modified: false;
  /** A finished run with no stored record. */
  legacy: boolean;
  card: RcaSummaryCard;
  timeline: RcaSummaryTimelineEntry[];
  hypotheses: RcaSummaryHypothesis[];
  evidence: RcaEvidenceEntry[];
  unverified: RcaUnverifiedCitation[];
  blind_spots: RcaBlindSpot[];
  unavailable_capabilities?: string[];
}

/** The `data` of an `error` event of the live stream. */
export interface RcaLiveError {
  /** `transcript` covers the thread and the summary. */
  part: "transcript" | "steering" | "rca";
  /** The status the part's GET route answers with for the same fault. */
  status: number;
  error_code: string | null;
  message: string;
}

/** One event of `GET …/rca/live_stream`; each part is a full snapshot. */
export type RcaLiveEvent =
  | { event: "rca"; data: RcaSummary | null }
  | { event: "thread"; data: RcaThread }
  | { event: "summary"; data: RcaRunSummary }
  | { event: "steering"; data: RcaSteering }
  | { event: "error"; data: RcaLiveError }
  | { event: "end"; data: { state: RcaRunState | null } };

/** The live stream did not open: `status` is the server's answer. */
export class RcaLiveStreamRefused extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`The live stream was refused with status ${status}`);
    this.name = "RcaLiveStreamRefused";
    this.status = status;
  }
}

export interface RcaSkippedPage {
  at_us: number;
  reason: "in_flight" | "cooling_down";
  covering_run_id: string;
  covering_run_number?: number;
  retry_after_us?: number;
  cooldown_us?: number;
}

export interface ListRcaRunsResponse {
  runs: RcaRunItem[];
  has_more: boolean;
  skipped_pages?: RcaSkippedPage[];
}

/** POST …/rca: 202 `{message, run_id}`. */
export interface TriggerRcaResponse {
  message: string;
  run_id: string;
}

/** DELETE …/rca. */
export interface CancelRcaResponse {
  run_id: string;
  cancelled: boolean;
}

/** `POST …/rca/runs/{run_id}/resume`: 202 (J7). */
export interface ResumeRcaResponse {
  message: string;
  run_id: string;
  resumed_from: string;
  reused_steps: number;
  from_step: { index: number; stage: string; title: string };
}

export interface IncidentTopology {
  nodes: AlertNode[];
  edges: AlertEdge[];
}

export interface AlertNode {
  alert_id: string;
  alert_name: string;
  service_name: string;
  display_name?: string;
  alert_count: number;
  first_fired_at: number;
  last_fired_at: number;
}

export interface AlertEdge {
  from_node_index: number;
  to_node_index: number;
  edge_type: "temporal" | "service_dependency";
}

export interface IncidentAlert {
  incident_id: string;
  alert_id: string;
  alert_name: string;
  alert_kind?: "internal" | "external" | "autoobserve";
  alert_fired_at: number;
  severity?: Incident["severity"];
  correlation_reason:
    "service_discovery" | "primary_match" | "secondary_match" | "alert_id" | "entity";
  created_at: number;
  source_url?: string | null;
  labels?: Record<string, string> | null;
  detected_source?: string | null;
}

/** One deduplicated alert definition on an incident; firings live in `IncidentWithAlerts.triggers`. */
export interface IncidentAlertDefinition {
  id?: string | null;
  name: string;
  stream_name?: string;
  enabled?: boolean;
  runbook_url?: string | null;
  [key: string]: unknown;
}

export interface CompositeAlertSummary {
  id: string;
  name: string;
  alert_type: "composite";
  enabled: boolean;
  folder_id: string;
}

export interface IncidentWithAlerts extends Incident {
  /** Unique alert definitions behind the incident. */
  alerts: IncidentAlertDefinition[];
  /** Each firing correlated into the incident. */
  triggers: IncidentAlert[];
  composite_alerts?: CompositeAlertSummary[];
  no_impact_resolutions?: { alert_id: string; count: number }[];
}

export interface ExternalAlertPayload {
  id: string;
  detected_source: string;
  source_url: string | null;
  first_seen_at: number;
  last_seen_at: number;
  last_payload: unknown;
}

export interface UpdateSeverityResponse extends Incident {
  analysis_in_flight: boolean;
}

export interface IncidentListViewCounts {
  needs_response: number;
  assigned_to_me: number;
  my_team: number;
  all: number;
  archived?: number;
}

export type ArchiveRefusalCode =
  "not_found" | "not_resolved" | "already_archived" | "forbidden" | "error";

export interface BulkArchiveResult {
  id: string;
  status: "archived" | "error";
  code?: ArchiveRefusalCode;
  archived_at?: number;
}

export interface ListIncidentsResponse {
  view_counts?: IncidentListViewCounts;
  incidents: Incident[];
  merge_links?: IncidentLink[];
  merged_sources?: Incident[];
  total: number;
  /** Counted over every filter except `severity`. */
  counts_by_severity?: Record<"P1" | "P2" | "P3" | "P4", number>;
  /** Absent on the last page. */
  next_cursor?: string | null;
}

/** One page of the incident list; every filter runs on the server. */
export interface IncidentListParams {
  /** Comma list; `active` is open and acknowledged. */
  status?: string;
  severity?: string[];
  phase?: string;
  archived?: "only" | "include";
  aiOutcome?: string;
  viewCounts?: boolean;
  assignedTo?: string;
  ownerTeam?: string;
  service?: string;
  type?: string[];
  fields?: Record<string, string[]>;
  q?: string;
  /** Bounds on `first_alert_at`, in microseconds. */
  startTime?: number;
  endTime?: number;
  /** `column:desc|asc`. */
  sort?: string;
  cursor?: string;
  limit: number;
}

/** The sort a list cursor was read under, or undefined when it is not a server cursor. */
export const cursorSort = (cursor: string): string | undefined => {
  try {
    const json = atob(cursor.replace(/-/g, "+").replace(/_/g, "/").replace(/\./g, "="));
    const sort = JSON.parse(json)?.s;
    return typeof sort === "string" ? sort : undefined;
  } catch {
    return undefined;
  }
};

export interface ProblemAckRequest {
  assign_self?: boolean;
  take_over?: boolean;
  expected_holder?: string | null;
  expected_lead?: string | null;
}

export interface IncidentAckState {
  acked: string | null;
  assigned_to: string | null;
}

export type { ResolutionCause };

export type CustomerImpact = "confirmed" | "none" | "unknown";

export interface ResolveIncidentUpdate {
  status: "resolved";
  fields?: FieldValueInput[];
  impact_start_at?: number | null;
  impact_end_at?: number | null;
  resolution_cause?: ResolutionCause;
  from_suggestion?: boolean;
  resolution_note?: string;
  customer_impact?: CustomerImpact;
}

export type IncidentUpdate =
  | { title: string }
  | { severity: string }
  | { assigned_to: string }
  | { owner_team_id: string | null }
  | { comms_owner: string }
  | { type_id: string | null }
  | { fields: FieldValueInput[] }
  | { status: "open" }
  | ResolveIncidentUpdate;

export interface IncidentStats {
  total_incidents: number;
  open_incidents: number;
  acknowledged_incidents: number;
  resolved_incidents: number;
  by_severity: Record<string, number>;
  by_service: Record<string, number>;
  mttr_minutes?: number;
  alerts_per_incident_avg: number;
}

// Telemetry correlation types
export interface IncidentCorrelatedStreams {
  serviceName: string;
  displayServiceName?: string;
  serviceDisplay?: Omit<ServiceDisplayFields, "display_name">;
  matchedDimensions: Record<string, string>;
  additionalDimensions: Record<string, string>;
  logStreams: StreamInfo[];
  metricStreams: StreamInfo[];
  traceStreams: StreamInfo[];
  correlationData: CorrelationResponse | null;
  /** Set when the incident and its firings carry nothing correlation can locate it by. */
  emptyReason?: "no_service_dimensions";
}

/** What the drawer knows about an incident's firings when it asks for related telemetry. */
export interface IncidentCorrelationFirings {
  triggers: IncidentAlert[];
  /** Microseconds, the drawer's padded incident window. */
  window: { startTime: number; endTime: number };
}

/** Every firing's labels as one record; the first firing with a non-blank value gives it. */
const firingLabels = (triggers: IncidentAlert[]): Record<string, string> => {
  const labels: Record<string, string> = {};
  for (const trigger of triggers) {
    for (const [key, value] of Object.entries(trigger.labels ?? {})) {
      if (!(key in labels) && value.trim()) labels[key] = value;
    }
  }
  return labels;
};

const LIVE_EVENTS: Record<RcaLiveEvent["event"], true> = {
  rca: true,
  thread: true,
  summary: true,
  steering: true,
  error: true,
  end: true,
};

/** One `event:`/`data:` frame of the live stream; null for a heartbeat or an unknown event. */
const parseLiveFrame = (frame: string): RcaLiveEvent | null => {
  let name = "";
  const data: string[] = [];
  for (const line of frame.split("\n")) {
    if (line.startsWith("event:")) name = line.slice(6).trim();
    else if (line.startsWith("data:")) data.push(line.slice(5).trim());
  }
  if (!Object.hasOwn(LIVE_EVENTS, name) || data.length === 0) return null;
  try {
    return { event: name, data: JSON.parse(data.join("\n")) } as RcaLiveEvent;
  } catch {
    return null;
  }
};

/** The incident after a one-ack write; a failed read does not undo the write it follows. */
async function readBack(
  org_identifier: string,
  incident_id: string,
): Promise<{ data?: IncidentWithAlerts }> {
  try {
    return await incidents.get(org_identifier, incident_id);
  } catch (error) {
    // The write stands; the query invalidation that follows refetches the incident.
    console.error(`[incidents] could not read ${incident_id} back after the write:`, error);
    return {};
  }
}

export function incidentRequestError(error: unknown) {
  const data = isAxiosError<{ message?: string }>(error) ? error.response?.data : undefined;
  return typeof data?.message === "string" ? data.message : undefined;
}

const incidentPath = (org: string, id: string) =>
  `/api/v2/${org}/alerts/incidents/${encodeURIComponent(id)}`;

const reviewPath = (org: string, id: string) => `${incidentPath(org, id)}/review`;
const actionItemPath = (org: string, id: string) =>
  `/api/v2/${org}/alerts/incidents/action_items/${encodeURIComponent(id)}`;

const exportReviewUrl = (org: string, id: string, variant: ReviewVariant, format: ReviewFormat) =>
  `${reviewPath(org, id)}/export?${new URLSearchParams({ variant, format })}`;

const incidents = {
  getReview: (org: string, id: string, signal?: AbortSignal) =>
    http().get<Review>(reviewPath(org, id), { signal, skipAccessToast: true }),
  putReview: (org: string, id: string, body: PutReview) =>
    http().put<Review>(reviewPath(org, id), body),
  redraftReview: (org: string, id: string, sections?: string[]) =>
    http().post<Review>(`${reviewPath(org, id)}/draft`, { sections }),
  submitReview: (org: string, id: string, recipients: string[]) =>
    http().post<Review>(`${reviewPath(org, id)}/submit`, { recipients }),
  approveReview: (org: string, id: string, body: ApproveReview) =>
    http().post<Review>(`${reviewPath(org, id)}/approve`, body),
  skipReview: (org: string, id: string, reason: string) =>
    http().post<Review>(`${reviewPath(org, id)}/skip`, { reason }),
  retryDelivery: (org: string, id: string, key: string) =>
    http().post<ReviewDelivery>(
      `${reviewPath(org, id)}/deliveries/${encodeURIComponent(key)}/retry`,
    ),
  exportReviewUrl,
  exportReview: (org: string, id: string, variant: ReviewVariant, format: ReviewFormat) =>
    http().get<Blob>(exportReviewUrl(org, id, variant, format), { responseType: "blob" }),
  listReviews: (org: string, params: ReviewListParams, signal?: AbortSignal) =>
    http().get<ReviewPage>(`/api/v2/${org}/alerts/incidents/reviews`, {
      params,
      signal,
      skipAccessToast: true,
    }),
  listActionItems: (org: string, params: ActionItemListParams, signal?: AbortSignal) => {
    const query = { ...params, q: actionItemSearchTerm(params.q) };
    return http().get<ActionItemPage>(`/api/v2/${org}/alerts/incidents/action_items`, {
      params: Object.fromEntries(
        Object.entries(query).filter(([, value]) => value !== undefined && value !== ""),
      ),
      signal,
      skipAccessToast: true,
    });
  },
  draftStatusUpdate: (
    org: string,
    id: string,
    body: { audience: StatusUpdateAudience },
    signal?: AbortSignal,
  ) =>
    http().post<{ text: string }>(`${incidentPath(org, id)}/status_update/draft`, body, { signal }),
  sendStatusUpdate: (
    org: string,
    id: string,
    body: { audience: StatusUpdateAudience; text: string },
  ) =>
    http().post<{ sent_at: number; destination_id: string }>(
      `${incidentPath(org, id)}/status_update/send`,
      body,
    ),
  listIncidentActionItems: (org: string, id: string, signal?: AbortSignal) =>
    http().get<ActionItem[]>(`${incidentPath(org, id)}/action_items`, { signal }),
  createActionItem: (org: string, id: string, body: CreateActionItem) =>
    http().post<ActionItem>(`${incidentPath(org, id)}/action_items`, body),
  acceptActionItem: (org: string, itemId: string, body: AcceptActionItem) =>
    http().post<ActionItem>(`${actionItemPath(org, itemId)}/accept`, body),
  patchActionItem: (org: string, itemId: string, body: PatchActionItem) =>
    http().patch<ActionItem>(actionItemPath(org, itemId), body),
  deleteActionItem: (org: string, itemId: string, expectedUpdatedAt?: number) =>
    http().delete<{ deleted: boolean }>(actionItemPath(org, itemId), {
      params: { expected_updated_at: expectedUpdatedAt },
    }),
  linkTracker: (org: string, itemId: string, body: LinkTracker) =>
    http().post<ActionItem>(`${actionItemPath(org, itemId)}/tracker`, body),
  /**
   * List incidents with optional filtering and pagination
   */
  list: (
    org_identifier: string,
    status?: string,
    limit: number = 50,
    offset: number = 0,
    keyword?: string,
    siem?: boolean,
  ) => {
    let url = `/api/v2/${org_identifier}/alerts/incidents?limit=${limit}&offset=${offset}`;
    if (status) {
      url += `&status=${status}`;
    }
    if (keyword) {
      url += `&keyword=${encodeURIComponent(keyword)}`;
    }
    if (siem) {
      url += "&siem=true";
    }
    return http().get<ListIncidentsResponse>(url);
  },

  listPage: (org_identifier: string, params: IncidentListParams, signal?: AbortSignal) => {
    const query = new URLSearchParams({ limit: String(params.limit) });
    const optional: [string, string | number | undefined][] = [
      ["status", params.status],
      ["phase", params.phase],
      ["archived", params.archived],
      ["ai_outcome", params.aiOutcome],
      ["view_counts", params.viewCounts === undefined ? undefined : String(params.viewCounts)],
      ["severity", params.severity?.join(",") || undefined],
      ["assigned_to", params.assignedTo],
      ["owner_team", params.ownerTeam],
      ["service", params.service],
      ["type", params.type?.join(",")],
      ["q", params.q],
      ["start_time", params.startTime],
      ["end_time", params.endTime],
      ["sort", params.sort],
      ["cursor", params.cursor],
    ];
    for (const [key, value] of optional) {
      if (value !== undefined && value !== "") query.set(key, String(value));
    }
    for (const [key, values] of Object.entries(params.fields ?? {})) {
      if (values.length) query.set(`field.${key}`, values.join(","));
    }
    const url = `/api/v2/${org_identifier}/alerts/incidents?${query.toString()}`;
    const client = http();
    return signal
      ? client.get<ListIncidentsResponse>(url, { signal })
      : client.get<ListIncidentsResponse>(url);
  },

  getFields: (org: string, signal?: AbortSignal) =>
    http().get<IncidentFieldsResponse>(`/api/v2/${org}/alerts/incidents/fields`, {
      signal,
      skipAccessToast: true,
    }),

  getTypes: (org: string, signal?: AbortSignal) =>
    http().get<IncidentTypesResponse>(`/api/v2/${org}/alerts/incidents/types`, {
      signal,
      skipAccessToast: true,
    }),

  archiveIncident: (org: string, id: string) =>
    http()
      .post<Incident>(`${incidentPath(org, id)}/archive`, undefined, { skipAccessToast: true })
      .then((response) => {
        analytics.track("incident_archived", { count: 1, source: "row" });
        return response;
      }),

  restoreIncident: (org: string, id: string) =>
    http()
      .post<Incident>(`${incidentPath(org, id)}/restore`, undefined, { skipAccessToast: true })
      .then((response) => {
        analytics.track("incident_restored");
        return response;
      }),

  bulkArchiveIncidents: (org: string, ids: string[]) =>
    http().post<{ results: BulkArchiveResult[] }>(
      `/api/v2/${org}/alerts/incidents/archive`,
      { ids },
      { skipAccessToast: true },
    ),

  /**
   * Get incident details with all correlated alerts
   */
  get: (
    org_identifier: string,
    incident_id: string,
    signal?: AbortSignal,
    skipAccessToast?: boolean,
  ) => {
    const url = `/api/v2/${org_identifier}/alerts/incidents/${incident_id}`;
    const client = http();
    return signal || skipAccessToast
      ? client.get<IncidentWithAlerts>(url, {
          signal,
          ...(skipAccessToast ? { skipAccessToast } : {}),
        })
      : client.get<IncidentWithAlerts>(url);
  },

  /**
   * Get the raw webhook payload originally received for an external alert
   */
  getExternalAlertPayload: (org_identifier: string, external_alert_id: string) => {
    return http().get<ExternalAlertPayload>(
      `/api/v2/${org_identifier}/alerts/incidents/external-alerts/${external_alert_id}/payload`,
    );
  },

  acknowledge: async (org_identifier: string, incident_id: string, body?: ProblemAckRequest) => {
    const url = `/api/v2/${org_identifier}/alerts/incidents/${encodeURIComponent(incident_id)}/acknowledge`;
    const client = http();
    if (body) {
      const ack = await client.post<AckAlertResponse & IncidentAckState>(url, body, {
        skipAccessToast: true,
      });
      return { data: undefined, ack: ack.data };
    }
    const ack = await client.post<AckAlertResponse & Partial<IncidentAckState>>(url);
    return { ...(await readBack(org_identifier, incident_id)), ack: ack.data };
  },

  /** Clears the incident's acknowledgement everywhere and restarts its pages, then reads it back. */
  unacknowledge: async (org_identifier: string, incident_id: string) => {
    const ack = await http().post<UnackAlertResponse>(
      `/api/v2/${org_identifier}/alerts/incidents/${encodeURIComponent(incident_id)}/unacknowledge`,
    );
    return { ...(await readBack(org_identifier, incident_id)), ack: ack.data };
  },

  /**
   * Update incident status (open, acknowledged, resolved)
   */
  updateStatus: (
    org_identifier: string,
    incident_id: string,
    status: "open" | "acknowledged" | "resolved",
  ) => {
    return http()
      .patch<Incident>(`/api/v2/${org_identifier}/alerts/incidents/${incident_id}/update`, {
        status,
      })
      .then((res) => {
        analytics.track("incident_status_updated", { status });
        return res;
      });
  },

  /**
   * Update incident details (title, severity, etc.)
   */
  updateIncident: (org_identifier: string, incident_id: string, updates: IncidentUpdate) => {
    return http()
      .patch<Incident | UpdateSeverityResponse>(
        `/api/v2/${org_identifier}/alerts/incidents/${incident_id}/update`,
        updates,
        "status" in updates ? { skipAccessToast: true } : undefined,
      )
      .then((res) => {
        analytics.track("incident_updated", {
          severity_changed: "severity" in updates,
          title_changed: "title" in updates,
        });
        return res;
      });
  },

  /**
   * Get incident statistics
   */
  getStats: (org_identifier: string) => {
    return http().get<IncidentStats>(`/api/v2/${org_identifier}/alerts/incidents/stats`);
  },

  /** Start an RCA run in the background (202); `guidance` becomes the run's first message. */
  triggerRca: (
    org_identifier: string,
    incident_id: string,
    params: { build_on_previous?: boolean; guidance?: string } = {},
    config: { signal?: AbortSignal } = {},
  ) => {
    const { guidance, ...query } = params;
    return http()
      .post<TriggerRcaResponse>(
        `/api/v2/${org_identifier}/alerts/incidents/${incident_id}/rca`,
        guidance ? { guidance } : null,
        { params: query, signal: config.signal },
      )
      .then((res) => {
        analytics.track("incident_rca_requested", {
          build_on_previous: params.build_on_previous === true,
        });
        return res;
      });
  },

  /** List an incident's RCA runs, newest first; `before` is a run id for paging. */
  listRcaRuns: (
    org_identifier: string,
    incident_id: string,
    params: { limit?: number; before?: string } = {},
    signal?: AbortSignal,
  ) => {
    return http().get<ListRcaRunsResponse>(
      `/api/v2/${org_identifier}/alerts/incidents/${incident_id}/rca/runs`,
      signal ? { params, signal, skipAccessToast: true } : { params },
    );
  },

  /** Get one RCA run of an incident, including its report. */
  getRcaRun: (
    org_identifier: string,
    incident_id: string,
    run_id: string,
    signal?: AbortSignal,
  ) => {
    return http().get<RcaRun>(
      `${incidentPath(org_identifier, incident_id)}/rca/runs/${encodeURIComponent(run_id)}`,
      ...(signal ? [{ signal, skipAccessToast: true }] : []),
    );
  },

  getRcaRunSummary: (org: string, id: string, run: string, signal?: AbortSignal) =>
    http().get<RcaRunSummary>(
      `${incidentPath(org, id)}/rca/runs/${encodeURIComponent(run)}/summary`,
      {
        signal,
        skipAccessToast: true,
      },
    ),

  getRcaRunThread: (org: string, id: string, run: string, signal?: AbortSignal) =>
    http().get<RcaThread>(`${incidentPath(org, id)}/rca/runs/${encodeURIComponent(run)}/thread`, {
      signal,
      skipAccessToast: true,
    }),

  /** Stream the incident's analysis into `onEvent`; rejects with RcaLiveStreamRefused if refused. */
  openRcaLiveStream: async (
    org_identifier: string,
    incident_id: string,
    run_id: string | null,
    options: { onEvent: (event: RcaLiveEvent) => void; signal?: AbortSignal },
  ): Promise<{ ended: boolean }> => {
    const query = run_id ? `?run_id=${encodeURIComponent(run_id)}` : "";
    const url = `${store.state.API_ENDPOINT}/api/v2/${org_identifier}/alerts/incidents/${incident_id}/rca/live_stream${query}`;
    const init: RequestInit = {
      method: "GET",
      credentials: "include",
      headers: { Accept: "text/event-stream" },
      signal: options.signal,
    };
    // The axios interceptor never sees a fetch: refresh the token here, once.
    let response = await fetch(url, init);
    if (response.status === 401) {
      await attemptTokenRefresh(url);
      response = await fetch(url, init);
    }
    const reader = response.ok ? response.body?.getReader() : undefined;
    if (!reader) throw new RcaLiveStreamRefused(response.status);

    const decoder = new TextDecoder();
    let buffer = "";
    let ended = false;
    while (true) {
      const { done, value } = await reader.read();
      if (done) return { ended };
      buffer += decoder.decode(value, { stream: true });
      // Events end with a blank line; a partial tail stays buffered.
      const frames = buffer.split("\n\n");
      buffer = frames.pop() ?? "";
      for (const frame of frames) {
        const event = parseLiveFrame(frame);
        if (!event) continue;
        if (event.event === "end") ended = true;
        options.onEvent(event);
      }
    }
  },

  /** Cancel the live RCA run of an incident through its session. */
  cancelRca: (org_identifier: string, incident_id: string, expected_run_id: string) => {
    return http().delete<CancelRcaResponse>(
      `/api/v2/${org_identifier}/alerts/incidents/${incident_id}/rca`,
      { params: { expected_run_id } },
    );
  },

  /** Send a steering message or hypothesis action to a live run; a 201 can carry a `rejected` row. */
  steerRca: (
    org_identifier: string,
    incident_id: string,
    run_id: string,
    body: RcaSteerRequest,
  ) => {
    return http().post<RcaSteerResponse>(
      `/api/v2/${org_identifier}/alerts/incidents/${incident_id}/rca/runs/${run_id}/steer`,
      body,
    );
  },

  /** Resume a failed or cancelled run as a new run (202) that reuses its finished steps. */
  resumeRca: (
    org_identifier: string,
    incident_id: string,
    run_id: string,
    config: { signal?: AbortSignal } = {},
  ) => {
    return http().post<ResumeRcaResponse>(
      `/api/v2/${org_identifier}/alerts/incidents/${incident_id}/rca/runs/${run_id}/resume`,
      null,
      { signal: config.signal },
    );
  },

  /**
   * Get correlated telemetry streams for an incident
   *
   * Uses the incident's group_values to find related logs, metrics, and traces
   * via the service correlation API. Filters dimensions to only include
   * fields that are actually used for disambiguation.
   *
   * @param org_identifier Organization ID
   * @param incident The incident with group_values
   * @param t Translator, threaded from the calling component — the only
   *   user-facing string here is the "unknown service" fallback name.
   * @param firings The firings whose labels name the incident's own service, and the window
   * @returns Correlated streams grouped by type
   */
  getCorrelatedStreams: async (
    org_identifier: string,
    incident: Incident,
    t: TranslateFn,
    firings: IncidentCorrelationFirings,
  ): Promise<IncidentCorrelatedStreams> => {
    const allDimensions = incident.group_values ?? {};
    const labels = firingLabels(firings.triggers);
    const labelDimensions = Object.keys(labels).length
      ? extractSemanticDimensions(
          { timestamp: 0, fields: labels },
          await loadSemanticGroups(org_identifier),
        )
      : {};
    // The incident's own dimensions outrank any one firing's labels when naming its service.
    const sourceDimensions = { ...labelDimensions, ...allDimensions };

    // Load identity config to filter dimensions (with caching)
    let locate = (dims: Record<string, string>) => dims;
    let locateByService = locate;
    try {
      const identityConfig = await loadIdentityConfig(org_identifier);

      // Filter dimensions to only include disambiguation fields
      locate = (dims) => filterDimensionsForCorrelation(dims, identityConfig);
      // A service alone locates an incident, though a service-optional location leaves it out.
      locateByService = (dims) =>
        filterDimensionsForCorrelation(dims, { ...identityConfig, service_optional: false });
    } catch (err) {
      console.warn(
        "[incidents] Failed to load identity config for dimension filtering, using all dimensions:",
        err,
      );
    }
    const location =
      [locate(allDimensions), locate(labelDimensions), locateByService(sourceDimensions)].find(
        (dims) => Object.keys(dims).length,
      ) ?? {};

    const uncorrelated = (emptyReason?: IncidentCorrelatedStreams["emptyReason"]) => ({
      serviceName: t("traces.unknownService"),
      matchedDimensions: {},
      additionalDimensions: allDimensions,
      logStreams: [],
      metricStreams: [],
      traceStreams: [],
      correlationData: null,
      ...(emptyReason && { emptyReason }),
    });
    // Correlate finds nothing without a location, so the drawer says why instead of asking.
    if (!Object.keys(location).length) return uncorrelated("no_service_dimensions");

    const request: CorrelationRequest = {
      source_stream: "",
      source_type: "incident",
      available_dimensions: location,
      source_dimensions: sourceDimensions,
      resolve_from_source: true,
      start_time: firings.window.startTime,
      end_time: Math.min(firings.window.endTime, Date.now() * 1000),
      check_data: true,
    };

    const response = await serviceStreamsApi.correlate(org_identifier, request);
    const correlationData = response.data;

    // Handle null response when no service is found
    if (!correlationData) return uncorrelated();

    return {
      serviceName: correlationData.service_name,
      ...correlationDisplayProps(correlationData),
      matchedDimensions: correlationData.matched_dimensions || {},
      additionalDimensions: correlationData.additional_dimensions || {},
      logStreams: correlationData.related_streams.logs || [],
      metricStreams: correlationData.related_streams.metrics || [],
      traceStreams: correlationData.related_streams.traces || [],
      correlationData,
    };
  },

  /**
   * Get event timeline for an incident; with `seq`, an unchanged timeline answers 304 and no body.
   */
  getEvents: (
    org_identifier: string,
    incident_id: string,
    seq?: number,
    since?: number,
    signal?: AbortSignal,
  ) => {
    const url = `/api/v2/${org_identifier}/alerts/incidents/${incident_id}/events`;
    const client = http();
    if (seq === undefined && !signal) return client.get<IncidentEventsResponse>(url);
    return client.get<IncidentEventsResponse>(url, {
      ...(since === undefined ? {} : { params: { since } }),
      headers: seq === undefined ? undefined : { "If-None-Match": `"${seq}"` },
      validateStatus: validateConditionalRead,
      signal,
    });
  },

  getBrief: (org: string, id: string, etag?: string, signal?: AbortSignal) =>
    http().get<IncidentBrief>(`/api/v2/${org}/alerts/incidents/${id}/brief`, {
      headers: etag ? { "If-None-Match": etag } : undefined,
      validateStatus: validateConditionalRead,
      signal,
    }),

  listLinks: (org: string, id: string, signal?: AbortSignal) =>
    http().get<IncidentLink[]>(`/api/v2/${org}/alerts/incidents/${id}/links`, {
      signal,
      skipAccessToast: true,
    }),

  mergeIncident: (org: string, id: string, body: MergeIncidentRequest) =>
    http().post<MergeIncidentResponse>(`${incidentPath(org, id)}/merge`, body, {
      skipAccessToast: true,
    }),

  unmergeIncident: (org: string, id: string, source?: string) =>
    http().post<UnmergeIncidentResponse>(`${incidentPath(org, id)}/unmerge`, undefined, {
      params: { source },
      skipAccessToast: true,
    }),

  splitIncident: (org: string, id: string, body: SplitIncidentRequest) =>
    http().post<SplitIncidentResponse>(`${incidentPath(org, id)}/split`, body, {
      skipAccessToast: true,
    }),

  getInsights: (org: string, params: IncidentInsightsParams, signal?: AbortSignal) =>
    http().get<IncidentInsightsResponse>(`/api/v2/${org}/alerts/incidents/insights`, {
      params,
      signal,
      skipAccessToast: true,
    }),

  updateLink: (
    org: string,
    id: string,
    linkId: string,
    body: { state: "confirmed" | "dismissed" },
  ) =>
    http().patch<IncidentLink>(`/api/v2/${org}/alerts/incidents/${id}/links/${linkId}`, body, {
      skipAccessToast: true,
    }),

  declarePreview: (org: string, body: DeclareRequest, signal?: AbortSignal) =>
    http().post<DeclarePreview>(`/api/v2/${org}/alerts/incidents/declare/preview`, body, {
      signal,
      skipAccessToast: true,
    }),

  declarePageableTeams: (org: string, signal?: AbortSignal) =>
    http().get<DeclarePageableTeams>(`/api/v2/${org}/alerts/incidents/declare/pageable_teams`, {
      signal,
      skipAccessToast: true,
    }),

  addContext: (org: string, id: string, body: AddContextRequest, key: string) =>
    http()
      .post<{ context_id: string }>(`/api/v2/${org}/alerts/incidents/${id}/contexts`, body, {
        headers: { "Idempotency-Key": key },
        skipAccessToast: true,
      })
      .then((response) => {
        analytics.track("incident_context_added", { source: body.kind });
        return response;
      }),

  getContexts: (org: string, id: string, quiet?: boolean) => {
    const url = `/api/v2/${org}/alerts/incidents/${id}/contexts`;
    return quiet
      ? http().get<IncidentContextMetadata[]>(url, { skipAccessToast: true })
      : http().get<IncidentContextMetadata[]>(url);
  },

  getContext: (org: string, id: string, context: string, signal?: AbortSignal) =>
    http().get<IncidentContext>(`/api/v2/${org}/alerts/incidents/${id}/contexts/${context}`, {
      signal,
    }),

  getRunFeedback: (org: string, id: string, run: string, signal?: AbortSignal) =>
    http().get<RcaRunFeedback[]>(`/api/v2/${org}/alerts/incidents/${id}/rca/runs/${run}/feedback`, {
      signal,
    }),

  postRunFeedback: (org: string, id: string, run: string, body: RcaFeedbackRequest) =>
    http().post<RcaRunFeedback[]>(
      `/api/v2/${org}/alerts/incidents/${id}/rca/runs/${run}/feedback`,
      body,
      { skipAccessToast: true },
    ),

  confirmCause: (org: string, id: string, body: IncidentCauseRequest) =>
    http().post<Incident>(`/api/v2/${org}/alerts/incidents/${id}/cause/confirm`, body, {
      skipAccessToast: true,
    }),

  markRunWrong: (org: string, id: string, run: string, cause?: string) =>
    http().post<RcaRunFeedback[]>(
      `/api/v2/${org}/alerts/incidents/${id}/rca/runs/${run}/feedback`,
      { target_kind: "run", target_id: "", verdict: "wrong", actual_cause: cause },
    ),

  declare: (org: string, body: DeclareRequest, requestKey: string) =>
    http()
      .post<DeclareResponse>(`/api/v2/${org}/alerts/incidents/declare`, body, {
        headers: { "Idempotency-Key": requestKey },
        skipAccessToast: true,
      })
      .then((response) => {
        if (response.data.created) analytics.track("incident_declared");
        return response;
      }),

  getResolveDraft: (org: string, id: string, signal?: AbortSignal) =>
    http().get<IncidentResolveDraft>(`${incidentPath(org, id)}/resolve_draft`, {
      skipAccessToast: true,
      signal,
    }),

  getRecoveryChecks: (org: string, id: string, etag?: string, signal?: AbortSignal) =>
    http().get<IncidentRecoveryChecks>(`${incidentPath(org, id)}/recovery_checks`, {
      headers: etag ? { "If-None-Match": etag } : undefined,
      validateStatus: validateConditionalRead,
      skipAccessToast: true,
      signal,
    }),

  getDefaultRecoveryCheck: (org: string, id: string, signal?: AbortSignal) =>
    http().get<IncidentDefaultRecoveryCondition>(
      `${incidentPath(org, id)}/recovery_checks/default`,
      {
        signal,
        skipAccessToast: true,
      },
    ),

  patchRecoveryCheck: (org: string, id: string, check: string, body: IncidentRecoveryCheckPatch) =>
    http().patch<IncidentRecoveryCheck>(`${incidentPath(org, id)}/recovery_checks/${check}`, body, {
      skipAccessToast: true,
    }),

  cancelRecoveryCheck: (org: string, id: string, check: string) =>
    http().delete<{ cancelled: boolean }>(`${incidentPath(org, id)}/recovery_checks/${check}`, {
      skipAccessToast: true,
    }),

  recordMitigation: (org: string, id: string, body: IncidentRecordRequest) =>
    http()
      .post<IncidentRecorded>(`${incidentPath(org, id)}/mitigations`, body, {
        skipAccessToast: true,
      })
      .then((response) => {
        analytics.track("incident_mitigation_recorded");
        return response;
      }),

  retractMitigation: (org: string, id: string, attempt: string) =>
    http().delete<{ retracted: boolean; revived_attempt_id?: string }>(
      `${incidentPath(org, id)}/mitigations/${attempt}`,
      { skipAccessToast: true },
    ),

  claimMitigation: (org: string, id: string, body: { option_key: string; summary: string }) =>
    http().post<{ claimed_by: string; at: number; expires_at: number }>(
      `${incidentPath(org, id)}/mitigations/claims`,
      body,
      { skipAccessToast: true },
    ),

  getOwningTeams: (org: string, id: string, services: readonly string[], signal?: AbortSignal) =>
    http().get<{ teams: IncidentOwningTeam[] }>(`${incidentPath(org, id)}/owning_teams`, {
      params: { services: services.join(",") },
      skipAccessToast: true,
      signal,
    }),

  pageTeam: (org: string, id: string, teamId: string) =>
    http().post<IncidentTeamPage>(
      `${incidentPath(org, id)}/page_team`,
      { team_id: teamId },
      { skipAccessToast: true },
    ),

  /**
   * Post a comment on an incident
   */
  postComment: (org_identifier: string, incident_id: string, comment: string) => {
    return http()
      .post(`/api/v2/${org_identifier}/alerts/incidents/${incident_id}/events/comment`, {
        comment,
      })
      .then((res) => {
        analytics.track("incident_comment_added");
        return res;
      });
  },

  /**
   * Clear identity config cache for a specific organization
   * Call this when identity config settings are updated
   */
  clearIdentityConfigCache,

  /**
   * Clear all identity config caches
   * Use when switching organizations or on logout
   */
  clearAllIdentityConfigCaches: clearAllIdentityConfigCache,
};

export default incidents;

function validateConditionalRead(status: number) {
  return (status >= 200 && status < 300) || status === 304;
}
