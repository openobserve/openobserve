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
const requests: unknown[] = [];
const refreshes: unknown[] = [];
vi.mock("vue-router", () => ({ useRouter: () => ({ push }) }));

// The map reads its graph through the service graph; this stub stands in for it.
vi.mock("@/plugins/traces/ServiceGraph.vue", async () => {
  const { defineComponent, h, watch } = await import("vue");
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
        fitAll: Boolean,
      },
      emits: ["incidents-loaded", "open-incident", "load-failed"],
      setup(props, { expose, slots }) {
        expose({ refresh: () => refreshes.push(props.timeRange) });
        // A read per new `around` identity, as a watcher on the array itself would make.
        watch(
          () => props.around,
          () => requests.push(props.around),
          { immediate: true },
        );
        // The real graph draws this slot only with no nodes; the stub always does, to read it.
        return () => h("div", { "data-test": "graph-stub" }, ["graph", slots.empty?.()]);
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
  // VTU's isVisible needs an attached tree; the wrapper's inline display is what v-show writes.
  const graphShown = () =>
    (wrapper.get('[data-test="graph-stub"]').element.parentElement as HTMLElement).style.display !==
    "none";
  const load = async (
    graph: VueWrapper<any>,
    value: IncidentOverlay | null,
    meta?: { neighbourhood?: string },
  ) => {
    graph.vm.$emit("incidents-loaded", value, meta);
    await flushPromises();
  };

  beforeEach(() => {
    push.mockReset();
    requests.length = 0;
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

  it("asks the graph for one read when a load re-renders a map with no subject", async () => {
    const graph = await mountMap();
    expect(requests).toHaveLength(1);

    await load(graph, overlay({ more: 3 }));
    await wrapper.setProps({ timeRange: { ...range } });
    await load(graph, overlay({ more: 4 }));

    expect(requests).toHaveLength(1);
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

  it("stacks the list under the graph below lg, not only on phones", async () => {
    await mountMap();

    const root = wrapper.get('[data-test="incident-map"]').classes();
    expect(root).toContain("max-lg:flex-col");
    expect(root).not.toContain("max-md:flex-col");
    const list = wrapper.get('[data-test="incident-map-not-on-graph"]').classes();
    expect(list).toContain("max-lg:w-auto");
    expect(list).toContain("w-72");
  });

  // jsdom does no layout: a short phone viewport needs a real browser to prove every row is reachable.
  it("scrolls the stacked body, so a tall graph and a capped list never clip the lower rows", async () => {
    await mountMap();

    const root = wrapper.get('[data-test="incident-map"]').classes();
    expect(root).toContain("max-lg:overflow-y-auto");
    expect(root).not.toContain("overflow-y-auto");
  });

  it("caps the stacked list so it scrolls inside the page", async () => {
    await mountMap();

    expect(wrapper.get('[data-test="incident-map-not-on-graph"]').classes()).toContain(
      "max-lg:max-h-[40vh]",
    );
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

  it("says quiet dependencies are missing above the page's map too", async () => {
    const graph = await mountMap();
    await load(graph, overlay(), { neighbourhood: "failed" });

    expect(wrapper.find('[data-test="incident-map-notice-neighbourhood"]').exists()).toBe(true);
    expect(graphShown()).toBe(true);
  });

  it("refreshes with a window the parent re-anchored in the same call", async () => {
    await mountMap();
    refreshes.length = 0;
    const later = { startTime: 2_000_000, endTime: 902_000_000 };

    void wrapper.setProps({ timeRange: later });
    await wrapper.vm.refresh();

    expect(refreshes).toEqual([later]);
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

    it("shows a plain sentence, not a graph or a link to itself, when its service is not on the graph", async () => {
      const graph = await mountMap({ subject });
      await load(
        graph,
        overlay({ not_on_graph: [{ incident: subject.incident, reason: "not_in_graph" }] }),
      );

      expect(wrapper.get('[data-test="incident-map-unplaced-not_in_graph"]').text()).toBe(
        "Its service, payments, is not on the service graph in this window.",
      );
      expect(wrapper.find('[data-test="incident-map-not-on-graph"]').exists()).toBe(false);
      expect(wrapper.find("button").exists()).toBe(false);
      expect(graphShown()).toBe(false);
    });

    it.each(["failed", "skipped_large", "truncated"])(
      "says quiet dependencies are missing when the neighbourhood read is %s",
      async (status) => {
        const graph = await mountMap({ subject });
        await load(
          graph,
          overlay({ not_on_graph: [{ incident: subject.incident, reason: "not_in_graph" }] }),
          { neighbourhood: status },
        );

        expect(wrapper.get('[data-test="incident-map-notice-neighbourhood"]').text()).toBe(
          "Dependencies with no traffic in this window couldn't be loaded, so they aren't shown.",
        );
        expect(wrapper.find('[data-test="incident-map-unplaced-not_in_graph"]').exists()).toBe(
          true,
        );
      },
    );

    it.each([["ok"], [undefined]])(
      "adds no neighbourhood notice when the read is %s",
      async (status) => {
        const graph = await mountMap({ subject });
        await load(graph, overlay(), status ? { neighbourhood: status } : undefined);

        expect(wrapper.find('[data-test="incident-map-notice-neighbourhood"]').exists()).toBe(
          false,
        );
      },
    );

    it("keeps the graph mounted behind the reason, so a new window still reads it", async () => {
      const graph = await mountMap({ subject });
      await load(
        graph,
        overlay({ not_on_graph: [{ incident: subject.incident, reason: "not_in_graph" }] }),
      );
      expect(wrapper.findComponent({ name: "ServiceGraph" }).exists()).toBe(true);

      await load(graph, overlay());

      expect(wrapper.find('[data-test="incident-map-unplaced-not_in_graph"]').exists()).toBe(false);
      expect(graphShown()).toBe(true);
    });

    it("says there is no graph data for the incident, not that no incidents opened, when empty", async () => {
      await mountMap({ subject });

      expect(wrapper.get('[data-test="incident-map-empty"]').text()).toContain(
        "No service graph data in this window",
      );
    });
  });

  describe("before anything has loaded", () => {
    it("claims nothing about the window in the not-on-graph list, before a load or after a failure", async () => {
      const graph = await mountMap();
      const claims = () => wrapper.find('[data-test="incident-map-not-on-graph-empty"]').exists();
      expect(claims()).toBe(false);
      expect(wrapper.find('[data-test="incident-map-not-on-graph-count"]').exists()).toBe(false);

      await load(graph, overlay());
      expect(claims()).toBe(true);
      expect(
        wrapper
          .get('[data-test="incident-map-not-on-graph"]')
          .findComponent({ name: "OEmptyState" })
          .props("size"),
      ).toBe("compact");

      graph.vm.$emit("load-failed", 500);
      await flushPromises();
      expect(claims()).toBe(false);
    });

    it("tells its page each time a read lands", async () => {
      const graph = await mountMap();

      await load(graph, overlay());
      await load(graph, overlay());

      expect(wrapper.emitted("loaded")).toHaveLength(2);
    });
  });

  describe("fitting the view", () => {
    it("fits every drawn node in the Service map tab, and the focus's neighbours on the page", async () => {
      const tab = await mountMap({
        subject: { incident: incident("pay", "payments"), around: ["payments"] },
      });
      expect(tab.props("fitAll")).toBe(true);
      wrapper.unmount();

      expect((await mountMap()).props("fitAll")).toBe(false);
    });
  });

  describe("with nothing to draw", () => {
    it("does not say the window is empty while its incidents are listed as not on the graph", async () => {
      const graph = await mountMap();
      await load(
        graph,
        overlay({
          incidents: [],
          not_on_graph: [{ incident: incident("x", undefined), reason: "no_service" }],
        }),
      );

      const empty = wrapper.get('[data-test="incident-map-empty"]');
      expect(empty.text()).toContain("None of the incidents in this window are on the graph");
      expect(empty.text()).not.toContain("No incidents in this window");
    });

    it("says no incidents are in the window, with no span-metrics advice or jump card", async () => {
      await mountMap();

      const empty = wrapper.get('[data-test="incident-map-empty"]');
      expect(empty.text()).toContain("No incidents in this window");
      expect(empty.text()).toContain("Incidents that open will appear here.");
      expect(empty.text()).not.toMatch(/span metrics/i);
      expect(wrapper.find('[data-test="service-graph-no-data-jump-to-data-card"]').exists()).toBe(
        false,
      );
    });
  });

  describe("when the service graph is forbidden", () => {
    it("shows a plain reason instead of the graph on a 403, and drops it on the next good read", async () => {
      const graph = await mountMap();
      graph.vm.$emit("load-failed", 403);
      await flushPromises();

      expect(wrapper.get('[data-test="incident-map-forbidden"]').text()).toContain(
        "You don't have access to this map's data.",
      );
      expect(graphShown()).toBe(false);

      await load(graph, overlay());
      expect(wrapper.find('[data-test="incident-map-forbidden"]').exists()).toBe(false);
      expect(graphShown()).toBe(true);
    });

    it("leaves any other failure to the graph's own error state", async () => {
      const graph = await mountMap();
      graph.vm.$emit("load-failed", 500);
      await flushPromises();

      expect(wrapper.find('[data-test="incident-map-forbidden"]').exists()).toBe(false);
      expect(graphShown()).toBe(true);
    });
  });
});
