// @vitest-environment jsdom
// Tests for the formatting / parsing helpers used across the eval UI.
// These are pure functions with the exception of `showError`, which is mocked
// at the toast boundary.

const mockToast = vi.fn();
vi.mock("@/lib/feedback/Toast/useToast", () => ({
  toast: (args: any) => mockToast(args),
}));

import { describe, it, expect, vi, beforeEach } from "vitest";

import { gt, type TranslateFn } from "@/types/i18n";

import {
  defaultTestValue,
  extractTemplateVariables,
  formatTemplateVariable,
  relativeTime,
  showError,
  splitCsv,
} from "./evalFormat";

beforeEach(() => {
  mockToast.mockClear();
});

describe("splitCsv", () => {
  it("splits on commas and trims each part", () => {
    expect(splitCsv("a, b , c")).toEqual(["a", "b", "c"]);
  });

  it("drops empty entries (handles trailing comma / double commas)", () => {
    expect(splitCsv("a,,b,")).toEqual(["a", "b"]);
  });

  it("returns an empty array for an empty string", () => {
    expect(splitCsv("")).toEqual([]);
  });
});

describe("extractTemplateVariables", () => {
  it("extracts simple `{{ name }}` variables", () => {
    expect(extractTemplateVariables("Hello {{ input }} and {{ output }}!")).toEqual([
      "input",
      "output",
    ]);
  });

  it("tolerates inconsistent whitespace inside the braces", () => {
    expect(extractTemplateVariables("{{input}} {{ output  }}")).toEqual(["input", "output"]);
  });

  it("deduplicates repeated variables", () => {
    expect(extractTemplateVariables("{{ x }} {{ x }} {{ y }}")).toEqual(["x", "y"]);
  });

  it("supports dot-notation variable names (e.g. `trace.id`)", () => {
    expect(extractTemplateVariables("{{ trace.id }}")).toEqual(["trace.id"]);
  });

  it("returns an empty list when no variables present", () => {
    expect(extractTemplateVariables("plain text")).toEqual([]);
  });

  it("ignores single-brace placeholders (must be double)", () => {
    expect(extractTemplateVariables("{ x } and { y }")).toEqual([]);
  });
});

describe("formatTemplateVariable", () => {
  it("wraps a variable name in `{{ name }}` form", () => {
    expect(formatTemplateVariable("input")).toBe("{{ input }}");
  });
});

describe("defaultTestValue", () => {
  // The form pre-fills these scoring-test placeholders so the user can hit
  // "Run test" immediately. They're well-known prompt-engineering variable
  // names — drift here would mean an empty test panel.
  it("returns canned text for known variable names", () => {
    expect(defaultTestValue("input", gt)).toContain("Paris");
    expect(defaultTestValue("output", gt)).toContain("Paris");
    expect(defaultTestValue("context", gt)).toContain("France");
    expect(defaultTestValue("metadata", gt)).toBe("{}");
    expect(defaultTestValue("trace.id", gt)).toBe("test_trace_123");
    expect(defaultTestValue("span.id", gt)).toBe("test_span_456");
  });

  it("returns empty string for unknown variables", () => {
    expect(defaultTestValue("whatever", gt)).toBe("");
  });
});

describe("relativeTime", () => {
  // Echo the key and named args; TranslateFn's overloads can't be inferred
  // from a single arrow, so the stub is cast through unknown.
  const t = ((key: string, named?: Record<string, unknown>) =>
    `${key}:${JSON.stringify(named)}`) as unknown as TranslateFn;

  it("picks the largest whole unit", () => {
    const now = Date.now();
    expect(relativeTime(now - 5_000, t)).toBe('refreshButton.secondsAgo:{"sec":5}');
    expect(relativeTime(now - 3 * 60_000, t)).toBe('refreshButton.minutesAgo:{"min":3}');
    expect(relativeTime(now - 2 * 3_600_000, t)).toBe('refreshButton.hoursAgo:{"h":2}');
    expect(relativeTime(now - 3 * 86_400_000, t)).toBe(
      'onlineEvals.quality.overview.relativeTime.daysAgo:{"day":3}',
    );
  });

  it("returns an em dash for future or invalid times", () => {
    expect(relativeTime(Date.now() + 60_000, t)).toBe("—");
    expect(relativeTime(Number.NaN, t)).toBe("—");
  });
});

describe("showError", () => {
  // Error message precedence: axios body.message > err.message > fallback.
  // This ordering is intentional — server-supplied messages are most specific.
  it("prefers the server-supplied response.data.message", () => {
    showError(
      {
        response: { data: { message: "server says no" } },
        message: "low-level",
      },
      "fallback",
    );
    expect(mockToast).toHaveBeenCalledWith({ variant: "error", message: "server says no" });
  });

  it("falls back to err.message when no server message is present", () => {
    showError(new Error("low-level"), "fallback");
    expect(mockToast).toHaveBeenCalledWith({ variant: "error", message: "low-level" });
  });

  it("uses the fallback string when the error is empty", () => {
    showError(null, "Failed to do thing");
    expect(mockToast).toHaveBeenCalledWith({ variant: "error", message: "Failed to do thing" });
  });
});
