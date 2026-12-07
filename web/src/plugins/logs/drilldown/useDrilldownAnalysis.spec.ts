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

import { beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises } from "@vue/test-utils";

// The fake backend below answers one-shot searches; the stream transport itself is covered in useDrilldownAnalysis.stream.spec.ts.
vi.mock("@/services/search", () => ({ default: { search: vi.fn() } }));
vi.mock("@/composables/useStreamingSearch", () => ({
  default: () => ({
    fetchQueryDataWithHttpStream: vi.fn(),
    cancelStreamQueryBasedOnRequestId: vi.fn(),
  }),
}));
vi.mock("@/composables/assistant/pure", async () => {
  const search = (await import("@/services/search")).default;
  return {
    streamSearch: async (
      _stream: unknown,
      request: {
        org: string;
        sql: string;
        startTime: number;
        endTime: number;
        streamType: string;
        size: number;
        signal: AbortSignal;
      },
    ) => {
      const res = await search.search({
        org_identifier: request.org,
        page_type: request.streamType,
        signal: request.signal,
        query: {
          query: {
            sql: request.sql,
            start_time: request.startTime,
            end_time: request.endTime,
            size: request.size,
          },
        },
      } as never);
      return (res as { data?: unknown } | undefined)?.data;
    },
  };
});
vi.mock("@/services/patterns", () => ({ default: { extractPatterns: vi.fn() } }));

const mockStore = { state: { zoConfig: { sql_base64_enabled: false } } };
vi.mock("vuex", () => ({ useStore: () => mockStore }));

import searchService from "@/services/search";
import patternsService from "@/services/patterns";
import {
  UNKNOWN_ERROR,
  clearDrilldownCache,
  useDrilldownAnalysis as useEngine,
} from "./useDrilldownAnalysis";

// Logs panels query only once on screen; most cases here are about data, so every panel starts on screen.
const ON_SCREEN = [
  "host",
  "latency",
  "body",
  "duration",
  "zone",
  "only",
  "service_name",
  "bytes",
  "bytes_sent",
  "_extra",
  "__patterns",
  ...Array.from({ length: 100 }, (_, i) => `f${i}`),
];

const useDrilldownAnalysis = () => {
  const engine = useEngine();
  engine.setVisibleFields?.(ON_SCREEN);
  return engine;
};
import { PATTERNS_FIELD } from "./drilldownScoring";
import { histogramRowLimit } from "./drilldownSql";
import type { DrillDownAnalysisInput, DrillDownPageHistogram } from "./types";
import { useFieldChartOverrides } from "@/utils/fieldChartKind";

interface SearchArgs {
  org_identifier: string;
  page_type: string;
  signal?: AbortSignal;
  query: { query: { sql: string; start_time: number; end_time: number; size: number } };
}

const searchMock = vi.mocked(searchService.search);
const patternsMock = vi.mocked(patternsService.extractPatterns);

interface PatternsArgs {
  stream_name: string;
  signal?: AbortSignal;
  query: { query: { sql: string; size: number; quick_mode: boolean } };
}

const input = (patch: Partial<DrillDownAnalysisInput> = {}): DrillDownAnalysisInput => ({
  org: "org1",
  streamName: "app",
  streamType: "logs",
  range: { start: 1_000, end: 9_000 },
  baseFilter: "",
  fields: [
    { name: "host", type: "Utf8" },
    { name: "latency", type: "Float64" },
  ],
  samples: [],
  pinned: [],
  selection: { start: 4_000, end: 5_000 },
  preset: null,
  timestampColumn: "_timestamp",
  ...patch,
});

const isSelection = (sql: string) => sql.includes('"_timestamp" >= 4000');

// Comparing, a logs field is one UNION query carrying both sides; a lone side counts only when its histogram failed.
const isSideCount = (sql: string) =>
  /^SELECT count\(\*\) AS n FROM/.test(sql) && !sql.includes(" = '");

const isUnion = (sql: string) => sql.includes(" UNION ALL ");

const respondSide = (sql: string, sel: boolean): Record<string, unknown>[] => {
  if (sql.includes("histogram(")) return [{ t: "2026-11-30T10:00:00", c: 5 }];
  if (sql.includes("AS b,")) return [{ b: 0, c: sel ? 10 : 100 }];
  if (sql.includes(" AS value, ")) {
    return sel
      ? [
          { value: "a", c: 9 },
          { value: "b", c: 1 },
        ]
      : [
          { value: "b", c: 95 },
          { value: "a", c: 5 },
        ];
  }
  if (sql.includes("approx_percentile_cont") && sql.includes("AS m0")) {
    return sel
      ? [{ n: 10, c0: 10, m0: 900, q0: 990, r0: 999, lo0: 5, hi0: 1000 }]
      : [{ n: 100, c0: 100, m0: 100, q0: 110, r0: 120, lo0: 1, hi0: 200 }];
  }
  if (isSideCount(sql)) return [{ n: sel ? 10 : 100 }];
  return [];
};

/** Answers a two-sided query the way the server does: rows tagged by series, value rows with both side totals. */
const respondUnion = (
  sql: string,
  side: (branch: string, sel: boolean) => Record<string, unknown>[],
): Record<string, unknown>[] => {
  const [a, b] = sql.split(" UNION ALL ");
  const sel = side(a, true).map((r) => ({ ...r, series: "selection" }));
  const base = side(b, false).map((r) => ({ ...r, series: "baseline" }));
  if (!sql.includes(" AS value, ")) return [...sel, ...base];
  const sum = (rows: Record<string, unknown>[]) => rows.reduce((n, r) => n + Number(r.c), 0);
  const ns = sum(sel);
  const nb = sum(base);
  return [...sel, ...base].map((r) => ({ ...r, ns, nb }));
};

const respond = (sql: string): Record<string, unknown>[] =>
  isUnion(sql) ? respondUnion(sql, respondSide) : respondSide(sql, isSelection(sql));

const isFieldQuery = (sql: string) => sql.includes(" AS value, ") || sql.includes("AS m0");

const mockSearch = () =>
  searchMock.mockImplementation(((args: SearchArgs) =>
    Promise.resolve({ data: { hits: respond(args.query.query.sql) } })) as never);

const sqls = () => searchMock.mock.calls.map((c) => (c[0] as SearchArgs).query.query.sql);

// Traces read panel data from count + sample queries; a baseline predicate negates the selection or the window.
const isTracesBaseline = (sql: string) => /IS NOT TRUE|"_timestamp" < /.test(sql);

const traceRows = (baseline: boolean): Record<string, unknown>[] =>
  baseline
    ? Array.from({ length: 20 }, (_, i) => ({
        host: i < 19 ? "b" : "a",
        duration: 100 + i,
      }))
    : Array.from({ length: 10 }, (_, i) => ({ host: i < 9 ? "a" : "b", duration: 900 + i }));

const tracesRespond = (sql: string): Record<string, unknown>[] => {
  if (sql.includes("histogram(")) return [{ t: "2026-11-30T10:00:00", c: 5 }];
  if (sql.includes("AS p FROM")) return [{ p: 900 }];
  if (sql.includes("approx_distinct(trace_id)")) {
    return [isTracesBaseline(sql) ? { n: 50_000, traces: 900 } : { n: 4_000, traces: 70 }];
  }
  if (sql.includes("LIMIT 4000")) return traceRows(isTracesBaseline(sql));
  return [];
};

const mockTracesSearch = () =>
  searchMock.mockImplementation(((args: SearchArgs) =>
    Promise.resolve({ data: { hits: tracesRespond(args.query.query.sql) } })) as never);

