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
import { defineComponent, h } from "vue";
import i18n from "@/locales";
import IncidentServiceMapTab from "./IncidentServiceMapTab.vue";
import type { RelatedIncident } from "@/utils/incidents/incidentMap";

const push = vi.fn();
vi.mock("vue-router", () => ({ useRouter: () => ({ push }) }));

const US = 1_000_000;
const NOW = Date.UTC(2026, 11, 12, 9, 0, 0);
const ONSET = Date.UTC(2026, 11, 12, 6, 0, 0) * 1000;

const refreshMap = vi.fn(() => Promise.resolve());

const MapStub = defineComponent({
  name: "IncidentMap",
  props: { timeRange: Object, subject: Object },
  setup(_props, { expose }) {
    expose({ refresh: refreshMap });
    return () => h("div", { "data-test": "map-stub" });
  },
});
const DateTimeStub = defineComponent({
  name: "DateTime",
  props: ["defaultType", "defaultAbsoluteTime", "defaultRelativeTime"],
  emits: ["on:date-change"],
  setup: () => () => h("div", { "data-test": "date-time-stub" }),
});

const store = { state: { selectedOrganization: { identifier: "default" } } };

const other = (id: string, service: string | undefined) => ({
  id,
  title: `${id} title`,
  service,
  status: "open" as const,
  severity: "P2" as const,
  first_alert_at: 1,
  last_alert_at: 2,
});
const related = (id: string, service: string | undefined): RelatedIncident => ({
  incident: other(id, service),
  relation: "related",
  link: { from: "inc", to: id, kind: "possibly_related", path: [], updated_at: 1 },
});

const incident = (over: Record<string, unknown> = {}) => ({
  id: "inc",
  title: "High 5xx rate",
  status: "open" as const,
  severity: "P1" as const,
  group_values: { service: "payments" },
  first_alert_at: ONSET,
  last_alert_at: ONSET + 60 * US,
  ...over,
});

