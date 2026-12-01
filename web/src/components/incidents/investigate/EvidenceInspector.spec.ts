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

import { flushPromises, mount, RouterLinkStub } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RcaEvidenceEntry } from "@/services/incidents";
import EvidenceInspector from "./EvidenceInspector.vue";

const { stream, cancel, metrics, metricsInstant } = vi.hoisted(() => ({
  stream: vi.fn(),
  cancel: vi.fn(),
  metrics: vi.fn(),
  metricsInstant: vi.fn(),
}));

vi.mock("@/composables/useStreamingSearch", () => ({
  default: () => ({
    fetchQueryDataWithHttpStream: stream,
    cancelStreamQueryBasedOnRequestId: cancel,
  }),
}));
vi.mock("@/services/search", () => ({
  default: { metrics_query_range: metrics, metrics_query: metricsInstant },
}));
vi.mock("@/components/dashboards/panels/ChartRenderer.vue", () => ({
  __esModule: true,
  default: {
    name: "ChartRenderer",
    props: ["data"],
    template: "<div />",
  },
}));

const start = Date.parse("2026-11-18T13:30:00+05:30") * 1_000;
const end = start + 34 * 60_000_000;
const observed = start + 28 * 60_000_000;
const sql = 'SELECT count(*) FROM "orders-api"';
const evidence: RcaEvidenceEntry = {
  number: 3,
  ids: ["e3"],
  call_id: "call-3",
  kind: "search_sql",
  target: "logs",
  link: { signal: "logs", streams: ["orders-api"], sql, start_us: start, end_us: end },
  result_summary: "Pool exhausted ×1,912",
  duration_ms: 44,
  decisive: true,
  citations: [
    {
      hypothesis_id: "h1",
      evidence_id: "e3",
      polarity: "supports",
      strength: "decisive",
      observation: "Pool exhausted",
    },
  ],
};
const base = {
  entry: evidence,
  org: "default",
  incident: "inc",
  back: "/incidents/inc?ev=e3",
  timezone: "Asia/Kolkata",
  impactStart: observed,
  phone: false,
};

function open(overrides: Partial<InstanceType<typeof EvidenceInspector>["$props"]> = {}) {
  return mount(EvidenceInspector, {
    props: { ...base, ...overrides },
    global: {
      stubs: {
        ODrawer: {
          template: '<aside><slot name="header" /><slot /><slot name="footer" /></aside>',
        },
        RouterLink: RouterLinkStub,
      },
    },
  });
}

beforeEach(() => {
  stream.mockReset();
  cancel.mockReset();
  metrics.mockReset();
  metricsInstant.mockReset();
});
afterEach(() => vi.restoreAllMocks());

