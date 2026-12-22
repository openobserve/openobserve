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

// @vitest-environment jsdom

const mockExecuteQueryOnce = vi.fn();
vi.mock("@/plugins/traces/composables/useLLMStreamQuery", () => ({
  isCancelledRequest: (e: { name?: string } | null) => e?.name === "AbortError",
  useLLMStreamQuery: () => ({
    executeQuery: vi.fn(),
    executeQueryOnce: mockExecuteQueryOnce,
    cancelAll: vi.fn(),
  }),
}));

// The scores query module reaches the app store through the streaming search, so vuex stays real apart from useStore.
vi.mock("vuex", async (importOriginal) => ({
  ...(await importOriginal<typeof import("vuex")>()),
  useStore: () => ({ state: { selectedOrganization: { identifier: "acme" } } }),
}));

const mockListScoreConfigs = vi.fn();
vi.mock("@/services/online-evals.service", () => ({
  default: { scoreConfigs: { list: (...args: any[]) => mockListScoreConfigs(...args) } },
}));

import { effectScope } from "vue";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useTraceScoreChips } from "./useTraceScoreChips";
import { queryClient } from "@/composables/query/queryClient";

beforeEach(() => {
  queryClient.clear();
  mockExecuteQueryOnce.mockReset();
  mockListScoreConfigs.mockReset();
});

