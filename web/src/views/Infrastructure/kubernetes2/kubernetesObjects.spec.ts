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

import { afterEach, describe, expect, it } from "vitest";
import { buildInventory, type Series } from "./kubernetesModel";
import type { QueryId } from "./kubernetesQueries";
import { registerStreamColumns, setStreamColumns } from "./kubernetesFlatten";
import {
  LEVEL2_COLUMNS,
  LEVEL3_COLUMNS,
  SCHEMAS,
  missingColumns,
} from "./__fixtures__/flattenSchemas";
import {
  LIST_OBJECT_KINDS,
  MAP_COLUMNS,
  OVERVIEW_COLUMNS,
  joinObjects,
  objectDetailSql,
  objectListSql,
  parseObjects,
} from "./kubernetesObjects";

const ksm = (metric: Record<string, string>, value = 1): Series => ({
  metric: { k8s_cluster: "prod", ...metric },
  value,
});

const results = (entries: Partial<Record<QueryId, Series[]>>) =>
  new Map(Object.entries(entries) as [QueryId, Series[]][]);

const STREAM = "k8s_events";

const PARTITION =
  "ROW_NUMBER() OVER (PARTITION BY k8s_cluster, k8s_resource_name, COALESCE(k8s_namespace_name, ''), event_name ORDER BY _timestamp DESC)";

const record = (extra: Record<string, unknown>) => ({
  uid: "u",
  event_name: "x",
  k8s_namespace_name: "data",
  body_type: "MODIFIED",
  ...extra,
});

describe("object SQL", () => {
  it("keeps the latest record per identity and ends ORDER BY … DESC LIMIT n", () => {
    const sql = objectListSql("deployment", "prod", ["data", "o'b"], undefined, STREAM);
    expect(sql).toContain(PARTITION);
    expect(sql).toContain("WHERE k8s_resource_name = 'deployments' AND k8s_cluster = 'prod'");
    expect(sql).toContain("AND k8s_namespace_name IN ('data', 'o''b')");
    expect(sql).toContain("json_get_json(body_object_status,'conditions') AS conditions");
    expect(sql).toMatch(/WHERE rn = 1 ORDER BY _timestamp DESC LIMIT 5000$/);
  });

  it("reads only conditions and container statuses for the overview variant", () => {
    const sql = objectListSql("pod", "prod", [], OVERVIEW_COLUMNS.pod, STREAM);
    expect(sql).toContain("json_get_json(body_object_status,'conditions') AS conditions");
    expect(sql).toContain(
      "json_get_json(body_object_status,'containerStatuses') AS container_statuses",
    );
    expect(sql).not.toContain("qos_class");
    const [one] = parseObjects([
      record({
        conditions: JSON.stringify([{ type: "Ready", status: "False" }]),
        container_statuses: JSON.stringify([{ name: "app", restartCount: 2 }]),
      }),
    ]);
    expect(one.object.status.conditions).toEqual([{ type: "Ready", status: "False" }]);
    expect(one.object.status.containerStatuses).toEqual([{ name: "app", restartCount: 2 }]);
  });

  it("uses replicasets as the ReplicaSet resource name", () => {
    expect(
      objectDetailSql("replicaset", "prod", { namespace: "a", name: "b", uid: null }, STREAM),
    ).toContain("k8s_resource_name = 'replicasets'");
  });

  it("has no namespace term for nodes and namespaces", () => {
    expect(objectListSql("node", "prod", ["data"], undefined, STREAM)).not.toContain(
      "k8s_namespace_name IN",
    );
    expect(objectListSql("namespace", "prod", ["data"], undefined, STREAM)).not.toContain(
      "k8s_namespace_name IN",
    );
  });

  it("reads the full object for one drawer, matching a pod on its KSM uid", () => {
    const sql = objectDetailSql("pod", "prod", { namespace: "data", name: "x", uid: "u1" }, STREAM);
    expect(sql).toContain("body_object_metadata, body_object_spec, body_object_status");
    expect(sql).toContain("AND event_name = 'x' AND k8s_namespace_name = 'data'");
    expect(sql).toContain("AND json_get_str(body_object_metadata,'uid') = 'u1'");
    expect(sql).toMatch(/ORDER BY _timestamp DESC LIMIT 1$/);
  });
});

describe("object SQL for another stream", () => {
  afterEach(() => setStreamColumns(null));

  it("reads the given stream, quoted, with that stream's columns", () => {
    registerStreamColumns(STREAM, LEVEL3_COLUMNS);
    registerStreamColumns("team_b_k8s_events", LEVEL2_COLUMNS);
    const target = { namespace: "ns", name: "web", uid: null };
    const list = objectListSql("pod", "prod", [], undefined, "team_b_k8s_events");
    const detail = objectDetailSql("pod", "prod", target, 'team "b"_k8s_events');
    expect(list).toContain('FROM "team_b_k8s_events" WHERE k8s_resource_name');
    expect(list).toContain("json_get_str(body_object,'metadata','uid')");
    expect(detail).toContain('FROM "team ""b""_k8s_events" WHERE');
    expect(objectListSql("pod", "prod", [], undefined, STREAM)).toContain(
      "json_get_str(body_object_metadata,'uid')",
    );
  });
});

