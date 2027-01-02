// Copyright 2026 OpenObserve Inc.

import { describe, expect, it } from "vitest";

import {
  summarizeError,
  firingKey,
  firingStatus,
  toneOfHistoryLevel,
  valueVsThreshold,
  windowMinutes,
  type FiringRow,
} from "./firings";
import {
  CASE_VERDICTS,
  TRANSITIONS,
  activitySpan,
  caseDetections,
  caseFirings,
  firingRange,
  fpRateOf,
  fpRateSortValue,
  groupValueRows,
  timeToClose,
  toTimeline,
  toTimelineEntry,
  toneOfPriority,
} from "./cases";
import type { IncidentWithAlerts } from "@/services/incidents";

const row = (over: Partial<FiringRow> = {}): FiringRow => ({
  timestamp: 1_000,
  alert_name: "a",
  status: "firing",
  level: "critical",
  actual_value: 112,
  threshold_operator: ">=",
  start_time: 1_000_000,
  end_time: 901_000_000,
  error: null,
  is_silenced: false,
  evaluation_took_in_secs: 0.2,
  ...over,
});

describe("firings", () => {
  it("keeps notify_failed apart from a plain firing, and errors apart from both", () => {
    expect(firingStatus("firing")).toBe("firing");
    expect(firingStatus("notify_failed")).toBe("notify_failed");
    expect(firingStatus("error")).toBe("error");
    expect(firingStatus("failed")).toBe("error");
    expect(firingStatus("normal")).toBe("normal");
    expect(firingStatus("skipped")).toBe("skipped");
    expect(firingStatus("weird")).toBe("other");
  });

  it("reads an ordinary alert's matched level as its severity", () => {
    expect(toneOfHistoryLevel("critical")).toBe("critical");
    expect(toneOfHistoryLevel("warning")).toBe("medium");
    expect(toneOfHistoryLevel(undefined)).toBe("unknown");
  });

  it("states the value against the threshold that matched", () => {
    expect(valueVsThreshold(row({ threshold_value: 100 }))).toBe("112 ≥ 100");
    expect(valueVsThreshold(row({ threshold_value: null }))).toBe("112");
    expect(valueVsThreshold(row({ value_is_lower_bound: true, threshold_value: 50 }))).toBe(
      "≥ 112 ≥ 50",
    );
    expect(valueVsThreshold(row({ actual_value: null }))).toBe("");
  });

  it("measures the evaluation window in minutes", () => {
    expect(windowMinutes(row())).toBe(15);
    expect(windowMinutes(row({ end_time: 0 }))).toBeNull();
  });

  it("keys a row by timestamp and name", () => {
    expect(firingKey(row())).toBe("1000:a");
  });
});

