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

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent, type PropType } from "vue";
import { flushPromises, mount } from "@vue/test-utils";
import store from "@/test/unit/helpers/store";
import { queryClient } from "@/composables/query/queryClient";
import { useAoVolumeSeries } from "./useAoVolumeSeries";
import type { IssueStream, IssueWindow } from "./issueSeries";

const vol = vi.hoisted(() => ({ streams: vi.fn() }));
vi.mock("@/services/autoobserveVolume", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  default: { streams: (...args: unknown[]) => vol.streams(...args) },
}));

const HOUR = 3_600_000;
const A: IssueWindow = { startMs: 10 * HOUR, endMs: 16 * HOUR, detectedMs: 12 * HOUR, fixed: true };
const B: IssueWindow = { startMs: 11 * HOUR, endMs: 17 * HOUR, detectedMs: 13 * HOUR, fixed: true };
const stream = (name: string): IssueStream => ({ type: "logs", name });

const Host = defineComponent({
  props: {
    streams: { type: Array as PropType<IssueStream[]>, required: true },
    window: { type: Object as PropType<IssueWindow>, required: true },
  },
  setup(props, { expose }) {
    expose(
      useAoVolumeSeries(
        () => props.streams,
        () => props.window,
      ),
    );
    return () => null;
  },
});
type HostApi = ReturnType<typeof useAoVolumeSeries>;

const originalOrg = store.state.selectedOrganization;
let wrappers: ReturnType<typeof mount>[] = [];

const mountHost = (streams: IssueStream[], window: IssueWindow) => {
  const w = mount(Host, { props: { streams, window }, global: { plugins: [store] } });
  wrappers.push(w);
  return w.vm as unknown as HostApi;
};

const answerFor = (ids: string[]) => ({
  data: {
    series: ids.map((id) => {
      const [stream_type, stream_name] = id.split("/");
      return { stream_type, stream_name, status: "volume" };
    }),
    denied: [],
  },
});

describe("useAoVolumeSeries", () => {
  beforeEach(() => {
    vol.streams.mockReset();
    vol.streams.mockImplementation(async (_org: string, ids: string[]) => answerFor(ids));
    queryClient.clear();
    store.commit("setSelectedOrganization", { ...originalOrg, identifier: "demo-org" });
  });

  afterEach(() => {
    for (const w of wrappers) w.unmount();
    wrappers = [];
    store.commit("setSelectedOrganization", originalOrg);
  });

  it("cards on one window share requests of at most 50 ids, and each other window gets its own", async () => {
    const names = Array.from({ length: 51 }, (_, i) => `s${i}`);
    for (const n of names) mountHost([stream(n)], A);
    mountHost([stream("s0")], B);
    await flushPromises();
    const us = (ms: number) => ms * 1000;
    expect(vol.streams.mock.calls).toEqual([
      ["demo-org", names.slice(0, 50).map((n) => `logs/${n}`), us(A.startMs), us(A.endMs)],
      ["demo-org", ["logs/s50"], us(A.startMs), us(A.endMs)],
      ["demo-org", ["logs/s0"], us(B.startMs), us(B.endMs)],
    ]);
  });

  it("a stream that fails a shared request fails only its own card, and a card's retry asks alone", async () => {
    const broken = new Set(["logs/a2", "logs/b1"]);
    vol.streams.mockImplementation(async (_org: string, ids: string[]) => {
      if (ids.some((id) => broken.has(id))) throw { response: { status: 500 } };
      return answerFor(ids);
    });
    const a1 = mountHost([stream("a1")], A);
    const a2 = mountHost([stream("a2")], A);
    const b1 = mountHost([stream("b1")], B);
    await flushPromises();
    expect(vol.streams.mock.calls.map((c) => c[1])).toEqual([
      ["logs/a1", "logs/a2"],
      ["logs/b1"],
      ["logs/a1"],
      ["logs/a2"],
    ]);
    expect(a1.stateOf(stream("a1")).kind).toBe("volume");
    expect(a2.stateOf(stream("a2")).kind).toBe("failed");
    expect(b1.stateOf(stream("b1")).kind).toBe("failed");
    broken.delete("logs/b1");
    b1.retry();
    await flushPromises();
    expect(vol.streams).toHaveBeenCalledTimes(5);
    expect(vol.streams.mock.calls[4][1]).toEqual(["logs/b1"]);
    expect(b1.stateOf(stream("b1")).kind).toBe("volume");
    expect(a1.stateOf(stream("a1")).kind).toBe("volume");
    expect(a2.stateOf(stream("a2")).kind).toBe("failed");
  });
});
