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

import {
  serviceHealthFromErrorRate,
  serviceNodeErrorRate,
  type ServiceHealthStatus,
} from "./serviceHealth";

export const HEALTH_TIERS: readonly ServiceHealthStatus[] = [
  "healthy",
  "degraded",
  "warning",
  "critical",
];

export const ENTITY_KINDS = [
  "service",
  "database",
  "queue",
  "external",
  "rpc",
  "agent",
  "tool",
  "model",
  "host",
  "managed_db",
  "pod",
  "workload",
  "k8s_node",
  "net_device",
] as const;

export type EntityKind = (typeof ENTITY_KINDS)[number];

export interface ServiceGraphNode {
  id: string;
  label: string;
  service_type?: string | null;
  is_group?: boolean;
  error_rate?: number | null;
  errors?: number | null;
  requests?: number | null;
  value?: number | null;
  no_traffic?: boolean;
  /** An infrastructure entity: it has no calls, so it is in no health tier. */
  entity?: unknown;
}

export interface ServiceGraphEdge {
  from: string | null;
  to: string;
}

export interface ServiceGraphFilterInput<N extends ServiceGraphNode, E extends ServiceGraphEdge> {
  nodes: N[];
  edges: E[];
}

export interface ServiceGraphFilterOptions {
  search?: string;
  tiers?: readonly ServiceHealthStatus[];
}

export const nodeHealthTier = (node: ServiceGraphNode): ServiceHealthStatus =>
  serviceHealthFromErrorRate(serviceNodeErrorRate(node));

/** Real nodes per health tier; skips boundary groups, which stand for many, and no-traffic nodes. */
export function countNodesByHealth(
  nodes: readonly ServiceGraphNode[],
): Record<ServiceHealthStatus, number> {
  const counts = { healthy: 0, degraded: 0, warning: 0, critical: 0 };
  for (const node of nodes) {
    if (node.is_group || node.no_traffic || node.entity) continue;
    counts[nodeHealthTier(node)]++;
  }
  return counts;
}

/** Real nodes per kind; a node with no known `service_type` is an instrumented service. */
export function countNodesByKind(
  nodes: readonly ServiceGraphNode[],
): Record<EntityKind | "total", number> {
  const counts: Record<EntityKind | "total", number> = {
    service: 0,
    database: 0,
    queue: 0,
    external: 0,
    rpc: 0,
    agent: 0,
    tool: 0,
    model: 0,
    host: 0,
    managed_db: 0,
    pod: 0,
    workload: 0,
    k8s_node: 0,
    net_device: 0,
    total: 0,
  };
  for (const node of nodes) {
    if (node.is_group) continue;
    const kind = ENTITY_KINDS.find((k) => k !== "service" && k === node.service_type) ?? "service";
    counts[kind]++;
    counts.total++;
  }
  return counts;
}

/** Ids of the nodes a search matches by label; an empty search matches none. */
export function searchMatches(nodes: readonly ServiceGraphNode[], search: string): Set<string> {
  const needle = search.trim().toLowerCase();
  if (!needle) return new Set();
  return new Set(nodes.filter((n) => n.label.toLowerCase().includes(needle)).map((n) => n.id));
}

/**
 * Keeps edges whose endpoints pass every active rule (each rule needs one matching endpoint),
 * then nodes on kept edges; with a health filter, matching isolated nodes stay too.
 */
export function filterServiceGraph<N extends ServiceGraphNode, E extends ServiceGraphEdge>(
  graph: ServiceGraphFilterInput<N, E>,
  { search = "", tiers = [] }: ServiceGraphFilterOptions,
): ServiceGraphFilterInput<N, E> {
  const needle = search.trim().toLowerCase();
  const tierSet = new Set(tiers);
  if (!needle && tierSet.size === 0) return { nodes: [...graph.nodes], edges: [...graph.edges] };

  const bySearch = needle ? searchMatches(graph.nodes, needle) : null;
  const byHealth = tierSet.size
    ? new Set(
        graph.nodes
          .filter(
            (n) => !n.is_group && !n.no_traffic && !n.entity && tierSet.has(nodeHealthTier(n)),
          )
          .map((n) => n.id),
      )
    : null;
  const passes = (ids: Set<string> | null, e: E) =>
    !ids || (e.from !== null && ids.has(e.from)) || ids.has(e.to);

  const edges = graph.edges.filter((e) => passes(bySearch, e) && passes(byHealth, e));
  const keep = new Set<string | null>(edges.flatMap((e) => [e.from, e.to]));
  if (byHealth) {
    for (const id of byHealth) if (!bySearch || bySearch.has(id)) keep.add(id);
  } else if (bySearch) {
    // An entity may be the only thing the response drew, with no edge to keep it.
    for (const n of graph.nodes) if (n.entity && bySearch.has(n.id)) keep.add(n.id);
  }
  return { nodes: graph.nodes.filter((n) => keep.has(n.id)), edges };
}
