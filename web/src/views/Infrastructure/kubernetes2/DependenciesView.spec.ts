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
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { defineComponent, h } from "vue";
import { routerKey } from "vue-router";
import i18n from "@/locales";
import searchService from "@/services/search";
import { queryClient } from "@/composables/query/queryClient";
import { parseUrlState } from "./kubernetesUrlState";
import { FAILED_STREAM, FLOW_STREAM } from "./dependencyGraph";
import DependenciesView from "./DependenciesView.vue";

vi.mock("@/services/search", () => ({ default: { metrics_query: vi.fn() } }));

const metricsQuery = vi.mocked(searchService.metrics_query);
const push = vi.fn();

const MapStub = defineComponent({
  name: "DependencyMap",
  props: ["nodes", "edges", "selectedEdgeId", "label", "legend", "fullscreen"],
  emits: ["open", "select", "toggleFullscreen"],
  setup() {
    return () => h("div", { "data-test": "map-stub" });
  },
});

// A tooltip's text is rendered only while it is open, so the stub prints it inline.
const TooltipStub = defineComponent({
  name: "OTooltip",
  props: ["content"],
  setup(props, { slots }) {
    return () =>
      h("span", { "data-test": "tooltip" }, [props.content, slots.content?.(), slots.default?.()]);
  },
});

const MIN_US = 60_000_000;
const END = 1_800_000_000_000_000;

type End = [namespace: string, type: string, name: string];

const row = (src: End, dst: End, direction: string, value: number) => ({
  metric: {
    k8s_cluster: "prod",
    k8s_src_namespace: src[0],
    k8s_src_owner_type: src[1],
    k8s_src_owner_name: src[2],
    k8s_dst_namespace: dst[0],
    k8s_dst_owner_type: dst[1],
    k8s_dst_owner_name: dst[2],
    direction,
  },
  value: [1, String(value)],
});

const WEB: End = ["frontend", "Deployment", "web"];
const API: End = ["backend", "Deployment", "api"];
const DNS: End = ["kube-system", "Deployment", "coredns"];

const WEB_ID = "prod/frontend/Deployment/web";
const API_ID = "prod/backend/Deployment/api";

const FLOWS = [
  row(WEB, API, "request", 2048),
  row(API, WEB, "response", 4096),
  row(API, DNS, "request", 10),
  row(["", "Node", "n1"], ["", "Node", "n2"], "unknown", 100),
];

// A failedQuery row: attempts from the client `src` to `dst` that failed for `reason`.
const failure = (src: End, dst: End, reason: string, value: number) => {
  const { direction: _direction, ...metric } = row(src, dst, "", 0).metric;
  return { metric: { ...metric, reason }, value: [1, String(value)] };
};

const CACHE: End = ["backend", "Deployment", "cache"];

const isFailedQuery = (query: string) => decodeURIComponent(query).includes(FAILED_STREAM);

