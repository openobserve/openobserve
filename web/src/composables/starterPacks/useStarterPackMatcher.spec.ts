import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent } from "vue";

import { EVENTS_STREAM } from "@/views/Infrastructure/kubernetes2/kubernetesQueries";

import type { StarterPack } from "./types";
import { packById } from "./usePackCatalog";
import { loadCatalogFixture } from "@/test/unit/helpers/starterPacksCatalog";
import { fitStreams, useStarterPackMatcher } from "./useStarterPackMatcher";

const POLL_MS = 5_000;
const PARTIAL_AFTER_MS = 3 * 60_000;

loadCatalogFixture();

const fake = vi.hoisted(() => ({
  metrics: [] as string[],
  logs: [] as string[],
  traces: [] as string[],
  columns: {} as Record<string, string[]>,
  fail: false,
  failStatus: 0,
  clusters: ["staging-eu-1"],
  sql: [] as string[],
  forced: [] as string[],
  cancel: vi.fn(),
}));

vi.mock("@/constants/starterPacks", () => ({ STARTER_PACKS_ENABLED: false }));
vi.mock("@/composables/query/readQuery", () => ({
  readQuery: async (options: { queryKey: unknown[] }, force?: boolean) => {
    if (fake.fail) {
      throw Object.assign(new Error("down"), { response: { status: fake.failStatus } });
    }
    if (force && options.queryKey.length === 3) fake.forced.push(String(options.queryKey[2]));
    const key = JSON.stringify(options.queryKey);
    if ((options.queryKey as string[]).length === 2 && key.includes("metrics")) {
      return fake.metrics.map((name) => ({ name }));
    }
    if ((options.queryKey as string[]).length === 2 && key.includes("traces")) {
      return fake.traces.map((name) => ({ name }));
    }
    if ((options.queryKey as string[]).length === 2) return fake.logs.map((name) => ({ name }));
    const stream = Object.keys(fake.columns).find((name) => key.includes(name));
    return { schema: (stream ? fake.columns[stream] : []).map((name) => ({ name })) };
  },
}));
vi.mock("@/composables/useStreamingSearch", () => ({
  default: () => ({
    fetchQueryDataWithHttpStream: async (request: any, handlers: any) => {
      fake.sql.push(request.queryReq.query.sql);
      handlers.data(request, {
        type: "search_response_hits",
        content: { results: { hits: fake.clusters.map((c) => ({ c })) } },
      });
      handlers.complete(request, {});
    },
    cancelStreamQueryBasedOnRequestId: fake.cancel,
  }),
}));
vi.mock("@/services/stream.queries", () => ({
  streamNameListQuery: (org: string, type: string) => ({ queryKey: [org, type] }),
  streamSchemaQuery: (org: string, name: string, type: string) => ({
    queryKey: [org, type, name],
  }),
}));

const setup = (poll = false, pack?: StarterPack) => {
  let api!: ReturnType<typeof useStarterPackMatcher>;
  const wrapper = mount(
    defineComponent({
      setup() {
        api = useStarterPackMatcher("org", { poll, pack });
        return () => null;
      },
    }),
  );
  return { api, wrapper };
};

