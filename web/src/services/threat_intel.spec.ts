// Copyright 2026 OpenObserve Inc.

import { beforeEach, describe, expect, it, vi } from "vitest";

import analytics from "@/services/product_analytics";
import jsTransformService from "@/services/jstransform";
import { runSql } from "@/composables/security/useSecurityStreamPlans";
import securityIntel, { classifyValues } from "@/services/securityIntel";
import streamService from "@/services/stream";
import threatIntel, {
  INTEL_READ_LIMIT,
  INTEL_READ_TIMEOUT_MS,
  RemoveRefused,
} from "@/services/threat_intel";

vi.mock("@/services/product_analytics", () => ({ default: { track: vi.fn() } }));
vi.mock("@/services/jstransform", () => ({
  default: {
    create_enrichment_table: vi.fn(),
    create_enrichment_table_from_url: vi.fn(),
    get_all_enrichment_table_statuses: vi.fn(),
  },
}));
vi.mock("@/services/stream", () => ({ default: { nameList: vi.fn() } }));
vi.mock("@/composables/security/useSecurityStreamPlans", () => ({ runSql: vi.fn() }));
// The server classifies intel values; every non-blank one here is an IP.
vi.mock("@/services/securityIntel", () => ({
  default: { addIndicators: vi.fn(), removeIndicators: vi.fn() },
  classifyValues: vi.fn(async (_org: string, values: string[]) =>
    values.map((indicator) => (indicator ? { indicator, type: "ip" } : null)),
  ),
}));

const js = jsTransformService as unknown as Record<string, ReturnType<typeof vi.fn>>;
const lists = securityIntel as unknown as Record<string, ReturnType<typeof vi.fn>>;
const written = (removed: number, added = 0) => ({
  data: { added, removed, duplicates: 0, held: 1, max_indicators: 5000 },
});

