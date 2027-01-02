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
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import { DEFAULT_SELECTION_LIMIT } from "@/utils/metrics/metricGrouping";
import TelemetryCorrelationDashboard from "./TelemetryCorrelationDashboard.vue";

const dashboards = vi.hoisted(() => ({ loads: 0, schemaDelayMs: 0 }));
// The streams a client probe finds empty; only a server that leaves has_data unset sends probes.
const probes = vi.hoisted(() => ({ empty: new Set<string>() }));

vi.mock("@/composables/useStreamingSearch", () => ({
  default: () => ({
    fetchQueryDataWithHttpStream: vi.fn((payload: any, handlers: any) => {
      if (payload?.pageType !== "metrics") return;
      const sql: string = payload.queryReq.query.sql;
      const stream = sql.match(/FROM "([^"]+)"/)?.[1] ?? "";
      const hits = probes.empty.has(stream) ? [] : [{ _timestamp: 1 }];
      handlers.data(payload, { type: "search_response_hits", content: { results: { hits } } });
      handlers.complete();
    }),
    cancelStreamQueryBasedOnRequestId: vi.fn(),
  }),
}));
vi.mock("@/composables/useMetricsCorrelationDashboard", () => ({
  metricWhereConditions: vi.fn(() => ""),
  useMetricsCorrelationDashboard: () => ({
    generateDashboard: (streams: { stream_name: string }[]) => ({
      tabs: [{ panels: streams.map((s) => ({ id: `${s.stream_name}_1` })) }],
    }),
    // Every full reload builds the logs dashboard once when the source is a logs stream.
    generateLogsDashboard: () => {
      dashboards.loads += 1;
      return null;
    },
  }),
}));
vi.mock("@/composables/useServiceCorrelation", async () => {
  const { ref } = await import("vue");
  return {
    useServiceCorrelation: () => ({ semanticGroups: ref([]), loadSemanticGroups: vi.fn() }),
  };
});
vi.mock("@/services/stream", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      nameList: vi.fn(async () => {
        if (dashboards.schemaDelayMs) {
          await new Promise((resolve) => setTimeout(resolve, dashboards.schemaDelayMs));
        }
        return { data: { list: [] } };
      }),
    },
  });
});
vi.mock("@/services/search", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      search: vi.fn(async () => ({ data: { hits: [] } })),
      get_traces: vi.fn(async () => ({ data: { hits: [] } })),
    },
  });
});
vi.mock("@/plugins/traces/TraceDetails.vue", () => ({ default: { template: "<div />" } }));
vi.mock("@/plugins/traces/components/TracesSearchResultList.vue", () => ({
  default: { template: "<div />" },
}));

const metric = (stream_name: string) => ({ stream_name, stream_type: "metrics" });
// The streams a k8s service with custom metric names correlates with (o2-enterprise#1853).
const POD_SIDE = metric("iv_1853_cpu_usage");
const NODE_SIDE = metric("k8s_node_cpu_usage");
const POD_DEFAULT = metric("k8s_pod_cpu_usage");
const CUSTOM_MEMORY = metric("iv_1853_memory_bytes");

// The server's has_data answers: every stream has data unless named here.
let noData = new Set<string>();
const checkMetricData = vi.fn(async (_range: unknown, names: string[]) =>
  names.map((name) => ({ ...metric(name), has_data: !noData.has(name) })),
);

let wrapper: VueWrapper<any> | undefined;

