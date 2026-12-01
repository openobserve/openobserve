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

import { DateTime } from "luxon";
import type { SimilarIncident } from "@/services/incidents";
import type { TranslateFn } from "@/types/i18n";
import { similarFixOptionKey, type NextActionOption } from "./nextActions";
import { appliedMitigationOption } from "./recordRecovery";
import type {
  RespondArm,
  RespondChangeRow,
  RespondInput,
  RespondLayout,
  RespondMessage,
  RespondPanel,
  RespondPanelLayout,
} from "./respondRules.types";

const MINUTE_US = 60_000_000;
const JOINER_AGE = 5 * MINUTE_US;
const DEFAULT_UPDATE_INTERVAL_MINUTES = 30;

export const SIMILAR_DISPLAY_LIMIT = 3;

export const RESPOND_AREAS = {
  evidence: ["started", "impact", "cause", "changed"],
  action: ["next", "recovery"],
  record: ["timeline", "alerts", "similar"],
} as const;

const PANELS = [...RESPOND_AREAS.evidence, ...RESPOND_AREAS.action, ...RESPOND_AREAS.record];

export const HUMAN_STATE_EVENTS: ReadonlySet<string> = new Set([
  "FixApplied",
  "FixClaimed",
  "FixRetracted",
  "FixSuperseded",
  "RollbackObserved",
  "RecoveryVerified",
  "RecoveryFailed",
  "RecoveryRelapsed",
  "HomeRegionMoved",
]);

type MessageKey = RespondMessage["key"] extends infer Key
  ? Key extends `alerts.incidents.v2.respond.${infer Suffix}`
    ? Suffix
    : never
  : never;

export function respondMessage(
  key: MessageKey,
  values?: Omit<RespondMessage, "key">,
): RespondMessage {
  return { key: `alerts.incidents.v2.respond.${key}`, ...values };
}

export function formatRespondMessage(
  t: TranslateFn,
  message: RespondMessage,
  timezone: string,
): ReturnType<TranslateFn> {
  const params: Record<string, string | number> = {};
  for (const [key, value] of Object.entries(message.params ?? {})) {
    params[key] = typeof value === "object" ? formatRespondMessage(t, value, timezone) : value;
  }
  for (const [key, at] of Object.entries(message.times ?? {})) {
    params[key] = DateTime.fromMillis(at / 1_000, { zone: timezone }).toFormat("HH:mm");
  }
  return message.plural === undefined
    ? t(message.key, params)
    : t(message.key, params, message.plural);
}

export function respondArm(): RespondArm {
  try {
    return window.localStorage.getItem("o2_respond_arm") === "static" ? "static" : "dynamic";
  } catch {
    return "dynamic";
  }
}

export function isRespondLine(state: RespondPanelLayout["state"]): boolean {
  return state === "line" || state === "footer";
}

export function similarFixesAlreadyListed(
  incidents: readonly SimilarIncident[] | undefined,
  options: readonly NextActionOption[],
  reserveAppliedSlot = false,
) {
  const listed = incidents?.slice(0, SIMILAR_DISPLAY_LIMIT) ?? [];
  const facts = options.filter(
    (option, index) => option.tier !== 5 && (!reserveAppliedSlot || index !== 1),
  );
  return (
    listed.length > 0 &&
    listed.every(
      (incident) =>
        Boolean(incident.past_fix?.summary.trim()) &&
        Boolean(appliedMitigationOption(facts, similarFixOptionKey(incident))),
    )
  );
}

type RuleLayout = RespondLayout & { foldReasons: Set<RespondMessage> };

export function currentFailure(incident: {
  phase: RespondInput["incident"]["phase"] | "merged_away";
  fixApplied?: string;
  mitigatedAt?: number | null;
  notRecoveringAt?: number;
}): number | undefined {
  if (
    incident.phase === "open" &&
    incident.fixApplied &&
    typeof incident.mitigatedAt !== "number"
  ) {
    return incident.notRecoveringAt ?? undefined;
  }
  return undefined;
}

