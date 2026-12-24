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

import { median } from "@/utils/queryProfile";
import { HOSTS_MEMORY_STATES } from "./hostsQueries";

export type HostStatus = "ACTIVE" | "INACTIVE" | "UNKNOWN";

/** One series key seen on a machine: a collector pod on Kubernetes, the hostname elsewhere. */
export interface HostPod {
  host_name: string;
  status: HostStatus;
  lastSeenUs: number | null;
  /** The first sample, only where an earlier pod on the machine proves it is a start. */
  startUs: number | null;
  /** False when a pod of the same name on another machine sent the samples. */
  ownsSamples: boolean;
}

export interface HostRow {
  /** The machine: its k8s_node_uid, else host_name. Never the node name, which is reused. */
  rowKey: string;
  /** The pod every value comes from. */
  host_name: string;
  /** Every pod seen on the machine, the chosen one first. */
  hostNames: HostPod[];
  k8s_node_uid: string | null;
  k8s_node_name: string | null;
  cluster: string | null;
  kubernetes: boolean;
  /** The host's own label, else the cloud of its node; null when neither reports one. */
  cloud: string | null;
  /** This and the two below are null unless the host sent its own cloud label. */
  machineSize: string | null;
  region: string | null;
  instanceId: string | null;
  os_type: string | null;
  /** What the Host column shows: the node when we know it, else the series key. */
  display_name: string;
  status: HostStatus;
  cpu: number | null;
  memoryPct: number | null;
  memoryUsedBytes: number | null;
  memoryTotalBytes: number | null;
  disk: number | null;
  diskUsedBytes: number | null;
  diskTotalBytes: number | null;
  diskMount: string | null;
  diskDevice: string | null;
  /** The raw {thread} count the host's own `uptime` prints, never pre-divided by cores. */
  load: number | null;
  cores: number | null;
  /** Populated only when cores resolved AND the fleet is not already collector-normalized. */
  loadPerCore: number | null;
  /** The newest sample across the machine's pods. */
  lastSeenUs: number | null;
}

export interface VectorEntry {
  metric?: Record<string, string>;
  value?: readonly [number, string];
}

interface ClusterHit {
  k8s_cluster?: string | null;
  k8s_cluster_name?: string | null;
  last_seen?: number;
}

export interface LastSeenHit extends ClusterHit {
  host_name?: string;
  k8s_node_name?: string | null;
  k8s_node_uid?: string | null;
  os_type?: string | null;
  first_seen?: number;
}

export interface NodeCloudHit extends ClusterHit {
  node?: string;
  provider_id?: string;
}

export interface PodNodeHit extends ClusterHit {
  host_name?: string;
  k8s_node_name?: string;
  k8s_node_uid?: string | null;
}

/** The answers of one refresh; a failed value query is an empty list. */
export interface HostsAnswers {
  start: number;
  end: number;
  livenessFailed: boolean;
  liveness: VectorEntry[];
  lastSeen: LastSeenHit[];
  /** Last-seen was cut, so an earlier sample may be missing. */
  cut: boolean;
  cpu: VectorEntry[];
  memUtilization: VectorEntry[];
  memUsage: VectorEntry[];
  diskUsed: VectorEntry[];
  diskTotal: VectorEntry[];
  load: VectorEntry[];
  cores: VectorEntry[];
  nodeClouds: NodeCloudHit[];
  /** The nodes of pods whose own samples name none. */
  podNodes: PodNodeHit[];
}

type StateValues = Map<string, Map<string, number>>;

/** Read from one label set: without a cloud label, host_id is the operating system's machine id. */
type Place = Pick<HostRow, "cloud" | "machineSize" | "region" | "instanceId">;

const NO_PLACE: Place = { cloud: null, machineSize: null, region: null, instanceId: null };

interface Sighting {
  host: string;
  uid: string | null;
  live: boolean;
  node: string | null;
  cluster: string | null;
  os: string | null;
  place: Place | null;
  firstSeenUs: number | null;
  lastSeenUs: number | null;
  ownsSamples: boolean;
}

