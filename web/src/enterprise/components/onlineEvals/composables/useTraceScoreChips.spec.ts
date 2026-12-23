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

// `mockRows` answers one search with its hits; `mockSearch` sees the whole request and can answer with any body.
const mockRows = vi.fn();
const mockSearch = vi.fn();
const cancelled = new Set<string>();
const ended = new Set<string>();
// As the real one: metadata before the rows, one ending per search, silence after a cancel, and no cancel after the end.
vi.mock("@/composables/useStreamingSearch", () => ({
  default: () => ({
    fetchQueryDataWithHttpStream: async (request: any, on: any) => {
      const send = (handler: string, event: unknown) =>
        cancelled.has(request.traceId) || on[handler](request, event);
      try {
        const { hits, end, events, ...rest } = await mockSearch(request);
        const event = (type: string, results: unknown) => ({ type, content: { results } });
        send("data", { type: "event_progress", content: { percent: 0 } });
        for (const [type, results] of events ?? []) send("data", event(type, results));
        const metadata = { total: hits?.length ?? 0, ...rest, hits: [] };
        if (!events) send("data", event("search_response_metadata", metadata));
        if (hits) {
          const half = Math.ceil(hits.length / 2);
          for (const part of [hits.slice(0, half), hits.slice(half)]) {
            send("data", event("search_response_hits", { hits: part }));
          }
        }
        send("complete", { type: "end", traceId: request.traceId, partial: false, ...end });
      } catch (content) {
        send("error", { type: "error", content });
      }
      ended.add(request.traceId);
    },
    cancelStreamQueryBasedOnRequestId: ({ trace_id }: { trace_id: string }) =>
      ended.has(trace_id) || cancelled.add(trace_id),
  }),
}));

const mockState = {
  selectedOrganization: { identifier: "acme" },
  zoConfig: { sql_base64_enabled: false },
};
// The scores query module reaches the app store through the streaming search, so vuex stays real apart from useStore.
vi.mock("vuex", async (importOriginal) => ({
  ...(await importOriginal<typeof import("vuex")>()),
  useStore: () => ({ state: mockState }),
}));

const mockListScoreConfigs = vi.fn();
vi.mock("@/services/online-evals.service", () => ({
  default: { scoreConfigs: { list: (...args: any[]) => mockListScoreConfigs(...args) } },
}));

import { effectScope } from "vue";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useTraceScoreChips } from "./useTraceScoreChips";
import { queryClient } from "@/composables/query/queryClient";
import { MAX_LISTED_KEYS, TRACE_SCORES_LIMIT } from "../utils/traceScoreSql";
import { b64EncodeUnicode } from "@/utils/zincutils";

beforeEach(() => {
  vi.restoreAllMocks();
  queryClient.clear();
  mockState.selectedOrganization = { identifier: "acme" };
  mockState.zoConfig.sql_base64_enabled = false;
  mockRows.mockReset();
  mockSearch.mockReset();
  cancelled.clear();
  ended.clear();
  mockSearch.mockImplementation(async ({ queryReq: { query } }) => ({
    hits: await mockRows(query.sql, query.start_time, query.end_time),
  }));
  mockListScoreConfigs.mockReset();
});

