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

// The Hosts-list data plane (design 4.8/§6): instant queries + a streamed last-seen, grouped by machine.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { defineComponent, nextTick, watch } from "vue";
import { mount, flushPromises } from "@vue/test-utils";
import { createStore } from "vuex";
import { utilizationTint } from "./hostsFormat";
import { useHostsList } from "./useHostsList";
import searchService from "@/services/search";
import streamService from "@/services/stream";
import { b64DecodeUnicode } from "@/utils/formatters";

vi.mock("@/services/search", () => ({
  default: { metrics_query: vi.fn(), search: vi.fn() },
}));

const { fetchStreamMock, cancelStreamMock } = vi.hoisted(() => ({
  fetchStreamMock: vi.fn(),
  cancelStreamMock: vi.fn(),
}));

vi.mock("@/composables/useStreamingSearch", () => ({
  default: () => ({
    fetchQueryDataWithHttpStream: fetchStreamMock,
    cancelStreamQueryBasedOnRequestId: cancelStreamMock,
  }),
}));

// The load stream carries k8s_node_name unless a test says otherwise.
vi.mock("@/services/stream", () => ({
  default: {
    schema: vi.fn(() =>
      Promise.resolve({ data: { schema: [{ name: "host_name" }, { name: "k8s_node_name" }] } }),
    ),
  },
}));

const metricsQueryMock = vi.mocked(searchService.metrics_query);
const schemaMock = vi.mocked(streamService.schema);

const PICKER = { start: 1_700_000_000_000_000, end: 1_700_000_900_000_000 };

const vector = (rows: Array<{ metric: Record<string, string>; value: number }>) =>
  ({
    data: {
      status: "success",
      data: {
        resultType: "vector",
        result: rows.map((r) => ({ metric: r.metric, value: [1700000900, String(r.value)] })),
      },
    },
  }) as any;

interface LastSeenHit {
  host_name: string;
  last_seen: number;
  first_seen?: number;
  k8s_node_name?: string;
  k8s_node_uid?: string;
  k8s_cluster?: string;
  k8s_cluster_name?: string;
  os_type?: string;
  cloud_provider?: string;
  cloud_region?: string;
  host_type?: string;
  azure_vm_size?: string;
  host_id?: string;
}

const sqlHits = (rows: LastSeenHit[]): any => [rows];

const hitsFrame = (hits: unknown[], streaming_aggs = false) => ({
  type: "search_response_hits",
  content: { results: { hits }, streaming_aggs },
});

type TrendSeries = { metric: Record<string, string>; values: Array<[number, string]> };

const trendFrame = (result: TrendSeries[]) => ({
  type: "promql_response",
  content: { results: { result_type: "matrix", result } },
});

const callsOf = (type: string) =>
  fetchStreamMock.mock.calls.map((c) => c[0]).filter((payload: any) => payload.type === type);

const sqlOf = (payload: any) => b64DecodeUnicode(payload.queryReq.query.sql) as string;

/** The SQL requests over one stream, decoded. */
const sqlCalls = (streamName = "system_cpu_load_average_15m") =>
  callsOf("search")
    .map((payload: any) => ({ ...payload.queryReq.query, sql: sqlOf(payload) }))
    .filter(({ sql }) => sql.includes(`FROM "${streamName}"`));

type FleetResponses = Partial<{
  liveness: any;
  cpu: any;
  memUtilization: any;
  memUsage: any;
  diskUsed: any;
  diskTotal: any;
  load: any;
  cores: any;
  /** One array of hits per streamed chunk, or an Error. */
  lastSeen: any;
  /** The kube_node_info and k8s_node_cpu_usage answers, shaped like lastSeen. */
  nodeInfo: any;
  podNodes: any;
  /** One array of series per streamed chunk, or an Error. */
  trend: any;
}>;

const diskSeries = (
  rows: Array<{ host_name: string; value: number; mountpoint?: string; device?: string }>,
) =>
  vector(
    rows.map(({ host_name, value, mountpoint = "/", device = "/dev/sda1" }) => ({
      metric: { host_name, mountpoint, device },
      value,
    })),
  );

const MEMORY_STATES = [
  "used",
  "free",
  "cached",
  "buffered",
  "slab_reclaimable",
  "slab_unreclaimable",
] as const;

// Shape of a real host (live fleet): `used` overlaps slab and cache, so the six
// ratios sum ABOVE 1.0 and a sum-of-states denominator over-counts. A fixture whose
// states summed to exactly 1.0 cannot tell the two formulas apart.
const NON_USED_RATIOS: Record<string, number> = {
  free: 0.174356,
  cached: 0.26811,
  buffered: 0.031671,
  slab_reclaimable: 0.020617,
  slab_unreclaimable: 0.008239,
};

/** The per-state vectors the collector really emits: one MemTotal, ratio(state, MemTotal). */
const memoryFixture = (
  hosts: Array<{ host_name: string; total: number; usedFraction: number }>,
) => {
  const utilization: Array<{ metric: Record<string, string>; value: number }> = [];
  const usage: typeof utilization = [];
  for (const { host_name, total, usedFraction } of hosts) {
    for (const state of MEMORY_STATES) {
      const ratio = state === "used" ? usedFraction : NON_USED_RATIOS[state];
      utilization.push({ metric: { host_name, state }, value: ratio });
      // Every state's bytes come from the SAME MemTotal, exactly as the collector computes them.
      usage.push({ metric: { host_name, state }, value: ratio * total });
    }
  }
  return { utilization: vector(utilization), usage: vector(usage) };
};

/** What a sum-of-states denominator would report — the degraded fallback figure. */
const fallbackPct = (usedFraction: number) => {
  const sum = usedFraction + Object.values(NON_USED_RATIOS).reduce((a, b) => a + b, 0);
  return (usedFraction / sum) * 100;
};

const DEFAULT_MEMORY = memoryFixture([
  { host_name: "web-01", total: 16_000_000_000, usedFraction: 0.5 },
  { host_name: "web-02", total: 16_000_000_000, usedFraction: 0.25 },
]);

/** Uniform memory for a bulk host list, keyed to primeFleet's field names. */
const memoryFixtureFor = (rows: Array<{ metric: Record<string, string> }>) => {
  const fixture = memoryFixture(
    rows.map((r) => ({ host_name: r.metric.host_name, total: 100, usedFraction: 0.1 })),
  );
  return { memUtilization: fixture.utilization, memUsage: fixture.usage };
};

// Routes each fan-out call by its DECODED query, so response wiring is order-independent.
function primeFleet(overrides: FleetResponses = {}) {
  const r: Required<FleetResponses> = {
    liveness: vector([
      { metric: { host_name: "web-01", os_type: "linux" }, value: 1 },
      { metric: { host_name: "web-02" }, value: 1 },
    ]),
    cpu: vector([
      { metric: { host_name: "web-01" }, value: 95 },
      { metric: { host_name: "web-02" }, value: 42 },
    ]),
    memUtilization: DEFAULT_MEMORY.utilization,
    memUsage: DEFAULT_MEMORY.usage,
    diskUsed: diskSeries([
      { host_name: "web-01", value: 91 },
      { host_name: "web-02", value: 30 },
    ]),
    diskTotal: diskSeries([
      { host_name: "web-01", value: 100 },
      { host_name: "web-02", value: 100 },
    ]),
    load: vector([
      { metric: { host_name: "web-01" }, value: 1.5 },
      { metric: { host_name: "web-02" }, value: 0.4 },
    ]),
    cores: vector([
      { metric: { host_name: "web-01" }, value: 4 },
      { metric: { host_name: "web-02" }, value: 2 },
    ]),
    lastSeen: sqlHits([
      { host_name: "web-01", last_seen: 1_700_000_890_000_000 },
      { host_name: "web-02", last_seen: 1_700_000_880_000_000 },
      { host_name: "db-01", last_seen: 1_700_000_100_000_000 },
    ]),
    nodeInfo: [[]],
    podNodes: [[]],
    trend: [[]],
    ...overrides,
  };

  metricsQueryMock.mockImplementation((args: any) => {
    const q = decodeURIComponent(args.query);
    const pick = () => {
      if (q.includes("last_over_time")) return r.liveness;
      // Cores also reads system_cpu_time, so it must be matched before the CPU % shape.
      if (q.includes("count by (host_name, cpu)")) return r.cores;
      if (q.includes("system_cpu_time")) return r.cpu;
      if (q.startsWith("sum by") && q.includes("system_filesystem_usage")) {
        return q.includes('state="used"') ? r.diskUsed : r.diskTotal;
      }
      if (q.includes("system_memory_utilization")) return r.memUtilization;
      if (q.includes("system_memory_usage")) return r.memUsage;
      if (q.includes("system_cpu_load_average_15m")) return r.load;
      return vector([]);
    };
    const res = pick();
    return res instanceof Error ? Promise.reject(res) : Promise.resolve(res);
  });
  fetchStreamMock.mockImplementation((payload: any, handlers: any) => {
    const isTrend = payload.type === "promql";
    const chunks = isTrend
      ? r.trend
      : sqlOf(payload).includes("kube_node_info")
        ? r.nodeInfo
        : sqlOf(payload).includes("k8s_node_cpu_usage")
          ? r.podNodes
          : r.lastSeen;
    queueMicrotask(() => {
      if (chunks instanceof Error) {
        handlers.error(payload, { content: { message: chunks.message } });
        return;
      }
      for (const chunk of chunks) {
        handlers.data(payload, isTrend ? trendFrame(chunk) : hitsFrame(chunk));
      }
      handlers.complete(payload, { type: "end", traceId: payload.traceId, partial: false });
    });
  });
}

function withHostsList() {
  const store = createStore({
    state: {
      timezone: "America/Los_Angeles",
      selectedOrganization: { identifier: "test-org" },
    },
  });
  let list!: ReturnType<typeof useHostsList>;
  const wrapper = mount(
    defineComponent({
      setup() {
        list = useHostsList();
        return () => null;
      },
    }),
    { global: { plugins: [store] } },
  );
  return { list, wrapper };
}

const refreshArgs = { orgId: "test-org", start: PICKER.start, end: PICKER.end };
const rowByName = (list: any, name: string) =>
  list.rows.value.find((row: any) => row.host_name === name);

