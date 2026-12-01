import { flushPromises, mount } from "@vue/test-utils";
import type { EChartsOption } from "echarts";
import { describe, expect, it, vi } from "vitest";
import { createStore } from "vuex";
import type { IncidentBrief, IncidentImpactSource } from "@/services/incidents";
import ImpactPanel from "./ImpactPanel.vue";

vi.mock("@/components/dashboards/panels/ChartRenderer.vue", () => ({
  __esModule: true,
  default: { name: "ChartRenderer", props: ["data"], render: () => null },
}));

// The test canvas mock under-measures text, so give labels a browser-like width.
vi.mock("@/utils/dashboard/chartDimensionUtils", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/dashboard/chartDimensionUtils")>()),
  calculateWidthText: (text: string) => text.length * 7,
}));

function panel(brief: IncidentBrief, lens: "errors" | "traffic" | "dependency" = "errors") {
  return mount(ImpactPanel, {
    props: { brief, timezone: "UTC", lens },
    global: { plugins: [createStore({ state: {} })] },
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

  it.each<{ source: IncidentImpactSource; label: string }>([
    { source: { kind: "slo", id: "slo", name: "Orders" }, label: "from SLO traffic" },
    {
      source: { kind: "traces_red", service: "orders", stream: "requests" },
      label: "from traces",
    },
  ])(
    "shows the wire traffic rate, baseline and failed counts $label",
    async ({ source, label }) => {
      await import("@/components/dashboards/panels/ChartRenderer.vue");
      const wrapper = panel(
        {
          computed_at: 60_000_001,
          impact: {
            availability: "measured",
            value: 7,
            traffic: {
              source,
              series: [[1, 6600]],
              baseline: 2200,
              value: 6600,
              ratio: 3,
              failed_per_min: 260,
              failed_total: 520,
            },
          },
        },
        "traffic",
      );
      expect(wrapper.text()).toContain("6,600/min");
      expect(wrapper.text()).toContain("normal 2,200/min");
      expect(wrapper.text()).toContain("≈260 failed requests/min");
      expect(wrapper.text()).toContain("520 failed requests total");
      expect(wrapper.text()).toContain(label);
      await flushPromises();
      const { options }: { options: EChartsOption } = wrapper
        .getComponent({ name: "ChartRenderer" })
        .props("data");
      const { yAxis, grid } = options;
      if (!yAxis || Array.isArray(yAxis) || yAxis.type !== "value") {
        throw new Error("Expected a value axis");
      }
      const formatter = yAxis.axisLabel?.formatter;
      if (typeof formatter !== "function" || !grid || Array.isArray(grid)) {
        throw new Error("Expected a tick formatter and chart grid");
      }
      expect(formatter(2_400, 0, null)).toBe("2,400/min");
      expect(grid.left).toBeGreaterThan(36);
      wrapper.unmount();
    },
  );

  it("uses the brief's dependency shares with the total across all edges", () => {
    const wrapper = panel(
      {
        computed_at: 10,
        impact: {
          availability: "measured",
          value: 7,
          dependency: {
            service: "orders",
            edges: [
              { server: "db", failed: 6_202, requests: 10_000 },
              { server: "other", failed: 2_596, requests: 10_000 },
              { server: "cache", failed: 1_202, requests: 10_000 },
            ],
            failed_total: 10_000,
            top_share: 0.6202,
          },
        },
      },
      "dependency",
    );
    expect(wrapper.text()).toContain("orders → db");
    expect(wrapper.findAll("li").map((row) => row.get("span:last-child").text())).toEqual([
      "62%",
      "26%",
      "12%",
    ]);
    wrapper.unmount();
  });

  it.each([
    ["count", 1_284, 2_468, "1,284", "normal 2,468"],
    ["percent", 7, 3, "7%", "normal 3%"],
    [undefined, 7, 3, "7%", "normal 3%"],
  ] as const)(
    "formats the error signal with unit %s",
    (unit, value, baseline, headline, normal) => {
      const wrapper = panel({
        computed_at: 10,
        impact: {
          availability: "measured",
          value,
          baseline,
          source: { kind: "slo", id: "slo", name: "Orders" },
          unit,
        },
      });
      expect(wrapper.text()).toContain(normal);
      expect(wrapper.get("strong").text()).toBe(headline);
      wrapper.unmount();
    },
  );
});