describe("cases", () => {
  it("maps priorities onto the shared tones", () => {
    expect(toneOfPriority("P1")).toBe("critical");
    expect(toneOfPriority("p4")).toBe("low");
    expect(toneOfPriority(undefined)).toBe("unknown");
  });

  it("offers only transitions the server accepts", () => {
    expect(TRANSITIONS.resolved).toEqual(["open"]);
    expect(TRANSITIONS.open).toContain("acknowledged");
  });

  it("reads each serde-tagged event, including ones with no data", () => {
    expect(toTimelineEntry({ timestamp: 1, type: "Created" }).key).toBe("created");
    const alert = toTimelineEntry({
      timestamp: 2,
      type: "Alert",
      data: { alert_name: "Brute force", count: 3, alert_id: "x", first_at: 1, last_at: 2 },
    });
    expect(alert.params).toEqual({ name: "Brute force", n: 3 });
    const uncounted = toTimelineEntry({ timestamp: 2, type: "Alert", data: { count: 0 } });
    expect(uncounted.params.n).toBe(1);
    const comment = toTimelineEntry({
      timestamp: 3,
      type: "Comment",
      data: { user_id: "a@b.c", comment: "looking" },
    });
    expect(comment.body).toBe("looking");
    expect(comment.actor).toBe("a@b.c");
    expect(toTimelineEntry({ timestamp: 4, type: "Resolved", data: { user_id: null } }).key).toBe(
      "autoResolved",
    );
  });

  it("reads a system close as automatic and records verdicts, assignment and attachments", () => {
    const system = toTimelineEntry({
      timestamp: 6,
      type: "Resolved",
      data: { user_id: "system@openobserve.ai" },
    });
    expect(system.key).toBe("autoResolved");
    expect(system.actor).toBeUndefined();
    const verdict = toTimelineEntry({
      timestamp: 7,
      type: "Verdict",
      data: { user_id: "a@b.c", verdict: "false_positive", reason: "admin script" },
    });
    expect(verdict).toMatchObject({
      key: "verdict.false_positive",
      body: "admin script",
      actor: "a@b.c",
    });
    const assigned = toTimelineEntry({
      timestamp: 8,
      type: "AssignmentChanged",
      data: { from: null, to: "d@b.c", user_id: "a@b.c" },
    });
    expect(assigned).toMatchObject({ key: "assigned", actor: "a@b.c" });
    const attached = toTimelineEntry({
      timestamp: 9,
      type: "AlertsAttached",
      data: { user_id: "a@b.c", alert_ids: ["1", "2"], alert_names: ["X", "Y"] },
    });
    expect(attached).toMatchObject({ key: "alertsAttached", alertNames: ["X", "Y"] });
  });

  it("keeps an event type it does not know instead of dropping it", () => {
    expect(toTimelineEntry({ timestamp: 5, type: "FutureThing" }).key).toBe("other");
  });

  it("orders the timeline newest first and leaves out the server's bookkeeping", () => {
    expect(
      toTimeline([
        { timestamp: 1, type: "Created" },
        { timestamp: 9, type: "Acknowledged", data: { user_id: "u" } },
        { timestamp: 5, type: "EntitiesJoined", data: { entities: [] } },
        { timestamp: 6, type: "EntitiesDigestClaimed", data: { until: 7 } },
      ]).map((e) => e.timestamp),
    ).toEqual([9, 1]);
  });

  it("reads the grouping lifecycle events", () => {
    const ip = (value: string) => ({ kind: "ip", value });
    for (const [event, key, params] of [
      [{ type: "ContinuationOf", data: { incident_id: "c1" } }, "continues", { id: "c1" }],
      [{ type: "ContinuedAs", data: { incident_id: "c2" } }, "continuedIn", { id: "c2" }],
      [{ type: "RecurrenceOf", data: { incident_id: "c3" } }, "recurrenceOf", { id: "c3" }],
      [{ type: "RecurredAs", data: { incident_id: "c4" } }, "recurredAs", { id: "c4" }],
      [{ type: "PromotedFrom", data: { incident_id: "c6" } }, "promotedFrom", { id: "c6" }],
      [{ type: "PromotedTo", data: { incident_id: "c7" } }, "promotedTo", { id: "c7" }],
      [
        { type: "PromotedTo", data: { incident_id: "c8", entity: { kind: "user", value: "bob" } } },
        "promotedTo",
        { id: "c8", entity: "bob" },
      ],
      [{ type: "EscalatedTo", data: { incident_id: "i1" } }, "escalatedTo", { id: "i1" }],
      [{ type: "EscalatedFrom", data: { case_id: "c5" } }, "escalatedFrom", { id: "c5" }],
      [
        { type: "Overflow", data: { alert_id: "a", alert_name: "Scan", limit: 5 } },
        "overflow",
        { name: "Scan", n: 5 },
      ],
      [
        { type: "EntitiesDigest", data: { entities: [ip("1.1.1.1"), ip("2.2.2.2")] } },
        "entitiesDigest.ip",
        { n: 2 },
      ],
      [
        {
          type: "EntitiesDigest",
          data: { entities: [ip("1.1.1.1"), { kind: "user", value: "bob" }] },
        },
        "entitiesDigest.mixed",
        { n: 2 },
      ],
      [
        { type: "Resolved", data: { user_id: null, reason: "No further activity" } },
        "closedQuiet",
        {},
      ],
      [
        { type: "Verdict", data: { verdict: "undetermined", user_id: "system@openobserve.ai" } },
        "verdict.undetermined",
        {},
      ],
    ] as const) {
      expect(toTimelineEntry({ timestamp: 1, ...event }), event.type).toMatchObject({
        key,
        params,
      });
    }
  });

  it("flattens correlation dimensions, skipping empty ones and the security case keys", () => {
    const keyed = { security_entities: '[{"kind":"ip","value":"1.1.1.1"}]', security_user: "bob" };
    expect(groupValueRows({ host: "db1", user: "", n: 2, ...keyed })).toEqual([
      { key: "host", value: "db1" },
      { key: "n", value: "2" },
    ]);
    expect(groupValueRows(null)).toEqual([]);
    expect(groupValueRows(["x"])).toEqual([]);
  });
});

