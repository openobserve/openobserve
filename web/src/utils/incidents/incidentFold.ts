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

import { raw, type I18nText, type TranslateFn } from "@/types/i18n";
import {
  GROUP_PREFIX,
  foldNoTraffic,
  type GEdge,
  type GNode,
} from "@/utils/traces/applyGraphCollapse";
import { serviceHealthFromErrorRate, type ServiceHealthStatus } from "@/utils/traces/serviceHealth";
import { incidentNodeIds, serviceNodeIds, type IncidentOverlay } from "./incidentMap";

type FoldKind = "callers" | "callees" | "shared";

/** The ring a node draws: its health tier, or none while it has no traffic. */
export type FoldTier = ServiceHealthStatus | "no_traffic";

export interface FoldTooltip {
  title: I18nText;
  tiers: I18nText[];
  connects: I18nText;
  hint: I18nText;
}

export interface FoldOptions {
  /** The nodes the incidents sit on. */
  anchors: ReadonlySet<string>;
  /** Nodes on the paths of the incidents' links. */
  pathNodes: ReadonlySet<string>;
  /** Nodes the user is looking at: the focus, the selected node, search matches. */
  keep: ReadonlySet<string>;
  /** Folds the user opened. */
  expanded: ReadonlySet<string>;
  enabled: boolean;
  t: TranslateFn;
}

interface FoldGroup {
  id: string;
  kind: FoldKind;
  anchors: string[];
  members: GNode[];
}

type Graph = { nodes: GNode[]; edges: GEdge[] };

const FOLD_PREFIX = `${GROUP_PREFIX}fold__`;

/** Most severe first, the order a fold's tooltip lists its members in. */
export const FOLD_TIERS: readonly FoldTier[] = [
  "critical",
  "warning",
  "degraded",
  "healthy",
  "no_traffic",
];

/** A fold node id; it starts like a boundary id so a click toggles it, and its kind is "fold". */
export const isFoldId = (id: string) => id.startsWith(FOLD_PREFIX);

/** The nodes the overlay's incidents sit on, and the nodes their links' paths cross. */
export function foldAnchors(
  overlay: Pick<IncidentOverlay, "incidents" | "links" | "walk">,
  full: { nodes: GNode[] },
): { anchors: Set<string>; pathNodes: Set<string> } {
  const nodeFor = serviceNodeIds(full);
  const ids = (names: (string | undefined)[]) =>
    new Set(names.flatMap((s) => (s && nodeFor.has(s) ? [nodeFor.get(s)!] : [])));
  return {
    anchors: new Set(overlay.incidents.flatMap((i) => incidentNodeIds(i, nodeFor))),
    pathNodes: ids([
      // A cable hop's labels name devices and hosts, even when one matches a service's name.
      ...overlay.links.flatMap((l) =>
        l.path.flatMap((hop) => (hop.kind === "cable" ? [] : [hop.client, hop.server])),
      ),
      ...(overlay.walk ?? []),
    ]),
  };
}

/** Draws an incident's plain neighbours as counts the user can open, so its own paths stay legible. */
export function foldIncidentNeighbours(graph: Graph, opts: FoldOptions): Graph {
  const present = new Set(graph.nodes.map((n) => n.id));
  const anchors = new Set([...opts.anchors].filter((id) => present.has(id)));
  if (!opts.enabled || !anchors.size) return graph;

  // A service named like a fold keeps its id: that fold's members stay drawn as themselves.
  const groups = foldGroups(graph, anchors, opts).filter((g) => !present.has(g.id));
  if (!groups.length) return graph;

  const foldOf = new Map<string, FoldGroup>();
  for (const g of groups) for (const m of g.members) foldOf.set(m.id, g);
  const labelOf = new Map(graph.nodes.map((n) => [n.id, String(n.label || n.id)]));
  const hiddenIn = (id: string | null) => {
    const g = id == null ? undefined : foldOf.get(id);
    return g && !opts.expanded.has(g.id) ? g.id : null;
  };

  const nodes: GNode[] = [];
  const placed = new Set<string>();
  for (const n of graph.nodes) {
    const g = foldOf.get(n.id);
    if (g && !placed.has(g.id)) {
      placed.add(g.id);
      nodes.push(foldNode(g, opts.expanded.has(g.id), labelOf, opts.t));
    }
    if (!hiddenIn(n.id)) nodes.push(n);
  }
  return { nodes, edges: foldEdges(graph.edges, foldOf, hiddenIn) };
}

// Read from errors over requests, as the node's own ring reads it.
function ringTier(node: { requests?: number; errors?: number; no_traffic?: boolean }): FoldTier {
  if (node.no_traffic) return "no_traffic";
  const requests = node.requests || 0;
  return serviceHealthFromErrorRate(requests > 0 ? ((node.errors || 0) / requests) * 100 : 0);
}

