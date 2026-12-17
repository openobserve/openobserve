// Copyright 2026 OpenObserve Inc.

import { afterEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { createStore } from "vuex";
import i18n from "@/locales";
import AlertStreamContents from "./AlertStreamContents.vue";

type Handlers = { data: (p: unknown, r: unknown) => void; error: () => void; complete: () => void };
const stream = vi.fn();
const getStream = vi.fn();

vi.mock("@/composables/useStreamingSearch", () => ({
  default: () => ({
    fetchQueryDataWithHttpStream: (...args: unknown[]) => stream(...args),
    cancelStreamQueryBasedOnRequestId: vi.fn(),
  }),
}));
vi.mock("@/composables/useStreams", () => ({ default: () => ({ getStream }) }));

const event = { _timestamp: 1_700_000_000_000_000, message: "payment failed" };
// Answers the label-count and 24 h count searches with one row (n events) and the samples search with the given hits.
const answer = (samples: unknown[] | null, n = 5) =>
  stream.mockImplementation((req: { queryReq: { query: { size: number } } }, h: Handlers) => {
    const counting = req.queryReq.query.size === 1;
    if (samples === null) return h.error();
    const hits = counting ? [{ host: 3, mode: 2, n }] : samples;
    h.data({}, { type: "search_response_hits", content: { results: { hits } } });
    h.complete();
  });

let wrapper: VueWrapper | null = null;
afterEach(() => {
  wrapper?.unmount();
  stream.mockReset();
});

const mountLine = (streamType: string) =>
  (wrapper = mount(AlertStreamContents, {
    props: { streamName: "checkout", streamType },
    global: {
      plugins: [
        i18n,
        createStore({
          state: { timezone: "UTC", zoConfig: {}, selectedOrganization: { identifier: "default" } },
        }),
      ],
    },
  }));

describe("AlertStreamContents", () => {
  it.each([
    ["metrics", [event, event], 5, ["Last event", "5 in 24 h", "2 labels"], false],
    ["logs", [event], 5, ["Last event", "5 in 24 h"], false],
    ["logs", [], 0, ["No data yet"], false],
    ["logs", null, 5, ["24 h count couldn't load"], true],
  ])(
    "counts a %s stream's contents on the closed line",
    async (type, samples, n, parts, failed) => {
      getStream.mockResolvedValue({
        schema: [
          { name: "_timestamp", type: "Int64" },
          { name: "value", type: "Float64" },
          { name: "host", type: "Utf8" },
          { name: "mode", type: "Utf8" },
        ],
      });
      answer(samples, n);
      const w = mountLine(type);
      await flushPromises();
      const line = w.get('[data-test="add-alert-stream-contents-line"]').text();
      parts.forEach((part) => expect(line).toContain(part));
      // With no data there is nothing to open.
      expect(w.find('[data-test="add-alert-stream-contents-toggle"]').exists()).toBe(n !== 0);
      expect(w.find(".text-status-error-text").exists()).toBe(failed);
      expect(w.find('[data-test="add-alert-sample-events"]').exists()).toBe(false);
    },
  );

  it("leaves the last event out when nothing dates it, instead of waiting forever", async () => {
    answer([], 12);
    const w = mountLine("logs");
    await flushPromises();
    expect(w.find('[data-test="add-alert-stream-contents-last-loading"]').exists()).toBe(false);
    expect(w.get('[data-test="add-alert-stream-contents-line"]').text()).toMatch(/^12 in 24 h/);
  });

  it("states no 24 h count when a range limit cut the search", async () => {
    stream.mockImplementation((req: { queryReq: { query: { size: number } } }, h: Handlers) => {
      const counting = req.queryReq.query.size === 1;
      if (counting)
        h.data(
          {},
          { type: "search_response_metadata", content: { results: { is_partial: true } } },
        );
      const hits = counting ? [{ n: 12 }] : [event];
      h.data({}, { type: "search_response_hits", content: { results: { hits } } });
      h.complete();
    });
    const w = mountLine("logs");
    await flushPromises();
    const line = w.get('[data-test="add-alert-stream-contents-line"]').text();
    expect(line).toContain("Last event");
    expect(line).not.toContain("24 h");
    expect(w.find('[data-test="add-alert-stream-contents-count-loading"]').exists()).toBe(false);
  });

  it("opens to the labels and events it already loaded, without searching again", async () => {
    getStream.mockResolvedValue({
      schema: [
        { name: "value", type: "Float64" },
        { name: "host", type: "Utf8" },
      ],
    });
    answer([event]);
    const w = mountLine("metrics");
    await flushPromises();
    const searches = stream.mock.calls.length;
    await w.find('[data-test="add-alert-stream-contents-toggle"]').trigger("click");
    await flushPromises();
    expect(w.find('[data-test="add-alert-metric-label-host"]').exists()).toBe(true);
    expect(w.findAll('tr[data-test^="o2-table-row-"]')).toHaveLength(1);
    expect(stream.mock.calls.length).toBe(searches);
  });
});