const LABELS = ["node", "cluster", "os"] as const satisfies ReadonlyArray<keyof Sighting>;

/** One host's memory reading: the % and the byte pair always come from the SAME source. */
interface MemoryReading {
  pct: number | null;
  usedBytes: number | null;
  totalBytes: number | null;
}

interface MountBytes {
  mount: string;
  device: string;
  bytes: number;
}

const EMPTY_MEMORY: MemoryReading = { pct: null, usedBytes: null, totalBytes: null };

type DiskReading = Pick<
  HostRow,
  "disk" | "diskUsedBytes" | "diskTotalBytes" | "diskMount" | "diskDevice"
>;

const NO_DISK: DiskReading = {
  disk: null,
  diskUsedBytes: null,
  diskTotalBytes: null,
  diskMount: null,
  diskDevice: null,
};

/** The start of a node's provider ID; other schemes, such as k3s, name no cloud. */
const CLOUD_OF_SCHEME = new Map([
  ["aws", "aws"],
  ["gce", "gcp"],
  ["azure", "azure"],
]);

// A sample this close to the range start only shows where the range starts, not where the pod did.
const START_MARGIN_US = 2 * 60 * 1_000_000;

// Values look back 5 minutes and Active looks back 10, so between the two a live host has no value.
const VALUE_LOOKBACK_US = 5 * 60 * 1_000_000;

export function joinHosts(answers: HostsAnswers): { rows: HostRow[]; rawFleet: boolean } {
  const cpu = byHost(answers.cpu);
  const load = byHost(answers.load);
  const cores = byHost(answers.cores);
  const memUtilization = byHostAndState(answers.memUtilization);
  const memUsage = byHostAndState(answers.memUsage);
  const diskUsed = byHostMount(answers.diskUsed);
  const diskTotal = byHostMount(answers.diskTotal);

  // loadscraper's cpu_average pre-divides by cores under the same metric name, and only a raw fleet exceeds 1.0.
  const rawFleet = [...load.values()].some((value) => value > 1);

  const machines = new Map<string, Sighting[]>();
  const sightings = sightingsOf(answers);
  const uids = uidsByNode(sightings);
  for (const sighting of sightings) {
    const key = sighting.uid ?? uids.get(nodeKey(sighting)) ?? sighting.host;
    const pods = machines.get(key);
    if (pods) pods.push(sighting);
    else machines.set(key, [sighting]);
  }

  const clouds = cloudsByNode(answers.nodeClouds);
  const rows: HostRow[] = [];
  for (const [rowKey, pods] of machines) {
    const hasCpu = (pod: Sighting) => pod.ownsSamples && cpu.has(pod.host);
    pods.sort(
      (a, b) =>
        Number(b.live) - Number(a.live) ||
        Number(hasCpu(b)) - Number(hasCpu(a)) ||
        (b.lastSeenUs ?? 0) - (a.lastSeenUs ?? 0) ||
        a.host.localeCompare(b.host),
    );
    const chosen = pods[0];
    const label = (key: "uid" | (typeof LABELS)[number]) =>
      pods.find((pod) => pod[key])?.[key] ?? null;
    const own = <T>(source: Map<string, T>) =>
      chosen.ownsSamples ? source.get(chosen.host) : undefined;
    const uid = label("uid");
    const node = label("node");
    const cluster = label("cluster");
    const place = pods.find((pod) => pod.place)?.place ?? NO_PLACE;
    const memory = readMemory(own(memUtilization), own(memUsage));
    const hostLoad = own(load) ?? null;
    const hostCores = own(cores) ?? null;
    rows.push({
      rowKey,
      host_name: chosen.host,
      hostNames: pods.map((pod) => ({
        host_name: pod.host,
        status: statusOf(pod.live, answers.livenessFailed),
        lastSeenUs: pod.lastSeenUs,
        startUs: answers.cut ? null : provenStart(pod, pods, answers.start),
        ownsSamples: pod.ownsSamples,
      })),
      k8s_node_uid: uid,
      k8s_node_name: node,
      cluster,
      // Never the platform label: on Oracle Cloud it says Kubernetes for a plain machine too.
      kubernetes: !!(uid || node || cluster),
      ...place,
      cloud: place.cloud ?? clouds.get(nodeKey({ cluster, node })) ?? null,
      os_type: label("os"),
      // A pod name identifies the collector, not the machine, so prefer the node.
      display_name: node ?? chosen.host,
      status: statusOf(chosen.live, answers.livenessFailed),
      cpu: own(cpu) ?? null,
      memoryPct: memory.pct,
      memoryUsedBytes: memory.usedBytes,
      memoryTotalBytes: memory.totalBytes,
      ...readDisk(own(diskUsed), own(diskTotal)),
      load: hostLoad,
      cores: hostCores,
      loadPerCore: hostLoad != null && hostCores && rawFleet ? hostLoad / hostCores : null,
      lastSeenUs: pods.reduce<number | null>((max, pod) => newest(max, pod.lastSeenUs), null),
    });
  }
  return { rows, rawFleet };
}

