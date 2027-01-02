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
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";

vi.mock("@/services/incidents", async (importOriginal) => {
  const { automockService } = await import("@/test/unit/helpers/mockService");
  return automockService(await importOriginal());
});
vi.mock("@/services/users", async (importOriginal) => {
  const { automockService } = await import("@/test/unit/helpers/mockService");
  return automockService(await importOriginal());
});

import OTable from "@/lib/core/Table/OTable.vue";
import i18n from "@/locales";
import incidentsService, {
  type IncidentAlert,
  type IncidentAlertDefinition,
  type IncidentWithAlerts,
} from "@/services/incidents";
import { axiosReply } from "@/test/unit/helpers/mockService";
import router from "@/test/unit/helpers/router";
import store from "@/test/unit/helpers/store";
import type { IncidentFindingView } from "../composables/useIncidentFinding";
import type { IncidentLiveView } from "../composables/useIncidentLive";
import IncidentFiringTimeline from "../IncidentFiringTimeline.vue";
import IncidentAlertsTab from "./IncidentAlertsTab.vue";

const MINUTE = 60_000_000;
const T0 = Date.parse("2026-12-09T16:03:00Z") * 1000;
const getEvents = vi.mocked(incidentsService.getEvents);
const getPayload = vi.mocked(incidentsService.getExternalAlertPayload);

const firing = (id: string, minute: number, over: Partial<IncidentAlert> = {}): IncidentAlert => ({
  incident_id: "i1",
  alert_id: id,
  alert_name: `alert_${id}`,
  alert_fired_at: T0 + minute * MINUTE,
  correlation_reason: "service_discovery",
  created_at: T0,
  ...over,
});
const definition = (id: string): IncidentAlertDefinition => ({
  id,
  name: `alert_${id}`,
  stream_name: `stream_${id}`,
  stream_type: "logs",
  folder_id: "default",
  trigger_condition: { operator: ">", threshold: 10, period: 5 },
  query_condition: { type: "sql", sql: `select ${id}` },
});
const finding = { isFinding: false, facts: null } as unknown as IncidentFindingView;
const live = {
  now: T0 + 60 * MINUTE,
  zone: "UTC",
  momentOf: (us: number) => `at ${us}`,
} as unknown as IncidentLiveView;

const mountTab = async (props: Record<string, unknown> = {}) => {
  const wrapper = mount(IncidentAlertsTab, {
    attachTo: document.body,
    props: {
      incident: {
        id: "i1",
        org_id: "default",
        status: "open",
        first_alert_at: T0,
        group_values: {},
      } as unknown as IncidentWithAlerts,
      triggers: [firing("a", 0), firing("a", 5, { actual_value: 42 }), firing("b", 9)],
      alerts: [definition("a"), definition("b")],
      finding,
      live,
      ...props,
    },
    global: { plugins: [i18n, store, router] },
  });
  await flushPromises();
  return wrapper;
};
type Wrapper = Awaited<ReturnType<typeof mountTab>>;
const find = (wrapper: Wrapper, name: string) => wrapper.find(`[data-test="${name}"]`);
const names = (wrapper: Wrapper) =>
  wrapper.findAll('[data-test="alert-name-text"]').map((name) => name.text());
const timeline = (wrapper: Wrapper) => wrapper.findComponent(IncidentFiringTimeline);
const chosen = (wrapper: Wrapper) => find(wrapper, "incident-firing-name").text();