describe("summarizeError", () => {
  it("strips an embedded HTML error page and truncates", () => {
    const text =
      "sent error status: 405, err: <!doctype html><html><head><style>body{x:1}</style></head><body><h1>Example Domain</h1></body></html>";
    expect(summarizeError(text)).toBe("sent error status: 405, err: Example Domain");
    expect(summarizeError("a".repeat(400), 10)).toBe(`${"a".repeat(9)}…`);
    expect(summarizeError(null)).toBe("");
  });
});

describe("case detections from a real incident payload", () => {
  // `alerts` here are definitions (no alert_name / alert_fired_at); firings are `triggers`.
  const payload: IncidentWithAlerts = {
    id: "inc-1",
    org_id: "default",
    status: "open",
    severity: "P2",
    first_alert_at: 1_000,
    last_alert_at: 9_000,
    alert_count: 3,
    created_at: 1_000,
    updated_at: 9_000,
    alerts: [
      { id: "a1", name: "AWS_Root_Account_Activity", stream_name: "cloudtrail", enabled: true },
      { id: "a2", name: "AWS_IAM_Access_Key_Created", stream_name: "cloudtrail", enabled: true },
    ],
    triggers: [
      {
        incident_id: "inc-1",
        alert_id: "a1",
        alert_name: "AWS_Root_Account_Activity",
        alert_fired_at: 1_000,
        correlation_reason: "primary_match",
        created_at: 1_000,
      },
      {
        incident_id: "inc-1",
        alert_id: "a2",
        alert_name: "AWS_IAM_Access_Key_Created",
        alert_fired_at: 5_000,
        correlation_reason: "primary_match",
        created_at: 5_000,
      },
      {
        incident_id: "inc-1",
        alert_id: "a1",
        alert_name: "AWS_Root_Account_Activity",
        alert_fired_at: 9_000,
        correlation_reason: "alert_id",
        created_at: 9_000,
      },
    ],
  };

  it("counts firings per detection from triggers, busiest first, keyed by alert id", () => {
    expect(caseDetections(payload.triggers)).toEqual([
      { alertId: "a1", alertName: "AWS_Root_Account_Activity", count: 2, last: 9_000 },
      { alertId: "a2", alertName: "AWS_IAM_Access_Key_Created", count: 1, last: 5_000 },
    ]);
    const reused = { alert_name: "AWS_Root_Account_Activity", alert_fired_at: 2_000 };
    expect(
      caseDetections([
        { ...reused, alert_id: "a1" },
        { ...reused, alert_id: "a9" },
      ]).map((d) => d.alertId),
    ).toEqual(["a1", "a9"]);
  });

  it("never reads the definitions as firings", () => {
    // Definitions have no alert_name; they must not produce entries or throw.
    expect(caseDetections(payload.alerts as never)).toEqual([]);
    expect(caseDetections(undefined)).toEqual([]);
  });

  it("lists firings newest first", () => {
    expect(caseFirings(payload.triggers).map((f) => f.alert_fired_at)).toEqual([
      9_000, 5_000, 1_000,
    ]);
  });
});

