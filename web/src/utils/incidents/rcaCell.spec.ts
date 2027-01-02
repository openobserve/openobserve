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

import { describe, expect, it } from "vitest";
import type { Incident, RcaSummary } from "@/services/incidents";
import { gt, raw } from "@/types/i18n";
import {
  RCA_BADGE_VARIANT,
  alertRcaRuns,
  isLiveRca,
  formatRcaDeadline,
  rcaCellModel,
  rcaFollowTarget,
  rcaIncidentNumber,
  type RcaCellModel,
} from "./rcaCell";
import en from "@/locales/languages/en-US.json";

const NOW = Date.UTC(2026, 9, 16, 12, 0, 0);
const minutesAgoMicros = (m: number) => (NOW - m * 60_000) * 1000;

const PREVIOUS = {
  run_id: "run-0",
  outcome: null,
  confidence: null,
  ended_at: minutesAgoMicros(60),
};

function rca(over: Partial<RcaSummary> & { summary?: Partial<RcaSummary["summary"]> }) {
  const { summary, ...rest } = over;
  return {
    run_id: "run-1",
    state: "running",
    stale: false,
    started_at: minutesAgoMicros(4),
    updated_at: minutesAgoMicros(4),
    outcome: null,
    confidence: null,
    ...rest,
    summary: {
      stage: null,
      stage_index: null,
      stage_count: 0,
      steps: 0,
      tool_calls: 0,
      steered_by: [],
      unblocked_by: null,
      detail: null,
      deadline_at: null,
      cancelled_by: null,
      previous: null,
      ...summary,
    },
  } as RcaSummary;
}

type Row = Pick<Incident, "rca" | "rca_off_reason" | "severity">;
type Expected = Pick<RcaCellModel, "kind" | "label" | "tone" | "detail" | "rerunNote"> &
  Partial<Pick<RcaCellModel, "spinner" | "showAnalyzeOnHover">>;