describe("useDrilldownAnalysis", () => {
  beforeEach(() => {
    clearDrilldownCache();
    searchMock.mockReset();
    patternsMock.mockReset();
    patternsMock.mockResolvedValue({ data: { patterns: [] } } as never);
  });

  it("zero-fills the histogram at the interval the server picked", async () => {
    searchMock.mockImplementation(((args: SearchArgs) => {
      const sql = args.query.query.sql;
      return Promise.resolve({
        data: sql.includes("histogram(")
          ? { hits: [{ t: "1970-01-01T00:00:30", c: 5 }], histogram_interval: 30 }
          : { hits: respond(sql) },
      });
    }) as never);
    const { state, run } = useDrilldownAnalysis();
    run(input({ range: { start: 0, end: 120_000_000 }, selection: null }));
    await flushPromises();

    expect(state.value.histogramInterval).toBe(30_000_000);
    expect(state.value.histogram.map((b) => b.count)).toEqual([0, 5, 0, 0, 0]);
  });

  it("runs the histogram and per-side scoring and ranks rows", async () => {
    mockSearch();
    const { state, run } = useDrilldownAnalysis();
    run(input());
    expect(state.value.pendingFields).toBe(2);
    expect(state.value.histogramLoading).toBe(true);
    await flushPromises();

    const first = searchMock.mock.calls[0][0] as SearchArgs;
    expect(first.org_identifier).toBe("org1");
    expect(first.page_type).toBe("logs");
    expect(first.signal).toBeInstanceOf(AbortSignal);
    expect(first.query.query).toMatchObject({ start_time: 1_000, end_time: 9_000, size: -1 });

    expect(state.value.comparing).toBe(true);
    expect(state.value.histogram).toHaveLength(1);
    expect(state.value.histogramLoading).toBe(false);
    expect(state.value.pendingFields).toBe(0);
    expect(state.value.selectionTotal).toBe(10);
    expect(state.value.baselineTotal).toBe(100);
    expect(state.value.rows.map((r) => r.field)).toEqual(["host", "latency"]);
    expect(state.value.rows[0].score).toBeCloseTo(0.85);
    expect(state.value.error).toBeNull();
  });

  it("scores a single side without a comparison", async () => {
    mockSearch();
    const { state, run } = useDrilldownAnalysis();
    run(input({ selection: null }));
    await flushPromises();
    expect(state.value.comparing).toBe(false);
    expect(sqls().filter(isFieldQuery)).toHaveLength(2);
    // The total is the histogram's bucket sum, so no count query is sent.
    expect(sqls().filter(isSideCount)).toHaveLength(0);
    expect(state.value.selectionTotal).toBe(5);
    expect(state.value.rows.every((r) => r.score === null)).toBe(true);
  });

  it("never has more than four requests in flight", async () => {
    let active = 0;
    let peak = 0;
    searchMock.mockImplementation(((args: SearchArgs) => {
      active++;
      peak = Math.max(peak, active);
      return new Promise((resolve) =>
        setTimeout(() => {
          active--;
          resolve({ data: { hits: respond(args.query.query.sql) } });
        }, 0),
      );
    }) as never);
    const fields = Array.from({ length: 40 }, (_, i) => ({ name: `f${i}`, type: "Utf8" }));
    const { state, run } = useDrilldownAnalysis();
    run(input({ fields }));
    await vi.waitFor(() => expect(state.value.pendingFields).toBe(0));
    expect(peak).toBeLessThanOrEqual(4);
    expect(sqls().filter(isFieldQuery)).toHaveLength(12);
  });

  it("aborts the previous run and ignores its late responses", async () => {
    const resolvers: (() => void)[] = [];
    searchMock.mockImplementation(
      ((args: SearchArgs) =>
        new Promise((resolve) => {
          resolvers.push(() => resolve({ data: { hits: respond(args.query.query.sql) } }));
        })) as never,
    );
    const { state, run } = useDrilldownAnalysis();
    run(input());
    const firstSignal = (searchMock.mock.calls[0][0] as SearchArgs).signal;
    run(input({ selection: null, fields: [{ name: "only", type: "Utf8" }] }));
    expect(firstSignal?.aborted).toBe(true);
    resolvers.forEach((r) => r());
    await flushPromises();
    await flushPromises();
    expect(state.value.rows.map((r) => r.field)).not.toContain("host");
    expect(state.value.comparing).toBe(false);
  });

  it("captures errors without throwing and keeps partial rows", async () => {
    searchMock.mockImplementation(((args: SearchArgs) => {
      if (args.query.query.sql.includes("histogram(")) {
        return Promise.reject({ response: { data: { message: "boom" } } });
      }
      return Promise.resolve({ data: { hits: respond(args.query.query.sql) } });
    }) as never);
    const { state, run } = useDrilldownAnalysis();
    run(input());
    await flushPromises();
    expect(state.value.error).toBe("boom");
    expect(state.value.rows).toHaveLength(2);
    expect(state.value.histogramLoading).toBe(false);
  });

  it("cancel stops pending work", () => {
    searchMock.mockImplementation((() => new Promise(() => undefined)) as never);
    const { state, run, cancel } = useDrilldownAnalysis();
    run(input());
    const signal = (searchMock.mock.calls[0][0] as SearchArgs).signal;
    cancel();
    expect(signal?.aborted).toBe(true);
    expect(state.value.pendingFields).toBe(0);
    expect(state.value.histogramLoading).toBe(false);
  });

  it("loads numeric bins once with shared edges", async () => {
    mockSearch();
    const { state, run, loadBins } = useDrilldownAnalysis();
    run(input());
    await flushPromises();
    loadBins("latency");
    loadBins("latency");
    expect(state.value.rows.find((r) => r.field === "latency")?.binsLoading).toBe(true);
    await flushPromises();
    const binSqls = sqls().filter((s) => s.includes("AS b,"));
    expect(binSqls).toHaveLength(1);
    expect(binSqls[0]).toContain(" UNION ALL ");
    const latency = state.value.rows.find((r) => r.field === "latency");
    expect(latency?.binsLoading).toBe(false);
    expect(latency?.bins).toHaveLength(24);
    expect(latency?.bins[0]).toMatchObject({ selectionShare: 1, baselineShare: 1 });
  });

  it("flags whether the errors preset is available", () => {
    mockSearch();
    const { state, run } = useDrilldownAnalysis();
    run(input({ fields: [{ name: "level", type: "Utf8" }] }));
    expect(state.value.errorsPresetAvailable).toBe(true);
    run(input());
    expect(state.value.errorsPresetAvailable).toBe(false);
  });

  it("adds log patterns as a ranked row when comparing", async () => {
    mockSearch();
    patternsMock.mockImplementation(((args: PatternsArgs) =>
      Promise.resolve({
        data: isSelection(args.query.query.sql)
          ? {
              patterns: [{ template: "timeout <*>", frequency: 10 }],
              statistics: { total_logs_analyzed: 10 },
            }
          : {
              patterns: [{ description: "ok <*>", frequency: 100 }],
              statistics: { total_logs_analyzed: 100 },
            },
      })) as never);
    const { state, run } = useDrilldownAnalysis();
    run(input());
    await flushPromises();
    expect(patternsMock).toHaveBeenCalledTimes(2);
    const args = patternsMock.mock.calls[0][0] as PatternsArgs;
    expect(args.stream_name).toBe("app");
    expect(args.signal).toBeInstanceOf(AbortSignal);
    expect(args.query.query).toMatchObject({ size: -1, quick_mode: false });
    expect(args.query.query.sql).toMatch(/^SELECT \* FROM "app" WHERE/);
    const patterns = state.value.rows.find((r) => r.field === PATTERNS_FIELD);
    expect(patterns?.score).toBe(1);
    expect(state.value.rows[0].field).toBe(PATTERNS_FIELD);
    expect(state.value.error).toBeNull();
  });

  it("skips patterns silently on failure and without a comparison", async () => {
    mockSearch();
    patternsMock.mockRejectedValue({ response: { data: { message: "nope" } } });
    const { state, run } = useDrilldownAnalysis();
    run(input());
    await flushPromises();
    expect(state.value.rows.some((r) => r.field === PATTERNS_FIELD)).toBe(false);
    expect(state.value.error).toBeNull();
    patternsMock.mockClear();
    run(input({ selection: null }));
    await flushPromises();
    expect(patternsMock).not.toHaveBeenCalled();
  });

  it("loads single-side bins without a comparison", async () => {
    mockSearch();
    const { state, run, loadBins } = useDrilldownAnalysis();
    run(input({ selection: null }));
    await flushPromises();
    loadBins("latency");
    await flushPromises();
    expect(sqls().filter((s) => s.includes("AS b,"))).toHaveLength(1);
    const latency = state.value.rows.find((r) => r.field === "latency");
    expect(latency?.bins[0]).toMatchObject({ selectionShare: 1, baselineShare: 0 });
  });

  it("reuses a finished analysis for the same input, including loaded bins", async () => {
    mockSearch();
    const first = useDrilldownAnalysis();
    first.run(input());
    await flushPromises();
    first.loadBins("latency");
    await flushPromises();
    const calls = searchMock.mock.calls.length;

    const second = useDrilldownAnalysis();
    second.run(input());
    expect(searchMock.mock.calls.length).toBe(calls);
    expect(second.state.value.pendingFields).toBe(0);
    expect(second.state.value.histogram).toEqual(first.state.value.histogram);
    expect(second.state.value.rows.map((r) => r.field)).toEqual(
      first.state.value.rows.map((r) => r.field),
    );
    expect(second.state.value.rows.find((r) => r.field === "latency")?.bins).toHaveLength(24);
    second.loadBins("latency");
    expect(searchMock.mock.calls.length).toBe(calls);

    second.run(input({ range: { start: 1_000, end: 10_000 } }));
    expect(searchMock.mock.calls.length).toBeGreaterThan(calls);
  });

  it("does not cache failed or cancelled runs", async () => {
    searchMock.mockRejectedValue({ response: { data: { message: "boom" } } });
    const a = useDrilldownAnalysis();
    a.run(input());
    await flushPromises();
    expect(a.state.value.error).toBe("boom");

    mockSearch();
    const b = useDrilldownAnalysis();
    b.run(input());
    expect(b.state.value.pendingFields).toBe(2);
    b.cancel();
    await flushPromises();

    const callsBefore = searchMock.mock.calls.length;
    const c = useDrilldownAnalysis();
    c.run(input());
    expect(searchMock.mock.calls.length).toBeGreaterThan(callsBefore);
  });

  it("slow preset: fetches the p90 first, then compares above it", async () => {
    searchMock.mockImplementation(((args: SearchArgs) => {
      const sql = args.query.query.sql;
      if (sql.includes("AS p FROM")) return Promise.resolve({ data: { hits: [{ p: 120 }] } });
      return Promise.resolve({ data: { hits: respond(sql) } });
    }) as never);
    const { state, run } = useDrilldownAnalysis();
    run(input({ selection: null, preset: "slow" }));
    expect(state.value.slowPresetAvailable).toBe(true);
    expect(state.value.slowPresetField).toBe("latency");
    expect(state.value.comparing).toBe(true);
    await flushPromises();
    expect(state.value.slowThreshold).toBe(120);
    expect(state.value.sides).toMatchObject({ mode: "slow", selection: '"latency" > 120' });
    const scoring = sqls().filter(isFieldQuery);
    expect(scoring).toHaveLength(2);
    expect(scoring.some((s) => s.includes('("latency" > 120) IS NOT TRUE'))).toBe(true);
    expect(state.value.rows.length).toBeGreaterThan(0);

    const calls = searchMock.mock.calls.length;
    const again = useDrilldownAnalysis();
    again.run(input({ selection: null, preset: "slow" }));
    expect(searchMock.mock.calls.length).toBe(calls);
    expect(again.state.value.slowThreshold).toBe(120);
    expect(again.state.value.sides.mode).toBe("slow");
  });

  it("slow preset: a failed threshold stops scoring with an error", async () => {
    searchMock.mockImplementation(((args: SearchArgs) => {
      const sql = args.query.query.sql;
      if (sql.includes("AS p FROM")) return Promise.reject({ message: "p90 failed" });
      return Promise.resolve({ data: { hits: respond(sql) } });
    }) as never);
    const { state, run } = useDrilldownAnalysis();
    run(input({ selection: null, preset: "slow" }));
    await flushPromises();
    expect(state.value.error).toBe("p90 failed");
    expect(state.value.pendingFields).toBe(0);
    expect(sqls().some((s) => s.includes("approx_topk"))).toBe(false);
  });

  it("a new runKey bypasses the cache and runId bumps on every finish", async () => {
    mockSearch();
    const a = useDrilldownAnalysis();
    a.run(input({ runKey: 1 }));
    await flushPromises();
    expect(a.state.value.runId).toBe(1);
    const calls = searchMock.mock.calls.length;
    a.run(input({ runKey: 1 }));
    expect(searchMock.mock.calls.length).toBe(calls);
    expect(a.state.value.runId).toBe(2);
    a.run(input({ runKey: 2 }));
    expect(searchMock.mock.calls.length).toBeGreaterThan(calls);
    await flushPromises();
    expect(a.state.value.runId).toBe(3);
  });

  it("reuses patterns on a refresh of the same scope and re-extracts on other changes", async () => {
    mockSearch();
    patternsMock.mockImplementation(((args: PatternsArgs) =>
      Promise.resolve({
        data: isSelection(args.query.query.sql)
          ? {
              patterns: [{ template: "x", frequency: 10 }],
              statistics: { total_logs_analyzed: 10 },
            }
          : {
              patterns: [{ template: "y", frequency: 10 }],
              statistics: { total_logs_analyzed: 10 },
            },
      })) as never);
    const { state, run } = useDrilldownAnalysis();
    run(input({ runKey: 1 }));
    await flushPromises();
    expect(patternsMock).toHaveBeenCalledTimes(2);
    run(input({ runKey: 2, range: { start: 2_000, end: 10_000 } }));
    await flushPromises();
    expect(patternsMock).toHaveBeenCalledTimes(2);
    expect(state.value.rows.some((r) => r.field === PATTERNS_FIELD)).toBe(true);
    run(input({ runKey: 3, baseFilter: "a = 1" }));
    await flushPromises();
    expect(patternsMock).toHaveBeenCalledTimes(4);
  });

  it("slow preset: an empty p90 flags slowEmpty and skips scoring", async () => {
    searchMock.mockImplementation(((args: SearchArgs) => {
      const sql = args.query.query.sql;
      if (sql.includes("AS p FROM")) return Promise.resolve({ data: { hits: [{ p: null }] } });
      return Promise.resolve({ data: { hits: respond(sql) } });
    }) as never);
    const { state, run } = useDrilldownAnalysis();
    run(input({ selection: null, preset: "slow" }));
    await flushPromises();
    expect(state.value.slowEmpty).toBe(true);
    expect(state.value.slowThreshold).toBeNull();
    expect(state.value.pendingFields).toBe(0);
    expect(state.value.error).toBeNull();
    expect(sqls().some(isFieldQuery)).toBe(false);
    expect(state.value.runId).toBe(1);
  });

  const isThreshold = (sql: string) => sql.includes("AS p FROM");

  // The first p90 never answers, as if the user cancelled while it was loading.
  const mockHangingThreshold = (answer: (sql: string) => Record<string, unknown>[]) => {
    let thresholds = 0;
    searchMock.mockImplementation(((args: SearchArgs) => {
      const sql = args.query.query.sql;
      if (isThreshold(sql) && thresholds++ === 0) return new Promise(() => undefined);
      if (isThreshold(sql)) return Promise.resolve({ data: { hits: [{ p: 120 }] } });
      return Promise.resolve({ data: { hits: answer(sql) } });
    }) as never);
  };

  it("slow preset: resuming after a cancel during the p90 queries it once and scores the panels", async () => {
    mockHangingThreshold(respond);
    const { state, run, cancel, loadMore, setVisibleFields, scoreFields } = useDrilldownAnalysis();
    run(input({ selection: null, preset: "slow" }));
    await flushPromises();
    expect(sqls().filter(isThreshold)).toHaveLength(1);
    cancel();
    expect(sqls().some(isFieldQuery)).toBe(false);

    setVisibleFields(ON_SCREEN);
    scoreFields([]);
    loadMore();
    await flushPromises();

    expect(sqls().filter(isThreshold)).toHaveLength(2);
    expect(state.value.slowThreshold).toBe(120);
    const scoring = sqls().filter(isFieldQuery);
    expect(scoring).toHaveLength(2);
    expect(scoring.every((s) => s.includes('"latency" > 120'))).toBe(true);
    expect(state.value.rows.map((r) => r.field).sort()).toEqual(["host", "latency"]);
    expect(state.value.pendingFields).toBe(0);
  });

  it("slow preset: a run resumed after a cancel during the p90 reports its end", async () => {
    mockHangingThreshold(respond);
    const { state, run, cancel, setVisibleFields } = useDrilldownAnalysis();
    run(input({ selection: null, preset: "slow" }));
    await flushPromises();
    cancel();
    const before = state.value.runId;

    setVisibleFields(ON_SCREEN);
    await flushPromises();

    expect(state.value.runId).not.toBe(before);
  });

  it("slow preset: a cancel after the p90 landed resumes without querying it again", async () => {
    const resolvers: (() => void)[] = [];
    searchMock.mockImplementation(((args: SearchArgs) => {
      const sql = args.query.query.sql;
      if (isThreshold(sql)) return Promise.resolve({ data: { hits: [{ p: 120 }] } });
      if (!isFieldQuery(sql)) return Promise.resolve({ data: { hits: respond(sql) } });
      return new Promise((resolve) =>
        resolvers.push(() => resolve({ data: { hits: respond(sql) } })),
      );
    }) as never);
    const { state, run, cancel, setVisibleFields } = useDrilldownAnalysis();
    run(input({ selection: null, preset: "slow" }));
    await flushPromises();
    expect(sqls().filter(isFieldQuery)).toHaveLength(2);
    cancel();
    resolvers.splice(0).forEach((r) => r());
    searchMock.mockImplementation(((args: SearchArgs) =>
      Promise.resolve({ data: { hits: respond(args.query.query.sql) } })) as never);

    setVisibleFields(ON_SCREEN);
    await flushPromises();

    expect(sqls().filter(isThreshold)).toHaveLength(1);
    expect(sqls().filter(isFieldQuery)).toHaveLength(4);
    expect(state.value.rows.map((r) => r.field).sort()).toEqual(["host", "latency"]);
  });

  it("slow preset on traces: Load more after a cancel during the p90 queries it once and scores", async () => {
    mockHangingThreshold(tracesRespond);
    const fields = [
      { name: "service_name", type: "Utf8" },
      { name: "duration", type: "Int64" },
    ];
    const { state, run, cancel, loadMore, scoreFields } = useDrilldownAnalysis();
    run(input({ streamType: "traces", selection: null, preset: "slow", fields }));
    await flushPromises();
    cancel();
    const before = searchMock.mock.calls.length;

    scoreFields(["service_name"]);
    loadMore();
    await flushPromises();

    expect(searchMock.mock.calls.length).toBeGreaterThan(before);
    expect(sqls().filter(isThreshold)).toHaveLength(2);
    expect(state.value.slowThreshold).toBe(120);
    expect(state.value.rows.length).toBeGreaterThan(0);
    expect(state.value.pendingFields).toBe(0);
  });

  const threeFields = [
    { name: "host", type: "Utf8" },
    { name: "latency", type: "Float64" },
    { name: "body", type: "Utf8", ftsKey: true },
  ];

  it("scoreFields appends only unscored fields without reordering or bumping runId", async () => {
    mockSearch();
    const { state, run, scoreFields } = useDrilldownAnalysis();
    run(input({ fields: threeFields }));
    await flushPromises();
    const before = state.value.rows.map((r) => r.field);
    const runId = state.value.runId;
    const calls = searchMock.mock.calls.length;
    scoreFields(["host", "body", "body"]);
    await flushPromises();
    // The field's own query, then the Seen together check its value now makes possible.
    const added = sqls().slice(calls).filter(isFieldQuery);
    expect(added).toHaveLength(1);
    expect(added.every((s) => s.includes('CAST("body" AS VARCHAR)') && !s.includes('"host"'))).toBe(
      true,
    );
    expect(state.value.rows.map((r) => r.field)).toEqual([...before, "body"]);
    expect(state.value.runId).toBe(runId);

    const again = useDrilldownAnalysis();
    const restored = searchMock.mock.calls.length;
    again.run(input({ fields: threeFields }));
    expect(searchMock.mock.calls.length).toBe(restored);
    expect(again.state.value.rows.some((r) => r.field === "body")).toBe(true);
  });

  it("scoreFields waits for the main batches", async () => {
    mockSearch();
    const { state, run, scoreFields } = useDrilldownAnalysis();
    run(input({ fields: threeFields }));
    scoreFields(["body"]);
    await flushPromises();
    expect(state.value.rows.map((r) => r.field)).toContain("body");
    expect(sqls().filter((s) => s.includes('"body"'))).toHaveLength(1);
  });

  it("a pin change reuses the cached run and scores only the new pin", async () => {
    mockSearch();
    const a = useDrilldownAnalysis();
    a.run(input({ fields: threeFields, runKey: 1 }));
    await flushPromises();
    const calls = searchMock.mock.calls.length;
    a.run(input({ fields: threeFields, runKey: 1, pinned: ["body", "latency"] }));
    await flushPromises();
    expect(sqls().slice(calls)).toHaveLength(1);
    const rows = a.state.value.rows.map((r) => [r.field, r.pinned]);
    expect(rows[0]).toEqual(["latency", true]);
    expect(rows[rows.length - 1]).toEqual(["body", true]);
  });
});