describe("IncidentServiceMapTab", () => {
  let wrapper: VueWrapper<any>;

  const mountTab = (props: Record<string, unknown>) => {
    wrapper = mount(IncidentServiceMapTab, {
      props: props as never,
      global: {
        plugins: [i18n],
        provide: { store },
        stubs: { IncidentMap: MapStub, DateTime: DateTimeStub },
      },
    });
    return wrapper;
  };
  const map = () => wrapper.findComponent({ name: "IncidentMap" });
  const whole = () => wrapper.get('[data-test="incident-service-map-whole"]');
  const pick = (value: Record<string, unknown>) =>
    wrapper.findComponent({ name: "DateTime" }).vm.$emit("on:date-change", value);

  beforeEach(() => {
    push.mockReset();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("mounts the map for the incident, limited to its service and its linked incidents'", () => {
    mountTab({
      incident: incident({
        links: [related("a", "checkout"), related("b", "payments"), related("c", undefined)],
      }),
    });

    expect(map().props("subject")).toMatchObject({
      incident: { id: "inc", service: "payments", severity: "P1" },
      around: ["payments", "checkout"],
    });
  });

  it("limits the map to the incident's own service when the response sent no links", () => {
    mountTab({ incident: incident() });

    expect(map().props("subject").around).toEqual(["payments"]);
  });

  it("starts at the whole incident, up to now while it is open or acknowledged", () => {
    for (const status of ["open", "acknowledged"]) {
      mountTab({ incident: incident({ status }) });

      const window = { startTime: ONSET, endTime: NOW * 1000 };
      expect(map().props("timeRange")).toEqual(window);
      const picker = wrapper.findComponent({ name: "DateTime" });
      expect(picker.props("defaultType")).toBe("absolute");
      expect(picker.props("defaultAbsoluteTime")).toEqual(window);
      wrapper.unmount();
    }
  });

  it("starts at the whole incident, up to when it was resolved", () => {
    mountTab({ incident: incident({ status: "resolved", resolved_at: ONSET + 3600 * US }) });

    expect(map().props("timeRange")).toEqual({
      startTime: ONSET,
      endTime: ONSET + 3600 * US,
    });
    expect(whole().attributes("aria-pressed")).toBe("true");
  });

  it("ignores the picker reporting the window it was given", async () => {
    mountTab({ incident: incident() });

    pick({ startTime: ONSET - 1, endTime: ONSET, userChangedValue: false });
    await flushPromises();

    expect(map().props("timeRange")).toEqual({ startTime: ONSET, endTime: NOW * 1000 });
    expect(whole().attributes("aria-pressed")).toBe("true");
  });

  it("goes back to the whole incident after another window", async () => {
    mountTab({ incident: incident() });
    pick({ startTime: 5 * US, endTime: 905 * US, userChangedValue: true });
    await flushPromises();
    expect(whole().attributes("aria-pressed")).toBe("false");

    await whole().trigger("click");

    expect(map().props("timeRange")).toEqual({ startTime: ONSET, endTime: NOW * 1000 });
    expect(wrapper.findComponent({ name: "DateTime" }).props("defaultAbsoluteTime")).toEqual({
      startTime: ONSET,
      endTime: NOW * 1000,
    });
  });

  it("moves the window with its own time picker", async () => {
    mountTab({ incident: incident() });

    wrapper.findComponent({ name: "DateTime" }).vm.$emit("on:date-change", {
      startTime: 5 * US,
      endTime: 905 * US,
    });
    await flushPromises();
    expect(map().props("timeRange")).toEqual({ startTime: 5 * US, endTime: 905 * US });

    wrapper.findComponent({ name: "DateTime" }).vm.$emit("on:date-change", {});
    await flushPromises();
    expect(map().props("timeRange")).toEqual({ startTime: 5 * US, endTime: 905 * US });
  });

  it("opens the Incident Map centred on the incident", async () => {
    mountTab({ incident: incident() });

    await wrapper.get('[data-test="incident-service-map-open-map"]').trigger("click");

    expect(push).toHaveBeenCalledWith({
      name: "incidentMap",
      query: {
        org_identifier: "default",
        incident: "inc",
        from: String(NOW * 1000 - 15 * 60 * US),
        to: String(NOW * 1000),
      },
    });
  });

  it("moves the end of an open incident to now when refreshed, and reads the map again", async () => {
    mountTab({ incident: incident() });
    refreshMap.mockClear();
    vi.setSystemTime(NOW + 10 * 60_000);

    await wrapper.get('[data-test="incident-service-map-refresh"]').trigger("click");

    const now = (NOW + 10 * 60_000) * 1000;
    expect(map().props("timeRange")).toEqual({ startTime: ONSET, endTime: now });
    expect(refreshMap).toHaveBeenCalledTimes(1);
  });

  it("re-anchors a relative window to now when refreshed", async () => {
    mountTab({ incident: incident() });
    pick({
      startTime: NOW * 1000 - 15 * 60 * US,
      endTime: NOW * 1000,
      valueType: "relative",
      relativeTimePeriod: "15m",
    });
    vi.setSystemTime(NOW + 10 * 60_000);

    await wrapper.get('[data-test="incident-service-map-refresh"]').trigger("click");

    const now = (NOW + 10 * 60_000) * 1000;
    expect(map().props("timeRange")).toEqual({ startTime: now - 15 * 60 * US, endTime: now });
  });

  it("keeps a resolved incident's window as it is on refresh", async () => {
    mountTab({ incident: incident({ status: "resolved" }) });
    vi.setSystemTime(NOW + 10 * 60_000);

    await wrapper.get('[data-test="incident-service-map-refresh"]').trigger("click");

    expect(map().props("timeRange")).toEqual({ startTime: ONSET, endTime: ONSET + 15 * 60 * US });
  });

  describe("an incident with no service", () => {
    it.each([undefined, {}, { alert_id: "a1" }, { service: "" }])(
      "still mounts the map, asking about the incident itself, for %j",
      (group_values) => {
        mountTab({ incident: incident({ group_values }) });

        expect(wrapper.find('[data-test="incident-service-map-no-service"]').exists()).toBe(false);
        expect(wrapper.find('[data-test="incident-service-map"]').exists()).toBe(true);
        expect(map().props("subject")).toMatchObject({ incident: { id: "inc" }, around: [] });
      },
    );
  });
});