describe("EvidenceInspector", () => {
  it.each([
    [false, false, ""],
    [true, false, " · partial"],
    [false, true, " · more rows"],
    [true, true, " · partial, more rows"],
  ] as const)("renders coverage with partial=%s and more rows=%s", (partial, hasMore, suffix) => {
    const wrapper = open({
      entry: {
        ...evidence,
        coverage: {
          requested_window: { start_us: start, end_us: end },
          effective_window: { start: start + 10 * 60_000_000, end },
          observed_from_us: observed,
          is_partial: partial,
          has_more: hasMore,
        },
      },
    });
    const captured = wrapper.get('[data-test="incident-inspector-captured"]');
    expect(captured.text()).toContain(`Asked 13:30 – 14:04 · got 13:40 – 14:04${suffix}`);
    expect(captured.text()).toContain("Observed from 13:58");
    expect(wrapper.text()).toContain("18 Nov 2026, 13:30 – 14:04 IST");
    wrapper.unmount();
  });

  it("leaves coverage absent for older entries and retains their summary and duration", () => {
    const wrapper = open();
    const captured = wrapper.get('[data-test="incident-inspector-captured"]');
    expect(captured.text()).toContain("Pool exhausted ×1,912");
    expect(captured.text()).toContain("44 ms");
    expect(captured.text()).not.toContain("Asked");
    expect(captured.text()).not.toContain("Observed from");
    expect(stream).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it("plots only stored points through the actual capture time", async () => {
    const capturedAt = end - 60_000_000;
    const wrapper = open({
      capturedAt,
      capturedOutput: JSON.stringify({
        hits: [
          { _timestamp: start, n: 0 },
          { _timestamp: capturedAt, n: 19 },
          { _timestamp: end, n: 42 },
        ],
      }),
    });
    try {
      await vi.dynamicImportSettled();
      await flushPromises();
      const chart = wrapper.getComponent({ name: "ChartRenderer" });
      expect(chart.attributes("data-test")).toBe("incident-inspector-captured-chart");
      expect(chart.props("data")?.options.series[0].data).toEqual([
        [start / 1000, 0],
        [capturedAt / 1000, 19],
      ]);
      expect(stream).not.toHaveBeenCalled();
    } finally {
      wrapper.unmount();
    }
  });

  it("keeps observed timing hidden for an explicitly inferred citation", () => {
    const wrapper = open({
      verified: false,
      entry: { ...evidence, coverage: { observed_from_us: observed } },
    });
    expect(wrapper.text()).toContain("Inferred · unconfirmed");
    expect(wrapper.text()).not.toContain("Observed from");
    wrapper.unmount();
  });

  it.each([
    [1_912, "same count"],
    [1_913, "different count"],
  ] as const)(
    "compares a replayed COUNT(*) with the captured match count",
    async (count, badge) => {
      stream.mockImplementation((_request, handlers) => {
        handlers.data({}, { type: "search_response_metadata", content: { results: { total: 1 } } });
        handlers.data(
          {},
          { type: "search_response_hits", content: { results: { hits: [{ "count(*)": count }] } } },
        );
        handlers.complete({}, "trace-1", "done");
      });
      const wrapper = open({
        rerunOnOpen: true,
        entry: { ...evidence, result_summary: "1,912 matches · Pool exhausted" },
      });
      await flushPromises();
      expect(wrapper.get('[data-test="incident-inspector-captured-count"]').text()).toBe("1,912");
      expect(wrapper.get('[data-test="incident-inspector-rerun-count"]').text()).toBe(
        count.toLocaleString("en-US"),
      );
      expect(wrapper.text()).toContain(badge);
      wrapper.unmount();
    },
  );

  it("uses exact SQL and both windows through HTTP streaming without storing a result", async () => {
    const now = end + 6 * 60_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now / 1_000);
    const localWrite = vi.spyOn(Storage.prototype, "setItem");
    const network = vi.spyOn(globalThis, "fetch");
    stream.mockImplementation((_request, handlers) => {
      handlers.data({}, { type: "search_response_metadata", content: { results: { total: 0 } } });
      handlers.complete({}, "trace-1", "done");
    });
    const wrapper = open();
    await wrapper.get('[data-test="incident-inspector-rerun-original"]').trigger("click");
    await flushPromises();
    expect(stream).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "search",
        org_id: "default",
        pageType: "logs",
        searchType: "other",
        queryReq: {
          encoding: "base64",
          query: expect.objectContaining({ sql: btoa(sql), start_time: start, end_time: end }),
        },
      }),
      expect.any(Object),
    );
    expect(wrapper.text()).toContain("0 rows");
    await wrapper.get('[data-test="incident-inspector-run-now"]').trigger("click");
    await flushPromises();
    expect(stream).toHaveBeenLastCalledWith(
      expect.objectContaining({
        queryReq: {
          encoding: "base64",
          query: expect.objectContaining({
            sql: btoa(sql),
            start_time: observed - 3_600_000_000,
            end_time: now,
          }),
        },
      }),
      expect.any(Object),
    );
    expect(wrapper.get('[data-test="incident-inspector-captured"]').text()).toContain(
      "Pool exhausted ×1,912",
    );
    expect(localWrite).not.toHaveBeenCalled();
    expect(network).not.toHaveBeenCalled();
    expect(metrics).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it("keeps partial flags and coverage warnings on a zero-row search", async () => {
    stream.mockImplementation((_request, handlers) => {
      handlers.data(
        {},
        {
          type: "search_response_metadata",
          content: {
            results: {
              total: 0,
              is_partial: true,
              function_error: ["Query window was shortened"],
            },
          },
        },
      );
      handlers.complete({}, "trace-1", "done");
    });
    const wrapper = open({ rerunOnOpen: true });
    await flushPromises();
    expect(wrapper.text()).toContain("0 rows");
    expect(wrapper.text()).toContain("Partial results");
    expect(wrapper.text()).toContain("Query window was shortened");
    wrapper.unmount();
  });

  it.each(["cancelled", "eof"])(
    "requires DONE before presenting the result after %s",
    async (completion) => {
      stream.mockImplementation((_request, handlers) => {
        handlers.data({}, { type: "search_response_metadata", content: { results: { total: 1 } } });
        handlers.complete({}, "trace-1", completion);
      });
      const wrapper = open({ rerunOnOpen: true });
      await flushPromises();
      expect(wrapper.get('[role="alert"]').text()).toBe("Could not re-run this query");
      expect(wrapper.text()).not.toContain("1 row");
      wrapper.unmount();
    },
  );

  it.each([
    [{ status: 403 }, "You cannot read stream orders-api"],
    [{ code: 400, error_code: 20004 }, "Field not present in stream"],
  ])("shows the query error inline and leaves captured evidence visible", async (content, copy) => {
    stream.mockImplementation((_request, handlers) => {
      handlers.error({}, { type: "error", content });
      handlers.complete();
    });
    const wrapper = open({ rerunOnOpen: true });
    await flushPromises();
    expect(wrapper.get('[role="alert"]').text()).toBe(copy);
    expect(wrapper.get('[data-test="incident-inspector-captured"]').text()).toContain(
      "Pool exhausted ×1,912",
    );
    wrapper.unmount();
  });

  it("uses the metrics range read for PromQL", async () => {
    metrics.mockResolvedValue({ data: { status: "success", data: { result: [] } } });
    const wrapper = open({
      rerunOnOpen: true,
      entry: {
        ...evidence,
        target: "metrics",
        link: { signal: "metrics", streams: ["up"], promql: "up", start_us: start, end_us: end },
      },
    });
    await flushPromises();
    expect(metrics).toHaveBeenCalledWith(
      expect.objectContaining({
        query: "up",
        start_time: start / 1_000_000,
        end_time: end / 1_000_000,
      }),
    );
    expect(stream).not.toHaveBeenCalled();
    expect(wrapper.text()).toContain("0 samples");
    wrapper.unmount();
  });

  it("replays an instant PromQL capture at its exact timestamp", async () => {
    const at = start + 123_456;
    const promql = 'up{job="order&api"}';
    metricsInstant.mockResolvedValue({
      data: {
        status: "success",
        data: { resultType: "vector", result: [{ value: [at / 1_000_000, "1"] }] },
      },
    });
    const wrapper = open({
      rerunOnOpen: true,
      entry: {
        ...evidence,
        target: "metrics",
        link: { signal: "metrics", streams: ["up"], promql, start_us: at, end_us: at },
      },
    });
    await flushPromises();
    expect(metricsInstant).toHaveBeenCalledWith(
      expect.objectContaining({ query: encodeURIComponent(promql), end_time: at / 1_000_000 }),
    );
    expect(metrics).not.toHaveBeenCalled();
    expect(wrapper.text()).toContain("18 Nov 2026, 13:30:00.123456 IST");
    expect(wrapper.text()).toContain("1 sample");
    wrapper.unmount();
  });

  it("replays GetLatestTraces with its original stream, filter, and bounds", async () => {
    const filter = 'service_name = "orders-api"';
    stream.mockImplementation((_request, handlers) => {
      handlers.data({}, { type: "search_response_metadata", content: { results: { total: 1 } } });
      handlers.data(
        {},
        {
          type: "search_response_hits",
          content: { results: { hits: [{ trace_id: "2fde" }] } },
        },
      );
      handlers.complete({}, "trace-1", "done");
    });
    const wrapper = open({
      rerunOnOpen: true,
      entry: {
        ...evidence,
        kind: "GetLatestTraces",
        target: "traces",
        link: { signal: "traces", streams: ["spans"], filter, start_us: start, end_us: end },
      },
    });
    await flushPromises();
    expect(stream).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "traces",
        queryReq: expect.objectContaining({
          stream_name: "spans",
          filter,
          start_time: start,
          end_time: end,
        }),
      }),
      expect.any(Object),
    );
    expect(wrapper.text()).toContain("1 trace returned");
    wrapper.unmount();
  });
});
