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
import i18n from "@/locales";
import type { IncidentWithAlerts } from "@/services/incidents";
import store from "@/test/unit/helpers/store";
import type { IncidentCorrelationView } from "../composables/useIncidentCorrelation";
import IncidentTracesTab from "./IncidentTracesTab.vue";

const push = vi.hoisted(() => vi.fn());
vi.mock("vue-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("vue-router")>()),
  useRouter: () => ({ push }),
}));
vi.mock("@/plugins/correlation/TelemetryCorrelationDashboard.vue", () => ({
  default: {
    name: "TelemetryCorrelationDashboard",
    props: ["traceStreams", "timeRange"],
    template: "<div />",
  },
}));
const org = vi.hoisted(() => ({ traces: [] as string[], fails: false }));
vi.mock("@/services/stream", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      nameList: vi.fn(async () => {
        if (org.fails) throw new Error("boom");
        return { data: { list: org.traces.map((name) => ({ name })) } };
      }),
      schema: vi.fn(async (_org: string, name: string) => ({
        data: { schema: [{ name: name === "spans" ? "k8s_pod_name" : "x", type: "Utf8" }] },
      })),
    },
  });
});

const HOUR = 3_600_000_000;
const START = 100 * HOUR;
const timeRange = { startTime: START, endTime: START + 5 * HOUR };
const traceStream = (stream_name: string) => ({ stream_name, stream_type: "traces", filters: {} });
const correlation = (traceStreams: object[], over: object = {}) =>
  reactive({
    state: "ready",
    data: {
      serviceName: "checkout",
      matchedDimensions: {},
      additionalDimensions: {},
      logStreams: [],
      metricStreams: [],
      traceStreams,
    },
    error: null,
    blocked: { logs: [], traces: [] },
    semanticGroups: [],
    alertFirings: [
      { alert_id: "a", fired_at: START + HOUR, labels: { pod: "api-1" } },
      { alert_id: "a", fired_at: START + 3 * HOUR, labels: { pod: "api-1" } },
    ],
    timeRange,
    refresh: vi.fn(),
    ...over,
  }) as unknown as IncidentCorrelationView;

describe("IncidentTracesTab", () => {
  let wrapper: VueWrapper;
  const render = async (view: IncidentCorrelationView) => {
    wrapper = mount(IncidentTracesTab, {
      props: { incident: { id: "i1" } as IncidentWithAlerts, correlation: view },
      global: { plugins: [i18n, store] },
    });
    await flushPromises();
  };
  const find = (name: string) => wrapper.find(`[data-test="${name}"]`);
  const dashboard = () => wrapper.findComponent({ name: "TelemetryCorrelationDashboard" });
  const t = (key: string) => i18n.global.t(`alerts.incidents.v8.telemetry.${key}`);

  beforeEach(() => {
    push.mockReset();
    org.traces = [];
    org.fails = false;
  });

  it("says that the org sends no traces and leads to the setup page", async () => {
    await render(correlation([]));
    expect(find("incident-traces-none").text()).toContain("checkout");
    expect(find("incident-traces-none").text()).toContain(t("orgSendsNoTraces"));
    await find("incident-traces-set-up").trigger("click");
    expect(push).toHaveBeenCalledWith(expect.objectContaining({ name: "ingestTraces" }));
  });

  it("says that only this service sends none when the org has traces", async () => {
    org.traces = ["default"];
    await render(correlation([]));
    expect(find("incident-traces-none").text()).toContain(t("serviceSendsNoTraces"));
  });

  it("names no service when none was matched", async () => {
    const unknown = i18n.global.t("traces.unknownService");
    const view = correlation([]);
    view.data!.serviceName = unknown;
    await render(view);
    expect(find("incident-traces-none").text()).not.toContain(unknown);
    expect(find("incident-traces-none").text()).toContain(
      i18n.global.t("alerts.incidents.noCorrelatedTraces"),
    );
  });

  it("gives no reason when it can't know one", async () => {
    org.fails = true;
    await render(correlation([]));
    expect(find("incident-traces-none").exists()).toBe(true);
    expect(wrapper.text()).not.toContain(t("orgSendsNoTraces"));
    expect(wrapper.text()).not.toContain(t("serviceSendsNoTraces"));
  });

  it("keeps the blocked stream's own message", async () => {
    org.traces = ["default"];
    await render(correlation([], { blocked: { logs: [], traces: ["secret"] } }));
    expect(find("incident-alert-trace-stream-blocked").text()).toContain("secret");
    expect(wrapper.text()).not.toContain(t("serviceSendsNoTraces"));
  });

  it("offers the setup page when nothing correlated at all", async () => {
    await render(correlation([], { state: "empty" }));
    expect(find("incident-telemetry-empty").exists()).toBe(true);
    expect(find("incident-traces-org-empty").exists()).toBe(true);
    expect(find("incident-traces-set-up").exists()).toBe(true);
  });

  it("narrows to the pod that fired and names the streams that can't be", async () => {
    await render(correlation([traceStream("spans"), traceStream("other")]));
    expect(dashboard().props("traceStreams")).toHaveLength(2);
    wrapper.findComponent({ name: "TelemetryScopeSwitch" }).vm.$emit("update:modelValue", "target");
    await flushPromises();
    expect(dashboard().props("traceStreams")).toEqual([
      expect.objectContaining({ stream_name: "spans", filters: { k8s_pod_name: "api-1" } }),
    ]);
    expect(find("incident-traces-left-out").text()).toContain("other");
  });

  it("reads around the first or last firing, and starts whole on another incident", async () => {
    await render(correlation([traceStream("spans")]));
    expect(dashboard().props("timeRange")).toEqual(timeRange);
    wrapper.findComponent({ name: "OSelect" }).vm.$emit("update:modelValue", "last");
    await flushPromises();
    expect(dashboard().props("timeRange")).toEqual({
      startTime: START + 2 * HOUR,
      endTime: START + 4 * HOUR,
    });
    await wrapper.setProps({ incident: { id: "i2" } as IncidentWithAlerts });
    expect(dashboard().props("timeRange")).toEqual(timeRange);
  });
});
