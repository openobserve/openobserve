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
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import i18n from "@/locales";
import IncidentMap from "./IncidentMap.vue";
import type { IncidentOverlay, MapIncident } from "@/utils/incidents/incidentMap";

const push = vi.fn();
vi.mock("vue-router", () => ({ useRouter: () => ({ push }) }));

// The map reads its graph through the service graph; this stub stands in for it.
vi.mock("@/plugins/traces/ServiceGraph.vue", async () => {
  const { defineComponent, h } = await import("vue");
  return {
    __esModule: true,
    default: defineComponent({
      name: "ServiceGraph",
      props: {
        vizType: String,
        layoutType: String,
        streamFilter: String,
        hideStreamSelector: Boolean,
        incidents: Boolean,
        aroundIncidents: Boolean,
        around: Array,
        timeRange: Object,
        focusNode: { type: String, default: null },
      },
      emits: ["incidents-loaded", "open-incident"],
      setup(_props, { expose }) {
        expose({ refresh: vi.fn() });
        return () => h("div", { "data-test": "graph-stub" }, "graph");
      },
    }),
  };
});

const store = { state: { selectedOrganization: { identifier: "default" } } };
const range = { startTime: 1_000_000, endTime: 901_000_000 };

const incident = (id: string, service: string | undefined): MapIncident => ({
  id,
  title: `${id} title`,
  status: "open",
  severity: "P2",
  service,
  first_alert_at: 1,
  last_alert_at: 2,
});

const overlay = (over: Partial<IncidentOverlay> = {}): IncidentOverlay => ({
  incidents: [incident("pay", "payments"), incident("co", "checkout")],
  more: 0,
  links: [],
  not_on_graph: [],
  ...over,
});

describe("IncidentMap", () => {
  let wrapper: VueWrapper<any>;

  const mountMap = async (props: Record<string, unknown> = {}) => {
    wrapper = mount(IncidentMap, {
      props: { timeRange: range, ...props },
      global: {
        plugins: [i18n],
        provide: { store },
      },
    });
    await vi.waitFor(() => expect(wrapper.find(`[data-test="graph-stub"]`).exists()).toBe(true));
    return wrapper.findComponent({ name: "ServiceGraph" });
  };
  const load = async (graph: VueWrapper<any>, value: IncidentOverlay | null) => {
    graph.vm.$emit("incidents-loaded", value);
    await flushPromises();
  };

  beforeEach(() => {
    push.mockReset();
  });

  it("draws the map in graph view with every stream, incidents on and narrowed to them", async () => {
    const graph = await mountMap();

    expect(graph.props()).toMatchObject({
      vizType: "graph",
      streamFilter: "all",
      hideStreamSelector: true,
      incidents: true,
      aroundIncidents: true,
      around: [],
      timeRange: range,
    });
  });

  it("centres on the incident the page's incident= names, once the response places it", async () => {
    const graph = await mountMap({ focusIncidentId: "co" });
    expect(graph.props("focusNode")).toBeNull();

    await load(graph, overlay());
    expect(graph.props("focusNode")).toBe("checkout");
  });

  it("centres on nothing for an incident the response did not place", async () => {
    const graph = await mountMap({ focusIncidentId: "lost" });
    await load(
      graph,
      overlay({ not_on_graph: [{ incident: incident("lost", undefined), reason: "no_service" }] }),
    );

    expect(graph.props("focusNode")).toBeNull();
  });

  it("lists the incidents it could not place beside the graph, grouped by reason", async () => {
    const graph = await mountMap();
    await load(
      graph,
      overlay({
        not_on_graph: [
          { incident: incident("x", undefined), reason: "no_service" },
          { incident: incident("y", "legacy"), reason: "not_in_graph" },
          { incident: incident("z", undefined), reason: "no_service" },
        ],
      }),
    );

    const list = wrapper.get('[data-test="incident-map-not-on-graph"]');
    expect(list.get('[data-test="incident-map-not-on-graph-no_service"]').text()).toContain(
      "No service",
    );
    expect(list.findAll('[data-test^="incident-map-not-on-graph-item-"]')).toHaveLength(3);
    expect(list.get('[data-test="incident-map-not-on-graph-not_in_graph"]').text()).toContain(
      "Service not in the service graph",
    );
    expect(list.get('[data-test="incident-map-not-on-graph-count"]').text()).toBe("3");
  });

  it("says how many placed incidents were left out", async () => {
    const graph = await mountMap();
    await load(graph, overlay({ more: 7 }));

    expect(wrapper.get('[data-test="incident-map-notice-more"]').text()).toBe(
      "7 more incidents are not shown.",
    );
    await load(graph, overlay({ more: 1 }));
    expect(wrapper.get('[data-test="incident-map-notice-more"]').text()).toBe(
      "1 more incident is not shown.",
    );
    await load(graph, overlay({ more: 0 }));
    expect(wrapper.find('[data-test="incident-map-notice-more"]').exists()).toBe(false);
  });

  it("opens an incident from the map", async () => {
    const graph = await mountMap();
    graph.vm.$emit("open-incident", incident("pay", "payments"));

    expect(push).toHaveBeenCalledWith({
      name: "incidentDetail",
      params: { id: "pay" },
      query: { org_identifier: "default" },
    });
  });

  describe("as an incident's Service map", () => {
    const subject = { incident: incident("pay", "payments"), around: ["payments", "checkout"] };

    it("reads only the services around the incident, and lists nothing beside the graph", async () => {
      const graph = await mountMap({ subject });

      expect(graph.props()).toMatchObject({
        incidents: true,
        aroundIncidents: false,
        around: ["payments", "checkout"],
      });
      expect(wrapper.find('[data-test="incident-map-not-on-graph"]').exists()).toBe(false);
    });

    it("highlights the incident's own node, ignoring a deep link", async () => {
      const graph = await mountMap({ subject, focusIncidentId: "co" });

      expect(graph.props("focusNode")).toBe("payments");
    });

    it("says why the incident is not drawn when the response could not place it", async () => {
      const graph = await mountMap({ subject });
      await load(
        graph,
        overlay({ not_on_graph: [{ incident: subject.incident, reason: "not_in_graph" }] }),
      );

      expect(wrapper.get('[data-test="incident-map-notice-not-on-graph"]').text()).toBe(
        "Service not in the service graph",
      );
    });
  });
});
