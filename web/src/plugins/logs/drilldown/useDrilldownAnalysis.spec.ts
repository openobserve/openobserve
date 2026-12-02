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

vi.mock("@/services/search", () => ({ default: { search: vi.fn() } }));
vi.mock("@/services/patterns", () => ({ default: { extractPatterns: vi.fn() } }));

const mockStore = { state: { zoConfig: { sql_base64_enabled: false } } };
vi.mock("vuex", () => ({ useStore: () => mockStore }));

import searchService from "@/services/search";
import patternsService from "@/services/patterns";
import { UNKNOWN_ERROR, clearDrilldownCache, useDrilldownAnalysis } from "./useDrilldownAnalysis";
import { PATTERNS_FIELD } from "./drilldownScoring";
import type { DrillDownAnalysisInput } from "./types";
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

const respond = (sql: string): Record<string, unknown>[] => {
  if (sql.includes("histogram(")) return [{ t: "2026-11-30T10:00:00", c: 5 }];
  if (sql.includes("AS b,")) return [{ b: 0, c: isSelection(sql) ? 10 : 100 }];
  if (sql.includes("approx_topk")) {
    return isSelection(sql)
      ? [
          {
            n: 10,
            c0: 10,
            t0: [
              { value: "a", count: 9 },
              { value: "b", count: 1 },
            ],
            c1: 10,
            m1: 900,
            q1: 990,
            r1: 999,
            lo1: 5,
            hi1: 1000,
          },
        ]
      : [
          {
            n: 100,
            c0: 100,
            t0: [
              { value: "b", count: 95 },
              { value: "a", count: 5 },
            ],
            c1: 100,
            m1: 100,
            q1: 110,
            r1: 120,
            lo1: 1,
            hi1: 200,
          },
        ];
  }
  return [];
};

const mockSearch = () =>
  searchMock.mockImplementation(((args: SearchArgs) =>
    Promise.resolve({ data: { hits: respond(args.query.query.sql) } })) as never);

