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
import { ref } from "vue";

const { labelValues } = vi.hoisted(() => ({ labelValues: vi.fn() }));
vi.mock("@/services/metrics", () => ({ default: { labelValues } }));

import {
  DATA_NAMES_DEBOUNCE_MS,
  DATA_NAMES_TIMEOUT_MS,
  useMetricDataNames,
} from "./useMetricDataNames";

interface Call {
  signal: AbortSignal;
  resolve: (names: string[]) => void;
  reject: (error: unknown) => void;
}

describe("useMetricDataNames", () => {
  let calls: Call[] = [];
  let enabled = true;
  let range = { start_time: 1_000_000_000_000, end_time: 2_000_000_000_000 };
  const org = ref("org1");

  const make = () => useMetricDataNames({ org, range: () => range, enabled: () => enabled });
  const settle = async () => {
    await vi.advanceTimersByTimeAsync(DATA_NAMES_DEBOUNCE_MS);
  };

  beforeEach(() => {
    vi.useFakeTimers();
    calls = [];
    enabled = true;
    range = { start_time: 1_000_000_000_000, end_time: 2_000_000_000_000 };
    org.value = "org1";
    labelValues.mockReset();
    labelValues.mockImplementation(
      (args: { signal: AbortSignal }) =>
        new Promise((resolve, reject) => {
          args.signal.addEventListener("abort", () => reject(new Error("canceled")));
          calls.push({
            signal: args.signal,
            resolve: (names) => resolve({ data: { status: "success", data: names } }),
            reject,
          });
        }),
    );
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("asks once after the debounce however many times it is scheduled", async () => {
    const dataNames = make();
    dataNames.schedule();
    dataNames.schedule();
    dataNames.schedule();
    expect(calls).toHaveLength(0);

    await settle();
    expect(calls).toHaveLength(1);
    expect(dataNames.status.value).toBe("pending");

    calls[0].resolve(["a", "b"]);
    await vi.advanceTimersByTimeAsync(0);
    expect(dataNames.status.value).toBe("ready");
    expect([...dataNames.names.value!]).toEqual(["a", "b"]);
  });

  it("gives up on a request that hangs, and reads as failed rather than counting forever", async () => {
    const dataNames = make();
    dataNames.schedule();
    await settle();

    await vi.advanceTimersByTimeAsync(DATA_NAMES_TIMEOUT_MS);
    expect(calls[0].signal.aborted).toBe(true);
    expect(dataNames.status.value).toBe("failed");
    expect(dataNames.names.value).toBeNull();
  });

  it("a request replaced by a newer window leaves no state behind", async () => {
    const dataNames = make();
    dataNames.schedule();
    await settle();
    dataNames.reset();
    await vi.advanceTimersByTimeAsync(0);

    expect(calls[0].signal.aborted).toBe(true);
    expect(dataNames.status.value).toBe("idle");
  });

  it("a refresh that fails reads as failed, never as the old answer shown as current", async () => {
    const dataNames = make();
    dataNames.schedule();
    await settle();
    calls[0].resolve(["a"]);
    await vi.advanceTimersByTimeAsync(0);

    dataNames.schedule({ force: true });
    await settle();
    expect(dataNames.status.value).toBe("ready");
    calls[1].reject(new Error("502"));
    await vi.advanceTimersByTimeAsync(0);
    expect(dataNames.status.value).toBe("failed");
    expect(dataNames.names.value).toBeNull();
  });

  it("answers a window it has seen from memory, and a different org is a different window", async () => {
    const dataNames = make();
    dataNames.schedule();
    await settle();
    calls[0].resolve(["a"]);
    await vi.advanceTimersByTimeAsync(0);

    dataNames.reset();
    dataNames.schedule();
    await settle();
    expect(calls).toHaveLength(1);
    expect(dataNames.status.value).toBe("ready");

    org.value = "org2";
    dataNames.reset();
    dataNames.schedule();
    await settle();
    expect(calls).toHaveLength(2);
  });

  it("does not ask before the grid has a window, and stays waiting rather than failed", async () => {
    range = { start_time: 0, end_time: 0 };
    const dataNames = make();
    dataNames.schedule();
    await settle();
    expect(calls).toHaveLength(0);
    expect(dataNames.status.value).toBe("idle");
  });

  it("stays silent while disabled, and cancel drops what is in flight", async () => {
    const dataNames = make();
    enabled = false;
    dataNames.schedule();
    await settle();
    expect(calls).toHaveLength(0);

    enabled = true;
    dataNames.schedule();
    await settle();
    dataNames.cancel();
    expect(calls[0].signal.aborted).toBe(true);
    expect(dataNames.status.value).toBe("idle");
  });
});
