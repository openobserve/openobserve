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

import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  addSearchClause,
  equalsClause,
  loadTraceList,
  MAX_INLINE_TRACE_IDS,
  resolvedSearchFilterSql,
  resolveSearchTraceIds,
  searchFilterSql,
  searchTraceIdsSql,
  topTraceRows,
  traceCandidatesSql,
  traceListSql,
  traceRowTimeFormat,
  type TraceListSelection,
  whileCurrent,
} from "./llmInsightsDrill";
import { clearInsightsCaches } from "./llmInsightsCache";
import { autoHistogramBucketMicros } from "./config/llmInsightsPanels";
import { traceUsageSum } from "./llmAttribution";
import { IncompleteSearchError } from "@/utils/searchComplete";

const HOUR = 3_600_000_000;

describe("insights search filter", () => {
  it("narrows by trace, so a model filter keeps the trace's tool spans", () => {
    expect(searchFilterSql("default", " gen_ai_response_model = 'gpt-4o' ")).toBe(
      `trace_id IN (SELECT trace_id FROM "default" WHERE (gen_ai_response_model = 'gpt-4o'))`,
    );
    expect(searchFilterSql("s", "  ")).toBe("");
  });

  it("adds a clicked value as a quoted clause, once", () => {
    const clause = equalsClause("user", "o'k");
    expect(clause).toBe("user_id = 'o''k'");
    expect(addSearchClause("", clause)).toBe(clause);
    expect(addSearchClause("a = 1", clause)).toBe("a = 1 and user_id = 'o''k'");
    expect(addSearchClause("a = 1 and user_id = 'o''k'", clause)).toBe(
      "a = 1 and user_id = 'o''k'",
    );
  });

  it("wraps a search with an OR so the clause narrows all of it", () => {
    expect(addSearchClause("a = 1 OR b = 2", "c = 3")).toBe("(a = 1 OR b = 2) and c = 3");
  });
});

