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

import type { AlertFiring } from "@/plugins/correlation/alertSignal";
import { quoteSqlLiteral } from "@/utils/telemetryCorrelation";
import type { EventRow } from "@/views/Infrastructure/kubernetes2/kubernetesEvents";
import {
  EVENTS_STREAM,
  isEventsStream,
} from "@/views/Infrastructure/kubernetes2/kubernetesQueries";
import type { TimeRange } from "./logSearch";

/** Where pods run, one row a scrape; and the images their containers run. */
export const POD_STREAM = "kube_pod_info";
export const IMAGE_STREAM = "kube_pod_container_info";
export const KUBE_ROWS = 200;
const DAY_US = 24 * 60 * 60 * 1_000_000;
/** A series first seen this close to the start of the search was already there before it. */
const ALREADY_THERE_US = 5 * 60 * 1_000_000;
const EVENT_STREAMS_AT_MOST = 5;

/** What the incident's labels say about where it runs. */
export interface ClusterPlace {
  cluster: string | null;
  namespace: string | null;
  node: string | null;
  /** Workloads and pods the incident is about; empty when only the namespace is known. */
  names: string[];
}

export interface PodMove {
  pod: string;
  node: string;
  /** When the pod was first seen on the node, microseconds. */
  at: number;
}

export interface ImageRow {
  image: string;
  pods: number;
  since: number;
  /** It ran before the search starts, so `since` is only the earliest time known. */
  before: boolean;
}

type Labels = Record<string, string | null | undefined>;

const labelId = (key: string) =>
  key
    .toLowerCase()
    .replace(/[._\s]+/g, "-")
    .replace(/^(?:k8s|kubernetes|kube)-/, "")
    .replace(/-name$/, "");

const WORKLOADS = new Set([
  "deployment",
  "statefulset",
  "daemonset",
  "replicaset",
  "rollout",
  "job",
  "cronjob",
  "workload",
]);

/** `api-7d4b9c6f5-x2x9z`, `db-0` and `agent-k8x2p` are pods of `api`, `db` and `agent`. */
const workloadOf = (pod: string) =>
  pod.replace(/-[a-z0-9]{6,10}-[a-z0-9]{5}$/, "").replace(/-(?:\d+|[a-z0-9]{5})$/, "") || pod;

/** Read from the incident's own labels first, then from every firing's. */
export function clusterPlace(incident: Labels, firings: readonly AlertFiring[]): ClusterPlace {
  const place: ClusterPlace = { cluster: null, namespace: null, node: null, names: [] };
  const names = new Set<string>();
  for (const labels of [incident, ...firings.map((firing) => firing.labels as Labels)]) {
    for (const [key, given] of Object.entries(labels)) {
      const value = given?.trim();
      if (!value || value.toLowerCase() === "unknown") continue;
      const id = labelId(key);
      if (id === "cluster" || id === "namespace" || id === "node") place[id] ??= value;
      else if (id === "pod") names.add(workloadOf(value));
      // A bare `job` is the Prometheus scrape job.
      else if (WORKLOADS.has(id) && key.toLowerCase() !== "job") names.add(value);
    }
  }
  return { ...place, names: [...names] };
}

/** `k8s_events` when the org has it, else the streams its teams keep under their own names. */
export function eventStreams(names: readonly string[]): string[] {
  if (names.includes(EVENTS_STREAM)) return [EVENTS_STREAM];
  return names.filter(isEventsStream).slice(0, EVENT_STREAMS_AT_MOST);
}

const isAbout = (name: string, names: readonly string[]) =>
  !names.length || names.some((each) => name === each || name.startsWith(`${each}-`));

const isWarning = (row: EventRow) => row.type === "Warning";

/** The events about the incident's workloads and node, warnings first, each group newest first. */
export const relevantEvents = (rows: readonly EventRow[], place: ClusterPlace): EventRow[] =>
  rows
    .filter(({ object }) =>
      object.kind === "Node" ? object.name === place.node : isAbout(object.name, place.names),
    )
    .sort(
      (a, b) =>
        Number(isWarning(b)) - Number(isWarning(a)) || (b.lastSeen ?? 0) - (a.lastSeen ?? 0),
    );

