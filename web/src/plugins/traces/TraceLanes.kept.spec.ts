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

/** The lanes under a host that keeps them, over the real lookup and its real settings cache. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { computed, defineComponent, h, nextTick, ref, shallowRef } from "vue";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import i18n from "@/locales";
import { queryClient } from "@/composables/query/queryClient";
import { serviceStreamKeys } from "@/services/service_streams.querykeys";
import { clearIdentityConfigCache } from "@/utils/identityConfig";

const api = vi.hoisted(() => ({
  getSemanticGroups: vi.fn(),
  getIdentityConfig: vi.fn(),
  correlate: vi.fn(),
}));
const reads = vi.hoisted(() => ({
  search: vi.fn(),
  metrics_query_range: vi.fn(),
  metrics_query: vi.fn(),
}));
const state = vi.hoisted(() => ({ selectedOrganization: { identifier: "default" }, zoConfig: {} }));
vi.mock("@/services/service_streams", () => ({ default: api }));
vi.mock("@/services/search", () => ({ default: reads }));
vi.mock("vuex", () => ({ useStore: () => ({ state }) }));
vi.mock("@/composables/useLockedAffordance", () => ({
  useLockedAffordance: () => computed(() => ({ allowed: true, visible: true })),
}));
vi.mock("@/composables/useEnterpriseUpgradeDialog", () => ({
  useEnterpriseUpgradeDialog: () => ({ open: vi.fn() }),
}));

import TraceLanes from "./TraceLanes.vue";

const START_US = 1_793_230_296_000_000;
const END_US = START_US + 10_000_000;
const AFTER_MS = END_US / 1000 + 120_000;

const span = (extra: Record<string, unknown> = {}) => ({
  span_id: "root",
  reference_parent_span_id: "",
  start_time: START_US * 1000,
  end_time: END_US * 1000,
  service_name: "api",
  k8s_pod_name: "api-0",
  ...extra,
});
const series = (values: [number, string][]) => ({
  data: { data: { result: [{ metric: {}, values }] } },
});
const requests = () =>
  [api.correlate, ...Object.values(reads)].reduce((sum, call) => sum + call.mock.calls.length, 0);

/** Holds the kept lanes and shows them with a switch, as the trace view does with its tabs. */
let host: VueWrapper;
const spans = shallowRef<Record<string, unknown>[]>([]);
const stream = ref("default");
const open = ref(true);
const podStates = vi.fn();
const kept = shallowRef<any>(null);
const mountHost = () => {
  host = mount(
    defineComponent(
      () => () =>
        open.value
          ? h(TraceLanes, {
              spans: spans.value,
              streamName: stream.value,
              axisStartUs: START_US,
              axisDurationUs: END_US - START_US,
              labelWidth: 120,
              kept: kept.value,
              "onUpdate:kept": (answer: unknown) => (kept.value = answer),
              onPodState: podStates,
            })
          : null,
    ),
    { global: { plugins: [i18n], stubs: { OIcon: true, OTruncatedText: true } } },
  );
};
const close = async () => {
  open.value = false;
  await nextTick();
};
/** Closes the lanes, opens them again and returns how many requests that sent. */
const reopen = async () => {
  await close();
  const before = requests();
  open.value = true;
  await nextTick();
  await settle();
  return requests() - before;
};
const has = (name: string) => host.find(`[data-test="${name}"]`).exists();
const settle = async () => {
  await vi.waitFor(() => expect(has("trace-lanes-loading")).toBe(false));
  await flushPromises();
};
const ALL_READS = 6;

