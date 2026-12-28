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
import "@/locales";
import { gt } from "@/types/i18n";
import {
  applyGraphCollapse,
  GROUP_PREFIX,
  type GEdge,
  type GNode,
} from "@/utils/traces/applyGraphCollapse";
import { foldAnchors, foldIncidentNeighbours, isFoldId, type FoldOptions } from "./incidentFold";
import type { IncidentOverlay } from "./incidentMap";

const node = (id: string, over: Partial<GNode> = {}): GNode =>
  ({ id, label: id, requests: 100, errors: 0, ...over }) as GNode;
const edge = (from: string | null, to: string, over: Partial<GEdge> = {}): GEdge => ({
  from,
  to,
  total_requests: 10,
  failed_requests: 0,
  error_rate: 0,
  p50_latency_ns: 1_000_000,
  p95_latency_ns: 2_000_000,
  p99_latency_ns: 3_000_000,
  ...over,
});

// `mon` and `sess` carry the incidents; s1-s3 are called by both, c1-c2 call `mon`, d1-d2 are `sess`'s callees.
const graph = () => ({
  nodes: [
    node("mon"),
    node("sess"),
    node("s1", { errors: 8 }),
    node("s2", { errors: 8 }),
    node("s3"),
    node("c1"),
    node("c2"),
    node("d1", { no_traffic: true, requests: 0 }),
    node("d2", { no_traffic: true, requests: 0 }),
    node("far"),
  ],
  edges: [
    edge("mon", "s1", { total_requests: 10, failed_requests: 1 }),
    edge("mon", "s2", { total_requests: 5, failed_requests: 2 }),
    edge("mon", "s3"),
    edge("sess", "s1"),
    edge("sess", "s2"),
    edge("sess", "s3"),
    edge("c1", "mon"),
    edge("c2", "mon"),
    edge("sess", "d1", { total_requests: 0, no_traffic: true }),
    edge("sess", "d2", { total_requests: 0, no_traffic: true }),
    edge("s1", "s2"),
    edge("s1", "far", { total_requests: 4 }),
    edge("s2", "far", { total_requests: 6 }),
  ],
});

const options = (over: Partial<FoldOptions> = {}): FoldOptions => ({
  anchors: new Set(["mon", "sess"]),
  pathNodes: new Set(),
  keep: new Set(),
  expanded: new Set(),
  enabled: true,
  t: gt,
  ...over,
});

const SHARED = `${GROUP_PREFIX}fold__shared__["mon","sess"]`;
const CALLERS = `${GROUP_PREFIX}fold__callers__["mon"]`;
const CALLEES = `${GROUP_PREFIX}fold__callees__["sess"]`;
const CALLEES_MON = `${GROUP_PREFIX}fold__callees__["mon"]`;

const ids = (g: { nodes: GNode[] }) => g.nodes.map((n) => n.id);
const edgeOf = (g: { edges: GEdge[] }, from: string | null, to: string) =>
  g.edges.find((e) => e.from === from && e.to === to);
const pairs = (g: { edges: GEdge[] }) => g.edges.map((e) => `${e.from}>${e.to}`).sort();

