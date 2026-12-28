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

import { beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import i18n from "@/locales";
import IncidentMapNodeIncidents from "./IncidentMapNodeIncidents.vue";
import incidents from "@/services/incidents";
import { withQueryClient } from "@/test/unit/helpers/queryClient";
import type { IncidentOverlay, MapIncident } from "@/utils/incidents/incidentMap";

const route = { name: "incidentMap", params: {} as Record<string, string> };
vi.mock("vue-router", () => ({ useRoute: () => route }));
vi.mock("@/services/incidents", async (original) => ({
  ...(await original<typeof import("@/services/incidents")>()),
  default: { get: vi.fn() },
}));

const store = { state: { timezone: "UTC", selectedOrganization: { identifier: "default" } } };
const incident = (id: string, service: string, severity: MapIncident["severity"] = "P2") => ({
  id,
  title: `${id} title`,
  status: "open" as const,
  severity,
  service,
  first_alert_at: 1,
  last_alert_at: 2,
});

const overlay: IncidentOverlay = {
  incidents: [
    incident("pay", "payments", "P1"),
    incident("co", "checkout"),
    incident("p2", "payments"),
  ],
  more: 0,
  links: [
    {
      from: "pay",
      to: "co",
      kind: "likely_cause",
      updated_at: 1,
      path: [
        {
          client: "checkout",
          server: "payments",
          trace_stream: "default",
          evidence: [
            { type: "errors", failed: 1, total: 2, ratio: 0.5, since: 1_700_000_000_000_000 },
          ],
        },
      ],
    },
  ],
  not_on_graph: [],
};

const mountSection = (node: { id: string; label?: string } | null) =>
  mount(IncidentMapNodeIncidents, {
    props: { overlay, node },
    global: { plugins: [i18n, withQueryClient()], provide: { store } },
  });

const detail = (over: Record<string, unknown> = {}) =>
  ({
    data: {
      id: "pay",
      severity: "P1",
      group_values: { "k8s-cluster": "prod-eu" },
      triggers: [
        { alert_id: "a", alert_fired_at: 1 },
        { alert_id: "a", alert_fired_at: 1 },
        { alert_id: "a", alert_fired_at: 2 },
      ],
      ...over,
    },
  }) as never;

describe("IncidentMapNodeIncidents", () => {
  beforeEach(() => {
    vi.mocked(incidents.get).mockReset().mockResolvedValue(detail());
    route.name = "incidentMap";
    route.params = {};
  });

  it("adds the cluster, the firings and the analysis of each incident", async () => {
    const wrapper = mountSection({ id: "payments" });
    expect(wrapper.find('[data-test="incident-map-node-facts-loading"]').exists()).toBe(true);
    await flushPromises();

    const facts = wrapper.get('[data-test="incident-map-node-facts-pay"]');
    expect(facts.get('[data-test="incident-map-node-facts-cluster"]').text()).toBe("prod-eu");
    expect(facts.get('[data-test="incident-map-node-facts-firings"]').text()).toBe("2");
    expect(facts.get('[data-test="incident-map-node-facts-analysis"]').text()).not.toBe("");
  });

  it("keeps the incident and its links when those facts cannot be read", async () => {
    vi.mocked(incidents.get).mockRejectedValue({ response: { status: 403 } });
    const wrapper = mountSection({ id: "payments" });
    await flushPromises();

    expect(wrapper.find('[data-test="incident-map-node-facts-firings"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="incident-map-node-incidents-open-pay"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="incident-map-node-facts-pay"]').text()).toContain(
      "Last firing",
    );
  });

  it("opens an incident with its button, which the incident's own page leaves out", async () => {
    const wrapper = mountSection({ id: "payments" });
    await wrapper.get('[data-test="incident-map-node-incidents-go-pay"]').trigger("click");
    expect(wrapper.emitted("open-incident")).toHaveLength(1);

    route.name = "incidentDetail";
    route.params = { id: "pay" };
    const own = mountSection({ id: "payments" });
    expect(own.find('[data-test="incident-map-node-incidents-go-pay"]').exists()).toBe(false);
    expect(own.find('[data-test="incident-map-node-incidents-go-p2"]').exists()).toBe(true);
  });

  it("lists the incidents on the node, each with its links", () => {
    const wrapper = mountSection({ id: "payments", label: "payments" });

    const ids = wrapper
      .findAll('[data-test^="incident-map-node-incidents-open-"]')
      .map((b) => b.attributes("data-test"));
    expect(ids).toEqual([
      "incident-map-node-incidents-open-pay",
      "incident-map-node-incidents-open-p2",
    ]);
    const pay = wrapper.get('[data-test="incident-map-node-incidents-pay"]');
    expect(pay.get('[data-test="incident-link-list-causing"]').text()).toContain(
      "checkout · co title",
    );
    expect(pay.text()).toContain("Calls from checkout to payments failing since");
    expect(wrapper.get('[data-test="incident-map-node-incidents-p2"]').text()).toContain(
      "No linked incidents.",
    );
  });

  it("opens an incident from its title or from a link", async () => {
    const wrapper = mountSection({ id: "payments" });

    await wrapper.get('[data-test="incident-map-node-incidents-open-pay"]').trigger("click");
    await wrapper.get('[data-test="incident-link-list-item-co"]').trigger("click");

    expect(wrapper.emitted("open-incident")!.map(([i]) => (i as MapIncident).id)).toEqual([
      "pay",
      "co",
    ]);
  });

  it("says so when no incident sits on the node", () => {
    const wrapper = mountSection({ id: "inventory" });

    expect(wrapper.find('[data-test="incident-map-node-incidents-empty"]').exists()).toBe(true);
    expect(
      mountSection(null).find('[data-test="incident-map-node-incidents-empty"]').exists(),
    ).toBe(true);
  });

  it("draws that empty state with the shared compact empty state", () => {
    const wrapper = mountSection({ id: "inventory" });
    const empty = wrapper.findComponent({ name: "OEmptyState" });

    expect(empty.props("size")).toBe("compact");
    expect(empty.text()).toContain("No incidents on this service in the window.");
  });
});
