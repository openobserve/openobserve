// Copyright 2026 OpenObserve Inc.

// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.

// This program is distributed in the hope that it will be useful
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.

// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

import type { I18nText } from "@/types/i18n";
import type { ActiveDowntime, AlertGroupRef, EndOnClear } from "@/services/downtimes";

export interface Condition {
  column: string;
  ignore_case: null | boolean;
  operator: string;
  value: string;
}

// Alert payload which is sent to backend
export interface Alert {
  id?: string;
  name: string;
  stream_name: string;
  stream_type: string;
  query_condition: {
    conditions: Array<Condition>;
    sql: string | null;
    promql: string | null;
    type: "sql" | "promql" | "custom";
  };
  destination: Array<string | Destination>;
  trigger_condition: {
    period: number;
    operator: "=" | ">" | "<" | ">=" | "<=" | "!=" | "Contains" | "NotContains";
    threshold: number;
    silence: number;
  };
  /** Seconds. A condition must hold continuously this long before the alert
   *  transitions from `pending` to `firing`. 0 = fire immediately (default). */
  pending_period_sec: number;
  is_real_time: boolean;
  enabled: boolean;
  context_attributes: { [key: string]: string };
  description: I18nText;
  uuid?: string;
  creates_incident?: boolean;
  /** Send one notification to the firing's destinations when the alert recovers. */
  notify_on_recovery?: boolean;
  /** Seconds the condition must stay clear before the alert recovers. 0 = immediately. */
  keep_firing_for?: number;
  /** Notify once per state change instead of on every firing evaluation. Enterprise only. */
  suppress_repeats?: boolean;
  /** Withholds a notification while this rule is true. Enterprise only; null when unset. */
  suppression?: AlertSuppression | null;
}

// ── Suppression rule ("Suppress When") ──────────────────────────────────────

export type SuppressionMatch = "any" | "all";
export type SuppressionCombine = "or" | "and";

/** One pass-1 condition: a catalog function, its arguments, and whether it is inverted. */
export interface SuppressionItem {
  fn: string;
  args: Record<string, unknown>;
  negate: boolean;
}

/** The rule as the alert stores it; `query` and `combine` are omitted when unused. */
export interface AlertSuppression {
  conditions: { match: SuppressionMatch; items: SuppressionItem[] };
  query?: { sql: string };
  combine?: SuppressionCombine;
}

/** The editor's copy of the rule: an open but blank query box is kept, so it can be flagged. */
export interface SuppressionFormValue {
  match: SuppressionMatch;
  items: SuppressionItem[];
  query: { sql: string } | null;
  combine: SuppressionCombine;
}

export type SuppressionArgType = "alert_id" | "folder_id" | "string" | "number" | "bool";

export interface SuppressionFunctionArg {
  name: string;
  label: string;
  type: SuppressionArgType;
  required: boolean;
}

/** One entry of the backend function catalog. */
export interface SuppressionFunction {
  name: string;
  label: string;
  negated_label?: string;
  description?: string;
  args: SuppressionFunctionArg[];
}

export type SuppressionRows = "0" | "1" | "2+";

/** One condition as a run or a test evaluated it; `result: null` = not evaluated. */
export interface SuppressionConditionResult {
  fn: string;
  args?: Record<string, unknown>;
  negate?: boolean;
  /** The referenced alert or folder name at evaluation time; null when the check failed. */
  label?: string | null;
  result: boolean | null;
  detail?: string | null;
  /** Test only: set when this condition could not be checked (e.g. a deleted alert); the rest still ran. */
  error?: SuppressionError | null;
  /** Test only: the referenced alert's last outcome and when it ran (microseconds). */
  last_outcome?: string | null;
  last_run_at?: number | null;
}

/** `suppressed_by` on a run record (parsed from its JSON string), and the Test response. */
export interface SuppressionRecord {
  summary?: string;
  conditions: SuppressionConditionResult[];
  query?: { ran: boolean; rows: SuppressionRows | null; error?: SuppressionError | null } | null;
  combine?: SuppressionCombine;
  match?: SuppressionMatch;
  verdict: boolean;
  /** Test only: the first part that failed. */
  error?: SuppressionError | null;
}

/** A failed part of a Test, e.g. `{code: "ReferenceNotFound", message: "ReferenceNotFound: folder x does not exist"}`. */
export interface SuppressionError {
  code: string;
  message: string;
}

export interface SuppressionEvaluateRequest {
  /** A KSUID; omitted for an alert not saved yet. */
  alert_id?: string;
  stream_type?: string;
  period_minutes: number;
  suppression: AlertSuppression;
}