const INDICATOR = {
  indicator: "1.2.3.4",
  type: "ip" as const,
  severity: "high" as const,
  confidence: 80,
  source: "feed",
  description: "",
  addedAt: "2026-01-01T00:00:00.000Z",
  expiresAt: "",
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe("threatIntel analytics", () => {
  it("tracks a replace once it succeeds", async () => {
    js.create_enrichment_table.mockResolvedValue({ data: {} });
    await threatIntel.replaceList("org1", "ioc_list", [INDICATOR, INDICATOR]);
    expect(js.create_enrichment_table.mock.calls[0][3]).toBe(false);
    expect(analytics.track).toHaveBeenCalledWith("security_intel_indicators_uploaded", {
      count: 2,
      append: false,
    });
  });

  it("does not track a failed replace", async () => {
    js.create_enrichment_table.mockRejectedValue(new Error("boom"));
    await expect(threatIntel.replaceList("org1", "ioc_list", [INDICATOR])).rejects.toThrow();
    expect(analytics.track).not.toHaveBeenCalled();
  });

  it("tracks a feed import once it succeeds", async () => {
    js.create_enrichment_table_from_url.mockResolvedValue({ data: {} });
    await threatIntel.importUrl("org1", "ioc_feed", "https://example.com/f.csv", true);
    expect(analytics.track).toHaveBeenCalledWith("security_intel_feed_imported", {
      append: true,
    });
  });

  it("tracks a removal with the number of rows the server removed", async () => {
    lists.removeIndicators.mockResolvedValue(written(2));
    await threatIntel.removeIndicator("org1", {
      type: "ip",
      indicator: "1.2.3.4",
      table: "ioc_list",
    });
    expect(analytics.track).toHaveBeenCalledWith("security_intel_indicator_removed", {
      count: 2,
    });
  });
});

describe("threatIntel.readTable", () => {
  /** A search that only ends when its signal aborts, as a stalled stream does. */
  const hangUntilAborted = (...args: Parameters<typeof runSql>) =>
    new Promise<never>((_resolve, reject) => {
      args[5]?.signal?.addEventListener("abort", () =>
        reject(new DOMException("The search was aborted", "AbortError")),
      );
    });

  it("reads every row and the true count over the whole history", async () => {
    vi.mocked(runSql)
      .mockResolvedValueOnce({ hits: [{ indicator: "1.2.3.4", type: "ip" }] } as never)
      .mockResolvedValueOnce({ hits: [{ zo_n: 1 }] } as never);
    const read = await threatIntel.readTable("org1", "ioc_list");
    expect(read.rowCount).toBe(1);
    expect(read.complete).toBe(true);
    expect(read.indicators.map((i) => i.indicator)).toEqual(["1.2.3.4"]);
    for (const call of vi.mocked(runSql).mock.calls) {
      expect(call[2]).toBe(1_000_000);
      expect(call[5]).toMatchObject({ pageType: "enrichment_tables", useCache: false });
      expect(call[5]?.signal).toBeInstanceOf(AbortSignal);
    }
  });

  it("gives up on a read that outlives its timeout", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(runSql).mockImplementation(hangUntilAborted);
      const read = threatIntel.readTable("org1", "ioc_list", { timeoutMs: 5_000 });
      const settled = expect(read).rejects.toMatchObject({ name: "AbortError" });
      await vi.advanceTimersByTimeAsync(5_000);
      await settled;
      expect(vi.mocked(runSql).mock.calls.every((c) => c[5]?.signal?.aborted)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops when the caller aborts", async () => {
    vi.mocked(runSql).mockImplementation(hangUntilAborted);
    const ctrl = new AbortController();
    const read = threatIntel.readTable("org1", "ioc_list", { signal: ctrl.signal });
    ctrl.abort();
    await expect(read).rejects.toMatchObject({ name: "AbortError" });
  });

  it("cancels the row read when the count fails", async () => {
    vi.mocked(runSql)
      .mockImplementationOnce(hangUntilAborted)
      .mockRejectedValueOnce(new Error("count failed"));
    await expect(threatIntel.readTable("org1", "ioc_list")).rejects.toThrow("count failed");
    expect(vi.mocked(runSql).mock.calls[0][5]?.signal?.aborted).toBe(true);
  });

  it("gives up on a read whose classification outlives its timeout", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(runSql)
        .mockResolvedValueOnce({ hits: [{ indicator: "1.2.3.4" }] } as never)
        .mockResolvedValueOnce({ hits: [{ zo_n: 1 }] } as never);
      vi.mocked(classifyValues).mockImplementationOnce(() => new Promise(() => {}));
      const read = threatIntel.readTable("org1", "ioc_list", { timeoutMs: 5_000 });
      const settled = expect(read).rejects.toMatchObject({ name: "AbortError" });
      await vi.advanceTimersByTimeAsync(5_000);
      await settled;
      expect(vi.mocked(classifyValues).mock.calls[0][2]?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops during classification when the caller aborts", async () => {
    vi.mocked(runSql)
      .mockResolvedValueOnce({ hits: [{ indicator: "1.2.3.4" }] } as never)
      .mockResolvedValueOnce({ hits: [{ zo_n: 1 }] } as never);
    vi.mocked(classifyValues).mockImplementationOnce(() => new Promise(() => {}));
    const ctrl = new AbortController();
    const read = threatIntel.readTable("org1", "ioc_list", { signal: ctrl.signal });
    await vi.waitFor(() => expect(classifyValues).toHaveBeenCalled());
    ctrl.abort();
    await expect(read).rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("threatIntel.readTable completeness", () => {
  const row = { indicator: "1.2.3.4", type: "ip" };
  const other = { indicator: "5.6.7.8", type: "ip" };
  const answer = (rows: object, count: object) =>
    vi
      .mocked(runSql)
      .mockResolvedValueOnce(rows as never)
      .mockResolvedValueOnce(count as never);

  it("reports the true count when the table holds more rows than were read", async () => {
    answer({ hits: [row, other] }, { hits: [{ zo_n: 10_001 }] });
    const read = await threatIntel.readTable("org1", "ioc_list");
    expect(read.rowCount).toBe(10_001);
    expect(read.complete).toBe(false);
    expect(read.truncated).toBe(false);
  });

  it("reads an empty list whose count has no row as complete", async () => {
    answer({ hits: [] }, { hits: [] });
    const read = await threatIntel.readTable("org1", "ioc_list");
    expect(read.rowCount).toBe(0);
    expect(read.complete).toBe(true);
  });

  it.each([
    ["the row read", { hits: [], partial: true }, { hits: [] }],
    ["the count", { hits: [] }, { hits: [], partial: true }],
    ["a query function", { hits: [], functionError: "vrl failed" }, { hits: [] }],
  ])("keeps an empty list with no count row incomplete when %s fell short", async (_c, r, c) => {
    answer(r, c);
    const read = await threatIntel.readTable("org1", "ioc_list");
    expect(read.complete).toBe(false);
  });

  it("calls a list truncated only when the read stopped at the row limit", async () => {
    const full = Array.from({ length: INTEL_READ_LIMIT }, (_, n) => ({
      indicator: `10.0.${Math.floor(n / 256)}.${n % 256}`,
      type: "ip",
    }));
    answer({ hits: full }, { hits: [{ zo_n: INTEL_READ_LIMIT + 1 }] });
    const read = await threatIntel.readTable("org1", "ioc_list");
    expect(read.truncated).toBe(true);
    expect(read.rowCount).toBe(INTEL_READ_LIMIT + 1);
  });

  it.each([
    ["the count exceeds the rows read", { hits: [row, other] }, { hits: [{ zo_n: 3 }] }],
    ["the count is a boolean", { hits: [row] }, { hits: [{ zo_n: true }] }],
    ["the count is a string", { hits: [row, other] }, { hits: [{ zo_n: "2" }] }],
    ["the count never arrived", { hits: [row, other] }, { hits: [] }],
    ["the row read was partial", { hits: [row, other], partial: true }, { hits: [{ zo_n: 2 }] }],
    ["the count was partial", { hits: [row, other] }, { hits: [{ zo_n: 2 }], partial: true }],
  ])("marks the list incomplete when %s", async (_case, rows, count) => {
    answer(rows, count);
    expect((await threatIntel.readTable("org1", "ioc_list")).complete).toBe(false);
  });
});

describe("threatIntel list writes", () => {
  const target = { type: "ip" as const, indicator: "1.2.3.4", table: "ioc_list" };

  it("removes through the server and never reads or re-uploads the list", async () => {
    lists.removeIndicators.mockResolvedValue(written(1));
    await expect(threatIntel.removeIndicator("org1", target)).resolves.toEqual({ removed: 1 });
    expect(lists.removeIndicators).toHaveBeenCalledWith("org1", "ioc_list", [target]);
    expect(runSql).not.toHaveBeenCalled();
    expect(classifyValues).not.toHaveBeenCalled();
    expect(js.create_enrichment_table).not.toHaveBeenCalled();
  });

  it("reports an indicator the server did not find as not found", async () => {
    lists.removeIndicators.mockRejectedValue({ response: { status: 404, data: {} } });
    const err = await threatIntel.removeIndicator("org1", target).catch((e) => e);
    expect(err).toBeInstanceOf(RemoveRefused);
    expect(err.reason).toBe("notFound");
  });

  it("passes any other server refusal through", async () => {
    const refusal = { response: { status: 409, data: { message: "fed from a URL" } } };
    lists.removeIndicators.mockRejectedValue(refusal);
    await expect(threatIntel.removeIndicator("org1", target)).rejects.toBe(refusal);
    expect(analytics.track).not.toHaveBeenCalled();
  });

  it("adds through the server, which appends and reports what it added", async () => {
    lists.addIndicators.mockResolvedValue(written(0, 1));
    await expect(threatIntel.addIndicators("org1", "ioc_list", [INDICATOR])).resolves.toMatchObject(
      { added: 1 },
    );
    expect(lists.addIndicators).toHaveBeenCalledWith("org1", "ioc_list", [INDICATOR]);
    expect(js.create_enrichment_table).not.toHaveBeenCalled();
    expect(analytics.track).toHaveBeenCalledWith("security_intel_indicators_uploaded", {
      count: 1,
      append: true,
    });
  });
});

describe("threatIntel.listTables", () => {
  it("lists the tables without feed status when the status request stalls", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(streamService.nameList).mockResolvedValue({
        data: { list: [{ name: "ioc_manual", stats: { doc_num: 3 } }] },
      } as never);
      js.get_all_enrichment_table_statuses.mockReturnValue(new Promise(() => {}));
      const listed = threatIntel.listTables("org1");
      await vi.advanceTimersByTimeAsync(INTEL_READ_TIMEOUT_MS);
      await expect(listed).resolves.toEqual([
        { name: "ioc_manual", docs: 3, createdAt: null, feed: null, feedUnknown: true },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("marks feed status unknown when the status request fails", async () => {
    vi.mocked(streamService.nameList).mockResolvedValue({
      data: { list: [{ name: "ioc_feed" }] },
    } as never);
    js.get_all_enrichment_table_statuses.mockRejectedValue(new Error("boom"));
    const [table] = await threatIntel.listTables("org1");
    expect(table).toMatchObject({ feed: null, feedUnknown: true });
  });

  it("knows a list is hand-kept once feed status says so", async () => {
    vi.mocked(streamService.nameList).mockResolvedValue({
      data: { list: [{ name: "ioc_manual" }, { name: "ioc_feed" }] },
    } as never);
    js.get_all_enrichment_table_statuses.mockResolvedValue({
      data: { ioc_feed: [{ url: "https://f.example/x.csv", status: "completed", updated_at: 1 }] },
    });
    const [manual, feed] = await threatIntel.listTables("org1");
    expect(manual).toMatchObject({ feed: null, feedUnknown: false });
    expect(feed).toMatchObject({ feed: { url: "https://f.example/x.csv" }, feedUnknown: false });
  });

  it("gives up when the stream list stalls", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(streamService.nameList).mockReturnValue(new Promise(() => {}) as never);
      js.get_all_enrichment_table_statuses.mockResolvedValue({ data: {} });
      const listed = threatIntel.listTables("org1");
      const settled = expect(listed).rejects.toMatchObject({ name: "TimeoutError" });
      await vi.advanceTimersByTimeAsync(INTEL_READ_TIMEOUT_MS);
      await settled;
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops waiting for the stream list when the caller aborts", async () => {
    vi.mocked(streamService.nameList).mockReturnValue(new Promise(() => {}) as never);
    js.get_all_enrichment_table_statuses.mockResolvedValue({ data: {} });
    const ctrl = new AbortController();
    const listed = threatIntel.listTables("org1", ctrl.signal);
    ctrl.abort();
    await expect(listed).rejects.toMatchObject({ name: "AbortError" });
  });

  it("rejects when the caller aborts while only feed status is pending", async () => {
    vi.mocked(streamService.nameList).mockResolvedValue({
      data: { list: [{ name: "ioc_manual" }] },
    } as never);
    js.get_all_enrichment_table_statuses.mockReturnValue(new Promise(() => {}));
    const ctrl = new AbortController();
    const listed = threatIntel.listTables("org1", ctrl.signal);
    await vi.waitFor(() => expect(js.get_all_enrichment_table_statuses).toHaveBeenCalled());
    ctrl.abort();
    await expect(listed).rejects.toMatchObject({ name: "AbortError" });
  });

  it("aborts both discovery requests once the deadline passes", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(streamService.nameList).mockReturnValue(new Promise(() => {}) as never);
      js.get_all_enrichment_table_statuses.mockReturnValue(new Promise(() => {}));
      const listed = threatIntel.listTables("org1");
      const settled = expect(listed).rejects.toMatchObject({ name: "TimeoutError" });
      await vi.advanceTimersByTimeAsync(INTEL_READ_TIMEOUT_MS);
      await settled;
      const listSignal = (vi.mocked(streamService.nameList).mock.calls[0][8] as any)?.signal;
      const statusSignal = js.get_all_enrichment_table_statuses.mock.calls[0][1];
      expect(listSignal?.aborted).toBe(true);
      expect(statusSignal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends no request when the caller has already aborted", async () => {
    const ctrl = new AbortController();
    ctrl.abort();
    await expect(threatIntel.listTables("org1", ctrl.signal)).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(streamService.nameList).not.toHaveBeenCalled();
    expect(js.get_all_enrichment_table_statuses).not.toHaveBeenCalled();
  });

  it.each([
    [true, "no body", { data: null }],
    [true, "a list instead of a map", { data: [] }],
    [false, "an empty map", { data: {} }],
  ])("marks feed status unknown=%s for an answer with %s", async (unknown, _case, answer) => {
    vi.mocked(streamService.nameList).mockResolvedValue({
      data: { list: [{ name: "ioc_feed" }] },
    } as never);
    js.get_all_enrichment_table_statuses.mockResolvedValue(answer);
    const [table] = await threatIntel.listTables("org1");
    expect(table.feedUnknown).toBe(unknown);
  });
});

describe("threatIntel.tableExists", () => {
  it("asks the server for the exact list name", async () => {
    vi.mocked(streamService.nameList).mockResolvedValue({
      data: { list: [{ name: "ioc_manual_old" }, { name: "ioc_manual" }] },
    } as never);
    await expect(threatIntel.tableExists("org1", "ioc_manual")).resolves.toBe(true);
    expect(vi.mocked(streamService.nameList).mock.calls[0].slice(0, 6)).toEqual([
      "org1",
      "enrichment_tables",
      false,
      -1,
      -1,
      "ioc_manual",
    ]);
    vi.mocked(streamService.nameList).mockResolvedValue({
      data: { list: [{ name: "ioc_manual_old" }] },
    } as never);
    await expect(threatIntel.tableExists("org1", "ioc_manual")).resolves.toBe(false);
  });
});