describe("useHostsList — join & window anchoring", () => {
  let wrapper: any;

  beforeEach(() => {
    vi.clearAllMocks();
    primeFleet();
  });

  afterEach(() => {
    wrapper?.unmount();
    vi.useRealTimers();
  });

  it("joins the instant vectors and the SQL last-seen on host_name", async () => {
    const h = withHostsList();
    wrapper = h.wrapper;
    await h.list.refresh(refreshArgs);
    await flushPromises();
    expect(h.list.rows.value).toHaveLength(3);
    const web01 = rowByName(h.list, "web-01");
    expect(web01.status).toBe("ACTIVE");
    expect(web01.cpu).toBe(95);
    expect(web01.disk).toBe(91);
    expect(web01.load).toBe(1.5);
  });

  it("blanks a cell whose sample is Prometheus 'NaN' (0/0) instead of rendering NaN", async () => {
    primeFleet({
      cpu: vector([
        { metric: { host_name: "web-01" }, value: NaN },
        { metric: { host_name: "web-02" }, value: 42 },
      ]),
    });
    const h = withHostsList();
    wrapper = h.wrapper;
    await h.list.refresh(refreshArgs);
    await flushPromises();
    expect(rowByName(h.list, "web-01").cpu).toBeNull();
    expect(rowByName(h.list, "web-02").cpu).toBe(42);
  });

  it("derives the fleet size from the joined rows", async () => {
    const h = withHostsList();
    wrapper = h.wrapper;
    await h.list.refresh(refreshArgs);
    await flushPromises();
    expect(h.list.fleetSize.value).toEqual(3);
  });

  it("anchors the SQL window to the picker [start, end] and liveness to the picker end", async () => {
    const h = withHostsList();
    wrapper = h.wrapper;
    await h.list.refresh(refreshArgs);
    await flushPromises();
    const sqlArgs = sqlCalls()[0];
    // No fixed 24h anywhere: widening the picker must reach older hosts.
    expect(sqlArgs.start_time).toBe(PICKER.start);
    expect(sqlArgs.end_time).toBe(PICKER.end);
    for (const call of metricsQueryMock.mock.calls) {
      expect((call[0] as any).end_time).toBe(PICKER.end);
    }
  });

  it("renders a host present in SQL but absent from liveness as INACTIVE", async () => {
    const h = withHostsList();
    wrapper = h.wrapper;
    await h.list.refresh(refreshArgs);
    await flushPromises();
    expect(rowByName(h.list, "db-01").status).toBe("INACTIVE");
  });

  // The curated drawer badges off the row's OWN last-seen, not the fleet-wide
  // stream doc_time_max — a dead host behind a live fleet must still badge
  // (curated-pages design §5.3/§7.3). The raw µs was fetched and then discarded.
  it("carries the raw µs last-seen in lastSeenUs", async () => {
    const h = withHostsList();
    wrapper = h.wrapper;
    await h.list.refresh(refreshArgs);
    await flushPromises();
    const db01 = rowByName(h.list, "db-01");
    expect(db01.lastSeenUs).toBe(1_700_000_100_000_000);
    expect(rowByName(h.list, "web-01").lastSeenUs).toBe(1_700_000_890_000_000);
  });

  it("a host with no last-seen hit blanks lastSeenUs", async () => {
    primeFleet({ lastSeen: sqlHits([{ host_name: "web-01", last_seen: 1_700_000_890_000_000 }]) });
    const h = withHostsList();
    wrapper = h.wrapper;
    await h.list.refresh(refreshArgs);
    await flushPromises();
    const web02 = rowByName(h.list, "web-02");
    expect(web02.lastSeenUs).toBeNull();
  });

  it("encodes every PromQL string passed to metrics_query", async () => {
    // metrics_query interpolates query=${query} RAW into the URL (search.ts).
    const h = withHostsList();
    wrapper = h.wrapper;
    await h.list.refresh(refreshArgs);
    await flushPromises();
    expect(metricsQueryMock).toHaveBeenCalledTimes(8);
    for (const call of metricsQueryMock.mock.calls) {
      const raw = (call[0] as any).query as string;
      const decoded = decodeURIComponent(raw);
      // Canonical round-trip: partial encoders (spaces-only, brace-only) fail this.
      expect(raw).toBe(encodeURIComponent(decoded));
      expect(raw).not.toContain("{");
      if (decoded.includes("[")) expect(raw).not.toContain("[");
    }
  });

  it("displays the node name, falling back to the series key off-cluster", async () => {
    primeFleet({
      liveness: vector([
        {
          metric: { host_name: "web-01", os_type: "linux", k8s_node_name: "ip-10-1-4-86" },
          value: 1,
        },
        { metric: { host_name: "web-02", os_type: "linux" }, value: 1 },
      ]),
    });
    const h = withHostsList();
    wrapper = h.wrapper;
    await h.list.refresh(refreshArgs);
    await flushPromises();
    const onCluster = rowByName(h.list, "web-01");
    expect(onCluster.k8s_node_name).toBe("ip-10-1-4-86");
    expect(onCluster.display_name).toBe("ip-10-1-4-86");
    // host_name stays the series key: every panel query still filters on it.
    expect(onCluster.host_name).toBe("web-01");
    const offCluster = rowByName(h.list, "web-02");
    expect(offCluster.k8s_node_name).toBeNull();
    expect(offCluster.display_name).toBe("web-02");
  });

  it("adding k8s_node_name to the liveness grouping must not split one host into two rows", async () => {
    primeFleet({
      liveness: vector([
        { metric: { host_name: "web-01", k8s_node_name: "node-a" }, value: 1 },
        { metric: { host_name: "web-01", os_type: "linux", k8s_node_name: "node-a" }, value: 1 },
      ]),
    });
    const h = withHostsList();
    wrapper = h.wrapper;
    await h.list.refresh(refreshArgs);
    await flushPromises();
    expect(h.list.rows.value.filter((r: any) => r.host_name === "web-01")).toHaveLength(1);
    expect(rowByName(h.list, "web-01").k8s_node_name).toBe("node-a");
  });

  it("names INACTIVE hosts by their node, which liveness never covers", async () => {
    // k8s_node_name rode liveness alone, so every dead host — the ones an operator
    // is actually hunting — displayed the collector's pod name instead.
    primeFleet({
      liveness: vector([{ metric: { host_name: "web-01", os_type: "linux" }, value: 1 }]),
      lastSeen: sqlHits([
        { host_name: "web-01", last_seen: 1_700_000_890_000_000, k8s_node_name: "node-live" },
        { host_name: "dead-01", last_seen: 1_700_000_100_000_000, k8s_node_name: "node-dead" },
      ]),
    });
    const h = withHostsList();
    wrapper = h.wrapper;
    await h.list.refresh(refreshArgs);
    await flushPromises();
    const dead = rowByName(h.list, "dead-01");
    expect(dead.status).toBe("INACTIVE");
    expect(dead.display_name).toBe("node-dead");
    // The series key is untouched: the drawer and every panel still query by it.
    expect(dead.host_name).toBe("dead-01");
  });

  it("prefers the liveness node when both sources carry one", async () => {
    primeFleet({
      liveness: vector([
        { metric: { host_name: "web-01", os_type: "linux", k8s_node_name: "node-live" }, value: 1 },
      ]),
      lastSeen: sqlHits([
        { host_name: "web-01", last_seen: 1_700_000_890_000_000, k8s_node_name: "node-stale" },
      ]),
    });
    const h = withHostsList();
    wrapper = h.wrapper;
    await h.list.refresh(refreshArgs);
    await flushPromises();
    expect(rowByName(h.list, "web-01").display_name).toBe("node-live");
  });

  it("collapses a host that mapped to two nodes, keeping the most recent one", async () => {
    // GROUP BY host_name, k8s_node_name can emit a row per node; the row count must
    // not grow, and the node shown must be the one from the latest sample.
    primeFleet({
      liveness: vector([]),
      lastSeen: sqlHits([
        { host_name: "roamer", last_seen: 1_700_000_100_000_000, k8s_node_name: "node-old" },
        { host_name: "roamer", last_seen: 1_700_000_890_000_000, k8s_node_name: "node-new" },
      ]),
    });
    const h = withHostsList();
    wrapper = h.wrapper;
    await h.list.refresh(refreshArgs);
    await flushPromises();
    expect(h.list.rows.value.filter((r: any) => r.host_name === "roamer")).toHaveLength(1);
    const row = rowByName(h.list, "roamer");
    expect(row.display_name).toBe("node-new");
    expect(row.lastSeenUs).toBe(1_700_000_890_000_000);
  });

  it("keeps the most recent last_seen regardless of the order rows arrive in", async () => {
    primeFleet({
      liveness: vector([]),
      lastSeen: sqlHits([
        { host_name: "roamer", last_seen: 1_700_000_890_000_000, k8s_node_name: "node-new" },
        { host_name: "roamer", last_seen: 1_700_000_100_000_000, k8s_node_name: "node-old" },
      ]),
    });
    const h = withHostsList();
    wrapper = h.wrapper;
    await h.list.refresh(refreshArgs);
    await flushPromises();
    const row = rowByName(h.list, "roamer");
    expect(row.display_name).toBe("node-new");
    expect(row.lastSeenUs).toBe(1_700_000_890_000_000);
  });

  it("guards the ROW SOURCES too, so the row set and the value columns agree", async () => {
    // Row membership is liveness union last-seen. An unguarded row source lets a
    // non-hostmetrics producer conjure a row whose every value column is blank.
    const GUARD = 'instrumentation_library_name!~".*instrumentation.system_metrics.*"';
    schemaMock.mockResolvedValueOnce({
      data: { schema: [{ name: "host_name" }, { name: "instrumentation_library_name" }] },
    } as any);
    const h = withHostsList();
    wrapper = h.wrapper;
    await h.list.refresh({ ...refreshArgs, orgId: "labelled" });
    await flushPromises();
    const promql = metricsQueryMock.mock.calls.map((c: any) => decodeURIComponent(c[0].query));
    expect(promql.length).toBeGreaterThan(0);
    for (const q of promql) expect(q, q).toContain(GUARD);
    const { sql } = sqlCalls()[0];
    expect(sql).toContain("instrumentation_library_name IS NULL");
    expect(sql).toContain("NOT LIKE '%instrumentation.system_metrics%'");
  });

  it("reads last-seen from a stream that never had the library label", async () => {
    schemaMock.mockResolvedValueOnce({
      data: { schema: ["host_name", "value", "_timestamp"].map((name) => ({ name })) },
    } as any);
    const h = withHostsList();
    wrapper = h.wrapper;
    await h.list.refresh({ ...refreshArgs, orgId: "unlabelled" });
    await flushPromises();
    expect(sqlCalls()[0].sql).not.toContain("instrumentation_library_name");
    expect(rowByName(h.list, "db-01").status).toBe("INACTIVE");
    expect(h.list.banners.value.lastSeen).toBe(false);
  });

  it("leaves k8s_node_name out of last-seen where the load stream has no such column", async () => {
    schemaMock.mockResolvedValueOnce({ data: { schema: [{ name: "host_name" }] } } as any);
    const h = withHostsList();
    wrapper = h.wrapper;
    const args = { ...refreshArgs, orgId: "linux-only" };
    await h.list.refresh(args);
    await flushPromises();
    expect(schemaMock).toHaveBeenCalledWith("linux-only", "system_cpu_load_average_15m", "metrics");
    const { sql } = sqlCalls()[0];
    expect(sql).not.toContain("k8s_node_name");
    expect(rowByName(h.list, "web-01")).toBeTruthy();
    // The answer is kept for the org, so the next refresh asks only the queries.
    await h.list.refresh(args);
    await flushPromises();
    expect(schemaMock).toHaveBeenCalledTimes(1);
  });

  it("never splits a restarted machine when the schema cannot be read, and says so", async () => {
    schemaMock.mockRejectedValueOnce(new Error("schema down"));
    primeFleet({
      liveness: vector([{ metric: { host_name: "pod-new", k8s_node_uid: "uid-1" }, value: 1 }]),
      lastSeen: sqlHits([
        { host_name: "pod-new", last_seen: PICKER.end },
        { host_name: "pod-old", last_seen: PICKER.start },
      ]),
    });
    const h = withHostsList();
    wrapper = h.wrapper;
    const args = { ...refreshArgs, orgId: "schema-down" };
    await h.list.refresh(args);
    await flushPromises();
    expect(h.list.rows.value.map((row: any) => row.rowKey)).toEqual(["uid-1"]);
    expect(h.list.banners.value.lastSeen).toBe(true);
    // A failed check is not kept: the next refresh asks again, and groups by node once it can.
    await h.list.refresh(args);
    await flushPromises();
    const asked = schemaMock.mock.calls.filter(
      ([, name]) => name === "system_cpu_load_average_15m",
    );
    expect(asked).toHaveLength(2);
    expect(sqlCalls()[0].sql).toContain("k8s_node_name");
    expect(h.list.banners.value.lastSeen).toBe(false);
  });

  it("reduces duplicate liveness entries to one row per host with the first non-empty os_type", async () => {
    primeFleet({
      liveness: vector([
        { metric: { host_name: "web-01" }, value: 1 },
        { metric: { host_name: "web-01", os_type: "linux" }, value: 1 },
        { metric: { host_name: "web-02" }, value: 1 },
      ]),
    });
    const h = withHostsList();
    wrapper = h.wrapper;
    await h.list.refresh(refreshArgs);
    await flushPromises();
    expect(h.list.rows.value.filter((r: any) => r.host_name === "web-01")).toHaveLength(1);
    expect(rowByName(h.list, "web-01").os_type).toBe("linux");
    expect(rowByName(h.list, "web-02").os_type).toBeNull();
  });
});

describe("useHostsList — memory reads OTel's own utilization gauge", () => {
  let wrapper: any;

  beforeEach(() => {
    vi.clearAllMocks();
    primeFleet();
  });

  afterEach(() => {
    wrapper?.unmount();
  });

  const loadRows = async () => {
    const h = withHostsList();
    wrapper = h.wrapper;
    await h.list.refresh(refreshArgs);
    await flushPromises();
    return h.list;
  };

  it("takes the % straight from utilization{used}, never from a sum of states", async () => {
    // The collector ratios every state against ONE MemTotal; `used` already absorbs
    // reclaimable cache, so a sum-of-states denominator double-counts it.
    const fixture = memoryFixture([
      { host_name: "web-01", total: 16_000_000_000, usedFraction: 0.37 },
    ]);
    primeFleet({ memUtilization: fixture.utilization, memUsage: fixture.usage });
    const h = await loadRows();
    expect(rowByName(h, "web-01").memoryPct).toBeCloseTo(37, 6);
    // The two formulas must genuinely disagree here, or this proves nothing.
    expect(fallbackPct(0.37)).not.toBeCloseTo(37, 1);
    expect(rowByName(h, "web-01").memoryPct).not.toBeCloseTo(fallbackPct(0.37), 1);
  });

  it("reports the real byte pair from usage and the utilization-derived MemTotal", async () => {
    const h = await loadRows();
    const web01 = rowByName(h, "web-01");
    expect(web01.memoryUsedBytes).toBe(8_000_000_000);
    expect(web01.memoryTotalBytes).toBeCloseTo(16_000_000_000, 0);
  });

  // usage{s}/utilization{s} is a MemTotal estimate per state; states are scraped
  // separately, so one skewed state must not move the reported total.
  it("takes the MEDIAN MemTotal across states, rejecting a single skewed scrape", async () => {
    const fixture = memoryFixture([
      { host_name: "web-01", total: 16_000_000_000, usedFraction: 0.5 },
    ]);
    // Halve only `used`'s bytes: its own estimate drops to 8e9, the other five hold 16e9.
    const usage = fixture.usage.data.data.result;
    const used = usage.find((r: any) => r.metric.state === "used");
    used.value = [used.value[0], String(Number(used.value[1]) / 2)];
    primeFleet({ memUtilization: fixture.utilization, memUsage: fixture.usage });
    const h = await loadRows();
    const web01 = rowByName(h, "web-01");
    expect(web01.memoryTotalBytes).toBeCloseTo(16_000_000_000, 0);
    // A mean, or a single-`used` divide, would have landed near 8e9 here.
    expect(web01.memoryTotalBytes).toBeGreaterThan(12_000_000_000);
  });

  // A zeroed state divides to Infinity. With enough of them the median lands ON an
  // Infinity, so the guard must DROP those estimates rather than rank them.
  it("skips every state whose utilization is zero rather than dividing by it", async () => {
    const fixture = memoryFixture([
      { host_name: "web-01", total: 16_000_000_000, usedFraction: 0.5 },
    ]);
    const zeroed = ["buffered", "slab_reclaimable", "slab_unreclaimable", "cached"];
    for (const r of fixture.utilization.data.data.result) {
      if (zeroed.includes(r.metric.state)) r.value = [r.value[0], "0"];
    }
    primeFleet({ memUtilization: fixture.utilization, memUsage: fixture.usage });
    const h = await loadRows();
    const total = rowByName(h, "web-01").memoryTotalBytes;
    expect(Number.isFinite(total)).toBe(true);
    // Only `used` and `free` still carry a usable ratio, and both say 16e9.
    expect(total).toBeCloseTo(16_000_000_000, 0);
  });

  describe("fallback when the opt-in utilization gauge is absent", () => {
    // system.memory.utilization is `enabled: false` upstream, so a stock collector
    // emits only system.memory.usage and the column would otherwise go blank.
    const stockCollector = (usedFraction: number, total = 16_000_000_000) => {
      const fixture = memoryFixture([{ host_name: "web-01", total, usedFraction }]);
      return { memUtilization: vector([]), memUsage: fixture.usage };
    };

    it("still reports a % from the usage states alone", async () => {
      primeFleet(stockCollector(0.5));
      const h = await loadRows();
      const web01 = rowByName(h, "web-01");
      // The degraded figure, not the primary 50 — this path cannot know MemTotal.
      expect(web01.memoryPct).toBeCloseTo(fallbackPct(0.5), 6);
      expect(web01.memoryPct).not.toBeNull();
    });

    it("keeps the % and the byte pair on the SAME source — both degraded, never mixed", async () => {
      primeFleet(stockCollector(0.5));
      const h = await loadRows();
      const web01 = rowByName(h, "web-01");
      // The sum-of-states total IS the fallback denominator, so % === used/total exactly.
      expect(web01.memoryPct).toBeCloseTo(
        (web01.memoryUsedBytes / web01.memoryTotalBytes) * 100,
        6,
      );
      // It over-counts the true 16e9 — that is the cost of the degraded path, and the
      // tooltip must show the SAME inflated total the % was computed against.
      expect(web01.memoryTotalBytes).toBeGreaterThan(16_000_000_000);
    });

    it("falls back per host, so a mixed fleet keeps the primary where it exists", async () => {
      const primary = memoryFixture([
        { host_name: "web-01", total: 16_000_000_000, usedFraction: 0.8 },
      ]);
      const both = memoryFixture([
        { host_name: "web-01", total: 16_000_000_000, usedFraction: 0.8 },
        { host_name: "web-02", total: 8_000_000_000, usedFraction: 0.25 },
      ]);
      primeFleet({ memUtilization: primary.utilization, memUsage: both.usage });
      const h = await loadRows();
      expect(rowByName(h, "web-01").memoryPct).toBeCloseTo(80, 6);
      // web-02 has no utilization series at all and must still read a value.
      expect(rowByName(h, "web-02").memoryPct).toBeCloseTo(fallbackPct(0.25), 6);
    });

    it("survives the utilization query REJECTING, not merely returning empty", async () => {
      const fixture = memoryFixture([
        { host_name: "web-01", total: 16_000_000_000, usedFraction: 0.5 },
      ]);
      primeFleet({
        memUtilization: new Error("utilization down") as any,
        memUsage: fixture.usage,
      });
      const h = await loadRows();
      expect(rowByName(h, "web-01").memoryPct).toBeCloseTo(fallbackPct(0.5), 6);
    });
  });

  it("blanks the memory column when usage — the only non-optional metric — is gone", async () => {
    primeFleet({
      memUtilization: new Error("boom") as any,
      memUsage: new Error("boom") as any,
    });
    const h = await loadRows();
    for (const row of h.rows.value) {
      expect(row.memoryPct).toBeNull();
      expect(row.memoryUsedBytes).toBeNull();
      expect(row.memoryTotalBytes).toBeNull();
    }
  });
});