describe("useStarterPackMatcher", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    Object.assign(fake, {
      metrics: [],
      logs: [],
      traces: [],
      columns: {},
      fail: false,
      failStatus: 0,
      sql: [],
      forced: [],
    });
  });
  afterEach(() => vi.useRealTimers());

  it("matches only when a detection stream has a schema, and reads its clusters by streaming", async () => {
    fake.metrics = ["kube_pod_status_phase"];
    fake.columns = { kube_pod_status_phase: ["k8s_cluster", "value"] };
    const { api } = setup();
    await api.check();
    expect(api.state.value).toBe("matched");
    expect(api.clusters.value).toEqual(["staging-eu-1"]);
    expect(fake.sql).toEqual(['SELECT DISTINCT k8s_cluster AS c FROM "kube_pod_status_phase"']);
  });

  it("joins a shared check already running instead of restarting it", async () => {
    fake.metrics = ["kube_pod_status_phase"];
    fake.columns = { kube_pod_status_phase: ["k8s_cluster", "value"] };
    const { api } = setup();
    const first = api.checkShared();
    const second = api.checkShared();
    expect(second).toBe(first);
    await first;
    expect(api.state.value).toBe("matched");
    expect(fake.sql).toHaveLength(1);
    await api.checkShared();
    expect(fake.sql).toHaveLength(1);
  });

  it("re-runs a shared check that settled before the data arrived", async () => {
    const { api } = setup();
    await api.checkShared();
    expect(api.state.value).toBe("none");
    fake.metrics = ["kube_pod_status_phase"];
    fake.columns = { kube_pod_status_phase: ["k8s_cluster", "value"] };
    await api.checkShared();
    expect(api.state.value).toBe("matched");
  });

  it("keeps a matched result and its clusters when a re-check fails", async () => {
    fake.metrics = ["kube_pod_status_phase"];
    fake.columns = { kube_pod_status_phase: ["k8s_cluster", "value"] };
    const { api } = setup();
    await api.check();
    const clusters = api.clusters.value;
    fake.fail = true;
    await api.check();
    expect([api.state.value, api.clusters.value]).toEqual(["matched", clusters]);
  });

  it("waits while a detection stream exists without a schema", async () => {
    fake.metrics = ["kube_pod_status_phase"];
    const { api } = setup();
    await api.check();
    expect(api.state.value).toBe("waiting");
  });

  it("waits on logs alone and reports none without any Kubernetes stream", async () => {
    fake.logs = ["k8s_events"];
    const first = setup();
    await first.api.check();
    expect(first.api.state.value).toBe("waiting");
    fake.logs = ["web"];
    const second = setup();
    await second.api.check();
    expect(second.api.state.value).toBe("none");
  });

  it("reports an error and recovers on retry", async () => {
    fake.fail = true;
    const { api } = setup();
    await api.check();
    expect(api.state.value).toBe("error");
    fake.fail = false;
    await api.retry();
    expect(api.state.value).toBe("none");
  });

  it("says the reads were refused when the match fails with a 403, until a check succeeds", async () => {
    fake.fail = true;
    fake.failStatus = 403;
    const { api } = setup();
    await api.check();
    expect(api.state.value).toBe("error");
    expect(api.forbidden.value).toBe(true);
    fake.fail = false;
    await api.retry();
    expect(api.forbidden.value).toBe(false);
  });

  it("does not call a failure for another reason refused", async () => {
    fake.fail = true;
    fake.failStatus = 500;
    const { api } = setup();
    await api.check();
    expect(api.forbidden.value).toBe(false);
  });

  it("re-runs while polling, offers the partial setup after 3 minutes, and stops on a match", async () => {
    fake.logs = ["k8s_events"];
    const { api } = setup(true);
    await api.check();
    expect(api.waitedLong.value).toBe(false);
    await vi.advanceTimersByTimeAsync(PARTIAL_AFTER_MS + POLL_MS);
    expect(api.state.value).toBe("waiting");
    expect(api.waitedLong.value).toBe(true);

    fake.metrics = ["k8s_pod_cpu_usage"];
    fake.columns = { k8s_pod_cpu_usage: ["value"] };
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(api.state.value).toBe("matched");
    expect(api.waitedLong.value).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  describe("in a hidden tab", () => {
    let visibility: DocumentVisibilityState;
    const show = (next: DocumentVisibilityState) => {
      visibility = next;
      document.dispatchEvent(new Event("visibilitychange"));
      return vi.advanceTimersByTimeAsync(0);
    };
    beforeEach(() => {
      visibility = "visible";
      vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
    });
    afterEach(() => vi.restoreAllMocks());

    it("stops polling, then checks once and polls on when the tab is shown", async () => {
      fake.columns = { kube_pod_status_phase: ["value"] };
      const { api, wrapper } = setup(true);
      await api.check();
      await show("hidden");
      await vi.advanceTimersByTimeAsync(POLL_MS * 5);
      expect(vi.getTimerCount()).toBe(0);

      fake.metrics = ["kube_pod_status_phase"];
      expect(api.state.value).toBe("none");
      fake.forced = [];
      await show("visible");
      expect(api.state.value).toBe("matched");
      const reads = fake.forced.length;
      await show("visible");
      expect(fake.forced).toHaveLength(reads);
      wrapper.unmount();
    });

    it("keeps one poll timer after hiding and showing the tab repeatedly", async () => {
      const { api, wrapper } = setup(true);
      await api.check();
      for (let i = 0; i < 3; i++) {
        await show("hidden");
        await vi.advanceTimersByTimeAsync(POLL_MS);
        await show("visible");
        expect(vi.getTimerCount()).toBe(1);
      }
      wrapper.unmount();
    });

    it("listens only while a poll is paused, and not after unmount", async () => {
      const add = vi.spyOn(document, "addEventListener");
      const remove = vi.spyOn(document, "removeEventListener");
      const listeners = (spy: typeof add | typeof remove) =>
        spy.mock.calls.filter(([type]) => type === "visibilitychange").map((call) => call[1]);
      const { api, wrapper } = setup(true);
      await api.check();
      expect(listeners(add)).toEqual([]);
      await show("hidden");
      await vi.advanceTimersByTimeAsync(POLL_MS);
      expect(listeners(add)).toHaveLength(1);
      remove.mockClear();
      wrapper.unmount();
      expect(listeners(remove)).toEqual(listeners(add));
      await show("visible");
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  it("drops a late answer and stops polling once unmounted", async () => {
    fake.logs = ["web"];
    const { api, wrapper } = setup(true);
    const running = api.check();
    wrapper.unmount();
    await running;
    await flushPromises();
    expect(api.state.value).toBe("checking");
    expect(vi.getTimerCount()).toBe(0);
  });

  describe("hosts pack", () => {
    const HOSTS_PACK = packById("hosts")!;

    it.each([
      ["OpenTelemetry hostmetrics", "system_cpu_time"],
      ["node-exporter", "node_cpu_seconds_total"],
    ])("matches %s data without reading clusters", async (_shape, stream) => {
      fake.metrics = [stream];
      fake.columns = { [stream]: ["host_name", "value"] };
      const { api } = setup(false, HOSTS_PACK);
      await api.check();
      expect(api.state.value).toBe("matched");
      expect(api.clusters.value).toEqual([]);
      expect(fake.sql).toEqual([]);
    });

    it("waits on a host stream without a schema and ignores Kubernetes data", async () => {
      fake.metrics = ["system_memory_usage"];
      const first = setup(false, HOSTS_PACK);
      await first.api.check();
      expect(first.api.state.value).toBe("waiting");
      fake.metrics = ["kube_pod_status_phase"];
      fake.columns = { kube_pod_status_phase: ["k8s_cluster"] };
      const second = setup(false, HOSTS_PACK);
      await second.api.check();
      expect(second.api.state.value).toBe("none");
    });
  });

  describe("packs found by stream", () => {
    it("finds Traces in an org with only a traces stream", async () => {
      fake.traces = ["default"];
      fake.columns = { default: ["trace_id", "duration"] };
      const { api } = setup(false, packById("traces")!);
      await api.check();
      expect(api.state.value).toBe("matched");
      expect(api.streams.value).toEqual(["default"]);
      expect(fake.sql).toEqual([]);
    });

    it("ignores sample and internal traces streams", async () => {
      fake.traces = ["o2_demo_traces", "traces_service_graph_edges"];
      fake.columns = { o2_demo_traces: ["trace_id"], traces_service_graph_edges: ["trace_id"] };
      const { api } = setup(false, packById("traces")!);
      await api.check();
      expect(api.state.value).toBe("none");
    });

    it("finds AWS CloudWatch by its cloudwatch_metrics logs stream", async () => {
      fake.logs = ["cloudwatch_metrics"];
      fake.columns = { cloudwatch_metrics: ["metric_name", "value"] };
      const { api } = setup(false, packById("aws-cloudwatch")!);
      await api.check();
      expect(api.state.value).toBe("matched");
      expect(api.streams.value).toEqual(["cloudwatch_metrics"]);
    });

    it("guesses a renamed CloudWatch stream without forcing a schema read", async () => {
      const role = packById("aws-cloudwatch")!.roles![0];
      fake.logs = ["web", "empty_logs", "aws_metrics"];
      fake.columns = { aws_metrics: role.fields, web: ["message"] };
      const { api } = setup(false, packById("aws-cloudwatch")!);
      await api.check();
      expect(api.state.value).toBe("matched");
      expect(api.streams.value).toEqual(["aws_metrics"]);
      // Only the confirm read of the found stream is forced, never the guess's reads.
      expect(fake.forced).toEqual(["aws_metrics"]);
    });

    it("reports none for AWS CloudWatch without its logs stream", async () => {
      fake.logs = ["web"];
      fake.columns = { web: ["message"] };
      const { api } = setup(false, packById("aws-cloudwatch")!);
      await api.check();
      expect(api.state.value).toBe("none");
    });
  });

  describe("fitStreams", () => {
    const byType = (logs: string[], metrics: string[] = []) => ({
      logs: new Map(logs.map((name) => [name, 0])),
      metrics: new Map(metrics.map((name) => [name, 0])),
    });

    it("names the Kubernetes streams the matcher found, events included", async () => {
      fake.metrics = ["kube_pod_status_phase", "kube_pod_info"];
      fake.logs = [EVENTS_STREAM];
      fake.columns = { kube_pod_status_phase: ["k8s_cluster"] };
      const { api } = setup();
      await api.check();
      const kubernetes = packById("kubernetes")!;
      expect(await fitStreams("org", kubernetes, byType(fake.logs, fake.metrics))).toEqual(
        api.streams.value,
      );
      expect(api.streams.value).toEqual(["kube_pod_status_phase", EVENTS_STREAM]);
    });

    it("names a team-prefixed events stream and ignores lookalike names", async () => {
      fake.metrics = ["kube_pod_status_phase"];
      fake.logs = ["team_a_k8s_events", "k8s_events_archive", "web"];
      fake.columns = { kube_pod_status_phase: ["k8s_cluster"] };
      const { api } = setup();
      await api.check();
      expect(api.streams.value).toEqual(["kube_pod_status_phase", "team_a_k8s_events"]);
    });

    it("names the streams a signal pack's matcher found", async () => {
      const role = packById("aws-cloudwatch")!.roles![0];
      fake.logs = ["web", "aws_metrics"];
      fake.columns = { aws_metrics: role.fields, web: ["message"] };
      const { api } = setup(false, packById("aws-cloudwatch")!);
      await api.check();
      const pack = packById("aws-cloudwatch")!;
      expect(await fitStreams("org", pack, byType(fake.logs), true)).toEqual(api.streams.value);
    });
  });
});
