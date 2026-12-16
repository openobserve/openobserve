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
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import store from "@/test/unit/helpers/store";
import {
  lastChange,
  mountPicker,
  warmRangeInput,
  type Picker,
} from "@/test/unit/helpers/dateTimePicker";

const toastMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/feedback/Toast/useToast", () => ({ toast: toastMock }));

const NOW = new Date("2026-10-08T03:00:00Z");
const LIMIT_MSG = "Selected range exceeds the 1-hour limit. Start time was adjusted to fit.";

describe("DateTime relative range cut by the stream's query limit", () => {
  let wrapper: Picker | null = null;

  const create = (props: Record<string, unknown> = {}) => {
    wrapper = mountPicker({ autoApply: true, ...props });
    return wrapper;
  };

  const warnings = () => toastMock.mock.calls.filter(([opts]) => opts.variant === "warning");

  beforeAll(warmRangeInput);

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
    vi.setSystemTime(NOW);
    store.state.timezone = "UTC";
    store.state.savedViewFlag = false;
    localStorage.clear();
    toastMock.mockReset();
  });

  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
    document.body.innerHTML = "";
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("warns once with the limit message when a limit arrives under a longer relative range", async () => {
    create({ queryRangeRestrictionInHour: 0, defaultRelativeTime: "6h" });
    await flushPromises();
    toastMock.mockReset();

    await wrapper!.setProps({ queryRangeRestrictionInHour: 1 });
    await flushPromises();

    expect(lastChange(wrapper!).relativeTimePeriod).toBe("1h");
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0][0].message).toBe(LIMIT_MSG);
  });

  it("warns when the page opens on a relative range longer than the limit", async () => {
    create({ queryRangeRestrictionInHour: 1, defaultRelativeTime: "6h" });
    await flushPromises();

    expect(lastChange(wrapper!).relativeTimePeriod).toBe("1h");
    expect(warnings()).toHaveLength(1);
  });

  it("warns when a unit the limit refuses falls back to a smaller one", async () => {
    create({ queryRangeRestrictionInHour: 0, defaultRelativeTime: "1d" });
    await flushPromises();
    toastMock.mockReset();

    await wrapper!.setProps({ queryRangeRestrictionInHour: 1 });
    await flushPromises();

    expect(lastChange(wrapper!).relativeTimePeriod).toBe("1h");
    expect(warnings()).toHaveLength(1);
  });

  it("warns when a calendar range is cut to the largest window the limit allows", async () => {
    create({ queryRangeRestrictionInHour: 0, defaultRelativeTime: "calendar:month:-1" });
    await flushPromises();
    toastMock.mockReset();

    await wrapper!.setProps({ queryRangeRestrictionInHour: 72 });
    await flushPromises();

    expect(lastChange(wrapper!).relativeTimePeriod).toBe("3d");
    expect(warnings()).toHaveLength(1);
  });

  it("warns when a calendar range is dropped because no window fits the limit", async () => {
    create({ queryRangeRestrictionInHour: 0, defaultRelativeTime: "calendar:month:-1" });
    await flushPromises();
    toastMock.mockReset();

    await wrapper!.setProps({ queryRangeRestrictionInHour: 0.0001 });
    await flushPromises();

    expect(wrapper!.vm.relativePeriodsSelect).toHaveLength(0);
    expect(wrapper!.vm.calendarToken).toBeNull();
    expect(warnings()).toHaveLength(1);
  });

  it("leaves the notice to the host when it moved the range itself before the limit landed", async () => {
    create({ queryRangeRestrictionInHour: 0, defaultRelativeTime: "6h" });
    await flushPromises();
    toastMock.mockReset();

    wrapper!.vm.setRelativeTime("1h");
    await wrapper!.setProps({ queryRangeRestrictionInHour: 1 });
    await flushPromises();

    expect(toastMock).not.toHaveBeenCalled();
  });

  it("stays quiet when the relative range already fits the limit", async () => {
    create({ queryRangeRestrictionInHour: 0, defaultRelativeTime: "15m" });
    await flushPromises();

    await wrapper!.setProps({ queryRangeRestrictionInHour: 1 });
    await flushPromises();

    expect(lastChange(wrapper!).relativeTimePeriod).toBe("15m");
    expect(toastMock).not.toHaveBeenCalled();
  });

  it("stays quiet when there is no limit", async () => {
    create({ queryRangeRestrictionInHour: 0, defaultRelativeTime: "6h" });
    await flushPromises();

    expect(toastMock).not.toHaveBeenCalled();
  });

  it("names the limit in hours, whatever the unit the range was cut to", async () => {
    create({ queryRangeRestrictionInHour: 0, defaultRelativeTime: "3d" });
    await flushPromises();
    toastMock.mockReset();

    await wrapper!.setProps({ queryRangeRestrictionInHour: 36 });
    await flushPromises();

    expect(lastChange(wrapper!).relativeTimePeriod).toBe("1d");
    expect(warnings()[0][0].message).toBe(
      "Selected range exceeds the 36-hour limit. Start time was adjusted to fit.",
    );
  });
});
