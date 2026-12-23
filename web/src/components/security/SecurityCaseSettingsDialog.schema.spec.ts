// Copyright 2026 OpenObserve Inc.

import { describe, expect, it } from "vitest";

import { windowHours, windowMinutes } from "./SecurityCaseSettingsDialog.schema";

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
