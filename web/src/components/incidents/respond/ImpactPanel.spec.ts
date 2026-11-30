import { QueryClient, VueQueryPlugin } from "@tanstack/vue-query";
import { flushPromises, mount } from "@vue/test-utils";
import { describe, expect, it, vi } from "vitest";
import { createStore } from "vuex";
import type { IncidentBrief, IncidentTopology } from "@/services/incidents";
import serviceGraph from "@/services/service_graph";
import { axiosReply } from "@/test/unit/helpers/mockService";
import ImpactPanel from "./ImpactPanel.vue";

function panel(
  brief: IncidentBrief,
  lens: "errors" | "traffic" | "dependency" = "errors",
  topology?: IncidentTopology,
) {
  return mount(ImpactPanel, {
    props: { brief, org: "org", timezone: "UTC", lens, topology, active: true },
    global: {
      plugins: [[VueQueryPlugin, { queryClient: new QueryClient() }], createStore({ state: {} })],
    },
  });
}

describe("ImpactPanel", () => {
  it("shows missing data without a headline zero or a chart", () => {
    const wrapper = panel({ computed_at: 1, impact: { availability: "no_data" } });
    expect(wrapper.text()).toContain("Not measured: data missing");
    expect(wrapper.text()).not.toContain("0%");
    wrapper.unmount();
  });

  it("names the restricted impact stream without exposing other sections", () => {
    const wrapper = panel({
      computed_at: 1,
      impact: { availability: "error" },
      hidden: [
        { section: "impact", stream_type: "logs", stream: "orders" },
        { section: "changes", stream_type: "logs", stream: "deploys" },
      ],
    });
    expect(wrapper.text()).toContain("Hidden: needs read on stream orders");
    expect(wrapper.text()).not.toContain("deploys");
    wrapper.unmount();
  });

  it("reserves Traffic for a measured traffic series", () => {
    const wrapper = panel(
      { computed_at: 1, impact: { availability: "measured", value: 7 } },
      "traffic",
    );
    expect(wrapper.text()).toContain("Not measured");
    expect(wrapper.text()).not.toContain("7%");
    wrapper.unmount();
  });

  it.each([true, false])("restricts shares to known incident topology (%s)", async (known) => {
    const topology = vi.spyOn(serviceGraph, "getCurrentTopology").mockResolvedValue(
      axiosReply({
        edges: [
          { from: "orders", to: "db" },
          { from: "orders", to: "other" },
        ],
      }),
    );
    const history = vi.spyOn(serviceGraph, "getEdgeHistory").mockResolvedValue(
      axiosReply({
        data_points: [
          {
            timestamp: 1,
            total_requests: 10,
            failed_requests: 2,
            p50_latency_ns: 0,
            p95_latency_ns: 0,
            p99_latency_ns: 0,
          },
        ],
      }),
    );
    const node = (service_name: string) => ({
      service_name,
      alert_id: service_name,
      alert_name: service_name,
      alert_count: 1,
      first_fired_at: 1,
      last_fired_at: 1,
    });
    const wrapper = panel(
      {
        computed_at: 10,
        onset: { at: 1, precision_secs: 60 },
        impact: {
          availability: "measured",
          value: 7,
          scope: { services: ["orders"], envs: [], regions: [] },
        },
      },
      "dependency",
      known
        ? {
            nodes: [node("orders"), node("db")],
            edges: [{ from_node_index: 0, to_node_index: 1, edge_type: "service_dependency" }],
            related_incident_ids: [],
          }
        : undefined,
    );
    try {
      await flushPromises();
      await vi.waitFor(() => expect(wrapper.text()).toContain("orders → db"));
      if (known) {
        expect(history).toHaveBeenCalledExactlyOnceWith(
          "org",
          expect.objectContaining({ client_service: "orders", server_service: "db" }),
          expect.any(AbortSignal),
        );
        expect(wrapper.text()).toContain("100%");
        expect(wrapper.text()).not.toContain("orders → other");
      } else {
        expect(history).not.toHaveBeenCalled();
        expect(wrapper.text()).toContain("orders → other");
        expect(wrapper.text()).not.toContain("%");
      }
    } finally {
      wrapper.unmount();
      topology.mockRestore();
      history.mockRestore();
    }
  });
});
