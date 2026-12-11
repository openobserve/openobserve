// Copyright 2026 OpenObserve Inc.

import { describe, it, expect } from "vitest";
import i18n from "@/locales";
import type { TranslateFn } from "@/types/i18n";
import { checkGapNote, cronRuns, cronTimelineWords, scheduleOverlap } from "./scheduleOverlap";

const t = i18n.global.t as unknown as TranslateFn;

describe("scheduleOverlap", () => {
  it.each([
    [60, 15, { kind: "overlap", minutes: 45 }],
    [5, 5, { kind: "equal", minutes: 0 }],
    [5, 15, { kind: "gaps", minutes: 10 }],
  ])("look-back %i min every %i min → %o", (period, frequency, expected) => {
    expect(scheduleOverlap(period, frequency)).toEqual(expected);
  });
});

describe("checkGapNote", () => {
  it.each([
    ["checks every 10 min reading 5", 5, 10, 1, 5],
    ["the org floor is above the look back, so no fix", 5, 10, 10, null],
    ["equal", 10, 10, 1, undefined],
    ["overlapping", 15, 10, 1, undefined],
    ["no look back yet", 0, 10, 1, undefined],
  ])("%s", (_, period, frequency, floor, fixMinutes) => {
    const note = checkGapNote(period, frequency, floor, t);
    if (fixMinutes === undefined) return expect(note).toBeNull();
    expect(note?.fixMinutes).toBe(fixMinutes);
    expect(note?.text).toContain(`${frequency - period} minutes`);
  });
});

describe("cronTimelineWords", () => {
  it("names the cron's spread and the unread minutes when runs sit further apart than the look back", () => {
    const text = String(cronTimelineWords(5, 15, 10, t));
    expect(text).toContain("5 to 15 minutes apart");
    expect(text).toContain("up to 5 minutes between checks are never read");
  });

  it("says overlap when every gap is within the look back", () => {
    expect(String(cronTimelineWords(5, 10, 10, t))).toContain("overlap by up to 5 minutes");
  });

  it("reads a steady schedule as one sentence per relation", () => {
    expect(String(cronTimelineWords(10, 10, 10, t))).toContain("no gaps, no overlap");
  });
});

describe("cronRuns", () => {
  const now = Date.UTC(2026, 0, 5, 12, 0, 0);
  it("measures the shortest and longest minutes between runs", () => {
    expect(cronRuns("0 */10 * * * *", "UTC", now)).toEqual({ shortest: 10, longest: 10 });
    expect(cronRuns("0 0 9-17 * * 1-5", "UTC", now)?.longest).toBeGreaterThan(60);
  });
  it("returns null for a cron that does not parse", () => {
    expect(cronRuns("nope", "UTC", now)).toBeNull();
  });
});