export function evaluate(input: RespondInput, options?: { arm?: RespondArm }): RespondLayout {
  const layout: RuleLayout = {
    foldReasons: new Set(),
    panels: {
      started: { state: "cut", held: false },
      impact: { state: "expanded", held: false },
      cause: { state: "fixed", held: false },
      changed: { state: "expanded", held: false },
      next: { state: "expanded", held: false },
      recovery: { state: "footer", held: false },
      timeline: { state: "expanded", held: false },
      alerts: { state: "line", held: false },
      similar: { state: "expanded", held: false },
    },
    phase: input.incident.phase,
    impactLens: "errors",
    timelineFilter: "all",
    staleInFreshnessSlot: false,
    structural: {
      started: true,
      changed: true,
      impact: true,
      cause: true,
      next: true,
      recovery: true,
      alerts: true,
      impactLens: true,
      headerChip: true,
      scopeRows: true,
      hideCauseLead: true,
      stakeholderUpdate: true,
      rollbackConfirmations: true,
      retract: true,
      phase: false,
      statusLine: false,
      staleInFreshnessSlot: false,
      changeCount: false,
    },
    hideCauseLead: false,
    impactFromDeclaration: false,
    changesHistorical: false,
    reviewOnLoad: false,
  };

  layout.panels.changed.summary = changeSummary(input.brief);
  for (const rule of RULES) rule(input, layout);
  if (options?.arm === "static") disableFolds(layout, input.incident.causeOff);
  applyOverrides(input, layout);
  showDeterioration(input, layout);
  const next = layout.panels.next;
  if (
    isRespondLine(next.state) &&
    next.reason?.key !== respondMessage("why.checkFailed").key &&
    next.reason?.key !== respondMessage("why.relapsed").key
  ) {
    next.reason = undefined;
  }
  const { foldReasons: _foldReasons, ...result } = layout;
  return result;
}

function changeSummary(brief: RespondInput["brief"]) {
  const missing =
    brief?.changeCoverage?.complete === false
      ? (brief.changeCoverage.missing ?? respondMessage("why.coverageMissing"))
      : undefined;
  const count = brief?.changes?.length;
  if (count === undefined) return missing;
  return missing
    ? respondMessage("summary.changesMissing", { params: { missing }, plural: count })
    : respondMessage("summary.changesChecked", { plural: count });
}

function setPanel(
  layout: RespondLayout,
  panel: RespondPanel,
  state: RespondPanelLayout["state"],
  reason?: RespondMessage,
) {
  layout.panels[panel].state = state;
  layout.panels[panel].reason = reason;
}

function foldPanel(layout: RuleLayout, panel: RespondPanel, reason: RespondMessage) {
  setPanel(layout, panel, "line", reason);
  layout.foldReasons.add(reason);
}

function r0StartedHere({ incident, startedSummary }: RespondInput, layout: RespondLayout) {
  const source = incident.startedFrom;
  if (!source) return;
  setPanel(layout, "started", source === "declared" ? "expanded" : "line");
  layout.panels.started.summary = startedSummary;
}

function r1ChooseAFix({ incident, defaultRecoveryCondition }: RespondInput, layout: RespondLayout) {
  if (incident.phase !== "open" || incident.fixApplied) return;
  setPanel(layout, "changed", "expanded");
  setPanel(layout, "next", "expanded");
  setPanel(layout, "recovery", "footer");
  layout.panels.recovery.summary = defaultRecoveryCondition;
}

function r2NoChanges({ brief }: RespondInput, layout: RuleLayout) {
  if (brief?.changeCoverage?.complete && brief.changes?.length === 0) {
    foldPanel(layout, "changed", respondMessage("why.noChanges"));
  }
}

function r3MissingCoverage({ brief }: RespondInput, layout: RuleLayout) {
  if (brief?.changeCoverage?.complete !== false) return;
  foldPanel(
    layout,
    "changed",
    brief.changeCoverage.missing ?? respondMessage("why.coverageMissing"),
  );
}

function r4ChangeArrives({ brief, overrides, viewer }: RespondInput, layout: RespondLayout) {
  const count = brief?.changesSinceOpen;
  const wasLine = viewer.changedWasLine ?? isRespondLine(layout.panels.changed.state);
  if (!count || overrides.changed === "expanded" || (!wasLine && overrides.changed !== "line"))
    return;
  const reason = respondMessage("why.newChanges", { plural: count });
  if (overrides.changed === "line" && !isRespondLine(layout.panels.changed.state)) {
    layout.panels.changed.reason = reason;
  } else {
    setPanel(layout, "changed", "line", reason);
  }
}

