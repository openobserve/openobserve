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

export type SigmaLevel = "informational" | "low" | "medium" | "high" | "critical";

export interface SigmaLogsource {
  category?: string;
  product?: string;
  service?: string;
}

/** A shipped Sigma rule or correlation, as the server's catalog describes it. */
export interface CatalogRule {
  /** The rule's id, else its title. */
  key: string;
  id: string | null;
  title: string;
  description: string | null;
  status: string | null;
  author: string | null;
  date: string | null;
  modified: string | null;
  level: SigmaLevel | null;
  tags: string[];
  techniques: string[];
  tactics: string[];
  falsepositives: string[];
  references: string[];
  logsource: SigmaLogsource;
  logsourceLabel: string;
  correlation: boolean;
  /** A correlation's window, which is also its detection's period. */
  timespanMinutes: number | null;
  yaml: string;
  /** Source type ids the rule was written for. */
  sources: string[];
  /** The shipped version this text is; absent or null for a rule that is not shipped content. */
  version?: number | null;
  contentHash?: string | null;
  /** SPDX id of the shipped rule's licence. */
  license?: string | null;
  sourceRepo?: string | null;
  deprecated?: boolean;
  /** The Sigma id of the rule replacing a deprecated one. */
  supersededBy?: string | null;
}

/** How an installed detection stands against the shipped content; the alert list's `sigma_content`. */
export type ContentState = "current" | "update_available" | "edited" | "deprecated" | "custom";

/** Who wrote a rule; shown wherever its matches are. */
export interface Attribution {
  author: string;
  license?: string | null;
  source?: string | null;
}

/** A detection's update preview: both texts for the diff, and why a click would be refused. */
export interface DetectionContent {
  state: ContentState;
  installed_version: number | null;
  latest_version: number | null;
  superseded_by: string | null;
  superseded_by_title?: string;
  installed_yaml: string;
  latest_yaml?: string;
  refusal?: string;
}

export interface UpdatedContent {
  id: string;
  version: number;
  sql: string;
}

export interface CompiledSigma {
  where: string;
  runnable: boolean;
  unsupported: string[];
  assumedAbsent: string[];
  fields: string[];
  error?: string;
  /** Why the rule cannot run yet, such as a missing column; folded in from the response. */
  reason?: string;
  /** The server-built detection SQL, projecting host and user columns; folded in from the response. */
  sql?: string;
  /** Documented columns no event has carried yet; they are created before the detection is saved. */
  unseenFields?: UnseenField[];
}

export interface UnseenField {
  name: string;
  type: string;
  /** The dotted event path the column holds, which tells the server its real nesting. */
  path?: string;
}

/** Columns a Security source gained, and those it already had or ingestion owns. */
export interface AddedColumns {
  added: string[];
  present: string[];
  reserved: string[];
}

/** One group a detection firing fired on, and the events behind it. */
export interface EvidenceGroup {
  values: Record<string, unknown>;
  first_seen: number;
  last_seen: number;
  event_count: number;
  sql: string;
  rows: Record<string, unknown>[];
}

export interface DetectionEvidence {
  stream: string;
  correlation: boolean;
  /** False when the firing predates stored groups and they were re-derived from its window. */
  stored: boolean;
  groups: EvidenceGroup[];
  attribution?: Attribution;
  error?: string;
}

export interface EvidenceParams {
  firing_time: number;
  start_time: number;
  end_time: number;
  /** The case's first and last event, so a run's other cases' evidence stays out. */
  case_first?: number;
  case_last?: number;
}

export interface CompiledCorrelation {
  sql: string;
  where: string;
  groupColumns: string[];
  timespanMinutes: number;
  runnable: boolean;
  reason: string;
}

export interface ApplicableRule {
  key: string;
  runnable?: boolean;
  reason?: string | null;
  sql?: string | null;
  compiled: CompiledSigma;
}

export interface OcsfBridge {
  classUid: number;
  activityId: number | null;
  product: string | null;
}

export interface SigmaCompileRequest {
  rule_yaml?: string;
  rule_id?: string;
  source_type?: string;
  stream?: string;
  stream_type?: string;
  fields?: string[];
  field_types?: Record<string, string>;
  /** With no rule named, answer runnability and reasons only; each rule's where and SQL stay empty. */
  summary?: boolean;
}