describe("insights search filter single-pass trace_id resolution", () => {
  beforeEach(() => {
    clearInsightsCaches();
  });

  it("builds a distinct trace_id lookup with limit + 1 to detect truncation", () => {
    expect(searchTraceIdsSql("default", " gen_ai_response_model = 'gpt-4o' ")).toBe(
      `SELECT DISTINCT trace_id FROM "default" WHERE trace_id IS NOT NULL ` +
        `AND (gen_ai_response_model = 'gpt-4o') LIMIT ${MAX_INLINE_TRACE_IDS + 1}`,
    );
    expect(searchTraceIdsSql("default", "x = 1", 10)).toBe(
      `SELECT DISTINCT trace_id FROM "default" WHERE trace_id IS NOT NULL AND (x = 1) LIMIT 11`,
    );
    expect(searchTraceIdsSql("default", "   ")).toBe("");
  });

  it("formats resolved trace IDs safely and escapes adversarial SQL-injection payloads", () => {
    expect(resolvedSearchFilterSql("default", "x = 1", { traceIds: [] })).toBe("1=0");
    expect(resolvedSearchFilterSql("default", "x = 1", { traceIds: ["t1", "t2"] })).toBe(
      "trace_id IN ('t1','t2')",
    );
    const adversarial = resolvedSearchFilterSql("default", "x = 1", {
      traceIds: ["' OR 1=1 --", "a\\' OR 1=1 --"],
    });
    expect(adversarial).toBe("trace_id IN (''' OR 1=1 --',('a\\' || ''' OR 1=1 --'))");
    expect(adversarial).not.toContain("IN (' OR 1=1");
  });

  it("falls back to the subquery when trace IDs are null or exceed MAX_INLINE_TRACE_IDS", () => {
    const expected = `trace_id IN (SELECT trace_id FROM "default" WHERE (x = 1))`;
    expect(resolvedSearchFilterSql("default", "x = 1", null)).toBe(expected);
    expect(resolvedSearchFilterSql("default", "x = 1", { traceIds: null })).toBe(expected);
    const overCap = Array.from({ length: MAX_INLINE_TRACE_IDS + 1 }, (_, i) => `t${i}`);
    expect(resolvedSearchFilterSql("default", "x = 1", { traceIds: overCap })).toBe(expected);
  });

  it("deduplicates concurrent resolutions for the same scope+window and caches the result", async () => {
    const deferred = Promise.withResolvers<Array<{ trace_id: string }>>();
    const run = vi.fn(() => deferred.promise);
    const base = {
      org: "org-1",
      stream: "default",
      startTime: 1_700_000_000_000_000,
      endTime: 1_700_001_000_000_000,
      search: "user_id = 'u1'",
      run,
    };

    const p1 = resolveSearchTraceIds(base);
    const p2 = resolveSearchTraceIds(base);
    expect(run).toHaveBeenCalledTimes(1);

    deferred.resolve([{ trace_id: "t1" }, { trace_id: "t2" }, { trace_id: "t1" }]);
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toEqual({ traceIds: ["t1", "t2"] });
    expect(r2).toEqual({ traceIds: ["t1", "t2"] });

    // Subsequent call for the same scope+window hits the cache without running again.
    const r3 = await resolveSearchTraceIds(base);
    expect(r3).toEqual({ traceIds: ["t1", "t2"] });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("falls back to null when server returns more than MAX_INLINE_TRACE_IDS rows or errors", async () => {
    const truncatedRows = Array.from({ length: MAX_INLINE_TRACE_IDS + 1 }, (_, i) => ({
      trace_id: `t${i}`,
    }));
    const runTruncated = vi.fn(async () => truncatedRows);
    const truncated = await resolveSearchTraceIds({
      org: "org-1",
      stream: "default",
      startTime: 100,
      endTime: 200,
      search: "x = 1",
      run: runTruncated,
    });
    expect(truncated).toEqual({ traceIds: null });

    const runError = vi.fn(async () => {
      throw new Error("boom");
    });
    const errored = await resolveSearchTraceIds({
      org: "org-1",
      stream: "default",
      startTime: 100,
      endTime: 200,
      search: "y = 2",
      run: runError,
    });
    expect(errored).toEqual({ traceIds: null });
    // Errors are not cached so a subsequent retry can succeed.
    const retry = await resolveSearchTraceIds({
      org: "org-1",
      stream: "default",
      startTime: 100,
      endTime: 200,
      search: "y = 2",
      run: vi.fn(async () => [{ trace_id: "recovered" }]),
    });
    expect(retry).toEqual({ traceIds: ["recovered"] });
  });

  it("respects per-caller AbortSignal and generation cache fencing on clearInsightsCaches", async () => {
    let innerSignal: AbortSignal | undefined;
    const deferred = Promise.withResolvers<Array<{ trace_id: string }>>();
    const run = vi.fn((_sql: string, signal: AbortSignal) => {
      innerSignal = signal;
      return deferred.promise;
    });
    const c1 = new AbortController();
    const c2 = new AbortController();
    const base = {
      org: "org-1",
      stream: "default",
      startTime: 100,
      endTime: 200,
      search: "z = 1",
      run,
    };

    const p1 = resolveSearchTraceIds({ ...base, signal: c1.signal });
    const p2 = resolveSearchTraceIds({ ...base, signal: c2.signal });
    // Aborting one waiter must not cancel the shared query while another waiter is active.
    c1.abort();
    await expect(p1).rejects.toMatchObject({ name: "AbortError" });
    expect(innerSignal?.aborted).toBe(false);

    // Clearing insights caches bumps generation and aborts in-flight lookups immediately.
    clearInsightsCaches();
    expect(innerSignal?.aborted).toBe(true);
    await expect(p2).rejects.toMatchObject({ name: "AbortError" });
    deferred.resolve([{ trace_id: "stale" }]);

    // The stale resolution must not have been written into the cleared cache.
    const freshRun = vi.fn(async () => [{ trace_id: "fresh" }]);
    const fresh = await resolveSearchTraceIds({ ...base, run: freshRun });
    expect(fresh).toEqual({ traceIds: ["fresh"] });
    expect(freshRun).toHaveBeenCalledTimes(1);
  });

  it("prevents a slow superseded lookup from overwriting a newer forced refresh in cache", async () => {
    const slow = Promise.withResolvers<Array<{ trace_id: string }>>();
    const fast = Promise.withResolvers<Array<{ trace_id: string }>>();
    const base = {
      org: "org-1",
      stream: "default",
      startTime: 100,
      endTime: 200,
      search: "k = 1",
    };

    const pSlow = resolveSearchTraceIds({ ...base, run: () => slow.promise });
    const pFast = resolveSearchTraceIds({ ...base, force: true, run: () => fast.promise });

    fast.resolve([{ trace_id: "fresh" }]);
    expect(await pFast).toEqual({ traceIds: ["fresh"] });

    slow.resolve([{ trace_id: "stale" }]);
    await pSlow;

    const verifyRun = vi.fn(async () => [{ trace_id: "unexpected" }]);
    expect(await resolveSearchTraceIds({ ...base, run: verifyRun })).toEqual({
      traceIds: ["fresh"],
    });
    expect(verifyRun).not.toHaveBeenCalled();
  });

  it("aborts displaced forced-refresh entries as well as the latest entry on clearInsightsCaches", async () => {
    const signals: AbortSignal[] = [];
    const slow1 = Promise.withResolvers<Array<{ trace_id: string }>>();
    const slow2 = Promise.withResolvers<Array<{ trace_id: string }>>();
    const base = {
      org: "org-1",
      stream: "default",
      startTime: 100,
      endTime: 200,
      search: "disp = 1",
    };

    const p1 = resolveSearchTraceIds({
      ...base,
      run: (_sql, signal) => {
        signals.push(signal);
        return slow1.promise;
      },
    });
    const p2 = resolveSearchTraceIds({
      ...base,
      force: true,
      run: (_sql, signal) => {
        signals.push(signal);
        return slow2.promise;
      },
    });
    expect(signals).toHaveLength(2);

    clearInsightsCaches();
    expect(signals[0].aborted).toBe(true);
    expect(signals[1].aborted).toBe(true);
    await expect(p1).rejects.toMatchObject({ name: "AbortError" });
    await expect(p2).rejects.toMatchObject({ name: "AbortError" });
  });

  it("keys cache on exact startTime and endTime rather than minute buckets", async () => {
    const run = vi.fn(async () => [{ trace_id: "t1" }]);
    const base = { org: "org-1", stream: "default", search: "m = 1", run };
    await resolveSearchTraceIds({ ...base, startTime: 60_000_000, endTime: 120_000_000 });
    await resolveSearchTraceIds({ ...base, startTime: 60_001_000, endTime: 120_001_000 });
    expect(run).toHaveBeenCalledTimes(2);
  });
});

describe("traceListSql", () => {
  it("selects the traces that have the clicked series", () => {
    const sql = traceListSql(
      "s",
      { startTime: 0, endTime: 1, seriesSql: "gen_ai_response_model", seriesValue: "m" },
      "gen_ai_agent_name = 'a'",
    );
    expect(sql).toContain("WHERE gen_ai_agent_name = 'a' GROUP BY trace_id HAVING");
    expect(sql).toContain(
      "HAVING max(CASE WHEN gen_ai_response_model = 'm' THEN 1 ELSE 0 END) = 1",
    );
    expect(sql).toMatch(/ORDER BY ts DESC, trace_id LIMIT 50$/);
  });

  // The tool's own span must be the one that errored, not any span of a trace calling it.
  it("needs one span that is both the series and errored", () => {
    const sql = traceListSql(
      "s",
      {
        startTime: 0,
        endTime: 1,
        seriesSql: "gen_ai_tool_name",
        seriesValue: "grep",
        errored: true,
      },
      "",
    );
    expect(sql).toContain(
      "HAVING max(CASE WHEN gen_ai_tool_name = 'grep' AND span_status = 'ERROR' THEN 1 ELSE 0 END) = 1",
    );
    expect(sql).not.toContain("AND max(");
  });

  it("selects the errored traces when there is no series", () => {
    const sql = traceListSql("s", { startTime: 0, endTime: 1, errored: true }, "");
    expect(sql).toContain("HAVING max(CASE WHEN span_status = 'ERROR' THEN 1 ELSE 0 END) = 1");
  });

  it("selects the traces without an errored span (the OK part of a bar)", () => {
    const sql = traceListSql("s", { startTime: 0, endTime: 1, errored: false }, "");
    expect(sql).toContain("HAVING max(CASE WHEN span_status = 'ERROR' THEN 1 ELSE 0 END) = 0");
  });

  it("keeps only the traces that start in the clicked bucket, judged over the whole window", () => {
    const sql = traceListSql(
      "s",
      { startTime: 0, endTime: 100, errored: true, startedFrom: 10, startedTo: 20 },
      "",
    );
    expect(sql).toContain(
      "HAVING max(CASE WHEN span_status = 'ERROR' THEN 1 ELSE 0 END) = 1 AND MIN(_timestamp) >= 10 AND MIN(_timestamp) < 20",
    );
  });

  it("has no HAVING for a whole-window list", () => {
    expect(traceListSql("s", { startTime: 0, endTime: 1 }, "")).not.toContain("HAVING");
  });

  // A panel that reads LLM spans only: the list has to judge each trace by those spans, or a
  // mixed stream's other traces and a plain child span's error would list what the bar did not count.
  describe("for a panel that counts LLM spans only", () => {
    const llm = "gen_ai_operation_name IS NOT NULL";
    const having = (sel: Partial<TraceListSelection>) =>
      traceListSql("s", { startTime: 0, endTime: 100, llmSpans: true, ...sel }, "").match(
        /HAVING (.*) ORDER BY/,
      )?.[1];

    it("lists the traces that hold an LLM span (a tokens bar)", () => {
      expect(having({})).toBe(`max(CASE WHEN ${llm} THEN 1 ELSE 0 END) = 1`);
    });

    it("fails a trace only by an errored LLM span (the errored part of a traces bar)", () => {
      expect(having({ errored: true })).toBe(
        `max(CASE WHEN ${llm} AND span_status = 'ERROR' THEN 1 ELSE 0 END) = 1`,
      );
    });

    it("keeps an LLM trace whose only error is on a plain span in the OK part", () => {
      expect(having({ errored: false })).toBe(
        `max(CASE WHEN ${llm} THEN 1 ELSE 0 END) = 1 AND ` +
          `max(CASE WHEN ${llm} AND span_status = 'ERROR' THEN 1 ELSE 0 END) = 0`,
      );
    });

    it("dates a trace by its first LLM span, as the chart bins it", () => {
      const first = `MIN(_timestamp) FILTER (WHERE ${llm})`;
      expect(having({ errored: true, startedFrom: 10, startedTo: 20 })).toBe(
        `max(CASE WHEN ${llm} AND span_status = 'ERROR' THEN 1 ELSE 0 END) = 1 AND ` +
          `${first} >= 10 AND ${first} < 20`,
      );
    });

    // An LLM trace whose only error is on a plain span is listed as OK, so its row says OK too.
    it("shows a row as failed only for an errored LLM span", () => {
      const errorSpans = (sel: TraceListSelection) =>
        traceListSql("s", sel, "").match(/, (sum\(.*\)) AS error_spans/)?.[1];
      expect(errorSpans({ startTime: 0, endTime: 1, llmSpans: true })).toBe(
        `sum(CASE WHEN ${llm} AND span_status = 'ERROR' THEN 1 ELSE 0 END)`,
      );
      expect(errorSpans({ startTime: 0, endTime: 1 })).toBe(
        "sum(CASE WHEN span_status = 'ERROR' THEN 1 ELSE 0 END)",
      );
    });

    it("needs the Top errors message on an errored LLM span, as the row counted", () => {
      expect(having({ seriesSql: "msg", seriesValue: "timeout", errored: true })).toBe(
        `max(CASE WHEN msg = 'timeout' AND ${llm} AND span_status = 'ERROR' THEN 1 ELSE 0 END) = 1`,
      );
    });
  });

  // The drawer costs a trace as the tiles do, agent-only traces included.
  it("costs each trace by the per-trace usage rule", () => {
    const sql = traceListSql("s", { startTime: 0, endTime: 1 }, "gen_ai_agent_name = 'a'");
    expect(sql).not.toContain("SUM(gen_ai_usage_cost)");
    expect(sql).toContain(`${traceUsageSum("gen_ai_usage_cost")} AS cost`);
    expect(sql).toContain(`FROM "s" WHERE gen_ai_agent_name = 'a' GROUP BY trace_id`);
    expect(traceListSql("s", { startTime: 0, endTime: 1 }, "")).toContain(
      `FROM "s" GROUP BY trace_id`,
    );
  });

  it("lists only agent-span-only traces for the cost trend's unattributed series", () => {
    const sql = traceListSql("s", { startTime: 0, endTime: 1, agentOnly: true }, "");
    expect(sql).toMatch(/HAVING CASE WHEN COALESCE\(SUM\(.*\), 0\) = 0 THEN .* > 0/);
    expect(sql).toContain("gen_ai_operation_name = 'invoke_agent' THEN gen_ai_usage_cost");
  });
});

// Every trace the list's HAVING keeps must be a candidate, or the two-step list silently drops it.
describe("traceCandidatesSql", () => {
  const llm = "gen_ai_operation_name IS NOT NULL";
  const parts = (sel: Partial<TraceListSelection>) => {
    const sql = traceCandidatesSql("s", { startTime: 0, endTime: 100, ...sel }, "a = 1");
    return (
      sql &&
      sql.match(/WHERE \(a = 1\) AND \((.*)\) GROUP BY trace_id(?: HAVING (.*))? ORDER/)?.slice(1)
    );
  };
  it.each([
    ["a tokens bar", { llmSpans: true }, [llm, `max(CASE WHEN ${llm} THEN 1 ELSE 0 END) = 1`]],
    [
      "the OK part of a traces bar, binned by its first LLM span",
      { llmSpans: true, errored: false, startedFrom: 10, startedTo: 20 },
      [
        llm,
        `max(CASE WHEN ${llm} THEN 1 ELSE 0 END) = 1 AND max(CASE WHEN ${llm} AND span_status = 'ERROR' THEN 1 ELSE 0 END) = 0 AND ` +
          `MIN(_timestamp) FILTER (WHERE ${llm}) >= 10 AND MIN(_timestamp) FILTER (WHERE ${llm}) < 20`,
      ],
    ],
    [
      "a model series, binned over all its spans",
      { seriesSql: "m", seriesValue: "x", startedFrom: 10, startedTo: 20 },
      ["m = 'x'", "max(CASE WHEN m = 'x' THEN 1 ELSE 0 END) = 1"],
    ],
    ["the cost trend's unattributed series", { agentOnly: true }, undefined],
    ["the whole-window tile", {}, undefined],
    ["the errored tile", { errored: true }, undefined],
  ])("bounds %s", (_name, sel, expected) => {
    expect(parts(sel as Partial<TraceListSelection>) ?? undefined).toEqual(expected);
  });
});

describe("topTraceRows", () => {
  type T = { trace_id: string; ts: number; lts: number; kept?: boolean };
  const high = (n: number, from: number): T[] =>
    Array.from({ length: n }, (_, i) => ({
      trace_id: `h${String(i).padStart(2, "0")}`,
      ts: from - i,
      lts: from - i,
    }));
  const rankOf = (a: T, b: T) => b.ts - a.ts || (a.trace_id < b.trace_id ? -1 : 1);
  // The current SQL over a set of traces: the HAVING, then the first 50 by ts, then trace id.
  const listOf = (traces: T[]) =>
    traces
      .filter((t) => t.kept !== false)
      .sort(rankOf)
      .slice(0, 50);
  it.each([
    ["the first batch holds the whole list", [...high(70, 1000)], true, [60]],
    [
      "a later candidate's lts still ranks above the 50th row",
      [
        ...high(60, 1000).map((t) => ({ ...t, ts: t.ts - 500 })),
        ...high(20, 940).map((t) => ({ ...t, trace_id: `l${t.trace_id}` })),
      ],
      true,
      [60, 20],
    ],
    [
      "a tie at the 50th row's ts is broken by trace id",
      [
        ...high(49, 1000),
        { trace_id: "m", ts: 500, lts: 951 },
        ...high(10, 950).map((t) => ({ ...t, trace_id: `x${t.trace_id}`, ts: 100 })),
        { trace_id: "a", ts: 500, lts: 500 },
        { trace_id: "z", ts: 500, lts: 500 },
        { trace_id: "b", ts: 300, lts: 400 },
      ],
      true,
      [60, 1],
    ],
    [
      "traces the full HAVING drops are made up from the next batch",
      high(70, 1000).map((t, i) => ({ ...t, kept: i % 5 !== 0 })),
      true,
      [60, 10],
    ],
  ])("%s", async (_name, traces, complete, reads) => {
    const sizes: number[] = [];
    const rows = await topTraceRows(traces, complete, async (ids) => {
      sizes.push(ids.length);
      return listOf(traces.filter((t) => ids.includes(t.trace_id)));
    });
    expect(rows?.map((r) => r.trace_id)).toEqual(listOf(traces).map((t) => t.trace_id));
    expect(sizes).toEqual(reads);
  });

  // A step that is not whole fails the drawer; only selections without candidates keep today's lenient query.
  const partial = new IncompleteSearchError("partial");
  const llm = { startTime: 0, endTime: 1, llmSpans: true };
  it.each([
    ["a tile runs today's single query", { startTime: 0, endTime: 1 }, 1, -1, ["single"], 1],
    ["an incomplete candidate search fails", llm, 1, 0, ["A"], 0],
    ["an incomplete candidate read fails", llm, 1, 1, ["A", "C"], 0],
    [
      "a truncated list that cannot settle runs the single query strict",
      llm,
      1000,
      -1,
      ["A", "C", "single strict"],
      60,
    ],
    ["an incomplete fallback fails", llm, 1000, 2, ["A", "C", "single strict"], 0],
  ])("loadTraceList: %s", async (_name, sel, n, failAt, runs, listed) => {
    const seen: string[] = [];
    const ids = Array.from({ length: n }, (_, i) => `t${String(i).padStart(4, "0")}`);
    const run = async (sql: string, strict: boolean) => {
      const isA = sql.includes("AS lts");
      seen.push(
        isA ? "A" : sql.includes("trace_id IN") ? "C" : strict ? "single strict" : "single",
      );
      if (seen.length - 1 === failAt) throw partial;
      return isA
        ? ids.map((trace_id) => ({ trace_id, lts: 5 }))
        : ids.slice(0, 60).map((trace_id) => ({ trace_id, ts: 5 }));
    };
    const out = loadTraceList("s", sel, "", run);
    if (failAt < 0) await expect(out).resolves.toHaveLength(listed);
    else await expect(out).rejects.toBe(partial);
    expect(seen).toEqual(runs);
  });

  it("loadTraceList: a superseded load starts no search after the one in flight", async () => {
    let current = true;
    const seen: string[] = [];
    const run = whileCurrent(
      () => current,
      async (sql) => {
        seen.push(sql.includes("AS lts") ? "A" : "C");
        current = false;
        return [{ trace_id: "t", lts: 5, ts: 5 }];
      },
    );
    await expect(loadTraceList("s", llm, "", run)).rejects.toThrow("Superseded");
    expect(seen).toEqual(["A"]);
  });

  it("gives up when a truncated candidate list cannot settle the list", async () => {
    const read = async () => high(30, 1000);
    expect(await topTraceRows(high(30, 1000), false, read)).toBeNull();
  });
});

describe("traceRowTimeFormat", () => {
  // 2026-11-05 22:00 UTC, in µs.
  const t0 = Date.UTC(2026, 10, 5, 22) * 1000;
  it("dates the rows when the window spans more than one calendar day", () => {
    expect(traceRowTimeFormat({ startTime: t0, endTime: t0 + HOUR }, "UTC")).toBe("HH:mm:ss");
    expect(traceRowTimeFormat({ startTime: t0, endTime: t0 + 3 * HOUR }, "UTC")).toBe(
      "MMM d, HH:mm",
    );
    expect(traceRowTimeFormat({ startTime: t0, endTime: t0 + 7 * 24 * HOUR }, "UTC")).toBe(
      "MMM d, HH:mm",
    );
  });
});

describe("autoHistogramBucketMicros", () => {
  it("mirrors the backend's auto histogram widths", () => {
    expect(autoHistogramBucketMicros(0, 24 * HOUR)).toBe(HOUR);
    expect(autoHistogramBucketMicros(0, 3 * HOUR)).toBe(60_000_000);
    expect(autoHistogramBucketMicros(0, 15 * 60_000_000)).toBe(10_000_000);
    expect(autoHistogramBucketMicros(0, 30 * 24 * HOUR)).toBe(12 * HOUR);
  });
});
