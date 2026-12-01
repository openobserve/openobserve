// Copyright 2026 OpenObserve Inc.

export type FieldKind = "single_select" | "multi_select" | "text" | "number" | "link";

export type RequiredAt = "never" | "declare" | "resolve";

export interface FieldOption {
  id: string;
  label: string;
  archived: boolean;
}

export interface FieldDef {
  id: string;
  key: string;
  label: string;
  kind: FieldKind;
  options: FieldOption[];
  required_at: RequiredAt;
  export_to_stream: boolean;
  position: number;
  archived_at?: number | null;
}

export type FieldDefInput = Omit<FieldDef, "id" | "archived_at" | "key"> & {
  key?: string;
};

export interface IncidentType {
  id: string;
  name: string;
  description?: string | null;
  required_at_declare_ids: string[];
  required_at_resolve_ids: string[];
  review_template_key?: string | null;
  is_default: boolean;
  archived_at?: number | null;
}

export type IncidentTypeInput = Omit<IncidentType, "id" | "is_default" | "archived_at">;

export interface CatalogLimits {
  fields: number;
  types: number;
}

export interface FieldsResponse {
  fields: FieldDef[];
  limits: CatalogLimits;
}

export interface TypesResponse {
  types: IncidentType[];
  limits: CatalogLimits;
}

export interface FieldValueInput {
  field_key: string;
  value: string | string[] | number | null;
}

export interface IncidentFieldValue {
  key: string;
  label: string;
  kind: FieldKind;
  text?: string | null;
  num?: number | null;
  option_ids?: string[] | null;
  archived: boolean;
}

export interface IncidentFieldView {
  incident_type?: Pick<IncidentType, "id" | "name"> | null;
  fields?: IncidentFieldValue[];
}

export type IncidentSeverity = "P1" | "P2" | "P3" | "P4";

export type StatusPageImpact = "none" | "degraded" | "partial_outage" | "major_outage";

export type StatusPageImpactBySeverity = Record<IncidentSeverity, StatusPageImpact>;

export interface StatusPageComponentMapping {
  component_id: string;
  service: string;
}

export interface IncidentChatSettings {
  chat_channel_per_incident: boolean;
  chat_channel_severities: string;
  chat_channel_name_pattern: string;
  chat_channel_visibility: "public" | "private";
  chat_channel_archive_days: number;
}

export interface IncidentSlackHealth {
  state: "ok" | "waiting_approval" | "disabled" | "not_installed";
  approve_url?: string;
  archived_channels: number;
}

export interface IncidentSettingsResponse extends IncidentSettings {
  readonly slack: IncidentSlackHealth;
}

export interface IncidentSettings extends IncidentChatSettings {
  status_page_id: string | null;
  status_page_mode: "ask" | "auto";
  status_page_auto_severities: string;
  status_page_impact_by_severity: string;
  status_page_components: string;
  approvers: string[];
  recipients: string[];
  update_interval_min: number;
  review_policy: {
    required_severities: IncidentSeverity[];
    due_business_days: number;
    customer_statement: boolean;
    leadership_recipients?: string[];
  };
  recovery_defaults: {
    pass_window_multiplier: number;
    soak_min_secs: number;
    per_scope: boolean;
  } | null;
  auto_resolve_autoresolve_fixes: boolean;
  autoresolve_replan_on_relapse: boolean;
  autoresolve_approve_in_incident_channel: boolean;
}

export type IncidentSettingsUpdate = Partial<
  Omit<IncidentSettings, "status_page_impact_by_severity" | "status_page_components"> & {
    status_page_impact_by_severity: string | Partial<StatusPageImpactBySeverity>;
    status_page_components: string | StatusPageComponentMapping[];
  }
>;
