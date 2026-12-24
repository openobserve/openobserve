// Copyright 2026 OpenObserve Inc.

import { afterEach, expect, it, vi } from "vitest";
import * as echarts from "echarts/core";
import { SVGRenderer } from "echarts/renderers";
import "./CustomChartRenderer.vue";

// Only this spec needs SVG: jsdom has no canvas to draw on.
echarts.use([SVGRenderer]);

afterEach(() => vi.restoreAllMocks());

const render = (option: any) => {
  const chart = echarts.init(null, null, { renderer: "svg", ssr: true, width: 400, height: 300 });
  chart.setOption({ animation: false, ...option });
  const svg = chart.renderToSVGString();
  chart.dispose();
  return svg;
};

it("registers what the home and service identity charts draw", () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const pie = render({
    title: { text: "Alerts title" },
    tooltip: {},
    legend: {},
    graphic: [{ type: "text", left: "center", top: "middle", style: { text: "ring-total" } }],
    series: [{ type: "pie", data: [{ name: "healthy", value: 3 }] }],
  });
  const bar = render({
    xAxis: { type: "category", data: ["ok"] },
    yAxis: { type: "value" },
    series: [{ type: "bar", data: [7], label: { show: true, formatter: "bar-label" } }],
  });
  expect(pie).toContain("Alerts title");
  expect(pie).toContain("healthy");
  expect(pie).toContain("ring-total");
  expect(bar).toContain("bar-label");
  expect(error).not.toHaveBeenCalled();
});

it("keeps the containLabel layout the full echarts build installs for every chart", () => {
  const logged = [vi.spyOn(console, "log"), vi.spyOn(console, "warn"), vi.spyOn(console, "error")];
  logged.forEach((spy) => spy.mockImplementation(() => {}));
  render({
    grid: { containLabel: true },
    xAxis: { type: "category", data: ["ok"] },
    yAxis: { type: "value" },
    series: [{ type: "bar", data: [7] }],
  });
  const messages = logged.flatMap((spy) => spy.mock.calls.flat().map(String));
  expect(messages.filter((message) => message.includes("containLabel"))).toEqual([]);
});