describe("DependenciesView", () => {
  let wrapper: VueWrapper<any>;

  const mountView = async (props: Record<string, any> = {}, attachTo?: HTMLElement) => {
    wrapper = mount(DependenciesView, {
      attachTo,
      props: {
        state: parseUrlState({ view: "dependencies" }),
        cluster: "prod",
        namespaceOptions: [],
        range: { start: END - 60 * MIN_US, end: END, relative: true },
        orgId: "org1",
        refreshNonce: 0,
        hasStream: (name: string) => name === FLOW_STREAM,
        ...props,
      },
      global: {
        plugins: [i18n],
        provide: { [routerKey as symbol]: { push } },
        stubs: { DependencyMap: MapStub, OTooltip: TooltipStub },
      },
    });
    await flushPromises();
    return wrapper;
  };

  const chart = () => wrapper.findComponent(MapStub);
  const edges = () => chart().props("edges");
  const nodes = () => chart().props("nodes");
  const testId = (id: string) => wrapper.find(`[data-test="${id}"]`);
  const setMode = async (mode: string) => {
    await testId(`k8s2-deps-collapse-${mode}`).trigger("click");
    await flushPromises();
  };

  beforeEach(() => {
    vi.clearAllMocks();
    queryClient.clear();
    metricsQuery.mockResolvedValue({ data: { data: { result: FLOWS } } } as any);
  });

  afterEach(() => wrapper?.unmount());

  it("asks for the cluster's flows, rated over the selected range", async () => {
    await mountView();
    const sent = decodeURIComponent((metricsQuery.mock.calls[0][0] as any).query);
    expect(sent).toContain('obi_network_flow_bytes{k8s_cluster="prod", ');
    expect(sent).toContain("[3600s]");
    expect(testId("k8s2-deps-caption").text()).toContain("1h");
  });

  it("sizes each edge from the totals query, sent alongside at the same time", async () => {
    const totals = [{ ...FLOWS[0], value: [1, "8192"] }];
    metricsQuery.mockImplementation(async ({ query }: any) => ({
      data: { data: { result: decodeURIComponent(query).includes("max by") ? totals : FLOWS } },
    }));
    await mountView();
    const [flows, sizes] = metricsQuery.mock.calls.map(([q]: any) => q);
    expect(decodeURIComponent(sizes.query)).toContain("max by (k8s_cluster, ");
    expect(sizes.end_time).toBe(flows.end_time);
    expect(edges()[0]).toMatchObject({
      source: "prod/frontend/Deployment/web",
      total: 8192 + 4096,
    });
  });

  it.each([
    [1, "over 5m"],
    [7 * 24 * 60, "over 1d"],
  ])("states the rate window actually used for a %s minute range", async (minutes, text) => {
    await mountView({ range: { start: END - minutes * MIN_US, end: END, relative: true } });
    expect(testId("k8s2-deps-caption").text()).toContain(text);
  });

  it("names a window that is not a whole number of hours in minutes", async () => {
    await mountView({ range: { start: END - 90 * MIN_US, end: END, relative: true } });
    expect(testId("k8s2-deps-caption").text()).toContain("over 90m");
  });

  it("draws one edge per pair and hides system namespaces and node-to-node traffic by default", async () => {
    await mountView();
    expect(edges()).toHaveLength(1);
    expect(edges()[0]).toMatchObject({
      source: "prod/frontend/Deployment/web",
      target: "prod/backend/Deployment/api",
      directed: true,
    });
    expect(nodes().map((n: any) => n.label)).toEqual(["web", "api"]);
    expect(nodes().map((n: any) => n.detail)).toEqual([
      "Deployment in frontend",
      "Deployment in backend",
    ]);
    const legend = chart().props("legend");
    expect(legend.map((l: any) => l.label)).toEqual(["backend", "frontend"]);
    expect(nodes().map((n: any) => n.color)).toEqual([legend[1].color, legend[0].color]);
    expect(nodes()[0].position.x).toBeLessThan(nodes()[1].position.x);
    expect(chart().props("label")).toBe("Dependency map of 1 connection");
  });

  it("shows system namespaces and node traffic once switched on, keeping the switches in the URL", async () => {
    await mountView();
    await testId("k8s2-deps-show-system-btn").trigger("click");
    await testId("k8s2-deps-show-node-traffic-btn").trigger("click");
    expect(wrapper.emitted("update")).toEqual([[{ system: true }], [{ nodeTraffic: true }]]);
    await wrapper.setProps({
      state: parseUrlState({ view: "dependencies", system: "true", nodeTraffic: "true" }),
    });
    expect(edges()).toHaveLength(3);
    const node = nodes().find((n: any) => n.id === "prod/node/n1");
    expect(node).toMatchObject({ label: "n1", detail: "Node", icon: "dns", clickable: true });
    expect(node.title).toContain("Host processes and host-network pods");
    expect(node.position.x).toBeGreaterThan(
      nodes().find((n: any) => n.label === "coredns").position.x,
    );
  });

  it("opens the workload drawer from a node click", async () => {
    await mountView();
    chart().vm.$emit("open", "prod/backend/Deployment/api");
    expect(wrapper.emitted("open")).toEqual([
      [{ kind: "deployment", cluster: "prod", namespace: "backend", name: "api" }],
    ]);
  });

  it("opens a details panel with the bytes each way from an edge click", async () => {
    await mountView();
    const id = edges()[0].id;
    chart().vm.$emit("select", id);
    await flushPromises();
    expect(chart().props("selectedEdgeId")).toBe(id);
    const ways = wrapper.findAll('[data-test="k8s2-deps-edge-way"]').map((w) => w.text());
    expect(ways[0]).toMatch(/^web to api: approximately 2(\.0+)?\s?KB\/s$/);
    expect(ways[1]).toMatch(/^api to web: approximately 4(\.0+)?\s?KB\/s$/);
    expect(testId("k8s2-deps-edge-split").text()).toContain("Request 33%, response 67%");
    await testId("k8s2-deps-edge-close").trigger("click");
    expect(testId("k8s2-deps-edge").exists()).toBe(false);
  });

  it.each([
    [
      "mostly unknown",
      [row(API, DNS, "unknown", 90), row(DNS, API, "unknown", 90)],
      "without seeing",
    ],
    [
      "called both ways",
      [row(WEB, API, "request", 50), row(API, WEB, "request", 50)],
      "both act as client",
    ],
  ])("explains an undirected edge that is %s", async (_case, result, text) => {
    metricsQuery.mockResolvedValue({ data: { data: { result } } } as any);
    await mountView({
      state: parseUrlState({ view: "dependencies", namespace: "backend", system: "true" }),
    });
    chart().vm.$emit("select", edges()[0].id);
    await flushPromises();
    expect(testId("k8s2-deps-edge-undirected").text()).toContain(text);
  });

  it("clears only the namespace filter and search, leaving the switches as they are", async () => {
    await mountView({ state: parseUrlState({ view: "dependencies", namespace: "backend" }) });
    const header = wrapper.findComponent({ name: "K8sListHeader" });
    expect(header.props("filtered")).toBe(false);
    header.vm.$emit("clear");
    await flushPromises();
    expect(wrapper.emitted("update")).toEqual([[{ namespaces: [], search: "" }]]);
  });

  it("closes the edge panel on Escape and on empty map space", async () => {
    await mountView();
    chart().vm.$emit("select", edges()[0].id);
    await flushPromises();
    // From anywhere on the page, as after a mouse click on an edge, which leaves focus on the body.
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await flushPromises();
    expect(testId("k8s2-deps-edge").exists()).toBe(false);
    chart().vm.$emit("select", edges()[0].id);
    await flushPromises();
    chart().vm.$emit("select", null);
    await flushPromises();
    expect(testId("k8s2-deps-edge").exists()).toBe(false);
  });

  it("offers to show what the switches hide when they alone hide every edge", async () => {
    metricsQuery.mockResolvedValue({ data: { data: { result: [FLOWS[2], FLOWS[3]] } } } as any);
    await mountView();
    const empty = testId("k8s2-deps-empty");
    expect(empty.text()).toContain("which the switches above hide");
    await empty.find("button").trigger("click");
    expect(wrapper.emitted("update")).toEqual([
      [{ system: true, nodeTraffic: true, lowTraffic: true, failed: true }],
    ]);
  });

  it("offers both to show what the switches hide and to clear a search they also hide", async () => {
    await mountView({ state: parseUrlState({ view: "dependencies", search: "coredns" }) });
    const empty = testId("k8s2-deps-empty");
    expect(empty.text()).toContain("which the switches above hide");
    const [show, clear] = empty.findAll("button");
    expect(clear.text()).toBe("Clear filters");
    await show.trigger("click");
    await clear.trigger("click");
    expect(wrapper.emitted("update")).toEqual([
      [{ system: true, nodeTraffic: true, lowTraffic: true, failed: true }],
      [{ namespaces: [], search: "" }],
    ]);
  });

  it("offers to clear the filters when the namespace filter or search hides every edge", async () => {
    await mountView({ state: parseUrlState({ view: "dependencies", search: "nothing" }) });
    await testId("k8s2-deps-empty").find("button").trigger("click");
    expect(wrapper.emitted("update")).toEqual([[{ namespaces: [], search: "" }]]);
  });

  it("leaves Escape alone while no edge panel is open, or to a dialog open over the page", async () => {
    await mountView();
    const esc = () => {
      const event = new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      });
      document.body.dispatchEvent(event);
      return event;
    };
    expect(esc().defaultPrevented).toBe(false);
    chart().vm.$emit("select", edges()[0].id);
    await flushPromises();
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    document.body.appendChild(dialog);
    expect(esc().defaultPrevented).toBe(false);
    await flushPromises();
    expect(testId("k8s2-deps-edge").exists()).toBe(true);
    dialog.remove();
    // One animating closed no longer takes it, nor does Escape typed in a text field.
    const closing = document.createElement("div");
    closing.setAttribute("role", "dialog");
    closing.setAttribute("data-state", "closed");
    document.body.appendChild(closing);
    const input = document.createElement("input");
    document.body.appendChild(input);
    input.focus();
    const typed = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    input.dispatchEvent(typed);
    expect(typed.defaultPrevented).toBe(false);
    input.remove();
    expect(esc().defaultPrevented).toBe(true);
    await flushPromises();
    expect(testId("k8s2-deps-edge").exists()).toBe(false);
    closing.remove();
  });

  it("returns focus to the list when the map dismisses a panel that holds it", async () => {
    await mountView({}, document.body);
    await testId("k8s2-deps-link").trigger("click");
    await flushPromises();
    expect(document.activeElement).toBe(testId("k8s2-deps-edge").element);
    chart().vm.$emit("select", null);
    await flushPromises();
    expect(testId("k8s2-deps-edge").exists()).toBe(false);
    expect(document.activeElement).toBe(testId("k8s2-deps-link").element);
  });

  it("leaves focus alone when the map dismisses a panel that does not hold it", async () => {
    await mountView({}, document.body);
    await testId("k8s2-deps-link").trigger("click");
    await flushPromises();
    (document.activeElement as HTMLElement).blur();
    chart().vm.$emit("select", null);
    await flushPromises();
    expect(testId("k8s2-deps-edge").exists()).toBe(false);
    expect(document.activeElement).toBe(document.body);
  });

  it("colours a namespace the same across the namespace filter, search and both switches", async () => {
    await mountView();
    const colour = (name: string) => nodes().find((n: any) => n.label === name)?.color;
    const before = { api: colour("api"), web: colour("web") };
    for (const query of [
      { system: "true", nodeTraffic: "true" },
      { namespace: "backend" },
      { search: "api" },
      { namespace: "frontend", system: "true" },
    ]) {
      await wrapper.setProps({ state: parseUrlState({ view: "dependencies", ...query }) });
      if (colour("api")) expect(colour("api")).toBe(before.api);
      if (colour("web")) expect(colour("web")).toBe(before.web);
    }
  });

  it("leaves colours alone when the inventory's namespaces arrive", async () => {
    await mountView();
    const before = nodes().map((n: any) => n.color);
    await wrapper.setProps({ namespaceOptions: ["aaa", "abc", "backend", "frontend", "zzz"] });
    expect(nodes().map((n: any) => n.color)).toEqual(before);
  });

  it("counts a picked system namespace's edges in the header total with the switch off", async () => {
    await mountView({ state: parseUrlState({ view: "dependencies", namespace: "kube-system" }) });
    const header = wrapper.findComponent({ name: "K8sListHeader" });
    // api -> coredns is drawn because kube-system is picked, so it is in the total too.
    expect(edges()).toHaveLength(1);
    expect(header.props("count")).toBeLessThanOrEqual(header.props("total"));
    expect(header.props("total")).toBe(2);
  });

  it("keeps an Escape it handles from reaching page-wide shortcuts, and only that one", async () => {
    await mountView();
    const shortcut = vi.fn();
    window.addEventListener("keydown", shortcut);
    try {
      const esc = () =>
        document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      esc();
      expect(shortcut).toHaveBeenCalledTimes(1);
      chart().vm.$emit("select", edges()[0].id);
      await flushPromises();
      esc();
      await flushPromises();
      expect(testId("k8s2-deps-edge").exists()).toBe(false);
      expect(shortcut).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener("keydown", shortcut);
    }
  });

  it("hides connections below 1 B/s until the low-traffic switch shows them", async () => {
    metricsQuery.mockResolvedValue({
      data: {
        data: { result: [...FLOWS, row(WEB, ["backend", "Deployment", "cache"], "request", 0.4)] },
      },
    } as any);
    await mountView();
    const header = wrapper.findComponent({ name: "K8sListHeader" });
    expect(edges().some((e: any) => e.target.endsWith("/cache"))).toBe(false);
    expect(header.props("total")).toBe(1);
    await testId("k8s2-deps-show-low-traffic-btn").trigger("click");
    expect(wrapper.emitted("update")).toEqual([[{ lowTraffic: true }]]);
    await wrapper.setProps({ state: parseUrlState({ view: "dependencies", lowTraffic: "true" }) });
    expect(edges().some((e: any) => e.target.endsWith("/cache"))).toBe(true);
    expect(header.props("total")).toBe(2);
  });

  it("totals the connections the switches leave in the header", async () => {
    await mountView({ state: parseUrlState({ view: "dependencies", namespace: "backend" }) });
    const header = wrapper.findComponent({ name: "K8sListHeader" });
    // web -> api, and api -> coredns, drawn because it touches the picked backend; node-to-node traffic stays off.
    expect(header.props("total")).toBe(2);
    await wrapper.setProps({
      state: parseUrlState({ view: "dependencies", namespace: "backend", nodeTraffic: "true" }),
    });
    expect(header.props("total")).toBe(3);
  });

  it("counts what it draws when there are too many endpoints", async () => {
    const many = Array.from({ length: 90 }, (_, i) =>
      row(["shop", "Deployment", `w${i}`], API, "request", 1000 - i),
    );
    metricsQuery.mockResolvedValue({ data: { data: { result: many } } } as any);
    await mountView();
    await setMode("expanded");
    expect(nodes()).toHaveLength(80);
    expect(testId("k8s2-list-count").text()).toContain("79 connections");
    expect(testId("k8s2-deps-capped").text()).toContain("Showing the 79 busiest of 90 connections");
  });

  it("explains and links to the Kubernetes data source when there is no flow stream", async () => {
    await mountView({ hasStream: () => false });
    expect(metricsQuery).not.toHaveBeenCalled();
    const empty = testId("k8s2-deps-no-stream");
    expect(empty.text()).toContain("obi_network_flow_bytes");
    expect(empty.text()).toContain("ebpf.network.enabled=true");
    await empty.find("button").trigger("click");
    expect(push).toHaveBeenCalledWith({
      name: "ingestFromKubernetes",
      query: { org_identifier: "org1" },
    });
  });

  it("says so when the range has no flows", async () => {
    metricsQuery.mockResolvedValue({ data: { data: { result: [] } } } as any);
    await mountView();
    expect(testId("k8s2-deps-no-flows").text()).toContain(
      "in the last 1h of the selected time range",
    );
  });

  it("offers a retry when the query fails", async () => {
    metricsQuery.mockRejectedValue(new Error("boom"));
    await mountView();
    expect(testId("k8s2-deps-error").exists()).toBe(true);
  });

  it("shows no access on a 403, as the map does", async () => {
    metricsQuery.mockRejectedValue(Object.assign(new Error("no"), { response: { status: 403 } }));
    await mountView();
    expect(testId("k8s2-deps-forbidden").exists()).toBe(true);
    expect(testId("k8s2-deps-error").exists()).toBe(false);
  });

  it("drops the old cluster's graph while the new cluster's flows load", async () => {
    await mountView();
    let resolve!: (value: unknown) => void;
    metricsQuery.mockReturnValue(new Promise((r) => (resolve = r)) as any);
    await wrapper.setProps({ cluster: "stage" });
    await flushPromises();
    expect(testId("k8s2-deps-loading").exists()).toBe(true);
    expect(chart().exists()).toBe(false);
    resolve({ data: { data: { result: FLOWS } } });
    await flushPromises();
    expect(chart().exists()).toBe(true);
  });

  it("drops the old window's graph on a range change but keeps it through a refresh", async () => {
    await mountView();
    let resolve!: (value: unknown) => void;
    metricsQuery.mockReturnValue(new Promise((r) => (resolve = r)) as any);
    await wrapper.setProps({
      range: { start: END - 59 * MIN_US, end: END + MIN_US, relative: true },
    });
    await flushPromises();
    expect(chart().exists()).toBe(true);
    await wrapper.setProps({ range: { start: END - 15 * MIN_US, end: END, relative: true } });
    await flushPromises();
    expect(testId("k8s2-deps-loading").exists()).toBe(true);
    resolve({ data: { data: { result: FLOWS } } });
    await flushPromises();
    expect(chart().exists()).toBe(true);
  });

  it("names workloads with their namespace in the keyboard list, and focuses the edge it opens", async () => {
    await mountView({}, document.body);
    expect(testId("k8s2-deps-link").text()).toBe("frontend/web → backend/api");
    await testId("k8s2-deps-link").trigger("click");
    await flushPromises();
    expect(document.activeElement).toBe(testId("k8s2-deps-edge").element);
    await testId("k8s2-deps-edge-close").trigger("click");
    await flushPromises();
    expect(testId("k8s2-deps-edge").exists()).toBe(false);
    expect(document.activeElement).toBe(testId("k8s2-deps-link").element);
  });

  it("lists every drawn edge for keyboard users", async () => {
    const many = Array.from({ length: 60 }, (_, i) =>
      row(["shop", "Deployment", `w${i}`], API, "request", 100),
    );
    metricsQuery.mockResolvedValue({ data: { data: { result: many } } } as any);
    await mountView();
    await setMode("expanded");
    expect(wrapper.findAll('[data-test="k8s2-deps-link"]')).toHaveLength(60);
  });

  it("offers the namespaces seen in flows beside the inventory's", async () => {
    await mountView({ namespaceOptions: ["shop"] });
    const header = wrapper.findComponent({ name: "K8sListHeader" });
    expect(header.props("namespaceOptions")).toEqual([
      "backend",
      "frontend",
      "kube-system",
      "shop",
    ]);
  });

  it("waits for the page to learn the cluster before querying", async () => {
    await mountView({ cluster: null, clusterPending: true });
    expect(metricsQuery).not.toHaveBeenCalled();
    expect(testId("k8s2-deps-loading").exists()).toBe(true);
    await wrapper.setProps({ cluster: "prod", clusterPending: false });
    await flushPromises();
    expect(metricsQuery).toHaveBeenCalledTimes(2);
    expect(decodeURIComponent((metricsQuery.mock.calls[0][0] as any).query)).toContain(
      'k8s_cluster="prod"',
    );
    expect(chart().exists()).toBe(true);
  });

  it("refetches on a refresh", async () => {
    await mountView();
    await queryClient.invalidateQueries();
    await wrapper.setProps({ refreshNonce: 1 });
    await flushPromises();
    expect(metricsQuery).toHaveBeenCalledTimes(4);
  });

  describe("failed connections", () => {
    const FAILS = [
      failure(WEB, API, "timed-out", 3),
      failure(WEB, API, "refused", 5),
      failure(API, CACHE, "net-unreachable", 4),
    ];

    // Flow rows for the flow queries and failure rows for the failed query, as the server would answer each.
    const answer = (flows: unknown[], fails: unknown[] = FAILS) =>
      metricsQuery.mockImplementation(async ({ query }: any) => ({
        data: { data: { result: isFailedQuery(query) ? fails : flows } },
      }));

    const sentQueries = () =>
      metricsQuery.mock.calls.map(([q]: any) => decodeURIComponent(q.query));
    const failedSwitch = () => testId("k8s2-deps-show-failed-btn");
    const selectEdge = async (match: (e: any) => boolean) => {
      chart().vm.$emit("select", edges().find(match).id);
      await flushPromises();
    };
    const loadErrorTooltip = () =>
      wrapper
        .findAll('[data-test="tooltip"]')
        .some(
          (tip) => tip.text() === "Failed connections could not be loaded. Refresh to try again.",
        );

    it("offers no switch and asks for no failures without the stream, and says how to get it", async () => {
      await mountView();
      expect(failedSwitch().exists()).toBe(false);
      expect(sentQueries().some((q) => q.includes(FAILED_STREAM))).toBe(false);
      expect(wrapper.find('[data-test="k8s2-deps-caption-more"]').text()).toContain(
        "openobserve-collector chart 0.10.1",
      );
    });

    it("asks for the client side's failed attempts over the window alongside the flows", async () => {
      answer(FLOWS);
      await mountView({ hasStream: () => true });
      expect(failedSwitch().exists()).toBe(true);
      const failed = sentQueries().find((q) => q.includes(FAILED_STREAM))!;
      expect(failed).toContain(
        'obi_stat_tcp_failed_connections{network_tcp_handshake_role="client", reason!="reset", k8s_cluster="prod"}[3600s]',
      );
      expect(failed).toContain("sum by (k8s_cluster, ");
      expect(failed).toContain(", reason) (increase(");
      expect(wrapper.find('[data-test="k8s2-deps-caption-more"]').text()).not.toContain(
        "openobserve-collector chart 0.10.1",
      );
    });

    it("draws the failures on the bytes edges and adds failure-only edges, dashed in the legend", async () => {
      answer(FLOWS);
      await mountView({ hasStream: () => true });
      expect(edges()).toHaveLength(2);
      expect(edges()[0]).toMatchObject({ source: WEB_ID, target: API_ID, failed: 8 });
      expect(edges()[0].label).toMatch(/KB\/s$/);
      expect(edges()[1]).toMatchObject({
        source: API_ID,
        target: "prod/backend/Deployment/cache",
        directed: true,
        total: 0,
        failed: 4,
        label: "4 failed",
      });
      expect(nodes().find((n: any) => n.label === "cache")).toMatchObject({ total: 0 });
      expect(chart().props("legend").at(-1)).toEqual({
        label: "Failed connections",
        color: "var(--color-status-negative)",
        dashed: true,
      });
      const links = wrapper.findAll('[data-test="k8s2-deps-link"]').map((l) => l.text());
      expect(links).toContain("frontend/web → backend/api · 8 failed");
      expect(links).toContain("backend/api → backend/cache · 4 failed");
    });

    it("adds no legend item while no drawn edge failed", async () => {
      answer(FLOWS, []);
      await mountView({ hasStream: () => true });
      expect(
        chart()
          .props("legend")
          .map((l: any) => l.label),
      ).toEqual(["backend", "frontend"]);
      expect(wrapper.find('[data-test="k8s2-deps-link"]').text()).toBe(
        "frontend/web → backend/api",
      );
    });

    it("tells the count, the reasons by count and a hint for the top one in the edge panel", async () => {
      answer(FLOWS);
      await mountView({ hasStream: () => true });
      await selectEdge((e) => e.target === API_ID);
      expect(wrapper.findAll('[data-test="k8s2-deps-edge-way"]')).toHaveLength(2);
      expect(testId("k8s2-deps-edge-failed").text()).toBe(
        "8 failed connects web → api in the last 1h",
      );
      expect(testId("k8s2-deps-edge-failed-by").text()).toBe("refused 5 · timed out 3");
      expect(testId("k8s2-deps-edge-failed-hint").text()).toContain("nothing listens on that port");
      expect(testId("k8s2-deps-edge").attributes("aria-label")).toBe(
        "frontend/web → backend/api · 8 failed",
      );
      // A failure-only edge has no bytes lines.
      await selectEdge((e) => e.target.endsWith("/cache"));
      expect(wrapper.findAll('[data-test="k8s2-deps-edge-way"]')).toHaveLength(0);
      expect(testId("k8s2-deps-edge-split").exists()).toBe(false);
      expect(testId("k8s2-deps-edge-failed").text()).toBe(
        "4 failed connects api → cache in the last 1h",
      );
      expect(testId("k8s2-deps-edge-failed-hint").text()).toBe(
        "No route to the destination network.",
      );
    });

    it("prints one line per direction the attempts ran, whatever way the bytes point", async () => {
      answer(FLOWS, [failure(API, WEB, "timed-out", 1), failure(WEB, API, "refused", 2)]);
      await mountView({ hasStream: () => true });
      await selectEdge((e) => e.target === API_ID);
      expect(wrapper.findAll('[data-test="k8s2-deps-edge-failed"]').map((l) => l.text())).toEqual([
        "2 failed connects web → api in the last 1h",
        "1 failed connect api → web in the last 1h",
      ]);
      expect(testId("k8s2-deps-edge-failed-hint").text()).toContain("nothing listens on that port");
    });

    it("leaves the panel's failure lines out of an edge that did not fail", async () => {
      answer(FLOWS, []);
      await mountView({ hasStream: () => true });
      await selectEdge(() => true);
      expect(testId("k8s2-deps-edge").exists()).toBe(true);
      expect(testId("k8s2-deps-edge-failed").exists()).toBe(false);
      expect(testId("k8s2-deps-edge-failed-by").exists()).toBe(false);
    });

    it("hides the failures when the switch is off, without asking again", async () => {
      answer(FLOWS);
      await mountView({ hasStream: () => true });
      expect(metricsQuery).toHaveBeenCalledTimes(3);
      await failedSwitch().trigger("click");
      expect(wrapper.emitted("update")).toEqual([[{ failed: false }]]);
      await wrapper.setProps({ state: parseUrlState({ view: "dependencies", failed: "false" }) });
      expect(edges()).toHaveLength(1);
      expect(edges()[0].failed).toBe(0);
      expect(metricsQuery).toHaveBeenCalledTimes(3);
      expect(
        chart()
          .props("legend")
          .some((l: any) => l.dashed),
      ).toBe(false);
    });

    it("keeps every namespace's colour when the failed switch flips", async () => {
      answer(FLOWS, [failure(API, ["cache", "Service", "redis"], "unknown", 61)]);
      await mountView({ hasStream: () => true });
      const colour = (name: string) => nodes().find((n: any) => n.label === name)?.color;
      const before = { api: colour("api"), web: colour("web") };
      expect(colour("redis")).toBeDefined();
      await wrapper.setProps({ state: parseUrlState({ view: "dependencies", failed: "false" }) });
      expect(colour("redis")).toBeUndefined();
      expect({ api: colour("api"), web: colour("web") }).toEqual(before);
    });

    it("offers to show the failures the switch hides when they are the only connections", async () => {
      answer([], FAILS);
      await mountView({
        hasStream: () => true,
        state: parseUrlState({ view: "dependencies", failed: "false" }),
      });
      expect(testId("k8s2-deps-no-flows").exists()).toBe(false);
      const empty = testId("k8s2-deps-empty");
      expect(empty.text()).toContain("which the switches above hide");
      await empty.find("button").trigger("click");
      expect(wrapper.emitted("update")).toEqual([
        [{ system: true, nodeTraffic: true, lowTraffic: true, failed: true }],
      ]);
    });

    it("says failing connections come first when the cap keeps one over busier ones", async () => {
      const many = Array.from({ length: 90 }, (_, i) =>
        row(["shop", "Deployment", `w${i}`], API, "request", 1000 - i),
      );
      answer(many, [failure(["shop", "Deployment", "w89"], API, "refused", 1)]);
      await mountView({ hasStream: () => true });
      await setMode("expanded");
      expect(edges().some((e: any) => e.source.endsWith("/w89") && e.failed === 1)).toBe(true);
      expect(testId("k8s2-deps-capped").text()).toBe(
        "Showing 79 of 90 connections: failing ones, then the busiest. Filter by namespace to see the rest.",
      );
    });

    it("rounds each direction first, so the lines, the list and the label always add up", async () => {
      answer(FLOWS, [
        failure(WEB, API, "timed-out", 1.4),
        failure(API, WEB, "refused", 1.4),
        failure(API, CACHE, "refused", 2.6),
        failure(CACHE, API, "refused", 0.4),
      ]);
      await mountView({ hasStream: () => true });
      expect(edges().find((e: any) => e.target === API_ID).failed).toBe(2);
      expect(edges().find((e: any) => e.target.endsWith("/cache"))).toMatchObject({
        failed: 3,
        label: "3 failed",
      });
      const links = wrapper.findAll('[data-test="k8s2-deps-link"]').map((l) => l.text());
      expect(links).toContain("frontend/web → backend/api · 2 failed");
      expect(links).toContain("backend/api → backend/cache · 3 failed");
      await selectEdge((e) => e.target === API_ID);
      expect(wrapper.findAll('[data-test="k8s2-deps-edge-failed"]').map((l) => l.text())).toEqual([
        "1 failed connect web → api in the last 1h",
        "1 failed connect api → web in the last 1h",
      ]);
      // The 0.4 attempts cache → api round to nothing, so that direction has no line.
      await selectEdge((e) => e.target.endsWith("/cache"));
      expect(wrapper.findAll('[data-test="k8s2-deps-edge-failed"]').map((l) => l.text())).toEqual([
        "3 failed connects api → cache in the last 1h",
      ]);
    });

    it("treats an edge whose attempts round to nothing as not failed", async () => {
      answer(FLOWS, [failure(WEB, API, "timed-out", 0.3)]);
      await mountView({ hasStream: () => true });
      expect(edges()[0]).toMatchObject({ failed: 0 });
      expect(edges()[0].label).not.toContain("failed");
      expect(
        chart()
          .props("legend")
          .some((l: any) => l.dashed),
      ).toBe(false);
      expect(wrapper.find('[data-test="k8s2-deps-link"]').text()).toBe(
        "frontend/web → backend/api",
      );
      await selectEdge(() => true);
      expect(testId("k8s2-deps-edge-failed").exists()).toBe(false);
    });

    it("draws a failure-only edge with equal attempts both ways without an arrow, listing both", async () => {
      answer(FLOWS, [failure(API, CACHE, "refused", 2), failure(CACHE, API, "refused", 2)]);
      await mountView({ hasStream: () => true });
      const tie = edges().find((e: any) => e.target.endsWith("/cache"));
      expect(tie).toMatchObject({ directed: false, failed: 4, label: "4 failed" });
      await selectEdge((e) => e.id === tie.id);
      expect(wrapper.findAll('[data-test="k8s2-deps-edge-failed"]').map((l) => l.text())).toEqual([
        "2 failed connects api → cache in the last 1h",
        "2 failed connects cache → api in the last 1h",
      ]);
      expect(testId("k8s2-deps-edge-undirected").text()).toContain("both act as client");
    });

    it("shows a failing edge into a system namespace with the system switch off", async () => {
      answer(FLOWS, [failure(API, DNS, "timed-out", 2)]);
      await mountView({ hasStream: () => true });
      expect(edges().some((e: any) => e.target.endsWith("/coredns") && e.failed === 2)).toBe(true);
    });

    it("cuts long owner names in the edge panel's header instead of overflowing it", async () => {
      const long = (prefix: string): End => ["shop", "Deployment", prefix.padEnd(45, "x")];
      const [src, dst] = [long("o2c-openobserve-collector-gateway-collector"), long("k8s-deps-")];
      answer([row(src, dst, "request", 100)], []);
      await mountView({ hasStream: () => true });
      await selectEdge(() => true);
      for (const [id, name] of [
        ["k8s2-deps-edge-source", src[2]],
        ["k8s2-deps-edge-target", dst[2]],
      ]) {
        const button = testId(id);
        // Content-sized, so a short name keeps its width and only a long one is cut.
        expect(button.classes()).toEqual(expect.arrayContaining(["min-w-0", "shrink"]));
        expect(button.classes()).not.toContain("flex-1");
        const label = button.find('[data-test="o-truncated-text"]');
        expect(label.classes()).toContain("truncate");
        expect(label.text()).toBe(name);
      }
      expect(testId("k8s2-deps-edge-close").exists()).toBe(true);
      expect(testId("k8s2-deps-edge-close").classes()).toEqual(
        expect.arrayContaining(["ms-auto", "shrink-0"]),
      );
    });

    it("keeps the bytes map, flagged on the switch, when only the failed query fails", async () => {
      metricsQuery.mockImplementation(async ({ query }: any) => {
        if (isFailedQuery(query)) throw new Error("boom");
        return { data: { data: { result: FLOWS } } } as any;
      });
      await mountView({ hasStream: () => true });
      expect(chart().exists()).toBe(true);
      expect(testId("k8s2-deps-error").exists()).toBe(false);
      expect(edges()).toHaveLength(1);
      expect(edges()[0].failed).toBe(0);
      expect(failedSwitch().exists()).toBe(true);
      expect(loadErrorTooltip()).toBe(true);
      wrapper.unmount();
      answer(FLOWS);
      await mountView({ hasStream: () => true });
      expect(loadErrorTooltip()).toBe(false);
    });
  });

  describe("namespace grouping", () => {
    const BOUNDARY_API = "__ns__prod/backend";
    const BOUNDARY_WEB = "__ns__prod/frontend";

    it("starts in auto mode and draws workloads while the graph is small", async () => {
      await mountView();
      expect(nodes().map((n: any) => n.id)).toEqual([WEB_ID, API_ID]);
      expect(testId("k8s2-deps-group-hint").exists()).toBe(false);
    });

    it("folds workloads into namespace cards once the graph passes the threshold", async () => {
      const many = Array.from({ length: 45 }, (_, i) =>
        row(["shop", "Deployment", `w${i}`], API, "request", 100),
      );
      metricsQuery.mockResolvedValue({ data: { data: { result: many } } } as any);
      await mountView();
      expect(
        nodes()
          .map((n: any) => n.id)
          .sort(),
      ).toEqual([BOUNDARY_API, "__ns__prod/shop"]);
      expect(edges()).toHaveLength(1);
      expect(testId("k8s2-deps-group-hint").exists()).toBe(true);
    });

    it("collapses on demand and draws namespace cards", async () => {
      await mountView();
      await setMode("collapsed");
      const card = nodes().find((n: any) => n.id === BOUNDARY_API);
      expect(card).toMatchObject({
        label: "backend",
        detail: "1 workload",
        icon: "folder-outline",
        clickable: true,
      });
      expect(card.color).toBe(
        chart()
          .props("legend")
          .find((l: any) => l.label === "backend").color,
      );
      expect(edges()).toHaveLength(1);
      expect(
        chart()
          .props("legend")
          .map((l: any) => l.label),
      ).toEqual(["backend", "frontend"]);
    });

    it("expands only the clicked namespace and collapses it again", async () => {
      await mountView();
      await setMode("collapsed");
      chart().vm.$emit("open", BOUNDARY_API);
      await flushPromises();
      expect(
        nodes()
          .map((n: any) => n.id)
          .sort(),
      ).toEqual([API_ID, BOUNDARY_WEB].sort());
      expect(testId("k8s2-deps-group-collapse").text()).toContain("backend");
      await testId("k8s2-deps-group-collapse").trigger("click");
      expect(
        nodes()
          .map((n: any) => n.id)
          .sort(),
      ).toEqual([BOUNDARY_API, BOUNDARY_WEB]);
    });

    it("drops the collapse chips once grouping is off", async () => {
      await mountView();
      await setMode("collapsed");
      chart().vm.$emit("open", BOUNDARY_API);
      await flushPromises();
      expect(testId("k8s2-deps-group-collapse").exists()).toBe(true);
      await setMode("expanded");
      expect(testId("k8s2-deps-group-collapse").exists()).toBe(false);
    });

    it("does not open the details drawer for a namespace card", async () => {
      await mountView();
      await setMode("collapsed");
      chart().vm.$emit("open", BOUNDARY_API);
      await flushPromises();
      expect(wrapper.emitted("open")).toBeUndefined();
    });

    it("does not fold workloads while a search is set", async () => {
      await mountView({ state: parseUrlState({ view: "dependencies", search: "web" }) });
      await setMode("collapsed");
      expect(nodes().some((n: any) => n.group === true)).toBe(false);
    });

    it("disables the grouping control and says why while a search is set", async () => {
      await mountView({ state: parseUrlState({ view: "dependencies", search: "web" }) });
      expect(wrapper.findComponent({ name: "OToggleGroup" }).props("disabled")).toBe(true);
      expect(wrapper.find('[data-test="k8s2-deps-collapse-off"]').exists()).toBe(true);
    });

    it("keeps the grouping control enabled with no filter", async () => {
      await mountView();
      expect(wrapper.findComponent({ name: "OToggleGroup" }).props("disabled")).toBe(false);
      expect(wrapper.find('[data-test="k8s2-deps-collapse-off"]').exists()).toBe(false);
    });

    it("counts the header total over grouped connections too", async () => {
      await mountView();
      await setMode("collapsed");
      const header = wrapper.findComponent({ name: "K8sListHeader" });
      expect(header.props("total")).toBe(header.props("count"));
    });

    it("marks a namespace card as a group so it reads as expandable, not openable", async () => {
      await mountView();
      await setMode("collapsed");
      const group = nodes().find((n: any) => n.id === BOUNDARY_API);
      expect(group.group).toBe(true);
    });

    it("expands from the edge panel's namespace button instead of opening a drawer", async () => {
      await mountView();
      await setMode("collapsed");
      chart().vm.$emit("select", edges()[0].id);
      await flushPromises();
      const target = testId("k8s2-deps-edge-target");
      expect(target.attributes("disabled")).toBeUndefined();
      await target.trigger("click");
      expect(wrapper.emitted("open")).toBeUndefined();
      expect(nodes().some((n: any) => n.id === API_ID)).toBe(true);
    });

    it("moves focus to the expanded namespace's collapse chip, then onward on collapse", async () => {
      await mountView({}, document.body);
      await setMode("collapsed");
      chart().vm.$emit("select", edges()[0].id);
      await flushPromises();
      await testId("k8s2-deps-edge-target").trigger("click");
      await flushPromises();
      const chip = testId("k8s2-deps-group-collapse");
      expect(chip.attributes("data-ns-id")).toBe("prod/backend");
      expect(document.activeElement).toBe(chip.element);
      await chip.trigger("click");
      await flushPromises();
      expect(testId("k8s2-deps-group-collapse").exists()).toBe(false);
      expect(
        wrapper
          .find('[data-test="k8s2-deps-collapse-mode"]')
          .element.contains(document.activeElement),
      ).toBe(true);
    });

    it("shows the grouping control as Expanded while a filter disables it", async () => {
      await mountView({ state: parseUrlState({ view: "dependencies", search: "web" }) });
      await setMode("collapsed");
      expect(wrapper.findComponent({ name: "OToggleGroup" }).props("modelValue")).toBe("expanded");
    });

    it("clears the selected edge when expanding removes it", async () => {
      await mountView();
      await setMode("collapsed");
      const id = edges()[0].id;
      chart().vm.$emit("select", id);
      await flushPromises();
      expect(testId("k8s2-deps-edge").exists()).toBe(true);
      chart().vm.$emit("open", BOUNDARY_API);
      await flushPromises();
      expect(chart().props("selectedEdgeId")).toBeNull();
      expect(testId("k8s2-deps-edge").exists()).toBe(false);
    });

    it("keeps the capped message counting the collapsed edges", async () => {
      const many = Array.from({ length: 90 }, (_, i) =>
        row([`ns${i}`, "Deployment", "w"], API, "request", 1000 - i),
      );
      metricsQuery.mockResolvedValue({ data: { data: { result: many } } } as any);
      await mountView();
      expect(testId("k8s2-deps-capped").text()).toContain("Showing the 79 busiest of 90");
    });
  });

  describe("full screen", () => {
    let current: Element | null = null;
    const fire = (el: Element | null) => {
      current = el;
      document.dispatchEvent(new Event("fullscreenchange"));
    };

    beforeEach(() => {
      current = null;
      Object.defineProperty(document, "fullscreenElement", {
        configurable: true,
        get: () => current,
      });
      Element.prototype.requestFullscreen = vi.fn(function (this: Element) {
        fire(this);
        return Promise.resolve();
      });
      document.exitFullscreen = vi.fn(() => {
        fire(null);
        return Promise.resolve();
      });
    });

    it("toggles the fullscreen prop on the map around the deps area", async () => {
      await mountView({}, document.body);
      expect(chart().props("fullscreen")).toBe(false);
      chart().vm.$emit("toggleFullscreen");
      await flushPromises();
      const area = testId("k8s2-deps-fullscreen").element;
      expect(area.requestFullscreen).toHaveBeenCalled();
      expect(chart().props("fullscreen")).toBe(true);
      expect(testId("k8s2-deps-fullscreen").classes()).toContain("bg-surface-base");
      fire(null);
      await flushPromises();
      expect(chart().props("fullscreen")).toBe(false);
      expect(testId("k8s2-deps-fullscreen").classes()).not.toContain("bg-surface-base");
    });

    it("leaves full screen when a node opens the detail drawer", async () => {
      await mountView({}, document.body);
      chart().vm.$emit("toggleFullscreen");
      await flushPromises();
      chart().vm.$emit("open", "prod/backend/Deployment/api");
      await flushPromises();
      expect(document.exitFullscreen).toHaveBeenCalled();
      expect(wrapper.emitted("open")).toHaveLength(1);
      expect(chart().props("fullscreen")).toBe(false);
    });
  });
});