function r5FixApplied(input: RespondInput, layout: RuleLayout) {
  const { incident, timeline, viewer } = input;
  if (!incident.fixApplied || incident.phase === "resolved") return;
  setPanel(layout, "changed", "expanded");
  const at = timeline?.appliedAt;
  setPanel(layout, "next", "line");
  setPanel(layout, "recovery", "expanded");
  if (at !== undefined && timeline?.appliedBy) {
    const target = timeline.appliedSummary ?? timeline.appliedTarget;
    layout.panels.next.summary = respondMessage(
      target ? "summary.targetAppliedBy" : "summary.appliedBy",
      { params: { by: timeline.appliedBy, target: target ?? "" }, times: { time: at } },
    );
  }
  if (
    incident.phase === "open" &&
    timeline?.retractEligible &&
    (viewer.admin || viewer.role === "lead" || (viewer.id && viewer.id === timeline.appliedBy))
  ) {
    layout.retract = {
      touchDescription: viewer.width === "phone" ? respondMessage("retractConsequence") : undefined,
    };
  }
}

function r6FailedCheck({ incident }: RespondInput, layout: RespondLayout) {
  const relapse = incident.relapsedAt;
  const failure = currentFailure(incident);
  const at = relapse ?? failure;
  if (at === undefined) return;
  if (relapse !== undefined) layout.phase = "open";
  setPanel(
    layout,
    "next",
    "expanded",
    respondMessage(relapse === undefined ? "why.checkFailed" : "why.relapsed", {
      times: { time: at },
    }),
  );
  setPanel(layout, "recovery", "expanded");
  setPanel(layout, "changed", "expanded");
  layout.retract = undefined;
}

function r7DisprovedByPerson({ timeline }: RespondInput, layout: RuleLayout) {
  const verdict = timeline?.disprovedChangeLead;
  if (!verdict) return;
  foldPanel(
    layout,
    "changed",
    verdict.by
      ? respondMessage("why.ruledOutBy", { params: { by: verdict.by } })
      : respondMessage("why.ruledOut"),
  );
}

function r8Traffic({ brief }: RespondInput, layout: RespondLayout) {
  const ratio = brief?.trafficRatio;
  if (ratio === undefined || !(ratio >= 2)) return;
  layout.impactLens = "traffic";
  layout.panels.impact.reason = respondMessage("why.traffic", { params: { ratio } });
}

function r9Dependency({ brief }: RespondInput, layout: RespondLayout) {
  if (
    layout.impactLens === "traffic" ||
    brief?.topEdgeErrorShare === undefined ||
    !(brief.topEdgeErrorShare > 0.5) ||
    !brief.topEdgeName
  )
    return;
  layout.impactLens = "dependency";
  layout.panels.impact.reason = respondMessage("why.dependency", {
    params: { edge: brief.topEdgeName },
  });
}

function r10MissingData({ incident }: RespondInput, layout: RespondLayout) {
  if (incident.impactDataMissing) {
    layout.panels.impact.reason = respondMessage("why.dataMissing");
    layout.panels.impact.deterioration = respondMessage("summary.impactMissing");
    layout.panels.impact.tone = "warning";
  }
  if (incident.recovery === "nodata") {
    layout.panels.recovery.reason = respondMessage("why.dataMissing");
  }
}

function r11RecoveryPerScope({ incident }: RespondInput, layout: RespondLayout) {
  if (incident.scopes !== undefined && incident.scopes >= 2) layout.scopeRows = incident.scopes;
}

function r12Cause({ incident }: RespondInput, layout: RespondLayout) {
  setPanel(layout, "cause", incident.causeOff ? "line" : "fixed");
  if (incident.causeOff) layout.panels.cause.summary = respondMessage("cause.state.off");
}