describe("useDrilldownAnalysis rules and chart kinds", () => {
  beforeEach(() => {
    clearDrilldownCache();
    searchMock.mockReset();
    patternsMock.mockReset();
    patternsMock.mockResolvedValue({ data: { patterns: [] } } as never);
    localStorage.clear();
  });

  it("words the brush split and every preset the stream offers", async () => {
    mockSearch();
    const { state, run } = useDrilldownAnalysis();
    const T0 = Date.UTC(2026, 10, 30, 9, 35) * 1000;
    const MIN = 60_000_000;
    run(
      input({
        range: { start: T0, end: T0 + 60 * MIN },
        selection: { start: T0 + 31 * MIN, end: T0 + 37 * MIN },
        fields: [
          { name: "host", type: "Utf8" },
          { name: "response_code", type: "Int64" },
        ],
      }),
    );
    expect(state.value.rule).toEqual({
      selection: "10:06 → 10:12",
      baseline: "rest of the range",
    });
    expect(state.value.presetRules).toEqual({
      errors: "response_code ≥ 500",
      recent: "10:05 → 10:35",
    });
    await flushPromises();
  });

  it("compares the second half of the range with the first under the recent preset", async () => {
    mockSearch();
    const { state, run } = useDrilldownAnalysis();
    run(input({ selection: null, preset: "recent" }));
    await flushPromises();
    expect(state.value.sides.mode).toBe("recent");
    expect(state.value.comparing).toBe(true);
    expect(sqls().some((s) => s.includes('"_timestamp" >= 5000'))).toBe(true);
    expect(sqls().some((s) => s.includes('"_timestamp" < 5000'))).toBe(true);
  });

  it("charts a field the way the stored choice says", async () => {
    mockSearch();
    useFieldChartOverrides(() => ({ org: "org1", streamType: "logs", stream: "app" })).set(
      "latency",
      "categorical",
    );
    const { state, run } = useDrilldownAnalysis();
    run(input());
    await flushPromises();
    expect(state.value.rows.find((r) => r.field === "latency")?.kind).toBe("categorical");
    expect(sqls().some((s) => s.includes('approx_percentile_cont("latency"'))).toBe(false);
  });

  it("rescores one toggled field in place and leaves the others alone", async () => {
    mockSearch();
    const { state, run, rescoreField } = useDrilldownAnalysis();
    run(input());
    await flushPromises();
    expect(state.value.rows.map((r) => [r.field, r.kind])).toEqual([
      ["host", "categorical"],
      ["latency", "numeric"],
    ]);
    const before = searchMock.mock.calls.length;
    useFieldChartOverrides(() => ({ org: "org1", streamType: "logs", stream: "app" })).set(
      "latency",
      "categorical",
    );
    rescoreField?.("latency");
    await flushPromises();
    const fresh = sqls().slice(before);
    expect(fresh).toHaveLength(1);
    expect(
      fresh.every((s) => s.includes('CAST("latency" AS VARCHAR)') && !s.includes('"host"')),
    ).toBe(true);
    expect(state.value.rows.map((r) => [r.field, r.kind])).toEqual([
      ["host", "categorical"],
      ["latency", "categorical"],
    ]);
  });

  it("does nothing when the toggled kind is already shown", async () => {
    mockSearch();
    const { run, rescoreField } = useDrilldownAnalysis();
    run(input());
    await flushPromises();
    const before = searchMock.mock.calls.length;
    rescoreField?.("host");
    await flushPromises();
    expect(searchMock.mock.calls.length).toBe(before);
  });
});

