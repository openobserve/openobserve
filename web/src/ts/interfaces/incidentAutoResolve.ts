import type {
  AutoResolveApprover,
  AutoResolveRunState,
  AutoResolveVerdict,
} from "@/services/autoresolve";
import type { ResolutionCause } from "./oncall";

export type IncidentPlatformVerdict =
  | "checking"
  | "verified"
  | "held"
  | "not_recovering"
  | "worse"
  | "relapsed"
  | "expired"
  | "unverified"
  | "no_signal"
  | "superseded"
  | "cancelled"
  | "retracted";

export type IncidentCauseSource = "person" | "ai_verdict" | "autoresolve_confirmed";

export interface IncidentSuggestedCause {
  class: ResolutionCause;
  text: string;
  run_id: string;
  revision: number;
  band: "medium" | "high";
}

export interface IncidentResolveDraft {
  suggested_cause: IncidentSuggestedCause | null;
  impact_window: { start_us: number; end_us: number } | null;
  fix_summary: {
    attempt_id: string;
    summary: string;
    source: "autoresolve" | "person";
    approved_by: string | null;
    held_at_us: number | null;
  } | null;
  required_fields: { key: string; label: string }[];
}

export interface IncidentFixProvenance {
  source: "autoresolve";
  run_id: string;
  revision: number;
  option_id: string;
  executor: string;
}

export interface IncidentOmittedSignal {
  alert_id: string;
  name: string;
  reason: "no_read_access" | "over_cap" | "over_budget";
}

export interface IncidentAutoResolveFacts {
  platform_verdict?: IncidentPlatformVerdict | null;
  platform_verdict_at_us?: number | null;
  attempt_id?: string | null;
  agent_verdict?: AutoResolveVerdict | null;
  in_flight_steps?: number;
  suggested_cause?: IncidentSuggestedCause | null;
}

export interface IncidentApprovalConfirmation {
  confirm_supersede_attempt_id?: string;
  take_ownership?: boolean;
}

export interface IncidentApprovalAttempt {
  attempt_id: string;
  kind: string | null;
  summary: string | null;
  recorded_by: string | null;
  recorded_at_us: number | null;
  check_state: string | null;
}

export type IncidentApprovalRefusal =
  | { reason: "needs_ownership" }
  | { reason: "supersede"; current_attempt: IncidentApprovalAttempt | null }
  | { reason: "forbidden"; missing?: string; approvers: AutoResolveApprover[] }
  | { reason: "other" };

export type RecoveryPromptReason =
  | "agent_check_missing"
  | "agent_check_worse"
  | "worse_latched"
  | "coverage_incomplete"
  | "required_fields"
  | "recent_person_act"
  | "setting_off"
  | "fix_running"
  | "revision_changed";

export interface IncidentAutoResolveEvents {
  AutoResolveStarted: { run_id: string; trigger: "person" | "alert" | "incident" };
  AutoResolveApproved: { run_id: string; revision: number; option_id: string; by: string };
  AutoResolveApplying: { run_id: string; revision: number; step_id: string; title: string };
  AutoResolveEnded: { run_id: string; state: AutoResolveRunState; reason?: string };
  AutoResolveVerdict: { run_id: string; attempt_id: string; verdict: IncidentPlatformVerdict };
  RecoveryWorse: {
    transition_id: string;
    check_id: string;
    attempt_id: string;
    generation: number;
  };
  AutoResolveLaterStepFailed: { attempt_id: string; step_id: string; message: string };
  AutoResolveLateResult: {
    run_id: string;
    step_id: string;
    outcome: "done" | "failed" | "outcome_unknown";
  };
}
