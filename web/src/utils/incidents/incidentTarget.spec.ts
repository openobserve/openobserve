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
import { incidentCluster, incidentTarget } from "./incidentTarget";

describe("incidentTarget", () => {
  it.each([
    ["k8s-deployment", "workload"],
    ["k8s_deployment_name", "workload"],
    ["k8s.statefulset.name", "workload"],
    ["k8s-daemonset", "workload"],
    ["k8s-node-name", "node"],
    ["node", "node"],
    ["k8s-job", "job"],
    ["k8s_cronjob_name", "job"],
    ["job", "job"],
    ["service", "service"],
    ["service_name", "service"],
    ["host", "host"],
    ["hostname", "host"],
    ["k8s-pod-name", "other"],
  ])("reads %s as a %s and keeps the label's own key", (key, kind) => {
    expect(incidentTarget({ [key]: "x" })).toEqual({ kind, key, name: "x" });
  });

  it("names the workload over where it runs", () => {
    expect(
      incidentTarget({
        "k8s-cluster": "dev-a",
        "k8s-namespace": "ledger",
        "k8s-node-name": "node-1",
        "k8s-deployment": "ledger-operator",
        service: "ledger",
      }),
    ).toEqual({ kind: "workload", key: "k8s-deployment", name: "ledger-operator" });
  });

  it("prefers a service or host to a scrape job", () => {
    expect(incidentTarget({ job: "node-exporter", host: "db-1" })?.name).toBe("db-1");
    expect(incidentTarget({ job: "node-exporter", service: "api" })?.name).toBe("api");
  });

  it("uses a custom label before a namespace or cluster", () => {
    expect(incidentTarget({ "k8s-namespace": "ledger", customer_id: "42" })).toEqual({
      kind: "other",
      key: "customer_id",
      name: "42",
    });
    expect(incidentTarget({ "k8s-cluster": "dev-a", "k8s-namespace": "ledger" })?.name).toBe(
      "ledger",
    );
  });

  it("names the stream of an AutoObserve finding", () => {
    expect(
      incidentTarget({ autoobserve_finding: "x", stream_type: "logs", stream_name: "nginx" }),
    ).toEqual({ kind: "other", key: "stream_name", name: "nginx" });
    expect(incidentTarget({ autoobserve_finding: "x", autoobserve_entity: "e1" })).toBeNull();
  });

  it("skips blank and unknown values", () => {
    expect(incidentTarget({ service: "unknown", "k8s-deployment": " ", host: "db-1" })?.kind).toBe(
      "host",
    );
  });

  it("is null when nothing names a target", () => {
    expect(incidentTarget(undefined)).toBeNull();
    expect(incidentTarget({})).toBeNull();
    expect(incidentTarget({ alert_id: "3NF9w" })).toBeNull();
    expect(incidentTarget({ environment: "prod" })).toBeNull();
    expect(
      incidentTarget({
        oncall_subject_type: "alert",
        oncall_source_id: "a",
        oncall_response_id: "r",
      }),
    ).toBeNull();
  });
});

describe("incidentCluster", () => {
  it("reads the Kubernetes cluster, else an ECS one", () => {
    expect(incidentCluster({ k8s_cluster_name: "dev-a", "aws-ecs-cluster": "ecs" })).toBe("dev-a");
    expect(incidentCluster({ "aws-ecs-cluster": "ecs" })).toBe("ecs");
  });

  it("is null without one", () => {
    expect(incidentCluster({ service: "api", "k8s-cluster": "" })).toBeNull();
    expect(incidentCluster(null)).toBeNull();
  });
});
