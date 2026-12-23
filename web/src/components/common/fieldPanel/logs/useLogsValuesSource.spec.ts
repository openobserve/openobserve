// Copyright 2026 OpenObserve Inc.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextTick, ref } from "vue";
import type { SearchObject } from "@/composables/useLogs/searchState";
import type { FieldValuesRequest } from "@/composables/useFieldValuesStream";
import type { PanelField } from "../fieldPanel.types";
import type { ValuesPlan, ValuesQuery } from "./logsValuesPlan";
import { useLogsValuesSource } from "./useLogsValuesSource";

const inFlight = vi.hoisted(
  () =>
    [] as {
      payload: { queryReq: Record<string, unknown> };
      handlers: Record<string, (...args: unknown[]) => void>;
    }[],
);

vi.mock("@/stores", async () => ({
  default: (await import("@/test/unit/helpers/store")).default,
}));

vi.mock("@/composables/useStreamingSearch", () => ({
  default: () => ({
    fetchQueryDataWithHttpStream: (
      payload: { queryReq: Record<string, unknown> },
      handlers: Record<string, (...args: unknown[]) => void>,
    ) => {
      inFlight.push({ payload, handlers });
    },
    cancelStreamQueryBasedOnRequestId: vi.fn(),
  }),
}));

const field: PanelField = {
  name: "method",
  dataType: "Utf8",
  ftsKey: false,
  isSchemaField: true,
  showValues: true,
  streams: ["s1"],
} as PanelField;

const query = (context: string): ValuesQuery => ({
  context,
  perStreamQueries: {},
  held: false,
  textWhere: null,
  perStreamDropsWhere: false,
  regions: undefined,
  clusters: undefined,
});

