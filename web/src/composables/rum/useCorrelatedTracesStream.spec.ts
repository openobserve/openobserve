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

import { describe, expect, it, beforeEach, vi } from "vitest";
import useCorrelatedTracesStream from "@/composables/rum/useCorrelatedTracesStream";
import i18nInstance from "@/locales";
const t = (i18nInstance.global as any).t;

// ---------------------------------------------------------------------------
// Module mocks
// ---------------------------------------------------------------------------

const mockFetchQueryDataWithHttpStream = vi.fn();
const mockCancelStream = vi.fn();
vi.mock("@/composables/useStreamingSearch", () => ({
  default: () => ({
    fetchQueryDataWithHttpStream: (...args: any[]) => mockFetchQueryDataWithHttpStream(...args),
    cancelStreamQueryBasedOnRequestId: (...args: any[]) => mockCancelStream(...args),
  }),
}));

const mockGetStreams = vi.fn();
vi.mock("@/composables/useStreams", () => ({
  default: () => ({ getStreams: mockGetStreams }),
}));

const mockGetTraceTimeRanges = vi.fn();
vi.mock("@/services/search", () => ({
  default: { get_trace_time_ranges: (...args: any[]) => mockGetTraceTimeRanges(...args) },
}));

vi.mock("@/utils/zincutils", async (importOriginal) => {
  const actual: any = await importOriginal();
  return { ...actual, generateTraceContext: () => ({ traceId: "mock-trace-context-id" }) };
});

// A store mock whose commit REALLY mutates state, mirroring the production
// setCorrelatedTracesStream mutation, so caching behavior is observable.
const mockStoreState = {
  selectedOrganization: { identifier: "test-org" },
  organizationData: {
    correlatedTracesStreams: {
      byTraceId: {} as Record<string, { stream: string; range?: any }>,
      knownStreams: [] as string[],
    },
  },
};
const mockCommit = vi.fn((type: string, payload: any) => {
  if (type !== "setCorrelatedTracesStream") return;
  const cache = mockStoreState.organizationData.correlatedTracesStreams;
  if (Object.keys(cache.byTraceId).length >= 1000) cache.byTraceId = {};
  cache.byTraceId[payload.traceId] = { stream: payload.stream, range: payload.range };
  if (!cache.knownStreams.includes(payload.stream)) cache.knownStreams.push(payload.stream);
});
vi.mock("vuex", () => ({
  useStore: () => ({ state: mockStoreState, commit: mockCommit }),
}));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const T1 = "01a034c1aabc72f78880daf6c9755cff";
const T2 = "0badc0ffee0ddf00dd15ea5eba5eba11";
const T3 = "01a038ddccc770b9bba3b2df20c12415";
const UUID = "550e8400-e29b-41d4-a716-446655440000";
const SHORT_HEX = "a1b2c3d4e5f60718";

function streamOfSql(sql: string): string {
  return sql.match(/from "([^"]+)"/)?.[1] ?? "";
}

function idsOfSql(sql: string): string[] {
  return [...sql.matchAll(/'([^']*)'/g)].map((m) => m[1]);
}

/**
 * Configure the batched client modeling the REAL wire shape (verified live):
 * each sub-query emits a `search_response_metadata` event whose results carry
 * `query_index`, followed by a separate `search_response_hits` event that has
 * ONLY `{hits}` — no query_index. Pairs are emitted in REVERSE sub-query order
 * to simulate nondeterministic arrival, and hits duplicate per span row (the
 * probe scans span rows, not distinct traces).
 */
function mockBatch(hitsByStream: Record<string, string[]>) {
  mockFetchQueryDataWithHttpStream.mockImplementation((args: any, handlers: any) => {
    const sqls: string[] = args.queryReq.query.sql;
    const pairs: any[][] = [];
    sqls.forEach((sql, queryIndex) => {
      const stream = streamOfSql(sql);
      const wanted = idsOfSql(sql);
      const present = (hitsByStream[stream] ?? []).filter((id) => wanted.includes(id));
      // every sub-query emits its metadata event, hits or not (as on the wire)
      pairs.push([
        {
          type: "search_response_metadata",
          content: { results: { hits: [], total: present.length, query_index: queryIndex } },
        },
        {
          type: "search_response_hits",
          content: {
            // duplicate rows: real traces have many spans per id
            results: { hits: present.flatMap((id) => [{ trace_id: id }, { trace_id: id }]) },
          },
        },
      ]);
    });
    for (const pair of pairs.reverse()) {
      for (const chunk of pair) handlers.data(null, chunk);
    }
    handlers.complete();
    return Promise.resolve();
  });
}

/** A `traces/time_range` response body, as the axios wrapper delivers it. */
function indexResponse(results: any[], partialCoverage = false) {
  return { data: { results, partial_coverage: partialCoverage } };
}

