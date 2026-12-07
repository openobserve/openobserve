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
import { ref, type Ref } from "vue";
import { flushPromises } from "@vue/test-utils";
import config from "@/aws-exports";
import { useMetricDrilldown } from "./useMetricDrilldown";
import { b64DecodeUnicode } from "@/utils/zincutils";
import { labelRows } from "@/components/shared/ServiceNameLabel.fixtures";

const api = vi.hoisted(() => ({
  getIdentityConfig: vi.fn(),
  getSemanticGroups: vi.fn(),
  correlate: vi.fn(),
  labelValues: vi.fn(),
}));
vi.mock("@/services/service_streams", () => ({
  default: {
    getIdentityConfig: api.getIdentityConfig,
    getSemanticGroups: api.getSemanticGroups,
    correlate: api.correlate,
  },
}));
vi.mock("@/services/metrics", () => ({ default: { labelValues: api.labelValues } }));

const GROUPS = [
  { id: "service", display: "Service", fields: ["service_name", "job", "__name__"] },
  { id: "k8s-namespace", display: "Namespace", fields: ["k8s_namespace_name", "namespace"] },
];
const IDENTITY = {
  sets: [{ id: "k8s", label: "K8s", distinguish_by: ["k8s-namespace"] }],
  tracked_alias_ids: [],
};
const WINDOW = { start_time: 1_000_000, end_time: 2_000_000 };
const stream = (name: string, filters?: Record<string, string>, dropped?: string[]) => ({
  stream_name: name,
  stream_type: "logs",
  ...(filters ? { filters } : {}),
  ...(dropped ? { dropped_dimensions: dropped } : {}),
});
const correlated = (logs: any[], traces: any[]) => ({
  data: {
    service_name: "checkout",
    matched_dimensions: {},
    additional_dimensions: {},
    related_streams: { logs, traces, metrics: [], profiles: [] },
  },
});
const httpError = (status: number, message = "boom") =>
  Object.assign(new Error(message), { response: { status, data: { message } } });

let labels: string[] | undefined;
// Models the grid's loader: a failed load resolves false and is retried by the next call.
let loadSchemas: () => Promise<boolean>;
const setup = (
  over: {
    filters?: any[];
    inapplicable?: any[];
    enabled?: boolean;
    metricLabels?: string[] | undefined;
    org?: Ref<string>;
    licenseLocked?: Ref<boolean>;
  } = {},
) => {
  const router = { push: vi.fn() };
  const store = { dispatch: vi.fn() };
  const onDropped = vi.fn();
  const drilldown = useMetricDrilldown({
    org: () => over.org?.value ?? "acme",
    metric: () => ({ name: "http_requests_total", labels: over.metricLabels }),
    labelsOf: () => labels,
    ensureSchemas: () => loadSchemas(),
    filters: () => over.filters ?? [],
    inapplicableFilters: () => over.inapplicable ?? [],
    timeRange: () => WINDOW,
    serviceStreamsEnabled: () => over.enabled ?? true,
    licenseLocked: () => over.licenseLocked?.value ?? false,
    router,
    store,
    onDropped,
  });
  return { drilldown, router, store, onDropped };
};