describe("useHostsList — load is raw, ranked per-core", () => {
  let wrapper: any;

  beforeEach(() => {
    vi.clearAllMocks();
    primeFleet();
  });

  afterEach(() => {
    wrapper?.unmount();
  });

  const loadRows = async () => {
    const h = withHostsList();
    wrapper = h.wrapper;
    await h.list.refresh(refreshArgs);
    await flushPromises();
    return h.list;
  };

  // system.cpu.load_average.15m has unit {thread} — an absolute count. Rewriting it
  // as a ratio would contradict what `uptime` prints on the host itself.
  it("keeps load RAW, and exposes the per-core figure as a separate value", async () => {
    const h = await loadRows();
    const web01 = rowByName(h, "web-01");
    expect(web01.load).toBe(1.5);
    expect(web01.cores).toBe(4);
    expect(web01.loadPerCore).toBeCloseTo(0.375, 6);
  });

  it("carries the core count for the Cores column", async () => {
    const h = await loadRows();
    expect(rowByName(h, "web-02").cores).toBe(2);
    // A host the cores query never covered must still be a row, with a blank count.
    expect(rowByName(h, "db-01").cores).toBeNull();
  });

  it("keeps a host whose cores never resolved, blanking only the per-core figure", async () => {
    primeFleet({ cores: vector([{ metric: { host_name: "web-01" }, value: 4 }]) });
    const h = await loadRows();
    const web02 = rowByName(h, "web-02");
    expect(web02).toBeDefined();
    expect(web02.load).toBe(0.4);
    expect(web02.cores).toBeNull();
    expect(web02.loadPerCore).toBeNull();
  });

  it("ranks the Load column by load/cores, not by the raw count", async () => {
    // A 2-core box at 4.0 (2.0/core) is saturated; an 8-core box at 6.0 (0.75/core) is fine.
    primeFleet({
      liveness: vector([
        { metric: { host_name: "big" }, value: 1 },
        { metric: { host_name: "small" }, value: 1 },
      ]),
      load: vector([
        { metric: { host_name: "big" }, value: 6 },
        { metric: { host_name: "small" }, value: 4 },
      ]),
      cores: vector([
        { metric: { host_name: "big" }, value: 8 },
        { metric: { host_name: "small" }, value: 2 },
      ]),
      lastSeen: sqlHits([]),
    });
    const h = await loadRows();
    h.sortBy.value = "load";
    h.sortDesc.value = true;
    await flushPromises();
    expect(h.filteredRows.value.map((r: any) => r.host_name)).toEqual(["small", "big"]);
    // Sorting must not have rewritten the displayed value.
    expect(rowByName(h, "big").load).toBe(6);
  });

  it("ranks a host with no core count by its raw load", async () => {
    primeFleet({
      liveness: vector([
        { metric: { host_name: "known" }, value: 1 },
        { metric: { host_name: "unknown-cores" }, value: 1 },
      ]),
      load: vector([
        { metric: { host_name: "known" }, value: 4 },
        { metric: { host_name: "unknown-cores" }, value: 9 },
      ]),
      cores: vector([{ metric: { host_name: "known" }, value: 8 }]),
      lastSeen: sqlHits([]),
    });
    const h = await loadRows();
    h.sortBy.value = "load";
    h.sortDesc.value = true;
    await flushPromises();
    // 9 raw beats 0.5/core, and the row is never dropped for missing cores.
    expect(h.filteredRows.value.map((r: any) => r.host_name)).toEqual(["unknown-cores", "known"]);
  });

  // The loadscraper's cpu_average option makes the COLLECTOR divide by cores under
  // the same metric name; dividing again would report a fraction of a fraction.
  describe("double-normalization guard", () => {
    const normalizedFleet = (loads: Record<string, number>) =>
      primeFleet({
        liveness: vector(Object.keys(loads).map((h) => ({ metric: { host_name: h }, value: 1 }))),
        load: vector(
          Object.entries(loads).map(([h, v]) => ({ metric: { host_name: h }, value: v })),
        ),
        cores: vector(Object.keys(loads).map((h) => ({ metric: { host_name: h }, value: 4 }))),
        lastSeen: sqlHits([]),
      });

    it("suppresses the per-core figure when NO host exceeds 1.0", async () => {
      normalizedFleet({ "node-a": 0.9, "node-b": 0.2 });
      const h = await loadRows();
      for (const row of h.rows.value) {
        expect(row.loadPerCore).toBeNull();
        // The raw reading and the core count are still reported.
        expect(row.cores).toBe(4);
      }
      expect(rowByName(h, "node-a").load).toBe(0.9);
    });

    it("sorts on the raw load once the guard has suppressed per-core", async () => {
      normalizedFleet({ "node-a": 0.9, "node-b": 0.2 });
      const h = await loadRows();
      h.sortBy.value = "load";
      h.sortDesc.value = true;
      await flushPromises();
      expect(h.filteredRows.value.map((r: any) => r.host_name)).toEqual(["node-a", "node-b"]);
    });

    it("keeps per-core the moment ONE host reports a raw load above 1.0", async () => {
      normalizedFleet({ "node-a": 0.9, "node-b": 1.2 });
      const h = await loadRows();
      expect(rowByName(h, "node-a").loadPerCore).toBeCloseTo(0.225, 6);
      expect(rowByName(h, "node-b").loadPerCore).toBeCloseTo(0.3, 6);
    });
  });
});

describe("useHostsList — tri-state status & failure isolation", () => {
  let wrapper: any;

  beforeEach(() => {
    vi.clearAllMocks();
    primeFleet();
  });

  afterEach(() => {
    wrapper?.unmount();
  });

  it("liveness rejected + SQL ok ⇒ every row UNKNOWN with the liveness banner, never INACTIVE", async () => {
    primeFleet({ liveness: new Error("liveness down") as any });
    const h = withHostsList();
    wrapper = h.wrapper;
    await h.list.refresh(refreshArgs);
    await flushPromises();
    expect(h.list.rows.value.length).toBeGreaterThan(0);
    for (const row of h.list.rows.value) {
      // INACTIVE here would read as a false "fleet down".
      expect(row.status).toBe("UNKNOWN");
    }
    expect(h.list.banners.value.liveness).toBe(true);
  });

  it("SQL rejected + liveness ok ⇒ ACTIVE rows render, last-seen dashes, lastSeen banner", async () => {
    primeFleet({ lastSeen: new Error("sql down") as any });
    const h = withHostsList();
    wrapper = h.wrapper;
    await h.list.refresh(refreshArgs);
    await flushPromises();
    const active = h.list.rows.value.filter((r: any) => r.status === "ACTIVE");
    expect(active.length).toBeGreaterThan(0);
    for (const row of h.list.rows.value) {
      expect(row.lastSeenUs).toBeNull();
    }
    expect(h.list.banners.value.lastSeen).toBe(true);
  });

  it("a rejected utilization query blanks only its column (allSettled)", async () => {
    primeFleet({ cpu: new Error("cpu down") as any });
    const h = withHostsList();
    wrapper = h.wrapper;
    await h.list.refresh(refreshArgs);
    await flushPromises();
    for (const row of h.list.rows.value) expect(row.cpu).toBeNull();
    // Rows survive with their other columns.
    expect(rowByName(h.list, "web-01").disk).toBe(91);
    expect(h.list.pageError.value).toBeNull();
  });

  it("every call rejected ⇒ one page-level error, not a stack of column warnings", async () => {
    primeFleet({
      liveness: new Error("x") as any,
      cpu: new Error("x") as any,
      memUtilization: new Error("x") as any,
      memUsage: new Error("x") as any,
      cores: new Error("x") as any,
      diskUsed: new Error("x") as any,
      diskTotal: new Error("x") as any,
      load: new Error("x") as any,
      lastSeen: new Error("x") as any,
    });
    const h = withHostsList();
    wrapper = h.wrapper;
    await h.list.refresh(refreshArgs);
    await flushPromises();
    expect(h.list.pageError.value).toBeTruthy();
    expect(h.list.banners.value.liveness).toBe(false);
    expect(h.list.banners.value.lastSeen).toBe(false);
  });
});

describe("useHostsList — sort, tint, staleness, facets, filter, paging", () => {
  let wrapper: any;

  beforeEach(() => {
    vi.clearAllMocks();
    primeFleet();
  });

  afterEach(() => {
    wrapper?.unmount();
    vi.useRealTimers();
  });

  it("defaults to CPU % descending with blanked sort values last", async () => {
    const h = withHostsList();
    wrapper = h.wrapper;
    await h.list.refresh(refreshArgs);
    await flushPromises();
    const names = h.list.filteredRows.value.map((r: any) => r.host_name);
    // db-01 is INACTIVE (cpu null) so it sorts last under the default sort.
    expect(names).toEqual(["web-01", "web-02", "db-01"]);
  });

  it("utilizationTint maps the 70/90 thresholds exactly", () => {
    expect(utilizationTint(69.9)).toBe("");
    expect(utilizationTint(70)).toBe("warn");
    expect(utilizationTint(89.9)).toBe("warn");
    expect(utilizationTint(90)).toBe("critical");
    expect(utilizationTint(null)).toBe("");
  });

  it("drops a late response from a superseded request generation", async () => {
    const h = withHostsList();
    wrapper = h.wrapper;

    let releaseGen1: Array<() => void> = [];
    metricsQueryMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          releaseGen1.push(() =>
            resolve(vector([{ metric: { host_name: "stale-host" }, value: 1 }])),
          );
        }),
    );
    fetchStreamMock.mockImplementation((payload: any, handlers: any) => {
      releaseGen1.push(() => {
        handlers.data(payload, hitsFrame([{ host_name: "stale-host", last_seen: 1 }]));
        handlers.complete(payload, { type: "end", traceId: payload.traceId, partial: false });
      });
    });
    const gen1 = h.list.refresh({ ...refreshArgs, orgId: "old-org" });

    primeFleet();
    await h.list.refresh(refreshArgs);
    await flushPromises();
    expect(h.list.rows.value.map((r: any) => r.host_name)).toContain("web-01");

    releaseGen1.forEach((release) => release());
    await gen1.catch(() => {});
    await flushPromises();
    expect(h.list.rows.value.map((r: any) => r.host_name)).not.toContain("stale-host");
    expect(h.list.rows.value.map((r: any) => r.host_name)).toContain("web-01");
  });

  it("computes facet counts, adding UNKNOWN only when present", async () => {
    const h = withHostsList();
    wrapper = h.wrapper;
    await h.list.refresh(refreshArgs);
    await flushPromises();
    const statusValues = h.list.facets.value.status.map((f: any) => f.value);
    expect(statusValues).toEqual(["ACTIVE", "INACTIVE"]);
    const active = h.list.facets.value.status.find((f: any) => f.value === "ACTIVE");
    expect(active.count).toBe(2);

    primeFleet({ liveness: new Error("down") as any });
    await h.list.refresh(refreshArgs);
    await flushPromises();
    // Fixed order with zero-count rows kept in place — UNKNOWN appended last (4.8).
    expect(h.list.facets.value.status.map((f: any) => f.value)).toEqual([
      "ACTIVE",
      "INACTIVE",
      "UNKNOWN",
    ]);
    expect(h.list.facets.value.status.map((f: any) => f.count)).toEqual([0, 0, 3]);
  });

  it("derives the OS facet from distinct os_type values with counts", async () => {
    primeFleet({
      liveness: vector([
        { metric: { host_name: "web-01", os_type: "linux" }, value: 1 },
        { metric: { host_name: "web-02", os_type: "windows" }, value: 1 },
        { metric: { host_name: "web-03", os_type: "linux" }, value: 1 },
        { metric: { host_name: "web-04" }, value: 1 },
      ]),
    });
    const h = withHostsList();
    wrapper = h.wrapper;
    await h.list.refresh(refreshArgs);
    await flushPromises();
    const os = h.list.facets.value.os.options;
    // Distinct os_type only (4.8) — a host without the label gets no bucket.
    expect(os.map((f: any) => f.value).sort()).toEqual(["linux", "windows"]);
    expect(os.find((f: any) => f.value === "linux").count).toBe(2);
    expect(os.find((f: any) => f.value === "windows").count).toBe(1);
  });

  it("debounces the name filter by 300ms", async () => {
    vi.useFakeTimers();
    const h = withHostsList();
    wrapper = h.wrapper;
    await h.list.refresh(refreshArgs);
    await flushPromises();
    h.list.nameFilter.value = "web";
    await flushPromises();
    expect(h.list.filteredRows.value).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(300);
    expect(h.list.filteredRows.value).toHaveLength(2);
  });

  it("paginates the filtered rows 50 per page", async () => {
    const many = Array.from({ length: 60 }, (_, i) => ({
      metric: { host_name: `host-${String(i).padStart(2, "0")}` },
      value: 10,
    }));
    primeFleet({
      liveness: vector(many),
      cpu: vector(many),
      ...memoryFixtureFor(many),
      load: vector(many),
      lastSeen: sqlHits([]),
    });
    const h = withHostsList();
    wrapper = h.wrapper;
    await h.list.refresh(refreshArgs);
    await flushPromises();
    expect(h.list.pagedRows.value).toHaveLength(50);
    h.list.page.value = 2;
    await flushPromises();
    expect(h.list.pagedRows.value).toHaveLength(10);
  });

  it("clamps the page to the last available page when filteredRows shrinks", async () => {
    vi.useFakeTimers();
    const many = Array.from({ length: 60 }, (_, i) => ({
      metric: { host_name: `host-${String(i).padStart(2, "0")}` },
      value: 10,
    }));
    primeFleet({
      liveness: vector(many),
      cpu: vector(many),
      ...memoryFixtureFor(many),
      load: vector(many),
      lastSeen: sqlHits([]),
    });
    const h = withHostsList();
    wrapper = h.wrapper;
    await h.list.refresh(refreshArgs);
    await flushPromises();
    h.list.page.value = 2;
    // A filter narrows the list below one page — page 2 would render empty.
    h.list.nameFilter.value = "host-01";
    await vi.advanceTimersByTimeAsync(300);
    await flushPromises();
    expect(h.list.page.value).toBe(1);
    expect(h.list.pagedRows.value).toHaveLength(1);
  });

  it("pins the last-seen SQL row ceiling at 10000", async () => {
    const h = withHostsList();
    wrapper = h.wrapper;
    await h.list.refresh(refreshArgs);
    await flushPromises();
    const sqlArgs = sqlCalls()[0];
    expect(sqlArgs.size).toBe(10000);
  });
});