function indexedIds(callIndex = 0): string[] {
  return mockGetTraceTimeRanges.mock.calls[callIndex][0].trace_ids;
}

function batchCalls(): string[][] {
  return mockFetchQueryDataWithHttpStream.mock.calls.map(([args]: any[]) =>
    args.queryReq.query.sql.map(streamOfSql),
  );
}

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

describe("useCorrelatedTracesStream", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockStoreState.organizationData.correlatedTracesStreams = { byTraceId: {}, knownStreams: [] };
    mockGetStreams.mockResolvedValue({
      list: [{ name: "payments_traces" }, { name: "default" }, { name: "checkout_traces" }],
    });
    // Default: the index has no coverage for these ids, so the probe answers.
    // Every probe-path expectation below therefore reads exactly as it did
    // before the index became the primary path.
    mockGetTraceTimeRanges.mockResolvedValue(indexResponse([], true));
  });

  it("① first-ever id: one batch over all streams, default ordered first, seeds knownStreams", async () => {
    mockBatch({ payments_traces: [T1] });
    const { resolveTraceLocation } = useCorrelatedTracesStream(t);

    expect((await resolveTraceLocation(T1, 1_000, 2_000)).stream).toBe("payments_traces");
    expect(batchCalls()).toEqual([["default", "payments_traces", "checkout_traces"]]);
    expect(mockStoreState.organizationData.correlatedTracesStreams.knownStreams).toEqual([
      "payments_traces",
    ]);
  });

  it("①b second new id probes ONLY knownStreams — no full batch", async () => {
    mockBatch({ payments_traces: [T1, T2] });
    const { resolveTraceLocation } = useCorrelatedTracesStream(t);
    await resolveTraceLocation(T1, 1_000, 2_000);
    mockFetchQueryDataWithHttpStream.mockClear();

    expect((await resolveTraceLocation(T2, 1_000, 2_000)).stream).toBe("payments_traces");
    expect(batchCalls()).toEqual([["payments_traces"]]);
  });

  it("② single-stream org: that stream is the answer, zero probes", async () => {
    mockGetStreams.mockResolvedValue({ list: [{ name: "only_traces" }] });
    const { resolveTraceLocation } = useCorrelatedTracesStream(t);

    expect((await resolveTraceLocation(T1, 1_000, 2_000)).stream).toBe("only_traces");
    expect(mockFetchQueryDataWithHttpStream).not.toHaveBeenCalled();
  });

  it("③ same id in two streams: first in stream order wins regardless of arrival order", async () => {
    // T1 exists in default AND checkout; chunks arrive reversed (checkout first)
    mockBatch({ default: [T1], checkout_traces: [T1] });
    const { resolveTraceLocation } = useCorrelatedTracesStream(t);

    expect((await resolveTraceLocation(T1, 1_000, 2_000)).stream).toBe("default");
  });

  it("④ second resolve of the same id reads the cache: zero queries", async () => {
    mockBatch({ payments_traces: [T1] });
    const { resolveTraceLocation } = useCorrelatedTracesStream(t);
    await resolveTraceLocation(T1, 1_000, 2_000);
    mockFetchQueryDataWithHttpStream.mockClear();
    mockGetStreams.mockClear();

    expect((await resolveTraceLocation(T1, 1_000, 2_000)).stream).toBe("payments_traces");
    expect(mockFetchQueryDataWithHttpStream).not.toHaveBeenCalled();
    expect(mockGetStreams).not.toHaveBeenCalled();
  });

  it("⑤ all-miss returns default and caches nothing", async () => {
    mockBatch({});
    const { resolveTraceLocation } = useCorrelatedTracesStream(t);

    expect((await resolveTraceLocation(T1, 1_000, 2_000)).stream).toBe("default");
    expect(mockStoreState.organizationData.correlatedTracesStreams.byTraceId).toEqual({});
    expect(mockCommit).not.toHaveBeenCalled();
  });

  it("⑥ errors everywhere: returns default, never rejects", async () => {
    mockGetStreams.mockRejectedValue(new Error("boom"));
    mockFetchQueryDataWithHttpStream.mockImplementation(() => {
      throw new Error("boom");
    });
    const { resolveTraceLocation } = useCorrelatedTracesStream(t);

    await expect(resolveTraceLocation(T1, 1_000, 2_000)).resolves.toEqual({
      stream: "default",
    });
  });

  it("⑦ legacy 31-char input probes the padded canonical id", async () => {
    mockBatch({ default: [T1] });
    const { resolveTraceLocation } = useCorrelatedTracesStream(t);

    // T1 minus its leading zero, as SDK 0.4.x stored it
    expect((await resolveTraceLocation(T1.slice(1), 1_000, 2_000)).stream).toBe("default");
    const sql = mockFetchQueryDataWithHttpStream.mock.calls[0][0].queryReq.query.sql[0];
    expect(sql).toContain(`'${T1}'`);
    expect(sql).not.toContain(`'${T1.slice(1)}'`);
    // probes must count distinct traces, not span rows — a single trace's
    // spans would otherwise consume the whole limit (found live on pentest)
    expect(sql.toLowerCase()).toContain("select distinct trace_id");
  });

  it("⑧ two concurrent resolves of one id share a single probe pass", async () => {
    mockBatch({ payments_traces: [T1] });
    const { resolveTraceLocation } = useCorrelatedTracesStream(t);

    const [a, b] = await Promise.all([
      resolveTraceLocation(T1, 1_000, 2_000),
      resolveTraceLocation(T1, 1_000, 2_000),
    ]);

    expect(a.stream).toBe("payments_traces");
    expect(b.stream).toBe("payments_traces");
    expect(mockFetchQueryDataWithHttpStream).toHaveBeenCalledTimes(1);
  });

  describe("resolveTraceLocationsBulk", () => {
    it("resolves the whole id-set in one request and returns id→stream pairs", async () => {
      mockBatch({ payments_traces: [T1, T2], checkout_traces: [T3] });
      const { resolveTraceLocationsBulk } = useCorrelatedTracesStream(t);

      const result = await resolveTraceLocationsBulk([T1, T2, T3], 1_000, 2_000);

      expect(result).toEqual({
        [T1]: { stream: "payments_traces" },
        [T2]: { stream: "payments_traces" },
        [T3]: { stream: "checkout_traces" },
      });
      // cold: knownStreams empty → step 1 covers ALL streams → no second request
      expect(mockFetchQueryDataWithHttpStream).toHaveBeenCalledTimes(1);
    });

    it("escalates only unresolved ids to unprobed streams (step 2)", async () => {
      mockBatch({ payments_traces: [T1], checkout_traces: [T3] });
      const { resolveTraceLocation, resolveTraceLocationsBulk } = useCorrelatedTracesStream(t);
      // learn payments first so step 1 probes only knownStreams
      await resolveTraceLocation(T1, 1_000, 2_000);
      mockFetchQueryDataWithHttpStream.mockClear();

      const result = await resolveTraceLocationsBulk([T2, T3], 1_000, 2_000);

      // T3 found in checkout via escalation; T2 exists nowhere → absent
      expect(result).toEqual({ [T3]: { stream: "checkout_traces" } });
      const calls = batchCalls();
      expect(calls[0]).toEqual(["payments_traces"]); // step 1: knownStreams only
      expect(calls[1]).toEqual(["default", "checkout_traces"]); // step 2: the rest
      // step 2 asked only for the unresolved ids
      const step2Sql: string[] =
        mockFetchQueryDataWithHttpStream.mock.calls[1][0].queryReq.query.sql;
      for (const sql of step2Sql) {
        expect(idsOfSql(sql).sort()).toEqual([T3, T2].sort());
      }
      expect(mockStoreState.organizationData.correlatedTracesStreams.knownStreams).toContain(
        "checkout_traces",
      );
    });

    it.each([
      {
        name: "a cached answer is searched again in this window",
        ids: [T1],
        cached: { [T1]: "default" },
        hits: { payments_traces: [T1] },
        want: { [T1]: "payments_traces" },
        indexed: true,
      },
      {
        name: "the only readable stream is not assumed to hold the id",
        streams: ["only_traces"],
        ids: [T1],
        hits: {},
        want: {},
        indexed: true,
      },
      {
        name: "UUID, short and upper-case hex ids are probed as written, never via the index",
        ids: [UUID, SHORT_HEX, T1.toUpperCase()],
        hits: { checkout_traces: [UUID, SHORT_HEX], default: [T1.toUpperCase()] },
        want: {
          [UUID]: "checkout_traces",
          [SHORT_HEX]: "checkout_traces",
          [T1.toUpperCase()]: "default",
        },
        indexed: false,
      },
    ])("exact: $name", async (row) => {
      if (row.streams)
        mockGetStreams.mockResolvedValue({ list: row.streams.map((name) => ({ name })) });
      const cache = mockStoreState.organizationData.correlatedTracesStreams;
      for (const [id, stream] of Object.entries(row.cached ?? {})) cache.byTraceId[id] = { stream };
      mockBatch(row.hits);
      const { resolveTraceLocationsBulk } = useCorrelatedTracesStream(t);

      const result = await resolveTraceLocationsBulk(row.ids, 1_000, 2_000, undefined, undefined, {
        exact: true,
      });

      const streams = Object.fromEntries(Object.entries(result).map(([id, l]) => [id, l.stream]));
      expect(streams).toEqual(row.want);
      expect(mockGetTraceTimeRanges).toHaveBeenCalledTimes(row.indexed ? 1 : 0);
      // Only canonical ids reach the shared cache, which other callers read by canonical id.
      for (const id of Object.keys(row.want)) {
        expect(id in cache.byTraceId).toBe(row.indexed);
      }
    });

    it("merges already-cached ids without probing them", async () => {
      mockBatch({ payments_traces: [T1, T2] });
      const { resolveTraceLocation, resolveTraceLocationsBulk } = useCorrelatedTracesStream(t);
      await resolveTraceLocation(T1, 1_000, 2_000);
      mockFetchQueryDataWithHttpStream.mockClear();

      const result = await resolveTraceLocationsBulk([T1, T2], 1_000, 2_000);

      expect(result[T1].stream).toBe("payments_traces");
      expect(result[T2].stream).toBe("payments_traces");
      const probedIds = mockFetchQueryDataWithHttpStream.mock.calls.flatMap(([args]: any[]) =>
        args.queryReq.query.sql.flatMap(idsOfSql),
      );
      expect(probedIds).not.toContain(T1);
    });
  });

  describe("fallbackTracesStream", () => {
    it("is default when the org has a default traces stream", async () => {
      const { fallbackTracesStream } = useCorrelatedTracesStream(t);
      expect(await fallbackTracesStream()).toBe("default");
    });

    it("is null when every traces stream of the org is named", async () => {
      mockGetStreams.mockResolvedValue({ list: [{ name: "qms_uat" }, { name: "qms_dev" }] });
      const { fallbackTracesStream } = useCorrelatedTracesStream(t);
      expect(await fallbackTracesStream()).toBeNull();
    });

    it("stays default when the stream list cannot be loaded", async () => {
      mockGetStreams.mockRejectedValue(new Error("boom"));
      const { fallbackTracesStream } = useCorrelatedTracesStream(t);
      expect(await fallbackTracesStream()).toBe("default");
    });
  });

  describe("traces/time_range lookup", () => {
    it("resolves from the index without probing, and seeds knownStreams", async () => {
      mockGetTraceTimeRanges.mockResolvedValue(
        indexResponse([
          {
            trace_id: T1,
            stream: "payments_traces",
            status: "found",
            range: { start_time: 5_000, end_time: 9_000 },
          },
        ]),
      );
      const { resolveTraceLocation } = useCorrelatedTracesStream(t);

      expect((await resolveTraceLocation(T1, 1_000, 2_000)).stream).toBe("payments_traces");
      expect(mockGetTraceTimeRanges).toHaveBeenCalledTimes(1);
      expect(mockFetchQueryDataWithHttpStream).not.toHaveBeenCalled();
      expect(mockStoreState.organizationData.correlatedTracesStreams.knownStreams).toEqual([
        "payments_traces",
      ]);
    });

    it("sends the org, the bounds and a locate hint", async () => {
      mockGetTraceTimeRanges.mockResolvedValue(
        indexResponse([{ trace_id: T1, stream: "default", status: "found" }]),
      );
      const { resolveTraceLocation } = useCorrelatedTracesStream(t);
      await resolveTraceLocation(T1, 1_000, 2_000);

      expect(mockGetTraceTimeRanges).toHaveBeenCalledWith({
        org_identifier: "test-org",
        trace_ids: [T1],
        start_time: 1_000,
        end_time: 2_000,
        hint_ts: 1_000,
        streams: undefined,
      });
    });

    it("an authoritative not_found returns default, probes nothing and caches nothing", async () => {
      mockGetTraceTimeRanges.mockResolvedValue(
        indexResponse([{ trace_id: T1, status: "not_found" }]),
      );
      const { resolveTraceLocation } = useCorrelatedTracesStream(t);

      expect((await resolveTraceLocation(T1, 1_000, 2_000)).stream).toBe("default");
      expect(mockFetchQueryDataWithHttpStream).not.toHaveBeenCalled();
      expect(mockStoreState.organizationData.correlatedTracesStreams.byTraceId).toEqual({});
    });

    it("partial coverage escalates only the ids the index could not answer", async () => {
      mockGetTraceTimeRanges.mockResolvedValue(
        indexResponse(
          [
            { trace_id: T1, stream: "payments_traces", status: "found" },
            { trace_id: T2, status: "not_found" },
          ],
          true,
        ),
      );
      mockBatch({ checkout_traces: [T2] });
      const { resolveTraceLocationsBulk } = useCorrelatedTracesStream(t);

      const result = await resolveTraceLocationsBulk([T1, T2], 1_000, 2_000);

      expect(result).toEqual({
        [T1]: { stream: "payments_traces" },
        [T2]: { stream: "checkout_traces" },
      });
      const probedIds = mockFetchQueryDataWithHttpStream.mock.calls.flatMap(([args]: any[]) =>
        args.queryReq.query.sql.flatMap(idsOfSql),
      );
      expect(probedIds).toContain(T2);
      expect(probedIds).not.toContain(T1);
    });

    it("a timed-out key is probed — a timeout is not absence", async () => {
      mockGetTraceTimeRanges.mockResolvedValue(
        indexResponse([
          { trace_id: T1, stream: "payments_traces", status: "found" },
          { trace_id: T2, status: "timeout" },
        ]),
      );
      mockBatch({ checkout_traces: [T2] });
      const { resolveTraceLocationsBulk } = useCorrelatedTracesStream(t);

      const result = await resolveTraceLocationsBulk([T1, T2], 1_000, 2_000);

      expect(result).toEqual({
        [T1]: { stream: "payments_traces" },
        [T2]: { stream: "checkout_traces" },
      });
      const probedIds = mockFetchQueryDataWithHttpStream.mock.calls.flatMap(([args]: any[]) =>
        args.queryReq.query.sql.flatMap(idsOfSql),
      );
      expect([...new Set(probedIds)]).toEqual([T2]);
    });

    it("a duplicate hit resolves to the first stream in client order", async () => {
      mockGetTraceTimeRanges.mockResolvedValue(
        indexResponse([
          { trace_id: T1, stream: "checkout_traces", status: "found" },
          { trace_id: T1, stream: "default", status: "found" },
        ]),
      );
      const { resolveTraceLocation } = useCorrelatedTracesStream(t);

      expect((await resolveTraceLocation(T1, 1_000, 2_000)).stream).toBe("default");
    });

    it("chunks into URL-safe batches of 40 ids, at most 6 at a time, and merges the answers", async () => {
      const ids = Array.from({ length: 250 }, (_, index) => index.toString(16).padStart(32, "0"));
      let inFlight = 0;
      let maxInFlight = 0;
      mockGetTraceTimeRanges.mockImplementation(async (options: any) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 0));
        inFlight -= 1;
        return indexResponse(
          options.trace_ids.map((id: string) => ({
            trace_id: id,
            stream: "payments_traces",
            status: "found",
          })),
        );
      });
      const { resolveTraceLocationsBulk } = useCorrelatedTracesStream(t);

      const result = await resolveTraceLocationsBulk(ids, 1_000, 2_000);

      expect(mockGetTraceTimeRanges).toHaveBeenCalledTimes(7);
      expect(indexedIds(0)).toHaveLength(40);
      expect(indexedIds(6)).toHaveLength(10);
      expect(maxInFlight).toBeLessThanOrEqual(6);
      // The query string a WAF inspects stays under its usual 2,048-byte limit.
      for (const [options] of mockGetTraceTimeRanges.mock.calls) {
        const query = new URLSearchParams({
          trace_id: options.trace_ids.join(","),
          start_time: String(options.start_time),
          end_time: String(options.end_time),
          hint_ts: String(options.hint_ts),
          streams: (options.streams ?? ["payments_traces"]).join(","),
        }).toString();
        expect(query.length).toBeLessThan(2048);
      }
      expect(Object.keys(result)).toHaveLength(250);
      expect(mockFetchQueryDataWithHttpStream).not.toHaveBeenCalled();
    });

    it("starts no further chunk and caches nothing once the signal aborts, even answered chunks", async () => {
      const ids = Array.from({ length: 250 }, (_, index) => index.toString(16).padStart(32, "0"));
      const controller = new AbortController();
      mockGetTraceTimeRanges.mockImplementation(async (options: any) => {
        expect(options.signal).toBe(controller.signal);
        controller.abort();
        await new Promise((resolve) => setTimeout(resolve, 0));
        // The chunk still answers: an abort that lands after the request was sent.
        return indexResponse(
          options.trace_ids.map((id: string) => ({
            trace_id: id,
            stream: "payments_traces",
            status: "found",
          })),
        );
      });
      const { resolveTraceLocationsBulk } = useCorrelatedTracesStream(t);

      await resolveTraceLocationsBulk(ids, 1_000, 2_000, undefined, controller.signal);

      // Only the chunks already started when the first one aborted ran (at most the 6 in flight).
      expect(mockGetTraceTimeRanges.mock.calls.length).toBeLessThanOrEqual(6);
      expect(mockCommit).not.toHaveBeenCalled();
      expect(mockFetchQueryDataWithHttpStream).not.toHaveBeenCalled();
    });

    it("a lookup joined from another instance resolves on its own when the owner cancels", async () => {
      mockGetTraceTimeRanges.mockResolvedValue(indexResponse([], true));
      mockBatch({ payments_traces: [T1] });
      // The owner's probe never answers; the retry's probe uses the batch mock.
      mockFetchQueryDataWithHttpStream.mockImplementationOnce(() => new Promise(() => {}));
      const owner = useCorrelatedTracesStream(t);
      const other = useCorrelatedTracesStream(t);

      const ownerLookup = owner.resolveTraceLocation(T1, 1_000, 2_000);
      await vi.waitFor(() => expect(mockFetchQueryDataWithHttpStream).toHaveBeenCalledTimes(1));
      const joinedLookup = other.resolveTraceLocation(T1, 1_000, 2_000);
      owner.cancel();

      expect((await joinedLookup).stream).toBe("payments_traces");
      expect((await ownerLookup).stream).toBe("default");
    });

    it("a joined lookup does not retry when its own instance cancelled while waiting", async () => {
      mockGetTraceTimeRanges.mockResolvedValue(indexResponse([], true));
      mockFetchQueryDataWithHttpStream.mockImplementation(() => new Promise(() => {}));
      const owner = useCorrelatedTracesStream(t);
      const other = useCorrelatedTracesStream(t);

      const ownerLookup = owner.resolveTraceLocation(T1, 1_000, 2_000);
      await vi.waitFor(() => expect(mockFetchQueryDataWithHttpStream).toHaveBeenCalledTimes(1));
      const joinedLookup = other.resolveTraceLocation(T1, 1_000, 2_000);
      other.cancel();
      owner.cancel();

      expect((await joinedLookup).stream).toBe("default");
      await ownerLookup;
      // No second probe: the joiner did not start its own lookup after cancelling.
      expect(mockFetchQueryDataWithHttpStream).toHaveBeenCalledTimes(1);
    });

    it("cancel() settles in-flight probes and starts no further probe chunk", async () => {
      const ids = Array.from({ length: 450 }, (_, index) => index.toString(16).padStart(32, "0"));
      mockGetTraceTimeRanges.mockResolvedValue(indexResponse([], true));
      // Probes that never answer: only cancel() can settle them.
      mockFetchQueryDataWithHttpStream.mockImplementation(() => new Promise(() => {}));
      const { resolveTraceLocationsBulk, cancel } = useCorrelatedTracesStream(t);

      const pending = resolveTraceLocationsBulk(ids, 1_000, 2_000);
      await vi.waitFor(() => expect(mockFetchQueryDataWithHttpStream).toHaveBeenCalledTimes(2));
      cancel();

      await expect(pending).resolves.toEqual({});
      // 450 ids make 3 probe chunks of 200; the third never started.
      expect(mockFetchQueryDataWithHttpStream).toHaveBeenCalledTimes(2);
      expect(mockCommit).not.toHaveBeenCalled();
    });

    it("an abort settles in-flight probes, stops their streams and starts no further chunk", async () => {
      const ids = Array.from({ length: 450 }, (_, index) => index.toString(16).padStart(32, "0"));
      mockGetTraceTimeRanges.mockResolvedValue(indexResponse([], true));
      // Probes that never answer: without the abort wiring the lookup would stay pending.
      mockFetchQueryDataWithHttpStream.mockImplementation(() => new Promise(() => {}));
      mockCancelStream.mockClear();
      const controller = new AbortController();
      const { resolveTraceLocationsBulk } = useCorrelatedTracesStream(t);

      const pending = resolveTraceLocationsBulk(ids, 1_000, 2_000, undefined, controller.signal);
      await vi.waitFor(() => expect(mockFetchQueryDataWithHttpStream).toHaveBeenCalledTimes(2));
      controller.abort();

      await expect(pending).resolves.toEqual({});
      expect(mockCancelStream).toHaveBeenCalledTimes(2);
      expect(mockFetchQueryDataWithHttpStream).toHaveBeenCalledTimes(2);
      expect(mockCommit).not.toHaveBeenCalled();
    });

    it("an aborted resolve reports a failed outcome, not a clean miss", async () => {
      const ids = Array.from({ length: 450 }, (_, index) => index.toString(16).padStart(32, "0"));
      mockGetTraceTimeRanges.mockResolvedValue(indexResponse([], true));
      mockFetchQueryDataWithHttpStream.mockImplementation(() => new Promise(() => {}));
      const controller = new AbortController();
      const outcome = { failed: false, streams: [] as string[] };
      const { resolveTraceLocationsBulk } = useCorrelatedTracesStream(t);

      const pending = resolveTraceLocationsBulk(ids, 1_000, 2_000, outcome, controller.signal);
      await vi.waitFor(() => expect(mockFetchQueryDataWithHttpStream).toHaveBeenCalledTimes(2));
      controller.abort();

      await expect(pending).resolves.toEqual({});
      expect(outcome.failed).toBe(true);
    });

    it("a transient failure probes and does NOT latch the endpoint off", async () => {
      mockGetTraceTimeRanges.mockRejectedValue({ response: { status: 500 } });
      mockBatch({ payments_traces: [T1, T2] });
      const { resolveTraceLocation } = useCorrelatedTracesStream(t);

      expect((await resolveTraceLocation(T1, 1_000, 2_000)).stream).toBe("payments_traces");
      expect(mockGetTraceTimeRanges).toHaveBeenCalledTimes(1);

      expect((await resolveTraceLocation(T2, 1_000, 2_000)).stream).toBe("payments_traces");
      expect(mockGetTraceTimeRanges).toHaveBeenCalledTimes(2);
    });

    it("carries the indexed range into the resolved location and the cache", async () => {
      const range = { start_time: 5_000, end_time: 9_000 };
      mockGetTraceTimeRanges.mockResolvedValue(
        indexResponse([{ trace_id: T1, stream: "payments_traces", status: "found", range }]),
      );
      const { resolveTraceLocation } = useCorrelatedTracesStream(t);

      expect(await resolveTraceLocation(T1, 1_000, 2_000)).toEqual({
        stream: "payments_traces",
        range,
      });
      expect(mockStoreState.organizationData.correlatedTracesStreams.byTraceId[T1]).toEqual({
        stream: "payments_traces",
        range,
      });
    });

    it("a probe-path answer carries no range", async () => {
      mockBatch({ payments_traces: [T1] });
      const { resolveTraceLocation } = useCorrelatedTracesStream(t);

      expect(await resolveTraceLocation(T1, 1_000, 2_000)).toEqual({ stream: "payments_traces" });
    });

    it("a single-stream org looks the range up narrowed to that stream", async () => {
      mockGetStreams.mockResolvedValue({ list: [{ name: "only_traces" }] });
      const range = { start_time: 5_000, end_time: 9_000 };
      mockGetTraceTimeRanges.mockResolvedValue(
        indexResponse([{ trace_id: T1, stream: "only_traces", status: "found", range }]),
      );
      const { resolveTraceLocation } = useCorrelatedTracesStream(t);

      expect(await resolveTraceLocation(T1, 1_000, 2_000)).toEqual({
        stream: "only_traces",
        range,
      });
      expect(mockGetTraceTimeRanges.mock.calls[0][0].streams).toEqual(["only_traces"]);
      expect(mockFetchQueryDataWithHttpStream).not.toHaveBeenCalled();
    });

    it("a single-stream org still returns its stream when the index cannot answer", async () => {
      mockGetStreams.mockResolvedValue({ list: [{ name: "only_traces" }] });
      const { resolveTraceLocation } = useCorrelatedTracesStream(t);

      expect(await resolveTraceLocation(T1, 1_000, 2_000)).toEqual({
        stream: "only_traces",
        range: undefined,
      });
      expect(mockFetchQueryDataWithHttpStream).not.toHaveBeenCalled();
    });

    it("a 404 latches the endpoint off for the rest of the session", async () => {
      // A fresh module instance: the latch is module state by design, so this
      // test must not leave the endpoint disabled for the others.
      vi.resetModules();
      const freshComposable = (await import("@/composables/rum/useCorrelatedTracesStream")).default;
      mockGetTraceTimeRanges.mockRejectedValue({ response: { status: 404 } });
      mockBatch({ payments_traces: [T1, T2] });
      const { resolveTraceLocation } = freshComposable(t);

      expect((await resolveTraceLocation(T1, 1_000, 2_000)).stream).toBe("payments_traces");
      expect(mockGetTraceTimeRanges).toHaveBeenCalledTimes(1);

      mockGetTraceTimeRanges.mockClear();
      expect((await resolveTraceLocation(T2, 1_000, 2_000)).stream).toBe("payments_traces");
      expect(mockGetTraceTimeRanges).not.toHaveBeenCalled();
    });
  });
  // The optional outcome tells "the resolver failed" from "resolved, indexed nowhere".
  describe("resolveTraceLocationsBulk outcome", () => {
    it("is clean and lists the streams when the ids are simply indexed nowhere", async () => {
      mockGetTraceTimeRanges.mockResolvedValue(
        indexResponse([{ trace_id: T1, status: "not_found" }]),
      );
      const { resolveTraceLocationsBulk } = useCorrelatedTracesStream(t);
      const outcome = { failed: true, streams: [] as string[] };

      expect(await resolveTraceLocationsBulk([T1], 1_000, 2_000, outcome)).toEqual({});
      expect(outcome.failed).toBe(false);
      expect(outcome.streams).toEqual(["default", "payments_traces", "checkout_traces"]);
    });

    it("is clean when a probe answered and found nothing", async () => {
      mockBatch({});
      const { resolveTraceLocationsBulk } = useCorrelatedTracesStream(t);
      const outcome = { failed: true, streams: [] as string[] };

      expect(await resolveTraceLocationsBulk([T1], 1_000, 2_000, outcome)).toEqual({});
      expect(outcome.failed).toBe(false);
    });

    it("fails when the stream list cannot be read", async () => {
      mockGetStreams.mockRejectedValue(new Error("boom"));
      const { resolveTraceLocationsBulk } = useCorrelatedTracesStream(t);
      const outcome = { failed: false, streams: ["stale"] };

      expect(await resolveTraceLocationsBulk([T1], 1_000, 2_000, outcome)).toEqual({});
      expect(outcome).toEqual({ failed: true, streams: [] });
    });

    it("fails when the probe errors, whether it throws or reports an error", async () => {
      const { resolveTraceLocationsBulk } = useCorrelatedTracesStream(t);

      mockFetchQueryDataWithHttpStream.mockImplementation(() => {
        throw new Error("boom");
      });
      const thrown = { failed: false, streams: [] as string[] };
      expect(await resolveTraceLocationsBulk([T1], 1_000, 2_000, thrown)).toEqual({});
      expect(thrown.failed).toBe(true);

      mockFetchQueryDataWithHttpStream.mockImplementation((_args: any, handlers: any) => {
        handlers.error(new Error("stream"));
        return Promise.resolve();
      });
      const reported = { failed: false, streams: [] as string[] };
      expect(await resolveTraceLocationsBulk([T2], 1_000, 2_000, reported)).toEqual({});
      expect(reported.failed).toBe(true);
    });

    // A probe answers with its hits (and no more than that), the metadata event carrying the extra fields.
    const mockProbeAnswer = (hitIds: string[], extra: Record<string, unknown>, cut = false) => {
      mockFetchQueryDataWithHttpStream.mockImplementation((args: any, handlers: any) => {
        handlers.data(null, {
          type: "search_response_metadata",
          content: { results: { hits: [], total: hitIds.length, query_index: 0, ...extra } },
        });
        handlers.data(null, {
          type: "search_response_hits",
          content: { results: { hits: hitIds.map((id) => ({ trace_id: id })) } },
        });
        handlers.complete(null, cut ? { type: "end", traceId: "t", partial: true } : undefined);
        return Promise.resolve();
      });
    };

    it.each([
      ["is_partial", { is_partial: true }, false],
      ["a function_error list", { function_error: ["a function failed"] }, false],
      ["a query error", { error: "query failed" }, false],
      ["a stream cut short", {}, true],
    ])(
      "fails when a probe answers with %s, and a miss from it is not clean",
      async (_name, extra, cut) => {
        mockProbeAnswer([], extra, cut);
        const { resolveTraceLocationsBulk } = useCorrelatedTracesStream(t);
        const outcome = { failed: false, streams: [] as string[] };

        expect(await resolveTraceLocationsBulk([T1], 1_000, 2_000, outcome)).toEqual({});
        // The probe did run, so the failure is the partial answer's, not a lookup that never happened.
        expect(mockFetchQueryDataWithHttpStream).toHaveBeenCalled();
        expect(outcome.failed).toBe(true);
      },
    );

    it("keeps the hits of a partial probe and still reports the failure", async () => {
      mockProbeAnswer([T1], { is_partial: true });
      const { resolveTraceLocationsBulk } = useCorrelatedTracesStream(t);
      const outcome = { failed: false, streams: [] as string[] };

      const found = await resolveTraceLocationsBulk([T1, T2], 1_000, 2_000, outcome);

      expect(mockFetchQueryDataWithHttpStream).toHaveBeenCalled();
      expect(found).toEqual({ [T1]: { stream: "default" } });
      expect(outcome.failed).toBe(true);
    });

    it("is clean when a probe answers with an empty function_error and no partial flag", async () => {
      mockProbeAnswer([], { is_partial: false, function_error: [] });
      const { resolveTraceLocationsBulk } = useCorrelatedTracesStream(t);
      const outcome = { failed: false, streams: [] as string[] };

      expect(await resolveTraceLocationsBulk([T1], 1_000, 2_000, outcome)).toEqual({});
      expect(mockFetchQueryDataWithHttpStream).toHaveBeenCalled();
      expect(outcome.failed).toBe(false);
    });

    it("changes nothing for a caller that passes no outcome", async () => {
      mockBatch({ payments_traces: [T1] });
      const { resolveTraceLocationsBulk } = useCorrelatedTracesStream(t);

      expect(await resolveTraceLocationsBulk([T1], 1_000, 2_000)).toEqual({
        [T1]: { stream: "payments_traces" },
      });
    });
  });
});
