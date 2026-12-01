export interface FieldOption {
  id: string;
  label: string;
  archived: boolean;
}

export interface FieldDef {
  id: string;
  key: string;
  label: string;
  kind: "single_select" | "multi_select" | "text" | "number" | "link";
  options: FieldOption[];
  required_at: "never" | "declare" | "resolve";
  export_to_stream: boolean;
  position: number;
  archived_at?: number | null;
}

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

export interface FieldValue {
  key: string;
  label: string;
  kind: FieldDef["kind"];
  text?: string | null;
  num?: number | null;
  option_ids?: string[] | null;
  archived: boolean;
}

export interface IncidentFieldView {
  incident_type?: Pick<IncidentType, "id" | "name"> | null;
  fields?: FieldValue[];
}

export interface FieldValueInput {
  field_key: string;
  value: string | string[] | number | null;
}

export interface IncidentFieldLimits {
  fields: number;
  types: number;
}

export interface IncidentFieldsResponse {
  fields: FieldDef[];
  limits: IncidentFieldLimits;
}

export interface IncidentTypesResponse {
  types: IncidentType[];
  limits: IncidentFieldLimits;
}

export type StatusPageImpact = "none" | "degraded" | "partial_outage" | "major_outage";

export interface StatusPost {
  id: string;
  page_id: string;
  page_name?: string | null;
  notice_id: string;
  mode: "ask" | "auto";
  state: "active" | "verifying" | "resolved" | "detached";
  resolve_rule?: string | null;
  override_reason?: string | null;
  created_by: string;
  created_at: number;
  updated_at: number;
}

export interface NoticeAdminView {
  title?: string;
  body?: string;
  impact?: number | StatusPageImpact;
  component_ids?: string[];
}

export interface StatusPageState {
  post?: StatusPost | null;
  notice?: NoticeAdminView | null;
  page_removed: boolean;
  configured: boolean;
}

export interface StatusPagePreview {
  page_id: string;
  components: { id: string; name: string }[];
  impact: StatusPageImpact;
  title: string;
  body: string;
}

export interface StatusPagePublishInput {
  page_id?: string;
  component_ids: string[];
  impact: StatusPageImpact;
  title: string;
  body: string;
}

export type IncidentGrade = "bullseye" | "on_target" | "miss" | "far" | "excluded" | "ungraded";
export type RunGradeSource = "person" | "judge" | "none";

export interface RunGrade {
  grade: IncidentGrade;
  score?: number | null;
  source: RunGradeSource;
  judge_reason?: string | null;
  coverage_complete: boolean;
  blind_spots: number;
}

interface AccuracySeries {
  n: number;
  hit_rate?: number | null;
  mean_score?: number | null;
}

export interface AiAccuracy {
  runs: number;
  graded: number;
  by_source: { person: number; judge: number };
  excluded: { cannot_tell: number; disputed: number };
  legacy_person: number;
  headline: AccuracySeries;
  judge_series: AccuracySeries;
  by_band: (AccuracySeries & {
    band: "low" | "medium" | "high" | null;
    source: Exclude<RunGradeSource, "none">;
  })[];
  by_coverage: {
    complete: boolean;
    source: Exclude<RunGradeSource, "none">;
    n: number;
    mean_score?: number | null;
  }[];
  trend: {
    week: number;
    source: Exclude<RunGradeSource, "none">;
    n: number;
    mean_score?: number | null;
  }[];
}