const MINUTE_US = 60_000_000;
const END = PICKER.end;
const agoUs = (minutes: number) => END - minutes * MINUTE_US;

type Labels = Record<string, string>;
const live = (labels: Labels[]) => vector(labels.map((metric) => ({ metric, value: 1 })));
const values = (entries: Record<string, number>) =>
  vector(Object.entries(entries).map(([host_name, value]) => ({ metric: { host_name }, value })));

let mounted: any;
const loadFleet = async (overrides: FleetResponses) => {
  primeFleet({
    cpu: vector([]),
    diskUsed: vector([]),
    diskTotal: vector([]),
    load: vector([]),
    cores: vector([]),
    memUtilization: vector([]),
    memUsage: vector([]),
    ...overrides,
  });
  const h = withHostsList();
  mounted = h.wrapper;
  await h.list.refresh(refreshArgs);
  await flushPromises();
  return h.list;
};

const resetAll = () => {
  vi.clearAllMocks();
  schemaMock.mockResolvedValue({
    data: { schema: [{ name: "host_name" }, { name: "k8s_node_name" }] },
  } as any);
};

describe("useHostsList — one row per machine", () => {
  beforeEach(resetAll);
  afterEach(() => mounted?.unmount());

  const node = (host_name: string, uid: string, name = "node-a", cluster?: string): Labels => ({
    host_name,
    k8s_node_uid: uid,
    k8s_node_name: name,
    ...(cluster ? { k8s_cluster: cluster } : {}),
  });

  it("keeps one row for a restarted collector pod, on the live pod's values", async () => {
    const list = await loadFleet({
      liveness: live([node("pod-new", "uid-1")]),
      cpu: values({ "pod-new": 20, "pod-old": 99 }),
      lastSeen: sqlHits([
        { host_name: "pod-old", last_seen: agoUs(60), k8s_node_uid: "uid-1" },
        { host_name: "pod-new", last_seen: agoUs(0), k8s_node_uid: "uid-1" },
      ]),
    });
    expect(list.rows.value).toHaveLength(1);
    const [row] = list.rows.value;
    expect(row).toMatchObject({
      rowKey: "uid-1",
      host_name: "pod-new",
      status: "ACTIVE",
      cpu: 20,
      lastSeenUs: agoUs(0),
      kubernetes: true,
    });
    expect(row.hostNames.map((p) => [p.host_name, p.status, p.lastSeenUs])).toEqual([
      ["pod-new", "ACTIVE", agoUs(0)],
      ["pod-old", "INACTIVE", agoUs(60)],
    ]);
  });

  it("gives a reused node name on a new machine its own row", async () => {
    const list = await loadFleet({
      liveness: live([node("pod-b", "uid-2")]),
      lastSeen: sqlHits([
        {
          host_name: "pod-a",
          last_seen: agoUs(60),
          k8s_node_uid: "uid-1",
          k8s_node_name: "node-a",
        },
      ]),
    });
    expect(list.rows.value.map((r) => [r.rowKey, r.display_name, r.status])).toEqual([
      ["uid-2", "node-a", "ACTIVE"],
      ["uid-1", "node-a", "INACTIVE"],
    ]);
  });

  it("keys a host without a machine id by host_name, never by its node name", async () => {
    const list = await loadFleet({
      liveness: live([
        { host_name: "pod-a", k8s_node_name: "node-a" },
        { host_name: "pod-b", k8s_node_name: "node-a" },
        { host_name: "vm-1" },
      ]),
      lastSeen: sqlHits([]),
    });
    expect(list.rows.value.map((r) => [r.rowKey, r.kubernetes])).toEqual([
      ["pod-a", true],
      ["pod-b", true],
      ["vm-1", false],
    ]);
  });

  it("keeps the same node name in two clusters apart and reads either cluster spelling", async () => {
    const list = await loadFleet({
      liveness: live([
        node("pod-a", "uid-1", "node-a", "east"),
        { ...node("pod-b", "uid-2"), k8s_cluster_name: "west" },
      ]),
      lastSeen: sqlHits([]),
    });
    expect(list.rows.value.map((r) => r.cluster)).toEqual(["east", "west"]);
    expect(list.multiCluster.value).toBe(true);
  });

  it("keeps a pod name seen on two machines apart: status, last seen and values", async () => {
    const list = await loadFleet({
      liveness: live([node("pod-x", "uid-live", "node-live")]),
      cpu: values({ "pod-x": 55 }),
      lastSeen: sqlHits([
        { host_name: "pod-x", last_seen: agoUs(0), k8s_node_uid: "uid-live" },
        { host_name: "pod-x", last_seen: agoUs(90), k8s_node_uid: "uid-dead" },
      ]),
    });
    const byKey = Object.fromEntries(list.rows.value.map((r) => [r.rowKey, r]));
    expect(byKey["uid-live"]).toMatchObject({ status: "ACTIVE", lastSeenUs: agoUs(0), cpu: 55 });
    // The live machine owns the samples; the dead one must not borrow them.
    expect(byKey["uid-dead"]).toMatchObject({
      status: "INACTIVE",
      lastSeenUs: agoUs(90),
      cpu: null,
    });
  });

  it("folds sightings without a machine id into the one machine that pod is known on", async () => {
    // The label can start arriving in the middle of the range.
    const list = await loadFleet({
      liveness: live([node("pod-a", "uid-1")]),
      lastSeen: sqlHits([{ host_name: "pod-a", last_seen: agoUs(0) }]),
    });
    expect(list.rows.value).toHaveLength(1);
    expect(list.rows.value[0]).toMatchObject({ rowKey: "uid-1", lastSeenUs: agoUs(0) });
  });

  it("chooses the pod by live, then current CPU, then newest last seen, then name", async () => {
    const chosen = async (over: FleetResponses, pods: Array<[string, number]>) => {
      const list = await loadFleet({
        liveness: live([]),
        ...over,
        lastSeen: sqlHits(
          pods.map(([host_name, minutes]) => ({
            host_name,
            last_seen: agoUs(minutes),
            k8s_node_uid: "uid-1",
          })),
        ),
      });
      const name = list.rows.value[0].host_name;
      mounted.unmount();
      return name;
    };
    expect(
      await chosen({ liveness: live([node("a", "uid-1")]), cpu: values({ b: 10 }) }, [
        ["a", 9],
        ["b", 0],
      ]),
    ).toBe("a");
    expect(
      await chosen({ cpu: values({ a: 10 }) }, [
        ["a", 20],
        ["b", 15],
      ]),
    ).toBe("a");
    expect(
      await chosen({}, [
        ["a", 20],
        ["b", 15],
      ]),
    ).toBe("b");
    expect(
      await chosen({}, [
        ["b", 20],
        ["a", 20],
      ]),
    ).toBe("a");
  });

  it("shows no other pod's value when the chosen pod has none", async () => {
    const list = await loadFleet({
      liveness: live([node("pod-new", "uid-1")]),
      cpu: values({ "pod-old": 70 }),
      lastSeen: sqlHits([
        { host_name: "pod-old", last_seen: agoUs(12), k8s_node_uid: "uid-1" },
        { host_name: "pod-new", last_seen: agoUs(0), k8s_node_uid: "uid-1" },
      ]),
    });
    expect(list.rows.value[0]).toMatchObject({ host_name: "pod-new", cpu: null });
  });

  it("takes a silent host's OS from last-seen", async () => {
    const list = await loadFleet({
      liveness: live([]),
      lastSeen: sqlHits([{ host_name: "vm-1", last_seen: agoUs(60), os_type: "windows" }]),
    });
    expect(list.rows.value[0].os_type).toBe("windows");
  });

  describe("pod start", () => {
    const restart = (first_seen: number, previous = true) => ({
      liveness: live([node("pod-new", "uid-1")]),
      lastSeen: sqlHits([
        { host_name: "pod-new", last_seen: agoUs(0), first_seen, k8s_node_uid: "uid-1" },
        ...(previous
          ? [
              {
                host_name: "pod-old",
                last_seen: first_seen - MINUTE_US,
                first_seen: PICKER.start,
                k8s_node_uid: "uid-1",
              },
            ]
          : []),
      ]),
    });

    it("names it when the first sample is inside the range and an earlier pod ran before", async () => {
      const list = await loadFleet(restart(PICKER.start + 5 * MINUTE_US));
      expect(list.rows.value[0].hostNames[0].startUs).toBe(PICKER.start + 5 * MINUTE_US);
    });

    it.each([
      ["the first sample sits at the edge of the range", restart(PICKER.start + MINUTE_US / 2)],
      ["no earlier pod ran", restart(PICKER.start + 5 * MINUTE_US, false)],
    ])("claims none when %s", async (_label, over) => {
      const list = await loadFleet(over);
      expect(list.rows.value[0].hostNames[0].startUs).toBeNull();
    });
  });
});