describe("useTraceScoreChips", () => {
  it("resolves a chip per score, preferring the score config's display name, description, and reasoning", async () => {
    mockExecuteQueryOnce.mockResolvedValue([
      {
        scorer_id: "scorer-1",
        score_config_id: "cfg-quality",
        value_numeric: 0.8123,
        reasoning: "The answer directly addressed every part of the question.",
        _timestamp: 1_700_000_000_000_000,
      },
      { scorer_id: "scorer-2", score_config_id: "cfg-safety", value_boolean: "true" },
    ]);
    mockListScoreConfigs.mockResolvedValue([
      {
        id: "v1",
        entityId: "cfg-quality",
        name: "Answer quality",
        version: 1,
        description: "How completely the response answers the user's question.",
      },
    ]);

    const { chips, load } = useTraceScoreChips();
    await load("span", "span-123", 1_000_000);

    expect(chips.value).toMatchObject([
      {
        key: "cfg-quality",
        label: "Answer quality",
        value: "0.81",
        description: "How completely the response answers the user's question.",
        reasoning: "The answer directly addressed every part of the question.",
        scoredAtMs: 1_700_000_000_000,
      },
      {
        key: "cfg-safety",
        label: "scorer-2",
        value: "true",
        description: null,
        reasoning: null,
        scoredAtMs: null,
      },
    ]);
  });

  it("resolves to no chips and flags the failure, never throws, when the score query fails", async () => {
    mockExecuteQueryOnce.mockRejectedValue({ response: { status: 503 } });
    mockListScoreConfigs.mockResolvedValue([]);

    const { chips, failed, load } = useTraceScoreChips();
    await expect(load("trace", "trace-123", 1_000_000)).resolves.toBeUndefined();

    expect(chips.value).toEqual([]);
    expect(failed.value).toBe(true);
  });

  // A non-LLM org has no `_llm_scores` stream: nothing was scored, which is not a failed lookup.
  it("reads a missing scores stream as no scores, not a failure", async () => {
    mockExecuteQueryOnce.mockRejectedValue({ response: { status: 400, data: { code: 20002 } } });
    mockListScoreConfigs.mockResolvedValue([]);

    const { chips, failed, load } = useTraceScoreChips();
    await load("trace", "trace-123", 1_000_000);

    expect(chips.value).toEqual([]);
    expect(failed.value).toBe(false);
  });

  it("clears the failure when a retry succeeds", async () => {
    mockListScoreConfigs.mockResolvedValue([]);
    mockExecuteQueryOnce.mockRejectedValueOnce({ response: { status: 503 } });
    const { failed, load } = useTraceScoreChips();
    await load("span", "span-1", 1_000_000);
    expect(failed.value).toBe(true);
    mockExecuteQueryOnce.mockResolvedValueOnce([]);
    await load("span", "span-1", 1_000_000);
    expect(failed.value).toBe(false);
  });

  it("resolves to no chips, never throws, when the score-config lookup fails", async () => {
    mockExecuteQueryOnce.mockResolvedValue([{ scorer_id: "s1", value_numeric: 1 }]);
    mockListScoreConfigs.mockRejectedValue(new Error("network error"));

    const { chips, load } = useTraceScoreChips();
    await load("span", "span-123", 1_000_000);

    // A failed config lookup falls back to the raw scorer id; it must not blank the scores that came back.
    expect(chips.value).toMatchObject([
      {
        key: "s1",
        label: "s1",
        value: "1.00",
        description: null,
        reasoning: null,
        scoredAtMs: null,
      },
    ]);
  });

  it("does nothing when there is no target id", async () => {
    const { chips, load } = useTraceScoreChips();
    await load("span", "", 1_000_000);

    expect(mockExecuteQueryOnce).not.toHaveBeenCalled();
    expect(chips.value).toEqual([]);
  });

  // An eval job score and a manual annotation for one dimension are both returned; only the newer may show.
  it("collapses multiple rows for the same scorer to the single most recent value", async () => {
    mockExecuteQueryOnce.mockResolvedValue([
      {
        scorer_id: "correctness-judge",
        score_config_id: "cfg-correctness",
        value_numeric: 0.2,
        reasoning: "Automated judge reasoning.",
        _timestamp: 1_700_000_000_000_000,
      },
      {
        scorer_id: "correctness-judge",
        score_config_id: "cfg-correctness",
        value_numeric: 0.43,
        reasoning: "Manual annotation reasoning.",
        _timestamp: 1_700_003_000_000_000,
      },
    ]);
    mockListScoreConfigs.mockResolvedValue([
      { id: "v1", entityId: "cfg-correctness", name: "Correctness" },
    ]);

    const { chips, load } = useTraceScoreChips();
    await load("span", "span-123", 1_000_000);

    expect(chips.value).toMatchObject([
      {
        key: "cfg-correctness",
        label: "Correctness",
        value: "0.43",
        description: null,
        reasoning: "Manual annotation reasoning.",
        scoredAtMs: 1_700_003_000_000,
      },
    ]);
  });

  it("marks a score failing by its config's rule and keeps one chip per scorer and step of the run", async () => {
    mockExecuteQueryOnce.mockResolvedValue([
      {
        score_config_id: "cfg-help",
        value_numeric: 0,
        _target_scope: "trace",
        span_id: "root",
        output_span_id: "answer",
        evaluator_trace_id: "eval-1",
        _timestamp: 2,
      },
      {
        score_config_id: "cfg-help",
        value_numeric: 0.9,
        _target_scope: "span",
        span_id: "s2",
        _timestamp: 1,
      },
    ]);
    mockListScoreConfigs.mockResolvedValue([
      {
        entityId: "cfg-help",
        name: "helpfulness",
        dataType: "numeric",
        healthyThreshold: { value: 0.7, direction: "gte" },
      },
    ]);
    const { chips, load } = useTraceScoreChips();
    await load("trace", "trace-1", 1_000_000);
    expect(chips.value).toMatchObject([
      {
        label: "helpfulness",
        failing: true,
        threshold: "≥ 0.7",
        scope: "trace",
        outputSpanId: "answer",
        evaluatorTraceId: "eval-1",
      },
      { label: "helpfulness", failing: false, scope: "span", spanId: "s2" },
    ]);
  });

  it("keeps a newer target's scores when an older lookup answers last", async () => {
    mockListScoreConfigs.mockResolvedValue([]);
    const older = Promise.withResolvers<unknown[]>();
    const newer = Promise.withResolvers<unknown[]>();
    mockExecuteQueryOnce.mockImplementation((sql: string) =>
      sql.includes("'trace-a'") ? older.promise : newer.promise,
    );
    const { chips, loading, load } = useTraceScoreChips();

    const a = load("trace", "trace-a", 1_000_000);
    const b = load("trace", "trace-b", 1_000_000);
    older.resolve([{ score_config_id: "a", value_numeric: 0.1 }]);
    await a;
    expect(chips.value).toEqual([]);
    expect(loading.value).toBe(true);

    newer.resolve([{ score_config_id: "b", value_numeric: 0.9 }]);
    await b;
    expect(chips.value.map((c) => c.key)).toEqual(["b"]);
    expect(loading.value).toBe(false);
  });
});

