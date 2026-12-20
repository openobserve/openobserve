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
import { applyGraphCollapse } from "@/utils/traces/applyGraphCollapse";
import {
  aroundServices,
  findFocusNode,
  focusTarget,
  groupByRelation,
  highestSeverity,
  incidentLabel,
  incidentMapWindow,
  incidentNodeIds,
  incidentsOnNode,
  linkEvidenceText,
  linksOfIncident,
  MAP_WINDOW_US,
  mapIncidentOf,
  overlayView,
  serviceNodeIds,
  type IncidentLinkView,
  type IncidentOverlay,
  type MapIncident,
  type RelatedIncident,
} from "./incidentMap";

const US = 1_000_000;
const T0 = Date.UTC(2026, 11, 12, 8, 0, 0) * 1000;

const incident = (id: string, service: string | undefined, over: Partial<MapIncident> = {}) => ({
  id,
  title: `${id} title`,
  status: "open" as const,
  severity: "P3" as const,
  service,
  first_alert_at: T0,
  last_alert_at: T0 + 60 * US,
  ...over,
});

const link = (
  from: string,
  to: string,
  kind: IncidentLinkView["kind"] = "likely_cause",
): IncidentLinkView => ({
  from,
  to,
  kind,
  updated_at: T0,
  path: [
    {
      client: "checkout",
      server: "payments",
      trace_stream: "default",
      evidence: [{ type: "errors", failed: 40, total: 100, ratio: 0.4, since: T0 + 120 * US }],
    },
  ],
});

const overlay = (over: Partial<IncidentOverlay> = {}): IncidentOverlay => ({
  incidents: [],
  more: 0,
  links: [],
  not_on_graph: [],
  ...over,
});

const node = (id: string, service_type?: string) => ({ id, label: id, service_type });
const edge = (from: string | null, to: string) => ({ from, to });

describe("highestSeverity", () => {
  it("picks the most severe of the list", () => {
    expect(highestSeverity(["P3", "P1", "P2"])).toBe("P1");
    expect(highestSeverity(["P4", "P3"])).toBe("P3");
    expect(highestSeverity([])).toBe("P4");
  });
});

describe("incidentsOnNode", () => {
  it("matches an incident to the node drawn under its service name", () => {
    const o = overlay({ incidents: [incident("a", "payments"), incident("b", "checkout")] });
    expect(incidentsOnNode(o, { id: "payments-1", label: "payments" }).map((i) => i.id)).toEqual([
      "a",
    ]);
    expect(incidentsOnNode(o, { id: "inventory" })).toEqual([]);
  });
});

describe("incidentsOnNode with anchors", () => {
  it("places an incident on its anchors, not on a service it also names", () => {
    const o = overlay({
      incidents: [incident("db", "orders", { anchors: ["host:db-1", "dep:pg"] })],
    });

    expect(incidentsOnNode(o, node("host:db-1")).map((i) => i.id)).toEqual(["db"]);
    expect(incidentsOnNode(o, node("dep:pg")).map((i) => i.id)).toEqual(["db"]);
    expect(incidentsOnNode(o, node("orders"))).toEqual([]);
  });

  it("never matches an entity's label to a service name", () => {
    const o = overlay({ incidents: [incident("a", "orders")] });
    const host = { id: "host:orders", label: "orders", entity: {} };

    expect(incidentsOnNode(o, host)).toEqual([]);
    expect(incidentsOnNode(o, node("orders")).map((i) => i.id)).toEqual(["a"]);
  });

  it("places an incident with empty or no anchors on its service", () => {
    const o = overlay({
      incidents: [incident("a", "orders", { anchors: [] }), incident("b", "orders")],
    });

    expect(incidentsOnNode(o, node("orders")).map((i) => i.id)).toEqual(["a", "b"]);
  });
});