// Mounted as Log detail mounts it (DetailTable.vue), unless a test overrides a prop.
function render(metricStreams: object[], props: Record<string, unknown> = {}) {
  wrapper = mount(TelemetryCorrelationDashboard, {
    props: {
      serviceName: "iv1853-checkout",
      matchedDimensions: { service_name: "iv1853-checkout" },
      matchedSetId: "kubernetes",
      metricStreams,
      logStreams: [],
      traceStreams: [],
      sourceStream: "iv1853_logs",
      sourceType: "logs",
      timeRange: { startTime: 1_000_000, endTime: 2_000_000 },
      mode: "embedded-tabs" as const,
      externalActiveTab: "metrics",
      ownFiltersOnly: true,
      shown: true,
      hideDimensionFilters: true,
      checkMetricData,
      ...props,
    },
    global: {
      plugins: [i18n, store],
      stubs: { DimensionFiltersBar: true, RenderDashboardCharts: true },
    },
  });
  return wrapper;
}

const selected = () => wrapper!.vm.selectedMetricStreams.map((s: any) => s.stream_name);
// The streams the active group tab's charts draw.
const chartedStreams = () =>
  (wrapper!.vm.activeDashboardForGroup?.tabs?.[0]?.panels ?? []).map((p: any) =>
    p.id.replace(/_1$/, ""),
  );
// Runs the selection watcher's reload debounce and whatever it starts.
async function settle() {
  await flushPromises();
  vi.runOnlyPendingTimers();
  await flushPromises();
}
async function pickScope(tab: "pods" | "nodes") {
  wrapper!.vm.pickOuterTab(tab);
  await settle();
}
// A new window asks the server again, as any later data check does.
async function recheck() {
  await wrapper!.setProps({ timeRange: { startTime: 1_000_000, endTime: 3_000_000 } });
  await settle();
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  noData = new Set();
  probes.empty = new Set();
  dashboards.loads = 0;
  dashboards.schemaDelayMs = 0;
});

afterEach(() => {
  wrapper?.unmount();
  wrapper = undefined;
  vi.useRealTimers();
});

