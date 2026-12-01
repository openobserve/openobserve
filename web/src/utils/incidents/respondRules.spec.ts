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

import { describe, expect, it, vi } from "vitest";
import type { SimilarIncident } from "@/services/incidents";
import { gt } from "@/types/i18n";
import { rankNextActions } from "./nextActions";
import {
  evaluate,
  formatRespondMessage,
  HUMAN_STATE_EVENTS,
  RESPOND_AREAS,
  respondArm,
  respondMessage,
  similarFixesAlreadyListed,
} from "./respondRules";
import type {
  RespondChangeRow,
  RespondInput,
  RespondLayout,
  RespondMessage,
} from "./respondRules.types";

const MINUTE = 60_000_000;
const AT = Date.parse("2026-11-30T14:18:00Z") * 1_000;
const incident: RespondInput["incident"] = { phase: "open", createdAt: AT };
const viewer: RespondInput["viewer"] = { role: "other", width: "desktop" };
const applied = { ...incident, fixApplied: "attempt-1" };
const noChanges = { changes: [], changeCoverage: { complete: true } };
const missing = respondMessage("why.deploysMissingFor", { params: { service: "checkout" } });
const rollback = { at: AT - 10 * MINUTE, target: "orders-api", ref: "v1" };
const change: RespondChangeRow = {
  atUs: AT - 20 * MINUTE,
  onsetRelation: "about",
  kind: "deploy",
  fromRef: "v1",
  ref: "v2",
  service: "orders-api",
};
const optionTarget = { key: "rollback-orders-v1", service: "orders-api", ref: "v1" };
const withFix = {
  incident: applied,
  timeline: { appliedBy: "Priya", appliedAt: AT - 12 * MINUTE },
};

function rules(fields: Partial<RespondInput> = {}, arm?: "dynamic" | "static") {
  return evaluate(
    { incident, viewer, overrides: {}, now: AT, optionTargets: [optionTarget], ...fields },
    { arm },
  );
}

function label(message: RespondMessage | undefined) {
  return message && formatRespondMessage(gt, message, "UTC");
}

describe("Similar incidents", () => {
  const first: SimilarIncident = {
    incident_id: "previous-1",
    title: "Checkout errors",
    first_alert_at: AT - 50 * MINUTE,
    kind: "similar",
    status: "resolved",
    score: 0.6,
    reasons: ["same_fingerprint"],
    past_fix: { summary: "Fail over checkout", kind: "failover", verified: true, at: AT - MINUTE },
  };
  const second: SimilarIncident = {
    ...first,
    incident_id: "previous-2",
    past_fix: { summary: "Scale checkout", kind: "scale", verified: true, at: AT - MINUTE },
  };
  const options = rankNextActions({
    changes: [],
    affectedServices: [],
    similar: [first, second],
  });

  it("shows the line only when each listed incident has a fix in Next action", () => {
    const incidents = [first, second];
    const withOptions = (nextOptions: typeof options, similar = incidents) =>
      rules({
        brief: {
          similarCount: similar.length,
          similarFixesAllListed: similarFixesAlreadyListed(similar, nextOptions),
        },
      }).panels.similar;

    const line = withOptions(options);
    expect(line.state).toBe("line");
    expect(label(line.summary)).toBe("2 similar · fixes listed above");
    expect(withOptions(options.slice(0, 1)).state).toBe("expanded");
    expect(withOptions(options, [first, { ...second, past_fix: undefined }]).state).toBe(
      "expanded",
    );
    expect(similarFixesAlreadyListed(incidents, options, true)).toBe(false);
    expect(
      rules({
        ...withFix,
        brief: { similarCount: 2, similarFixesAllListed: true },
      }).panels.similar.state,
    ).toBe("expanded");
  });
});