describe("object join", () => {
  it("joins a namespaced kind by cluster, namespace and name, with observed conditions", () => {
    const inventory = buildInventory(
      results({ D1: [ksm({ namespace: "data", deployment: "x" }, 1)] }),
    );
    joinObjects(
      inventory,
      "deployment",
      "prod",
      parseObjects([
        record({
          conditions: JSON.stringify([
            { type: "Progressing", status: "True" },
            { type: "Available", status: "True" },
          ]),
          created: "2026-10-01T00:00:00Z",
        }),
      ]),
    );
    const row = inventory.deployments[0];
    expect(row.conditionsDerived).toBe(false);
    expect(row.conditions.map((c) => c.text)).toEqual(["Available", "Progressing"]);
    expect(row.uid).toBe("u");
    expect(row.createdAt).toBe(Date.parse("2026-10-01T00:00:00Z") * 1000);
  });

  it("joins a cluster-scoped Namespace record (no k8s_namespace_name) by name", () => {
    const inventory = buildInventory(
      results({ NS1: [ksm({ namespace: "data", phase: "Active" })] }),
    );
    joinObjects(
      inventory,
      "namespace",
      "prod",
      parseObjects([
        record({
          k8s_namespace_name: null,
          event_name: "data",
          labels: JSON.stringify({ team: "core" }),
        }),
      ]),
    );
    expect(inventory.namespaces[0].object?.metadata.labels).toEqual({ team: "core" });
  });

  it("drops a deleted pod still reported as Running only in the matching scope", () => {
    const pod = { namespace: "data", pod: "x", uid: "u", phase: "Running" };
    const inventory = buildInventory(
      results({
        P1: [
          ksm(pod),
          ksm({ ...pod, namespace: "other" }),
          ksm({ ...pod, k8s_cluster: "other" }),
          ksm({ ...pod, pod: "y", uid: "v" }),
        ],
      }),
    );
    joinObjects(inventory, "pod", "prod", parseObjects([record({ body_type: "DELETED" })]));
    expect(inventory.pods.map((p) => [p.cluster, p.namespace, p.name])).toEqual([
      ["prod", "other", "x"],
      ["other", "data", "x"],
      ["prod", "data", "y"],
    ]);
  });

  it.each([
    ["new", "old"],
    ["new", null],
    [undefined, null],
  ])("keeps pod uid %s when deletion uid is %s", (uid, deletedUid) => {
    const pod = { namespace: "data", pod: "x", phase: "Running", ...(uid && { uid }) };
    const inventory = buildInventory(results({ P1: [ksm(pod)] }));
    joinObjects(
      inventory,
      "pod",
      "prod",
      parseObjects([record({ uid: deletedUid, body_type: "DELETED" })]),
    );
    expect(inventory.pods).toHaveLength(1);
  });

  it("ignores a pod object whose uid is not the KSM current uid", () => {
    const pod = { namespace: "data", pod: "x", uid: "new" };
    const inventory = buildInventory(results({ P1: [ksm({ ...pod, phase: "Running" })] }));
    joinObjects(
      inventory,
      "pod",
      "prod",
      parseObjects([record({ uid: "old", qos_class: "Burstable" })]),
    );
    expect(inventory.pods[0].object).toBeNull();
    joinObjects(
      inventory,
      "pod",
      "prod",
      parseObjects([record({ uid: "new", qos_class: "Burstable" })]),
    );
    expect(inventory.pods[0].qos).toEqual({ cls: "Burstable", estimated: false });
  });

  it("prefers the observed QoS even when the metric estimate differs", () => {
    const pod = { namespace: "data", pod: "x", uid: "u" };
    const r = (resource: string, v: number) => ksm({ ...pod, container: "c", resource }, v);
    const inventory = buildInventory(
      results({
        P1: [ksm({ ...pod, phase: "Running" })],
        P10: [ksm({ ...pod, container: "c" })],
        P8: [r("cpu", 1), r("memory", 5)],
        P9: [r("cpu", 1), r("memory", 5)],
      }),
    );
    expect(inventory.pods[0].qos).toEqual({ cls: "Guaranteed", estimated: true });
    joinObjects(
      inventory,
      "pod",
      "prod",
      parseObjects([
        record({
          body_object_status: JSON.stringify({ qosClass: "Burstable" }),
          body_object_spec: JSON.stringify({
            initContainers: [{ name: "init-db", image: "busybox" }],
          }),
        }),
      ]),
    );
    expect(inventory.pods[0].qos).toEqual({ cls: "Burstable", estimated: false });
    expect(inventory.pods[0].containers.map((c) => [c.name, c.init])).toEqual([
      ["init-db", true],
      ["c", false],
    ]);
  });

  it("enriches with the newest generation only after a delete and recreate", () => {
    const inventory = buildInventory(
      results({ D1: [ksm({ namespace: "data", deployment: "x" }, 1)] }),
    );
    // The SQL keeps the latest record per identity; the new uid's ADDED is that record.
    joinObjects(
      inventory,
      "deployment",
      "prod",
      parseObjects([record({ uid: "new", body_type: "ADDED" })]),
    );
    expect(inventory.deployments[0].uid).toBe("new");
  });

  it("treats a latest record of DELETED as not observed", () => {
    const inventory = buildInventory(
      results({ D1: [ksm({ namespace: "data", deployment: "x" }, 1)] }),
    );
    joinObjects(inventory, "deployment", "prod", parseObjects([record({ body_type: "DELETED" })]));
    expect(inventory.deployments[0].object).toBeNull();
    expect(inventory.deployments[0].conditionsDerived).toBe(true);
  });

  it("treats malformed JSON as not observed without throwing", () => {
    expect(parseObjects([record({ body_object_spec: "{nope" })])).toEqual([]);
  });

  it("reads node roles and SchedulingDisabled from labels and spec", () => {
    const inventory = buildInventory(
      results({ N1: [ksm({ node: "n1", condition: "Ready", status: "true" })] }),
    );
    expect(inventory.nodes[0].roles).toBeNull();
    joinObjects(
      inventory,
      "node",
      "prod",
      parseObjects([
        record({
          k8s_namespace_name: null,
          event_name: "n1",
          labels: JSON.stringify({ "node-role.kubernetes.io/control-plane": "", zone: "a" }),
          unschedulable: true,
        }),
      ]),
    );
    expect(inventory.nodes[0].roles).toEqual(["control-plane"]);
    expect(inventory.nodes[0].unschedulable).toBe(true);
  });

  it("gives a node without role labels no roles", () => {
    const inventory = buildInventory(
      results({ N1: [ksm({ node: "n1", condition: "Ready", status: "true" })] }),
    );
    joinObjects(
      inventory,
      "node",
      "prod",
      parseObjects([record({ k8s_namespace_name: null, event_name: "n1", labels: "{}" })]),
    );
    expect(inventory.nodes[0].roles).toEqual([]);
  });

  it("reads a DaemonSet node selector and a CronJob's last schedule", () => {
    const inventory = buildInventory(
      results({
        DS1: [ksm({ namespace: "data", daemonset: "x" }, 1)],
        CJ1: [ksm({ namespace: "data", cronjob: "x", schedule: "*" })],
      }),
    );
    joinObjects(
      inventory,
      "daemonset",
      "prod",
      parseObjects([record({ node_selector: JSON.stringify({ disk: "ssd" }) })]),
    );
    joinObjects(
      inventory,
      "cronjob",
      "prod",
      parseObjects([record({ last_schedule: "2026-10-06T02:00:00Z" })]),
    );
    expect(inventory.daemonsets[0].nodeSelector).toEqual({ disk: "ssd" });
    expect(inventory.cronjobs[0].lastSchedule).toBe(Date.parse("2026-10-06T02:00:00Z") * 1000);
  });
});