describe("correlated metrics across the Pods and Nodes tabs", () => {
  it("opens on the metrics the sidebar lists when no pod default matches them", async () => {
    render([POD_SIDE]);
    await settle();

    expect(selected()).toEqual(["iv_1853_cpu_usage"]);
    expect(chartedStreams()).toEqual(["iv_1853_cpu_usage"]);
    expect(wrapper!.text()).not.toContain("No Metrics Selected");

    await pickScope("nodes");
    await pickScope("pods");
    expect(selected()).toEqual(["iv_1853_cpu_usage"]);
    expect(chartedStreams()).toEqual(["iv_1853_cpu_usage"]);
  });

  it("ticks no more than the default limit of the listed metrics", async () => {
    render(Array.from({ length: DEFAULT_SELECTION_LIMIT + 2 }, (_, i) => metric(`iv_queue_${i}`)));
    await settle();

    expect(selected()).toHaveLength(DEFAULT_SELECTION_LIMIT);
  });

  it("ticks the first metrics in the order the sidebar groups them, not in rank order", async () => {
    const others = Array.from({ length: DEFAULT_SELECTION_LIMIT }, (_, i) =>
      metric(`aa_queue_depth_${i}`),
    );
    render([...others, metric("zz_load_average"), metric("zz_throttled_seconds")]);
    await settle();

    expect(selected()).toEqual([
      "zz_load_average",
      "zz_throttled_seconds",
      ...others.slice(0, DEFAULT_SELECTION_LIMIT - 2).map((s) => s.stream_name),
    ]);
  });

  it("falls back to the listed metrics when every pod default has no data", async () => {
    noData = new Set([POD_DEFAULT.stream_name]);
    render([POD_DEFAULT, CUSTOM_MEMORY]);
    await settle();

    expect(selected()).toEqual(["iv_1853_memory_bytes"]);
    expect(chartedStreams()).toEqual(["iv_1853_memory_bytes"]);

    await pickScope("nodes");
    await pickScope("pods");
    expect(selected()).toEqual(["iv_1853_memory_bytes"]);
  });

  it("ticks fallback metrics again once a later check finds data for them", async () => {
    const quiet = [metric("iv_quiet_a"), metric("iv_quiet_b")];
    noData = new Set(quiet.map((s) => s.stream_name));
    render(quiet);
    await settle();
    await pickScope("nodes");
    await pickScope("pods");
    expect(selected()).toEqual([]);

    noData = new Set();
    await recheck();

    expect(selected()).toEqual(["iv_quiet_a", "iv_quiet_b"]);
    expect(chartedStreams()).toEqual(["iv_quiet_a", "iv_quiet_b"]);
  });

  it("keeps the fallback ticks when the server leaves has_data unset and probes decide", async () => {
    const listed = Array.from({ length: DEFAULT_SELECTION_LIMIT + 2 }, (_, i) =>
      metric(`iv_queue_${i}`),
    );
    const withData = listed.slice(2).map((s) => s.stream_name);
    probes.empty = new Set([listed[0].stream_name, listed[1].stream_name]);
    render(listed, {
      checkMetricData: vi.fn(async (_range: unknown, names: string[]) => names.map(metric)),
    });
    await settle();
    expect(selected()).toEqual(withData);

    for (const endTime of [3_000_000, 4_000_000]) {
      await wrapper!.setProps({ timeRange: { startTime: 1_000_000, endTime } });
      await settle();
      expect(selected()).toEqual(withData);
      expect(chartedStreams()).toEqual(withData);
    }
  });

  it("leaves a selection the user emptied empty after a later check", async () => {
    render([POD_SIDE]);
    await settle();
    wrapper!.vm.toggleMetricStream(POD_SIDE);
    await settle();

    await recheck();

    expect(selected()).toEqual([]);
  });

  it.each(["traces", "incidents"])(
    "keeps the pod defaults on the %s surface, which opens with none ticked",
    async (sourceType) => {
      render([POD_SIDE], { sourceType, sourceStream: undefined });
      await settle();

      expect(selected()).toEqual([]);
    },
  );

  it("keeps the flat groups' defaults even when the check empties them", async () => {
    noData = new Set([POD_DEFAULT.stream_name]);
    render([POD_DEFAULT, CUSTOM_MEMORY], { matchedSetId: "" });
    await settle();

    expect(selected()).toEqual([]);
  });

  it("reloads the charts once per switch between Pods and Nodes", async () => {
    render([POD_DEFAULT, NODE_SIDE]);
    await settle();
    // A schema fetch slower than the reload debounce leaves the switch's reload in flight.
    dashboards.schemaDelayMs = 1_000;

    dashboards.loads = 0;
    await pickScope("nodes");
    await settle();
    expect(selected()).toEqual(["k8s_node_cpu_usage"]);
    expect(dashboards.loads).toBe(1);

    await pickScope("pods");
    await settle();
    expect(selected()).toEqual(["k8s_pod_cpu_usage"]);
    expect(dashboards.loads).toBe(2);
  });

  it("draws the metric ticked right after a tab switch that left nothing selected", async () => {
    noData = new Set([NODE_SIDE.stream_name]);
    render([POD_SIDE, NODE_SIDE]);
    await settle();
    wrapper!.vm.selectedMetricStreams = [];
    await settle();

    await pickScope("nodes");
    expect(selected()).toEqual([]);
    wrapper!.vm.toggleMetricStream(NODE_SIDE);
    await settle();

    expect(chartedStreams()).toEqual(["k8s_node_cpu_usage"]);
  });

  it("says once that the service has no node metrics on a Nodes tab with none", async () => {
    render([POD_SIDE]);
    await settle();
    await pickScope("nodes");

    const empty = wrapper!.find('[data-test="telemetry-correlation-empty-scope"]');
    expect(empty.exists()).toBe(true);
    expect(empty.text()).toContain("No node metrics for iv1853-checkout");
    expect(empty.text()).toContain("Its metrics are on the Pods tab.");
    expect(wrapper!.text()).not.toContain("No Metrics Selected");
    expect(wrapper!.text()).not.toContain("No results found.");
    expect(wrapper!.text()).not.toContain("0 of 0 selected");
  });

  describe.each(["traces", "incidents"])("on the %s surface", (sourceType) => {
    const renderOn = (metricStreams: object[], props: Record<string, unknown> = {}) =>
      render(metricStreams, { sourceType, sourceStream: undefined, ...props });

    it("keeps the generic empty states on a Nodes tab with no node metrics", async () => {
      renderOn([POD_SIDE]);
      await settle();
      await pickScope("nodes");

      expect(wrapper!.find('[data-test="telemetry-correlation-empty-scope"]').exists()).toBe(false);
      expect(wrapper!.text()).toContain("No results found");
      expect(wrapper!.text()).toContain("No Metrics Selected");
    });

    it("reloads the charts once per switch between Pods and Nodes", async () => {
      // A correlated log stream makes every full reload build the logs dashboard, so it counts.
      renderOn([POD_DEFAULT, NODE_SIDE], { logStreams: [{ stream_name: "app_logs" }] });
      await settle();
      dashboards.schemaDelayMs = 1_000;

      dashboards.loads = 0;
      await pickScope("nodes");
      await settle();
      expect(selected()).toEqual(["k8s_node_cpu_usage"]);
      expect(dashboards.loads).toBe(1);

      await pickScope("pods");
      await settle();
      expect(selected()).toEqual(["k8s_pod_cpu_usage"]);
      expect(dashboards.loads).toBe(2);
    });

    it("draws the metric ticked right after a tab switch that left the selection unchanged", async () => {
      noData = new Set([NODE_SIDE.stream_name]);
      renderOn([POD_SIDE, NODE_SIDE]);
      await settle();
      expect(selected()).toEqual([]);

      await pickScope("nodes");
      wrapper!.vm.toggleMetricStream(NODE_SIDE);
      await settle();

      expect(selected()).toEqual(["k8s_node_cpu_usage"]);
      expect(chartedStreams()).toEqual(["k8s_node_cpu_usage"]);
    });
  });
});