/** How long the host has been silent at the range end; 0 while it is active, null when unknown. */
export function silenceUs(row: HostRow, endUs: number): number | null {
  if (row.status === "ACTIVE") return 0;
  return row.lastSeenUs == null ? null : Math.max(0, endUs - row.lastSeenUs);
}

/** Known to have sent a sample recently enough for the value queries to find it. */
export const hasCurrentSample = (row: HostRow, endUs: number): boolean =>
  row.lastSeenUs != null && endUs - row.lastSeenUs < VALUE_LOOKBACK_US;

/** Still active, but silent for longer than the value queries look back. */
export const isBetweenSamples = (row: HostRow, endUs: number): boolean =>
  row.status === "ACTIVE" && row.lastSeenUs != null && !hasCurrentSample(row, endUs);

/** The row a pod name belongs to; a name seen on two machines means the live one, then the newest. */
export function rowOfPod(rows: readonly HostRow[], hostName: string): HostRow | null {
  const podIn = (row: HostRow) => row.hostNames.find((pod) => pod.host_name === hostName);
  const rank = (row: HostRow) => {
    const pod = podIn(row);
    return pod?.status === "ACTIVE" ? Infinity : (pod?.lastSeenUs ?? 0);
  };
  const [first, ...others] = rows.filter(podIn);
  return others.reduce((best, row) => (rank(row) > rank(best) ? row : best), first) ?? null;
}

const statusOf = (live: boolean, livenessFailed: boolean): HostStatus =>
  // Liveness down must read UNKNOWN, never a false fleet-wide INACTIVE.
  livenessFailed ? "UNKNOWN" : live ? "ACTIVE" : "INACTIVE";

const newest = (a: number | null, b: number | null) =>
  a == null ? b : b == null ? a : Math.max(a, b);

const oldest = (a: number | null, b: number | null) =>
  a == null ? b : b == null ? a : Math.min(a, b);

const clusterOf = (labels: { k8s_cluster?: unknown; k8s_cluster_name?: unknown }) => {
  const cluster = labels.k8s_cluster || labels.k8s_cluster_name;
  return cluster ? String(cluster) : null;
};

/** "" unless both are known: a node name alone repeats across clusters. */
const nodeKey = ({ cluster, node }: { cluster: string | null; node?: string | null }) =>
  cluster && node ? JSON.stringify([cluster, node]) : "";

/** An unknown value contradicts nothing. */
const agree = (a?: string | null, b?: string | null) => !a || !b || a === b;

const liveThenNewest = (a: Sighting, b: Sighting) =>
  Number(b.live) - Number(a.live) || (b.lastSeenUs ?? 0) - (a.lastSeenUs ?? 0);

const newestFirst = <T extends ClusterHit>(hits: T[]) =>
  [...hits].sort((a, b) => Number(b.last_seen) - Number(a.last_seen));

/** The machine behind each node name; a reused name means the live machine, then the newest. */
function uidsByNode(sightings: Sighting[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const sighting of [...sightings].sort(liveThenNewest)) {
    const { uid } = sighting;
    const key = nodeKey(sighting);
    if (uid && key && !out.has(key)) out.set(key, uid);
  }
  return out;
}

