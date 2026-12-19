// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { computed } from "vue";
import { flushPromises, mount } from "@vue/test-utils";
import i18n from "@/locales";
import { purgeAllQueries } from "@/composables/query/queryClient";

const findRelatedTelemetry = vi.fn();
const search = vi.fn();
const metricsQueryRange = vi.fn();
const metricsQuery = vi.fn();
const fetchQueryDataWithHttpStream = vi.fn();
const cancelStreamQueryBasedOnRequestId = vi.fn();

vi.mock("vuex", () => ({
  useStore: () => ({
    state: {
      selectedOrganization: { identifier: "default" },
      zoConfig: { timestamp_column: "_timestamp" },
    },
  }),
}));
const accessState = vi.hoisted(() => ({ value: { allowed: true, visible: true } }));
vi.mock("@/composables/useLockedAffordance", () => ({
  useLockedAffordance: () => computed(() => accessState.value),
}));
vi.mock("@/composables/useEnterpriseUpgradeDialog", () => ({
  useEnterpriseUpgradeDialog: () => ({ open: vi.fn() }),
}));
vi.mock("@/composables/useServiceCorrelation", () => ({
  useServiceCorrelation: () => ({ findRelatedTelemetry }),
}));
vi.mock("@/composables/useStreamingSearch", () => ({
  default: () => ({
    fetchQueryDataWithHttpStream: (...args: unknown[]) => fetchQueryDataWithHttpStream(...args),
    cancelStreamQueryBasedOnRequestId: (...args: unknown[]) =>
      cancelStreamQueryBasedOnRequestId(...args),
  }),
}));
vi.mock("@/services/search", () => ({
  default: {
    search: (...args: unknown[]) => search(...args),
    metrics_query_range: (...args: unknown[]) => metricsQueryRange(...args),
    metrics_query: (...args: unknown[]) => metricsQuery(...args),
  },
}));

import TraceLanes, { clearTraceLanesCache } from "./TraceLanes.vue";

const S = 1_000_000_000; // ns per second
const START_S = 1793230296.5;
const END_S = 1793230329.95;

const spans = (extra: Record<string, unknown> = {}) => [
  {
    trace_id: "trace-1",
    span_id: "root",
    reference_parent_span_id: "",
    start_time: START_S * S,
    end_time: END_S * S,
    operation_name: "root",
    service_name: "api",
    ...extra,
  },
];

const mountLanes = (spanList = spans()) =>
  mount(TraceLanes, {
    props: {
      spans: spanList,
      streamName: "default",
      axisStartUs: START_S * 1_000_000,
      axisDurationUs: (END_S - START_S) * 1_000_000,
      labelWidth: 120,
    },
    global: {
      plugins: [i18n],
      stubs: { OIcon: true, OTruncatedText: { template: "<span><slot /></span>" } },
    },
  });

