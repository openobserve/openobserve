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
import { raw } from "@/types/i18n";
import {
  groupMarks,
  marksNear,
  moveFocus,
  moveRangeEdge,
  positionOf,
  rangeBetween,
  sortedMarks,
  timelineDomain,
  timelineMoment,
  timelineRange,
  timelineTicks,
} from "./incidentFiringTimeline";
import type { FiringMark } from "./types";

const us = (iso: string) => Date.parse(iso) * 1000;
const MINUTE = 60_000_000;
const HOUR = 60 * MINUTE;
const mark = (id: string, at: number, tip = id): FiringMark => ({ id, at, tip: raw(tip) });
const labels = (from: string, to: string, zone: string, max = 5) =>
  timelineTicks({ start: us(from), end: us(to) }, zone, max).map((tick) => tick.label);

describe("the axis", () => {
  it("puts a single firing in the middle of a minute", () => {
    const at = us("2025-12-09T16:03:00Z");
    const domain = timelineDomain(at, at);
    expect(domain.end - domain.start).toBe(MINUTE);
    expect(positionOf(at, domain)).toBe(0.5);
  });

  it("keeps an axis longer than a minute as it is", () => {
    expect(timelineDomain(0, HOUR)).toEqual({ start: 0, end: HOUR });
  });

  it("labels round times of the zone's own clock", () => {
    expect(labels("2025-12-09T16:03:00Z", "2025-12-09T19:10:00Z", "UTC")).toEqual([
      "17:00",
      "18:00",
      "19:00",
    ]);
    // Half an hour off UTC, so UTC's round hours are not round here.
    expect(labels("2025-12-09T16:03:00Z", "2025-12-09T19:10:00Z", "Asia/Kolkata")).toEqual([
      "Dec 9, 22:00",
      "Dec 9, 23:00",
      "Dec 10, 00:00",
    ]);
  });

  it.each([
    ["the short day in March", "2025-03-09T05:00:00Z", "2025-03-10T04:00:00Z"],
    ["the long day in November", "2025-11-02T04:00:00Z", "2025-11-03T05:00:00Z"],
  ])("keeps the clock's hours over %s", (_name, from, to) => {
    const hours = labels(from, to, "America/New_York").map((label) => label.split(", ")[1]);
    expect(hours.length).toBeGreaterThan(3);
    expect(hours.every((hour) => ["00:00", "06:00", "12:00", "18:00"].includes(hour))).toBe(true);
  });

  it("starts every day at local midnight across a clock change", () => {
    const ticks = timelineTicks(
      { start: us("2025-03-07T12:00:00Z"), end: us("2025-03-12T12:00:00Z") },
      "America/New_York",
      5,
    );
    expect(ticks.map((tick) => tick.label)).toEqual([
      "Mar 8",
      "Mar 9",
      "Mar 10",
      "Mar 11",
      "Mar 12",
    ]);
    expect(ticks[2].at - ticks[1].at).toBe(23 * HOUR);
  });

  it("names the year when the axis crosses one, and never draws more labels than asked", () => {
    const shown = labels("2023-05-01T00:00:00Z", "2026-05-01T00:00:00Z", "UTC", 5);
    expect(shown.length).toBeLessThanOrEqual(5);
    expect(shown[0]).toMatch(/, 20\d\d$/);
  });

  it("labels both ends when no round time fits", () => {
    expect(labels("2025-12-09T16:03:10Z", "2025-12-09T16:04:50Z", "UTC", 2)).toHaveLength(2);
  });
});

describe("times in words", () => {
  const at = us("2025-07-09T16:03:07Z");

  it("names the zone of the moment, summer time included", () => {
    expect(timelineMoment(at, "UTC")).toBe("Jul 9, 16:03 UTC");
    expect(timelineMoment(at, "UTC", true)).toBe("Jul 9, 16:03:07 UTC");
    expect(timelineMoment(at, "America/New_York")).toMatch(/^Jul 9, 12:03 (EDT|GMT-4)$/);
  });

  it("repeats the date only when a range crosses midnight", () => {
    expect(timelineRange({ start: at, end: at + HOUR }, "UTC")).toBe("Jul 9, 16:03 – 17:03 UTC");
    expect(timelineRange({ start: at, end: at + 9 * HOUR }, "UTC")).toBe(
      "Jul 9, 16:03 – Jul 10, 01:03 UTC",
    );
  });
});

