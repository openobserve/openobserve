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

// Liveness, last-seen and the link lookup ride system_cpu_load_average_15m, ONE series per collector pod;
// system_cpu_time has one per state and CPU, which explodes the row count.

import { sqlIn, sqlLiteral } from "@/utils/query/sqlFilterBuilder";

export const HOSTS_DEVICE_EXCLUSION = "/dev/loop.*|tmpfs|nsfs|squashfs|overlay";

// A ~10MB /boot/efi runs high on a healthy host, so topk would pick it over the real root volume.
export const HOSTS_MOUNTPOINT_EXCLUSION = "/boot.*|/efi.*";

// Prospective: language SDKs write these same stream names, so exclude them before one ever emits the load stream.
// The dot is unescaped because this engine rejects `\.` in a matcher with "unknown escape sequence".
export const HOSTS_PRODUCER_GUARD =
  'instrumentation_library_name!~".*instrumentation.system_metrics.*"';

// The IS NULL branch keeps a host whose label is absent: NOT LIKE alone is unknown-valued, not true, for NULL.
export const HOSTS_PRODUCER_GUARD_SQL =
  "(instrumentation_library_name IS NULL OR instrumentation_library_name NOT LIKE '%instrumentation.system_metrics%')";

// Default window, matching the bundled dashboard's defaultDatetimeDuration ("3h").
export const HOSTS_DEFAULT_RELATIVE_PERIOD = "3h";

export const HOSTS_DEFAULT_WINDOW_US = 3 * 60 * 60 * 1000 * 1000;

// k8s_node_name rides liveness because host_name is the collector's hostname — a pod name on a DaemonSet.
// k8s_node_uid is the machine: a node name is reused, and a pod name can appear on two machines.
export const HOSTS_LIVENESS_QUERY = `count by (host_name, os_type, k8s_node_name, k8s_node_uid, k8s_cluster, k8s_cluster_name, cloud_provider, cloud_region, host_type, azure_vm_size, host_id) (last_over_time(system_cpu_load_average_15m{${HOSTS_PRODUCER_GUARD}}[10m]))`;

export const LOAD_15M_STREAM = "system_cpu_load_average_15m";

/** Carries each node's provider ID, which names its cloud. */
export const NODE_INFO_STREAM = "kube_node_info";

/** Still names a pod's node when the load stream lost that label. */
export const NODE_CPU_STREAM = "k8s_node_cpu_usage";

const CLUSTER_COLUMNS = ["k8s_cluster", "k8s_cluster_name"] as const;

// Naming a column the stream lacks fails the whole query, and a stream from Linux hosts alone has none of these.
export const HOSTS_OPTIONAL_COLUMNS = [
  "k8s_node_name",
  "k8s_node_uid",
  ...CLUSTER_COLUMNS,
  "os_type",
  "cloud_provider",
  "cloud_region",
  "host_type",
  "azure_vm_size",
  "host_id",
] as const;

// The search stops here without an error, so an answer this long may be cut.
export const HOSTS_LAST_SEEN_LIMIT = 10_000;

/** A longer IN list slows the pod lookup until it times out. */
export const POD_NODES_LIMIT = 500;

// A stream without the column has no such producer, so every row passes and the guard is left out.
const lastSeenWhere = (columns: ReadonlySet<string>, ...conditions: string[]) => {
  if (columns.has("instrumentation_library_name")) conditions.push(HOSTS_PRODUCER_GUARD_SQL);
  return conditions.length ? ` WHERE ${conditions.join(" AND ")}` : "";
};

// SQL because timestamp(last_over_time(...)) re-stamps at eval time in this engine.
// first_seen is only the first sample INSIDE the window, so it proves a start only next to an earlier pod.
export const hostsLastSeenSql = (columns: ReadonlySet<string>) => {
  const keys = ["host_name", ...HOSTS_OPTIONAL_COLUMNS.filter((c) => columns.has(c))].join(", ");
  return `SELECT ${keys}, min(_timestamp) AS first_seen, max(_timestamp) AS last_seen FROM "${LOAD_15M_STREAM}"${lastSeenWhere(columns)} GROUP BY ${keys}`;
};

/** No row means no sample; the GROUP BY matters, as a bare max() answers one empty row instead. */
export const hostSeenSql = (hostName: string, columns: ReadonlySet<string>) => {
  const keys = columns.has("k8s_node_uid") ? "host_name, k8s_node_uid" : "host_name";
  return `SELECT ${keys}, max(_timestamp) AS last_seen FROM "${LOAD_15M_STREAM}"${lastSeenWhere(columns, `host_name = ${sqlLiteral(hostName)}`)} GROUP BY ${keys}`;
};