describe("useDrilldownAnalysis rescoringFields", () => {
  const chart = () =>
    useFieldChartOverrides(() => ({ org: "org1", streamType: "logs", stream: "app" }));

  beforeEach(() => {
    clearDrilldownCache();
    searchMock.mockReset();
    patternsMock.mockReset();
    patternsMock.mockResolvedValue({ data: { patterns: [] } } as never);
    localStorage.clear();
  });

  // Later searches wait until released, so the in-flight state can be read.
  const holdAfterScoring = async (run: (i: DrillDownAnalysisInput) => void, patch = {}) => {
    const held: (() => void)[] = [];
    let holding = false;
    searchMock.mockImplementation(((args: SearchArgs) => {
      const answer = () => ({ data: { hits: respond(args.query.query.sql) } });
      if (!holding) return Promise.resolve(answer());
      return new Promise((resolve, reject) => {
        held.push(() => resolve(answer()));
        args.signal?.addEventListener("abort", () => reject({ name: "AbortError" }));
      });
    }) as never);
    run(input(patch));
    await flushPromises();
    holding = true;
    return held;
  };

  it("lists a toggled field while its queries run and drops it when they finish", async () => {
    const { state, run, rescoreField } = useDrilldownAnalysis();
    const held = await holdAfterScoring(run);
    expect(state.value.rescoringFields).toEqual([]);
    chart().set("latency", "categorical");
    rescoreField?.("latency");
    await flushPromises();
    expect(state.value.rescoringFields).toEqual(["latency"]);
    held.forEach((release) => release());
    await flushPromises();
    expect(state.value.rescoringFields).toEqual([]);
  });

  it("lists fields added by scoreFields while they are scored", async () => {
    const { state, run, scoreFields } = useDrilldownAnalysis();
    const held = await holdAfterScoring(run, {
      fields: [
        { name: "host", type: "Utf8" },
        { name: "latency", type: "Float64" },
        { name: "_extra", type: "Utf8" },
      ],
    });
    scoreFields?.(["_extra"]);
    await flushPromises();
    expect(state.value.rescoringFields).toEqual(["_extra"]);
    held.forEach((release) => release());
    await flushPromises();
    expect(state.value.rescoringFields).toEqual([]);
  });

  it("drops a field whose queries fail", async () => {
    const { state, run, rescoreField } = useDrilldownAnalysis();
    mockSearch();
    run(input());
    await flushPromises();
    searchMock.mockImplementation((() => Promise.reject(new Error("boom"))) as never);
    chart().set("latency", "categorical");
    rescoreField?.("latency");
    await flushPromises();
    expect(state.value.rescoringFields).toEqual([]);
    expect(state.value.fieldErrors?.latency?.message).toBe("boom");
    expect(state.value.error).toBeNull();
  });

  it("clears the list on cancel and on a new run, ignoring the aborted queries", async () => {
    const { state, run, cancel, rescoreField } = useDrilldownAnalysis();
    const held = await holdAfterScoring(run);
    chart().set("latency", "categorical");
    rescoreField?.("latency");
    await flushPromises();
    cancel();
    expect(state.value.rescoringFields).toEqual([]);
    await flushPromises();
    expect(state.value.rescoringFields).toEqual([]);

    // The aborted rescore never landed, so the same choice starts it again.
    rescoreField?.("latency");
    await flushPromises();
    expect(state.value.rescoringFields).toEqual(["latency"]);
    mockSearch();
    run(input({ runKey: 2 }));
    expect(state.value.rescoringFields).toEqual([]);
    held.forEach((release) => release());
    await flushPromises();
    expect(state.value.rescoringFields).toEqual([]);
  });
});

describe("useDrilldownAnalysis empty sides and errors", () => {
  beforeEach(() => {
    clearDrilldownCache();
    searchMock.mockReset();
    patternsMock.mockReset();
    patternsMock.mockResolvedValue({ data: { patterns: [] } } as never);
    localStorage.clear();
  });

  const serverError = (sql: string) => ({
    response: {
      status: 400,
      data: {
        code: 20008,
        message: "Search SQL execute error",
        error_detail: `bad: ${sql.slice(0, 10)}`,
        trace_id: "t-1",
      },
    },
  });

  it("skips every follow-up query on an empty baseline and still finishes the numeric rows", async () => {
    const emptyBaseline = (sql: string, sel: boolean) => {
      if (sel) return respondSide(sql, true);
      return sql.includes("AS m0") ? [{ n: 0, c0: 0 }] : [];
    };
    searchMock.mockImplementation(((args: SearchArgs) => {
      const sql = args.query.query.sql;
      const hits = isUnion(sql) ? respondUnion(sql, emptyBaseline) : respond(sql);
      return Promise.resolve({ data: { hits } });
    }) as never);
    const { state, run, loadBins } = useDrilldownAnalysis();
    run(input());
    await flushPromises();
    expect(state.value.baselineEmpty).toBe(true);
    expect(sqls().some(isSideCount)).toBe(false);
    expect(state.value.selectionEmpty).toBe(false);
    const before = sqls().length;
    loadBins("latency");
    await flushPromises();
    const bins = sqls().slice(before);
    expect(bins).toHaveLength(1);
    expect(isSelection(bins[0])).toBe(true);
    const latency = state.value.rows.find((r) => r.field === "latency")!;
    expect(latency.binsLoading).toBe(false);
    expect(latency.bins.length).toBeGreaterThan(0);
    expect(latency.bins.every((b) => b.baselineShare === 0)).toBe(true);
    expect(patternsMock).not.toHaveBeenCalled();
    expect(state.value.error).toBeNull();
  });

  it("charts a single-valued field without a query", async () => {
    searchMock.mockImplementation(((args: SearchArgs) => {
      const sql = args.query.query.sql;
      const hits = respond(sql).map((h) =>
        sql.includes("AS m0") ? { ...h, lo0: 0, hi0: 0, r0: 0 } : h,
      );
      return Promise.resolve({ data: { hits } });
    }) as never);
    const { state, run, loadBins } = useDrilldownAnalysis();
    run(input());
    await flushPromises();
    const before = sqls().length;
    loadBins("latency");
    await flushPromises();
    expect(sqls().length).toBe(before);
    const latency = state.value.rows.find((r) => r.field === "latency")!;
    expect(latency.binsLoading).toBe(false);
    expect(latency.bins).toEqual([
      {
        from: 0,
        to: 0,
        selectionShare: 1,
        baselineShare: 1,
        selectionFieldShare: 1,
        baselineFieldShare: 1,
        openStart: true,
        openEnd: true,
      },
    ]);
  });

  it("keeps a failed histogram on its field, ends its loading, and never asks again", async () => {
    searchMock.mockImplementation(((args: SearchArgs) => {
      const sql = args.query.query.sql;
      if (sql.includes("AS b,")) return Promise.reject(serverError(sql));
      return Promise.resolve({ data: { hits: respond(sql) } });
    }) as never);
    const { state, run, loadBins } = useDrilldownAnalysis();
    run(input());
    await flushPromises();
    loadBins("latency");
    await flushPromises();
    const latency = state.value.rows.find((r) => r.field === "latency")!;
    expect(latency.binsLoading).toBe(false);
    expect(latency.bins).toEqual([]);
    expect(state.value.error).toBeNull();
    expect(state.value.fieldErrors?.latency).toEqual({
      message: "Search SQL execute error",
      detail: expect.stringContaining("bad:"),
      code: 20008,
      traceId: "t-1",
    });
    const before = sqls().length;
    loadBins("latency");
    await flushPromises();
    expect(sqls().length).toBe(before);
  });

  it("reports the whole analysis failed when no field could be scored", async () => {
    searchMock.mockImplementation(((args: SearchArgs) => {
      const sql = args.query.query.sql;
      if (isFieldQuery(sql)) return Promise.reject(serverError(sql));
      return Promise.resolve({ data: { hits: respond(sql) } });
    }) as never);
    const { state, run } = useDrilldownAnalysis();
    run(input());
    await flushPromises();
    expect(state.value.error).toBe("Search SQL execute error");
    expect(state.value.errorDetail).toMatchObject({ code: 20008, traceId: "t-1" });
    expect(Object.keys(state.value.fieldErrors ?? {}).sort()).toEqual(["host", "latency"]);
    expect(state.value.pendingFields).toBe(0);

    mockSearch();
    run(input({ runKey: 2 }));
    expect(state.value.fieldErrors).toEqual({});
    expect(state.value.errorDetail).toBeNull();
    await flushPromises();
    expect(state.value.error).toBeNull();
  });
});

describe("useDrilldownAnalysis traces and refresh", () => {
  beforeEach(() => {
    clearDrilldownCache();
    searchMock.mockReset();
    patternsMock.mockReset();
    patternsMock.mockResolvedValue({ data: { patterns: [] } } as never);
    localStorage.clear();
  });

  it("searches traces as traces and words the µs p90", async () => {
    searchMock.mockImplementation(((args: SearchArgs) => {
      const sql = args.query.query.sql;
      if (sql.includes("AS p FROM")) return Promise.resolve({ data: { hits: [{ p: 742_300 }] } });
      return Promise.resolve({ data: { hits: respond(sql) } });
    }) as never);
    const { state, run } = useDrilldownAnalysis();
    run(
      input({
        streamType: "traces",
        selection: null,
        preset: "slow",
        fields: [
          { name: "service_name", type: "Utf8" },
          { name: "duration", type: "Int64" },
        ],
      }),
    );
    await flushPromises();
    expect(searchMock.mock.calls.every((c) => (c[0] as SearchArgs).page_type === "traces")).toBe(
      true,
    );
    expect(state.value.rule).toEqual({
      selection: "duration > 742 ms (p90)",
      baseline: "faster 90%",
    });
  });

  it("never queries a before window that lies ahead of the range", async () => {
    mockSearch();
    const { state, run } = useDrilldownAnalysis();
    run(
      input({
        selection: null,
        customSelection: { sql: '"latency" > 100', label: "latency > 100" },
        baselineMode: "before",
      }),
    );
    expect(state.value.baselineEmpty).toBe(true);
    await flushPromises();
    expect(sqls().some((s) => s.includes("false"))).toBe(false);
    expect(state.value.baselineEmpty).toBe(true);
    expect(state.value.baselineTotal).toBe(0);
    expect(state.value.rule).toEqual({ selection: "latency > 100", baseline: "before the range" });
  });

  it("keeps the last rows, totals and bins on screen while a refresh rescores", async () => {
    mockSearch();
    const { state, run, loadBins } = useDrilldownAnalysis();
    run(input({ runKey: 1 }));
    await flushPromises();
    loadBins("latency");
    await flushPromises();
    const bins = state.value.rows.find((r) => r.field === "latency")!.bins;
    expect(bins.length).toBeGreaterThan(0);

    const held: (() => void)[] = [];
    searchMock.mockImplementation(((args: SearchArgs) => {
      return new Promise((resolve) =>
        held.push(() => resolve({ data: { hits: respond(args.query.query.sql) } })),
      );
    }) as never);
    const before = searchMock.mock.calls.length;
    run(input({ runKey: 2 }));
    expect(state.value.rows.map((r) => r.field)).toEqual(["host", "latency"]);
    expect(state.value.selectionTotal).toBe(10);
    expect(state.value.histogram).toHaveLength(1);
    while (held.length > 0) {
      held.splice(0).forEach((release) => release());
      await flushPromises();
    }
    const latency = state.value.rows.find((r) => r.field === "latency")!;
    expect(latency.bins.length).toBeGreaterThan(0);
    expect(latency.binsLoading).toBe(false);
    expect(
      sqls()
        .slice(before)
        .some((s) => s.includes("AS b,")),
    ).toBe(true);
    expect(state.value.pendingFields).toBe(0);
  });
});