describe("useHostsList — streamed last-seen", () => {
  beforeEach(resetAll);
  afterEach(() => mounted?.unmount());

  it("merges chunks per pod and machine by the newest sample", async () => {
    const list = await loadFleet({
      liveness: live([]),
      lastSeen: [
        [{ host_name: "vm-1", last_seen: agoUs(20), first_seen: agoUs(30) }],
        [
          { host_name: "vm-1", last_seen: agoUs(60), first_seen: agoUs(90) },
          { host_name: "vm-2", last_seen: agoUs(70) },
        ],
      ],
    });
    expect(list.rows.value.map((r) => [r.host_name, r.lastSeenUs])).toEqual([
      ["vm-1", agoUs(20)],
      ["vm-2", agoUs(70)],
    ]);
  });

  const metadataFrame = (results: object, streaming_aggs = false) => ({
    type: "search_response_metadata",
    content: { results, streaming_aggs },
  });

  const loadFrames = async (frames: object[]) => {
    primeFleet({ liveness: live([]) });
    fetchStreamMock.mockImplementation((payload: any, handlers: any) =>
      queueMicrotask(() => {
        for (const frame of frames) handlers.data(payload, frame);
        handlers.complete(payload, { type: "end", traceId: "t", partial: false });
      }),
    );
    const h = withHostsList();
    mounted = h.wrapper;
    await h.list.refresh(refreshArgs);
    return h.list;
  };

  it("keeps only the last answer when each partition carries the whole one so far", async () => {
    const list = await loadFrames([
      metadataFrame({}, true),
      hitsFrame([{ host_name: "vm-1", last_seen: agoUs(60), os_type: "linux" }], true),
      metadataFrame({}, true),
      hitsFrame([{ host_name: "vm-1", last_seen: agoUs(20), os_type: "windows" }], true),
    ]);
    expect(list.rows.value).toHaveLength(1);
    expect(list.rows.value[0]).toMatchObject({ lastSeenUs: agoUs(20), os_type: "windows" });
    expect(list.banners.value.partial).toBe(false);
  });

  it.each([
    ["is marked partial", { is_partial: true }],
    ["starts later than asked", { new_start_time: PICKER.start + 1 }],
    ["carries a server warning", { function_error: ["range was cut"] }],
  ])("raises its own banner when the answer %s", async (_label, results) => {
    const list = await loadFrames([
      metadataFrame(results),
      hitsFrame([
        { host_name: "a", last_seen: agoUs(0), first_seen: agoUs(5), k8s_node_uid: "u" },
        { host_name: "b", last_seen: agoUs(6), first_seen: agoUs(9), k8s_node_uid: "u" },
      ]),
    ]);
    expect(list.banners.value).toMatchObject({ partial: true, lastSeen: false });
    // A cut answer may lack earlier samples, so it proves no pod start.
    expect(list.rows.value[0].hostNames.map((p) => p.startUs)).toEqual([null, null]);
  });

  it("raises the banner when a stream is cut short", async () => {
    primeFleet({ lastSeen: [] });
    fetchStreamMock.mockImplementation((payload: any, handlers: any) =>
      queueMicrotask(() =>
        handlers.complete(payload, { type: "end", traceId: "t", partial: true }),
      ),
    );
    const h = withHostsList();
    mounted = h.wrapper;
    await h.list.refresh(refreshArgs);
    expect(h.list.banners.value.lastSeen).toBe(true);
    expect(h.list.rows.value.length).toBeGreaterThan(0);
  });

  it("settles a superseded refresh by cancelling its stream", async () => {
    primeFleet();
    const answer = fetchStreamMock.getMockImplementation()!;
    fetchStreamMock.mockImplementationOnce(() => {});
    const h = withHostsList();
    mounted = h.wrapper;
    const first = h.list.refresh(refreshArgs);
    await flushPromises();
    const { traceId } = callsOf("search")[0];
    fetchStreamMock.mockImplementation(answer);
    await h.list.refresh(refreshArgs);
    await first;
    expect(cancelStreamMock).toHaveBeenCalledWith({ trace_id: traceId, org_id: "test-org" });
    expect(h.list.rows.value).toHaveLength(3);
  });

  it("cancels the metric queries on a newer refresh, a reset and unmount", async () => {
    primeFleet();
    const h = withHostsList();
    mounted = h.wrapper;
    const signals = () => metricsQueryMock.mock.calls.map(([args]) => args.signal!);
    const aborted = () => signals().map((signal) => signal.aborted);
    for (const stop of [
      () => void h.list.refresh(refreshArgs),
      () => h.list.reset(),
      () => h.wrapper.unmount(),
    ]) {
      metricsQueryMock.mockClear();
      void h.list.refresh(refreshArgs);
      expect(aborted()).toEqual(Array(8).fill(false));
      stop();
      expect(aborted().slice(0, 8)).toEqual(Array(8).fill(true));
    }
    await flushPromises();
  });

  it("cancels the stream on unmount", async () => {
    primeFleet();
    fetchStreamMock.mockImplementation(() => {});
    const h = withHostsList();
    const pending = h.list.refresh(refreshArgs);
    await flushPromises();
    h.wrapper.unmount();
    await pending;
    expect(cancelStreamMock).toHaveBeenCalledTimes(1);
    expect(h.list.rows.value).toEqual([]);
  });

  it("flags the list as cut at 10,000 rows, and not below", async () => {
    const many = (count: number) =>
      sqlHits(Array.from({ length: count }, (_, i) => ({ host_name: `h-${i}`, last_seen: 1 })));
    const cut = await loadFleet({ lastSeen: many(10_000) });
    expect(cut.banners.value.capped).toBe(true);
    mounted.unmount();
    const whole = await loadFleet({ lastSeen: many(9_999) });
    expect(whole.banners.value.capped).toBe(false);
  });

  it("names every optional column the stream has, and no other", async () => {
    schemaMock.mockResolvedValue({
      data: {
        schema: ["host_name", "k8s_node_uid", "k8s_cluster", "os_type", "unrelated"].map(
          (name) => ({ name }),
        ),
      },
    } as any);
    primeFleet();
    const h = withHostsList();
    mounted = h.wrapper;
    await h.list.refresh({ ...refreshArgs, orgId: "all-columns" });
    const { sql } = sqlCalls()[0];
    expect(sql).toContain("GROUP BY host_name, k8s_node_uid, k8s_cluster, os_type");
    expect(sql).not.toContain("k8s_node_name");
    expect(sql).not.toContain("k8s_cluster_name");
    expect(callsOf("search")[0]).toMatchObject({ org_id: "all-columns", pageType: "metrics" });
  });

  it("names only the queryable columns when the stream has a user-defined schema", async () => {
    schemaMock.mockResolvedValue({
      data: {
        schema: [{ name: "host_name" }, { name: "k8s_node_uid" }, { name: "os_type" }],
        uds_schema: [{ name: "host_name" }, { name: "os_type" }],
      },
    } as any);
    primeFleet();
    const h = withHostsList();
    mounted = h.wrapper;
    await h.list.refresh({ ...refreshArgs, orgId: "uds-columns" });
    expect(sqlCalls()[0].sql).toContain("GROUP BY host_name, os_type");
    expect(sqlCalls()[0].sql).not.toContain("k8s_node_uid");
  });

  it("reset drops the fleet and any answer still on its way", async () => {
    primeFleet();
    const h = withHostsList();
    mounted = h.wrapper;
    await h.list.refresh(refreshArgs);
    const pending = h.list.refresh(refreshArgs);
    h.list.reset();
    await pending;
    expect(h.list.rows.value).toEqual([]);
    expect(h.list.loadedRange.value).toBeNull();
  });
});

describe("useHostsList — a large fleet", () => {
  beforeEach(resetAll);
  afterEach(() => mounted?.unmount());

  it("joins, filters and sorts 2,000 hosts without stalling the page", async () => {
    const names = Array.from({ length: 2000 }, (_, i) => `pod-${i}`);
    const all = (value: (i: number) => number) =>
      vector(names.map((host_name, i) => ({ metric: { host_name }, value: value(i) })));
    const disks = (value: number) => diskSeries(names.map((host_name) => ({ host_name, value })));
    const fleet = names.map((host_name) => ({ metric: { host_name } }));
    primeFleet({
      liveness: vector(
        names.map((host_name, i) => ({
          metric: {
            host_name,
            k8s_node_uid: `uid-${i}`,
            k8s_node_name: `node-${i}`,
            k8s_cluster: `cluster-${i % 5}`,
            os_type: `os-${i % 5}`,
          },
          value: 1,
        })),
      ),
      cpu: all((i) => i % 100),
      ...memoryFixtureFor(fleet),
      diskUsed: disks(30),
      diskTotal: disks(100),
      load: all(() => 2),
      cores: all(() => 4),
      lastSeen: sqlHits(
        names.map((host_name, i) => ({
          host_name,
          last_seen: agoUs(0),
          k8s_node_uid: `uid-${i}`,
        })),
      ),
      trend: [
        names.map((host_name) => ({
          metric: { host_name },
          values: Array.from({ length: 15 }, (_, minute) => [
            PICKER.end / 1e6 - minute * 60,
            "2",
          ]) as Array<[number, string]>,
        })),
      ],
    });
    const h = withHostsList();
    mounted = h.wrapper;
    const began = performance.now();
    await h.list.refresh(refreshArgs);
    await flushPromises();
    h.list.osFilter.value = ["os-1"];
    const { facets, filteredRows, trends } = h.list;
    expect(facets.value.os.options.map((o) => o.count)).toEqual([400, 400, 400, 400, 400]);
    expect(filteredRows.value).toHaveLength(400);
    expect(filteredRows.value[0]).toMatchObject({ cpu: 96, disk: 30 });
    expect(filteredRows.value[0].memoryPct).not.toBeNull();
    expect(trends.value.size).toBe(2000);
    // Generous on purpose: it catches a stall a user would notice, not a slower algorithm.
    expect(performance.now() - began).toBeLessThan(2000);
  });
});

describe("useHostsList — each query failing alone", () => {
  beforeEach(resetAll);
  afterEach(() => mounted?.unmount());

  const failing = async (key: keyof FleetResponses) => {
    primeFleet({ [key]: new Error("down") });
    const h = withHostsList();
    mounted = h.wrapper;
    await h.list.refresh(refreshArgs);
    await flushPromises();
    expect(h.list.pageError.value).toBeNull();
    return rowByName(h.list, "web-01");
  };

  it.each([
    ["cpu", "cpu"],
    ["diskUsed", "disk"],
    ["diskTotal", "disk"],
    ["load", "load"],
    ["cores", "cores"],
    ["memUsage", "memoryUsedBytes"],
  ] as const)("%s blanks only %s", async (query, field) => {
    const row = await failing(query);
    expect(row[field]).toBeNull();
    for (const other of ["cpu", "disk", "load", "memoryPct"]) {
      if (other !== field) expect(row[other], other).not.toBeNull();
    }
  });

  it("the trend blanks only the trend", async () => {
    const row = await failing("trend");
    expect(row.load).toBe(1.5);
  });
});

describe("useHostsList — disk reads the fullest mount", () => {
  beforeEach(resetAll);
  afterEach(() => mounted?.unmount());

  const diskOf = async (used: any, total: any) => {
    const list = await loadFleet({
      liveness: live([{ host_name: "vm-1" }]),
      lastSeen: sqlHits([]),
      diskUsed: used,
      diskTotal: total,
    });
    return list.rows.value[0];
  };

  it("divides the used and total bytes of the same mount", async () => {
    const at = { host_name: "vm-1", mountpoint: "/data", device: "/dev/sdb1" };
    const row = await diskOf(
      diskSeries([{ ...at, value: 25 }]),
      diskSeries([{ ...at, value: 100 }]),
    );
    expect(row).toMatchObject({
      disk: 25,
      diskUsedBytes: 25,
      diskTotalBytes: 100,
      diskMount: "/data",
      diskDevice: "/dev/sdb1",
    });
  });

  it("picks the mount with the highest share used, not the most bytes, in any order", async () => {
    const mount = (mountpoint: string, value: number, device = "/dev/sda1") => ({
      host_name: "vm-1",
      mountpoint,
      device,
      value,
    });
    const row = await diskOf(
      diskSeries([mount("/", 40), mount("/data", 9), mount("/data", 5, "/dev/sdb1")]),
      diskSeries([mount("/data", 100, "/dev/sdb1"), mount("/data", 10), mount("/", 100)]),
    );
    expect(row).toMatchObject({
      disk: 90,
      diskUsedBytes: 9,
      diskTotalBytes: 10,
      diskMount: "/data",
      diskDevice: "/dev/sda1",
    });
  });

  it.each([
    ["mounts differ", "/", "/data", 100],
    ["the total is zero", "/", "/", 0],
  ])("shows nothing when %s", async (_label, usedMount, totalMount, total) => {
    const row = await diskOf(
      diskSeries([{ host_name: "vm-1", mountpoint: usedMount, value: 25 }]),
      diskSeries([{ host_name: "vm-1", mountpoint: totalMount, value: total }]),
    );
    expect(row).toMatchObject({
      disk: null,
      diskUsedBytes: null,
      diskTotalBytes: null,
      diskMount: null,
    });
  });
});

describe("useHostsList — paging", () => {
  beforeEach(resetAll);
  afterEach(() => mounted?.unmount());

  const fleetOf = (count: number) => ({
    liveness: live(Array.from({ length: count }, (_, i) => ({ host_name: `h-${i}` }))),
    lastSeen: sqlHits([]),
  });

  it("slices by the page size, and a new size goes to page 1", async () => {
    const list = await loadFleet(fleetOf(120));
    list.page.value = 3;
    expect(list.pagedRows.value).toHaveLength(20);
    list.setPageSize(100);
    expect(list.page.value).toBe(1);
    expect(list.pagedRows.value).toHaveLength(100);
  });

  it("falls back to 50 for a size the table does not offer", async () => {
    const list = await loadFleet(fleetOf(60));
    list.setPageSize(37);
    expect(list.pageSize.value).toBe(50);
  });

  it("keeps a page from the link while the list has not loaded", async () => {
    primeFleet(fleetOf(120));
    const h = withHostsList();
    mounted = h.wrapper;
    h.list.page.value = 3;
    h.list.osFilter.value = ["linux"];
    await flushPromises();
    expect(h.list.page.value).toBe(3);
    h.list.osFilter.value = [];
    await h.list.refresh(refreshArgs);
    await flushPromises();
    expect(h.list.page.value).toBe(3);
  });
});

