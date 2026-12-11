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
import { toZonedTime } from "date-fns-tz";
import {
  bucketFormat,
  chartClockMs,
  formatBucketPointer,
  formatBucketTime,
  formatDate,
  sharedBucketFormat,
  type BucketWidth,
  isTimeSeries,
  isTimeStamp,
  convertOffsetToSeconds,
  getUTCTimestampFromZonedTimestamp,
} from "@/utils/dashboard/dateTimeUtils";

describe("dateTimeUtils", () => {
  describe("formatDate", () => {
    it("formats a date correctly", () => {
      const date = new Date(2024, 0, 15, 10, 30, 45); // Jan 15, 2024 10:30:45
      expect(formatDate(date)).toBe("2024-01-15 10:30:45");
    });

    it("pads single-digit month and day", () => {
      const date = new Date(2024, 2, 5, 9, 5, 3); // Mar 5, 2024 09:05:03
      expect(formatDate(date)).toBe("2024-03-05 09:05:03");
    });

    it("handles midnight (00:00:00)", () => {
      const date = new Date(2024, 11, 31, 0, 0, 0); // Dec 31, 2024
      expect(formatDate(date)).toBe("2024-12-31 00:00:00");
    });

    it("handles end of day (23:59:59)", () => {
      const date = new Date(2024, 0, 1, 23, 59, 59);
      expect(formatDate(date)).toBe("2024-01-01 23:59:59");
    });

    it("includes full year", () => {
      const date = new Date(2025, 5, 20, 12, 0, 0);
      const result = formatDate(date);
      expect(result.startsWith("2025-")).toBe(true);
    });
  });

  describe("isTimeSeries", () => {
    it("returns true for valid ISO 8601 timestamp array", () => {
      const sample = ["2024-01-15T10:30:45", "2024-01-15T11:00:00"];
      expect(isTimeSeries(sample)).toBe(true);
    });

    it("returns false for array with non-ISO values", () => {
      const sample = ["not-a-date", "2024-01-15T10:30:45"];
      expect(isTimeSeries(sample)).toBe(false);
    });

    it("returns false for plain date strings without time", () => {
      const sample = ["2024-01-15"];
      expect(isTimeSeries(sample)).toBe(false);
    });

    it("returns true for single valid ISO timestamp", () => {
      const sample = ["2024-01-15T00:00:00"];
      expect(isTimeSeries(sample)).toBe(true);
    });

    it("returns false for empty string in array", () => {
      const sample = [""];
      expect(isTimeSeries(sample)).toBe(false);
    });

    it("returns false for numeric values", () => {
      const sample = [1234567890123456];
      expect(isTimeSeries(sample)).toBe(false);
    });

    it("handles array with mixed valid/invalid values", () => {
      const sample = ["2024-01-15T10:30:45", "invalid"];
      expect(isTimeSeries(sample)).toBe(false);
    });

    it("returns true for array with all valid ISO timestamps", () => {
      const sample = ["2024-01-15T10:30:45", "2024-02-20T15:45:00", "2024-12-31T23:59:59"];
      expect(isTimeSeries(sample)).toBe(true);
    });
  });

  describe("isTimeStamp", () => {
    const validMicroseconds = ["1234567890123456", "9876543210654321"];
    const invalidValues = ["123", "hello", "12345678901234567"];

    it("returns false when treatAsNonTimestamp is true", () => {
      expect(isTimeStamp(validMicroseconds, true)).toBe(false);
    });

    it("returns true for 16-digit values when treatAsNonTimestamp is false", () => {
      expect(isTimeStamp(validMicroseconds, false)).toBe(true);
    });

    it("returns false for non-16-digit values when treatAsNonTimestamp is false", () => {
      expect(isTimeStamp(invalidValues, false)).toBe(false);
    });

    it("returns true for 16-digit values when treatAsNonTimestamp is null", () => {
      expect(isTimeStamp(validMicroseconds, null)).toBe(true);
    });

    it("returns true for 16-digit values when treatAsNonTimestamp is undefined", () => {
      expect(isTimeStamp(validMicroseconds, undefined)).toBe(true);
    });

    it("returns false for non-16-digit values when treatAsNonTimestamp is null", () => {
      expect(isTimeStamp(["12345"], null)).toBe(false);
    });

    it("returns undefined for unknown treatAsNonTimestamp value", () => {
      // The function has no return for other values (e.g., "auto")
      expect(isTimeStamp(validMicroseconds, "auto")).toBeUndefined();
    });

    it("handles numeric 16-digit values by converting to string", () => {
      const sample = [1234567890123456];
      expect(isTimeStamp(sample, false)).toBe(true);
    });

    it("checks all values in sample (all must be 16-digit)", () => {
      const mixed = ["1234567890123456", "12345"]; // second is not 16 digits
      expect(isTimeStamp(mixed, false)).toBe(false);
    });
  });

  describe("convertOffsetToSeconds", () => {
    const endTimestamp = new Date("2024-01-15T12:00:00Z").getTime();

    it("converts seconds offset correctly", () => {
      const result = convertOffsetToSeconds("30s", endTimestamp);
      expect(result.seconds).toBe(30000); // 30 seconds in ms
      expect(result.periodAsStr).toBe("30 Seconds ago");
    });

    it("converts minutes offset correctly", () => {
      const result = convertOffsetToSeconds("5m", endTimestamp);
      expect(result.seconds).toBe(300000); // 5 minutes in ms
      expect(result.periodAsStr).toBe("5 Minutes ago");
    });

    it("converts hours offset correctly", () => {
      const result = convertOffsetToSeconds("2h", endTimestamp);
      expect(result.seconds).toBe(7200000); // 2 hours in ms
      expect(result.periodAsStr).toBe("2 Hours ago");
    });

    it("converts days offset correctly", () => {
      const result = convertOffsetToSeconds("1d", endTimestamp);
      expect(result.seconds).toBe(86400000); // 1 day in ms
      expect(result.periodAsStr).toBe("1 Day ago");
    });

    it("converts weeks offset correctly (7 days)", () => {
      const result = convertOffsetToSeconds("1w", endTimestamp);
      expect(result.seconds).toBe(604800000); // 7 days in ms
      expect(result.periodAsStr).toBe("1 Week ago");
    });

    it("converts months offset correctly", () => {
      const result = convertOffsetToSeconds("1M", endTimestamp);
      expect(result.seconds).toBeGreaterThan(0);
      expect(result.periodAsStr).toBe("1 Month ago");
    });

    it("returns 0 seconds for invalid unit", () => {
      const result = convertOffsetToSeconds("5x", endTimestamp);
      expect(result.seconds).toBe(0);
      expect(result.periodAsStr).toBe("");
    });

    it("returns 0 seconds for NaN numeric part", () => {
      const result = convertOffsetToSeconds("xs", endTimestamp);
      expect(result.seconds).toBe(0);
      expect(result.periodAsStr).toBe("");
    });

    it("handles 2-week offset (14 days)", () => {
      const result = convertOffsetToSeconds("2w", endTimestamp);
      expect(result.seconds).toBe(1209600000); // 14 days in ms
      expect(result.periodAsStr).toBe("2 Weeks ago");
    });
  });

  describe("getUTCTimestampFromZonedTimestamp", () => {
    it("returns null for falsy timestampMs", () => {
      expect(getUTCTimestampFromZonedTimestamp(0, "UTC")).toBeNull();
    });

    it("returns null for null timestampMs", () => {
      expect(getUTCTimestampFromZonedTimestamp(null as any, "UTC")).toBeNull();
    });

    it("converts UTC timestamp and returns microseconds", () => {
      // 2024-01-15T12:00:00Z in milliseconds
      const ts = new Date("2024-01-15T12:00:00Z").getTime();
      const result = getUTCTimestampFromZonedTimestamp(ts, "UTC");
      // Result should be in microseconds range (much larger than ms)
      expect(result).toBeGreaterThan(ts);
      // Should be approximately ts * 1000 (within 24h of timezone offset)
      const approxExpected = Math.trunc(ts * 1000);
      expect(Math.abs((result as number) - approxExpected)).toBeLessThan(
        24 * 60 * 60 * 1000 * 1000, // 24h in microseconds
      );
    });

    it("returns a number (microseconds)", () => {
      const ts = new Date("2024-01-15T12:00:00Z").getTime();
      const result = getUTCTimestampFromZonedTimestamp(ts, "UTC");
      expect(typeof result).toBe("number");
      // Microseconds should be much larger than milliseconds
      expect(result).toBeGreaterThan(ts);
    });

    it("returns integer (Math.trunc)", () => {
      const ts = new Date("2024-01-15T12:00:00.500Z").getTime();
      const result = getUTCTimestampFromZonedTimestamp(ts, "UTC");
      expect(Number.isInteger(result)).toBe(true);
    });

    it("handles different timezones", () => {
      const ts = new Date("2024-01-15T12:00:00Z").getTime();
      const utcResult = getUTCTimestampFromZonedTimestamp(ts, "UTC");
      const nyResult = getUTCTimestampFromZonedTimestamp(ts, "America/New_York");
      // Results should differ for different timezones
      expect(utcResult).not.toBe(nyResult);
    });
  });

  describe("bucket formats", () => {
    const HOUR_MS = 3_600_000;
    const DAY_MS = 86_400_000;
    const DAYS = ["2026-12-01T00:00:00Z", "2026-12-02T00:00:00Z", "2026-12-03T00:00:00Z"];
    const HOURS = ["2026-12-07T10:00:00Z", "2026-12-07T11:00:00Z"];
    // UTC buckets, as a histogram without a zone returns them.
    const format = (
      isoStarts: string[],
      widthMs: BucketWidth,
      viewerZone: string,
      offsetMs = 0,
    ) => {
      const wallMs = isoStarts.map(Date.parse);
      const clock = { viewerZone, bucketOffsetMs: offsetMs };
      return bucketFormat(wallMs, widthMs, clock, wallMs[0] - offsetMs);
    };
    const chartTime = (iso: string, viewerZone: string) => toZonedTime(Date.parse(iso), viewerZone);

    it.each([
      ["daily buckets read their date", DAYS, null, "Asia/Kolkata", DAYS[1], "2026-12-02"],
      [
        "a UTC day in New York reads its UTC date, not the evening before",
        DAYS,
        null,
        "America/New_York",
        DAYS[1],
        "2026-12-02",
      ],
      [
        "a time inside a daily bucket reads that bucket's date",
        DAYS,
        null,
        "UTC",
        "2026-12-02T06:15:09Z",
        "2026-12-02",
      ],
      [
        "a lone midnight of a one-day width reads its date",
        ["2026-12-07T00:00:00Z"],
        DAY_MS,
        "America/New_York",
        "2026-12-07T00:00:00Z",
        "2026-12-07",
      ],
      [
        "a lone midnight of a month width reads its date",
        ["2026-12-01T00:00:00Z"],
        "months",
        "America/New_York",
        "2026-12-01T00:00:00Z",
        "2026-12-01",
      ],
      [
        "a lone midnight of unknown width keeps its time",
        ["2026-12-07T00:00:00Z"],
        null,
        "UTC",
        "2026-12-07T00:00:00Z",
        "2026-12-07 00:00",
      ],
      [
        "midnights of an hourly width keep their time",
        ["2026-12-07T00:00:00Z", "2026-12-08T00:00:00Z"],
        HOUR_MS,
        "UTC",
        "2026-12-08T00:00:00Z",
        "2026-12-08 00:00",
      ],
      [
        "a minute bucket reads the viewer's clock",
        ["2026-12-07T10:00:00Z", "2026-12-07T10:01:00Z"],
        null,
        "Asia/Kolkata",
        "2026-12-07T10:01:00Z",
        "2026-12-07 15:31",
      ],
      [
        "a half-minute width keeps the seconds of a whole-minute start",
        ["2026-12-07T10:00:00Z"],
        30_000,
        "UTC",
        "2026-12-07T10:00:00Z",
        "2026-12-07 10:00:00",
      ],
    ] as [string, string[], BucketWidth, string, string, string][])(
      "%s",
      (_, starts, widthMs, viewerZone, x, expected) => {
        expect(
          formatBucketTime(format(starts, widthMs, viewerZone), chartTime(x, viewerZone)),
        ).toBe(expected);
      },
    );

    it("reads the day on the viewer's clock when no bucket zone is given", () => {
      const newYorkMidnights = ["2026-12-01T00:00:00Z", "2026-12-02T00:00:00Z"].map(Date.parse);
      expect(
        formatBucketTime(
          bucketFormat(
            newYorkMidnights,
            null,
            { viewerZone: "America/New_York", bucketOffsetMs: null },
            Date.parse("2026-12-01T05:00:00Z"),
          ),
          chartTime("2026-12-02T05:00:00Z", "America/New_York"),
        ),
      ).toBe("2026-12-02");
    });

    it("keeps the full format for an invalid time instead of throwing", () => {
      const daily = format(DAYS, DAY_MS, "UTC");
      const invalid = formatDate(new Date(Number.NaN));
      expect(formatBucketTime(daily, Number.NaN)).toBe(invalid);
      expect(formatBucketPointer(daily, Number.NaN, false)).toBe(invalid);
    });

    it.each([
      [
        "a snapped pointer reads like the point it sits on",
        DAYS,
        null,
        "2026-12-02T00:00:00Z",
        true,
        "2026-12-02",
      ],
      [
        "an unsnapped pointer left of a start names that start",
        DAYS,
        DAY_MS,
        "2026-12-01T23:00:00Z",
        false,
        "2026-12-02",
      ],
      [
        "an unsnapped pointer past the midpoint names the next start",
        DAYS,
        DAY_MS,
        "2026-12-02T13:00:00Z",
        false,
        "2026-12-03",
      ],
      [
        "an unsnapped pointer names the nearest hour on the viewer's clock",
        HOURS,
        HOUR_MS,
        "2026-12-07T10:20:00Z",
        false,
        "2026-12-07 15:30",
      ],
      [
        "starts shifted off midnight round to the shifted grid",
        ["2026-12-01T01:00:00Z", "2026-12-02T01:00:00Z"],
        DAY_MS,
        "2026-12-02T00:00:00Z",
        false,
        "2026-12-02 06:30",
      ],
      [
        "an unsnapped pointer keeps its exact time when the width is unknown",
        DAYS,
        null,
        "2026-12-01T23:00:00Z",
        false,
        "2026-12-02 04:30:00",
      ],
      [
        "an unsnapped pointer keeps its exact time over month buckets",
        DAYS,
        "months",
        "2026-12-01T23:00:00Z",
        false,
        "2026-12-02 04:30:00",
      ],
    ] as [string, string[], BucketWidth, string, boolean, string][])(
      "%s",
      (_, starts, widthMs, x, snapped, expected) => {
        const kolkata = format(starts, widthMs, "Asia/Kolkata");
        expect(formatBucketPointer(kolkata, chartTime(x, "Asia/Kolkata"), snapped)).toBe(expected);
      },
    );

    it.each([
      [
        "the same daily format",
        [format(DAYS, DAY_MS, "UTC"), format(DAYS, DAY_MS, "UTC")],
        "2026-12-02",
      ],
      [
        "a daily and an hourly format",
        [format(DAYS, DAY_MS, "UTC"), format(HOURS, HOUR_MS, "UTC")],
        "2026-12-02 00:00:00",
      ],
      [
        "daily formats in different zones",
        [format(DAYS, DAY_MS, "UTC"), format(DAYS, DAY_MS, "UTC", 19_800_000)],
        "2026-12-02 00:00:00",
      ],
      ["no format", [], "2026-12-02 00:00:00"],
    ])("a tooltip over %s labels a day bucket %s", (_, formats, expected) => {
      expect(formatBucketTime(sharedBucketFormat(formats), chartTime(DAYS[1], "UTC"))).toBe(
        expected,
      );
    });

    it("rounds a pointer on the viewer's clock in real time across a DST change", () => {
      const stepMs = 2 * HOUR_MS;
      const samples = Array.from(
        { length: 30 },
        (_, i) => Date.parse("2026-03-07T05:00:00Z") + i * stepMs,
      );
      const inNewYork = (ms: number) => toZonedTime(ms, "America/New_York");
      const viewerClock = bucketFormat(
        samples.map((ms) => chartClockMs(inNewYork(ms))),
        stepMs,
        { viewerZone: "America/New_York", bucketOffsetMs: null },
        samples[0],
      );
      const pointer = inNewYork(Date.parse("2026-03-08T09:00:00Z") - 60_000);
      expect(formatBucketPointer(viewerClock, pointer, false)).toBe("2026-03-08 05:00");
    });

    it("keeps a shared day but drops the grid when the widths differ", () => {
      const shared = sharedBucketFormat([
        format(DAYS, DAY_MS, "UTC"),
        format(DAYS, 7 * DAY_MS, "UTC"),
      ]);
      const pointer = chartTime("2026-12-01T23:00:00Z", "UTC");
      expect(formatBucketTime(shared, chartTime(DAYS[1], "UTC"))).toBe("2026-12-02");
      expect(formatBucketPointer(shared, pointer, false)).toBe("2026-12-01 23:00:00");
    });

    describe("the panel's tooltip_time_format", () => {
      const daily = format(DAYS, DAY_MS, "America/New_York");
      const hourly = format(HOURS, HOUR_MS, "Asia/Kolkata");
      const day = chartTime(DAYS[1], "America/New_York");
      const hour = chartTime(HOURS[1], "Asia/Kolkata");

      it.each([
        ["unset keeps the bucket's own date", undefined, daily, day, "2026-12-02"],
        ["an unknown value keeps the bucket's own date", "bogus", daily, day, "2026-12-02"],
        ["date keeps a daily bucket's own day", "date", daily, day, "2026-12-02"],
        ["date_time shows the viewer's full time", "date_time", daily, day, "2026-12-01 19:00:00"],
        ["time shows the time alone", "time", daily, day, "19:00:00"],
        ["unset drops an hourly bucket's seconds", undefined, hourly, hour, "2026-12-07 16:30"],
        ["date shows an hourly bucket's date", "date", hourly, hour, "2026-12-07"],
        ["time keeps an hourly bucket's seconds", "time", hourly, hour, "16:30:00"],
      ])("%s", (_, choice, bucket, x, expected) => {
        expect(formatBucketTime(bucket, x, { tooltip_time_format: choice })).toBe(expected);
      });

      it("formats the crosshair's bucket, and the exact pointer when the grid is unknown", () => {
        const pointer = chartTime("2026-12-02T09:00:00Z", "America/New_York");
        const time = { tooltip_time_format: "time" };
        expect(formatBucketPointer(daily, pointer, false, time)).toBe("19:00:00");
        expect(formatBucketPointer(daily, pointer, true, time)).toBe("04:00:00");
        const noGrid = format(DAYS, null, "America/New_York");
        expect(formatBucketPointer(noGrid, pointer, false, { tooltip_time_format: "date" })).toBe(
          "2026-12-02",
        );
      });
    });
  });
});