describe("useDrilldownAnalysis on traces streams", () => {
  beforeEach(() => {
    clearDrilldownCache();
    searchMock.mockReset();
    patternsMock.mockReset();
    patternsMock.mockResolvedValue({ data: { patterns: [] } } as never);
    localStorage.clear();
  });

  it("skips patterns and labels duration rows in µs", async () => {
    mockTracesSearch();
    const { state, run } = useDrilldownAnalysis();
    run(
      input({
        streamType: "traces",
        fields: [
          { name: "host", type: "Utf8" },
          { name: "duration", type: "Int64" },
        ],
      }),
    );
    await flushPromises();
    expect(patternsMock).not.toHaveBeenCalled();
    const duration = state.value.rows.find((r) => r.field === "duration")!;
    expect(duration.kind).toBe("numeric");
    expect(duration.unit).toBe("us");
    expect(state.value.rows.find((r) => r.field === "host")!.unit).toBeUndefined();
  });
});

describe("useDrilldownAnalysis units and paging", () => {
  beforeEach(() => {
    clearDrilldownCache();
    searchMock.mockReset();
    patternsMock.mockReset();
    patternsMock.mockResolvedValue({ data: { patterns: [] } } as never);
    localStorage.clear();
  });

  const tracesFields = [
    { name: "host", type: "Utf8" },
    { name: "duration", type: "Int64" },
  ];
  it("marks duration rows in µs under the slow preset and a box selection", async () => {
    for (const patch of [
      { selection: null, preset: "slow" as const },
      { customSelection: { sql: '"duration" >= 100', label: "≥ 100 µs" } },
    ]) {
      clearDrilldownCache();
      mockTracesSearch();
      const { state, run } = useDrilldownAnalysis();
      run(input({ streamType: "traces", fields: tracesFields, ...patch }));
      await flushPromises();
      expect(state.value.rows.find((r) => r.field === "duration")?.unit).toBe("us");
    }
  });

  it("scores further candidates on demand without re-scoring the first page", async () => {
    mockSearch();
    const fields = Array.from({ length: 60 }, (_, i) => ({ name: `f${i}`, type: "Utf8" }));
    const { state, run, loadMore } = useDrilldownAnalysis();
    run(input({ selection: null, fields }));
    await flushPromises();
    expect(state.value.remainingFields).toBe(48);
    expect(state.value.preRank?.slice(0, 3)).toEqual(["f0", "f1", "f2"]);
    expect(state.value.preRank).toHaveLength(60);
    const before = sqls().length;
    loadMore?.(8);
    expect(state.value.pendingFields).toBe(8);
    expect(state.value.remainingFields).toBe(40);
    await flushPromises();
    const fresh = sqls().slice(before);
    expect(fresh).toHaveLength(8);
    expect(fresh[0]).toContain('"f12"');
    expect(fresh.some((s) => s.includes('"f0"'))).toBe(false);
    expect(state.value.pendingFields).toBe(0);

    run(input({ selection: null, fields, runKey: 2 }));
    expect(state.value.pendingFields).toBe(20);
    expect(state.value.remainingFields).toBe(40);
    await flushPromises();
  });
});

describe("useDrilldownAnalysis lazy loading", () => {
  beforeEach(() => {
    clearDrilldownCache();
    searchMock.mockReset();
    patternsMock.mockReset();
    patternsMock.mockResolvedValue({ data: { patterns: [] } } as never);
    localStorage.clear();
  });

  const many = Array.from({ length: 40 }, (_, i) => ({ name: `f${i}`, type: "Utf8" }));

  it("sends only the histogram and the first page on load", async () => {
    mockSearch();
    const { run } = useDrilldownAnalysis();
    run(input({ selection: null, fields: many }));
    await flushPromises();
    expect(sqls()).toHaveLength(13);
    expect(sqls().filter((s) => s.includes("histogram("))).toHaveLength(1);
    expect(sqls().filter(isSideCount)).toHaveLength(0);
    expect(sqls().filter(isFieldQuery)).toHaveLength(12);
  });

  it("lays out and queries only the checked fields while any are checked", async () => {
    mockSearch();
    const { state, run } = useDrilldownAnalysis();
    run(input({ selection: null, fields: many, pinned: ["f39"] }));
    await flushPromises();
    expect(state.value.rows.map((r) => r.field)).toEqual(["f39"]);
    expect(state.value.candidateFields).toEqual(["f39"]);
    expect(sqls().filter(isFieldQuery)).toHaveLength(1);
  });

  it("adds one query per field for each loadMore page, both sides in it", async () => {
    mockSearch();
    const { run, loadMore } = useDrilldownAnalysis();
    run(input({ fields: many }));
    await flushPromises();
    const before = sqls().length;
    loadMore?.(8);
    await flushPromises();
    const added = sqls().slice(before).filter(isFieldQuery);
    expect(added).toHaveLength(8);
    expect(added.every(isUnion)).toBe(true);
  });

  it("drops queued bins of a panel that left the viewport and never sends them", async () => {
    mockSearch();
    const fields = [{ name: "host", type: "Utf8" }, { name: "latency", type: "Float64" }, ...many];
    const { state, run, loadBins, loadMore, setVisibleFields } = useDrilldownAnalysis();
    // Pinned in this order so the mocked batch answers line up with host and latency.
    run(input({ fields, pinned: ["host", "latency"] }));
    await flushPromises();
    const held: (() => void)[] = [];
    searchMock.mockImplementation(((args: SearchArgs) => {
      return new Promise((resolve) =>
        held.push(() => resolve({ data: { hits: respond(args.query.query.sql) } })),
      );
    }) as never);
    const before = searchMock.mock.calls.length;
    // Eight prefetch requests: four take every slot, so the bins have to wait.
    loadMore?.(32);
    loadBins("latency");
    expect(searchMock.mock.calls.length - before).toBe(4);
    expect(state.value.rows.find((r) => r.field === "latency")!.binsLoading).toBe(true);
    setVisibleFields?.(["host"]);
    while (held.length > 0) {
      held.splice(0).forEach((release) => release());
      await flushPromises();
    }
    expect(
      sqls()
        .slice(before)
        .some((s) => s.includes("AS b,")),
    ).toBe(false);
    expect(state.value.rows.find((r) => r.field === "latency")!.binsLoading).toBe(false);

    mockSearch();
    setVisibleFields?.(["host", "latency"]);
    loadBins("latency");
    await flushPromises();
    expect(state.value.rows.find((r) => r.field === "latency")!.bins.length).toBeGreaterThan(0);
  });
});

describe("useDrilldownAnalysis histogram breakdown", () => {
  beforeEach(() => {
    clearDrilldownCache();
    searchMock.mockReset();
    patternsMock.mockReset();
    patternsMock.mockResolvedValue({ data: { patterns: [] } } as never);
  });

  it("breaks the strip down in the same single request", async () => {
    searchMock.mockImplementation(((args: SearchArgs) => {
      const sql = args.query.query.sql;
      if (sql.includes("AS k,")) {
        return Promise.resolve({
          data: {
            hits: [
              { t: "1970-01-01T00:00:00", k: "warn", c: 2 },
              { t: "1970-01-01T00:00:00", k: "info", c: 3 },
            ],
          },
        });
      }
      return Promise.resolve({ data: { hits: respond(sql) } });
    }) as never);
    const { state, run } = useDrilldownAnalysis();
    run(input({ selection: null, histogramBreakdown: { field: "level" } }));
    await flushPromises();
    expect(sqls().filter((s) => s.includes("histogram("))).toHaveLength(1);
    expect(state.value.histogramSeries).toEqual(["info", "warn"]);
    expect(state.value.histogram[0].series).toEqual({ warn: 2, info: 3 });
    expect(state.value.histogram[0].count).toBe(5);
  });

  it("refetches only the histogram when the page's breakdown arrives after the run started", async () => {
    searchMock.mockImplementation(((args: SearchArgs) => {
      const sql = args.query.query.sql;
      if (sql.includes("AS k,")) {
        return Promise.resolve({
          data: { hits: [{ t: "1970-01-01T00:00:00", k: "warn", c: 2 }] },
        });
      }
      return Promise.resolve({ data: { hits: respond(sql) } });
    }) as never);
    const { state, run, setHistogramBreakdown } = useDrilldownAnalysis();
    run(input({ selection: null }));
    await flushPromises();
    const before = sqls().length;

    setHistogramBreakdown({ field: "level" });
    await flushPromises();

    const after = sqls().slice(before);
    expect(after).toHaveLength(1);
    expect(after[0]).toContain("AS k,");
    expect(state.value.histogramSeries).toEqual(["warn"]);
    expect(state.value.histogramLoading).toBe(false);

    // A rerun of the same view is answered from cache, its strip already drawn for that breakdown.
    run(input({ selection: null, histogramBreakdown: { field: "level" } }));
    await flushPromises();
    expect(sqls()).toHaveLength(before + 1);
    expect(state.value.histogramSeries).toEqual(["warn"]);
  });

  it("leaves series unset without a breakdown", async () => {
    mockSearch();
    const { state, run } = useDrilldownAnalysis();
    run(input({ selection: null }));
    await flushPromises();
    expect(state.value.histogramSeries).toBeUndefined();
    expect(state.value.histogram[0].series).toBeUndefined();
  });
});