describe("serviceNodeIds and incidentNodeIds", () => {
  const entity = { id: "host:orders", label: "orders", service_type: "host", entity: {} };

  it("keeps a host named like a service from taking the service's name", () => {
    const nodeFor = serviceNodeIds({ nodes: [entity, node("orders")] });

    expect(nodeFor.get("orders")).toBe("orders");
    expect(nodeFor.get("host:orders")).toBe("host:orders");
  });

  it("resolves anchors by node id and a service by name, dropping what is not drawn", () => {
    const nodeFor = serviceNodeIds({ nodes: [entity, node("orders"), node("pg", "database")] });

    expect(
      incidentNodeIds({ service: "orders", anchors: ["host:orders", "pg", "gone"] }, nodeFor),
    ).toEqual(["host:orders", "pg"]);
    expect(incidentNodeIds({ service: "orders" }, nodeFor)).toEqual(["orders"]);
    expect(incidentNodeIds({ service: undefined, anchors: [] }, nodeFor)).toEqual([]);
  });
});

describe("findFocusNode", () => {
  const host = { id: "host:orders", label: "orders", service_type: "host", entity: {} };
  const nodes = [host, node("orders"), node("pg")];

  it("finds a service by name even when a host of that name sorts first", () => {
    expect(findFocusNode(nodes, "orders")).toBe(nodes[1]);
  });

  it("finds an entity by its id, and nothing by an entity's label alone", () => {
    expect(findFocusNode(nodes, "host:orders")).toBe(host);
    expect(findFocusNode([host], "orders")).toBeUndefined();
  });

  it("prefers an id match over a label match", () => {
    const byLabel = { id: "a", label: "pg" };
    const byId = { id: "pg", label: "other" };
    expect(findFocusNode([byLabel, byId], "pg")).toBe(byId);
  });
});

describe("focusTarget", () => {
  const subject = { id: "db", service: undefined };

  it("is the service when the incident sits on one", () => {
    const o = overlay({ incidents: [incident("db", "orders")] });

    expect(focusTarget(o, { id: "db", service: "orders" })).toBe("orders");
    expect(
      focusTarget(overlay({ incidents: [incident("db", "orders", { anchors: [] })] }), subject),
    ).toBe("orders");
  });

  it("is the first anchor when the incident sits on infrastructure", () => {
    const o = overlay({
      incidents: [incident("db", undefined, { anchors: ["host:db-1", "host:db-2"] })],
    });

    expect(focusTarget(o, subject)).toBe("host:db-1");
  });

  it("is the first anchor even when the incident's own service was not drawn", () => {
    const o = overlay({ incidents: [incident("db", "ghost", { anchors: ["host:db-1"] })] });

    expect(focusTarget(o, { id: "db", service: "ghost" })).toBe("host:db-1");
  });

  it("falls back to the service before the overlay loads, and to nothing without one", () => {
    expect(focusTarget(null, { id: "db", service: "orders" })).toBe("orders");
    expect(focusTarget(null, subject)).toBeNull();
    expect(focusTarget(overlay({ incidents: [incident("other", "x")] }), subject)).toBeNull();
  });
});

describe("mapIncidentOf", () => {
  it("reads the service from group_values and none for an alert-id-keyed incident", () => {
    const base = { ...incident("a", undefined), group_values: { service: "payments" } };
    expect(mapIncidentOf(base).service).toBe("payments");
    expect(mapIncidentOf({ ...base, group_values: { alert_id: "x" } }).service).toBeUndefined();
    expect(mapIncidentOf({ ...base, group_values: undefined }).service).toBeUndefined();
  });
});

