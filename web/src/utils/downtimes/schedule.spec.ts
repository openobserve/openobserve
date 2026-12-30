// Copyright 2026 OpenObserve Inc.

import { describe, it, expect } from "vitest";
import { gt } from "@/types/i18n";
import type { DowntimeSchedule } from "@/services/downtimes";
import {
  currentOrNextWindow,
  durationInput,
  formatDuration,
  localToUtcMicros,
  parseDuration,
  producesWindow,
  recentWindows,
  scheduleLines,
  scheduleSentence,
  scheduleWithBounds,
  utcMicrosToLocal,
} from "./schedule";

const micros = (iso: string) => Date.parse(iso) * 1000;

const weekly: DowntimeSchedule = {
  repeat: "weekly",
  starts_at: micros("2026-09-13T22:00:00Z"),
  ends_at: null,
  timezone: "Europe/Berlin",
  start_time_local: "02:00",
  duration_secs: 5400,
  weekdays: [7],
};

describe("durations", () => {
  it("parses the forms the Duration field accepts", () => {
    expect(parseDuration("90")).toBe(5400);
    expect(parseDuration("90m")).toBe(5400);
    expect(parseDuration("1h 30m")).toBe(5400);
    expect(parseDuration("1 h 30 min")).toBe(5400);
    expect(parseDuration("2h")).toBe(7200);
    expect(parseDuration("1d 2h")).toBe(93600);
  });

  it("rejects text it cannot read", () => {
    expect(parseDuration("")).toBeNull();
    expect(parseDuration("soon")).toBeNull();
    expect(parseDuration("1h later")).toBeNull();
  });

  it("writes seconds back as input and as text", () => {
    expect(durationInput(5400)).toBe("1h 30m");
    expect(formatDuration(5400, gt)).toBe("1 h 30 min");
    expect(formatDuration(7200, gt)).toBe("2 h");
    expect(formatDuration(2700, gt)).toBe("45 min");
  });
});

describe("zone conversion", () => {
  it("reads a Berlin wall clock as UTC and back", () => {
    const at = localToUtcMicros("2026-09-20", "02:00", "Europe/Berlin");
    expect(at).toBe(micros("2026-09-20T00:00:00Z"));
    expect(utcMicrosToLocal(at as number, "Europe/Berlin")).toEqual({
      date: "2026-09-20",
      time: "02:00",
    });
  });

  it("returns null for a malformed date or time", () => {
    expect(localToUtcMicros("20-09-2026", "02:00", "UTC")).toBeNull();
    expect(localToUtcMicros("2026-09-20", "2am", "UTC")).toBeNull();
    expect(localToUtcMicros("2026-13-01", "00:00", "UTC")).toBeNull();
    expect(localToUtcMicros("2026-02-30", "00:00", "UTC")).toBeNull();
  });
});

