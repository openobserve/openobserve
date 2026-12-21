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

import { flushPromises } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { effectScope } from "vue";

import { useDbmServerColumns } from "@/composables/dbm/useDbmServerColumns";
import { queryClient } from "@/composables/query/queryClient";
import streamService from "@/services/stream";
import { axiosReply, deferredReply } from "@/test/unit/helpers/mockService";

vi.mock("@/services/stream", () => ({
  default: { schema: vi.fn() },
}));

const service = vi.mocked(streamService);

const fields = (...names: string[]) => names.map((name) => ({ name, type: "Utf8" }));

describe("useDbmServerColumns", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("reads the user-defined schema's names over the full schema's, as a quiet request", async () => {
    service.schema.mockResolvedValue(
      axiosReply({
        schema: fields("_timestamp", "o2_dbm_kind", "o2_dbm_calls"),
        uds_schema: fields("o2_dbm_kind"),
      }),
    );
    const { columns, load } = useDbmServerColumns();

    await load("org1");

    expect([...columns.value!]).toEqual(["o2_dbm_kind"]);
    expect(service.schema).toHaveBeenCalledWith("org1", "_o2_dbm_server", "logs", {
      silentForbidden: true,
    });
  });

  it("reads the full schema's names when the user-defined schema is empty", async () => {
    service.schema.mockResolvedValue(
      axiosReply({ schema: fields("o2_dbm_kind", "o2_dbm_calls"), uds_schema: [] }),
    );
    const { columns, load } = useDbmServerColumns();

    await load("org1");

    expect([...columns.value!]).toEqual(["o2_dbm_kind", "o2_dbm_calls"]);
  });

  it("holds an empty field list as unknown", async () => {
    service.schema.mockResolvedValue(axiosReply({ schema: [] }));
    const { columns, settled, load } = useDbmServerColumns();

    await load("org1");

    expect(columns.value).toBeNull();
    expect(settled.value).toBe(true);
  });

  it("holds a rejected first read as unknown, without rejecting the load that asked", async () => {
    service.schema.mockRejectedValue({ response: { status: 403 } });
    const { columns, settled, load } = useDbmServerColumns();

    await expect(load("org1")).resolves.toBeUndefined();

    expect(columns.value).toBeNull();
    expect(settled.value).toBe(true);
  });

  it("keeps the last known set when a later read is rejected", async () => {
    service.schema
      .mockResolvedValueOnce(axiosReply({ schema: fields("o2_dbm_kind") }))
      .mockRejectedValueOnce({ response: { status: 503 } });
    const { columns, expire, load } = useDbmServerColumns();

    await load("org1");
    await expire("org1");
    await expect(load("org1")).resolves.toBeUndefined();

    expect(service.schema).toHaveBeenCalledTimes(2);
    expect([...(columns.value ?? [])]).toEqual(["o2_dbm_kind"]);
  });

  it("answers a later load from the cache, and asks the server again once expired", async () => {
    service.schema
      .mockResolvedValueOnce(axiosReply({ schema: fields("o2_dbm_kind") }))
      .mockResolvedValueOnce(axiosReply({ schema: fields("o2_dbm_kind", "o2_dbm_calls") }));
    const { columns, expire, load } = useDbmServerColumns();

    await load("org1");
    await load("org1");
    expect(service.schema).toHaveBeenCalledTimes(1);

    await expire("org1");
    await load("org1");
    expect(service.schema).toHaveBeenCalledTimes(2);
    expect(columns.value!.has("o2_dbm_calls")).toBe(true);
  });

  it("is unsettled until the first read lands, then keeps the last set while a newer read is out", async () => {
    const first = deferredReply();
    const second = deferredReply();
    service.schema.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const { columns, settled, expire, load } = useDbmServerColumns();

    const firstLoad = load("org1");
    await flushPromises();
    expect(settled.value).toBe(false);
    first.answer({ schema: fields("o2_dbm_kind") });
    await firstLoad;
    expect(settled.value).toBe(true);

    await expire("org1");
    const secondLoad = load("org1");
    await flushPromises();
    expect([...columns.value!]).toEqual(["o2_dbm_kind"]);
    second.answer({ schema: fields("o2_dbm_calls") });
    await secondLoad;
    expect([...columns.value!]).toEqual(["o2_dbm_calls"]);
  });

  // setupTests turns retries off for every query, so a fetch count cannot show the opt-out; the call can.
  it("sends the read without the app's retries", async () => {
    service.schema.mockResolvedValue(axiosReply({ schema: fields("o2_dbm_kind") }));
    const fetchSpy = vi.spyOn(queryClient, "fetchQuery");
    const { load } = useDbmServerColumns();

    await load("org1");

    expect(fetchSpy).toHaveBeenCalledWith(expect.objectContaining({ retry: false }));
    fetchSpy.mockRestore();
  });
});

describe("useDbmServerColumns, the bound on the first read", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("opens the gate 1,000 ms after the first read started, columns unknown, when no read answers", async () => {
    service.schema.mockReturnValue(deferredReply().promise);
    const { columns, settled, load } = useDbmServerColumns();

    void load("org1");
    await vi.advanceTimersByTimeAsync(600);
    // A later load joins the open read and must not move the bound.
    void load("org1");
    await vi.advanceTimersByTimeAsync(399);
    expect(settled.value).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(settled.value).toBe(true);
    expect(columns.value).toBeNull();
    expect(service.schema).toHaveBeenCalledTimes(1);
  });

  it("still sets the columns when the read lands after the bound", async () => {
    const late = deferredReply();
    service.schema.mockReturnValue(late.promise);
    const { columns, settled, load } = useDbmServerColumns();

    const pending = load("org1");
    await vi.advanceTimersByTimeAsync(1000);
    expect(settled.value).toBe(true);
    expect(columns.value).toBeNull();

    late.answer({ schema: fields("o2_dbm_kind") });
    await pending;
    expect([...columns.value!]).toEqual(["o2_dbm_kind"]);
  });

  it("opens the gate as soon as the read lands, drops the bound's timer, and changes nothing at 1,000 ms", async () => {
    const early = deferredReply();
    service.schema.mockReturnValue(early.promise);
    const { columns, settled, load } = useDbmServerColumns();

    const pending = load("org1");
    await vi.advanceTimersByTimeAsync(400);
    expect(settled.value).toBe(false);
    const timersWhileOpen = vi.getTimerCount();

    early.answer({ schema: fields("o2_dbm_kind") });
    await pending;
    expect(settled.value).toBe(true);
    // The query client keeps its own cache timer across the landing, so the one that goes is the bound's.
    expect(vi.getTimerCount()).toBe(timersWhileOpen - 1);
    const landed = columns.value;

    await vi.advanceTimersByTimeAsync(1000);
    expect(settled.value).toBe(true);
    expect(columns.value).toBe(landed);
  });

  it("drops the bound's timer when the owning scope is disposed", async () => {
    service.schema.mockReturnValue(deferredReply().promise);
    const scope = effectScope();
    const { settled, load } = scope.run(() => useDbmServerColumns())!;

    void load("org1");
    await vi.advanceTimersByTimeAsync(400);
    const timersWhileOpen = vi.getTimerCount();

    scope.stop();
    expect(vi.getTimerCount()).toBe(timersWhileOpen - 1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(settled.value).toBe(false);
  });
});
