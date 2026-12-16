import { describe, it, expect, vi } from "vitest";

const streamFetch = vi.fn();
vi.mock("@/composables/useStreamingSearch", () => ({
  default: () => ({
    fetchQueryDataWithHttpStream: streamFetch,
    cancelStreamQueryBasedOnRequestId: vi.fn(),
  }),
}));

import { useAlertStreamQuery } from "./useAlertStreamQuery";

const request = { sql: "select 1", streamType: "logs", startTime: 0, endTime: 1, size: 10 };
const hitsEvent = (hits: unknown[]) => ({
  type: "search_response_hits",
  content: { results: { hits } },
});

describe("useAlertStreamQuery", () => {
  it("keeps the last answer when a streaming_aggs batch is empty", () => {
    streamFetch.mockImplementation((_req: unknown, cb: any) => {
      cb.data({}, { type: "search_response_metadata", content: { streaming_aggs: true } });
      cb.data({}, hitsEvent([{ g: "a" }]));
      cb.data({}, hitsEvent([]));
    });
    const { hits, run } = useAlertStreamQuery();
    run(request);
    expect(hits.value).toEqual([{ g: "a" }]);
  });

  const CLAMP = "Query duration is modified due to query range restriction of 1 hours";
  it.each([
    ["a range limit", [CLAMP], 5, { partial: true, cutStartUs: 5 }],
    [
      "a failed node",
      ["Please be aware that the response is based on partial data"],
      undefined,
      { partial: true, cutStartUs: null },
    ],
    [
      "a range limit and a failed node",
      ["node down", CLAMP],
      5,
      { partial: true, cutStartUs: null },
    ],
  ])("says the answer is short after %s", (_name, function_error, new_start_time, expected) => {
    const metadata = (results: object) => ({
      type: "search_response_metadata",
      content: { results },
    });
    streamFetch.mockImplementation((_req: unknown, cb: any) => {
      cb.data({}, metadata({ is_partial: true, function_error, new_start_time }));
      cb.data({}, hitsEvent([{ i: 1 }]));
    });
    const { partial, cutStartUs, run } = useAlertStreamQuery();
    run(request);
    expect({ partial: partial.value, cutStartUs: cutStartUs.value }).toEqual(expected);

    streamFetch.mockImplementation(() => {});
    run(request);
    expect([partial.value, cutStartUs.value]).toEqual([false, null]);
  });

  it("appends plain batches", () => {
    streamFetch.mockImplementation((_req: unknown, cb: any) => {
      cb.data({}, hitsEvent([{ i: 1 }]));
      cb.data({}, hitsEvent([{ i: 2 }]));
    });
    const { hits, run } = useAlertStreamQuery();
    run(request);
    expect(hits.value).toEqual([{ i: 1 }, { i: 2 }]);
  });
});