// Basic rows, previous-result rows, and precedence.
const cases: [string, Row, boolean, Expected][] = [
  [
    `${en.brand.autoInvestigate} disabled`,
    { rca: null, rca_off_reason: null, severity: "P2" },
    false,
    {
      kind: "state",
      label: `${en.brand.autoInvestigate} disabled`,
      tone: "muted",
      detail: "",
      rerunNote: "",
    },
  ],
  [
    "RR-43: disabled hides Analyze and wins over RCA off",
    { rca: null, rca_off_reason: "l0_off", severity: "P4" },
    false,
    {
      kind: "state",
      label: `${en.brand.autoInvestigate} disabled`,
      tone: "muted",
      detail: "",
      rerunNote: "",
      showAnalyzeOnHover: false,
    },
  ],
  [
    `RCA off · No ${en.brand.autoInvestigate} for P4`,
    { rca: null, rca_off_reason: "l0_off", severity: "P4" },
    true,
    {
      kind: "state",
      label: `${en.brand.autoInvestigate} off`,
      tone: "muted",
      detail: `No ${en.brand.autoInvestigate} for P4`,
      rerunNote: "",
      showAnalyzeOnHover: true,
    },
  ],
  [
    "Analyze",
    { rca: null, rca_off_reason: null, severity: "P2" },
    true,
    { kind: "analyze", label: "Analyze", tone: "muted", detail: "", rerunNote: "" },
  ],
  [
    "Investigating · 4m",
    { rca: rca({}), severity: "P2" },
    true,
    {
      kind: "state",
      label: "Investigating",
      tone: "muted",
      detail: "4m",
      rerunNote: "",
      spinner: true,
    },
  ],
  [
    "Investigating · re-run · 4m",
    { rca: rca({ summary: { previous: PREVIOUS } }), severity: "P2" },
    true,
    {
      kind: "state",
      label: "Investigating",
      tone: "muted",
      detail: "re-run · 4m",
      rerunNote: "",
      spinner: true,
    },
  ],
  [
    "Investigating · no update for 12m (server stale)",
    {
      rca: rca({ stale: true, started_at: minutesAgoMicros(30), updated_at: minutesAgoMicros(12) }),
      severity: "P2",
    },
    true,
    {
      kind: "state",
      label: "Investigating",
      tone: "warn",
      detail: "no update for 12m",
      rerunNote: "",
      spinner: false,
    },
  ],
  [
    "running but not server-stale never reads stale, however old",
    {
      rca: rca({ started_at: minutesAgoMicros(90), updated_at: minutesAgoMicros(80) }),
      severity: "P2",
    },
    true,
    {
      kind: "state",
      label: "Investigating",
      tone: "muted",
      detail: "1h 30m",
      rerunNote: "",
      spinner: true,
    },
  ],
  [
    "Analyzed · 3m ago (outcome null: Phase 1 behaviour)",
    { rca: rca({ state: "completed", updated_at: minutesAgoMicros(3) }), severity: "P2" },
    true,
    { kind: "state", label: "Analyzed", tone: "ok", detail: "3m ago", rerunNote: "" },
  ],
  [
    "RR-43: an older completed run still shows Analyzed when RCA is disabled",
    { rca: rca({ state: "completed", updated_at: minutesAgoMicros(3) }), severity: "P2" },
    false,
    { kind: "state", label: "Analyzed", tone: "ok", detail: "3m ago", rerunNote: "" },
  ],
  [
    "Failed · Agent unavailable",
    { rca: rca({ state: "failed", summary: { detail: "Agent unavailable" } }), severity: "P2" },
    true,
    { kind: "state", label: "Failed", tone: "err", detail: "Agent unavailable", rerunNote: "" },
  ],
  [
    "RR-42: previous + re-run failed",
    {
      rca: rca({ state: "failed", summary: { detail: "Agent unavailable", previous: PREVIOUS } }),
      severity: "P2",
    },
    true,
    { kind: "state", label: "Analyzed", tone: "ok", detail: "", rerunNote: "re-run failed" },
  ],
  [
    "RR-42: previous + re-run cancelled by a.rao",
    {
      rca: rca({
        state: "cancelled",
        summary: { cancelled_by: "a.rao@acme.io", previous: PREVIOUS },
      }),
      severity: "P2",
    },
    true,
    {
      kind: "state",
      label: "Analyzed",
      tone: "ok",
      detail: "",
      rerunNote: "re-run cancelled by a.rao",
    },
  ],
  // Outcome labels with the band; blocked names what it needs.
  [
    "Root cause identified · High",
    {
      rca: rca({ state: "completed", outcome: "root_cause_identified", confidence: "high" }),
      severity: "P2",
    },
    true,
    { kind: "state", label: "Root cause identified", tone: "ok", detail: "High", rerunNote: "" },
  ],
  [
    "Multiple root causes · Medium",
    {
      rca: rca({ state: "completed", outcome: "multiple_root_causes", confidence: "medium" }),
      severity: "P2",
    },
    true,
    { kind: "state", label: "Multiple root causes", tone: "ok", detail: "Medium", rerunNote: "" },
  ],
  [
    "Contributing factor · Medium",
    {
      rca: rca({ state: "completed", outcome: "contributing_factor", confidence: "medium" }),
      severity: "P2",
    },
    true,
    { kind: "state", label: "Contributing factor", tone: "warn", detail: "Medium", rerunNote: "" },
  ],
  [
    "Inconclusive · Low",
    {
      rca: rca({ state: "completed", outcome: "inconclusive", confidence: "low" }),
      severity: "P2",
    },
    true,
    { kind: "state", label: "Inconclusive", tone: "warn", detail: "Low", rerunNote: "" },
  ],
  [
    "an outcome with no band shows no detail",
    { rca: rca({ state: "completed", outcome: "inconclusive", confidence: null }), severity: "P2" },
    true,
    { kind: "state", label: "Inconclusive", tone: "warn", detail: "", rerunNote: "" },
  ],
  [
    "Blocked · Needs: Change history (VE44 detail, not the band)",
    {
      rca: rca({
        state: "completed",
        outcome: "blocked",
        confidence: "low",
        summary: { detail: "Needs: Change history" },
      }),
      severity: "P2",
    },
    true,
    {
      kind: "state",
      label: "Blocked",
      tone: "warn-strong",
      detail: "Needs: Change history",
      rerunNote: "",
    },
  ],
  [
    "waiting_input · Blocked with the question's need",
    {
      rca: rca({ state: "waiting_input", summary: { detail: "Needs change history" } }),
      severity: "P2",
    },
    true,
    {
      kind: "state",
      label: "Blocked",
      tone: "warn-strong",
      detail: "Needs change history",
      rerunNote: "",
    },
  ],
  [
    "RR-42: the previous outcome and band stay when a re-run fails",
    {
      rca: rca({
        state: "failed",
        summary: {
          detail: "Agent unavailable",
          previous: { ...PREVIOUS, outcome: "root_cause_identified", confidence: "high" },
        },
      }),
      severity: "P2",
    },
    true,
    {
      kind: "state",
      label: "Root cause identified",
      tone: "ok",
      detail: "High",
      rerunNote: "re-run failed",
    },
  ],
  [
    "RR-42: the previous outcome and band stay when a re-run is cancelled",
    {
      rca: rca({
        state: "cancelled",
        summary: {
          cancelled_by: "a.rao@acme.io",
          previous: { ...PREVIOUS, outcome: "inconclusive", confidence: "low" },
        },
      }),
      severity: "P2",
    },
    true,
    {
      kind: "state",
      label: "Inconclusive",
      tone: "warn",
      detail: "Low",
      rerunNote: "re-run cancelled by a.rao",
    },
  ],
  // The steering details of a list row.
  [
    "SG26: waiting_input · Blocked · <need> · until <deadline>",
    {
      rca: rca({
        state: "waiting_input",
        summary: { detail: "Needs change history", deadline_at: minutesAgoMicros(-30) },
      }),
      severity: "P2",
    },
    true,
    {
      kind: "state",
      label: "Blocked",
      tone: "warn-strong",
      detail: "Needs change history · until 12:30 UTC",
      rerunNote: "",
    },
  ],
  [
    "SG6: running · steered by the authors' local parts",
    {
      rca: rca({ summary: { steered_by: ["j.okafor@acme.io", "a.rao@acme.io"] } }),
      severity: "P2",
    },
    true,
    {
      kind: "state",
      label: "Investigating",
      tone: "muted",
      detail: "4m · steered by j.okafor, a.rao",
      rerunNote: "",
    },
  ],
  [
    "SG39: completed · unblocked by the answer's author",
    {
      rca: rca({
        state: "completed",
        outcome: "root_cause_identified",
        confidence: "medium",
        summary: { unblocked_by: "a.rao@acme.io" },
      }),
      severity: "P2",
    },
    true,
    {
      kind: "state",
      label: "Root cause identified",
      tone: "ok",
      detail: "Medium · unblocked by a.rao",
      rerunNote: "",
    },
  ],
  [
    "SG41: a run stopped on resolve is Cancelled, as in the drawer, and shows its detail",
    {
      rca: rca({ state: "cancelled", summary: { detail: "Stopped: incident resolved" } }),
      severity: "P2",
    },
    true,
    {
      kind: "state",
      label: "Cancelled",
      tone: "err",
      detail: "Stopped: incident resolved",
      rerunNote: "",
    },
  ],
];

