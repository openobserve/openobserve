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

// The Hosts-list query constants (design 4.8/§6) — scale-critical shapes pinned as exported strings.

import { describe, it, expect } from "vitest";
import * as hostsQueries from "./hostsQueries";
import {
  HOSTS_LIVENESS_QUERY,
  HOSTS_OPTIONAL_COLUMNS,
  hostsLastSeenSql,
  hostSeenSql,
  nodeCloudsSql,
  podNodesSql,
  HOSTS_CPU_QUERY,
  HOSTS_MEMORY_UTILIZATION_QUERY,
  HOSTS_MEMORY_USAGE_QUERY,
  HOSTS_MEMORY_STATES,
  HOSTS_DISK_USED_QUERY,
  HOSTS_DISK_TOTAL_QUERY,
  HOSTS_LOAD_QUERY,
  HOSTS_LOAD_TREND_QUERY,
  HOSTS_CORES_QUERY,
  HOSTS_PRODUCER_GUARD,
  HOSTS_PRODUCER_GUARD_SQL,
} from "./hostsQueries";

// Stated literally, NOT interpolated from the constant: interpolating makes the
// assertion tautological and a typo'd label name would pass.
const GUARD = 'instrumentation_library_name!~".*instrumentation.system_metrics.*"';

const PROMQL_CONSTANTS = [
  HOSTS_LIVENESS_QUERY,
  HOSTS_CPU_QUERY,
  HOSTS_MEMORY_UTILIZATION_QUERY,
  HOSTS_MEMORY_USAGE_QUERY,
  HOSTS_DISK_USED_QUERY,
  HOSTS_DISK_TOTAL_QUERY,
  HOSTS_LOAD_QUERY,
  HOSTS_LOAD_TREND_QUERY,
  HOSTS_CORES_QUERY,
];

// The two memory queries deliberately return per-state series for client-side reduction.
const AGGREGATED_CONSTANTS = [
  HOSTS_LIVENESS_QUERY,
  HOSTS_CPU_QUERY,
  HOSTS_DISK_USED_QUERY,
  HOSTS_DISK_TOTAL_QUERY,
  HOSTS_LOAD_QUERY,
  HOSTS_LOAD_TREND_QUERY,
  HOSTS_CORES_QUERY,
];

const HOSTS_LAST_SEEN_SQL = hostsLastSeenSql(
  new Set(["host_name", "instrumentation_library_name", ...HOSTS_OPTIONAL_COLUMNS]),
);

describe("hostsQueries — liveness & last-seen ride the 1-series-per-host load stream", () => {
  it("liveness counts last_over_time over system_cpu_load_average_15m, by pod and machine", () => {
    expect(HOSTS_LIVENESS_QUERY).toBe(
      "count by (host_name, os_type, k8s_node_name, k8s_node_uid, k8s_cluster, k8s_cluster_name, cloud_provider, cloud_region, host_type, azure_vm_size, host_id) (last_over_time(system_cpu_load_average_15m{" +
        GUARD +
        "}[10m]))",
    );
  });

  it("last-seen names an optional column only where the stream has it", () => {
    expect(HOSTS_LAST_SEEN_SQL).toContain(
      "GROUP BY host_name, k8s_node_name, k8s_node_uid, k8s_cluster, k8s_cluster_name, os_type, cloud_provider, cloud_region, host_type, azure_vm_size, host_id",
    );
    expect(hostsLastSeenSql(new Set(["host_name", "os_type"]))).toMatch(
      /^SELECT host_name, os_type, min.* GROUP BY host_name, os_type$/,
    );
    expect(hostsLastSeenSql(new Set())).toMatch(/^SELECT host_name, min.* GROUP BY host_name$/);
  });

  it("the machine lookup escapes the pod name it was given", () => {
    const sql = hostSeenSql("a' OR '1'='1", new Set(["k8s_node_uid"]));
    expect(sql).toContain("host_name = 'a'' OR ''1''=''1'");
    expect(sql).toMatch(/GROUP BY host_name, k8s_node_uid$/);
  });

  it("the machine lookup finds a pod that never reported a machine id", () => {
    expect(hostSeenSql("vm-1", new Set(["k8s_node_uid"]))).not.toContain(
      "k8s_node_uid IS NOT NULL",
    );
    // Grouped even without the column: an ungrouped max answers one empty row for no data.
    expect(hostSeenSql("vm-1", new Set())).toMatch(/^SELECT host_name, max.* GROUP BY host_name$/);
  });

  it("last-seen is SQL max(_timestamp) grouped by host over the same load stream", () => {
    expect(HOSTS_LAST_SEEN_SQL).toContain("max(_timestamp)");
    expect(HOSTS_LAST_SEEN_SQL).toContain('FROM "system_cpu_load_average_15m"');
    expect(HOSTS_LAST_SEEN_SQL).toContain("GROUP BY host_name");
  });

  it("reads the first and last sample in one statement", () => {
    expect(HOSTS_LAST_SEEN_SQL).toContain("min(_timestamp) AS first_seen");
    expect(HOSTS_LAST_SEEN_SQL.match(/SELECT/gi)).toHaveLength(1);
  });

  it("never keys liveness or last-seen on system_cpu_time (per-state × per-CPU blowup)", () => {
    expect(HOSTS_LIVENESS_QUERY).not.toContain("system_cpu_time");
    expect(HOSTS_LAST_SEEN_SQL).not.toContain("system_cpu_time");
  });

  it("system_cpu_time appears ONLY where its per-cpu fan-out is the point", () => {
    // Cores COUNTS that fan-out; everything else must avoid the row blowup.
    const allowed = new Set(["HOSTS_CPU_QUERY", "HOSTS_CORES_QUERY"]);
    const allStringExports = Object.entries(hostsQueries).filter(
      ([, v]) => typeof v === "string",
    ) as Array<[string, string]>;
    for (const [name, value] of allStringExports) {
      if (allowed.has(name)) continue;
      expect(value, name).not.toContain("system_cpu_time");
    }
    expect(HOSTS_CPU_QUERY).toContain("system_cpu_time");
  });
});