const sqls = () => searchMock.mock.calls.map((c) => (c[0] as SearchArgs).query.query.sql);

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
    expect(sqls().filter((s) => s.includes("approx_topk"))).toHaveLength(1);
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
    expect(sqls().filter((s) => s.includes("approx_topk"))).toHaveLength(4);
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
    expect(binSqls).toHaveLength(2);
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
    const scoring = sqls().filter((s) => s.includes("approx_topk"));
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
    expect(sqls().some((s) => s.includes("approx_topk"))).toBe(false);
    expect(state.value.runId).toBe(1);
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
    const added = sqls().slice(calls);
    expect(added).toHaveLength(2);
    expect(
      added.every((s) => s.includes('approx_topk("body", 20) AS t0') && !s.includes('"host"')),
    ).toBe(true);
    expect(state.value.rows.map((r) => r.field)).toEqual([...before, "body"]);
    expect(state.value.runId).toBe(runId);

    const again = useDrilldownAnalysis();
    again.run(input({ fields: threeFields }));
    expect(searchMock.mock.calls.length).toBe(calls + 2);
    expect(again.state.value.rows.some((r) => r.field === "body")).toBe(true);
  });

  it("scoreFields waits for the main batches", async () => {
    mockSearch();
    const { state, run, scoreFields } = useDrilldownAnalysis();
    run(input({ fields: threeFields }));
    scoreFields(["body"]);
    await flushPromises();
    expect(state.value.rows.map((r) => r.field)).toContain("body");
    expect(sqls().filter((s) => s.includes('"body"'))).toHaveLength(2);
  });

  it("a pin change reuses the cached run and scores only the new pin", async () => {
    mockSearch();
    const a = useDrilldownAnalysis();
    a.run(input({ fields: threeFields, runKey: 1 }));
    await flushPromises();
    const calls = searchMock.mock.calls.length;
    a.run(input({ fields: threeFields, runKey: 1, pinned: ["body", "latency"] }));
    await flushPromises();
    expect(sqls().slice(calls)).toHaveLength(2);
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
    expect(fresh).toHaveLength(2);
    expect(fresh.every((s) => s.includes('approx_topk("latency"') && !s.includes('"host"'))).toBe(
      true,
    );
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
    searchMock.mockImplementation(((args: SearchArgs) => {
      const sql = args.query.query.sql;
      if (!isSelection(sql) && sql.includes("approx_topk")) {
        return Promise.resolve({
          data: { hits: [{ n: 0, c0: 0, t0: [], c1: 0, m1: null, q1: null, r1: null }] },
        });
      }
      return Promise.resolve({ data: { hits: respond(sql) } });
    }) as never);
    const { state, run, loadBins } = useDrilldownAnalysis();
    run(input());
    await flushPromises();
    expect(state.value.baselineEmpty).toBe(true);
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
        sql.includes("approx_topk") ? { ...h, lo1: 0, hi1: 0, r1: 0 } : h,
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
      if (sql.includes("approx_topk")) return Promise.reject(serverError(sql));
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
    searchMock.mockImplementation(((args: SearchArgs) => {
      const sql = args.query.query.sql.replace(/"duration"/g, '"latency"');
      return Promise.resolve({ data: { hits: respond(sql) } });
    }) as never);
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
  const asLatency = () =>
    searchMock.mockImplementation(((args: SearchArgs) => {
      const sql = args.query.query.sql;
      if (sql.includes("AS p FROM")) return Promise.resolve({ data: { hits: [{ p: 900 }] } });
      return Promise.resolve({ data: { hits: respond(sql.replace(/"duration"/g, '"latency"')) } });
    }) as never);

  it("marks duration rows in µs under the slow preset and a box selection", async () => {
    for (const patch of [
      { selection: null, preset: "slow" as const },
      { customSelection: { sql: '"duration" >= 100', label: "≥ 100 µs" } },
    ]) {
      clearDrilldownCache();
      asLatency();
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
    expect(state.value.remainingFields).toBe(44);
    expect(state.value.preRank?.slice(0, 3)).toEqual(["f0", "f1", "f2"]);
    expect(state.value.preRank).toHaveLength(60);
    const before = sqls().length;
    loadMore?.(8);
    expect(state.value.pendingFields).toBe(8);
    expect(state.value.remainingFields).toBe(36);
    await flushPromises();
    const fresh = sqls().slice(before);
    expect(fresh).toHaveLength(1);
    expect(fresh[0]).toContain('"f16"');
    expect(fresh[0]).not.toContain('"f0"');
    expect(state.value.pendingFields).toBe(0);

    run(input({ selection: null, fields, runKey: 2 }));
    expect(state.value.pendingFields).toBe(24);
    expect(state.value.remainingFields).toBe(36);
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
    expect(sqls()).toHaveLength(3);
    expect(sqls().filter((s) => s.includes("histogram("))).toHaveLength(1);
    expect(sqls().filter((s) => s.includes("approx_topk"))).toHaveLength(2);
  });

  it("always scores checked fields on the first page", async () => {
    mockSearch();
    const { state, run } = useDrilldownAnalysis();
    run(input({ selection: null, fields: many, pinned: ["f39"] }));
    await flushPromises();
    expect(state.value.rows.some((r) => r.field === "f39")).toBe(true);
    expect(sqls().filter((s) => s.includes("approx_topk"))).toHaveLength(2);
  });

  it("adds one batch per side for each loadMore page", async () => {
    mockSearch();
    const { run, loadMore } = useDrilldownAnalysis();
    run(input({ fields: many }));
    await flushPromises();
    const before = sqls().length;
    loadMore?.(8);
    await flushPromises();
    expect(
      sqls()
        .slice(before)
        .filter((s) => s.includes("approx_topk")),
    ).toHaveLength(2);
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
      if (sql.includes('approx_topk("host"') && !isSelection(sql)) {
        return Promise.reject({ response: { status: 500, data: { message: "boom" } } });
      }
      return Promise.resolve({ data: { hits: respond(sql) } });
    }) as never);
    const { state, run } = useDrilldownAnalysis();
    run(input());
    await flushPromises();
    expect(Object.keys(state.value.fieldErrors ?? {})).toEqual(["host", "latency"]);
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
