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
