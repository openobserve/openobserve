// Copyright 2026 OpenObserve Inc.

import { describe, expect, it } from "vitest";

import {
  DEFAULT_SLA_TARGETS,
  slaFields,
  slaTargetsFrom,
  windowHours,
  windowMinutes,
} from "./SecurityCaseSettingsDialog.schema";

describe("case grouping window", () => {
  it.each([
    { stored: 90, hours: 2, edited: false, saved: 90 },
    { stored: 90, hours: 2, edited: true, saved: 120 },
    { stored: 15, hours: 0, edited: false, saved: 15 },
    { stored: 15, hours: 0, edited: true, saved: 0 },
    { stored: 120, hours: 24, edited: true, saved: 1440 },
  ])(
    "saves $saved for stored $stored, $hours h, edited $edited",
    ({ stored, hours, edited, saved }) => {
      expect(windowMinutes(hours, stored, edited)).toBe(saved);
    },
  );

  it("shows a stored window in whole hours", () => {
    expect([90, 15, 1440].map(windowHours)).toEqual([2, 0, 24]);
  });
});

describe("SLA targets", () => {
  it("shows ack in minutes and resolve in whole hours", () => {
    const fields = slaFields(DEFAULT_SLA_TARGETS);
    expect([fields.sla_p1_ack, fields.sla_p1_resolve, fields.sla_p4_resolve]).toEqual([15, 4, 168]);
    expect(fields.sla_due_soon).toBe(60);
  });

  it("saves only the targets that were edited and keeps a stored value that is not whole hours", () => {
    const stored = {
      ...DEFAULT_SLA_TARGETS,
      p2: { ack_minutes: 60, resolve_minutes: 90 },
    };
    const shown = slaFields(stored);
    const saved = slaTargetsFrom({ ...shown, sla_p1_ack: 5, sla_due_soon: 30 }, shown, stored);
    expect(saved.p1).toEqual({ ack_minutes: 5, resolve_minutes: 240 });
    expect(saved.p2.resolve_minutes).toBe(90);
    expect(saved.due_soon_minutes).toBe(30);
    const hours = slaTargetsFrom({ ...shown, sla_p3_resolve: 48 }, shown, stored);
    expect(hours.p3.resolve_minutes).toBe(48 * 60);
  });
});