function r13Mitigated({ incident, timeline }: RespondInput, layout: RespondLayout) {
  if (layout.phase !== "mitigated") return;
  layout.resolvePrimary = incident.recovery === "held" ? "filled" : "outline";
  layout.changesHistorical = true;
  if (!timeline?.disprovedChangeLead) setPanel(layout, "changed", "expanded");
  if (layout.panels.next.state === "expanded") setPanel(layout, "next", "line");
  setPanel(
    layout,
    "recovery",
    incident.recovery === "held" ? "line" : "expanded",
    layout.panels.recovery.reason,
  );
}

function r14Resolved({ incident }: RespondInput, layout: RuleLayout) {
  if (layout.phase !== "resolved") return;
  const reason = respondMessage("why.resolved");
  for (const panel of ["changed", "next", "recovery"] as const) {
    const existing = layout.panels[panel].reason;
    if (existing && panel !== "next") setPanel(layout, panel, "line", existing);
    else foldPanel(layout, panel, reason);
  }
  layout.reviewOnLoad = incident.reviewDue === true;
}

function r15Duplicates({ brief }: RespondInput, layout: RespondLayout) {
  const ids = brief?.possibleDuplicates;
  if (!ids?.length) return;
  layout.headerChip = { ids };
  setPanel(layout, "alerts", "expanded", respondMessage("why.duplicates", { plural: ids.length }));
}

function r16HumanTimeline({ viewer, incident, now }: RespondInput, layout: RespondLayout) {
  if (viewer.role === "other" && now - incident.createdAt > JOINER_AGE) {
    layout.timelineFilter = "human";
  }
}

function r17ConfirmSupersede(input: RespondInput, layout: RespondLayout) {
  const { incident, timeline, viewer } = input;
  if (
    incident.phase === "open" &&
    incident.fixApplied &&
    currentFailure(incident) === undefined &&
    incident.relapsedAt === undefined &&
    timeline?.supersedeWindowOpen &&
    viewer.id &&
    timeline.appliedBy &&
    viewer.id !== timeline.appliedBy
  ) {
    layout.supersedeAttemptId = incident.fixApplied;
  }
}

function r18DeduplicateCauseLead({ brief }: RespondInput, layout: RespondLayout) {
  layout.hideCauseLead = brief?.causeLeadsAlreadyShown === true;
}

function r19SimilarFixes({ brief, overrides }: RespondInput, layout: RuleLayout) {
  const count = brief?.similarCount;
  if (count === 0) return;
  if (count) layout.panels.similar.summary = respondMessage("similar.count", { plural: count });
  const nextIsLine = overrides.next
    ? overrides.next === "line"
    : isRespondLine(layout.panels.next.state);
  if (!brief?.similarFixesAllListed || nextIsLine) return;
  const reason =
    count === undefined
      ? respondMessage("why.fixesListed")
      : respondMessage("why.similarFixes", { plural: count });
  foldPanel(layout, "similar", reason);
  layout.panels.similar.summary = reason;
}

function r20StakeholderUpdate(input: RespondInput, layout: RespondLayout) {
  const {
    incident,
    timeline,
    now,
    stakeholderIntervalMinutes = DEFAULT_UPDATE_INTERVAL_MINUTES,
  } = input;
  const last = timeline?.lastStakeholderUpdateAt;
  const phaseAt = timeline?.phaseChangedAt;
  const minutes = last === undefined ? undefined : Math.floor((now - last) / MINUTE_US);
  const recipient = incident.commsOwner ?? incident.lead;
  if (minutes !== undefined && minutes >= stakeholderIntervalMinutes) {
    layout.stakeholderUpdate = {
      reason: respondMessage("why.lastUpdate", { params: { minutes } }),
      recipient,
    };
  } else if (phaseAt !== undefined && (last === undefined || phaseAt > last)) {
    layout.stakeholderUpdate = { reason: respondMessage("why.phaseChanged"), recipient };
  }
}

function r21DeclaredNoAlert({ brief }: RespondInput, layout: RespondLayout) {
  if (!brief?.declaredNoAlert) return;
  layout.impactFromDeclaration = true;
  setPanel(layout, "alerts", "line");
  layout.panels.alerts.summary = respondMessage("summary.noAlerts");
}