describe("rcaCellModel (01 §12.1, RR-42, 03 VE14/VE44)", () => {
  it.each(cases)("%s", (_name, row, rcaEnabled, expected) => {
    const model = rcaCellModel(row, { rcaEnabled, now: NOW });
    expect(model).toMatchObject(expected);
  });

  it("names the license lock in place of RCA disabled", () => {
    const row = { rca: null, rca_off_reason: "l0_off", severity: "P4" } as Row;
    const lockedReason = raw("Locked: needs AI Assistant");

    const model = rcaCellModel(row, { rcaEnabled: false, lockedReason, now: NOW });

    expect(model).toMatchObject({
      kind: "state",
      label: "Locked: needs AI Assistant",
      tone: "muted",
      locked: true,
      showAnalyzeOnHover: false,
    });
    expect(rcaCellModel(row, { rcaEnabled: false, now: NOW })).toMatchObject({
      label: `${en.brand.autoInvestigate} disabled`,
      locked: false,
    });
  });

  it("ignores the lock reason while RCA is on and for a past run", () => {
    const lockedReason = raw("Locked: needs AI Assistant");

    expect(
      rcaCellModel(
        { rca: null, rca_off_reason: null, severity: "P2" },
        { rcaEnabled: true, lockedReason, now: NOW },
      ).kind,
    ).toBe("analyze");
    const past = { rca: rca({ state: "failed" }), severity: "P2" } as Row;
    expect(rcaCellModel(past, { rcaEnabled: false, lockedReason, now: NOW })).toMatchObject({
      label: "Failed",
      locked: false,
    });
  });

  it("names the band when asked, on a finished run and on the earlier result a failed re-run keeps", () => {
    const done = {
      rca: rca({ state: "completed", outcome: "root_cause_identified", confidence: "medium" }),
      severity: "P2",
    } as Row;
    const failedRerun = {
      rca: rca({
        state: "failed",
        summary: {
          previous: { run_id: "r1", outcome: "inconclusive", confidence: "low", ended_at: 0 },
        },
      }),
      severity: "P2",
    } as Row;
    const opts = { rcaEnabled: true, now: NOW, namedBand: true };

    expect(rcaCellModel(done, opts).detail).toBe("Medium confidence");
    expect(rcaCellModel(failedRerun, opts).detail).toBe("Low confidence");
    expect(rcaCellModel(done, { rcaEnabled: true, now: NOW }).detail).toBe("Medium");
  });

  it("shows persisted progress instead of elapsed time once the stage is known", () => {
    const row = {
      rca: rca({ summary: { stage: "log_patterns", stage_index: 5, stage_count: 7 } }),
      severity: "P2",
    } as Row;
    expect(rcaCellModel(row, { rcaEnabled: true, now: NOW }).detail).toContain("Stage 5/7");
  });

  it.each([
    [3, 2],
    [1, 0],
    [0, 0],
  ])(
    "a cancel after %i steps counts %i finished checks; the resolved-incident reason wins",
    (steps, finished) => {
      const row = {
        rca: rca({ state: "cancelled", summary: { steps, cancelled_by: "a.rao@acme.io" } }),
        severity: "P2",
      } as Row;
      expect(rcaCellModel(row, { rcaEnabled: true, now: NOW }).detail).toBe(
        gt(
          "alerts.incidents.aiAnalysis.cancelledByAfterChecks",
          { user: "a.rao", count: finished },
          finished,
        ),
      );
      row.rca!.summary.detail = "Incident resolved";
      expect(rcaCellModel(row, { rcaEnabled: true, now: NOW }).detail).toBe("Incident resolved");
    },
  );

  it("a stored Resume count wins over the steps before the open one", () => {
    const row = {
      rca: rca({ state: "cancelled", summary: { steps: 4, reusable_steps: 1 } }),
      severity: "P2",
    } as Row;
    expect(rcaCellModel(row, { rcaEnabled: true, now: NOW }).detail).toBe(
      gt("alerts.incidents.aiAnalysis.cancelledAfterChecks", { count: 1 }, 1),
    );
  });

  it("SG26: a deadline on another day names the day", () => {
    const at = Date.UTC(2026, 11, 31, 7, 30) * 1000;
    expect(formatRcaDeadline(at, "UTC", Date.UTC(2026, 11, 31, 1))).toBe("07:30 UTC");
    expect(formatRcaDeadline(at, "UTC", Date.UTC(2026, 11, 30, 23))).toBe("Dec 31, 07:30 UTC");
    // Already Dec 31 for this viewer.
    expect(formatRcaDeadline(at, "Asia/Kolkata", Date.UTC(2026, 11, 30, 23))).toBe(
      "13:00 GMT+5:30",
    );
  });

  it("SG26: the until time is in the viewer's zone and names it", () => {
    const row = {
      rca: rca({
        state: "waiting_input",
        summary: { detail: "Needs change history", deadline_at: minutesAgoMicros(-30) },
      }),
      rca_off_reason: null,
      severity: "P2",
    } as Row;
    const model = rcaCellModel(row, { rcaEnabled: true, now: NOW, timezone: "Asia/Kolkata" });
    expect(model.detail).toBe("Needs change history · until 18:00 GMT+5:30");
  });
});

