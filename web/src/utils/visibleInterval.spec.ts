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
import { setVisibleInterval } from "./visibleInterval";

let visibility: DocumentVisibilityState = "visible";
const show = (state: DocumentVisibilityState) => {
  visibility = state;
  document.dispatchEvent(new Event("visibilitychange"));
};

describe("setVisibleInterval", () => {
  let stop: () => void;
  const tick = vi.fn();

  beforeEach(() => {
    vi.useFakeTimers();
    tick.mockReset();
    visibility = "visible";
    vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
    stop = setVisibleInterval(tick, 1000);
  });

  afterEach(() => {
    stop();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("ticks on schedule while the tab is visible", () => {
    vi.advanceTimersByTime(3000);
    expect(tick).toHaveBeenCalledTimes(3);
  });

  it("runs one catch-up for any number of ticks missed while hidden, then a full interval later", () => {
    show("hidden");
    vi.advanceTimersByTime(5900);
    expect(tick).not.toHaveBeenCalled();

    show("visible");
    expect(tick).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(999);
    expect(tick).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(tick).toHaveBeenCalledTimes(2);
  });

  it("runs no catch-up when no tick was missed", () => {
    show("hidden");
    show("visible");
    expect(tick).not.toHaveBeenCalled();
  });

  it("stops for good, even with a missed tick pending", () => {
    show("hidden");
    vi.advanceTimersByTime(1000);
    stop();
    show("visible");
    vi.advanceTimersByTime(5000);
    expect(tick).not.toHaveBeenCalled();
  });
});
