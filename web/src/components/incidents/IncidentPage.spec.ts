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

import { mount } from "@vue/test-utils";
import { nextTick } from "vue";
import { expect, it, vi } from "vitest";
import { createMemoryHistory, createRouter } from "vue-router";
import { createStore } from "vuex";
import incidents, { type IncidentWithAlerts } from "@/services/incidents";
import { INCIDENT_EVENTS_POLL_MS } from "@/services/incidents.queries";
import { axiosReply } from "@/test/unit/helpers/mockService";
import IncidentPage from "./IncidentPage.vue";
import IncidentPageHeader from "./IncidentPageHeader.vue";
import { incidentLayoutKey, saveIncidentLayout } from "./incidentLayout";

vi.mock("@/services/incidents", () => ({
  default: { get: vi.fn(), getEvents: vi.fn(), getBrief: vi.fn(), getContexts: vi.fn() },
}));
vi.mock("@/services/product_analytics", () => ({ default: { track: vi.fn() } }));

const started = 1_700_000_000_000;
const incident: IncidentWithAlerts = {
  id: "incident-1",
  org_id: "test-org",
  status: "open",
  phase: "open",
  severity: "P2",
  first_alert_at: started * 1_000,
  last_alert_at: started * 1_000,
  alert_count: 0,
  created_at: started * 1_000,
  updated_at: started * 1_000,
  rca: null,
  alerts: [],
  triggers: [],
};

async function mountPage(id: string) {
  vi.mocked(incidents.getContexts).mockResolvedValue(axiosReply([]));
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/incidents/:id", component: IncidentPage }],
  });
  await router.push(`/incidents/${id}`);
  const store = createStore({
    state: {
      selectedOrganization: { identifier: "test-org" },
      zoConfig: {},
      timezone: "UTC",
    },
  });
  vi.useFakeTimers();
  vi.setSystemTime(started);
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  const key = incidentLayoutKey(incident.org_id, "", id);
  saveIncidentLayout(key, {});
  const wrapper = mount(IncidentPage, {
    attachTo: document.body,
    global: {
      plugins: [router, store],
      stubs: {
        OPageLayout: { template: "<div><slot name='header' /><slot /></div>" },
        IncidentPageHeader: true,
      },
    },
  });
  return {
    wrapper,
    dispose() {
      wrapper.unmount();
      saveIncidentLayout(key, {});
      hidden.mockRestore();
      vi.useRealTimers();
    },
  };
}

it("retries a failed header refresh on later event 304s before advancing Updated", async () => {
  const interval = INCIDENT_EVENTS_POLL_MS;
  const stage = () => Math.floor((Date.now() - started) / interval);
  const get = vi.mocked(incidents.get).mockImplementation(async () => {
    if (stage() === 1 || stage() === 2) throw new Error("Detail unavailable");
    return axiosReply(stage() === 0 ? incident : { ...incident, phase: "mitigated" });
  });
  vi.mocked(incidents.getEvents)
    .mockResolvedValueOnce(axiosReply({ seq: 0, events: [] }))
    .mockResolvedValueOnce(
      axiosReply({ seq: 1, events: [{ type: "Mitigated", timestamp: started * 1_000 }] }),
    )
    .mockResolvedValue({ ...axiosReply(undefined), status: 304 });
  vi.mocked(incidents.getBrief).mockResolvedValue(
    axiosReply({
      computed_at: started * 1_000,
      changes: [],
      change_coverage: { detected_deploys: true, change_events: true, truncated: false },
    }),
  );

  const { wrapper, dispose } = await mountPage(incident.id);
  try {
    await vi.advanceTimersByTimeAsync(1);
    const header = wrapper.getComponent(IncidentPageHeader);
    const initialUpdate = header.props("updatedAt");
    expect(initialUpdate).toBeDefined();
    expect(header.props("incident")?.phase).toBe("open");
    const initialReads = get.mock.calls.length;
    const changed = wrapper.get('[data-respond-panel="changed"]');
    expect(header.props("pendingCount")).toBe(0);
    expect(changed.get("button").attributes("aria-expanded")).toBe("false");
    expect(changed.text()).toContain("0 changes");
    await changed.get("button").trigger("click");
    expect(changed.get("button").attributes("aria-expanded")).toBe("true");
    expect(changed.get("button").attributes("aria-description")).toBe("Kept for this incident");
    expect(wrapper.find('[data-respond-panel="similar"]').exists()).toBe(false);

    const cause = wrapper.get('[data-respond-panel="cause"]');
    const causeToggle = cause.get("[data-respond-toggle]");
    expect(causeToggle.attributes("aria-expanded")).toBe("false");
    expect(cause.text()).toMatch(/Cause\s*Not running/);
    await causeToggle.trigger("click");
    expect(causeToggle.attributes("aria-expanded")).toBe("true");
    expect(cause.get('[data-test="incident-cause-card"]').isVisible()).toBe(true);

    const recovery = wrapper.get('[data-respond-panel="recovery"]');
    header.vm.$emit("show-all");
    await nextTick();
    expect(header.props("respondLayout")?.panels.recovery.state).toBe("footer");
    expect(recovery.find("[data-respond-toggle]").exists()).toBe(false);
    expect(changed.get("button").attributes("aria-expanded")).toBe("true");
    header.vm.$emit("reset-view");
    await nextTick();
    expect(header.props("respondLayout")?.panels.recovery.state).toBe("footer");
    expect(changed.get("button").attributes("aria-expanded")).toBe("false");

    await vi.advanceTimersByTimeAsync(2 * interval);
    expect(get).toHaveBeenCalledTimes(initialReads + 2);
    expect(header.props("updatedAt")).toBe(initialUpdate);
    expect(header.props("staleAge")).toBe("1m");

    await vi.advanceTimersByTimeAsync(interval);
    expect(header.props("incident")?.phase).toBe("mitigated");
    expect(header.props("updatedAt")).toBeGreaterThan(initialUpdate ?? 0);
    expect(header.props("staleAge")).toBeUndefined();
  } finally {
    dispose();
  }
});