describe("flatten-level aware object SQL", () => {
  afterEach(() => setStreamColumns(null));
  const build = () => ({
    ...Object.fromEntries(
      LIST_OBJECT_KINDS.map((k) => [
        `list ${k}`,
        objectListSql(k, "prod", ["data"], undefined, STREAM),
      ]),
    ),
    mapPod: objectListSql("pod", "prod", [], MAP_COLUMNS.pod, STREAM),
    mapNode: objectListSql("node", "prod", [], MAP_COLUMNS.node, STREAM),
    overviewPod: objectListSql("pod", "prod", [], OVERVIEW_COLUMNS.pod, STREAM),
    detail: objectDetailSql("pod", "prod", { namespace: "data", name: "x", uid: "u1" }, STREAM),
  });

  for (const [level, schema] of Object.entries(SCHEMAS)) {
    it(`reads only columns that exist at ${level}`, () => {
      registerStreamColumns(STREAM, schema);
      for (const [id, sql] of Object.entries(build())) {
        expect(missingColumns(sql, schema), id).toEqual([]);
      }
    });
  }

  it("leaves the level 3 SQL identical to the schema-less SQL", () => {
    const before = build();
    registerStreamColumns(STREAM, SCHEMAS["level 3"]);
    expect(build()).toEqual(before);
  });

  it("reads json parents from body_object at level 2 and keeps the aliases", () => {
    registerStreamColumns(STREAM, SCHEMAS["level 2"]);
    const sql = objectDetailSql("pod", "prod", { namespace: "data", name: "x", uid: null }, STREAM);
    expect(sql).toContain("json_get_json(body_object,'metadata') AS body_object_metadata");
    expect(sql).toContain("json_get_str(body_object,'metadata','uid') AS uid");
  });

  it("uses the flattened column at level 0 and a null for what cannot be rebuilt", () => {
    registerStreamColumns(STREAM, SCHEMAS["level 0"]);
    const sql = objectListSql("pod", "prod", [], undefined, STREAM);
    expect(sql).toContain("body_object_status_qosclass AS qos_class");
    expect(sql).toContain("body_object_metadata_uid AS uid");
    expect(sql).toContain("body_object_metadata_creationtimestamp AS created");
  });
});