describe("linksOfIncident and groupByRelation", () => {
  const o = overlay({
    incidents: [
      incident("pay", "payments"),
      incident("co", "checkout"),
      incident("led", "ledger"),
      incident("ref", "refunds"),
    ],
    links: [
      link("pay", "co"),
      link("co", "ref"),
      link("co", "led", "possibly_related"),
      link("ref", "gone"),
    ],
  });

  it("sees each link from the incident's side", () => {
    const seen = linksOfIncident(o, "co").map((r) => [r.incident.id, r.relation]);
    expect(seen).toEqual([
      ["pay", "caused_by"],
      ["ref", "causing"],
      ["led", "related"],
    ]);
  });

  it("drops a link whose other end is not on the map", () => {
    expect(linksOfIncident(o, "ref").map((r) => r.incident.id)).toEqual(["co"]);
  });

  it("treats possibly related as related from either end", () => {
    expect(linksOfIncident(o, "led")[0].relation).toBe("related");
  });

  it("groups caused by, then causing, then related, each in response order", () => {
    const items: RelatedIncident[] = [
      { incident: incident("r1", "a"), relation: "related", link: link("x", "r1") },
      { incident: incident("c1", "b"), relation: "causing", link: link("x", "c1") },
      { incident: incident("b1", "c"), relation: "caused_by", link: link("b1", "x") },
      { incident: incident("c2", "d"), relation: "causing", link: link("x", "c2") },
    ];
    const groups = groupByRelation(items);
    expect(groups.map((g) => g.relation)).toEqual(["caused_by", "causing", "related"]);
    expect(groups[1].items.map((i) => i.incident.id)).toEqual(["c1", "c2"]);
  });

  it("leaves out a relation with no items", () => {
    expect(groupByRelation([])).toEqual([]);
  });
});

describe("incidentLabel", () => {
  it("joins service and title, and drops whichever half is missing", () => {
    expect(incidentLabel(gt, incident("a", "payments", { title: "High 5xx rate" }))).toBe(
      "payments · High 5xx rate",
    );
    expect(incidentLabel(gt, incident("a", "payments", { title: undefined }))).toBe("payments");
    expect(incidentLabel(gt, incident("a", undefined, { title: "Pod restarts" }))).toBe(
      "Pod restarts",
    );
    expect(incidentLabel(gt, incident("a", undefined, { title: undefined }))).toBe(
      "Untitled incident",
    );
  });
});

describe("linkEvidenceText", () => {
  it("says when the calls started failing", () => {
    expect(linkEvidenceText(gt, link("a", "b"), "UTC")).toBe(
      "Calls from checkout to payments failing since 08:02.",
    );
  });

  it("uses the first hop that carries evidence, and none when no hop does", () => {
    const view = {
      ...link("a", "b"),
      path: [
        { client: "web", server: "checkout", trace_stream: "default", evidence: [] },
        ...link("a", "b").path,
      ],
    };
    expect(linkEvidenceText(gt, view, "UTC")).toContain("checkout to payments");
    expect(linkEvidenceText(gt, { ...view, path: [view.path[0]] }, "UTC")).toBeNull();
  });
});

describe("linkEvidenceText for cables", () => {
  const cableLink = (evidence: IncidentLinkView["path"][number]["evidence"]): IncidentLinkView => ({
    from: "a",
    to: "b",
    kind: "likely_cause",
    updated_at: T0,
    path: [
      {
        kind: "cable",
        client: "leaf-3",
        server: "spine-1",
        client_node: "net:leaf-3",
        server_node: "net:spine-1",
        trace_stream: "",
        metric_streams: ["gnmi_interface_oper_status"],
        evidence,
      },
    ],
  });
  const since = T0 + 120 * US;

  it("says the links between two devices are down, and since when", () => {
    const view = cableLink([{ type: "ports_down", failed: 3, total: 4, since }]);

    expect(linkEvidenceText(gt, view, "UTC")).toBe(
      "Links between leaf-3 and spine-1 down since 08:02.",
    );
  });

  it("says the server end is cut off from the network, and since when", () => {
    const view = cableLink([{ type: "cut_off", failed: 4, total: 4, since }]);

    expect(linkEvidenceText(gt, view, "UTC")).toBe("spine-1 cut off from the network since 08:02.");
  });

  it("reads a hop with no kind as a call, and keeps the errors sentence", () => {
    const [hop] = link("a", "b").path;

    expect(hop.kind).toBeUndefined();
    expect(linkEvidenceText(gt, link("a", "b"), "UTC")).toBe(
      "Calls from checkout to payments failing since 08:02.",
    );
  });

  it("takes the first hop with evidence whichever its type", () => {
    const view = {
      ...link("a", "b"),
      path: [
        ...cableLink([{ type: "cut_off", failed: 4, total: 4, since }]).path,
        ...link("a", "b").path,
      ],
    };

    expect(linkEvidenceText(gt, view, "UTC")).toBe("spine-1 cut off from the network since 08:02.");
  });
});