function cloudsByNode(hits: NodeCloudHit[]): Map<string, string | undefined> {
  const out = new Map<string, string | undefined>();
  for (const hit of newestFirst(hits)) {
    const key = nodeKey({ cluster: clusterOf(hit), node: hit.node });
    if (!key || !hit.provider_id || out.has(key)) continue;
    out.set(key, CLOUD_OF_SCHEME.get(hit.provider_id.split("://")[0]));
  }
  return out;
}

/** One entry per pod AND machine, so a pod name seen on two machines keeps two histories. */
function sightingsOf({ liveness, lastSeen, podNodes }: HostsAnswers): Sighting[] {
  const sightings = new Map<string, Sighting>();
  const see = (host: string, labels: Record<string, unknown>) => {
    const text = (key: string) => (labels[key] ? String(labels[key]) : null);
    const uid = text("k8s_node_uid");
    const key = JSON.stringify([host, uid]);
    let sighting = sightings.get(key);
    if (!sighting) {
      sighting = {
        host,
        uid,
        live: false,
        node: null,
        cluster: null,
        os: null,
        place: null,
        firstSeenUs: null,
        lastSeenUs: null,
        ownsSamples: false,
      };
      sightings.set(key, sighting);
    }
    // The first non-empty label wins, so callers go live first, then newest first.
    sighting.node ??= text("k8s_node_name");
    sighting.cluster ??= clusterOf(labels);
    sighting.os ??= text("os_type");
    const cloud = text("cloud_provider");
    if (cloud)
      sighting.place ??= {
        cloud,
        machineSize: text("host_type") ?? text("azure_vm_size"),
        region: text("cloud_region"),
        instanceId: text("host_id"),
      };
    return sighting;
  };

  for (const { metric } of liveness) {
    if (metric?.host_name) see(metric.host_name, metric).live = true;
  }
  for (const hit of newestFirst(lastSeen.filter((hit) => Number(hit.last_seen) > 0))) {
    if (!hit.host_name) continue;
    const sighting = see(hit.host_name, { ...hit });
    sighting.lastSeenUs = newest(sighting.lastSeenUs, Number(hit.last_seen));
    const first = Number(hit.first_seen);
    if (first > 0) sighting.firstSeenUs = oldest(sighting.firstSeenUs, first);
  }
  const owned = ownSamples([...sightings.values()]);
  const nodes = new Map<string | undefined, PodNodeHit[]>();
  for (const hit of newestFirst(podNodes)) {
    const same = nodes.get(hit.host_name);
    if (same) same.push(hit);
    else nodes.set(hit.host_name, [hit]);
  }
  for (const pod of owned) {
    if (!pod.ownsSamples || pod.node) continue;
    // A pod name can repeat, so an answer from another cluster or machine is not about this pod.
    const hit = nodes
      .get(pod.host)
      ?.find((h) => agree(pod.cluster, clusterOf(h)) && agree(pod.uid, h.k8s_node_uid));
    if (!hit) continue;
    pod.node = hit.k8s_node_name || null;
    pod.cluster ??= clusterOf(hit);
    pod.uid ??= hit.k8s_node_uid || null;
  }
  return owned;
}

// Value queries return only host_name, so of two machines with one pod name the live one gets the values.
function ownSamples(sightings: Sighting[]): Sighting[] {
  const byName = new Map<string, Sighting[]>();
  for (const sighting of sightings) {
    const same = byName.get(sighting.host);
    if (same) same.push(sighting);
    else byName.set(sighting.host, [sighting]);
  }
  const out: Sighting[] = [];
  for (const same of byName.values()) {
    same.sort(liveThenNewest);
    const known = same.filter((s) => s.uid);
    const nameless = same.find((s) => !s.uid);
    if (known.length && nameless) absorb(known[0], nameless);
    const machines = known.length ? known : same;
    machines.forEach((s, i) => (s.ownsSamples = i === 0 || s.live));
    out.push(...machines);
  }
  return out;
}

