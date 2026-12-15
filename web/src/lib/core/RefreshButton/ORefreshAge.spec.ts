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
import { mount } from "@vue/test-utils";
import ORefreshAge from "./ORefreshAge.vue";

describe("ORefreshAge", () => {
  beforeEach(() => vi.useFakeTimers({ now: 1_000_000 }));
  afterEach(() => vi.useRealTimers());

  it("shows the age with a fresh dot, and greys the dot while loading", async () => {
    const w = mount(ORefreshAge, { props: { lastRunAt: 1_000_000 - 8_000 } });
    expect(w.text()).toContain("8s ago");
    expect(w.find(".bg-refresh-dot-fresh").exists()).toBe(true);
    await w.setProps({ loading: true });
    expect(w.find(".bg-refresh-dot-idle").exists()).toBe(true);
  });

  it("ages on its own tick and resets when a new load lands", async () => {
    const w = mount(ORefreshAge, { props: { lastRunAt: 1_000_000 } });
    vi.advanceTimersByTime(60_000);
    await w.vm.$nextTick();
    expect(w.text()).toContain("1m ago");
    expect(w.find(".bg-refresh-dot-stale").exists()).toBe(true);
    await w.setProps({ lastRunAt: Date.now() });
    expect(w.text()).toContain("just now");
  });

  it("shows only an idle dot before the first load", () => {
    const w = mount(ORefreshAge);
    expect(w.text().trim()).toBe("");
    expect(w.find(".bg-refresh-dot-idle").exists()).toBe(true);
  });
});