it.each(["no_data", "error"] as const)(
  "applies the first late brief immediately and shows a warning for impact availability %s",
  async (availability) => {
    const id = `incident-${availability}`;
    let detail = { ...incident, id };
    const firstBrief = Promise.withResolvers<Awaited<ReturnType<typeof incidents.getBrief>>>();
    vi.mocked(incidents.get).mockImplementation(async () => axiosReply(detail));
    vi.mocked(incidents.getEvents)
      .mockReset()
      .mockResolvedValueOnce(axiosReply({ seq: 0, events: [] }))
      .mockResolvedValue(
        axiosReply({ seq: 1, events: [{ type: "Resolved", timestamp: started * 1_000 }] }),
      );
    vi.mocked(incidents.getBrief).mockReset().mockReturnValue(firstBrief.promise);
    const { wrapper, dispose } = await mountPage(id);
    try {
      await vi.advanceTimersByTimeAsync(1);
      const header = wrapper.getComponent(IncidentPageHeader);
      const changed = wrapper.get('[data-respond-panel="changed"]');
      expect(header.props("incident")?.id).toBe(id);
      expect(changed.get("button").attributes("aria-expanded")).toBe("true");
      expect(wrapper.find('[data-respond-panel="started"]').exists()).toBe(false);
      wrapper
        .get('[data-test="incident-respond-grid"]')
        .element.dispatchEvent(new PointerEvent("pointerenter", { pointerType: "mouse" }));

      firstBrief.resolve(
        axiosReply({
          computed_at: started * 1_000,
          declared_no_alert: true,
          changes: [],
          change_coverage: { detected_deploys: true, change_events: true, truncated: false },
          impact: { availability },
        }),
      );
      await vi.advanceTimersByTimeAsync(1);
      const impact = wrapper.get('[data-respond-panel="impact"]');
      expect(impact.text()).toContain(
        availability === "no_data" ? "Not measured: data missing" : "Could not load",
      );
      expect(impact.classes()).toContain("border-badge-warning-soft-text");
      expect(wrapper.find('[data-respond-panel="started"]').exists()).toBe(false);
      expect(changed.get("button").attributes("aria-expanded")).toBe("false");
      expect(header.props("pendingCount")).toBe(0);

      detail = { ...detail, phase: "resolved" };
      await vi.advanceTimersByTimeAsync(INCIDENT_EVENTS_POLL_MS);
      const next = wrapper.get<HTMLButtonElement>('[data-respond-panel="next"] button');
      expect(header.props("pendingCount")).toBe(2);
      expect(next.attributes("aria-expanded")).toBe("true");

      const focus = vi.spyOn(HTMLElement.prototype, "focus");
      try {
        header.vm.$emit("show-findings", true);
        await nextTick();
        expect(header.props("pendingCount")).toBe(0);
        expect(next.attributes("aria-expanded")).toBe("false");
        expect(document.activeElement).toBe(next.element);
        expect(focus).toHaveBeenLastCalledWith({ preventScroll: true });
      } finally {
        focus.mockRestore();
      }
    } finally {
      dispose();
    }
  },
);
