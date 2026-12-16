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
import { b64DecodeUnicode } from "@/utils/zincutils";

interface StreamCall {
  queryReq: { query: { sql: string; start_time: number; end_time: number } };
  type: string;
  traceId: string;
  org_id: string;
  pageType: string;
  searchType: string;
}

interface Frame {
  type: string;
  content: { results: Record<string, unknown>; streaming_aggs?: boolean };
}

interface Handlers {
  data: (request: unknown, frame: Frame) => void;
  error: (request: unknown, frame: unknown) => void;
  complete: (request: unknown, frame: unknown) => void;
}

const streams: { call: StreamCall; handlers: Handlers }[] = [];
const cancelMock = vi.fn();

vi.mock("@/composables/useStreamingSearch", () => ({
  default: () => ({
    fetchQueryDataWithHttpStream: (call: StreamCall, handlers: Handlers) => {
      streams.push({ call, handlers });
    },
    cancelStreamQueryBasedOnRequestId: cancelMock,
  }),
}));
vi.mock("@/services/search", () => ({ default: { search: vi.fn() } }));
vi.mock("@/services/patterns", () => ({ default: { extractPatterns: vi.fn() } }));
vi.mock("vuex", () => ({ useStore: () => ({ state: { zoConfig: {} } }) }));

import searchService from "@/services/search";
import { clearDrilldownCache, useDrilldownAnalysis } from "./useDrilldownAnalysis";
import type { DrillDownAnalysisInput } from "./types";

const input = (patch: Partial<DrillDownAnalysisInput> = {}): DrillDownAnalysisInput => ({
  org: "org1",
  streamName: "default",
  streamType: "traces",
  range: { start: 1_000, end: 9_000 },
  baseFilter: "",
  fields: [{ name: "host", type: "Utf8" }],
  samples: [],
  pinned: [],
  selection: { start: 4_000, end: 5_000 },
  preset: null,
  timestampColumn: "_timestamp",
  ...patch,
});

const sqlOf = (call: StreamCall) => b64DecodeUnicode(call.queryReq.query.sql) ?? "";

const answer = (index: number, frames: Frame[]) => {
  const { call, handlers } = streams[index];
  frames.forEach((frame) => handlers.data(call, frame));
  handlers.complete(call, null);
};

const hitsFrame = (hits: Record<string, unknown>[]): Frame => ({
  type: "search_response_hits",
  content: { results: { hits } },
});

describe("useDrilldownAnalysis over _search_stream", () => {
  beforeEach(() => {
    streams.length = 0;
    cancelMock.mockClear();
    clearDrilldownCache();
  });

  it("sends every query over the stream with its own trace id and never the one-shot search", async () => {
    const { run } = useDrilldownAnalysis();
    run(input());
    await flushPromises();
    expect(streams.length).toBeGreaterThan(0);
    expect(streams.every((s) => s.call.type === "search" && s.call.pageType === "traces")).toBe(
      true,
    );
    expect(new Set(streams.map((s) => s.call.traceId)).size).toBe(streams.length);
    expect(streams.map((s) => sqlOf(s.call)).some((sql) => sql.includes("histogram("))).toBe(true);
    expect(vi.mocked(searchService.search)).not.toHaveBeenCalled();
  });

  it("asks logs panels as Insights, like main's panels, and keeps the histogram and traces on ui", async () => {
    const logs = useDrilldownAnalysis();
    logs.setVisibleFields?.(["host"]);
    logs.run(input({ streamType: "logs" }));
    await flushPromises();
    const typeOf = (match: string) =>
      streams.filter((s) => sqlOf(s.call).includes(match)).map((s) => s.call.searchType);
    expect(typeOf(" AS value, ")).toEqual(["insights"]);
    expect(typeOf("histogram(")).toEqual(["ui"]);

    streams.length = 0;
    clearDrilldownCache();
    const traces = useDrilldownAnalysis();
    traces.run(input());
    await flushPromises();
    expect(streams.length).toBeGreaterThan(0);
    expect(streams.every((s) => s.call.searchType === "ui")).toBe(true);
  });

  it("cancels every in-flight query on the server when a new run supersedes it", async () => {
    const { run } = useDrilldownAnalysis();
    run(input());
    await flushPromises();
    const first = streams.map((s) => s.call.traceId);
    run(input({ selection: null }));
    await flushPromises();
    expect(cancelMock.mock.calls.map(([arg]) => arg)).toEqual(
      first.map((trace_id) => ({ trace_id, org_id: "org1" })),
    );
  });

  it("cancels in-flight queries on the server on Cancel query", async () => {
    const { run, cancel } = useDrilldownAnalysis();
    run(input());
    await flushPromises();
    const live = streams.map((s) => s.call.traceId);
    cancel();
    expect(cancelMock.mock.calls.map(([arg]) => arg.trace_id)).toEqual(live);
  });

  it("folds histogram partitions and keeps the last streaming aggregate", async () => {
    const { state, run } = useDrilldownAnalysis();
    run(input({ selection: null, range: { start: 0, end: 120_000_000 } }));
    await flushPromises();
    const histogram = streams.findIndex((s) => sqlOf(s.call).includes("histogram("));
    answer(histogram, [
      {
        type: "search_response_metadata",
        content: { results: { histogram_interval: 30, hits: [] } },
      },
      hitsFrame([{ t: "1970-01-01T00:00:00", c: 1 }]),
      hitsFrame([{ t: "1970-01-01T00:01:00", c: 2 }]),
    ]);
    const count = streams.findIndex((s) => sqlOf(s.call).includes("approx_distinct(trace_id)"));
    answer(count, [
      {
        type: "search_response_metadata",
        content: { results: { hits: [] }, streaming_aggs: true },
      },
      hitsFrame([{ n: 3, traces: 1 }]),
      {
        type: "search_response_metadata",
        content: { results: { hits: [] }, streaming_aggs: true },
      },
      hitsFrame([{ n: 7, traces: 2 }]),
    ]);
    await flushPromises();
    expect(state.value.histogram.map((b) => b.count)).toEqual([1, 0, 2, 0, 0]);
    expect(state.value.selectionTotal).toBe(7);
  });
});
