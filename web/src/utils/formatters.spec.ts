// Copyright 2026 OpenObserve Inc.

import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";

import i18n from "@/locales";
import store from "@/stores";

// Mock @/utils/date before importing formatters
vi.mock("@/utils/date", () => ({
  formatDate: vi.fn((value: any) => String(value)),
}));

import {
  formatMs,
  b64EncodeUnicode,
  b64DecodeUnicode,
  b64DecodeUnicodeSafe,
  smartDecodeVrlFunction,
  b64EncodeStandard,
  b64DecodeStandard,
  convertToTitleCase,
  truncateText,
  identifierBreaks,
  formatLargeNumber,
  formatCompactCount,
  formatEventCount,
  formatSizeFromMB,
  addCommasToNumber,
  formatTimeWithSuffix,
  formatTraceDuration,
  formatTierRule,
  formatDuration,
  durationFormatter,
  maskText,
  convertToCamelCase,
  formatMicrosDuration,
  operatorSymbol,
  minuteOfDayToHhmm,
  formatUtcWindows,
  utcMinuteToTzHhmm,
  timezoneAbbr,
  formatUtcWindowsInTz,
  uiIntlLocale,
  formatOrgListTime,
  formatOrgTime,
  formatOrgRange,
  formatRelative,
  formatElapsed,
  formatCount,
  formatBytes,
} from "./formatters";

// Buffer-based btoa/atob for jsdom
global.btoa = (str: string) => Buffer.from(str, "binary").toString("base64");
global.atob = (str: string) => Buffer.from(str, "base64").toString("binary");

afterEach(() => {
  vi.clearAllMocks();
});

// ---------------------------------------------------------------------------
// b64EncodeUnicode
// ---------------------------------------------------------------------------