// Each plain neighbour of an anchor, grouped by the anchors it touches; a lone member stays itself.
function foldGroups(graph: Graph, anchors: Set<string>, opts: FoldOptions): FoldGroup[] {
  const calls = new Map<string, Set<string>>();
  const calledBy = new Map<string, Set<string>>();
  const add = (map: Map<string, Set<string>>, id: string, anchor: string) =>
    map.set(id, (map.get(id) ?? new Set()).add(anchor));
  for (const e of graph.edges) {
    // An entity edge is no call, so it makes no caller or callee.
    if (e.from == null || e.from === e.to || e.edge_kind) continue;
    if (anchors.has(e.to)) add(calls, e.from, e.to);
    if (anchors.has(e.from)) add(calledBy, e.to, e.from);
  }
  // A dependency an entity hangs off must stay where its entity edge can reach it.
  const hasEntityEdge = new Set(
    graph.edges.flatMap((e) => (e.edge_kind && e.from ? [e.from] : [])),
  );
  const shown = (n: GNode) =>
    hasEntityEdge.has(n.id) ||
    anchors.has(n.id) ||
    !!n.entity ||
    opts.pathNodes.has(n.id) ||
    opts.keep.has(n.id) ||
    !!n.is_group ||
    ringTier(n) === "critical";

  const groups = new Map<string, FoldGroup>();
  for (const n of graph.nodes) {
    if (shown(n)) continue;
    const touched = [...new Set([...(calls.get(n.id) ?? []), ...(calledBy.get(n.id) ?? [])])];
    if (!touched.length) continue;
    touched.sort();
    const kind: FoldKind =
      touched.length > 1 ? "shared" : calledBy.has(n.id) ? "callees" : "callers";
    const id = `${FOLD_PREFIX}${kind}__${JSON.stringify(touched)}`;
    const g = groups.get(id) ?? { id, kind, anchors: touched, members: [] };
    g.members.push(n);
    groups.set(id, g);
  }
  return [...groups.values()].filter((g) => g.members.length > 1);
}

// Collapsed members route every edge through their fold; open members route only their anchor edges.
function foldEdges(
  edges: GEdge[],
  foldOf: Map<string, FoldGroup>,
  hiddenIn: (id: string | null) => string | null,
): GEdge[] {
  const kept: GEdge[] = [];
  const merged = new Map<string, GEdge>();
  const merge = (from: string | null, to: string, e: GEdge) => {
    const key = JSON.stringify([from, to]);
    const into = merged.get(key);
    if (!into) {
      const total = e.total_requests || 0;
      merged.set(key, {
        ...e,
        from,
        to,
        total_requests: total,
        failed_requests: e.failed_requests || 0,
      });
      return;
    }
    into.total_requests += e.total_requests || 0;
    into.failed_requests += e.failed_requests || 0;
    // A rate and latency percentiles belong to one edge; a sum of several has neither.
    into.error_rate = undefined;
    into.p50_latency_ns = undefined;
    into.p95_latency_ns = undefined;
    into.p99_latency_ns = undefined;
    foldNoTraffic(into, e);
  };

  for (const e of edges) {
    const fromFold = hiddenIn(e.from);
    const toFold = hiddenIn(e.to);
    if (fromFold && fromFold === toFold) continue;
    if (fromFold || toFold) {
      merge(fromFold ?? e.from, toFold ?? e.to, e);
      continue;
    }
    const callerHub = e.from == null ? undefined : foldOf.get(e.from);
    const calleeHub = foldOf.get(e.to);
    if (callerHub?.anchors.includes(e.to)) {
      merge(e.from, callerHub.id, e);
      merge(callerHub.id, e.to, e);
    } else if (e.from != null && calleeHub?.anchors.includes(e.from)) {
      merge(e.from, calleeHub.id, e);
      merge(calleeHub.id, e.to, e);
    } else {
      kept.push(e);
    }
  }
  return [...kept, ...merged.values()];
}

function foldNode(
  g: FoldGroup,
  expanded: boolean,
  labelOf: Map<string, string>,
  t: TranslateFn,
): GNode {
  const count = g.members.length;
  const health = Object.fromEntries(FOLD_TIERS.map((tier) => [tier, 0])) as Record<
    FoldTier,
    number
  >;
  for (const m of g.members) health[ringTier(m)]++;
  const title = t(`alerts.incidents.map.fold.${g.kind}`, { count }, count);
  const anchorLabels = g.anchors.map((id) => labelOf.get(id) ?? id);
  const tooltip: FoldTooltip = {
    title,
    tiers: FOLD_TIERS.filter((tier) => health[tier] > 0).map((tier) =>
      t(`alerts.incidents.map.fold.tier.${tier}`, { count: health[tier] }),
    ),
    connects:
      g.kind === "shared"
        ? t("alerts.incidents.map.fold.connectsShared", { services: raw(anchorLabels.join(", ")) })
        : t(`alerts.incidents.map.fold.connects.${g.kind}`, { service: raw(anchorLabels[0]) }),
    hint: expanded
      ? t("alerts.incidents.map.fold.foldHint")
      : t("alerts.incidents.map.fold.showHint"),
  };
  return {
    id: g.id,
    label: expanded
      ? t("alerts.incidents.map.fold.open", { label: title })
      : t("alerts.incidents.map.fold.closed", { label: title }),
    requests: g.members.reduce((sum, m) => sum + (m.requests || 0), 0),
    errors: g.members.reduce((sum, m) => sum + (m.errors || 0), 0),
    is_group: true,
    is_expanded: expanded,
    member_ids: g.members.map((m) => m.id),
    member_count: count,
    member_health: health,
    fold_tooltip: tooltip,
    ...(health.no_traffic === count ? { no_traffic: true } : {}),
  };
}