describe("metrics an AI analysis read", () => {
  const AI = metric("iv_queue_depth");
  const ALERT = { ...metric("iv_latency"), alerts: [{ id: "a", name: "Latency" }] };
  // As the incident page mounts it.
  const incident = { sourceStream: "incidents", sourceType: "incidents", ownFiltersOnly: false };
  const tagged = () => wrapper!.findAll('[data-test="telemetry-correlation-ai-marker"]');
  const note = () => wrapper!.find('[data-test="telemetry-correlation-ticked-first"]');

  it("are tagged and ticked with the alert's instead of the usual picks", async () => {
    render([POD_DEFAULT, AI, ALERT], { ...incident, aiMetrics: [AI.stream_name] });
    await settle();
    expect(selected()).toEqual([ALERT.stream_name, AI.stream_name]);
    expect(tagged()).toHaveLength(1);
    expect(note().exists()).toBe(true);
  });

  it("are ticked when the analysis answers late, unless the user picked already", async () => {
    render([POD_DEFAULT, AI], incident);
    await settle();
    expect(selected()).toEqual([POD_DEFAULT.stream_name]);
    expect(tagged()).toHaveLength(0);
    await wrapper!.setProps({ aiMetrics: [AI.stream_name] });
    await settle();
    expect(selected()).toEqual([AI.stream_name]);

    wrapper!.vm.toggleMetricStream(POD_DEFAULT);
    await wrapper!.setProps({ aiMetrics: [AI.stream_name, "gone"] });
    await settle();
    expect(selected()).toEqual([AI.stream_name, POD_DEFAULT.stream_name]);
    expect(note().exists()).toBe(false);
  });

  it("don't replace the usual picks when they have no data", async () => {
    noData = new Set([AI.stream_name]);
    render([POD_DEFAULT, AI], { ...incident, aiMetrics: [AI.stream_name] });
    await settle();
    expect(selected()).toEqual([POD_DEFAULT.stream_name]);
  });
});