describe("useDrilldownAnalysis page histogram", () => {
  beforeEach(() => {
    clearDrilldownCache();
    searchMock.mockReset();
    patternsMock.mockReset();
    patternsMock.mockResolvedValue({ data: { patterns: [] } } as never);
  });

  const page = (patch: Partial<DrillDownPageHistogram> = {}): DrillDownPageHistogram => ({
    streamName: "app",
    range: { start: 0, end: 120_000_000 },
    filter: "",
    buckets: [{ ts: 30_000_000, count: 5, series: { info: 3, warn: 2 } }],
    interval: 30_000_000,
    breakdownField: "level",
    series: ["info", "warn"],
    ...patch,
  });
  const pageInput = (patch: Partial<DrillDownAnalysisInput> = {}) =>
    input({
      range: { start: 0, end: 120_000_000 },
      selection: null,
      histogramBreakdown: { field: "level" },
      ...patch,
    });
  const histogramSqls = () => sqls().filter((s) => s.includes("histogram("));

  it("draws the page's histogram and sends no histogram query when it matches the run", async () => {
    mockSearch();
    const { state, run } = useDrilldownAnalysis();
    run(pageInput({ pageHistogram: page() }));
    expect(state.value.histogramLoading).toBe(false);
    await flushPromises();

    expect(histogramSqls()).toEqual([]);
    expect(state.value.histogramInterval).toBe(30_000_000);
    expect(state.value.histogramSeries).toEqual(["info", "warn"]);
    expect(state.value.histogram.map((b) => b.count)).toEqual([0, 5, 0, 0, 0]);
    expect(state.value.histogram[1].series).toEqual({ info: 3, warn: 2 });
  });

  it.each([
    ["stream", { streamName: "other" }],
    ["range", { range: { start: 0, end: 60_000_000 } }],
    ["filter", { filter: "level = 'error'" }],
    ["breakdown", { breakdownField: null, series: undefined }],
  ])("queries its own histogram when the page's differs by %s", async (_, patch) => {
    mockSearch();
    const { run } = useDrilldownAnalysis();
    run(pageInput({ pageHistogram: page(patch) }));
    await flushPromises();
    expect(histogramSqls()).toHaveLength(1);
  });

  it("matches on the run's common filter, so the filter preset's whole-range strip is queried", async () => {
    mockSearch();
    const { run } = useDrilldownAnalysis();
    run(
      pageInput({
        baseFilter: "level = 'error'",
        preset: "filter",
        pageHistogram: page({ filter: "level = 'error'" }),
      }),
    );
    await flushPromises();
    expect(histogramSqls()).toHaveLength(1);
    expect(histogramSqls()[0]).not.toContain("WHERE");
  });

  it("adopts a page histogram that lands after the run started and drops its own pending query", async () => {
    let histogramSignal: AbortSignal | undefined;
    let answerHistogram: (value: unknown) => void = () => {};
    searchMock.mockImplementation(((args: SearchArgs) => {
      const sql = args.query.query.sql;
      if (sql.includes("histogram(")) {
        histogramSignal = args.signal;
        return new Promise((resolve) => (answerHistogram = resolve));
      }
      return Promise.resolve({ data: { hits: respond(sql) } });
    }) as never);
    const { state, run, setPageHistogram } = useDrilldownAnalysis();
    run(pageInput());
    await flushPromises();
    expect(histogramSqls()).toHaveLength(1);
    expect(state.value.histogramLoading).toBe(true);

    setPageHistogram(page());
    await flushPromises();
    expect(histogramSignal?.aborted).toBe(true);
    expect(state.value.histogramLoading).toBe(false);
    expect(state.value.histogramSeries).toEqual(["info", "warn"]);

    answerHistogram({ data: { hits: [{ t: "1970-01-01T00:00:00", k: "x", c: 99 }] } });
    await flushPromises();
    expect(state.value.histogramSeries).toEqual(["info", "warn"]);
    expect(histogramSqls()).toHaveLength(1);
    expect(state.value.error).toBeNull();
  });

  it("adopts the page histogram when the page's breakdown follows it, sending nothing more", async () => {
    mockSearch();
    const { state, run, setPageHistogram, setHistogramBreakdown } = useDrilldownAnalysis();
    run(pageInput({ histogramBreakdown: null }));
    await flushPromises();
    expect(histogramSqls()).toHaveLength(1);

    // The page's histogram and its breakdown land together, in either order.
    setPageHistogram(page());
    setHistogramBreakdown({ field: "level" });
    await flushPromises();

    expect(histogramSqls()).toHaveLength(1);
    expect(state.value.histogramSeries).toEqual(["info", "warn"]);
    expect(state.value.histogramLoading).toBe(false);
  });

  it("waits for a page histogram that is still loading instead of querying the same one", async () => {
    mockSearch();
    const { state, run, setPageHistogram } = useDrilldownAnalysis();
    run(pageInput({ histogramBreakdown: null, pageHistogramPending: true }));
    await flushPromises();
    expect(histogramSqls()).toEqual([]);
    expect(state.value.histogramLoading).toBe(true);

    // The page's histogram lands with its breakdown before the breakdown prop catches up.
    setPageHistogram(page(), false);
    await flushPromises();
    expect(histogramSqls()).toEqual([]);
    expect(state.value.histogramSeries).toEqual(["info", "warn"]);
    expect(state.value.histogramLoading).toBe(false);
  });

  it("queries its own histogram once when the page settles without a matching one", async () => {
    mockSearch();
    const { state, run, setPageHistogram } = useDrilldownAnalysis();
    run(pageInput({ pageHistogramPending: true }));
    await flushPromises();
    expect(histogramSqls()).toEqual([]);

    setPageHistogram(null, false);
    await flushPromises();
    expect(histogramSqls()).toHaveLength(1);
    expect(state.value.histogramLoading).toBe(false);

    setPageHistogram(null, false);
    await flushPromises();
    expect(histogramSqls()).toHaveLength(1);
  });

  it("ignores a page histogram for another run", async () => {
    mockSearch();
    const { state, run, setPageHistogram } = useDrilldownAnalysis();
    run(pageInput());
    await flushPromises();
    const drawn = state.value.histogram;

    setPageHistogram(page({ filter: "level = 'error'" }));
    await flushPromises();
    expect(state.value.histogram).toBe(drawn);
  });
});

describe("useDrilldownAnalysis byte fields", () => {
  beforeEach(() => {
    clearDrilldownCache();
    searchMock.mockReset();
    patternsMock.mockReset();
    patternsMock.mockResolvedValue({ data: { patterns: [] } } as never);
  });

  it("bins a float bytes field on whole numbers", async () => {
    searchMock.mockImplementation(((args: SearchArgs) => {
      const sql = args.query.query.sql;
      if (sql.includes("AS b,")) {
        return Promise.resolve({ data: { hits: [0, 1, 2, 3, 10, 23].map((b) => ({ b, c: 1 })) } });
      }
      return Promise.resolve({
        data: { hits: respond(sql.replace(/"bytes_sent"/g, '"latency"')) },
      });
    }) as never);
    const { state, run, loadBins } = useDrilldownAnalysis();
    run(
      input({
        fields: [
          { name: "host", type: "Utf8" },
          { name: "bytes_sent", type: "Float64" },
        ],
      }),
    );
    await flushPromises();
    loadBins("bytes_sent");
    await flushPromises();
    const row = state.value.rows.find((r) => r.field === "bytes_sent")!;
    expect(row.unit).toBe("bytes");
    expect(row.bins.length).toBeGreaterThan(0);
    expect(row.bins.every((b) => Number.isInteger(b.from) && Number.isInteger(b.to))).toBe(true);
    expect(row.bins.filter((b) => !b.openEnd).every((b) => b.last === b.to - 1)).toBe(true);
  });
});

describe("useDrilldownAnalysis cache and error hygiene", () => {
  beforeEach(() => {
    clearDrilldownCache();
    searchMock.mockReset();
    patternsMock.mockReset();
    patternsMock.mockResolvedValue({ data: { patterns: [] } } as never);
    localStorage.clear();
  });

  it("does not cache a run where a field failed", async () => {
    searchMock.mockImplementation(((args: SearchArgs) => {
      const sql = args.query.query.sql;
      if (sql.includes('CAST("host"')) {
        return Promise.reject({ response: { status: 500, data: { message: "boom" } } });
      }
      return Promise.resolve({ data: { hits: respond(sql) } });
    }) as never);
    const { state, run } = useDrilldownAnalysis();
    run(input());
    await flushPromises();
    expect(Object.keys(state.value.fieldErrors ?? {})).toEqual(["host"]);
    mockSearch();
    const before = searchMock.mock.calls.length;
    run(input());
    await flushPromises();
    expect(searchMock.mock.calls.length).toBeGreaterThan(before);
  });

  it("never restores a cached run that a later rescore changed", async () => {
    mockSearch();
    const kindOverrides = {};
    const { state, run, rescoreField } = useDrilldownAnalysis();
    run(input({ kindOverrides }));
    await flushPromises();
    useFieldChartOverrides(() => ({ org: "org1", streamType: "logs", stream: "app" })).set(
      "latency",
      "categorical",
    );
    rescoreField?.("latency");
    await flushPromises();
    expect(state.value.rows.find((r) => r.field === "latency")?.kind).toBe("categorical");
    run(input({ kindOverrides, selection: { start: 4_000, end: 6_000 } }));
    run(input({ kindOverrides }));
    // The rescore dropped the entry, so nothing stale is replayed; the run scores again.
    expect(state.value.pendingFields).toBeGreaterThan(0);
    await flushPromises();
    expect(state.value.rows.find((r) => r.field === "latency")?.kind).toBe("numeric");
  });

  it("flags a failure without a message for the UI to word", async () => {
    searchMock.mockImplementation((() => Promise.reject({})) as never);
    const { state, run } = useDrilldownAnalysis();
    run(input());
    await flushPromises();
    expect(state.value.error).toBe(UNKNOWN_ERROR);
    expect(state.value.errorDetail).toEqual({ message: "", unknown: true });
  });
});

