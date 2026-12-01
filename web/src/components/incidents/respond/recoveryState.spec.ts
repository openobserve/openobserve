import { describe, expect, it } from "vitest";
import type { IncidentRecoveryCheck, IncidentRecoverySample } from "@/services/incidents";
import { gt } from "@/types/i18n";
import { recoveryConditionText, recoveryDirection, recoveryStateLine } from "./recoveryState";

const second = 1_000_000;
const at = Date.parse("2026-11-30T14:13:00Z") * 1_000;
const time = { now: at / 1_000, timezone: "UTC", dueAt: at + 300 * second };
const timestamps = {
  created_at: at - 420 * second,
  trigger_at: at - 420 * second,
  updated_at: at,
  effect_from_at: at,
  deadline_at: at + 3_600 * second,
  last_checked_at: at,
  pass_started_at: at - 60 * second,
  verified_at: null,
  soak_until: null,
};

const sample: IncidentRecoverySample = {
  ts: at,
  verdict: "pass",
  value: 0.8,
  volume_pct: 100,
  cv: 1,
  generation: 1,
  eligible: true,
  verification_blocked: false,
};
const check: IncidentRecoveryCheck = {
  check_id: "check-1",
  attempt_id: "attempt-1",
  generation: 1,
  state: "checking",
  timestamps,
  expect_effect_secs: 600,
  passes: 3,
  pass_window_secs: 90,
  recent_samples: [120, 90, 60, 30, 0].map((offset) => ({
    ...sample,
    ts: at - offset * second,
    verdict: offset <= 60 ? "pass" : "breach",
  })),
};

describe("Recovery state line", () => {
  it("reports the current pass streak and rounds the deadline countdown up", () => {
    expect(recoveryStateLine(gt, check, { ...time, now: time.now + 1_000 })).toBe(
      "Fix applied · checking · 3 of 4 samples (pass window 1m 30s) · expect effect within 10 min · check 14:18 · in 5 min",
    );
  });

  it.each([
    ["no_data", null, "No data · cannot verify"],
    ["error", null, "No data · cannot verify"],
    ["low_traffic", 24, "Low traffic · 24% of normal · cannot verify"],
    ["low_traffic", null, "Low traffic · cannot verify"],
  ] as const)("reports %s from the latest sample", (verdict, volume_pct, expected) => {
    const recent_samples = [{ ...sample, verdict, volume_pct }];
    expect(recoveryStateLine(gt, { ...check, recent_samples }, time)).toBe(expected);
  });

  it.each([
    ["denied", "Monitoring incomplete · confirm by eye"],
    ["unverified", "Monitoring incomplete · confirm by eye"],
    ["expired", "Gave up after 60m · confirm by eye"],
    ["held", "Held · watching every 5 min"],
    ["cancelled", "Check cancelled"],
    ["superseded", "Check replaced"],
  ])("reports %s as a distinct state", (state, expected) => {
    expect(recoveryStateLine(gt, { ...check, state }, time)).toBe(expected);
  });

  it("reports verification and the monitoring end from server timestamps", () => {
    expect(
      recoveryStateLine(
        gt,
        {
          ...check,
          state: "soaking",
          timestamps: { ...timestamps, verified_at: at - 60 * second, soak_until: time.dueAt },
        },
        time,
      ),
    ).toBe("Mitigated 14:12 · monitoring ends 14:18 · in 5 min");
  });

  it("uses the failure latch rather than inferring failure from an elapsed deadline", () => {
    expect(recoveryStateLine(gt, check, { ...time, failedAt: at })).toBe(
      "Recovery check failed 14:13",
    );
    expect(recoveryStateLine(gt, check, { ...time, dueAt: at - second })).toContain(
      "Fix applied · checking",
    );
    expect(recoveryStateLine(gt, check, { ...time, relapsedAt: at, failedAt: at })).toBe(
      "Relapsed 14:13",
    );
  });

  it("keeps check measurements and times hidden for a redacted row", () => {
    expect(
      recoveryStateLine(gt, { check_id: "check-1", state: "checking", timestamps }, time),
    ).toBe("Checking");
  });

  it("names the streams required to view a denied check", () => {
    const denied: IncidentRecoveryCheck = {
      check_id: "check-1",
      state: "denied",
      timestamps,
      denied_streams: ["logs/orders", "traces/checkout"],
    };
    expect(recoveryStateLine(gt, denied, time)).toBe(
      "Hidden: needs read on stream logs/orders, traces/checkout",
    );
  });

  it.each(["checking", "soaking"] as const)("shows the configured %s sample cadence", (state) => {
    expect(recoveryStateLine(gt, { ...check, state, sample_interval_secs: 30 }, time)).toContain(
      "checking every 30s",
    );
  });

  it("shows the configured held sample cadence", () => {
    expect(
      recoveryStateLine(gt, { ...check, state: "held", sample_interval_secs: 120 }, time),
    ).toBe("Held · watching every 2 min");
  });

  it("shows both stream access and cadence for a hidden held check", () => {
    const hidden: IncidentRecoveryCheck = {
      check_id: "check-1",
      state: "held",
      timestamps,
      denied_streams: ["logs/orders"],
      sample_interval_secs: 120,
    };
    expect(recoveryStateLine(gt, hidden, time)).toBe(
      "Hidden: needs read on stream logs/orders · watching every 2 min",
    );
  });
});

it.each([
  ["gt", "under"],
  ["lt", "over"],
] as const)(
  "uses breach comparator %s for the preview and live recovery direction",
  (comparator, direction) => {
    expect(recoveryDirection(gt, comparator)).toBe(direction);
    const condition = recoveryConditionText(gt, {
      state: "ready",
      expect_effect_secs: 600,
      volume_floor_pct: 50,
      scopes: 1,
      signal: { kind: "traces_red", ref: "orders" },
      comparator,
      unit: "%",
      recover_threshold: 1,
    });
    expect(`${gt("alerts.incidents.recovery.title")} ${condition}`).toBe(
      `Recovery: Server error rate (5xx) ${direction} 1%`,
    );
  },
);