describe("infrastructure and the impact walk", () => {
  const withHost = () => {
    const g = graph();
    g.nodes.push(node("host:db-1", { service_type: "host", entity: { kind: "host" } }));
    g.nodes.push(node("host:db-2", { service_type: "host", entity: { kind: "host" } }));
    g.edges.push(edge("c1", "host:db-1"), edge("c2", "host:db-1"));
    g.edges.push(edge("mon", "host:db-2"), edge("sess", "host:db-2"));
    return g;
  };

  it("never folds an entity into a neighbour group", () => {
    const out = foldIncidentNeighbours(withHost(), options());

    expect(ids(out)).toContain("host:db-1");
    expect(ids(out)).toContain("host:db-2");
    expect(out.nodes.find((n) => n.id === SHARED)).toMatchObject({
      member_ids: ["s1", "s2", "s3"],
    });
  });

  it("never folds a pod, a workload or a Kubernetes node into a neighbour group", () => {
    const g = graph();
    const kinds = ["pod", "workload", "k8s_node"];
    for (const kind of kinds) {
      g.nodes.push(node(`k8s:${kind}:a`, { service_type: kind, entity: { kind } }));
      g.edges.push(edge("mon", `k8s:${kind}:a`), edge("sess", `k8s:${kind}:a`));
    }

    const out = foldIncidentNeighbours(g, options());

    for (const kind of kinds) expect(ids(out)).toContain(`k8s:${kind}:a`);
    expect(out.nodes.find((n) => n.id === SHARED)).toMatchObject({
      member_ids: ["s1", "s2", "s3"],
    });
  });

  it("places an incident anchored on a pod, a workload or a node on that entity", () => {
    const g = graph();
    const ids3 = ["k8s:pod:a", "k8s:workload:a", "k8s:node:a"];
    for (const id of ids3) g.nodes.push(node(id, { entity: { kind: id.split(":")[1] } }));
    const o: Pick<IncidentOverlay, "incidents" | "links"> = {
      incidents: ids3.map((id) => ({
        id: `i-${id}`,
        status: "open",
        severity: "P1",
        anchors: [id],
        first_alert_at: 1,
        last_alert_at: 2,
      })),
      links: [],
    };

    expect([...foldAnchors(o, g).anchors].sort()).toEqual([...ids3].sort());
  });

  it("keeps the nodes the impact walk added as themselves", () => {
    const o: Pick<IncidentOverlay, "incidents" | "links" | "walk"> = {
      incidents: [],
      links: [],
      walk: ["c1", "c2"],
    };
    const { pathNodes } = foldAnchors(o, graph());
    const out = foldIncidentNeighbours(graph(), options({ pathNodes }));

    expect(ids(out)).toEqual(expect.arrayContaining(["c1", "c2"]));
    expect(out.nodes.some((n) => n.id === CALLERS)).toBe(false);
  });

  it("anchors on the entity an incident names, not on a service", () => {
    const g = withHost();
    const o: Pick<IncidentOverlay, "incidents" | "links"> = {
      incidents: [
        {
          id: "disk",
          status: "open",
          severity: "P1",
          anchors: ["host:db-1"],
          first_alert_at: 1,
          last_alert_at: 2,
        },
      ],
      links: [],
    };

    expect([...foldAnchors(o, g).anchors]).toEqual(["host:db-1"]);
  });

  it("keeps the dependency an entity hangs off drawn, with its entity edge, and folds its siblings", () => {
    const g = {
      nodes: [
        node("mon"),
        node("pg", { service_type: "database" }),
        node("redis", { service_type: "database" }),
        node("kafka", { service_type: "queue" }),
        node("host:db-vm-1", { service_type: "host", entity: { kind: "host" } }),
      ],
      edges: [
        edge("mon", "pg"),
        edge("mon", "redis"),
        edge("mon", "kafka"),
        edge("pg", "host:db-vm-1", { edge_kind: "served_by", total_requests: 0 }),
      ],
    };

    const out = foldIncidentNeighbours(g, options({ anchors: new Set(["mon"]) }));

    expect(ids(out)).toEqual(["mon", "pg", CALLEES_MON, "host:db-vm-1"]);
    expect(edgeOf(out, "pg", "host:db-vm-1")).toMatchObject({ edge_kind: "served_by" });
    expect(edgeOf(out, "mon", "pg")).toBeTruthy();
  });
});

