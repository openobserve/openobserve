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
import { expect, it, vi } from "vitest";
import { createMemoryHistory, createRouter } from "vue-router";
import { createStore } from "vuex";
import incidents, { type IncidentWithAlerts } from "@/services/incidents";
import { INCIDENT_EVENTS_POLL_MS } from "@/services/incidents.queries";
import { axiosReply } from "@/test/unit/helpers/mockService";
import IncidentPage from "./IncidentPage.vue";
import IncidentPageHeader from "./IncidentPageHeader.vue";

vi.mock("@/services/incidents", () => ({
  default: { get: vi.fn(), getEvents: vi.fn(), getBrief: vi.fn() },
}));
vi.mock("@/services/product_analytics", () => ({ default: { track: vi.fn() } }));

it("retries a failed header refresh on later event 304s before advancing Updated", async () => {
  const started = 1_700_000_000_000;
  const interval = INCIDENT_EVENTS_POLL_MS;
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
  vi.mocked(incidents.getBrief).mockResolvedValue(axiosReply({ computed_at: started * 1_000 }));

  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/incidents/:id", component: IncidentPage }],
  });
  await router.push("/incidents/incident-1");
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
  const wrapper = mount(IncidentPage, {
    global: {
      plugins: [router, store],
      stubs: {
        OPageLayout: { template: "<div><slot name='header' /><slot /></div>" },
        IncidentPageHeader: true,
      },
    },
  });
  try {
    await vi.advanceTimersByTimeAsync(1);
    const header = wrapper.getComponent(IncidentPageHeader);
    const initialUpdate = header.props("updatedAt");
    expect(initialUpdate).toBeDefined();
    expect(header.props("incident")?.phase).toBe("open");
    const initialReads = get.mock.calls.length;

    await vi.advanceTimersByTimeAsync(2 * interval);
    expect(get).toHaveBeenCalledTimes(initialReads + 2);
    expect(header.props("updatedAt")).toBe(initialUpdate);
    expect(header.props("staleAge")).toBe("1m");

    await vi.advanceTimersByTimeAsync(interval);
    expect(header.props("incident")?.phase).toBe("mitigated");
    expect(header.props("updatedAt")).toBeGreaterThan(initialUpdate ?? 0);
    expect(header.props("staleAge")).toBeUndefined();
  } finally {
    wrapper.unmount();
    hidden.mockRestore();
    vi.useRealTimers();
  }
});