/** Nodes are matched by cluster too, so without one no cloud can be found; the pod lookup can supply the node name. */
export const namesCluster = (loadColumns: ReadonlySet<string>) =>
  CLUSTER_COLUMNS.some((c) => loadColumns.has(c));

/** Null when the stream lacks a column the answer needs. */
export const nodeCloudsSql = (columns: ReadonlySet<string>) => {
  const clusters = CLUSTER_COLUMNS.filter((c) => columns.has(c));
  if (!clusters.length || !columns.has("node") || !columns.has("provider_id")) return null;
  const keys = [...clusters, "node", "provider_id"].join(", ");
  // A new node sends a few samples before it knows its provider ID. Newest first, so the row limit drops old nodes.
  return `SELECT ${keys}, max(_timestamp) AS last_seen FROM "${NODE_INFO_STREAM}" WHERE provider_id != '' GROUP BY ${keys} ORDER BY last_seen DESC`;
};

/** Null when the stream lacks a column the answer needs. */
export const podNodesSql = (hostNames: string[], columns: ReadonlySet<string>) => {
  if (!columns.has("host_name") || !columns.has("k8s_node_name")) return null;
  const clusters = CLUSTER_COLUMNS.filter((c) => columns.has(c));
  const uid = columns.has("k8s_node_uid") ? ["k8s_node_uid"] : [];
  const keys = ["host_name", ...clusters, "k8s_node_name", ...uid].join(", ");
  return `SELECT ${keys}, max(_timestamp) AS last_seen FROM "${NODE_CPU_STREAM}" WHERE ${sqlIn("host_name", hostNames)} AND k8s_node_name != '' GROUP BY ${keys}`;
};

// A ratio, not 1 - avg(idle): collectors >= 0.157 drop the cpu label and sum idle across cores.
export const HOSTS_CPU_QUERY = `100 * (1 - sum by (host_name)(irate(system_cpu_time{state="idle",${HOSTS_PRODUCER_GUARD}}[5m])) / sum by (host_name)(irate(system_cpu_time{${HOSTS_PRODUCER_GUARD}}[5m])))`;

// The six states the collector ratios against ONE MemTotal; each is a redundant MemTotal estimate.
export const HOSTS_MEMORY_STATES = [
  "used",
  "free",
  "cached",
  "buffered",
  "slab_reclaimable",
  "slab_unreclaimable",
] as const;

// The collector divides every state by one authoritative MemTotal, so no sum of states reconstructs it.
export const HOSTS_MEMORY_UTILIZATION_QUERY = `system_memory_utilization{${HOSTS_PRODUCER_GUARD}}`;

// system.memory.utilization is opt-in upstream, so on a stock collector this is the only memory metric emitted.
export const HOSTS_MEMORY_USAGE_QUERY = `system_memory_usage{${HOSTS_PRODUCER_GUARD}}`;

const FILESYSTEMS = `device!~"${HOSTS_DEVICE_EXCLUSION}",mountpoint!~"${HOSTS_MOUNTPOINT_EXCLUSION}",${HOSTS_PRODUCER_GUARD}`;

export const HOSTS_DISK_USED_QUERY = `sum by (host_name, device, mountpoint)(system_filesystem_usage{state="used",${FILESYSTEMS}})`;

export const HOSTS_DISK_TOTAL_QUERY = `sum by (host_name, device, mountpoint)(system_filesystem_usage{${FILESYSTEMS}})`;

export const HOSTS_LOAD_QUERY = `avg by (host_name)(system_cpu_load_average_15m{${HOSTS_PRODUCER_GUARD}})`;

// last_over_time stops the engine repeating a dead host's last sample for 5 minutes; 90s allows one missed minute.
export const HOSTS_LOAD_TREND_QUERY = `avg by (host_name)(last_over_time(system_cpu_load_average_1m{${HOSTS_PRODUCER_GUARD}}[90s]))`;

// system_cpu_logical_count is opt-in; without the opt-in cpu label, all states together accrue one second per second per core.
export const HOSTS_CORES_QUERY = `count by (host_name)(count by (host_name, cpu)(system_cpu_time{state="idle",cpu!="",${HOSTS_PRODUCER_GUARD}})) or round(sum by (host_name)(rate(system_cpu_time{${HOSTS_PRODUCER_GUARD}}[5m])))`;