describe("useHostsList — filters and counts", () => {
  beforeEach(resetAll);
  afterEach(() => {
    mounted?.unmount();
    vi.useRealTimers();
  });

  const mixed = {
    liveness: live([
      {
        host_name: "p1",
        k8s_node_uid: "u1",
        k8s_node_name: "n1",
        k8s_cluster: "east",
        os_type: "linux",
      },
      {
        host_name: "p2",
        k8s_node_uid: "u2",
        k8s_node_name: "n2",
        k8s_cluster: "west",
        os_type: "linux",
      },
      { host_name: "vm-1", os_type: "windows" },
    ]),
    lastSeen: sqlHits([{ host_name: "vm-2", last_seen: agoUs(60), os_type: "linux" }]),
  };
  const counts = (options: Array<{ value: string; count: number }>) =>
    Object.fromEntries(options.map((o) => [o.value, o.count]));
  const names = (list: any) => list.filteredRows.value.map((r: any) => r.host_name).sort();

  it("counts each facet under every other filter, never under its own", async () => {
    const list = await loadFleet(mixed);
    list.kubernetesFilter.value = ["no"];
    const { facets } = list;
    expect(counts(facets.value.kubernetes.options)).toEqual({ yes: 2, no: 2 });
    expect(counts(facets.value.os.options)).toEqual({ linux: 1, windows: 1 });
    expect(facets.value.total).toBe(2);
    expect(counts(facets.value.status)).toEqual({ ACTIVE: 1, INACTIVE: 1 });
    list.statusFilter.value = "INACTIVE";
    expect(counts(facets.value.kubernetes.options)).toEqual({ yes: 0, no: 1 });
    expect(facets.value.total).toBe(2);
    expect(names(list)).toEqual(["vm-2"]);
  });

  it("combines several values of one filter with OR and different filters with AND", async () => {
    const list = await loadFleet(mixed);
    list.kubernetesFilter.value = ["yes", "no"];
    list.osFilter.value = ["linux"];
    expect(names(list)).toEqual(["p1", "p2", "vm-2"]);
  });

  it("offers Cloud and Kubernetes only for 2+ values or while set, and OS once any is known", async () => {
    const list = await loadFleet({
      liveness: live([{ host_name: "vm-1", os_type: "linux" }]),
      lastSeen: sqlHits([]),
    });
    const shown = () =>
      (["cloud", "kubernetes", "os"] as const).filter((f) => list.facets.value[f].visible);
    expect(shown()).toEqual(["os"]);
    // A value from a link must be visible to be cleared, even when no host has it.
    list.cloudFilter.value = ["aws"];
    list.kubernetesFilter.value = ["yes"];
    expect(shown()).toEqual(["cloud", "kubernetes", "os"]);
    list.cloudFilter.value = [];
    list.kubernetesFilter.value = [];
    list.osFilter.value = ["gone"];
    expect(counts(list.facets.value.os.options)).toEqual({ linux: 1, gone: 0 });
  });

  it("counts a cloud nobody reported as a value of its own, and combines it with Kubernetes", async () => {
    const list = await loadFleet({
      liveness: live([
        { host_name: "ec2", cloud_provider: "aws" },
        { host_name: "eks", cloud_provider: "aws", k8s_node_uid: "u1", k8s_node_name: "n1" },
        { host_name: "rack" },
        { host_name: "k3s", k8s_node_uid: "u2", k8s_node_name: "n2" },
      ]),
      lastSeen: sqlHits([]),
    });
    const { facets } = list;
    expect(counts(facets.value.cloud.options)).toEqual({ aws: 2, "not-reported": 2 });
    list.kubernetesFilter.value = ["yes"];
    expect(counts(facets.value.cloud.options)).toEqual({ aws: 1, "not-reported": 1 });
    expect(facets.value.cloud.visible).toBe(true);
    list.cloudFilter.value = ["aws"];
    expect(names(list)).toEqual(["eks"]);
    list.cloudFilter.value = ["not-reported"];
    expect(names(list)).toEqual(["k3s"]);
    expect(counts(facets.value.kubernetes.options)).toEqual({ yes: 1, no: 1 });
  });

  it("offers no OS filter while no host reports its OS", async () => {
    const list = await loadFleet({
      liveness: live([{ host_name: "vm-1" }]),
      lastSeen: sqlHits([]),
    });
    expect(list.facets.value.os.visible).toBe(false);
  });

  it("keeps a facet visible while another filter leaves it one value", async () => {
    const list = await loadFleet(mixed);
    list.kubernetesFilter.value = ["yes"];
    expect(list.facets.value.os.visible).toBe(true);
  });

  it("lets its owner go to page 1 on a filter change that also ends the current page", async () => {
    const hosts = Array.from({ length: 60 }, (_, i) => ({ host_name: `vm-${i}` }));
    primeFleet({
      liveness: live(hosts.slice(0, 30)),
      lastSeen: sqlHits(hosts.map((host) => ({ ...host, last_seen: agoUs(60) }))),
    });
    let list!: ReturnType<typeof useHostsList>;
    mounted = mount({
      setup() {
        list = useHostsList();
        watch([list.statusFilter, list.page], ([status, page], [oldStatus, oldPage]) => {
          if (status !== oldStatus && page === oldPage) list.page.value = 1;
        });
        return () => null;
      },
    });
    await list.refresh(refreshArgs);
    await flushPromises();
    list.setPageSize(20);
    list.page.value = 3;
    await nextTick();
    list.statusFilter.value = "INACTIVE";
    await nextTick();
    expect(list.filteredRows.value).toHaveLength(30);
    expect(list.page.value).toBe(1);
  });

  it("finds a machine by an older pod's name", async () => {
    vi.useFakeTimers();
    const list = await loadFleet({
      liveness: live([{ host_name: "pod-new", k8s_node_uid: "u1", k8s_node_name: "n1" }]),
      lastSeen: sqlHits([{ host_name: "pod-old", last_seen: agoUs(60), k8s_node_uid: "u1" }]),
    });
    list.nameFilter.value = " Pod-Old ";
    await vi.advanceTimersByTimeAsync(300);
    expect(names(list)).toEqual(["pod-new"]);
    expect(list.facets.value.total).toBe(1);
  });

  it("clears the search and every filter at once", async () => {
    const list = await loadFleet(mixed);
    list.nameFilter.value = "zzz";
    list.statusFilter.value = "INACTIVE";
    list.cloudFilter.value = ["aws"];
    list.kubernetesFilter.value = ["no"];
    list.osFilter.value = ["linux"];
    expect(list.filtered.value).toBe(true);
    expect(list.filterCount.value).toBe(4);
    list.clearFilters();
    expect(list.filtered.value).toBe(false);
    expect(list.filteredRows.value).toHaveLength(4);
  });

  it("ignores the status filter while the live check is down", async () => {
    const list = await loadFleet({ ...mixed, liveness: new Error("down") });
    list.statusFilter.value = "ACTIVE";
    // The chips are hidden, so a filter nobody can see must not empty the list.
    expect(list.filteredRows.value).toHaveLength(1);
    expect(list.filtered.value).toBe(false);
  });
});

describe("useHostsList — sorting", () => {
  beforeEach(resetAll);
  afterEach(() => mounted?.unmount());

  const fleet = {
    liveness: live([{ host_name: "live-cool" }, { host_name: "live-hot" }]),
    cpu: values({ "live-cool": 10, "live-hot": 90 }),
    lastSeen: sqlHits([
      { host_name: "gone-long", last_seen: agoUs(120) },
      { host_name: "gone-just", last_seen: agoUs(20) },
      { host_name: "live-cool", last_seen: agoUs(1) },
      { host_name: "live-hot", last_seen: agoUs(2) },
    ]),
  };
  const order = (list: any) => list.filteredRows.value.map((r: any) => r.host_name);

  it("sorts Status as Active first, then the newest silence", async () => {
    const list = await loadFleet(fleet);
    list.sortBy.value = "status";
    list.sortDesc.value = false;
    expect(order(list).slice(2)).toEqual(["gone-just", "gone-long"]);
    list.sortDesc.value = true;
    expect(order(list).slice(0, 2)).toEqual(["gone-long", "gone-just"]);
  });

  it("shows the newest silence first under Inactive, and CPU again after it", async () => {
    const list = await loadFleet(fleet);
    list.statusFilter.value = "INACTIVE";
    expect(order(list)).toEqual(["gone-just", "gone-long"]);
    expect(list.activeSort.value).toEqual({ by: "status", desc: false });
    list.statusFilter.value = "";
    expect(list.activeSort.value).toEqual({ by: "cpu", desc: true });
    expect(order(list)[0]).toBe("live-hot");
  });

  it("sorts OS by the name it shows, not by the label", async () => {
    const list = await loadFleet({
      liveness: live([
        { host_name: "win", os_type: "windows" },
        { host_name: "mac", os_type: "darwin" },
        { host_name: "lin", os_type: "linux" },
        { host_name: "none" },
      ]),
      lastSeen: sqlHits([]),
    });
    list.sortBy.value = "os_type";
    list.sortDesc.value = false;
    expect(order(list)).toEqual(["lin", "mac", "win", "none"]);
  });

  it("never overrides a sort the user chose", async () => {
    const list = await loadFleet(fleet);
    list.sortBy.value = "display_name";
    list.sortDesc.value = true;
    list.statusFilter.value = "INACTIVE";
    expect(order(list)).toEqual(["gone-long", "gone-just"]);
    expect(list.activeSort.value).toEqual({ by: "display_name", desc: true });
  });
});

describe("useHostsList — load trend", () => {
  beforeEach(resetAll);
  afterEach(() => mounted?.unmount());

  const startSec = Math.floor((END - 14 * MINUTE_US) / MINUTE_US) * 60;
  const series = (host_name: string, value: string): TrendSeries => ({
    metric: { host_name },
    values: Array.from({ length: 15 }, (_, i) => [startSec + i * 60, value]),
  });
  const fleet = {
    liveness: live([{ host_name: "vm-1" }]),
    load: values({ "vm-1": 4 }),
    cores: values({ "vm-1": 4 }),
    lastSeen: sqlHits([]),
  };

  it("asks for 15 one-minute points up to the range end, after the table", async () => {
    primeFleet({ ...fleet, trend: [[series("vm-1", "2")]] });
    const answer = fetchStreamMock.getMockImplementation()!;
    let releaseTrend = () => {};
    fetchStreamMock.mockImplementation((payload: any, handlers: any) => {
      if (payload.type === "promql") releaseTrend = () => answer(payload, handlers);
      else answer(payload, handlers);
    });
    const h = withHostsList();
    mounted = h.wrapper;
    // The refresh resolves although the trend never answered.
    await h.list.refresh(refreshArgs);
    expect(h.list.rows.value[0].loadPerCore).toBe(1);
    expect(h.list.trendState.value).toBe("loading");
    expect(callsOf("promql")[0].queryReq).toMatchObject({
      query: expect.stringContaining("last_over_time(system_cpu_load_average_1m{"),
      start_time: END - 14 * MINUTE_US,
      end_time: END,
      step: "60s",
      query_type: "range",
    });
    releaseTrend();
    await flushPromises();
    expect(h.list.trendState.value).toBe("ready");
    expect(h.list.trends.value.get("vm-1")).toMatchObject({ latest: 0.5, peak: 0.5 });
  });

  it("tells a failed Load 15m query from one that holds nothing", async () => {
    const list = await loadFleet({ ...fleet, load: new Error("down") });
    expect(list.loadFailed.value).toBe(true);
    primeFleet({ ...fleet, load: values({}) });
    await list.refresh(refreshArgs);
    expect(list.loadFailed.value).toBe(false);
    primeFleet({ ...fleet, load: new Error("down") });
    await list.refresh(refreshArgs);
    list.reset();
    expect(list.loadFailed.value).toBe(false);
  });

  it("keeps the table when the trend fails", async () => {
    const list = await loadFleet({ ...fleet, trend: new Error("no load 1m") });
    expect(list.trendState.value).toBe("error");
    expect(list.rows.value).toHaveLength(1);
    expect(list.trends.value.size).toBe(0);
  });

  it.each(["refresh", "reset", "unmount"] as const)(
    "cancels a running trend on %s and drops its late answer",
    async (action) => {
      primeFleet({ ...fleet, trend: [[series("vm-1", "2")]] });
      const answer = fetchStreamMock.getMockImplementation()!;
      const late: Array<() => void> = [];
      fetchStreamMock.mockImplementation((payload: any, handlers: any) => {
        if (payload.type === "promql") late.push(() => answer(payload, handlers));
        else answer(payload, handlers);
      });
      const h = withHostsList();
      mounted = h.wrapper;
      await h.list.refresh(refreshArgs);
      const { traceId } = callsOf("promql")[0];
      if (action === "refresh") await h.list.refresh(refreshArgs);
      else if (action === "reset") h.list.reset();
      else h.wrapper.unmount();
      expect(cancelStreamMock).toHaveBeenCalledWith({ trace_id: traceId, org_id: "test-org" });
      late[0]();
      await flushPromises();
      expect(h.list.trends.value.size).toBe(0);
    },
  );

  it("asks for no trend when the list is empty", async () => {
    await loadFleet({ liveness: live([]), lastSeen: sqlHits([]) });
    expect(callsOf("promql")).toHaveLength(0);
  });
});

let orgs = 0;
const LOAD_COLUMNS = ["host_name", "k8s_node_name", "k8s_node_uid", "k8s_cluster"];
const NODE_COLUMNS = ["k8s_cluster", "node", "provider_id"];
const POD_COLUMNS = ["host_name", "k8s_cluster", "k8s_node_name", "k8s_node_uid"];

/** Each case asks for its own org, since the columns are cached per org; an Error is a missing stream. */
const primeColumns = (streams: Record<string, string[] | Error> = {}) => {
  const all: Record<string, string[] | Error> = {
    system_cpu_load_average_15m: LOAD_COLUMNS,
    kube_node_info: NODE_COLUMNS,
    k8s_node_cpu_usage: POD_COLUMNS,
    ...streams,
  };
  schemaMock.mockImplementation((_org: string, name: string) => {
    const columns = all[name];
    return columns instanceof Error
      ? Promise.reject(columns)
      : (Promise.resolve({ data: { schema: columns.map((n) => ({ name: n })) } }) as any);
  });
  return { ...refreshArgs, orgId: `location-${orgs++}` };
};

const NO_VALUES = {
  cpu: vector([]),
  diskUsed: vector([]),
  diskTotal: vector([]),
  load: vector([]),
  cores: vector([]),
  memUtilization: vector([]),
  memUsage: vector([]),
  lastSeen: sqlHits([]),
};

const loadLocated = async (
  overrides: FleetResponses,
  streams?: Record<string, string[] | Error>,
) => {
  const args = primeColumns(streams);
  primeFleet({ ...NO_VALUES, ...overrides });
  const h = withHostsList();
  mounted = h.wrapper;
  await h.list.refresh(args);
  await flushPromises();
  return h.list;
};

const nodeOf = (host_name: string, uid: string, name = "node-a", cluster = "east"): Labels => ({
  host_name,
  k8s_node_uid: uid,
  k8s_node_name: name,
  k8s_cluster: cluster,
});

const nodeInfo = (provider_id: string, last_seen = agoUs(0), over: object = {}) => ({
  k8s_cluster: "east",
  node: "node-a",
  provider_id,
  last_seen,
  ...over,
});

