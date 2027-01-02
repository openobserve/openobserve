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
import { reactive } from "vue";
import { createMemoryHistory, createRouter } from "vue-router";
import i18n from "@/locales";
import type { IncidentWithAlerts } from "@/services/incidents";
import store from "@/test/unit/helpers/store";
import type { IncidentCorrelationView } from "../composables/useIncidentCorrelation";
import IncidentLogs from "./IncidentLogs.vue";

const build = vi.hoisted(() => ({ isEnterprise: "true", isCloud: "false" }));
vi.mock("@/aws-exports", () => ({ default: build }));
const search = vi.hoisted(() => vi.fn());
vi.mock("@/plugins/correlation/correlationStream", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/plugins/correlation/correlationStream")>()),
  streamTraceRows: search,
}));
vi.mock("@/plugins/correlation/CorrelatedLogsTable.vue", () => ({
  default: {
    name: "CorrelatedLogsTable",
    props: ["logStreams", "timeRange", "readable", "hideHeader", "wrap"],
    emits: ["rowHover", "update:wrap"],
    template: "<div />",
  },
}));
vi.mock("@/plugins/correlation/CorrelationEventHeader.vue", () => ({
  default: { name: "CorrelationEventHeader", template: "<div><slot name='chip-actions' /></div>" },
}));
const org = vi.hoisted(() => ({ columns: {} as Record<string, string[]> }));
vi.mock("@/services/stream", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      nameList: vi.fn(async () => ({ data: { list: [] } })),
      schema: vi.fn(async (_org: string, name: string) => ({
        data: {
          schema: (org.columns[name] ?? []).map((column) => ({ name: column, type: "Utf8" })),
        },
      })),
    },
  });
});

const MIN = 60_000_000;
const START = Date.UTC(2026, 11, 9, 18, 0) * 1000;
const router = createRouter({
  history: createMemoryHistory(),
  routes: [
    { path: "/", component: { template: "<i />" } },
    { path: "/logs", name: "logs", component: { template: "<i />" } },
  ],
});
const stream = (stream_name: string) => ({
  stream_name,
  stream_type: "logs",
  filters: { service: "api" },
});
const correlation = (over: object = {}) =>
  reactive({
    data: {
      serviceName: "api",
      matchedDimensions: { service: "api" },
      logStreams: [stream("app"), stream("web")],
    },
    matchedDimensions: { service: "api" },
    availableDimensions: {},
    semanticGroups: [],
    alertFirings: [{ alert_id: "a", fired_at: START + MIN, labels: { pod: "api-1" } }],
    timeRange: { startTime: START, endTime: START + 60 * MIN },
    ...over,
  }) as unknown as IncidentCorrelationView;
const incident = {
  id: "i1",
  group_values: {},
  triggers: [{ alert_id: "a", alert_name: "High latency" }],
} as unknown as IncidentWithAlerts;

