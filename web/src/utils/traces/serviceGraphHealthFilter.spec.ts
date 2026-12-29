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

import { describe, it, expect } from "vitest";
import {
  countNodesByHealth,
  countNodesByKind,
  filterServiceGraph,
  nodeHealthTier,
} from "./serviceGraphHealthFilter";

const node = (id: string, errorRate: number, extra: Record<string, unknown> = {}) => ({
  id,
  label: id,
  error_rate: errorRate,
  ...extra,
});

// api(healthy) -> db(critical), api -> cache(degraded), web(warning) -> api, lonely(critical) isolated
const graph = {
  nodes: [
    node("api", 0),
    node("db", 20, { service_type: "database" }),
    node("cache", 2),
    node("web", 7),
    node("lonely", 50),
  ],
  edges: [
    { from: "api", to: "db" },
    { from: "api", to: "cache" },
    { from: "web", to: "api" },
  ],
};

const ids = (items: { id: string }[]) => items.map((n) => n.id).sort();
const edgeIds = (edges: { from: string; to: string }[]) => edges.map((e) => `${e.from}>${e.to}`);

describe("nodeHealthTier", () => {
  it("uses the same thresholds as the graph border colours", () => {
    expect(nodeHealthTier(node("a", 0.5))).toBe("healthy");
    expect(nodeHealthTier(node("a", 1))).toBe("degraded");
    expect(nodeHealthTier(node("a", 5.5))).toBe("warning");
    expect(nodeHealthTier(node("a", 10.1))).toBe("critical");
    expect(nodeHealthTier({ id: "a", label: "a", requests: 10, errors: 3 })).toBe("critical");
  });
});

describe("countNodesByHealth", () => {
  it("counts real nodes per tier and skips boundary groups", () => {
    const counts = countNodesByHealth([
      ...graph.nodes,
      node("__group_external", 90, { is_group: true }),
    ]);
    expect(counts).toEqual({ healthy: 1, degraded: 1, warning: 1, critical: 2 });
  });

  it("skips an infrastructure entity, which has no calls and so no tier", () => {
    const counts = countNodesByHealth([
      ...graph.nodes,
      { id: "host:db-1", label: "db-1", service_type: "host", entity: { kind: "host" } },
    ]);
    expect(counts).toEqual({ healthy: 1, degraded: 1, warning: 1, critical: 2 });
  });

  it("skips a node with no traffic in the window, which has no tier", () => {
    const counts = countNodesByHealth([...graph.nodes, node("ledger", 0, { no_traffic: true })]);
    expect(counts.healthy).toBe(1);
  });
});

describe("countNodesByKind", () => {
  it("totals every kind, agent, tool and model included", () => {
    const counts = countNodesByKind([
      { id: "s", label: "s" },
      { id: "d", label: "d", service_type: "database" },
      { id: "q", label: "q", service_type: "queue" },
      { id: "e", label: "e", service_type: "external" },
      { id: "r", label: "r", service_type: "rpc" },
      { id: "a", label: "a", service_type: "agent" },
      { id: "t", label: "t", service_type: "tool" },
      { id: "m", label: "m", service_type: "model" },
      { id: "h", label: "h", service_type: "host", entity: {} },
      { id: "z", label: "z", service_type: "managed_db", entity: {} },
      { id: "p", label: "p", service_type: "pod", entity: {} },
      { id: "w", label: "w", service_type: "workload", entity: {} },
      { id: "k", label: "k", service_type: "k8s_node", entity: {} },
      { id: "n", label: "n", service_type: "net_device", entity: {} },
      { id: "u", label: "u", service_type: "something-new" },
      { id: "g", label: "g", service_type: "external", is_group: true },
    ]);
    const { total, ...kinds } = counts;
    expect(kinds).toEqual({
      service: 2,
      database: 1,
      queue: 1,
      external: 1,
      rpc: 1,
      agent: 1,
      tool: 1,
      model: 1,
      host: 1,
      managed_db: 1,
      pod: 1,
      workload: 1,
      k8s_node: 1,
      net_device: 1,
    });
    expect(total).toBe(15);
    expect(total).toBe(Object.values(kinds).reduce((a, b) => a + b, 0));
  });
});

describe("filterServiceGraph", () => {
  it("returns the whole graph when no rule is active", () => {
    const out = filterServiceGraph(graph, {});
    expect(ids(out.nodes)).toEqual(ids(graph.nodes));
    expect(out.edges).toHaveLength(3);
  });

  it("keeps edges touching a selected tier, their endpoints, and isolated matches", () => {
    const out = filterServiceGraph(graph, { tiers: ["critical"] });
    expect(edgeIds(out.edges)).toEqual(["api>db"]);
    expect(ids(out.nodes)).toEqual(["api", "db", "lonely"]);
  });

  it("never matches a node with no traffic to a tier", () => {
    const quiet = { nodes: [node("ledger", 0, { no_traffic: true })], edges: [] };
    expect(filterServiceGraph(quiet, { tiers: ["healthy"] }).nodes).toEqual([]);
  });

  it("ORs several selected tiers", () => {
    const out = filterServiceGraph(graph, { tiers: ["critical", "warning"] });
    expect(edgeIds(out.edges)).toEqual(["api>db", "web>api"]);
    expect(ids(out.nodes)).toEqual(["api", "db", "lonely", "web"]);
  });

  it("keeps an isolated entity whose label the search matches, and no other isolated node", () => {
    const only = {
      nodes: [node("db-vm-1", 0, { service_type: "host", entity: {} }), node("lonely-svc", 0)],
      edges: [],
    };

    expect(ids(filterServiceGraph(only, { search: "db-vm" }).nodes)).toEqual(["db-vm-1"]);
    expect(filterServiceGraph(only, { search: "lonely" }).nodes).toEqual([]);
    expect(filterServiceGraph(only, { search: "nothing" }).nodes).toEqual([]);
  });

  it("keeps a critical service's host with it, and drops a healthy service's host", () => {
    const withHosts = {
      nodes: [
        node("hot", 50),
        node("calm", 0),
        node("host:hot", 0, { service_type: "host", entity: {} }),
        node("host:calm", 0, { service_type: "host", entity: {} }),
      ],
      edges: [
        { from: "hot", to: "host:hot" },
        { from: "calm", to: "host:calm" },
      ],
    };

    const out = filterServiceGraph(withHosts, { tiers: ["critical"] });

    expect(ids(out.nodes)).toEqual(["host:hot", "hot"]);
    expect(edgeIds(out.edges)).toEqual(["hot>host:hot"]);
  });

  it("keeps search-only behaviour: no isolated nodes", () => {
    const out = filterServiceGraph(graph, { search: "LONE" });
    expect(out.nodes).toEqual([]);
    expect(out.edges).toEqual([]);
  });

  it("ANDs search with the health filter on each edge", () => {
    const out = filterServiceGraph(graph, { search: "cache", tiers: ["critical"] });
    expect(out.edges).toEqual([]);
    expect(out.nodes).toEqual([]);

    const both = filterServiceGraph(graph, { search: "api", tiers: ["degraded"] });
    expect(edgeIds(both.edges)).toEqual(["api>cache"]);
    expect(ids(both.nodes)).toEqual(["api", "cache"]);
  });

  it("keeps an isolated health match only when it also matches the search", () => {
    expect(ids(filterServiceGraph(graph, { search: "lone", tiers: ["critical"] }).nodes)).toEqual([
      "lonely",
    ]);
    expect(ids(filterServiceGraph(graph, { search: "web", tiers: ["critical"] }).nodes)).toEqual(
      [],
    );
  });
});