describe("currentOrNextWindow", () => {
  it("finds the next Sunday 02:00 Berlin for a weekly rule", () => {
    const now = micros("2026-09-17T12:00:00Z");
    expect(currentOrNextWindow(weekly, now)).toEqual({
      start: micros("2026-09-20T00:00:00Z"),
      end: micros("2026-09-20T01:30:00Z"),
    });
  });

  it("returns the running window when now is inside it, across midnight", () => {
    const daily: DowntimeSchedule = {
      ...weekly,
      repeat: "daily",
      timezone: "UTC",
      start_time_local: "22:00",
      duration_secs: 10 * 3600,
      weekdays: [],
    };
    const now = micros("2026-09-18T03:00:00Z");
    expect(currentOrNextWindow(daily, now)).toEqual({
      start: micros("2026-09-17T22:00:00Z"),
      end: micros("2026-09-18T08:00:00Z"),
    });
  });

  it("skips an occurrence that starts before a mid-day starts_at, as the server does", () => {
    const daily: DowntimeSchedule = {
      ...weekly,
      repeat: "daily",
      timezone: "UTC",
      starts_at: micros("2026-09-17T13:00:00Z"),
      start_time_local: "09:00",
      duration_secs: 3600,
      weekdays: [],
    };
    expect(currentOrNextWindow(daily, micros("2026-09-17T06:00:00Z"))).toEqual({
      start: micros("2026-09-18T09:00:00Z"),
      end: micros("2026-09-18T10:00:00Z"),
    });
    expect(recentWindows(daily, micros("2026-09-19T12:00:00Z"), 5).map((w) => w.start)).toEqual([
      micros("2026-09-18T09:00:00Z"),
      micros("2026-09-19T09:00:00Z"),
    ]);
  });

  it("returns a one-time window until it ends", () => {
    const once: DowntimeSchedule = {
      repeat: "none",
      starts_at: micros("2026-09-19T22:00:00Z"),
      ends_at: micros("2026-09-20T12:00:00Z"),
      timezone: "America/New_York",
      duration_secs: 50400,
      weekdays: [],
    };
    expect(currentOrNextWindow(once, micros("2026-09-19T00:00:00Z"))?.start).toBe(once.starts_at);
    expect(currentOrNextWindow(once, micros("2026-09-21T00:00:00Z"))).toBeNull();
  });

  it("stops after the repeat-until day", () => {
    const ended = { ...weekly, ends_at: micros("2026-09-18T21:59:00Z") };
    expect(currentOrNextWindow(ended, micros("2026-09-17T12:00:00Z"))).toBeNull();
  });

  it("returns a running window that started days ago", () => {
    // Friday 18:00 UTC for 60 h runs until Monday 06:00; Sunday noon is inside it.
    const long: DowntimeSchedule = {
      ...weekly,
      timezone: "UTC",
      start_time_local: "18:00",
      duration_secs: 60 * 3600,
      weekdays: [5],
    };
    expect(currentOrNextWindow(long, micros("2026-09-20T12:00:00Z"))).toEqual({
      start: micros("2026-09-18T18:00:00Z"),
      end: micros("2026-09-21T06:00:00Z"),
    });
  });
});

describe("DST, as the server resolves it", () => {
  const daily = (time: string, duration: number): DowntimeSchedule => ({
    repeat: "daily",
    starts_at: micros("2026-01-01T05:00:00Z"),
    ends_at: null,
    timezone: "America/New_York",
    start_time_local: time,
    duration_secs: duration,
    weekdays: [],
  });

  it("moves a start in the spring-forward gap to the first valid minute", () => {
    expect(localToUtcMicros("2026-03-08", "02:30", "America/New_York")).toBe(
      micros("2026-03-08T07:00:00Z"),
    );
    expect(currentOrNextWindow(daily("02:30", 3600), micros("2026-03-08T06:00:00Z"))?.start).toBe(
      micros("2026-03-08T07:00:00Z"),
    );
  });

  it.each(["UTC", "Asia/Kolkata", "America/New_York", "Europe/Berlin"])(
    "takes the earlier instant of a fall-back hour on a %s host",
    (host) => {
      const saved = process.env.TZ;
      process.env.TZ = host;
      try {
        expect(localToUtcMicros("2026-11-01", "01:30", "America/New_York")).toBe(
          micros("2026-11-01T05:30:00Z"),
        );
        expect(localToUtcMicros("2026-10-25", "02:30", "Europe/Berlin")).toBe(
          micros("2026-10-25T00:30:00Z"),
        );
        expect(
          currentOrNextWindow(daily("01:30", 3600), micros("2026-11-01T04:00:00Z"))?.start,
        ).toBe(micros("2026-11-01T05:30:00Z"));
        // A full-day window that ends in the repeated hour ends at its first occurrence.
        const berlin = { ...daily("02:30", 86_400), timezone: "Europe/Berlin" };
        expect(currentOrNextWindow(berlin, micros("2026-10-24T12:00:00Z"))).toEqual({
          start: micros("2026-10-24T00:30:00Z"),
          end: micros("2026-10-25T00:30:00Z"),
        });
      } finally {
        process.env.TZ = saved;
      }
    },
  );

  it("runs a full-day daily rule midnight to midnight with no overlap and no gap", () => {
    const full = daily("00:00", 86_400);
    expect(currentOrNextWindow(full, micros("2026-03-08T12:00:00Z"))).toEqual({
      start: micros("2026-03-08T05:00:00Z"),
      end: micros("2026-03-09T04:00:00Z"),
    });
    expect(currentOrNextWindow(full, micros("2026-11-02T04:30:00Z"))).toEqual({
      start: micros("2026-11-01T04:00:00Z"),
      end: micros("2026-11-02T05:00:00Z"),
    });
    const weekend = { ...full, repeat: "weekly" as const, weekdays: [6, 7] };
    expect(currentOrNextWindow(weekend, micros("2026-11-02T04:30:00Z"))).toEqual({
      start: micros("2026-11-01T04:00:00Z"),
      end: micros("2026-11-02T05:00:00Z"),
    });
    expect(currentOrNextWindow(weekend, micros("2026-03-08T12:00:00Z"))?.end).toBe(
      micros("2026-03-09T04:00:00Z"),
    );
    for (const now of ["2026-03-11T04:00:00Z", "2026-11-04T05:00:00Z"]) {
      const got = recentWindows(full, micros(now), 5);
      expect(got).toHaveLength(5);
      for (let i = 1; i < got.length; i += 1) expect(got[i].start).toBe(got[i - 1].end);
    }
  });
});