describe("foldIncidentNeighbours", () => {
  it("folds shared neighbours, callers and callees, each beside its anchors", () => {
    const out = foldIncidentNeighbours(graph(), options());
    expect(ids(out)).toEqual(["mon", "sess", SHARED, CALLERS, CALLEES, "far"]);
    const byId = new Map(out.nodes.map((n) => [n.id, n]));
    expect(byId.get(SHARED)).toMatchObject({
      is_group: true,
      member_ids: ["s1", "s2", "s3"],
      member_count: 3,
    });
    expect(byId.get(CALLERS)).toMatchObject({ is_group: true, member_ids: ["c1", "c2"] });
    expect(byId.get(CALLEES)).toMatchObject({ is_group: true, member_ids: ["d1", "d2"] });
  });

  it("counts members per ring tier and sums their requests and errors", () => {
    const out = foldIncidentNeighbours(graph(), options());
    const shared = out.nodes.find((n) => n.id === SHARED)!;
    expect(shared.member_health).toEqual({
      critical: 0,
      warning: 2,
      degraded: 0,
      healthy: 1,
      no_traffic: 0,
    });
    expect(shared).toMatchObject({ requests: 300, errors: 16 });
    expect(shared.no_traffic).toBeUndefined();
    expect(out.nodes.find((n) => n.id === CALLEES)!.no_traffic).toBe(true);
  });

  it("labels each fold with its count and says what it connects to", () => {
    const out = foldIncidentNeighbours(graph(), options());
    const byId = new Map(out.nodes.map((n) => [n.id, n]));
    expect(byId.get(SHARED)!.label).toBe("3 shared services ▸");
    expect(byId.get(CALLERS)!.label).toBe("2 callers ▸");
    expect(byId.get(CALLEES)!.label).toBe("2 callees ▸");
    expect(byId.get(SHARED)!.fold_tooltip).toEqual({
      title: "3 shared services",
      tiers: ["2 warning", "1 healthy"],
      connects: "Connected to mon, sess",
      hint: "Click to show them",
    });
    expect(byId.get(CALLERS)!.fold_tooltip.connects).toBe("Calling mon");
    expect(byId.get(CALLEES)!.fold_tooltip.connects).toBe("Called by sess");
    expect(byId.get(CALLEES)!.fold_tooltip.tiers).toEqual(["2 with no traffic"]);
  });

  it("files a node that both calls and is called by one anchor with its callees", () => {
    const g = {
      nodes: [node("mon"), node("a"), node("b")],
      edges: [edge("mon", "a"), edge("a", "mon"), edge("b", "mon")],
    };
    const out = foldIncidentNeighbours(g, options({ anchors: new Set(["mon"]) }));
    expect(ids(out)).toEqual(["mon", "a", "b"]);
    const both = {
      nodes: [node("mon"), node("a"), node("b")],
      edges: [edge("mon", "a"), edge("a", "mon"), edge("mon", "b")],
    };
    const folded = foldIncidentNeighbours(both, options({ anchors: new Set(["mon"]) }));
    expect(ids(folded)).toEqual(["mon", `${GROUP_PREFIX}fold__callees__["mon"]`]);
  });

  it("leaves a lone neighbour as itself", () => {
    const g = {
      nodes: [node("mon"), node("only"), node("c1"), node("c2")],
      edges: [edge("mon", "only"), edge("c1", "mon"), edge("c2", "mon")],
    };
    const out = foldIncidentNeighbours(g, options({ anchors: new Set(["mon"]) }));
    expect(ids(out)).toEqual(["mon", "only", CALLERS]);
  });

  it("keeps critical, path, kept and searched nodes, and nodes no anchor touches", () => {
    const g = graph();
    g.nodes.find((n) => n.id === "s1")!.errors = 50;
    const out = foldIncidentNeighbours(
      g,
      options({ pathNodes: new Set(["s2"]), keep: new Set(["c1"]) }),
    );
    expect(ids(out)).toEqual(["mon", "sess", "s1", "s2", "s3", "c1", "c2", CALLEES, "far"]);
  });

  it("leaves a kind boundary node alone", () => {
    const g = {
      nodes: [
        node("mon"),
        node("__group_database__mon", { is_group: true, member_ids: ["db1", "db2"] }),
        node("c1"),
        node("c2"),
      ],
      edges: [edge("mon", "__group_database__mon"), edge("c1", "mon"), edge("c2", "mon")],
    };
    const out = foldIncidentNeighbours(g, options({ anchors: new Set(["mon"]) }));
    expect(ids(out)).toEqual(["mon", "__group_database__mon", CALLERS]);
    expect(edgeOf(out, "mon", "__group_database__mon")).toBe(g.edges[0]);
  });

  it("re-points a collapsed fold's edges onto it, summed per direction", () => {
    const out = foldIncidentNeighbours(graph(), options());
    expect(pairs(out)).toEqual(
      [
        `mon>${SHARED}`,
        `sess>${SHARED}`,
        `${CALLERS}>mon`,
        `sess>${CALLEES}`,
        `${SHARED}>far`,
      ].sort(),
    );
    expect(edgeOf(out, "mon", SHARED)).toMatchObject({
      total_requests: 25,
      failed_requests: 3,
      error_rate: undefined,
      p99_latency_ns: undefined,
    });
    expect(edgeOf(out, SHARED, "far")).toMatchObject({ total_requests: 10 });
  });

  it("keeps a lone edge's own rate and latencies when it is all a fold edge carries", () => {
    const g = {
      nodes: [node("mon"), node("c1"), node("c2"), node("x")],
      edges: [
        edge("c1", "mon", { error_rate: 7 }),
        edge("c2", "mon", { total_requests: 0 }),
        edge("c1", "x", { error_rate: 9 }),
      ],
    };
    const out = foldIncidentNeighbours(g, options({ anchors: new Set(["mon"]) }));
    expect(edgeOf(out, CALLERS, "mon")).toMatchObject({
      total_requests: 10,
      error_rate: undefined,
    });
    expect(edgeOf(out, CALLERS, "x")).toMatchObject({ error_rate: 9, p99_latency_ns: 3_000_000 });
  });

  it("marks a fold edge quiet only while every edge it sums is quiet", () => {
    const out = foldIncidentNeighbours(graph(), options());
    expect(edgeOf(out, "sess", CALLEES)!.no_traffic).toBe(true);
    const g = graph();
    g.edges.find((e) => e.to === "d2")!.no_traffic = undefined;
    const mixed = foldIncidentNeighbours(g, options());
    expect(edgeOf(mixed, "sess", CALLEES)!.no_traffic).toBe(false);
  });

  it("drops edges inside a fold and sums those between two folds", () => {
    const out = foldIncidentNeighbours(graph(), options());
    expect(out.edges.some((e) => e.from === SHARED && e.to === SHARED)).toBe(false);
    expect(out.edges).toHaveLength(5);
    const g = graph();
    g.edges.push(edge("c1", "s3", { total_requests: 3 }), edge("c2", "s1", { total_requests: 4 }));
    expect(edgeOf(foldIncidentNeighbours(g, options()), CALLERS, SHARED)).toMatchObject({
      total_requests: 7,
    });
  });

  it("opens a fold as a hub between its anchors and its members", () => {
    const out = foldIncidentNeighbours(graph(), options({ expanded: new Set([SHARED, CALLERS]) }));
    expect(ids(out)).toEqual([
      "mon",
      "sess",
      SHARED,
      "s1",
      "s2",
      "s3",
      CALLERS,
      "c1",
      "c2",
      CALLEES,
      "far",
    ]);
    const shared = out.nodes.find((n) => n.id === SHARED)!;
    expect(shared).toMatchObject({ label: "3 shared services ▾", is_expanded: true });
    expect(shared.fold_tooltip.hint).toBe("Click to fold them");
    expect(edgeOf(out, "mon", SHARED)).toMatchObject({ total_requests: 25, failed_requests: 3 });
    expect(edgeOf(out, SHARED, "s1")).toMatchObject({ total_requests: 20, failed_requests: 1 });
    expect(edgeOf(out, SHARED, "s3")).toMatchObject({ total_requests: 20 });
    expect(edgeOf(out, "c1", CALLERS)).toMatchObject({ total_requests: 10, error_rate: 0 });
    expect(edgeOf(out, CALLERS, "mon")).toMatchObject({ total_requests: 20 });
    expect(edgeOf(out, "s1", "s2")).toBeTruthy();
    expect(edgeOf(out, "s1", "far")).toBeTruthy();
    expect(edgeOf(out, "mon", "s1")).toBeUndefined();
  });

  it("returns the graph itself when disabled, with no anchor drawn, or with nothing to fold", () => {
    const g = graph();
    expect(foldIncidentNeighbours(g, options({ enabled: false }))).toBe(g);
    expect(foldIncidentNeighbours(g, options({ anchors: new Set() }))).toBe(g);
    expect(foldIncidentNeighbours(g, options({ anchors: new Set(["gone"]) }))).toBe(g);
    const small = { nodes: [node("mon"), node("a")], edges: [edge("mon", "a")] };
    expect(foldIncidentNeighbours(small, options())).toBe(small);
  });

  it("names a fold by its kind and anchors alone, so the id survives a reload", () => {
    const g = graph();
    const reordered = { nodes: [...g.nodes].reverse(), edges: [...g.edges].reverse() };
    const before = ids(foldIncidentNeighbours(g, options())).filter(isFoldId).sort();
    const after = ids(foldIncidentNeighbours(reordered, options())).filter(isFoldId).sort();
    expect(after).toEqual(before);
    for (const id of before) expect(id.startsWith(`${GROUP_PREFIX}fold__`)).toBe(true);
  });

  it("leaves a fold's members unfolded when a service already holds its id", () => {
    const g = graph();
    g.nodes.push(node(CALLERS));
    const out = foldIncidentNeighbours(g, options());
    expect(ids(out).filter((id) => id === CALLERS)).toHaveLength(1);
    expect(ids(out)).toEqual(expect.arrayContaining(["c1", "c2", SHARED, CALLEES]));
  });

  it("reads a kind boundary's id as no fold", () => {
    const collapsed = applyGraphCollapse(
      {
        nodes: [node("svc"), node("db1", { service_type: "database" })],
        edges: [edge("svc", "db1")],
      },
      { mode: "collapsed", expandedKinds: new Set(), hiddenKinds: new Set(), threshold: 1 },
    );
    const boundary = collapsed.nodes.find((n) => n.is_group)!;
    expect(isFoldId(boundary.id)).toBe(false);
  });
});