describe("hostsQueries — utilization shapes", () => {
  it("CPU is the idle-to-total ratio, correct with or without the per-core cpu label", () => {
    expect(HOSTS_CPU_QUERY).toBe(
      '100 * (1 - sum by (host_name)(irate(system_cpu_time{state="idle",' +
        GUARD +
        "}[5m])) / sum by (host_name)(irate(system_cpu_time{" +
        GUARD +
        "}[5m])))",
    );
    expect(HOSTS_CPU_QUERY).not.toContain("avg");
  });

  // The collector computes every state as ratio(state, MemTotal) against ONE
  // authoritative MemTotal, so no sum of states reconstructs it.
  it("memory % comes from OTel's own utilization gauge, not a reconstructed total", () => {
    expect(HOSTS_MEMORY_UTILIZATION_QUERY).toBe("system_memory_utilization{" + GUARD + "}");
    // Unaggregated: the client needs every state to derive MemTotal and the fallback.
    expect(HOSTS_MEMORY_UTILIZATION_QUERY).not.toContain("sum by");
    expect(HOSTS_MEMORY_UTILIZATION_QUERY).not.toContain("/");
  });

  // system.memory.utilization is `enabled: false` upstream, so a stock collector
  // emits only usage and the column would go blank without this second query.
  it("fetches the always-on usage bytes too, for the fallback and the byte tooltip", () => {
    expect(HOSTS_MEMORY_USAGE_QUERY).toBe("system_memory_usage{" + GUARD + "}");
    expect(HOSTS_MEMORY_USAGE_QUERY).not.toContain("/");
  });

  it("constrains neither memory query by state, so every state reaches the client", () => {
    // A state filter here would strip the redundant MemTotal estimates the median needs.
    for (const q of [HOSTS_MEMORY_UTILIZATION_QUERY, HOSTS_MEMORY_USAGE_QUERY]) {
      expect(q, q).not.toMatch(/state\s*=~?"/);
    }
  });

  it("names the six states the collector ratios against MemTotal, slab included", () => {
    // Slab is INSIDE the partition: the collector divides it by the same MemTotal.
    expect([...HOSTS_MEMORY_STATES].sort()).toEqual(
      ["buffered", "cached", "free", "slab_reclaimable", "slab_unreclaimable", "used"].sort(),
    );
  });

  it("last-seen carries the node so INACTIVE rows can be named", () => {
    // Liveness holds k8s_node_name only for ACTIVE hosts; without it here a dead
    // host can never resolve anything but the collector's pod name.
    expect(HOSTS_LAST_SEEN_SQL).toContain("k8s_node_name");
    // Grouped, not aggregated: the column must be in GROUP BY for the SQL to be legal.
    expect(HOSTS_LAST_SEEN_SQL.split("GROUP BY")[1]).toContain("k8s_node_name");
  });

  const FILTERS =
    'device!~"/dev/loop.*|tmpfs|nsfs|squashfs|overlay",mountpoint!~"/boot.*|/efi.*",' + GUARD;
  const USED =
    'sum by (host_name, device, mountpoint)(system_filesystem_usage{state="used",' + FILTERS + "})";
  const TOTAL = "sum by (host_name, device, mountpoint)(system_filesystem_usage{" + FILTERS + "})";

  it("disk asks for the used and total bytes of each mount, one aggregation per query", () => {
    expect(HOSTS_DISK_USED_QUERY).toBe(USED);
    expect(HOSTS_DISK_TOTAL_QUERY).toBe(TOTAL);
  });

  it("no disk matcher holds a space, which would match nothing", () => {
    const matchers = [...HOSTS_DISK_USED_QUERY.matchAll(/!~"([^"]*)"/g)].map((m) => m[1]);
    expect(matchers.length).toBeGreaterThan(0);
    for (const v of matchers) expect(v).not.toMatch(/\s/);
  });

  it("the trend reads Load 1m over 90s, so a gap stays a gap", () => {
    expect(HOSTS_LOAD_TREND_QUERY).toBe(
      "avg by (host_name)(last_over_time(system_cpu_load_average_1m{" + GUARD + "}[90s]))",
    );
  });

  it("load is the 15m average by host, kept RAW", () => {
    expect(HOSTS_LOAD_QUERY).toBe("avg by (host_name)(system_cpu_load_average_15m{" + GUARD + "})");
    // Dividing here would contradict what `uptime` prints on the host itself.
    expect(HOSTS_LOAD_QUERY).not.toContain("/");
  });

  it("counts cores off the DEFAULT-ON cpu metric, one series per cpu", () => {
    // system_cpu_logical_count is opt-in and this fleet emits zero series of it.
    expect(HOSTS_CORES_QUERY).toBe(
      'count by (host_name)(count by (host_name, cpu)(system_cpu_time{state="idle",cpu!="",' +
        GUARD +
        "})) or round(sum by (host_name)(rate(system_cpu_time{" +
        GUARD +
        "}[5m])))",
    );
    expect(HOSTS_CORES_QUERY).not.toContain("system_cpu_logical_count");
    // One state only: without it each cpu contributes a series per state.
    expect(HOSTS_CORES_QUERY).toContain('state="idle"');
  });

  it("the guard names the label the collector actually writes", () => {
    expect(HOSTS_PRODUCER_GUARD).toBe(GUARD);
  });

  it("every query the row set or a value comes from excludes language-SDK process metrics", () => {
    // Row membership is liveness ∪ last-seen, so an unguarded row source conjures
    // a row whose every value column is blank.
    for (const q of PROMQL_CONSTANTS) {
      expect(q, q).toContain(GUARD);
    }
    expect(HOSTS_LAST_SEEN_SQL).toContain("instrumentation_library_name");
  });

  it("the SQL guard keeps hosts whose series never carry the label", () => {
    // NOT LIKE alone is unknown-valued against NULL, which would drop every such host.
    expect(HOSTS_PRODUCER_GUARD_SQL).toBe(
      "(instrumentation_library_name IS NULL OR instrumentation_library_name NOT LIKE " +
        "'%instrumentation.system_metrics%')",
    );
    expect(HOSTS_LAST_SEEN_SQL).toContain(HOSTS_PRODUCER_GUARD_SQL);
  });

  it("the SQL guard names its label only where the stream has it", () => {
    const bare = new Set(["host_name", "value", "_timestamp"]);
    expect(hostsLastSeenSql(bare)).toBe(
      'SELECT host_name, min(_timestamp) AS first_seen, max(_timestamp) AS last_seen FROM "system_cpu_load_average_15m" GROUP BY host_name',
    );
    expect(hostSeenSql("vm-1", bare)).toBe(
      "SELECT host_name, max(_timestamp) AS last_seen FROM \"system_cpu_load_average_15m\" WHERE host_name = 'vm-1' GROUP BY host_name",
    );
    const labelled = new Set([...bare, "instrumentation_library_name"]);
    expect(hostsLastSeenSql(labelled)).toContain(`WHERE ${HOSTS_PRODUCER_GUARD_SQL} GROUP BY`);
    expect(hostSeenSql("vm-1", labelled)).toContain(
      `WHERE host_name = 'vm-1' AND ${HOSTS_PRODUCER_GUARD_SQL} GROUP BY`,
    );
    // Only filtered on: selected or grouped, it would split a pod's samples by library.
    for (const sql of [hostsLastSeenSql(labelled), hostSeenSql("vm-1", labelled)]) {
      expect(sql).toMatch(/^SELECT host_name, m/);
      expect(sql).toMatch(/GROUP BY host_name$/);
    }
  });

  it("the guard excludes by negative match, so a series missing the label still counts", () => {
    expect(HOSTS_PRODUCER_GUARD).toContain("!~");
    expect(HOSTS_PRODUCER_GUARD).not.toContain("=~");
  });

  it("no PromQL constant contains a backslash escape", () => {
    // The metrics engine rejects `\.` inside a matcher with "unknown escape
    // sequence", which fails the whole query and blanks the column.
    for (const q of PROMQL_CONSTANTS) {
      expect(q, q).not.toContain("\\");
    }
  });

  it("every reduced PromQL constant aggregates by (host_name)", () => {
    for (const q of AGGREGATED_CONSTANTS) {
      expect(q, q).toContain("by (host_name");
    }
  });

  it("every PromQL constant carries host_name, so the client can join on it", () => {
    for (const q of PROMQL_CONSTANTS) {
      // The unaggregated memory queries carry it as a series label instead.
      expect(q, q).toMatch(/by \(host_name|^system_memory_/);
    }
  });
});

describe("hostsQueries — the node lookups", () => {
  it("reads the newest provider id of each node, skipping empty ones, current nodes first", () => {
    expect(nodeCloudsSql(new Set(["k8s_cluster", "node", "provider_id"]))).toBe(
      "SELECT k8s_cluster, node, provider_id, max(_timestamp) AS last_seen FROM \"kube_node_info\" WHERE provider_id != '' GROUP BY k8s_cluster, node, provider_id ORDER BY last_seen DESC",
    );
  });

  it("asks for the given pods only, escaped, and names no column the stream lacks", () => {
    const columns = new Set(["host_name", "k8s_cluster_name", "k8s_node_name"]);
    expect(podNodesSql(["pod-a", "o'b"], columns)).toBe(
      "SELECT host_name, k8s_cluster_name, k8s_node_name, max(_timestamp) AS last_seen FROM \"k8s_node_cpu_usage\" WHERE host_name IN ('pod-a','o''b') AND k8s_node_name != '' GROUP BY host_name, k8s_cluster_name, k8s_node_name",
    );
    // The node name helps even where the stream has no cluster.
    expect(podNodesSql(["pod-a"], new Set(["host_name", "k8s_node_name"]))).toContain(
      "GROUP BY host_name, k8s_node_name",
    );
    expect(podNodesSql(["pod-a"], new Set([...columns, "k8s_node_uid"]))).toMatch(
      /^SELECT host_name, k8s_cluster_name, k8s_node_name, k8s_node_uid, .* GROUP BY host_name, k8s_cluster_name, k8s_node_name, k8s_node_uid$/,
    );
  });

  it("answers null where the stream lacks a column it cannot do without", () => {
    expect(nodeCloudsSql(new Set(["node", "provider_id"]))).toBeNull();
    expect(nodeCloudsSql(new Set(["k8s_cluster", "node"]))).toBeNull();
    expect(podNodesSql(["pod-a"], new Set(["host_name", "k8s_cluster"]))).toBeNull();
  });
});

describe("hostsQueries — default window constants", () => {
  it("the microsecond window and the DateTime relative period agree (single 3h source)", () => {
    const match = /^(\d+)h$/.exec(hostsQueries.HOSTS_DEFAULT_RELATIVE_PERIOD);
    expect(match).not.toBeNull();
    const hours = Number(match![1]);
    expect(hostsQueries.HOSTS_DEFAULT_WINDOW_US).toBe(hours * 60 * 60 * 1000 * 1000);
  });

  it("matches the bundled dashboard's defaultDatetimeDuration", async () => {
    const dashboard: any = (await import("@/assets/dashboards/host_metrics.dashboard.json"))
      .default;
    expect(dashboard.defaultDatetimeDuration.relativeTimePeriod).toBe(
      hostsQueries.HOSTS_DEFAULT_RELATIVE_PERIOD,
    );
  });
});
