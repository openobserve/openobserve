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
import { whenPageSettled } from "@/utils/whenPageSettled";

describe("whenPageSettled", () => {
  let requestDone: () => void;
  const disconnect = vi.fn();

  beforeEach(() => {
    vi.useFakeTimers();
    disconnect.mockClear();
    vi.stubGlobal(
      "PerformanceObserver",
      class {
        constructor(callback: () => void) {
          requestDone = callback;
        }
        observe() {}
        disconnect = disconnect;
      },
    );
    vi.stubGlobal("requestIdleCallback", (cb: () => void) => (cb(), 1));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("waits while requests keep finishing and runs once after they stop", () => {
    const task = vi.fn();
    whenPageSettled(task);
    for (let i = 0; i < 5; i++) {
      vi.advanceTimersByTime(1500);
      requestDone();
    }
    expect(task).not.toHaveBeenCalled();
    vi.advanceTimersByTime(2500);
    expect(task).toHaveBeenCalledTimes(1);
    expect(disconnect).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(60_000);
    expect(task).toHaveBeenCalledTimes(1);
  });

  it("stops waiting on a page that never goes quiet", () => {
    const task = vi.fn();
    whenPageSettled(task);
    for (let i = 0; i < 31; i++) {
      vi.advanceTimersByTime(1000);
      requestDone();
    }
    expect(task).toHaveBeenCalledTimes(1);
  });

  it.each(["PerformanceObserver", "requestIdleCallback"])("runs without %s", (missing) => {
    vi.stubGlobal(missing, undefined);
    const task = vi.fn();
    whenPageSettled(task);
    vi.advanceTimersByTime(2500);
    expect(task).toHaveBeenCalledTimes(1);
  });
});