describe("useLogsValuesSource run tracking", () => {
  let editor: string;
  let captureFails: boolean;
  let askedStreams: string[];
  let searchObj: SearchObject;
  let source: ReturnType<typeof useLogsValuesSource>;

  const plan = (name: string, _streams: string[], _range: unknown, q: ValuesQuery): ValuesPlan => ({
    comparable: [q.context],
    payloads: askedStreams.map(
      (stream) =>
        ({
          fields: [name],
          size: 10,
          stream_name: stream,
          sql: q.context,
          regions: [],
          clusters: [],
        }) as unknown as FieldValuesRequest,
    ),
  });

  const sentSql = () => inFlight.map(({ payload }) => payload.queryReq.sql);
  // Awaited where a status is read next: a load that just ended shows it on the next tick.
  const settle = (key = "GET") => {
    inFlight.splice(0).forEach(({ payload, handlers }) => {
      handlers.data(payload, {
        type: "search_response_hits",
        content: { results: { hits: [{ values: [{ zo_sql_key: key, zo_sql_num: 1 }] }] } },
      });
      handlers.complete(payload, (payload as { traceId?: string }).traceId);
    });
    return nextTick();
  };
  const fail = () =>
    inFlight
      .splice(0)
      .forEach(({ payload, handlers }) => handlers.error(payload, new Error("boom")));
  const run = () => source.markStaleFields(source.noteRun());
  const reopen = () => {
    source.closeField("method");
    source.openField(field);
  };
  const status = () => source.valuesStatus(field);

  const makeSource = (streamsKey: () => string) =>
    useLogsValuesSource({
      searchObj,
      t: ((key: string) => key) as never,
      pageSize: () => 10,
      showFtsFieldValues: () => false,
      buildValuesPlan: plan,
      captureValuesQuery: () => {
        if (captureFails) throw new Error("unreadable");
        return query(editor);
      },
      streamsKey,
    });

  beforeEach(async () => {
    inFlight.length = 0;
    editor = "a";
    captureFails = false;
    askedStreams = ["s1"];
    searchObj = {
      data: {
        datetime: { type: "absolute", startTime: 1, endTime: 2 },
        stream: { selectedStream: ["s1"], streamType: "logs" },
      },
      meta: {},
    } as unknown as SearchObject;
    source = makeSource(() => "logs:s1");
    run();
    source.openField(field);
    await settle();
  });

  const part = (key: string, count = 1) =>
    inFlight.forEach(({ payload, handlers }) =>
      handlers.data(payload, {
        type: "search_response_hits",
        content: { results: { hits: [{ values: [{ zo_sql_key: key, zo_sql_num: count }] }] } },
      }),
    );
  const values = () => source.fieldValues.value.method.values;
  const tick = () => source.markStaleFields(source.noteRun({ tick: true }));
  // A recount for "b" is out over counts read for "a".
  const recounting = async () => {
    editor = "b";
    run();
    source.refreshValues("method");
    await nextTick();
  };

  describe("a request that answers in parts", () => {
    it("keeps a refresh going until the whole request ends, painting each part", async () => {
      await recounting();
      part("POST");
      await nextTick();
      expect(values()).toEqual([{ key: "POST", count: 1 }]);
      expect(status()).toBe("refreshing");
      await settle("POST");
      expect(status()).toBeNull();
    });

    it("puts the old counts back when a refresh fails after its first part", async () => {
      await recounting();
      part("POST");
      await nextTick();
      fail();
      await nextTick();
      expect(status()).toBe("failed");
      expect(values()).toEqual([{ key: "GET", count: 1 }]);
    });

    it("says a first load is still counting once it shows a part", async () => {
      reopen();
      await nextTick();
      expect(status()).toBeNull();
      part("GET");
      await nextTick();
      expect(status()).toBe("refreshing");
      await settle();
      expect(status()).toBeNull();
    });
  });

  describe("a first load that failed", () => {
    beforeEach(async () => {
      reopen();
      fail();
      await nextTick();
    });

    it("offers the refresh again and clears once that lands", async () => {
      expect(status()).toBe("failed");
      source.refreshValues("method");
      expect(status()).toBe("refreshing");
      await settle();
      expect(status()).toBeNull();
      expect(source.fieldValues.value.method.errMsg).toBe("");
    });

    it("stays failed after a run of the same query, as it never had counts", async () => {
      run();
      expect(status()).toBe("failed");
    });

    it("stops the retry when a run starts, and stays failed for the new run", async () => {
      source.refreshValues("method");
      await nextTick();
      part("OLD");
      await nextTick();
      editor = "b";
      run();
      await nextTick();
      expect(status()).toBe("failed");
      expect(source.fieldValues.value.method).toMatchObject({ values: [], isLoading: false });
      expect(source.fieldValues.value.method.errMsg).not.toBe("");
      await settle("LATE");
      expect(values()).toEqual([]);
      source.refreshValues("method");
      expect(sentSql()).toEqual(["b"]);
      await settle();
      expect(status()).toBeNull();
    });

    it("stays failed when the retry fails too", async () => {
      source.refreshValues("method");
      fail();
      await nextTick();
      expect(status()).toBe("failed");
    });
  });

  it("fails a field whose query could not be read, with the refresh offered", async () => {
    source = makeSource(() => "logs:s1");
    captureFails = true;
    source.openField(field);
    await nextTick();
    expect(status()).toBe("failed");
    captureFails = false;
    source.refreshValues("method");
    await settle();
    expect(status()).toBeNull();
  });

  it("drops the error text once a failed refresh's old counts match a run again", async () => {
    await recounting();
    fail();
    await nextTick();
    expect(source.fieldValues.value.method.errMsg).not.toBe("");
    editor = "a";
    run();
    expect(status()).toBeNull();
    expect(source.fieldValues.value.method.errMsg).toBe("");
  });

  describe("a field spread over two streams", () => {
    // Ends one stream's request: with that count of one value, or as a failure.
    const end = (stream: string, key: string | null, count = 1) => {
      const at = inFlight.findIndex(({ payload }) => payload.queryReq.stream_name === stream);
      const [{ payload, handlers }] = inFlight.splice(at, 1);
      if (key === null) return handlers.error(payload, new Error("boom"));
      handlers.data(payload, {
        type: "search_response_hits",
        content: { results: { hits: [{ values: [{ zo_sql_key: key, zo_sql_num: count }] }] } },
      });
      handlers.complete(payload);
    };
    beforeEach(() => {
      askedStreams = ["s1", "s2"];
      reopen();
    });

    it.each([
      ["a run stops the retry", () => void source.noteRun()],
      ["the retry fails before any part", fail],
    ])("keeps what a failed first load did show when %s", async (_label, endRetry) => {
      end("s1", "GET", 5);
      end("s2", null);
      await nextTick();
      expect(status()).toBe("failed");
      expect(values()).toEqual([{ key: "GET", count: 5 }]);
      source.refreshValues("method");
      await nextTick();
      endRetry();
      await nextTick();
      expect(status()).toBe("failed");
      expect(values()).toEqual([{ key: "GET", count: 5 }]);
      expect(source.fieldValues.value.method.isLoading).toBe(false);
    });

    it.each([
      ["failed", () => end("s2", null)],
      ["stopped", () => void source.noteRun()],
    ])("loads the next page without the parts of a refresh that %s", async (_label, endRefresh) => {
      end("s1", "GET", 5);
      end("s2", "GET", 3);
      await nextTick();
      await recounting();
      end("s1", "POST", 50);
      endRefresh();
      await nextTick();
      expect(values()).toEqual([{ key: "GET", count: 8 }]);
      inFlight.length = 0;
      source.loadMoreValues("method");
      end("s2", "GET", 3);
      expect(values()).toEqual([{ key: "GET", count: 8 }]);
    });
  });

  describe("a stream switch", () => {
    const key = ref("logs:s1");
    const switchTo = (streams: string) => {
      key.value = `logs:${streams}`;
      return nextTick();
    };
    beforeEach(() => {
      key.value = "logs:s1";
      source = makeSource(() => key.value);
      run();
    });

    it("forgets the runs before it, so none of them marks a field opened after switching back", async () => {
      editor = "b";
      const running = source.noteRun();
      await switchTo("s1,s2");
      await switchTo("s1");
      editor = "c";
      source.openField(field);
      await settle();
      source.markStaleFields(running);
      expect(status()).toBeNull();
    });

    it("keeps a run that started with the new streams", async () => {
      const switched = switchTo("s2");
      editor = "b";
      const running = source.noteRun();
      await switched;
      editor = "c";
      source.openField(field);
      await settle();
      source.markStaleFields(running);
      expect(status()).toBe("stale");
    });

    it("reads the editor when a field is opened after the panel was hidden", () => {
      source.closeAll();
      editor = "b";
      source.openField(field);
      expect(sentSql()).toEqual(["b"]);
    });
  });

  describe("clearing a value search", () => {
    // Clearing has to ask for the whole list: the one before the last keystroke was filtered too.
    const clearAsksForAll = async () => {
      source.searchValues("method", "ab");
      await settle("AB");
      source.searchValues("method", "");
      expect(inFlight).toHaveLength(1);
      expect(inFlight[0].payload.queryReq.keyword).toBeUndefined();
      await settle("ALL");
      expect(values()).toEqual([{ key: "ALL", count: 1 }]);
    };
    beforeEach(async () => {
      source.searchValues("method", "a");
      await settle("A");
    });

    it("fetches the full list after a refresh of the filtered one", async () => {
      await recounting();
      await settle("A");
      await clearAsksForAll();
    });

    it("fetches the full list after a run stopped that refresh", async () => {
      await recounting();
      source.noteRun();
      source.searchValues("method", "aa");
      await settle("AA");
      await clearAsksForAll();
    });

    it("still puts the remembered list back while nothing was refreshed", async () => {
      source.searchValues("method", "ab");
      await settle("AB");
      source.searchValues("method", "");
      expect(inFlight).toHaveLength(0);
      expect(values()).toEqual([{ key: "GET", count: 1 }]);
    });
  });

  describe("a run started during a refresh", () => {
    it("stops it at once: the old counts and their request come back marked", async () => {
      await recounting();
      part("POST");
      editor = "c";
      source.noteRun();
      expect(status()).toBe("stale");
      expect(values()).toEqual([{ key: "GET", count: 1 }]);
      expect(source.fieldValues.value.method.isLoading).toBe(false);
      await settle("LATE");
      expect(values()).toEqual([{ key: "GET", count: 1 }]);
      source.loadMoreValues("method");
      expect(sentSql()).toEqual(["a"]);
    });

    it("also undoes a value search typed during the refresh", async () => {
      source.searchValues("method", "ge");
      await settle();
      await recounting();
      source.searchValues("method", "po");
      expect(source.valueSearchTerm("method")).toBe("po");
      source.noteRun();
      expect(source.valueSearchTerm("method")).toBe("ge");
      expect(values()).toEqual([{ key: "GET", count: 1 }]);
      await settle();
      source.loadMoreValues("method");
      expect(inFlight[0].payload.queryReq).toMatchObject({ sql: "a", keyword: "ge" });
    });

    it("keeps the restored counts when their next page brings nothing", async () => {
      await recounting();
      source.noteRun();
      inFlight.length = 0;
      source.loadMoreValues("method");
      inFlight.splice(0).forEach(({ payload, handlers }) => handlers.complete(payload));
      expect(values()).toEqual([{ key: "GET", count: 1 }]);
    });

    it("leaves a first load running", async () => {
      reopen();
      source.noteRun();
      expect(source.fieldValues.value.method.isLoading).toBe(true);
    });
  });

  it.each([
    ["leaves a refresh for the query of a run already started", "c", null],
    ["marks a refresh for another query than a run already started", "d", "stale"],
  ])("%s", async (_label, edited, expected) => {
    editor = "b";
    run();
    editor = "c";
    const id = source.noteRun();
    editor = edited;
    source.refreshValues("method");
    await nextTick();
    source.markStaleFields(id);
    expect(status()).toBe("refreshing");
    await settle("POST");
    expect(status()).toBe(expected);
  });

  describe("a refresh for an edit not yet run", () => {
    const runByHand = () => source.markStaleFields(source.noteRun({ manual: true }));

    beforeEach(async () => {
      runByHand();
      expect(status()).toBe("stale");
      editor = "b";
      expect(inFlight).toHaveLength(0);
      source.refreshValues("method");
      expect(sentSql()).toEqual(["b"]);
      await settle("POST");
    });

    it("asks the edited query and stays unmarked, through later edits and ticks too", async () => {
      expect(status()).toBeNull();
      expect(values()).toEqual([{ key: "POST", count: 1 }]);
      editor = "c";
      tick();
      await nextTick();
      expect(status()).toBeNull();
      expect(inFlight).toHaveLength(0);
    });

    it("is left alone by an auto run of that edit, and marked by one of another query", () => {
      run();
      expect(status()).toBeNull();
      editor = "a";
      run();
      expect(status()).toBe("stale");
    });

    it("is marked by the user's own run of that edit", () => {
      runByHand();
      expect(status()).toBe("stale");
    });
  });

  it("keeps nothing of a forgotten run, and still marks for a newer one", () => {
    editor = "b";
    const forgotten = source.noteRun({ manual: true });
    source.forgetRun(forgotten);
    source.markStaleFields(forgotten);
    expect(status()).toBeNull();
    run();
    expect(status()).toBe("stale");
  });

  describe("an auto-refresh tick", () => {
    it("creates no mark, even with an edited filter; the next user run marks", async () => {
      editor = "b";
      tick();
      expect(status()).toBeNull();
      run();
      expect(status()).toBe("stale");
    });

    it("neither stops a refresh nor marks it when it lands", async () => {
      await recounting();
      editor = "c";
      tick();
      expect(status()).toBe("refreshing");
      await settle("POST");
      expect(status()).toBeNull();
      expect(values()).toEqual([{ key: "POST", count: 1 }]);
    });

    it("leaves an earlier run's mark, even back on the first filter", async () => {
      editor = "b";
      run();
      editor = "a";
      tick();
      expect(status()).toBe("stale");
    });
  });

  describe("a run the user starts by hand", () => {
    const runByHand = () => source.markStaleFields(source.noteRun({ manual: true }));

    it("marks every open field though nothing changed, and auto runs keep the mark", async () => {
      runByHand();
      expect(status()).toBe("stale");
      run();
      expect(status()).toBe("stale");
    });

    it("leaves a field refreshed or opened after it alone on a later auto run", async () => {
      runByHand();
      source.refreshValues("method");
      await settle();
      run();
      expect(status()).toBeNull();
      reopen();
      await settle();
      run();
      expect(status()).toBeNull();
      runByHand();
      expect(status()).toBe("stale");
    });

    it("marks nothing when it fails, nor through the auto run after it", async () => {
      source.noteRun({ manual: true });
      expect(status()).toBeNull();
      run();
      expect(status()).toBeNull();
    });

    it("marks a field still counting for the run before it once the count ends", async () => {
      reopen();
      runByHand();
      run();
      await settle();
      expect(status()).toBe("stale");
    });

    it("leaves a field opened during the first run of the page alone", async () => {
      source = makeSource(() => "logs:s1");
      const id = source.noteRun({ manual: true });
      source.openField(field);
      await settle();
      source.markStaleFields(id);
      expect(status()).toBeNull();
    });

    it.each([
      ["leaves a field refreshed while it loads", "a", null],
      ["marks a field refreshed for another query while it loads", "b", "stale"],
    ])("%s", async (_label, edited, expected) => {
      runByHand();
      const id = source.noteRun({ manual: true });
      editor = edited;
      source.refreshValues("method");
      await settle();
      expect(status()).toBeNull();
      source.markStaleFields(id);
      expect(status()).toBe(expected);
    });

    it("stays stale when a run stops a refresh begun while another manual run loaded", async () => {
      runByHand();
      source.noteRun({ manual: true });
      source.refreshValues("method");
      await nextTick();
      const id = source.noteRun();
      expect(status()).toBe("stale");
      source.markStaleFields(id);
      expect(status()).toBe("stale");
    });

    it("goes back to stale when the next run stops the refresh", async () => {
      runByHand();
      source.refreshValues("method");
      await nextTick();
      source.noteRun();
      expect(status()).toBe("stale");
    });
  });

  describe("a relative range", () => {
    const relative = async (period: string) => {
      searchObj.data.datetime = { type: "relative", relativeTimePeriod: period } as never;
      run();
      reopen();
      await settle();
    };
    beforeEach(() => vi.useFakeTimers({ toFake: ["Date"] }));
    afterEach(() => vi.useRealTimers());

    it.each(["calendar:day:0", "calendar:week:0"])(
      "marks %s once its start moves on",
      async (period) => {
        vi.setSystemTime(new Date("2026-12-16T12:00:00Z"));
        await relative(period);
        vi.setSystemTime(new Date("2026-12-16T13:00:00Z"));
        run();
        expect(status()).toBeNull();
        vi.setSystemTime(new Date("2026-12-24T12:00:00Z"));
        run();
        expect(status()).toBe("stale");
      },
    );

    it("never marks a rolling range on an auto run", async () => {
      vi.setSystemTime(new Date("2026-12-16T12:00:00Z"));
      await relative("15m");
      vi.setSystemTime(new Date("2026-12-18T12:00:00Z"));
      run();
      expect(status()).toBeNull();
    });
  });

  it("keeps the last run and the marks when a run's query cannot be read", async () => {
    editor = "b";
    run();
    expect(status()).toBe("stale");
    captureFails = true;
    run();
    expect(status()).toBe("stale");
    captureFails = false;
    source.refreshValues("method");
    source.noteRun();
    expect(status()).toBe("stale");
  });

  it("treats a recount that asks no stream as failed and keeps the old counts", async () => {
    editor = "b";
    run();
    askedStreams = [];
    source.refreshValues("method");
    await nextTick();
    expect(status()).toBe("failed");
    expect(source.fieldValues.value.method.values).toEqual([{ key: "GET", count: 1 }]);
  });

  it("pages through the restored request after a failed recount", async () => {
    await settle();
    editor = "b";
    run();
    source.refreshValues("method");
    expect(sentSql()).toEqual(["b"]);
    fail();
    await nextTick();
    expect(status()).toBe("failed");
    source.loadMoreValues("method");
    expect(sentSql()).toEqual(["a"]);
    expect(inFlight[0].payload.queryReq.size).toBe(20);
  });

  it("loads a field opened mid-run for the edited query and marks it once that run lands", async () => {
    source.closeField("method");
    editor = "b";
    const id = source.noteRun();
    editor = "c";
    source.openField(field);
    expect(sentSql()).toEqual(["c"]);
    await settle();
    source.markStaleFields(id);
    expect(status()).toBe("stale");
  });

  it("marks nothing for a run noted and never settled", async () => {
    editor = "b";
    source.noteRun();
    editor = "c";
    expect(status()).toBeNull();
    reopen();
    await settle();
    expect(status()).toBeNull();
  });

  it("promotes only the run named, so one lane's success never lands another lane's query", async () => {
    editor = "b";
    const patterns = source.noteRun();
    editor = "c";
    const grid = source.noteRun();
    editor = "b";
    reopen();
    await settle();
    source.markStaleFields(patterns);
    expect(status()).toBeNull();
    source.markStaleFields(grid);
    expect(status()).toBe("stale");
  });

  it("ignores a run that is older than the last one or already landed", async () => {
    editor = "b";
    const older = source.noteRun();
    editor = "c";
    const newer = source.noteRun();
    source.markStaleFields(newer);
    reopen();
    await settle();
    source.markStaleFields(older);
    source.markStaleFields(newer);
    expect(status()).toBeNull();
  });

  it("marks a field after a run whose regions differ, but not for another order of them", async () => {
    let regions = ["us", "ap"];
    source = useLogsValuesSource({
      searchObj,
      t: ((key: string) => key) as never,
      pageSize: () => 10,
      showFtsFieldValues: () => false,
      buildValuesPlan: (name, s, r, q) => {
        const result = plan(name, s, r, q);
        result.payloads.forEach((payload) => (payload.regions = q.regions));
        return result;
      },
      captureValuesQuery: () => ({ ...query(editor), regions }),
      streamsKey: () => "logs:s1",
    });
    run();
    source.openField(field);
    await settle();
    regions = ["ap", "us"];
    run();
    expect(status()).toBeNull();
    regions = ["eu"];
    run();
    expect(status()).toBe("stale");
  });
});