describe("useTraceScoreChips lookup", () => {
  const START_US = 1_700_000_000_000_000;
  const isKeysSql = (sql: string) => sql.startsWith("SELECT evaluation_key");
  const lookups = () => mockExecuteQueryOnce.mock.calls.filter(([sql]) => isKeysSql(sql)).length;

  // One reader as a component holds it: its scope ends when the component unmounts.
  function reader() {
    const scope = effectScope();
    return { ...scope.run(() => useTraceScoreChips())!, close: () => scope.stop() };
  }

  let rowsByTrace: Record<string, Record<string, unknown>[]>;
  beforeEach(() => {
    mockListScoreConfigs.mockResolvedValue([]);
    rowsByTrace = {
      a: [{ evaluation_key: "ka", score_config_id: "a", value_numeric: 1, _timestamp: 1 }],
      b: [{ evaluation_key: "kb", score_config_id: "b", value_numeric: 1, _timestamp: 1 }],
    };
    mockExecuteQueryOnce.mockImplementation(
      async (sql: string) => rowsByTrace[/trace_id AS VARCHAR\) = '(\w+)'/.exec(sql)![1]] ?? [],
    );
  });

  it("reads the trace's evaluation keys, then ranks only those over the same window", async () => {
    const header = reader();
    await header.load("trace", "a", START_US);

    expect(mockExecuteQueryOnce).toHaveBeenCalledTimes(2);
    const [keys, rank] = mockExecuteQueryOnce.mock.calls;
    expect(isKeysSql(keys[0])).toBe(true);
    expect(rank[0]).toContain("CAST(evaluation_key AS VARCHAR) IN ('ka')");
    expect(rank.slice(1)).toEqual(keys.slice(1));
    expect(header.chips.value.map((c) => c.key)).toEqual(["a"]);
  });

  it("asks nothing more about a trace without scores", async () => {
    const header = reader();
    await header.load("trace", "unscored", START_US);
    expect(mockExecuteQueryOnce).toHaveBeenCalledTimes(1);
    expect(header.failed.value).toBe(false);
  });

  it("answers the header and the step panel of one trace with one lookup, whatever start each sends", async () => {
    const header = reader();
    const step = reader();
    await Promise.all([
      step.load("trace", "a", START_US + 1.5),
      header.load("trace", "a", START_US),
    ]);
    const later = reader();
    await later.load("trace", "a", START_US + 60_000_000);

    expect(lookups()).toBe(1);
    for (const { chips } of [header, step, later]) {
      expect(chips.value.map((c) => c.key)).toEqual(["a"]);
    }
  });

  it("reads again for a reader whose window starts earlier than the shared one", async () => {
    await reader().load("trace", "a", START_US + 60_000_000);
    await reader().load("trace", "a", START_US);
    expect(lookups()).toBe(2);
    expect(mockExecuteQueryOnce.mock.lastCall![1]).toBe(START_US - 1);
  });

  it("keeps the whole window when a zoomed reader refreshes the shared lookup", async () => {
    await reader().load("trace", "a", START_US);
    await reader().load("trace", "a", START_US + 60_000_000, true);
    expect(mockExecuteQueryOnce.mock.lastCall![1]).toBe(START_US - 1);
  });

  it("asks again when the trace is reopened, so a score that landed since shows", async () => {
    const header = reader();
    const step = reader();
    await header.load("trace", "a", START_US);
    await step.load("trace", "a", START_US);
    step.close();
    const reopenedStep = reader();
    await reopenedStep.load("trace", "a", START_US);
    expect(lookups()).toBe(1);

    header.close();
    reopenedStep.close();
    rowsByTrace.a[0].score_config_id = "landed";
    const reopened = reader();
    await reopened.load("trace", "a", START_US);
    expect(reopened.chips.value.map((c) => c.key)).toEqual(["landed"]);
  });

  it("asks again when the trace was closed before its lookup answered", async () => {
    const answer = Promise.withResolvers<unknown[]>();
    mockExecuteQueryOnce.mockReturnValueOnce(answer.promise);
    const header = reader();
    const closed = header.load("trace", "a", START_US);
    header.close();
    answer.resolve([]);
    await closed;

    const reopened = reader();
    await reopened.load("trace", "a", START_US);
    expect(reopened.chips.value.map((c) => c.key)).toEqual(["a"]);
  });

  it("starts a new lookup after an annotation, even while an older one is on its way", async () => {
    const before = Promise.withResolvers<unknown[]>();
    mockExecuteQueryOnce.mockReturnValueOnce(before.promise);
    const header = reader();
    const opened = header.load("trace", "a", START_US);
    const step = reader();
    const refreshed = step.load("trace", "a", START_US, true);
    before.resolve([]);
    await Promise.all([opened, refreshed]);

    expect(header.chips.value).toEqual([]);
    expect(step.chips.value.map((c) => c.key)).toEqual(["a"]);
  });

  it("never shows the previous trace's scores while both readers switch quickly", async () => {
    const answers = { a: Promise.withResolvers<void>(), b: Promise.withResolvers<void>() };
    const answerAtOnce = mockExecuteQueryOnce.getMockImplementation()!;
    mockExecuteQueryOnce.mockImplementation(async (sql: string) => {
      await answers[sql.includes("= 'a'") ? "a" : "b"].promise;
      return answerAtOnce(sql);
    });
    const readers = [reader(), reader()];
    const seen: string[] = [];
    const snapshot = () => seen.push(...readers.flatMap((r) => r.chips.value.map((c) => c.key)));

    const first = readers.map((r) => r.load("trace", "a", START_US));
    const second = readers.map((r) => r.load("trace", "b", START_US));
    answers.a.resolve();
    await Promise.all(first);
    snapshot();
    expect(seen).toEqual([]);
    expect(readers.every((r) => r.loading.value)).toBe(true);
    answers.b.resolve();
    await Promise.all(second);
    snapshot();
    expect(seen).toEqual(["b", "b"]);
    expect(lookups()).toBe(2);
  });
});
