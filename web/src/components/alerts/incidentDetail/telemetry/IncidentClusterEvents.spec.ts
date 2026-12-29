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
import { createRouter, createMemoryHistory } from "vue-router";
import OTable from "@/lib/core/Table/OTable.vue";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import i18n from "@/locales";
import { StreamSearchError } from "@/plugins/correlation/correlationStream";
import store from "@/test/unit/helpers/store";
import IncidentClusterEvents from "./IncidentClusterEvents.vue";

const search = vi.hoisted(() => vi.fn());
vi.mock("@/plugins/correlation/correlationStream", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/plugins/correlation/correlationStream")>()),
  streamTraceRows: search,
}));
const org = vi.hoisted(() => ({
  streams: { logs: [] as string[], metrics: [] as string[] } as Record<string, string[]>,
  columns: {} as Record<string, string[]>,
}));
vi.mock("@/services/stream", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      nameList: vi.fn(async (_org: string, type: string) => ({
        data: { list: (org.streams[type] ?? []).map((name) => ({ name })) },
      })),
      schema: vi.fn(async (_org: string, name: string) => ({
        data: { schema: (org.columns[name] ?? []).map((column) => ({ name: column })) },
      })),
    },
  });
});

const MIN = 60_000_000;
const DAY = 24 * 60 * MIN;
const START = Date.UTC(2026, 11, 9, 18, 0) * 1000;
const place = { cluster: null, namespace: "shop", node: null, names: ["api"] };
const router = createRouter({
  history: createMemoryHistory(),
  routes: [
    { path: "/", component: { template: "<i />" } },
    { path: "/logs", name: "logs", component: { template: "<i />" } },
    { path: "/metrics", name: "metrics", component: { template: "<i />" } },
  ],
});

const rowsFor = (sql: string) => {
  if (sql.includes("kube_pod_container_info"))
    return [{ image: "api:2.1", pods: 3, first_seen: START - DAY }];
  if (sql.includes("kube_pod_info")) return [{ pod: "api-1", node: "n2", first_seen: START }];
  return [
    {
      _timestamp: START,
      event_name: "e1",
      body_object_type: "Warning",
      body_object_reason: "BackOff",
      body_object_regarding: JSON.stringify({ kind: "Pod", name: "api-1" }),
    },
  ];
};

