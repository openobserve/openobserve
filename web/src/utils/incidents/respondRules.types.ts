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

import type { IncidentLayout } from "@/components/incidents/incidentLayout";
import type { I18nKey } from "@/types/i18n";

import type { NextActionOption, RollbackOptionTarget } from "./nextActions";
import type { RespondCauseCard } from "./respondCause";

export type RespondArm = "dynamic" | "static";
export type RespondPhase = "open" | "mitigated" | "resolved";
export type RespondPanel =
  | "started"
  | "impact"
  | "cause"
  | "changed"
  | "next"
  | "recovery"
  | "timeline"
  | "similar"
  | "alerts";

export type RecoveryState =
  | "none"
  | "checking"
  | "watch"
  | "bad"
  | "nodata"
  | "low"
  | "incomplete"
  | "expired"
  | "held"
  | "verified";

export interface RespondMessage {
  key: Extract<I18nKey, `alerts.incidents.v2.respond.${string}`>;
  params?: Record<string, string | number | RespondMessage>;
  times?: Record<string, number>;
  plural?: number;
}

export interface RespondChangeRow {
  atUs: number;
  onsetRelation: "before" | "about" | "after";
  kind: "deploy" | "rollback" | "redeploy" | "config" | "flag" | "infra" | "schema" | "other";
  ref?: string;
  fromRef?: string;
  service: string;
  env?: string;
  region?: string;
}

export interface RespondInput {
  incident: {
    phase: RespondPhase;
    createdAt: number;
    startedFrom?: "declared" | "alert";
    fixApplied?: string;
    notRecoveringAt?: number;
    mitigatedAt?: number | null;
    relapsedAt?: number;
    scopes?: number;
    recovery?: RecoveryState;
    recoveryValue?: string;
    verifiedAt?: number;
    monitoringEndsAt?: number;
    impactDataMissing?: boolean;
    reviewDue?: boolean;
    commsOwner?: string;
    lead?: string;
    downtimeId?: string;
    causeOff?: boolean;
    analysisOff?: "quota_exceeded" | "rca_disabled" | "ai_unavailable";
  };
  brief?: {
    changes?: readonly RespondChangeRow[];
    onsetAt?: number;
    changeCoverage?: { complete: boolean; missing?: RespondMessage };
    changesSinceOpen?: number;
    declaredNoAlert?: boolean;
    trafficRatio?: number;
    topEdgeErrorShare?: number;
    topEdgeName?: string;
    possibleDuplicates?: readonly string[];
    similarFixesAllListed?: boolean;
    similarCount?: number;
    causeLeadsAlreadyShown?: boolean;
    rollbackObserved?: { at: number; target: string; ref?: string; env?: string; region?: string };
  };
  timeline?: {
    disprovedChangeLead?: { by?: string };
    lastStakeholderUpdateAt?: number;
    phaseChangedAt?: number;
    appliedBy?: string;
    appliedAt?: number;
    appliedTarget?: string;
    appliedRef?: string;
    appliedOptionKey?: string;
    appliedSummary?: string;
    supersedeWindowOpen?: boolean;
    retractEligible?: boolean;
  };
  viewer: {
    role: "owner" | "on_call" | "lead" | "other";
    width: "desktop" | "phone";
    id?: string;
    admin?: boolean;
    changedWasLine?: boolean;
  };
  optionTargets?: readonly RollbackOptionTarget[];
  startedSummary?: RespondMessage;
  defaultRecoveryCondition?: RespondMessage;
  overrides: IncidentLayout;
  showAll?: boolean;
  stale?: boolean;
  now: number;
  stakeholderIntervalMinutes?: number;
}

export interface RespondPanelLayout {
  state: "expanded" | "line" | "cut" | "fixed" | "footer";
  reason?: RespondMessage;
  held: boolean;
  tone?: "danger" | "warning" | "info" | "success";
  summary?: RespondMessage;
  deterioration?: RespondMessage;
}

export type RespondChange =
  | RespondPanel
  | "impactLens"
  | "headerChip"
  | "scopeRows"
  | "hideCauseLead"
  | "stakeholderUpdate"
  | "nextOptions"
  | "rollbackConfirmations"
  | "retract"
  | "phase"
  | "statusLine"
  | "staleInFreshnessSlot"
  | "changeCount";

export interface RespondStatusLine {
  kind: "relapse" | "notRecovering" | "stale" | "recovery" | "downtime" | "analysisOff";
  downtimeId?: string;
  tone: "danger" | "warning" | "neutral";
  message: RespondMessage;
}

export interface RespondLayout {
  panels: Record<RespondPanel, RespondPanelLayout>;
  phase: RespondPhase;
  impactLens: "errors" | "traffic" | "dependency";
  timelineFilter: "all" | "human";
  headerChip?: { ids: readonly string[] };
  statusLine?: RespondStatusLine;
  recoveryNotice?: RespondStatusLine;
  staleInFreshnessSlot: boolean;
  structural: Partial<Record<RespondChange, boolean>>;
  scopeRows?: number;
  hideCauseLead: boolean;
  impactFromDeclaration: boolean;
  changesHistorical: boolean;
  reviewOnLoad: boolean;
  resolvePrimary?: "outline" | "filled";
  supersedeAttemptId?: string;
  stakeholderUpdate?: { reason: RespondMessage; recipient?: string };
  causeCard?: RespondCauseCard;
  nextOptions?: readonly NextActionOption[];
  rollbackConfirmations?: readonly {
    at: number;
    target: string;
    ref?: string;
    optionKey: string;
    restartCheck: boolean;
  }[];
  retract?: { touchDescription?: RespondMessage };
}