describe("case times", () => {
  const MIN = 60_000_000;

  it("measures duration over the activity, so a single firing has none", () => {
    expect(activitySpan({ first_alert_at: 5 * MIN, last_alert_at: 5 * MIN })).toBeNull();
    expect(activitySpan({ first_alert_at: 5 * MIN, last_alert_at: 65 * MIN })).toBe(60 * MIN);
    expect(activitySpan({})).toBeNull();
  });

  it("measures time to close from when the case opened", () => {
    expect(timeToClose({ created_at: 10 * MIN, resolved_at: 44 * MIN })).toBe(34 * MIN);
    expect(timeToClose({ created_at: 10 * MIN })).toBeNull();
  });

  it("searches firings by when they fired, not by the event time the case spans", () => {
    const triggers = [
      { alert_name: "a", alert_fired_at: 100 * MIN },
      { alert_name: "b", alert_fired_at: 130 * MIN },
    ];
    expect(firingRange(triggers, { created_at: 1 }, MIN)).toEqual({
      from: String(99 * MIN),
      to: String(131 * MIN),
    });
    expect(firingRange([], { created_at: 10 * MIN, resolved_at: 20 * MIN }, 0)).toEqual({
      from: String(10 * MIN),
      to: String(20 * MIN),
    });
    expect(firingRange(null, {}, 0)).toBeNull();
  });

  it("offers a stale verdict and reads an attached event", () => {
    expect(CASE_VERDICTS).toContain("stale");
    const entry = toTimelineEntry({
      timestamp: 1,
      type: "EventAttached",
      data: { user_id: "a@acme.io", stream: "okta_auth", event_at: 1_700_000_000_000_000 },
    });
    expect(entry.kind).toBe("evidence");
    expect(entry.key).toBe("eventAttached");
    expect(entry.params.stream).toBe("okta_auth");
    expect(entry.actor).toBe("a@acme.io");
    const scanned = toTimelineEntry({
      timestamp: 1,
      type: "EventAttached",
      data: { user_id: "a@acme.io", stream: "scans", event_at: 1, image: "acme/web:1" },
    });
    expect(scanned.key).toBe("eventAttachedImage");
    expect(scanned.params).toMatchObject({ image: "acme/web:1", stream: "scans" });
  });

  it("reads a detection joining the case as its rule and level, with any priority raise", () => {
    const joined = toTimelineEntry({
      timestamp: 5,
      type: "DetectionJoined",
      data: {
        alert_id: "a1",
        alert_name: "Entra_Spray",
        rule: "Entra ID Password Spray",
        level: "high",
      },
    });
    expect(joined).toMatchObject({
      kind: "alert",
      key: "detectionJoined",
      params: { rule: "Entra ID Password Spray", level: "high" },
    });
    const raised = toTimelineEntry({
      timestamp: 6,
      type: "DetectionJoined",
      data: { alert_name: "Spray", level: "", from_severity: "P2", to_severity: "P1" },
    });
    expect(raised.key).toBe("detectionJoinedRaised");
    expect(raised.params).toMatchObject({ rule: "Spray", level: "—", from: "P2", to: "P1" });
  });
});

describe("false positive rate", () => {
  it("is shown from five verdicts and sorts ahead of too few and none", () => {
    expect(fpRateOf({ fp: 2, total: 5 })).toBe(0.4);
    expect(fpRateOf({ fp: 4, total: 4 })).toBeNull();
    expect(fpRateOf(undefined)).toBeNull();
    expect(fpRateSortValue({ fp: 0, total: 6 })).toBe(0);
    expect(fpRateSortValue({ fp: 1, total: 1 })).toBe(-1);
    expect(fpRateSortValue(null)).toBe(-2);
  });
});
