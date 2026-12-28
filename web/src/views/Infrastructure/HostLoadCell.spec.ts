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

import { afterEach, describe, expect, it } from "vitest";
import { mount, type VueWrapper } from "@vue/test-utils";
import HostLoadCell from "./HostLoadCell.vue";
import i18n from "@/locales";
import type { LoadTrend } from "./hostsLoadTrend";

const END = 1_700_000_100_000_000;

const trend = (points: Array<number | null>, latest: number, perCore = true): LoadTrend => ({
  perCore,
  points,
  latest,
  peak: 1.95,
  peakUs: END - 5 * 60_000_000,
});

let wrapper: VueWrapper<any>;

const render = (row = {}, props: Record<string, unknown> = {}, stubTip = true) => {
  wrapper = mount(HostLoadCell, {
    props: {
      row: {
        host_name: "web-01",
        status: "ACTIVE",
        load: 6.32,
        loadPerCore: 0.79,
        lastSeenUs: END,
        ...row,
      } as any,
      trend: null,
      trendState: "idle",
      loadFailed: false,
      endUs: END,
      timezone: "UTC",
      ...props,
    } as any,
    global: {
      plugins: [i18n],
      stubs: {
        OTooltip: stubTip && {
          name: "OTooltip",
          props: ["content"],
          template: "<i data-test='tip'>{{ content }}<slot name='content' /></i>",
        },
      },
    },
  });
  return wrapper;
};

const value = () => wrapper.find('[data-test="hosts-load-value-web-01"]');
const bars = () => wrapper.findComponent({ name: "OSparkline" });
const tip = () => wrapper.find("[data-test='tip']");