describe("a window never runs past the next start", () => {
  const berlinDaily: DowntimeSchedule = {
    repeat: "daily",
    starts_at: micros("2026-03-01T00:00:00Z"),
    ends_at: null,
    timezone: "Europe/Berlin",
    start_time_local: "00:00",
    duration_secs: 23 * 3600 + 1800,
    weekdays: [],
  };

  it("caps a daily window of 23.5 hours at the next start on spring-forward day, as the server does", () => {
    expect(currentOrNextWindow(berlinDaily, micros("2026-03-29T12:00:00Z"))).toEqual({
      start: micros("2026-03-28T23:00:00Z"),
      end: micros("2026-03-29T22:00:00Z"),
    });
    const ordinary = currentOrNextWindow(berlinDaily, micros("2026-03-25T12:00:00Z"))!;
    expect(ordinary.end - ordinary.start).toBe((23 * 3600 + 1800) * 1_000_000);
  });

  it("keeps the full duration of the last window of a series", () => {
    const last = { ...berlinDaily, ends_at: micros("2026-03-29T21:59:00Z") };
    const w = currentOrNextWindow(last, micros("2026-03-29T12:00:00Z"))!;
    expect(w.end - w.start).toBe((23 * 3600 + 1800) * 1_000_000);
  });

  it("keeps the tail of a weekly window when the next occurrence is days away", () => {
    const saturday: DowntimeSchedule = {
      ...berlinDaily,
      repeat: "weekly",
      start_time_local: "23:30",
      duration_secs: 86_399,
      weekdays: [6],
    };
    const w = currentOrNextWindow(saturday, micros("2026-03-29T22:15:00Z"))!;
    expect(w.start).toBe(micros("2026-03-28T22:30:00Z"));
    expect(w.end).toBe(micros("2026-03-29T22:29:59Z"));
  });
});

describe("a series that starts later", () => {
  it("shows the first window of a weekly series that starts next month", () => {
    const later = { ...weekly, starts_at: micros("2026-10-17T22:00:00Z") };
    expect(currentOrNextWindow(later, micros("2026-09-17T12:00:00Z"))?.start).toBe(
      micros("2026-10-18T00:00:00Z"),
    );
  });

  it("knows a schedule that never produces a window", () => {
    const sundayOnly: DowntimeSchedule = {
      ...weekly,
      starts_at: micros("2026-09-20T22:00:00Z"),
      ends_at: micros("2026-09-25T21:59:00Z"),
    };
    expect(producesWindow(sundayOnly)).toBe(false);
    expect(producesWindow({ ...sundayOnly, ends_at: micros("2026-09-27T21:59:00Z") })).toBe(true);
  });
});