describe("IncidentClusterEvents", () => {
  let wrapper: VueWrapper;
  const render = async (props = {}) => {
    wrapper = mount(IncidentClusterEvents, {
      props: {
        org: "acme",
        place,
        range: { startTime: START, endTime: START + 60 * MIN },
        zone: "UTC",
        ...props,
      },
      global: { plugins: [i18n, store, router] },
    });
    await flushPromises();
  };
  const find = (name: string) => wrapper.find(`[data-test="${name}"]`);
  const setOpen = async (open: boolean) => {
    wrapper.findComponent({ name: "OCollapsible" }).vm.$emit("update:modelValue", open);
    await flushPromises();
  };

  beforeEach(() => {
    search.mockReset();
    search.mockImplementation(async ({ sql }: { sql: string }) => rowsFor(sql));
    org.streams = {
      logs: ["app", "k8s_events"],
      metrics: ["kube_pod_info", "kube_pod_container_info"],
    };
    org.columns = {
      k8s_events: ["k8s_namespace_name", "body_object_regarding"],
      kube_pod_info: ["pod", "node", "namespace"],
      kube_pod_container_info: ["pod", "image", "namespace"],
    };
  });

  it("isn't there when the org keeps no cluster events or the incident has no place", async () => {
    org.streams = { logs: ["app"], metrics: [] };
    await render();
    expect(find("incident-cluster-events").exists()).toBe(false);
  });

  it("isn't there when nothing says where the incident runs", async () => {
    await render({ place: { cluster: "prod", namespace: null, node: null, names: [] } });
    expect(find("incident-cluster-events").exists()).toBe(false);
  });

  it("searches only once it is open", async () => {
    await render();
    expect(find("incident-cluster-events").exists()).toBe(true);
    expect(search).not.toHaveBeenCalled();
    await setOpen(true);
    expect(search).toHaveBeenCalledTimes(3);
    // The limit has to apply to the incident's own events, not to the whole namespace's.
    const eventsSearch = search.mock.calls.find(([{ sql }]) => sql.includes('"k8s_events"'));
    expect(eventsSearch?.[0].sql).toContain("LIKE 'api-%'");
    expect(find("incident-kubernetes-events").text()).toContain("BackOff");
    expect(find("incident-pod-moves").text()).toContain("n2");
    expect(find("incident-image-history").text()).toContain("api:2.1");
  });

  it("closes when the incident's place changes, so nothing is searched unasked", async () => {
    await render();
    await setOpen(true);
    search.mockClear();
    await wrapper.setProps({ place: { ...place, namespace: "pay" } });
    await flushPromises();
    expect(search).not.toHaveBeenCalled();
  });

  it("opens and comes into view when it was linked to, also when it turns up later", async () => {
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    await render({ reveal: true });
    expect(scroll).toHaveBeenCalledTimes(1);
    expect(find("incident-kubernetes-events").text()).toContain("BackOff");
    wrapper.unmount();

    // The second use of the link finds the streams already known.
    await render({ reveal: true });
    expect(scroll).toHaveBeenCalledTimes(2);
    wrapper.unmount();

    await render({ reveal: true, place: { ...place, namespace: null, names: [] } });
    expect(scroll).toHaveBeenCalledTimes(2);
    await wrapper.setProps({ place });
    await flushPromises();
    expect(scroll).toHaveBeenCalledTimes(3);
    expect(find("incident-kubernetes-events").exists()).toBe(true);
  });

  it("stays closed and where it is without a link to it", async () => {
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    await render();
    expect(scroll).not.toHaveBeenCalled();
    expect(search).not.toHaveBeenCalled();
  });

  it("leaves out the parts whose streams the org doesn't have", async () => {
    org.streams.metrics = [];
    await render();
    await setOpen(true);
    expect(find("incident-kubernetes-events").exists()).toBe(true);
    expect(find("incident-pod-moves").exists()).toBe(false);
    expect(find("incident-image-history").exists()).toBe(false);
  });

  it("keeps each pager in view and never crushes the text column", async () => {
    await render();
    await setOpen(true);
    const tables = wrapper.findAllComponents(OTable);
    expect(tables).toHaveLength(3);
    for (const table of tables) {
      expect(table.props("stickyPagination")).toBe(true);
      const filler = table.props("columns").find((column: OTableColumnDef) => column.meta?.flex);
      expect(filler.minSize).toBeGreaterThanOrEqual(200);
    }
  });

  it("fails, is refused and is empty part by part", async () => {
    search.mockImplementation(async ({ sql }: { sql: string }) => {
      if (sql.includes("kube_pod_container_info")) throw new StreamSearchError({ status: 403 });
      if (sql.includes("kube_pod_info")) return [];
      throw new Error("boom");
    });
    await render();
    await setOpen(true);
    expect(find("incident-kubernetes-events-error").exists()).toBe(true);
    expect(find("incident-pod-moves-empty").exists()).toBe(true);
    expect(find("incident-image-history-refused").exists()).toBe(true);
    search.mockImplementation(async ({ sql }: { sql: string }) => rowsFor(sql));
    await find("incident-kubernetes-events-retry").trigger("click");
    await flushPromises();
    expect(find("incident-kubernetes-events").text()).toContain("BackOff");
  });

  it("opens the same reads in Logs and Metrics", async () => {
    const opened = vi.spyOn(window, "open").mockReturnValue(null);
    await render();
    await setOpen(true);
    await find("incident-kubernetes-events-open").trigger("click");
    await find("incident-pod-moves-open").trigger("click");
    expect(String(opened.mock.calls[0][0])).toContain("k8s_events");
    expect(String(opened.mock.calls[1][0])).toContain("/metrics");
    opened.mockRestore();
  });
});
