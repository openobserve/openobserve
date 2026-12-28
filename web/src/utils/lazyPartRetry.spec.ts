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
import { onBeforeAppReload } from "./beforeAppReload";
import { lazyPartRetry } from "./lazyPartRetry";

describe("lazyPartRetry", () => {
  const reload = vi.fn();
  const original = window.location;
  beforeEach(() => {
    reload.mockClear();
    Object.defineProperty(window, "location", { configurable: true, value: { reload } });
  });
  afterEach(() => {
    Object.defineProperty(window, "location", { configurable: true, value: original });
    vi.restoreAllMocks();
  });

  it("keeps the page on a first failure, and reloads it when the same part fails after Retry", async () => {
    const saved = vi.fn(async () => {
      expect(reload).not.toHaveBeenCalled();
    });
    const stopSaving = onBeforeAppReload(saved);
    const parts = lazyPartRetry();
    parts.failed("chart");
    expect(reload).not.toHaveBeenCalled();
    parts.retry("chart");
    parts.failed("banner");
    expect(reload).not.toHaveBeenCalled();
    parts.failed("chart");
    await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
    // The page kept the user's unsaved text before it went away.
    expect(saved).toHaveBeenCalledTimes(1);
    stopSaving();
    // One Retry, one reload.
    parts.failed("chart");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("stays on the page while the browser is offline", async () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const parts = lazyPartRetry();
    parts.retry("chart");
    parts.failed("chart");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(reload).not.toHaveBeenCalled();
  });
});