function r22ObservedRollback(
  { brief, incident, timeline, optionTargets }: RespondInput,
  layout: RespondLayout,
) {
  if (!optionTargets?.length) return;
  const observations = [
    ...observedRollbacks(brief),
    ...(brief?.rollbackObserved ? [brief.rollbackObserved] : []),
  ].sort((a, b) => b.at - a.at);
  let newest: number | undefined;
  const confirmations: NonNullable<RespondLayout["rollbackConfirmations"]>[number][] = [];
  for (const option of optionTargets) {
    const observed = observations.find(
      (item) =>
        option.service === item.target &&
        option.ref === item.ref &&
        option.env === item.env &&
        option.region === item.region,
    );
    if (!observed) continue;
    const sameFix = Boolean(
      incident.fixApplied &&
      (timeline?.appliedOptionKey
        ? timeline.appliedOptionKey === option.key
        : timeline?.appliedTarget === observed.target &&
          (!timeline.appliedRef || timeline.appliedRef === observed.ref)),
    );
    if (!sameFix) newest = Math.max(newest ?? observed.at, observed.at);
    confirmations.push({
      at: observed.at,
      target: observed.target,
      ref: observed.ref,
      optionKey: option.key,
      restartCheck:
        sameFix && (timeline?.appliedAt === undefined || observed.at > timeline.appliedAt),
    });
  }
  if (!confirmations.length) return;
  layout.rollbackConfirmations = confirmations;
  if (layout.phase === "resolved") return;
  if (
    newest !== undefined &&
    currentFailure(incident) === undefined &&
    incident.relapsedAt === undefined
  ) {
    layout.panels.next.reason = respondMessage("why.rollbackObserved", { times: { time: newest } });
  }
}

function observedRollbacks(brief: RespondInput["brief"]) {
  if (!brief?.changes || brief.onsetAt === undefined) return [];
  const onset = brief.onsetAt;
  const rollouts = brief.changes.filter(
    (row) => row.kind === "deploy" || row.kind === "rollback" || row.kind === "redeploy",
  );
  const observed: RespondChangeRow[] = [];
  for (const row of rollouts) {
    if (!row.ref || row.atUs <= onset) continue;
    const sameTarget = (other: RespondChangeRow) =>
      other.service === row.service && other.env === row.env && other.region === row.region;
    if (rollouts.some((other) => other.atUs > row.atUs && sameTarget(other))) continue;
    if (
      row.kind === "rollback" ||
      (row.fromRef &&
        rollouts.some(
          (other) =>
            other.atUs < row.atUs &&
            sameTarget(other) &&
            other.ref === row.fromRef &&
            other.fromRef === row.ref,
        ))
    ) {
      observed.push(row);
    }
  }
  return observed.map((row) => ({
    at: row.atUs,
    target: row.service,
    ref: row.ref,
    env: row.env,
    region: row.region,
  }));
}

const RULES = [
  r0StartedHere,
  r1ChooseAFix,
  r2NoChanges,
  r3MissingCoverage,
  r4ChangeArrives,
  r5FixApplied,
  r6FailedCheck,
  r7DisprovedByPerson,
  r8Traffic,
  r9Dependency,
  r10MissingData,
  r11RecoveryPerScope,
  r12Cause,
  r13Mitigated,
  r14Resolved,
  r15Duplicates,
  r16HumanTimeline,
  r17ConfirmSupersede,
  r18DeduplicateCauseLead,
  r19SimilarFixes,
  r20StakeholderUpdate,
  r21DeclaredNoAlert,
  r22ObservedRollback,
] as const;

function disableFolds({ panels, foldReasons }: RuleLayout, causeOff = false) {
  for (const panel of PANELS) {
    const current = panels[panel];
    if (panel === "started" || (panel === "cause" && causeOff) || !isRespondLine(current.state)) {
      continue;
    }
    current.state = "expanded";
    if (current.reason && foldReasons.has(current.reason)) current.reason = undefined;
  }
}

function applyOverrides(input: RespondInput, layout: RespondLayout) {
  for (const panel of PANELS) {
    const rule = layout.panels[panel];
    if (rule.state === "cut" || panel === "timeline") continue;
    const choice = input.showAll ? "expanded" : input.overrides[panel];
    const ruleState = isRespondLine(rule.state) ? "line" : "expanded";
    if (!choice || choice === ruleState) continue;
    const reason =
      rule.reason?.key === respondMessage("why.newChanges").key && choice === "line"
        ? rule.reason
        : undefined;
    layout.panels[panel] = { ...rule, state: choice, held: true, reason };
  }
}