describe("HostLoadCell", () => {
  afterEach(() => wrapper?.unmount());

  it("shows Load 15m per core, and no bars, until the trend arrives", () => {
    render({}, { trendState: "loading" });
    expect(value().text()).toBe("0.79/core");
    expect(bars().exists()).toBe(false);
    expect(tip().exists()).toBe(false);
  });

  it("shows the raw Load 15m number when the per-core value is unknown", () => {
    render({ loadPerCore: null }, { trendState: "loading" });
    expect(value().text()).toBe("6.32");
  });

  it("swaps in the bars, on the shared scale, and the newest value", () => {
    const points = [0.4, null, 0.42];
    render({}, { trend: trend(points, 0.42), trendState: "ready" });
    expect(value().text()).toBe("0.42/core");
    expect(bars().props()).toMatchObject({ points, shape: "bar", max: 2, tone: "default" });
    const text = tip().text();
    expect(text).toContain("Peak 1.95 at 22:10");
    expect(text).toContain("now 0.42");
    expect(text).toContain("22:01");
    expect(text).toContain("22:15");
    expect(text).toContain("as much work as");
    expect(text).toContain("Load 15m per core");
  });

  it("claims nothing per core while the fleet is not proven to report raw load", () => {
    render(
      { loadPerCore: null, load: 0.6 },
      { trend: trend([1.2], 1.2, false), trendState: "ready" },
    );
    expect(value().text()).toBe("1.20");
    expect(value().classes()).not.toContain("text-status-warning-text");
    expect(bars().props("tone")).toBe("default");
    expect(tip().text()).toContain("Peak 1.95");
    expect(tip().text()).not.toMatch(/per core|as much work|Orange/);
  });

  it("opens the tooltip from the bars as well as from the number", () => {
    render({}, { trend: trend([0.4], 0.4), trendState: "ready" }, false);
    const trigger = bars().element.closest("[data-o-tooltip-trigger]");
    expect(trigger).not.toBeNull();
    expect(trigger!.contains(value().element)).toBe(true);
  });

  it("gives the tooltip's facts to a screen reader, without a tab stop", () => {
    render({}, { trend: trend([0.4], 0.4), trendState: "ready" }, false);
    expect(wrapper.find(".sr-only").text()).toContain("Peak 1.95 at 22:10");
    expect(wrapper.find("[tabindex]").exists()).toBe(false);
    wrapper.unmount();
    render({}, { trendState: "error" }, false);
    expect(wrapper.find(".sr-only").text()).toContain("Trend unavailable");
  });

  it.each([
    [0.99, false],
    [0.996, true],
    [1, true],
  ])("turns orange from 1.0 as printed: %s", (latest, orange) => {
    render({}, { trend: trend([latest], latest), trendState: "ready" });
    expect(value().classes().includes("text-status-warning-text")).toBe(orange);
    expect(bars().props("tone")).toBe(orange ? "warning" : "default");
  });

  it.each(["error", "ready"])(
    "says the trend is unavailable when it is %s without one",
    (state) => {
      render({}, { trendState: state });
      expect(value().text()).toBe("0.79/core");
      expect(tip().text()).toContain("Trend unavailable");
    },
  );

  it("shows a dash for a silent host even if older bars exist", () => {
    render(
      { status: "INACTIVE", load: null, loadPerCore: null },
      { trend: trend([0.4], 0.4), trendState: "ready" },
    );
    expect(value().text()).toBe("—");
    expect(bars().exists()).toBe(false);
  });

  const noLoad = { load: null, loadPerCore: null };
  const orange = { trend: trend([1.4], 1.4), trendState: "ready" };

  it.each([
    ["an unknown host, liveness down", { status: "UNKNOWN", lastSeenUs: END - 7 * 60_000_000 }],
    ["an unknown host just seen", { status: "UNKNOWN" }],
    ["an active host, last-seen down", { lastSeenUs: null }],
  ])("shows a dash, not old bars, without a current Load 15m: %s", (_label, row) => {
    render({ ...noLoad, ...row }, orange);
    expect(value().text()).toBe("—");
    expect(value().classes()).not.toContain("text-status-warning-text");
    expect(bars().exists()).toBe(false);
    expect(wrapper.text()).not.toContain("1.40");
  });

  // Without any Load 15m value nothing proves the fleet raw, so the trend is never per core.
  const failed = { trend: trend([1.4], 1.4, false), trendState: "ready", loadFailed: true };

  it("keeps a live host's bars, not per core, when the Load 15m query failed for all", () => {
    render(noLoad, failed);
    expect(value().text()).toBe("1.40");
    expect(value().classes()).not.toContain("text-status-warning-text");
    expect(bars().props("tone")).toBe("default");
    expect(tip().text()).toContain("Peak 1.95");
    expect(tip().text()).not.toMatch(/per core|as much work|Orange|couldn't be loaded/);
  });

  it.each([
    ["last-seen failed too", { lastSeenUs: null }, failed],
    ["the trend failed too", {}, { ...failed, trend: null, trendState: "error" }],
  ])("explains a live host's dash when Load 15m failed and %s", (_label, row, props) => {
    render({ ...noLoad, ...row }, props);
    expect(value().text()).toBe("—");
    expect(tip().text()).toContain("Load 15m couldn't be loaded");
    expect(wrapper.find(".sr-only").text()).toBe(tip().text());
  });

  it("advises no refresh while the trend that can fill the cell still loads", () => {
    render(noLoad, { loadFailed: true, trendState: "loading" });
    expect(value().text()).toBe("—");
    expect(tip().exists()).toBe(false);
    expect(wrapper.find(".sr-only").exists()).toBe(false);
  });

  it("does not blame a failed query for a silent host's dash", () => {
    render({ ...noLoad, status: "INACTIVE" }, failed);
    expect(value().text()).toBe("—");
    expect(tip().exists()).toBe(false);
  });

  it.each([
    ["seen too long ago", { status: "UNKNOWN", lastSeenUs: END - 7 * 60_000_000 }],
    ["never seen", { lastSeenUs: null }],
  ])("shows a dash when Load 15m failed and the host was %s", (_label, row) => {
    render({ ...noLoad, ...row }, failed);
    expect(value().text()).toBe("—");
    expect(bars().exists()).toBe(false);
  });

  it("explains the dash of an active host between two samples", () => {
    render(
      { load: null, loadPerCore: null, lastSeenUs: END - 7 * 60_000_000 },
      { trend: trend([0.4], 0.4), trendState: "ready" },
    );
    expect(value().text()).toBe("—");
    expect(tip().text()).toContain("No sample in the last 5 minutes");
  });
});