describe("b64EncodeUnicode", () => {
  it("round-trips an ASCII string", () => {
    const input = "hello world";
    const encoded = b64EncodeUnicode(input);
    expect(b64DecodeUnicode(encoded!)).toBe(input);
  });

  it("round-trips a unicode string", () => {
    const input = "こんにちは";
    const encoded = b64EncodeUnicode(input);
    expect(b64DecodeUnicode(encoded!)).toBe(input);
  });

  it("round-trips an empty string", () => {
    const encoded = b64EncodeUnicode("");
    expect(encoded).toBe("");
  });

  it("produces URL-safe characters — no +, /, or =", () => {
    // use a string likely to produce those chars in standard base64
    const input = "This is a test string with special chars: >>>???";
    const encoded = b64EncodeUnicode(input);
    expect(encoded).not.toContain("+");
    expect(encoded).not.toContain("/");
    expect(encoded).not.toContain("=");
  });

  it("uses - _ . instead of + / =", () => {
    // Force output chars by using known-input that produces + / = in base64
    // Any long repeating pattern produces padding (=) in standard b64
    const input = "abc";
    const encoded = b64EncodeUnicode(input);
    // Just verify it doesn't contain the non-URL-safe chars
    expect(/[+/=]/.test(encoded!)).toBe(false);
  });

  it("returns null and logs on encoding error", () => {
    // Pass an object that causes encodeURIComponent to fail indirectly
    // by monkey-patching encodeURIComponent temporarily
    const original = global.encodeURIComponent;
    global.encodeURIComponent = () => {
      throw new Error("encode error");
    };

    const result = b64EncodeUnicode("test");

    global.encodeURIComponent = original;
    expect(result).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// b64DecodeUnicode
// ---------------------------------------------------------------------------

describe("b64DecodeUnicode", () => {
  it("decodes a valid URL-safe base64 string", () => {
    const encoded = b64EncodeUnicode("hello world")!;
    expect(b64DecodeUnicode(encoded)).toBe("hello world");
  });

  it("handles - _ . URL-safe substitutions", () => {
    const input = "test data";
    const encoded = b64EncodeUnicode(input)!;
    expect(b64DecodeUnicode(encoded)).toBe(input);
  });

  it("returns undefined and logs on invalid base64", () => {
    const result = b64DecodeUnicode("!!!invalid!!!");

    expect(result).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// b64DecodeUnicodeSafe
// ---------------------------------------------------------------------------

describe("b64DecodeUnicodeSafe", () => {
  it("returns the fallback when input is empty string", () => {
    expect(b64DecodeUnicodeSafe("", "fallback")).toBe("fallback");
  });

  it("returns the fallback when input is null-ish (empty)", () => {
    expect(b64DecodeUnicodeSafe("")).toBe("");
  });

  it("returns decoded string for valid input", () => {
    const encoded = b64EncodeUnicode("decoded value")!;
    expect(b64DecodeUnicodeSafe(encoded)).toBe("decoded value");
  });

  it("returns fallback when decoding fails", () => {
    const result = b64DecodeUnicodeSafe("!!!invalid!!!", "default-fallback");

    expect(result).toBe("default-fallback");
  });
});

// ---------------------------------------------------------------------------
// smartDecodeVrlFunction
// ---------------------------------------------------------------------------

describe("smartDecodeVrlFunction", () => {
  it("returns empty string for null input", () => {
    expect(smartDecodeVrlFunction(null)).toBe("");
  });

  it("returns empty string for undefined input", () => {
    expect(smartDecodeVrlFunction(undefined)).toBe("");
  });

  it("returns empty string for empty string input", () => {
    expect(smartDecodeVrlFunction("")).toBe("");
  });

  it("returns the original for plain text that is not base64", () => {
    // Plain text with spaces can't be base64, decode will fail → returns input
    const result = smartDecodeVrlFunction("plain text with spaces");
    // Either returns the original or the decoded; for non-base64, decoding fails
    // The function returns vrlFunction on decode failure
    expect(typeof result).toBe("string");
    expect(result.length).toBeGreaterThan(0);
  });

  it("returns single-decoded string for a single-encoded value", () => {
    const original = "function code here";
    const encoded = b64EncodeUnicode(original)!;

    const result = smartDecodeVrlFunction(encoded);

    expect(result).toBe(original);
  });

  it("returns fully decoded string for a double-encoded value", () => {
    const original = "function code here";
    const firstEncode = b64EncodeUnicode(original)!;
    const secondEncode = b64EncodeUnicode(firstEncode)!;

    const result = smartDecodeVrlFunction(secondEncode);

    expect(result).toBe(original);
  });
});

// ---------------------------------------------------------------------------
// b64EncodeStandard / b64DecodeStandard
// ---------------------------------------------------------------------------

describe("b64EncodeStandard", () => {
  it("encodes an ASCII string", () => {
    const result = b64EncodeStandard("hello");
    expect(typeof result).toBe("string");
    expect(result!.length).toBeGreaterThan(0);
  });

  it("round-trips a unicode string with b64DecodeStandard", () => {
    const input = "OpenObserve 🔍";
    const encoded = b64EncodeStandard(input)!;
    const decoded = b64DecodeStandard(encoded);
    expect(decoded).toBe(input);
  });

  it("returns undefined and logs on error", () => {
    const original = global.encodeURIComponent;
    global.encodeURIComponent = () => {
      throw new Error("encode error");
    };

    const result = b64EncodeStandard("test");

    global.encodeURIComponent = original;
    expect(result).toBeUndefined();
  });
});

describe("b64DecodeStandard", () => {
  it("decodes a standard base64 string", () => {
    const encoded = b64EncodeStandard("test value")!;
    expect(b64DecodeStandard(encoded)).toBe("test value");
  });

  it("returns undefined and logs on invalid base64", () => {
    const result = b64DecodeStandard("!!!not-base64!!!");

    expect(result).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// convertToTitleCase
// ---------------------------------------------------------------------------

describe("convertToTitleCase", () => {
  it("converts a hyphenated string to title case", () => {
    expect(convertToTitleCase("hello-world")).toBe("Hello World");
  });

  it("handles a single word without hyphens", () => {
    expect(convertToTitleCase("logs")).toBe("Logs");
  });

  it("handles multiple hyphens", () => {
    expect(convertToTitleCase("my-very-long-name")).toBe("My Very Long Name");
  });
});

// ---------------------------------------------------------------------------
// truncateText
// ---------------------------------------------------------------------------

describe("truncateText", () => {
  it("appends … and limits length when text exceeds maxLength", () => {
    const result = truncateText("hello world", 8);
    expect(result.endsWith("…")).toBe(true);
    expect(result.length).toBe(8);
  });

  it("returns unchanged text when length is exactly maxLength", () => {
    expect(truncateText("hello", 5)).toBe("hello");
  });

  it("returns unchanged text when shorter than maxLength", () => {
    expect(truncateText("hi", 10)).toBe("hi");
  });

  it("returns the input unchanged for empty string", () => {
    expect(truncateText("", 5)).toBe("");
  });

  it("returns the input unchanged for null-ish input", () => {
    expect(truncateText(null as any, 5)).toBe(null);
  });
});

// ---------------------------------------------------------------------------
// formatLargeNumber
// ---------------------------------------------------------------------------

describe("formatLargeNumber", () => {
  it("returns empty string for undefined", () => {
    expect(formatLargeNumber(undefined as any)).toBe("");
  });

  it("returns empty string for null", () => {
    expect(formatLargeNumber(null as any)).toBe("");
  });

  it("returns the number as string when < 1000", () => {
    expect(formatLargeNumber(999)).toBe("999");
  });

  it("formats numbers >= 1000 with K suffix", () => {
    expect(formatLargeNumber(1500)).toBe("1.5K");
  });

  it("formats numbers >= 1_000_000 with M suffix", () => {
    expect(formatLargeNumber(2_500_000)).toBe("2.5M");
  });

  it("formats numbers >= 1_000_000_000 with B suffix", () => {
    expect(formatLargeNumber(3_000_000_000)).toBe("3.0B");
  });

  it("moves to the next unit when rounding reaches 1000", () => {
    expect(formatLargeNumber(999_949)).toBe("999.9K");
    expect(formatLargeNumber(999_950)).toBe("1.0M");
    expect(formatLargeNumber(999_999)).toBe("1.0M");
    expect(formatLargeNumber(999_999_999)).toBe("1.0B");
  });
});

// ---------------------------------------------------------------------------
// formatEventCount
// ---------------------------------------------------------------------------

describe("formatEventCount", () => {
  it("prints counts below 100 000 exactly, with thousands separators like the rows beside them", () => {
    expect(formatEventCount(99_999)).toBe("99,999");
    expect(formatEventCount(79_212)).toBe("79,212");
    expect(formatEventCount(2_003)).toBe("2,003");
    expect(formatEventCount(999)).toBe("999");
    expect(formatEventCount(0)).toBe("0");
    // A fractional measure keeps its decimals untouched rather than getting commas inside them.
    expect(formatEventCount(1234.5678)).toBe("1234.5678");
  });

  it("formats larger counts with one decimal and drops a trailing .0", () => {
    expect(formatEventCount(123_456)).toBe("123.5K");
    expect(formatEventCount(2_000_000)).toBe("2M");
    expect(formatEventCount(2_900_000_000)).toBe("2.9B");
  });

  it("moves to the next unit when rounding reaches 1000", () => {
    expect(formatEventCount(999_949)).toBe("999.9K");
    expect(formatEventCount(999_950)).toBe("1M");
    expect(formatEventCount(999_999)).toBe("1M");
    expect(formatEventCount(999_999_999)).toBe("1B");
    expect(formatEventCount(999_990_000_000)).toBe("1T");
  });

  it("stays on T past the largest unit", () => {
    expect(formatEventCount(1e15)).toBe("1000T");
  });
});

describe("formatCompactCount", () => {
  it("keeps counts below 1000 exact", () => {
    expect(formatCompactCount(0)).toBe("0");
    expect(formatCompactCount(999)).toBe("999");
  });

  it("abbreviates from 1000 and drops a trailing .0", () => {
    expect(formatCompactCount(1000)).toBe("1K");
    expect(formatCompactCount(23000)).toBe("23K");
    expect(formatCompactCount(819525)).toBe("819.5K");
    expect(formatCompactCount(225552388)).toBe("225.6M");
    expect(formatCompactCount(25_900_000_000)).toBe("25.9B");
  });

  it("promotes a value that rounds up to the next unit", () => {
    expect(formatCompactCount(999_950)).toBe("1M");
    expect(formatCompactCount(999_999_999)).toBe("1B");
  });

  it("handles negatives and non-finite input", () => {
    expect(formatCompactCount(-23000)).toBe("-23K");
    expect(formatCompactCount(Number.NaN)).toBe("");
    expect(formatCompactCount(Number.POSITIVE_INFINITY)).toBe("");
  });
});

// ---------------------------------------------------------------------------
// formatSizeFromMB
// ---------------------------------------------------------------------------

describe("formatSizeFromMB", () => {
  it("returns '0 MB' for NaN input", () => {
    expect(formatSizeFromMB("not-a-number")).toBe("0 MB");
  });

  it("formats a value in MB", () => {
    expect(formatSizeFromMB("500")).toBe("500.00 MB");
  });

  it("converts 1024 MB to GB", () => {
    expect(formatSizeFromMB("1024")).toBe("1.00 GB");
  });

  it("rounds very small positive values to 0.01 MB", () => {
    // A very small positive value (e.g. 0.000001 MB) should show 0.01 MB
    expect(formatSizeFromMB("0.000001")).toBe("0.01 MB");
  });

  it("moves up a unit when rounding would print 1024.00", () => {
    expect(formatSizeFromMB(1023.994)).toBe("1023.99 MB");
    expect(formatSizeFromMB(1023.996)).toBe("1.00 GB");
    expect(formatSizeFromMB(1024 * 1024 - 0.001)).toBe("1.00 TB");
    expect(formatSizeFromMB(1024 ** 3 - 1)).toBe("1.00 PB");
  });

  it("stays in PB, its largest unit", () => {
    expect(formatSizeFromMB(1024 ** 4)).toBe("1024.00 PB");
  });
});

// ---------------------------------------------------------------------------
// addCommasToNumber
// ---------------------------------------------------------------------------

describe("addCommasToNumber", () => {
  it("returns '0' for null", () => {
    expect(addCommasToNumber(null as any)).toBe("0");
  });

  it("returns '0' for undefined", () => {
    expect(addCommasToNumber(undefined as any)).toBe("0");
  });

  it("returns number without commas for small value", () => {
    expect(addCommasToNumber(999)).toBe("999");
  });

  it("adds commas for large numbers", () => {
    expect(addCommasToNumber(1_234_567)).toBe("1,234,567");
  });
});

// ---------------------------------------------------------------------------
// formatTimeWithSuffix
// ---------------------------------------------------------------------------

describe("formatTimeWithSuffix", () => {
  it("returns '0us' for 0", () => {
    expect(formatTimeWithSuffix(0)).toBe("0us");
  });

  it("returns '0us' for falsy value", () => {
    expect(formatTimeWithSuffix(null as any)).toBe("0us");
  });

  it("formats microseconds < 1000 with 'us' suffix", () => {
    expect(formatTimeWithSuffix(500)).toBe("500.00us");
  });

  it("formats microseconds >= 1000 with 'ms' suffix", () => {
    expect(formatTimeWithSuffix(1500)).toBe("1.50ms");
  });

  it("formats microseconds >= 1_000_000 with 's' suffix", () => {
    expect(formatTimeWithSuffix(2_000_000)).toBe("2.00s");
  });

  it("formats microseconds >= 60_000_000 with 'm' suffix", () => {
    expect(formatTimeWithSuffix(120_000_000)).toBe("2.00m");
  });
});

describe("formatTraceDuration", () => {
  it("keeps the short format below a minute", () => {
    for (const us of [0, 500, 1_500, 2_000_000, 59_000_000]) {
      expect(formatTraceDuration(us)).toBe(formatTimeWithSuffix(us));
    }
  });

  it("writes minutes and seconds from a minute up", () => {
    expect(formatTraceDuration(60_000_000)).toBe("1 min");
    expect(formatTraceDuration(75_000_000)).toBe("1 min 15 s");
    expect(formatTraceDuration(299_980_000)).toBe("4 min 59 s");
    expect(formatTraceDuration(3_720_000_000)).toBe("1 h 2 min");
  });

  it("never prints 60 seconds just under a minute", () => {
    expect(formatTraceDuration(59_990_000)).toBe("59.99s");
    expect(formatTraceDuration(59_996_000)).toBe("1 min");
  });
});

// ---------------------------------------------------------------------------
// formatDuration
// ---------------------------------------------------------------------------

describe("formatDuration", () => {
  it("returns '0 sec' for 0", () => {
    expect(formatDuration(0)).toBe("0 sec");
  });

  it("returns '0 sec' for falsy value", () => {
    expect(formatDuration(null as any)).toBe("0 sec");
  });

  it("formats durations <= 60s in seconds", () => {
    expect(formatDuration(30_000)).toBe("30.00 sec");
  });

  it("formats durations > 60s in minutes", () => {
    expect(formatDuration(90_000)).toBe("1.50 min");
  });

  it("formats exactly 60s in minutes instead of 60.00 sec", () => {
    expect(formatDuration(60_000)).toBe("1.00 min");
  });

  it("formats durations > 3600s in hours", () => {
    expect(formatDuration(3_700_000)).toBe("1.03 hr");
  });

  it("formats exactly one hour in hours instead of 60.00 min", () => {
    expect(formatDuration(3_600_000)).toBe("1.00 hr");
  });

  it("formats durations > 86400s in days and hours", () => {
    const result = formatDuration(90_000_000);
    expect(result).toContain("days");
    expect(result).toContain("hr");
  });

  it("shows only the leftover hours after whole days", () => {
    expect(formatDuration(90_000_000)).toBe("1.00 days 1.00 hr");
  });

  it("counts whole days so the leftover hours are not counted twice", () => {
    expect(formatDuration(129_600_000)).toBe("1.00 days 12.00 hr");
    expect(formatDuration(302_400_000)).toBe("3.00 days 12.00 hr");
  });

  it("formats exactly one day with zero leftover hours", () => {
    expect(formatDuration(86_400_000)).toBe("1.00 days 0.00 hr");
  });

  it("moves to minutes when the seconds round up to 60", () => {
    expect(formatDuration(59_994)).toBe("59.99 sec");
    expect(formatDuration(59_996)).toBe("1.00 min");
  });

  it("moves to hours when the minutes round up to 60", () => {
    expect(formatDuration(3_599_706)).toBe("1.00 hr");
  });

  it("moves to days when the hours round up to 24", () => {
    expect(formatDuration(86_399_000)).toBe("1.00 days 0.00 hr");
  });
});

// ---------------------------------------------------------------------------
// durationFormatter
// ---------------------------------------------------------------------------

describe("durationFormatter", () => {
  it("returns 'Invalid duration' for negative values", () => {
    expect(durationFormatter(-1)).toBe("Invalid duration");
  });

  it("formats 0 seconds", () => {
    expect(durationFormatter(0)).toBe("0s");
  });

  it("formats seconds < 60", () => {
    expect(durationFormatter(45)).toBe("45s");
  });

  it("formats minutes and seconds (60-3599s)", () => {
    expect(durationFormatter(90)).toBe("1m 30s");
  });

  it("formats only minutes when seconds = 0", () => {
    expect(durationFormatter(120)).toBe("2m");
  });

  it("formats hours, minutes, seconds (3600-86399s)", () => {
    expect(durationFormatter(3661)).toBe("1h 1m 1s");
  });

  it("formats only hours when minutes and seconds = 0", () => {
    expect(durationFormatter(3600)).toBe("1h");
  });

  it("formats days, hours, minutes, seconds (>= 86400s)", () => {
    expect(durationFormatter(90061)).toBe("1d 1h 1m 1s");
  });

  it("formats only days when hours/minutes/seconds = 0", () => {
    expect(durationFormatter(86400)).toBe("1d");
  });
});

// ---------------------------------------------------------------------------
// maskText
// ---------------------------------------------------------------------------

describe("maskText", () => {
  it("returns the input unchanged", () => {
    expect(maskText("sensitive data")).toBe("sensitive data");
  });

  it("returns empty string unchanged", () => {
    expect(maskText("")).toBe("");
  });
});

// ---------------------------------------------------------------------------
// convertToCamelCase
// ---------------------------------------------------------------------------

describe("convertToCamelCase", () => {
  it("returns empty string for empty input", () => {
    expect(convertToCamelCase("")).toBe("");
  });

  it("returns empty string for null-ish input", () => {
    expect(convertToCamelCase(null as any)).toBe("");
  });

  it("capitalizes first char and lowercases rest", () => {
    expect(convertToCamelCase("hello")).toBe("Hello");
  });

  it("lowercases all subsequent chars of an ALLCAPS string", () => {
    expect(convertToCamelCase("HELLO")).toBe("Hello");
  });

  it("handles single character", () => {
    expect(convertToCamelCase("a")).toBe("A");
  });
});

// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------

describe("formatMicrosDuration", () => {
  // Table-driven: the whole contract is "which units survive at which span".
  it.each([
    [45 * 1_000_000, "45s"],
    [4 * 60 * 1_000_000, "4m"],
    [(4 * 60 + 12) * 1_000_000, "4m 12s"],
    [2 * 3600 * 1_000_000, "2h"],
    [(2 * 3600 + 30 * 60) * 1_000_000, "2h 30m"],
    [3 * 86400 * 1_000_000, "3d"],
    [(3 * 86400 + 3600) * 1_000_000, "3d 1h"],
  ])("formats %i micros as %s", (micros, expected) => {
    expect(formatMicrosDuration(micros)).toBe(expected);
  });

  it("renders zero as zero seconds, not an em dash", () => {
    expect(formatMicrosDuration(0)).toBe("0s");
  });

  // Clock skew across nodes can produce a negative span; showing "-3s" would
  // read as a real measurement.
  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY])("renders an em dash for %s", (micros) => {
    expect(formatMicrosDuration(micros)).toBe("—");
  });
});

// ---------------------------------------------------------------------------
// operatorSymbol / minuteOfDayToHhmm / formatUtcWindows (model pricing)
// ---------------------------------------------------------------------------

describe("operatorSymbol", () => {
  it("maps the six comparison operators to display symbols", () => {
    expect(operatorSymbol("gt")).toBe(">");
    expect(operatorSymbol("gte")).toBe("≥");
    expect(operatorSymbol("lt")).toBe("<");
    expect(operatorSymbol("lte")).toBe("≤");
    expect(operatorSymbol("eq")).toBe("=");
    expect(operatorSymbol("neq")).toBe("≠");
  });

  it("returns the input unchanged for unknown operators", () => {
    expect(operatorSymbol("between")).toBe("between");
  });
});

describe("minuteOfDayToHhmm", () => {
  it("formats minutes past midnight as zero-padded HH:MM", () => {
    expect(minuteOfDayToHhmm(0)).toBe("00:00");
    expect(minuteOfDayToHhmm(60)).toBe("01:00");
    expect(minuteOfDayToHhmm(605)).toBe("10:05");
    expect(minuteOfDayToHhmm(1439)).toBe("23:59");
  });

  it("renders exactly 1440 as 24:00 (an end-of-day bound, not a wrap)", () => {
    expect(minuteOfDayToHhmm(1440)).toBe("24:00");
  });

  it("normalises out-of-range and negative minutes into the day", () => {
    expect(minuteOfDayToHhmm(1500)).toBe("01:00");
    expect(minuteOfDayToHhmm(-60)).toBe("23:00");
  });
});

describe("formatTierRule", () => {
  const labels: Record<string, string> = {
    "modelPricing.ruleOpIn": "is one of",
    "modelPricing.ruleOpNotIn": "is not one of",
    "modelPricing.ruleOpExists": "is set",
    "modelPricing.ruleOpNotExists": "is not set",
  };
  const t = (key: string) => labels[key] ?? key;

  it("labels set rules through t and counts extra keys", () => {
    expect(
      formatTierRule(
        {
          keys: ["openai.response.service_tier", "openai.request.service_tier"],
          op: "in",
          values: ["flex", "priority"],
        },
        t,
      ),
    ).toBe("openai.response.service_tier +1 is one of flex, priority");
    expect(formatTierRule({ keys: ["speed"], op: "not_in", values: ["fast"] }, t)).toBe(
      "speed is not one of fast",
    );
  });

  it("renders presence and comparison rules", () => {
    expect(formatTierRule({ keys: ["speed"], op: "exists" }, t)).toBe("speed is set");
    expect(formatTierRule({ keys: ["speed"], op: "not_exists" }, t)).toBe("speed is not set");
    expect(formatTierRule({ keys: ["usage.input"], op: "gte", value: 272000 }, t)).toBe(
      "usage.input ≥ 272000",
    );
  });

  it("skips blank keys and tolerates a missing operator", () => {
    expect(formatTierRule({ keys: [" ", "service_tier"], values: ["flex"] }, t)).toBe(
      "service_tier is one of flex",
    );
  });
});

describe("formatUtcWindows", () => {
  it("joins windows as comma-separated ranges with a UTC suffix", () => {
    expect(
      formatUtcWindows([
        { start_minute: 60, end_minute: 240 },
        { start_minute: 360, end_minute: 600 },
      ]),
    ).toBe("01:00–04:00, 06:00–10:00 UTC");
  });

  it("keeps a midnight-wrapping window as start–end", () => {
    expect(formatUtcWindows([{ start_minute: 1320, end_minute: 120 }])).toBe("22:00–02:00 UTC");
  });

  it("returns an empty string for no windows", () => {
    expect(formatUtcWindows([])).toBe("");
    expect(formatUtcWindows(undefined as any)).toBe("");
  });
});

describe("utcMinuteToTzHhmm", () => {
  it("converts a UTC minute into the target timezone (fixed-offset zone)", () => {
    // Asia/Kolkata is UTC+5:30 year-round — no DST flakiness.
    expect(utcMinuteToTzHhmm(60, "Asia/Kolkata")).toBe("06:30");
    expect(utcMinuteToTzHhmm(0, "Asia/Kolkata")).toBe("05:30");
  });

  it("wraps past midnight in the target timezone", () => {
    // 22:00 UTC = 03:30 next day in Kolkata.
    expect(utcMinuteToTzHhmm(1320, "Asia/Kolkata")).toBe("03:30");
  });

  it("is identity for UTC", () => {
    expect(utcMinuteToTzHhmm(600, "UTC")).toBe("10:00");
  });

  it("returns empty string for an unknown timezone", () => {
    expect(utcMinuteToTzHhmm(60, "Not/AZone")).toBe("");
  });
});

describe("timezoneAbbr", () => {
  it("returns a short display name for a valid zone", () => {
    const abbr = timezoneAbbr("Asia/Kolkata");
    expect(abbr.length).toBeGreaterThan(0);
    expect(abbr).not.toBe("Asia/Kolkata");
  });

  it("falls back to the input for an unknown zone", () => {
    expect(timezoneAbbr("Not/AZone")).toBe("Not/AZone");
  });
});

describe("formatUtcWindowsInTz", () => {
  it("converts each window and appends the zone abbreviation", () => {
    const out = formatUtcWindowsInTz(
      [
        { start_minute: 60, end_minute: 240 },
        { start_minute: 360, end_minute: 600 },
      ],
      "Asia/Kolkata",
    );
    expect(out).toContain("06:30–09:30");
    expect(out).toContain("11:30–15:30");
    expect(out).toContain(timezoneAbbr("Asia/Kolkata"));
  });

  it("returns empty when the zone is UTC-equivalent — nothing to convert", () => {
    expect(formatUtcWindowsInTz([{ start_minute: 60, end_minute: 240 }], "UTC")).toBe("");
  });

  it("returns empty for no windows, missing zone, or an unknown zone", () => {
    expect(formatUtcWindowsInTz([], "Asia/Kolkata")).toBe("");
    expect(formatUtcWindowsInTz([{ start_minute: 60, end_minute: 240 }], "")).toBe("");
    expect(formatUtcWindowsInTz([{ start_minute: 60, end_minute: 240 }], "Not/AZone")).toBe("");
  });
});

describe("formatMs", () => {
  it("uses ms under a second and two-decimal seconds from a second up", () => {
    expect(formatMs(0)).toBe("0 ms");
    expect(formatMs(85)).toBe("85 ms");
    expect(formatMs(999)).toBe("999 ms");
    expect(formatMs(1000)).toBe("1.00 s");
    expect(formatMs(62579)).toBe("62.58 s");
  });

  it("shows a dash for no value", () => {
    expect(formatMs(null)).toBe("—");
  });
});

describe("assistant formatters", () => {
  const TZ = "Asia/Kolkata";
  // 2026-10-14 13:57 in Kolkata (+05:30).
  const NOW = Date.UTC(2026, 9, 14, 8, 27);
  let previousLocale: string;

  const setLocale = (locale: string) => {
    (i18n.global as unknown as { locale: string }).locale = locale;
  };

  beforeEach(() => {
    previousLocale = (i18n.global as unknown as { locale: string }).locale;
  });

  afterEach(() => setLocale(previousLocale));

  describe("uiIntlLocale", () => {
    it("maps the app language to its Intl tag", () => {
      setLocale("en-us");
      expect(uiIntlLocale()).toBe("en-US");
      setLocale("de");
      expect(uiIntlLocale()).toBe("de-DE");
    });

    it("tries an unmapped tag such as the en-XA pseudo-locale as-is", () => {
      setLocale("en-XA");
      expect(uiIntlLocale()).toBe("en-XA");
    });

    it("never reads navigator.language", () => {
      const spy = vi.spyOn(window.navigator, "language", "get");
      setLocale("en-us");
      uiIntlLocale();
      formatCount(1);
      expect(spy).not.toHaveBeenCalled();
    });
  });

  describe("formatOrgListTime", () => {
    beforeEach(() => setLocale("en-us"));
    const at = (y: number, m: number, d: number) => Date.UTC(y, m, d, 12, 0);
    const now = at(2026, 10, 28);

    it("renders the clock today, the weekday within a week, then the date with the year once it differs", () => {
      expect(formatOrgListTime(now, { timeZone: "UTC", now })).toBe("12:00");
      expect(formatOrgListTime(at(2026, 10, 25), { timeZone: "UTC", now })).toBe("Wed");
      expect(formatOrgListTime(at(2026, 10, 21), { timeZone: "UTC", now })).toBe("Nov 21");
      expect(formatOrgListTime(at(2025, 10, 28), { timeZone: "UTC", now })).toBe("Nov 28, 2025");
    });

    it("keeps a stamp ahead of the clock on the clock, never a date", () => {
      expect(formatOrgListTime(now + 60_000, { timeZone: "UTC", now })).toBe("12:01");
    });
  });

  describe("formatOrgTime", () => {
    beforeEach(() => setLocale("en-us"));

    it("renders today at minute precision in the org zone", () => {
      expect(formatOrgTime(NOW, { timeZone: TZ, precision: "minute", now: NOW })).toBe("13:57");
      expect(formatOrgTime(NOW, { timeZone: "UTC", now: NOW })).toBe("08:27");
    });

    it("renders this week with the weekday and older with the date", () => {
      expect(formatOrgTime(NOW - 86_400_000, { timeZone: TZ, now: NOW })).toBe("Tue 13:57");
      expect(formatOrgTime(Date.UTC(2026, 9, 5, 8, 27), { timeZone: TZ, now: NOW })).toBe(
        "Oct 5 13:57",
      );
      expect(formatOrgTime(Date.UTC(2025, 9, 5, 8, 27), { timeZone: TZ, now: NOW })).toBe(
        "Oct 5, 2025 13:57",
      );
    });

    it("uses the org day, not the UTC day", () => {
      // 23:50 UTC on the 13th is already the 14th in Kolkata.
      const lateUtc = Date.UTC(2026, 9, 13, 23, 50);
      expect(formatOrgTime(lateUtc, { timeZone: TZ, now: NOW })).toBe("05:20");
    });

    it("renders the absolute tooltip form and the inline zone", () => {
      expect(formatOrgTime(NOW, { timeZone: TZ, absolute: true })).toBe(
        "2026-10-14 13:57 GMT+5:30",
      );
      expect(formatOrgTime(NOW, { timeZone: TZ, showZone: true, now: NOW })).toBe("13:57 GMT+5:30");
    });

    it("renders in the en-XA pseudo-locale without throwing", () => {
      setLocale("en-XA");
      expect(formatOrgTime(NOW, { timeZone: TZ, now: NOW })).toBe("13:57");
    });

    it("defaults to the org zone from the store", () => {
      const previous = store.state.timezone;
      store.state.timezone = TZ;
      try {
        expect(formatOrgTime(NOW, { now: NOW })).toBe("13:57");
        expect(formatOrgRange(NOW - 15 * 60_000, NOW)).toBe("13:42–13:57 GMT+5:30");
        store.state.timezone = "UTC";
        expect(formatOrgTime(NOW, { now: NOW })).toBe("08:27");
      } finally {
        store.state.timezone = previous;
      }
    });
  });

  describe("formatOrgRange", () => {
    beforeEach(() => setLocale("en-us"));

    it("names one zone and joins the ends with an en dash", () => {
      expect(formatOrgRange(NOW - 15 * 60_000, NOW + 60_000, { timeZone: TZ })).toBe(
        "13:42–13:58 GMT+5:30",
      );
    });

    it("dates both ends when they fall on different org days", () => {
      expect(formatOrgRange(NOW - 86_400_000, NOW, { timeZone: TZ })).toBe(
        "Oct 13 13:57 – Oct 14 13:57 GMT+5:30",
      );
    });
  });

  describe("formatRelative", () => {
    it("speaks recency in the UI locale's short style", () => {
      setLocale("en-us");
      expect(formatRelative(NOW - 10_000, NOW)).toBe("just now");
      expect(formatRelative(NOW + 10_000, NOW)).toBe("just now");
      expect(formatRelative(NOW - 3 * 60_000, NOW)).toBe("3 min. ago");
      expect(formatRelative(NOW - 2 * 3_600_000, NOW)).toBe("2 hr. ago");
      expect(formatRelative(NOW - 86_400_000, NOW)).toBe("1 day ago");
      setLocale("en-gb");
      expect(formatRelative(NOW - 3 * 60_000, NOW)).toBe("3 min ago");
      setLocale("de");
      expect(formatRelative(NOW - 3 * 60_000, NOW)).toBe("vor 3 Min.");
    });

    it("picks the unit after rounding, so the edge of a unit reads as the next one", () => {
      setLocale("en-us");
      expect(formatRelative(NOW - 3_569_000, NOW)).toBe("59 min. ago");
      expect(formatRelative(NOW - 3_599_000, NOW)).toBe("1 hr. ago");
      expect(formatRelative(NOW + 3_599_000, NOW)).toBe("in 1 hr.");
      expect(formatRelative(NOW - 23.4 * 3_600_000, NOW)).toBe("23 hr. ago");
      expect(formatRelative(NOW - 23.6 * 3_600_000, NOW)).toBe("1 day ago");
      expect(formatRelative(NOW - 29.6 * 86_400_000, NOW)).toBe("1 mo. ago");
      expect(formatRelative(NOW - 360 * 86_400_000, NOW)).toBe("1 yr. ago");
    });
  });

  describe("formatElapsed", () => {
    beforeEach(() => setLocale("en-us"));

    it("renders milliseconds, seconds and minutes with seconds", () => {
      expect(formatElapsed(380)).toBe("380 ms");
      expect(formatElapsed(380.4)).toBe("380 ms");
      expect(formatElapsed(999.4)).toBe("999 ms");
      expect(formatElapsed(999.6)).toBe("1 s");
      expect(formatElapsed(12_400)).toBe("12 s");
      expect(formatElapsed(64_000)).toBe("1 min 4 s");
      expect(formatElapsed(120_000)).toBe("2 min");
      expect(formatElapsed(3_900_000)).toBe("1 h 5 min");
    });

    it("groups the number by the UI locale and keeps the SI symbol", () => {
      setLocale("de");
      expect(formatElapsed(12_400)).toBe("12 s");
      expect(formatElapsed(64_000)).toBe("1 min 4 s");
    });

    it("renders an impossible duration as a dash", () => {
      expect(formatElapsed(-1)).toBe("—");
      expect(formatElapsed(Number.NaN)).toBe("—");
    });

    it("leaves the older formatDuration output alone", () => {
      expect(formatDuration(1500)).not.toBe(formatElapsed(1500));
    });
  });

  describe("formatCount and formatBytes", () => {
    it("groups digits by the UI locale; the caller pluralises", () => {
      setLocale("en-us");
      expect(formatCount(1000)).toBe("1,000");
      setLocale("de");
      expect(formatCount(1000)).toBe("1.000");
      setLocale("en-XA");
      expect(formatCount(1000)).toBe("1,000");
    });

    it("renders binary sizes with one decimal", () => {
      setLocale("en-us");
      expect(formatBytes(512)).toBe("512 B");
      expect(formatBytes(2.3 * 1024 * 1024)).toBe("2.3 MB");
      expect(formatBytes(1024)).toBe("1 KB");
      expect(formatBytes(-5)).toBe("—");
    });
  });
});

describe("identifierBreaks", () => {
  it.each([
    ["VPC_Flow_Rejected__vpc.log", ["VPC_", "Flow_", "Rejected_", "_", "vpc.", "log"]],
    ["k8s/pod:cpu-high", ["k8s/", "pod:", "cpu-", "high"]],
    ["plain", ["plain"]],
  ])("breaks %s only after its separators", (name, parts) => {
    expect(identifierBreaks(name)).toEqual(parts);
  });
});