describe("rcaCellModel stored not-run reasons (D9ux-Q1 b)", () => {
  it("the list cell names a stored reason as the card does", () => {
    const reasons = [
      ["rca_disabled", "Not analyzed", "muted", "AI analysis was off when this incident opened."],
      [
        "ai_unavailable",
        "Not analyzed",
        "muted",
        "AI analysis wasn't available when this incident opened.",
      ],
      [
        "quota_exceeded",
        "Not analyzed",
        "warn",
        "The organization had reached its AI analysis limit.",
      ],
      [
        "cooling_down",
        "Not analyzed",
        "muted",
        "An analysis had just run, so a new one did not start.",
      ],
      ["start_failed", "Failed", "err", "The analysis couldn't start."],
    ] as const;
    for (const [reason, label, tone, detail] of reasons) {
      const model = rcaCellModel(
        { rca: null, rca_off_reason: reason, severity: "P2" },
        { rcaEnabled: true, now: NOW },
      );
      expect(model).toMatchObject({ kind: "state", label, tone, detail, showAnalyzeOnHover: true });
    }
    expect(
      rcaCellModel(
        { rca: null, rca_off_reason: "budget_x", severity: "P2" },
        { rcaEnabled: true, now: NOW },
      ),
    ).toMatchObject({ kind: "analyze", showAnalyzeOnHover: false });
  });
});