describe("aroundServices", () => {
  it("lists the incident's service, then its linked incidents', once each", () => {
    const related: RelatedIncident[] = [
      { incident: incident("a", "checkout"), relation: "causing", link: link("x", "a") },
      { incident: incident("b", "payments"), relation: "related", link: link("x", "b") },
      { incident: incident("c", undefined), relation: "related", link: link("x", "c") },
    ];
    expect(aroundServices("payments", related)).toEqual(["payments", "checkout"]);
    expect(aroundServices(undefined, related)).toEqual(["checkout", "payments"]);
    expect(aroundServices("payments", [])).toEqual(["payments"]);
  });
});

describe("incidentMapWindow", () => {
  const now = T0 + 3600 * US;

  it("ends now for an open or acknowledged incident", () => {
    for (const status of ["open", "acknowledged"]) {
      expect(incidentMapWindow({ status, first_alert_at: T0 }, now)).toEqual({
        startTime: now - MAP_WINDOW_US,
        endTime: now,
      });
    }
  });

  it("covers the 15 minutes after onset once resolved", () => {
    expect(incidentMapWindow({ status: "resolved", first_alert_at: T0 }, now)).toEqual({
      startTime: T0,
      endTime: T0 + 15 * 60 * US,
    });
  });
});

describe("overlayView", () => {
  // `svc` calls three databases and three externals; the collapse folds them into one group each.
  const fanOut = () => {
    const databases = ["db1", "db2", "db3"].map((id) => node(id, "database"));
    const externals = ["ext1", "ext2", "ext3"].map((id) => node(id, "external"));
    const members = [...databases, ...externals];
    const nodes = [node("web"), node("svc"), ...members];
    const edges = [
      edge("web", "svc"),
      ...members.map((m) => ({ from: "svc", to: m.id, total_requests: 1, failed_requests: 0 })),
    ];
    const full = { nodes, edges };
    const shown = applyGraphCollapse(
      {
        nodes: nodes.map((n) => ({ ...n, requests: 1, errors: 0 })) as never,
        edges: edges.map((e) => ({ total_requests: 1, failed_requests: 0, ...e })),
      },
      { mode: "collapsed", expandedKinds: new Set(), hiddenKinds: new Set(), threshold: 1 },
    );
    return { full, shown };
  };

  it("badges the entity an incident is anchored on, and draws links between anchors", () => {
    const o = overlay({
      incidents: [
        incident("disk", undefined, { severity: "P1", anchors: ["host:db-1"] }),
        incident("slow", "orders"),
      ],
      links: [link("disk", "slow")],
    });
    const graph = {
      nodes: [node("orders"), { id: "host:db-1", label: "db-1", service_type: "host", entity: {} }],
      edges: [edge("orders", "host:db-1")],
    };

    const { badges, links } = overlayView(o, graph, graph);

    expect(badges.get("host:db-1")).toEqual({ count: 1, severity: "P1" });
    expect(badges.get("orders")).toEqual({ count: 1, severity: "P3" });
    expect(links).toEqual([{ source: "host:db-1", target: "orders", kind: "likely_cause" }]);
  });

  it("badges a dependency a level-6 anchor names, and each node of an incident with two anchors", () => {
    const o = overlay({
      incidents: [incident("db", undefined, { anchors: ["pg", "pg-replica"] })],
    });
    const graph = {
      nodes: [node("pg", "database"), node("pg-replica", "database")],
      edges: [],
    };

    const { badges } = overlayView(o, graph, graph);

    expect([...badges.keys()].sort()).toEqual(["pg", "pg-replica"]);
  });

  it("counts incidents per node and shows the highest severity", () => {
    const o = overlay({
      incidents: [
        incident("a", "svc", { severity: "P3" }),
        incident("b", "svc", { severity: "P1" }),
        incident("c", "web", { severity: "P4" }),
      ],
    });
    const graph = { nodes: [node("web"), node("svc")], edges: [edge("web", "svc")] };
    const { badges } = overlayView(o, graph, graph);
    expect(badges.get("svc")).toEqual({ count: 2, severity: "P1" });
    expect(badges.get("web")).toEqual({ count: 1, severity: "P4" });
  });

  it("hands a collapsed group the badges of its members", () => {
    const { full, shown } = fanOut();
    const groupIds = shown.nodes.filter((n) => n.is_group).map((n) => n.id);
    expect(groupIds).toEqual(["__group_database__svc", "__group_external__svc"]);
    const o = overlay({
      incidents: [
        incident("a", "db1", { severity: "P2" }),
        incident("b", "db3", { severity: "P4" }),
        incident("c", "ext2", { severity: "P3" }),
        incident("d", "svc", { severity: "P1" }),
      ],
    });
    const { badges } = overlayView(o, shown, full);
    expect(badges.get("__group_database__svc")).toEqual({ count: 2, severity: "P2" });
    expect(badges.get("__group_external__svc")).toEqual({ count: 1, severity: "P3" });
    expect(badges.get("svc")).toEqual({ count: 1, severity: "P1" });
    expect(badges.has("db1")).toBe(false);
  });

  it("draws a link to a folded node on its group, and none inside one group", () => {
    const { full, shown } = fanOut();
    const o = overlay({
      incidents: [
        incident("cause", "db1"),
        incident("effect", "svc"),
        incident("sibling", "db2"),
        incident("other", "ext1"),
      ],
      links: [
        link("cause", "effect"),
        link("cause", "sibling"),
        link("effect", "other", "possibly_related"),
      ],
    });
    const { links } = overlayView(o, shown, full);
    expect(links).toEqual([
      { source: "__group_database__svc", target: "svc", kind: "likely_cause" },
      { source: "svc", target: "__group_external__svc", kind: "possibly_related" },
    ]);
  });

  describe("arrow dedupe", () => {
    const graph = { nodes: [node("web"), node("svc")], edges: [edge("web", "svc")] };
    const many = (prefix: string, service: string) =>
      Array.from({ length: 50 }, (_, i) => incident(`${prefix}${i}`, service));

    it("draws one arrow for 50 incidents on each of two linked services", () => {
      const a = many("a", "web");
      const b = many("b", "svc");
      const links = a.flatMap((x) => b.map((y) => link(x.id, y.id)));
      const o = overlay({ incidents: [...a, ...b], links });
      expect(overlayView(o, graph, graph).links).toEqual([
        { source: "web", target: "svc", kind: "likely_cause" },
      ]);
    });

    it("keeps the strongest kind among links on one pair", () => {
      const o = overlay({
        incidents: [incident("a1", "web"), incident("a2", "web"), incident("b", "svc")],
        links: [
          link("a1", "b", "possibly_related"),
          link("a2", "b"),
          link("a1", "b", "possibly_related"),
        ],
      });
      expect(overlayView(o, graph, graph).links).toEqual([
        { source: "web", target: "svc", kind: "likely_cause" },
      ]);
    });

    it("draws two arrows for opposite directions", () => {
      const o = overlay({
        incidents: [incident("a", "web"), incident("b", "svc")],
        links: [link("a", "b"), link("b", "a")],
      });
      expect(overlayView(o, graph, graph).links).toEqual([
        { source: "web", target: "svc", kind: "likely_cause" },
        { source: "svc", target: "web", kind: "likely_cause" },
      ]);
    });
  });

  it("draws nothing for an incident on a node the filter removed", () => {
    const o = overlay({
      incidents: [incident("a", "web"), incident("b", "svc", { severity: "P2" })],
      links: [link("a", "b")],
    });
    const full = { nodes: [node("web"), node("svc")], edges: [edge("web", "svc")] };
    const shown = { nodes: [node("svc")], edges: [] };
    const { badges, links } = overlayView(o, shown, full);
    expect([...badges.keys()]).toEqual(["svc"]);
    expect(links).toEqual([]);
  });

  it("keeps a link between two incidents on separate nodes", () => {
    const o = overlay({
      incidents: [incident("a", "web"), incident("b", "svc")],
      links: [link("a", "b")],
    });
    const graph = { nodes: [node("web"), node("svc")], edges: [edge("web", "svc")] };
    expect(overlayView(o, graph, graph).links).toEqual([
      { source: "web", target: "svc", kind: "likely_cause" },
    ]);
  });

  const collapse = (nodes: ReturnType<typeof node>[], edges: ReturnType<typeof edge>[]) =>
    applyGraphCollapse(
      {
        nodes: nodes.map((n) => ({ ...n, requests: 1, errors: 0 })) as never,
        edges: edges.map((e) => ({ total_requests: 1, failed_requests: 0, ...e })),
      },
      { mode: "collapsed", expandedKinds: new Set(), hiddenKinds: new Set(), threshold: 1 },
    );

  it("gives a boundary no badge or arrow from a member the filter removed", () => {
    const full = {
      nodes: [node("a"), node("d1", "database"), node("d2", "database")],
      edges: [edge("a", "d1"), edge("a", "d2")],
    };
    // A search for d2 leaves only a → d2.
    const shown = collapse([node("a"), node("d2", "database")], [edge("a", "d2")]);
    const o = overlay({
      incidents: [incident("x", "d1"), incident("y", "a")],
      links: [link("x", "y")],
    });
    const { badges, links } = overlayView(o, shown, full);
    expect(badges.has("__group_database__a")).toBe(false);
    expect(links).toEqual([]);
  });

  it("badges a dependency shared by two callers on every boundary holding it", () => {
    const nodes = [node("a"), node("b"), node("shared", "database")];
    const edges = [edge("a", "shared"), edge("b", "shared")];
    const o = overlay({
      incidents: [incident("x", "shared", { severity: "P2" }), incident("y", "a")],
      links: [link("x", "y")],
    });
    const { badges, links } = overlayView(o, collapse(nodes, edges), { nodes });
    expect(badges.get("__group_database__a")).toEqual({ count: 1, severity: "P2" });
    expect(badges.get("__group_database__b")).toEqual({ count: 1, severity: "P2" });
    expect(links.map((l) => l.source).sort()).toEqual([
      "__group_database__a",
      "__group_database__b",
    ]);
  });
});

