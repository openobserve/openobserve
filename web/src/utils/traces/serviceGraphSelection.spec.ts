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

import { afterEach, describe, expect, it } from "vitest";
import * as echarts from "echarts";
import {
  convertServiceGraphToNetwork,
  convertServiceGraphToTree,
  serviceGraphFocusIds,
} from "./convertTraceData";
import {
  drawServiceGraphFocus,
  findSeriesNode,
  NO_FOCUS,
  restoreFocusLabels,
  showFocusLabels,
  swapNodeImages,
  type FocusLabels,
} from "./serviceGraphSelection";

// Labels measure alike in every run, so overlap hiding picks the same winners.
(echarts as any).setPlatformAPI({
  measureText: (text: string) => ({ width: text === "国" ? 12 : String(text ?? "").length * 7 }),
});

let chart: echarts.ECharts;

afterEach(() => chart?.dispose());

const ssrChart = (option: any) => {
  chart = echarts.init(null as any, null, { renderer: "svg", ssr: true, width: 400, height: 400 });
  chart.setOption({ animation: false, ...option });
  chart.renderToSVGString();
  return (chart as any).getModel().getSeriesByIndex(0);
};

const newLabels = (): FocusLabels => ({ hidden: new Set(), shown: new Set() });

describe("findSeriesNode", () => {
  it("finds graph nodes and tree nodes at any depth", () => {
    const tree = [{ id: "root", children: [{ id: "a", children: [{ id: "b", name: "B" }] }] }];
    expect(findSeriesNode(tree, "b")?.name).toBe("B");
    expect(findSeriesNode([{ id: "x" }], "x")).toEqual({ id: "x" });
    expect(findSeriesNode(tree, "missing")).toBeUndefined();
  });
});

describe("showFocusLabels", () => {
  // Big nodes beside small ones: overlap hiding ranks labels by symbol area, so the small lose.
  const nodes = [
    { id: "big", name: "big-service-name", x: 100, y: 100, symbolSize: 40 },
    { id: "sel", name: "selected-service", x: 100, y: 104, symbolSize: 10 },
    { id: "big2", name: "other-big-service", x: 100, y: 300, symbolSize: 40 },
    { id: "nb", name: "neighbour-service", x: 100, y: 304, symbolSize: 10 },
    { id: "far", name: "far-service-name", x: 300, y: 200, symbolSize: 10 },
  ];
  const links = [{ source: "sel", target: "nb" }];
  const render = (hideOverlap = true) => {
    const series = ssrChart({
      series: [
        {
          type: "graph",
          layout: "none",
          roam: true,
          ...(hideOverlap ? { labelLayout: { hideOverlap: true } } : {}),
          label: { show: true, position: "right" },
          data: nodes,
          links,
        },
      ],
    });
    const data = series.getData();
    return (id: string) =>
      data
        .getItemGraphicEl(nodes.findIndex((n) => n.id === id))
        .getSymbolPath()
        .getTextContent();
  };
  const focusOn = (id: string | undefined) =>
    serviceGraphFocusIds({ type: "graph", data: nodes, links }, id);

  it("shows the selected node's and its neighbours' labels and hides the ones they collide with", () => {
    const label = render();
    expect(label("sel").ignore).toBe(true);
    expect(label("nb").ignore).toBe(true);
    const labels = newLabels();
    showFocusLabels(chart, focusOn("sel"), labels);
    expect(label("sel").ignore).toBe(false);
    expect(label("nb").ignore).toBe(false);
    expect(label("big").ignore).toBe(true);
    expect(label("big2").ignore).toBe(true);
    expect(label("big").states.emphasis.ignore).toBe(false);
    expect(label("far").ignore).toBe(false);
  });

  it("puts every label back when the selection goes, as overlap hiding left them", () => {
    const label = render();
    const labels = newLabels();
    showFocusLabels(chart, focusOn("sel"), labels);
    showFocusLabels(chart, NO_FOCUS, labels);
    expect(["big", "sel", "big2", "nb", "far"].map((id) => label(id).ignore)).toEqual([
      false,
      true,
      false,
      true,
      false,
    ]);
  });

  it("brings back a label it hid once zoom gives it room, on a chart without overlap hiding", () => {
    const label = render(false);
    const labels = newLabels();
    showFocusLabels(chart, focusOn("sel"), labels);
    expect(label("big").ignore).toBe(true);
    chart.dispatchAction({
      type: "graphRoam",
      seriesIndex: 0,
      zoom: 8,
      originX: 100,
      originY: 100,
    });
    chart.renderToSVGString();
    restoreFocusLabels(labels);
    showFocusLabels(chart, focusOn("sel"), labels);
    expect(label("big").ignore).toBe(false);
    expect(label("sel").ignore).toBe(false);
  });

  it("lets the selected name win over a neighbour label written on top of it", () => {
    const close = [
      { id: "sel", name: "selected-service", x: 100, y: 100, symbolSize: 10 },
      { id: "nb", name: "neighbour-service", x: 100, y: 104, symbolSize: 10 },
      // Sets the scale, so the other two stay a few pixels apart.
      { id: "far", name: "far", x: 300, y: 300, symbolSize: 10 },
    ];
    const pair = [{ source: "sel", target: "nb" }];
    const data = ssrChart({
      series: [
        {
          type: "graph",
          layout: "none",
          label: { show: true, position: "right" },
          data: close,
          links: pair,
        },
      ],
    }).getData();
    const label = (i: number) => data.getItemGraphicEl(i).getSymbolPath().getTextContent();
    const labels = newLabels();
    showFocusLabels(
      chart,
      serviceGraphFocusIds({ type: "graph", data: close, links: pair }, "sel"),
      labels,
    );
    expect(label(0).ignore).toBe(false);
    expect(label(1).ignore).toBe(true);
    restoreFocusLabels(labels);
    expect(label(1).ignore).toBe(false);
  });

  it("changes nothing for a node that is not drawn", () => {
    const label = render();
    showFocusLabels(chart, focusOn("missing"), newLabels());
    expect(label("sel").ignore).toBe(true);
    expect(label("big").ignore).toBe(false);
  });
});