describe("scheduleLines", () => {
  it("splits a weekly rule into its time and its repeat", () => {
    expect(scheduleLines(weekly, gt, "en-US")).toEqual({
      when: "02:00 for 1 h 30 min",
      repeat: "Weekly on Sun · Europe/Berlin",
    });
  });

  it("splits a daily rule", () => {
    expect(scheduleLines({ ...weekly, repeat: "daily", weekdays: [] }, gt, "en-US")).toEqual({
      when: "02:00 for 1 h 30 min",
      repeat: "Daily · Europe/Berlin",
    });
  });

  it("shows the date once when a window starts and ends on the same day", () => {
    const once: DowntimeSchedule = {
      repeat: "none",
      starts_at: micros("2026-09-17T14:10:00Z"),
      ends_at: micros("2026-09-17T16:10:00Z"),
      timezone: "UTC",
      duration_secs: 7200,
      weekdays: [],
    };
    expect(scheduleLines(once, gt, "en-US")).toEqual({
      when: "Thu 17 Sep, 14:10 to 16:10",
      repeat: "Once · UTC",
    });
  });
});

describe("scheduleLines across days", () => {
  it("keeps both dates when the days differ in the schedule's zone only", () => {
    const once: DowntimeSchedule = {
      repeat: "none",
      starts_at: micros("2026-09-17T18:00:00Z"),
      ends_at: micros("2026-09-17T19:00:00Z"),
      timezone: "Asia/Kolkata",
      duration_secs: 3600,
      weekdays: [],
    };
    expect(scheduleLines(once, gt, "en-US").when).toBe("Thu 17 Sep, 23:30 to Fri 18 Sep, 00:30");
  });
});

describe("scheduleSentence", () => {
  it("describes a weekly rule", () => {
    expect(scheduleSentence(weekly, gt, "en-US")).toBe(
      "Weekly on Sun · 02:00 for 1 h 30 min · Europe/Berlin",
    );
  });

  it("describes a daily rule", () => {
    expect(scheduleSentence({ ...weekly, repeat: "daily", weekdays: [] }, gt, "en-US")).toBe(
      "Daily · 02:00 for 1 h 30 min · Europe/Berlin",
    );
  });

  it("describes a one-time window in its own zone", () => {
    const once: DowntimeSchedule = {
      repeat: "none",
      starts_at: micros("2026-09-17T14:10:00Z"),
      ends_at: micros("2026-09-17T16:10:00Z"),
      timezone: "UTC",
      duration_secs: 7200,
      weekdays: [],
    };
    expect(scheduleSentence(once, gt, "en-US")).toBe(
      "Once · Thu 17 Sep, 14:10 to Thu 17 Sep, 16:10 · UTC",
    );
  });

  it("names a stored legacy zone by its canonical name", () => {
    expect(
      scheduleSentence(
        { ...weekly, repeat: "daily", weekdays: [], timezone: "Asia/Calcutta" },
        gt,
        "en-US",
      ),
    ).toBe("Daily · 02:00 for 1 h 30 min · Asia/Kolkata");
  });
});