describe("isLiveRca (RR-34)", () => {
  it.each([
    ["running", true],
    ["waiting_input", true],
    ["completed", false],
    ["failed", false],
    ["cancelled", false],
  ] as const)("%s → %s", (state, live) => {
    expect(isLiveRca(rca({ state }))).toBe(live);
  });

  it("no run is not live", () => {
    expect(isLiveRca(null)).toBe(false);
  });
});

describe("RCA_BADGE_VARIANT (D9-web)", () => {
  it("the moved badge map keeps the cell's colours", () => {
    expect(RCA_BADGE_VARIANT).toEqual({
      muted: "default",
      warn: "warning",
      "warn-strong": "orange-outline",
      ok: "success",
      err: "error",
    });
  });
});

describe("rcaIncidentNumber", () => {
  it("names an incident by the first 8 characters of its id", () => {
    expect(rcaIncidentNumber("2abcdef0123456789")).toBe("2abcdef0");
    expect(rcaIncidentNumber("i6")).toBe("i6");
  });
});

describe("rcaFollowTarget", () => {
  it("follows the incident's latest run, and nothing when none ran", () => {
    expect(rcaFollowTarget({ id: "inc-1", rca: rca({ state: "running" }) }, "default")).toEqual({
      org: "default",
      incidentId: "inc-1",
      runId: rca({}).run_id,
    });
    expect(rcaFollowTarget({ id: "inc-1", rca: null }, "default")).toBeNull();
  });
});

describe("alertRcaRuns", () => {
  const group = (alert_id: string) => ({ alert_id, alert_name: alert_id, count: 1 });

  it("maps each alert to the newest open incident with a run that it fired into", () => {
    const runs = alertRcaRuns([
      {
        id: "old",
        created_at: 1,
        rca: rca({ run_id: "r-old" }),
        alert_groups: [group("a1"), group("a2")],
      },
      { id: "new", created_at: 2, rca: rca({ run_id: "r-new" }), alert_groups: [group("a1")] },
      { id: "none", created_at: 3, rca: null, alert_groups: [group("a3")] },
    ]);

    expect(runs.get("a1")).toEqual({ incidentId: "new", runId: "r-new" });
    expect(runs.get("a2")).toEqual({ incidentId: "old", runId: "r-old" });
    expect(runs.has("a3")).toBe(false);
  });
});