describe("overlayView with cable links", () => {
  // Scenario B: leaf-3 loses its four uplinks; its incident sits on leaf-3 and the four spines.
  const spines = ["net:spine-1", "net:spine-2", "net:spine-3", "net:spine-4"];
  const servers = Array.from({ length: 16 }, (_, i) => `host:srv-${i + 1}`);
  const fabric = {
    nodes: [
      node("net:leaf-3", "net_device"),
      ...spines.map((id) => node(id, "net_device")),
      ...servers.map((id) => node(id, "host")),
    ],
    edges: [],
  };
  const cableHop = (client_node: string, server_node: string) => ({
    kind: "cable" as const,
    client: client_node,
    server: server_node,
    client_node,
    server_node,
    trace_stream: "",
    metric_streams: ["gnmi_interface_oper_status"],
    evidence: [{ type: "cut_off" as const, failed: 4, total: 4, since: T0 }],
  });
  const incidents = [
    incident("ports", undefined, { anchors: ["net:leaf-3", ...spines] }),
    incident("hosts", undefined, { anchors: servers }),
  ];
  const cableLink = (over: Partial<IncidentLinkView> = {}): IncidentLinkView => ({
    from: "ports",
    to: "hosts",
    kind: "likely_cause",
    updated_at: T0,
    path: servers.map((id) => cableHop(id, "net:leaf-3")),
    ...over,
  });

  it("draws arrows from leaf-3 to its servers, and none from the spines", () => {
    const { links } = overlayView(overlay({ incidents, links: [cableLink()] }), fabric, fabric);

    expect(links).toHaveLength(16);
    expect(new Set(links.map((l) => l.source))).toEqual(new Set(["net:leaf-3"]));
    expect(links.map((l) => l.target).sort()).toEqual([...servers].sort());
    expect(links.every((l) => l.kind === "likely_cause")).toBe(true);
  });

  it("runs the arrow cause to effect whichever end the hop calls the client", () => {
    const view = cableLink({ path: [cableHop("net:leaf-3", "host:srv-1")] });

    const { links } = overlayView(overlay({ incidents, links: [view] }), fabric, fabric);

    expect(links).toEqual([{ source: "net:leaf-3", target: "host:srv-1", kind: "likely_cause" }]);
  });

  it("draws only the cable hops of a path that also holds call hops", () => {
    const calls = link("ports", "hosts").path;
    const view = cableLink({ path: [...calls, cableHop("host:srv-1", "net:leaf-3")] });

    const { links } = overlayView(overlay({ incidents, links: [view] }), fabric, fabric);

    expect(links).toEqual([{ source: "net:leaf-3", target: "host:srv-1", kind: "likely_cause" }]);
  });

  it("leaves out a hop whose end the filter removed", () => {
    const shown = { nodes: fabric.nodes.filter((n) => n.id !== "host:srv-2"), edges: [] };
    const view = cableLink({
      path: [cableHop("host:srv-1", "net:leaf-3"), cableHop("host:srv-2", "net:leaf-3")],
    });

    const { links } = overlayView(overlay({ incidents, links: [view] }), shown, fabric);

    expect(links.map((l) => l.target)).toEqual(["host:srv-1"]);
  });

  it("draws no arrow for a cable hop that names no nodes, not one per node pair", () => {
    const [hop] = cableLink().path;
    const view = cableLink({ path: [{ ...hop, client_node: undefined, server_node: undefined }] });

    expect(overlayView(overlay({ incidents, links: [view] }), fabric, fabric).links).toEqual([]);
  });

  it("skips a cable hop with one end missing and draws the hops that name both", () => {
    const [hop] = cableLink().path;
    const view = cableLink({
      path: [
        { ...hop, client_node: "host:srv-1", server_node: undefined },
        cableHop("host:srv-2", "net:leaf-3"),
      ],
    });

    const { links } = overlayView(overlay({ incidents, links: [view] }), fabric, fabric);

    expect(links).toEqual([{ source: "net:leaf-3", target: "host:srv-2", kind: "likely_cause" }]);
  });

  it("draws no arrow when a call hop rides beside a cable hop that names no nodes", () => {
    const [hop] = cableLink().path;
    const bare = { ...hop, client_node: undefined, server_node: undefined };
    const view = cableLink({ path: [...link("ports", "hosts").path, bare] });

    expect(overlayView(overlay({ incidents, links: [view] }), fabric, fabric).links).toEqual([]);
  });

  it("keeps drawing a call link between every node of the two incidents", () => {
    const svc = { nodes: [node("web"), node("svc")], edges: [edge("web", "svc")] };
    const o = overlay({
      incidents: [incident("a", "web"), incident("b", "svc")],
      links: [link("a", "b")],
    });

    expect(overlayView(o, svc, svc).links).toEqual([
      { source: "web", target: "svc", kind: "likely_cause" },
    ]);
  });
});