describe("useDrilldownAnalysis traces sampling", () => {
  beforeEach(() => {
    clearDrilldownCache();
    searchMock.mockReset();
    patternsMock.mockReset();
    localStorage.clear();
  });

  const tracesInput = (patch: Partial<DrillDownAnalysisInput> = {}) =>
    input({
      streamType: "traces",
      fields: [
        { name: "host", type: "Utf8" },
        { name: "duration", type: "Int64" },
        { name: "span_id", type: "Utf8" },
        { name: "start_time", type: "Int64" },
      ],
      ...patch,
    });

  const calls = () => searchMock.mock.calls.map((c) => (c[0] as SearchArgs).query.query);

  it("sends one count and one span_id-hash sample per side, scanning each side's own window", async () => {
    mockTracesSearch();
    const { run } = useDrilldownAnalysis();
    run(tracesInput());
    await flushPromises();
    const sent = calls();
    expect(sent.map((q) => q.sql.slice(0, 40))).toHaveLength(5);
    expect(sent.filter((q) => q.sql.includes("histogram("))).toHaveLength(1);
    expect(sent.some((q) => /approx_topk|AS b,|approx_percentile/.test(q.sql))).toBe(false);
    const counts = sent.filter((q) => q.sql.includes("approx_distinct(trace_id)"));
    expect(counts.map((q) => q.sql)).toEqual([
      'SELECT count(*) AS n, approx_distinct(trace_id) AS traces FROM "app" WHERE ("_timestamp" >= 4000 AND "_timestamp" <= 5000)',
      'SELECT count(*) AS n, approx_distinct(trace_id) AS traces FROM "app" WHERE ("_timestamp" < 4000 OR "_timestamp" > 5000)',
    ]);
    const samples = sent.filter((q) => q.sql.includes("LIMIT 4000"));
    expect(samples).toHaveLength(2);
    // 2000 / 4000 of 2^32 for the selection, 2000 / 50000 for the baseline.
    expect(samples[0].sql).toContain("lower(right(span_id, 8)) < '80000000'");
    expect(samples[1].sql).toContain("lower(right(span_id, 8)) < '0a3d70a4'");
    expect(samples[0].sql.startsWith('SELECT "host", "duration", "span_id" FROM "app"')).toBe(true);
    expect([samples[0].start_time, samples[0].end_time]).toEqual([4_000, 5_001]);
    expect([samples[1].start_time, samples[1].end_time]).toEqual([1_000, 9_000]);
  });

  it("shows exact totals on the chips and sample shares in the panels", async () => {
    mockTracesSearch();
    const { state, run } = useDrilldownAnalysis();
    run(tracesInput());
    await flushPromises();
    expect(state.value.selectionTotal).toBe(4_000);
    expect(state.value.baselineTotal).toBe(50_000);
    const host = state.value.rows.find((r) => r.field === "host")!;
    expect(host.values.find((v) => v.raw === "a")).toMatchObject({
      selectionShare: 0.9,
      baselineShare: 0.05,
    });
    expect(state.value.sample).toEqual({ size: 30, estimated: true, cappedBaseline: null });
  });

  it("narrows a rest-of-range baseline to 3 h either side of the window and reports it", async () => {
    mockTracesSearch();
    const hour = 3600 * 1_000_000;
    const { state, run } = useDrilldownAnalysis();
    run(
      tracesInput({
        range: { start: 0, end: 24 * hour },
        selection: { start: 10 * hour, end: 11 * hour - 1 },
      }),
    );
    await flushPromises();
    const baseline = calls().filter(
      (q) => q.sql.includes("LIMIT 4000") && q.sql.includes('"_timestamp" < '),
    );
    expect([baseline[0].start_time, baseline[0].end_time]).toEqual([7 * hour, 14 * hour]);
    expect(state.value.sample?.cappedBaseline).toEqual({ start: 7 * hour, end: 14 * hour });
  });

  it("costs no request to scroll, page, chart, check or toggle once the sample is loaded", async () => {
    mockTracesSearch();
    const fields = [
      { name: "host", type: "Utf8" },
      { name: "duration", type: "Int64" },
      ...Array.from({ length: 40 }, (_, i) => ({ name: `f${i}`, type: "Utf8" })),
    ];
    const { state, run, loadBins, loadMore, scoreFields, rescoreField, setVisibleFields } =
      useDrilldownAnalysis();
    run(tracesInput({ fields, pinned: ["duration"] }));
    await flushPromises();
    const before = searchMock.mock.calls.length;
    setVisibleFields?.(["duration"]);
    loadBins("duration");
    loadMore?.(16);
    scoreFields?.(["f39"]);
    useFieldChartOverrides(() => ({ org: "org1", streamType: "traces", stream: "app" })).set(
      "duration",
      "categorical",
    );
    rescoreField?.("duration");
    await flushPromises();
    expect(searchMock.mock.calls.length).toBe(before);
    expect(state.value.rows.some((r) => r.field === "f39")).toBe(true);
    expect(state.value.rows.find((r) => r.field === "duration")!.kind).toBe("categorical");
  });

  it("bins a numeric field from both samples on shared edges", async () => {
    mockTracesSearch();
    const { state, run, loadBins } = useDrilldownAnalysis();
    run(tracesInput());
    await flushPromises();
    loadBins("duration");
    const bins = state.value.rows.find((r) => r.field === "duration")!.bins;
    expect(bins.length).toBeGreaterThan(1);
    expect(bins.reduce((sum, b) => sum + b.selectionShare, 0)).toBeCloseTo(1);
    expect(bins.reduce((sum, b) => sum + b.baselineShare, 0)).toBeCloseTo(1);
    expect(bins[0].selectionShare).toBe(0);
    expect(bins[bins.length - 1].baselineShare).toBe(0);
  });

  it("works out Seen together from the samples", async () => {
    searchMock.mockImplementation(((args: SearchArgs) => {
      const sql = args.query.query.sql;
      if (sql.includes("LIMIT 4000")) {
        const base = isTracesBaseline(sql);
        return Promise.resolve({
          data: {
            hits: Array.from({ length: 10 }, (_, i) => ({
              host: !base && i < 8 ? "a" : "b",
              zone: !base && i < 8 ? "z1" : "z2",
            })),
          },
        });
      }
      return Promise.resolve({ data: { hits: tracesRespond(sql) } });
    }) as never);
    const { state, run } = useDrilldownAnalysis();
    run(
      tracesInput({
        fields: [
          { name: "host", type: "Utf8" },
          { name: "zone", type: "Utf8" },
        ],
      }),
    );
    await flushPromises();
    expect(sqls()).toHaveLength(5);
    expect(state.value.together).toMatchObject({ selectionShare: 0.8, baselineShare: 0 });
  });

  it("skips both samples when a side holds no rows", async () => {
    searchMock.mockImplementation(((args: SearchArgs) => {
      const sql = args.query.query.sql;
      if (sql.includes("approx_distinct") && isTracesBaseline(sql)) {
        return Promise.resolve({ data: { hits: [{ n: 0, traces: 0 }] } });
      }
      return Promise.resolve({ data: { hits: tracesRespond(sql) } });
    }) as never);
    const { state, run } = useDrilldownAnalysis();
    run(tracesInput());
    await flushPromises();
    expect(sqls().some((s) => s.includes("LIMIT 4000"))).toBe(false);
    expect(state.value.baselineEmpty).toBe(true);
  });

  it("restores a cached run without sending its count or sample again", async () => {
    mockTracesSearch();
    const first = useDrilldownAnalysis();
    first.run(tracesInput());
    await flushPromises();
    const before = searchMock.mock.calls.length;
    const second = useDrilldownAnalysis();
    second.run(tracesInput());
    await flushPromises();
    second.loadBins("duration");
    expect(searchMock.mock.calls.length).toBe(before);
    expect(
      second.state.value.rows.find((r) => r.field === "duration")!.bins.length,
    ).toBeGreaterThan(0);
  });

  it("cancel aborts the in-flight count and sample", async () => {
    const signals: AbortSignal[] = [];
    searchMock.mockImplementation(((args: SearchArgs) => {
      if (args.signal) signals.push(args.signal);
      return new Promise(() => {});
    }) as never);
    const { run, cancel } = useDrilldownAnalysis();
    run(tracesInput());
    await flushPromises();
    expect(sqls().filter((s) => s.includes("approx_distinct"))).toHaveLength(2);
    cancel();
    expect(signals.every((sig) => sig.aborted)).toBe(true);
  });

  it("keeps logs on exact per-field queries, never a sample", async () => {
    mockSearch();
    const { run } = useDrilldownAnalysis();
    run(input());
    await flushPromises();
    expect(sqls()).toContain(
      `SELECT value, nv, series, c, ns, nb FROM (SELECT value, nv, series, c, ns, nb, DENSE_RANK() OVER (ORDER BY mx DESC, value, nv) AS rk FROM (SELECT value, nv, series, c, ns, nb, MAX(CAST(c AS DOUBLE) / NULLIF(CASE WHEN series = 'selection' THEN ns ELSE nb END, 0)) OVER (PARTITION BY value, nv) AS mx FROM (SELECT value, nv, series, c, SUM(CASE WHEN series = 'selection' THEN c ELSE 0 END) OVER () AS ns, SUM(CASE WHEN series = 'baseline' THEN c ELSE 0 END) OVER () AS nb FROM (SELECT COALESCE(CAST("host" AS VARCHAR), '(no value)') AS value, "host" IS NULL AS nv, 'selection' AS series, count("_timestamp") AS c FROM "app" WHERE ("_timestamp" >= 4000 AND "_timestamp" <= 5000) GROUP BY "host" UNION ALL SELECT COALESCE(CAST("host" AS VARCHAR), '(no value)') AS value, "host" IS NULL AS nv, 'baseline' AS series, count("_timestamp") AS c FROM "app" WHERE ("_timestamp" < 4000 OR "_timestamp" > 5000) GROUP BY "host") AS u0) AS u1) AS u2) AS u3 WHERE rk <= 5 ORDER BY c DESC`,
    );
    expect(sqls().some(isSideCount)).toBe(false);
    expect(sqls().some((s) => /approx_topk|LIMIT 4000|approx_distinct|random\(\)/.test(s))).toBe(
      false,
    );
  });

  it("asks only the other side once a field query finds a side empty", async () => {
    let releaseFirst: () => void = () => {};
    const first = new Promise<void>((resolve) => (releaseFirst = resolve));
    const emptySelection = (sql: string, sel: boolean) => (sel ? [] : respondSide(sql, false));
    let unions = 0;
    searchMock.mockImplementation(((args: SearchArgs) => {
      const sql = args.query.query.sql;
      if (!isUnion(sql)) return Promise.resolve({ data: { hits: respond(sql) } });
      unions++;
      const answer = { data: { hits: respondUnion(sql, emptySelection) } };
      return unions === 1 ? first.then(() => answer) : new Promise(() => {});
    }) as never);
    const fields = Array.from({ length: 12 }, (_, i) => ({ name: `f${i}`, type: "Utf8" }));
    const { state, run } = useDrilldownAnalysis();
    run(input({ fields }));
    await flushPromises();
    const sentBefore = sqls().filter(isFieldQuery).length;
    releaseFirst();
    await flushPromises();
    expect(state.value.selectionEmpty).toBe(true);
    const later = sqls().filter(isFieldQuery).slice(sentBefore);
    expect(later.length).toBeGreaterThan(0);
    expect(later.every((s) => !isUnion(s) && !isSelection(s))).toBe(true);
  });

  it("reruns only the panels on screen and queries the rest when they scroll back in", async () => {
    mockSearch();
    const fields = Array.from({ length: 40 }, (_, i) => ({ name: `f${i}`, type: "Utf8" }));
    const { state, run, loadMore, setVisibleFields } = useDrilldownAnalysis();
    run(input({ fields, runKey: 1 }));
    await flushPromises();
    loadMore?.(12);
    await flushPromises();
    setVisibleFields?.(["f0", "f1"]);
    const before = sqls().length;
    run(input({ fields, runKey: 2 }));
    await flushPromises();
    const rerun = sqls().slice(before);
    expect(rerun.filter(isFieldQuery).map((s) => s.match(/CAST\("(f\d+)"/)?.[1])).toEqual([
      "f0",
      "f1",
    ]);
    expect(rerun.filter((s) => s.includes("histogram("))).toHaveLength(1);
    expect(state.value.rows).toHaveLength(24);
    // 22 off-screen fields and the patterns panel, which extracts only once on screen.
    expect(state.value.lazyFields).toHaveLength(23);
    expect(state.value.lazyFields).toContain(PATTERNS_FIELD);
    expect(state.value.pendingFields).toBe(0);

    const woke = sqls().length;
    setVisibleFields?.(["f20"]);
    await flushPromises();
    expect(sqls().slice(woke).filter(isFieldQuery)).toHaveLength(1);
    expect(state.value.lazyFields).not.toContain("f20");
  });

  it("queries a logs field only once its panel is on screen", async () => {
    mockSearch();
    const fields = Array.from({ length: 6 }, (_, i) => ({ name: `f${i}`, type: "Utf8" }));
    const { state, run, setVisibleFields } = useEngine();
    run(input({ fields, pinned: fields.map((f) => f.name) }));
    await flushPromises();
    expect(sqls().filter(isFieldQuery)).toHaveLength(0);
    expect(state.value.lazyFields).toHaveLength(6);
    setVisibleFields?.(["f0", "f1", "f2", "f3"]);
    await flushPromises();
    const fieldOf = (s: string) => s.match(/CAST\("(f\d)"/)?.[1];
    expect(new Set(sqls().filter(isFieldQuery).map(fieldOf))).toEqual(
      new Set(["f0", "f1", "f2", "f3"]),
    );
    setVisibleFields?.(["f4", "f5"]);
    await flushPromises();
    expect(sqls().filter(isFieldQuery)).toHaveLength(6);
    expect(state.value.lazyFields).toEqual([]);
  });

  it("ends a laid-out panel whose field has no rows in range as a row, not a waiting placeholder", async () => {
    searchMock.mockImplementation(((args: SearchArgs) => {
      const sql = args.query.query.sql;
      const hits = isFieldQuery(sql) && sql.includes('"ghost"') ? [] : respond(sql);
      return Promise.resolve({ data: { hits } });
    }) as never);
    const fields = [
      { name: "host", type: "Utf8" },
      { name: "ghost", type: "Utf8" },
    ];
    const { state, run, setVisibleFields } = useDrilldownAnalysis();
    run(input({ fields }));
    await flushPromises();
    setVisibleFields?.(["host", "ghost"]);
    await flushPromises();
    expect(state.value.candidateFields).toContain("ghost");
    const ghost = state.value.rows.find((r) => r.field === "ghost");
    expect(ghost).toMatchObject({ selectionCoverage: 0, baselineCoverage: 0 });
    expect(state.value.lazyFields).not.toContain("ghost");
  });

  it("renders a logs panel as soon as its own field returns", async () => {
    const held: (() => void)[] = [];
    searchMock.mockImplementation(((args: SearchArgs) => {
      const sql = args.query.query.sql;
      const answer = () => Promise.resolve({ data: { hits: respond(sql) } });
      if (!sql.includes("AS m0")) return answer();
      return new Promise((resolve) => held.push(() => resolve(answer())));
    }) as never);
    const { state, run } = useDrilldownAnalysis();
    run(input());
    await flushPromises();
    expect(state.value.rows.map((r) => r.field)).toEqual(["host"]);
    expect(state.value.rows[0].values.find((v) => v.raw === "a")).toMatchObject({
      selectionShare: 0.9,
      baselineShare: 0.05,
    });
    expect(state.value.pendingFields).toBe(1);
    held.forEach((release) => release());
    await flushPromises();
    expect(state.value.rows.map((r) => r.field)).toEqual(["host", "latency"]);
  });
});

describe("useDrilldownAnalysis queries aligned with main", () => {
  beforeEach(() => {
    clearDrilldownCache();
    searchMock.mockReset();
    patternsMock.mockReset();
    patternsMock.mockResolvedValue({ data: { patterns: [] } } as never);
    localStorage.clear();
  });

  const pageHistogram = (): DrillDownPageHistogram => ({
    streamName: "app",
    range: { start: 1_000, end: 9_000 },
    filter: "",
    buckets: [
      { ts: 1_000, count: 30 },
      { ts: 5_000, count: 12 },
    ],
    interval: 4_000,
    breakdownField: null,
  });

  it("takes the total from the page's histogram, so neither a histogram nor a count is asked", async () => {
    mockSearch();
    const { state, run } = useDrilldownAnalysis();
    run(input({ selection: null, pageHistogram: pageHistogram() }));
    await flushPromises();
    expect(state.value.selectionTotal).toBe(42);
    expect(sqls().some((s) => s.includes("histogram("))).toBe(false);
    expect(sqls().some(isSideCount)).toBe(false);
    expect(sqls().filter(isFieldQuery)).toHaveLength(2);
  });

  it("waits for a pending page histogram instead of counting", async () => {
    mockSearch();
    const { state, run, setPageHistogram } = useDrilldownAnalysis();
    run(input({ selection: null, pageHistogramPending: true }));
    await flushPromises();
    expect(state.value.selectionTotal).toBeNull();
    setPageHistogram?.(pageHistogram());
    await flushPromises();
    expect(state.value.selectionTotal).toBe(42);
    expect(sqls().some((s) => s.includes("histogram(") || isSideCount(s))).toBe(false);
  });

  it("counts the rows only when the histogram that gives the total failed", async () => {
    searchMock.mockImplementation(((args: SearchArgs) => {
      const sql = args.query.query.sql;
      if (sql.includes("histogram(")) return Promise.reject({ message: "boom" });
      return Promise.resolve({ data: { hits: respond(sql) } });
    }) as never);
    const { state, run } = useDrilldownAnalysis();
    run(input({ selection: null }));
    await flushPromises();
    expect(sqls().filter(isSideCount)).toHaveLength(1);
    expect(state.value.selectionTotal).toBe(100);
  });

  it("counts the rows when the breakdown histogram fills its row limit, so shares never pass 100%", async () => {
    const limit = histogramRowLimit({ start: 1_000, end: 9_000 }, true);
    searchMock.mockImplementation(((args: SearchArgs) => {
      const sql = args.query.query.sql;
      if (sql.includes("AS k,")) {
        const hits = Array.from({ length: limit }, (_, i) => ({
          t: new Date(Date.UTC(2026, 10, 30) + i * 1000).toISOString().slice(0, 19),
          k: `v${i % 100}`,
          c: 0,
        }));
        return Promise.resolve({ data: { hits } });
      }
      return Promise.resolve({ data: { hits: respond(sql) } });
    }) as never);
    const { state, run } = useDrilldownAnalysis();
    run(input({ selection: null, histogramBreakdown: { field: "level" } }));
    await flushPromises();
    expect(sqls().find((s) => s.includes("AS k,"))).toMatch(new RegExp(` LIMIT ${limit}$`));
    expect(sqls().filter(isSideCount)).toHaveLength(1);
    expect(state.value.selectionTotal).toBe(100);
  });

  it("reads both sides' values, shares and totals from one UNION query per field", async () => {
    mockSearch();
    const { state, run } = useDrilldownAnalysis();
    run(input({ fields: [{ name: "host", type: "Utf8" }] }));
    await flushPromises();
    const fieldSqls = sqls().filter(isFieldQuery);
    expect(fieldSqls).toHaveLength(1);
    expect(fieldSqls[0]).toContain("'selection' AS series");
    expect(fieldSqls[0]).toContain("'baseline' AS series");
    expect(fieldSqls[0]).toContain("DENSE_RANK() OVER (ORDER BY mx DESC, value, nv)");
    expect(state.value.selectionTotal).toBe(10);
    expect(state.value.baselineTotal).toBe(100);
    const host = state.value.rows.find((r) => r.field === "host");
    expect(host?.values.find((v) => v.raw === "a")).toMatchObject({
      selectionShare: 0.9,
      baselineShare: 0.05,
    });
    expect(host?.values.find((v) => v.raw === "b")).toMatchObject({
      selectionShare: 0.1,
      baselineShare: 0.95,
    });
  });

  it("extracts patterns only once their panel is on screen", async () => {
    mockSearch();
    const { state, run, setVisibleFields } = useEngine();
    setVisibleFields?.(["host", "latency"]);
    run(input());
    await flushPromises();
    expect(state.value.rows.map((r) => r.field)).toEqual(["host", "latency"]);
    expect(state.value.candidateFields).toEqual(["host", "latency", PATTERNS_FIELD]);
    expect(state.value.lazyFields).toEqual([PATTERNS_FIELD]);
    expect(patternsMock).not.toHaveBeenCalled();
    setVisibleFields?.(["host", "latency", PATTERNS_FIELD]);
    await flushPromises();
    expect(patternsMock).toHaveBeenCalledTimes(2);
    // Nothing came of it, so its panel leaves the grid.
    expect(state.value.candidateFields).toEqual(["host", "latency"]);
    expect(state.value.lazyFields).toEqual([]);
  });

  it("lays out no patterns panel without a comparison or while fields are checked", async () => {
    mockSearch();
    const a = useDrilldownAnalysis();
    a.run(input({ selection: null }));
    await flushPromises();
    expect(a.state.value.candidateFields).not.toContain(PATTERNS_FIELD);
    const b = useDrilldownAnalysis();
    b.run(input({ pinned: ["host"] }));
    await flushPromises();
    expect(b.state.value.candidateFields).not.toContain(PATTERNS_FIELD);
    expect(patternsMock).not.toHaveBeenCalled();
  });
});

describe("useDrilldownAnalysis cache lifetime and superseded histograms", () => {
  beforeEach(() => {
    clearDrilldownCache();
    searchMock.mockReset();
    patternsMock.mockReset();
    patternsMock.mockResolvedValue({ data: { patterns: [] } } as never);
    localStorage.clear();
  });

  type Listener = (mutation: { type: string }, state: { selectedOrganization?: unknown }) => void;

  const watchSession = (): Listener[] => {
    const listeners: Listener[] = [];
    Object.assign(mockStore, {
      subscribe: (fn: Listener) => {
        listeners.push(fn);
        return () => {};
      },
    });
    return listeners;
  };

  it("cancels the histogram in flight when a newer breakdown supersedes it", async () => {
    const signals: AbortSignal[] = [];
    searchMock.mockImplementation(((args: SearchArgs) => {
      const sql = args.query.query.sql;
      if (sql.includes("histogram(") && args.signal) {
        signals.push(args.signal);
        return new Promise(() => {});
      }
      return Promise.resolve({ data: { hits: respond(sql) } });
    }) as never);
    const { run, setHistogramBreakdown } = useDrilldownAnalysis();
    run(input({ selection: null }));
    await flushPromises();
    expect(signals).toHaveLength(1);
    setHistogramBreakdown({ field: "level" });
    await flushPromises();
    expect(signals).toHaveLength(2);
    expect(signals[0].aborted).toBe(true);
    expect(signals[1].aborted).toBe(false);
  });

  it("queries again once a cached run has expired", async () => {
    mockSearch();
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    useDrilldownAnalysis().run(input());
    await flushPromises();
    const before = sqls().length;
    clock.mockReturnValue(now + 6 * 60 * 1000);
    useDrilldownAnalysis().run(input());
    await flushPromises();
    clock.mockRestore();
    expect(sqls().length).toBeGreaterThan(before);
  });

  it("drops cached runs on an org switch and on logout, not on a re-select of the same org", async () => {
    const listeners = watchSession();
    mockSearch();
    useDrilldownAnalysis().run(input());
    await flushPromises();
    expect(listeners).toHaveLength(1);
    const rerunSends = async () => {
      const before = sqls().length;
      useDrilldownAnalysis().run(input());
      await flushPromises();
      return sqls().length > before;
    };
    const emit = (type: string, org: string) =>
      listeners[0]({ type }, { selectedOrganization: { identifier: org } });

    emit("setSelectedOrganization", "org2");
    expect(await rerunSends()).toBe(true);
    emit("setSelectedOrganization", "org2");
    expect(await rerunSends()).toBe(false);
    emit("logout", "org2");
    expect(await rerunSends()).toBe(true);
    expect(listeners).toHaveLength(1);
    Reflect.deleteProperty(mockStore, "subscribe");
  });

  it("caches a run with off-screen panels and queries them once they scroll into view", async () => {
    mockSearch();
    const first = useEngine();
    first.setVisibleFields?.(["host"]);
    first.run(input());
    await flushPromises();
    expect(sqls().filter(isFieldQuery)).toHaveLength(1);

    const before = sqls().length;
    const second = useEngine();
    second.setVisibleFields?.(["host"]);
    second.run(input());
    await flushPromises();
    expect(sqls()).toHaveLength(before);
    expect(second.state.value.rows.map((r) => r.field)).toEqual(["host"]);
    expect(second.state.value.lazyFields).toContain("latency");

    second.setVisibleFields?.(["host", "latency"]);
    await flushPromises();
    const woken = sqls().slice(before);
    expect(woken.filter(isFieldQuery)).toHaveLength(1);
    expect(woken[0]).toContain('"latency"');
    expect(second.state.value.rows.map((r) => r.field)).toContain("latency");

    // The woken panel's row is kept in the entry, so a third view sends nothing.
    const third = useEngine();
    third.setVisibleFields?.(["host", "latency"]);
    third.run(input());
    await flushPromises();
    expect(sqls().length).toBe(before + woken.length);
    expect(third.state.value.rows.map((r) => r.field).sort()).toEqual(["host", "latency"]);
  });
});