describe("useHostsList — cloud", () => {
  beforeEach(resetAll);
  afterEach(() => mounted?.unmount());

  it("reads the host's own cloud label, with its size, region and instance", async () => {
    const list = await loadLocated({
      liveness: live([
        {
          host_name: "vm-1",
          cloud_provider: "aws",
          cloud_region: "us-east-2",
          host_type: "t3.medium",
          host_id: "i-0a1b",
        },
        { host_name: "vm-2", cloud_provider: "azure", azure_vm_size: "Standard_D2s_v3" },
        { host_name: "vm-3", cloud_provider: "acme" },
      ]),
    });
    expect(rowByName(list, "vm-1")).toMatchObject({
      cloud: "aws",
      region: "us-east-2",
      machineSize: "t3.medium",
      instanceId: "i-0a1b",
      kubernetes: false,
    });
    expect(rowByName(list, "vm-2")).toMatchObject({
      cloud: "azure",
      machineSize: "Standard_D2s_v3",
    });
    expect(rowByName(list, "vm-3").cloud).toBe("acme");
  });

  it("takes a silent host's cloud from last-seen", async () => {
    const list = await loadLocated({
      liveness: live([]),
      lastSeen: sqlHits([
        { host_name: "vm-1", last_seen: agoUs(60), cloud_provider: "gcp", cloud_region: "west" },
      ]),
    });
    expect(list.rows.value[0]).toMatchObject({ cloud: "gcp", region: "west" });
  });

  it("claims no size, region or instance for a host without a cloud label of its own", async () => {
    // On a plain machine host_id is the machine id of its operating system.
    const list = await loadLocated({
      liveness: live([
        { host_name: "rack", host_id: "os-machine-id", host_type: "x", cloud_region: "y" },
        { ...nodeOf("pod-a", "uid-1"), host_id: "os-machine-id" },
      ]),
      nodeInfo: [[nodeInfo("aws:///us-east-2c/i-1")]],
    });
    const nothing = { machineSize: null, region: null, instanceId: null };
    expect(rowByName(list, "rack")).toMatchObject({ cloud: null, ...nothing });
    expect(rowByName(list, "pod-a")).toMatchObject({ cloud: "aws", ...nothing });
  });

  const osOnly = { host_id: "os-machine-id", host_type: "x", cloud_region: "y" };
  const ec2 = { cloud_provider: "aws", host_id: "i-0a1b" };
  const uid = { k8s_node_uid: "uid-1" };
  it.each([
    ["one host", { host_name: "vm-1" }, { host_name: "vm-1" }],
    ["two pods of one machine", { host_name: "a", ...uid }, { host_name: "b", ...uid }],
    ["a pod with and without its machine id", { host_name: "a" }, { host_name: "a", ...uid }],
  ])("reads size, region and instance only beside a cloud label: %s", async (_label, a, b) => {
    for (const [first, second] of [
      [osOnly, ec2],
      [ec2, osOnly],
    ]) {
      const sets = [
        { ...a, ...first },
        { ...b, ...second },
      ];
      for (const labels of [sets, [...sets].reverse()]) {
        const list = await loadLocated({ liveness: live(labels) });
        expect(list.rows.value).toHaveLength(1);
        expect(list.rows.value[0]).toMatchObject({
          cloud: "aws",
          instanceId: "i-0a1b",
          machineSize: null,
          region: null,
        });
        mounted?.unmount();
      }
    }
  });

  it.each([
    ["aws:///us-east-2c/i-0", "aws"],
    ["gce://project/us-central1-a/gke-1", "gcp"],
    ["azure:///subscriptions/1", "azure"],
    ["k3s://factory-1", null],
    ["ocid1.instance.oc1", null],
    ["", null],
  ])("reads provider id %j as %j", async (providerId, cloud) => {
    const list = await loadLocated({
      liveness: live([nodeOf("pod-a", "uid-1")]),
      nodeInfo: [[nodeInfo(providerId)]],
    });
    expect(list.rows.value[0]).toMatchObject({ cloud, kubernetes: true });
  });

  it("prefers the host's own label over its node's provider id", async () => {
    const list = await loadLocated({
      liveness: live([{ ...nodeOf("pod-a", "uid-1"), cloud_provider: "azure" }]),
      nodeInfo: [[nodeInfo("aws:///us-east-2c/i-1")]],
    });
    expect(list.rows.value[0].cloud).toBe("azure");
  });

  it("uses the newest provider id of a reused node name, skipping empty ones", async () => {
    const list = await loadLocated({
      liveness: live([nodeOf("pod-a", "uid-1")]),
      nodeInfo: [
        [nodeInfo("aws:///a/i-1", agoUs(60)), nodeInfo("gce://p/z/n", agoUs(5)), nodeInfo("")],
      ],
    });
    expect(list.rows.value[0].cloud).toBe("gcp");
  });

  it("matches a node by its cluster and its name, in either cluster spelling", async () => {
    const list = await loadLocated(
      {
        liveness: live([
          nodeOf("pod-a", "uid-1", "node-a", "east"),
          nodeOf("pod-b", "uid-2", "node-a", "west"),
          { host_name: "pod-c", k8s_node_uid: "uid-3", k8s_node_name: "node-a" },
        ]),
        nodeInfo: [
          [
            {
              k8s_cluster_name: "west",
              node: "node-a",
              provider_id: "azure:///x",
              last_seen: agoUs(0),
            },
          ],
        ],
      },
      { kube_node_info: ["k8s_cluster_name", "node", "provider_id"] },
    );
    expect(list.rows.value.map((r) => r.cloud)).toEqual([null, "azure", null]);
    expect(sqlCalls("kube_node_info")[0].sql).toContain("GROUP BY k8s_cluster_name, node");
  });

  it("never reads the platform label as Kubernetes", async () => {
    const list = await loadLocated({
      liveness: live([
        { host_name: "oci", cloud_provider: "oracle_cloud", cloud_platform: "oracle_cloud_oke" },
      ]),
    });
    expect(list.rows.value[0]).toMatchObject({ cloud: "oracle_cloud", kubernetes: false });
  });

  it("takes a cluster name alone as Kubernetes", async () => {
    const list = await loadLocated({
      liveness: live([{ host_name: "pod-a", k8s_cluster_name: "east" }]),
    });
    expect(list.rows.value[0].kubernetes).toBe(true);
  });
});

describe("useHostsList — the node's provider id query", () => {
  beforeEach(resetAll);
  afterEach(() => mounted?.unmount());

  const node = { liveness: live([nodeOf("pod-a", "uid-1")]) };

  it("covers the selected range, beside the list's own queries", async () => {
    await loadLocated(node);
    expect(sqlCalls("kube_node_info")).toEqual([
      expect.objectContaining({ start_time: PICKER.start, end_time: PICKER.end }),
    ]);
  });

  it("is never asked where the load stream has no cluster column", async () => {
    await loadLocated(node, { system_cpu_load_average_15m: ["host_name", "k8s_node_name"] });
    expect(sqlCalls("kube_node_info")).toEqual([]);
    expect(schemaMock.mock.calls.map(([, name]) => name)).not.toContain("kube_node_info");
  });

  it("is asked where the load stream has no node name, which the pod lookup can supply", async () => {
    const list = await loadLocated(
      {
        liveness: live([{ host_name: "pod-x", k8s_cluster: "east" }]),
        nodeInfo: [[nodeInfo("aws:///a/i-1")]],
        podNodes: [[{ host_name: "pod-x", k8s_cluster: "east", k8s_node_name: "node-a" }]],
      },
      { system_cpu_load_average_15m: ["host_name", "k8s_cluster"] },
    );
    expect(list.rows.value[0]).toMatchObject({ display_name: "node-a", cloud: "aws" });
  });

  it.each(["k8s_cluster", "node", "provider_id"])(
    "is not sent where its stream lacks %s, which would fail it",
    async (column) => {
      const list = await loadLocated(node, {
        kube_node_info: NODE_COLUMNS.filter((name) => name !== column),
      });
      expect(sqlCalls("kube_node_info")).toEqual([]);
      expect(list.rows.value[0].cloud).toBeNull();
    },
  );

  it.each([
    ["the query fails", { nodeInfo: new Error("down") }, {}],
    ["its stream is missing", {}, { kube_node_info: new Error("404") }],
  ])("leaves the list and its banners as they are when %s", async (_label, over, streams) => {
    const list = await loadLocated({ ...node, ...over }, streams);
    expect(list.rows.value).toHaveLength(1);
    expect(list.rows.value[0]).toMatchObject({ cloud: null, kubernetes: true });
    expect(Object.values(list.banners.value)).toEqual([false, false, false, false]);
    expect(list.pageError.value).toBeNull();
  });

  it("keeps a refused read of its optional stream out of the page's access notices", async () => {
    await loadLocated(node);
    const config = (stream: string) =>
      schemaMock.mock.calls.find(([, name]) => name === stream)![3];
    expect(config("kube_node_info")).toEqual({ silentForbidden: true });
    expect(config("system_cpu_load_average_15m")).toBeUndefined();
  });

  it("never saves the page from its error when it alone answers", async () => {
    const down = new Error("down");
    const failed = Object.fromEntries(
      [...Object.keys(NO_VALUES), "liveness"].map((key) => [key, down]),
    );
    const list = await loadLocated({ ...failed, nodeInfo: [[nodeInfo("aws:///a/i-1")]] });
    expect(list.pageError.value).toBe("down");
    expect(list.rows.value).toEqual([]);
  });
});

describe("useHostsList — a pod that lost its machine id", () => {
  beforeEach(resetAll);
  afterEach(() => mounted?.unmount());

  const lost = (host_name: string, over: Labels = {}): Labels => ({
    host_name,
    k8s_node_name: "node-a",
    k8s_cluster: "east",
    ...over,
  });

  it("joins the machine with its cluster and node name, and keeps that machine's id", async () => {
    const list = await loadLocated({
      liveness: live([lost("pod-new")]),
      cpu: values({ "pod-new": 20 }),
      lastSeen: sqlHits([
        { ...nodeOf("pod-old", "uid-1"), host_name: "pod-old", last_seen: agoUs(60) },
      ]),
    });
    expect(list.rows.value).toHaveLength(1);
    expect(list.rows.value[0]).toMatchObject({
      rowKey: "uid-1",
      k8s_node_uid: "uid-1",
      host_name: "pod-new",
      cpu: 20,
    });
    expect(list.rows.value[0].hostNames.map((p) => p.host_name)).toEqual(["pod-new", "pod-old"]);
  });

  it("joins the live machine of a reused node name, else the newest", async () => {
    const dead = (uid: string, minutes: number) => ({
      ...nodeOf(`pod-${uid}`, uid),
      host_name: `pod-${uid}`,
      last_seen: agoUs(minutes),
    });
    const lastSeen = sqlHits([
      { ...lost("pod-x"), host_name: "pod-x", last_seen: agoUs(90) },
      dead("uid-1", 60),
      dead("uid-2", 30),
    ]);
    const machineOf = (list: any) =>
      list.rows.value.find((r: any) => r.hostNames.some((p: any) => p.host_name === "pod-x"))
        .rowKey;
    const newest = await loadLocated({ liveness: live([]), lastSeen });
    expect(machineOf(newest)).toBe("uid-2");
    mounted.unmount();
    const alive = await loadLocated({ liveness: live([nodeOf("pod-uid-1", "uid-1")]), lastSeen });
    expect(machineOf(alive)).toBe("uid-1");
  });

  it.each([
    ["it has no cluster", { host_name: "pod-x", k8s_node_name: "node-a" }],
    ["its cluster is another one", lost("pod-x", { k8s_cluster: "west" })],
    ["no machine has that node name", lost("pod-x", { k8s_node_name: "node-b" })],
  ])("stays on its own row when %s", async (_label, labels) => {
    const list = await loadLocated({ liveness: live([nodeOf("pod-a", "uid-1"), labels]) });
    expect(list.rows.value.map((r) => [r.rowKey, r.k8s_node_uid])).toEqual([
      ["uid-1", "uid-1"],
      ["pod-x", null],
    ]);
  });
});

describe("useHostsList — looking up a missing node name", () => {
  beforeEach(resetAll);
  afterEach(() => mounted?.unmount());

  const nameless = { host_name: "pod-x", k8s_cluster: "east" };
  const answer = { k8s_cluster: "east", k8s_node_name: "node-a", host_name: "pod-x" };
  const startSec = Math.floor((END - 14 * MINUTE_US) / MINUTE_US) * 60;
  const trend = [
    [
      {
        metric: { host_name: "pod-x" },
        values: Array.from({ length: 15 }, (_, i) => [startSec + i * 60, "2"]) as any,
      },
    ],
  ];
  const fleet = {
    liveness: live([nameless]),
    lastSeen: sqlHits([
      { ...nodeOf("pod-old", "uid-1"), host_name: "pod-old", last_seen: agoUs(60) },
    ]),
    load: values({ "pod-x": 4 }),
    cores: values({ "pod-x": 4 }),
    nodeInfo: [[nodeInfo("azure:///x")]],
    podNodes: [[{ ...answer, last_seen: agoUs(0) }]],
    trend,
  };

  /** Loads the list while the lookup is held back, and hands out its release. */
  const holdLookup = async (over: FleetResponses = {}) => {
    const args = primeColumns();
    primeFleet({ ...NO_VALUES, ...fleet, ...over });
    const reply = fetchStreamMock.getMockImplementation()!;
    let release = () => {};
    fetchStreamMock.mockImplementation((payload: any, handlers: any) => {
      if (payload.type === "search" && sqlOf(payload).includes("k8s_node_cpu_usage"))
        release = () => reply(payload, handlers);
      else reply(payload, handlers);
    });
    const h = withHostsList();
    mounted = h.wrapper;
    await h.list.refresh(args);
    await flushPromises();
    return { ...h, args, release: () => release() };
  };

  it("shows the list first, then fills in the name, the cloud and the machine", async () => {
    const { list, release } = await holdLookup();
    expect(rowByName(list, "pod-x")).toMatchObject({
      rowKey: "pod-x",
      display_name: "pod-x",
      cloud: null,
      kubernetes: true,
    });
    release();
    await flushPromises();
    expect(list.rows.value).toHaveLength(1);
    expect(list.rows.value[0]).toMatchObject({
      rowKey: "uid-1",
      host_name: "pod-x",
      display_name: "node-a",
      cloud: "azure",
      load: 4,
    });
  });

  it("keeps the load trend of a row whose key the fill-in changes", async () => {
    const { list, release } = await holdLookup();
    expect(list.trends.value.get("pod-x")).toMatchObject({ latest: 0.5 });
    release();
    await flushPromises();
    expect(list.trends.value.get("uid-1")).toMatchObject({ latest: 0.5 });
    expect(list.trendState.value).toBe("ready");
  });

  it("asks over the same range and only for the pods without a node name", async () => {
    await loadLocated({
      ...fleet,
      liveness: live([nameless, nodeOf("pod-a", "uid-1"), { host_name: "vm-1" }]),
    });
    const [query, ...others] = sqlCalls("k8s_node_cpu_usage");
    expect(others).toEqual([]);
    expect(query).toMatchObject({ start_time: PICKER.start, end_time: PICKER.end });
    expect(query.sql).toContain("host_name IN ('pod-x')");
  });

  it("asks nothing when every Kubernetes row has its node name", async () => {
    await loadLocated({ liveness: live([nodeOf("pod-a", "uid-1"), { host_name: "vm-1" }]) });
    expect(sqlCalls("k8s_node_cpu_usage")).toEqual([]);
    expect(schemaMock.mock.calls.map(([, name]) => name)).not.toContain("k8s_node_cpu_usage");
  });

  it("uses the newest node a pod was seen on", async () => {
    const list = await loadLocated({
      ...fleet,
      podNodes: [
        [
          { ...answer, k8s_node_name: "node-old", last_seen: agoUs(60) },
          { ...answer, last_seen: agoUs(0) },
        ],
      ],
    });
    expect(list.rows.value[0].display_name).toBe("node-a");
  });

  it("makes one row of two pods without a machine id when the lookup knows it", async () => {
    const found = (host_name: string) => ({ ...answer, host_name, k8s_node_uid: "uid-7" });
    const list = await loadLocated({
      liveness: live([nameless, { ...nameless, host_name: "pod-y" }]),
      podNodes: [[found("pod-x"), found("pod-y")]],
    });
    expect(list.rows.value).toHaveLength(1);
    expect(list.rows.value[0]).toMatchObject({ rowKey: "uid-7", k8s_node_uid: "uid-7" });
    expect(list.rows.value[0].hostNames).toHaveLength(2);
  });

  it("joins the machine the lookup names, not the live one of a reused node name", async () => {
    const list = await loadLocated({
      liveness: live([nodeOf("pod-new", "uid-2")]),
      lastSeen: sqlHits([
        { ...nodeOf("pod-old", "uid-1"), host_name: "pod-old", last_seen: agoUs(60) },
        { ...nameless, last_seen: agoUs(50) },
      ]),
      podNodes: [[{ ...answer, k8s_node_uid: "uid-1", last_seen: agoUs(50) }]],
    });
    const old = list.rows.value.find((r) => r.rowKey === "uid-1")!;
    expect(old.hostNames.map((p) => p.host_name)).toEqual(["pod-x", "pod-old"]);
  });

  it.each([
    ["cluster", nameless, { k8s_cluster: "west" }],
    ["machine id", { ...nameless, k8s_node_uid: "uid-1" }, { k8s_node_uid: "uid-2" }],
  ])("skips an answer for a pod of the same name with another %s", async (_label, pod, other) => {
    const elsewhere = { ...answer, ...other, k8s_node_name: "node-z", last_seen: agoUs(0) };
    const fleetOf = { liveness: live([pod]) };
    const alone = await loadLocated({ ...fleetOf, podNodes: [[elsewhere]] });
    expect(alone.rows.value[0]).toMatchObject({ rowKey: pod.k8s_node_uid ?? "pod-x" });
    expect(alone.rows.value[0].k8s_node_name).toBeNull();
    mounted.unmount();
    const both = await loadLocated({
      ...fleetOf,
      podNodes: [[elsewhere, { ...answer, last_seen: agoUs(5) }]],
    });
    expect(both.rows.value[0].k8s_node_name).toBe("node-a");
  });

  it("asks for 500 pods at most, the live ones first, then by name", async () => {
    await loadLocated({
      liveness: live(["live-b", "live-a"].map((host_name) => ({ ...nameless, host_name }))),
      // Later names are newer, so an order by age would ask for the other end of the list.
      lastSeen: sqlHits([
        { ...nameless, host_name: "live-a", last_seen: agoUs(2) },
        { ...nameless, host_name: "live-b", last_seen: agoUs(1) },
        ...Array.from({ length: 600 }, (_, i) => ({
          ...nameless,
          host_name: `gone-${100 + i}`,
          last_seen: agoUs(700 - i),
        })),
      ]),
    });
    const names = /IN \((.*?)\)/.exec(sqlCalls("k8s_node_cpu_usage")[0].sql)![1].split(",");
    expect(names).toHaveLength(500);
    expect(names.slice(0, 3)).toEqual(["'live-a'", "'live-b'", "'gone-100'"]);
    expect(names.at(-1)).toBe("'gone-597'");
  });

  it.each([
    ["fails", { podNodes: new Error("down") }, {}],
    ["has no stream", {}, { k8s_node_cpu_usage: new Error("404") }],
    ["has no node name column", {}, { k8s_node_cpu_usage: ["host_name"] }],
  ])("leaves the list as it was when the lookup %s", async (_label, over, streams) => {
    const list = await loadLocated({ ...fleet, ...over }, streams);
    expect(list.rows.value.map((r) => r.rowKey)).toEqual(["pod-x", "uid-1"]);
    expect(Object.values(list.banners.value)).toEqual([false, false, false, false]);
    expect(list.pageError.value).toBeNull();
    expect(list.trends.value.has("pod-x")).toBe(true);
  });

  it.each(["refresh", "reset"] as const)("drops its answer after a %s", async (action) => {
    const { list, args, release } = await holdLookup();
    primeFleet({ ...NO_VALUES, liveness: live([{ host_name: "vm-9" }]) });
    if (action === "refresh") await list.refresh(args);
    else list.reset();
    release();
    await flushPromises();
    expect(list.rows.value.map((r) => r.rowKey)).toEqual(action === "refresh" ? ["vm-9"] : []);
  });
});