describe("useMetricDrilldown", () => {
  beforeEach(() => {
    (config as any).isEnterprise = "true";
    (config as any).isCloud = "false";
    vi.clearAllMocks();
    labels = ["job", "instance"];
    loadSchemas = () => Promise.resolve(true);
    api.getIdentityConfig.mockResolvedValue({ data: IDENTITY });
    api.getSemanticGroups.mockResolvedValue({ data: GROUPS });
    api.labelValues.mockResolvedValue({ data: { data: ["payments", "checkout"] } });
    api.correlate.mockResolvedValue(
      correlated([stream("checkout_logs", { service_name: "checkout" })], []),
    );
  });

  afterEach(() => {
    (config as any).isEnterprise = "false";
  });

  describe("availability", () => {
    it("is locked on OSS, and reads and correlates nothing", async () => {
      (config as any).isEnterprise = "false";
      const { drilldown } = setup({ filters: [{ label: "service_name", value: "checkout" }] });
      await flushPromises();
      expect(drilldown.availability.value).toBe("oss");
      await drilldown.open();
      expect(api.getIdentityConfig).not.toHaveBeenCalled();
      expect(api.getSemanticGroups).not.toHaveBeenCalled();
      expect(api.correlate).not.toHaveBeenCalled();
    });

    it("is license-locked without any identity, groups or correlate call", async () => {
      const { drilldown } = setup({
        licenseLocked: ref(true),
        filters: [{ label: "service_name", value: "checkout" }],
      });
      await flushPromises();
      expect(drilldown.availability.value).toBe("licenseLocked");
      await drilldown.open();
      expect(api.getIdentityConfig).not.toHaveBeenCalled();
      expect(api.getSemanticGroups).not.toHaveBeenCalled();
      expect(api.correlate).not.toHaveBeenCalled();
    });

    it("reads once the license unlocks correlation", async () => {
      const licenseLocked = ref(true);
      const { drilldown } = setup({ licenseLocked });
      await flushPromises();
      licenseLocked.value = false;
      await flushPromises();
      expect(api.getIdentityConfig).toHaveBeenCalledTimes(1);
      expect(drilldown.availability.value).toBe("available");
    });

    it("keeps the OSS state over a license lock", async () => {
      (config as any).isEnterprise = "false";
      const { drilldown } = setup({ licenseLocked: ref(true) });
      await flushPromises();
      expect(drilldown.availability.value).toBe("oss");
    });

    it("is off when service discovery is off", async () => {
      const { drilldown } = setup({ enabled: false });
      await flushPromises();
      expect(drilldown.availability.value).toBe("discoveryOff");
      expect(api.getIdentityConfig).not.toHaveBeenCalled();
    });

    it("asks for both reads without the global Unauthorized toast", async () => {
      setup();
      await flushPromises();
      expect(api.getIdentityConfig).toHaveBeenCalledWith("acme", { silentForbidden: true });
      expect(api.getSemanticGroups).toHaveBeenCalledWith("acme", { silentForbidden: true });
    });

    it("reads again for the new org on an org switch, dropping the old org's menu", async () => {
      const org = ref("acme");
      const { drilldown } = setup({ org, filters: [{ label: "service_name", value: "checkout" }] });
      await flushPromises();
      await drilldown.open();
      expect(drilldown.menu.value.kind).toBe("streams");

      api.getSemanticGroups.mockReturnValueOnce(new Promise(() => {}));
      org.value = "globex";
      await flushPromises();
      expect(api.getIdentityConfig).toHaveBeenLastCalledWith("globex", { silentForbidden: true });
      expect(drilldown.availability.value).toBe("pending");
      expect(drilldown.menu.value).toEqual({ kind: "idle" });
    });

    it("is forbidden when the identity config or the semantic groups are refused", async () => {
      api.getIdentityConfig.mockRejectedValueOnce(httpError(403));
      const first = setup();
      await flushPromises();
      expect(first.drilldown.availability.value).toBe("forbidden");

      api.getSemanticGroups.mockRejectedValueOnce(httpError(403));
      const second = setup();
      await flushPromises();
      expect(second.drilldown.availability.value).toBe("forbidden");
    });

    it("is pending, not enabled, until both reads answer", async () => {
      let answer!: (value: any) => void;
      api.getSemanticGroups.mockReturnValueOnce(new Promise((r) => (answer = r)));
      const { drilldown } = setup();
      await flushPromises();
      expect(drilldown.availability.value).toBe("pending");
      answer({ data: GROUPS });
      await flushPromises();
      expect(drilldown.availability.value).toBe("available");
    });

    it("stays available on a server error, and the menu shows it with Retry", async () => {
      api.getIdentityConfig.mockRejectedValueOnce(httpError(500, "config store down"));
      const { drilldown } = setup({ filters: [{ label: "service_name", value: "checkout" }] });
      await flushPromises();
      expect(drilldown.availability.value).toBe("available");
      await drilldown.open();
      expect(drilldown.menu.value).toEqual({ kind: "error", message: "config store down" });

      await drilldown.retry();
      expect(drilldown.menu.value.kind).toBe("streams");
    });
  });

  describe("the metric's labels", () => {
    it("shows a loading line until the schema arrives", async () => {
      let resolve!: (loaded: boolean) => void;
      loadSchemas = () => new Promise((r) => (resolve = r));
      labels = undefined;
      const { drilldown } = setup();
      await flushPromises();
      const opening = drilldown.open();
      await flushPromises();
      expect(drilldown.menu.value).toEqual({ kind: "loading" });

      labels = ["job"];
      resolve(true);
      await opening;
      expect(drilldown.menu.value.kind).toBe("pickService");
    });

    it("shows an error with Retry when the schema cannot be loaded, and recovers on Retry", async () => {
      labels = undefined;
      let attempts = 0;
      loadSchemas = async () => {
        attempts += 1;
        if (attempts === 1) return false;
        labels = ["job"];
        return true;
      };
      const { drilldown } = setup();
      await flushPromises();
      await drilldown.open();
      expect(drilldown.menu.value).toEqual({ kind: "error", message: null });

      await drilldown.retry();
      expect(attempts).toBe(2);
      expect(drilldown.menu.value.kind).toBe("pickService");
    });

    it("says there is no service label when the metric's stream has no labels", async () => {
      labels = undefined;
      const { drilldown } = setup();
      await flushPromises();
      await drilldown.open();
      expect(drilldown.menu.value).toEqual({ kind: "notice", notice: "noServiceLabel" });
    });
  });

  describe("a service is required", () => {
    it("offers the service label's values for this metric and range, then correlates on the pick", async () => {
      const { drilldown } = setup({ filters: [{ label: "pod", value: "web-1" }] });
      await flushPromises();
      await drilldown.open();

      expect(api.labelValues).toHaveBeenCalledWith(
        expect.objectContaining({
          org_identifier: "acme",
          label: "job",
          match: "http_requests_total",
          ...WINDOW,
        }),
      );
      expect(drilldown.menu.value).toEqual({
        kind: "pickService",
        label: "job",
        values: ["checkout", "payments"],
      });
      expect(api.correlate).not.toHaveBeenCalled();

      await drilldown.pickService("checkout");
      expect(api.correlate).toHaveBeenCalledWith("acme", {
        source_stream: "http_requests_total",
        source_type: "metrics",
        available_dimensions: { service: "checkout" },
      });
      expect(drilldown.menu.value.kind).toBe("streams");
    });

    it("sends only the available dimensions, without resolving from the source", async () => {
      const { drilldown } = setup({
        filters: [
          { label: "service_name", value: "checkout" },
          { label: "k8s_namespace_name", value: "shop" },
        ],
      });
      await flushPromises();
      await drilldown.open();
      expect(api.correlate).toHaveBeenCalledWith("acme", {
        source_stream: "http_requests_total",
        source_type: "metrics",
        available_dimensions: { service: "checkout", "k8s-namespace": "shop" },
      });
    });

    it("forgets the pick on the next opening", async () => {
      const { drilldown } = setup();
      await flushPromises();
      await drilldown.open();
      await drilldown.pickService("checkout");
      await drilldown.open();
      expect(drilldown.menu.value.kind).toBe("pickService");
    });

    it("caps the offered values at 20", async () => {
      api.labelValues.mockResolvedValueOnce({
        data: { data: Array.from({ length: 30 }, (_, i) => `svc-${String(i).padStart(2, "0")}`) },
      });
      const { drilldown } = setup();
      await flushPromises();
      await drilldown.open();
      expect((drilldown.menu.value as any).values).toHaveLength(20);
    });

    it("says so when the metric has no service label", async () => {
      labels = ["instance"];
      const { drilldown } = setup();
      await flushPromises();
      await drilldown.open();
      expect(drilldown.menu.value).toEqual({ kind: "notice", notice: "noServiceLabel" });
      expect(api.correlate).not.toHaveBeenCalled();
    });
  });

  describe("service is optional", () => {
    beforeEach(() => {
      api.getIdentityConfig.mockResolvedValue({ data: { ...IDENTITY, service_optional: true } });
    });

    it("asks for an identity filter, and sends nothing, when there is none", async () => {
      const { drilldown } = setup({ filters: [{ label: "service_name", value: "checkout" }] });
      await flushPromises();
      await drilldown.open();
      expect(drilldown.menu.value).toEqual({ kind: "notice", notice: "needIdentity" });
      expect(api.correlate).not.toHaveBeenCalled();
      expect(api.labelValues).not.toHaveBeenCalled();
    });

    it("correlates on an identity filter, even for a metric with no service label", async () => {
      labels = ["instance"];
      const { drilldown } = setup({ filters: [{ label: "k8s_namespace_name", value: "shop" }] });
      await flushPromises();
      await drilldown.open();
      expect(api.correlate.mock.calls[0][1].available_dimensions).toEqual({
        "k8s-namespace": "shop",
      });
    });

    it("sends the service filter as a source dimension, so the answer is that service", async () => {
      const { drilldown } = setup({
        filters: [
          { label: "service_name", value: "recommendation" },
          { label: "k8s_namespace_name", value: "default" },
        ],
      });
      await flushPromises();
      await drilldown.open();
      expect(api.correlate).toHaveBeenCalledWith("acme", {
        source_stream: "http_requests_total",
        source_type: "metrics",
        available_dimensions: { "k8s-namespace": "default" },
        source_dimensions: { service: "recommendation", "k8s-namespace": "default" },
        resolve_from_source: true,
        ...WINDOW,
      });
    });
  });

  describe("the correlation", () => {
    const opened = async (response: any) => {
      if (response instanceof Error) api.correlate.mockRejectedValueOnce(response);
      else api.correlate.mockResolvedValueOnce(response);
      const ctx = setup({ filters: [{ label: "service_name", value: "checkout" }] });
      await flushPromises();
      await ctx.drilldown.open();
      return ctx;
    };

    it("lists each signal's streams; one without usable filters cannot be opened", async () => {
      const { drilldown } = await opened(
        correlated(
          [
            stream("checkout_logs", { service_name: "checkout" }),
            stream("all_logs"),
            stream("blank_logs", { service_name: "" }),
          ],
          [stream("default", { service_name: "checkout" })],
        ),
      );
      expect(drilldown.menu.value).toEqual({
        kind: "streams",
        service: "checkout",
        places: [],
        logs: [
          expect.objectContaining({ name: "checkout_logs", openable: true }),
          expect.objectContaining({ name: "all_logs", openable: false }),
          expect.objectContaining({ name: "blank_logs", openable: false }),
        ],
        traces: [expect.objectContaining({ name: "default", openable: true })],
      });
    });

    it("keeps the service key and carries the display fields of the answer", async () => {
      const row = labelRows.qualified;
      const answer = correlated([], []);
      Object.assign(answer.data, row);
      const { drilldown } = await opened(answer);
      expect(drilldown.menu.value).toMatchObject({
        kind: "streams",
        service: row.service_name,
        display_name: row.display_name,
        display_source: row.display_source,
        display_qualifier: row.display_qualifier,
      });
    });

    it("carries the places of an answer that fits the service in several, for the note", async () => {
      const places = [{ "k8s-cluster": "c1" }, { "k8s-cluster": "c2" }];
      const answer = correlated([], []);
      Object.assign(answer.data, { ambiguous_locations: places });
      const { drilldown } = await opened(answer);
      expect(drilldown.menu.value).toMatchObject({ kind: "streams", places });
    });

    it("leaves a signal with no streams empty, for its disabled line", async () => {
      const { drilldown } = await opened(
        correlated([stream("checkout_logs", { service_name: "checkout" })], []),
      );
      expect((drilldown.menu.value as any).traces).toEqual([]);
    });

    it("says no service matched on a null answer", async () => {
      const { drilldown, router } = await opened({ data: null });
      expect(drilldown.menu.value).toEqual({ kind: "notice", notice: "noService" });
      expect(router.push).not.toHaveBeenCalled();
    });

    it("says the user may not view services on a 403", async () => {
      const { drilldown, router } = await opened(httpError(403));
      expect(drilldown.menu.value).toEqual({ kind: "notice", notice: "noPermission" });
      expect(router.push).not.toHaveBeenCalled();
    });

    it("shows a network error with Retry", async () => {
      const { drilldown, router } = await opened(new Error("Network Error"));
      expect(drilldown.menu.value).toEqual({ kind: "error", message: "Network Error" });
      expect(router.push).not.toHaveBeenCalled();
      await drilldown.retry();
      expect(drilldown.menu.value.kind).toBe("streams");
    });
  });

  describe("opening a stream", () => {
    it("opens logs with the stream's identity filters, and names dropped dimensions by the user's labels", async () => {
      api.correlate.mockResolvedValueOnce(
        correlated([stream("checkout_logs", { service_name: "checkout" }, ["k8s-namespace"])], []),
      );
      const { drilldown, router, store, onDropped } = setup({
        filters: [
          { label: "service_name", value: "checkout" },
          { label: "namespace", value: "shop" },
        ],
      });
      await flushPromises();
      await drilldown.open();
      drilldown.openStream("logs", (drilldown.menu.value as any).logs[0]);

      expect(store.dispatch).toHaveBeenCalledWith("logs/setIsInitialized", false);
      const route = router.push.mock.calls[0][0];
      expect(route.path).toBe("/logs");
      expect(route.query).toMatchObject({
        stream: "checkout_logs",
        from: "1000000",
        to: "2000000",
      });
      expect(b64DecodeUnicode(route.query.query)).toBe(`"service_name" = 'checkout'`);
      expect(onDropped).toHaveBeenCalledWith(["namespace"]);
    });

    it("opens traces on the stream's own field names and their aliases, without a toast", async () => {
      api.correlate.mockResolvedValueOnce(
        correlated(
          [],
          [
            {
              ...stream("default", { service_k8s_namespace_name: "shop" }),
              filter_aliases: { service_k8s_namespace_name: ["k8s_namespace_name"] },
            },
          ],
        ),
      );
      const { drilldown, router, onDropped } = setup({
        filters: [{ label: "service_name", value: "checkout" }],
      });
      await flushPromises();
      await drilldown.open();
      drilldown.openStream("traces", (drilldown.menu.value as any).traces[0]);

      const route = router.push.mock.calls[0][0];
      expect(route.name).toBe("traces");
      expect(b64DecodeUnicode(route.query.query)).toBe(
        `("service_k8s_namespace_name" = 'shop' OR "k8s_namespace_name" = 'shop')`,
      );
      expect(onDropped).not.toHaveBeenCalled();
    });
  });
});
