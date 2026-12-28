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
import { flushPromises, mount } from "@vue/test-utils";
import { nextTick, ref, type Ref } from "vue";
import { StreamSearchError } from "@/plugins/correlation/correlationStream";
import type { LogSearch, TimeRange } from "./logSearch";
import type { StreamColumns } from "./telemetryScope";
import { useLogVolume } from "./useLogVolume";

const search = vi.hoisted(() => vi.fn());
vi.mock("@/plugins/correlation/correlationStream", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/plugins/correlation/correlationStream")>()),
  streamTraceRows: search,
}));

const MIN = 60_000_000;
const START = Date.UTC(2026, 11, 9, 18, 0) * 1000;
const text = [{ name: "level", type: "Utf8" }];

const start = (given: { streams?: string[]; columns?: StreamColumns; pending?: boolean } = {}) => {
  const range: Ref<TimeRange> = ref({ startTime: START, endTime: START + 60 * MIN });
  const pending = ref(given.pending ?? false);
  let volume!: ReturnType<typeof useLogVolume>;
  const wrapper = mount({
    setup() {
      volume = useLogVolume({
        org: ref("acme"),
        searches: ref<LogSearch[]>(
          (given.streams ?? ["app", "web"]).map((stream) => ({ stream, where: "" })),
        ),
        range,
        columns: ref(given.columns ?? new Map()) as Ref<StreamColumns>,
        columnsPending: pending,
        timestampColumn: ref("_timestamp"),
      });
      return () => null;
    },
  });
  return { volume, range, pending, wrapper };
};
const total = (volume: ReturnType<typeof useLogVolume>) =>
  volume.bars.reduce((sum, bar) => sum + bar.lines, 0);

describe("useLogVolume", () => {
  beforeEach(() => {
    search.mockReset();
    search.mockResolvedValue([{ zo_key: "2026-12-09T18:05:00", zo_cnt: 3 }]);
  });

  it("adds the streams up over the whole range", async () => {
    const { volume } = start();
    expect(volume.loading).toBe(true);
    await flushPromises();
    expect(volume.loading).toBe(false);
    expect(total(volume)).toBe(6);
    expect(search).toHaveBeenCalledTimes(2);
    expect(search.mock.calls[0][0]).toMatchObject({
      org: "acme",
      streamType: "logs",
      startTime: START,
      endTime: START + 60 * MIN,
    });
  });

  it("waits for the streams' fields before it counts", async () => {
    const { volume, pending } = start({ pending: true });
    await flushPromises();
    expect(volume.loading).toBe(true);
    expect(search).not.toHaveBeenCalled();
    pending.value = false;
    await flushPromises();
    expect(total(volume)).toBe(6);
  });

  it("says in how many streams errors can be told apart", () => {
    expect(start().volume.errorsKnown).toBe("none");
    expect(start({ columns: new Map([["app", text]]) }).volume.errorsKnown).toBe("some");
    const both = new Map([
      ["app", text],
      ["web", text],
    ]);
    expect(start({ columns: both }).volume.errorsKnown).toBe("all");
  });

  it("names the streams it couldn't count when others answered", async () => {
    search.mockRejectedValueOnce(new Error("boom"));
    const { volume } = start();
    await flushPromises();
    expect(volume.failed).toEqual(["app"]);
    expect(volume.error).toBeNull();
    expect(total(volume)).toBe(3);
  });

  it("fails when no stream answered, and counts again on retry", async () => {
    search.mockRejectedValueOnce(new Error("boom"));
    const { volume } = start({ streams: ["app"] });
    await flushPromises();
    expect(volume.error).toBeTruthy();
    expect(volume.refused).toBe(false);
    volume.retry();
    await flushPromises();
    expect(volume.error).toBeNull();
    expect(total(volume)).toBe(3);
  });

  it("tells a refusal from a failure", async () => {
    search.mockRejectedValue(new StreamSearchError({ status: 403 }));
    const { volume } = start();
    await flushPromises();
    expect(volume.refused).toBe(true);
  });

  it("is not loading when there is no stream to count", async () => {
    const { volume } = start({ streams: [] });
    await flushPromises();
    expect(search).not.toHaveBeenCalled();
    expect(volume.loading).toBe(false);
  });

  it("stops a running count when the range changes or the tab closes", async () => {
    search.mockReturnValue(new Promise(() => undefined));
    const { range, wrapper } = start({ streams: ["app"] });
    await flushPromises();
    const first: AbortSignal = search.mock.calls[0][0].signal;
    range.value = { startTime: START, endTime: START + 30 * MIN };
    await nextTick();
    await flushPromises();
    expect(first.aborted).toBe(true);
    const second: AbortSignal = search.mock.calls[1][0].signal;
    expect(second.aborted).toBe(false);
    wrapper.unmount();
    expect(second.aborted).toBe(true);
  });
});