describe("useHostsList — the late answers", () => {
  beforeEach(resetAll);
  afterEach(() => mounted?.unmount());

  const CLOUDS = "kube_node_info";
  const NODES = "k8s_node_cpu_usage";
  const pod = { host_name: "pod-x", k8s_cluster: "east" };
  const fleet = {
    ...NO_VALUES,
    liveness: live([pod, nodeOf("pod-b", "uid-b", "node-b")]),
    nodeInfo: [
      [nodeInfo("aws:///a/i-1"), nodeInfo("gce://p/z/n", agoUs(0), { node: "node-b" })],
    ] as any,
    podNodes: [[{ ...pod, k8s_node_name: "node-a", last_seen: agoUs(0) }]] as any,
  };

  /** Holds back both late queries of the primed fleet until released by stream name. */
  const hold = () => {
    const reply = fetchStreamMock.getMockImplementation()!;
    const held: Record<string, () => void> = {};
    fetchStreamMock.mockImplementation((payload: any, handlers: any) => {
      const name =
        payload.type === "search" && [CLOUDS, NODES].find((n) => sqlOf(payload).includes(n));
      if (name) held[name] = () => reply(payload, handlers);
      else reply(payload, handlers);
    });
    return async (name: string) => {
      held[name]();
      await flushPromises();
    };
  };

  const start = async (held: boolean) => {
    const args = primeColumns();
    primeFleet(fleet);
    const release = held ? hold() : async () => {};
    const h = withHostsList();
    mounted = h.wrapper;
    void h.list.refresh(args);
    await flushPromises();
    return { ...h, args, release };
  };

  const shown = (list: any) =>
    Object.fromEntries(list.rows.value.map((r: any) => [r.host_name, [r.display_name, r.cloud]]));
  const FULL = { "pod-x": ["node-a", "aws"], "pod-b": ["node-b", "gcp"] };
  const BARE = { "pod-x": ["pod-x", null], "pod-b": ["node-b", null] };

  it.each([
    [CLOUDS, NODES, { "pod-x": ["pod-x", null], "pod-b": ["node-b", "gcp"] }],
    [NODES, CLOUDS, { "pod-x": ["node-a", null], "pod-b": ["node-b", null] }],
  ])("shows the list without them, then keeps both when %s lands first", async (a, b, between) => {
    const { list, release } = await start(true);
    expect(shown(list)).toEqual(BARE);
    await release(a);
    expect(shown(list)).toEqual(between);
    await release(b);
    expect(shown(list)).toEqual(FULL);
  });

  it.each(["refresh", "org switch", "reset", "unmount"] as const)(
    "drops both after a newer %s",
    async (action) => {
      const { list, args, release, wrapper } = await start(true);
      primeFleet({ ...fleet, nodeInfo: [[]], podNodes: [[]] });
      if (action === "refresh") await list.refresh(args);
      else if (action === "org switch") await list.refresh(primeColumns());
      else if (action === "reset") list.reset();
      else wrapper.unmount();
      await release(CLOUDS);
      await release(NODES);
      expect(shown(list)).toEqual(action === "reset" ? {} : BARE);
    },
  );

  it("keeps the names and clouds of the last refresh until the new ones land", async () => {
    const { list, args } = await start(false);
    expect(shown(list)).toEqual(FULL);
    primeFleet({
      ...fleet,
      nodeInfo: [[nodeInfo("azure:///x", agoUs(0), { node: "node-c" })]],
      podNodes: [[{ ...pod, k8s_node_name: "node-c", last_seen: agoUs(0) }]],
    });
    const release = hold();
    await list.refresh(args);
    await flushPromises();
    expect(shown(list)).toEqual(FULL);
    // A pod named only by the last lookup is asked for again, or its name could never change.
    await release(NODES);
    await release(CLOUDS);
    expect(shown(list)).toEqual({ "pod-x": ["node-c", "azure"], "pod-b": ["node-b", null] });
  });

  it("keeps the last answers when the new reads fail, without a notice", async () => {
    const { list, args } = await start(false);
    primeFleet({ ...fleet, nodeInfo: new Error("down"), podNodes: new Error("down") });
    await list.refresh(args);
    await flushPromises();
    expect(shown(list)).toEqual(FULL);
    expect(Object.values(list.banners.value)).toEqual([false, false, false, false]);
    expect(list.pageError.value).toBeNull();
  });

  /** 60 nodes on one cloud, opened from a link to page 2 of a filter that needs the late answers. */
  const openPage2 = async (over: FleetResponses = {}, pick = { cloud: ["aws"], name: "" }) => {
    const args = primeColumns();
    const names = Array.from({ length: 60 }, (_, i) => `n-${i}`);
    primeFleet({
      ...NO_VALUES,
      liveness: live(names.map((n) => nodeOf(`pod-${n}`, `uid-${n}`, n))),
      nodeInfo: [names.map((node) => nodeInfo("aws:///a/i-1", agoUs(0), { node }))],
      ...over,
    });
    const release = hold();
    const h = withHostsList();
    mounted = h.wrapper;
    h.list.page.value = 2;
    h.list.cloudFilter.value = pick.cloud;
    h.list.nameFilter.value = pick.name;
    await h.list.refresh(args);
    await flushPromises();
    return { ...h, args, release };
  };

  it("keeps the page of a cloud link until the clouds land", async () => {
    const { list, release } = await openPage2();
    expect([list.fleetSize.value, list.filteredRows.value.length]).toEqual([60, 0]);
    expect([list.page.value, list.settling.value]).toEqual([2, true]);
    await release(CLOUDS);
    expect([list.page.value, list.settling.value]).toEqual([2, false]);
    expect(list.pagedRows.value).toHaveLength(10);
  });

  it("keeps the page of a link to a name until the pod lookup lands too", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pods = Array.from({ length: 60 }, (_, i) => ({ ...pod, host_name: `pod-${i}` }));
      const { list, release } = await openPage2(
        {
          liveness: live(pods),
          podNodes: [pods.map((p, i) => ({ ...p, k8s_node_name: `n-${i}`, last_seen: agoUs(0) }))],
        },
        { cloud: [], name: "n-" },
      );
      vi.advanceTimersByTime(300);
      await release(CLOUDS);
      expect(list.filteredRows.value).toHaveLength(0);
      expect([list.page.value, list.settling.value]).toEqual([2, true]);
      await release(NODES);
      expect([list.page.value, list.settling.value]).toEqual([2, false]);
      expect(list.pagedRows.value).toHaveLength(10);
    } finally {
      vi.useRealTimers();
    }
  });

  it("clamps the page once a failed read settles", async () => {
    const { list, release } = await openPage2({ nodeInfo: new Error("down") });
    expect(list.page.value).toBe(2);
    await release(CLOUDS);
    expect([list.page.value, list.settling.value]).toEqual([1, false]);
  });

  it("settles at once when no late read has anything to ask", async () => {
    const list = await loadFleet({
      liveness: live([{ host_name: "vm-1" }]),
      lastSeen: sqlHits([]),
    });
    expect(list.settling.value).toBe(false);
  });

  it("settles when every query of the list failed, though the clouds are still out", async () => {
    const down = new Error("down");
    const failed = Object.fromEntries(
      [...Object.keys(NO_VALUES), "liveness"].map((key) => [key, down]),
    );
    const { list } = await openPage2(failed);
    expect(list.pageError.value).toBe("down");
    expect(list.settling.value).toBe(false);
  });

  it("stays unsettled when only a replaced refresh settles, until a reset", async () => {
    const { list, args, release: releaseOld } = await openPage2();
    const release = hold();
    void list.refresh(args);
    await flushPromises();
    await releaseOld(CLOUDS);
    expect([list.page.value, list.settling.value]).toEqual([2, true]);
    list.reset();
    expect(list.settling.value).toBe(false);
    await release(CLOUDS);
    expect(list.settling.value).toBe(false);
  });

  it("settles once per org: a refresh of the same one is not a first load", async () => {
    const { list, args } = await start(false);
    expect(list.settling.value).toBe(false);
    const release = hold();
    await list.refresh(args);
    expect(list.settling.value).toBe(false);
    await release(CLOUDS);
    void list.refresh(primeColumns());
    expect(list.settling.value).toBe(true);
  });

  it("stays unsettled through a replaced first load until the newer one settles", async () => {
    const { list, args, release: releaseOld } = await start(true);
    primeFleet(fleet);
    const release = hold();
    await list.refresh(args);
    await releaseOld(CLOUDS);
    await releaseOld(NODES);
    expect(list.settling.value).toBe(true);
    await release(CLOUDS);
    await release(NODES);
    expect(list.settling.value).toBe(false);
  });

  it("counts a retry after a whole-list failure as a first load", async () => {
    const { list, args } = await start(false);
    const down = new Error("down");
    primeFleet(Object.fromEntries(Object.keys(fleet).map((key) => [key, down])));
    await list.refresh(args);
    expect([list.pageError.value, list.settling.value]).toEqual(["down", false]);
    primeFleet(fleet);
    const release = hold();
    await list.refresh(args);
    await flushPromises();
    expect(list.settling.value).toBe(true);
    await release(CLOUDS);
    await release(NODES);
    expect(list.settling.value).toBe(false);
  });

  it("calls a Kubernetes node's cloud not reported only once the clouds have settled", async () => {
    const args = primeColumns();
    primeFleet({
      ...NO_VALUES,
      liveness: live([
        nodeOf("pod-a", "uid-a", "node-a"),
        nodeOf("pod-b", "uid-b", "node-b"),
        { host_name: "rack" },
      ]),
      nodeInfo: [[nodeInfo("aws:///a/i-1")]],
    });
    const release = hold();
    const h = withHostsList();
    mounted = h.wrapper;
    h.list.cloudFilter.value = ["not-reported"];
    await h.list.refresh(args);
    await flushPromises();
    const seen = () => [
      h.list.filteredRows.value.map((r) => r.host_name).sort(),
      h.list.facets.value.cloud.options,
    ];
    expect(seen()).toEqual([["rack"], [{ value: "not-reported", count: 1 }]]);
    await release(CLOUDS);
    expect(seen()).toEqual([
      ["pod-b", "rack"],
      [
        { value: "aws", count: 1 },
        { value: "not-reported", count: 2 },
      ],
    ]);
  });

  it.each(["reset", "org switch"])("forgets the last answers on a %s", async (action) => {
    const { list, args } = await start(false);
    if (action === "reset") list.reset();
    const next = action === "reset" ? args : primeColumns();
    hold();
    await list.refresh(next);
    await flushPromises();
    expect(shown(list)).toEqual(BARE);
  });
});