describe("drawServiceGraphFocus", () => {
  const ring = (item: any) => `ring:${item.id}`;
  const star = (count: number) => ({
    nodes: Array.from({ length: count }, (_, i) => ({
      id: `n${i}`,
      label: `n${i}`,
      requests: 1,
      errors: 0,
    })),
    edges: Array.from({ length: count - 1 }, (_, i) => ({
      from: "n0",
      to: `n${i + 1}`,
      total_requests: 1,
      failed_requests: 0,
    })),
  });
  const graph = () => {
    const input = star(120);
    input.edges.push({ from: "n1", to: "n2", total_requests: 1, failed_requests: 0 });
    const { options } = convertServiceGraphToNetwork(input, "layered", undefined, false);
    const series = options.series[0] as any;
    const model = ssrChart(options);
    return { series, model, data: model.getData(), edgeData: model.getEdgeData() };
  };
  const path = (data: any, id: string) => {
    for (let i = 0; i < data.count(); i++)
      if (data.getRawDataItem(i).id === id) return data.getItemGraphicEl(i).getSymbolPath();
  };
  // Counts the elements whose states the focus pass set.
  const countRestyles = (els: any[]) => {
    const touched = new Set<any>();
    for (const el of els) {
      const own = el.useStates.bind(el);
      el.useStates = (...args: any[]) => {
        touched.add(el);
        return own(...args);
      };
    }
    return touched;
  };

  it("fades the rest of a large graph, rings the selection and leaves its neighbourhood alone", () => {
    const { series, data, edgeData } = graph();
    drawServiceGraphFocus(chart, NO_FOCUS, serviceGraphFocusIds(series, "n1"), ring);
    expect(path(data, "n1").currentStates).toEqual(["sgRing"]);
    expect(path(data, "n1").style.image).toBe("ring:n1");
    expect(path(data, "n0").currentStates).toEqual([]);
    expect(path(data, "n2").currentStates).toEqual([]);
    expect(path(data, "n3").currentStates).toEqual(["sgFaded"]);
    expect(path(data, "n3").style.opacity).toBe(0.25);
    expect(path(data, "n3").getTextContent().style.opacity).toBe(0.25);
    const line = (from: string, to: string) => {
      for (let i = 0; i < edgeData.count(); i++) {
        const raw = edgeData.getRawDataItem(i);
        if (raw.source === from && raw.target === to) return edgeData.getItemGraphicEl(i);
      }
    };
    expect(line("n0", "n1").childAt(0).currentStates).toEqual([]);
    expect(line("n0", "n3").childAt(0).currentStates).toEqual(["sgFaded"]);
    expect(line("n0", "n3").childAt(0).style.opacity).toBe(0.1);
  });

  it("restyles only the nodes and edges whose focus changes on the next click", () => {
    const { series, model, data, edgeData } = graph();
    const first = serviceGraphFocusIds(series, "n1");
    drawServiceGraphFocus(chart, NO_FOCUS, first, ring);
    const nodes = Array.from({ length: data.count() }, (_, i) =>
      data.getItemGraphicEl(i).getSymbolPath(),
    );
    const edges: any[] = [];
    for (let i = 0; i < edgeData.count(); i++)
      edgeData.getItemGraphicEl(i).eachChild((c: any) => edges.push(c));
    const touched = countRestyles([...nodes, ...edges]);
    const second = serviceGraphFocusIds(series, "n2");
    drawServiceGraphFocus(chart, first, second, ring);
    // n1 and n2 swap the ring; both stay in the shared neighbourhood {n0, n1, n2}.
    expect(touched.size).toBeLessThan(10);
    expect([...touched].filter((el) => nodes.includes(el))).toHaveLength(2);
    expect(path(data, "n1").currentStates).toEqual([]);
    expect(path(data, "n2").currentStates).toEqual(["sgRing"]);
    const edgeOf = (a: string, b: string) =>
      model
        .getGraph()
        .getNodeById(a)
        .edges.find((e: any) => e.node2.id === b || e.node1.id === b);
    const faded = (e: any) => edgeData.getItemGraphicEl(e.dataIndex).childAt(0).currentStates;
    expect(faded(edgeOf("n0", "n1"))).toEqual(["sgFaded"]);
    expect(faded(edgeOf("n0", "n2"))).toEqual([]);
    drawServiceGraphFocus(chart, second, NO_FOCUS, ring);
    expect(nodes.every((el) => el.currentStates.length === 0)).toBe(true);
    expect(edges.every((el) => el.currentStates.length === 0)).toBe(true);
  });

  it("keeps the focus and the bold name through hover and a click on the selection's edge", () => {
    const { series, data } = graph();
    drawServiceGraphFocus(chart, NO_FOCUS, serviceGraphFocusIds(series, "n1"), ring);
    const label = path(data, "n1").getTextContent();
    expect(label.style.fontWeight).toBe("bold");
    chart.dispatchAction({ type: "highlight", seriesIndex: 0, name: "n3" });
    // ECharts applies hover and select states on its next frame.
    (chart as any)._onframe();
    expect(path(data, "n3").currentStates).toEqual(["sgFaded", "emphasis"]);
    chart.dispatchAction({ type: "downplay", seriesIndex: 0, name: "n3" });
    // What ECharts dispatches for a click on the first edge, n0 -> n1.
    chart.dispatchAction({
      type: "select",
      seriesIndex: 0,
      dataType: "edge",
      dataIndexInside: 0,
      isFromClick: true,
    });
    (chart as any)._onframe();
    expect(path(data, "n1").currentStates).toEqual(["sgRing"]);
    expect(label.style.fontWeight).toBe("bold");
    expect(path(data, "n3").currentStates).toEqual(["sgFaded"]);
    drawServiceGraphFocus(chart, serviceGraphFocusIds(series, "n1"), NO_FOCUS, ring);
    expect(label.style.fontWeight).not.toBe("bold");
  });

  it("fades a large tree outside the selected node's parent and children", () => {
    const input = star(120);
    input.nodes.push({ id: "leaf", label: "leaf", requests: 1, errors: 0 });
    input.edges.push({ from: "n1", to: "leaf", total_requests: 1, failed_requests: 0 });
    const { options } = convertServiceGraphToTree(input, "horizontal", false, 700);
    const series = options.series[0] as any;
    const data = ssrChart(options).getData();
    drawServiceGraphFocus(chart, NO_FOCUS, serviceGraphFocusIds(series, "n1"), ring);
    const el = (id: string) => {
      for (let i = 0; i < data.count(); i++)
        if (data.getRawDataItem(i).id === id) return data.getItemGraphicEl(i);
    };
    expect(el("n1").getSymbolPath().currentStates).toEqual(["sgRing"]);
    const { rich } = el("n1").getSymbolPath().getTextContent().style;
    expect(rich.name.fontWeight).toBe("bold");
    expect(rich.requests.fontWeight).toBe("normal");
    expect(el("leaf").getSymbolPath().currentStates).toEqual([]);
    expect(el("n0").getSymbolPath().currentStates).toEqual([]);
    expect(el("n2").getSymbolPath().currentStates).toEqual(["sgFaded"]);
    expect(el("n1").__edge.currentStates).toEqual([]);
    expect(el("n2").__edge.currentStates).toEqual(["sgFaded"]);
  });
});

describe("swapNodeImages", () => {
  it("swaps only the images that changed and keeps the selection ring on top", () => {
    const { options } = convertServiceGraphToNetwork(
      {
        nodes: [
          { id: "a", label: "a" },
          { id: "b", label: "b" },
        ],
        edges: [],
      },
      "layered",
      undefined,
      false,
    );
    const series = options.series[0] as any;
    const data = ssrChart(options).getData();
    const pathOf = (i: number) => data.getItemGraphicEl(i).getSymbolPath();
    drawServiceGraphFocus(chart, NO_FOCUS, serviceGraphFocusIds(series, "a"), () => "ring:a");
    const before = pathOf(1).style.image;
    swapNodeImages(chart, "a", (item, selected) =>
      item.id === "a" ? (selected ? "blob:ring-a" : "blob:a") : series.data[1].symbol.slice(8),
    );
    expect(pathOf(0).style.image).toBe("blob:ring-a");
    expect(pathOf(0).currentStates).toEqual(["sgRing"]);
    expect(pathOf(1).style.image).toBe(before);
    drawServiceGraphFocus(chart, serviceGraphFocusIds(series, "a"), NO_FOCUS, () => "");
    expect(pathOf(0).style.image).toBe("blob:a");
  });
});
