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
  groupByRelation,
  highestSeverity,
  incidentLabel,
  incidentMapWindow,
  incidentsOnNode,
  linkEvidenceText,
  linksOfIncident,
  MAP_WINDOW_US,
  mapIncidentOf,
  overlayView,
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
  const withEvidence = (evidence: IncidentLinkView["path"][number]["evidence"]) => ({
    ...link("a", "b"),
    path: [{ client: "checkout", server: "payments", trace_stream: "default", evidence }],
  });

  it("says when the calls started failing", () => {
    expect(linkEvidenceText(gt, link("a", "b"), "UTC")).toBe(
      "Calls from checkout to payments failing since 08:02.",
    );
  });

  it.each([
    ["edge", "Calls from checkout to payments stopped at 08:00."],
    ["server", "payments has been silent since 08:00."],
    ["client", "checkout has been silent since 08:00."],
  ] as const)("says which side of a silent %s went quiet", (silent, text) => {
    const view = withEvidence([{ type: "silence", silent, since: T0 }]);
    expect(linkEvidenceText(gt, view, "UTC")).toBe(text);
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
