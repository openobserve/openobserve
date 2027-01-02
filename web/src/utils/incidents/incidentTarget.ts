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

import { isOncallLinkKey } from "./findingDimensions";

export type IncidentTargetKind = "workload" | "node" | "job" | "service" | "host" | "other";

/** What the incident is about, read from its labels. */
export interface IncidentTarget {
  kind: IncidentTargetKind;
  /** The label it came from, as the incident holds it. */
  key: string;
  name: string;
}

type GroupValues = Record<string, string> | null | undefined;

// Most specific first. A bare `job` is usually a Prometheus scrape job, so it comes last.
const TARGET_KINDS: [IncidentTargetKind, readonly string[]][] = [
  ["workload", ["deployment", "statefulset", "daemonset", "rollout", "replicaset", "workload"]],
  ["job", ["cronjob", "k8s-job"]],
  ["service", ["service"]],
  ["node", ["node"]],
  ["host", ["host", "hostname"]],
  ["other", ["pod", "container"]],
  ["job", ["job"]],
];

/** Where something runs, not what it is: named only when nothing better is. */
const SCOPES = ["namespace", "service-namespace", "cluster", "ecs-cluster"];

const NEVER_A_TARGET = new Set([
  ...SCOPES,
  "alert-id",
  "autoobserve-finding",
  "autoobserve-entity",
  "stream-type",
  "severity",
  "env",
  "environment",
  "region",
  "zone",
  "availability-zone",
]);

/** `k8s.deployment.name`, `k8s_deployment_name` and `k8s-deployment` are one label. */
const labelId = (key: string) => {
  const id = key
    .toLowerCase()
    .replace(/[._\s]+/g, "-")
    .replace(/-name$/, "");
  return id === "k8s-job" ? id : id.replace(/^(k8s|kubernetes|kube|aws)-/, "");
};

/** The labels that say something, by their id; service discovery sends "unknown" for none. */
const knownLabels = (groupValues: GroupValues) =>
  Object.keys(groupValues ?? {})
    .filter((key) => !isOncallLinkKey(key))
    .sort()
    .flatMap((key) => {
      const name = String(groupValues?.[key] ?? "").trim();
      return name && name.toLowerCase() !== "unknown" ? [{ key, name, id: labelId(key) }] : [];
    });

/** What the incident is about, or null when its labels name nothing. */
export function incidentTarget(groupValues: GroupValues): IncidentTarget | null {
  const labels = knownLabels(groupValues);
  const find = (ids: readonly string[]) => {
    for (const id of ids) {
      const label = labels.find((each) => each.id === id);
      if (label) return { key: label.key, name: label.name };
    }
    return null;
  };
  for (const [kind, ids] of TARGET_KINDS) {
    const label = find(ids);
    if (label) return { kind, ...label };
  }
  const own = labels.find((label) => !NEVER_A_TARGET.has(label.id));
  const other = own ? { key: own.key, name: own.name } : find(SCOPES);
  return other && { kind: "other", ...other };
}

/** The cluster the incident's labels name, or null. */
export function incidentCluster(groupValues: GroupValues): string | null {
  const labels = knownLabels(groupValues);
  const named = (id: string) => labels.find((label) => label.id === id)?.name;
  return named("cluster") ?? named("ecs-cluster") ?? null;
}