describe("TraceLanes", () => {
  beforeEach(() => {
    clearTraceLanesCache();
    accessState.value = { allowed: true, visible: true };
    findRelatedTelemetry.mockReset();
    search.mockReset();
    metricsQueryRange.mockReset();
    metricsQuery.mockReset();
    fetchQueryDataWithHttpStream.mockReset();
    cancelStreamQueryBasedOnRequestId.mockReset();
  });

  it("shows the locked row where the feature is offered but not entitled", async () => {
    accessState.value = { allowed: false, visible: true };
    const wrapper = mountLanes();
    await flushPromises();
    expect(wrapper.find('[data-test="trace-lanes-locked"]').exists()).toBe(true);
    expect(findRelatedTelemetry).not.toHaveBeenCalled();
  });

  it("renders nothing where the feature is hidden", async () => {
    accessState.value = { allowed: false, visible: false };
    const wrapper = mountLanes();
    await flushPromises();
    expect(wrapper.find('[data-test="trace-lanes-locked"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="trace-lanes"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="trace-lanes-empty"]').exists()).toBe(false);
    expect(findRelatedTelemetry).not.toHaveBeenCalled();
  });

  it("aborts pod queries on reload and unmount", async () => {
    findRelatedTelemetry.mockResolvedValue(null);
    metricsQueryRange.mockReturnValue(new Promise(() => {}));
    metricsQuery.mockReturnValue(new Promise(() => {}));
    const wrapper = mountLanes(spans({ k8s_pod_name: "api-0" }));
    const first = metricsQueryRange.mock.calls[0][0].signal;
    expect(metricsQuery.mock.calls[0][0].signal).toBe(first);
    await wrapper.setProps({ streamName: "next" });
    expect(first.aborted).toBe(true);
    const next = metricsQueryRange.mock.calls[1][0].signal;
    expect(next.aborted).toBe(false);
    wrapper.unmount();
    expect(next.aborted).toBe(true);
  });

  it("says so in one row when nothing correlates", async () => {
    findRelatedTelemetry.mockResolvedValue(null);
    const wrapper = mountLanes();
    await flushPromises();
    const row = wrapper.find('[data-test="trace-lanes-empty"]');
    expect(row.exists()).toBe(true);
    expect(row.text()).toContain("No correlated logs or metrics for these services.");
  });

  it("says the load failed when a query errored and nothing loaded", async () => {
    findRelatedTelemetry.mockRejectedValue(new Error("boom"));
    const wrapper = mountLanes();
    await flushPromises();
    expect(wrapper.find('[data-test="trace-lanes-failed"]').text()).toContain(
      "Could not load correlated logs or metrics.",
    );
  });

  it("samples log lines from both ends via _search_stream (not one-shot _search), each line once", async () => {
    findRelatedTelemetry.mockResolvedValue({
      correlationData: {
        related_streams: {
          logs: [{ stream_name: "app_logs", filters: { service: "api" } }],
          metrics: [],
        },
      },
    });
    const early = { _timestamp: (START_S + 1) * 1_000_000, message: "start" };
    const late = { _timestamp: (END_S - 1) * 1_000_000, message: "end" };
    fetchQueryDataWithHttpStream.mockImplementation(
      (
        req: { queryReq: { query: { sql: string; size: number } } },
        handlers: {
          data: (p: unknown, r: unknown) => void;
          complete: () => void;
        },
      ) => {
        const hits = req.queryReq.query.sql.endsWith("ASC") ? [early, late] : [late];
        handlers.data(req, {
          type: "search_response_hits",
          content: { results: { hits } },
        });
        handlers.complete();
      },
    );
    const wrapper = mountLanes();
    await flushPromises();

    expect(search).not.toHaveBeenCalled();
    const sqls = fetchQueryDataWithHttpStream.mock.calls.map(
      ([req]) => req.queryReq.query.sql as string,
    );
    expect(sqls.some((sql) => sql.endsWith("ASC"))).toBe(true);
    expect(sqls.some((sql) => sql.endsWith("DESC"))).toBe(true);
    expect(
      fetchQueryDataWithHttpStream.mock.calls.every(
        ([req]) =>
          req.type === "search" && req.pageType === "logs" && req.queryReq.query.size === 100,
      ),
    ).toBe(true);
    expect(wrapper.findAll('[data-test="trace-lane-log-tick"]')).toHaveLength(2);
    // The span sidebar asks over the same window with the same options, so one answer serves both.
    expect(findRelatedTelemetry.mock.calls[0].slice(4)).toEqual([
      {
        start: Math.floor((START_S * S) / 1000) - 300_000_000,
        end: Math.floor((END_S * S) / 1000) + 300_000_000,
      },
      { orByName: true, signal: expect.any(AbortSignal) },
    ]);
  });

  it("deduplicates concurrent instances on the same trace and purges cache on logout", async () => {
    let resolveCorr!: (v: unknown) => void;
    findRelatedTelemetry.mockImplementation(() => new Promise((r) => (resolveCorr = r)));
    metricsQueryRange.mockResolvedValue({ data: { data: { result: [] } } });
    metricsQuery.mockResolvedValue({ data: { data: { result: [] } } });

    const w1 = mountLanes(spans({ k8s_pod_name: "api-0" }));
    const w2 = mountLanes(spans({ k8s_pod_name: "api-0" }));
    expect(findRelatedTelemetry).toHaveBeenCalledTimes(1);
    expect(metricsQueryRange).toHaveBeenCalledTimes(1);

    // Unmounting one subscriber leaves the shared request alive for the remaining subscriber.
    const sharedSignal = metricsQueryRange.mock.calls[0][0].signal as AbortSignal;
    w1.unmount();
    expect(sharedSignal.aborted).toBe(false);

    resolveCorr(null);
    await flushPromises();
    expect(w2.find('[data-test="trace-lanes-empty"]').exists()).toBe(true);

    // Re-mounting within TTL hits the cache with zero additional calls.
    const w3 = mountLanes(spans({ k8s_pod_name: "api-0" }));
    await flushPromises();
    expect(findRelatedTelemetry).toHaveBeenCalledTimes(1);
    w2.unmount();
    w3.unmount();

    // Logout purge drops the cache so the next mount fetches fresh data.
    purgeAllQueries();
    findRelatedTelemetry.mockResolvedValueOnce(null);
    const w4 = mountLanes(spans({ k8s_pod_name: "api-0" }));
    await flushPromises();
    expect(findRelatedTelemetry).toHaveBeenCalledTimes(2);
    w4.unmount();
  });

  it("shows the restart inside the axis when the scrape grid puts the rise after the spans", async () => {
    findRelatedTelemetry.mockResolvedValue(null);
    metricsQueryRange.mockResolvedValue({
      data: {
        data: {
          result: [
            {
              values: [
                [1793230320, "2"],
                [1793230335, "3"],
              ],
            },
          ],
        },
      },
    });
    metricsQuery.mockResolvedValue({
      data: { data: { result: [{ metric: { reason: "OOMKilled" }, value: [0, "1"] }] } },
    });
    const wrapper = mountLanes(spans({ k8s_pod_name: "api-0" }));
    await flushPromises();

    expect(wrapper.find('[data-test="trace-lane-pod-oomKilled"]').exists()).toBe(true);
    const marker = wrapper.find('[data-test="trace-lane-pod-restart"]');
    expect(marker.exists()).toBe(true);
    const left = parseFloat((marker.element as HTMLElement).style.left);
    expect(left).toBeGreaterThan(0);
    expect(left).toBeLessThanOrEqual(100);
    expect(marker.classes()).not.toContain("bg-error-600");
  });

  it("does not reuse correlation across steps sharing a service when span fields differ", async () => {
    findRelatedTelemetry.mockResolvedValue({ correlationData: null });
    const w1 = mountLanes(spans({ span_id: "step-a", k8s_pod_name: "pod-a" }));
    const w2 = mountLanes(spans({ span_id: "step-b", k8s_pod_name: "pod-b" }));
    await flushPromises();

    expect(findRelatedTelemetry).toHaveBeenCalledTimes(2);
    w1.unmount();
    w2.unmount();
  });

  it("drops purged in-flight lane results and does not emit pod-state after cache purge", async () => {
    let resolveCorr!: (v: unknown) => void;
    findRelatedTelemetry.mockReturnValueOnce(new Promise((r) => (resolveCorr = r)));
    metricsQueryRange.mockResolvedValue({
      data: {
        data: {
          result: [
            {
              values: [
                [START_S, "0"],
                [END_S, "1"],
              ],
            },
          ],
        },
      },
    });
    metricsQuery.mockResolvedValue({ data: { data: { result: [] } } });

    const wrapper = mountLanes(spans({ k8s_pod_name: "api-purge" }));
    purgeAllQueries();
    resolveCorr({ correlationData: null });
    await flushPromises();

    expect(wrapper.emitted("pod-state")).toBeFalsy();
    wrapper.unmount();
  });

  it("does not cache lanes when the streaming log query ends partially", async () => {
    findRelatedTelemetry.mockResolvedValue({
      correlationData: {
        related_streams: {
          logs: [{ stream_name: "app_logs", filters: { service_name: "api" } }],
          metrics: [],
        },
      },
    });
    fetchQueryDataWithHttpStream.mockImplementation((_req: unknown, callbacks: any) => {
      callbacks.complete?.({}, { partial: true });
    });

    const w1 = mountLanes();
    await flushPromises();
    const firstMountCalls = fetchQueryDataWithHttpStream.mock.calls.length;
    expect(firstMountCalls).toBeGreaterThan(0);
    w1.unmount();

    const w2 = mountLanes();
    await flushPromises();
    expect(fetchQueryDataWithHttpStream).toHaveBeenCalledTimes(firstMountCalls * 2);
    w2.unmount();
  });

  it("passes AbortSignal to findRelatedTelemetry and aborts on unmount, and reloads on span attribute change", async () => {
    let capturedSignal: AbortSignal | undefined;
    findRelatedTelemetry.mockImplementationOnce(
      (
        _ctx: unknown,
        _t: unknown,
        _m: unknown,
        _s: unknown,
        _w: unknown,
        opts?: { signal?: AbortSignal },
      ) => {
        capturedSignal = opts?.signal;
        return new Promise(() => {});
      },
    );
    const w = mountLanes(spans({ k8s_pod_name: "pod-1" }));
    expect(capturedSignal?.aborted).toBe(false);
    w.unmount();
    expect(capturedSignal?.aborted).toBe(true);

    findRelatedTelemetry.mockResolvedValue({ correlationData: null });
    const wReload = mountLanes(spans({ k8s_pod_name: "pod-initial" }));
    await flushPromises();
    const callsBefore = findRelatedTelemetry.mock.calls.length;
    await wReload.setProps({ spans: spans({ k8s_pod_name: "pod-updated" }) });
    await flushPromises();
    expect(findRelatedTelemetry.mock.calls.length).toBeGreaterThan(callsBefore);
    wReload.unmount();
  });
});