describe("IncidentAlertsTab", () => {
  enableAutoUnmount(afterEach);
  beforeEach(() => {
    vi.clearAllMocks();
    getEvents.mockResolvedValue(
      axiosReply({
        events: [
          { type: "Acknowledged", timestamp: T0 + MINUTE, data: { user_id: "ana@x.io" } },
          { type: "ai_analysis_begin", timestamp: T0 + 2 * MINUTE, data: {} },
        ],
      }),
    );
  });

  it("lists the firings newest first and shows the newest one's details and rule", async () => {
    const wrapper = await mountTab();
    expect(names(wrapper)).toEqual(["alert_b", "alert_a", "alert_a"]);
    expect(find(wrapper, "incident-alerts-count").text()).toBe("3 in this incident");
    expect(chosen(wrapper)).toBe("alert_b");
    expect(find(wrapper, "incident-firing-value").exists()).toBe(false);
    expect(find(wrapper, "incident-trigger-details-body").text()).toContain("select b");
  });

  it("draws a lane per alert plus people and AI", async () => {
    const lanes = timeline(await mountTab()).props("lanes");
    expect(lanes.map((lane) => lane.kind)).toEqual(["alert", "alert", "people", "ai"]);
  });

  it("follows a clicked row and a clicked mark both ways", async () => {
    const wrapper = await mountTab();
    await wrapper.findAll('[data-test="alert-name-text"]')[1].trigger("click");
    expect(chosen(wrapper)).toBe("alert_a");
    expect(find(wrapper, "incident-firing-value").text()).toBe("42 rows");
    expect(timeline(wrapper).props("activeMark")).toBe(`a@${T0 + 5 * MINUTE}`);

    timeline(wrapper).vm.$emit("select", `a@${T0}`);
    await flushPromises();
    expect(find(wrapper, "incident-firing-joined").text()).toBe("Opened this incident");
    expect(wrapper.findComponent(OTable).props("activeRowIndex")).toBe(2);
  });

  it("highlights the mark of a hovered row", async () => {
    const wrapper = await mountTab();
    const row = wrapper.findAll("tbody tr")[2];
    await row.trigger("mouseenter");
    expect(timeline(wrapper).props("activeMark")).toBe(`a@${T0}`);
    await row.trigger("mouseleave");
    expect(timeline(wrapper).props("activeMark")).toBe(`b@${T0 + 9 * MINUTE}`);
  });

  it("filters the table by the picked range and clears it", async () => {
    const wrapper = await mountTab();
    const pick = async (selection: { start: number; end: number } | null) => {
      timeline(wrapper).vm.$emit("update:selection", selection);
      await flushPromises();
    };
    await pick({ start: T0, end: T0 + 6 * MINUTE });
    expect(names(wrapper)).toEqual(["alert_a", "alert_a"]);
    expect(find(wrapper, "incident-alerts-count").text()).toBe("2 of 3 in the picked range");
    expect(chosen(wrapper)).toBe("alert_a");

    await pick({ start: T0 + 20 * MINUTE, end: T0 + 30 * MINUTE });
    expect(find(wrapper, "no-triggers-message").text()).toBe("No firings in this time range.");
    expect(find(wrapper, "incident-firing-details").exists()).toBe(false);

    await pick(null);
    expect(names(wrapper)).toHaveLength(3);
  });

  it("opens the activity from a mark that is not a firing", async () => {
    const wrapper = await mountTab();
    timeline(wrapper).vm.$emit("select", "event-Acknowledged-1");
    expect(wrapper.emitted("open-tab")).toEqual([["activity"]]);
  });

  it("opens on the anchored alert, by id or by name", async () => {
    const wrapper = await mountTab({ anchor: "a" });
    expect(chosen(wrapper)).toBe("alert_a");
    await wrapper.setProps({ anchor: "alert_b" });
    expect(chosen(wrapper)).toBe("alert_b");
  });

  it("turns to the page of a row picked on the timeline", async () => {
    const wrapper = await mountTab({
      triggers: Array.from({ length: 45 }, (_, index) => firing("a", index)),
    });
    expect(wrapper.findComponent(OTable).props("currentPage")).toBe(1);
    timeline(wrapper).vm.$emit("select", `a@${T0}`);
    await flushPromises();
    expect(wrapper.findComponent(OTable).props("currentPage")).toBe(3);
    expect(names(wrapper)).toHaveLength(5);
  });

  it("stays on the reader's page when a new firing arrives", async () => {
    const triggers = Array.from({ length: 45 }, (_, index) => firing("a", index));
    const wrapper = await mountTab({ triggers });
    wrapper.findComponent(OTable).vm.$emit("update:current-page", 2);
    await wrapper.setProps({ triggers: [...triggers, firing("a", 45)] });
    await flushPromises();
    expect(wrapper.findComponent(OTable).props("currentPage")).toBe(2);
  });

  describe("a row picked on the timeline", () => {
    // The table's box ends at 300 and the row at 460; `reach` is how far the box can scroll.
    const pickLast = async (reach: number, pagerTop: number) => {
      const wrapper = await mountTab();
      const box = find(wrapper, "o2-table-scroll-container").element;
      const pager = find(wrapper, "o2-table-pagination-bottom").element;
      const rect = (top: number, bottom: number) => ({ top, bottom }) as DOMRect;
      const toPage = vi.fn();
      const original = Element.prototype.scrollIntoView;
      Element.prototype.scrollIntoView = toPage;
      const measured = vi
        .spyOn(Element.prototype, "getBoundingClientRect")
        .mockImplementation(function (this: Element) {
          if (this === box) return rect(100, 300);
          if (this === pager) return rect(pagerTop, pagerTop + 40);
          const moved = Math.min(box.scrollTop, reach);
          return rect(420 - moved, 460 - moved);
        });
      timeline(wrapper).vm.$emit("select", `a@${T0}`);
      await flushPromises();
      measured.mockRestore();
      Element.prototype.scrollIntoView = original;
      return { scrolled: box.scrollTop, toPage };
    };

    it("scrolls the table and leaves the page on the timeline", async () => {
      const { scrolled, toPage } = await pickLast(500, 300);
      expect(scrolled).toBe(160);
      expect(toPage).not.toHaveBeenCalled();
    });

    it("comes out from under a stuck pager", async () => {
      const { scrolled, toPage } = await pickLast(500, 260);
      expect(scrolled).toBe(200);
      expect(toPage).not.toHaveBeenCalled();
    });

    it("moves the page when the table has no more room to scroll", async () => {
      const { toPage } = await pickLast(160, 260);
      expect(toPage).toHaveBeenCalledWith({ block: "center" });
    });
  });

  it("sorts by name on request", async () => {
    const wrapper = await mountTab();
    wrapper.findComponent(OTable).vm.$emit("sort-change", { column: "alert_name", order: "asc" });
    await flushPromises();
    expect(names(wrapper)).toEqual(["alert_a", "alert_a", "alert_b"]);
  });

  it("shows five alerts until asked for all", async () => {
    const wrapper = await mountTab({
      triggers: Array.from({ length: 7 }, (_, index) => firing(String(index), index)),
    });
    const alertLaneCount = () =>
      timeline(wrapper)
        .props("lanes")
        .filter((lane) => lane.kind === "alert").length;
    expect(alertLaneCount()).toBe(5);
    await find(wrapper, "incident-alerts-all-lanes").trigger("click");
    expect(alertLaneCount()).toBe(7);
  });

  it("says when an alert's rule is gone, even if another alert has its name", async () => {
    const wrapper = await mountTab({ alerts: [{ ...definition("z"), name: "alert_b" }] });
    expect(find(wrapper, "incident-alert-no-rule").text()).toContain("The alert was deleted");
    expect(find(wrapper, "incident-firing-open-alert").exists()).toBe(false);
  });

  it("reads another tool's payload, with a retry", async () => {
    getPayload
      .mockRejectedValueOnce(new Error("down"))
      .mockResolvedValue(axiosReply({ last_seen_at: T0, last_payload: { status: "firing" } }));
    const wrapper = await mountTab({
      alerts: [],
      triggers: [
        firing("x", 0, {
          alert_kind: "external",
          detected_source: "Prometheus Alertmanager",
          source_url: "https://am.example/x",
          annotations: { description: "p99 disk latency > 2s" },
        }),
      ],
    });
    expect(find(wrapper, "incident-firing-source").text()).toBe("Prometheus Alertmanager");
    expect(find(wrapper, "incident-firing-description").text()).toBe("p99 disk latency > 2s");
    expect(find(wrapper, "incident-firing-open-source").attributes("href")).toBe(
      "https://am.example/x",
    );
    expect(find(wrapper, "incident-alert-no-rule").text()).toContain("Prometheus Alertmanager");
    await find(wrapper, "incident-firing-payload-retry").trigger("click");
    await flushPromises();
    expect(find(wrapper, "trigger-payload-json").text()).toContain("firing");
  });

  it("shows the finding where there is no alert behind the incident", async () => {
    const wrapper = await mountTab({
      alerts: [],
      triggers: [firing("f", 0, { alert_kind: "autoobserve" })],
      finding: { isFinding: true, facts: null },
    });
    expect(find(wrapper, "incident-finding-details").exists()).toBe(true);
    expect(find(wrapper, "incident-trigger-details-header").text()).toBe("Finding details");
    expect(find(wrapper, "incident-firing-payload").exists()).toBe(false);
  });

  it("says so when the people and AI lanes cannot be read", async () => {
    getEvents.mockRejectedValueOnce(new Error("down"));
    const wrapper = await mountTab();
    expect(timeline(wrapper).props("lanes")).toHaveLength(2);
    await find(wrapper, "incident-alerts-activity-retry").trigger("click");
    await flushPromises();
    expect(timeline(wrapper).props("lanes")).toHaveLength(4);
  });
});
