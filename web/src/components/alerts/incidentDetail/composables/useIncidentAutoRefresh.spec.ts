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

import { effectScope, type EffectScope } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { INCIDENT_REFRESH_MS, useIncidentAutoRefresh } from "./useIncidentAutoRefresh";

describe("useIncidentAutoRefresh", () => {
  let scope: EffectScope;
  let hidden = false;
  let live = true;
  const refresh = vi.fn();
  const comeBack = () => document.dispatchEvent(new Event("visibilitychange"));

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
    hidden = false;
    live = true;
    refresh.mockReset().mockResolvedValue(undefined);
    scope = effectScope();
    scope.run(() => useIncidentAutoRefresh(() => live, refresh));
  });
  afterEach(() => {
    scope.stop();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("refreshes on a timer only while the incident is live, and stops with the page", async () => {
    await vi.advanceTimersByTimeAsync(INCIDENT_REFRESH_MS * 2);
    expect(refresh).toHaveBeenCalledTimes(2);
    live = false;
    await vi.advanceTimersByTimeAsync(INCIDENT_REFRESH_MS);
    expect(refresh).toHaveBeenCalledTimes(2);
    live = true;
    scope.stop();
    await vi.advanceTimersByTimeAsync(INCIDENT_REFRESH_MS);
    comeBack();
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it("rests while the browser tab is hidden and catches up on return, also when resolved", async () => {
    hidden = true;
    await vi.advanceTimersByTimeAsync(INCIDENT_REFRESH_MS * 3);
    expect(refresh).not.toHaveBeenCalled();
    hidden = false;
    live = false;
    comeBack();
    expect(refresh).toHaveBeenCalledTimes(1);
    comeBack();
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("never runs two at once", async () => {
    refresh.mockReturnValue(new Promise(() => {}));
    await vi.advanceTimersByTimeAsync(INCIDENT_REFRESH_MS * 3);
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});
