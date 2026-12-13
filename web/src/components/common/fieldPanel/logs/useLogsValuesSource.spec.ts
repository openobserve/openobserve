// Copyright 2026 OpenObserve Inc.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { nextTick } from "vue";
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
  let askNoStream: boolean;
  let searchObj: SearchObject;
  let source: ReturnType<typeof useLogsValuesSource>;

  const plan = (name: string, _streams: string[], _range: unknown, q: ValuesQuery): ValuesPlan => ({
    payloads: askNoStream
      ? []
      : [
          {
            fields: [name],
            size: 10,
            stream_name: "s1",
            sql: q.context,
            regions: [],
            clusters: [],
          } as unknown as FieldValuesRequest,
        ],
  });

  const sentSql = () => inFlight.map(({ payload }) => payload.queryReq.sql);
  const settle = (key = "GET") =>
    inFlight.splice(0).forEach(({ payload, handlers }) => {
      handlers.data(payload, {
        type: "search_response_hits",
        content: { results: { hits: [{ values: [{ zo_sql_key: key, zo_sql_num: 1 }] }] } },
      });
      handlers.complete(payload, (payload as { traceId?: string }).traceId);
    });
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

  beforeEach(() => {
    inFlight.length = 0;
    editor = "a";
    captureFails = false;
    askNoStream = false;
    searchObj = {
      data: {
        datetime: { type: "absolute", startTime: 1, endTime: 2 },
        stream: { selectedStream: ["s1"], streamType: "logs" },
      },
      meta: {},
    } as unknown as SearchObject;
    source = useLogsValuesSource({
      searchObj,
      t: ((key: string) => key) as never,
      pageSize: () => 10,
      showFtsFieldValues: () => false,
      buildValuesPlan: plan,
      captureValuesQuery: () => {
        if (captureFails) throw new Error("unreadable");
        return query(editor);
      },
      streamsKey: () => "logs:s1",
    });
    run();
    source.openField(field);
    settle();
  });

  it("keeps the last run and the marks when a run's query cannot be read", () => {
    editor = "b";
    run();
    expect(status()).toBe("stale");
    captureFails = true;
    run();
    expect(status()).toBe("stale");
    captureFails = false;
    source.closeField("method");
    source.openField(field);
    expect(sentSql()).toEqual(["b"]);
  });

  it("treats a recount that asks no stream as failed and keeps the old counts", async () => {
    editor = "b";
    run();
    askNoStream = true;
    source.refreshValues("method");
    await nextTick();
    expect(status()).toBe("failed");
    expect(source.fieldValues.value.method.values).toEqual([{ key: "GET", count: 1 }]);
  });

  it("pages through the restored request after a failed recount", async () => {
    settle();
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

  it("loads a field opened mid-run for the last successful run and marks it once that run lands", () => {
    source.closeField("method");
    editor = "b";
    const id = source.noteRun();
    editor = "c";
    source.openField(field);
    expect(sentSql()).toEqual(["a"]);
    settle();
    source.markStaleFields(id);
    expect(status()).toBe("stale");
  });

  it("lets a run noted and never settled change nothing a later open reads", () => {
    editor = "b";
    source.noteRun();
    editor = "c";
    reopen();
    expect(sentSql()).toEqual(["a"]);
    expect(status()).toBeNull();
  });

  it("promotes only the run named, so one lane's success never lands another lane's query", () => {
    editor = "b";
    const patterns = source.noteRun();
    editor = "c";
    const grid = source.noteRun();
    source.markStaleFields(patterns);
    reopen();
    expect(sentSql()).toEqual(["b"]);
    settle();
    source.markStaleFields(grid);
    expect(status()).toBe("stale");
    reopen();
    expect(sentSql()).toEqual(["c"]);
  });

  it("ignores a run that is older than the last one or already landed", () => {
    editor = "b";
    const older = source.noteRun();
    editor = "c";
    const newer = source.noteRun();
    source.markStaleFields(newer);
    reopen();
    settle();
    source.markStaleFields(older);
    source.markStaleFields(newer);
    expect(status()).toBeNull();
    reopen();
    expect(sentSql()).toEqual(["c"]);
  });

  it("marks a field after a run whose regions or clusters differ", () => {
    let regions = ["us"];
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
    settle();
    regions = ["eu"];
    run();
    expect(status()).toBe("stale");
  });
});