function showDeterioration(input: RespondInput, layout: RespondLayout) {
  const { incident, stale } = input;
  const failure = currentFailure(incident);
  const relapse = incident.relapsedAt;
  const { recovery } = layout.panels;
  const state = incident.recovery ?? "none";
  recovery.summary = recoverySummary(incident) ?? recovery.summary;

  if (relapse !== undefined || failure !== undefined || state === "bad") {
    recovery.tone = "danger";
    recovery.deterioration =
      relapse !== undefined
        ? respondMessage("why.relapsed", { times: { time: relapse } })
        : incident.recoveryValue
          ? respondMessage("summary.notRecoveringValue", {
              params: { value: incident.recoveryValue },
            })
          : respondMessage("recovery.bad");
    layout.panels.next.deterioration =
      relapse !== undefined
        ? recovery.deterioration
        : failure !== undefined
          ? respondMessage("why.checkFailed", { times: { time: failure } })
          : recovery.deterioration;
    layout.panels.next.tone = "danger";
  } else if (
    state === "nodata" ||
    state === "low" ||
    state === "incomplete" ||
    state === "expired"
  ) {
    recovery.tone = "warning";
    recovery.deterioration = recovery.summary;
  }

  if (relapse !== undefined) {
    layout.statusLine = {
      kind: "relapse",
      tone: "danger",
      message: respondMessage("status.relapse", { times: { time: relapse } }),
    };
  } else if (failure !== undefined) {
    layout.statusLine = {
      kind: "notRecovering",
      tone: "danger",
      message: respondMessage("status.notRecovering", { times: { time: failure } }),
    };
  }
  const recoveryLine = recoveryStatus(incident);
  layout.recoveryNotice =
    recoveryLine ??
    (state === "expired"
      ? { kind: "recovery", tone: "warning", message: respondMessage("recovery.expired") }
      : undefined);
  if (layout.statusLine) {
    layout.staleInFreshnessSlot = stale === true;
  } else if (stale) {
    layout.statusLine = { kind: "stale", tone: "warning", message: respondMessage("status.stale") };
  } else {
    layout.statusLine = recoveryLine ?? incidentNotice(incident);
    layout.structural.statusLine = layout.statusLine?.kind === "downtime";
  }
}

function recoverySummary(incident: RespondInput["incident"]) {
  const state = incident.recovery ?? "none";
  if (state === "none" && incident.phase !== "resolved") return;
  if (incident.phase === "resolved") {
    if (state === "checking" || state === "watch") return respondMessage("recovery.notVerified");
    if (state === "verified" && incident.monitoringEndsAt !== undefined) {
      return respondMessage("recovery.monitoring", { times: { time: incident.monitoringEndsAt } });
    }
  }
  return respondMessage(`recovery.${state}`);
}

function recoveryStatus(incident: RespondInput["incident"]): RespondLayout["statusLine"] {
  switch (incident.recovery) {
    case "nodata":
      return { kind: "recovery", tone: "warning", message: respondMessage("status.noData") };
    case "low":
      return { kind: "recovery", tone: "warning", message: respondMessage("status.low") };
    case "incomplete":
      return { kind: "recovery", tone: "warning", message: respondMessage("recovery.incomplete") };
    case "verified":
      if (incident.verifiedAt !== undefined && incident.monitoringEndsAt !== undefined) {
        return {
          kind: "recovery",
          tone: "neutral",
          message: respondMessage("status.verified", {
            times: { verified: incident.verifiedAt, ends: incident.monitoringEndsAt },
          }),
        };
      }
      return;
    default:
      return;
  }
}

function incidentNotice(incident: RespondInput["incident"]): RespondLayout["statusLine"] {
  if (incident.downtimeId) {
    return {
      kind: "downtime",
      tone: "neutral",
      downtimeId: incident.downtimeId,
      message: respondMessage("status.downtime"),
    };
  }
  if (incident.analysisOff) {
    return {
      kind: "analysisOff",
      tone: "neutral",
      message: respondMessage(`status.analysisOff.${incident.analysisOff}`),
    };
  }
  return undefined;
}