describe("recentWindows", () => {
  it("returns the last three weekly windows, oldest first", () => {
    const now = micros("2026-09-17T12:00:00Z");
    const starts = ["2026-08-30T00:00:00Z", "2026-09-06T00:00:00Z", "2026-09-13T00:00:00Z"].map(
      micros,
    );
    const withStart = { ...weekly, starts_at: micros("2026-08-01T00:00:00Z") };
    expect(recentWindows(withStart, now, 3).map((w) => w.start)).toEqual(starts);
  });

  it("returns an ended one-time window and nothing for a future one", () => {
    const once: DowntimeSchedule = {
      repeat: "none",
      starts_at: micros("2026-09-10T20:00:00Z"),
      ends_at: micros("2026-09-10T23:00:00Z"),
      timezone: "UTC",
      duration_secs: 10800,
      weekdays: [],
    };
    expect(recentWindows(once, micros("2026-09-17T00:00:00Z"), 3)).toHaveLength(1);
    expect(recentWindows(once, micros("2026-09-01T00:00:00Z"), 3)).toEqual([]);
  });

  const daily: DowntimeSchedule = {
    repeat: "daily",
    starts_at: micros("2026-09-01T00:00:00Z"),
    ends_at: null,
    timezone: "UTC",
    start_time_local: "02:00",
    duration_secs: 3600,
    weekdays: [],
  };

  it("lists no window after a cancel and cuts the one that holds it", () => {
    const now = micros("2026-09-17T12:00:00Z");
    const cancelled = micros("2026-09-14T02:30:00Z");
    expect(recentWindows(daily, now, 3, cancelled)).toEqual([
      { start: micros("2026-09-12T02:00:00Z"), end: micros("2026-09-12T03:00:00Z") },
      { start: micros("2026-09-13T02:00:00Z"), end: micros("2026-09-13T03:00:00Z") },
      { start: micros("2026-09-14T02:00:00Z"), end: cancelled },
    ]);
  });

  it("drops a window a cancel starts at and keeps one a cancel ends at whole", () => {
    const now = micros("2026-09-17T12:00:00Z");
    const atStart = recentWindows(daily, now, 1, micros("2026-09-14T02:00:00Z"));
    expect(atStart).toEqual([
      { start: micros("2026-09-13T02:00:00Z"), end: micros("2026-09-13T03:00:00Z") },
    ]);
    const atEnd = recentWindows(daily, now, 1, micros("2026-09-14T03:00:00Z"));
    expect(atEnd).toEqual([
      { start: micros("2026-09-14T02:00:00Z"), end: micros("2026-09-14T03:00:00Z") },
    ]);
    expect(recentWindows(daily, now, 3, micros("2026-08-01T00:00:00Z"))).toEqual([]);
  });

  it("cuts a one-time window at its early end", () => {
    const once: DowntimeSchedule = {
      repeat: "none",
      starts_at: micros("2026-09-10T20:00:00Z"),
      ends_at: micros("2026-09-10T23:00:00Z"),
      timezone: "UTC",
      duration_secs: 10800,
      weekdays: [],
    };
    const now = micros("2026-09-17T00:00:00Z");
    expect(recentWindows(once, now, 3, micros("2026-09-10T21:00:00Z"))).toEqual([
      { start: once.starts_at, end: micros("2026-09-10T21:00:00Z") },
    ]);
    expect(recentWindows(once, now, 3, micros("2026-09-10T19:00:00Z"))).toEqual([]);
  });
});

describe("scheduleWithBounds", () => {
  it("tells recurring rules apart by their first and last day", () => {
    const daily: DowntimeSchedule = { ...weekly, repeat: "daily", weekdays: [] };
    const forever = scheduleWithBounds(daily, gt, "en-US");
    const nextMonthOneDay = scheduleWithBounds(
      {
        ...daily,
        starts_at: micros("2026-10-13T22:00:00Z"),
        ends_at: micros("2026-10-14T21:59:00Z"),
      },
      gt,
      "en-US",
    );
    expect(forever).toBe(
      "Daily · 02:00 for 1 h 30 min · Europe/Berlin, from Mon, Sep 14, 2026 with no end date",
    );
    expect(nextMonthOneDay).toBe(
      "Daily · 02:00 for 1 h 30 min · Europe/Berlin, from Wed, Oct 14, 2026 until Wed, Oct 14, 2026",
    );
  });

  it("adds nothing to a one-time window, whose dates are already in the sentence", () => {
    const once: DowntimeSchedule = {
      ...weekly,
      repeat: "none",
      starts_at: micros("2026-09-17T14:10:00Z"),
      ends_at: micros("2026-09-17T16:10:00Z"),
      weekdays: [],
    };
    expect(scheduleWithBounds(once, gt, "en-US")).toBe(scheduleSentence(once, gt, "en-US"));
  });
});