// Alert object which is modified in frontend to display in table and form
export interface AlertListItem {
  "#": number | string;
  name: string;
  stream_name: string;
  stream_type: string;
  enabled: boolean;
  alert_type: string;
  description: I18nText;
  uuid?: string;
}

// Template payload which is sent to backend
export interface Template {
  name: string;
  body: any;
  isDefault?: boolean;
  // True for system-managed prebuilt templates (name starts with
  // "prebuilt_"). Such templates are read-only — the UI must hide edit /
  // delete actions for them and the backend will refuse mutations.
  isPrebuilt?: boolean;
  type: "http" | "email";
  title?: I18nText;
  // Distinguishes a structured "content" template (built via the fields/links/
  // rows editor, body is a serialized ContentSpec JSON string) from a
  // "custom" raw-payload template (body is an arbitrary user string). Absent
  // on templates created before this field existed — treat as "custom".
  kind?: "content" | "custom";
  // Notification kinds the template is meant for; [] or absent means every kind.
  applies_to?: string[];
}

// Template object which is modified in frontend to display in table and form
export interface TemplateData extends Template {
  "#"?: number | string;
}

// Destination payload which is sent to backend
export interface Headers {
  [key: string]: string;
}
export interface DestinationMetadata {
  prebuilt_type?: string;
  setup_method?: "oauth" | "manifest" | "webhook";
  slack_team_id?: string;
  slack_team_name?: string;
  slack_channel_id?: string;
  slack_app_name?: string;
  // Splunk specific fields
  source?: string;
  sourcetype?: string;
  hostname?: string;
  // Elasticsearch specific fields
  _index?: string;
  // Datadog specific fields
  ddsource?: string;
  ddtags?: string;
  service?: string;
  // hostname is shared between Splunk and Datadog
  [key: string]: string | undefined;
}

export interface Destination {
  name: string;
  url?: string;
  url_endpoint?: string; // Frontend only - used for display/editing
  method?: string;
  skip_tls_verify?: boolean;
  headers?: Headers;
  template?: string | Template;
  emails?: string;
  type: "http" | "email" | "sns" | "slack_app";
  output_format?: "json" | "ndjson" | "nestedevent" | string | any; // string allows esbulk with dynamic index, any for stringseparated object
  destination_type?: string; // Frontend internal use
  destination_type_name?: string; // From backend
  esbulk_index?: string; // For esbulk format index name
  separator?: string; // For stringseparated format separator value
  metadata?: DestinationMetadata; // Destination-specific metadata as JSON object
}

export interface DestinationPayload {
  name: string;
  url?: string; // Full URL (merged with endpoint before sending)
  method?: string;
  skip_tls_verify?: boolean;
  headers?: Headers;
  template?: string; // Persisted/sent as the template name
  emails?: string[];
  type: "http" | "email" | "sns" | "slack_app";
  output_format?: "json" | "ndjson" | "nestedevent" | string | any; // string allows esbulk with dynamic index, any for stringseparated object
  destination_type?: string; // New field added
  separator?: string; // For stringseparated format separator value
  // Persisted on saved records (may arrive as a JSON string or parsed object);
  // used to restore prebuilt destination_type and credentials in edit mode.
  metadata?: string | DestinationMetadata;
}

// Destination object which is modified in frontend to display in table and form
export interface DestinationData extends Destination {
  "#"?: number | string;
}

/** One `key=value` pair of a multi-alert group's label set. */
export interface AlertGroupLabel {
  name: string;
  value: string;
}

/**
 * One tracked group of a multi-alert (alerts_2.md §5.4).
 *
 * `group_key` — not the rendered `group_labels` — is the identity: the labels
 * string is display-only and is ambiguous once a value contains a separator.
 */
export interface AlertGroup {
  group_key: string;
  group_labels?: string;
  labels?: AlertGroupLabel[];
  level?: string;
  level_since?: number;
  last_outcome?: string;
  last_outcome_at?: number;
  last_seen?: number;
  silenced_until?: number;
  last_notified_level?: string;
  /** Microseconds; absent when the group is not firing or an older node wrote the row. */
  firing_started_at?: number;
  /** Present only while the ack is in force for the current firing. */
  ack?: AckView;
  /** The mute in force on this group, its own or a whole-alert one. */
  downtime?: (ActiveDowntime & { version?: number }) | null;
}

export type AckSource = "ui" | "api" | "slack" | "oncall" | "incident";