describe("lanes that their host keeps", () => {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: AFTER_MS });
    queryClient.clear();
    localStorage.setItem("userInfo", "somebody");
    state.selectedOrganization.identifier = "default";
    spans.value = [span()];
    stream.value = "default";
    open.value = true;
    podStates.mockReset();
    kept.value = null;
    api.getSemanticGroups.mockReset().mockResolvedValue({
      data: [{ id: "service", display: "Service", fields: ["service_name"], normalize: true }],
    });
    api.getIdentityConfig.mockReset().mockResolvedValue({
      data: { sets: [], tracked_alias_ids: ["service"] },
    });
    api.correlate.mockReset().mockResolvedValue({
      data: {
        service_name: "api",
        matched_dimensions: { service: "api" },
        additional_dimensions: {},
        related_streams: {
          logs: [{ stream_name: "app_logs", filters: { service: "api" } }],
          metrics: [{ stream_name: "k8s_pod_cpu_usage", filters: { service: "api" } }],
          traces: [],
          profiles: [],
        },
      },
    });
    reads.search.mockReset().mockResolvedValue({
      data: { hits: [{ _timestamp: START_US + 1_000_000, message: "line" }] },
    });
    reads.metrics_query_range.mockReset().mockResolvedValue(series([[START_US / 1e6 + 1, "1"]]));
    reads.metrics_query.mockReset().mockResolvedValue({ data: { data: { result: [] } } });
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    host.unmount();
    localStorage.removeItem("userInfo");
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("shows them again at once and without a request", async () => {
    mountHost();
    await settle();
    expect(requests()).toBe(ALL_READS);
    const shown = host.html();
    podStates.mockClear();

    await close();
    open.value = true;
    await nextTick();
    expect(host.html()).toBe(shown);
    expect(has("trace-lane-pod-healthy")).toBe(true);
    expect(podStates).toHaveBeenCalledWith({ pod: "api-0", state: "healthy" });
    await flushPromises();
    expect(requests()).toBe(ALL_READS);
  });

  const failure = new Error("Network Error");
  const partial = { data: { data: { result: [] }, warnings: ["A node is down"] } };
  // The pod's counters are the first range read, the service metric is the second.
  const counters = series([[START_US / 1e6 + 1, "1"]]);
  it.each<[string, () => unknown]>([
    [
      "a lookup found no service, by its fields or its name",
      () =>
        api.correlate.mockResolvedValueOnce({ data: null }).mockResolvedValueOnce({ data: null }),
    ],
    ["the lookup failed", () => api.correlate.mockRejectedValueOnce(failure)],
    ["its field groups failed", () => api.getSemanticGroups.mockRejectedValueOnce(failure)],
    ["its identity settings failed", () => api.getIdentityConfig.mockRejectedValueOnce(failure)],
    ["a log read failed", () => reads.search.mockRejectedValueOnce(failure)],
    [
      "a metric read failed",
      () =>
        reads.metrics_query_range.mockResolvedValueOnce(counters).mockRejectedValueOnce(failure),
    ],
    ["the restart counters failed", () => reads.metrics_query_range.mockRejectedValueOnce(failure)],
    ["the restart reasons failed", () => reads.metrics_query.mockRejectedValueOnce(failure)],
    [
      "a log answer was partial",
      () => reads.search.mockResolvedValueOnce({ data: { hits: [], is_partial: true } }),
    ],
    [
      "a metric answer was partial",
      () =>
        reads.metrics_query_range.mockResolvedValueOnce(counters).mockResolvedValueOnce(partial),
    ],
    [
      "the restart counters were partial",
      () => reads.metrics_query_range.mockResolvedValueOnce(partial),
    ],
    ["the restart reasons were partial", () => reads.metrics_query.mockResolvedValueOnce(partial)],
  ])("reads again when %s", async (_what, prepare) => {
    prepare();
    mountHost();
    await settle();
    expect(kept.value).toBeNull();
    expect(await reopen()).toBeGreaterThan(0);
    expect(await reopen()).toBe(0);
  });

  it.each<[string, () => void]>([
    ["a field that the lookup can match on", () => (spans.value[1].k8s_namespace_name = "prod")],
    ["what makes a service a database", () => (spans.value[1].db_system = "postgresql")],
    ["a service's time inside the same trace", () => (spans.value[1].end_time = END_US * 1000)],
    ["the pod", () => (spans.value[1].k8s_pod_name = "api-1")],
    ["the trace stream", () => (stream.value = "other")],
    ["the organization", () => (state.selectedOrganization.identifier = "other")],
  ])("reads again after a change of %s", async (_what, change) => {
    spans.value = [
      span({ span_id: "outer", service_name: "", k8s_pod_name: "" }),
      span({
        reference_parent_span_id: "outer",
        end_time: (END_US - 1_000_000) * 1000,
        k8s_namespace_name: "dev",
        db_system: "",
      }),
    ];
    mountHost();
    await settle();
    expect(await reopen()).toBe(0);
    await close();
    change();
    expect(await reopen()).toBeGreaterThan(0);
  });

  it.each<[string, () => unknown]>([
    ["correlation settings are saved", () => clearIdentityConfigCache("default")],
    [
      "field groups are saved",
      () =>
        queryClient.invalidateQueries({ queryKey: serviceStreamKeys.semanticGroups("default") }),
    ],
    ["the settings are cleared", () => queryClient.clear()],
    ["the user signs out in another tab", () => localStorage.removeItem("userInfo")],
    ["the settings are five minutes old", () => vi.setSystemTime(Date.now() + 5 * 60_000)],
    [
      "the settings are five minutes old, also when another view has read the same ones again",
      async () => {
        const later = Date.now() + 5 * 60_000;
        vi.setSystemTime(later - 1000);
        await queryClient.refetchQueries();
        vi.setSystemTime(later);
      },
    ],
  ])("reads again once %s", async (_what, happen) => {
    mountHost();
    await settle();
    await close();
    await happen();
    expect(await reopen()).toBeGreaterThan(0);
  });

  it("reads again while the trace is so new that more of its data can arrive", async () => {
    vi.setSystemTime(END_US / 1000 + 59_000);
    mountHost();
    await settle();
    vi.setSystemTime(END_US / 1000 + 60_000);
    expect(await reopen()).toBeGreaterThan(0);
    expect(await reopen()).toBe(0);
  });

  it("loads, and keeps nothing, when the browser blocks storage", async () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("Blocked", "SecurityError");
    });
    mountHost();
    await settle();
    expect(has("trace-lane-pod-healthy")).toBe(true);
    expect(kept.value).toBeNull();
    expect(await reopen()).toBeGreaterThan(0);
  });

  it("keeps nothing when they leave during the load", async () => {
    let answer = (_: unknown) => {};
    reads.metrics_query.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    mountHost();
    await flushPromises();
    await close();
    expect(reads.metrics_query.mock.calls[0][0].signal.aborted).toBe(true);
    answer({ data: { data: { result: [] } } });
    await flushPromises();
    expect(await reopen()).toBeGreaterThan(0);
  });
});
