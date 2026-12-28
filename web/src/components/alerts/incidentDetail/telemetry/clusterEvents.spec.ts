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

import { describe, expect, it } from "vitest";
import type { EventRow } from "@/views/Infrastructure/kubernetes2/kubernetesEvents";
import {
  clusterPlace,
  eventStreams,
  historyRange,
  imageRows,
  imagesSql,
  kubePromql,
  podMoves,
  podMovesSql,
  relevantEvents,
  type ClusterPlace,
} from "./clusterEvents";

const MIN = 60_000_000;
const firing = (labels: Record<string, string>) => ({ alert_id: "a", fired_at: 1, labels });
const place: ClusterPlace = {
  cluster: "prod",
  namespace: "shop",
  node: "n1",
  names: ["api"],
};
const event = (kind: string, name: string, type: string, lastSeen: number): EventRow => ({
  key: `${kind}/${name}/${lastSeen}`,
  type,
  reason: "r",
  note: "",
  object: { kind, name, namespace: "shop", uid: "" },
  source: "",
  count: null,
  firstSeen: null,
  lastSeen,
});

describe("clusterPlace", () => {
  it("reads the incident's labels first, then its firings'", () => {
    const found = clusterPlace(
      { "k8s-cluster": "prod", "k8s-namespace": "shop", "service-namespace": "team", job: "ksm" },
      [
        firing({ namespace: "other", pod: "api-7d4b9c6f5-x2x9z", node: "n1" }),
        firing({ k8s_pod_name: "db-0", k8s_deployment_name: "api" }),
      ],
    );
    expect(found).toEqual({
      cluster: "prod",
      namespace: "shop",
      node: "n1",
      names: ["api", "db"],
    });
  });

  it("knows nothing from empty or unknown labels", () => {
    expect(clusterPlace({ "k8s-namespace": "unknown", node: "" }, [])).toEqual({
      cluster: null,
      namespace: null,
      node: null,
      names: [],
    });
  });
});

describe("eventStreams", () => {
  it("prefers k8s_events and falls back to the teams' own", () => {
    expect(eventStreams(["app", "k8s_events", "web_k8s_events"])).toEqual(["k8s_events"]);
    expect(eventStreams(["app", "web_k8s_events"])).toEqual(["web_k8s_events"]);
    expect(eventStreams(["app"])).toEqual([]);
  });
});

describe("relevantEvents", () => {
  it("keeps this workload's and this node's events, warnings first, then newest", () => {
    const rows = relevantEvents(
      [
        event("Pod", "api-7d4b9c6f5-x2x9z", "Normal", 5),
        event("Pod", "apiary-1", "Warning", 9),
        event("Deployment", "api", "Warning", 1),
        event("Node", "n1", "Warning", 3),
        event("Node", "n2", "Warning", 8),
      ],
      place,
    );
    expect(rows.map((row) => row.object.name)).toEqual(["n1", "api", "api-7d4b9c6f5-x2x9z"]);
  });
});

describe("pod streams", () => {
  const columns = new Set(["pod", "node", "namespace", "k8s_cluster", "image"]);

  it("searches the incident's cluster, namespace and workloads", () => {
    const sql = podMovesSql(place, columns);
    expect(sql).toContain("k8s_cluster = 'prod' AND namespace = 'shop'");
    expect(sql).toContain("pod LIKE 'api-%'");
    expect(imagesSql(place, columns)).toContain("GROUP BY image");
  });

  it("is not searched when its labels can't place the incident", () => {
    expect(podMovesSql(place, new Set(["pod"]))).toBeNull();
    expect(imagesSql({ ...place, namespace: null, names: [], node: null }, columns)).toBeNull();
  });

  it("finds pods by node when only the node is known", () => {
    const onNode = { cluster: null, namespace: null, node: "n1", names: [] };
    expect(podMovesSql(onNode, columns)).toContain("WHERE node = 'n1'");
    expect(kubePromql("kube_pod_info", onNode, columns)).toBe(
      'count by (pod, node) (kube_pod_info{node="n1"})',
    );
  });

  it("opens Metrics on the same cluster and namespace", () => {
    expect(kubePromql("kube_pod_container_info", place, columns)).toBe(
      'count by (image) (kube_pod_container_info{k8s_cluster="prod", namespace="shop"})',
    );
  });

  it("counts as a move only what appeared after the search starts", () => {
    const range = historyRange({ startTime: 24 * 60 * MIN + 1000, endTime: 26 * 60 * MIN });
    expect(range.startTime).toBe(1000);
    expect(
      podMoves(
        [
          { pod: "api-1", node: "n1", first_seen: 1000 + MIN },
          { pod: "api-2", node: "n2", first_seen: 1000 + 60 * MIN },
        ],
        range,
      ),
    ).toEqual([{ pod: "api-2", node: "n2", at: 1000 + 60 * MIN }]);
    const [old, fresh] = imageRows(
      [
        { image: "api:1", pods: 2, first_seen: 1000 },
        { image: "api:2", pods: 1, first_seen: 1000 + 60 * MIN },
      ],
      range,
    );
    expect([old.before, fresh.before]).toEqual([true, false]);
  });
});