/** A day before the incident too, so what changed ahead of it shows. */
export const historyRange = ({ startTime, endTime }: TimeRange): TimeRange => ({
  startTime: startTime - DAY_US,
  endTime,
});

const like = (name: string) => quoteSqlLiteral(`${name.replace(/[\\%_]/g, "\\$&")}-%`);

/** The WHERE both pod streams share; null when the streams' labels can't place the incident. */
function podWhere(place: ClusterPlace, columns: ReadonlySet<string>): string | null {
  if (!columns.has("pod")) return null;
  const terms: string[] = [];
  const cluster = ["k8s_cluster", "k8s_cluster_name", "cluster"].find((name) => columns.has(name));
  if (place.cluster && cluster) terms.push(`${cluster} = ${quoteSqlLiteral(place.cluster)}`);
  if (place.namespace && columns.has("namespace"))
    terms.push(`namespace = ${quoteSqlLiteral(place.namespace)}`);
  if (place.names.length)
    terms.push(
      `(${place.names.map((name) => `pod = ${quoteSqlLiteral(name)} OR pod LIKE ${like(name)}`).join(" OR ")})`,
    );
  if (!place.namespace && !place.names.length) {
    if (!place.node || !columns.has("node")) return null;
    terms.push(`node = ${quoteSqlLiteral(place.node)}`);
  }
  return terms.join(" AND ");
}

export function podMovesSql(place: ClusterPlace, columns: ReadonlySet<string>): string | null {
  const where = columns.has("node") ? podWhere(place, columns) : null;
  return (
    where &&
    `SELECT pod, node, min(_timestamp) AS first_seen FROM "${POD_STREAM}" WHERE ${where} ` +
      `GROUP BY pod, node ORDER BY first_seen DESC LIMIT ${KUBE_ROWS}`
  );
}

export function imagesSql(place: ClusterPlace, columns: ReadonlySet<string>): string | null {
  const where = columns.has("image") ? podWhere(place, columns) : null;
  return (
    where &&
    `SELECT image, count(DISTINCT pod) AS pods, min(_timestamp) AS first_seen FROM "${IMAGE_STREAM}" ` +
      `WHERE ${where} GROUP BY image ORDER BY first_seen DESC LIMIT ${KUBE_ROWS}`
  );
}

export interface FirstSeenRow {
  pod?: string;
  node?: string;
  image?: string;
  pods?: number;
  first_seen: number;
}

/** Pods that started on a node while the search looked; one that was there all along didn't move. */
export const podMoves = (rows: readonly FirstSeenRow[], range: TimeRange): PodMove[] =>
  rows
    .filter((row) => row.pod && row.node && row.first_seen > range.startTime + ALREADY_THERE_US)
    .map((row) => ({ pod: row.pod ?? "", node: row.node ?? "", at: row.first_seen }));

export const imageRows = (rows: readonly FirstSeenRow[], range: TimeRange): ImageRow[] =>
  rows
    .filter((row) => row.image)
    .map((row) => ({
      image: row.image ?? "",
      pods: Number(row.pods) || 0,
      since: row.first_seen,
      before: row.first_seen <= range.startTime + ALREADY_THERE_US,
    }));

/** The PromQL the Metrics page opens on; it matches the namespace and cluster the labels name. */
export function kubePromql(
  stream: string,
  place: ClusterPlace,
  columns: ReadonlySet<string>,
): string {
  const quoted = (value: string) => JSON.stringify(value);
  const cluster = ["k8s_cluster", "k8s_cluster_name", "cluster"].find((name) => columns.has(name));
  const matchers = [
    place.cluster && cluster ? `${cluster}=${quoted(place.cluster)}` : "",
    place.namespace && columns.has("namespace") ? `namespace=${quoted(place.namespace)}` : "",
    !place.namespace && place.node && columns.has("node") ? `node=${quoted(place.node)}` : "",
  ].filter(Boolean);
  const by = stream === IMAGE_STREAM ? "image" : "pod, node";
  return `count by (${by}) (${stream}{${matchers.join(", ")}})`;
}