/** An active alert lease (`LeaseView`): a temporary alert, or incident creation held for a window. */
export interface AlertLeaseView {
  id: string;
  alert_id: string;
  kind: "created" | "creates_incident";
  set_value: boolean;
  starts_at_us: number;
  ends_at_us: number;
  set_by: string;
  set_by_name: string;
  reason: string;
  state: "active" | "pending" | "ended" | "kept" | "superseded" | "removed";
  version: number;
}

/** One group's ack in force (`AckView` of `POST /alerts/{id}/ack`). */
export interface AckView {
  /** `""` for a single-row or composite alert. */
  group_key: string;
  firing_started_at: number;
  acked_by: string;
  acked_at: number;
  ack_source: AckSource;
  taken_over_from?: string;
}

/** The `ack` object on an alert list item. */
export interface AlertListAck {
  acked_by: string;
  acked_at: number;
  ack_source: AckSource;
  groups_acked: number;
}

export interface AckAlertRequest {
  group_key?: string;
  /** The firing the caller saw; a newer firing answers 409 `firing_changed`. */
  firing_started_at?: number;
  take_over?: boolean;
  all_groups?: boolean;
}

export interface AckAlertResponse {
  changed: boolean;
  acks: AckView[];
  incident?: { id: string; status: string };
  oncall?: {
    acknowledged: string[];
    still_paging: { response_id: string; team: string }[];
    stopped?: { response_id: string; team: string }[];
  };
  other_groups_unacked: number;
}

export interface UnackAlertRequest {
  group_key: string;
  firing_started_at?: number;
}

export interface UnackAlertResponse {
  changed: boolean;
  ack?: AckView;
}

export interface AlertAcksResponse {
  acks: AckView[];
}

export interface AlertActionPerson {
  email: string;
  name?: string;
}

/** 403 body of the ack and mute routes: who is on call and who could act instead. */
export interface AlertActionRefusal {
  code: "ack_refused" | "mute_refused";
  message: string;
  rule: "role" | "fga";
  on_call: (AlertActionPerson & { team: string })[];
  can_act: AlertActionPerson[];
}

/** Every 403/409 `code` the ack and mute routes answer with. */
export type AlertActionError =
  | AlertActionRefusal
  | { code: "not_firing" }
  | { code: "firing_changed"; firing_started_at: number }
  | { code: "downtime_cap"; message: string }
  | { code: "already_muted"; downtime_id: string; version: number; ends_at: number }
  | { code: "version_changed"; version: number; ends_at: number }
  | { code: "not_a_quick_mute" };

/** Body of `POST /alerts/{id}/mute`: exactly one of `until_clear`, `minutes`, `ends_at`. */
export interface MuteAlertRequest {
  until_clear?: boolean;
  /** 1..=1440. */
  minutes?: number;
  /** Microseconds UTC. */
  ends_at?: number;
  group_keys?: string[];
  all_groups?: boolean;
  firing_started_at?: number;
  reason?: string;
  folder_id?: string;
}

export interface MuteAlertResponse {
  downtime_id: string;
  version: number;
  ends_at: number;
  end_on_clear?: EndOnClear;
  alert_groups?: AlertGroupRef[];
  pages?: MutedPage[];
}

/** One open page of the alert's problem a mute snoozed, or why it could not. */
export interface MutedPage {
  response_id: string;
  team: string;
  snoozed_until?: number;
  refused?: string;
}

/** Body of `POST /alerts/{id}/mute/{downtime_id}/extend`, with the version the caller saw. */
export type ExtendAlertMuteRequest = { version: number } & (
  { minutes: number } | { until_clear: true } | { ends_at: number }
);

export interface ExtendAlertMuteResponse {
  version: number;
  ends_at: number;
  end_on_clear?: EndOnClear;
}

/**
 * Response of `GET /alerts/{id}/groups`.
 *
 * The counts are computed BEFORE the M-6 cap truncates, so they cannot be
 * re-derived from `list` — past the cap `list` is a truncated view. Each count
 * carries its own exactness marker because the two diverge: a full fetch page
 * that still reached healthy groups has seen every firing group, so
 * `groups_firing` stays exact while `groups_observed` does not.
 */
export interface AlertGroupsResponse {
  list: AlertGroup[];
  groups_observed?: number;
  groups_firing?: number;
  groups_observed_is_lower_bound?: boolean;
  groups_firing_is_lower_bound?: boolean;
  capped: boolean;
  group_cap: number;
}

/** One per-group level/outcome change (M-8's durable history source). */
export interface AlertGroupTransition {
  group_key: string;
  group_labels?: string;
  from_level?: string;
  to_level?: string;
  from_outcome?: string;
  to_outcome: string;
  at: number;
  /** Absent where nothing was observed — a vanished group has no reading, and
   *  rendering 0 would read as a real measurement. */
  value?: number;
  rule_value?: string;
}