describe("foldAnchors", () => {
  it("maps incident services and link path hops to their nodes, as the overlay does", () => {
    const overlay: Pick<IncidentOverlay, "incidents" | "links"> = {
      incidents: [
        {
          id: "a",
          status: "open",
          severity: "P1",
          service: "Monitoring",
          first_alert_at: 1,
          last_alert_at: 1,
        },
        { id: "b", status: "open", severity: "P2", first_alert_at: 1, last_alert_at: 1 },
        {
          id: "c",
          status: "open",
          severity: "P2",
          service: "absent",
          first_alert_at: 1,
          last_alert_at: 1,
        },
      ],
      links: [
        {
          from: "a",
          to: "c",
          kind: "likely_cause",
          updated_at: 1,
          path: [
            { client: "gateway", server: "Monitoring", trace_stream: "default", evidence: [] },
          ],
        },
      ],
    };
    const full = {
      nodes: [
        node("mon", { label: "Monitoring" }),
        node("gateway"),
        node("__group_database__mon", { label: "Monitoring", is_group: true }),
      ],
    };
    expect(foldAnchors(overlay, full)).toEqual({
      anchors: new Set(["mon"]),
      pathNodes: new Set(["gateway", "mon"]),
    });
  });

  it("resolves a cable hop's labels as no service, though a service bears the same name", () => {
    const overlay: Pick<IncidentOverlay, "incidents" | "links"> = {
      incidents: [],
      links: [
        {
          from: "a",
          to: "b",
          kind: "likely_cause",
          updated_at: 1,
          path: [
            {
              kind: "cable",
              client: "gateway",
              server: "Monitoring",
              client_node: "net:gateway",
              server_node: "net:monitoring",
              trace_stream: "",
              evidence: [],
            },
            { kind: "call", client: "web", server: "gateway", trace_stream: "d", evidence: [] },
          ],
        },
      ],
    };
    const full = { nodes: [node("mon", { label: "Monitoring" }), node("gateway"), node("web")] };

    expect(foldAnchors(overlay, full).pathNodes).toEqual(new Set(["web", "gateway"]));
  });
});