export interface SigmaCompileResponse {
  rule: CatalogRule | null;
  compiled: CompiledSigma | null;
  correlation: CompiledCorrelation | null;
  applies: boolean;
  ocsfBridge: OcsfBridge | null;
  applicable: ApplicableRule[];
  parseError: string | null;
  /** The server-built SQL a single-event detection for the named rule runs. */
  sql?: string | null;
}

export interface SigmaCatalog {
  rules: CatalogRule[];
  /** Never offered for install; listed so detections installed from them can be flagged. */
  deprecated?: CatalogRule[];
  errors: { message: string; yaml: string }[];
}

export type TechniqueState = "firing" | "covered" | "available" | "none";

export interface MatrixDetection {
  id: string;
  name: string;
  enabled: boolean;
  sigmaId: string;
  level: string;
  techniques: string[];
  tactics: string[];
}

export interface TechniqueCell {
  id: string;
  name: string;
  /** The live parent technique, past revocation, that coverage counts it under. */
  parent: string;
  tactics: string[];
  /** Catalog rule keys. */
  catalogRules: string[];
  detections: MatrixDetection[];
  enabledCount: number;
  firings: number;
  lastFiredMs: number | null;
  state: TechniqueState;
}

export interface MitreCoverage {
  attackVersion: string;
  matrix: {
    columns: { tactic: string; cells: string[] }[];
    unmapped: string[];
    cells: TechniqueCell[];
  };
  summary: {
    tacticsCovered: number;
    tacticsTotal: number;
    techniquesCovered: number;
    techniquesTotal: number;
    techniquesFiring: number;
    gaps: number;
  };
}

/** An installed detection's edited rule, stream and schedule; the server recompiles the SQL. */
export interface UpdateDetectionRequest {
  rule_yaml: string;
  stream: string;
  source_type?: string;
  period: number;
  frequency: number;
  silence: number;
  destinations?: string[];
  /** Replaces how the detection's alerts group into cases when set. */
  case_options?: CaseOptions;
}

/** A detection's own case options; an absent or null field leaves the server's default for it. */
export interface CaseOptions {
  /** Null picks by the alert's entity: whole detection for external IPs, per entity otherwise. */
  grouping?: "entity" | "detection" | null;
  /** A firing on a closed case reopens it instead of opening a linked recurrence case. */
  reopen: boolean;
  /** Minutes from a case's first alert during which repeats join it; null is 7 days. */
  span_minutes?: number | null;
  /** Null sends the hourly digest for P1 and P2 cases only. */
  notify_new_entities?: "hourly" | "off" | null;
}

export interface UpdatedDetection {
  id: string;
  name: string;
  stream: string;
  sql: string;
  period: number;
  frequency: number;
  silence: number;
}

/** History a preview evaluates, in minutes: 1 hour, 24 hours or 7 days. */
export type PreviewRangeMinutes = 60 | 1440 | 10080;

export interface DetectionPreviewRequest {
  rule_yaml?: string;
  rule_id?: string;
  source_type?: string;
  stream: string;
  range_minutes: PreviewRangeMinutes;
  period?: number;
  frequency?: number;
  /** A saved detection's id, so the preview applies its own exceptions too. */
  alert_id?: string;
}

export interface PreviewWindow {
  start: number;
  end: number;
  firings: number;
}

export interface PreviewFiring {
  window_start: number;
  window_end: number;
  row: Record<string, unknown>;
}

/** A rule run over history the way the scheduler runs it; times are microseconds. */
export interface DetectionPreview {
  range_start: number;
  range_end: number;
  requested_minutes: number;
  correlation: boolean;
  window_minutes: number;
  stride_minutes: number;
  windows_evaluated: number;
  windows_failed: number;
  firings: number;
  windows: PreviewWindow[];
  sample: PreviewFiring[];
  sql: string;
  error?: string;
}

export type ExceptionOperator =
  "equals" | "contains" | "starts_with" | "ends_with" | "in_cidr" | "in_list";

export interface NewDetectionException {
  field: string;
  operator: ExceptionOperator;
  values: string[];
  comment: string;
  /** Microseconds; absent or null never expires. */
  expires_at?: number | null;
}