describe("useTraceScoreChips", () => {
  it("resolves a chip per score, preferring the score config's display name, description, and reasoning", async () => {
    mockRows.mockResolvedValue([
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
    mockRows.mockRejectedValue({ status: 503 });
    mockListScoreConfigs.mockResolvedValue([]);

    const { chips, failed, load } = useTraceScoreChips();
    await expect(load("trace", "trace-123", 1_000_000)).resolves.toBeUndefined();

    expect(chips.value).toEqual([]);
    expect(failed.value).toBe(true);
  });

  // A non-LLM org has no `_llm_scores` stream: nothing was scored, which is not a failed lookup.
  it.each([
    ["before the stream starts", { status: 400, code: 20002, message: "Stream missing" }],
    ["inside the stream", { code: 400, message: "Search stream not found: _llm_scores" }],
  ])("reads a missing scores stream reported %s as no scores, not a failure", async (_, body) => {
    mockRows.mockRejectedValue(body);
    mockListScoreConfigs.mockResolvedValue([]);

    const { chips, failed, load } = useTraceScoreChips();
    await load("trace", "trace-123", 1_000_000);

    expect(chips.value).toEqual([]);
    expect(failed.value).toBe(false);
  });

  it("clears the failure when a retry succeeds", async () => {
    mockListScoreConfigs.mockResolvedValue([]);
    mockRows.mockRejectedValueOnce({ status: 503 });
    const { failed, load } = useTraceScoreChips();
    await load("span", "span-1", 1_000_000);
    expect(failed.value).toBe(true);
    mockRows.mockResolvedValueOnce([]);
    await load("span", "span-1", 1_000_000);
    expect(failed.value).toBe(false);
  });

  it("resolves to no chips, never throws, when the score-config lookup fails", async () => {
    mockRows.mockResolvedValue([{ scorer_id: "s1", value_numeric: 1 }]);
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

    expect(mockRows).not.toHaveBeenCalled();
    expect(chips.value).toEqual([]);
  });

  // An eval job score and a manual annotation for one dimension are both returned; only the newer may show.
  it("collapses multiple rows for the same scorer to the single most recent value", async () => {
    mockRows.mockResolvedValue([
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
    mockRows.mockResolvedValue([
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
    mockRows.mockImplementation((sql: string) =>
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
  const lookups = () => mockRows.mock.calls.filter(([sql]) => isKeysSql(sql)).length;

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
    mockRows.mockImplementation(
      async (sql: string) => rowsByTrace[/trace_id AS VARCHAR\) = '(\w+)'/.exec(sql)![1]] ?? [],
    );
  });

  it("reads the trace's evaluation keys, then ranks only those from the same start", async () => {
    const header = reader();
    await header.load("trace", "a", START_US);

    expect(mockRows).toHaveBeenCalledTimes(2);
    const [keys, rank] = mockRows.mock.calls;
    expect(isKeysSql(keys[0])).toBe(true);
    expect(rank[0]).toContain("CAST(evaluation_key AS VARCHAR) IN ('ka')");
    expect(rank[1]).toBe(keys[1]);
    for (const [request] of mockSearch.mock.calls) {
      expect(request).toMatchObject({ type: "search", pageType: "logs", use_cache: false });
    }
    expect(header.chips.value.map((c) => c.key)).toEqual(["a"]);
  });

  it("asks nothing more about a trace without scores", async () => {
    const header = reader();
    await header.load("trace", "unscored", START_US);
    expect(mockRows).toHaveBeenCalledTimes(1);
    expect(header.failed.value).toBe(false);
  });

  it("reads from the trace's own start, so an earlier score in the same second stays out", async () => {
    await reader().load("trace", "a", START_US + 850_000);
    expect(mockRows.mock.calls.map(([, start]) => start)).toEqual([
      START_US + 849_999,
      START_US + 849_999,
    ]);
  });

  it("answers the header and the step panel of one trace with one lookup", async () => {
    const header = reader();
    const step = reader();
    await Promise.all([
      header.load("trace", "a", START_US),
      step.load("trace", "a", START_US + 1.5),
    ]);

    expect(lookups()).toBe(1);
    expect(mockSearch).toHaveBeenCalledTimes(2);
    for (const { chips } of [header, step]) {
      expect(chips.value.map((c) => c.key)).toEqual(["a"]);
    }
  });

  it("shows a finished answer to a reader that joins it, and asks again for scores that landed since", async () => {
    rowsByTrace.a = [];
    const header = reader();
    await header.load("trace", "a", START_US);
    expect(header.chips.value).toEqual([]);

    rowsByTrace.a = [score("landed")];
    const again = Promise.withResolvers<void>();
    const answerAtOnce = mockRows.getMockImplementation()!;
    mockRows.mockImplementation(async (sql: string) => {
      await again.promise;
      return answerAtOnce(sql);
    });
    const step = reader();
    const joined = step.load("trace", "a", START_US);
    await vi.waitFor(() => expect(lookups()).toBe(2));
    expect([header.loading.value, step.loading.value]).toEqual([false, false]);
    const third = reader();
    const shared = third.load("trace", "a", START_US);

    again.resolve();
    await Promise.all([joined, shared]);
    expect(lookups()).toBe(2);
    for (const { chips } of [header, step, third]) {
      expect(chips.value.map((c) => c.key)).toEqual(["landed"]);
    }
    await step.load("trace", "a", START_US);
    expect(lookups()).toBe(2);
  });

  it("reads again for a reader whose window starts earlier than the shared one", async () => {
    await reader().load("trace", "a", START_US + 60_000_000);
    await reader().load("trace", "a", START_US);
    expect(lookups()).toBe(2);
    expect(mockRows.mock.lastCall![1]).toBe(START_US - 1);
  });

  it("keeps the whole window when a zoomed reader refreshes the shared lookup", async () => {
    await reader().load("trace", "a", START_US);
    await reader().load("trace", "a", START_US + 60_000_000, true);
    expect(mockRows.mock.lastCall![1]).toBe(START_US - 1);
  });

  it("asks again when the trace is reopened, so a score that landed since shows", async () => {
    const header = reader();
    const step = reader();
    await header.load("trace", "a", START_US);
    await step.load("trace", "a", START_US);
    step.close();
    const reopenedStep = reader();
    await reopenedStep.load("trace", "a", START_US);

    header.close();
    reopenedStep.close();
    rowsByTrace.a[0].score_config_id = "landed";
    const reopened = reader();
    await reopened.load("trace", "a", START_US);
    expect(reopened.chips.value.map((c) => c.key)).toEqual(["landed"]);
  });

  it("asks again when the trace was closed before its lookup answered", async () => {
    const answer = Promise.withResolvers<unknown[]>();
    mockRows.mockReturnValueOnce(answer.promise);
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
    mockRows.mockReturnValueOnce(before.promise);
    const header = reader();
    const opened = header.load("trace", "a", START_US);
    const step = reader();
    const refreshed = step.load("trace", "a", START_US, true);
    before.resolve([]);
    await Promise.all([opened, refreshed]);

    for (const { chips } of [header, step]) {
      expect(chips.value.map((c) => c.key)).toEqual(["a"]);
    }
  });

  it("never shows the previous trace's scores while both readers switch quickly", async () => {
    const answers = { a: Promise.withResolvers<void>(), b: Promise.withResolvers<void>() };
    const answerAtOnce = mockRows.getMockImplementation()!;
    mockRows.mockImplementation(async (sql: string) => {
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

  const complete = (hits: Record<string, unknown>[]) => ({ hits });
  const score = (key: string, more: Record<string, unknown> = {}) => ({
    evaluation_key: key,
    score_config_id: key,
    value_numeric: 1,
    _timestamp: 1,
    ...more,
  });
  const requests = () => mockSearch.mock.calls.map(([request]) => request);

  it("ranks listed evaluations with the index on, up to exactly the key limit", async () => {
    const keys = Array.from({ length: MAX_LISTED_KEYS }, (_, i) => score(`k${i}`));
    mockSearch.mockResolvedValueOnce(complete(keys)).mockResolvedValueOnce(complete([score("k0")]));
    const header = reader();
    await header.load("trace", "a", START_US);

    const [first, second] = requests();
    for (const { queryReq } of [first, second]) expect(queryReq).not.toHaveProperty("use_index");
    expect(second.queryReq.query.sql).toContain("'k999')");
    expect(header.chips.value.map((c) => c.key)).toEqual(["k0"]);
  });

  it.each([
    ["one key more than the limit", (i: number) => `k${i}`, MAX_LISTED_KEYS + 1],
    ["a key read that may be cut", () => "k", TRACE_SCORES_LIMIT],
  ])("ranks every score without the index after %s", async (_, keyAt, count) => {
    const keys = Array.from({ length: count }, (_, i) => score(keyAt(i)));
    mockSearch.mockResolvedValueOnce(complete(keys)).mockResolvedValueOnce(complete([score("k")]));
    const header = reader();
    await header.load("trace", "a", START_US);

    const [first, second] = requests();
    expect(first.queryReq).not.toHaveProperty("use_index");
    expect(second.queryReq.use_index).toBe(false);
    expect(second.queryReq.query.sql).not.toContain("evaluation_key AS VARCHAR) IN (");
    expect(header.chips.value.map((c) => c.key)).toEqual(["k"]);
  });

  const incomplete: [string, Record<string, unknown>][] = [
    ["partial", { hits: [score("ka")], is_partial: true }],
    ["function error", { hits: [score("ka")], function_error: ["range clamped"] }],
    ["error", { hits: [score("ka")], error: "node lost" }],
    ["silent", { events: [] }],
    ["metadata only", { total: 1 }],
    [
      "metadata without its rows",
      {
        events: [
          ["search_response_metadata", { total: 1 }],
          ["search_response_metadata", { total: 1 }],
          ["search_response_hits", { hits: [score("ka")] }],
        ],
      },
    ],
    ["cut off", { hits: [score("ka")], end: { partial: true } }],
    ["short by one row", { hits: [score("ka")], total: 2 }],
    ["rowless", { hits: [], total: 2 }],
    [
      "malformed",
      {
        events: [
          ["search_response_metadata", { total: 0 }],
          ["search_response_hits", {}],
        ],
      },
    ],
    [
      "short first part of a",
      {
        events: [
          ["search_response_metadata", { total: 2 }],
          ["search_response_hits", { hits: [score("ka")] }],
          ["search_response_metadata", { total: 0 }],
          ["search_response_hits", { hits: [score("ka")] }],
        ],
      },
    ],
  ];
  it.each(incomplete)(
    "fails, with a working retry, on a %s answer to either step",
    async (_, body) => {
      const header = reader();
      mockSearch.mockResolvedValueOnce(body);
      await header.load("trace", "a", START_US);
      expect(mockSearch).toHaveBeenCalledTimes(1);
      expect([header.failed.value, header.chips.value]).toEqual([true, []]);

      mockSearch.mockResolvedValueOnce(complete([score("ka")])).mockResolvedValueOnce(body);
      await header.load("trace", "a", START_US);
      expect(mockSearch).toHaveBeenCalledTimes(3);
      expect([header.failed.value, header.chips.value]).toEqual([true, []]);

      await header.load("trace", "a", START_US);
      expect(header.failed.value).toBe(false);
      expect(header.chips.value.map((c) => c.key)).toEqual(["a"]);
    },
  );

  it("accepts an answer in several parts, each with the rows it announced", async () => {
    mockSearch.mockResolvedValue({
      events: [
        ["search_response_metadata", { total: 3 }],
        ["search_response_hits", { hits: [score("ka"), score("kb")] }],
        ["search_response_hits", { hits: [score("kc")] }],
        ["search_response_metadata", { total: 0 }],
        ["search_response_hits", { hits: [] }],
        ["search_response_metadata", { total: 1 }],
        ["search_response_hits", { hits: [score("kd")] }],
      ],
    });
    const header = reader();
    await header.load("trace", "a", START_US);
    expect(header.failed.value).toBe(false);
    expect(header.chips.value.map((c) => c.key)).toEqual(["ka", "kb", "kc", "kd"]);
  });

  it("asks the same organisation in both steps when the user switches between them", async () => {
    mockSearch.mockImplementationOnce(async () => {
      mockState.selectedOrganization = { identifier: "other" };
      return complete([score("ka")]);
    });
    await reader().load("trace", "a", START_US);
    expect(requests().map((r) => r.org_id)).toEqual(["acme", "acme"]);

    await reader().load("trace", "a", START_US);
    expect(requests().map((r) => r.org_id)).toEqual(["acme", "acme", "other", "other"]);
  });

  // Answers both steps from one ledger by their real bounds, `[start, end)`; each search takes `tookMs`.
  function serveLedger(ledger: Record<string, unknown>[], tookMs = 100) {
    // Five days on, so only the two steps run.
    let nowMs = START_US / 1000 + 5 * 86_400_000;
    vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    const write = (key: string, value: number, version = 1) =>
      ledger.push(
        score(key, { value_numeric: value, score_version: version, _timestamp: nowMs * 1000 }),
      );
    const between: (() => void)[] = [];
    mockSearch.mockImplementation(async ({ queryReq: { query } }) => {
      const seen = ledger.filter(
        (row) =>
          Number(row._timestamp) >= query.start_time && Number(row._timestamp) < query.end_time,
      );
      nowMs += tookMs;
      if (isKeysSql(query.sql)) {
        between.shift()?.();
        nowMs += tookMs;
        return complete(seen);
      }
      const newest = new Map<unknown, Record<string, unknown>>();
      for (const row of seen) {
        const top = newest.get(row.evaluation_key);
        if (!top || Number(row.score_version) > Number(top.score_version)) {
          newest.set(row.evaluation_key, row);
        }
      }
      return complete(
        [...newest.values()].filter((row) => query.sql.includes(`'${row.evaluation_key}'`)),
      );
    });
    return { write, between, wait: (ms: number) => (nowMs += ms) };
  }
  const shown = ({ chips }: ReturnType<typeof reader>) => chips.value.map((c) => [c.key, c.value]);

  it("ranks a version written between the steps, and shows a new evaluation after a refresh", async () => {
    const { write, between, wait } = serveLedger([]);
    write("ka", 0.1);
    wait(1_000);
    between.push(() => {
      write("ka", 0.9, 2);
      write("late", 1);
    });
    const header = reader();
    await header.load("trace", "a", START_US);
    expect(shown(header)).toEqual([["ka", "0.90"]]);

    await header.load("trace", "a", START_US, true);
    expect(shown(header)).toEqual([
      ["ka", "0.90"],
      ["late", "1.00"],
    ]);
  });

  it("keeps the newest version when the browser clock steps back between the steps", async () => {
    const { write, between, wait } = serveLedger([]);
    write("ka", 0.4);
    wait(1_000);
    write("ka", 0.9, 2);
    wait(500);
    between.push(() => wait(-1_000));
    const header = reader();
    await header.load("trace", "a", START_US);
    expect(shown(header)).toEqual([["ka", "0.90"]]);
  });

  it("finds a score just before the first reader's start for a reader that starts there", async () => {
    mockSearch.mockImplementation(async ({ queryReq: { query } }) =>
      complete(query.start_time <= 1_100_000 ? [score("ka", { _timestamp: 1_100_000 })] : []),
    );
    const step = reader();
    await step.load("trace", "a", 1_100_002);
    expect(shown(step)).toEqual([]);
    const header = reader();
    await header.load("trace", "a", 1_100_001);
    expect(shown(header)).toEqual([["ka", "1.00"]]);
    expect(shown(step)).toEqual([["ka", "1.00"]]);
  });

  const config = (value: number) => [
    {
      entityId: "ka",
      name: "k",
      dataType: "numeric",
      healthyThreshold: { value, direction: "gte" },
    },
  ];
  const failing = (r: ReturnType<typeof reader>) => r.chips.value.map((c) => c.failing);

  it("judges by the current score config in both readers after it changed", async () => {
    mockListScoreConfigs.mockResolvedValueOnce(config(0.7)).mockResolvedValueOnce(config(0.9));
    const { write, wait } = serveLedger([]);
    write("ka", 0.8);
    wait(1_000);
    const header = reader();
    await header.load("trace", "a", START_US);
    expect(failing(header)).toEqual([false]);

    wait(5 * 60_000 + 1);
    const step = reader();
    await step.load("trace", "a", START_US);
    expect([header, step].map(failing)).toEqual([[true], [true]]);
  });

  it("reads the score config again when a reader refreshes after it went stale", async () => {
    vi.useFakeTimers();
    try {
      mockListScoreConfigs.mockResolvedValueOnce(config(0.7)).mockResolvedValueOnce(config(0.9));
      mockSearch.mockResolvedValue(complete([score("ka", { value_numeric: 0.8 })]));
      const header = reader();
      await header.load("trace", "a", START_US);
      expect(failing(header)).toEqual([false]);
      await vi.advanceTimersByTimeAsync(5 * 60_000 + 1);
      await header.load("trace", "a", START_US, true);
      expect(failing(header)).toEqual([true]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows raw scorer ids, not the old thresholds, once the score configs cannot be read", async () => {
    vi.useFakeTimers();
    try {
      mockListScoreConfigs
        .mockResolvedValueOnce(config(0.7))
        .mockRejectedValueOnce(new Error("503"))
        .mockResolvedValueOnce(config(0.7))
        .mockRejectedValueOnce({ response: { status: 403 } });
      mockSearch.mockResolvedValue(complete([score("ka", { scorer_id: "judge-1" })]));
      const header = reader();
      await header.load("trace", "a", START_US);
      expect(header.chips.value).toMatchObject([{ label: "k", failing: false }]);
      await vi.advanceTimersByTimeAsync(5 * 60_000 + 1);
      await header.load("trace", "a", START_US, true);
      expect(header.chips.value).toMatchObject([
        { label: "judge-1", failing: null, threshold: "" },
      ]);
      expect([header.configsFailed.value, header.failed.value]).toEqual([true, false]);

      await header.load("trace", "a", START_US, true);
      expect(header.chips.value).toMatchObject([{ label: "k", failing: false }]);
      expect(header.configsFailed.value).toBe(false);

      // Without access to the configs a Retry cannot help, so that is no failure.
      await vi.advanceTimersByTimeAsync(5 * 60_000 + 1);
      await header.load("trace", "a", START_US, true);
      expect(header.chips.value).toMatchObject([{ label: "judge-1", failing: null }]);
      expect(header.configsFailed.value).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("asks again, and aborts the old search, when the trace is reopened before the first answer", async () => {
    for (const step of [0, 1]) {
      queryClient.clear();
      mockSearch.mockReset();
      const started: string[] = [];
      const old = Promise.withResolvers<unknown>();
      mockSearch.mockImplementation(({ traceId }) => {
        started.push(traceId);
        return started.length > step + 1
          ? Promise.resolve(complete([score("new")]))
          : started.length === step + 1
            ? old.promise
            : Promise.resolve(complete([score("old")]));
      });
      const closed = reader();
      const opening = closed.load("trace", "a", START_US);
      await vi.waitFor(() => expect(started).toHaveLength(step + 1));
      closed.close();
      expect(cancelled).toContain(started[step]);

      const reopened = reader();
      const loaded = reopened.load("trace", "a", START_US);
      old.resolve(complete([score("old")]));
      await Promise.all([opening, loaded]);
      expect(reopened.chips.value.map((c) => c.key)).toEqual(["new"]);
      expect(closed.chips.value).toEqual([]);
      reopened.close();
    }
  });

  it("keeps the search of the reader that stays when the one that started it leaves", async () => {
    const answer = Promise.withResolvers<unknown>();
    mockSearch.mockReturnValueOnce(answer.promise);
    const header = reader();
    const step = reader();
    void header.load("trace", "a", START_US);
    const loaded = step.load("trace", "a", START_US);
    header.close();
    answer.resolve(complete([score("ka")]));
    await loaded;
    expect(cancelled.size).toBe(0);
    expect(mockSearch).toHaveBeenCalledTimes(2);
    expect(step.chips.value.map((c) => c.key)).toEqual(["a"]);
  });

  it("keeps no score rows once the last reader left or moved to another trace", async () => {
    const cached = () =>
      queryClient
        .getQueryCache()
        .findAll({ queryKey: ["org", "acme", "onlineEvals", "targetScores"] });
    const header = reader();
    const step = reader();
    await Promise.all([header.load("trace", "a", START_US), step.load("trace", "a", START_US)]);
    await header.load("trace", "b", START_US);
    expect(cached()).toHaveLength(2);
    step.close();
    expect(cached().map((query) => query.queryKey.at(-1))).toEqual(["b"]);
    header.close();
    expect(cached()).toHaveLength(0);
  });

  it("shows one reader's refresh, failure and retry in the other", async () => {
    const { write } = serveLedger([]);
    const header = reader();
    const step = reader();
    write("ka", 1);
    await Promise.all([header.load("trace", "a", START_US), step.load("trace", "a", START_US)]);

    write("ka", 2, 2);
    await step.load("trace", "a", START_US, true);
    await vi.waitFor(() => expect(shown(header)).toEqual([["ka", "2.00"]]));
    expect(shown(step)).toEqual([["ka", "2.00"]]);

    mockSearch.mockRejectedValueOnce(new Error("503"));
    await step.load("trace", "a", START_US, true);
    await vi.waitFor(() => expect(header.failed.value).toBe(true));
    expect([header, step].map(shown)).toEqual([[], []]);

    write("ka", 3, 3);
    await header.load("trace", "a", START_US, true);
    await vi.waitFor(() => expect(shown(step)).toEqual([["ka", "3.00"]]));
    expect(shown(header)).toEqual([["ka", "3.00"]]);
    expect([header.failed.value, step.failed.value]).toEqual([false, false]);
  });

  it("covers the header's window when a zoomed reader retries its failed lookup", async () => {
    mockSearch.mockRejectedValueOnce(new Error("503"));
    const header = reader();
    await header.load("trace", "a", START_US);
    expect(header.failed.value).toBe(true);

    await reader().load("trace", "a", START_US + 60_000_000, true);
    await vi.waitFor(() => expect(header.chips.value.map((c) => c.key)).toEqual(["a"]));
    expect(requests().at(-1).queryReq.query.start_time).toBe(START_US - 1);
  });

  it("tells a cut by the maximum query range from other failures", async () => {
    const header = reader();
    const partial = (message: string, more = {}) => ({
      hits: [score("ka")],
      is_partial: true,
      function_error: [message],
      ...more,
    });
    for (const cut of [
      partial("Der Zeitraum wurde angepasst", { new_start_time: START_US, new_end_time: 1 }),
      partial("Query duration is modified due to query range restriction of 24 hours"),
    ]) {
      mockSearch.mockResolvedValueOnce(cut);
      await header.load("trace", "a", START_US);
      expect([header.failed.value, header.rangeLimited.value]).toEqual([true, true]);
      expect(header.chips.value).toEqual([]);
    }

    mockSearch.mockResolvedValueOnce(
      partial("Please be aware that the response is based on partial data"),
    );
    await header.load("trace", "a", START_US, true);
    expect([header.failed.value, header.rangeLimited.value]).toEqual([true, false]);
  });

  describe("of a trace from the last four days", () => {
    const RECENT_US = 4 * 86_400_000_000;
    const kindOf = ({ queryReq: { query } }: any) =>
      isKeysSql(query.sql)
        ? "keys"
        : query.sql.includes("evaluation_key AS VARCHAR) IN (")
          ? "listed"
          : "all";
    type Kind = "keys" | "listed" | "all";
    /** Each search waits for its answer, so a spec decides the order; `startUs` is a trace that is `ageUs` old. */
    function open(ageUs = RECENT_US) {
      vi.spyOn(Date, "now").mockReturnValue(START_US / 1000);
      const answers = {} as Record<Kind, PromiseWithResolvers<unknown>>;
      const traceIds = {} as Record<Kind, string>;
      mockSearch.mockImplementation((request) => {
        const kind = kindOf(request);
        traceIds[kind] = request.traceId;
        return (answers[kind] = Promise.withResolvers<unknown>()).promise;
      });
      const header = reader();
      const loaded = header.load("trace", "a", START_US - ageUs);
      const sent = (kinds: Kind[]) =>
        vi.waitFor(() => expect(requests().map(kindOf).sort()).toEqual([...kinds].sort()));
      const chipKeys = () => header.chips.value.map((c) => c.key);
      return { header, answers, traceIds, loaded, sent, chipKeys };
    }

    it("shows the ranking of every score without waiting for a second request", async () => {
      const { answers, traceIds, loaded, sent, chipKeys } = open();
      await sent(["all", "keys"]);
      const [all] = requests().filter((request) => kindOf(request) === "all");
      expect(all.queryReq).toMatchObject({
        use_index: false,
        query: { start_time: START_US - RECENT_US - 1, end_time: START_US },
      });

      answers.keys.resolve(complete([score("ka")]));
      await sent(["all", "keys", "listed"]);
      answers.all.resolve(complete([score("ka")]));
      await loaded;
      expect(chipKeys()).toEqual(["ka"]);
      expect(cancelled).toContain(traceIds.listed);
    });

    it("ends with an empty key list, and stops the ranking", async () => {
      const { header, answers, traceIds, loaded, sent } = open();
      await sent(["all", "keys"]);
      answers.keys.resolve(complete([]));
      await loaded;
      expect([header.loading.value, header.failed.value]).toEqual([false, false]);
      expect(cancelled).toContain(traceIds.all);
      expect(mockSearch).toHaveBeenCalledTimes(2);
    });

    it("shows the listed ranking when that one is first", async () => {
      const { answers, traceIds, loaded, sent, chipKeys } = open();
      await sent(["all", "keys"]);
      answers.keys.resolve(complete([score("ka")]));
      await sent(["all", "keys", "listed"]);
      answers.listed.resolve(complete([score("ka")]));
      await loaded;
      expect(chipKeys()).toEqual(["ka"]);
      expect(cancelled).toContain(traceIds.all);
    });

    it("fails only when both ways failed", async () => {
      const cut = { ...complete([score("ka")]), new_start_time: 1, new_end_time: 2 };
      const missing = { code: 20002, message: "Search stream not found" };
      const answer = (end: PromiseWithResolvers<unknown>, body: unknown) =>
        body === missing ? end.reject(body) : end.resolve(body);
      for (const [keys, all, want] of [
        [{ total: 1 }, complete([score("ka")]), [false, false]],
        [complete([]), cut, [false, false]],
        [cut, cut, [true, true]],
        [cut, { total: 1 }, [true, true]],
        [{ total: 1 }, cut, [true, true]],
        [{ total: 1 }, { total: 1 }, [true, false]],
        [missing, missing, [false, false]],
        [missing, { total: 1 }, [true, false]],
        [{ total: 1 }, missing, [true, false]],
        [missing, cut, [true, true]],
      ]) {
        queryClient.clear();
        mockSearch.mockClear();
        const { header, answers, loaded, sent } = open();
        await sent(["all", "keys"]);
        answer(answers.keys, keys);
        answer(answers.all, all);
        await loaded;
        expect([header.failed.value, header.rangeLimited.value]).toEqual(want);
        header.close();
      }
    });

    it("ranks every score once when there are too many keys to list", async () => {
      const { answers, loaded, sent, chipKeys } = open();
      await sent(["all", "keys"]);
      const keys = Array.from({ length: MAX_LISTED_KEYS + 1 }, (_, i) => score(`k${i}`));
      answers.keys.resolve(complete(keys));
      await new Promise((resolve) => setTimeout(resolve));
      answers.all.resolve(complete([score("k0")]));
      await loaded;
      expect(chipKeys()).toEqual(["k0"]);
      expect(mockSearch).toHaveBeenCalledTimes(2);
    });

    it("asks for the key list first when the trace is older", async () => {
      const { header, sent } = open(RECENT_US + 1);
      await sent(["keys"]);
      header.close();
    });
  });

  it("encodes the SQL of both steps where the server asks for it", async () => {
    mockState.zoConfig.sql_base64_enabled = true;
    mockSearch.mockResolvedValue(complete([score("ka")]));
    await reader().load("trace", "a", START_US);
    for (const { queryReq } of requests()) expect(queryReq.encoding).toBe("base64");
    expect(b64EncodeUnicode("SELECT evaluation_key")).toBe(
      requests()[0].queryReq.query.sql.slice(0, 28),
    );
  });
});
