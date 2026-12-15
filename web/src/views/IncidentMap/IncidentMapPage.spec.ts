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
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { defineComponent, h, reactive } from "vue";
import i18n from "@/locales";
import IncidentMapPage from "./IncidentMapPage.vue";

const route = reactive({ query: {} as Record<string, unknown> });
vi.mock("vue-router", () => ({
  useRoute: () => route,
  useRouter: () => ({ currentRoute: { value: { fullPath: "/incident-map" } } }),
}));

const US = 1_000_000;
const NOW = Date.UTC(2026, 11, 12, 9, 0, 0);
const refreshMap = vi.fn(() => Promise.resolve());

const MapStub = defineComponent({
  name: "IncidentMap",
  props: { timeRange: Object, focusIncidentId: { type: String, default: null } },
  emits: ["loaded"],
  setup(_props, { expose }) {
    expose({ refresh: refreshMap });
    return () => h("div", { "data-test": "map-stub" });
  },
});
const DateTimeStub = defineComponent({
  name: "DateTime",
  props: ["defaultType", "defaultRelativeTime", "defaultAbsoluteTime"],
  emits: ["on:date-change"],
  setup: () => () => h("div", { "data-test": "date-time-stub" }),
});

describe("IncidentMapPage", () => {
  let wrapper: VueWrapper<any>;

  const mountPage = () => {
    wrapper = mount(IncidentMapPage, {
      global: { plugins: [i18n], stubs: { IncidentMap: MapStub, DateTime: DateTimeStub } },
    });
    return wrapper;
  };
  const map = () => wrapper.findComponent({ name: "IncidentMap" });

  beforeEach(() => {
    route.query = {};
    refreshMap.mockClear();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("titles the page and draws the map over the last 15 minutes", () => {
    mountPage();

    expect(wrapper.text()).toContain("Incident Map");
    expect(map().props("timeRange")).toEqual({
      startTime: NOW * 1000 - 15 * 60 * US,
      endTime: NOW * 1000,
    });
    const picker = wrapper.findComponent({ name: "DateTime" });
    expect(picker.props()).toMatchObject({ defaultType: "relative", defaultRelativeTime: "15m" });
  });

  it("moves the map's window with its own time picker", async () => {
    mountPage();

    wrapper
      .findComponent({ name: "DateTime" })
      .vm.$emit("on:date-change", { startTime: 3 * US, endTime: 903 * US });
    await flushPromises();

    expect(map().props("timeRange")).toEqual({ startTime: 3 * US, endTime: 903 * US });
  });

  it("keeps the picker in the header's actions and refresh in its overflow, which is one menu on phones", () => {
    mountPage();

    const slots = wrapper.findComponent({ name: "OPageLayout" }).vm.$slots;
    expect(slots["actions-overflow"]).toBeTruthy();
    expect(slots.actions).toBeTruthy();
    const tests = (nodes: any[]): unknown[] =>
      nodes.flatMap((n) => [
        n?.props?.["data-test"],
        ...tests(Array.isArray(n?.children) ? n.children : []),
      ]);
    expect(tests((slots["actions-overflow"] as () => any[])())).toContain(
      "incident-map-page-refresh",
    );
    expect(tests((slots.actions as () => any[])())).not.toContain("incident-map-page-refresh");
  });

  it("refreshes the map from its refresh button", async () => {
    mountPage();

    await wrapper.get('[data-test="incident-map-page-refresh"]').trigger("click");

    expect(refreshMap).toHaveBeenCalledTimes(1);
  });

  it("moves a relative window up to now before it refreshes", async () => {
    mountPage();
    vi.setSystemTime(NOW + 10 * 60_000);

    await wrapper.get('[data-test="incident-map-page-refresh"]').trigger("click");

    const now = (NOW + 10 * 60_000) * 1000;
    expect(map().props("timeRange")).toEqual({ startTime: now - 15 * 60 * US, endTime: now });
    expect(refreshMap).toHaveBeenCalledTimes(1);
  });

  it("re-anchors the period the picker last chose, not the first one", async () => {
    mountPage();
    wrapper.findComponent({ name: "DateTime" }).vm.$emit("on:date-change", {
      startTime: 1 * US,
      endTime: 2 * US,
      valueType: "relative",
      relativeTimePeriod: "1h",
    });
    await flushPromises();
    vi.setSystemTime(NOW + 60_000);

    await wrapper.get('[data-test="incident-map-page-refresh"]').trigger("click");

    const now = (NOW + 60_000) * 1000;
    expect(map().props("timeRange")).toEqual({ startTime: now - 60 * 60 * US, endTime: now });
  });

  it("keeps an absolute window as picked on refresh", async () => {
    mountPage();
    wrapper.findComponent({ name: "DateTime" }).vm.$emit("on:date-change", {
      startTime: 3 * US,
      endTime: 903 * US,
      valueType: "absolute",
      relativeTimePeriod: null,
    });
    await flushPromises();

    await wrapper.get('[data-test="incident-map-page-refresh"]').trigger("click");

    expect(map().props("timeRange")).toEqual({ startTime: 3 * US, endTime: 903 * US });
    expect(refreshMap).toHaveBeenCalledTimes(1);
  });

  it("centres the map on the incident the link names", () => {
    route.query = { incident: "inc-7", org_identifier: "default" };
    mountPage();

    expect(map().props("focusIncidentId")).toBe("inc-7");
  });

  it("opens on the window a deep link carries, so the incident is inside the map", () => {
    route.query = { incident: "inc-7", from: String(3 * US), to: String(903 * US) };
    mountPage();

    const window = { startTime: 3 * US, endTime: 903 * US };
    expect(map().props("timeRange")).toEqual(window);
    const picker = wrapper.findComponent({ name: "DateTime" });
    expect(picker.props("defaultType")).toBe("absolute");
    expect(picker.props("defaultAbsoluteTime")).toEqual(window);
  });

  it("re-reads the window when a link on the same route changes from and to", async () => {
    route.query = { incident: "inc-7", from: String(3 * US), to: String(903 * US) };
    mountPage();

    route.query = { incident: "inc-7", from: String(5000 * US), to: String(5900 * US) };
    await flushPromises();

    const window = { startTime: 5000 * US, endTime: 5900 * US };
    expect(map().props("timeRange")).toEqual(window);
    expect(wrapper.findComponent({ name: "DateTime" }).props("defaultAbsoluteTime")).toEqual(
      window,
    );
  });

  it("keeps a window the user picked while only the incident changes", async () => {
    route.query = { incident: "a", from: String(3 * US), to: String(903 * US) };
    mountPage();
    wrapper
      .findComponent({ name: "DateTime" })
      .vm.$emit("on:date-change", { startTime: 7 * US, endTime: 9 * US });
    await flushPromises();

    route.query = { incident: "b", from: String(3 * US), to: String(903 * US) };
    await flushPromises();

    expect(map().props("timeRange")).toEqual({ startTime: 7 * US, endTime: 9 * US });
  });

  it("keeps a linked window as it is on refresh", async () => {
    route.query = { from: String(3 * US), to: String(903 * US) };
    mountPage();

    await wrapper.get('[data-test="incident-map-page-refresh"]').trigger("click");

    expect(map().props("timeRange")).toEqual({ startTime: 3 * US, endTime: 903 * US });
  });

  it.each([
    { from: "x", to: "y" },
    { from: String(9 * US) },
    { from: String(9 * US), to: String(3 * US) },
  ])("falls back to the last 15 minutes for the unusable window %j", (query) => {
    route.query = query;
    mountPage();

    expect(map().props("timeRange")).toEqual({
      startTime: NOW * 1000 - 15 * 60 * US,
      endTime: NOW * 1000,
    });
  });

  it("reads 'not yet refreshed' until the map has loaded, then stamps the load", async () => {
    mountPage();
    const button = () => wrapper.findComponent({ name: "ORefreshButton" });
    expect(button().props("lastRunAt")).toBeNull();

    map().vm.$emit("loaded");
    await flushPromises();

    expect(button().props("lastRunAt")).toBe(NOW);
  });

  it("centres on nothing without a usable incident=", () => {
    route.query = { incident: ["a", "b"] };
    mountPage();

    expect(map().props("focusIncidentId")).toBeNull();
  });
});