export type StaleChildPolicy = "treat_as_false" | "treat_as_true" | "use_last_state";

export interface CompositeAlertCondition {
  expression: string;
  warning_counts_as_firing: boolean;
  stale_child_policy: StaleChildPolicy;
}

export interface CompositeAlertChildBase {
  alert_id: string;
  accessible: boolean;
}

export interface CompositeAlertReadableChild extends CompositeAlertChildBase {
  accessible: true;
  name: string;
  alert_type: string;
  folder_id: string;
  folder_name?: string;
  enabled: boolean;
  level?: string | null;
  last_outcome?: string | null;
  level_at?: number | null;
  effective_cadence_seconds?: number | null;
  stale_deadline?: number | null;
  stale?: boolean;
  stale_reason?: string;
  policy_decision?: string;
  truth?: boolean;
}

export interface CompositeAlertHiddenChild extends CompositeAlertChildBase {
  accessible: false;
}

export type CompositeAlertChild = CompositeAlertReadableChild | CompositeAlertHiddenChild;

export interface CompositeAlertEvaluation {
  result: boolean | null;
  level: string | null;
  evaluated_at: number | null;
}

export interface CompositeAlertDraft {
  id?: string;
  alert_type: "composite";
  name: string;
  description?: string;
  enabled: boolean;
  destinations: string[];
  template?: string;
  context_attributes?: Record<string, string> | Array<Record<string, unknown>>;
  trigger_condition: { silence: number };
  creates_incident?: boolean;
  workflows?: string[];
  priority?: number | null;
  tags?: string[];
  composite_condition: CompositeAlertCondition;
  children?: CompositeAlertChild[];
}

export interface CompositeAlertDetail extends Omit<CompositeAlertDraft, "destinations"> {
  id: string;
  destinations?: string[];
  scheduler_job_present: boolean;
  children: CompositeAlertChild[];
  evaluation?: CompositeAlertEvaluation | null;
  referenced_by_composite_count?: number;
}

export interface CompositeAlertListItem {
  alert_id: string;
  alert_type: "composite";
  name: string;
  enabled: boolean;
  condition: null;
  child_count: number;
  referenced_by_composite_count: number;
  expression_summary: string;
}

export interface CompositeAlertReference {
  alert_id: string;
  name: string;
  folder_id?: string;
}

export interface CompositeAlertReferenceResponse {
  references: CompositeAlertReference[];
  hidden_reference_count: number;
}

export interface CompositeAlertDiagnostic {
  code: string;
  message?: string;
  child_alert_id?: string;
}

export interface CompositeExpressionValidation {
  valid: boolean;
  used_child_ids: string[];
  unused_child_ids: string[];
  unknown_child_ids: string[];
}

export interface CompositeAlertValidationRequest {
  composite_condition: CompositeAlertCondition;
  composite_id?: string;
  folder_id?: string;
}

export interface CompositeAlertValidationResponse {
  valid: boolean;
  canonical_expression: string;
  children: CompositeAlertChild[];
  warnings: CompositeAlertDiagnostic[];
  errors: CompositeAlertDiagnostic[];
  result: boolean | null;
  result_level: string | null;
  stale_child_policy?: StaleChildPolicy;
  warning_counts_as_firing?: boolean;
}

/** One child-level change inside a composite status timeline window. */
export interface CompositeTimelineTransition {
  from_level?: string | null;
  to_level?: string | null;
  at: number;
}

/** A single status lane: one child (or the composite itself) over a window. */
export interface CompositeTimelineLane {
  alert_id: string;
  slot?: number | null;
  name?: string | null;
  accessible: boolean;
  current_level?: string | null;
  level_since?: number | null;
  transitions: CompositeTimelineTransition[];
}

/** Response of the composite status-timeline endpoint. */
export interface CompositeTimelineResponse {
  from: number;
  to: number;
  children: CompositeTimelineLane[];
  result: CompositeTimelineLane;
}

/** `EnableAlertResponseBody` in src/api/management/src/models/alerts/responses.rs. */
export interface EnableAlertResponseBody {
  enabled: boolean;
}

/** Reply of `PATCH /api/v2/{org}/alerts/{id}/trigger`; the flags come only from an anomaly run. */
export interface TriggerAlertResponseBody {
  message?: string;
  claim_lost?: boolean;
  ineligible?: boolean;
  /** The alert ran but a delivery failed; the reason to show. */
  warning?: string;
}
