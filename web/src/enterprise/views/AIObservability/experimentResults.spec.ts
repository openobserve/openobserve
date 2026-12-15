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

import { describe, expect, it, vi } from "vitest";

const { mockTraceTimeRanges } = vi.hoisted(() => ({ mockTraceTimeRanges: vi.fn() }));
vi.mock("@/services/search", () => ({
  default: { get_trace_time_ranges: mockTraceTimeRanges },
}));
import type { ExperimentResultSlot } from "@/services/llm-experiments.service";
import {
  experimentScoreSummaryValue,
  experimentScoreValue,
  experimentTraceLocation,
  filterExperimentResultSlots,
  openExperimentTrace,
  openLocatedExperimentTrace,
} from "./experimentResults";

describe("experiment score formatting", () => {
  it("renders every typed score value, including false", () => {
    expect(experimentScoreValue({ value_numeric: 0.718418 })).toBe("0.718");
    expect(experimentScoreValue({ value_boolean: true })).toBe("true");
    expect(experimentScoreValue({ value_boolean: false })).toBe("false");
    expect(experimentScoreValue({ value_categorical: "safe" })).toBe("safe");
    expect(experimentScoreValue(null)).toBe("—");
  });

  it("renders aggregates without exposing their JSON envelope", () => {
    expect(experimentScoreSummaryValue({ kind: "numeric", mean: 0.718418 })).toBe("0.718");
    expect(experimentScoreSummaryValue({ kind: "boolean", trueCount: 3, falseCount: 2 })).toBe(
      "true × 3 · false × 2",
    );
    expect(experimentScoreSummaryValue({ kind: "categorical", counts: { good: 2, poor: 1 } })).toBe(
      "good × 2 · poor × 1",
    );
  });
});

function slot(overrides: Partial<ExperimentResultSlot>): ExperimentResultSlot {
  return {
    rowId: "row-1",
    logicalId: "case-1",
    trialIndex: 0,
    input: null,
    expectedOutput: null,
    taskStatus: "pending",
    execution: null,
    scores: [],
    ...overrides,
  };
}

describe("experiment result slot filtering", () => {
  it("builds an internal trace target without mutating the Experiment route", () => {
    const execution = {
      traceId: "trace-1",
      timestamp: 4_000_000_000,
    } as NonNullable<ExperimentResultSlot["execution"]>;
    const location = experimentTraceLocation("acme", execution);
    expect(location).toEqual({
      name: "traceDetails",
      query: {
        org_identifier: "acme",
        stream: "_evaluator",
        from: 400_000_000,
        to: 7_600_000_000,
        trace_id: "trace-1",
      },
    });
    const resolve = vi.fn(() => ({ href: "/web/traces?trace_id=trace-1" }));
    const open = vi.fn();

    expect(openExperimentTrace("acme", execution, resolve, open)).toBe(true);
    expect(resolve).toHaveBeenCalledWith(location);
    expect(open).toHaveBeenCalledWith(
      "/web/traces?trace_id=trace-1",
      "_blank",
      "noopener,noreferrer",
    );
  });
  it("keeps pinned order and renders a completed task with a pending score once", () => {
    const completedWithPendingScore = slot({
      rowId: "row-b",
      taskStatus: "ok",
      execution: { rowId: "row-b", status: "ok" } as ExperimentResultSlot["execution"],
      scores: [{ scorerId: "quality", scorerVersion: 1, status: "in_progress", score: null }],
    });
    const pending = slot({ rowId: "row-a" });

    expect(filterExperimentResultSlots([completedWithPendingScore, pending], "all")).toEqual([
      completedWithPendingScore,
      pending,
    ]);
  });

  it("filters execution and score skip reasons including placeholders", () => {
    const noReference = slot({
      taskStatus: "skipped",
      execution: { skipReason: "no_reference" } as ExperimentResultSlot["execution"],
    });
    const noTrace = slot({
      rowId: "row-2",
      taskStatus: "ok",
      scores: [
        {
          scorerId: "trace",
          scorerVersion: 1,
          status: "skipped",
          score: { skip_reason: "no_trace" },
        },
      ],
    });
    const error = slot({ rowId: "row-3", taskStatus: "error" });

    expect(filterExperimentResultSlots([noReference, noTrace, error], "no_reference")).toEqual([
      noReference,
    ]);
    expect(filterExperimentResultSlots([noReference, noTrace, error], "no_trace")).toEqual([
      noTrace,
    ]);
    expect(filterExperimentResultSlots([noReference, noTrace, error], "error")).toEqual([error]);
  });

  it("classifies an ok execution with a failed scorer as error", () => {
    const scorerError = slot({
      taskStatus: "ok",
      execution: { rowId: "row-1", status: "ok" } as ExperimentResultSlot["execution"],
      scores: [
        {
          scorerId: "quality",
          scorerVersion: 1,
          status: "error",
          score: { status: "error", error_message: "scorer exhausted retries" },
        },
      ],
    });

    expect(filterExperimentResultSlots([scorerError], "error")).toEqual([scorerError]);
    expect(filterExperimentResultSlots([scorerError], "ok")).toEqual([]);
  });
});

describe("SDK experiment traces", () => {
  const execution = { traceId: "trace-1", timestamp: 4_000_000_000 };
  const resolve = vi.fn((location: { query: { stream: string } }) => ({
    href: `/web/traces?stream=${location.query.stream}`,
  }));
  const fakeTab = () => ({ opener: {} as unknown, location: { href: "" } }) as unknown as Window;

  it("opens the trace in the stream the customer's app wrote it to", async () => {
    mockTraceTimeRanges.mockResolvedValueOnce({
      data: {
        results: [{ trace_id: "trace-1", stream: "app_traces", status: "found" }],
        partial_coverage: false,
      },
    });
    const tab = fakeTab();
    const open = vi.fn(() => tab);

    await openLocatedExperimentTrace("acme", execution, resolve, open);

    expect(mockTraceTimeRanges).toHaveBeenCalledWith({
      org_identifier: "acme",
      trace_ids: ["trace-1"],
      hint_ts: 4_000_000_000,
    });
    expect(open).toHaveBeenCalledWith("", "_blank");
    expect(tab.opener).toBeNull();
    expect(tab.location.href).toBe("/web/traces?stream=app_traces");
  });

  it("falls back to the evaluator stream when the trace is not located", async () => {
    mockTraceTimeRanges.mockRejectedValueOnce(new Error("boom"));
    const tab = fakeTab();

    await openLocatedExperimentTrace("acme", execution, resolve, () => tab);

    expect(tab.location.href).toBe("/web/traces?stream=_evaluator");
  });
});