describe("IncidentLogs", () => {
  let wrapper: VueWrapper;
  const render = async (props: object = {}) => {
    wrapper = mount(IncidentLogs, {
      props: { incident, correlation: correlation(), ...props },
      global: {
        plugins: [i18n, store, router],
        stubs: { IncidentLogVolume: true, IncidentLogPatterns: true, IncidentClusterEvents: true },
      },
    });
    await flushPromises();
  };
  const find = (name: string) => wrapper.find(`[data-test="${name}"]`);
  const lines = () => wrapper.findComponent({ name: "CorrelatedLogsTable" });
  const chart = () => wrapper.findComponent({ name: "IncidentLogVolume" });
  const shown = () =>
    lines()
      .props("logStreams")
      .map((s: { stream_name: string }) => s.stream_name);

  beforeEach(() => {
    build.isEnterprise = "true";
    search.mockReset();
    search.mockResolvedValue([{ zo_key: "2026-12-09T18:05:00", zo_cnt: 500 }]);
    org.columns = { app: ["service", "k8s_pod_name"], web: ["service"] };
  });

  it("lists readable lines of every stream over the whole incident", async () => {
    await render();
    expect(shown()).toEqual(["app", "web"]);
    expect(lines().props()).toMatchObject({
      timeRange: { startTime: START, endTime: START + 60 * MIN },
    });
    expect(find("incident-logs-lines-note").text()).toContain("1,000");
  });

  it("reads the lines of the dragged range only, and counts the chart once", async () => {
    await render();
    const counted = search.mock.calls.length;
    const range = { startTime: START + 10 * MIN, endTime: START + 20 * MIN };
    chart().vm.$emit("update:selection", range);
    await flushPromises();
    expect(lines().props("timeRange")).toEqual(range);
    expect(chart().props("range")).toEqual({ startTime: START, endTime: START + 60 * MIN });
    expect(find("incident-logs-lines-note").exists()).toBe(false);
    expect(search).toHaveBeenCalledTimes(counted);
  });

  it("keeps the range when the incident is read again with the same window", async () => {
    const live = correlation();
    await render({ correlation: live });
    const range = { startTime: START + 10 * MIN, endTime: START + 20 * MIN };
    chart().vm.$emit("update:selection", range);
    Object.assign(live, { timeRange: { startTime: START, endTime: START + 60 * MIN } });
    await flushPromises();
    expect(lines().props("timeRange")).toEqual(range);
    Object.assign(live, { timeRange: { startTime: START, endTime: START + 90 * MIN } });
    await flushPromises();
    expect(lines().props("timeRange").endTime).toBe(START + 90 * MIN);
  });

  it("narrows to the pod that fired and names the streams that can't be", async () => {
    await render();
    wrapper.findComponent({ name: "TelemetryScopeSwitch" }).vm.$emit("update:modelValue", "target");
    await flushPromises();
    expect(shown()).toEqual(["app"]);
    expect(find("incident-logs-left-out").text()).toContain("web");
    expect(search.mock.calls.at(-1)?.[0].sql).toContain("api-1");
  });

  it("offers no scope when no firing names a pod or its like", async () => {
    await render({
      correlation: correlation({ alertFirings: [{ alert_id: "a", fired_at: START, labels: {} }] }),
    });
    expect(find("incident-telemetry-scope").exists()).toBe(false);
  });

  it("opens on the stream it was linked to, until that is removed", async () => {
    await render({ anchor: "web" });
    expect(shown()).toEqual(["web"]);
    await find("incident-logs-all-streams").trigger("click");
    expect(shown()).toEqual(["app", "web"]);
  });

  it("opens the cluster events when linked to them, over every stream", async () => {
    await render({ anchor: "cluster-events" });
    const events = () => wrapper.findComponent({ name: "IncidentClusterEvents" });
    expect(events().props("reveal")).toBe(true);
    expect(shown()).toEqual(["app", "web"]);
    wrapper.unmount();
    await render({ anchor: "web" });
    expect(events().props("reveal")).toBe(false);
  });

  it("switches between lines and patterns", async () => {
    await render();
    await find("incident-logs-view-patterns").trigger("click");
    await flushPromises();
    expect(lines().exists()).toBe(false);
    expect(wrapper.findComponent({ name: "IncidentLogPatterns" }).props("searches")).toHaveLength(
      2,
    );
    expect(find("incident-logs-wrap").exists()).toBe(false);
  });

  it("offers no patterns in a build that has none", async () => {
    build.isEnterprise = "false";
    await render();
    expect(find("incident-logs-view").exists()).toBe(false);
    expect(lines().exists()).toBe(true);
  });

  it("marks the time of the line the pointer is on", async () => {
    await render();
    lines().vm.$emit("rowHover", START + 5 * MIN);
    await flushPromises();
    expect(chart().props("hovered")).toBe(START + 5 * MIN);
  });

  it("opens the same search in Logs", async () => {
    const opened = vi.spyOn(window, "open").mockReturnValue(null);
    await render({ anchor: "app" });
    await find("incident-logs-open").trigger("click");
    expect(String(opened.mock.calls[0][0])).toContain("stream=app");
    opened.mockRestore();
  });
});