/** The same pod reported without its machine id, e.g. before that label started arriving. */
function absorb(into: Sighting, from: Sighting) {
  into.live ||= from.live;
  for (const label of LABELS) into[label] ??= from[label];
  into.place ??= from.place;
  into.firstSeenUs = oldest(into.firstSeenUs, from.firstSeenUs);
  into.lastSeenUs = newest(into.lastSeenUs, from.lastSeenUs);
}

function provenStart(pod: Sighting, pods: Sighting[], rangeStart: number): number | null {
  const first = pod.firstSeenUs;
  if (first == null || first - rangeStart < START_MARGIN_US) return null;
  const hadEarlier = pods.some((p) => p !== pod && p.firstSeenUs != null && p.firstSeenUs < first);
  return hadEarlier ? first : null;
}

// Prometheus emits "NaN" for 0/0, and a non-finite sample must blank the cell, not render "NaN%".
const sampleOf = (entry: VectorEntry): number | null => {
  const value = Number(entry.value?.[1]);
  return Number.isFinite(value) ? value : null;
};

function byHost(entries: VectorEntry[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const entry of entries) {
    const value = sampleOf(entry);
    if (entry.metric?.host_name && value != null) out.set(entry.metric.host_name, value);
  }
  return out;
}

function byHostAndState(entries: VectorEntry[]): StateValues {
  const out: StateValues = new Map();
  for (const entry of entries) {
    const { host_name: host, state } = entry.metric ?? {};
    const value = sampleOf(entry);
    if (!host || !state || value == null) continue;
    let states = out.get(host);
    if (!states) out.set(host, (states = new Map()));
    states.set(state, value);
  }
  return out;
}

function byHostMount(entries: VectorEntry[]): Map<string, Map<string, MountBytes>> {
  const out = new Map<string, Map<string, MountBytes>>();
  for (const entry of entries) {
    const { host_name: host, mountpoint: mount = "", device = "" } = entry.metric ?? {};
    const bytes = sampleOf(entry);
    if (!host || bytes == null) continue;
    let mounts = out.get(host);
    if (!mounts) out.set(host, (mounts = new Map()));
    mounts.set(`${device}\n${mount}`, { mount, device, bytes });
  }
  return out;
}

/** The fullest mount; one missing from either answer has no share to compare. */
function readDisk(
  used: Map<string, MountBytes> | undefined,
  total: Map<string, MountBytes> | undefined,
): DiskReading {
  let fullest = NO_DISK;
  for (const [key, { mount, device, bytes }] of used ?? []) {
    const size = total?.get(key)?.bytes ?? 0;
    const disk = (bytes / size) * 100;
    if (!(size > 0) || disk <= (fullest.disk ?? -1)) continue;
    fullest = {
      disk,
      diskUsedBytes: bytes,
      diskTotalBytes: size,
      diskMount: mount || null,
      diskDevice: device || null,
    };
  }
  return fullest;
}

/** Primary is OTel's utilization gauge; the usage-sum fallback double-counts, so a host never mixes the two. */
function readMemory(
  utilization: Map<string, number> | undefined,
  usage: Map<string, number> | undefined,
): MemoryReading {
  const usedBytes = usage?.get("used") ?? null;
  const usedRatio = utilization?.get("used");
  if (utilization != null && usedRatio != null) {
    // Six redundant MemTotal estimates from separate scrapes; the median rejects a skewed one.
    const totals: number[] = [];
    for (const state of HOSTS_MEMORY_STATES) {
      const ratio = utilization.get(state);
      const bytes = usage?.get(state);
      if (ratio != null && ratio > 0 && bytes != null) totals.push(bytes / ratio);
    }
    return {
      pct: usedRatio * 100,
      usedBytes,
      totalBytes: totals.length ? median(totals) : null,
    };
  }
  if (usage == null || usedBytes == null) return EMPTY_MEMORY;
  let total = 0;
  for (const bytes of usage.values()) total += bytes;
  if (!(total > 0)) return EMPTY_MEMORY;
  return { pct: (usedBytes / total) * 100, usedBytes, totalBytes: total };
}
