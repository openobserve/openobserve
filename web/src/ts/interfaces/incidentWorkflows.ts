// Copyright 2026 OpenObserve Inc.

import type { FieldValueInput, IncidentSeverity } from "./incidentFields";

export const workflowTriggers = [
  "incident_opened",
  "severity_changed",
  "phase_changed",
  "recovery_relapsed",
  "field_changed",
  "review_published",
  "autoresolve_verdict",
] as const;

export const workflowVerdicts = [
  "checking",
  "verified",
  "held",
  "not_recovering",
  "worse",
  "relapsed",
  "expired",
  "unverified",
  "no_signal",
  "superseded",
  "cancelled",
  "retracted",
] as const;

export type WorkflowTrigger = (typeof workflowTriggers)[number];
export type WorkflowOpenedBy = "person" | "alert";
export type WorkflowVerdict = (typeof workflowVerdicts)[number];

export type WorkflowCondition =
  | { kind: "severity" | "type" | "owner_team" | "service"; values: string[] }
  | { kind: "field"; key: string; values: string[] }
  | { kind: "opened_by"; values: WorkflowOpenedBy[] }
  | { kind: "verdict"; values: WorkflowVerdict[] };

export type WorkflowAction =
  | { kind: "notify"; destination: string; template: string }
  | { kind: "page_team"; team_id: string }
  | { kind: "set_field"; key: string; value: FieldValueInput["value"] }
  | { kind: "set_type"; type_id: string }
  | { kind: "create_chat_channel" }
  | { kind: "publish_status_page" }
  | { kind: "add_responder"; user_email: string };

export interface WorkflowInput {
  name: string;
  enabled: boolean;
  trigger: WorkflowTrigger;
  trigger_field_key?: string;
  conditions: WorkflowCondition[];
  actions: WorkflowAction[];
}

export type WorkflowActionState = "pending" | "done" | "failed" | "skipped";
export type WorkflowRunState = WorkflowActionState | "partial";

export interface Workflow extends WorkflowInput {
  id: string;
  created_by: string;
  updated_by: string;
  created_at: number;
  updated_at: number;
  runs_30d: number;
  last_run?: { state: WorkflowRunState; at: number; incident_id: string };
  failures_24h: number;
  last_error?: string;
}

export interface WorkflowList {
  workflows: Workflow[];
  limits: { workflows: number; actions: number };
  templates: { key: string; name: string; workflow: WorkflowInput }[];
}

export interface WorkflowPreview {
  matched: { incident_id: string; title?: string; severity: IncidentSeverity; at: number }[];
  of: number;
}

export interface WorkflowRunPage {
  runs: {
    id: string;
    incident_id: string;
    title?: string;
    activity_id: string;
    state: WorkflowRunState;
    created_at: number;
    ended_at?: number;
    actions: {
      position: number;
      action: string;
      state: WorkflowActionState;
      error?: string;
      effect_ref?: string;
    }[];
  }[];
  next_cursor?: string;
}