describe("marks", () => {
  const domain = { start: 0, end: HOUR };

  it("draws marks that share pixels as one, and keeps every one of them", () => {
    const marks = Array.from({ length: 10_000 }, (_, i) => mark(`m${i}`, (i * HOUR) / 10_000));
    const groups = groupMarks(marks, domain, 800);
    expect(groups.length).toBeLessThanOrEqual(200);
    expect(groups.reduce((sum, group) => sum + group.marks.length, 0)).toBe(10_000);
  });

  it("leaves out marks beyond the axis", () => {
    const marks = [mark("before", -1), mark("in", MINUTE), mark("after", HOUR + 1)];
    expect(groupMarks(marks, domain, 800).map((group) => group.id)).toEqual(["in"]);
  });

  it("finds what lies near a moment in every lane, and counts equal lines", () => {
    const lanes = [
      { key: "a", marks: sortedMarks([mark("a2", 120, "a fired"), mark("a1", 100, "a fired")]) },
      { key: "b", marks: [mark("b1", 105, "b fired"), mark("b2", 900, "b fired")] },
    ];
    const near = marksNear(lanes, 104, 20);
    expect(near.nearest?.id).toBe("b1");
    expect(near.lines).toEqual([
      { lane: "a", tip: "a fired", count: 2 },
      { lane: "b", tip: "b fired", count: 1 },
    ]);
    expect(marksNear(lanes, 104, 20, 1)).toMatchObject({ more: 1 });
    expect(marksNear(lanes, 500, 20)).toEqual({ nearest: null, lines: [], more: 0 });
  });

  it("moves along a lane and to the nearest mark of the next lane that has any", () => {
    const groups = [
      groupMarks([mark("a", 0), mark("b", HOUR)], domain, 800),
      [],
      groupMarks([mark("c", 10 * MINUTE), mark("d", 50 * MINUTE)], domain, 800),
    ];
    const from = { lane: 0, group: 1 };
    expect(moveFocus(groups, from, "ArrowLeft")).toEqual({ lane: 0, group: 0 });
    expect(moveFocus(groups, from, "ArrowRight")).toEqual(from);
    expect(moveFocus(groups, from, "ArrowDown")).toEqual({ lane: 2, group: 1 });
    expect(moveFocus(groups, from, "ArrowUp")).toEqual(from);
    expect(moveFocus(groups, from, "Home")).toEqual({ lane: 0, group: 0 });
    expect(moveFocus(groups, from, "Tab")).toBeNull();
  });
});

describe("the time range", () => {
  const domain = { start: 0, end: 1000 };

  it("reads the same dragged either way, and a click is no range", () => {
    expect(rangeBetween(0.7, 0.2, domain)).toEqual({ start: 200, end: 700 });
    expect(rangeBetween(0.2, 0.7, domain)).toEqual({ start: 200, end: 700 });
    expect(rangeBetween(0.2, 0.202, domain)).toBeNull();
    expect(rangeBetween(-1, 0.5, domain)).toEqual({ start: 0, end: 500 });
  });

  it("moves one edge by key and never past the other", () => {
    expect(moveRangeEdge(null, "start", "ArrowRight", domain)).toEqual({ start: 10, end: 1000 });
    expect(moveRangeEdge({ start: 10, end: 500 }, "start", "End", domain)).toEqual({
      start: 490,
      end: 500,
    });
    expect(moveRangeEdge({ start: 100, end: 500 }, "end", "PageUp", domain)).toEqual({
      start: 100,
      end: 600,
    });
    expect(moveRangeEdge({ start: 10, end: 1000 }, "start", "Home", domain)).toBeNull();
    expect(moveRangeEdge(null, "end", "Tab", domain)).toBeUndefined();
  });
});
