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

const { labelValues } = vi.hoisted(() => ({ labelValues: vi.fn() }));
vi.mock("@/services/metrics", () => ({ default: { labelValues } }));

import {
  loadMetricNamesInWindow,
  STATS_LAG_SECONDS,
  widenMetricNamesWindow,
} from "./metricNamesInWindow";

const END = 1_794_552_452;
const window = { org_identifier: "org1", start_time: END - 3600, end_time: END };
const ok = (names: unknown[]) => ({ data: { status: "success", data: names } });

describe("widenMetricNamesWindow", () => {
  it("moves the start back by the lag and never the end", () => {
    expect(widenMetricNamesWindow(window, { startLagSeconds: 1800 })).toEqual({
      ...window,
      start_time: END - 3600 - 1800,
    });
  });

  it("moves the start back to at least the lookback before the end", () => {
    const month = 30 * 24 * 3600;
    expect(widenMetricNamesWindow(window, { minLookbackSeconds: month }).start_time).toBe(
      END - month,
    );
  });

  it("keeps a start already earlier than the lookback", () => {
    const early = { ...window, start_time: END - 90 * 24 * 3600 };
    expect(widenMetricNamesWindow(early, { minLookbackSeconds: 30 * 24 * 3600 })).toEqual(early);
  });

  it("leaves the window alone without a lag", () => {
    expect(widenMetricNamesWindow(window, {})).toEqual(window);
  });
});

describe("loadMetricNamesInWindow", () => {
  beforeEach(() => {
    labelValues.mockReset();
  });

  it("asks the __name__ values once, over the widened window, and hands back the names", async () => {
    labelValues.mockResolvedValue(ok(["up", "http_requests_total"]));
    const signal = new AbortController().signal;

    const names = await loadMetricNamesInWindow(
      { ...window, signal },
      { startLagSeconds: STATS_LAG_SECONDS },
    );

    expect(names).toEqual(["up", "http_requests_total"]);
    expect(labelValues).toHaveBeenCalledTimes(1);
    expect(labelValues).toHaveBeenCalledWith({
      org_identifier: "org1",
      label: "__name__",
      start_time: END - 3600 - STATS_LAG_SECONDS,
      end_time: END,
      signal,
    });
  });

  it("is an empty list when the answer carries no data", async () => {
    labelValues.mockResolvedValue({ data: { status: "success" } });
    expect(await loadMetricNamesInWindow(window)).toEqual([]);
  });

  it("throws the backend's message for a non-success answer", async () => {
    labelValues.mockResolvedValue({ data: { status: "error", error: "bad matcher" } });
    await expect(loadMetricNamesInWindow(window)).rejects.toThrow("bad matcher");
  });

  it("lets a failed request reject", async () => {
    labelValues.mockRejectedValue(new Error("502"));
    await expect(loadMetricNamesInWindow(window)).rejects.toThrow("502");
  });
});