export interface DetectionException extends NewDetectionException {
  id: string;
  alert_id: string;
  created_by: string;
  created_at: number;
  updated_by?: string;
  updated_at?: number;
  /** Listed, but no longer applied. */
  expired: boolean;
  /** Detections whose query cannot carry the exception, so it is only partly applied there. */
  not_enforced?: UnenforcedDetection[];
}

export interface UnenforcedDetection {
  alert_id: string;
  name: string;
  reason: string;
}

export const ALLOWLIST_PURPOSES = [
  "known_egress",
  "scanner",
  "service_account",
  "privileged_account",
  "critical_host",
  "other",
] as const;
export type AllowListPurpose = (typeof ALLOWLIST_PURPOSES)[number];

export interface AllowListInput {
  name: string;
  purpose: AllowListPurpose;
  /** IPs, CIDRs, accounts or hosts. */
  values: string[];
  description?: string;
}

export interface AllowList extends Required<AllowListInput> {
  id: string;
  updated_by: string;
  /** Microseconds. */
  updated_at: number;
}

const securitySigma = {
  catalog: (org: string) => http().get<SigmaCatalog>(`/api/${org}/security/sigma/catalog`),
  compile: (org: string, body: SigmaCompileRequest) =>
    http().post<SigmaCompileResponse>(`/api/${org}/security/sigma/compile`, body),
  coverage: (org: string) => http().get<MitreCoverage>(`/api/${org}/security/mitre/coverage`),
  evidence: (org: string, alertId: string, params: EvidenceParams) =>
    http().get<DetectionEvidence>(
      `/api/${org}/security/detections/${encodeURIComponent(alertId)}/evidence`,
      { params },
    ),
  updateDetection: (org: string, alertId: string, body: UpdateDetectionRequest) =>
    http().put<UpdatedDetection>(
      `/api/${org}/security/detections/${encodeURIComponent(alertId)}`,
      body,
    ),
  detectionContent: (org: string, alertId: string) =>
    http().get<DetectionContent>(
      `/api/${org}/security/detections/${encodeURIComponent(alertId)}/content`,
    ),
  /** Refused with 409 when the detection was edited, is deprecated or is already current. */
  updateDetectionContent: (org: string, alertId: string) =>
    http().put<UpdatedContent>(
      `/api/${org}/security/detections/${encodeURIComponent(alertId)}/content`,
    ),
  previewDetection: (org: string, body: DetectionPreviewRequest) =>
    http().post<DetectionPreview>(`/api/${org}/security/detections/preview`, body),
  listExceptions: (org: string, alertId: string) =>
    http().get<{ exceptions: DetectionException[] }>(
      `/api/${org}/security/detections/${encodeURIComponent(alertId)}/exceptions`,
    ),
  addException: (org: string, alertId: string, body: NewDetectionException) =>
    http().post<DetectionException>(
      `/api/${org}/security/detections/${encodeURIComponent(alertId)}/exceptions`,
      body,
    ),
  deleteException: (org: string, alertId: string, exceptionId: string) =>
    http().delete(
      `/api/${org}/security/detections/${encodeURIComponent(alertId)}/exceptions/${encodeURIComponent(exceptionId)}`,
    ),
  listAllowlists: (org: string) =>
    http().get<{ lists: AllowList[] }>(`/api/${org}/security/allowlists`),
  putAllowlist: (org: string, listId: string, body: AllowListInput) =>
    http().put<AllowList>(`/api/${org}/security/allowlists/${encodeURIComponent(listId)}`, body),
  deleteAllowlist: (org: string, listId: string) =>
    http().delete(`/api/${org}/security/allowlists/${encodeURIComponent(listId)}`),
  /** Creates columns a detection reads before any event carries them, so its query plans. */
  addColumns: (org: string, stream: string, fields: UnseenField[]) =>
    http().post<AddedColumns>(
      `/api/${org}/security/sources/${encodeURIComponent(stream)}/columns`,
      {
        fields: fields.map((f) => ({
          name: f.name,
          type: f.type,
          ...(f.path ? { path: f.path } : {}),
        })),
      },
      // A refusal here may be about the stream, not a grant, so the dialog explains it itself.
      { skipAccessToast: true },
    ),
};

export default securitySigma;