const ruleCases: [string, () => void][] = [
  [
    "The artifact that started it is the shared reference; a rule fold would hide what everyone points at",
    () => {
      expect(
        rules({ incident: { ...applied, startedFrom: "declared" } }).panels.started.state,
      ).toBe("expanded");
      expect(rules({ incident: { ...applied, startedFrom: "alert" } }).panels.started.state).toBe(
        "line",
      );
      expect(rules().panels.started.state).toBe("cut");
    },
  ],
  [
    "Before a fix, the reader needs impact, cause and changes to choose one",
    () => {
      expect(rules().panels).toMatchObject({
        impact: { state: "expanded" },
        changed: { state: "expanded" },
        next: { state: "expanded" },
        recovery: { state: "footer" },
      });
      expect(rules(withFix).panels.recovery.state).toBe("expanded");
    },
  ],
  [
    "An empty lane costs attention and holds nothing",
    () => {
      expect(label(rules({ brief: noChanges }).panels.changed.reason)).toBe(
        "No changes 2h before errors began",
      );
      expect(rules({ brief: { changes: [] } }).panels.changed.state).toBe("expanded");
      expect(rules({ brief: { ...noChanges, changes: [change] } }).panels.changed.state).toBe(
        "expanded",
      );
    },
  ],
  [
    'Missing coverage must never read as "no changes"',
    () => {
      expect(
        rules({ brief: { changeCoverage: { complete: false, missing } } }).panels.changed,
      ).toMatchObject({ state: "line", reason: missing });
      expect(
        rules({ brief: { ...noChanges, changes: [change] } }).panels.changed.reason,
      ).toBeUndefined();
    },
  ],
  [
    "Expanding would move targets under the reader (G2); the count still tells",
    () => {
      const brief = { changes: [change], changesSinceOpen: 1 };
      expect(
        rules({ brief, viewer: { ...viewer, changedWasLine: true } }).panels.changed,
      ).toMatchObject({
        state: "line",
        reason: respondMessage("why.newChanges", { plural: 1 }),
      });
      expect(rules({ brief }).panels.changed.state).toBe("expanded");
      expect(
        rules({
          brief: { ...brief, changesSinceOpen: 0 },
          viewer: { ...viewer, changedWasLine: true },
        }).panels.changed.reason,
      ).toBeUndefined();
    },
  ],
  [
    'After a record the question becomes "is it working?", so Recovery takes the column',
    () => {
      expect(rules(withFix).panels).toMatchObject({
        next: {
          state: "line",
          reason: undefined,
        },
        recovery: { state: "expanded" },
      });
      expect(rules({ timeline: withFix.timeline }).panels.next.state).toBe("expanded");
    },
  ],
  [
    "A failed check makes the next option the task again; a running streak already shows the fix took effect",
    () => {
      expect(rules({ incident: { ...applied, notRecoveringAt: AT } }).panels.next).toMatchObject({
        state: "expanded",
        reason: respondMessage("why.checkFailed", { times: { time: AT } }),
      });
      expect(rules({ incident: { ...incident, notRecoveringAt: AT } }).statusLine).toBeUndefined();
      expect(
        rules({ incident: { ...applied, recovery: "watch" }, now: AT + 200 * MINUTE }).panels.next
          .state,
      ).toBe("line");
    },
  ],
  [
    `Only a person's verdict on that change rules it out; "the run was wrong" says nothing about one change, and a rollback that does not recover may not have reverted state`,
    () => {
      expect(
        label(rules({ timeline: { disprovedChangeLead: { by: "Priya" } } }).panels.changed.reason),
      ).toBe("Ruled out by Priya");
      expect(
        rules({
          incident: { ...applied, notRecoveringAt: AT },
          brief: { rollbackObserved: rollback },
        }).panels.changed.state,
      ).toBe("expanded");
    },
  ],
  [
    "Tunable; default 2×; basis to be measured in the 7.6 item 1 replay (S6 does not depend on it)",
    () => {
      expect(
        rules({ brief: { trafficRatio: 2, topEdgeErrorShare: 0.9, topEdgeName: "orders-db" } })
          .impactLens,
      ).toBe("traffic");
      expect(rules({ brief: { trafficRatio: 1.99 } }).impactLens).toBe("errors");
    },
  ],
  [
    "More than 50% is a strict majority: that edge carries more errors than all others together; exactly 50% does not (M110)",
    () => {
      expect(
        rules({ brief: { topEdgeErrorShare: 0.5001, topEdgeName: "orders-db" } }).impactLens,
      ).toBe("dependency");
      expect(
        rules({ brief: { topEdgeErrorShare: 0.5, topEdgeName: "orders-db" } }).impactLens,
      ).toBe("errors");
      expect(rules({ brief: { topEdgeErrorShare: 0.9 } }).impactLens).toBe("errors");
    },
  ],
  [
    "Missing data must never read as zero (HF8), and one source's gap says nothing about another's",
    () => {
      const noData = rules({ incident: { ...applied, recovery: "nodata" } });
      expect(label(noData.panels.recovery.deterioration)).toBe("No data · recovery not verified");
      expect(noData.panels.impact.tone).toBeUndefined();
      const missingImpact = rules({ incident: { ...incident, impactDataMissing: true } });
      expect(label(missingImpact.panels.impact.deterioration)).toBe("Not measured: data missing");
      expect(missingImpact.panels.recovery.tone).toBeUndefined();
    },
  ],
  [
    "One region's recovery says nothing about another's",
    () => {
      expect(rules({ incident: { ...applied, scopes: 2 } }).scopeRows).toBe(2);
      expect(rules({ incident: { ...applied, scopes: 1 } }).scopeRows).toBeUndefined();
    },
  ],
  [
    "The AI changes content, never layout, rank or the filled primary (G8)",
    () => {
      expect(rules().panels.cause).toMatchObject({ state: "fixed", held: false });
      expect(rules({ incident: { ...applied, phase: "mitigated" } }).panels.cause.state).toBe(
        "fixed",
      );
    },
  ],
  [
    "Mitigated must show at once; the soak and the held watch keep it true afterwards (D18), and it never outlives the check that earned it (M75)",
    () => {
      const monitored = rules({
        incident: {
          ...applied,
          phase: "mitigated",
          recovery: "verified",
          verifiedAt: AT,
          monitoringEndsAt: AT + 16 * MINUTE,
        },
      });
      expect(monitored.resolvePrimary).toBe("outline");
      expect(monitored.changesHistorical).toBe(true);
      expect(label(monitored.statusLine?.message)).toBe(
        "Recovery verified 14:18 · monitoring ends 14:34 · reopens if errors return",
      );
      expect(
        rules({ incident: { ...applied, recovery: "checking" } }).resolvePrimary,
      ).toBeUndefined();
    },
  ],
  [
    "A page never switches under its reader (G6)",
    () => {
      expect(rules().reviewOnLoad).toBe(false);
      expect(
        rules({ incident: { ...incident, phase: "resolved", reviewDue: true } }).reviewOnLoad,
      ).toBe(true);
      expect(rules({ incident: { ...incident, phase: "resolved" } }).reviewOnLoad).toBe(false);
    },
  ],
  [
    "The duplicate's alerts are the evidence for a merge",
    () => {
      const duplicates = ["incident-a", "incident-b"];
      const output = rules({ brief: { possibleDuplicates: duplicates } });
      expect(output.headerChip?.ids).toEqual(duplicates);
      expect(output.panels.alerts.state).toBe("expanded");
      expect(rules({ brief: { possibleDuplicates: [] } }).panels.alerts.state).toBe("line");
    },
  ],
  [
    "Tunable; default 5 min because it matches the first escalation step, when a non-owner is likely a joiner who needs what people did",
    () => {
      expect(rules({ now: AT + 5 * MINUTE + 1 }).timelineFilter).toBe("human");
      expect(rules({ now: AT + 5 * MINUTE }).timelineFilter).toBe("all");
      for (const role of ["owner", "on_call", "lead"] as const) {
        expect(rules({ now: AT + 6 * MINUTE, viewer: { ...viewer, role } }).timelineFilter).toBe(
          "all",
        );
      }
      expect([...HUMAN_STATE_EVENTS]).toEqual([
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
    },
  ],
  [
    "Two fixes recorded at once race one check, so consent must name the attempt it replaces (HF4)",
    () => {
      const fields: Partial<RespondInput> = {
        ...withFix,
        viewer: { ...viewer, id: "Raj" },
        timeline: { ...withFix.timeline, supersedeWindowOpen: true },
      };
      expect(rules(fields).supersedeAttemptId).toBe("attempt-1");
      expect(
        rules({ ...fields, incident: { ...applied, phase: "mitigated" } }).supersedeAttemptId,
      ).toBeUndefined();
      expect(
        rules({ ...fields, viewer: { ...viewer, id: "Priya" } }).supersedeAttemptId,
      ).toBeUndefined();
      expect(
        rules({ ...fields, incident: { ...applied, notRecoveringAt: AT } }).supersedeAttemptId,
      ).toBeUndefined();
    },
  ],
  [
    "One fact shown twice draws attention twice to one claim",
    () => {
      expect(rules({ brief: { causeLeadsAlreadyShown: true } }).hideCauseLead).toBe(true);
      expect(rules().hideCauseLead).toBe(false);
    },
  ],
  [
    "The fixes are already on the card; folding with one fix missing would hide it",
    () => {
      expect(
        rules({ brief: { similarFixesAllListed: true, similarCount: 2 } }).panels.similar.state,
      ).toBe("line");
      expect(
        rules({ brief: { similarFixesAllListed: false, similarCount: 2 } }).panels.similar.state,
      ).toBe("expanded");
      expect(
        rules({ brief: { similarFixesAllListed: true, similarCount: 0 } }).panels.similar.state,
      ).toBe("expanded");
    },
  ],
  [
    "Tunable; default 30 min; basis to be measured in the 7.6 item 4 human scenario tests",
    () => {
      expect(
        rules({ timeline: { lastStakeholderUpdateAt: AT - 30 * MINUTE } }).stakeholderUpdate,
      ).toBeDefined();
      expect(
        rules({ timeline: { lastStakeholderUpdateAt: AT - 30 * MINUTE + 1 } }).stakeholderUpdate,
      ).toBeUndefined();
      expect(rules({ timeline: { phaseChangedAt: AT } }).stakeholderUpdate?.reason).toEqual(
        respondMessage("why.phaseChanged"),
      );
      expect(
        rules({ timeline: { phaseChangedAt: AT - 2, lastStakeholderUpdateAt: AT - 1 } })
          .stakeholderUpdate,
      ).toBeUndefined();
    },
  ],
  [
    "A declared incident has no alerts yet, so the declarer's source is the measure",
    () => {
      expect(rules({ brief: { declaredNoAlert: true } }).impactFromDeclaration).toBe(true);
      expect(rules({ brief: { declaredNoAlert: false } }).impactFromDeclaration).toBe(false);
    },
  ],
  [
    "A matching deploy does not prove someone applied it for this incident, and the brief already holds the rows, so branch M needs no fix to detect it",
    () => {
      const newest = { ...change, atUs: rollback.at, fromRef: "v2", ref: "v1" };
      const brief = { changes: [change, newest], onsetAt: change.atUs };
      expect(rules({ brief }).rollbackConfirmations).toEqual([
        { ...rollback, optionKey: optionTarget.key, restartCheck: false },
      ]);
      expect(
        rules({ brief: { ...brief, changes: [change, { ...newest, region: "other" }] } })
          .rollbackConfirmations,
      ).toBeUndefined();
      expect(
        rules({
          brief: { ...brief, changes: [...brief.changes, { ...newest, atUs: AT, ref: "v3" }] },
        }).rollbackConfirmations,
      ).toBeUndefined();
      expect(
        rules({ incident: applied, timeline: { appliedTarget: "orders-api" }, brief })
          .rollbackConfirmations?.[0].restartCheck,
      ).toBe(true);
    },
  ],
];

describe("Respond rules R0–R22", () => {
  it.each(ruleCases)("%s", (_why, verify) => verify());
});

const cropCases: [string, () => void][] = [
  [
    "R0 alert-created",
    () => {
      const panel = rules({ incident: { ...incident, startedFrom: "alert" } }).panels.started;
      expect(panel.state).toBe("line");
      expect(panel.reason).toBeUndefined();
    },
  ],
  [
    "R2 no changes",
    () => {
      const panel = rules({ brief: noChanges }).panels.changed;
      expect(panel.state).toBe("line");
      expect(label(panel.reason)).toBe("No changes 2h before errors began");
      expect(label(panel.summary)).toBe("0 changes · deploys, flags and change events checked");
    },
  ],
  [
    "R3 missing coverage",
    () => {
      const panel = rules({
        brief: { changes: [change], changeCoverage: { complete: false, missing } },
      }).panels.changed;
      expect(panel.state).toBe("line");
      expect(label(panel.reason)).toBe("No deploy markers for checkout");
      expect(label(panel.summary)).toBe("1 change · No deploy markers for checkout");
    },
  ],
  [
    "R4 change while folded",
    () => {
      const panel = rules({
        overrides: { changed: "line" },
        brief: { changes: [change, change, change, change], changesSinceOpen: 1 },
      }).panels.changed;
      expect(panel).toMatchObject({ state: "line", held: true });
      expect(label(panel.reason)).toBe("1 change since you opened");
      expect(label(panel.summary)).toContain("4 changes");
    },
  ],
  [
    "R6 relapse during monitoring",
    () => {
      const output = rules({ incident: { ...applied, relapsedAt: AT + 13 * MINUTE } });
      expect(output.panels.next.state).toBe("expanded");
      expect(label(output.panels.next.reason)).toBe("Relapsed 14:31");
      expect(label(output.statusLine?.message)).toBe("Relapsed 14:31 · back to Open");
    },
  ],
  [
    "R8 traffic",
    () => {
      const output = rules({ brief: { trafficRatio: 3 } });
      expect(output.impactLens).toBe("traffic");
      expect(output.panels.impact.state).toBe("expanded");
      expect(label(output.panels.impact.reason)).toBe("Traffic 3× normal");
    },
  ],
  [
    "R11 scopes",
    () => {
      const output = rules({ incident: { ...applied, recovery: "watch", scopes: 3 } });
      expect(output.scopeRows).toBe(3);
      expect(output.panels.recovery).toMatchObject({ state: "expanded", reason: undefined });
    },
  ],
  [
    "R13 monitoring ended",
    () => {
      const output = rules({ incident: { ...applied, phase: "mitigated", recovery: "held" } });
      expect(output.resolvePrimary).toBe("filled");
      expect(output.panels.recovery.state).toBe("line");
      expect(label(output.panels.recovery.summary)).toBe("Held · watching every 5 min");
    },
  ],
  [
    "R14 resolved next load",
    () => {
      const output = rules({ incident: { ...incident, phase: "resolved", reviewDue: true } });
      expect(output.reviewOnLoad).toBe(true);
      expect(output.panels.timeline.state).toBe("expanded");
      expect(output.panels.next.state).toBe("line");
      expect(output.panels.next.reason).toBeUndefined();
    },
  ],
  [
    "R15 possible duplicate",
    () => {
      const ids = ["incident-a", "incident-b"];
      const output = rules({ brief: { possibleDuplicates: ids } });
      expect(output.headerChip?.ids).toEqual(ids);
      expect(output.panels.alerts.state).toBe("expanded");
      expect(label(output.panels.alerts.reason)).toBe("2 possible duplicates");
    },
  ],
  [
    "R18 already shown fact",
    () => {
      const output = rules({ brief: { causeLeadsAlreadyShown: true } });
      expect(output.hideCauseLead).toBe(true);
      expect(output.panels.cause).toEqual({ state: "fixed", held: false, reason: undefined });
    },
  ],
  [
    "R20 update due",
    () => {
      const output = rules({ timeline: { lastStakeholderUpdateAt: AT - 31 * MINUTE } });
      expect(output.panels.timeline.state).toBe("expanded");
      expect(label(output.stakeholderUpdate?.reason)).toBe("Last update 31 min ago");
    },
  ],
  [
    "R21 declared with no alert",
    () => {
      const output = rules({ brief: { declaredNoAlert: true } });
      expect(output.impactFromDeclaration).toBe(true);
      expect(output.panels.alerts.state).toBe("line");
      expect(label(output.panels.alerts.summary)).toBe("None yet");
    },
  ],
  [
    "R22 rollback observed",
    () => {
      const output = rules({ brief: { rollbackObserved: rollback } });
      expect(output.panels.next.state).toBe("expanded");
      expect(label(output.panels.next.reason)).toBe("Rollback observed 14:08");
      expect(output.rollbackConfirmations?.[0].target).toBe("orders-api");
    },
  ],
  [
    "Low traffic",
    () => {
      const output = rules({ incident: { ...applied, recovery: "low" } });
      expect(output.panels.recovery).toMatchObject({ state: "expanded", tone: "warning" });
      expect(label(output.statusLine?.message)).toBe("Low traffic · cannot verify");
    },
  ],
  [
    "Stale page",
    () => {
      const stale = rules({ stale: true, incident: { ...applied, recovery: "watch" } });
      expect(stale.panels.recovery.state).toBe("expanded");
      expect(stale.statusLine?.kind).toBe("stale");
      const urgent = rules({ stale: true, incident: { ...applied, notRecoveringAt: AT } });
      expect(label(urgent.statusLine?.message)).toBe("Not recovering since 14:18");
      expect(urgent.staleInFreshnessSlot).toBe(true);
    },
  ],
  [
    "M43 late CI change",
    () => {
      const late = {
        ...change,
        atUs: AT - 18 * MINUTE,
        onsetRelation: "after" as const,
        kind: "config" as const,
      };
      const output = rules({
        brief: { ...noChanges, onsetAt: AT - 21 * MINUTE, changes: [change, late] },
      });
      expect(output.panels.changed.state).toBe("expanded");
      expect(output.panels.changed.reason).toBeUndefined();
      expect(output.rollbackConfirmations).toBeUndefined();
    },
  ],
  [
    "M47 monitoring incomplete",
    () => {
      const output = rules({
        incident: { ...applied, phase: "mitigated", recovery: "incomplete" },
        overrides: { recovery: "line" },
      });
      expect(output.phase).toBe("mitigated");
      expect(output.panels.recovery).toMatchObject({ state: "line", tone: "warning" });
      expect(label(output.panels.recovery.deterioration)).toBe(
        "Monitoring incomplete · confirm by eye",
      );
      expect(label(output.statusLine?.message)).toBe("Monitoring incomplete · confirm by eye");
    },
  ],
  [
    "Expired",
    () => {
      const panel = rules({
        incident: { ...applied, recovery: "expired" },
        overrides: { recovery: "line" },
      }).panels.recovery;
      expect(panel).toMatchObject({ state: "line", tone: "warning" });
      expect(label(panel.deterioration)).toBe("Gave up after 60m · confirm by eye");
    },
  ],
  [
    "Held watch then relapse",
    () => {
      const held = rules({ incident: { ...applied, phase: "mitigated", recovery: "held" } });
      expect(label(held.panels.recovery.summary)).toBe("Held · watching every 5 min");
      const relapse = rules({
        incident: { ...applied, phase: "mitigated", relapsedAt: AT + 36 * MINUTE, recovery: "bad" },
      });
      expect(relapse.phase).toBe("open");
      expect(relapse.panels.recovery).toMatchObject({ state: "expanded", tone: "danger" });
      expect(label(relapse.panels.next.reason)).toBe("Relapsed 14:54");
    },
  ],
  [
    "Folded Recovery",
    () => {
      const danger = rules({
        incident: { ...applied, recovery: "bad", recoveryValue: "11.4%" },
        overrides: { recovery: "line" },
      });
      expect(danger.panels.recovery).toMatchObject({ state: "line", held: true, tone: "danger" });
      expect(label(danger.panels.recovery.deterioration)).toBe("Not recovering · 11.4%");
      const noData = rules({
        incident: { ...applied, recovery: "nodata" },
        overrides: { recovery: "line" },
      });
      expect(noData.panels.recovery).toMatchObject({ state: "line", held: true, tone: "warning" });
      expect(label(noData.panels.recovery.deterioration)).toBe("No data · recovery not verified");
    },
  ],
  [
    "Retract on touch",
    () => {
      const output = rules({
        ...withFix,
        viewer: { ...viewer, width: "phone", id: "Priya" },
        timeline: { ...withFix.timeline, retractEligible: true, appliedSummary: "Rollback" },
      });
      expect(output.panels.next.state).toBe("line");
      expect(output.panels.next.reason).toBeUndefined();
      expect(label(output.panels.next.summary)).toBe("Rollback · applied by Priya 14:06");
      expect(label(output.retract?.touchDescription)).toBe("Remove record only");
    },
  ],
];

describe("v3-j1s-01 rule states", () => {
  it.each(cropCases)("%s", (_crop, verify) => verify());
});

const baseStates = {
  started: "expanded",
  impact: "expanded",
  cause: "fixed",
  changed: "expanded",
  next: "expanded",
  recovery: "footer",
  timeline: "expanded",
  similar: "expanded",
  alerts: "line",
};

function states(layout: RespondLayout) {
  return Object.fromEntries(
    Object.entries(layout.panels).map(([key, panel]) => [key, panel.state]),
  );
}

const phaseCases: [string, Partial<RespondInput>, Record<string, string>][] = [
  [
    "Open, change-shaped",
    { incident: { ...incident, startedFrom: "declared" }, brief: { changes: [change] } },
    baseStates,
  ],
  [
    "Open, no change",
    { incident: { ...incident, startedFrom: "declared" }, brief: noChanges },
    { ...baseStates, changed: "line" },
  ],
  [
    "Open with fix applied",
    { incident: { ...applied, startedFrom: "declared" } },
    { ...baseStates, next: "line", recovery: "expanded" },
  ],
  [
    "Not recovering",
    { incident: { ...applied, startedFrom: "declared", notRecoveringAt: AT } },
    { ...baseStates, recovery: "expanded" },
  ],
  [
    "Resolved",
    { incident: { ...applied, startedFrom: "declared", phase: "resolved" } },
    { ...baseStates, changed: "line", next: "line", recovery: "line" },
  ],
];

describe("Respond layout invariants", () => {
  it.each(phaseCases)("states by phase: %s", (_phase, input, expected) => {
    expect(states(rules(input))).toEqual(expected);
  });

  it("G4 holds a viewer choice against any rule", () => {
    const output = rules({ brief: noChanges, overrides: { changed: "expanded", cause: "line" } });
    expect(output.panels.changed).toMatchObject({
      state: "expanded",
      held: true,
      reason: undefined,
    });
    expect(output.panels.cause).toMatchObject({ state: "line", held: true, reason: undefined });
  });

  it("G5 keeps urgent words and tone through a G4 hold, with relapse above a failure and stale", () => {
    const output = rules({
      incident: { ...applied, relapsedAt: AT, notRecoveringAt: AT - MINUTE },
      overrides: { next: "line", recovery: "line" },
      stale: true,
    });
    for (const panel of [output.panels.next, output.panels.recovery]) {
      expect(panel).toMatchObject({ state: "line", held: true, tone: "danger" });
      expect(label(panel.deterioration)).toBe("Relapsed 14:18");
    }
    expect(output.statusLine?.kind).toBe("relapse");
    expect(output.staleInFreshnessSlot).toBe(true);
  });

  it("prioritizes stale and recovery status above downtime and analysis availability", () => {
    const off = { ...incident, analysisOff: "quota_exceeded" } as const;
    const muted = { ...off, downtimeId: "downtime-1" };
    expect(label(rules({ incident: off }).statusLine?.message)).toBe(
      "AI analysis off: quota exceeded",
    );
    expect(rules({ incident: muted }).statusLine).toMatchObject({
      kind: "downtime",
      downtimeId: "downtime-1",
    });
    expect(rules({ incident: { ...muted, recovery: "nodata" } }).statusLine?.kind).toBe("recovery");
    expect(
      rules({ incident: { ...muted, recovery: "nodata" }, stale: true }).statusLine?.kind,
    ).toBe("stale");
  });

  it("ignores a failed recovery marker once mitigation is recorded", () => {
    const failed = { ...applied, notRecoveringAt: AT };
    const recovered = rules({ incident: { ...failed, mitigatedAt: AT + MINUTE } });
    expect(recovered.statusLine).toBeUndefined();
    expect(recovered.panels.next.state).toBe("line");
    expect(recovered.panels.recovery.deterioration).toBeUndefined();
    expect(rules({ incident: { ...failed, mitigatedAt: null } }).statusLine?.kind).toBe(
      "notRecovering",
    );
  });

  it("lets R21 put Alerts back on one line after R15 expands it", () => {
    const output = rules({ brief: { possibleDuplicates: ["incident-2"], declaredNoAlert: true } });
    expect(output.headerChip?.ids).toEqual(["incident-2"]);
    expect(output.panels.alerts.state).toBe("line");
    expect(output.panels.alerts.reason).toBeUndefined();
    expect(label(output.panels.alerts.summary)).toBe("None yet");
  });

  it("retains observations when the static arm expands their panel", () => {
    const input = { ...withFix, brief: { rollbackObserved: rollback } };
    const dynamic = rules(input);
    const control = rules(input, "static");
    expect(dynamic.panels.next.state).toBe("line");
    expect(control.panels.next.state).toBe("expanded");
    expect(label(control.panels.next.reason)).toBe("Rollback observed 14:08");
    expect(dynamic.panels.next.reason).toBeUndefined();

    const arrived = rules(
      {
        brief: { ...noChanges, changesSinceOpen: 1 },
        viewer: { ...viewer, changedWasLine: true },
      },
      "static",
    );
    expect(arrived.panels.changed.state).toBe("expanded");
    expect(label(arrived.panels.changed.reason)).toBe("1 change since you opened");
  });

  it("static disables only automatic folds and uses the same ordered areas", () => {
    const input: Partial<RespondInput> = {
      incident: { ...applied, startedFrom: "alert", notRecoveringAt: AT },
      brief: {
        ...noChanges,
        trafficRatio: 3,
        possibleDuplicates: ["A"],
        similarFixesAllListed: true,
        similarCount: 2,
      },
      now: AT + 6 * MINUTE,
      stale: true,
    };
    const dynamic = rules(input);
    const control = rules(input, "static");
    expect(RESPOND_AREAS).toEqual({
      evidence: ["started", "impact", "cause", "changed"],
      action: ["next", "recovery"],
      record: ["timeline", "alerts", "similar"],
    });
    expect(Object.keys(control.panels)).toEqual(Object.keys(dynamic.panels));
    expect(states(control)).toEqual({
      ...baseStates,
      started: "line",
      recovery: "expanded",
      alerts: "expanded",
    });
    expect(control.panels.similar.reason).toBeUndefined();
    const failureReason = respondMessage("why.checkFailed", { times: { time: AT } });
    expect(dynamic.panels.next.reason).toEqual(failureReason);
    expect(control.panels.next.reason).toEqual(failureReason);
    expect(control).toMatchObject({
      headerChip: dynamic.headerChip,
      statusLine: dynamic.statusLine,
      impactLens: dynamic.impactLens,
      timelineFilter: dynamic.timelineFilter,
    });
    const untouched = rules({ brief: noChanges }, "static");
    expect(untouched.panels.changed).toMatchObject({ state: "expanded", reason: undefined });
    expect(untouched.panels.recovery.state).toBe("expanded");
    expect(untouched.panels.alerts.state).toBe("expanded");
  });

  it("is deterministic across evaluations", () => {
    const input: Partial<RespondInput> = {
      ...withFix,
      brief: { ...noChanges, possibleDuplicates: ["A", "B"], rollbackObserved: rollback },
      stale: true,
    };
    expect(rules(input)).toEqual(rules(input));
  });
});

describe("Respond body summaries and option targets", () => {
  it("R0 retains the alert and declared source summaries", () => {
    const rows = respondMessage("started.rows", { plural: 12 });
    const declaration = respondMessage("summary.startedRows", {
      params: { source: respondMessage("started.kind.logs"), rows },
    });
    const firing = respondMessage("summary.alertSource", {
      params: { name: "Checkout errors", summary: "orders" },
    });
    expect(
      label(
        rules({ incident: { ...incident, startedFrom: "declared" }, startedSummary: declaration })
          .panels.started.summary,
      ),
    ).toBe("Logs · 12 rows");
    expect(
      label(
        rules({ incident: { ...incident, startedFrom: "alert" }, startedSummary: firing }).panels
          .started.summary,
      ),
    ).toBe("Checkout errors · orders");
  });

  it("R0 leaves a declaration without a source cut", () => {
    const output = rules({ brief: { declaredNoAlert: true }, overrides: { started: "expanded" } });
    expect(output.panels.started.state).toBe("cut");
    expect(output.impactFromDeclaration).toBe(true);
  });

  it.each(["dynamic", "static"] as const)("defaults Cause off to a line in the %s arm", (arm) => {
    const input = { incident: { ...incident, causeOff: true } };
    const cause = rules(input, arm).panels.cause;
    expect(cause.state).toBe("line");
    expect(label(cause.summary)).toBe("Not running");
    expect(rules({ ...input, overrides: { cause: "expanded" } }, arm).panels.cause.state).toBe(
      "expanded",
    );
  });

  it("R1 leaves the default recovery line blank until it has a condition", () => {
    expect(rules().panels.recovery.summary).toBeUndefined();
    expect(
      label(
        rules({
          defaultRecoveryCondition: respondMessage("summary.value", {
            params: { value: "5xx under 1%" },
          }),
        }).panels.recovery.summary,
      ),
    ).toBe("5xx under 1%");
  });

  it("R3 preserves the missing source and count in a held line", () => {
    const output = rules({
      brief: { changes: [], changeCoverage: { complete: false, missing } },
      overrides: { changed: "line" },
    });
    expect(label(output.panels.changed.summary)).toBe("0 changes · No deploy markers for checkout");
  });

  it("R22 requires a ranked target with matching version and scope", () => {
    const brief = { rollbackObserved: { ...rollback, env: "prod", region: "east" } };
    expect(rules({ brief, optionTargets: [] }).rollbackConfirmations).toBeUndefined();
    expect(rules({ brief }).rollbackConfirmations).toBeUndefined();
    expect(
      rules({ brief, optionTargets: [{ ...optionTarget, env: "prod", region: "east", ref: "v0" }] })
        .rollbackConfirmations,
    ).toBeUndefined();
    expect(
      rules({ brief, optionTargets: [{ ...optionTarget, env: "prod", region: "east" }] })
        .rollbackConfirmations?.[0].optionKey,
    ).toBe(optionTarget.key);
  });

  it("R22 marks every ranked option whose rollout returned to its target", () => {
    const east = { ...change, env: "prod", region: "east" };
    const west = { ...east, region: "west" };
    const output = rules({
      brief: {
        onsetAt: change.atUs,
        changes: [
          east,
          west,
          { ...east, kind: "rollback", ref: "v1", fromRef: "v2", atUs: rollback.at },
          { ...west, ref: "v1", fromRef: "v2", atUs: rollback.at + MINUTE },
        ],
      },
      optionTargets: [
        { ...optionTarget, env: "prod", region: "east" },
        { ...optionTarget, key: "rollback-west", env: "prod", region: "west" },
        { ...optionTarget, key: "rollback-test", env: "test", region: "east" },
      ],
    });
    expect(output.rollbackConfirmations?.map(({ optionKey, at }) => [optionKey, at])).toEqual([
      [optionTarget.key, rollback.at],
      ["rollback-west", rollback.at + MINUTE],
    ]);
    expect(label(output.panels.next.reason)).toBe("Rollback observed 14:09");
  });
});

describe("Respond arm storage", () => {
  it("selects static with the facilitator's setting", () => {
    const getItem = vi.spyOn(Storage.prototype, "getItem").mockReturnValue("static");
    try {
      expect(respondArm()).toBe("static");
      expect(getItem).toHaveBeenCalledExactlyOnceWith("o2_respond_arm");
      getItem.mockReturnValue("other");
      expect(respondArm()).toBe("dynamic");
    } finally {
      getItem.mockRestore();
    }
  });

  it("defaults to dynamic when storage is blocked", () => {
    const access = vi.spyOn(window, "localStorage", "get").mockImplementation(() => {
      throw new DOMException("Storage blocked", "SecurityError");
    });
    try {
      expect(respondArm()).toBe("dynamic");
    } finally {
      access.mockRestore();
    }
  });
});
