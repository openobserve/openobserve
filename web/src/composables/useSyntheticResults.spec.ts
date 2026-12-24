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

import { describe, expect, it, vi, beforeEach } from "vitest";

const executeQuery = vi.fn();
const cancelAll = vi.fn();

vi.mock("@/plugins/traces/composables/useLLMStreamQuery", () => ({
  useLLMStreamQuery: () => ({ executeQuery, cancelAll }),
}));

vi.mock("vuex", () => ({
  useStore: vi.fn(() => ({
    state: { selectedOrganization: { identifier: "test-org" } },
  })),
}));

// Hoisted: `vi.mock` factories run before module init, so a plain `const` here
// would still be undefined when the factory closes over it.
const { getStreamMock } = vi.hoisted(() => ({
  getStreamMock: vi.fn(),
}));

vi.mock("@/composables/useStreams", () => ({
  default: () => ({
    getStream: getStreamMock,
  }),
}));

import useSyntheticResults from "./useSyntheticResults";
import i18nInstance from "@/locales";
const t = (i18nInstance.global as any).t;

describe("useSyntheticResults", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Schema unknown by default: optional columns fall back to literals, which
    // is the shape most of these cases assert against.
    getStreamMock.mockRejectedValue(new Error("no stream"));
  });

  it("should map raw search responses into typed state via the adapters", async () => {
    // Query order: histogram, p95, lastRun, runs.
    //
    // The count tiles are summed from the histogram buckets rather than fetched
    // by their own aggregate, because a bare aggregate can never hit o2's result
    // cache (it only engages for time-bucketed queries) and so rescanned on every
    // load. p95 stays a separate call: percentiles do not sum across buckets.
    executeQuery
      .mockResolvedValueOnce([{ total_runs: 100, passed_runs: 99, failed_runs: 1 }])
      .mockResolvedValueOnce([{ p95_duration: 2940 }])
      .mockResolvedValueOnce([{ status: "passed", ts: 1_700_000_000_000_000 }])
      .mockResolvedValueOnce([
        {
          ts: 1_700_000_000_000_000,
          status: "failed",
          duration: 1760,
          location: "us-east-1",
          device: "desktop",
          error: "Timeout",
        },
      ]);

    const { kpi, runs, loading, hasLoadedOnce, fetchAll } = useSyntheticResults(t);

    await fetchAll("mon-1", 1_700_000_000_000_000, 1_700_003_600_000_000);

    expect(kpi.value.totalRuns).toBe(100);
    expect(kpi.value.failedRuns).toBe(1);
    expect(kpi.value.uptimePct).toBeCloseTo(99, 5);
    expect(kpi.value.lastRunStatus).toBe("passed");
    expect(runs.value).toHaveLength(1);
    expect(runs.value[0].status).toBe("failed");
    expect(runs.value[0].location).toBe("us-east-1");
    expect(loading.value).toBe(false);
    expect(hasLoadedOnce.value).toBe(true);
  });

  it("issues one query per Overview panel, all against the logs page type", async () => {
    executeQuery.mockResolvedValue([]);
    const { fetchAll } = useSyntheticResults(t);
    await fetchAll("mon-1", 1, 100);

    // KPI, last-run, histogram, runs — and nothing for the Steps tab. The step
    // aggregation is the most expensive request the page can make and the Steps
    // tab is the least-visited one, so it is not part of the Overview load;
    // counting calls is the only thing that notices if it creeps back in.
    expect(executeQuery).toHaveBeenCalledTimes(4);
    for (const call of executeQuery.mock.calls) {
      expect(call[3]).toBe("logs");
    }
    expect(executeQuery.mock.calls.some((c) => String(c[0]).includes("last_attempt_steps"))).toBe(
      false,
    );
  });

  it("counts one result per slot on the server only when the window has confirm rows", async () => {
    getStreamMock.mockImplementation(async (name: string) => {
      if (name !== "synthetics_results") throw new Error("no stream");
      return {
        schema: [
          { name: "trigger_type" },
          { name: "run_id" },
          { name: "execution_id" },
          { name: "device" },
        ],
      };
    });
    const ts = Date.UTC(2026, 0, 1) * 1000;
    executeQuery.mockImplementation(async (sql: string) => {
      if (sql.includes("histogram(")) {
        return [
          {
            ts: "2026-01-01T00:00:00",
            total_runs: 4,
            passed_runs: 2,
            failed_runs: 2,
            confirm_runs: 2,
          },
        ];
      }
      if (sql.includes("bucket_us")) return [{ bucket_us: ts, slot_up: 1, slot_measured: 2 }];
      return [];
    });
    const { kpi, fetchAll } = useSyntheticResults(t);
    await fetchAll("mon-1", ts, ts + 60_000_000);
    // Desktop up, mobile down: one result per device, not 2 of 2 from the row estimate.
    expect(kpi.value.uptimePct).toBe(50);

    // No confirm rows: no extra query.
    executeQuery.mockReset();
    executeQuery.mockResolvedValue([]);
    await fetchAll("mon-1", ts, ts + 60_000_000);
    expect(executeQuery.mock.calls.some((c) => String(c[0]).includes("bucket_us"))).toBe(false);
  });

  it("keeps the row estimate when the slot query fails", async () => {
    getStreamMock.mockImplementation(async () => ({
      schema: [{ name: "trigger_type" }, { name: "run_id" }, { name: "execution_id" }],
    }));
    executeQuery.mockImplementation(async (sql: string) => {
      if (sql.includes("histogram(")) {
        return [
          {
            ts: "2026-01-01T00:00:00",
            total_runs: 2,
            passed_runs: 1,
            failed_runs: 1,
            confirm_runs: 1,
          },
        ];
      }
      if (sql.includes("bucket_us")) throw new Error("search failed");
      return [];
    });
    const { kpi, kpiError, fetchAll } = useSyntheticResults(t);
    await fetchAll("mon-1", 1, 100);
    expect(kpi.value.uptimePct).toBe(100);
    expect(kpiError.value).toBeNull();
  });

  it("issues the step queries only from fetchSteps", async () => {
    executeQuery.mockResolvedValue([]);
    const { fetchSteps } = useSyntheticResults();
    await fetchSteps("mon-1", 1, 100);

    // The step tally, and the step DEFINITIONS. The latter is a second, bounded
    // query rather than a column on the tally: `recorded_steps` is ~4 KB per row
    // and near-identical within a config version, so selecting it across the
    // 5000-row aggregation shipped the same payload thousands of times.
    //
    // `getStream` is mocked to reject here, so the schema is unknown and the
    // retry-attribution query does not fire — see the case below.
    expect(executeQuery).toHaveBeenCalledTimes(2);
    for (const call of executeQuery.mock.calls) {
      expect(call[3]).toBe("logs");
    }
    expect(executeQuery.mock.calls.some((c) => String(c[0]).includes("last_attempt_steps"))).toBe(
      true,
    );
  });

  it("adds the retry-attribution query only when the column exists", async () => {
    // `retry_step_ids` replaces reading `retry_history` on every row of the step
    // tally, so it is additive-then-subtractive: the third query buys back a
    // blob column. Gated on the schema because a stream that has never recorded
    // a retry does not have the field, and naming an absent column is rejected
    // outright by the search API.
    executeQuery.mockResolvedValue([]);
    // Keyed on the stream name rather than call order: two streams are probed
    // here (results, then the step stream), so a positional `…Once` would answer
    // whichever fires first and silently invert the case under test.
    getStreamMock.mockImplementation(async (name: string) => {
      if (name !== "synthetics_results") throw new Error("no stream");
      return {
        schema: [{ name: "attempts" }, { name: "retry_history" }, { name: "retry_step_ids" }],
      };
    });

    const { fetchSteps } = useSyntheticResults();
    await fetchSteps("mon-1", 1, 100);

    const sql = executeQuery.mock.calls.map((c) => String(c[0]));
    expect(sql.some((q) => q.includes("retry_step_ids") && q.includes("attempts > 1"))).toBe(true);
    // And the tally stops selecting the blob it replaces.
    const tally = sql.find((q) => q.includes("last_attempt_steps"));
    expect(tally).toBeDefined();
    expect(tally).not.toContain("retry_history");
  });

  /** Answers `getStream` for the step stream only, as a real deployment would. */
  function stepStreamExists() {
    getStreamMock.mockImplementation(async (name: string) => {
      if (name !== "synthetics_step_results") throw new Error("no stream");
      return { schema: [{ name: "step_id" }, { name: "failed_in_prior_attempt" }] };
    });
  }

  it("reads the step stream instead of tallying blobs, once the stream exists", async () => {
    // B10. The old path downloaded up to 5000 execution rows and tallied their
    // JSON in the browser, which capped a "7 day" window at whatever the newest
    // 5000 runs covered — 4 of 7 days on the busiest check measured, reporting a
    // 56.3% fail rate against a true 33.7%. Three GROUP BYs answer the same tab
    // over the whole window, so the assertion that matters is the ABSENCE of the
    // capped tally, not just the presence of the new queries.
    stepStreamExists();
    executeQuery.mockResolvedValue([{ step_id: "s1", executions: 10, failures: 1 }]);

    const { fetchSteps } = useSyntheticResults();
    await fetchSteps("mon-1", 1, 100);

    const sql = executeQuery.mock.calls.map((c) => String(c[0]));
    expect(sql.some((q) => q.includes("last_attempt_steps"))).toBe(false);
    expect(sql.some((q) => q.includes("synthetics_step_results"))).toBe(true);
    // No LIMIT on the two aggregates — that cap is the whole bug.
    const aggregates = sql.filter(
      (q) => q.includes("synthetics_step_results") && q.includes("GROUP BY"),
    );
    expect(aggregates).toHaveLength(2);
    for (const q of aggregates) expect(q).not.toContain("LIMIT");
  });

  it("falls back to the tally when the step stream exists but holds nothing yet", async () => {
    // The stream starts empty with no backfill and fills only as probe fleets
    // take the build that writes it. Reporting an empty Steps tab over a
    // populated execution stream would read as "this check has no steps".
    stepStreamExists();
    executeQuery.mockResolvedValue([]);

    const { fetchSteps } = useSyntheticResults();
    await fetchSteps("mon-1", 1, 100);

    const sql = executeQuery.mock.calls.map((c) => String(c[0]));
    expect(sql.some((q) => q.includes("synthetics_step_results"))).toBe(true);
    expect(sql.some((q) => q.includes("last_attempt_steps"))).toBe(true);
  });

  it("should not query when monitorId or the time range is missing", async () => {
    const { fetchAll } = useSyntheticResults(t);
    await fetchAll("", 1, 100);
    await fetchAll("mon-1", 0, 0);
    expect(executeQuery).not.toHaveBeenCalled();
  });

  it("should surface a per-group error and reset state when a query fails", async () => {
    executeQuery.mockRejectedValue(new Error("boom"));
    const { kpiError, runsError, kpi, runs, fetchAll } = useSyntheticResults(t);
    await fetchAll("mon-1", 1, 100);
    // Errors are surfaced per-group, not at the top level
    expect(kpiError.value).toBe("boom");
    expect(runsError.value).toBe("boom");
    expect(kpi.value.totalRuns).toBe(0);
    expect(runs.value).toEqual([]);
  });

  // The search stream sends the HTTP status as the code; only the message names the cause.
  it.each([
    { code: 400, message: "Search stream not found: synthetics_results" },
    { code: 20002, message: "no stream" },
  ])("reads a missing stream as no results, not as a failure ($code)", async (failure) => {
    executeQuery.mockRejectedValue(
      Object.assign(new Error(failure.message), { code: failure.code }),
    );
    const { kpiError, histogramError, runsError, streamMissing, kpi, fetchAll } =
      useSyntheticResults(t);
    await fetchAll("mon-1", 1, 100);
    expect([kpiError.value, histogramError.value, runsError.value]).toEqual([null, null, null]);
    expect(streamMissing.value).toBe(true);
    expect(kpi.value.totalRuns).toBe(0);

    executeQuery.mockResolvedValue([]);
    await fetchAll("mon-1", 1, 100);
    expect(streamMissing.value).toBe(false);
  });

  it("still reports a 400 that is not a missing stream", async () => {
    executeQuery.mockRejectedValue(Object.assign(new Error("Search SQL not valid"), { code: 400 }));
    const { kpiError, streamMissing, fetchAll } = useSyntheticResults(t);
    await fetchAll("mon-1", 1, 100);
    expect(kpiError.value).toBe("Search SQL not valid");
    expect(streamMissing.value).toBe(false);
  });

  it.each([
    ["failure", (q: PromiseWithResolvers<unknown>) => q.reject(new Error("late"))],
    [
      "missing stream",
      (q: PromiseWithResolvers<unknown>) => q.reject(new Error("Search stream not found: x")),
    ],
    ["zero result", (q: PromiseWithResolvers<unknown>) => q.resolve([])],
  ])("ignores a late %s of an older load", async (_name, settle) => {
    const older: PromiseWithResolvers<unknown>[] = [];
    executeQuery.mockImplementation(() => {
      const query = Promise.withResolvers<unknown>();
      older.push(query);
      return query.promise;
    });
    const results = useSyntheticResults(t);
    const olderLoad = results.fetchAll("mon-1", 1, 100);
    await vi.waitFor(() => expect(older).toHaveLength(4));

    const newer = Promise.withResolvers<void>();
    executeQuery.mockImplementation(async () => {
      await newer.promise;
      return [{ total_runs: 3, passed_runs: 3 }];
    });
    const newerLoad = results.fetchAll("mon-1", 200, 300);

    older.slice(0, 2).forEach(settle);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(results.kpiLoading.value).toBe(true);
    expect(results.histogramLoading.value).toBe(true);
    newer.resolve();
    await newerLoad;
    older.slice(2).forEach(settle);
    await olderLoad;

    expect(results.kpi.value.totalRuns).toBe(3);
    expect(results.runs.value).toHaveLength(1);
    expect(results.streamMissing.value).toBe(false);
    for (const error of [results.kpiError, results.histogramError, results.runsError]) {
      expect(error.value).toBeNull();
    }
  });

  it.each(["approx_percentile", "ORDER BY"])(
    "keeps the histogram counts when only one tile query fails (%s)",
    async (failing) => {
      executeQuery.mockImplementation(async (sql: string) => {
        if (sql.includes("histogram(")) return [{ total_runs: 5, failed_runs: 2, passed_runs: 3 }];
        if (sql.includes(failing)) throw new Error("boom");
        return [];
      });
      const { kpi, kpiError, histogramError, fetchAll } = useSyntheticResults(t);
      await fetchAll("mon-1", 1, 100);
      expect(kpiError.value).toBe("boom");
      expect(histogramError.value).toBeNull();
      expect(kpi.value).toMatchObject({ totalRuns: 5, failedRuns: 2, lastRunAt: null });
    },
  );

  it("still queries an environment scope when the schema could not be read", async () => {
    executeQuery.mockRejectedValue(new Error("boom"));
    const { kpiError, runsError, fetchAll } = useSyntheticResults(t);
    await fetchAll("mon-1", 1, 100, "staging");
    expect(kpiError.value).toBe("boom");
    expect(runsError.value).toBe("boom");
  });

  it("answers an environment scope with no runs when the schema has no environment", async () => {
    getStreamMock.mockResolvedValue({ schema: [{ name: "status" }] });
    const { kpiError, kpi, fetchAll } = useSyntheticResults(t);
    await fetchAll("mon-1", 1, 100, "staging");
    expect(executeQuery).not.toHaveBeenCalled();
    expect(kpiError.value).toBeNull();
    expect(kpi.value.totalRuns).toBe(0);
  });
});
